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
  SessionProcessObservationsRepo,
  OrganizationMembersRepo,
  PreviewControlsRepo,
  LinuxIdentitiesRepo,
  SharedConversationsRepo,
  ExecutorRetirementsRepo,
  AgentMemoryHomesRepo,
  CaptureRetentionRepo,
  SessionLifecycleRepo,
  SessionExecutorEvidenceRepo,
  SessionExecutorsRepo,
  SessionLaunchRecordsRepo,
  SessionListsRepo,
  SessionRecoveryReadsRepo,
} from "@mend/db";
import {
  type SessionNotFoundError,
  SessionRunsRepo,
  SessionsRepo,
  SessionCaptureDrainsRepo,
  SessionCaptureObservationsRepo,
  type SessionProcessesRepo,
  ScreensRepo,
  ServiceForwardsRepo,
  SetupRunsRepo,
  SessionChannelTokensRepo,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationTurnsRepo,
  type ConversationTerminalTurnsRepo,
  type HarnessLayoutsRepo,
  type EventPublisher,
} from "@mend/db";
import { type SessionId, SealantWorkspaceId } from "@mend/domain";
import {
  type Session,
  type CaptureDrainReason,
  executorSavedWords,
  type CaptureReading,
  captureSaved,
  captureDrainStep,
  captureUnsavedWordsOf,
  type CaptureDrainStep,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import type { PersonLayoutPlatform, SealantPlatformServices } from "@mend/sealant";
import { SealantPlatformError } from "@mend/sealant";
import type {
  DeploymentConfig,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
} from "@mend/store";
import { inOwnTrace } from "@mend/telemetry";
import { Effect, Exit, Clock, Context, Layer } from "effect";

import type { AccessPolicyStore } from "../../access-policy.ts";
import type { CaptureRuntime } from "../../capture-runtime.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import type { ForwardAdapter } from "../../forward.ts";
import type { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { ProtocolHost } from "../../protocol-host.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import type { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import { SessionSocketHost } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { type DrainWord, type DrainState } from "../capture.ts";
import { CaptureObservations } from "../capture/capture-observations.ts";
import { DeferredWork } from "../capture/deferred-work.ts";
import { DrainRegistry } from "../capture/drain-registry.ts";
import { EvidenceFences } from "../capture/evidence-fences.ts";
import { ExecutorEndWrites } from "../capture/executor-end-writes.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { WorkspaceLookups } from "../capture/workspace-lookups.ts";
import {
  FINAL_ANSWER_REUSE_MS,
  harvestReadyOf,
  EVIDENCE_SETTLE_WAIT,
  DRAIN_SPAN_BUDGET_MS,
} from "../drains.ts";
import { ExecutorEnds } from "../executors/executor-ends.ts";
import { SessionRunWrites } from "../executors/session-runs.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import { WorkspaceTermination } from "./workspace-termination.ts";

/** What DrainPasses offers the rest of the engine. */
export interface DrainPassesShape {
  readonly runDrain: (
    sessionId: SessionId,
    workspaceId: SealantWorkspaceId,
    reason: "stop" | "relaunch" | "replacement",
    force: boolean,
  ) => Effect.Effect<
    "gone" | "terminated" | "stop-requested" | "kept" | "in-use" | "discarded",
    SessionNotFoundError | SealantPlatformError
  >;
}

/**
 * One drain of an executor, start to end: a FINAL flush, what is left, and whether the workspace is
 * kept or terminated.
 */
export class DrainPasses extends Context.Service<DrainPasses, DrainPassesShape>()(
  "@mend/sessions/engine/drains/DrainPasses",
) {
  static readonly make: Effect.Effect<
    DrainPassesShape,
    never,
    | SessionPrincipals
    | CaptureDrainPolicy
    | EvidenceFences
    | ExecutorIdentity
    | CaptureObservations
    | DrainRegistry
    | DeferredWork
    | ExecutorEndWrites
    | WorkspaceLookups
    | ExecutorEnds
    | WorkspaceTermination
    | SessionRunWrites
    | SessionCaptureDrainsRepo
    | SessionCaptureObservationsRepo
    | SessionsRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const drainPolicy = yield* CaptureDrainPolicy;
    const sessions = yield* SessionsRepo;
    const sessionCaptureDrains = yield* SessionCaptureDrainsRepo;
    const sessionCaptureObservations = yield* SessionCaptureObservationsRepo;
    const { capture } = yield* SessionPrincipals;
    const { discards, lastReadings, workspaceInUse, nextAsk, lastReadingAsks, drainSaved } =
      yield* DrainRegistry;
    const { lookupWorkspace } = yield* WorkspaceLookups;
    const { executorEndOfSession, confirmedExecutorEnd } = yield* ExecutorEnds;
    const { runDeferred, deferredEvidence, queueHeld, runDeferredDetached } = yield* DeferredWork;
    const { tidyAfterGone, endDrain, terminateWorkspace, discardStandbyNeverClaimed } =
      yield* WorkspaceTermination;
    const { restateSettled } = yield* SessionRunWrites;
    const { endedOutsideMend, recentFinals, observeCaptureFlush } = yield* CaptureObservations;
    const { sayEndedOutsideMend, removeIfRequested, recordKept } = yield* ExecutorEndWrites;
    const { workspaceFinalFlushed } = yield* ExecutorIdentity;
    const { awaitEvidenceSettled, executorSealOf } = yield* EvidenceFences;

    /**
     * One pass of a drain: its outcome, or null while the executor is still flushing and the
     * drain asks again after `drainPolicy.pollInterval`.
     */
    const drainPass = Effect.fnUntraced(function* (
      session: Session,
      workspaceId: SealantWorkspaceId,
      reason: CaptureDrainReason,
      force: boolean,
      state: DrainState,
    ) {
      const sessionId = session.id;
      if (discards.has(workspaceId)) return "discarded" as const;
      const lookup = yield* lookupWorkspace(workspaceId);
      if (lookup.kind === "gone") {
        if (state.begun) {
          yield* Effect.logWarning(
            "session engine: capture drain · the workspace went while draining",
          ).pipe(
            Effect.annotateLogs({
              sessionId,
              workspaceId,
              reason,
              status: lookup.status,
              pending: state.previous?.pending ?? null,
            }),
          );
        }
        // Ended without Mend: how it ended, as observed (read while its lease still names
        // it), is what a settled session reads.
        const current = yield* sessions
          .byId(sessionId)
          .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
        const end =
          current !== null && current.sealantWorkspaceId === workspaceId
            ? yield* executorEndOfSession(current, workspaceId)
            : null;
        // What the Stop put off runs before the lease goes with the tidy, on the drain's
        // last reading of the executor: a FINAL that registered the head before it went
        // leaves a readable head (`flushed`, the harvest reads it); none leaves an unflushed
        // checkpoint and no harvest (`refused`). There is no later round: every piece is
        // waited for.
        yield* runDeferred(
          workspaceId,
          deferredEvidence.get(workspaceId) ?? lastReadings.get(workspaceId) ?? "refused",
          null,
          true,
        );
        yield* tidyAfterGone(sessionId, workspaceId);
        if (end !== null && current !== null) {
          const confirmed = yield* confirmedExecutorEnd(current, end);
          yield* restateSettled(sessionId, {
            outcome: confirmed.outcome,
            words: confirmed.summary,
          });
          if (endedOutsideMend.delete(workspaceId) && confirmed.outcome === "stopped") {
            yield* sayEndedOutsideMend(sessionId, confirmed.summary);
          }
        }
        yield* removeIfRequested(sessionId);
        return "gone" as const;
      }
      if (!state.begun) {
        state.begun = true;
        // Durable first, then the in-use look: a join reads the intent and stays out
        // (`leaseHolderWorkspace`), and whatever started before it is seen here.
        yield* sessionCaptureDrains.beginCaptureDrain(
          sessionId,
          reason,
          new Date(state.progressAtMs),
        );
        // With the intent durable, a next round is owed: from here the drain holds what the
        // Stop put off (a round that saves runs it before the executor goes; a kept round
        // leaves it for the next), and nothing holds it without an intent to come back.
        queueHeld.add(workspaceId);
        // An executor already sent a final flush ended whatever ran in it and admits nothing
        // new: whatever reads live there is stale, and the drain goes on.
        const ending = yield* workspaceFinalFlushed(session.worktreeId, workspaceId);
        if (!force && !ending && lookup.kind === "found") {
          const inUse = yield* workspaceInUse(workspaceId);
          if (inUse > 0) {
            // Not flushed at all: what the Stop put off flushes for itself, as it did
            // (`none`), detached, and before the intent goes, so a request that gives up here
            // leaves nothing queued without a consumer (Astra reviews, 2026-10-03).
            yield* runDeferredDetached(workspaceId, "none");
            yield* endDrain(sessionId);
            yield* Effect.logInfo(
              "session engine: capture drain · the workspace is in use · nothing stopped",
            ).pipe(Effect.annotateLogs({ sessionId, workspaceId, leases: inUse }));
            return "in-use" as const;
          }
        }
      }
      // Ended on its runtime and kept by the platform (e2e run 5): no daemon answers a final
      // flush. sealant's own stop says what it is — ended, or retained for recovery — and only
      // an end it confirms releases the lease and the executor's token; kept, both stay for
      // the recovery boot, and the drain reads `not saved · executor kept for recovery`.
      if (lookup.kind === "kept") {
        // sealant's stop below may confirm an end and release the lease: what the Stop put off
        // runs first, on whatever the drain last read of the executor.
        if (
          !(yield* runDeferred(
            workspaceId,
            deferredEvidence.get(workspaceId) ?? lastReadings.get(workspaceId) ?? "refused",
            drainPolicy.deferredWorkLimit,
            true,
          ))
        ) {
          yield* recordKept(
            sessionId,
            workspaceId,
            "the stop's checkpoint or harvest has not finished",
            false,
          );
          return "kept" as const;
        }
        const terminated = yield* terminateWorkspace(sessionId, lookup.workspace);
        if (terminated.ended) {
          yield* endDrain(sessionId);
          // sealant ended it on the seal Mend attested and it accepted: saved (e2e run 6).
          if (terminated.saved !== null) {
            yield* restateSettled(sessionId, {
              outcome: "stopped",
              words: executorSavedWords(terminated.saved),
            });
            if (endedOutsideMend.delete(workspaceId)) {
              yield* sayEndedOutsideMend(
                sessionId,
                `stopped outside Mend · ${executorSavedWords(terminated.saved)}`,
              );
            }
          }
          yield* removeIfRequested(sessionId);
          return "gone" as const;
        }
        yield* recordKept(
          sessionId,
          workspaceId,
          terminated.retained?.reason ?? `the platform reports it ${lookup.status}`,
        );
        return "kept" as const;
      }
      // A runtime that is not ready yet (a launch still starting, or one whose worker died
      // after it started — sealant adopts it as retained once its launch lease lapses) has no
      // daemon to flush: kept for now, looked at again on the kept drain's backoff, never
      // asked every poll.
      if (capture !== null && lookup.kind === "found" && lookup.status !== "ready") {
        yield* recordKept(sessionId, workspaceId, `executor not ready · ${lookup.status}`, false);
        return "kept" as const;
      }
      // A claimed standby whose re-plan never took is discarded, never flushed: its final
      // flush cannot save (SLNT-1053). Looked at once per drain; the reaper taking a kept
      // drain up again looks again.
      if (capture !== null && lookup.kind === "found" && !state.standbyLooked) {
        state.standbyLooked = true;
        const discarded = yield* discardStandbyNeverClaimed(session, lookup.workspace, reason);
        if (discarded !== null) return discarded;
      }
      // Recorded before it is sent: from here on this executor is ending, whatever the
      // answer, and nothing is started in it again.
      if (lookup.kind === "found")
        yield* sessionCaptureDrains.markFinalFlush(sessionId, workspaceId);
      // A FINAL answered a moment ago (the harvest right before this drain) stands for this
      // round's when it did not complete: one FINAL per kept round, not two. A completed one
      // is asked again — complete means current (cross-repo decision 7): the disk may have
      // changed since, and sealantd says so (`changed`) only when asked.
      const recent: { readonly reading: CaptureReading; readonly atMs: number } | undefined =
        state.previous === null ? recentFinals.get(workspaceId) : undefined;
      const reused: CaptureReading | null =
        recent !== undefined &&
        clock.currentTimeMillisUnsafe() - recent.atMs <= FINAL_ANSWER_REUSE_MS &&
        !captureSaved(recent.reading)
          ? recent.reading
          : null;
      if (reused !== null) recentFinals.delete(workspaceId);
      const askedAs = reused !== null ? 0 : nextAsk();
      const reading: CaptureReading | null =
        lookup.kind !== "found"
          ? null
          : reused !== null
            ? reused
            : yield* observeCaptureFlush(
                session,
                lookup.workspace,
                `drain · ${reason}`,
                drainPolicy.flushTimeout,
                "final",
              ).pipe(
                // The drain's own answer stands for nobody's later round: every kept round
                // asks (the harvest it once stood beside is put off until it, decision 50).
                Effect.tap(() => Effect.sync(() => recentFinals.delete(workspaceId))),
              );
      const nowMs = clock.currentTimeMillisUnsafe();
      const receivedAt = new Date(reused !== null && recent !== undefined ? recent.atMs : nowMs);
      // A completed answer is what the executor said; saved is the one decision a seal and an
      // end are read by (cross-repo decision 31, review 2026-09-28 (10) #7): the executor's
      // kept evidence, bound to this executor and its epoch, with every answer asked of it
      // published and a save made after every unsaved answer it keeps — a delayed complete
      // never reads saved over a failure the executor answered after it, or one nothing
      // orders against it. Read from the session as it is now, confirmed against the
      // evidence version it was read at.
      const readDirectEnd = Effect.gen(function* () {
        const current = yield* sessions
          .byId(sessionId)
          .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(session)));
        return yield* confirmedExecutorEnd(
          current,
          yield* executorEndOfSession(current, workspaceId),
        );
      });
      let directEnd =
        reading !== null && captureSaved(reading) && lookup.kind === "found"
          ? yield* readDirectEnd
          : null;
      // An answer asked of this executor before the final flush, and not published yet, leaves
      // its end undecided (cross-repo decision 18): typically a status read a client's view
      // asked just before the Stop, which the executor answered while the final flush ran and
      // which arrives after it. Its answer is waited for and the end read again; asking for
      // another final flush instead cost a Stop on the box 5.1 s (2026-10-05).
      if (
        directEnd !== null &&
        directEnd.outcome !== "stopped" &&
        directEnd.evidence?.settled === false
      ) {
        yield* Effect.logInfo(
          "session engine: capture drain · the final flush answered complete · an answer asked before it is still on its way · waiting for it",
        ).pipe(Effect.annotateLogs({ sessionId, workspaceId, reason }));
        if (yield* awaitEvidenceSettled(workspaceId, EVIDENCE_SETTLE_WAIT)) {
          directEnd = yield* readDirectEnd;
        }
      }
      if (directEnd !== null && directEnd.outcome !== "stopped") {
        yield* Effect.logWarning(
          "session engine: capture drain · the final flush answered complete, but the executor's evidence does not read saved · not saved yet",
        ).pipe(
          Effect.annotateLogs({
            sessionId,
            workspaceId,
            reason,
            headN: reading?.headN ?? null,
            // The executor's end in its own words names how it ended; a Stop made in Mend
            // never reads `stopped outside Mend`.
            evidence: endedOutsideMend.has(workspaceId)
              ? directEnd.summary
              : directEnd.summary.replace(/^stopped outside Mend · /, ""),
          }),
        );
      }
      const answered = captureDrainStep({
        previous: state.previous,
        reading,
        progressAtMs: state.progressAtMs,
        nowMs,
        stallSeconds: drainPolicy.stallSeconds,
        evidenceSaved: directEnd !== null && directEnd.outcome === "stopped",
      });
      // The store's sealed record of this executor's completed final flush stands for an
      // answer that was lost on the way (a relay that closed, a timeout, an SDK that drops
      // the `complete` field): it is the same fact, made durable by the register. Never for
      // an answer received that says otherwise (cross-repo decision 10, review 2026-09-28 (4)
      // #1): an incomplete, changed, unreadable or pending answer is newer evidence than any
      // seal, and a lost answer and a received failure are different facts.
      const answerLost =
        reading === null || (reading.complete === null && captureUnsavedWordsOf(reading) === null);
      const sealed =
        answered.kind !== "saved" &&
        lookup.kind === "found" &&
        answerLost &&
        (yield* executorSealOf(session, workspaceId)) !== null;
      const step: CaptureDrainStep = sealed ? { kind: "saved" } : answered;
      // What saved it: the executor's own completed final flush, or the seal standing for a
      // lost answer.
      const savedBy =
        answered.kind === "saved"
          ? { at: new Date(nowMs), n: reading?.headN ?? null }
          : sealed
            ? yield* executorSealOf(session, workspaceId).pipe(
                Effect.map((seal) => (seal === null ? null : { at: seal.sealedAt, n: seal.n })),
              )
            : null;
      if (reading !== null) {
        state.previous = reading;
        lastReadings.set(workspaceId, reading);
        lastReadingAsks.set(workspaceId, { ask: askedAs, at: receivedAt });
        if (harvestReadyOf(reading) === true) deferredEvidence.set(workspaceId, reading);
      }
      if (step.kind === "saved" && lookup.kind === "found") {
        yield* Effect.logInfo("session engine: capture drain · saved · terminating").pipe(
          Effect.annotateLogs({ sessionId, workspaceId, reason }),
        );
        // What the end put off reads the final head now, before the executor goes and its
        // lease with it: a checkpoint and a harvest read the store, never the workspace, but
        // a successor launched after the release could register a newer head under them
        // (Astra review, 2026-10-03). Saved on the store's seal with no answer from the
        // executor: the head is sealed.
        const word: DrainWord = reading ?? "sealed";
        drainSaved.set(workspaceId, {
          word,
          captureN: reading?.headN ?? savedBy?.n ?? null,
          at: reading === null ? (savedBy?.at ?? receivedAt) : receivedAt,
        });
        if (harvestReadyOf(word) === true) deferredEvidence.set(workspaceId, word);
        if (!(yield* runDeferred(workspaceId, word, drainPolicy.deferredWorkLimit, true))) {
          // A piece ran past its limit (a writer lock held, a store not answering): it runs
          // on, the executor stays, saved, and the next round waits for it and runs what is
          // left after its FINAL (which snaps nothing). Nothing a Stop asked for is dropped,
          // and no lease goes under it.
          yield* recordKept(
            sessionId,
            workspaceId,
            "saved · the stop's checkpoint or harvest has not finished",
            false,
          );
          return "kept" as const;
        }
        const terminated = yield* terminateWorkspace(sessionId, lookup.workspace);
        if (terminated.retained !== null) {
          // Mend read it saved; the platform does not confirm it and keeps the executor for
          // recovery. That is its word to keep: the drain stays, kept, and asks again.
          yield* recordKept(sessionId, workspaceId, terminated.retained.reason);
          return "kept" as const;
        }
        const ended = terminated.ended;
        // Saved, but its end not observed: the session stays `stopping` and the row stays
        // until it is (the reaper looks again), so nothing the executor registers under goes
        // early and nothing reads settled while its container may still run.
        if (ended) {
          yield* endDrain(sessionId);
          if (savedBy !== null) {
            yield* restateSettled(sessionId, {
              outcome: "stopped",
              words: executorSavedWords(savedBy),
            });
            if (endedOutsideMend.delete(workspaceId)) {
              yield* sayEndedOutsideMend(
                sessionId,
                `stopped outside Mend · ${executorSavedWords(savedBy)}`,
              );
            }
          }
          yield* removeIfRequested(sessionId);
        } else {
          yield* sessionCaptureDrains.endCaptureDrain(sessionId);
        }
        // Only an observed end is `terminated`; a stop the platform took and has not been seen
        // to finish is said as such (review 2026-09-28 (19) #2).
        return ended ? ("terminated" as const) : ("stop-requested" as const);
      }
      if (step.kind !== "saved" && step.progressAtMs !== state.progressAtMs) {
        state.progressAtMs = step.progressAtMs;
        yield* sessionCaptureDrains.recordCaptureDrainProgress(
          sessionId,
          new Date(state.progressAtMs),
        );
      }
      if (step.kind === "not-saved") {
        const first = yield* sessionCaptureObservations.markCaptureNotSaved(
          sessionId,
          new Date(nowMs),
        );
        if (first) {
          yield* Effect.logWarning(
            "session engine: capture drain · not saved · workspace kept",
          ).pipe(
            Effect.annotateLogs({
              sessionId,
              workspaceId,
              reason,
              pending: state.previous?.pending ?? null,
              pendingBytes: state.previous?.pendingBytes ?? null,
              refused: state.previous?.refused ?? null,
              fenced: state.previous?.fenced ?? null,
              stallSeconds: drainPolicy.stallSeconds,
            }),
          );
        }
        return "kept" as const;
      }
      return null;
    });

    /**
     * Drain `workspaceId`'s executor, pass after pass, until it is saved and terminated, kept, or
     * gone. Its span (`mend.session.run_drain`) covers the passes of its first five minutes, the
     * whole drain of a session that saves; a drain that stalls runs its later passes as traces of
     * their own, linked to it, so no span waits out the stall (SLNT-1404).
     */
    const runDrain = Effect.fnUntraced(function* (
      sessionId: SessionId,
      workspaceId: SealantWorkspaceId,
      reason: CaptureDrainReason,
      force: boolean,
    ) {
      const attributes = { "mend.session_id": sessionId, "sealant.workspace_id": workspaceId };
      const span = yield* Effect.makeSpan("SessionEngine.runDrain", { attributes });
      const startedAtMs = clock.currentTimeMillisUnsafe();
      let spanOpen = true;
      const endSpan = (exit: Exit.Exit<unknown, unknown>) =>
        Effect.sync(() => {
          if (!spanOpen) return;
          spanOpen = false;
          span.end(clock.currentTimeNanosUnsafe(), exit);
        });
      return yield* Effect.gen(function* () {
        const session = yield* sessions.byId(sessionId).pipe(Effect.withParentSpan(span));
        const state: DrainState = {
          previous: null,
          progressAtMs: clock.currentTimeMillisUnsafe(),
          begun: false,
          standbyLooked: false,
        };
        while (true) {
          if (spanOpen && clock.currentTimeMillisUnsafe() - startedAtMs >= DRAIN_SPAN_BUDGET_MS) {
            span.attribute("mend.drain.continued_in_own_traces", true);
            yield* endSpan(Exit.void);
          }
          const outcome = yield* drainPass(session, workspaceId, reason, force, state).pipe(
            spanOpen
              ? Effect.withParentSpan(span)
              : inOwnTrace("mend.session.recheck_drain", { origin: span, attributes }),
          );
          if (outcome !== null) return outcome;
          yield* Effect.sleep(drainPolicy.pollInterval);
        }
      }).pipe(Effect.onExit((exit) => endSpan(exit)));
    });

    return DrainPasses.of({ runDrain });
  });
  static readonly layerNoDeps: Layer.Layer<
    DrainPasses,
    never,
    | SessionPrincipals
    | CaptureDrainPolicy
    | EvidenceFences
    | ExecutorIdentity
    | CaptureObservations
    | DrainRegistry
    | DeferredWork
    | ExecutorEndWrites
    | WorkspaceLookups
    | ExecutorEnds
    | WorkspaceTermination
    | SessionRunWrites
    | SessionCaptureDrainsRepo
    | SessionCaptureObservationsRepo
    | SessionsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    DrainPasses,
    never,
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | CaptureDrainPolicy
    | HotWorkspacesRepo
    | SessionRepository
    | SealantPlatformServices
    | ServiceForwardsRepo
    | SetupRunsRepo
    | SessionChannelTokensRepo
    | SessionRunsRepo
    | ResourceRuntime
    | McpServersRepo
    | DopplerRepo
    | EventPublisher
    | WorkspaceCaller
    | PreviewUrls
    | ServicesRepo
    | ServiceObservationsRepo
    | ServiceHost
    | ForwardAdapter
    | CheckpointsRepo
    | SecretCipher
    | ProjectServiceRecipesRepo
    | UserAgentLoginsRepo
    | WorktreesRepo
    | UserGitAuthorRepo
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
    | SessionSocketHost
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
    | SessionCaptureDrainsRepo
    | SessionCaptureObservationsRepo
    | SessionLifecycleRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | SessionListsRepo
    | SessionsRepo
    | ConversationAdmissionsRepo
    | ConversationTurnsRepo
    | ConversationDispatchRepo
    | ConversationTerminalTurnsRepo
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
          EvidenceFences.layer,
          ExecutorIdentity.layer,
          CaptureObservations.layer,
          DrainRegistry.layer,
          DeferredWork.layer,
          ExecutorEndWrites.layer,
          WorkspaceLookups.layer,
          ExecutorEnds.layer,
          WorkspaceTermination.layer,
          SessionRunWrites.layer,
        ),
      ),
    ),
  );
}
