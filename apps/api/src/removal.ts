import {
  NotFound,
  ProjectRemovalReport,
  ProjectPurgeReport,
  ProjectNameConflict,
  ProjectRetentionForbidden,
  ProjectRestoreUnavailable,
  PurgeNotConfirmed,
  ProjectPurgeIncomplete,
  RemovalForbidden,
  RemovalInProgress,
  RemovalRefused,
  RemovalReport,
  RemovedProjectsDisk,
  RepositoryRemovalReport,
  StoreFailure,
  WorktreeNotFound,
} from "@mend/api-contracts";
import {
  AuditEventsRepo,
  type FencedRow,
  type RemovalFenceId,
  ProjectRepositories,
  ProjectsRepo,
  REMOVAL_FENCE_RENEW_EVERY,
  RemovalFencesRepo,
  ServiceForwardsRepo,
  ServicesRepo,
  SessionProcessesRepo,
  SessionRepositoriesRepo,
  SessionsRepo,
  SetupRunsRepo,
  UsersRepo,
  WorktreeChangesRepo,
  WorktreesRepo,
  CaptureRetentionRepo,
  CaptureUploadAuthorityRepo,
} from "@mend/db";
import type { ProjectId, ProjectRepositoryId, SessionId, WorktreeId } from "@mend/domain";
import { capturedServices } from "@mend/domain/captured-services";
import {
  proofBlobPrefix,
  type ChangeStanding,
  decideRemoval,
  droppedWithRepository,
  type HoldFact,
  type NonEmptyBlockers,
  notChangeOwnerWords,
  type Person,
  type Project,
  ProjectVisibility,
  type Viewer,
  RemovedProject,
  canSeeProject,
  canRemoveProject,
  projectRetentionRights,
  projectRefusalWords,
  repositoryRefusalWords,
  type Session,
  type SessionActivity,
  type SessionFact,
  type SessionRole,
  underway,
  underwayWith,
  type Worktree,
  type WorktreeCheckouts,
  type WorktreeFacts,
  type WorktreeHolds,
  REMOVAL_START_REFUSED,
  worktreeRefusalWords,
  worktreeRemovalRight,
} from "@mend/domain/workbench";
import { CaptureRuntime, ResourceRemoval, ChangeActions, MaintenanceActions } from "@mend/sessions";
import { BlobStore, StoreRepositories, StoreWorktrees } from "@mend/store";
import { logFailure } from "@mend/telemetry";
import { Effect, Fiber, Layer, Option, Schema } from "effect";
import * as Context from "effect/Context";

import { changeStandingOf } from "./landing-state.ts";
import { LIVE_STATES } from "./live-states.ts";
import {
  keptObjectBytes,
  purgeProjectBlobs,
  type UploadAuthorityOpen,
  uploadsLanded,
} from "./project-purge-blobs.ts";

/** Who asks for a removal, as the route resolved them. */
export interface RemovalCaller {
  readonly userId: string;
  /** Whether the caller manages the worktree's project (ADR 0003: an owner, or its creator). */
  readonly managesProject: boolean;
}

export interface RemovalShape {
  /** `force`: the change owner's explicit override; it lifts only what LIFTED_BY_FORCE lifts. */
  readonly worktree: (
    worktree: Worktree,
    caller: RemovalCaller,
    force: boolean,
  ) => Effect.Effect<RemovalReport, WorktreeNotFound | RemovalForbidden | RemovalRefused>;
  /** Refused while any worktree, anyone's, has work running, saving or not on origin. */
  readonly project: (
    project: Project,
    caller: RemovalCaller,
  ) => Effect.Effect<ProjectRemovalReport, NotFound | RemovalRefused>;
  /**
   * One repository of a project, with every worktree that is a checkout of it. Refused as a project
   * is; `force` drops unlanded changes the caller could remove a worktree over, and the report
   * names each. A project keeps its last repository.
   */
  readonly repository: (
    project: Project,
    repositoryId: ProjectRepositoryId,
    caller: RemovalCaller,
    force: boolean,
  ) => Effect.Effect<RepositoryRemovalReport, NotFound | StoreFailure | RemovalRefused>;
}

/**
 * The one place a worktree or a project is removed (docs/adr/0007-landing.md, "Worktree removal";
 * ADR 0003). Each removal marks its row, reads every fact that could stand in the way, lets
 * `decideRemoval` answer, then either clears its mark and refuses with every blocker, or deletes.
 * It never stops a session or a Service on the caller's behalf. Running it again after a refusal,
 * a crash or a second request ends with the row gone or the same refusal.
 */
