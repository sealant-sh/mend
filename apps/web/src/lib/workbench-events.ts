import { MendEvent } from "@mend/api-contracts/events";
import { subscribeSse } from "@mend/api-contracts/sse";
import {
  type InvalidateQueryFilters,
  type QueryClient,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect } from "react";

import type { WorkbenchEventDto } from "./api.ts";
import { conversationPatcherOf, isConversationKey } from "./conversation-live.ts";
import { invalidationsFor } from "./event-scope.ts";
import { makeInboxPatcher, sessionsButPatched } from "./inbox-live.ts";
import { signedInOptions } from "./sign-in.ts";
import { liveUpdate } from "./telemetry.ts";
import { loginWalk, type TrpcProxy, useTRPC, useTRPCClient } from "./trpc.ts";

/**
 * One SSE stream per tab, joined by every page that listens (`makeWorkbenchStream`), over the
 * shared client (`@mend/api-contracts/sse`): workbench events invalidate exactly the query
 * families they point at (plan §9.4 — payloads are pointers, clients re-read through the API),
 * using the tRPC proxy's typed filters so keys can never drift from the router.
 * `session-progress` is deliberately NOT an invalidation — it fires per record entry; pages that
 * render live lines take it through `onEvent` and keep component state.
 */
const LADDER_MS = [3_000, 4_000, 8_000, 16_000] as const;

/** How long the stream outlives its last listener: a navigation hands it from page to page. */
export const LINGER_MS = 1_000;

/**
 * A stream that answers nothing, not even its 25-second heartbeat, for this long is dead (a laptop
 * that slept, a network that changed), and is opened again.
 */
const EVENTS_IDLE = "60 seconds";

/**
 * How often the tab checks the wall clock, and how far past that a tick may land before the tab
 * counts it as a wake: a laptop that slept leaves a gap far longer than any busy main thread.
 */
const WAKE_TICK_MS = 5_000;
const WAKE_GAP_MS = 30_000;

/**
 * How long a hidden tab may stay hidden before its return counts as a wake: a browser that froze a
 * background tab may have let its connection die quietly, as a sleep does.
 */
const HIDDEN_RESTART_MS = 60_000;

export interface WorkbenchStreamMember {
  /** Re-reads the query families an event points at (the same client for every member). */
  readonly apply: (event: WorkbenchEventDto) => void;
  /** After a `resync` (a reconnect, or pointers the server lost): what was missed, re-read once. */
  readonly reconnected: () => void;
  /**
   * A later first connection is subscribed (`opened`): what was read before `askedAt`, when the
   * stream was asked for, may have missed a change meanwhile and is re-read once. Nothing read
   * after is, and nothing on the tab's first stream, which opens with the page's own reads.
   */
  readonly opened: (askedAt: number) => void;
  readonly onEvent: ((event: WorkbenchEventDto) => void) | undefined;
}

/** One subscription, as the stream sees it: the shared client behind `theTabStream`. */
export interface EventConnection {
  readonly close: () => void;
}

export interface WorkbenchStreamDeps {
  readonly connect: (on: {
    /** Where the last subscription got to: the server says `resync` when it opens from there. */
    readonly lastEventId: string | undefined;
    readonly message: (event: WorkbenchEventDto, id: string | undefined) => void;
    /** The server refused the stream (an expired sign-in): it is not opened again on its own. */
    readonly stopped: () => void;
  }) => EventConnection;
  readonly later: (run: () => void, ms: number) => number;
  readonly cancel: (handle: number) => void;
  /** Runs `run` when the tab regains focus; returns the unsubscribe. */
  readonly onFocus: (run: () => void) => () => void;
  /**
   * Runs `run` when the connection beneath the stream is likely dead without knowing it: the
   * network came back (`online`), or the machine woke from sleep. Returns the unsubscribe.
   */
  readonly onResume: (run: () => void) => () => void;
  /** Milliseconds since the epoch, as a query's `dataUpdatedAt` counts. */
  readonly now: () => number;
}

/**
 * The tab's one event stream, shared by the shell and every page that listens: opened by the
 * first member, closed a beat after the last leaves. Every signed-in page joins it through the
 * shell, so a page whose account was removed hears why (`access`) wherever it is (live pass
 * 2026-10-10: Settings had no stream and walked to a plain sign-in), and no page opens a second
 * connection against the socket budgets. An event re-reads what it points at once, then each
 * member's own listener runs; a `resync` re-reads what the stream may have missed instead.
 *
 * The shared client reconnects a dropped connection itself, with `Last-Event-ID`, so the server
 * opens it again with `resync`. Only a refused one (an expired session answering 401) stops: it
 * is subscribed again on a backoff ladder, and at once when the tab regains focus, from where the
 * last one got to. Back online or awake after a sleep, the stream is subscribed again at once
 * whatever its state: the connection from before is likely dead, and the client would only learn
 * so after its idle timeout. The server opens the new one with `resync`, so what was missed is
 * read again then, not up to a minute later.
 */
