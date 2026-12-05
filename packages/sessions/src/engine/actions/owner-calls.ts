
import type { SessionId } from "@mend/domain";
import { withInteractiveSealant } from "@mend/sealant";
import { Effect } from "effect";
import { SessionResumeRefusedError } from "../errors.ts";
import type { SessionBusyError } from "../refusals.ts";

/**
 * A resume refused because the session's agent is live or another launch of it is under way,
 * with the resume's own tag; any other busy session as it is.
 */
export const resumeRefusalOf = (
  sessionId: SessionId,
  error: SessionBusyError,
): SessionResumeRefusedError | SessionBusyError =>
  error.reason === "agent-live" || error.reason === "launch-under-way"
    ? new SessionResumeRefusedError({ sessionId, reason: error.reason, message: error.message })
    : error;

export const interactive =
  <Args extends Array<unknown>, A, E, R>(call: (...args: Args) => Effect.Effect<A, E, R>) =>
  (...args: Args) =>
    call(...args).pipe(withInteractiveSealant);
