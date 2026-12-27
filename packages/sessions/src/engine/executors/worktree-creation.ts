import {
  type AgentMemoryHomesRepo,
  type CaptureRetentionRepo,
  type HotWorkspacesRepo,
  type NewWorktreeRow,
  type OrganizationSettingsRepo,
  ProjectRepositories,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionExecutorsRepo,
  type SessionLaunchRecordsRepo,
  type SessionLifecycleRepo,
  type SessionListsRepo,
  type SetupRunsRepo,
} from "@mend/db";
import {
  type SessionsRepo,
  type SessionProcessesRepo,
  ServiceForwardsRepo,
  CheckpointsRepo,
  RemovalFencesRepo,
  WorktreesRepo,
  WorktreeChangesRepo,
  InstanceRolesRepo,
} from "@mend/db";
import { WorktreeId } from "@mend/domain";
import { makeKeyedLocks } from "@mend/domain/keyed-locks";
import { type Worktree, type Project, type ProjectRepository } from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import { type SealantPlatformServices } from "@mend/sealant";
import type { DeploymentConfig } from "@mend/store";
import { preparedRemoteEnvironment, MendKeys, AgentBridge, SourcePolicy } from "@mend/store";
import { Effect, Context, Layer, Scope } from "effect";

import type { CaptureRuntime } from "../../capture-runtime.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import {
  HandoffReplayedError,
  type SessionRepositoryError,
  type SessionWorktreeSummary,
  startFromBase,
  type WorktreeStart,
  SessionRepository,
  WorktreeNameTakenError,
} from "../../session-repository.ts";
import type { WorktreeStartUnsupportedError } from "../../session-repository.ts";
import { WorktreeReads } from "../../worktree-reads.ts";
import { worktreeIdentityFor } from "../executors.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";
import { Checkpoints } from "./checkpoints.ts";

const FROM_DEFAULT_BRANCH = startFromBase(null);

interface MadeCheckout {
  readonly repository: ProjectRepository;
  readonly identity: { readonly id: WorktreeId; readonly directory: string };
  readonly created: SessionWorktreeSummary;
}
const rowOf = (project: Project, name: string, made: MadeCheckout): NewWorktreeRow => ({
  id: made.identity.id,
  projectId: project.id,
  repositoryId: made.repository.id,
  name,
  directory: made.identity.directory,
  branch: made.created.branch,
  baseSha: made.created.baseSha,
  baseRef: made.created.baseRef,
  handoff: made.created.handoff,
});

/** Local's checkout of a repository: its default branch itself, never one of Mend's. */
const localIdentity = (id: WorktreeId, repository: ProjectRepository) => ({
  id,
  directory: localDirectoryOf(id),
  branch: repository.defaultBranch,
});
const localDirectoryOf = (id: WorktreeId) => `local-${id}`;

/**
 * A worktree's checkout of a repository after its first. A directory is one worktree row's in the
 * project, and the first checkout's may be the worktree's name.
 */
const laterIdentity = (id: WorktreeId, branch: string) => ({ id, directory: `wt-${id}`, branch });

/** What WorktreeCreation offers the rest of the engine. */
export interface WorktreeCreationShape {
  readonly createWorktreeIn: (
    project: Project,
    input: { readonly name: string | null; readonly start: WorktreeStart },
    ownerUserId: string | null,
  ) => Effect.Effect<
    Worktree,
    | SessionRepositoryError
    | WorktreeNameTakenError
    | WorktreeStartUnsupportedError
    | HandoffReplayedError
  >;
  readonly completeWorktreeCreation: (
    project: Project,
    row: Worktree,
  ) => Effect.Effect<void, SessionRepositoryError>;
  /**
   * Gives a worktree a checkout of every repository its project has now, before an executor takes
   * it (docs/adr/0032, "Starting work"): one added to the project since the worktree was made joins
   * it here, from its default branch. Only while no executor holds the worktree, since the first
   * second repository moves the first one's checkout into a directory of its own.
   */
  readonly spreadWorktree: (
    project: Project,
    worktree: Worktree,
    ownerUserId: string | null,
  ) => Effect.Effect<SpreadWorktree, SessionRepositoryError>;
}

