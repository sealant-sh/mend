import type {
  SetupRunsRepo,
  OrganizationSettingsRepo,
  HotWorkspacesRepo,
  AgentMemoryHomesRepo,
  CaptureRetentionRepo,
  SessionCaptureDrainsRepo,
  SessionExecutorEvidenceRepo,
  SessionExecutorsRepo,
  SessionListsRepo,
  WorktreesRepo,
  ProjectRepositories,
} from "@mend/db";
import {
  type SessionOutcome,
  type SessionNotFoundError,
  SessionCaptureObservationsRepo,
  SessionsRepo,
  SessionLifecycleRepo,
  SessionRunsRepo,
  type SessionProcessesRepo,
  ConversationTurnsRepo,
  ServiceForwardsRepo,
} from "@mend/db";
import { SessionId, SealantWorkspaceId } from "@mend/domain";
import {
  type Session,
  currentAgentProcess,
  agentProcessOutcome,
  type SessionProcess,
  executorEndOf,
  executorEndWords,
  executorHostStoppedWords,
  captureSaved,
  executorUnansweredWords,
  type MemoryLimitHit,
  sessionRootOf,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  asSealantUser,
  type WorkspaceRef,
  SealantCaptures,
  type SealantPlatformServices,
  SealantProcesses,
} from "@mend/sealant";
import type { DeploymentConfig } from "@mend/store";
import { Effect, Duration, Option, Context, Layer } from "effect";

import type { CaptureRuntime } from "../../capture-runtime.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import { makeEndOwnership } from "../../end-ownership.ts";
import type { EndOwnership } from "../../end-ownership.ts";
import { isStandbyPlaceholderAnswer } from "../../hot-pool.ts";
import { SessionRepository } from "../../session-repository.ts";
import {
  WORKSPACE_MEMORY_SCRIPT,
  parseWorkspaceMemory,
  agentNameOf,
} from "../../workspace-memory.ts";
import { CaptureObservations } from "../capture/capture-observations.ts";
import { DrainRegistry } from "../capture/drain-registry.ts";
import { EvidenceFences } from "../capture/evidence-fences.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { WorkspaceLookups } from "../capture/workspace-lookups.ts";
import { EXECUTOR_END_LOOKS } from "../executors.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";

/** What ExecutorEnds offers the rest of the engine. */
export interface ExecutorEndsShape {
  readonly settledOutcomeOf: (
    sessionId: SessionId,
    rows: readonly SessionProcess[],
  ) => Effect.Effect<{ readonly outcome: SessionOutcome; readonly summary: string | null }>;
  readonly endOwnership: EndOwnership<SealantWorkspaceId>;
  readonly launchNeverRan: (
    session: Session,
    rows: readonly SessionProcess[],
  ) => Effect.Effect<boolean>;
  readonly executorEndOfSession: (
    session: Session,
    workspaceId: SealantWorkspaceId | null,
  ) => Effect.Effect<{
    outcome: "failed" | "stopped";
    summary: string;
    evidence: { workspaceId: SealantWorkspaceId; version: number; settled: boolean } | null;
  }>;
  readonly confirmedExecutorEnd: (
    session: Session,
    end: {
      readonly outcome: SessionOutcome;
      readonly summary: string;
      readonly evidence?: {
        readonly workspaceId: string;
        readonly version: number;
        readonly settled: boolean;
      } | null;
    },
  ) => Effect.Effect<{
    readonly outcome: SessionOutcome;
    readonly summary: string;
    readonly evidence?: {
      readonly workspaceId: string;
      readonly version: number;
      readonly settled: boolean;
    } | null;
  }>;
  readonly executorLostOnEnd: (
    agentProcess: SessionProcess,
    onUnanswered: Effect.Effect<void, SessionNotFoundError>,
  ) => Effect.Effect<
    | { kind: "ending"; outcome?: never; summary?: never }
    | {
        outcome: "failed" | "stopped";
        summary: string;
        evidence: { workspaceId: SealantWorkspaceId; version: number; settled: boolean } | null;
        kind: "ended";
      }
    | { kind: "ended"; outcome: "failed"; summary: string }
    | null,
    SessionNotFoundError
  >;
  readonly investigatingEnds: Set<SessionId>;
  readonly memoryLimitHitOf: (
    agentProcess: SessionProcess,
    stopped: MemoryLimitHit["stopped"],
  ) => Effect.Effect<{
    readonly limitBytes: number | null;
    readonly stopped: "agent" | "process";
    readonly agent: string;
  } | null>;
  readonly sayMemoryOnLastTurn: (
    agentProcess: SessionProcess,
    hit: MemoryLimitHit,
  ) => Effect.Effect<void>;
}

