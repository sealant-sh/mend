import type { MendEventPointer } from "../mend-workbench.ts";

/**
 * Which pointers move what (`MendPointer` in @mend/api-contracts). Record lines (`session-progress`) and
 * review comments change nothing t3code shows; membership and resyncs may move anything.
 */
export const refreshKeyOf = (pointer: MendEventPointer): string | null => {
  switch (pointer.type) {
    case "project":
    case "session":
    case "session-process":
    case "worktree":
    case "session-change":
    case "shared-control-off":
      return pointer.projectId === undefined ? null : `project:${pointer.projectId}`;
    case "agent-conversation":
    // What holds the session's next turn moved: its conversation's read takes the waiting line.
    case "conversation-wait":
      return pointer.sessionId === undefined ? null : `conversation:${pointer.sessionId}`;
    // A device revoked, or the account removed from its organization.
    case "user":
      return pointer.facet === "devices" ? "devices" : pointer.facet === "access" ? "all" : null;
    case "organization":
    case "resync":
      return "all";
    // Nothing a t3code client shows moves: a record line, a review comment, the retired queue's
    // pointers, a screen, Executor calls, warm workspaces, clones and what waits behind them, a
    // Boat key, the web's sign-in switch, a worktree's new capture (its change moves with
    // `session-change`). `opened` is the stream's own (`onPointer`).
    case "session-progress":
    case "review-comment":
    case "issue":
    case "run":
    case "run-progress":
    case "brief":
    case "brief-comment":
    case "sign-in-organization":
    case "screen":
    case "executor-call":
    case "hot-workspaces":
    case "adoption":
    case "queued-session":
    case "boat-key":
    case "worktree-capture":
    case "opened":
      return null;
    default:
      // A type Mend added after this gateway: nothing is read for it (test/refresh-keys.test.ts
      // fails until it is placed above).
      return null;
  }
};

/** Whether `key` names a refresh `refreshOf` makes; any other does nothing. */
export const isRefreshKey = (key: string): boolean =>
  key === "all" ||
  key === "devices" ||
  key.startsWith("project:") ||
  key.startsWith("conversation:");

/** The span a refresh of `key` runs in (`refreshKeyOf`'s keys): one name per kind, never an ID. */
export const refreshSpanOf = (key: string): string =>
  key === "all"
    ? "mend.gateway.refresh_all"
    : key === "devices"
      ? "mend.gateway.check_devices"
      : key.startsWith("project:")
        ? "mend.gateway.refresh_project"
        : "mend.gateway.refresh_conversation";
