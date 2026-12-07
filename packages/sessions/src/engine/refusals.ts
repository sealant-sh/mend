import { Schema } from "effect";

/**
 * Mend's own refusals and failures in the session engine: the session, its conversation or its
 * worktree said no, or a step Mend runs in the workspace did not finish. A failure the platform
 * answered stays a `SealantPlatformError`, as do the refusals `byWorkspaceCreator` makes, which
 * stand in for the platform's own inside the `SealantPlatformServices` it decorates.
 *
 * Each carries a `reason` a caller matches on and a `message` the person reads as it is. Clients
 * see that message unchanged (the routes answer every one of these as a `StoreFailure`).
 */

const cause = Schema.optionalKey(Schema.Defect());

/**
 * The session, its conversation or its worktree is held by other work right now, so nothing new
 * started. It goes once that work ends: another launch of the session (`launch-under-way`), its
 * live agent (`agent-live`), a run still open (`run-open`), another session's executor holding the
 * worktree (`worktree-leased`), another start or a waiting turn holding the conversation
 * (`conversation-held`, `conversation-taken`), or an executor Mend cannot yet say is gone
 * (`executor-create-unresolved`, `executor-paused`, `executor-unknown`).
 */
export class SessionBusyError extends Schema.TaggedError<SessionBusyError>()("SessionBusyError", {
  reason: Schema.Literals([
    "launch-under-way",
    "agent-live",
    "run-open",
    "worktree-leased",
    "conversation-held",
    "conversation-taken",
    "executor-create-unresolved",
    "executor-paused",
    "executor-unknown",
  ]),
  message: Schema.String,
  cause,
}) {}

/**
 * The previous workspace, or the executor a launch claimed, holds captures not yet saved: nothing
 * started over it. Resume once it saves, or discard unsaved and stop.
 */
export class CapturesNotSavedError extends Schema.TaggedError<CapturesNotSavedError>()(
  "CapturesNotSavedError",
  { message: Schema.String },
) {}

/**
 * The executor is marked to retire or is being replaced (docs/adr/0016, decision 14): only its
 * launcher starts anything in it, and nobody while it is replaced.
 */
export class WorkspaceRetiringError extends Schema.TaggedError<WorkspaceRetiringError>()(
  "WorkspaceRetiringError",
  { message: Schema.String },
) {}

/**
 * The session was stopped while its launch was starting (`starting`), waiting for the previous
 * session in its worktree (`worktree-wait`), or waiting for the previous workspace to save
 * (`relaunch`): nothing launched.
 */
export class LaunchCancelledError extends Schema.TaggedError<LaunchCancelledError>()(
  "LaunchCancelledError",
  {
    reason: Schema.Literals(["starting", "worktree-wait", "relaunch"]),
    message: Schema.String,
  },
) {}

/**
 * A launch, follow-up or turn refused before anything ran: a harness layout Mend cannot run
 * (`harness-layout`), a person's login that is missing (`person-login`), a native fork it cannot
 * make (`native-fork`), an opencode session from before the release (`opencode-pre-release`), a
 * host that refuses user namespaces (`host-user-namespaces`), nobody to run it as
 * (`no-one-to-run-as`), or a terminal start by someone other than the owner
 * (`terminal-owner-only`).
 */
export class LaunchRefusedError extends Schema.TaggedError<LaunchRefusedError>()(
  "LaunchRefusedError",
  {
    reason: Schema.Literals([
      "harness-layout",
      "person-login",
      "native-fork",
      "opencode-pre-release",
      "host-user-namespaces",
      "no-one-to-run-as",
      "terminal-owner-only",
      "compute-placement",
    ]),
    message: Schema.String,
    cause,
  },
) {}

/**
 * A step Mend runs in the workspace to start the session did not finish, so the session did not
 * start half prepared: a person's logins or user, a secret file set aside, the pi profile, the
 * agent's memory, the harness home, opencode's in-app login, capture 0, the conversation's
 * saved files, or the session's project, which could not be read.
 */
export class LaunchStepFailedError extends Schema.TaggedError<LaunchStepFailedError>()(
  "LaunchStepFailedError",
  {
    reason: Schema.Literals([
      "login-not-written",
      "user-not-made",
      "secret-files-not-set-aside",
      "pi-profile-not-delivered",
      "agent-memory-not-handed-over",
      "harness-home-not-placed",
      "opencode-login-not-removed",
      "capture-zero-not-registered",
      "conversation-not-placed",
      "project-unread",
    ]),
    message: Schema.String,
    cause,
  },
) {}

/**
 * The agent's protocol process failed an operation (`failed`), or did not take the turn it was
 * given (`not-live`).
 */
