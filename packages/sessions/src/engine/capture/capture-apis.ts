import type { OrganizationSettingsRepo } from "@mend/db";
import {
  SessionsRepo,
  SessionLifecycleRepo,
  SessionExecutorsRepo,
  HotWorkspacesRepo,
  CaptureRetentionRepo,
  ProjectRepositories,
  WorktreesRepo,
} from "@mend/db";
import { SessionId, type ProjectId, WorktreeId } from "@mend/domain";
import {
  type CaptureReading,
  CAPTURE_SEAL_UNRESTORABLE,
  captureSealUnfinishedDetail,
  sessionRootOf,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import { type CaptureFlushKind } from "@mend/sealant";
import { DeploymentConfig } from "@mend/store";
import type { WorkspaceCaptureStatus } from "@sealant/sdk";
import { Cache, Effect, Option, Context, Layer } from "effect";

import {
  type CapturePlanNotice,
  type CaptureSealNotice,
  type SessionCaptureApi,
  type CaptureRouteError,
} from "../../capture-channel.ts";
import { type CaptureRuntime, readCaptureReport } from "../../capture-runtime.ts";
import {
  isStandbyAliasOf,
  standbyCheckoutAlias,
  standbyEpochOf,
  standbyWorktreeAlias,
} from "../../hot-pool.ts";
import { SessionRepository } from "../../session-repository.ts";
import {
  standbyLaunchIdOf,
  withoutPlanNotice,
  EXECUTOR_LOST_PREFIX,
  EXECUTOR_REPLACED_SUMMARY,
  FOOTPRINT_PROJECTS,
  FOOTPRINT_KEPT,
} from "../capture.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";

/** What CaptureApis offers the rest of the engine. */
export interface CaptureApisShape {
  readonly captureApiFor: (sessionId: SessionId, launchId?: string) => SessionCaptureApi;
  readonly sealRefusedOver: (
    worktreeId: WorktreeId,
    reading: CaptureReading,
    kind: CaptureFlushKind,
    roots?: WorkspaceCaptureStatus["roots"],
  ) => CaptureReading;
  readonly sealUnfinishedDetail: (worktreeId: WorktreeId, reading: CaptureReading) => string | null;
}

/**
 * The capture routes each session's executor calls (`SessionCaptureApi`), and the registrar's last
 * word on each worktree's final seal.
 */
export class CaptureApis extends Context.Service<CaptureApis, CaptureApisShape>()(
  "@mend/sessions/engine/capture/CaptureApis",
) {
  static readonly make: Effect.Effect<
    CaptureApisShape,
    never,
    | HotWorkspacesRepo
    | SessionRepository
    | SessionPrincipals
    | CaptureRetentionRepo
    | SessionExecutorsRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | WorktreesRepo
    | ProjectRepositories
  > = Effect.gen(function* () {
    const sessions = yield* SessionsRepo;
    const sessionLifecycle = yield* SessionLifecycleRepo;
    const sessionExecutors = yield* SessionExecutorsRepo;
    const hotWorkspaces = yield* HotWorkspacesRepo;
    const sessionRepo = yield* SessionRepository;
    const worktreesRepo = yield* WorktreesRepo;
    const projectRepositories = yield* ProjectRepositories;
    const { capture } = yield* SessionPrincipals;
    const captureRetention = yield* CaptureRetentionRepo;

    /** The project's compressed footprint (its base packs) prices the session's byte budget. */
    // One reading per project, kept a while and bounded: a repack is seen within minutes, and a
    // server's projects do not pile up here.
    const footprints = yield* Cache.make({
      capacity: FOOTPRINT_PROJECTS,
      timeToLive: FOOTPRINT_KEPT,
      lookup: (projectId: ProjectId) =>
        capture === null
          ? Effect.succeed(0)
          : captureRetention
              .listPacks()
              .pipe(
                Effect.map((packs) =>
                  packs
                    .filter(
                      (pack) =>
                        pack.class === "git" &&
                        pack.worktreeId === null &&
                        pack.key.startsWith(`projects/${projectId}/packs/`),
                    )
                    .reduce((sum, pack) => sum + pack.bytes, 0),
                ),
              ),
    });
    const footprintFor = (projectId: ProjectId) => Cache.get(footprints, projectId);

    /**
     * A picked-up session still reads the loss after `reopen` ("executor lost · lease
     * expired at …" — `reopen` touches status alone). The replacement's first heartbeat or
     * register is the observation that ends it; the summary then says what was seen and
     * nothing more.
     */
    const observeReplacement = (sessionId: SessionId) =>
      Effect.gen(function* () {
        const found = yield* sessions.byId(sessionId).pipe(Effect.option);
        if (Option.isNone(found)) return;
        const session = found.value;
        if (
          session.settledAt !== null ||
          session.summary === null ||
          !session.summary.startsWith(EXECUTOR_LOST_PREFIX)
        ) {
          return;
        }
        yield* sessionLifecycle.setSummary(sessionId, EXECUTOR_REPLACED_SUMMARY);
        yield* Effect.logInfo("session engine: capture mode · picked up · executor replaced").pipe(
          Effect.annotateLogs({ sessionId, worktreeId: session.worktreeId }),
        );
      });

    /**
     * The capture routes for one session, scoped to its worktree on every call — so a
     * standby executor (a pooled id with no session row yet) is answered as a standby until a
     * claim gives its id a session, after which the same routes serve the claimed worktree:
     * the executor's replan asks `plan.get` with no worktree named and is answered with it
     * (`hot-pool.ts` "Capture-mode standby").
     */
    /**
     * What a plan told the session (review 2026-09-28 (13) #1, (14) #1, #3), beside its summary:
     * a plan waiting for Mend to verify the head's git section (`launch waiting · …`) or refused
     * because git rejected it (`launch blocked · …`). The words are appended to what the summary
     * already says — never written over it: `executor lost · …` stays, for
     * `observeReplacement` to turn into `picked up · executor replaced` — and taken off again
     * once a plan goes ahead. Only the session's current launch is heard: a launch the session
     * moved on from (one whose readiness wait failed, still asking) says nothing here. Said once
     * per words: the executor asks again while it waits.
     */
    const noteCapturePlan = (sessionId: SessionId, notice: CapturePlanNotice) =>
      Effect.gen(function* () {
        const current = yield* sessions
          .byId(sessionId)
          .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
        if (current === null) return;
        const currentLaunch =
          (yield* sessionExecutors.executorCreateOf(sessionId)) ??
          (yield* sessionExecutors.executorLaunchOf(sessionId))?.launchId ??
          sessionId;
        if (notice.launchId !== currentLaunch) {
          yield* Effect.logInfo(
            "session engine: a plan notice from a launch that is not the session's current one · not said",
          ).pipe(Effect.annotateLogs({ sessionId, launchId: notice.launchId, currentLaunch }));
          return;
        }
        const base = withoutPlanNotice(current.summary);
        const next =
          notice.kind === "planned"
            ? base
            : base === null
              ? notice.words
              : `${base} · ${notice.words}`;
        if (next === current.summary) return;
        if (notice.kind !== "planned") {
          yield* Effect.logWarning(`session engine: ${notice.words}`).pipe(
            Effect.annotateLogs({ sessionId }),
          );
        }
        yield* sessionLifecycle.setSummary(sessionId, next);
      });

    /**
     * The registrar's last answer about a `final_seal`, per worktree (`CaptureSealNotice`): what
     * `sealRefusedOver` reads. Every register carrying one replaces it, so a refusal stands only
     * until the next answer about that worktree's seal.
     */
    const sealAnswers = new Map<WorktreeId, CaptureSealNotice>();

    const captureApiFor = (sessionId: SessionId, launchId?: string): SessionCaptureApi => {
      /**
       * `named`: the worktree the request names (`worktree_id`), when it names one. A claimed
       * standby whose replan did not take still ships under its placeholder (`standby-<id>`):
       * its launch's routes stay the standby's — the worktree that launch actually holds — until
       * its replan succeeds and it names the session's worktree (e2e run 6: routed to the
       * session's, every upload of its drain was refused `wrong-worktree` and the drain wedged
       * for 686 s).
       */
      const scoped = <A>(
        call: (api: SessionCaptureApi) => Effect.Effect<A, CaptureRouteError>,
        named?: string | null,
      ): Effect.Effect<A, CaptureRouteError> =>
        Effect.gen(function* () {
          if (capture === null)
            return yield* Effect.die(new Error("capture routes outside capture mode"));
          const found = yield* sessions.byId(sessionId).pipe(Effect.option);
          if (Option.isNone(found)) {
            const entry = yield* hotWorkspaces.byId(sessionId);
            const prepare = sessionRepo.prepareStandby;
            if (entry === null || prepare === undefined) {
              return yield* Effect.die(
                new Error("capture routes: no session and no standby for this id"),
              );
            }
            const alias = standbyWorktreeAlias(sessionId);
            const epoch = standbyEpochOf(entry.createdAt);
            const repositories = yield* projectRepositories.listOf(entry.projectId);
            const [first] = repositories;
            if (first === undefined) {
              return yield* Effect.die(new Error("a standby's project has no repository"));
            }
            const root = sessionRepo.prepareStandbyRoot;
            return yield* call(
              capture.channel.standbyApiFor({
                alias,
                projectId: entry.projectId,
                executorId: sessionId,
                launchId: launchId ?? standbyLaunchIdOf(entry.id),
                epoch,
                // Planned with every repository from its first boot (`StandbyScope.checkouts`).
                ...(repositories.length === 1 || root === undefined
                  ? { plan: (platform) => prepare(first, alias, epoch, entry.baseSha, platform) }
                  : {
                      plan: () => root(alias, epoch),
                      checkouts: repositories.map((repository) => {
                        const own = standbyCheckoutAlias(sessionId, repository.id);
                        return {
                          name: repository.name,
                          alias: own,
                          plan: (platform: string | undefined) =>
                            prepare(repository, own, epoch, null, platform),
                        };
                      }),
                    }),
              }),
            );
          }
          const session = found.value;
          const standbyLaunch = standbyLaunchIdOf(sessionId);
          if (
            capture !== null &&
            launchId === standbyLaunch &&
            typeof named === "string" &&
            isStandbyAliasOf(sessionId, named)
          ) {
            return yield* call(
              capture.channel.standbyApiFor({
                alias: standbyWorktreeAlias(sessionId),
                projectId: session.projectId,
                executorId: sessionId,
                launchId: standbyLaunch,
                epoch:
                  session.executorStartedAt === null
                    ? 0
                    : standbyEpochOf(session.executorStartedAt),
                // Never asked: `plan.get` is routed to the session's worktree.
                plan: () => Effect.fail("the standby was claimed"),
              }),
            );
          }
          // The physical executor asking (cross-repo decision 5): the launch its token names
          // (what the network channel always passes). In-process callers without one read the
          // launch whose create is being asked (reserved on the row before the create, so a
          // cold boot planning before its create answers is that launch, never the session —
          // review 2026-09-28 (4) #10), else the session's current one, else the session id:
          // an executor launched before launch identities was planned as its session.
          const launch =
            launchId ??
            (yield* sessionExecutors.executorCreateOf(sessionId)) ??
            (yield* sessionExecutors.executorLaunchOf(sessionId))?.launchId ??
            sessionId;
          // An executor of a worktree with several repositories ships each under its own worktree
          // id, all on this session's token. What names none, or anything else, is the root's.
          const checkouts =
            session.rootWorktreeId === null
              ? null
              : (yield* worktreesRepo.checkoutsOf(session.rootWorktreeId).pipe(Effect.orDie))
                  .checkouts;
          const checkout = checkouts?.find(({ worktree }) => worktree.id === named) ?? null;
          const worktreeId = checkout?.worktree.id ?? sessionRootOf(session);
          const api = capture.channel.apiFor({
            worktreeId,
            ...(checkouts === null || checkout !== null
              ? {}
              : {
                  checkouts: checkouts.map(({ worktree, repository }) => ({
                    name: repository.name,
                    worktreeId: worktree.id,
                  })),
                }),
            projectId: session.projectId,
            executorId: sessionId,
            launchId: launch,
            // Drained, kept or recovered: its uploads are what saves it (e2e run 5).
            unmetered: session.captureDrain !== null,
            planNotice: (notice) => noteCapturePlan(sessionId, notice),
            sealNotice: (notice) =>
              Effect.sync(() => {
                sealAnswers.set(worktreeId, notice);
              }),
            footprintBytes: yield* footprintFor(session.projectId),
            uplinkPolicy: session.executorNodeId !== null ? "home-uplink" : "standard",
          });
          return yield* call(api);
        });
      const observed = <A>(
        call: (api: SessionCaptureApi) => Effect.Effect<A, CaptureRouteError>,
        named?: string | null,
      ): Effect.Effect<A, CaptureRouteError> =>
        scoped(call, named).pipe(Effect.tap(() => observeReplacement(sessionId)));
      return {
        // A plan is always the session's: a replan names no worktree, and a plan under the
        // placeholder is never handed out once the standby was claimed.
        planGet: (input) => scoped((api) => api.planGet(input)),
        uploadUrls: (input) => scoped((api) => api.uploadUrls(input), input.worktree_id),
        uploadComplete: (input) => scoped((api) => api.uploadComplete(input), input.worktree_id),
        register: (input) => observed((api) => api.register(input), input.worktree_id),
        changeSummary: (input) => scoped((api) => api.changeSummary(input), input.worktree_id),
        heartbeat: (input) => observed((api) => api.heartbeat(input), input.worktree_id),
      };
    };

    /**
     * `workspace.capture.flush()` (SDK 0.31.0, sealantd ADR-0015) on one executor. `suspend`: a
     * small-class capture, then everything staged is shipped and registered; processes keep
     * running (checkpoints, mode switches, readings). `final`: the executor is ending — it stops
     * admitting processes, ends the running ones, snapshots both classes and ships everything;
     * only its `complete: true` is saved (`captureSaved`). Bounded by the daemon and by `timeout`
     * here. The answer is recorded on `session` as observed (pending, bytes and refusals once
     * sealantd reports them, the head's registration time), folded into the executor's
     * throughput, and logged — null when the flush was refused or timed out. Runs as the
     * executor's owner, whatever the caller's principal.
     */
    /**
     * A final flush waiting on its seal (`sealing`) reads `CAPTURE_SEAL_UNRESTORABLE` when the
     * registrar's last answer refused the seal of that very capture (its `n`, its epoch) because
     * its git section failed verification on that ask — git's word on the capture's content,
     * which no wait changes. The drain then reads `not saved` at once, says why and keeps the
     * workspace, instead of asking for the whole stall window (verify proof run 9, 2026-10-10: a
     * shallow project's Stop read `saving` for 5 minutes, then `final seal not confirmed`). A
     * seal withheld because a check could not finish keeps the ordinary wait, whatever the
     * capture's row recorded before (Astra review of mend#654). Any other answer is the
     * executor's as given.
     */
    const sealRefusedOver = (
      worktreeId: WorktreeId,
      reading: CaptureReading,
      kind: CaptureFlushKind,
      /** Each root's own answer, when the worktree has several: any one's refusal is the save's. */
      roots: NonNullable<WorkspaceCaptureStatus["roots"]> = [],
    ): CaptureReading => {
      const refused = roots.some(
        (root) =>
          sealRefusedOver(
            WorktreeId.make(root.status.worktreeId),
            readCaptureReport(root.status),
            kind,
          ).incompleteReason === CAPTURE_SEAL_UNRESTORABLE,
      );
      if (refused) return { ...reading, incompleteReason: CAPTURE_SEAL_UNRESTORABLE };
      if (
        kind !== "final" ||
        reading.complete !== false ||
        reading.incompleteReason !== "sealing"
      ) {
        return reading;
      }
      const answer = sealAnswers.get(worktreeId);
      return answer !== undefined &&
        answer.gitSectionFailed &&
        answer.n === reading.headN &&
        (reading.epoch ?? answer.epoch) === answer.epoch
        ? { ...reading, incompleteReason: CAPTURE_SEAL_UNRESTORABLE }
        : reading;
    };

    /**
     * What a final flush waiting on its seal (`sealing`) says behind `final seal not confirmed`
     * when the registrar's last answer withheld that very capture's seal (its `n`, its epoch)
     * because its checks could not finish: what they could not check (SLNT-1381: a Stop whose
     * checks failed the same way on every ask read `final seal not confirmed` and nothing else
     * for an hour). Null for any other answer, or a reading of another capture.
     */
    const sealUnfinishedDetail = (
      worktreeId: WorktreeId,
      reading: CaptureReading,
    ): string | null => {
      if (reading.complete !== false || reading.incompleteReason !== "sealing") return null;
      const answer = sealAnswers.get(worktreeId);
      if (
        answer?.unfinished === undefined ||
        answer.n !== reading.headN ||
        (reading.epoch ?? answer.epoch) !== answer.epoch
      ) {
        return null;
      }
      return captureSealUnfinishedDetail(answer.unfinished);
    };

    return CaptureApis.of({ captureApiFor, sealRefusedOver, sealUnfinishedDetail });
  });
  static readonly layerNoDeps: Layer.Layer<
    CaptureApis,
    never,
    | HotWorkspacesRepo
    | SessionRepository
    | SessionPrincipals
    | CaptureRetentionRepo
    | SessionExecutorsRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | WorktreesRepo
    | ProjectRepositories
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    CaptureApis,
    never,
    | HotWorkspacesRepo
    | SessionRepository
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | CaptureRetentionRepo
    | SessionExecutorsRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | WorktreesRepo
    | ProjectRepositories
  > = memoizedLayer(() => this.layerNoDeps.pipe(Layer.provide(SessionPrincipals.layer)));
}
