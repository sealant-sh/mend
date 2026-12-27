import * as fs from "node:fs/promises";
import * as path from "node:path";

import { NativeHistoryError, readNativeHistorySeed } from "@mend/agent-protocol";
import {
  type ProjectNotFoundError,
  SessionsRepo,
  SessionLaunchRecordsRepo,
  ConversationTurnsRepo,
  ConversationTerminalTurnsRepo,
  SessionHistoryRepo,
  SessionRollbacksRepo,
  WorktreesRepo,
  SessionRunsRepo,
  SessionProcessesRepo,
  type UserGitAuthorRepo,
  type RemovalFencesRepo,
  type HarnessLayoutsRepo,
  type SessionChannelTokensRepo,
  type HotWorkspacesRepo,
  type UserAgentLoginsRepo,
  type SetupRunsRepo,
  type ServiceForwardsRepo,
  type WorktreeChangesRepo,
  type CheckpointsRepo,
  type OrganizationSettingsRepo,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type ExecutorRetirementsRepo,
  type SharedConversationsRepo,
  type LinuxIdentitiesRepo,
  type AgentMemoryHomesRepo,
  type CaptureRetentionRepo,
  type SessionLifecycleRepo,
  type SessionListsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionExecutorsRepo,
  type SessionCaptureDrainsRepo,
  ProjectRepositories,
} from "@mend/db";
import { type SessionId, type SealantRunId } from "@mend/domain";
import type { SpeedMode } from "@mend/domain/workbench";
import {
  type SessionProcess,
  type AgentTurn,
  type Session,
  type NativeHistoryObservation,
  TurnBoundaryId,
  turnSelectionOf,
  type TurnSelection,
  type BoundaryUnavailableReason,
  type EffortLevel,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import { type PersonLayoutPlatform, type SealantPlatformServices } from "@mend/sealant";
import {
  readCaptureFileBytes,
  BlobStore,
  harnessHomePathOf,
  processStatePathOf,
  type DeploymentConfig,
} from "@mend/store";
import { Effect, Clock, Context, Layer } from "effect";

import { type CaptureDrainPolicy, type CaptureRuntime } from "../../capture-runtime.ts";
import { type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { backfillFromNative } from "../../native-backfill.ts";
import { relativeTo, underPlace } from "../../person-readers.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { SessionRepository } from "../../session-repository.ts";
import { type WorktreeReads } from "../../worktree-reads.ts";
import { type TurnEnd } from "../executors.ts";
import { CapturedHomes } from "../executors/captured-homes.ts";
import { Checkpoints } from "../executors/checkpoints.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";

/** A conversation's history: each turn's boundary and the session's origin sealed with their checkpoints, a fork's selection, and native history read back. */
export interface TurnBoundariesShape {
  /** A session's own pre-prompt file boundary, including a fork's inherited native prefix. */
  readonly sealSessionOrigin: (agent: SessionProcess, fresh: boolean) => Effect.Effect<void>;
  readonly sealTurnBoundary: (
    session: Session,
    agent: SessionProcess,
    turn: AgentTurn,
    native:
      | {
          readonly cutoff:
            | {
                readonly provider: "codex";
                readonly threadId: string;
                readonly throughTurnId: string;
                readonly historyMode: "legacy" | "paginated";
              }
            | {
                readonly provider: "claude";
                readonly sessionId: string;
                readonly throughMessageId: string;
              };
          readonly providerVersion: string;
        }
      | undefined,
    cursor: { readonly sealantRunId: SealantRunId | null; readonly sequence: bigint },
  ) => Effect.Effect<void>;
  readonly forkSelectionFor: (
    sessionId: SessionId,
    selected:
      | {
          readonly model: string | null;
          readonly effort: EffortLevel | null;
          readonly harness: "codex" | "claude" | "antigravity";
          readonly interactionMode: "default" | "plan";
          readonly permissionMode?: "bypass" | "ask";
          readonly speed?: SpeedMode;
        }
      | undefined,
  ) => Effect.Effect<
    | {
        readonly model: string | null;
        readonly effort: EffortLevel | null;
        readonly harness: "codex" | "claude" | "antigravity";
        readonly interactionMode: "default" | "plan";
        readonly permissionMode?: "bypass" | "ask";
        readonly speed?: SpeedMode;
      }
    | undefined
  >;
  /**
   * Mode switch, the history half: land the newest same-harness agent's
   * native transcript (harvested to `transcript.native`) as durable
   * conversation turns past the ingest cursor. Never blocks the switch —
   * live turns still work with missing history, and the transcript view
   * keeps the full record either way.
   */
  readonly backfillNativeHistory: (
    session: Session,
    sourceAgent: SessionProcess | null,
  ) => Effect.Effect<void, ProjectNotFoundError>;
}

/** A conversation's history: each turn's boundary and the session's origin sealed with their checkpoints, a fork's selection, and native history read back. */
export class TurnBoundaries extends Context.Service<TurnBoundaries, TurnBoundariesShape>()(
  "@mend/sessions/engine/conversation-state/TurnBoundaries",
) {
  static readonly make: Effect.Effect<
    TurnBoundariesShape,
    never,
    | SessionRunsRepo
    | WorktreesRepo
    | SessionRepository
    | SessionPrincipals
    | Checkpoints
    | CapturedHomes
    | SessionHistoryRepo
    | SessionRollbacksRepo
    | SessionLaunchRecordsRepo
    | SessionsRepo
    | ConversationTerminalTurnsRepo
    | ConversationTurnsRepo
    | ProjectRepositories
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const conversationTurns = yield* ConversationTurnsRepo;
    const conversationTerminalTurns = yield* ConversationTerminalTurnsRepo;
    const sessions = yield* SessionsRepo;
    const sessionLaunchRecords = yield* SessionLaunchRecordsRepo;
    const sessionRuns = yield* SessionRunsRepo;
    const processes = yield* SessionProcessesRepo;
    const projectRepositories = yield* ProjectRepositories;
    const worktreesRepo = yield* WorktreesRepo;
    const history = yield* SessionHistoryRepo;
    const sessionRollbacks = yield* SessionRollbacksRepo;
    const sessionRepo = yield* SessionRepository;
    const { capture } = yield* SessionPrincipals;
    const { tryCheckpoint, takeWorktreeSnapshot } = yield* Checkpoints;
    const { capturedHomeOf } = yield* CapturedHomes;

    const sealTurnBoundary = Effect.fnUntraced(function* (
      session: Session,
      agent: SessionProcess,
      turn: AgentTurn,
      native: NativeHistoryObservation | undefined,
      cursor: { readonly sealantRunId: SealantRunId | null; readonly sequence: bigint },
    ) {
      const unavailable = (reason: BoundaryUnavailableReason) =>
        history.observe({ kind: "unavailable", sessionId: session.id, turnId: turn.id, reason });
      // The turn's own checkpoint, named for it, and taken whatever the capture says: one Mend
      // can't confirm holds exactly this turn's files says why (SLNT-1263).
      const turnEnd = (barrier: boolean): TurnEnd => ({
        turnId: turn.id,
        barrier,
        nextSent: conversationTurns.turnSentAfter(session.id, turn.ordinal),
      });
      // A boundary retains one repository's files. With several, going back to it or forking from
      // it would take a part of the turn's work for the whole, so the turn has none.
      if (native === undefined || cursor.sealantRunId === null || session.rootWorktreeId !== null) {
        yield* tryCheckpoint(session, "turn-boundary", cursor, undefined, turnEnd(false));
        return yield* unavailable("native_boundary_unknown");
      }
      const worktree = yield* worktreesRepo.byId(session.worktreeId).pipe(Effect.orDie);
      const taken = yield* takeWorktreeSnapshot(
        worktree,
        "turn-boundary",
        session.id,
        cursor,
        false,
        undefined,
        turnEnd(true),
      ).pipe(
        Effect.catch((error) =>
          unavailable(
            error._tag === "CapturesBehindError" ? "capture_not_caught_up" : "checkpoint_failed",
          ).pipe(Effect.as(null)),
        ),
      );
      if (taken === null) return;
      // Going back in the conversation to this turn needs its files exactly: a checkpoint Mend
      // can't confirm stays for review and going back to it, and is no rewind point.
      if (taken.checkpoint.unconfirmed !== undefined)
        return yield* unavailable(
          taken.checkpoint.unconfirmed === "capture-behind"
            ? "capture_not_caught_up"
            : "next_turn_started",
        );
      if (taken.gitHead === null) return yield* unavailable("checkpoint_failed");
      const seed = yield* Effect.gen(function* () {
        if (capture !== null) {
          const home = yield* capturedHomeOf(session, agent, taken.captureId);
          if (home === null)
            return yield* new NativeHistoryError({
              message: "The authorized native conversation home is unavailable.",
            });
          const paths = home.files.flatMap((file) => {
            const relative = relativeTo(home.place, file.path);
            return relative === null || file.entry.kind !== "file"
              ? []
              : [home.place.homePathOf(relative)];
          });
          return yield* readNativeHistorySeed({
            observation: native,
            paths,
            read: (relative) =>
              readCaptureFileBytes(
                home.manifest,
                "workspace",
                underPlace(home.place, home.place.savedPathOf(relative)),
              ).pipe(
                Effect.provideService(BlobStore, capture.blobs),
                Effect.flatMap((bytes) =>
                  Effect.try({
                    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
                    catch: () =>
                      new NativeHistoryError({
                        message: "Native history is not complete UTF-8.",
                      }),
                  }),
                ),
                Effect.mapError(
                  () =>
                    new NativeHistoryError({
                      message: "Native history is missing or incomplete in the selected capture.",
                    }),
                ),
              ),
          });
        }
        const repository = yield* projectRepositories.firstOf(session.projectId);
        const root = harnessHomePathOf(repository.storePath, session.id);
        const entries = yield* Effect.tryPromise({
          try: () => fs.readdir(root, { recursive: true, withFileTypes: true }),
          catch: () =>
            new NativeHistoryError({ message: "The retained native home is unavailable." }),
        });
        const paths = entries
          .filter((entry) => entry.isFile())
          .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)));
        return yield* readNativeHistorySeed({
          observation: native,
          paths,
          read: (relative) =>
            Effect.tryPromise({
              try: async () => {
                const resolved = path.join(root, relative);
                const actual = await fs.realpath(resolved);
                if (actual !== resolved) throw new Error("Native history path crosses a link.");
                return new TextDecoder("utf-8", { fatal: true }).decode(await fs.readFile(actual));
              },
              catch: () =>
                new NativeHistoryError({
                  message: "Native history could not be read from the authorized home.",
                }),
            }),
        });
      }).pipe(Effect.catch(() => unavailable("native_history_missing").pipe(Effect.as(null))));
      if (seed === null) return;
      yield* history.saveSeed(seed.manifest, seed.files);
      const id = TurnBoundaryId.make(`boundary-${turn.id}`);
      const reviewBase = { sha: worktree.baseSha, ref: worktree.baseRef ?? worktree.baseSha };
      const repositorySeed = yield* sessionRepo
        .retainHistory({
          id,
          projectId: session.projectId,
          worktreeId: session.worktreeId,
          captureId: taken.captureId,
          checkpointSha: taken.checkpoint.sha,
          gitHead: taken.gitHead,
          reviewBase,
        })
        .pipe(
          Effect.map((retained) => ({ retained })),
          Effect.catch(() => unavailable("checkpoint_failed").pipe(Effect.as(null))),
        );
      if (repositorySeed === null) return;
      const now = new Date(clock.currentTimeMillisUnsafe());
      const selection =
        turn.selection ?? turnSelectionOf(session.harness, session.model, session.effort);
      if (selection === null) return yield* unavailable("unsupported_native_format");
      yield* history.observe({
        kind: "ready",
        boundary: {
          id,
          sessionId: session.id,
          revision: (yield* sessionRollbacks.historyPosition(session.id))?.historyRevision ?? 0,
          anchor: { kind: "turn", turnId: turn.id },
          checkpointId: taken.checkpoint.id,
          checkpointSha: taken.checkpoint.sha,
          nativeSeedId: seed.manifest.id,
          selection,
          gitHead: taken.gitHead,
          reviewBase,
          repositorySeed: repositorySeed.retained,
          observedAt: now,
          nativeObservedAt: now,
          record: { runId: cursor.sealantRunId, seq: cursor.sequence },
        },
      });
    });

    /** A session's own pre-prompt file boundary, including a fork's inherited native prefix. */
    const sealSessionOrigin = Effect.fnUntraced(function* (agent: SessionProcess, fresh: boolean) {
      const session = yield* sessions.byId(agent.sessionId).pipe(Effect.orDie);
      const observations = yield* history.observations(session.id);
      if (
        observations.some((item) => item.kind === "ready" && item.boundary.anchor.kind !== "turn")
      )
        return;
      const unavailable = () =>
        history.observe({
          kind: "unavailable",
          sessionId: session.id,
          turnId: null,
          reason: "native_boundary_unknown",
        });
      const local = yield* conversationTurns.listTurns(session.id).pipe(Effect.orDie);
      if (local.some((turn) => turn.providerTurnId !== null || turn.startedAt !== null))
        return yield* unavailable();
      const fork = yield* history.fork(session.id);
      if (
        (!fresh && fork === null) ||
        agent.sealantRunId === null ||
        session.rootWorktreeId !== null
      )
        return yield* unavailable();
      const selection = turnSelectionOf(session.harness, session.model, session.effort);
      if (selection === null) return yield* unavailable();
      const worktree = yield* worktreesRepo.byId(session.worktreeId).pipe(Effect.orDie);
      const runId = agent.sealantRunId;
      const run = yield* sessionRuns.bySealantRunId(runId).pipe(Effect.orDie);
      const cursor = { sealantRunId: agent.sealantRunId, sequence: run?.lastSeenSequence ?? 0n };
      // Only a typed failure to take the snapshot or retain its files means the native boundary
      // cannot be proved; a database failure or a broken invariant below propagates as itself.
      const taken = yield* takeWorktreeSnapshot(
        worktree,
        "turn-boundary",
        session.id,
        cursor,
        true,
      ).pipe(Effect.catch(() => Effect.succeed(null)));
      if (taken === null || taken.gitHead === null) return yield* unavailable();
      const gitHead = taken.gitHead;
      const id = TurnBoundaryId.make(`origin-${session.id}`);
      const reviewBase = { sha: worktree.baseSha, ref: worktree.baseRef ?? worktree.baseSha };
      const retained = yield* sessionRepo
        .retainHistory({
          id,
          projectId: session.projectId,
          worktreeId: session.worktreeId,
          captureId: taken.captureId,
          checkpointSha: taken.checkpoint.sha,
          gitHead,
          reviewBase,
        })
        .pipe(
          Effect.map((repositorySeed) => ({ repositorySeed })),
          Effect.catch(() => Effect.succeed(null)),
        );
      if (retained === null) return yield* unavailable();
      const { repositorySeed } = retained;
      const now = new Date(clock.currentTimeMillisUnsafe());
      yield* history.observe({
        kind: "ready",
        boundary: {
          id,
          sessionId: session.id,
          revision: session.historyRevision,
          anchor:
            fork === null
              ? { kind: "threadStart" }
              : { kind: "forkBase", sourceBoundaryId: fork.provenance.sourceBoundaryId },
          checkpointId: taken.checkpoint.id,
          checkpointSha: taken.checkpoint.sha,
          nativeSeedId: fork?.provenance.sourceNativeSeedId ?? null,
          ...(fork === null
            ? {
                originProof: {
                  processId: agent.id,
                  beforeFirstDispatch: true,
                  contextSnapshotId: session.contextSnapshotId,
                },
              }
            : {}),
          selection,
          gitHead,
          reviewBase,
          repositorySeed,
          observedAt: now,
          nativeObservedAt: now,
          record: { runId, seq: cursor.sequence },
        },
      });
    });

    const forkSelectionFor = Effect.fnUntraced(function* (
      sessionId: SessionId,
      selected: TurnSelection | undefined,
    ) {
      if (selected !== undefined) return selected;
      const fork = yield* history.fork(sessionId);
      if (
        fork === null ||
        (yield* conversationTurns.listTurns(sessionId).pipe(Effect.orDie)).length > 0
      )
        return undefined;
      return (yield* history.boundary(fork.provenance.sourceBoundaryId))?.selection;
    });

    /**
     * Mode switch, the history half: land the newest same-harness agent's
     * native transcript (harvested to `transcript.native`) as durable
     * conversation turns past the ingest cursor. Never blocks the switch —
     * live turns still work with missing history, and the transcript view
     * keeps the full record either way.
     */
    const backfillNativeHistory = Effect.fn("SessionEngine.backfillNativeHistory")(function* (
      session: Session,
      sourceAgent: SessionProcess | null,
    ) {
      if (sourceAgent === null || sourceAgent.harness === null) return;
      const refreshed = yield* processes.byId(sourceAgent.id);
      const providerSessionId =
        refreshed?.providerSessionId ?? sourceAgent.providerSessionId ?? session.providerSessionId;
      if (providerSessionId === null) return;
      const repository = yield* projectRepositories.firstOf(session.projectId);
      const transcriptPath = path.join(
        processStatePathOf(repository.storePath, session.id, sourceAgent.id),
        "transcript.native",
      );
      const native = yield* Effect.promise(() =>
        fs.readFile(transcriptPath, "utf8").catch(() => null),
      );
      if (native === null || native === "") return;
      const cursor = yield* sessionLaunchRecords.nativeIngestCursor(session.id);
      const parsed = backfillFromNative(sourceAgent.harness, providerSessionId, native, cursor);
      if (parsed === null) return;
      const landed = yield* conversationTerminalTurns.backfillConversation(
        session.id,
        sourceAgent.id,
        parsed.turns,
      );
      yield* sessionLaunchRecords.setNativeIngestCursor(session.id, parsed.cursor);
      yield* Effect.logInfo("session engine: native history backfilled").pipe(
        Effect.annotateLogs({
          sessionId: session.id,
          processId: sourceAgent.id,
          turns: landed,
        }),
      );
    });

    return TurnBoundaries.of({
      sealSessionOrigin,
      sealTurnBoundary,
      forkSelectionFor,
      backfillNativeHistory,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    TurnBoundaries,
    never,
    | SessionRunsRepo
    | WorktreesRepo
    | SessionRepository
    | SessionPrincipals
    | Checkpoints
    | CapturedHomes
    | SessionHistoryRepo
    | SessionRollbacksRepo
    | SessionLaunchRecordsRepo
    | SessionsRepo
    | ConversationTerminalTurnsRepo
    | ConversationTurnsRepo
    | ProjectRepositories
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    TurnBoundaries,
    never,
    | SealantPlatformServices
    | CaptureDrainPolicy
    | UserGitAuthorRepo
    | WorktreesRepo
    | RemovalFencesRepo
    | HarnessLayoutConfig
    | PersonLayoutPlatform
    | ResourceRuntime
    | SessionChannelTokensRepo
    | HotWorkspacesRepo
    | UserAgentLoginsRepo
    | SetupRunsRepo
    | ServiceForwardsRepo
    | SessionRepository
    | SessionRunsRepo
    | WorktreeChangesRepo
    | WorktreeReads
    | CheckpointsRepo
    | (
        | SessionsRepo
        | SessionLaunchRecordsRepo
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | NetworkConfig
      )
    | OrganizationMembersRepo
    | ExecutorRetirementsRepo
    | HarnessLayoutsRepo
    | SharedConversationsRepo
    | LinuxIdentitiesRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | SessionRollbacksRepo
    | CaptureRetentionRepo
    | SessionLifecycleRepo
    | SessionListsRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionCaptureDrainsRepo
    | ConversationTerminalTurnsRepo
    | ConversationTurnsRepo
    | ProjectRepositories
    | SessionProcessesRepo
    | SessionProcessObservationsRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(Checkpoints.layer, SessionPrincipals.layer, CapturedHomes.layer),
      ),
    ),
  );
}
