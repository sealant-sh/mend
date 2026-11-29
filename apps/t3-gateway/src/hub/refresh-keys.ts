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
      return pointer.sessionId === undefined ? null : `conversation:${pointer.sessionId}`;
    // A device revoked, or the account removed from its organization.
    case "user":
      return pointer.facet === "devices" ? "devices" : pointer.facet === "access" ? "all" : null;
    case "organization":
    case "resync":
      return "all";
    default:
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
