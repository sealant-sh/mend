import { SessionId } from "@mend/domain";
import {
  ResourceDependencyStopped,
  SetupStepFailure,
  PreviewStartRefusal,
} from "@mend/domain/workbench";
import { Schema } from "effect";

/**
 * A resume the session does not take: its agent is already live (`agent-live`), or another launch
 * of it is still under way (`launch-under-way`). `message` is what the person reads.
 */
export class SessionResumeRefusedError extends Schema.TaggedError<SessionResumeRefusedError>()(
  "SessionResumeRefusedError",
  {
    sessionId: Schema.String,
    reason: Schema.Literals(["agent-live", "launch-under-way"]),
    message: Schema.String,
  },
) {}

/**
 * A replacement's executor that did not go because its final flush was not saved (decision 14):
 * kept, never lost, and the drain asks again. `outcome` is what the drain answered.
 */
export class ReplacementNotSavedError extends Schema.TaggedError<ReplacementNotSavedError>()(
  "ReplacementNotSavedError",
  { workspaceId: Schema.String, outcome: Schema.String, message: Schema.String },
) {}

/** A supporting process needs a current reachable workspace. */
export class SessionNotLiveError extends Schema.TaggedError<SessionNotLiveError>()(
  "SessionNotLiveError",
  {
    sessionId: Schema.String,
  },
) {}

export class NothingUnsavedError extends Schema.TaggedError<NothingUnsavedError>()(
  "NothingUnsavedError",
  { sessionId: Schema.String },
) {}

/**
 * A landing asked for the worktree as its executor holds it now, and the registered captures did
 * not catch up (`SessionEngine.landingCheckpoint`): the flush was refused, timed out or partial,
 * or nobody could say whether an executor still holds work. Nothing was checkpointed or landed.
 * `stopping`: a Stop was still saving and ending the executor, so nothing was asked of it; the
 * landing can be asked again once the session settles.
 */
export class CapturesBehindError extends Schema.TaggedError<CapturesBehindError>()(
  "CapturesBehindError",
  { worktreeId: Schema.String, attempts: Schema.Int, stopping: Schema.Boolean },
) {}

/**
 * Joining an existing worktree with a different base is refused — a durable
 * worktree is never silently re-based. Drop the base to join as it stands.
 */
export class WorktreeBaseConflictError extends Schema.TaggedError<WorktreeBaseConflictError>()(
  "WorktreeBaseConflictError",
  {
    worktreeId: Schema.String,
    name: Schema.String,
    requestedBase: Schema.String,
    baseRef: Schema.NullOr(Schema.String),
  },
) {}

/** A retired hidden bench remains reviewable but cannot start more work. */
export class LegacyBenchReadOnlyError extends Schema.TaggedError<LegacyBenchReadOnlyError>()(
  "LegacyBenchReadOnlyError",
  { sessionId: Schema.String },
) {}

/**
 * The operator's `harnessLayout` cannot apply (docs/adr/0016, decision 14): it is for a start that
 * creates its worktree, and an existing worktree keeps the layout it has.
 */
export class HarnessLayoutNotAppliedError extends Schema.TaggedError<HarnessLayoutNotAppliedError>()(
  "HarnessLayoutNotAppliedError",
  { message: Schema.String },
) {}

/**
 * A turn the session will not take from its author now (docs/adr/0016, decision 6): another
 * person's turn to an opencode session, or one from a sender whose own login for the harness is
 * not connected or needs reconnecting. Mend never runs it on the owner's login instead.
 */
/**
 * "Replace this workspace now" refused (docs/adr/0016, decision 14): not the change's owner, no
 * replacement waiting, or work in flight that is never stopped. In words a client shows as they
 * are.
 */
export class WorkspaceReplaceRefusedError extends Schema.TaggedError<WorkspaceReplaceRefusedError>()(
  "WorkspaceReplaceRefusedError",
  { sessionId: Schema.String, message: Schema.String },
) {}

/** The migration of an old shared home could not read what it needed; nothing was recorded. */
export class PreReleaseMigrationError extends Schema.TaggedError<PreReleaseMigrationError>()(
  "PreReleaseMigrationError",
  { worktreeId: Schema.String, message: Schema.String },
) {}

/**
 * Why a steerer's own login refused their turn (docs/adr/0016, decision 6): the harness's
 * provider, and whether they have none connected, one that needs reconnecting (expired or
 * revoked), or several with none chosen. A client offers the way to connect it from this, beside
 * the words.
 */