export class Removal extends Context.Service<Removal, RemovalShape>()("@mend/api-server/Removal") {
  static readonly layer: Layer.Layer<
    Removal,
    never,
    | StandingServices
    | RemovalFencesRepo
    | ResourceRemoval
    | ServiceForwardsRepo
    | ServicesRepo
    | ChangeActions
    | MaintenanceActions
    | SessionRepositoriesRepo
    | SetupRunsRepo
    | BlobStore
    | UsersRepo
    | WorktreeChangesRepo
    | WorktreesRepo
    | SessionsRepo
    | ProjectsRepo
    | ProjectRepositories
    | SessionProcessesRepo
    | StoreWorktrees
    | StoreRepositories
  > = Layer.effect(
    Removal,
    Effect.gen(function* () {
      const fences = yield* RemovalFencesRepo;
      const worktrees = yield* WorktreesRepo;
      const projects = yield* ProjectsRepo;
      const projectRepositories = yield* ProjectRepositories;
      const sessions = yield* SessionsRepo;
      const repositories = yield* SessionRepositoriesRepo;
      const processes = yield* SessionProcessesRepo;
      const services = yield* ServicesRepo;
      const forwards = yield* ServiceForwardsRepo;
      const setupRuns = yield* SetupRunsRepo;
      const changes = yield* WorktreeChangesRepo;
      const users = yield* UsersRepo;
      const changeActions = yield* ChangeActions;
      const maintenanceActions = yield* MaintenanceActions;
      const storeWorktrees = yield* StoreWorktrees;
      const storeRepositories = yield* StoreRepositories;
      const resources = yield* ResourceRemoval;
      const blobs = yield* BlobStore;
      const removeProof = removeProofIn(changes, blobs);
      // What reading a change's standing asks for: landings, the worktree's files, origin.
      const standingServices = yield* capturedServices<StandingServices>();

      const personOf = Effect.fnUntraced(function* (userId: string | null) {
        if (userId === null) return null;
        const facts = yield* users.byId(userId);
        return { userId, name: facts?.name ?? userId } satisfies Person;
      });

      /** A worktree's set; one deleted meanwhile is itself alone, and the fences say it is gone. */
      const checkoutsOf = (worktree: Worktree) =>
        worktrees
          .checkoutsOf(worktree.id)
          .pipe(
            Effect.catchTag("WorktreeNotFoundError", () =>
              Effect.succeed({ rootId: null, checkouts: [] } satisfies Omit<
                WorktreeCheckouts,
                "setId"
              >),
            ),
          );

      /**
       * Every session working in the worktree (`RemovalFencesRepo.sessionsIn`, the inverse of the
       * places the fence refuses new work in), with how each works there.
       */
      const membersOf = Effect.fnUntraced(function* (worktree: Worktree) {
        const held = new Set(
          (yield* repositories.listForWorktree(worktree.id)).map((row) => row.sessionId),
        );
        // A session works in every checkout of its worktree, and its row names the first.
        const own = new Set<string>(
          (yield* checkoutsOf(worktree)).checkouts.map((checkout) => checkout.worktree.id),
        );
        const found = yield* Effect.forEach(yield* fences.sessionsIn(worktree.id), (sessionId) =>
          sessions
            .byId(sessionId)
            .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null))),
        );
        return found.flatMap((session): ReadonlyArray<Member> => {
          if (session === null) return [];
          const role: SessionRole = own.has(session.worktreeId)
            ? "inhabitant"
            : held.has(session.id)
              ? "holder"
              : "linked";
          return [{ session, role }];
        });
      });

      /** Each settled member's unexited processes and open Service forwards. */
      const processesAndForwards = Effect.fnUntraced(function* (
        members: ReadonlyArray<Member>,
        openServices: ReadonlySet<string>,
      ) {
        const running = new Set<string>();
        const forwarding = new Set<string>();
        for (const { session } of members) {
          if (LIVE_STATES.has(session.status)) continue;
          const unexited = (yield* processes.listForSession(session.id)).some(
            (process) => process.exitedAt === null,
          );
          if (unexited) running.add(session.id);
          const serviceIds = (yield* services.listForSession(session.id)).map(
            (service) => service.id,
          );
          if (serviceIds.some((id) => openServices.has(id))) forwarding.add(session.id);
        }
        return { running, forwarding };
      });

      /** The Services with a forward open now: read once per removal. */
      const openServicesNow = Effect.suspend(() => forwards.listOpen()).pipe(
        Effect.map((open) => new Set<string>(open.map((forward) => forward.serviceId))),
      );

      /**
       * What every worktree removal reads: the sessions working in the worktree, each classified
       * once, the Service setups running there, and unsaved captures on it and on its holders'
       * worktrees. Admitted starts are read first: one that ends before its session is read has
       * written what the session read then shows.
       */
      const worktreeHolds = Effect.fnUntraced(function* (
        worktree: Worktree,
        openServices: ReadonlySet<string>,
      ) {
        const starting = new Set<SessionId>(yield* fences.startingIn(worktree.id));
        const members = yield* membersOf(worktree);
        const { running, forwarding } = yield* processesAndForwards(members, openServices);
        const sessionFacts = yield* Effect.forEach(members, ({ session, role }) =>
          Effect.gen(function* () {
            return {
              sessionId: session.id,
              owner: yield* personOf(session.ownerUserId),
              role,
              activity: activityOf(session, role, { starting, running, forwarding }),
            } satisfies SessionFact;
          }),
        );
        // What an executor holds is the whole worktree's, asked for by the checkout its sessions
        // and its Service setups name.
        const first = (yield* checkoutsOf(worktree)).checkouts[0]?.worktree ?? worktree;
        const own = (yield* changeActions.captureHolds(first.id)).map(
          (hold): HoldFact => ({ ...hold, via: "own" }),
        );
        // A holder's files for this repository travel with its own worktree's captures.
        const viaHolders = (yield* Effect.forEach(
          members.filter((member) => member.role === "holder"),
          ({ session }) => changeActions.captureHolds(session.worktreeId),
        ))
          .flat()
          .map((hold): HoldFact => ({ ...hold, via: "holder" }));
        return {
          worktreeId: worktree.id,
          name: worktree.name,
          changeOwner: yield* personOf(worktree.changeOwnerUserId),
          sessions: sessionFacts,
          holds: [...own, ...viaHolders],
          setupRunning: yield* setupRuns.unendedInWorktree(first.id),
        } satisfies WorktreeHolds;
      });

