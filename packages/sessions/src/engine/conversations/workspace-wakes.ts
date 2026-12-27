import {
  type SessionNotFoundError,
  type ProjectNotFoundError,
  SessionExecutorsRepo,
  SessionsRepo,
  SessionProcessesRepo,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationSteersRepo,
  type ConversationTurnsRepo,
  type ConversationItemsRepo,
  type ConversationRequestsRepo,
  type ConversationTerminalTurnsRepo,
  type ConversationProtocolStateRepo,
  ProjectRepositories,
  type ProjectsRepo,
  type OrganizationSettingsRepo,
  type BoatKeysRepo,
  type UserDotfilesRepo,
  type UserGitAuthorRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type AgentMemoryRepo,
  type SecretFilesRepo,
  type McpServersRepo,
  type DopplerRepo,
  type ScreensRepo,
  type ServicesRepo,
  type WorktreesRepo,
  type RemovalFencesRepo,
  type SessionHistoryRepo,
  type ImportedConversationsRepo,
  type ReferencesRepo,
  type ProjectMountsRepo,
  type ProjectLinksRepo,
  type SessionRepositoriesRepo,
  type OrganizationsRepo,
  type FoldersRepo,
  type InstanceRolesRepo,
  type ProjectEnvironmentRepo,
  type ProjectSecretsRepo,
  type ProjectClusterBindingsRepo,
  type ProjectServiceRecipesRepo,
  type HarnessLayoutsRepo,
  type SessionChannelTokensRepo,
  type HotWorkspacesRepo,
  type UserAgentLoginsRepo,
  type SetupRunsRepo,
  type ServiceForwardsRepo,
  type SessionRunsRepo,
  type SessionPagesRepo,
  type ServiceObservationsRepo,
  type PreviewsRepo,
  type WorktreeChangesRepo,
  type CheckpointsRepo,
  type EventPublisher,
  type SessionGitOpsRepo,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type PreviewControlsRepo,
  type LinuxIdentitiesRepo,
  type SharedConversationsRepo,
  type ExecutorRetirementsRepo,
  type AgentMemoryHomesRepo,
  type SessionRollbacksRepo,
  type CaptureRetentionRepo,
  type SessionLaunchRecordsRepo,
  type SessionLifecycleRepo,
  type SessionListsRepo,
  type SessionCaptureDrainsRepo,
  type SessionCaptureObservationsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionRecoveryReadsRepo,
} from "@mend/db";
import { type SessionId } from "@mend/domain";
import {
  type Session,
  workspaceWakeLaunchId,
  type HistoryAdmissionRefusedError,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  type SealantPlatformError,
  asSealantUser,
  type PersonLayoutPlatform,
  type SealantPlatformServices,
} from "@mend/sealant";
import {
  type DeploymentConfig,
  type DotfilesStore,
  type SourcePolicy,
  type SecretCipher,
  type MendKeys,
  type AgentBridge,
} from "@mend/store";
import { Effect, Cause, Context, Layer } from "effect";