/**
 * How an agent's or executor's end reads: the settled outcome, an end the platform confirmed, an
 * executor lost or retained, and a memory-limit stop.
 */
export class ExecutorEnds extends Context.Service<ExecutorEnds, ExecutorEndsShape>()(
  "@mend/sessions/engine/executors/ExecutorEnds",
) {
  static readonly make: Effect.Effect<
    ExecutorEndsShape,
    never,
    | SessionPrincipals
    | SealantPlatformServices
    | CaptureDrainPolicy
    | EvidenceFences
    | ExecutorIdentity
    | CaptureObservations
    | DrainRegistry
    | WorkspaceLookups
    | SessionRunsRepo
    | SessionCaptureObservationsRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | ConversationTurnsRepo
  > = Effect.gen(function* () {
    const sealantCaptures = yield* SealantCaptures;
    const sealantProcesses = yield* SealantProcesses;
    const conversations = yield* ConversationTurnsRepo;
    const drainPolicy = yield* CaptureDrainPolicy;
    const sessionCaptureObservations = yield* SessionCaptureObservationsRepo;
    const sessions = yield* SessionsRepo;
    const sessionLifecycle = yield* SessionLifecycleRepo;
    const sessionRuns = yield* SessionRunsRepo;
    const { capture } = yield* SessionPrincipals;
    const { adjustHold } = yield* DrainRegistry;
    const {
      executorAnswersOf,
      evidenceSettled,
      leasedExecutorOf,
      executorSealRecordOf,
      standbyPlaceholderOf,
      workspaceFinalFlushed,
    } = yield* ExecutorIdentity;
    const { withEvidenceLock, evidenceStillCurrent } = yield* EvidenceFences;
    const { lookupWorkspace } = yield* WorkspaceLookups;
    const { observeCaptureStatus } = yield* CaptureObservations;

    /**
     * The settled status of a session whose processes have all ended: what the last agent
     * run reported, else what the last agent process's exit says, else `completed` (nothing
     * ever ran — the caller names the outcome it wants in that case).
     */
    const settledOutcomeOf = Effect.fnUntraced(function* (
      sessionId: SessionId,
      rows: ReadonlyArray<SessionProcess>,
    ): Effect.fn.Return<{ readonly outcome: SessionOutcome; readonly summary: string | null }> {
      const latestRun = yield* sessionRuns.latestForSession(sessionId);
      if (
        latestRun !== null &&
        (latestRun.status === "completed" ||
          latestRun.status === "failed" ||
          latestRun.status === "stopped")
      ) {
        return { outcome: latestRun.status, summary: latestRun.summary };
      }
      const agent = currentAgentProcess(rows);
      const outcome = agent === null ? null : agentProcessOutcome(agent);
      if (agent !== null && outcome !== null) {
        return {
          outcome,
          summary: agent.exitCode === null ? null : `exited with code ${agent.exitCode}`,
        };
      }
      return { outcome: "completed", summary: null };
    });

    const endOwnership = makeEndOwnership<SealantWorkspaceId>({
      enter: (workspaceId) => adjustHold(workspaceId, 1),
      leave: (workspaceId) => adjustHold(workspaceId, -1),
    });

    /**
     * Capture mode: the session's executor was created (its workspace is on the row) and
     * nothing of the launch reached a harness in it — no process ran there and no run belongs
     * to it. Unless the owner stopped this launch, a drain that ends such an executor settles
     * `failed` with the launch's own words, never an older run's `completed`.
     */
    const launchNeverRan = Effect.fnUntraced(function* (
      session: Session,
      rows: ReadonlyArray<SessionProcess>,
    ) {
      const workspaceId = session.sealantWorkspaceId;
      if (capture === null || workspaceId === null) return false;
      if (rows.some((process) => process.sealantWorkspaceId === workspaceId)) return false;
      const latestRun = yield* sessionRuns.latestForSession(session.id);
      return latestRun?.sealantWorkspaceId !== workspaceId;
    });

    /**
     * An executor the platform confirmed gone without Mend asking, as observed
     * (`executorEndOf`): its own final flush registered last → `stopped` and `stopped outside
     * Mend · saved at …`; anything else → `failed` and `executor lost · last saved … · changes
     * after that were not saved`, with Mend's last reading of its queue when that came after.
     */
    const executorEndOfSession = Effect.fnUntraced(function* (
      session: Session,
      workspaceId: SealantWorkspaceId | null,
    ) {
      // What the executor answered, whichever session asked (review 2026-09-28 (5) #3): a
      // joined session's later unsaved answer revokes the holder's save as much as its own.
      const answers =
        workspaceId === null
          ? { saved: null, unsaved: [], version: 0, placeholder: null }
          : yield* executorAnswersOf(session, workspaceId);
      // An answer asked and not yet published may revoke any save: until it is, none stands
      // and none is refuted — completion unknown (cross-repo decision 18, review 2026-09-28
      // (7) #3).
      const settled = workspaceId === null || (yield* evidenceSettled(workspaceId));
      const saved = answers.saved;
      const chain = capture === null ? null : yield* capture.chains.headOf(sessionRootOf(session));
      const head = chain?.head ?? null;
      const sections = head?.sections;
      const epoch =
        workspaceId === null
          ? null
          : ((yield* leasedExecutorOf(session, workspaceId))?.epoch ?? null);
      // The seal as recorded: `executorEndOf` weighs it against the answers after it itself,
      // and names it as the last confirmed save when one revoked it.
      const sealRecord =
        workspaceId === null ? null : yield* executorSealRecordOf(session, workspaceId);
      const unsaved = answers.unsaved;
      const observedPosition = yield* sessionCaptureObservations.captureObservedPositionOf(
        session.id,
      );
      // The row's queue reading, when a claimed standby made it under its placeholder, is no
      // more this executor's unsaved work than the answers left out above (SLNT-1044).
      const placeholder =
        workspaceId === null || observedPosition === null
          ? null
          : (answers.placeholder ?? (yield* standbyPlaceholderOf(session, workspaceId)));
      const placeholderReading =
        placeholder !== null && isStandbyPlaceholderAnswer(observedPosition, placeholder);
      const end = executorEndOf({
        head:
          head === null
            ? null
            : {
                kind: head.kind,
                n: head.n,
                registeredAt: head.createdAt,
                bulkPending:
                  typeof sections === "object" &&
                  sections !== null &&
                  "bulk" in sections &&
                  sections.bulk === "pending",
              },
        executorStartedAt: session.executorStartedAt,
        // The queue reading with where the executor made it (review 2026-09-28 (7) #4): the
        // same answer the executor's evidence keeps, ordered against a seal the same way.
        reading: placeholderReading
          ? { pending: null, pendingBytes: null, observedAt: null, position: null }
          : {
              pending: session.capturePending,
              pendingBytes: session.capturePendingBytes,
              observedAt: session.captureObservedAt,
              position: observedPosition,
            },
        // This executor's own `complete: true`, under this executor's epoch when both are known.
        finalSaved:
          saved === null ||
          workspaceId === null ||
          saved.workspaceId !== workspaceId ||
          (epoch !== null && saved.epoch !== null && saved.epoch !== epoch)
            ? null
            : { at: saved.at, n: saved.n, position: saved.position ?? null },
        sealed:
          sealRecord === null
            ? null
            : {
                at: sealRecord.seal.sealedAt,
                n: sealRecord.seal.n,
                position: sealRecord.position,
              },
        // Every answer of this executor that said it held unsaved work and no other was made
        // after: a save stands only over all of them (review 2026-09-28 (4) #9, (6) #6, (9) #4).
        unsaved: unsaved
          .filter((answer) => workspaceId !== null && answer.workspaceId === workspaceId)
          .map((answer) => ({
            at: answer.at,
            words: answer.words,
            position: answer.position ?? null,
          })),
        settled,
      });
      const outcome: SessionOutcome = end.kind === "saved" ? "stopped" : "failed";
      return {
        outcome,
        summary: executorEndWords(end),
        // What a "saved" commit is checked against (`confirmedExecutorEnd`).
        evidence: workspaceId === null ? null : { workspaceId, version: answers.version, settled },
      };
    });

    /**
     * An end that reads saved, confirmed right before it is committed (cross-repo decision 18):
     * under the executor's permit, the evidence it was read from is still the current version
     * and settled — else it is read again, under the permit, and that is what is committed.
     */
    const confirmedExecutorEnd = Effect.fnUntraced(function* (
      session: Session,
      end: {
        readonly outcome: SessionOutcome;
        readonly summary: string;
        readonly evidence?: {
          readonly workspaceId: string;
          readonly version: number;
          readonly settled: boolean;
        } | null;
      },
    ) {
      if (end.outcome !== "stopped" || end.evidence === null || end.evidence === undefined) {
        return end;
      }
      const evidence = end.evidence;
      const workspaceId = SealantWorkspaceId.make(evidence.workspaceId);
      return yield* withEvidenceLock(
        workspaceId,
        Effect.gen(function* () {
          if (yield* evidenceStillCurrent(evidence)) return end;
          const again = yield* executorEndOfSession(session, workspaceId);
          yield* Effect.logInfo(
            "session engine: capture mode · the executor's evidence moved while its end was read · read again",
          ).pipe(
            Effect.annotateLogs({
              sessionId: session.id,
              workspaceId,
              before: end.summary,
              after: again.summary,
            }),
          );
          return again;
        }),
      );
    });

    /**
     * Capture mode: how an agent's observed end reads when its executor may be ending too. Every
     * look reads the session again, so a stop that starts its drain while Mend is still looking
     * wins:
     * - `ending`: Mend is ending that executor itself (a drain under way, a final flush it
     *   sent): the harness ended because Mend asked, and nothing is lost by it;
     * - `ended`: the executor ended without Mend asking, as observed (`executorEndOfSession`):
     *   it answered `complete: true` for a final flush of its own (it closed admission, so an
     *   exec there is refused while it waits for its stop), or the platform says it is gone;
     *   An executor that never answered any of the looks is `ended` too, as unknown: `executor
     *   not answering · last saved … · completion unknown` — never the harness's own outcome;
     * - null: not lost — the executor answers (the harness ended on its own).
     * `onUnanswered` runs once, the first time the executor does not answer: the harness is
     * gone, whatever the executor's end turns out to be.
     */
    const executorLostOnEnd = Effect.fn("SessionEngine.executorLostOnEnd")(function* (
      agentProcess: SessionProcess,
      onUnanswered: Effect.Effect<void, SessionNotFoundError>,
    ) {
      if (capture === null) return null;
      const workspaceId = agentProcess.sealantWorkspaceId;
      let unanswered = false;
      for (let look = 1; look <= EXECUTOR_END_LOOKS; look += 1) {
        const session = yield* sessions.byId(agentProcess.sessionId);
        if (
          session.captureDrain !== null ||
          (yield* workspaceFinalFlushed(session.worktreeId, workspaceId))
        ) {
          return { kind: "ending" as const };
        }
        const lookup = yield* lookupWorkspace(workspaceId).pipe(asSealantUser(session.ownerUserId));
        if (lookup.kind === "gone") {
          return {
            kind: "ended" as const,
            ...(yield* executorEndOfSession(session, workspaceId)),
          };
        }
        if (lookup.kind === "found") {
          const answers = yield* sealantProcesses.exec(lookup.workspace.id, ["true"]).pipe(
            Effect.map((result) => result.exitCode === 0),
            Effect.timeoutOption(Duration.seconds(10)),
            Effect.map(Option.getOrElse(() => false)),
            Effect.catch(() => Effect.succeed(false)),
            asSealantUser(session.ownerUserId),
          );
          if (answers) {
            // An executor that answers may be one sealant restarted on its own disk to save it,
            // after the host's Docker stopped or killed it under the harness: then the harness
            // did not finish, the host ended it (RC 0.36.0-next.768).
            if (!(yield* executorRetained(session, lookup.workspace))) return null;
            const head =
              capture === null
                ? null
                : ((yield* capture.chains.headOf(sessionRootOf(session)))?.head ?? null);
            return {
              kind: "ended" as const,
              outcome: "failed" as const,
              summary: executorHostStoppedWords(
                head === null ? null : { n: head.n, at: head.createdAt },
              ),
            };
          }
        }
        if (!unanswered) {
          unanswered = true;
          yield* onUnanswered;
        }
        if (lookup.kind === "found") {
          // An executor that refuses an exec may have closed admission for a final flush of
          // its own: its status says whether that completed.
          const reading = yield* observeCaptureStatus(session, lookup.workspace);
          if (reading !== null && captureSaved(reading)) {
            const current = yield* sessions.byId(agentProcess.sessionId);
            return {
              kind: "ended" as const,
              ...(yield* executorEndOfSession(current, workspaceId)),
            };
          }
        }
        if (look < EXECUTOR_END_LOOKS) yield* Effect.sleep(drainPolicy.pollInterval);
      }
      if (!unanswered) return null;
      // Every look went unanswered and nothing said how the executor ended: its fate is
      // unknown, and the harness's own outcome (a `completed`) is not what happened to the work.
      const session = yield* sessions.byId(agentProcess.sessionId);
      const head =
        capture === null
          ? null
          : ((yield* capture.chains.headOf(sessionRootOf(session)))?.head ?? null);
      return {
        kind: "ended" as const,
        outcome: "failed" as const,
        summary: executorUnansweredWords(head === null ? null : { n: head.n, at: head.createdAt }),
      };
    });

    /**
     * Whether sealant retains this executor: it ended on its runtime without a complete final flush
     * (a `docker stop` past its timeout, a Docker restart), and sealant keeps it, or has restarted
     * it on its own disk, to save what it holds. One that answers an exec while retained is that
     * restart: not the boot the harness ran in. False when sealant cannot be asked or does not say.
     */
    const executorRetained = Effect.fnUntraced(function* (
      session: Session,
      workspace: WorkspaceRef,
    ) {
      const drain = yield* sealantCaptures.captureDrain(workspace.id).pipe(
        Effect.timeoutOption(Duration.seconds(5)),
        Effect.map(Option.getOrNull),
        Effect.orElseSucceed(() => null),
        asSealantUser(session.ownerUserId),
      );
      return drain?.kind === "drain" && drain.retained;
    });

    /** Sessions whose agent's end is being looked into (`executorLostOnEnd`). */
    const investigatingEnds = new Set<SessionId>();

    /**
     * What the kernel stopped in an agent's workspace for reaching its memory limit since Mend
     * last looked there (SLNT-1233), or null. Read when a turn ends and when the agent ends;
     * each kill is said once (`SessionLifecycleRepo.noteMemoryKills`). Bounded and best effort: a
     * workspace that does not answer, or is not a cgroup of its own, says nothing.
     */
    const memoryLimitHitOf = (agentProcess: SessionProcess, stopped: MemoryLimitHit["stopped"]) =>
      Effect.gen(function* () {
        const workspaceId = agentProcess.sealantWorkspaceId;
        if (workspaceId === null) return null;
        const lookup = yield* lookupWorkspace(workspaceId);
        if (lookup.kind !== "found") return null;
        const result = yield* sealantProcesses.exec(lookup.workspace.id, [
          "sh",
          "-c",
          WORKSPACE_MEMORY_SCRIPT,
        ]);
        const reading = parseWorkspaceMemory(result.stdout);
        if (reading === null) return null;
        const fresh = yield* sessionLifecycle.noteMemoryKills(
          agentProcess.sessionId,
          workspaceId,
          reading.kills,
        );
        if (!fresh) return null;
        const hit: MemoryLimitHit = {
          limitBytes: reading.limitBytes,
          stopped,
          agent: agentNameOf(agentProcess.harness),
        };
        yield* Effect.logWarning("session engine: workspace reached its memory limit").pipe(
          Effect.annotateLogs({
            sessionId: agentProcess.sessionId,
            workspaceId,
            kills: reading.kills,
            limitBytes: reading.limitBytes,
            stopped,
          }),
        );
        return hit;
      }).pipe(
        Effect.timeoutOption(Duration.seconds(15)),
        Effect.map(Option.getOrElse(() => null)),
        Effect.catch(() => Effect.succeed(null)),
      );

    /** Say a memory-limit stop under the agent's latest turn, the one it was on when stopped. */
    const sayMemoryOnLastTurn = (agentProcess: SessionProcess, hit: MemoryLimitHit) =>
      Effect.gen(function* () {
        const last = (yield* conversations.listTurns(agentProcess.sessionId).pipe(Effect.orDie))
          .filter((turn) => turn.processId === agentProcess.id && turn.startedAt !== null)
          .at(-1);
        if (last !== undefined) yield* conversations.setTurnMemoryLimit(last.id, hit);
      }).pipe(
        Effect.ignore({
          log: "Warn",
          message: "session engine: the memory-limit stop was not said on the agent's last turn",
        }),
      );

    return ExecutorEnds.of({
      settledOutcomeOf,
      endOwnership,
      launchNeverRan,
      executorEndOfSession,
      confirmedExecutorEnd,
      executorLostOnEnd,
      investigatingEnds,
      memoryLimitHitOf,
      sayMemoryOnLastTurn,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    ExecutorEnds,
    never,
    | SessionPrincipals
    | SealantPlatformServices
    | CaptureDrainPolicy
    | EvidenceFences
    | ExecutorIdentity
    | CaptureObservations
    | DrainRegistry
    | WorkspaceLookups
    | SessionRunsRepo
    | SessionCaptureObservationsRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | ConversationTurnsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ExecutorEnds,
    never,
    | ProjectRepositories
    | WorktreesRepo
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SealantPlatformServices
    | CaptureDrainPolicy
    | HotWorkspacesRepo
    | SessionRepository
    | ServiceForwardsRepo
    | SetupRunsRepo
    | SessionRunsRepo
    | AgentMemoryHomesRepo
    | CaptureRetentionRepo
    | SessionCaptureObservationsRepo
    | SessionLifecycleRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | SessionsRepo
    | ConversationTurnsRepo
    | SessionProcessesRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          EvidenceFences.layer,
          ExecutorIdentity.layer,
          CaptureObservations.layer,
          DrainRegistry.layer,
          WorkspaceLookups.layer,
        ),
      ),
    ),
  );
}
