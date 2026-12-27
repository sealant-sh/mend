import {
  BudgetExceeded,
  HandoffReceived,
  HandoffRefused,
  HandoffTerms,
  NotFound,
  StoreFailure,
} from "@mend/api-contracts";
import {
  AuditEventsRepo,
  SessionsRepo,
  SessionListsRepo,
  type SignIn,
  StoreRefsRepo,
  WorktreesRepo,
  ProjectRepositories,
} from "@mend/db";
import { type ProjectId, type ProjectRepositoryId, Sha } from "@mend/domain";
import {
  handoffWorktreeName,
  type Project,
  type ProjectRepository,
  type Session,
  type Worktree,
  type WorktreeHandoff,
} from "@mend/domain/workbench";
import { type LaunchSlot, LaunchActions, SessionCreateActions } from "@mend/sessions";
import {
  AgentBridge,
  DeploymentConfig,
  MendKeys,
  parseBundleHeader,
  preparedRemoteEnvironment,
  sha256Hex,
  skippedFreshen,
  SourcePolicy,
  unsupportedRepositoryReason,
  type AdmittedHandoff,
  StoreRemotes,
  StoreRepositories,
  type StoreServices,
} from "@mend/store";
import { Clock, Deferred, Effect, Fiber, Layer, Option } from "effect";
import * as Context from "effect/Context";

import { type ProjectRefusal, ProjectAccess } from "./access.ts";
import { budgetMessage, Budgets } from "./budgets.ts";
import { budgetExceeded, requireSessionRoom } from "./session-budgets.ts";
import { LAUNCH_ANSWER_WINDOW } from "./session-start.ts";

export interface HandoffQueryInput {
  readonly harness: string;
  readonly hold: "true" | "false";
  readonly repository?: ProjectRepositoryId | undefined;
}

type HandoffError = ProjectRefusal | HandoffRefused | BudgetExceeded | StoreFailure;

const NAME_TRIES = 5;

type ProvisionOutcome =
  | { readonly kind: "made"; readonly session: Session }
  | { readonly kind: "name-taken"; readonly name: string }
  | { readonly kind: "replayed" };

/** What building HandoffStart needs: `makeHandoffStart` and `HandoffStart.layer` share it. */
type HandoffStartRequirements =
  | AgentBridge
  | AuditEventsRepo
  | Budgets
  | DeploymentConfig
  | MendKeys
  | ProjectAccess
  | LaunchActions
  | SessionCreateActions
  | SourcePolicy
  | StoreServices
  | StoreRefsRepo
  | WorktreesRepo
  | SessionListsRepo
  | SessionsRepo;

export const makeHandoffStart: Effect.Effect<
  HandoffStart["Service"],
  never,
  HandoffStartRequirements | ProjectRepositories