export const SteererLogin = Schema.Struct({
  provider: Schema.Literals(["claude", "codex", "antigravity"]),
  state: Schema.Literals(["missing", "invalid", "unchosen"]),
});

export type SteererLogin = typeof SteererLogin.Type;

export class SessionTurnRefusedError extends Schema.TaggedError<SessionTurnRefusedError>()(
  "SessionTurnRefusedError",
  {
    sessionId: Schema.String,
    message: Schema.String,
    /** Set when the sender's own login refused the turn. */
    login: Schema.optionalKey(SteererLogin),
  },
) {}

/** A workspace is held only in capture mode: the co-located store has no executor to hold. */
export class HoldUnsupportedError extends Schema.TaggedError<HoldUnsupportedError>()(
  "HoldUnsupportedError",
  { sessionId: Schema.String, message: Schema.String },
) {}

/** The session's harness cannot continue in the requested mode (`MODE_SWITCH_HARNESSES` only). */
export class ModeSwitchUnsupportedError extends Schema.TaggedError<ModeSwitchUnsupportedError>()(
  "ModeSwitchUnsupportedError",
  {
    sessionId: Schema.String,
    harness: Schema.String,
    to: Schema.String,
  },
) {}

/** The process id is unknown or does not identify a supporting shell. */
export class ShellProcessNotFoundError extends Schema.TaggedError<ShellProcessNotFoundError>()(
  "ShellProcessNotFoundError",
  {
    processId: Schema.String,
  },
) {}

/** A supporting shell label is empty, too long, or already used by a live sibling. */
export class ShellLabelError extends Schema.TaggedError<ShellLabelError>()("ShellLabelError", {
  processId: Schema.String,
  message: Schema.String,
}) {}

/** The process id is unknown, ended, or not a Service. */
export class ServiceNotFoundError extends Schema.TaggedError<ServiceNotFoundError>()(
  "ServiceNotFoundError",
  {
    processId: Schema.String,
  },
) {}

/**
 * The supervised command ended before its port ever answered. `setupFailed`: its plan's `[setup]`
 * step did not finish, and `message` was written from these facts.
 */
export class ServiceStartError extends Schema.TaggedError<ServiceStartError>()(
  "ServiceStartError",
  {
    message: Schema.String,
    resourceStopped: Schema.optional(ResourceDependencyStopped),
    setupFailed: Schema.optional(SetupStepFailure),
  },
) {}

/**
 * A recipe start still waiting on a dependency when its request's hold ran out: Mend goes on with
 * it, and its progress says where it stands.
 */
export class ServiceStartUnderWayError extends Schema.TaggedError<ServiceStartUnderWayError>()(
  "ServiceStartUnderWayError",
  {
    message: Schema.String,
  },
) {}

/**
 * A request-triggered start that did not give a running attempt (ADR 0017). `detail` is for logs
 * and is never shown to a browser.
 */
export class PreviewStartRefused extends Schema.TaggedError<PreviewStartRefused>()(
  "PreviewStartRefused",
  {
    reason: PreviewStartRefusal,
    detail: Schema.optional(Schema.String),
    resourceStopped: Schema.optional(ResourceDependencyStopped),
  },
) {}

/**
 * The caller's claim on a new launch refused it (its budgets, ADR 0017): nothing started. A
 * caller that joined someone else's claim asks again with its own.
 */
export class PreviewStartDeclined extends Schema.TaggedError<PreviewStartDeclined>()(
  "PreviewStartDeclined",
  {},
) {}

/** A custom-image setup command exited nonzero — the launch fails rather than run half-prepared. */
export class SessionLaunchSetupError extends Schema.TaggedError<SessionLaunchSetupError>()(
  "SessionLaunchSetupError",
  {
    sessionId: Schema.String,
    command: Schema.String,
    message: Schema.String,
  },
) {}

/** Why a repository was not added; `message` is what the person reads. */
export class RepositoryAddError extends Schema.TaggedError<RepositoryAddError>()(
  "RepositoryAddError",
  {
    sessionId: SessionId,
    reason: Schema.Literals([
      "own-project",
      "unknown-project",
      "not-visible",
      "bad-name",
      "name-taken",
      "worktree-taken",
      "no-origin",
      "not-live",
      "private-project",
      "store-credentials",
    ]),
    message: Schema.String,
  },
) {}
