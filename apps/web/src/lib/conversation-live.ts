import { type AgentItemDto, isOpenTurn, readAgentItemsAfter } from "@mend/agent-conversation";
import {
  type ConversationEvent,
  newerItemCopy,
  withItemDelta,
} from "@mend/api-contracts/conversation-events";
import type { InfiniteData, QueryClient } from "@tanstack/react-query";

import type { WorkbenchEventDto } from "./api.ts";
import { isShownItem } from "./conversation-rows.ts";
import {
  CONVERSATION_PAGE_ITEMS,
  type ConversationPage,
  conversationQuery,
  heldConversation,
  itemView,
  readConversationPage,
  requestView,
  turnView,
} from "./conversation.ts";
import { pruneArrived } from "./outbox.ts";
import { awaitTurnOutput, liveUpdate, turnOutputShown } from "./telemetry.ts";
import type { TrpcClient, TrpcProxy } from "./trpc.ts";

type Pages = InfiniteData<ConversationPage, string | null>;

/** What one event's reads found: items changed since the feed, and the newest window's turns and requests. */
export interface ConversationChanges {
  readonly items: ReadonlyArray<AgentItemDto>;
  readonly turns: ConversationPage["turns"];
  readonly requests: ConversationPage["requests"];
}

/**
 * Put `value` in place of the one with its id in the page that holds it (`merge` says which copy
 * stays), or in `fallback`. Whether it found a place.
 */
const placeIn = <A extends { readonly id: string }>(
  pages: Array<Array<A>>,
  value: A,
  fallback: number | null,
  merge: (held: A, incoming: A) => A = (_held, incoming) => incoming,
): boolean => {
  for (const held of pages) {
    const at = held.findIndex((each) => each.id === value.id);
    const current = held[at];
    if (current !== undefined) {
      held[at] = merge(current, value);
      return true;
    }
  }
  const page = fallback === null ? undefined : pages[fallback];
  page?.push(value);
  return page !== undefined;
};

/** The page each held turn is in: the newest page that holds it. */
const pagesOfTurns = (turns: ReadonlyArray<ReadonlyArray<{ readonly id: string }>>) => {
  const pageOfTurn = new Map<string, number>();
  turns.forEach((held, index) => {
    for (const turn of held) if (!pageOfTurn.has(turn.id)) pageOfTurn.set(turn.id, index);
  });
  return pageOfTurn;
};

/**
 * The held pages with one event's changes in them. A turn replaces its copy, or joins the newest
 * page; an item or request replaces its copy, or joins the page that holds its turn. Anything of a
 * turn no page holds yet is that turn's, read with it when the reader scrolls back to it.
 */
export const withChanges = (data: Pages, changes: ConversationChanges): Pages => {
  const turns = data.pages.map((page) => [...page.turns]);
  const items = data.pages.map((page) => [...page.items]);
  const requests = data.pages.map((page) => [...page.requests]);
  for (const turn of changes.turns) placeIn(turns, turn, 0);
  const pageOfTurn = pagesOfTurns(turns);
  // A read's copy of an item still streaming keeps the words its deltas added since.
  for (const item of changes.items)
    placeIn(items, item, pageOfTurn.get(item.turnId) ?? null, newerItemCopy);
  for (const request of changes.requests)
    placeIn(requests, request, pageOfTurn.get(request.turnId) ?? null);
  const feed = changes.items.reduce((latest, item) => Math.max(latest, item.seq), 0);
  return {
    ...data,
    pages: data.pages.map((page, index) => ({
      ...page,
      turns: turns[index] ?? page.turns,
      items: items[index] ?? page.items,
      requests: requests[index] ?? page.requests,
      feed: index === 0 ? Math.max(page.feed, feed) : page.feed,
    })),
  };
};

/**
 * The held pages with one item the conversation stream carried (`item.upsert`, `item.completed`)
 * in place, or null when no page holds its turn: that turn is read with its window. The newest
 * page's `feed` is left as it was: an item stored meanwhile by anything else (a page, a proof) is
 * still read from it.
 */
export const withStreamedItem = (data: Pages, item: AgentItemDto): Pages | null => {
  const items = data.pages.map((page) => [...page.items]);
  const pageOfTurn = pagesOfTurns(data.pages.map((page) => page.turns));
  if (!placeIn(items, item, pageOfTurn.get(item.turnId) ?? null, newerItemCopy)) return null;
  return {
    ...data,
    pages: data.pages.map((page, index) => ({ ...page, items: items[index] ?? page.items })),
  };
};

