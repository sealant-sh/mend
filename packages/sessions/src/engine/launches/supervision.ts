import {
  type SessionOutcome,
  type NewSessionProcess,
  SessionNotFoundError,
  SessionLifecycleRepo,
  SessionsRepo,
  SessionRecoveryReadsRepo,
  type StorageUnavailable,
  SessionRunsRepo,
  type SessionProcessesRepo,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationTurnsRepo,
  type ConversationRequestsRepo,
  type ConversationTerminalTurnsRepo,
  type ServiceForwardsRepo,
  type SetupRunsRepo,
  type EventPublisher,
  type DopplerRepo,
  type ServicesRepo,
  type ServiceObservationsRepo,
  type PreviewsRepo,
  ProjectRepositories,
  type ProjectsRepo,
  type CheckpointsRepo,
  type ProjectServiceRecipesRepo,
  type HarnessLayoutsRepo,
  type SessionChannelTokensRepo,
  type HotWorkspacesRepo,
  type UserAgentLoginsRepo,
  type AgentMemoryRepo,
  type WorktreesRepo,
  type UserGitAuthorRepo,
  type McpServersRepo,
  type SessionPagesRepo,
  type WorktreeChangesRepo,
  type RemovalFencesRepo,
  type SessionHistoryRepo,
  type InstanceRolesRepo,
  type BoatKeysRepo,
  type UserDotfilesRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type SecretFilesRepo,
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
  type OrganizationSettingsRepo,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type PreviewControlsRepo,
  type LinuxIdentitiesRepo,
  type SharedConversationsRepo,
  type ExecutorRetirementsRepo,
  type AgentMemoryHomesRepo,
  type CaptureRetentionRepo,
  type SessionExecutorsRepo,
  type SessionCaptureDrainsRepo,
  type SessionLaunchRecordsRepo,
  type SessionListsRepo,
  type SessionCaptureObservationsRepo,
  type SessionExecutorEvidenceRepo,
} from "@mend/db";
import { SessionProcessId, SessionId, SealantRunId } from "@mend/domain";
import type { Session, SessionRun } from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  asSealantUser,
  SealantPlatformError,
  forkSealantBackground,
  withSealantRequestPriority,
  type PlatformRun,
  type PersonLayoutPlatform,
  type SealantPlatformServices,
  SealantRuns,
} from "@mend/sealant";
import type {
  SecretCipher,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  DeploymentConfig,
} from "@mend/store";
import { inOwnTrace, traced, untraced } from "@mend/telemetry";
import {
  Cause,
  Duration,
  Effect,
  Stream,
  Context,
  Layer,
  type Scope,
  type Option,
  type Fiber,
} from "effect";

