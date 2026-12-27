import {
  whileAdmitted,
  RemovalFencesRepo,
  ConversationAdmissionsRepo,
  SessionsRepo,
  type SessionNotFoundError,
  type ProjectNotFoundError,
  ProjectRepositories,
  type ProjectsRepo,
  type WorktreesRepo,
  type SessionRunsRepo,
  type SessionProcessesRepo,
  type PreviewsRepo,
  type HarnessLayoutsRepo,
  type HotWorkspacesRepo,
  type AgentMemoryRepo,
  type ServiceForwardsRepo,
  type SetupRunsRepo,
  type CheckpointsRepo,
  type WorktreeChangesRepo,
  type InstanceRolesRepo,
  type ServicesRepo,
  type OrganizationsRepo,
  type SessionChannelTokensRepo,
  type UserAgentLoginsRepo,
  type SessionHistoryRepo,
  type UserGitAuthorRepo,
  type BoatKeysRepo,
  type UserDotfilesRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type SecretFilesRepo,
  type McpServersRepo,
  type DopplerRepo,
  type ScreensRepo,
  type ImportedConversationsRepo,
  type ReferencesRepo,
  type ProjectMountsRepo,
  type ProjectLinksRepo,
  type SessionRepositoriesRepo,
  type FoldersRepo,
  type ProjectEnvironmentRepo,
  type ProjectSecretsRepo,
  type ProjectClusterBindingsRepo,
  type ProjectServiceRecipesRepo,
  type SessionPagesRepo,
  type ServiceObservationsRepo,
  type EventPublisher,
  type SessionGitOpsRepo,
  type OrganizationSettingsRepo,
  type MessageSettingsRepo,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type PreviewControlsRepo,
  type ExecutorRetirementsRepo,
  type SharedConversationsRepo,
  type LinuxIdentitiesRepo,
  type AgentMemoryHomesRepo,
  type SessionRollbacksRepo,
  type CaptureRetentionRepo,
  type SessionLaunchRecordsRepo,
  type SessionLifecycleRepo,
  type SessionListsRepo,
  type SessionExecutorsRepo,
  type SessionCaptureDrainsRepo,
  type SessionCaptureObservationsRepo,
  type SessionExecutorEvidenceRepo,
  type ConversationDispatchRepo,
  type ConversationItemsRepo,
  type ConversationProtocolStateRepo,
  type ConversationRequestsRepo,
  type ConversationSteersRepo,
  type ConversationTerminalTurnsRepo,
  type ConversationTurnsRepo,
  type SessionRecoveryReadsRepo,
  type SessionControlEventsRepo,
} from "@mend/db";
import type { SessionId } from "@mend/domain";
import {
  WAITING_TURN_IN_TERMINAL,
  type Session,
  type LaunchStart,
  type ProtocolHarnessUnsupportedError,
  type ServiceStopCause,
  type HistoryAdmissionRefusedError,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  withInteractiveSealant,
  type SealantPlatformError,
  type PersonLayoutPlatform,
  type SealantPlatformServices,
} from "@mend/sealant";
import type {
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
  DeploymentConfig,
} from "@mend/store";
import { Effect, Layer, Context, type Fiber } from "effect";

