import type { AgentConversationDto, AgentItemDto } from "@mend/agent-conversation";
import {
  ConversationEvent,
  newerItemCopy,
  withItemDelta,
} from "@mend/api-contracts/conversation-events";
import type { AgentItem } from "@mend/domain/workbench";
import type { QueryClient } from "@tanstack/react-query";

import { invalidateLettingReadsFinish } from "@/data/invalidate";
import type { Machine } from "@/data/machine";

/**
 * A conversation as the phone holds it. `feed` is the newest item sequence a read took, and the
 * next read takes the items after it. Items the stream brought never move it: an item stored
 * meanwhile that nothing streamed (a page, a proof) has a lower sequence than a streamed one, and
 * a read from the newest held would skip it. The web keeps its pages' `feed` the same way.
 */
export interface HeldConversation extends AgentConversationDto {
  readonly feed: number;
}

/** Where a session's conversation is held: its turns, items and requests. */
export const conversationKey = (sessionId: string) =>
  ["session", sessionId, "conversation"] as const;

/** The sessions whose conversation stream is delivering now, by how many screens follow each. */
const followed = new Map<string, number>();

/**
 * Whether the session's conversation is followed live: an `agent-conversation` pointer about it
 * can wait a while, since the stream already brought what the agent said.
 */
export const isFollowed = (sessionId: string): boolean => followed.has(sessionId);

const count = (sessionId: string, by: 1 | -1) => {
  const now = (followed.get(sessionId) ?? 0) + by;
  if (now > 0) followed.set(sessionId, now);
  else followed.delete(sessionId);
};

/** An item as the stream carries it, as the phone holds one. */
export const itemOfStream = (item: AgentItem): AgentItemDto => ({
  id: item.id,
  seq: item.seq,
  turnId: item.turnId,
  kind: item.kind,
  status: item.status,
  title: item.title,
  text: item.text,
  data: item.data,
  createdAt: item.createdAt.toISOString(),
  updatedAt: item.updatedAt.toISOString(),
  processId: item.processId,
  providerItemId: item.providerItemId,
});

/** `held` with `updates` in it: each item's newer copy, keeping words streamed past a stored one. */
export const mergeItems = (
  held: ReadonlyArray<AgentItemDto>,
  updates: ReadonlyArray<AgentItemDto>,
): ReadonlyArray<AgentItemDto> => {
  const byId = new Map(held.map((item) => [item.id, item]));
  for (const item of updates) {
    const current = byId.get(item.id);
    byId.set(item.id, current === undefined ? item : newerItemCopy(current, item));
  }
  return [...byId.values()];
};

/**
 * One event of the session's conversation stream, into the held conversation: words and items go
 * straight in; a turn or a request that moved, an item of a turn not held yet, and a `resync`
 * after missed events read the conversation again (its items from the newest one held).
 */
export const applyStreamed = (
  client: QueryClient,
  sessionId: string,
  event: ConversationEvent,
): void => {
  const queryKey = conversationKey(sessionId);
  const readAgain = () => void invalidateLettingReadsFinish(client, { queryKey, exact: true });
  const held = client.getQueryData<HeldConversation>(queryKey);
  if (held === undefined) return;
  switch (event.type) {
    case "item.delta": {
      const items = withItemDelta(held.items, event);
      if (items !== null) client.setQueryData<HeldConversation>(queryKey, { ...held, items });
      return;
    }
    case "item.upsert":
    case "item.completed": {
      const item = itemOfStream(event.item);
      if (!held.turns.some((turn) => turn.id === item.turnId)) return readAgain();
      client.setQueryData<HeldConversation>(queryKey, {
        ...held,
        items: mergeItems(held.items, [item]),
      });
      return;
    }
    case "resync":
      // `subscribed` opens every stream, beside a conversation the machine's events keep
      // current; only a stream that missed events (`expired`, `lagged`) reads it again.
      if (event.reason !== "subscribed") readAgain();
      return;
    default:
      return readAgain();
  }
};

/**
 * Follows one session's conversation as it happens (`/sessions/:id/stream`) until the returned
 * stop: the words as they are said, items as they are stored. It opens beside a conversation
 * already read, so its opening `resync` (`subscribed`) reads nothing.
 */
export const followConversation = (
  machine: Machine,
  client: QueryClient,
  sessionId: string,
): (() => void) => {
  // Followed once it delivers, and no longer once it stops: a server that refuses the stream
  // (one from before it) leaves the pointers to read the conversation as before.
  let counted = false;
  const uncount = () => {
    if (counted) count(sessionId, -1);
    counted = false;
  };
  const stop = machine.subscribe(
    `/sessions/${encodeURIComponent(sessionId)}/stream`,
    ConversationEvent,
    (event) => {
      if (!counted) count(sessionId, 1);
      counted = true;
      applyStreamed(client, sessionId, event);
    },
    uncount,
  );
  return () => {
    stop();
    uncount();
  };
};
