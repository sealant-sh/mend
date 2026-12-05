import * as crypto from "node:crypto";

import { Sha } from "@mend/domain";
import { type TurnBoundary, type Worktree } from "@mend/domain/workbench";
import {
  type CaptureManifest,
  captureKeys,
  encodeDirObject,
  GitError,
  sha256Hex,
} from "@mend/store";
import { Duration } from "effect";


/**
 * The capture-store adapter of the session authority (ADR-0002 "SessionRepositoryCapturedLive"):
 * the same port as `session-repository.ts`, served without a directory. Identities resolve to
 * chain heads in Postgres and objects in the bucket; git runs on the runner's cache when Mend
 * itself has to compute something.
 *
 * - `createWorktree` resolves the base and writes the branch ref; `attachWorktree` (called once
 *   the worktree row exists) packs the base, uploads it under the project prefix and registers
 *   capture 0 — an empty workspace class over the base's git section — under a Mend-held epoch
 *   that is released at once, so the executor's first `plan.get` claims epoch + 1. A worktree
 *   that still has a DIRECTORY in the store (adopted before captures, ADR-0002 amended
 *   2026-09-13) is backfilled instead of rebased: capture 0's tree is a final co-located
 *   checkpoint of the directory's current files, so uncommitted work rides into the bucket.
 * - `checkpoint` takes the newest `checkpoint` capture when the executor already posted one for
 *   this ordinal; otherwise — unless the engine flushed the lease holder first (`flushed`,
 *   `workspace.capture.flush()` since SDK 0.31.0) — it waits briefly for one to land, and then
 *   derives the snapshot on the runner from the head capture's worktree tree: the same commit
 *   the co-located store would have made, packed under `projects/<project>/packs/`, its ref in
 *   `store_refs`. The checkpoint row then names the capture it was observed from.
 * - `worktreeMount` answers undefined: nothing is co-located.
 */

/**
 * How long a Mend-requested checkpoint waits for the executor's own `checkpoint` capture: one
 * quiet window of sealantd's cadence (2 s quiet / 10 s maximum while dirty, ADR-0015).
 */
export const CHECKPOINT_WAIT = Duration.seconds(2);

/** How long capture 0 waits for another caller registering it: one Mend claim's lease. */
export const CAPTURE_ZERO_WAIT = Duration.seconds(30);
export const CAPTURE_ZERO_LOOK = Duration.millis(100);

export const checkpointRef = (worktreeId: string, index: number) =>
  `refs/mend/checkpoints/${worktreeId}/${index}`;

export const observedHead = (manifest: CaptureManifest): Sha | undefined => {
  const section = manifest.sections.git;
  if (section === undefined) return undefined;
  const head = section.refs[section.head] ?? section.head;
  return /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(head) ? Sha.make(head) : undefined;
};

export const gitFailure = (cwd: string, what: string, detail: string) =>
  new GitError({ args: ["capture", what], cwd, exitCode: null, stderr: detail });

export interface CaptureZeroSource {
  readonly head: Sha;
  /** Checkpoint ordinal 0, where Review anchors: a handoff's M, never its snapshot W. */
  readonly baseCheckpoint: Sha;
  readonly trees: { readonly worktreeTree: Sha; readonly indexTree: Sha } | null;
  readonly basePackTip: Sha;
  readonly extraPacks: ReadonlyArray<string>;
}

export const captureZeroSource = (
  worktree: Worktree,
  legacy: { readonly headSha: Sha; readonly checkpointSha: Sha } | null,
  fork: TurnBoundary | null = null,
): CaptureZeroSource => {
  if (fork !== null && fork.repositorySeed !== null)
    return {
      head: fork.gitHead,
      baseCheckpoint: fork.checkpointSha,
      trees: {
        worktreeTree: fork.repositorySeed.worktreeTree,
        indexTree: fork.repositorySeed.indexTree,
      },
      basePackTip: fork.reviewBase.sha,
      extraPacks: fork.repositorySeed.packs,
    };
  if (worktree.handoff !== null) {
    const handoff = worktree.handoff;
    return {
      head: Sha.make(handoff.head),
      baseCheckpoint: Sha.make(handoff.mergeBase),
      trees: {
        worktreeTree: Sha.make(handoff.worktreeTree),
        indexTree: Sha.make(handoff.indexTree),
      },
      basePackTip: Sha.make(handoff.mergeBase),
      extraPacks: [handoff.deltaPack],
    };
  }
  const head = legacy?.headSha ?? worktree.baseSha;
  const baseCheckpoint = legacy?.checkpointSha ?? worktree.baseSha;
  return { head, baseCheckpoint, trees: null, basePackTip: baseCheckpoint, extraPacks: [] };
};

/** Seed the virtual harness root so sealantd materializes and watches it before startup. */
export const initialWorkspaceTree = (worktreeId: string, epoch: number) => {
  const keys = captureKeys(worktreeId, epoch);
  const harnessRoot = encodeDirObject([]);
  const harnessRootKey = keys.tree(sha256Hex(harnessRoot));
  const workspaceRoot = encodeDirObject([
    {
      name: "harness",
      kind: "dir",
      mode: 0o755,
      size: 0,
      mtime: 0,
      child: harnessRootKey,
    },
  ]);
  const workspaceRootKey = keys.tree(sha256Hex(workspaceRoot));
  return {
    root: workspaceRootKey,
    objects: new Map([
      [harnessRootKey, harnessRoot],
      [workspaceRootKey, workspaceRoot],
    ]),
  };
};

/** A stable executor id for Mend's own short-lived claims (capture 0, retention). */
export const mendExecutorId = () => `mend:${crypto.randomUUID()}`;