import type { AccessPolicyStore } from "../../access-policy.ts";
import { isOutputEntry } from "../../agent-start.ts";
import type { CaptureDrainPolicy, CaptureRuntime } from "../../capture-runtime.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import type { ForwardAdapter } from "../../forward.ts";
import type { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { MEND_AGENT_PROCESS_ENV } from "../../mend-mcp/caller.ts";
import { ProtocolHost } from "../../protocol-host.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import type { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import type { SessionSocketHost } from "../../session-socket.ts";
import { isStorageUnavailable } from "../../storage-retry.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { SessionGates } from "../capture/session-gates.ts";
import { runIsGone, SUPERVISE_RETRY } from "../drains.ts";
import { AgentEnds } from "../drains/agent-ends.ts";
import { ProcessWatch } from "../drains/process-watch.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import { Checkpoints } from "../executors/checkpoints.ts";
import { SessionRunWrites } from "../executors/session-runs.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { LaunchSteps } from "../provisioning/launch-steps.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import type { LaunchRole } from "./launch-plan.ts";

/** What a launch records once its PTY is open, by its role (`launchRecords` in the engine). */
export interface LaunchRecords {
  /** A run of the session's harness, recorded and named on the session's row. */
  readonly recordsRun: boolean;
  /** The process row, made from the one an agent launch writes. */
  readonly process: (agent: NewSessionProcess) => NewSessionProcess;
  /** What the opened process is told of its own row, which its MCP calls name. */
  readonly processEnv: (id: SessionProcessId) => Readonly<Record<string, string>>;
  /** The session once its process runs: `running`, or what the fold reads. */
  readonly opened: (sessionId: SessionId) => Effect.Effect<void, SessionNotFoundError>;
  readonly supervise: (sessionId: SessionId, sealantRunId: SealantRunId) => Effect.Effect<void>;
}

/** A launched run supervised: its record followed, its screen started beside the agent, and the launches this process runs. */
export interface LaunchSupervisionShape {
  /**
   * One supervisor per run: attaching a run already supervised here starts no second one. Its
   * fiber fails with `StorageUnavailable` only when storage is away as it records the run's end.
   */
  readonly forkSupervision: (
    sessionId: SessionId,
    sealantRunId: SealantRunId,
  ) => Effect.Effect<Option.Option<Fiber.Fiber<void, StorageUnavailable>>>;
  /**
   * The session's screen runs while the session does (ADR 0020, D7): started beside each agent
   * launched on its display, between the session's launches, and never in the launch's way. A
   * start that fails leaves the agent running and the screen ended, for its owner to retry.
   */
  readonly screenBesideAgent: (sessionId: SessionId) => Effect.Effect<void>;
  /**
   * What a launch records once its PTY is open, by its role, wherever it runs. An agent is a
   * run of the session's harness, named on the row, with its agent process, supervised; the
   * session reads `running`. A hold records the owner's shell in the agent's place, which the
   * row's PTY pointer makes the session's terminal, and nothing of an agent.
   */
  readonly launchRecords: Record<LaunchRole, LaunchRecords>;
}

/** A launched run supervised: its record followed, its screen started beside the agent, and the launches this process runs. */
export class LaunchSupervision extends Context.Service<LaunchSupervision, LaunchSupervisionShape>()(
  "@mend/sessions/engine/launches/LaunchSupervision",
) {
  static readonly make: Effect.Effect<
    LaunchSupervisionShape,
    never,
    | Scope.Scope
    | SealantPlatformServices
    | ProtocolHost
    | SessionRunsRepo
    | SessionPrincipals
    | SessionGates
    | SessionRunWrites
    | Checkpoints
    | LaunchSteps
    | ProcessWatch
    | AgentEnds
    | SessionReconciles
    | SessionLifecycleRepo
    | SessionsRepo
    | SessionRecoveryReadsRepo
  > = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const sealantRuns = yield* SealantRuns;
    const protocolHost = yield* ProtocolHost;
    const sessionLifecycle = yield* SessionLifecycleRepo;
    const sessions = yield* SessionsRepo;
    const recoveryReads = yield* SessionRecoveryReadsRepo;
    const sessionRuns = yield* SessionRunsRepo;
    const { owned, forkSessionBackground } = yield* SessionPrincipals;
    const { launchGate } = yield* SessionGates;
    const { noteFirstOutput, agentProcessForRun } = yield* SessionRunWrites;
    const { tryCheckpoint, refreshChangeHead } = yield* Checkpoints;
    const { screenWanted } = yield* LaunchSteps;
    const { settleSession, screenProcess } = yield* ProcessWatch;
    const { observeAgentEnd, finishIfRecorded } = yield* AgentEnds;
    const { reconcileSession, sweepWorkspace } = yield* SessionReconciles;

    /**
     * Follow a session's run for as long as it lives, then settle it (SLNT-1393). No span covers
     * it: it runs for the session's whole life, detached from the launch that forked it
     * (`forkSealantBackground`). Following the record is untraced, one write per entry; the
     * first output and the run's end are each a trace of their own, linked to the launch.
     */
    const supervise = Effect.fnUntraced(function* (session: Session, sessionRun: SessionRun) {
      const runId = sessionRun.sealantRunId;
      const attributes = {
        "mend.session_id": session.id,
        "sealant.run_id": sessionRun.sealantRunId,
      };
      // The first output the record carries is when the agent drew its first screen: its
      // process row says so and the session line stops saying it is starting. Stamped before
      // the cursor moves past it, so a restart that resumes after it has nothing to miss.
      let firstOutputSeen = false;
      yield* sealantRuns.recordStream(runId, { from: sessionRun.lastSeenSequence }).pipe(
        Stream.tap((entry) =>
          Effect.gen(function* () {
            if (!firstOutputSeen && isOutputEntry(entry)) {
              firstOutputSeen = true;
              yield* noteFirstOutput(session.id, sessionRun.sealantRunId, entry.occurredAt).pipe(
                inOwnTrace("mend.session.record_first_output", { attributes }),
                traced,
              );
            }
            yield* sessionRuns.saveLastSeenSequence(sessionRun.sealantRunId, entry.sequence);
            // Denormalized latest-run progress for existing list/UI contracts only. Supervision
            // never reads this session-level mirror.
            yield* sessionLifecycle.saveLastSeenSequence(session.id, entry.sequence);
            yield* sessionLifecycle.notifyProgress(session.id, entry.sequence, entry.summary);
          }),
        ),
        Stream.runDrain,
        // A broken stream is not a settled session — the wait below decides. Storage away while
        // saving the place is not the stream's failure: it goes on to the retry below.
        Effect.catchTag("SealantPlatformError", (error) =>
          Effect.logWarning("session engine: record stream failed").pipe(
            Effect.annotateLogs({ sessionId: session.id, error: error.message }),
          ),
        ),
        untraced,
      );

      // Polls the run until it ends, which can be hours: untraced, and with no timeout. The stream
      // above normally ends with the run; when it broke early, a 30-minute bound here timed out a run
      // still going and restarted supervision through its retry.
      const settled = yield* sealantRuns
        .waitRun(runId, { timeout: Duration.infinity })
        .pipe(untraced);
      yield* settleSupervisedRun(session, sessionRun, settled).pipe(
        inOwnTrace("mend.session.settle_run", { attributes }),
      );
    });

    /** The supervised run ended as `settled`: record its agent's end, or settle the bare run. */
    const settleSupervisedRun = Effect.fnUntraced(function* (
      session: Session,
      sessionRun: SessionRun,
      settled: PlatformRun,
    ) {
      // The run ended, so the agent process recording it ended too. The PTY watcher races
      // this path; whichever observes the end first records it, and the other finds the row
      // already ended.
      const agentProcess = yield* agentProcessForRun(session.id, sessionRun.sealantRunId);
      // An exit sealant did not see reads -1, as the SDK's run result reads it.
      const exitCode = settled.exitCode ?? -1;
      // sealant settles an interactive session's run `completed` whatever its process exited with,
      // so the outcome reads the exit code as the PTY watcher does (`endProcess`): a launch that
      // exits non-zero is failed whichever of the two observes its end first (2026-10-05, two
      // joins that failed to start read `failed · exited with code 1` and `completed`). An
      // open-workbench shell's exit never judges the work.
      const outcome: SessionOutcome =
        settled.status !== "completed"
          ? "failed"
          : (agentProcess?.harness ?? session.harness) === "shell" || exitCode === 0
            ? "completed"
            : "failed";
      const summary = outcome === "failed" ? `harness exited with code ${exitCode}` : null;
      if (agentProcess !== null) {
        yield* observeAgentEnd(
          agentProcess,
          { how: "exited", exitCode, outcome, summary },
          finishIfRecorded(agentProcess, "turn-boundary"),
        );
        return;
      }
      // No process row of our own (a run attached from outside): the run record is the
      // only evidence, and the fold settles the session from it.
      yield* sessionRuns.settle(sessionRun.sealantRunId, outcome, summary);
      yield* reconcileSession(session.id, { sweep: false });
      const current = yield* sessions.byId(session.id).pipe(Effect.orElseSucceed(() => session));
      const currentRun = yield* sessionRuns.bySealantRunId(sessionRun.sealantRunId);
      yield* tryCheckpoint(current, "turn-boundary", {
        sealantRunId: sessionRun.sealantRunId,
        sequence: currentRun?.lastSeenSequence ?? sessionRun.lastSeenSequence,
      });
      yield* refreshChangeHead(current).pipe(
        Effect.ignore({
          log: "Warn",
          message: "session engine: refresh change head failed; skipped",
        }),
      );
      yield* sweepWorkspace(session.id);
    });

    /**
     * Supervision lost the run for good (the control plane says it no longer exists, or the
     * supervisor died): record the failure on the process that carried it, or on the bare run
     * when no process row exists.
     */
    const failRun = (sessionId: SessionId, sealantRunId: SealantRunId, message: string) =>
      Effect.gen(function* () {
        const agentProcess = yield* agentProcessForRun(sessionId, sealantRunId);
        if (agentProcess !== null) {
          yield* observeAgentEnd(
            agentProcess,
            { how: "exited", exitCode: null, outcome: "failed", summary: message },
            finishIfRecorded(agentProcess, "turn-boundary"),
          );
          return;
        }
        yield* sessionRuns.settle(sealantRunId, "failed", message);
        yield* reconcileSession(sessionId, { sweep: false });
        yield* sweepWorkspace(sessionId);
      }).pipe(Effect.catchTag("SessionNotFoundError", () => Effect.void));

    /** Supervise a session's run for as long as this process lives. */
    const superviseExisting = (sessionId: SessionId, sealantRunId: SealantRunId) =>
      Effect.gen(function* () {
        const current = yield* recoveryReads.session(sessionId);
        if (current.settledAt !== null) return;
        const sessionRun = yield* sessionRuns.bySealantRunId(sealantRunId);
        if (sessionRun === null) {
          yield* settleSession(
            sessionId,
            "failed",
            `run ${sealantRunId} is missing from the session record index`,
          );
          return;
        }
        // A session with no owner has nobody to read its run as; retrying would never succeed.
        if (current.ownerUserId === null) {
          return yield* failRun(
            sessionId,
            sealantRunId,
            "this session has no owner to run as; start a new session",
          );
        }
        yield* Effect.gen(function* () {
          const process = yield* agentProcessForRun(sessionId, sealantRunId);
          yield* Effect.gen(function* () {
            // Picking the run up is a trace of its own, linked to what forked the supervisor;
            // following it, which lasts the session, is not (`supervise`).
            // The run read first: one sealant no longer knows settles the session here.
            yield* sealantRuns.readRun(sealantRunId).pipe(
              inOwnTrace("mend.session.follow_run", {
                attributes: { "mend.session_id": sessionId, "sealant.run_id": sealantRunId },
              }),
            );
            yield* supervise(current, sessionRun);
          }).pipe(
            withSealantRequestPriority(() =>
              process?.kind === "agent-protocol"
                ? protocolHost.requestPriority(process.id)
                : "normal",
            ),
          );
        }).pipe(asSealantUser(current.ownerUserId));
      }).pipe(
        Effect.tapError((error) =>
          isStorageUnavailable(error)
            ? Effect.void
            : Effect.logWarning("session engine: supervision interrupted; retrying").pipe(
                Effect.annotateLogs({ sessionId, error: error.message }),
              ),
        ),
        Effect.retry({
          while: (error) => error instanceof SealantPlatformError && !runIsGone(error),
          schedule: SUPERVISE_RETRY,
        }),
        Effect.catchTag("SealantPlatformError", (error) =>
          failRun(sessionId, sealantRunId, error.message),
        ),
        Effect.catchTag("SessionNotFoundError", () => Effect.void),
        // A write storage did not take (a Postgres restart, a failover) is no end of the run: the
        // supervisor starts again from the place the record last saved once storage answers. It
        // used to fail a healthy session's run as "supervision died" (SLNT-1478).
        // The reads and per-entry writes it makes fail with `StorageUnavailable` for that, and
        // only that is retried: a defect is a bug, settled below like any other end.
        Effect.tapError((error) =>
          Effect.logWarning("session engine: supervision lost storage; following again").pipe(
            Effect.annotateLogs({ sessionId, operation: error.operation, cause: error.message }),
          ),
        ),
        Effect.retry({ while: isStorageUnavailable, schedule: SUPERVISE_RETRY }),
        // Any other end but an interrupt (a bug, a query that died) still settles the run, so it
        // never stays live; the cause goes on to the background fork's log.
        Effect.tapCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : failRun(sessionId, sealantRunId, `supervision died: ${String(Cause.squash(cause))}`),
        ),
      );

    /** One supervisor per run: attaching a run already supervised here starts no second one. */
    const forkSupervision = (sessionId: SessionId, sealantRunId: SealantRunId) =>
      forkSessionBackground(
        sessionId,
        `supervise:${sealantRunId}`,
        superviseExisting(sessionId, sealantRunId),
      );

    /**
     * What a launch records once its PTY is open, by its role, wherever it runs. An agent is a
     * run of the session's harness, named on the row, with its agent process, supervised; the
     * session reads `running`. A hold records the owner's shell in the agent's place, which the
     * row's PTY pointer makes the session's terminal, and nothing of an agent.
     */
    const launchRecords: Record<LaunchRole, LaunchRecords> = {
      agent: {
        recordsRun: true,
        process: (agent: NewSessionProcess): NewSessionProcess => agent,
        processEnv: (id: SessionProcessId) => ({ [MEND_AGENT_PROCESS_ENV]: id }),
        opened: (sessionId: SessionId) => sessionLifecycle.reopen(sessionId, "running"),
        supervise: (sessionId: SessionId, sealantRunId: SealantRunId) =>
          forkSupervision(sessionId, sealantRunId).pipe(Effect.asVoid),
      },
      hold: {
        recordsRun: false,
        process: (agent: NewSessionProcess): NewSessionProcess => ({
          sessionId: agent.sessionId,
          sealantWorkspaceId: agent.sealantWorkspaceId,
          sealantSessionId: agent.sealantSessionId,
          sealantRunId: agent.sealantRunId ?? null,
          kind: "shell",
          launchCorrelationId: agent.launchCorrelationId ?? null,
          label: "shell 1",
          argv: agent.argv,
          runsAs: agent.runsAs ?? null,
        }),
        processEnv: () => ({}),
        opened: (sessionId: SessionId) =>
          reconcileSession(sessionId, { sweep: false }).pipe(Effect.asVoid),
        supervise: () => Effect.void,
      },
    };

    /**
     * The session's screen runs while the session does (ADR 0020, D7): started beside each agent
     * launched on its display, between the session's launches, and never in the launch's way. A
     * start that fails leaves the agent running and the screen ended, for its owner to retry.
     */
    const screenBesideAgent = (sessionId: SessionId) =>
      Effect.asVoid(
        forkSealantBackground(
          launchGate.runBetween(sessionId)(
            owned(sessionId)(screenProcess.startWhile(sessionId, screenWanted(sessionId))).pipe(
              inOwnTrace("mend.screen.start", { attributes: { "mend.session_id": sessionId } }),
              Effect.catch((error) =>
                Effect.logWarning("session engine: the session's screen did not start").pipe(
                  Effect.annotateLogs({ sessionId, cause: error.message || error._tag }),
                ),
              ),
              Effect.asVoid,
            ),
          ),
          scope,
        ),
      );

    return LaunchSupervision.of({ forkSupervision, screenBesideAgent, launchRecords });
  });
  static readonly layerNoDeps: Layer.Layer<
    LaunchSupervision,
    never,
    | SealantPlatformServices
    | ProtocolHost
    | SessionRunsRepo
    | SessionPrincipals
    | SessionGates
    | SessionRunWrites
    | Checkpoints
    | LaunchSteps
    | ProcessWatch
    | AgentEnds
    | SessionReconciles
    | SessionLifecycleRepo
    | SessionsRepo
    | SessionRecoveryReadsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    LaunchSupervision,
    never,
    | SealantPlatformServices
    | ProtocolHost
    | SessionRunsRepo
    | ResourceRuntime
    | CaptureDrainPolicy
    | ServiceForwardsRepo
    | SetupRunsRepo
    | WorkspaceGitHooks
    | EventPublisher
    | WorkspaceCaller
    | PreviewUrls
    | DopplerRepo
    | ServicesRepo
    | ServiceObservationsRepo
    | ServiceHost
    | ForwardAdapter
    | CheckpointsRepo
    | SecretCipher
    | ProjectServiceRecipesRepo
    | SessionRepository
    | SessionChannelTokensRepo
    | HotWorkspacesRepo
    | UserAgentLoginsRepo
    | WorktreesRepo
    | UserGitAuthorRepo
    | McpServersRepo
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
    | SessionSocketHost
    | (
        | SessionLifecycleRepo
        | SessionsRepo
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | NetworkConfig
      )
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
    | SessionCaptureDrainsRepo
    | SessionLaunchRecordsRepo
    | SessionListsRepo
    | SessionCaptureObservationsRepo
    | SessionExecutorEvidenceRepo
    | ConversationAdmissionsRepo
    | ConversationDispatchRepo
    | ConversationRequestsRepo
    | ConversationTerminalTurnsRepo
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
          SessionRunWrites.layer,
          AgentEnds.layer,
          SessionReconciles.layer,
          Checkpoints.layer,
          ProcessWatch.layer,
          SessionPrincipals.layer,
          SessionGates.layer,
          LaunchSteps.layer,
        ),
      ),
    ),
  );
}
