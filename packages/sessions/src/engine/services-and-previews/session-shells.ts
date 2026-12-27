import {
  type SessionNotFoundError,
  type ProjectNotFoundError,
  type ScreenDisplaysFullError,
  whileAdmitted,
  SessionsRepo,
  SessionProcessesRepo,
  SessionProcessObservationsRepo,
  RemovalFencesRepo,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationSteersRepo,
  type ConversationTurnsRepo,
  type ConversationItemsRepo,
  type ConversationRequestsRepo,
  type ConversationTerminalTurnsRepo,
  type ConversationProtocolStateRepo,
  type ServicesRepo,
  type PreviewsRepo,
  type ProjectServiceRecipesRepo,
  type HarnessLayoutsRepo,
  type OrganizationSettingsRepo,
  type SessionChannelTokensRepo,
  type UserAgentLoginsRepo,
  type OrganizationsRepo,
  type SessionHistoryRepo,
  type UserGitAuthorRepo,
  type BoatKeysRepo,
  type UserDotfilesRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type AgentMemoryRepo,
  type SecretFilesRepo,
  type McpServersRepo,
  type DopplerRepo,
  type ScreensRepo,
  ProjectRepositories,
  type ProjectsRepo,
  type WorktreesRepo,
  type ImportedConversationsRepo,
  type ReferencesRepo,
  type ProjectMountsRepo,
  type ProjectLinksRepo,
  type SessionRepositoriesRepo,
  type FoldersRepo,
  type InstanceRolesRepo,
  type ProjectEnvironmentRepo,
  type ProjectSecretsRepo,
  type ProjectClusterBindingsRepo,
  type HotWorkspacesRepo,
  type SetupRunsRepo,
  type ServiceForwardsRepo,
  type SessionRunsRepo,
  type SessionPagesRepo,
  type ServiceObservationsRepo,
  type WorktreeChangesRepo,
  type CheckpointsRepo,
  type EventPublisher,
  type SessionGitOpsRepo,
  type MessageSettingsRepo,
  type OrganizationMembersRepo,
  type PreviewControlsRepo,
  type ExecutorRetirementsRepo,
  type LinuxIdentitiesRepo,
  type SharedConversationsRepo,
  type AgentMemoryHomesRepo,
  type SessionRollbacksRepo,
  type CaptureRetentionRepo,
  type SessionExecutorsRepo,
  type SessionLaunchRecordsRepo,
  type SessionListsRepo,
  type SessionCaptureDrainsRepo,
  type SessionCaptureObservationsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionLifecycleRepo,
  type SessionRecoveryReadsRepo,
  type SessionControlEventsRepo,
} from "@mend/db";
import {
  type SessionId,
  SealantWorkspaceId,
  SealantRunId,
  type SessionProcessId,
} from "@mend/domain";
import {
  keyAnswers,
  type SessionProcess,
  type HistoryAdmissionRefusedError,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  type SealantPlatformError,
  forkSealantBackground,
  type PersonLayoutPlatform,
  type SealantPlatformServices,
  SealantProcesses,
} from "@mend/sealant";
import {
  type DeploymentConfig,
  type DotfilesStore,
  type SourcePolicy,
  type SecretCipher,
  type MendKeys,
  type AgentBridge,
} from "@mend/store";
import { Effect, Scope, Clock, Context, Layer } from "effect";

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
import { type ProtocolHost } from "../../protocol-host.ts";
import type { ProtocolTurns } from "../../protocol-host/turns.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import { type ScreenNeedsPersonError } from "../../screen-process.ts";
import { type ServiceHost } from "../../service-host.ts";
import { type PreviewUrls } from "../../service-launch.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { type SessionSocketHost } from "../../session-socket.ts";
import { type WorkspaceCaller } from "../../workspace-caller.ts";
import { type WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import { type WorktreeReads } from "../../worktree-reads.ts";
import { WorkspaceWakes } from "../conversations/workspace-wakes.ts";
import { ProcessWatch } from "../drains/process-watch.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import {
  LegacyBenchReadOnlyError,
  ShellProcessNotFoundError,
  ShellLabelError,
  SessionNotLiveError,
  type SessionLaunchSetupError,
} from "../errors.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { ExecutorWiring } from "../executors/wiring.ts";
import { interactiveShellArgv } from "../launches/launch-plan.ts";
import { ModeSwitches } from "../launches/mode-switch.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { PersonDeliveries } from "../provisioning/person-delivery.ts";
import { WorkspaceFiles } from "../provisioning/workspace-files.ts";
import { WorkspaceRetiringError, type EngineRefusal } from "../refusals.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { SessionWords } from "../session-words.ts";
import { isLegacyBench } from "../workspace-services.ts";
import { ProcessExits } from "../workspace-services/process-exits.ts";
import { TerminalTurns } from "../workspace-services/terminal-turns.ts";