      /**
       * Everything a removal without force reads about one worktree: its holds, where its change
       * stands, and the repositories nested inside it (docs/adr/0011), kept after the session that
       * added them is gone. A change that cannot be read stands in the way with the rest.
       */
      const worktreeFacts = Effect.fnUntraced(function* (
        project: Project,
        worktree: Worktree,
        callerUserId: string,
        openServices: ReadonlySet<string>,
      ) {
        const holds = yield* worktreeHolds(worktree, openServices);
        const standing = yield* standingOf(project, worktree, callerUserId);
        const nested = yield* worktrees.nestedRepositories(worktree.id);
        return { ...holds, standing, nestedRepositories: nested } satisfies WorktreeFacts;
      });

      const standingOf = Effect.fnUntraced(function* (
        project: Project,
        worktree: Worktree,
        callerUserId: string,
      ) {
        return yield* changeStandingOf({
          change: yield* changes.byWorktree(worktree.id),
          project,
          worktree,
          userId: callerUserId,
        }).pipe(
          Effect.provideContext(standingServices),
          Effect.catch(
            (error): Effect.Effect<ChangeStanding> =>
              Effect.succeed({
                _tag: "unread",
                reason:
                  error._tag === "GitError" && error.stderr !== ""
                    ? error.stderr
                    : error._tag === "WorktreeNotCapturedError"
                      ? error.message
                      : `the change in ${worktree.name} could not be read`,
              }),
          ),
        );
      });

      /**
       * `worktreeFacts` of a whole worktree: with several repositories, what holds it once, then
       * each repository's own change, checked against that repository's own origin and named with
       * it.
       */
      const everyCheckoutFacts = Effect.fnUntraced(function* (
        project: Project,
        worktree: Worktree,
        callerUserId: string,
        openServices: ReadonlySet<string>,
      ): Effect.fn.Return<readonly [WorktreeFacts, ...ReadonlyArray<WorktreeFacts>]> {
        const { rootId, checkouts } = yield* checkoutsOf(worktree);
        const whole = yield* worktreeFacts(project, worktree, callerUserId, openServices);
        if (rootId === null) return [whole];
        const each = yield* Effect.forEach(checkouts, (checkout) =>
          Effect.map(
            checkout.worktree.id === worktree.id
              ? Effect.succeed(whole.standing)
              : standingOf(project, checkout.worktree, callerUserId),
            (standing): WorktreeFacts => ({
              worktreeId: checkout.worktree.id,
              name: `${worktree.name} (${checkout.repository.name})`,
              changeOwner: whole.changeOwner,
              sessions: [],
              holds: [],
              setupRunning: false,
              standing,
              repository: checkout.repository.name,
              nestedRepositories: [],
            }),
          ),
        );
        return [{ ...whole, standing: { _tag: "at-base" } }, ...each];
      });

      const renewing = renewingIn(fences);

