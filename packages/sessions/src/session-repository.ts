import { ProjectNotFoundError, ProjectsRepo } from "@mend/db";
import type { ProjectId, Sha, WorktreeId } from "@mend/domain";
import type {
  TurnBoundary,
  TurnBoundaryId,
  WorktreeHandoff,
  WorktreeBranchTarget,
} from "@mend/domain/workbench";
import {
  type AdmittedHandoff,
  git,
  type GitError,
  worktreePathOf,
  type CaptureManifest,
  type CheckpointSnapshot,
  type GitRemoteEnvironment,
  StoreWorktrees,
  type StoreServices,
} from "@mend/store";
import { Effect, Layer, Schema } from "effect";
import * as Context from "effect/Context";

import {
  saveRollbackRecovery,
  restoreRollbackFiles,
  inspectRollbackFiles,
  hydrateRollbackRecovery,
  retainRollbackFileEvidence,
} from "./rollback-files.ts";

export type WorktreeStart =
  | {
      readonly kind: "base";
      readonly base: string | null;
      readonly targetBranch?: WorktreeBranchTarget;
    }
  | { readonly kind: "fork"; readonly boundary: TurnBoundary }
  /** Only ProjectLocalWorktrees allocates this stable identity. The branch is the project's own default. */
  | { readonly kind: "local"; readonly worktreeId: WorktreeId }
  | {
      readonly kind: "handoff";
      readonly admitted: AdmittedHandoff;
      readonly ownerUserId: string;
      /** The receiving account's earlier handoff of the branch, as the answer names it. */
      readonly previous: string | null;
    };

export const startFromBase = (
  base: string | null,
  targetBranch?: WorktreeBranchTarget,
): WorktreeStart => ({
  kind: "base",
  base,
  ...(targetBranch === undefined ? {} : { targetBranch }),
});

/** The worktree's branch is another worktree's: the name is taken. */
export class WorktreeNameTakenError extends Schema.TaggedError<WorktreeNameTakenError>()(
  "WorktreeNameTakenError",
  { branch: Schema.String, message: Schema.String },
) {}

/**
 * A handoff whose checkpoint already has its worktree: the same handoff provisioned again (a
 * replay), so nothing new is made.
 */
export class HandoffReplayedError extends Schema.TaggedError<HandoffReplayedError>()(
  "HandoffReplayedError",
  { message: Schema.String },
) {}

/** This adapter makes no worktree from this kind of start. */
export class WorktreeStartUnsupportedError extends Schema.TaggedError<WorktreeStartUnsupportedError>()(
  "WorktreeStartUnsupportedError",
  { start: Schema.Literal("handoff"), message: Schema.String },
) {}

/**
 * The session workspace AUTHORITY, keyed by identity — the deployment-strategy port
 * (docs/KUBERNETES.md grew the first two strategies; a hosted strategy is the third).
 *
 * The product invariant this port states is NOT an implementation technique: every WORKTREE has
 * exactly one authoritative mutable place, and file mutations, checkpoints, diffs and review
 * evidence are ordered against that authority — Mend never reviews a stale copy. Sessions are
 * conversations against it (several may be live at once); their workspaces all mount the same
 * authority. Today the
 * authority is a linked git worktree on this machine's store (`local`) or on the shared RWX claim
 * (`kubernetes`); both are co-located, and both are served by the LOCAL adapter below, which
 * resolves identities to store paths and runs git beside the files. A hosted strategy implements
 * the same operations by running git wherever the authority actually lives (e.g. inside the
 * workspace, over the session channel). Callers above this port name projects, sessions and
 * worktrees — never absolute paths.
 *
 * Co-location itself is a CAPABILITY, not an assumption: `worktreeMount` answers with the host
 * path only where this deployment mounts the authority into reach (Docker bind mounts, the
 * Kubernetes claim's subPaths). A hosted adapter answers `undefined`, and a caller that needs the
 * mount (workspace launches today) must degrade or refuse explicitly, never guess a path.
 */
export interface SessionWorktreeSummary {
  /** Directory name inside the project store's `worktrees/`; persisted on the session row. */
  readonly name: string;
  readonly branch: string;
  readonly baseSha: Sha;
  /** The base as resolved — the caller's ref, or the default branch when none was given. */
  readonly baseRef: string;
  readonly handoff: WorktreeHandoff | null;
}

export type SessionRepositoryError = GitError | ProjectNotFoundError;

