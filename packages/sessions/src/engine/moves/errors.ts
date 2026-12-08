import { SessionId } from "@mend/domain";
import { Schema } from "effect";

export const SessionMoveRefusalReason = Schema.Literals([
  "not-owner",
  "capture-disabled",
  "not-running",
  "turn-in-progress",
  "already-moving",
  "target-unavailable",
  "shared-worktree-personal-node",
  "sibling-sessions-active",
  "drain-failed",
]);
export type SessionMoveRefusalReason = typeof SessionMoveRefusalReason.Type;

export class SessionMoveRefusedError extends Schema.TaggedError<SessionMoveRefusedError>()(
  "SessionMoveRefusedError",
  {
    sessionId: SessionId,
    reason: SessionMoveRefusalReason,
    message: Schema.String,
  },
) {}
