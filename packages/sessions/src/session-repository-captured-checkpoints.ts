import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { Sha, WorktreeId } from "@mend/domain";
import { git, packIdxKeyOf, sha256Hex } from "@mend/store";
import { Effect } from "effect";

import { SessionRepository } from "./session-repository.ts";
import { derivedPackPrefix } from "./worktree-reads.ts";
import {
  CHECKPOINT_WAIT,
  checkpointRef,
  gitFailure,
  observedHead,
} from "./session-repository-captured-words.ts";
import type { CapturedRepositoryContext } from "./session-repository-captured-context.ts";
import type { makeCapturedPacks } from "./session-repository-captured-packs.ts";

/** A captured worktree's checkpoints: taken from its newest capture, packed, and kept as history. */
export const makeCapturedCheckpoints = (ctx: CapturedRepositoryContext, prior: ReturnType<typeof makeCapturedPacks>) => {
  const { projects, worktrees, blobs, captureRetention, captureChains, refs, runner, channel } = ctx;
  const { prepared, blobFailure, putPack, headManifest } = prior;
  const checkpoint: SessionRepository["Service"]["checkpoint"] = (input) =>
    Effect.gen(function* () {
      const project = yield* projects.byId(input.projectId);
      const worktreeId = WorktreeId.make(input.scope);
      const chain = yield* captureChains.headOf(worktreeId);
      if (chain?.head === null || chain?.head === undefined) {
        return yield* gitFailure(project.storePath, "checkpoint", "no capture registered yet");
      }
      // 1. The executor already posted a checkpoint capture for this ordinal.
      const fromHead = yield* headManifest(chain.head);
      if (fromHead.checkpoint !== undefined && fromHead.checkpoint.ordinal === input.index) {
        return {
          ref: fromHead.checkpoint.ref,
          sha: Sha.make(fromHead.checkpoint.sha),
          captureId: chain.head.id,
          gitHead: observedHead(fromHead),
        };
      }
      // 2. Wait briefly for one to land (the turn boundary the executor snaps at) — only
      //    while an executor holds the worktree and the engine could not flush it first; a
      //    flushed head is already the disk as of now, and a dead lease has nobody to wait for.
      const lease = yield* captureChains.leaseOf(worktreeId);
      const landed =
        lease !== null && lease.live && input.flushed !== true
          ? yield* channel.awaitRegister(
              worktreeId,
              (row) => row.kind === "checkpoint" && row.n > (chain.head?.n ?? -1),
              CHECKPOINT_WAIT,
            )
          : null;
      if (landed !== null) {
        const manifest = yield* headManifest(landed);
        if (manifest.checkpoint !== undefined && manifest.checkpoint.ordinal === input.index) {
          return {
            ref: manifest.checkpoint.ref,
            sha: Sha.make(manifest.checkpoint.sha),
            captureId: landed.id,
            gitHead: observedHead(manifest),
          };
        }
      }
      // 3. Capture 0 alone on the chain: no executor has captured anything, so the worktree
      //    is byte for byte capture 0 and the checkpoint is its commit, observed at capture 0.
      //    Session create lands here (the worktree-start checkpoint is ordinal 0, the
      //    session-start one ordinal 1, and no executor has booted) — the derive path below
      //    would otherwise run a runner over an empty workspace class and fail.
      if (chain.head.n === 0 && fromHead.checkpoint !== undefined) {
        const ref = checkpointRef(worktreeId, input.index);
        const base = Sha.make(fromHead.checkpoint.sha);
        const sha =
          input.index === 0
            ? base
            : yield* worktrees.byId(worktreeId).pipe(
                Effect.map((row) =>
                  row.handoff === null ? base : Sha.make(row.handoff.checkpoint),
                ),
                Effect.orDie,
              );
        const existing = yield* refs.get(input.projectId, ref);
        yield* refs
          .set(input.projectId, ref, sha, existing?.version ?? null)
          .pipe(
            Effect.mapError(() =>
              gitFailure(
                project.storePath,
                "checkpoint",
                `${ref} moved underneath the checkpoint`,
              ),
            ),
          );
        yield* Effect.logInfo(
          "capture mode: checkpoint observed at capture 0 · no executor capture yet",
        ).pipe(Effect.annotateLogs({ worktreeId, ordinal: input.index, sha }));
        return { ref, sha, captureId: chain.head.id, gitHead: observedHead(fromHead) };
      }
      // 4. Derive on the runner from the head capture's worktree tree — observed, never live.
      const ready = yield* prepared(input.projectId, worktreeId).pipe(
        Effect.catchTag("WorktreeNotCapturedError", (error) =>
          Effect.fail(gitFailure(project.storePath, "checkpoint", error.message)),
        ),
      );
      const derived = yield* runner
        .commitTree(ready.cache, {
          tree: ready.worktreeTree,
          parent: input.parent,
          message: `mend checkpoint ${input.index} · observed at capture ${ready.head.n}`,
        })
        .pipe(
          Effect.catchTag("RunnerCacheError", (error) =>
            Effect.fail(gitFailure(project.storePath, "checkpoint", String(error.cause))),
          ),
        );
      const key = `${derivedPackPrefix(input.projectId)}${derived.packSha256}`;
      yield* blobs
        .put(key, derived.pack, { ifAbsent: true })
        .pipe(Effect.catch(blobFailure(project.storePath, "put")));
      yield* blobs
        .put(packIdxKeyOf(key), derived.idx, { ifAbsent: true })
        .pipe(Effect.catch(blobFailure(project.storePath, "put")));
      yield* captureRetention.recordPacks([
        {
          key,
          class: "git",
          bytes: derived.pack.byteLength,
          worktreeId: worktreeId,
          epoch: null,
          platform: null,
        },
      ]);
      const ref = checkpointRef(worktreeId, input.index);
      const existing = yield* refs.get(input.projectId, ref);
      yield* refs
        .set(input.projectId, ref, derived.sha, existing?.version ?? null)
        .pipe(
          Effect.mapError(() =>
            gitFailure(project.storePath, "checkpoint", `${ref} moved underneath the checkpoint`),
          ),
        );
      return {
        ref,
        sha: derived.sha,
        captureId: ready.head.id,
        gitHead: observedHead(ready.manifest),
      };
    });

  const retainHistory: SessionRepository["Service"]["retainHistory"] = (input) =>
    Effect.gen(function* () {
      if (input.captureId === null)
        return yield* gitFailure(
          "",
          "retain-history",
          "The boundary has no captured Git evidence.",
        );
      const ready = yield* prepared(input.projectId, input.worktreeId, {
        captureId: input.captureId,
      }).pipe(Effect.mapError((error) => gitFailure("", "retain-history", error.message)));
      yield* git(
        ["merge-base", "--is-ancestor", input.reviewBase.sha, input.gitHead],
        ready.cache.path,
      );
      const worktreeTree = yield* runner.treeOf(ready.cache, input.checkpointSha);
      const indexTree = yield* runner.treeOf(ready.cache, input.gitHead);
      const objectFormat = (yield* git(
        ["rev-parse", "--show-object-format"],
        ready.cache.path,
      )).trim();
      if (objectFormat !== "sha1" && objectFormat !== "sha256")
        return yield* gitFailure("", "retain-history", "Unsupported Git object format.");
      const staging = path.join(
        ready.cache.path,
        "objects",
        `history-pack-${crypto.randomUUID()}`,
      );
      fs.mkdirSync(staging, { recursive: true });
      const retained = yield* Effect.gen(function* () {
        const name = yield* git(
          ["pack-objects", "-q", "--revs", path.join(staging, "p")],
          ready.cache.path,
          undefined,
          undefined,
          `${input.checkpointSha}\n${input.gitHead}\n${input.reviewBase.sha}\n`,
        );
        const pack = new Uint8Array(fs.readFileSync(path.join(staging, `p-${name}.pack`)));
        const idx = new Uint8Array(fs.readFileSync(path.join(staging, `p-${name}.idx`)));
        return yield* putPack(
          ready.cache.path,
          `${derivedPackPrefix(input.projectId)}${sha256Hex(pack)}`,
          pack,
          idx,
        );
      }).pipe(
        Effect.ensuring(Effect.sync(() => fs.rmSync(staging, { recursive: true, force: true }))),
      );
      yield* refs
        .set(
          input.projectId,
          `refs/mend/history/${input.id}/checkpoint`,
          input.checkpointSha,
          null,
        )
        .pipe(Effect.orDie);
      yield* refs
        .set(input.projectId, `refs/mend/history/${input.id}/head`, input.gitHead, null)
        .pipe(Effect.orDie);
      return { packs: [retained.key], objectFormat, worktreeTree, indexTree };
    });

  const packCheckpoint: NonNullable<SessionRepository["Service"]["packCheckpoint"]> = (input) =>
    Effect.gen(function* () {
      const ready = yield* prepared(
        input.projectId,
        input.worktreeId,
        input.captureId === null ? undefined : { captureId: input.captureId },
      ).pipe(Effect.mapError((error) => gitFailure("", "pack-checkpoint", error.message)));
      // The base is in every workspace of the worktree; without it here, pack everything.
      const haveHere = yield* git(
        ["cat-file", "-e", `${input.have}^{commit}`],
        ready.cache.path,
      ).pipe(
        Effect.as(true),
        Effect.catch(() => Effect.succeed(false)),
      );
      const objects = yield* git(
        ["rev-list", "--objects", input.sha, ...(haveHere ? ["--not", input.have] : [])],
        ready.cache.path,
      );
      const staging = path.join(
        ready.cache.path,
        "objects",
        `restore-pack-${crypto.randomUUID()}`,
      );
      fs.mkdirSync(staging, { recursive: true });
      return yield* Effect.gen(function* () {
        const name = yield* git(
          ["pack-objects", "-q", path.join(staging, "p")],
          ready.cache.path,
          undefined,
          undefined,
          `${objects}\n`,
        );
        return new Uint8Array(fs.readFileSync(path.join(staging, `p-${name}.pack`)));
      }).pipe(
        Effect.ensuring(Effect.sync(() => fs.rmSync(staging, { recursive: true, force: true }))),
      );
    });

  return { checkpoint, retainHistory, packCheckpoint };
};
