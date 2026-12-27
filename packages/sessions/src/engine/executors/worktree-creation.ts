import {
  type AgentMemoryHomesRepo,
  type CaptureRetentionRepo,
  type HotWorkspacesRepo,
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
    const { newWorktreeRuntime } = yield* SessionPrincipals;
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

    /**
     * The create half of `ensureWorktreeIn`, never a join: a name already taken fails at the
     * worktrees table's unique name (or at the branch ref before it), so a caller that must not
     * join an existing worktree (a repository in a session, docs/adr/0011) cannot be handed one
     * made between its check and its create.
     */
    const createWorktreeIn = Effect.fn("SessionEngine.createWorktreeIn")(function* (
      project: Project,
      input: { readonly name: string | null; readonly start: WorktreeStart },
      ownerUserId: string | null,
    ) {
      const repository = yield* projectRepositories.ofProject(project);
      const remoteEnv =
        input.start.kind === "local" ? null : yield* provisionRemoteEnv(repository, ownerUserId);
      const worktreeId =
        input.start.kind === "local"
          ? input.start.worktreeId
          : WorktreeId.make(crypto.randomUUID());
      const identity =
        input.start.kind === "local"
          ? { id: worktreeId, directory: `local-${worktreeId}`, branch: repository.defaultBranch }
          : worktreeIdentityFor(worktreeId, input.name);
      const created = yield* sessionRepo.createWorktree(
        project.id,
        identity,
        input.start,
        remoteEnv,
      );
      const row = yield* worktreesRepo
        .create({
          id: worktreeId,
          projectId: project.id,
          name: input.name ?? identity.directory,
          directory: identity.directory,
          branch: created.branch,
          baseSha: created.baseSha,
          baseRef: created.baseRef,
          handoff: created.handoff,
          sessionRuntime: yield* newWorktreeRuntime(project.organizationId),
        })
        .pipe(
          Effect.catchTag(
            "WorktreeKeyTakenError",
            (error): Effect.Effect<never, WorktreeNameTakenError | HandoffReplayedError> =>
              error.key === "name"
                ? Effect.fail(
                    new WorktreeNameTakenError({
                      branch: created.branch,
                      message: `A worktree named "${input.name ?? identity.directory}" was made in this project meanwhile. Choose another name.`,
                    }),
                  )
                : Effect.fail(
                    new HandoffReplayedError({
                      message: "This handoff already has its worktree in this project.",
                    }),
                  ),
          ),
        );
      yield* completeWorktreeCreation(project, row);
      return row;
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
      creationWriters.withLock(row.id)(finishWorktreeCreation(project, row));

    const finishWorktreeCreation = Effect.fnUntraced(function* (project: Project, row: Worktree) {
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

    return WorktreeCreation.of({ createWorktreeIn, completeWorktreeCreation });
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
