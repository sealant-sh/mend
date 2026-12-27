import type {
  OrganizationSettingsRepo,
  HotWorkspacesRepo,
  UserAgentLoginsRepo,
  AgentMemoryRepo,
  WorktreesRepo,
  UserGitAuthorRepo,
  McpServersRepo,
  DopplerRepo,
  SessionPagesRepo,
  ServicesRepo,
  ServiceObservationsRepo,
  PreviewsRepo,
  ProjectRepositories,
  ProjectsRepo,
  WorktreeChangesRepo,
  RemovalFencesRepo,
  CheckpointsRepo,
  SessionHistoryRepo,
  InstanceRolesRepo,
  BoatKeysRepo,
  UserDotfilesRepo,
  SkillsRepo,
  PiProfilesRepo,
  SecretFilesRepo,
  ImportedConversationsRepo,
  ReferencesRepo,
  ProjectMountsRepo,
  ProjectLinksRepo,
  SessionRepositoriesRepo,
  FoldersRepo,
  ProjectEnvironmentRepo,
  ProjectSecretsRepo,
  ProjectClusterBindingsRepo,
  ProjectServiceRecipesRepo,
  OrganizationMembersRepo,
  PreviewControlsRepo,
  ExecutorRetirementsRepo,
  HarnessLayoutsRepo,
  AgentMemoryHomesRepo,
  CaptureRetentionRepo,
  SessionExecutorsRepo,
  SessionCaptureDrainsRepo,
  SessionListsRepo,
  SessionCaptureObservationsRepo,
  SessionExecutorEvidenceRepo,
  ConversationAdmissionsRepo,
  ConversationTurnsRepo,
  SessionRecoveryReadsRepo,
} from "@mend/db";
import {
  type SessionOutcome,
  type SessionNotFoundError,
  SessionRunsRepo,
  SessionLifecycleRepo,
  SessionLaunchRecordsRepo,
  SessionsRepo,
  SessionProcessesRepo,
  SessionProcessObservationsRepo,
  ScreensRepo,
  ServiceForwardsRepo,
  SetupRunsRepo,
  SessionChannelTokensRepo,
  ConversationDispatchRepo,
  ConversationTerminalTurnsRepo,
  LinuxIdentitiesRepo,
  SharedConversationsRepo,
  type EventPublisher,
} from "@mend/db";
import { type SessionId, SealantWorkspaceId, type SessionProcessId } from "@mend/domain";
import { makeKeyedLocks } from "@mend/domain/keyed-locks";
import {
  isLiveAgentProcess,
  isAgentProcessKind,
  launchLogFailed,
  type SessionProcess,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import { SealantProcesses } from "@mend/sealant";
import { SealantWorkspaces } from "@mend/sealant";
import type { PersonLayoutPlatform, WorkspaceRef, SealantPlatformServices } from "@mend/sealant";
import { SealantPlatformError, forkSealantBackground } from "@mend/sealant";
import type {
  DeploymentConfig,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
} from "@mend/store";
import { inOwnTrace, traced, untraced } from "@mend/telemetry";
import { Effect, Context, Layer, Scope } from "effect";

import type { AccessPolicyStore } from "../../access-policy.ts";
import type { CaptureRuntime } from "../../capture-runtime.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import type { ForwardAdapter } from "../../forward.ts";
import type { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { processUserOf } from "../../harness-layout.ts";
import { ProtocolHost } from "../../protocol-host.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import { type ScreenProcess, makeScreenProcess } from "../../screen-process.ts";
import type { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { LaunchRegistry } from "../capture/launch-registry.ts";
import { type AgentEnd, type EndRecording, runIsGone, SUPERVISE_RETRY } from "../drains.ts";
import { ShellProcessNotFoundError, SessionNotLiveError } from "../errors.ts";
import { ExecutorEnds } from "../executors/executor-ends.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { ServiceLifecycles } from "../executors/service-lifecycles.ts";
import { SessionRunWrites } from "../executors/session-runs.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { PersonDeliveries } from "../provisioning/person-delivery.ts";
import { WorkspaceFiles } from "../provisioning/workspace-files.ts";
import { WorkspaceRetiringError, LaunchRefusedError } from "../refusals.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import { ProcessExits } from "../workspace-services/process-exits.ts";
import { AgentEnds } from "./agent-ends.ts";
import { SessionReconcileLink } from "./reconcile-link.ts";

/** What ProcessWatch offers the rest of the engine. */
export interface ProcessWatchShape {
  readonly settleSession: (
    sessionId: SessionId,
    outcome: SessionOutcome,
    summary: string | null,
  ) => Effect.Effect<void>;
  readonly releaseDisplayIfEnded: (sessionId: SessionId) => Effect.Effect<void>;
  readonly watchProcess: (shellProcess: SessionProcess) => Effect.Effect<void>;
  readonly endBrokenStart: <E, R>(
    agentProcess: SessionProcess,
    ptyId: string,
    end: AgentEnd,
    after: (recording: EndRecording) => Effect.Effect<void, E, R>,
    closed?: Effect.Effect<void>,
  ) => Effect.Effect<boolean, E | SessionNotFoundError, R>;
  readonly stopShell: (
    processId: SessionProcessId,
  ) => Effect.Effect<SessionProcess, ShellProcessNotFoundError>;
  readonly screenProcess: ScreenProcess<
    SessionNotFoundError | SealantPlatformError | SessionNotLiveError | WorkspaceRetiringError
  >;
  readonly reapWorkspaceProcesses: (workspaceId: SealantWorkspaceId) => Effect.Effect<void>;
}

/**
 * Watching a session's processes until they end, its screen, its shells, and the settle of the
 * session with its display.
 */
export class ProcessWatch extends Context.Service<ProcessWatch, ProcessWatchShape>()(
  "@mend/sessions/engine/drains/ProcessWatch",
) {
  static readonly make: Effect.Effect<
    ProcessWatchShape,
    never,
    | SessionPrincipals
    | Scope.Scope
    | SealantPlatformServices
    | LaunchRegistry
    | ProcessExits
    | ExecutorEnds
    | SessionReconcileLink
    | ProtocolHost
    | WorkspaceFiles
    | PersonDeliveries
    | ExecutorLayouts
    | ScreensRepo
    | ServiceLifecycles
    | AgentEnds
    | SessionRunWrites
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | SessionLifecycleRepo
    | SessionLaunchRecordsRepo
    | SessionsRepo
    | ConversationDispatchRepo
    | ConversationTerminalTurnsRepo
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const sealantWorkspaces = yield* SealantWorkspaces;
    const sealantProcesses = yield* SealantProcesses;
    const conversationDispatch = yield* ConversationDispatchRepo;
    const conversationTerminalTurns = yield* ConversationTerminalTurnsRepo;
    const protocolHost = yield* ProtocolHost;
    const sessionLifecycle = yield* SessionLifecycleRepo;
    const launchRecords = yield* SessionLaunchRecordsRepo;
    const sessions = yield* SessionsRepo;
    const processes = yield* SessionProcessesRepo;
    const processObservations = yield* SessionProcessObservationsRepo;
    const screens = yield* ScreensRepo;
    // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
    // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
    // reads one row here and runs as before.
    const linuxIdentities = yield* LinuxIdentitiesRepo;
    const sharedConversations = yield* SharedConversationsRepo;
    const { owned } = yield* SessionPrincipals;
    const { workspaceForSupportingProcess } = yield* WorkspaceFiles;
    const { startAsPerson } = yield* PersonDeliveries;
    const { closeFailed, markProcessExited, closeProcessPty, notStopped, stoppedAfterAll } =
      yield* ProcessExits;
    const { endWaitingOfSettled, settleRunsOfSettled, betweenLaunches } = yield* SessionRunWrites;
    const { observeAgentEnd, finishIfRecorded } = yield* AgentEnds;
    const { endServiceAttempt } = yield* ServiceLifecycles;
    const { reconcileSession } = yield* SessionReconcileLink;
    const { endOwnership } = yield* ExecutorEnds;
    const { screenPasswords } = yield* LaunchRegistry;
    const { retirementRefusalFor, layoutSteps, conversationSteps } = yield* ExecutorLayouts;

    const settleSession = Effect.fnUntraced(function* (
      sessionId: SessionId,
      outcome: SessionOutcome,
      summary: string | null,
    ) {
      // A launch that ends before its agent runs ends its log with the reason.
      if (outcome === "failed" && summary !== null) {
        yield* launchRecords.appendLaunchLogWhileStarting(sessionId, launchLogFailed(summary));
      }
      yield* sessionLifecycle.settle(sessionId, outcome, summary);
      yield* endWaitingOfSettled(sessionId, outcome);
      yield* settleRunsOfSettled(sessionId);
      yield* screenProcess.stop(sessionId, "session-stopped").pipe(owned(sessionId));
      yield* betweenLaunches(sessionId, releaseDisplayIfEnded(sessionId));
    });

    /**
     * A session that ended gives its display back (ADR 0020, "One display per session"): it
     * reads settled, and no agent of it still runs with the display in its env (one the fold
     * will reopen the session over). Only between the session's launches (review 2 of
     * mend#1209): a resume reserves the display and opens its process with it, so a release
     * decided before it and landing after would free a display the resumed session runs on.
     */
    const releaseDisplayIfEnded = Effect.fnUntraced(function* (sessionId: SessionId) {
      const screen = yield* screens.ofSession(sessionId);
      if (screen === null) return;
      const session = yield* sessions
        .byId(sessionId)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      if (session !== null && session.settledAt === null) return;
      if ((yield* processes.listForSession(sessionId)).some(isLiveAgentProcess)) return;
      yield* screenProcess.release(sessionId, screen.id).pipe(owned(sessionId));
    });

    /**
     * Any process's observed end, by kind: an agent process settles its run and the session
     * fold; a shell or Service attempt releases its lease (and a Service closes its forward).
     * Exit code null = the platform reported none (0.13.1 drops it on a clean exit) — for an
     * agent that reads as `completed`, and an open-workbench shell's exit never judges the work.
     */
    const endProcess = (
      ended: SessionProcess,
      how: "exited" | "stopped",
      exitCode: number | null,
    ) =>
      isAgentProcessKind(ended.kind)
        ? observeAgentEnd(
            ended,
            {
              how,
              exitCode,
              outcome:
                ended.kind !== "agent-protocol" &&
                (ended.harness === "shell" || exitCode === null || exitCode === 0)
                  ? "completed"
                  : "failed",
              summary: exitCode === null ? null : `exited with code ${exitCode}`,
            },
            finishIfRecorded(ended, "turn-boundary"),
            {
              letGo:
                ended.kind === "agent-protocol"
                  ? protocolHost
                      .detach(ended.id)
                      .pipe(
                        Effect.andThen(
                          conversationDispatch.cancelOpenForProcess(ended.id).pipe(Effect.orDie),
                        ),
                      )
                  : ended.kind === "agent-pty"
                    ? conversationTerminalTurns.settleTerminalTurns(ended.id)
                    : Effect.void,
            },
          ).pipe(
            Effect.asVoid,
            Effect.catchTag("SessionNotFoundError", () => Effect.void),
          )
        : ended.kind === "screen"
          ? markProcessExited(ended.id, how, exitCode).pipe(
              Effect.andThen(screenProcess.ended([ended], "process-exited")),
            )
          : endServiceAttempt(ended, how, exitCode).pipe(
              Effect.andThen(markProcessExited(ended.id, how, exitCode)),
              Effect.andThen(
                sessions.byId(ended.sessionId).pipe(
                  Effect.flatMap((latest) =>
                    reconcileSession(ended.sessionId, {
                      sweep:
                        ended.sealantWorkspaceId === null ||
                        latest.sealantWorkspaceId === ended.sealantWorkspaceId,
                    }),
                  ),
                  Effect.catchTag("SessionNotFoundError", () => Effect.void),
                ),
              ),
            );

    /**
     * Every PTY-backed process has the same watcher, whatever its kind: poll the PTY until it
     * ends, record the observed exit, and let `endProcess` do what the kind requires — an
     * agent settles its run and the session fold, a shell or Service releases its lease. A
     * status error is blindness, not an exit — but a blind stretch checks the workspace
     * itself, because a reaped container will never answer for its PTYs again.
     */
    /**
     * Shells a person is closing (`stopShell`): killing what runs in one ends it with that command's
     * code, which the watcher may see before the close returns. Either way it was stopped, so it is
     * never listed as a shell that exited by itself (SLNT-1418).
     */
    const closingShells = new Set<SessionProcessId>();

    const endSeenProcess = (shellProcess: SessionProcess, exitCode: number | null) =>
      Effect.gen(function* () {
        yield* endOwnership.released(shellProcess.id);
        const current = yield* processes.byId(shellProcess.id);
        // Superseded (a restart repointed the row at a fresh PTY) or already ended: this
        // watcher's process is history, not news.
        if (
          current === null ||
          current.exitedAt !== null ||
          current.sealantSessionId !== shellProcess.sealantSessionId
        ) {
          return;
        }
        yield* endProcess(
          shellProcess,
          closingShells.has(shellProcess.id) ? "stopped" : "exited",
          exitCode,
        );
      });

    /**
     * Watch a process until it ends: a poll every two seconds for the process's whole life,
     * untraced (SLNT-1404). Its end, once seen, is a trace of its own, linked to the launch.
     */
    const watchProcess = (shellProcess: SessionProcess) => {
      const endSeen = (exitCode: number | null) =>
        endSeenProcess(shellProcess, exitCode).pipe(
          inOwnTrace("mend.session.record_process_end", {
            attributes: {
              "mend.session_id": shellProcess.sessionId,
              "mend.process_id": shellProcess.id,
            },
          }),
          traced,
        );
      return Effect.gen(function* () {
        // Rows without a PTY (adopted Services) have their own supervisor.
        const ptyId = shellProcess.sealantSessionId;
        if (ptyId === null) {
          return;
        }
        const workspaceId = shellProcess.sealantWorkspaceId;
        // The workspace and the PTY read once as the watcher starts: one sealant does not know
        // fails here, which the retry below hands over as its end. After that, a failed read is
        // blindness.
        yield* sealantWorkspaces.workspaceStatus(workspaceId);
        yield* sealantProcesses.sessionStatus(workspaceId, ptyId);
        let blindPolls = 0;
        for (;;) {
          yield* Effect.sleep("2 seconds");
          const status = yield* sealantProcesses
            .sessionStatus(workspaceId, ptyId)
            .pipe(Effect.catchTag("SealantPlatformError", () => Effect.succeed(null)));
          if (status === null) {
            blindPolls += 1;
            if (blindPolls % 30 === 0) {
              const workspaceStatus = yield* sealantWorkspaces
                .workspaceStatus(workspaceId)
                .pipe(Effect.catch(() => Effect.succeed(null)));
              if (
                workspaceStatus !== null &&
                workspaceStatus !== "queued" &&
                workspaceStatus !== "running" &&
                workspaceStatus !== "ready"
              ) {
                yield* endSeen(null);
                return;
              }
              yield* Effect.logWarning("session engine: process status unreachable").pipe(
                Effect.annotateLogs({
                  processId: shellProcess.id,
                  kind: shellProcess.kind,
                  blindPolls,
                }),
              );
            }
            continue;
          }
          blindPolls = 0;
          if (status.status === "running" || status.status === "starting") continue;
          yield* endSeen(status.exitCode ?? null);
          return;
        }
      }).pipe(
        untraced,
        // A control-plane outage is blindness, not exit evidence. Retry until the platform
        // authoritatively says the workspace or PTY is gone.
        Effect.retry({
          while: (error) => error instanceof SealantPlatformError && !runIsGone(error),
          schedule: SUPERVISE_RETRY,
        }),
        Effect.catchTag("SealantPlatformError", (error) =>
          runIsGone(error)
            ? endSeen(null)
            : Effect.logWarning(
                "session engine: process watcher stopped without exit evidence",
              ).pipe(Effect.annotateLogs({ processId: shellProcess.id, error: error.message })),
        ),
      );
    };

    /**
     * Ends an agent whose start broke after its process row was recorded (a refused bind, a protocol
     * host that did not come up): its PTY closed, then its end observed as `end`. A close the
     * platform would not make leaves the agent running, so its end is never recorded on the
     * strength of it: the session line says it could not be stopped (`notStopped`), as a Stop's
     * does, and a watcher records its end when it really comes. True when it ended here.
     */
    const endBrokenStart = <E, R>(
      agentProcess: SessionProcess,
      ptyId: string,
      end: AgentEnd,
      after: (recording: EndRecording) => Effect.Effect<void, E, R>,
      /** Runs once the close is observed, before the end is recorded. */
      closed: Effect.Effect<void> = Effect.void,
    ): Effect.Effect<boolean, E | SessionNotFoundError, R> =>
      Effect.gen(function* () {
        if (!(yield* closeProcessPty(agentProcess.sealantWorkspaceId, ptyId))) {
          yield* notStopped(agentProcess);
          yield* forkSealantBackground(watchProcess(agentProcess), scope);
          return false;
        }
        yield* closed;
        yield* observeAgentEnd(agentProcess, end, after);
        return true;
      });

    const stopShell = Effect.fn("SessionEngine.stopShell")(function* (processId: SessionProcessId) {
      const shell = yield* processes.byId(processId);
      if (shell === null || shell.kind !== "shell") {
        return yield* new ShellProcessNotFoundError({ processId });
      }
      if (shell.exitedAt !== null) return shell;
      if (shell.sealantSessionId === null) {
        return yield* new ShellProcessNotFoundError({ processId });
      }
      const ptyId = shell.sealantSessionId;
      // Until it is recorded stopped, an end the watcher sees is this close's doing.
      closingShells.add(processId);
      const closed = yield* Effect.gen(function* () {
        if (!(yield* closeProcessPty(shell.sealantWorkspaceId, ptyId))) return false;
        yield* markProcessExited(processId, "stopped", null);
        return true;
      }).pipe(Effect.ensuring(Effect.sync(() => closingShells.delete(processId))));
      if (!closed) {
        yield* notStopped(shell);
        return shell;
      }
      yield* reconcileSession(shell.sessionId, { sweep: true }).pipe(
        Effect.catchTag("SessionNotFoundError", () => Effect.void),
      );
      return (yield* processes.byId(processId)) ?? shell;
    });

    const screenProcess: ScreenProcess<
      SessionNotFoundError | SessionNotLiveError | SealantPlatformError | WorkspaceRetiringError
    > = makeScreenProcess({
      screens,
      processes,
      processObservations,
      passwords: screenPasswords,
      locks: yield* makeKeyedLocks<SessionId>(),
      workspaceOf: (sessionId) =>
        Effect.gen(function* () {
          const session = yield* sessions.byId(sessionId);
          const workspace = yield* workspaceForSupportingProcess(session);
          const retired = yield* retirementRefusalFor(
            SealantWorkspaceId.make(workspace.id),
            session.ownerUserId,
          );
          if (retired !== null) {
            return yield* new WorkspaceRetiringError({ message: retired });
          }
          return { session, workspace };
        }),
      startAs: (session, workspace) =>
        startAsPerson(session, workspace, Effect.succeed(session.ownerUserId), "shell"),
      open: (workspace, argv, options) => sealantProcesses.openSession(workspace.id, argv, options),
      output: (workspaceId, sessionId) =>
        sealantProcesses.sessionOutputStream(workspaceId, sessionId),
      exec: (row, argv) =>
        Effect.gen(function* () {
          const [person] =
            row.runsAs === null ? [] : yield* linuxIdentities.identitiesOf([row.runsAs]);
          if (person === undefined) {
            return yield* new LaunchRefusedError({
              reason: "no-one-to-run-as",
              message: "this process has no person to run as",
            });
          }
          const workspace = yield* sealantWorkspaces
            .workspaceStatus(row.sealantWorkspaceId)
            .pipe(Effect.as<WorkspaceRef>({ id: row.sealantWorkspaceId }));
          return yield* sealantProcesses.exec(workspace.id, argv, { user: processUserOf(person) });
        }),
      close: closeProcessPty,
      markExited: (row, how) => markProcessExited(row.id, how, null),
      notStopped,
      watch: (row) => Effect.asVoid(forkSealantBackground(watchProcess(row), scope)),
      fork: (effect) => Effect.asVoid(forkSealantBackground(effect, scope)),
    });

    /** A whole executor ended: clear refusals for the rows its bulk reap ends too. */
    const reapWorkspaceProcesses = Effect.fnUntraced(function* (workspaceId: SealantWorkspaceId) {
      // Its homes went with it: nothing of its people is kept (docs/adr/0016).
      layoutSteps.forgetExecutor(workspaceId);
      conversationSteps.forgetExecutor(workspaceId);
      const live = yield* processes.listLiveForWorkspace(workspaceId);
      yield* processes.reapLiveForWorkspace(workspaceId);
      yield* screenProcess.ended(live, "workspace-ended");
      if (closeFailed.size === 0 && !layoutSteps.personPossible()) return;
      // The executor ended: the conversations its processes held are free (decision 6).
      for (const process of live) {
        if (
          (process.kind === "agent-protocol" || process.kind === "agent-pty") &&
          process.runsAs !== null
        ) {
          yield* sharedConversations.releaseConversation(process.sessionId, {
            processId: process.id,
          });
        }
      }
      for (const process of live) yield* stoppedAfterAll(process);
    });

    return ProcessWatch.of({
      settleSession,
      releaseDisplayIfEnded,
      watchProcess,
      endBrokenStart,
      stopShell,
      screenProcess,
      reapWorkspaceProcesses,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    ProcessWatch,
    never,
    | SessionPrincipals
    | SealantPlatformServices
    | LaunchRegistry
    | ProcessExits
    | ExecutorEnds
    | SessionReconcileLink
    | ProtocolHost
    | WorkspaceFiles
    | PersonDeliveries
    | ExecutorLayouts
    | ScreensRepo
    | ServiceLifecycles
    | AgentEnds
    | SessionRunWrites
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | SessionLifecycleRepo
    | SessionLaunchRecordsRepo
    | SessionsRepo
    | ConversationDispatchRepo
    | ConversationTerminalTurnsRepo
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ProcessWatch,
    never,
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SealantPlatformServices
    | EventPublisher
    | WorkspaceCaller
    | PreviewUrls
    | DopplerRepo
    | ServicesRepo
    | ServiceForwardsRepo
    | ServiceObservationsRepo
    | ServiceHost
    | ForwardAdapter
    | CheckpointsRepo
    | SecretCipher
    | ProjectServiceRecipesRepo
    | SessionRepository
    | ResourceRuntime
    | CaptureDrainPolicy
    | SessionChannelTokensRepo
    | HotWorkspacesRepo
    | UserAgentLoginsRepo
    | SetupRunsRepo
    | WorktreesRepo
    | UserGitAuthorRepo
    | McpServersRepo
    | SessionRunsRepo
    | SessionPagesRepo
    | WorktreeChangesRepo
    | WorktreeReads
    | RemovalFencesRepo
    | SourcePolicy
    | InstanceRolesRepo
    | MendKeys
    | AgentBridge
    | HarnessLayoutConfig
    | PersonLayoutPlatform
    | ResourceStatusReads
    | BoatKeysRepo
    | UserDotfilesRepo
    | DotfilesStore
    | DotfilesCloner
    | SkillsRepo
    | PiProfilesRepo
    | SecretFilesRepo
    | ScreensRepo
    | ImportedConversationsRepo
    | ReferencesRepo
    | ProjectMountsRepo
    | ProjectLinksRepo
    | SessionRepositoriesRepo
    | FoldersRepo
    | AccessPolicyStore
    | ProjectEnvironmentRepo
    | ProjectSecretsRepo
    | ProjectClusterBindingsRepo
    | ProtocolHost
    | WorkspaceGitHooks
    | OrganizationMembersRepo
    | PreviewControlsRepo
    | PreviewsRepo
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | ExecutorRetirementsRepo
    | HarnessLayoutsRepo
    | AgentMemoryHomesRepo
    | AgentMemoryRepo
    | SessionHistoryRepo
    | CaptureRetentionRepo
    | SessionExecutorsRepo
    | SessionLifecycleRepo
    | SessionCaptureDrainsRepo
    | SessionLaunchRecordsRepo
    | SessionListsRepo
    | SessionCaptureObservationsRepo
    | SessionExecutorEvidenceRepo
    | SessionsRepo
    | ConversationDispatchRepo
    | ConversationTerminalTurnsRepo
    | ConversationAdmissionsRepo
    | ConversationTurnsRepo
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
    | ProjectsRepo
    | SessionRecoveryReadsRepo
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          LaunchRegistry.layer,
          ProcessExits.layer,
          ExecutorEnds.layer,
          SessionReconcileLink.layer,
          WorkspaceFiles.layer,
          PersonDeliveries.layer,
          ExecutorLayouts.layer,
          ServiceLifecycles.layer,
          AgentEnds.layer,
          SessionRunWrites.layer,
        ),
      ),
    ),
  );
}
