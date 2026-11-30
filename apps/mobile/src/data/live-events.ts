import { MendEvent } from "@mend/api-contracts/events";
import type { QueryClient, QueryKey } from "@tanstack/react-query";

import { isFollowed } from "@/data/conversation-stream";
import type { Machine } from "@/data/machine";

/**
 * The phone's side of `/api/events`: one stream per pairing, held as long as the pairing is, that
 * re-reads exactly the queries a pointer names, in place of the timers that used to read them
 * again whether anything had moved or not. Payloads are pointers (plan §9.4): what changed is read
 * through the API.
 */

/**
 * One re-read: every query under `queryKey`, or only that query when `exact`; with `readBefore`,
 * only those last read before then (milliseconds since the epoch, as `dataUpdatedAt` counts).
 */
export interface Invalidation {
  readonly queryKey: QueryKey;
  readonly exact?: boolean;
  readonly readBefore?: number;
}

const sessionQueries = (sessionId: string): Invalidation => ({ queryKey: ["session", sessionId] });
/** A project's detail, its sessions and their review counts; the every-session list reads it too. */
const projectQueries = (projectId: string): ReadonlyArray<Invalidation> => [
  { queryKey: ["project", projectId] },
];

/**
 * What a change's screens read of it. Its review's open (`review-open`) is never read again: that
 * would open another visit.
 */
const changeQueries = (changeId: string): ReadonlyArray<Invalidation> =>
  ["comments", "tour", "review-diff"].map((part) => ({ queryKey: ["change", changeId, part] }));

/**
 * The queries one event can have staled. `session-progress` names nothing but the session's
 * record: it comes per line while an agent works. A conversation's items (`agent-conversation`)
 * move its conversation alone, not the session's detail. A `resync` (the stream came back, or
 * the server lost pointers) re-reads everything shown. `opened` (the stream is subscribed)
 * re-reads what was read before it was asked for, at `askedAt`: a cache kept from the last launch,
 * or read while no stream was open, may have missed a change meanwhile.
 */
export const invalidationsFor = (
  event: MendEvent,
  askedAt: number,
): ReadonlyArray<Invalidation> => {
  switch (event.type) {
    case "project":
      return [{ queryKey: ["projects"] }, ...projectQueries(event.projectId)];
    case "worktree":
      return [...projectQueries(event.projectId), { queryKey: ["worktree", event.worktreeId] }];
    case "session":
      return [
        sessionQueries(event.sessionId),
        { queryKey: ["transcript", event.sessionId] },
        { queryKey: ["session-landings", event.sessionId] },
        ...projectQueries(event.projectId),
      ];
    case "session-process":
    case "shared-control-off":
      return [sessionQueries(event.sessionId), ...projectQueries(event.projectId)];
    case "session-progress":
      return [{ queryKey: ["transcript", event.sessionId] }];
    case "agent-conversation":
      return [{ queryKey: ["session", event.sessionId, "conversation"] }];
    case "session-change":
      return [
        sessionQueries(event.sessionId),
        { queryKey: ["session-landings", event.sessionId] },
        ...changeQueries(event.changeId),
        ...projectQueries(event.projectId),
      ];
    case "review-comment":
      return [
        { queryKey: ["change", event.changeId, "comments"] },
        // The list's open-comment counts.
        ...projectQueries(event.projectId),
      ];
    case "organization":
      return [
        { queryKey: ["projects"] },
        { queryKey: ["project"] },
        { queryKey: ["organization"] },
        { queryKey: ["organization-members"] },
      ];
    case "resync":
      return [{ queryKey: [] }];
    case "opened":
      return [{ queryKey: [], readBefore: askedAt }];
    default:
      return [];
  }
};

/**
 * How long a burst of pointers is gathered into one re-read of each query: a busy agent writes its
 * items a few times a second, and its record line by line.
 */
export const SETTLE_MS = 300;

/**
 * How long a followed conversation's pointers are gathered: its stream already brought what the
 * agent said, and the read only catches what nothing streams (a page, a proof).
 */
export const FOLLOWED_SETTLE_MS = 3_000;

/**
 * How long a session's record lines are gathered: its transcript is read whole, so as often as a
 * person can read it scroll by, and only while it grows.
 */
export const RECORD_SETTLE_MS = 1_500;

/** Re-reads gathered for `settleMs`, each once, a read under way let finish. */
const gathered = (client: QueryClient, settleMs: number) => {
  const pending = new Map<string, Invalidation>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    timer = null;
    const due = [...pending.values()];
    pending.clear();
    for (const { readBefore, ...invalidation } of due)
      void client.invalidateQueries(
        readBefore === undefined
          ? invalidation
          : {
              ...invalidation,
              predicate: (query) =>
                query.state.dataUpdatedAt > 0 && query.state.dataUpdatedAt < readBefore,
            },
        { cancelRefetch: false },
      );
  };
  return {
    add: (invalidations: ReadonlyArray<Invalidation>) => {
      if (invalidations.length === 0) return;
      for (const invalidation of invalidations)
        pending.set(JSON.stringify(invalidation), invalidation);
      timer ??= setTimeout(flush, settleMs);
    },
    cancel: () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      pending.clear();
    },
  };
};

/**
 * Follows the machine's `/api/events` into `client` until the pairing ends: each pointer's
 * queries are re-read once per burst. Returns the stop.
 */
export const followMachineEvents = (machine: Machine, client: QueryClient): (() => void) => {
  const soon = gathered(client, SETTLE_MS);
  const record = gathered(client, RECORD_SETTLE_MS);
  const later = gathered(client, FOLLOWED_SETTLE_MS);
  const bucketOf = (event: MendEvent) =>
    event.type === "session-progress"
      ? record
      : event.type === "agent-conversation" && isFollowed(event.sessionId)
        ? later
        : soon;
  const askedAt = Date.now();
  const stop = machine.subscribe("/events", MendEvent, (event) =>
    bucketOf(event).add(invalidationsFor(event, askedAt)),
  );
  return () => {
    stop();
    for (const bucket of [soon, record, later]) bucket.cancel();
  };
};