export class ProtocolProcessError extends Schema.TaggedError<ProtocolProcessError>()(
  "ProtocolProcessError",
  {
    reason: Schema.Literals(["failed", "not-live"]),
    message: Schema.String,
    cause,
  },
) {}

/** The harness has no command Mend knows for what was asked of it (a follow-up, a resume). */
export class HarnessUnsupportedError extends Schema.TaggedError<HarnessUnsupportedError>()(
  "HarnessUnsupportedError",
  { harness: Schema.String, message: Schema.String, cause },
) {}

/**
 * A mode switch between conversation and terminal that did not happen, and why: no saved state
 * to continue from (`nothing-saved`), state Mend could not read (`state-unreadable`) or that
 * changed under it (`state-changed`), a capture that could not be taken (`capture-unavailable`,
 * `capture-incomplete`), a process that did not stop (`conversation-not-stopped`), or a terminal
 * that did not open (`terminal-not-opened`). `message` says what was left running.
 */
export class ModeSwitchFailedError extends Schema.TaggedError<ModeSwitchFailedError>()(
  "ModeSwitchFailedError",
  {
    reason: Schema.Literals([
      "nothing-saved",
      "state-unreadable",
      "state-changed",
      "capture-unavailable",
      "capture-incomplete",
      "conversation-not-stopped",
      "terminal-not-opened",
    ]),
    message: Schema.String,
    cause,
  },
) {}

/**
 * A conversation not handed over to its next sender's process. `not-now`: the hand-over found at
 * the stop that it should not happen yet, and the turn keeps waiting. Every other reason is a
 * hand-over that failed, with nothing started for the sender.
 */
export class HandOverFailedError extends Schema.TaggedError<HandOverFailedError>()(
  "HandOverFailedError",
  {
    reason: Schema.Literals([
      "not-now",
      "backing-off",
      "harness-unsupported",
      "process-not-stopped",
      "not-staged",
      "conversation-missing",
      "conversation-busy",
      "login-not-released",
      "not-exchanged",
      "failed",
    ]),
    message: Schema.String,
    cause,
  },
) {}

/**
 * Mend did not see something stop, so it went no further: the platform did not answer for the
 * workspace (`workspace-unanswered`) or has not ended it (`workspace-not-ended`), or a Service's
 * running attempt did not stop (`service-attempt-running`).
 */
export class StopNotObservedError extends Schema.TaggedError<StopNotObservedError>()(
  "StopNotObservedError",
  {
    reason: Schema.Literals([
      "workspace-unanswered",
      "workspace-not-ended",
      "service-attempt-running",
    ]),
    message: Schema.String,
  },
) {}

/** Every refusal and failure of Mend's own the engine answers with. */
export type EngineRefusal =
  | SessionBusyError
  | CapturesNotSavedError
  | WorkspaceRetiringError
  | LaunchCancelledError
  | LaunchRefusedError
  | LaunchStepFailedError
  | ProtocolProcessError
  | HarnessUnsupportedError
  | ModeSwitchFailedError
  | HandOverFailedError
  | StopNotObservedError;

const ENGINE_REFUSAL_TAGS: ReadonlySet<string> = new Set<EngineRefusal["_tag"]>([
  "SessionBusyError",
  "CapturesNotSavedError",
  "WorkspaceRetiringError",
  "LaunchCancelledError",
  "LaunchRefusedError",
  "LaunchStepFailedError",
  "ProtocolProcessError",
  "HarnessUnsupportedError",
  "ModeSwitchFailedError",
  "HandOverFailedError",
  "StopNotObservedError",
]);

/** Whether `error` is one of the engine's own refusals, by its tag. */
export const isEngineRefusal = <E>(error: E): error is Extract<E, EngineRefusal> =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  typeof error._tag === "string" &&
  ENGINE_REFUSAL_TAGS.has(error._tag);

/** A launch refused because another launch of the session is still under way. */
export const LAUNCH_UNDER_WAY_WORDS =
  "starting · a launch of this session is already under way · nothing new started";

export const launchUnderWayError = () =>
  new SessionBusyError({ reason: "launch-under-way", message: LAUNCH_UNDER_WAY_WORDS });

/** Whether `error` is the engine's refusal for a session whose agent is already live. */
export const isAgentLive = (error: unknown): boolean =>
  error instanceof SessionBusyError && error.reason === "agent-live";

/** Whether `error` is the engine's refusal for a launch of the session still under way. */
export const isLaunchUnderWay = (error: unknown): boolean =>
  error instanceof SessionBusyError && error.reason === "launch-under-way";

/** Whether `error` is a hand-over that should not happen yet: its turn keeps waiting. */
export const isHandOverNotNow = (error: unknown): boolean =>
  error instanceof HandOverFailedError && error.reason === "not-now";