export const makeWorkbenchStream = (deps: WorkbenchStreamDeps) => {
  const members = new Set<WorkbenchStreamMember>();
  let running = false;
  let source: EventConnection | null = null;
  let timer: number | null = null;
  let closing: number | null = null;
  let attempt = 0;
  let lastEventId: string | undefined;
  let subscribedBefore = false;
  let askedAt = 0;
  // The tab's first stream opens with the page, whose loaders read just before it: re-reading
  // them on `opened` read every list twice as the page opened. Only a later stream re-reads.
  let streamsOpened = 0;
  let stopFocus: (() => void) | null = null;
  let stopResume: (() => void) | null = null;

  const stop = () => {
    running = false;
    stopFocus?.();
    stopFocus = null;
    stopResume?.();
    stopResume = null;
    if (timer !== null) deps.cancel(timer);
    timer = null;
    source?.close();
    source = null;
    attempt = 0;
    lastEventId = undefined;
    subscribedBefore = false;
  };

  const handle = (event: WorkbenchEventDto) => {
    const [first] = members;
    // Says only that the stream is live; nothing a page listens for.
    if (event.type === "opened") {
      streamsOpened += 1;
      if (streamsOpened > 1) liveUpdate(() => first?.opened(askedAt));
      return;
    }
    // What an event reads, and the refetches it starts, are a trace of their own (SLNT-1408).
    liveUpdate(() => {
      if (event.type === "resync") first?.reconnected();
      else first?.apply(event);
      for (const member of members) member.onEvent?.(event);
    });
    // The account was removed from its organization, or this page's sign-in ended: nothing more
    // will be said to it.
    if (event.type === "user" && (event.facet === "access" || event.facet === "sign-ins")) stop();
  };

  const open = () => {
    if (!running) return;
    timer = null;
    askedAt = deps.now();
    const next: EventConnection = deps.connect({
      // A subscription after a refused one says where it got to, `0` before any frame: the
      // server then opens it with `resync`.
      lastEventId: lastEventId ?? (subscribedBefore ? "0" : undefined),
      message: (event, id) => {
        if (next !== source) return;
        attempt = 0;
        if (id !== undefined) lastEventId = id;
        handle(event);
      },
      stopped: () => {
        if (!running || next !== source) return;
        source = null;
        const delay = LADDER_MS[Math.min(attempt, LADDER_MS.length - 1)] ?? LADDER_MS[0];
        attempt += 1;
        timer = deps.later(open, delay);
      },
    });
    subscribedBefore = true;
    source = next;
  };

  /** Subscribes again now, closing the subscription there is; `onFocus` only when there is none. */
  const reopen = (evenIfOpen: boolean) => {
    if (!running || (source !== null && !evenIfOpen)) return;
    if (timer !== null) deps.cancel(timer);
    timer = null;
    const old = source;
    source = null;
    old?.close();
    attempt = 0;
    open();
  };
  const onFocus = () => reopen(false);
  const onResume = () => reopen(true);

  return {
    join: (member: WorkbenchStreamMember): (() => void) => {
      members.add(member);
      if (closing !== null) deps.cancel(closing);
      closing = null;
      if (!running) {
        running = true;
        stopFocus = deps.onFocus(onFocus);
        stopResume = deps.onResume(onResume);
        open();
      }
      return () => {
        members.delete(member);
        if (members.size > 0 || closing !== null) return;
        closing = deps.later(() => {
          closing = null;
          if (members.size === 0) stop();
        }, LINGER_MS);
      };
    },
    /** Ends the stream now, rather than a beat after its last member leaves. */
    close: () => {
      members.clear();
      if (closing !== null) deps.cancel(closing);
      closing = null;
      stop();
    },
  };
};

/**
 * `onResume` in a browser: `online`, a wall-clock jump between two ticks (the machine slept), and a
 * tab shown again after long enough hidden.
 */