/** A repository that joined the worktree, said on the session once its agent starts. */
export const repositoryJoinedWords = (name: string, from: string): string =>
  `${name} joined this worktree · from ${from}`;

/** What `spreadWorktree` left. */
export interface SpreadWorktree {
  /** The worktree's root, whose lease its executor takes; null while it is one checkout. */
  readonly rootId: WorktreeId | null;
  /** The repositories that joined just now, and the branch each came from. */
  readonly joined: ReadonlyArray<{ readonly name: string; readonly from: string }>;
}

/**
 * A worktree's creation: the create itself, then capture 0, its first checkpoint and its change
 * row.
 */
export class WorktreeCreation extends Context.Service<WorktreeCreation, WorktreeCreationShape>()(
  "@mend/sessions/engine/executors/WorktreeCreation",
) {
  static readonly make: Effect.Effect<
    WorktreeCreationShape,
    never,
    | SessionRepository
    | SessionPrincipals
    | Scope.Scope
    | WorktreesRepo
    | Checkpoints
    | SourcePolicy
    | InstanceRolesRepo
    | CheckpointsRepo
    | WorktreeChangesRepo
    | MendKeys
    | AgentBridge
    | ProjectRepositories
  > = Effect.gen(function* () {
    const changes = yield* WorktreeChangesRepo;
    const projectRepositories = yield* ProjectRepositories;
    const worktreesRepo = yield* WorktreesRepo;
    const checkpoints = yield* CheckpointsRepo;
    const sourcePolicy = yield* SourcePolicy;
    const instanceRoles = yield* InstanceRolesRepo;
    const sessionRepo = yield* SessionRepository;
    const mendKeys = yield* MendKeys;
    const agentBridge = yield* AgentBridge;
    const { newWorktreeRuntime, capture } = yield* SessionPrincipals;
    const { takeWorktreeCheckpoint } = yield* Checkpoints;

    /**
     * The credential env for freshening a session's base at provision — BEST-EFFORT by
     * design: provisioning must survive a disconnected bridge or a broken key the way it
     * survives an unreachable remote (the fetch itself is already best-effort). The deferred
     * provider checks the actual named origin; a refusal skips network work while the Store
     * keeps local base resolution available. A legacy unidentified owner has no operator role.
     */
    const provisionRemoteEnv = Effect.fnUntraced(function* (
      repository: ProjectRepository,
      ownerUserId: string | null,
    ) {
      return yield* preparedRemoteEnvironment({
        policy: sourcePolicy,
        source: repository.originUrl,
        actor: {
          isOperator: ownerUserId !== null && (yield* instanceRoles.isOperator(ownerUserId)),
        },
        mode: repository.gitAuthMode,
        userId: ownerUserId,
      }).pipe(
        Effect.provideService(MendKeys, mendKeys),
        Effect.provideService(AgentBridge, agentBridge),
      );
    });

    /** The repositories a worktree has a checkout of: the co-located store works in the first. */
    const repositoriesFor = (project: Project) =>
      capture === null
        ? projectRepositories.ofProject(project).pipe(Effect.map((repository) => [repository]))
        : projectRepositories.listOf(project.id);

    /**
     * Where each repository of a new worktree starts ("Start from", docs/adr/0032): the ones that
     * have the named branch start there, and the others at their default branch. With one
     * repository, or a name none of them has, the first takes the start as it is and says what is
     * wrong with it. A handoff or a fork is of one repository's work.
     */
    const startsFor = Effect.fnUntraced(function* (
      repositories: ReadonlyArray<ProjectRepository>,
      start: WorktreeStart,
      ownerUserId: string | null,
    ) {
      const [first, ...others] = repositories;
      if (first === undefined) return [];
      const named =
        start.kind === "base" ? (start.targetBranch?.refName ?? start.base ?? null) : null;
      if (others.length === 0 || named === null || sessionRepo.hasStart === undefined) {
        const own =
          start.kind === "handoff"
            ? (repositories.find(({ id }) => id === start.repositoryId) ?? first)
            : first;
        return repositories.map((repository) => ({
          repository,
          start: repository.id === own.id || start.kind === "local" ? start : FROM_DEFAULT_BRANCH,
        }));
      }
      const { hasStart } = sessionRepo;
      const found = yield* Effect.forEach(
        repositories,
        (repository) =>
          provisionRemoteEnv(repository, ownerUserId).pipe(
            Effect.flatMap((remoteEnv) => hasStart(repository, named, remoteEnv)),
          ),
        { concurrency: "unbounded" },
      );
      const known = found.some(Boolean);
      return repositories.map((repository, at) => ({
        repository,
        start:
          found[at] === true || (!known && repository.id === first.id)
            ? start
            : FROM_DEFAULT_BRANCH,
      }));
    });

    /** The branch, or for `local` the stored tip, of one repository's checkout. */
    const branchIn = Effect.fnUntraced(function* (
      repository: ProjectRepository,
      identity: { readonly id: WorktreeId; readonly directory: string; readonly branch: string },
      start: WorktreeStart,
      ownerUserId: string | null,
    ) {
      const remoteEnv =
        start.kind === "local" ? null : yield* provisionRemoteEnv(repository, ownerUserId);
      return yield* sessionRepo.createWorktree(repository, identity, start, remoteEnv);
    });

    /**
     * The create half of `ensureWorktreeIn`, never a join: a name already taken fails at the
     * worktrees table's unique name (or at the branch ref before it), so a caller that must not
     * join an existing worktree (a repository in a session, docs/adr/0011) cannot be handed one
     * made between its check and its create. Every repository's branch is claimed before any row is
     * written, and a refusal in one gives the others' back: the worktree is made whole or not.
     */
    const createWorktreeIn = Effect.fn("SessionEngine.createWorktreeIn")(function* (
      project: Project,
      input: { readonly name: string | null; readonly start: WorktreeStart },
      ownerUserId: string | null,
    ) {
      const repositories = yield* repositoriesFor(project);
      const starts = yield* startsFor(repositories, input.start, ownerUserId);
      const worktreeId =
        input.start.kind === "local"
          ? input.start.worktreeId
          : WorktreeId.make(crypto.randomUUID());
      const branch = worktreeIdentityFor(worktreeId, input.name).branch;
      const claimed: Array<{ readonly repository: ProjectRepository; readonly branch: string }> =
        [];
      const checkouts = yield* Effect.forEach(starts, ({ repository, start }, at) => {
        const id = at === 0 ? worktreeId : WorktreeId.make(crypto.randomUUID());
        const identity =
          start.kind === "local"
            ? localIdentity(id, repository)
            : at === 0
              ? worktreeIdentityFor(id, input.name)
              : laterIdentity(id, branch);
        return branchIn(repository, identity, start, ownerUserId).pipe(
          Effect.tap((created) =>
            Effect.sync(() => {
              if (created.branch === branch) claimed.push({ repository, branch });
            }),
          ),
          Effect.mapError((error) =>
            repositories.length > 1 && error._tag === "WorktreeNameTakenError"
              ? new WorktreeNameTakenError({
                  branch: error.branch,
                  message: `${repository.name}: ${error.message}`,
                })
              : error,
          ),
          Effect.map((created) => ({ repository, identity, created })),
        );
      }).pipe(
        Effect.onError(() =>
          Effect.forEach(
            sessionRepo.discardBranch === undefined ? [] : claimed,
            (each) => sessionRepo.discardBranch?.(each.repository, each.branch) ?? Effect.void,
            { discard: true },
          ),
        ),
      );
      const [primary, ...others] = checkouts;
      if (primary === undefined)
        return yield* Effect.die(new Error(`project ${project.id} has no repository`));
      const sessionRuntime = yield* newWorktreeRuntime(project.organizationId);
      const name = input.name ?? primary.identity.directory;
      const row = yield* worktreesRepo
        .create({
          ...rowOf(project, name, primary),
          sessionRuntime,
        })
        .pipe(
          Effect.catchTag(
            "WorktreeKeyTakenError",
            (error): Effect.Effect<never, WorktreeNameTakenError | HandoffReplayedError> =>
              error.key === "name"
                ? Effect.fail(
                    new WorktreeNameTakenError({
                      branch: primary.created.branch,
                      message: `A worktree named "${name}" was made in this project meanwhile. Choose another name.`,
                    }),
                  )
                : Effect.fail(
                    new HandoffReplayedError({
                      message: "This handoff already has its worktree in this project.",
                    }),
                  ),
          ),
        );
      if (others.length > 0) {
        yield* addCheckouts(project, row, others);
        yield* worktreesRepo.ensureRoot(row.id).pipe(Effect.orDie);
      }
      yield* completeWorktreeCreation(project, row);
      return row;
    });

    /** The rows of a worktree's other checkouts, in its set. */
    const addCheckouts = Effect.fnUntraced(function* (
      project: Project,
      first: Worktree,
      made: ReadonlyArray<MadeCheckout>,
    ) {
      const { setId } = yield* worktreesRepo.checkoutsOf(first.id).pipe(Effect.orDie);
      for (const checkout of made)
        yield* worktreesRepo
          .create({ ...rowOf(project, first.name, checkout), setId })
          .pipe(Effect.orDie);
    });

    const spreadWorktree = Effect.fn("SessionEngine.spreadWorktree")(function* (
      project: Project,
      worktree: Worktree,
      ownerUserId: string | null,
    ) {
      if (capture === null) return { rootId: null, joined: [] } satisfies SpreadWorktree;
      const { checkouts, rootId } = yield* worktreesRepo
        .checkoutsOf(worktree.id)
        .pipe(Effect.orDie);
      const have = new Set(checkouts.map(({ repository }) => repository.id));
      const missing = (yield* projectRepositories.listOf(project.id)).filter(
        ({ id }) => !have.has(id),
      );
      // One repository and always one: nothing here is different from before repositories.
      if (missing.length === 0 && checkouts.length < 2 && rootId === null)
        return { rootId: null, joined: [] } satisfies SpreadWorktree;
      const joined: Array<SpreadWorktree["joined"][number]> = [];
      if (missing.length > 0) {
        const anonymous = worktreeIdentityFor(worktree.id, null);
        const branch =
          worktree.name === anonymous.directory
            ? anonymous.branch
            : worktreeIdentityFor(worktree.id, worktree.name).branch;
        const isLocal = worktree.directory === localDirectoryOf(worktree.id);
        const made = yield* Effect.forEach(missing, (repository) =>
          Effect.gen(function* () {
            const id = WorktreeId.make(crypto.randomUUID());
            const start: WorktreeStart = isLocal
              ? { kind: "local", worktreeId: id }
              : FROM_DEFAULT_BRANCH;
            const identity = isLocal ? localIdentity(id, repository) : laterIdentity(id, branch);
            // A branch of that name may be someone's own there. The worktree is made already, so
            // its launch goes on beside it.
            const created = yield* branchIn(repository, identity, start, ownerUserId).pipe(
              Effect.catchTag("WorktreeNameTakenError", () =>
                branchIn(
                  repository,
                  { ...identity, branch: `${branch}-${id.slice(0, 8)}` },
                  FROM_DEFAULT_BRANCH,
                  ownerUserId,
                ),
              ),
              Effect.catchTags({
                WorktreeNameTakenError: Effect.die,
                WorktreeStartUnsupportedError: Effect.die,
              }),
            );
            joined.push({ name: repository.name, from: repository.defaultBranch });
            return { repository, identity, created };
          }),
        );
        yield* addCheckouts(project, worktree, made);
        yield* Effect.logInfo("session engine: repositories joined a worktree").pipe(
          Effect.annotateLogs({
            worktreeId: worktree.id,
            repositories: joined.map(({ name }) => name),
          }),
        );
      }
      const root = rootId ?? (yield* worktreesRepo.ensureRoot(worktree.id).pipe(Effect.orDie));
      yield* completeWorktreeCreation(project, worktree);
      return { rootId: root, joined } satisfies SpreadWorktree;
    });

    /**
     * The rest of a worktree's creation once its row exists: capture 0 and the ordinal-0
     * checkpoint, then the change row. Each step does only what is missing, so every path that
     * hands a worktree to a session runs it, and a creation that died after its row is finished
     * by whichever session comes next. A worktree with a checkpoint finished its creation: one
     * made before captures has no chain, and its next launch attaches it (`ensureCaptureZero`),
     * as it always has. One caller at a time per worktree, as checkpoints are written: a creator
     * and a session joining its worktree meanwhile both run it, and the second finds it done.
     */
    const creationWriters = yield* makeKeyedLocks<WorktreeId>();

    const completeWorktreeCreation = (project: Project, row: Worktree) =>
      creationWriters.withLock(row.id)(
        Effect.gen(function* () {
          yield* finishCheckout(project, row);
          const { rootId, checkouts } = yield* worktreesRepo.checkoutsOf(row.id).pipe(Effect.orDie);
          // Each packs a base of its own repository and registers on a chain of its own.
          yield* Effect.forEach(
            checkouts.filter(({ worktree }) => worktree.id !== row.id),
            ({ worktree }) => finishCheckout(project, worktree),
            { concurrency: "unbounded", discard: true },
          );
          if (rootId !== null && sessionRepo.attachRoot !== undefined)
            yield* sessionRepo.attachRoot(rootId, checkouts[0]?.worktree.id ?? row.id);
        }),
      );

    const finishCheckout = Effect.fnUntraced(function* (project: Project, row: Worktree) {
      if ((yield* checkpoints.countForWorktree(row.id)) === 0) {
        if (sessionRepo.attachWorktree !== undefined) {
          yield* sessionRepo.attachWorktree(project.id, row.id);
        }
        yield* takeWorktreeCheckpoint(row, "session-start", null, {
          sealantRunId: null,
          sequence: 0n,
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("session engine: worktree-start checkpoint failed").pipe(
              Effect.annotateLogs({ worktreeId: row.id, error: String(error) }),
              Effect.as(null),
            ),
          ),
        );
      }
      if ((yield* changes.byWorktree(row.id)) === null) {
        yield* changes.ensureForWorktree(project.id, row.id, row.branch, row.baseSha);
      }
    });

    return WorktreeCreation.of({ createWorktreeIn, completeWorktreeCreation, spreadWorktree });
  });
  static readonly layerNoDeps: Layer.Layer<
    WorktreeCreation,
    never,
    | SessionRepository
    | SessionPrincipals
    | WorktreesRepo
    | Checkpoints
    | SourcePolicy
    | InstanceRolesRepo
    | CheckpointsRepo
    | WorktreeChangesRepo
    | MendKeys
    | AgentBridge
    | ProjectRepositories
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    WorktreeCreation,
    never,
    | SessionLaunchRecordsRepo
    | SessionRepository
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | WorktreesRepo
    | SealantPlatformServices
    | HotWorkspacesRepo
    | CaptureDrainPolicy
    | ServiceForwardsRepo
    | SetupRunsRepo
    | ResourceRuntime
    | RemovalFencesRepo
    | CheckpointsRepo
    | WorktreeChangesRepo
    | WorktreeReads
    | SourcePolicy
    | InstanceRolesRepo
    | MendKeys
    | AgentBridge
    | AgentMemoryHomesRepo
    | CaptureRetentionRepo
    | SessionLifecycleRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | SessionsRepo
    | SessionProcessesRepo
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(Layer.mergeAll(SessionPrincipals.layer, Checkpoints.layer)),
    ),
  );
}