      /**
       * Marks the worktree, then reads who may remove it and what stands in the way under that
       * mark, and either gives the mark back and refuses, or commits it and deletes. `finish` skips
       * the decision: an earlier removal passed it and stopped while deleting. The deletion runs to
       * its end even when the request goes away, renewing the mark, and asks before each destructive
       * step whether the mark is still its own. A deletion that fails keeps the mark, open for the
       * next removal to finish at once. A removal that meets another under way reports that with
       * every other blocker, read without a mark.
       */
      const removeWorktree = Effect.fnUntraced(function* (
        target: Worktree,
        caller: RemovalCaller,
        force: boolean,
      ) {
        const row = { kind: "worktree", id: target.id } as const;
        const notFound = new WorktreeNotFound({ id: target.id });
        const project = yield* projects
          .byId(target.projectId)
          .pipe(Effect.catchTag("ProjectNotFoundError", () => Effect.fail(notFound)));
        // The owner a first session records while the route reads decides, so this reads afresh.
        const authorize = Effect.gen(function* () {
          const current = yield* worktrees
            .byId(target.id)
            .pipe(Effect.catchTag("WorktreeNotFoundError", () => Effect.fail(notFound)));
          const right = worktreeRemovalRight({
            callerUserId: caller.userId,
            changeOwner: yield* personOf(current.changeOwnerUserId),
            changeOwnerProven: current.changeOwnerProven,
            managesProject: caller.managesProject,
            ownsEverySession: (yield* membersOf(current)).every(
              ({ session }) => session.ownerUserId === caller.userId,
            ),
          });
          if (right._tag === "hidden") return yield* notFound;
          if (right._tag === "not-change-owner") {
            return yield* new RemovalForbidden({
              owner: right.owner,
              message: notChangeOwnerWords(right.owner, "in-mend"),
            });
          }
          return current;
        });
        const decide = (current: Worktree) =>
          Effect.gen(function* () {
            const openServices = yield* openServicesNow;
            if (force)
              return decideRemoval({
                kind: "worktree",
                force,
                worktree: yield* worktreeHolds(current, openServices),
              });
            const [facts, ...others] = yield* everyCheckoutFacts(
              project,
              current,
              caller.userId,
              openServices,
            );
            return decideRemoval({ kind: "worktree", force, worktree: facts, others });
          });
        // Refused before any mark is taken; asked again under it, where the answer holds.
        yield* authorize;
        const taken = yield* fences.take(row);
        if (taken._tag === "gone") return yield* notFound;
        if (taken._tag === "underway") {
          const decision = yield* decide(yield* authorize);
          return yield* refused("worktree", underwayWith(taken.stopped, decision), false);
        }
        const giveBack =
          taken._tag === "held" ? fences.release(row, taken.id) : fences.handOver(row, taken.id);
        const current = yield* authorize.pipe(Effect.onError(() => giveBack));
        if (taken._tag === "held") {
          const decision = yield* renewing(row, taken.id, decide(current)).pipe(
            Effect.onError(() => giveBack),
          );
          if (decision._tag === "Refuse") {
            yield* giveBack;
            return yield* refused("worktree", decision.blockers, decision.forceWouldLift);
          }
        }
        const step = fences
          .renew(row, taken.id)
          .pipe(Effect.flatMap((held) => (held ? Effect.void : Effect.fail(new MarkLost()))));
        const lost = refused("worktree", underway(null), false);
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            if (
              taken._tag === "held" &&
              !(yield* fences.commit(row, taken.id).pipe(Effect.onError(() => giveBack)))
            ) {
              yield* giveBack;
              return yield* lost;
            }
            return yield* renewing(
              row,
              taken.id,
              Effect.gen(function* () {
                yield* step;
                const resourceStatusLines = yield* resources
                  .worktree(project, current.id)
                  .pipe(
                    Effect.mapError((error) =>
                      refused(
                        "worktree",
                        [{ _tag: "ResourcePreservationFailed", message: error.message }],
                        false,
                      ),
                    ),
                  );
                yield* step;
                // The other repositories' checkouts first: the marked row goes last, so a removal
                // that stops partway is finished by the next one.
                const others = (yield* checkoutsOf(current)).checkouts.filter(
                  ({ worktree }) => worktree.id !== current.id,
                );
                for (const { worktree } of others) {
                  yield* step;
                  yield* removeProof(worktree.id).pipe(Effect.orDie);
                  yield* worktrees.remove(worktree.id);
                }
                const { leftover } = yield* storeWorktrees.removeWorktreeForce(
                  (yield* projectRepositories.ofProject(project)).storePath,
                  current.directory,
                );
                yield* step;
                // Keep the fenced row on failure so retrying removal can finish blob cleanup.
                yield* removeProof(current.id).pipe(Effect.orDie);
                // Sessions, change, chain, and review artifacts cascade with the row, and the
                // folder around the checkouts with the last of them.
                yield* worktrees.remove(current.id);
                return new RemovalReport({
                  removed: true,
                  leftover,
                  ...(resourceStatusLines.length === 0 ? {} : { resourceStatusLines }),
                });
              }),
            ).pipe(
              Effect.onError(() => fences.handOver(row, taken.id)),
              Effect.catchTag("MarkLost", () => Effect.fail(lost)),
            );
          }),
        );
      });

      /**
       * Removal deletes nothing: it marks the project, reads what stands in the way under that
       * mark, and either gives the mark back and refuses, or keeps the project in one transaction,
       * which leaves it listed or removed and never half.
       */
      const removeProject = Effect.fnUntraced(function* (target: Project, caller: RemovalCaller) {
        const row = { kind: "project", id: target.id } as const;
        const notFound = new NotFound({ id: target.id });
        // Soft removal remains reversible. Resource containers and data are archived at purge,
        // under its durable fence, before the first destructive step.
        const decide = Effect.gen(function* () {
          const openServices = yield* openServicesNow;
          const facts = (yield* Effect.forEach(
            yield* worktrees.listForProject(target.id),
            (worktree) => everyCheckoutFacts(target, worktree, caller.userId, openServices),
            { concurrency: 4 },
          )).flat();
          return decideRemoval({
            kind: "project",
            project: { worktrees: facts },
          });
        });
        const taken = yield* fences.take(row);
        if (taken._tag === "gone") return yield* notFound;
        if (taken._tag === "underway")
          return yield* refused("project", underwayWith(taken.stopped, yield* decide), false);
        // `deleting` comes only with removed_at (migration 0167), and `take` answers a removed
        // project `gone`: a listed project has no stopped deletion to finish.
        if (taken._tag === "finish")
          return yield* Effect.die(new Error("a listed project had a stopped deletion to finish"));
        const release = fences.release(row, taken.id);
        const decision = yield* renewing(row, taken.id, decide).pipe(Effect.onError(() => release));
        if (decision._tag === "Refuse") {
          yield* release;
          return yield* refused("project", decision.blockers, decision.forceWouldLift);
        }
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const kept = yield* fences
              .keep(target.id, taken.id, caller.userId)
              .pipe(Effect.onError(() => release));
            if (kept !== "kept") {
              yield* release;
              return yield* kept === "forbidden"
                ? notFound
                : refused("project", underway(null), false);
            }
            // Hot workspaces hold nobody's work: the pool drains a removed project's standbys,
            // and its sweep retries any it could not stop.
            yield* maintenanceActions.reconcileHotSessions(target.id);
            return new ProjectRemovalReport({
              removed: true,
              leftover: null,
              retained: true,
              message:
                "Project removed. Its files and history are kept. Restore it from Removed projects.",
            });
          }),
        );
      });

      /**
       * The project's mark stands while this checks and deletes, so nothing starts in any of its
       * worktrees and no worktree is made. The worktrees go one at a time and the repository's row
       * last: a removal that stops partway leaves a repository with fewer worktrees, which removing
       * it again finishes. The clone goes after its row, so no row ever names a missing one.
       */
      const removeRepository = Effect.fnUntraced(function* (
        target: Project,
        repositoryId: ProjectRepositoryId,
        caller: RemovalCaller,
        force: boolean,
      ) {
        const row = { kind: "project", id: target.id } as const;
        const notFound = new NotFound({ id: repositoryId });
        const read = Effect.gen(function* () {
          const all = yield* projectRepositories.listOf(target.id);
          const repository = all.find(({ id }) => id === repositoryId);
          if (repository === undefined) return yield* notFound;
          if (all.length === 1)
            return yield* new StoreFailure({
              message: `${repository.name} is ${target.name}'s only repository. Remove the project instead.`,
            });
          const openServices = yield* openServicesNow;
          const checkouts = yield* worktrees.listForRepository(repository.id);
          const facts = yield* Effect.forEach(
            checkouts,
            (worktree) =>
              worktreeFacts(target, worktree, caller.userId, openServices).pipe(
                Effect.map((found) => ({
                  ...found,
                  callerMayDiscard:
                    worktree.changeOwnerUserId === null ||
                    !worktree.changeOwnerProven ||
                    worktree.changeOwnerUserId === caller.userId,
                })),
              ),
            { concurrency: 4 },
          );
          return {
            repository,
            checkouts,
            dropped: droppedWithRepository(facts),
            decision: decideRemoval({ kind: "repository", force, worktrees: facts }),
          };
        });
        const taken = yield* fences.take(row);
        if (taken._tag === "gone") return yield* notFound;
        if (taken._tag === "underway")
          return yield* refusedRepository(
            underwayWith(taken.stopped, (yield* read).decision),
            false,
          );
        if (taken._tag === "finish")
          return yield* Effect.die(new Error("a listed project had a stopped deletion to finish"));
        const release = fences.release(row, taken.id);
        const lost = refusedRepository(underway(null), false);
        const step = Effect.suspend(() => fences.renew(row, taken.id)).pipe(
          Effect.flatMap((held) => (held ? Effect.void : Effect.fail(lost))),
        );
        return yield* renewing(
          row,
          taken.id,
          Effect.gen(function* () {
            const { repository, checkouts, dropped, decision } = yield* read;
            if (decision._tag === "Refuse")
              return yield* refusedRepository(decision.blockers, decision.forceWouldLift);
            return yield* Effect.uninterruptible(
              Effect.gen(function* () {
                const resourceStatusLines: Array<string> = [];
                for (const checkout of checkouts) {
                  yield* step;
                  resourceStatusLines.push(
                    ...(yield* resources
                      .worktree(target, checkout.id)
                      .pipe(
                        Effect.mapError((error) =>
                          refusedRepository(
                            [{ _tag: "ResourcePreservationFailed", message: error.message }],
                            false,
                          ),
                        ),
                      )),
                  );
                  yield* step;
                  yield* storeWorktrees.removeWorktreeForce(
                    repository.storePath,
                    checkout.directory,
                  );
                  yield* removeProof(checkout.id).pipe(Effect.orDie);
                  // A worktree with other repositories goes on in them, its sessions included.
                  const { checkouts: all } = yield* checkoutsOf(checkout);
                  const next = all.find(({ worktree }) => worktree.id !== checkout.id);
                  if (next !== undefined && all[0]?.worktree.id === checkout.id)
                    yield* worktrees.handOver(checkout.id, next.worktree.id);
                  yield* worktrees.remove(checkout.id);
                }
                yield* step;
                if (!(yield* projectRepositories.remove(target.id, repository.id)))
                  return yield* notFound;
                const { leftover } = yield* storeRepositories.removeRepository(
                  repository.storePath,
                );
                // Ready workspaces hold a checkout of the repository that is gone.
                yield* maintenanceActions.reconcileHotSessions(target.id);
                return new RepositoryRemovalReport({
                  removed: true,
                  name: repository.name,
                  worktrees: checkouts.length,
                  dropped,
                  leftover,
                  resourceStatusLines,
                });
              }),
            );
          }),
        ).pipe(Effect.ensuring(release));
      });

      return Removal.of({
        worktree: removeWorktree,
        project: removeProject,
        repository: removeRepository,
      });
    }),
  );
}