/** The held pages with the words of one `item.delta` in them, or null when nothing changed. */
export const withStreamedDelta = (
  data: Pages,
  delta: Parameters<typeof withItemDelta>[1],
): Pages | null => {
  for (const [index, page] of data.pages.entries()) {
    const items = withItemDelta(page.items, delta);
    if (items === null) continue;
    return {
      ...data,
      pages: data.pages.map((each, at) => (at === index ? { ...each, items } : each)),
    };
  }
  return null;
};

const timeOf = (at: Date | string): number => new Date(at).getTime();

/**
 * Whether one read's changes skip turns the held pages never had, so patching them in would drop
 * those turns and move the feed past them: the newest window starts after the newest turn held,
 * or an item newer than everything held belongs to a turn neither holds. A phone asleep while
 * another device sent follow-ups comes back this way. An older turn's item changing (a request
 * answered late) is not a gap: that turn is read with its window when the reader scrolls back.
 */
export const skipsTurns = (data: Pages, changes: ConversationChanges): boolean => {
  const known = new Set<string>(changes.turns.map((turn) => turn.id));
  let newestTurn = 0;
  let newestItem = Number.NEGATIVE_INFINITY;
  for (const page of data.pages) {
    for (const turn of page.turns) {
      known.add(turn.id);
      newestTurn = Math.max(newestTurn, turn.ordinal);
    }
    for (const item of page.items) newestItem = Math.max(newestItem, timeOf(item.createdAt));
  }
  const oldestInWindow = Math.min(...changes.turns.map((turn) => turn.ordinal));
  if (newestTurn > 0 && changes.turns.length > 0 && oldestInWindow > newestTurn + 1) return true;
  return changes.items.some(
    (item) =>
      item.turnId !== null && !known.has(item.turnId) && timeOf(item.createdAt) > newestItem,
  );
};

/**
 * What one patch puts on the page for the first-visible-output measure (lib/telemetry.ts): the
 * turns the agent's first shown item arrived for, then the open turns it holds nothing shown of
 * yet, which this tab now waits on.
 */
const measureOutput = (sessionId: string, changes: ConversationChanges, held: Pages) => {
  turnOutputShown(new Set(changes.items.filter(isShownItem).map((item) => item.turnId)));
  const answered = new Set(
    heldConversation(held.pages)
      .items.filter(isShownItem)
      .map((item) => item.turnId),
  );
  for (const turn of changes.turns)
    if (isOpenTurn(turn) && !answered.has(turn.id)) awaitTurnOutput(sessionId, turn.id, "event");
};

/**
 * Keep every held conversation current from the event stream, the ones on screen and the ones a
 * preload read alike: an event about a session reads what changed since its newest page's `feed`
 * (never the history again) and the newest window's turns and requests, and patches them into the
 * pages. When those changes skip turns no page holds (`skipsTurns`), the newest page is read
 * again instead and replaces the held ones. Reads for one session never overlap: an event that
 * lands during one asks for one more.
 */