export class SessionRepository extends Context.Service<
  SessionRepository,
  {
    readonly saveRollbackRecovery?: typeof saveRollbackRecovery;
    readonly restoreRollbackFiles?: typeof restoreRollbackFiles;
    readonly inspectRollbackFiles?: typeof inspectRollbackFiles;
    readonly hydrateRollbackRecovery?: typeof hydrateRollbackRecovery;
    readonly retainRollbackFileEvidence?: typeof retainRollbackFileEvidence;
    readonly createWorktree: (
      projectId: ProjectId,
      identity: { readonly id: WorktreeId; readonly directory: string; readonly branch: string },
      start: WorktreeStart,
      remoteEnv: GitRemoteEnvironment | null,
    ) => Effect.Effect<
      SessionWorktreeSummary,
      SessionRepositoryError | WorktreeNameTakenError | WorktreeStartUnsupportedError
    >;
    /**
     * Capture mode only (ADR-0002): once the worktree ROW exists, bind the authority's own
     * bookkeeping to it — capture 0 from the base, the lease and chain rows. Absent on the
     * co-located adapter, whose `createWorktree` already made the directory the authority.
     */
    readonly attachWorktree?: (
      projectId: ProjectId,
      worktreeId: WorktreeId,
    ) => Effect.Effect<void, SessionRepositoryError>;
    /**
     * Capture mode only: the plan a standby executor materialises before any worktree exists
     * (`hot-pool.ts` "Capture-mode standby") — the project base at `baseSha` (the default
     * branch's head when null), an empty workspace class, and the shared dependency cache for
     * `platform` when one exists — uploaded under the placeholder's epoch prefix. Idempotent
     * for the same inputs (content-addressed).
     */
    readonly prepareStandby?: (
      projectId: ProjectId,
      alias: string,
      epoch: number,
      baseSha: Sha | null,
      platform: string | undefined,
    ) => Effect.Effect<
      {
        readonly captureId: string;
        readonly manifestKey: string;
        readonly manifest: CaptureManifest;
        readonly baseSha: Sha;
      },
      SessionRepositoryError
    >;
    /** Rename the branch a worktree is on in place; the directory never moves. */
    readonly renameBranch: (
      projectId: ProjectId,
      worktreeName: string,
      newBranch: string,
    ) => Effect.Effect<void, SessionRepositoryError>;
    /** Freshen an existing worktree to `base` without recreating it (hot-pool claims). */
    readonly resetWorktree: (
      projectId: ProjectId,
      worktreeName: string,
      base: string | null,
      remoteEnv: GitRemoteEnvironment | null,
    ) => Effect.Effect<{ readonly baseSha: Sha; readonly baseRef: string }, SessionRepositoryError>;
    /** Best-effort removal; a surviving path is reported, never thrown. */
    readonly removeWorktreeForce: (
      projectId: ProjectId,
      worktreeName: string,
    ) => Effect.Effect<{ readonly leftover: string | null }, ProjectNotFoundError>;
    /** Snapshot the authority without touching HEAD, index, or files. */
    readonly checkpoint: (input: {
      readonly projectId: ProjectId;
      /** The chain's ref namespace — the worktree id. */
      readonly scope: string;
      readonly worktreeName: string;
      readonly index: number;
      readonly parent: Sha | null;
      /**
       * Capture mode: the engine already asked the lease holder to flush (`capture.flush`) and
       * saw it complete, so the registered head is the disk as of now — snapshot it at once
       * rather than waiting a cadence window for a capture to land.
       */
      readonly flushed?: boolean;
    }) => Effect.Effect<CheckpointSnapshot, SessionRepositoryError>;
    /**
     * Capture mode only: a Git pack of what a workspace needs to read `sha`'s files, everything
     * reachable from it but not from `have` (the worktree's base, which every workspace of it
     * holds). Going back to a checkpoint (SLNT-1259) places it in the workspace, because Mend made
     * the checkpoint on its own side. Absent on the co-located adapter: there the workspace's
     * repository is the store, which already holds every checkpoint.
     */
    readonly packCheckpoint?: (input: {
      readonly projectId: ProjectId;
      readonly worktreeId: WorktreeId;
      /** The capture the checkpoint was observed from; null reads the chain's head. */
      readonly captureId: string | null;
      readonly sha: Sha;
      readonly have: Sha;
    }) => Effect.Effect<Uint8Array, SessionRepositoryError>;
    /** Pin exact checkpoint objects independently of source deletion, without changing files. */
    readonly retainHistory: (input: {
      readonly id: TurnBoundaryId;
      readonly projectId: ProjectId;
      readonly worktreeId: WorktreeId;
      readonly captureId: string | null;
      readonly checkpointSha: Sha;
      readonly gitHead: Sha;
      readonly reviewBase: { readonly sha: Sha; readonly ref: string };
    }) => Effect.Effect<TurnBoundary["repositorySeed"], SessionRepositoryError>;
    /**
     * The authority's host path where this deployment co-locates Mend with the files;
     * `undefined` where it does not. Callers must treat absence as a capability gap, not an
     * error in itself.
     */
    readonly worktreeMount: (
      projectId: ProjectId,
      worktreeName: string,
    ) => Effect.Effect<string | undefined, ProjectNotFoundError>;
  }