import type { AccessPolicyStore, AccessPolicies } from "../../access-policy.ts";
import type { CaptureDrainPolicy, CaptureRuntime } from "../../capture-runtime.ts";
import type { DotfilesResolveError, DotfilesCloner } from "../../dotfiles.ts";
import type { ForwardAdapter } from "../../forward.ts";
import type { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import type { HarnessStateError } from "../../harness-state.ts";
import type { WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import type {
  LaunchAdmission,
  SessionMovedOnError,
  SessionAgentLiveError,
  LaunchSlot,
} from "../../launch-admission.ts";
import type { ProtocolHost } from "../../protocol-host.ts";
import type { ProtocolTurns } from "../../protocol-host/turns.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import type { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import type { SessionSocketHost } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { SessionGates } from "../capture/session-gates.ts";
import { SessionLiveness } from "../conversation-state/session-liveness.ts";
import { ConversationMessages } from "../conversations/conversation-messages.ts";
import { WorkspaceWakes } from "../conversations/workspace-wakes.ts";
import {
  HoldUnsupportedError,
  type LegacyBenchReadOnlyError,
  type SessionLaunchSetupError,
  type SessionNotLiveError,
  type SessionResumeRefusedError,
  type ModeSwitchUnsupportedError,
  type WorkspaceReplaceRefusedError,
  type NothingUnsavedError,
} from "../errors.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { FreshLaunches } from "../launches/fresh-launch.ts";
import { LaunchGating } from "../launches/gate.ts";
import { ModeSwitches } from "../launches/mode-switch.ts";
import { ProtocolLaunches } from "../launches/protocol-launch.ts";
import { StopRuns } from "../launches/stop-runs.ts";
import { SessionStops } from "../launches/stop.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { SessionPrincipals } from "../principals.ts";
import { Retirements } from "../recovery/retirements.ts";
import { SessionDiscards } from "../recovery/session-discards.ts";
import type { EngineRefusal } from "../refusals.ts";
import type { StopSessionReach, CaptureDiscardResult } from "../service.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import { interactive, resumeRefusalOf } from "./owner-calls.ts";

/** A session's launches and stops as a person asks for them: one launch at a time, detached from the caller, each run as the session's owner. */
export interface LaunchActionsShape {
  /**
   * Run `effect` for as long as the engine runs, not as long as its caller: a caller that goes
   * away (a client that disconnected, an answer window that passed) leaves it running, and the
   * engine's shutdown interrupts it. The fiber is returned to join or to leave.
   */
  readonly detach: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<Fiber.Fiber<A, E>>;
  /**
   * Whether a launch verb (launch, resume, mode switch, follow-up) is under way for the session in
   * this process. A resumed session keeps its settled row until its agent runs; the API reads
   * it as `starting` meanwhile, and a second launch verb is refused (`session_starting`; a
   * public launch, in its own terms: `launch-admission.ts`).
   */
  readonly launchUnderWay: (sessionId: SessionId) => boolean;
  /**
   * Waits until no launch of the session is under way, however the one under way ends; at
   * once when none is. A message sent during a resume another request started waits here,
   * then goes into the session that resume brought back.
   */
  readonly awaitLaunch: (sessionId: SessionId) => Effect.Effect<void>;
  /**
   * Waits until a conversation launch of the session is under way here, from its admission; at
   * once when one is. A message sent from then on waits on the server for that launch's agent
   * (SLNT-1237, SLNT-1666), so a request that resumed the session for a message answers here
   * rather than once the workspace is up.
   */
  readonly awaitConversationStart: (sessionId: SessionId) => Effect.Effect<void>;
  /**
   * The supervised launch (SDK 0.7.0): a workspace mounting the session's
   * worktree, an interactive PTY session running `argv` inside it, and
   * supervision attached — the record begins here. Every launch verb runs detached from its
   * caller (`detach`): a caller that goes away mid-launch never cuts it between the agent's
   * start and its process row (alpha 2026-09-30: a session whose agent ran read `starting`).
   */
  readonly launch: (
    sessionId: SessionId,
    argv: ReadonlyArray<string>,
    /**
     * What it may launch over (SLNT-167), checked once the launch holds the gate. Omitted:
     * `Restart`, a live agent's workspace stopped and replaced as it always was.
     */
    admission?: LaunchAdmission,
  ) => Effect.Effect<
    Session,
    | SessionNotFoundError
    | LegacyBenchReadOnlyError
    | ProjectNotFoundError
    | SealantPlatformError
    | EngineRefusal
    | HarnessStateError
    | SessionLaunchSetupError
    | DotfilesResolveError
    | SessionMovedOnError
    | SessionAgentLiveError
    | HistoryAdmissionRefusedError
  >;
  /** Launch a supported harness as a structured byte protocol over a Sealant pipe session. */
  readonly launchProtocol: (
    sessionId: SessionId,
    start: LaunchStart,
    author: string | null,
    launchCorrelationId?: string | null,
    forceFreshWorkspace?: boolean,
    /** As `launch`'s; a live protocol agent is refused even on `Restart` (`session_active`). */
    admission?: LaunchAdmission,
  ) => Effect.Effect<
    Session,
    | SessionNotFoundError
    | LegacyBenchReadOnlyError
    | ProjectNotFoundError
    | SealantPlatformError
    | EngineRefusal
    | HarnessStateError
    | SessionLaunchSetupError
    | DotfilesResolveError
    | ProtocolHarnessUnsupportedError
    | SessionMovedOnError
    | SessionAgentLiveError
    | HistoryAdmissionRefusedError
  >;
  /**
   * Launch the exact approved Review instruction with a durable process correlation. `author`
   * is who sent the review comments: the turn is theirs, so automatic landing (docs/adr/0007)
   * never takes it for the owner's unless it is.
   */
  readonly launchFollowUp: (
    sessionId: SessionId,
    instruction: string,
    launchCorrelationId: string,
    author: string | null,
  ) => Effect.Effect<
    Session,
    | SessionNotFoundError
    | SessionNotLiveError
    | LegacyBenchReadOnlyError
    | ProjectNotFoundError
    | SealantPlatformError
    | EngineRefusal
    | HarnessStateError
    | SessionLaunchSetupError
    | DotfilesResolveError
    | HistoryAdmissionRefusedError
  >;
  /**
   * End every live agent process of the session (close its PTY, settle its run). Shells
   * survive a stop that ended a live agent — you may be sitting in one — and the session
   * reads `idle` while they hold the workspace; a stop with NO live agent left is aimed at
   * the session itself and closes the shells too, so an orphan shell can never hold a
   * stopped session open. Services keep their own lifecycle; `stopServices` is their verb.
   * `summary` is what the settled session reads instead of the harness's own; the idle stop
   * passes `idle · stopped after 15 min · reply to resume`. A person's Stop session is
   * `stopSession`, which runs this first.
   */
  readonly stop: (
    sessionId: SessionId,
    summary?: string | null,
  ) => Effect.Effect<void, SessionNotFoundError>;
  /**
   * A person's Stop session (docs/adr/0026, decision 7): `stop`, so the session's work is
   * captured and saved as every stop saves it; then, when no other session in its workspace is
   * running (`stopSessionReach`), every live Service and shell in that workspace stops, and the
   * workspace ends as after its last lease, saved first. When another session is running there,
   * only the session stops. The look comes after the session's own agent has ended, so two
   * Stops at once in one workspace cannot both leave it running. Answers what it found then.
   */
  readonly stopSession: (
    sessionId: SessionId,
    cause: ServiceStopCause,
  ) => Effect.Effect<StopSessionReach, SessionNotFoundError>;
  /** What a Stop session of this session would do now: the read the Stop dialog is built from. */
  readonly stopSessionReach: (
    sessionId: SessionId,
  ) => Effect.Effect<StopSessionReach, SessionNotFoundError>;
  /**
   * Restore a stopped workspace with an attachable wake shell, no agent or turn.
   * A live workspace is reused. Concurrent launches refuse with `session_starting`.
   * Wake shells do not hold the idle stop; `runsAs` defaults to the session owner.
   */
  readonly wakeWorkspace: (
    sessionId: SessionId,
    options: {
      readonly reason: "screen" | "preview" | "rollback" | "files" | "git";
      readonly runsAs?: string;
    },
  ) => Effect.Effect<
    Session,
    | SessionNotFoundError
    | SessionNotLiveError
    | LegacyBenchReadOnlyError
    | ProjectNotFoundError
    | SealantPlatformError
    | EngineRefusal
    | HarnessStateError
    | SessionLaunchSetupError
    | DotfilesResolveError
    | HistoryAdmissionRefusedError
  >;
  /**
   * Rejoin a session as a continuous piece of work — harness- and
   * machine-agnostic. Same worktree, same change, same conversation: the
   * fresh workspace restores the saved harness state (a claude resume is
   * NATIVE, memory intact); resuming WITH a different harness carries the
   * conversation across as a distilled opening prompt (text is the
   * interchange format — native state never crosses harnesses).
   */
  readonly resumeSession: (
    sessionId: SessionId,
    harness: string | null,
    fresh?: boolean,
    callerUserId?: string | null,
    deviceId?: string | null,
  ) => Effect.Effect<
    Session,
    | SessionNotFoundError
    | SessionNotLiveError
    | LegacyBenchReadOnlyError
    | ProjectNotFoundError
    | SessionResumeRefusedError
    | SealantPlatformError
    | EngineRefusal
    | HarnessStateError
    | SessionLaunchSetupError
    | DotfilesResolveError
    | HistoryAdmissionRefusedError
  >;
  /** Hold a never-launched session with its owner's ordinary shell. */
  readonly holdWorkspace: (
    sessionId: SessionId,
    slot: LaunchSlot,
  ) => Effect.Effect<
    Session,
    | HoldUnsupportedError
    | SessionNotFoundError
    | SessionNotLiveError
    | LegacyBenchReadOnlyError
    | ProjectNotFoundError
    | SealantPlatformError
    | EngineRefusal
    | HarnessStateError
    | SessionLaunchSetupError
    | DotfilesResolveError
    | HistoryAdmissionRefusedError
  >;
  /**
   * Mode switch: end the live agent in the OTHER mode, backfill PTY-era history from the native
   * transcript into the durable conversation, and continue the same provider session in the
   * requested mode. Idempotent when already live in that mode; a settled session degrades to a
   * mode-aware resume.
   */
  readonly switchMode: (
    sessionId: SessionId,
    to: "protocol" | "pty",
    start: LaunchStart,
    author: string | null,
  ) => Effect.Effect<
    Session,
    | SessionNotFoundError
    | SessionNotLiveError
    | LegacyBenchReadOnlyError
    | ProjectNotFoundError
    | SealantPlatformError
    | EngineRefusal
    | HarnessStateError
    | SessionLaunchSetupError
    | DotfilesResolveError
    | ProtocolHarnessUnsupportedError
    | ModeSwitchUnsupportedError
    | HistoryAdmissionRefusedError
  >;
  /**
   * Whether any worktree may run per person (the flag on, or a layout recorded), from memory:
   * false means the API reads sessions without the per-person columns (live people, the
   * retirement), at no cost.
   */
  readonly personLayoutPossible: () => Effect.Effect<boolean>;
  /**
   * One pass over every live `shared` executor (decision 14): marked to retire when its
   * worktree's next launch would be `person`, and replaced on its own once nothing would stop
   * that anyone would miss and its final flush is saved. With `MEND_HARNESS_LAYOUT=shared` it does
   * nothing. Runs on its own heartbeat; exposed for deterministic ticks.
   */
  readonly sweepRetirements: () => Effect.Effect<void>;
  /**
   * "Replace this workspace now" (decision 14): the change's owner ends the executor's terminal
   * sessions (resumable), shells, Services, containers and processes Mend did not start, after a
   * saved final flush, and the worktree's next launch runs per person. Refused while an agent's
   * turn or background work is in flight. Returns once the replacement is under way.
   */
  readonly replaceWorkspaceNow: (
    sessionId: SessionId,
    actor: string,
    /** The `fingerprint` of the retirement the owner was shown: nothing else is ended. */
    seen: string,
  ) => Effect.Effect<void, SessionNotFoundError | WorkspaceReplaceRefusedError>;
  /**
   * The owner's "discard unsaved and stop" (docs/adr/0002, "Stop drains, then terminates"):
   * the one act that ends a workspace while captures are still pending. Only for a session
   * with a drain under way (`NothingUnsavedError` otherwise); the caller confirms and audits.
   */
  readonly discardUnsavedAndStop: (
    sessionId: SessionId,
    /** Who discarded it (the owner's display name), kept on the session's line. */
    discardedBy?: string | null,
  ) => Effect.Effect<
    CaptureDiscardResult,
    SessionNotFoundError | NothingUnsavedError | SealantPlatformError | EngineRefusal
  >;
  /**
   * Remove the session row once its workspace has gone: at once when it has no workspace or
   * the platform already ended it (`removed`); otherwise the request is recorded and the sweep
   * removes the row after the workspace goes — after its drain, in capture mode (`pending`).
   */
  readonly removeWhenStopped: (
    sessionId: SessionId,
  ) => Effect.Effect<"removed" | "pending", SessionNotFoundError>;
}

/** A session's launches and stops as a person asks for them: one launch at a time, detached from the caller, each run as the session's owner. */
export class LaunchActions extends Context.Service<LaunchActions, LaunchActionsShape>()(
  "@mend/sessions/engine/actions/LaunchActions",
) {
  static readonly make: Effect.Effect<
    LaunchActionsShape,
    never,
    | RemovalFencesRepo
    | SessionPrincipals
    | SessionGates
    | ExecutorLayouts
    | SessionLiveness
    | LaunchGating
    | FreshLaunches
    | ProtocolLaunches
    | StopRuns
    | SessionStops
    | ModeSwitches
    | ConversationMessages
    | WorkspaceWakes
    | Retirements
    | SessionDiscards
    | SessionsRepo
    | ConversationAdmissionsRepo
  > = Effect.gen(function* () {
    const conversations = yield* ConversationAdmissionsRepo;
    const sessions = yield* SessionsRepo;
    const removalFences = yield* RemovalFencesRepo;
    const { owned, capture, detach } = yield* SessionPrincipals;
    const { launchGate, stoppedDuringLaunch, awaitConversationStarting } = yield* SessionGates;
    const { layoutSteps } = yield* ExecutorLayouts;
    const { stopSessionReachOf } = yield* SessionLiveness;
    const { detached, admittedLaunch, oneLaunch, gatedLaunch } = yield* LaunchGating;
    const { launch } = yield* FreshLaunches;
    const { launchProtocol, resumeSession } = yield* ProtocolLaunches;
    const { stop } = yield* StopRuns;
    const { stopSession } = yield* SessionStops;
    const { switchMode } = yield* ModeSwitches;
    const { launchFollowUp } = yield* ConversationMessages;
    const { wakeWorkspace, holdWorkspace } = yield* WorkspaceWakes;
    const { sweepRetirements, replaceWorkspaceNow } = yield* Retirements;
    const { discardUnsavedAndStop, removeWhenStopped } = yield* SessionDiscards;

    return LaunchActions.of({
      detach,
      // A launch the owner stopped is not read as starting: the stop settled the session, and
      // the launch only stands down (RC 3: `starting` for minutes after `✓ stopped`, while
      // its image build ran on). A new launch waiting for that teardown does read starting.
      launchUnderWay: (sessionId) =>
        launchGate.waitingForRelease(sessionId) ||
        (launchGate.underWay(sessionId) && !stoppedDuringLaunch(sessionId)),
      awaitLaunch: (sessionId) => launchGate.runWhenFree(sessionId)(Effect.void),
      awaitConversationStart: awaitConversationStarting,
      launch: (sessionId, argv, admission) =>
        detached(
          owned(sessionId)(
            admittedLaunch(
              sessionId,
              admission,
            )(
              // The agent runs in a terminal: what waited for a conversation never goes to it.
              conversations
                .endWaitingTurns(sessionId, { status: "failed", error: WAITING_TURN_IN_TERMINAL })
                .pipe(Effect.andThen(launch(sessionId, argv, admission?.deviceId ?? null))),
            ),
          ),
        ).pipe(withInteractiveSealant),
      launchProtocol: (
        sessionId,
        start,
        author,
        launchCorrelationId,
        forceFreshWorkspace,
        admission,
      ) =>
        detached(
          owned(sessionId)(
            admittedLaunch(
              sessionId,
              admission,
            )(
              launchProtocol(
                sessionId,
                start,
                author,
                launchCorrelationId,
                forceFreshWorkspace,
                false,
                admission?.deviceId ?? null,
              ),
            ),
          ),
        ).pipe(withInteractiveSealant),
      launchFollowUp: (sessionId, instruction, launchCorrelationId, author) =>
        detached(
          owned(sessionId)(
            oneLaunch(sessionId)(
              launchFollowUp(sessionId, instruction, launchCorrelationId, author),
            ),
          ),
        ).pipe(withInteractiveSealant),
      stop: (sessionId, summary) =>
        owned(sessionId)(
          launchGate
            .cancelWaiting(sessionId)
            .pipe(Effect.andThen(stop(sessionId, summary ?? null))),
        ).pipe(withInteractiveSealant),
      stopSession: (sessionId, cause) =>
        owned(sessionId)(
          launchGate.cancelWaiting(sessionId).pipe(Effect.andThen(stopSession(sessionId, cause))),
        ).pipe(withInteractiveSealant),
      stopSessionReach: (sessionId) =>
        sessions.byId(sessionId).pipe(Effect.flatMap(stopSessionReachOf)),
      // Detached like the other launch verbs: a caller that goes away (a preview request whose
      // client hung up) only stops waiting, and the workspace it started still comes up.
      wakeWorkspace: (sessionId, options) =>
        detached(
          whileAdmitted(
            removalFences,
            sessionId,
            oneLaunch(sessionId)(wakeWorkspace(sessionId, options)),
          ),
        ).pipe(withInteractiveSealant),
      resumeSession: (sessionId, harness, fresh, callerUserId, deviceId) =>
        detached(
          owned(sessionId)(
            oneLaunch(sessionId)(
              resumeSession(
                sessionId,
                harness,
                fresh,
                null,
                callerUserId ?? null,
                deviceId ?? null,
              ),
            ),
          ),
        ).pipe(
          Effect.catchTag("SessionBusyError", (error) =>
            Effect.fail(resumeRefusalOf(sessionId, error)),
          ),
          withInteractiveSealant,
        ),
      // A hold that finds another launch verb under way answers the session as it stands, and
      // settles nothing: that launch is the session's.
      holdWorkspace: (sessionId, slot) =>
        Effect.gen(function* () {
          if (capture === null)
            return yield* new HoldUnsupportedError({
              sessionId,
              message:
                "this server keeps worktrees in the co-located store, where a workspace is not held without its agent · nothing was started",
            });
          return yield* detached(
            owned(sessionId)(
              gatedLaunch(sessionId, sessions.byId(sessionId))(holdWorkspace(sessionId, slot)),
            ),
          );
        }).pipe(withInteractiveSealant),
      switchMode: (sessionId, to, start, author) =>
        detached(
          owned(sessionId)(oneLaunch(sessionId)(switchMode(sessionId, to, start, author))),
        ).pipe(withInteractiveSealant),
      personLayoutPossible: () =>
        Effect.sync(() => capture !== null && layoutSteps.personPossible()),
      sweepRetirements: () => sweepRetirements(false),
      replaceWorkspaceNow: interactive(replaceWorkspaceNow),
      discardUnsavedAndStop: (sessionId, discardedBy) =>
        owned(sessionId)(discardUnsavedAndStop(sessionId, discardedBy)).pipe(
          withInteractiveSealant,
        ),
      removeWhenStopped: (sessionId) =>
        owned(sessionId)(removeWhenStopped(sessionId)).pipe(withInteractiveSealant),
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    LaunchActions,
    never,
    | RemovalFencesRepo
    | SessionPrincipals
    | SessionGates
    | ExecutorLayouts
    | SessionLiveness
    | LaunchGating
    | FreshLaunches
    | ProtocolLaunches
    | StopRuns
    | SessionStops
    | ModeSwitches
    | ConversationMessages
    | WorkspaceWakes
    | Retirements
    | SessionDiscards
    | SessionsRepo
    | ConversationAdmissionsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    LaunchActions,
    never,
    | SessionControlEventsRepo
    | SealantPlatformServices
    | ServicesRepo
    | ServiceForwardsRepo
    | ServiceHost
    | WorkspaceCaller
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | UserGitAuthorRepo
    | PersonLayoutPlatform
    | HarnessLayoutConfig
    | ResourceStatusReads
    | CaptureDrainPolicy
    | BoatKeysRepo
    | UserDotfilesRepo
    | DotfilesStore
    | DotfilesCloner
    | SkillsRepo
    | PiProfilesRepo
    | SecretFilesRepo
    | McpServersRepo
    | DopplerRepo
    | ScreensRepo
    | WorktreesRepo
    | RemovalFencesRepo
    | ImportedConversationsRepo
    | ReferencesRepo
    | ProjectMountsRepo
    | ProjectLinksRepo
    | SessionRepositoriesRepo
    | FoldersRepo
    | SourcePolicy
    | InstanceRolesRepo
    | AccessPolicyStore
    | ProjectEnvironmentRepo
    | ProjectSecretsRepo
    | ProjectClusterBindingsRepo
    | SecretCipher
    | ProjectServiceRecipesRepo
    | ResourceRuntime
    | HotWorkspacesRepo
    | SetupRunsRepo
    | SessionRepository
    | SessionRunsRepo
    | SessionPagesRepo
    | ServiceObservationsRepo
    | WorktreeChangesRepo
    | WorktreeReads
    | CheckpointsRepo
    | MendKeys
    | AgentBridge
    | PreviewUrls
    | EventPublisher
    | ForwardAdapter
    | ProtocolHost
    | ProtocolTurns
    | WorkspaceGitHooks
    | SessionSocketHost
    | MessageSettingsRepo
    | WorkspaceHostUserNamespaces
    | AccessPolicies
    | SessionGitOpsRepo
    | (
        | SessionsRepo
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | NetworkConfig
      )
    | OrganizationMembersRepo
    | OrganizationsRepo
    | PreviewsRepo
    | PreviewControlsRepo
    | HarnessLayoutsRepo
    | ExecutorRetirementsRepo
    | SharedConversationsRepo
    | LinuxIdentitiesRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | SessionRollbacksRepo
    | CaptureRetentionRepo
    | SessionLaunchRecordsRepo
    | SessionLifecycleRepo
    | SessionListsRepo
    | SessionExecutorsRepo
    | SessionCaptureDrainsRepo
    | SessionCaptureObservationsRepo
    | SessionExecutorEvidenceRepo
    | ConversationAdmissionsRepo
    | ConversationDispatchRepo
    | ConversationItemsRepo
    | ConversationProtocolStateRepo
    | ConversationRequestsRepo
    | ConversationSteersRepo
    | ConversationTerminalTurnsRepo
    | ConversationTurnsRepo
    | ProjectsRepo
    | SessionProcessesRepo
    | SessionProcessObservationsRepo
    | SessionRecoveryReadsRepo
    | ComputePlacement
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionGates.layer,
          LaunchGating.layer,
          SessionPrincipals.layer,
          FreshLaunches.layer,
          ProtocolLaunches.layer,
          ConversationMessages.layer,
          StopRuns.layer,
          SessionStops.layer,
          SessionLiveness.layer,
          WorkspaceWakes.layer,
          ModeSwitches.layer,
          ExecutorLayouts.layer,
          Retirements.layer,
          SessionDiscards.layer,
        ),
      ),
    ),
  );
}