export interface RemovedProjectsShape {
  readonly disk: (viewer: Viewer) => Effect.Effect<RemovedProjectsDisk>;
  readonly removed: (viewer: Viewer) => Effect.Effect<ReadonlyArray<RemovedProject>>;
  readonly restore: (
    id: ProjectId,
    viewer: Viewer,
    name?: string,
  ) => Effect.Effect<
    Project,
    NotFound | ProjectRetentionForbidden | ProjectRestoreUnavailable | ProjectNameConflict
  >;
  readonly purge: (
    id: ProjectId,
    viewer: Viewer,
    confirm: string,
  ) => Effect.Effect<
    ProjectPurgeReport,
    | NotFound
    | ProjectRetentionForbidden
    | PurgeNotConfirmed
    | ProjectPurgeIncomplete
    | RemovalRefused
  >;
}

/**
 * Projects a removal kept (ADR 0003): what their files hold on disk, the list a person sees, a
 * restore, and a purge that deletes what a removal kept.
 */
export class RemovedProjects extends Context.Service<RemovedProjects, RemovedProjectsShape>()(
  "@mend/api-server/RemovedProjects",
) {
  static readonly layer: Layer.Layer<
    RemovedProjects,
    never,
    | AuditEventsRepo
    | CaptureRuntime
    | RemovalFencesRepo
    | ResourceRemoval
    | BlobStore
    | WorktreeChangesRepo
    | WorktreesRepo
    | CaptureRetentionRepo
    | CaptureUploadAuthorityRepo
    | ProjectsRepo
    | ProjectRepositories
    | StoreRepositories
  > = Layer.effect(
    RemovedProjects,
    Effect.gen(function* () {
      const capture = yield* CaptureRuntime;
      const uploadAuthority = yield* CaptureUploadAuthorityRepo;
      const captureRetention = yield* CaptureRetentionRepo;
      const audit = yield* AuditEventsRepo;
      const fences = yield* RemovalFencesRepo;
      const worktrees = yield* WorktreesRepo;
      const projects = yield* ProjectsRepo;
      const projectRepositories = yield* ProjectRepositories;
      const changes = yield* WorktreeChangesRepo;
      const storeRepositories = yield* StoreRepositories;
      const resources = yield* ResourceRemoval;
      const blobs = yield* BlobStore;
      const removeProof = removeProofIn(changes, blobs);
      const renewing = renewingIn(fences);

      const disk = Effect.fnUntraced(function* (viewer: Viewer) {
        // An owner answers for the organization's disk: a departed member's kept project too.
        const kept = (yield* projects.removedForOrganization(viewer.organizationId)).filter(
          ({ project }) => viewer.role === "owner" || canSeeProject(project, viewer),
        );
        const sizes = yield* Effect.forEach(
          kept,
          ({ project }) =>
            Effect.all({
              files: projectRepositories
                .listOf(project.id)
                .pipe(
                  Effect.flatMap((repositories) =>
                    storeRepositories.projectDiskUsage(
                      repositories.map(({ storePath }) => storePath),
                    ),
                  ),
                ),
              objects: capture.enabled
                ? worktrees.listEveryForProject(project.id).pipe(
                    Effect.flatMap((trees) =>
                      keptObjectBytes(
                        { retention: captureRetention, blobs: capture.blobs },
                        project.id,
                        trees.map((tree) => tree.id),
                      ),
                    ),
                  )
                : Effect.succeed({ own: 0, shared: 0 }),
            }),
          { concurrency: 4 },
        );
        return new RemovedProjectsDisk({
          projects: kept.length,
          bytes: sumOrNull(sizes.flatMap(({ files, objects }) => [files, objects?.own ?? null])),
          sharedBytes: sumOrNull(sizes.map(({ objects }) => objects?.shared ?? null)),
        });
      });

      const removed = Effect.fnUntraced(function* (viewer: Viewer) {
        return (yield* projects.removedForOrganization(viewer.organizationId))
          .filter(({ project }) => canSeeProject(project, viewer))
          .map(
            ({ project, removedAt, removedByUserId, state }) =>
              new RemovedProject({
                id: project.id,
                name: project.name,
                organizationId: project.organizationId,
                visibility: project.visibility,
                createdByUserId: project.createdByUserId,
                removedAt,
                removedByUserId,
                state,
                rights: {
                  ...projectRetentionRights(project, viewer),
                  restore: state === "removed" && canRemoveProject(project, viewer),
                },
              }),
          );
      });

      const retentionForbidden = new ProjectRetentionForbidden({
        message:
          "Only the private project's creator or an organization owner for a shared project can Restore or purge it.",
      });

      const authorizedRetained = Effect.fnUntraced(function* (id: ProjectId, viewer: Viewer) {
        const kept = yield* projects.removedById(id);
        if (kept === null || !canSeeProject(kept.project, viewer))
          return yield* new NotFound({ id });
        if (!canRemoveProject(kept.project, viewer)) return yield* retentionForbidden;
        return kept;
      });

      const restore = Effect.fn("RemovedProjects.restore")(function* (
        id: ProjectId,
        viewer: Viewer,
        name?: string,
      ) {
        const listed = yield* projects
          .byId(id)
          .pipe(Effect.catchTag("ProjectNotFoundError", () => Effect.succeed(null)));
        if (listed !== null) {
          if (!canSeeProject(listed, viewer)) return yield* new NotFound({ id });
          if (!canRemoveProject(listed, viewer))
            return yield* new ProjectRetentionForbidden({
              message: "You cannot Restore this project.",
            });
          return listed;
        }
        const kept = yield* authorizedRetained(id, viewer);
        if (kept.state !== "removed")
          return yield* new ProjectRestoreUnavailable({
            message:
              kept.state === "recovery-required"
                ? "An earlier deletion stopped partway. The inventory of files and records it deleted is missing, so completeness cannot be proved. Purge again to finish deleting it."
                : "Purge has started. Its files may be incomplete. Purge again to finish.",
          });
        for (const repository of yield* projectRepositories.listOf(id)) {
          const problem = yield* storeRepositories.retainedStoreProblem(
            repository.storePath,
            capture.enabled
              ? []
              : (yield* worktrees.listForRepository(repository.id)).map(
                  (worktree) => worktree.directory,
                ),
          );
          if (problem !== null) return yield* new ProjectRestoreUnavailable({ message: problem });
        }
        const outcome = yield* fences.restore(id, viewer.userId, name ?? kept.project.name).pipe(
          Effect.catchTag("ProjectNameTakenError", () =>
            Effect.fail(
              new ProjectNameConflict({
                name: name ?? kept.project.name,
                message:
                  "A listed project has that name. Supply a new name to Restore this project.",
              }),
            ),
          ),
        );
        if (outcome === "gone") return yield* new NotFound({ id });
        if (outcome === "forbidden") return yield* retentionForbidden;
        if (outcome === "purging" || outcome === "legacy")
          return yield* new ProjectRestoreUnavailable({
            message: "Purge has started. Purge again to finish.",
          });
        return yield* projects
          .byId(id)
          .pipe(Effect.catchTag("ProjectNotFoundError", () => Effect.fail(new NotFound({ id }))));
      });

      /**
       * The organization's record that `id` was purged, when the viewer is someone who could have
       * purged it: an owner for a shared project, its creator (who purged it) for a private one.
       */
      const purgedEarlier = Effect.fnUntraced(function* (id: ProjectId, viewer: Viewer) {
        const event = yield* audit.latest({
          organizationId: viewer.organizationId,
          action: "project.purged",
          subjectId: id,
        });
        if (event === null) return null;
        const visibility = Schema.decodeUnknownOption(ProjectVisibility)(event.data["visibility"]);
        if (Option.isNone(visibility)) return null;
        const tenancy = {
          organizationId: event.organizationId,
          visibility: visibility.value,
          createdByUserId: visibility.value === "private" ? event.actorUserId : null,
        };
        return canRemoveProject(tenancy, viewer) ? event : null;
      });

      const purge = Effect.fnUntraced(function* (id: ProjectId, viewer: Viewer, confirm: string) {
        // The row goes in the transaction that records `project.purged`, so an id has one or the other.
        const earlier = yield* purgedEarlier(id, viewer);
        if (earlier !== null) {
          const name = earlier.data["name"];
          return new ProjectPurgeReport({
            id,
            purged: true,
            alreadyPurged: true,
            message: `${typeof name === "string" ? name : "This project"} was already purged on ${earlier.createdAt.toISOString().slice(0, 10)}. Nothing is left to delete.`,
          });
        }
        const kept = yield* authorizedRetained(id, viewer);
        if (confirm !== kept.project.name)
          return yield* new PurgeNotConfirmed({
            message: "Type the project's name exactly to confirm purge.",
          });
        // Asked before the mark too, so a purge that cannot start leaves the project restorable.
        if (capture.enabled)
          yield* uploadsLanded(
            { uploadAuthority, blobs: capture.blobs },
            (yield* worktrees.listEveryForProject(id)).map((tree) => tree.id),
          ).pipe(Effect.mapError(uploadOpen));
        const taken = yield* fences.takePurge(id, viewer.userId, {
          name: kept.project.name,
          removedAt: kept.removedAt,
        });
        if (taken._tag === "gone") return yield* new NotFound({ id });
        if (taken._tag === "forbidden") return yield* retentionForbidden;
        if (taken._tag === "changed")
          return yield* new PurgeNotConfirmed({
            message:
              "This project was restored, renamed or removed again since you confirmed. Check its name and confirm purge again.",
          });
        if (taken._tag === "underway")
          return yield* new RemovalRefused({
            scope: "project",
            blockers: underway(taken.stopped),
            forceWouldLift: false,
            message:
              "Another purge of this project is under way. Purge again later to see its result.",
          });
        const row = { kind: "project", id } as const;
        // Asked before every destructive step: once another purge took the mark, this one stops.
        const holding = fences.renew(row, taken.id).pipe(
          Effect.flatMap((held) =>
            held
              ? Effect.void
              : Effect.fail(
                  new ProjectPurgeIncomplete({
                    message: "Another purge took over this one. Retry purge to observe its result.",
                  }),
                ),
          ),
        );
        return yield* Effect.uninterruptible(
          renewing(
            row,
            taken.id,
            Effect.gen(function* () {
              yield* holding;
              const resourceStatusLines = yield* resources
                .project(kept.project)
                .pipe(
                  Effect.mapError(
                    (error) => new ProjectPurgeIncomplete({ message: error.message }),
                  ),
                );
              yield* holding;
              if (capture.enabled)
                yield* purgeProjectBlobs(
                  {
                    chains: capture.chains,
                    uploadAuthority,
                    retention: captureRetention,
                    blobs: capture.blobs,
                  },
                  { projectId: id, mark: taken.id },
                  (yield* worktrees.listEveryForProject(id)).map((tree) => tree.id),
                  yield* worktrees.handoffPacks(id),
                  holding,
                ).pipe(
                  Effect.catchTags({
                    PurgeBlobFailure: () =>
                      Effect.fail(
                        new ProjectPurgeIncomplete({
                          message:
                            "Some stored objects could not be deleted. Purge again to finish.",
                        }),
                      ),
                    UploadAuthorityOpen: (open) => Effect.fail(uploadOpen(open)),
                  }),
                );
              yield* holding;
              for (const tree of yield* worktrees.listEveryForProject(id)) {
                yield* holding;
                yield* removeProof(tree.id).pipe(
                  Effect.mapError(
                    () =>
                      new ProjectPurgeIncomplete({
                        message: "Some proof media could not be deleted. Purge again to finish.",
                      }),
                  ),
                );
              }
              for (const { storePath } of yield* projectRepositories.listOf(id)) {
                const { leftover, outsideRoot } =
                  yield* storeRepositories.removeProjectStore(storePath);
                if (outsideRoot !== undefined)
                  return yield* new ProjectPurgeIncomplete({
                    message: `The kept store is at ${leftover ?? storePath}, outside the store root ${outsideRoot} Mend runs with now, so nothing there was deleted. Run Mend with the store root the project was adopted under and purge again.`,
                  });
                if (leftover !== null) return yield* notDeleted(leftover);
              }
              const { leftover } = yield* storeRepositories.removeProjectDirectory(id);
              if (leftover !== null) return yield* notDeleted(leftover);
              if (!(yield* fences.finishPurge(id, taken.id, viewer.userId)))
                return yield* new ProjectPurgeIncomplete({
                  message: "Purge stopped before deleting records. Purge again to finish.",
                });
              return new ProjectPurgeReport({
                id,
                purged: true,
                alreadyPurged: false,
                message: [
                  `Purged ${kept.project.name}. Instance audit and backups are unchanged.`,
                  ...resourceStatusLines,
                ].join("\n"),
              });
            }),
          ).pipe(Effect.onError(() => fences.handOver(row, taken.id))),
        );
      });

      return RemovedProjects.of({ removed, restore, purge, disk });
    }),
  );
}