/** A session's shells and its screen: opened and renamed as the owner, and the terminal clients and typing a person's attachments report. */
export interface SessionShellsShape {
  readonly openShell: (
    sessionId: SessionId,
    openedBy?: string,
  ) => Effect.Effect<
    SessionProcess,
    | LegacyBenchReadOnlyError
    | SessionNotFoundError
    | SealantPlatformError
    | SessionNotLiveError
    | EngineRefusal
    | HistoryAdmissionRefusedError
  >;
  readonly wakeScreen: (
    sessionId: SessionId,
  ) => Effect.Effect<
    void,
    | SessionNotFoundError
    | DotfilesResolveError
    | SealantPlatformError
    | HarnessStateIOError
    | HarnessStateCommandError
    | ProjectNotFoundError
    | HarnessStateNotFoundError
    | HarnessStateInvalidError
    | EngineRefusal
    | SessionLaunchSetupError
    | LegacyBenchReadOnlyError
    | SessionNotLiveError
    | ScreenDisplaysFullError
    | ScreenNeedsPersonError
    | HistoryAdmissionRefusedError
  >;
  readonly renameShell: (
    processId: SessionProcessId,
    requestedLabel: string,
  ) => Effect.Effect<SessionProcess, ShellProcessNotFoundError | ShellLabelError>;
  /**
   * One of the owner's terminals open on a terminal agent, for as long as the scope lasts
   * (the terminal route's socket). The last one to close starts the grace.
   */
  readonly terminalClient: (processId: SessionProcessId) => Effect.Effect<void, never, Scope.Scope>;
  readonly personTyped: (processId: SessionProcessId, typedAt: Date) => Effect.Effect<boolean>;
}

