import { Sha } from "@mend/domain";
import { HexSha, type WorktreeHandoff } from "@mend/domain/workbench";
import { captureKeys, git, sha256Hex, resolveWorktreeBranchTarget } from "@mend/store";
import { Effect } from "effect";

import type { makeCapturedCheckpoints } from "./session-repository-captured-checkpoints.ts";
import type { CapturedRepositoryContext } from "./session-repository-captured-context.ts";
import type { makeCapturedPacks } from "./session-repository-captured-packs.ts";
import { gitFailure } from "./session-repository-captured-words.ts";
import { SessionRepository, WorktreeNameTakenError } from "./session-repository.ts";

/** A captured worktree made from a project's store: its branch, its base pack and its first capture. */
export const makeCapturedCreates = (
  ctx: CapturedRepositoryContext,
  prior: ReturnType<typeof makeCapturedPacks> & ReturnType<typeof makeCapturedCheckpoints>,
) => {
  const { storeWorktrees, projectRepositories, worktrees, refs } = ctx;
  const { prepared, putPack } = prior;
  const createWorktree: SessionRepository["Service"]["createWorktree"] = (
    projectId,
    identity,
    start,
    remoteEnv,
  ) =>
    Effect.gen(function* () {
      const repository = yield* projectRepositories.firstOf(projectId);
      // The branch is the worktree's ref, moved only by Mend (`store_refs`), and inserted only:
      // a name already taken is refused the way the co-located adapter refuses an existing
      // branch.
      const claimBranchAt = (sha: Sha) =>
        refs.set(projectId, `refs/heads/${identity.branch}`, sha, null).pipe(
          Effect.mapError(
            () =>
              new WorktreeNameTakenError({
                branch: identity.branch,
                message: `branch "${identity.branch}" already exists in this project — pick another worktree name`,
              }),
          ),
        );
      if (start.kind === "fork") {
        if (start.boundary.repositorySeed === null)
          return yield* gitFailure(
            repository.storePath,
            "fork",
            "The selected boundary has no retained captured Git objects.",
          );
        const existing = yield* refs.get(projectId, `refs/heads/${identity.branch}`);
        if (existing === null) yield* claimBranchAt(start.boundary.gitHead);
        else if (existing.sha !== start.boundary.gitHead)
          return yield* gitFailure(
            repository.storePath,
            "fork",
            "The reserved child branch changed. Recovery is required.",
          );
        return {
          name: identity.directory,
          branch: identity.branch,
          baseSha: start.boundary.reviewBase.sha,
          baseRef: start.boundary.reviewBase.ref,
          handoff: null,
        };
      }
      if (start.kind === "handoff") {
        const { admitted, ownerUserId } = start;
        const delta = yield* putPack(
          repository.storePath,
          captureKeys(identity.id, 0).pack(sha256Hex(admitted.deltaPack.pack)),
          admitted.deltaPack.pack,
          admitted.deltaPack.idx,
        );
        yield* claimBranchAt(admitted.head);
        const handoff: WorktreeHandoff = {
          machine: admitted.trailers.machine,
          localBranch: admitted.trailers.localBranch,
          cutAt: admitted.trailers.cutAt,
          head: HexSha.make(admitted.head),
          index: HexSha.make(admitted.index),
          checkpoint: HexSha.make(admitted.snapshot),
          mergeBase: HexSha.make(admitted.mergeBase),
          worktreeTree: HexSha.make(admitted.worktreeTree),
          indexTree: HexSha.make(admitted.indexTree),
          ownerUserId,
          deltaPack: delta.key,
          commitsAhead: admitted.commitsAhead,
          previous: start.previous,
        };
        return {
          name: identity.directory,
          branch: identity.branch,
          baseSha: admitted.mergeBase,
          baseRef: admitted.defaultBranch,
          handoff,
        };
      }
      if (start.kind === "local") {
        const name = `refs/heads/${repository.defaultBranch}`;
        const existing = yield* refs.get(projectId, name);
        const resolved =
          existing ??
          (yield* Effect.gen(function* () {
            const base = yield* storeWorktrees.resolveBase(repository.storePath, name, null);
            return yield* refs
              .set(projectId, name, base.baseSha, null)
              .pipe(Effect.catchTag("StoreRefConflictError", () => refs.get(projectId, name)));
          }));
        if (resolved === null)
          return yield* Effect.die(new Error("Local branch disappeared after creation"));
        return {
          name: identity.directory,
          branch: repository.defaultBranch,
          baseSha: resolved.sha,
          baseRef: repository.defaultBranch,
          handoff: null,
        };
      }
      // Native first-message launch names a base; standalone creation names targetBranch.
      // Both must read the named workspace's newest capture and retain its commit closure.
      const prepareBranch = (refName: string) =>
        Effect.gen(function* () {
          const retainedRefs = yield* refs.refsMap(projectId);
          const existingWorktrees = yield* worktrees.listForProject(projectId);
          const branchRef = `refs/heads/${refName}`;
          const source = existingWorktrees.find((row) => row.branch === refName);
          const saved =
            source === undefined
              ? null
              : yield* prepared(projectId, source.id, undefined, true).pipe(
                  Effect.mapError(() =>
                    gitFailure(
                      repository.storePath,
                      "worktree add",
                      "Mend could not read the selected branch's newest saved Git objects. Refresh and try again.",
                    ),
                  ),
                );
          const savedHead = saved?.manifest.sections.git.refs[branchRef];
          if (saved !== null && savedHead === undefined)
            return yield* gitFailure(
              repository.storePath,
              "worktree add",
              "The selected branch is absent from its worktree's newest saved capture. Refresh and try again.",
            );
          // Agent commits update the workspace capture, not the project's retained branch refs.
          // Resolve the named source from that capture even when the store still has an older tip.
          const selectedRefs =
            savedHead === undefined ? retainedRefs : { ...retainedRefs, [branchRef]: savedHead };
          const selectedHead =
            selectedRefs[branchRef] ?? selectedRefs[`refs/remotes/${refName}`] ?? refName;
          const present = yield* git(
            ["cat-file", "-e", `${selectedHead}^{commit}`],
            repository.storePath,
          ).pipe(Effect.result);
          if (present._tag === "Failure") {
            const retainedSource = existingWorktrees.find(
              (row) => retainedRefs[`refs/heads/${row.branch}`] === selectedHead,
            );
            const ready =
              saved ??
              (retainedSource === undefined
                ? null
                : yield* prepared(projectId, retainedSource.id, undefined, true).pipe(
                    Effect.mapError(() =>
                      gitFailure(
                        repository.storePath,
                        "worktree add",
                        "Mend could not read the selected branch's saved Git objects. Refresh and try again.",
                      ),
                    ),
                  ));
            if (ready !== null) {
              // Copy only the selected commit closure from the verified local cache. No workspace,
              // credentials or refs move, and capture zero can now pack this exact checkout.
              yield* git(
                [
                  "fetch",
                  "--no-tags",
                  "--no-recurse-submodules",
                  "--no-write-fetch-head",
                  ready.cache.path,
                  selectedHead,
                ],
                repository.storePath,
              );
            }
          }
          return { selectedRefs, existingWorktrees, savedHead };
        });
      if (start.targetBranch !== undefined) {
        const targetBranch = start.targetBranch;
        if (start.base !== null)
          return yield* gitFailure(
            repository.storePath,
            "worktree add",
            "Choose either base or targetBranch, not both.",
          );
        const { selectedRefs, existingWorktrees } = yield* prepareBranch(targetBranch.refName);
        const target = yield* resolveWorktreeBranchTarget(
          repository.storePath,
          start.targetBranch,
          selectedRefs,
        );
        if (existingWorktrees.some((row) => row.branch === target.branch))
          return yield* new WorktreeNameTakenError({
            branch: target.branch,
            message: `Branch "${target.branch}" is already checked out in a worktree.`,
          });
        const current = yield* refs.get(projectId, `refs/heads/${target.branch}`);
        if (target.create || current === null)
          yield* refs.set(projectId, `refs/heads/${target.branch}`, target.sha, null).pipe(
            Effect.mapError(
              () =>
                new WorktreeNameTakenError({
                  branch: target.branch,
                  message: `Branch "${target.branch}" changed while creating the worktree. Try again.`,
                }),
            ),
          );
        return {
          name: identity.directory,
          branch: target.branch,
          baseSha: target.sha,
          baseRef: start.targetBranch.refName,
          handoff: null,
        };
      }
      const selectedBase = start.base;
      const saved = selectedBase === null ? null : yield* prepareBranch(selectedBase);
      const resolved = yield* storeWorktrees.resolveBase(
        repository.storePath,
        saved?.savedHead ?? selectedBase,
        remoteEnv,
      );
      yield* claimBranchAt(resolved.baseSha);
      return {
        name: identity.directory,
        branch: identity.branch,
        baseSha: resolved.baseSha,
        baseRef:
          saved?.savedHead === undefined ? resolved.baseRef : (selectedBase ?? resolved.baseRef),
        handoff: null,
      };
    });

  return { createWorktree };
};