export const makeConversationPatcher = (
  queryClient: QueryClient,
  trpc: TrpcProxy,
  client: TrpcClient,
) => {
  const reading = new Map<string, { again: boolean }>();

  const read = async (sessionId: string): Promise<void> => {
    const running = reading.get(sessionId);
    if (running !== undefined) {
      running.again = true;
      return;
    }
    const state = { again: false };
    reading.set(sessionId, state);
    const { queryKey } = conversationQuery(trpc, client, sessionId);
    try {
      do {
        state.again = false;
        const feed = queryClient.getQueryData<Pages>(queryKey)?.pages[0]?.feed;
        if (feed === undefined) return;
        const window = { id: sessionId, cursor: null, limit: CONVERSATION_PAGE_ITEMS };
        // Each read is a live update, the first and those after an await alike (SLNT-1408).
        const changes = await liveUpdate(() =>
          Promise.all([
            readAgentItemsAfter(
              async (after, limit) =>
                (
                  await liveUpdate(() =>
                    client.sessions.items.query({ id: sessionId, after, limit }),
                  )
                ).map(itemView),
              feed,
            ),
            client.sessions.historyTurns.query(window),
            client.sessions.historyRequests.query(window),
          ]),
        ).then(
          ([items, turns, requests]): ConversationChanges => ({
            items,
            turns: turns.turns.map(turnView),
            requests: requests.requests.map(requestView),
          }),
          // A failed read leaves the pages as they were; the next event or reconnect reads again.
          () => null,
        );
        const held = queryClient.getQueryData<Pages>(queryKey);
        if (changes !== null && held !== undefined && skipsTurns(held, changes)) {
          // Turns went by that no held page has: the conversation is read again from its newest
          // end, in one step, and the reader pages back to the rest.
          const fresh = await liveUpdate(() => readConversationPage(client, sessionId, null)).catch(
            () => null,
          );
          const replaced =
            fresh === null
              ? undefined
              : queryClient.setQueryData<Pages>(queryKey, { pages: [fresh], pageParams: [null] });
          if (replaced !== undefined) pruneArrived(sessionId, heldConversation(replaced.pages));
        } else if (changes !== null) {
          const patched = queryClient.setQueryData<Pages>(queryKey, (data) =>
            data === undefined ? data : withChanges(data, changes),
          );
          // A message this tab sent may now be in the session: it leaves the outbox.
          if (patched !== undefined) {
            pruneArrived(sessionId, heldConversation(patched.pages));
            measureOutput(sessionId, changes, patched);
          }
        }
      } while (state.again);
    } finally {
      reading.delete(sessionId);
    }
  };

  /** One stream event's change to the held pages, if they are held. */
  const patch = (sessionId: string, change: (data: Pages) => Pages | null): Pages | null => {
    const { queryKey } = conversationQuery(trpc, client, sessionId);
    let changed: Pages | null = null;
    queryClient.setQueryData<Pages>(queryKey, (data) => {
      if (data === undefined) return data;
      changed = change(data);
      return changed ?? data;
    });
    return changed;
  };

  /** Reads on from the feed, when the session's pages are held. */
  const readHeld = (sessionId: string) => {
    const { queryKey } = conversationQuery(trpc, client, sessionId);
    if (queryClient.getQueryData(queryKey) !== undefined) void read(sessionId);
  };

  const streamedItem = (sessionId: string, item: AgentItemDto) => {
    const patched = patch(sessionId, (data) => withStreamedItem(data, item));
    // An item of a turn no page holds: its turn is read, with what else it has.
    if (patched === null) return void read(sessionId);
    const held = heldConversation(patched.pages);
    pruneArrived(sessionId, held);
    if (isShownItem(item)) turnOutputShown([item.turnId]);
  };

  return {
    /**
     * One event of the session's conversation stream (`GET /api/sessions/:id/stream`): words and
     * items go straight into the held pages; a turn or a request that moved, or a `resync` after
     * missed events, reads on from the newest page's feed, as an event of the workbench stream does.
     */
    streamed: (sessionId: string, event: ConversationEvent): void => {
      switch (event.type) {
        case "item.delta":
          patch(sessionId, (data) => withStreamedDelta(data, event));
          return;
        case "item.upsert":
        case "item.completed":
          streamedItem(sessionId, itemView(event.item));
          return;
        case "resync":
          // `subscribed` opens every stream, beside pages the workbench stream keeps current; only
          // a stream that missed events (`expired`, `lagged`) reads on from the feed.
          if (event.reason !== "subscribed") readHeld(sessionId);
          return;
        default:
          readHeld(sessionId);
      }
    },
    /** One event: the session it names, when its pages are held. */
    apply: (event: WorkbenchEventDto): void => {
      if (event.sessionId === undefined) return;
      if (event.type !== "agent-conversation" && event.type !== "session") return;
      const { queryKey } = conversationQuery(trpc, client, event.sessionId);
      if (queryClient.getQueryData(queryKey) === undefined) return;
      void read(event.sessionId);
    },
    /** After a reconnect, whose missed events nobody replays: every held conversation. */
    all: (): void => {
      for (const query of queryClient
        .getQueryCache()
        .findAll({ predicate: (each) => isConversationKey(each.queryKey) })) {
        const id = sessionOfKey(query.queryKey);
        if (id !== null) void read(id);
      }
    },
  };
};

export type ConversationPatcher = ReturnType<typeof makeConversationPatcher>;

const patchers = new WeakMap<QueryClient, ConversationPatcher>();

/**
 * The query client's one patcher, shared by the workbench stream and every conversation stream,
 * so reads of one session never overlap whichever of them asked.
 */
export const conversationPatcherOf = (
  queryClient: QueryClient,
  trpc: TrpcProxy,
  client: TrpcClient,
): ConversationPatcher => {
  const held = patchers.get(queryClient);
  if (held !== undefined) return held;
  const made = makeConversationPatcher(queryClient, trpc, client);
  patchers.set(queryClient, made);
  return made;
};

const sessionOfKey = (queryKey: ReadonlyArray<unknown>): string | null => {
  const [, meta] = queryKey;
  if (typeof meta !== "object" || meta === null || !("input" in meta)) return null;
  const { input } = meta;
  return typeof input === "object" &&
    input !== null &&
    "id" in input &&
    typeof input.id === "string"
    ? input.id
    : null;
};

/** Whether a query is a conversation's pages, which the event stream patches instead of reading. */
export const isConversationKey = (queryKey: ReadonlyArray<unknown>): boolean => {
  const [path] = queryKey;
  return Array.isArray(path) && path[0] === "sessions" && path[1] === "historyItems";
};