/**
 * A session start in a worktree or project a removal has marked, refused before the route does
 * anything the start's own rows would come after (a new worktree's directory). The refusal is
 * typed, in the words the database's own refusal reads as, so the route answers 409 and a caller
 * with no HTTP boundary (Slack) branches on it.
 */
export const refuseStartWhileRemoving = Effect.fnUntraced(function* (place: {
  readonly projectId: ProjectId;
  readonly worktreeId: WorktreeId | null;
}) {
  if (!(yield* (yield* RemovalFencesRepo).admitsStart(place))) {
    return yield* new RemovalInProgress({ message: REMOVAL_START_REFUSED });
  }
});

/** An upload started before the removal may still land: purge refuses until it cannot. */
const uploadOpen = ({ until }: UploadAuthorityOpen) =>
  new ProjectPurgeIncomplete({
    message: `An upload this project started may still land until ${until.toISOString()}. Purge again after then to finish.`,
  });

const notDeleted = (leftover: string) =>
  new ProjectPurgeIncomplete({
    message: `Some files under ${leftover} could not be deleted or checked. Fix their permissions and purge again to finish.`,
  });

/** A total, or null when any part of it could not be measured. */
const sumOrNull = (values: ReadonlyArray<number | null>) =>
  values.some((value) => value === null)
    ? null
    : values.reduce<number>((total, value) => total + (value ?? 0), 0);

