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
  SessionProcessObservationsRepo,
  OrganizationMembersRepo,
  LinuxIdentitiesRepo,
  SharedConversationsRepo,
  ExecutorRetirementsRepo,
  AgentMemoryHomesRepo,
  CaptureRetentionRepo,
  SessionExecutorsRepo,
  SessionLaunchRecordsRepo,
  SessionListsRepo,
  SessionCaptureObservationsRepo,
  SessionCaptureDrainsRepo,
  SessionExecutorEvidenceRepo,
} from "@mend/db";
import {
  type SessionOutcome,
  type SessionNotFoundError,
  SessionRunsRepo,
  SessionsRepo,
  SessionLifecycleRepo,
  SessionProcessesRepo,
  ScreensRepo,
  ServiceForwardsRepo,
  SetupRunsRepo,
  SessionChannelTokensRepo,
  type ConversationDispatchRepo,
  type ConversationTurnsRepo,
  type ConversationTerminalTurnsRepo,
  type HarnessLayoutsRepo,
  type EventPublisher,
} from "@mend/db";
import {
  foldSessionLiveness,
  type SessionProcess,
  type CheckpointTrigger,
  memoryLimitWords,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import type { PersonLayoutPlatform, SealantPlatformServices } from "@mend/sealant";
import type {
  DeploymentConfig,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
} from "@mend/store";
import { Effect, Context, Layer } from "effect";

import type { AccessPolicyStore } from "../../access-policy.ts";
import type { CaptureRuntime } from "../../capture-runtime.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import { type EndAuthority } from "../../end-ownership.ts";
import type { ForwardAdapter } from "../../forward.ts";
import type { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { ProtocolHost } from "../../protocol-host.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import type { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { observedOf } from "../capture.ts";
import { DeferredWork } from "../capture/deferred-work.ts";
import { type AgentEnd, type EndRecording, harvestReadyOf } from "../drains.ts";
import { Checkpoints } from "../executors/checkpoints.ts";
import { ExecutorEnds } from "../executors/executor-ends.ts";
import { Harvests } from "../executors/harvests.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import { SessionWords } from "../session-words.ts";
import { ProcessExits } from "../workspace-services/process-exits.ts";
import { SessionReconcileLink } from "./reconcile-link.ts";

/** What AgentEnds offers the rest of the engine. */
export interface AgentEndsShape {
  readonly endAgentProcess: (
    agentProcess: SessionProcess,
    end: AgentEnd,
    authority: EndAuthority,
  ) => Effect.Effect<EndRecording, SessionNotFoundError>;
  readonly observeAgentEnd: <E, R>(
    agentProcess: SessionProcess,
    end: AgentEnd,
    after: (recording: EndRecording) => Effect.Effect<void, E, R>,
    {
      letGo,
      whenContinued,
    }?: { readonly letGo?: Effect.Effect<void>; readonly whenContinued?: "wait" | "skip" },
  ) => Effect.Effect<EndRecording, E | SessionNotFoundError, R>;
  readonly finishIfRecorded: (
    agentProcess: SessionProcess,
    trigger: CheckpointTrigger | null,
    sweep?: boolean,
  ) => (recording: EndRecording) => Effect.Effect<void>;
  readonly finishAgentProcess: (
    agentProcess: SessionProcess,
    trigger: CheckpointTrigger | null,
    sweep?: boolean,
    stopping?: boolean,
  ) => Effect.Effect<void>;
}

/**
 * An agent process's end: observed, recorded with its outcome, and finished with its checkpoint and
 * harvest.
 */
export class AgentEnds extends Context.Service<AgentEnds, AgentEndsShape>()(
  "@mend/sessions/engine/drains/AgentEnds",
) {
  static readonly make: Effect.Effect<
    AgentEndsShape,
    never,
    | DeferredWork
    | SessionWords
    | WorkspaceGitHooks
    | SessionRunsRepo
    | ProcessExits
    | ExecutorEnds
    | SessionReconcileLink
    | Checkpoints
    | Harvests
    | SessionLifecycleRepo
    | SessionsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    const sessions = yield* SessionsRepo;
    const sessionLifecycle = yield* SessionLifecycleRepo;
    const gitHooks = yield* WorkspaceGitHooks;
    const sessionRuns = yield* SessionRunsRepo;
    const processes = yield* SessionProcessesRepo;
    const { clearAgentStartingWords } = yield* SessionWords;
    const { markProcessExited } = yield* ProcessExits;
    const {
      endOwnership,
      memoryLimitHitOf,
      sayMemoryOnLastTurn,
      investigatingEnds,
      executorLostOnEnd,
      confirmedExecutorEnd,
    } = yield* ExecutorEnds;
    const { reconcileSession } = yield* SessionReconcileLink;
    const { endsAtFinal, deferToFinal, queueHeld, runDeferredDetached } = yield* DeferredWork;
    const { tryCheckpoint, refreshChangeHead } = yield* Checkpoints;
    const { flushBeforeHarvest, tryHarvest } = yield* Harvests;

    /**
     * Record an agent process's end: the row, its run, and the session fold — synchronously,
     * so a caller's next read sees the new status. The slow tail is `finishAgentProcess`.
     */
    const endAgentProcess = (
      agentProcess: SessionProcess,
      end: AgentEnd,
      authority: EndAuthority,
    ): Effect.Effect<EndRecording, SessionNotFoundError> =>
      Effect.suspend(() => {
        const record = recordAgentEnd(agentProcess, end).pipe(
          Effect.map((recorded): EndRecording => (recorded ? "recorded" : "already-ended")),
        );
        switch (endOwnership.grant(agentProcess.id, authority)) {
          case "granted":
            return record;
          case "refused":
            return Effect.succeed<EndRecording>("held");
          case "unowned":
            return authority.kind === "stop"
              ? endOwnership
                  .observe(agentProcess.id, () => record)
                  .pipe(
                    Effect.map(
                      (observed): EndRecording =>
                        observed.kind === "observed" ? observed.value : "held",
                    ),
                  )
              : Effect.succeed<EndRecording>("held");
        }
      });

    const observeAgentEnd = <E, R>(
      agentProcess: SessionProcess,
      end: AgentEnd,
      after: (recording: EndRecording) => Effect.Effect<void, E, R>,
      {
        letGo = Effect.void,
        whenContinued = "wait",
      }: {
        readonly letGo?: Effect.Effect<void>;
        /** `skip`: an observation the next pass makes again (`observeExternalAgents`). */
        readonly whenContinued?: "wait" | "skip";
      } = {},
    ): Effect.Effect<EndRecording, E | SessionNotFoundError, R> =>
      Effect.gen(function* () {
        let waited = false;
        for (;;) {
          const observed = yield* endOwnership.observe(agentProcess.id, (holder) =>
            Effect.gen(function* () {
              if (waited && (yield* processes.byId(agentProcess.id))?.exitedAt !== null) {
                return "already-ended" satisfies EndRecording;
              }
              yield* letGo;
              const recording = yield* endAgentProcess(agentProcess, end, holder);
              yield* after(recording);
              return recording;
            }),
          );
          if (observed.kind === "observed") return observed.value;
          if (observed.by === "observer") {
            yield* letGo;
            return "held" satisfies EndRecording;
          }
          if (whenContinued === "skip") return "held" satisfies EndRecording;
          waited = true;
          yield* endOwnership.released(agentProcess.id);
        }
      });

    const finishIfRecorded =
      (agentProcess: SessionProcess, trigger: CheckpointTrigger | null, sweep = true) =>
      (recording: EndRecording) =>
        recording === "recorded" ? finishAgentProcess(agentProcess, trigger, sweep) : Effect.void;

    const recordAgentEnd = Effect.fn("SessionEngine.endAgentProcess")(function* (
      agentProcess: SessionProcess,
      reported: AgentEnd,
    ) {
      const current = yield* processes.byId(agentProcess.id);
      if (current === null || current.exitedAt !== null) return false;
      const sessionId = agentProcess.sessionId;
      // An agent that ended on its own may have been stopped by the kernel at its workspace's
      // memory limit (SLNT-1233): the session says so instead of an exit code, and a
      // conversation says it under the turn the agent was on.
      const memory =
        reported.how === "exited"
          ? yield* memoryLimitHitOf(
              agentProcess,
              reported.exitCode === null || reported.exitCode >= 128 ? "agent" : "process",
            )
          : null;
      const end: AgentEnd =
        memory === null
          ? reported
          : { ...reported, outcome: "failed", summary: memoryLimitWords(memory) };
      if (memory !== null && agentProcess.kind === "agent-protocol") {
        yield* sayMemoryOnLastTurn(agentProcess, memory);
      }
      // An agent that ended before it drew is not starting any more.
      if (current.firstOutputAt === null) {
        yield* clearAgentStartingWords(sessionId).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: clear agent starting words failed; skipped",
          }),
        );
      }
      // The harness is gone and its executor does not answer: the row says so at once, and a
      // session with nothing else live reads `stopping` while Mend finds out how the executor
      // ended — never `running`, or a finished turn's `idle`, for a harness that is not there.
      let exitedEarly = false;
      const harnessGone = Effect.gen(function* () {
        yield* markProcessExited(agentProcess.id, end.how, end.exitCode);
        exitedEarly = true;
        const session = yield* sessions.byId(sessionId);
        const rows = yield* processes.listForSession(sessionId);
        if (
          session.settledAt === null &&
          (session.status === "running" ||
            session.status === "waiting" ||
            session.status === "idle") &&
          foldSessionLiveness(rows) === "settled" &&
          !endOwnership.pinsLiveness(agentProcess.id)
        ) {
          yield* sessionLifecycle.setStatus(sessionId, "stopping", [session.status]);
        }
      });
      // Capture mode: an agent that "exited" because its executor went away did not complete
      // anything — it lost whatever the executor had not shipped, unless the executor's own
      // final flush saved it. Say which. One that exited because Mend is ending its executor
      // was stopped.
      const verdict =
        end.how === "exited"
          ? yield* Effect.suspend(() => {
              investigatingEnds.add(sessionId);
              return executorLostOnEnd(agentProcess, harnessGone);
            }).pipe(Effect.ensuring(Effect.sync(() => investigatingEnds.delete(sessionId))))
          : null;
      // A saved end is confirmed against the evidence it was read from right before it is
      // committed (cross-repo decision 18).
      const lost =
        verdict?.kind === "ended"
          ? {
              ...verdict,
              ...(yield* confirmedExecutorEnd(yield* sessions.byId(sessionId), verdict)),
            }
          : null;
      const outcome: SessionOutcome =
        verdict === null
          ? end.outcome
          : verdict.kind === "ending"
            ? "stopped"
            : (lost?.outcome ?? verdict.outcome);
      const summary =
        verdict === null
          ? end.summary
          : verdict.kind === "ending"
            ? null
            : (lost?.summary ?? verdict.summary);
      if (!exitedEarly) yield* markProcessExited(agentProcess.id, end.how, end.exitCode);
      if (agentProcess.sealantRunId !== null) {
        yield* sessionRuns.settle(agentProcess.sealantRunId, outcome, summary);
      }
      yield* reconcileSession(agentProcess.sessionId, { sweep: false });
      if (lost !== null) {
        // The observed end is the session's: `stopped outside Mend · saved at …` when the
        // executor said its final flush completed, `failed · executor lost …` only when it went
        // without that word and without Mend ending it — the looks above yield to any drain.
        const settled = yield* sessions.byId(agentProcess.sessionId);
        if (settled.settledAt !== null && settled.status !== lost.outcome) {
          yield* sessionLifecycle.setStatus(settled.id, lost.outcome, [settled.status]);
        }
        if (settled.settledAt !== null && settled.summary !== lost.summary) {
          yield* sessionLifecycle.setSummary(settled.id, lost.summary);
        }
        yield* (
          lost.outcome === "failed"
            ? Effect.logWarning(`session engine: capture mode · ${lost.summary}`)
            : Effect.logInfo(`session engine: capture mode · ${lost.summary}`)
        ).pipe(
          Effect.annotateLogs({
            sessionId: agentProcess.sessionId,
            workspaceId: agentProcess.sealantWorkspaceId,
          }),
        );
      }
      return true;
    });

    /**
     * The tail of an agent process's end: flush and snapshot the worktree, harvest harness state
     * from that registered head while the workspace is still warm, then let the fold release the
     * workspace if nothing else holds it. `trigger` null skips the
     * snapshot (the caller took its own). `sweep` false keeps the workspace even when nothing
     * else leases it — the observed-agent path: quiet transcript writes are an inference, not
     * an exit, and reaping on them would kill an agent that is merely between turns.
     */
    const finishAgentProcess = (
      agentProcess: SessionProcess,
      trigger: CheckpointTrigger | null,
      sweep = true,
      /** A stop ends this agent and drains its workspace: nothing flushes before that final. */
      stopping = false,
    ) =>
      Effect.gen(function* () {
        const session = yield* sessions.byId(agentProcess.sessionId);
        const workspaceId = agentProcess.sealantWorkspaceId;
        const cursor = Effect.gen(function* () {
          const run =
            agentProcess.sealantRunId === null
              ? null
              : yield* sessionRuns.bySealantRunId(agentProcess.sealantRunId).pipe(Effect.orDie);
          return {
            sealantRunId: agentProcess.sealantRunId,
            sequence: run?.lastSeenSequence ?? 0n,
          };
        });
        // A stop, and nothing else holds the workspace: the sweep below drains it, and the
        // checkpoint and the harvest read that final flush's head instead of asking for flushes
        // of their own (decision 50). An agent that ended on its own keeps its own flushes: its
        // end is judged, and its executor looked at, before any drain.
        const atFinal =
          stopping &&
          sweep &&
          workspaceId !== null &&
          (yield* endsAtFinal(workspaceId)) &&
          deferToFinal(workspaceId, (reading) =>
            Effect.gen(function* () {
              if (trigger !== null) {
                yield* tryCheckpoint(session, trigger, yield* cursor, observedOf(reading));
                yield* refreshChangeHead(session).pipe(
                  Effect.ignore({
                    log: "Warn",
                    message: "session engine: refresh change head failed; skipped",
                  }),
                );
              }
              const captureReady =
                harvestReadyOf(reading) ??
                (yield* flushBeforeHarvest(session, workspaceId, "process-end harvest"));
              if (captureReady) yield* tryHarvest(agentProcess);
            }),
          );
        if (!atFinal) {
          if (trigger !== null) {
            // Capture checkpoints synchronously flush and register before deriving their
            // snapshot. Harvest must follow that barrier or it can read the previous chain
            // head forever.
            yield* tryCheckpoint(session, trigger, yield* cursor);
            yield* refreshChangeHead(session).pipe(
              Effect.ignore({
                log: "Warn",
                message: "session engine: refresh change head failed; skipped",
              }),
            );
          }
          const captureReady = yield* flushBeforeHarvest(
            session,
            workspaceId,
            "process-end harvest",
          );
          if (captureReady) yield* tryHarvest(agentProcess);
        }
        // The workspace is still up: the last moment `gh` can run in it before the sweep below
        // may stop it (a pull request the agent opened itself is found here). Bounded, and
        // never in the way of the settle.
        yield* gitHooks.agentEnded({ sessionId: session.id, worktreeId: session.worktreeId }).pipe(
          Effect.timeout("20 seconds"),
          Effect.ignore({
            log: "Warn",
            message: "session engine: the landing worker's agent-end check failed",
          }),
        );
        // Never sweep a newer workspace (e.g. after a planned move or replacement) when a stale
        // process-end harvest finishes for the outgoing workspace.
        const latest = yield* sessions.byId(agentProcess.sessionId);
        const sameWorkspace = workspaceId === null || latest.sealantWorkspaceId === workspaceId;
        yield* reconcileSession(agentProcess.sessionId, { sweep: sweep && sameWorkspace });
        if (workspaceId !== null && !queueHeld.has(workspaceId)) {
          yield* runDeferredDetached(workspaceId, "none");
        }
      }).pipe(Effect.catchTag("SessionNotFoundError", () => Effect.void));

    return AgentEnds.of({ endAgentProcess, observeAgentEnd, finishIfRecorded, finishAgentProcess });
  });
  static readonly layerNoDeps: Layer.Layer<
    AgentEnds,
    never,
    | DeferredWork
    | SessionWords
    | WorkspaceGitHooks
    | SessionRunsRepo
    | ProcessExits
    | ExecutorEnds
    | SessionReconcileLink
    | Checkpoints
    | Harvests
    | SessionLifecycleRepo
    | SessionsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    AgentEnds,
    never,
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | CaptureDrainPolicy
    | ServiceForwardsRepo
    | SetupRunsRepo
    | SealantPlatformServices
    | ResourceRuntime
    | WorkspaceGitHooks
    | SessionRunsRepo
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
    | ProtocolHost
    | OrganizationMembersRepo
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | ExecutorRetirementsRepo
    | HarnessLayoutsRepo
    | AgentMemoryHomesRepo
    | AgentMemoryRepo
    | SessionHistoryRepo
    | CaptureRetentionRepo
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | SessionListsRepo
    | SessionCaptureObservationsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionsRepo
    | SessionLifecycleRepo
    | ConversationTurnsRepo
    | ConversationDispatchRepo
    | ConversationTerminalTurnsRepo
    | SessionProcessesRepo
    | ProjectsRepo
    | SessionProcessObservationsRepo
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          DeferredWork.layer,
          SessionWords.layer,
          ProcessExits.layer,
          ExecutorEnds.layer,
          SessionReconcileLink.layer,
          Checkpoints.layer,
          Harvests.layer,
        ),
      ),
    ),
  );
}