import { type AccessPolicyStore, type AccessPolicies } from "../../access-policy.ts";
import { type CaptureRuntime, type CaptureDrainPolicy } from "../../capture-runtime.ts";
import { type DotfilesResolveError, type DotfilesCloner } from "../../dotfiles.ts";
import { type ForwardAdapter } from "../../forward.ts";
import { type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import {
  type HarnessStateIOError,
  type HarnessStateCommandError,
  type HarnessStateNotFoundError,
  type HarnessStateInvalidError,
} from "../../harness-state.ts";
import { type WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import { type LaunchSlot } from "../../launch-admission.ts";
import { type ProtocolHost } from "../../protocol-host.ts";
import type { ProtocolTurns } from "../../protocol-host/turns.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import { type ServiceHost } from "../../service-host.ts";
import { type PreviewUrls } from "../../service-launch.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { type SessionSocketHost } from "../../session-socket.ts";
import { type WorkspaceCaller } from "../../workspace-caller.ts";
import { type WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import { type WorktreeReads } from "../../worktree-reads.ts";
import { workspaceMissing } from "../capture.ts";
import { HOLD_LAUNCH } from "../conversations.ts";
import { ProcessWatch } from "../drains/process-watch.ts";
import { LegacyBenchReadOnlyError, type SessionLaunchSetupError } from "../errors.ts";
import { launchEndWords } from "../launches/fresh-launch-state.ts";
import { FreshLaunches } from "../launches/fresh-launch.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { WorkspaceFiles } from "../provisioning/workspace-files.ts";
import { type EngineRefusal } from "../refusals.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";

/** A session's workspace started without its agent: woken for a preview or a file, or held for a person. */
export interface WorkspaceWakesShape {
  /** Bring back only the workspace and an attachable, non-holding wake shell. */
  readonly wakeWorkspace: (
    sessionId: SessionId,
    options: {
      readonly reason: "screen" | "preview" | "rollback" | "files" | "git";
      readonly runsAs?: string;
    },
  ) => Effect.Effect<
    Session,
    | SessionNotFoundError
    | ProjectNotFoundError
    | SealantPlatformError
    | LegacyBenchReadOnlyError
    | HarnessStateIOError
    | DotfilesResolveError
    | HarnessStateCommandError
    | HarnessStateNotFoundError
    | HarnessStateInvalidError
    | EngineRefusal
    | SessionLaunchSetupError
    | HistoryAdmissionRefusedError
  >;
  /**
   * A workspace held for its owner with no agent (`HOLD_LAUNCH`), run under the session's
   * launch gate (`holdWorkspace` below). Only a session nothing was ever launched for is held,
   * under the account's slot; any other is answered as it stands, its agent untouched. A hold
   * that fails, or is refused a slot, settles the session `failed`: the gate rules out
   * anything else launching it meanwhile.
   */
  readonly holdWorkspace: (
    sessionId: SessionId,
    slot: LaunchSlot,
  ) => Effect.Effect<
    Session,
    | SessionNotFoundError
    | ProjectNotFoundError
    | SealantPlatformError
    | LegacyBenchReadOnlyError
    | HarnessStateIOError
    | DotfilesResolveError
    | HarnessStateCommandError
    | HarnessStateNotFoundError
    | HarnessStateInvalidError
    | EngineRefusal
    | SessionLaunchSetupError
    | HistoryAdmissionRefusedError
  >;
}

/** A session's workspace started without its agent: woken for a preview or a file, or held for a person. */
export class WorkspaceWakes extends Context.Service<WorkspaceWakes, WorkspaceWakesShape>()(
  "@mend/sessions/engine/conversations/WorkspaceWakes",
) {
  static readonly make: Effect.Effect<
    WorkspaceWakesShape,
    never,
    | WorkspaceFiles
    | ProcessWatch
    | FreshLaunches
    | SessionExecutorsRepo
    | SessionsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    const sessionExecutors = yield* SessionExecutorsRepo;
    const sessions = yield* SessionsRepo;
    const processes = yield* SessionProcessesRepo;
    const { workspaceForSupportingProcess } = yield* WorkspaceFiles;
    const { settleSession } = yield* ProcessWatch;
    const { launchInternal } = yield* FreshLaunches;

    /**
     * Whether nothing was ever launched for the session: it never settled, nothing opened a
     * workspace, a run or a PTY for it or asked for an executor, and it has no process.
     */
    const neverLaunched = Effect.fnUntraced(function* (session: Session) {
      if (
        session.status !== "starting" ||
        session.settledAt !== null ||
        session.sealantWorkspaceId !== null ||
        session.sealantRunId !== null ||
        session.sealantSessionId !== null ||
        (yield* sessionExecutors.executorCreateOf(session.id)) !== null
      ) {
        return false;
      }
      return (yield* processes.listForSession(session.id)).length === 0;
    });

    /**
     * A workspace held for its owner with no agent (`HOLD_LAUNCH`), run under the session's
     * launch gate (`holdWorkspace` below). Only a session nothing was ever launched for is held,
     * under the account's slot; any other is answered as it stands, its agent untouched. A hold
     * that fails, or is refused a slot, settles the session `failed`: the gate rules out
     * anything else launching it meanwhile.
     */
    const holdWorkspace = Effect.fnUntraced(function* (sessionId: SessionId, slot: LaunchSlot) {
      const session = yield* sessions.byId(sessionId);
      if (!(yield* neverLaunched(session))) return session;
      const held = yield* slot.take(launchInternal(sessionId, HOLD_LAUNCH)).pipe(
        Effect.tapCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : settleSession(sessionId, "failed", launchEndWords(Cause.squash(cause))).pipe(
                Effect.ignore({
                  log: "Warn",
                  message: "session engine: settle session failed; skipped",
                }),
              ),
        ),
      );
      if (held !== null) return held;
      yield* settleSession(sessionId, "failed", `hold failed: ${slot.refused}`).pipe(
        Effect.ignore({ log: "Warn", message: "session engine: settle session failed; skipped" }),
      );
      return yield* sessions.byId(sessionId);
    });

    /** Bring back only the workspace and an attachable, non-holding wake shell. */
    const wakeWorkspace = Effect.fn("SessionEngine.wakeWorkspace")(function* (
      sessionId: SessionId,
      options: {
        readonly reason: "screen" | "preview" | "rollback" | "files" | "git";
        readonly runsAs?: string;
      },
    ) {
      const session = yield* sessions.byId(sessionId);
      const starter = options.runsAs ?? session.ownerUserId;
      const launch = () =>
        launchInternal(sessionId, {
          ...HOLD_LAUNCH,
          launchCorrelationId: workspaceWakeLaunchId(options.reason, crypto.randomUUID()),
          protocolAuthor: starter,
        });
      yield* workspaceForSupportingProcess(session).pipe(
        Effect.catchTags({
          SessionNotLiveError: launch,
          SealantPlatformError: (error) =>
            workspaceMissing(error) ? launch() : Effect.fail(error),
        }),
        asSealantUser(starter),
      );
      return yield* sessions.byId(sessionId);
    });

    return WorkspaceWakes.of({ wakeWorkspace, holdWorkspace });
  });
  static readonly layerNoDeps: Layer.Layer<
    WorkspaceWakes,
    never,
    | WorkspaceFiles
    | ProcessWatch
    | FreshLaunches
    | SessionExecutorsRepo
    | SessionsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    WorkspaceWakes,
    never,
    | ProtocolHost
    | ProtocolTurns
    | HarnessLayoutConfig
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SealantPlatformServices
    | ResourceStatusReads
    | CaptureDrainPolicy
    | BoatKeysRepo
    | UserDotfilesRepo
    | UserGitAuthorRepo
    | DotfilesStore
    | DotfilesCloner
    | SkillsRepo
    | PiProfilesRepo
    | SecretFilesRepo
    | McpServersRepo
    | DopplerRepo
    | ScreensRepo
    | ServicesRepo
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
    | PersonLayoutPlatform
    | ResourceRuntime
    | SessionChannelTokensRepo
    | HotWorkspacesRepo
    | UserAgentLoginsRepo
    | SetupRunsRepo
    | ServiceForwardsRepo
    | SessionRepository
    | SessionRunsRepo
    | SessionPagesRepo
    | ServiceObservationsRepo
    | ServiceHost
    | WorktreeChangesRepo
    | WorktreeReads
    | CheckpointsRepo
    | MendKeys
    | AgentBridge
    | EventPublisher
    | WorkspaceCaller
    | WorkspaceHostUserNamespaces
    | WorkspaceGitHooks
    | SessionSocketHost
    | AccessPolicies
    | SessionGitOpsRepo
    | PreviewUrls
    | ForwardAdapter
    | OrganizationsRepo
    | OrganizationMembersRepo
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
    | SessionsRepo
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | SessionLifecycleRepo
    | SessionListsRepo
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
      Layer.provide(Layer.mergeAll(FreshLaunches.layer, ProcessWatch.layer, WorkspaceFiles.layer)),
    ),
  );
}