/** This removal's mark went to another removal while it deleted: it stops where it is. */
class MarkLost extends Schema.TaggedError<MarkLost>()("MarkLost", {}) {}

const activityOf = (
  session: Session,
  role: SessionRole,
  facts: {
    readonly starting: ReadonlySet<string>;
    readonly running: ReadonlySet<string>;
    readonly forwarding: ReadonlySet<string>;
  },
): SessionActivity | "settled" => {
  if (LIVE_STATES.has(session.status)) return "live";
  if (facts.starting.has(session.id)) return "starting";
  // A holder that is stopping still holds: its drain is saving the repository's files.
  if (role === "holder" && session.status === "stopping") return "stopping";
  if (facts.running.has(session.id)) return "process-running";
  if (facts.forwarding.has(session.id)) return "forward-open";
  return "settled";
};

const refused = (
  scope: "worktree" | "project",
  blockers: NonEmptyBlockers,
  forceWouldLift: boolean,
) =>
  new RemovalRefused({
    scope,
    blockers,
    forceWouldLift,
    message:
      scope === "worktree"
        ? worktreeRefusalWords({ blockers, forceWouldLift }, "in-mend")
        : projectRefusalWords(blockers, "in-mend"),
  });

const refusedRepository = (blockers: NonEmptyBlockers, forceWouldLift: boolean) =>
  new RemovalRefused({
    scope: "repository",
    blockers,
    forceWouldLift,
    message: repositoryRefusalWords({ blockers, forceWouldLift }),
  });