>()("@mend/sessions/SessionRepository") {
  /**
   * The co-located adapter: identities resolve to store paths through `ProjectsRepo`, and git runs
   * beside the files via `Store`. Serves both the `local` and `kubernetes` deployment strategies —
   * on Kubernetes the "host path" is the claim mount, which IS this process's filesystem.
   */
  static readonly layerLocal: Layer.Layer<SessionRepository, never, StoreServices | ProjectsRepo> =
    Layer.effect(
      SessionRepository,
      Effect.gen(function* () {
        const storeWorktrees = yield* StoreWorktrees;
        const projects = yield* ProjectsRepo;

        return {
          saveRollbackRecovery,
          restoreRollbackFiles,
          inspectRollbackFiles,
          hydrateRollbackRecovery,
          retainRollbackFileEvidence,
          createWorktree: (projectId, identity, start, remoteEnv) =>
            Effect.gen(function* () {
              if (start.kind === "handoff") {
                return yield* new WorktreeStartUnsupportedError({
                  start: start.kind,
                  message:
                    "this server keeps worktrees in the co-located store, which takes no handoffs",
                });
              }
              const project = yield* projects.byId(projectId);
              if (start.kind === "fork") {
                const created = yield* storeWorktrees.forkWorktree(
                  project.storePath,
                  identity,
                  start.boundary,
                );
                return { ...created, handoff: null };
              }
              if (start.kind === "local") {
                const { name, branch, baseSha, baseRef } =
                  yield* storeWorktrees.createLocalWorktree(
                    project.storePath,
                    identity.directory,
                    project.defaultBranch,
                  );
                return { name, branch, baseSha, baseRef, handoff: null };
              }
              const { name, branch, baseSha, baseRef } = yield* storeWorktrees.createWorktree(
                project.storePath,
                identity,
                start.base,
                remoteEnv,
                start.targetBranch,
              );
              return { name, branch, baseSha, baseRef, handoff: null };
            }),
          renameBranch: (projectId, worktreeName, newBranch) =>
            projects
              .byId(projectId)
              .pipe(
                Effect.flatMap((project) =>
                  storeWorktrees.renameBranch(
                    worktreePathOf(project.storePath, worktreeName),
                    newBranch,
                  ),
                ),
              ),
          retainHistory: (input) =>
            projects.byId(input.projectId).pipe(
              Effect.flatMap((project) =>
                Effect.gen(function* () {
                  yield* git(
                    ["update-ref", `refs/mend/history/${input.id}/checkpoint`, input.checkpointSha],
                    project.storePath,
                  );
                  yield* git(
                    ["update-ref", `refs/mend/history/${input.id}/head`, input.gitHead],
                    project.storePath,
                  );
                  return null;
                }),
              ),
            ),
          resetWorktree: (projectId, worktreeName, base, remoteEnv) =>
            projects.byId(projectId).pipe(
              Effect.flatMap((project) =>
                storeWorktrees.resetWorktree(project.storePath, worktreeName, base, remoteEnv),
              ),
              Effect.map(({ baseSha, baseRef }) => ({ baseSha, baseRef })),
            ),
          removeWorktreeForce: (projectId, worktreeName) =>
            projects
              .byId(projectId)
              .pipe(
                Effect.flatMap((project) =>
                  storeWorktrees.removeWorktreeForce(project.storePath, worktreeName),
                ),
              ),
          checkpoint: (input) =>
            projects
              .byId(input.projectId)
              .pipe(
                Effect.flatMap((project) =>
                  storeWorktrees.checkpoint(
                    worktreePathOf(project.storePath, input.worktreeName),
                    input.scope,
                    input.index,
                    input.parent,
                  ),
                ),
              ),
          worktreeMount: (projectId, worktreeName) =>
            projects
              .byId(projectId)
              .pipe(Effect.map((project) => worktreePathOf(project.storePath, worktreeName))),
        };
      }),
    );
}