/** A session's shells and its screen: opened and renamed as the owner, and the terminal clients and typing a person's attachments report. */
export class SessionShells extends Context.Service<SessionShells, SessionShellsShape>()(
  "@mend/sessions/engine/services-and-previews/SessionShells",
) {
  static readonly make: Effect.Effect<
    SessionShellsShape,
    never,
    | Scope.Scope
    | SealantPlatformServices
    | RemovalFencesRepo
    | SessionWords
    | ExecutorLayouts
    | ExecutorWiring
    | WorkspaceFiles
    | PersonDeliveries
    | ProcessExits
    | TerminalTurns
    | SessionReconciles
    | ProcessWatch
    | ModeSwitches
    | WorkspaceWakes
    | SessionsRepo
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const scope = yield* Effect.scope;
    const sealantProcesses = yield* SealantProcesses;
    const sessions = yield* SessionsRepo;
    const processes = yield* SessionProcessesRepo;
    const sessionProcessObservations = yield* SessionProcessObservationsRepo;
    const removalFences = yield* RemovalFencesRepo;
    const { resourceEnvOf } = yield* SessionWords;
    const { retirementRefusalFor } = yield* ExecutorLayouts;
    const { renewWorkspaceLease } = yield* ExecutorWiring;
    const { workspaceForSupportingProcess } = yield* WorkspaceFiles;
    const { startAsPerson } = yield* PersonDeliveries;
    const { closeProcessPty } = yield* ProcessExits;
    const { terminalClients, terminalClosedAt, returnsPending, terminalTypedAt } =
      yield* TerminalTurns;
    const { reconcileSession } = yield* SessionReconciles;
    const { watchProcess, screenProcess } = yield* ProcessWatch;
    const { returnLater } = yield* ModeSwitches;
    const { wakeWorkspace } = yield* WorkspaceWakes;

    const openShellBody = Effect.fn("SessionEngine.openShell")(function* (
      sessionId: SessionId,
      openedBy?: string,
    ) {
      const session = yield* sessions.byId(sessionId);
      if (isLegacyBench(session)) {
        return yield* new LegacyBenchReadOnlyError({ sessionId });
      }
      const workspace = yield* workspaceForSupportingProcess(session);
      // Nothing new starts in an executor being replaced; a shell is the launcher's or nobody's
      // while it is marked (docs/adr/0016, decision 14).
      const retired = yield* retirementRefusalFor(
        SealantWorkspaceId.make(workspace.id),
        openedBy ?? session.ownerUserId,
      );
      if (retired !== null) {
        return yield* new WorkspaceRetiringError({ message: retired });
      }
      const existing = yield* processes.listForSession(sessionId);
      const shellNumber =
        existing.reduce((largest, process) => {
          if (process.kind !== "shell" || process.label === null) return largest;
          const match = /^shell (\d+)$/.exec(process.label);
          const value = match?.[1] === undefined ? 0 : Number(match[1]);
          return Number.isSafeInteger(value) ? Math.max(largest, value) : largest;
        }, 0) + 1;
      // The image stamped at launch names the login shell this tab should run.
      const shellArgv = interactiveShellArgv(session.workspaceImage);
      // A shell runs as the person who opened it (docs/adr/0016, decision 1).
      const startAs = yield* startAsPerson(
        session,
        workspace,
        Effect.succeed(openedBy ?? session.ownerUserId),
        "shell",
      );
      const resourceEnv = yield* resourceEnvOf(session, workspace, openedBy ?? null, false);
      const shellEnv = { ...resourceEnv, ...startAs?.env };
      const pty = yield* sealantProcesses.openSession(workspace.id, shellArgv, {
        ...(startAs === null ? {} : { user: startAs.user }),
        ...(Object.keys(shellEnv).length === 0 ? {} : { env: shellEnv }),
      });
      const shellWorkspaceId = session.sealantWorkspaceId ?? SealantWorkspaceId.make(workspace.id);
      const shellProcess = yield* processes
        .create({
          sessionId,
          sealantWorkspaceId: shellWorkspaceId,
          sealantSessionId: pty.id,
          sealantRunId: SealantRunId.make(pty.runId),
          kind: "shell",
          label: `shell ${shellNumber}`,
          argv: shellArgv,
          // Recorded as an agent's is (docs/adr/0016, decision 1): the person it runs as.
          runsAs: startAs === null ? null : (openedBy ?? session.ownerUserId),
        })
        .pipe(
          Effect.onError(() =>
            closeProcessPty(shellWorkspaceId, pty.id).pipe(
              Effect.ignore({
                log: "Debug",
                message: "session engine: close process pty failed; skipped",
              }),
            ),
          ),
        );
      yield* renewWorkspaceLease(sessionId, shellProcess.sealantWorkspaceId);
      // A shell rejoining a settled session's retained workspace makes it idle again.
      yield* reconcileSession(sessionId, { sweep: false });
      yield* forkSealantBackground(watchProcess(shellProcess), scope);
      return shellProcess;
    });

    // A shell opens on the platform before its row exists: admitted first (0166), so a removal
    // that marks the session's worktree meanwhile reads it as starting.
    const openShell: SessionShellsShape["openShell"] = (sessionId, openedBy) =>
      whileAdmitted(removalFences, sessionId, openShellBody(sessionId, openedBy));

    const renameShell = Effect.fnUntraced(function* (
      processId: SessionProcessId,
      requestedLabel: string,
    ) {
      const shell = yield* processes.byId(processId);
      if (shell === null || shell.kind !== "shell" || shell.exitedAt !== null) {
        return yield* new ShellProcessNotFoundError({ processId });
      }
      const label = requestedLabel.trim();
      if (label.length === 0 || label.length > 64) {
        return yield* new ShellLabelError({
          processId,
          message: "A shell label must contain between 1 and 64 characters.",
        });
      }
      const siblings = yield* processes.listForSession(shell.sessionId);
      if (
        siblings.some(
          (process) =>
            process.id !== processId &&
            process.kind === "shell" &&
            process.exitedAt === null &&
            process.label === label,
        )
      ) {
        return yield* new ShellLabelError({
          processId,
          message: `A live shell named "${label}" already exists in this session.`,
        });
      }
      yield* processes.setLabel(processId, label);
      return (yield* processes.byId(processId)) ?? shell;
    });

    const wakeScreen = Effect.fn("SessionEngine.wakeScreen")(function* (sessionId: SessionId) {
      yield* wakeWorkspace(sessionId, { reason: "screen" });
      yield* screenProcess.start(sessionId);
    });

    /**
     * One of the owner's terminals open on a terminal agent, for as long as the scope lasts
     * (the terminal route's socket). The last one to close starts the grace.
     */
    const terminalClient = (processId: SessionProcessId) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          terminalClients.set(processId, (terminalClients.get(processId) ?? 0) + 1);
          terminalClosedAt.delete(processId);
          returnsPending.delete(processId);
        }),
        () =>
          Effect.suspend(() => {
            const left = (terminalClients.get(processId) ?? 1) - 1;
            if (left > 0) {
              terminalClients.set(processId, left);
              return Effect.void;
            }
            terminalClients.delete(processId);
            terminalClosedAt.set(processId, clock.currentTimeMillisUnsafe());
            return Effect.asVoid(returnLater(processId));
          }),
      );

    const personTyped = Effect.fnUntraced(function* (processId: SessionProcessId, typedAt: Date) {
      // A line typed and not sent holds a message from the composer (SLNT-1235).
      const before = terminalTypedAt.get(processId);
      if (before === undefined || before.getTime() < typedAt.getTime())
        terminalTypedAt.set(processId, typedAt);
      const process = yield* processes.byId(processId);
      if (
        process === null ||
        process.kind !== "agent-pty" ||
        !keyAnswers(process.waiting, typedAt)
      ) {
        return false;
      }
      if (
        !(yield* sessionProcessObservations.setWaiting(
          process.id,
          process.sessionId,
          process.waiting,
          null,
        ))
      ) {
        return false;
      }
      yield* reconcileSession(process.sessionId, { sweep: false }).pipe(Effect.orDie);
      return true;
    });

    return SessionShells.of({ openShell, wakeScreen, renameShell, terminalClient, personTyped });
  });
  static readonly layerNoDeps: Layer.Layer<
    SessionShells,
    never,
    | SealantPlatformServices
    | RemovalFencesRepo
    | SessionWords
    | ExecutorLayouts
    | ExecutorWiring
    | WorkspaceFiles
    | PersonDeliveries
    | ProcessExits
    | TerminalTurns
    | SessionReconciles
    | ProcessWatch
    | ModeSwitches
    | WorkspaceWakes
    | SessionsRepo
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    SessionShells,
    never,
    | SessionControlEventsRepo
    | SealantPlatformServices
    | WorkspaceCaller
    | ProtocolHost
    | ProtocolTurns
    | ServicesRepo
    | ProjectServiceRecipesRepo
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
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
    | ResourceRuntime
    | HotWorkspacesRepo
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
    | PreviewUrls
    | ForwardAdapter
    | EventPublisher
    | WorkspaceGitHooks
    | SessionSocketHost
    | WorkspaceHostUserNamespaces
    | AccessPolicies
    | SessionGitOpsRepo
    | MessageSettingsRepo
    | OrganizationMembersRepo
    | OrganizationsRepo
    | PreviewsRepo
    | PreviewControlsRepo
    | HarnessLayoutsRepo
    | ExecutorRetirementsRepo
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | SessionRollbacksRepo
    | CaptureRetentionRepo
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | SessionListsRepo
    | SessionCaptureDrainsRepo
    | SessionCaptureObservationsRepo
    | SessionExecutorEvidenceRepo
    | SessionsRepo
    | SessionLifecycleRepo
    | ConversationDispatchRepo
    | ConversationAdmissionsRepo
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
          WorkspaceFiles.layer,
          PersonDeliveries.layer,
          ExecutorLayouts.layer,
          SessionWords.layer,
          ProcessExits.layer,
          ExecutorWiring.layer,
          SessionReconciles.layer,
          ProcessWatch.layer,
          WorkspaceWakes.layer,
          TerminalTurns.layer,
          ModeSwitches.layer,
        ),
      ),
    ),
  );
}