const browserResume = (run: () => void): (() => void) => {
  let lastTick = Date.now();
  const tick = window.setInterval(() => {
    const now = Date.now();
    const gap = now - lastTick;
    lastTick = now;
    if (gap > WAKE_TICK_MS + WAKE_GAP_MS) run();
  }, WAKE_TICK_MS);
  let hiddenAt: number | null = document.visibilityState === "hidden" ? Date.now() : null;
  const onVisibility = () => {
    if (document.visibilityState === "hidden") {
      hiddenAt ??= Date.now();
      return;
    }
    const away = hiddenAt === null ? 0 : Date.now() - hiddenAt;
    hiddenAt = null;
    if (away >= HIDDEN_RESTART_MS) run();
  };
  window.addEventListener("online", run);
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    window.clearInterval(tick);
    window.removeEventListener("online", run);
    document.removeEventListener("visibilitychange", onVisibility);
  };
};

let tabStream: ReturnType<typeof makeWorkbenchStream> | null = null;
const theTabStream = () => {
  tabStream ??= makeWorkbenchStream({
    connect: (on) => {
      const controller = new AbortController();
      subscribeSse({
        url: "/api/events",
        schema: MendEvent,
        lastEventId: on.lastEventId,
        idleTimeout: EVENTS_IDLE,
        signal: controller.signal,
        onMessage: (message) => on.message(message.data, message.id),
        onError: on.stopped,
      });
      return { close: () => controller.abort() };
    },
    later: (run, ms) => window.setTimeout(run, ms),
    cancel: (handle) => window.clearTimeout(handle),
    onFocus: (run) => {
      window.addEventListener("focus", run);
      return () => window.removeEventListener("focus", run);
    },
    onResume: browserResume,
    now: () => Date.now(),
  });
  return tabStream;
};

/** Ends the tab's stream at once; a test file calls it while its window still exists. */
export const closeTabStream = () => tabStream?.close();

/**
 * `invalidateQueries` that lets a read already under way finish (`cancelRefetch: false`), then
 * reads each such query once more: that read may have been answered before the change this
 * invalidation announces, and finishing it would mark the query fresh with what is no longer so.
 */
export const invalidateLettingReadsFinish = async (
  queryClient: QueryClient,
  filters: InvalidateQueryFilters,
): Promise<void> => {
  const underWay = queryClient
    .getQueryCache()
    .findAll(filters)
    .filter((query) => query.state.fetchStatus === "fetching");
  await queryClient.invalidateQueries(filters, { cancelRefetch: false });
  await Promise.all(
    underWay.map((query) =>
      queryClient.invalidateQueries(
        { queryKey: query.queryKey, exact: true },
        { cancelRefetch: false },
      ),
    ),
  );
};

/**
 * After a `resync` (a reconnect, or pointers the server lost): SSE carries pointers, not replay,
 * so anything an event would have pointed at meanwhile (a finished turn, a question the agent asked, a review comment, a landing, a Service)
 * is read again once. A conversation reads on from the item cursor it already holds, so this
 * fetches only what changed while the stream was down. With `readBefore`, after `opened`, only
 * what was read before then is: a page opening with its stream reads nothing twice.
 *
 * A read already under way is let finish rather than started again, since a reconnect re-reads
 * many lists at once; it is read once more after, as it may have been answered before what the
 * stream missed (`invalidateLettingReadsFinish`).
 */
export const refreshAfterReconnect = (
  queryClient: QueryClient,
  trpc: TrpcProxy,
  readBefore?: number,
) => {
  // The conversations' pages read on from their feed instead (`makeConversationPatcher`).
  for (const filter of [
    sessionsButPatched(trpc),
    trpc.sessions.inbox.queryFilter(),
    trpc.screens.pathFilter(),
    trpc.changes.pathFilter(),
    trpc.landings.pathFilter(),
    trpc.services.pathFilter(),
    trpc.worktrees.pathFilter(),
    trpc.projects.pathFilter(),
    trpc.organization.pathFilter(),
    trpc.organizations.list.queryFilter(),
    // A device paired or revoked, or an access key made, on another device meanwhile; access
    // keys share the paired-device store and its event (docs/adr/0023).
    trpc.devices.pathFilter(),
    trpc.accessKeys.pathFilter(),
    // The person's own switches and new-session defaults, saved on another device meanwhile.
    trpc.platform.appearance.pathFilter(),
    trpc.platform.automation.pathFilter(),
    trpc.platform.sessionDefaults.pathFilter(),
    // An agent login connected from a terminal meanwhile (`mend connect`), for setup's Agent login.
    trpc.platform.sealantIdentity.pathFilter(),
    // What an `accounts` pointer re-reads, in case the stream dropped one: the GitHub login's
    // repositories, agent logins, and message and settle settings saved on another device.
    trpc.github.pathFilter(),
    trpc.platform.agentLogins.pathFilter(),
    trpc.platform.messageSettings.pathFilter(),
    trpc.platform.settleSettings.pathFilter(),
    // State whose pointers the stream may have dropped: Executor calls, sessions queued behind a
    // clone, Git access (the computer's key connecting), and a Boat key's full check.
    trpc.executor.calls.pathFilter(),
    trpc.queuedSessions.pathFilter(),
    trpc.git.access.pathFilter(),
    trpc.boatKey.status.pathFilter(),
  ])
    void invalidateLettingReadsFinish(
      queryClient,
      readBefore === undefined
        ? filter
        : {
            ...filter,
            predicate: (query) =>
              query.state.dataUpdatedAt > 0 &&
              query.state.dataUpdatedAt < readBefore &&
              (filter.predicate?.(query) ?? true),
          },
    );
};