type StandingServices = Effect.Services<ReturnType<typeof changeStandingOf>>;

/** A session working in a worktree, and how. */
interface Member {
  readonly session: Session;
  readonly role: SessionRole;
}

/** Deletes the proof artifacts a worktree's change stored. */
const removeProofIn =
  (changes: WorktreeChangesRepo["Service"], blobs: BlobStore["Service"]) =>
  (worktreeId: WorktreeId) =>
    Effect.gen(function* () {
      const change = yield* changes.byWorktree(worktreeId);
      if (change === null) return;
      for (const blob of yield* blobs.list(proofBlobPrefix(change.id)))
        yield* blobs.remove(blob.key);
    }).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("proof artifacts: blob cleanup failed; retry removal").pipe(
          Effect.annotateLogs({ worktreeId, operation: error.operation }),
        ),
      ),
    );

/** Keeps mark `id` fresh for as long as `work` runs, checking or deleting. */
const renewingIn =
  (fences: RemovalFencesRepo["Service"]) =>
  <A, E>(row: FencedRow, id: RemovalFenceId, work: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      const renew = Effect.gen(function* () {
        while (true) {
          yield* Effect.sleep(REMOVAL_FENCE_RENEW_EVERY);
          if (!(yield* fences.renew(row, id))) return;
        }
      });
      const renewal = yield* Effect.forkChild(
        Effect.interruptible(
          renew.pipe(logFailure("removal: the removal fence's renewal stopped")),
        ),
      );
      return yield* work.pipe(Effect.ensuring(Fiber.interrupt(renewal)));
    });
