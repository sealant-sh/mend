import {
  whileAdmitted,
  RemovalFencesRepo,
  SessionProcessesRepo,
  type SessionNotFoundError,
  type ScreenDisplaysFullError,
  type ProjectNotFoundError,
  ProjectRepositories,
  type ProjectsRepo,
  type WorktreesRepo,
  type SessionRunsRepo,
  type PreviewsRepo,
  type HarnessLayoutsRepo,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationSteersRepo,
  type ConversationTurnsRepo,
  type ConversationItemsRepo,
  type ConversationRequestsRepo,
  type ConversationTerminalTurnsRepo,
  type ConversationProtocolStateRepo,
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
  type SessionsRepo,
  type OrganizationSettingsRepo,
  type MessageSettingsRepo,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type PreviewControlsRepo,
  type LinuxIdentitiesRepo,
  type SharedConversationsRepo,
  type ExecutorRetirementsRepo,
  type AgentMemoryHomesRepo,
  type SessionRollbacksRepo,
  type CaptureRetentionRepo,
  type SessionListsRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorsRepo,
  type SessionLaunchRecordsRepo,
  type SessionLifecycleRepo,
  type SessionCaptureObservationsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionRecoveryReadsRepo,
  type SessionControlEventsRepo,
} from "@mend/db";
import type { SessionId, SessionProcessId } from "@mend/domain";
import type {
  SessionProcess,
  ScreenEndReason,
  Screen,
  HistoryAdmissionRefusedError,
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
import { Effect, Layer, Context, type Scope } from "effect";

import type { AccessPolicyStore, AccessPolicies } from "../../access-policy.ts";
import type { CaptureDrainPolicy, CaptureRuntime } from "../../capture-runtime.ts";
import type { DotfilesResolveError, DotfilesCloner } from "../../dotfiles.ts";
import type { ForwardAdapter } from "../../forward.ts";
import type { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import type { HarnessStateError } from "../../harness-state.ts";
import type { WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import type { ProtocolHost } from "../../protocol-host.ts";
import type { ProtocolTurns } from "../../protocol-host/turns.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import type { ScreenNeedsPersonError } from "../../screen-process.ts";
import type { ScreenPasswords } from "../../screen/passwords.ts";
import type { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import type { SessionSocketHost } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { LaunchRegistry } from "../capture/launch-registry.ts";
import { ProcessWatch } from "../drains/process-watch.ts";
import type {
  SessionNotLiveError,
  LegacyBenchReadOnlyError,
  SessionLaunchSetupError,
  ShellProcessNotFoundError,
  ShellLabelError,
} from "../errors.ts";
import { LaunchGating } from "../launches/gate.ts";
import { ProcessOwnership } from "../launches/process-ownership.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { SessionPrincipals } from "../principals.ts";
import type { EngineRefusal } from "../refusals.ts";
import { SessionShells } from "../services-and-previews/session-shells.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";

/** A person's shells and screen in a session's workspace, each run as the session's owner. */
export interface TerminalActionsShape {
  /**
   * One of the owner's terminals open on a terminal agent, while the scope lasts (SLNT-1235).
   * Once the last one closes, a session taken over from a conversation goes back to being one
   * after a grace, at a turn boundary.
   */
  readonly terminalClient: (processId: SessionProcessId) => Effect.Effect<void, never, Scope.Scope>;
  /**
   * The second pane (docs/SESSION-SERVICES.md): a shell PTY in the
   * session's live workspace, beside the agent — same repo, same
   * dependencies, same network. Its process record is a workspace lease;
   * attach through the TTY route with `?process=<id>`.
   */
  readonly openShell: (
    sessionId: SessionId,
    /** Who opened it: in a person-layout executor it runs as them (docs/adr/0016). */
    openedBy?: string,
  ) => Effect.Effect<
    SessionProcess,
    | SessionNotFoundError
    | SessionNotLiveError
    | LegacyBenchReadOnlyError
    | SealantPlatformError
    | EngineRefusal
    | HistoryAdmissionRefusedError
  >;
  /**
   * The session's screen (ADR 0020): Xvnc on the session's display, as its person, recorded as a
   * `screen` process. Idempotent: a live screen this process started is answered as it is.
   */
  readonly startScreen: (
    sessionId: SessionId,
  ) => Effect.Effect<
    Screen,
    | SessionNotFoundError
    | SessionNotLiveError
    | SealantPlatformError
    | EngineRefusal
    | ScreenDisplaysFullError
    | ScreenNeedsPersonError
    | HistoryAdmissionRefusedError
  >;
  /**
   * Wake the workspace and start its screen, with no agent process or turn (ADR 0020).
   * Concurrent wakes wait their turn and read the workspace and screen again, starting each once.
   */
  readonly wakeScreen: (
    sessionId: SessionId,
  ) => Effect.Effect<
    void,
    | SessionNotFoundError
    | SessionNotLiveError
    | LegacyBenchReadOnlyError
    | ProjectNotFoundError
    | SealantPlatformError
    | EngineRefusal
    | HarnessStateError
    | SessionLaunchSetupError
    | DotfilesResolveError
    | ScreenDisplaysFullError
    | ScreenNeedsPersonError
    | HistoryAdmissionRefusedError
  >;
  /** Ends the session's screen for `reason`; one already ended, or never started, is left. */
  readonly stopScreen: (sessionId: SessionId, reason: ScreenEndReason) => Effect.Effect<void>;
  /** The live screen's passwords, held only by the process that started or rekeyed it. */
  readonly screenPasswords: (sessionId: SessionId) => Effect.Effect<ScreenPasswords | null>;
  /**
   * A live screen an earlier process started, signed for again with fresh passwords its person
   * writes over the old, so it keeps running; false when that could not be done.
   */
  readonly rekeyScreen: (sessionId: SessionId) => Effect.Effect<boolean>;
  /** Stop one supporting shell process group. Repeating a completed stop is idempotent. */
  readonly stopShell: (
    processId: SessionProcessId,
  ) => Effect.Effect<SessionProcess, ShellProcessNotFoundError>;
  /** Rename one live supporting shell inside its owning session. */
  readonly renameShell: (
    processId: SessionProcessId,
    label: string,
  ) => Effect.Effect<SessionProcess, ShellProcessNotFoundError | ShellLabelError>;
  /**
   * The person typed into this process's terminal at `typedAt` (G4): a terminal agent that asked
   * for their permission or answer before then has it, so that wait clears; true when one did
   * (`keyAnswers`). A wait that opened after the key stays. Keys in a shell clear nothing.
   */
  readonly personTyped: (
    processId: SessionProcessId,
    typedAt: Date,
  ) => Effect.Effect<boolean, HistoryAdmissionRefusedError>;
}

/** A person's shells and screen in a session's workspace, each run as the session's owner. */
export class TerminalActions extends Context.Service<TerminalActions, TerminalActionsShape>()(
  "@mend/sessions/engine/actions/TerminalActions",
) {
  static readonly make: Effect.Effect<
    TerminalActionsShape,
    never,
    | SessionShells
    | RemovalFencesRepo
    | SessionPrincipals
    | LaunchRegistry
    | ProcessWatch
    | LaunchGating
    | ProcessOwnership
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    const { terminalClient } = yield* SessionShells;
    const processes = yield* SessionProcessesRepo;
    const removalFences = yield* RemovalFencesRepo;
    const { owned } = yield* SessionPrincipals;
    const { screenPasswords } = yield* LaunchRegistry;
    const { screenProcess, stopShell } = yield* ProcessWatch;
    const { detached, queuedLaunch } = yield* LaunchGating;
    const { ownedByProcess } = yield* ProcessOwnership;
    const { openShell, wakeScreen, renameShell, personTyped } = yield* SessionShells;

    return TerminalActions.of({
      terminalClient,

      openShell: (sessionId, openedBy) =>
        owned(sessionId)(openShell(sessionId, openedBy)).pipe(withInteractiveSealant),
      startScreen: (sessionId) =>
        owned(sessionId)(
          whileAdmitted(removalFences, sessionId, screenProcess.start(sessionId)),
        ).pipe(withInteractiveSealant),
      wakeScreen: (sessionId) =>
        detached(owned(sessionId)(queuedLaunch(sessionId)(wakeScreen(sessionId)))).pipe(
          withInteractiveSealant,
        ),
      stopScreen: (sessionId, reason) =>
        owned(sessionId)(screenProcess.stop(sessionId, reason)).pipe(withInteractiveSealant),
      screenPasswords: (sessionId) => Effect.sync(() => screenPasswords.of(sessionId)),
      rekeyScreen: (sessionId) =>
        owned(sessionId)(screenProcess.rekey(sessionId)).pipe(withInteractiveSealant),
      stopShell: (processId) =>
        ownedByProcess(processId)(stopShell(processId)).pipe(withInteractiveSealant),
      renameShell: (processId, label) => ownedByProcess(processId)(renameShell(processId, label)),
      personTyped: (processId, typedAt) =>
        Effect.gen(function* () {
          const process = yield* processes.byId(processId);
          return process === null
            ? false
            : yield* whileAdmitted(
                removalFences,
                process.sessionId,
                personTyped(processId, typedAt),
              );
        }),
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    TerminalActions,
    never,
    | SessionShells
    | RemovalFencesRepo
    | SessionPrincipals
    | LaunchRegistry
    | ProcessWatch
    | LaunchGating
    | ProcessOwnership
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    TerminalActions,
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
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | ExecutorRetirementsRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | SessionRollbacksRepo
    | CaptureRetentionRepo
    | SessionListsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | SessionLifecycleRepo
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
          SessionShells.layer,
          SessionPrincipals.layer,
          SessionShells.layer,
          ProcessWatch.layer,
          LaunchGating.layer,
          LaunchRegistry.layer,
          ProcessOwnership.layer,
        ),
      ),
    ),
  );
}