export const useWorkbenchEvents = (onEvent?: (event: WorkbenchEventDto) => void) => {
  const queryClient = useQueryClient();
  const trpc = useTRPC();
  const client = useTRPCClient();
  useEffect(() => {
    const patchInbox = makeInboxPatcher(queryClient, trpc);
    const patchConversation = conversationPatcherOf(queryClient, trpc, client);
    const apply = (event: WorkbenchEventDto) => {
      patchInbox(event);
      patchConversation.apply(event);
      // The conversations' pages are patched above, never read again for an event. Unlike a
      // reconnect, a pointer starts a read under way again: it says something changed after that
      // read may have been answered, and in a burst only the last read shows the last change.
      for (const filter of invalidationsFor(event, trpc, (query) =>
        isConversationKey(query.queryKey),
      ))
        void queryClient.invalidateQueries(filter);
      switch (event.type) {
        case "user":
          // One account's own facts: the first-run checklist and Settings re-read
          // the facet named, so `mend connect` / `mend login` / `mend pair` in a
          // terminal land on the page without a reload.
          if (event.facet === "accounts") {
            void queryClient.invalidateQueries(trpc.platform.sealantIdentity.pathFilter());
            // `mend connect github`: the repositories Mend lists come from that login.
            void queryClient.invalidateQueries(trpc.github.pathFilter());
            // `mend agent-logins` in a terminal lands on the page too.
            void queryClient.invalidateQueries(trpc.platform.agentLogins.pathFilter());
            void queryClient.invalidateQueries(trpc.platform.messageSettings.pathFilter());
            void queryClient.invalidateQueries(trpc.platform.settleSettings.pathFilter());
            // A person's own switches and new-session defaults, saved on another device.
            void queryClient.invalidateQueries(trpc.platform.appearance.pathFilter());
            void queryClient.invalidateQueries(trpc.platform.automation.pathFilter());
            void queryClient.invalidateQueries(trpc.platform.sessionDefaults.pathFilter());
          } else if (event.facet === "devices") {
            void queryClient.invalidateQueries(trpc.devices.pathFilter());
            // Access keys share the paired-device store and its event (docs/adr/0023).
            void queryClient.invalidateQueries(trpc.accessKeys.pathFilter());
          } else if (event.facet === "git-access") {
            void queryClient.invalidateQueries(trpc.git.pathFilter());
          } else if (event.facet === "access") {
            queryClient.clear();
            // An account moved to another of its organizations goes home; one removed from its
            // last goes to sign-in.
            if (event.organizationId !== undefined) loginWalk.organizationChanged();
            else loginWalk.accessRemoved();
          } else if (event.facet === "sign-ins") {
            // The server says this only to a page whose own sign-in ended (signed out elsewhere,
            // or by a password change in another browser): a plain sign-in, as a refusal walks.
            queryClient.clear();
            loginWalk.refused();
          }
          break;
        case "sign-in-organization":
          followSignInOrganization();
          break;
        default:
          break;
      }
    };
    const followSignInOrganization = () => {
      const shown = queryClient.getQueryData(trpc.organization.current.queryKey());
      void queryClient.fetchQuery({ ...signedInOptions(trpc), staleTime: 0 }).then(
        (now) =>
          shown !== undefined && shown.organization.id !== now.organization.id
            ? loginWalk.organizationChanged()
            : undefined,
        () => undefined,
      );
    };
    return theTabStream().join({
      apply,
      // SSE carries pointers, not replay. A `resync` may have missed process/forward/
      // observation events, so refresh every mounted session's Service facts once.
      reconnected: () => {
        followSignInOrganization();
        refreshAfterReconnect(queryClient, trpc);
        patchConversation.all();
      },
      opened: (askedAt) => refreshAfterReconnect(queryClient, trpc, askedAt),
      onEvent,
    });
  }, [onEvent, queryClient, trpc, client]);
};