> = Effect.gen(function* () {
  const access = yield* ProjectAccess;
  const projectRepositories = yield* ProjectRepositories;
  const { detach } = yield* LaunchActions;
  const launchActions = yield* LaunchActions;
  const sessionCreateActions = yield* SessionCreateActions;
  const budgets = yield* Budgets;
  const sessionLists = yield* SessionListsRepo;
  const sessions = yield* SessionsRepo;
  const worktrees = yield* WorktreesRepo;
  const storeRefs = yield* StoreRefsRepo;
  const storeRepositories = yield* StoreRepositories;
  const storeRemotes = yield* StoreRemotes;
  const deployment = yield* DeploymentConfig;
  const audit = yield* AuditEventsRepo;
  const policy = yield* SourcePolicy;
  const mendKeys = yield* MendKeys;
  const agentBridge = yield* AgentBridge;
  const inFlight = new Map<string, Deferred.Deferred<HandoffReceived, HandoffError>>();

  const terms = new HandoffTerms({
    bundleBytes: termOf(budgets.limits.bundleBytes),
    fileBytes: termOf(budgets.limits.handoffFileBytes),
    conversationBytes: termOf(budgets.limits.conversationBytes),
  });

  const capturedStore: Effect.Effect<void, HandoffRefused> =
    deployment.sessionStore === "captured"
      ? Effect.void
      : Effect.fail(
          refused(
            "store-co-located",
            "this server keeps worktrees in the co-located store, which takes no handoffs · the operator can unset MEND_SESSION_STORE to run the capture store",
          ),
        );

  /** The repository a handoff is of: the one named, else the project's first. */
  const repositoryFor = Effect.fnUntraced(function* (
    project: Project,
    named: ProjectRepositoryId | undefined,
  ) {
    if (named === undefined) return yield* projectRepositories.ofProject(project);
    const found = (yield* projectRepositories.listOf(project.id)).find(({ id }) => id === named);
    return found ?? (yield* new NotFound({ id: named }));
  });

  const admissible = Effect.fnUntraced(function* ({ storePath }: ProjectRepository) {
    yield* capturedStore;
    const reason = yield* unsupportedRepositoryReason(storePath).pipe(
      Effect.catchTag("GitError", () => Effect.succeed(null)),
    );
    if (reason !== null) return yield* refused("unsupported-repository", reason);
  });

  const termsAs = Effect.fnUntraced(function* (caller: SignIn, projectId: ProjectId) {
    const project = yield* access.projectAs(caller, projectId);
    yield* admissible(yield* projectRepositories.ofProject(project));
    return terms;
  });

  const instanceTerms = capturedStore.pipe(Effect.as(terms));

  const remoteEnvFor = (repository: ProjectRepository, userId: string) =>
    Effect.gen(function* () {
      const isOperator = yield* access.isOperator(userId);
      return yield* preparedRemoteEnvironment({
        policy,
        source: repository.originUrl,
        actor: { isOperator },
        mode: repository.gitAuthMode,
        userId,
      }).pipe(
        Effect.provideService(MendKeys, mendKeys),
        Effect.provideService(AgentBridge, agentBridge),
      );
    });

  const freshenFor = (repository: ProjectRepository, userId: string) =>
    Effect.gen(function* () {
      const { limits, originChecks } = budgets;
      const wait = originChecks.take(
        userId,
        limits.accountOriginChecksPerMinute,
        yield* Clock.currentTimeMillis,
      );
      if (wait !== null) {
        return skippedFreshen(
          `${budgetMessage("accountOriginChecksPerMinute", limits.accountOriginChecksPerMinute)} · try again in ${wait} s`,
        );
      }
      const remoteEnv = yield* remoteEnvFor(repository, userId);
      return yield* storeRepositories.freshenBase(
        repository.storePath,
        repository.defaultBranch,
        remoteEnv,
      );
    });

  const admit = Effect.fnUntraced(function* (
    repository: ProjectRepository,
    userId: string,
    bytes: Uint8Array,
  ) {
    return yield* storeRemotes
      .admitHandoff(repository.storePath, repository.defaultBranch, bytes, {
        freshen: freshenFor(repository, userId),
        fileBytes: budgets.limits.handoffFileBytes,
      })
      .pipe(
        Effect.catchTags({
          HandoffRefusedError: (error) =>
            Effect.fail(
              new HandoffRefused({
                reason: error.reason,
                message: error.message,
              }),
            ),
          HandoffFileOverBudgetError: (error) =>
            Effect.fail(
              new BudgetExceeded({
                budget: "handoffFileBytes",
                limit: error.limit,
                retryAfterSeconds: null,
                message: `${error.path} is ${error.bytes} bytes, over the ${budgetMessage("handoffFileBytes", error.limit)} · leave it out and hand off again · nothing was created`,
              }),
            ),
          GitError: (error) => Effect.fail(new StoreFailure({ message: error.stderr })),
        }),
      );
  });

  /**
   * The hold, detached past the answer. The engine admits it under the session's launch gate,
   * holds only a session nothing launched yet, under one of the account's launch slots for its
   * whole course, and settles a hold that fails or finds no slot free. The answer is the session as
   * it stands: `idle`, `starting` while the hold or another launch is under way, `running` when
   * another client launched its agent first, or `failed` with its words.
   */
  const hold = Effect.fnUntraced(function* (session: Session, userId: string) {
    const slot: LaunchSlot = {
      take: (effect) => budgets.withLaunchSlot(userId, effect),
      refused: budgetMessage("accountLaunchesInFlight", budgets.limits.accountLaunchesInFlight),
    };
    const fiber = yield* detach(
      launchActions.holdWorkspace(session.id, slot).pipe(
        Effect.catch((error) =>
          Effect.logWarning("handoff: the hold failed").pipe(
            Effect.annotateLogs({
              sessionId: session.id,
              error: error.message,
            }),
            Effect.as(null),
          ),
        ),
      ),
    );
    const answered = yield* Fiber.join(fiber).pipe(Effect.timeoutOption(LAUNCH_ANSWER_WINDOW));
    if (Option.isSome(answered) && answered.value !== null) return answered.value;
    return yield* sessions
      .byId(session.id)
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(session)));
  });

  const sessionIn = Effect.fnUntraced(function* (
    project: Project,
    worktree: Worktree,
    userId: string,
    query: HandoffQueryInput,
  ) {
    const own = (yield* sessionLists.listForWorktree(worktree.id))
      .filter((session) => session.ownerUserId === userId)
      .at(-1);
    return (
      own ??
      (yield* sessionCreateActions
        .provisionSessionIn(worktree.id, {
          harness: query.harness,
          label: null,
          ownerUserId: userId,
          origin: "mend",
        })
        .pipe(
          Effect.catchTags({
            WorktreeNotFoundError: () => Effect.fail(new NotFound({ id: project.id })),
            ProjectNotFoundError: () => Effect.fail(new NotFound({ id: project.id })),
            GitError: (error) => Effect.fail(new StoreFailure({ message: error.stderr })),
          }),
        ))
    );
  });

  /** The account's earlier receipt of the same W, answered from what it stored then. */
  const replay = Effect.fnUntraced(function* (
    project: Project,
    earlier: Worktree,
    seed: WorktreeHandoff,
    userId: string,
    query: HandoffQueryInput,
  ) {
    const session = yield* sessionIn(project, earlier, userId, query);
    const answered = query.hold === "true" ? yield* hold(session, userId) : session;
    return new HandoffReceived({
      session: answered,
      worktree: earlier,
      commitsAhead: seed.commitsAhead,
      replayed: true,
      previous: seed.previous === null ? null : { name: seed.previous },
    });
  });

  const foreign = new StoreFailure({
    message: "this handoff was received before, for another account · nothing was created",
  });

  const takenNames = Effect.fnUntraced(function* (projectId: ProjectId) {
    const rows = yield* worktrees.listForProject(projectId);
    // The new worktree takes its branch in every repository the project has.
    const refs = (yield* Effect.forEach(yield* projectRepositories.listOf(projectId), ({ id }) =>
      storeRefs.list(id),
    )).flat();
    const taken = new Set([
      ...rows.map((row) => row.name),
      ...refs
        .filter((ref) => ref.name.startsWith(BRANCH_PREFIX))
        .map((ref) => ref.name.slice(BRANCH_PREFIX.length)),
    ]);
    return { rows, taken };
  });

  const provision = Effect.fn("HandoffStart.provision")(function* (
    project: Project,
    repository: ProjectRepository,
    userId: string,
    query: HandoffQueryInput,
    admitted: AdmittedHandoff,
  ) {
    let { rows, taken } = yield* takenNames(project.id);
    const localBranch = admitted.trailers.localBranch;
    // Every name passed over, taken before the look or lost to another create since.
    const passed = new Set<string>();
    for (let attempt = 0; attempt <= NAME_TRIES; attempt += 1) {
      const name = handoffWorktreeName(localBranch, admitted.head, (candidate) => {
        if (taken.has(candidate)) passed.add(candidate);
        return passed.has(candidate);
      });
      const previous = previousOf(rows, passed, userId, localBranch);
      const outcome = yield* sessionCreateActions
        .provision({
          projectId: project.id,
          harness: query.harness,
          label: null,
          name,
          start: {
            kind: "handoff",
            admitted,
            ownerUserId: userId,
            previous,
            repositoryId: repository.id,
          },
          ownerUserId: userId,
          origin: "mend",
        })
        .pipe(
          Effect.map(
            (session): ProvisionOutcome => ({
              kind: "made",
              session,
            }),
          ),
          Effect.catchTags({
            ProjectNotFoundError: () => Effect.fail(new NotFound({ id: project.id })),
            GitError: (error) => Effect.fail(new StoreFailure({ message: error.stderr })),
            WorktreeNameTakenError: (): Effect.Effect<ProvisionOutcome> =>
              Effect.succeed({ kind: "name-taken", name }),
            // The same handoff provisioned again: its worktree stands already.
            HandoffReplayedError: (): Effect.Effect<ProvisionOutcome> =>
              Effect.succeed({ kind: "replayed" }),
            WorktreeBaseConflictError: (): Effect.Effect<ProvisionOutcome> =>
              Effect.succeed({ kind: "name-taken", name }),
            WorktreeStartUnsupportedError: (error) =>
              Effect.fail(refused("store-co-located", error.message)),
            HarnessLayoutNotAppliedError: (error) =>
              Effect.fail(new StoreFailure({ message: error.message })),
          }),
        );
      if (outcome.kind === "replayed") return null;
      if (outcome.kind === "made") return { session: outcome.session, previous };
      passed.add(outcome.name);
      // The create that took the name may be the account's own earlier handoff of this branch:
      // the next attempt's `previous` reads the rows as they are now.
      ({ rows, taken } = yield* takenNames(project.id));
    }
    return yield* new StoreFailure({
      message: `the handoff's worktree name was taken ${NAME_TRIES + 1} times in a row · hand off again`,
    });
  });

  const receive = Effect.fnUntraced(function* (
    project: Project,
    repository: ProjectRepository,
    userId: string,
    query: HandoffQueryInput,
    bytes: Uint8Array,
    snapshot: Sha | null,
  ) {
    const earlier =
      snapshot === null ? null : yield* worktrees.byHandoffCheckpoint(project.id, snapshot);
    if (earlier !== null && earlier.handoff !== null) {
      if (earlier.handoff.ownerUserId === userId) {
        return yield* replay(project, earlier, earlier.handoff, userId, query);
      }
      // Bytes that only name another account's W are verified before anything is said of it.
      yield* admit(repository, userId, bytes);
      return yield* foreign;
    }
    yield* requireSessionRoom(userId, project.organizationId).pipe(
      Effect.provideService(Budgets, budgets),
      Effect.provideService(SessionListsRepo, sessionLists),
    );
    const admitted = yield* admit(repository, userId, bytes);
    const made = yield* provision(project, repository, userId, query, admitted);
    if (made === null) {
      const raced = yield* worktrees.byHandoffCheckpoint(project.id, admitted.snapshot);
      if (raced === null || raced.handoff === null) {
        return yield* new StoreFailure({
          message: "the handoff's worktree was made elsewhere and cannot be found · hand off again",
        });
      }
      if (raced.handoff.ownerUserId !== userId) return yield* foreign;
      return yield* replay(project, raced, raced.handoff, userId, query);
    }
    const worktree = yield* worktrees.byHandoffCheckpoint(project.id, admitted.snapshot);
    if (worktree === null) return yield* new NotFound({ id: project.id });
    yield* audit.record({
      organizationId: project.organizationId,
      actorUserId: userId,
      action: "worktree.handed_off",
      subjectType: "worktree",
      subjectId: worktree.id,
      data: { projectId: project.id, sessionId: made.session.id },
    });
    const session = query.hold === "true" ? yield* hold(made.session, userId) : made.session;
    return new HandoffReceived({
      session,
      worktree,
      commitsAhead: admitted.commitsAhead,
      replayed: false,
      previous: made.previous === null ? null : { name: made.previous },
    });
  });

  const receiveAs = Effect.fnUntraced(function* (
    caller: SignIn,
    projectId: ProjectId,
    query: HandoffQueryInput,
    bytes: Uint8Array,
  ) {
    const userId = caller.userId;
    const project = yield* access.projectAs(caller, projectId);
    const repository = yield* repositoryFor(project, query.repository);
    yield* admissible(repository);
    const header = parseBundleHeader(bytes)?.refs[0]?.sha;
    const snapshot = header === undefined ? null : Sha.make(header);
    // One receipt of a W per account at a time, whatever bytes carry it: the database dedupes on
    // W, and so does this join.
    const key = `${userId}:${project.id}:${snapshot ?? sha256Hex(bytes)}`;
    const joined = inFlight.get(key);
    if (joined !== undefined) return yield* Deferred.await(joined);
    // A snapshot the account's handoff already recorded, and no longer receiving, makes nothing
    // new: it is answered before the handoff slots, so a client sending it again after a lost
    // answer is never refused for one. One still being received was joined above.
    const recorded =
      snapshot === null ? null : yield* worktrees.byHandoffCheckpoint(project.id, snapshot);
    if (recorded !== null && recorded.handoff !== null && recorded.handoff.ownerUserId === userId)
      return yield* replay(project, recorded, recorded.handoff, userId, query);
    // Another receipt of the same snapshot may have begun during that read: join it, never two.
    const begun = inFlight.get(key);
    if (begun !== undefined) return yield* Deferred.await(begun);
    const deferred = Deferred.makeUnsafe<HandoffReceived, HandoffError>();
    inFlight.set(key, deferred);
    yield* detach(
      budgets
        .withHandoffSlot(userId, receive(project, repository, userId, query, bytes, snapshot))
        .pipe(
          Effect.flatMap((received) =>
            received === null
              ? budgetExceeded("accountHandoffsInFlight", budgets.limits)
              : Effect.succeed(received),
          ),
          Effect.onExit((exit) =>
            Effect.sync(() => {
              inFlight.delete(key);
              Deferred.doneUnsafe(deferred, exit);
            }),
          ),
        ),
    );
    return yield* Deferred.await(deferred);
  });

  return { termsAs, instanceTerms, receiveAs };
});

export class HandoffStart extends Context.Service<
  HandoffStart,
  {
    readonly termsAs: (
      caller: SignIn,
      projectId: ProjectId,
    ) => Effect.Effect<HandoffTerms, ProjectRefusal | HandoffRefused>;
    readonly instanceTerms: Effect.Effect<HandoffTerms, HandoffRefused>;
    readonly receiveAs: (
      caller: SignIn,
      projectId: ProjectId,
      query: HandoffQueryInput,
      bytes: Uint8Array,
    ) => Effect.Effect<HandoffReceived, HandoffError>;
  }
>()("@mend/api-server/HandoffStart") {
  static readonly layer: Layer.Layer<
    HandoffStart,
    never,
    HandoffStartRequirements | ProjectRepositories
  > = Layer.effect(HandoffStart, makeHandoffStart);
}

const termOf = (limit: number): number => (limit > 0 ? limit : Number.MAX_SAFE_INTEGER);

const refused = (reason: HandoffRefused["reason"], message: string) =>
  new HandoffRefused({ reason, message: `${message} · nothing was created` });

const BRANCH_PREFIX = "refs/heads/mend/";

/** The newest of the account's handoffs of `localBranch` among the names this one passed over. */
const previousOf = (
  rows: ReadonlyArray<Worktree>,
  passed: ReadonlySet<string>,
  userId: string,
  localBranch: string | null,
): string | null =>
  rows
    .filter(
      (row) =>
        passed.has(row.name) &&
        row.handoff !== null &&
        row.handoff.ownerUserId === userId &&
        row.handoff.localBranch !== null &&
        row.handoff.localBranch === localBranch,
    )
    .toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .at(0)?.name ?? null;
