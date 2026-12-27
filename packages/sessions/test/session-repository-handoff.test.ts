import * as fs from "node:fs";
import * as path from "node:path";

import { CaptureChainsRepo, StoreRefsRepo, WorktreesRepo } from "@mend/db";
import { repositoryOf } from "@mend/db/testing";
import {
  BlobStore,
  decodeManifest,
  INDEX_TREE_REF,
  skippedFreshen,
  WORKTREE_TREE_REF,
  type StoreServices,
} from "@mend/store";
import { testStore } from "@mend/store/test-store";
import { buildHandoffBundle, sh } from "@mend/store/testing";
import { Effect, Exit, Layer, Result, Scope } from "effect";
import type * as Context from "effect/Context";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CaptureChannel } from "../src/capture-channel.ts";
import { CaptureGitVerifier } from "../src/capture-verify.ts";
import { SessionRepositoryCapturedLayer } from "../src/session-repository-captured.ts";
import { SessionRepository, type WorktreeStart } from "../src/session-repository.ts";
import { WorktreeReads } from "../src/worktree-reads.ts";
import { makeCaptureWorld, newWorktreeId } from "./capture-world.ts";

const noFreshen = {
  freshen: Effect.succeed(skippedFreshen("no credential in this test")),
  fileBytes: 0,
};

describe("SessionRepositoryCapturedLayer with a handoff", () => {
  const world = makeCaptureWorld();
  const layer = Layer.mergeAll(
    SessionRepositoryCapturedLayer.pipe(Layer.provide(world.layer)),
    WorktreeReads.layerCaptured.pipe(Layer.provide(world.layer)),
    CaptureGitVerifier.layer.pipe(Layer.provide(world.layer)),
    world.layer,
  );
  type Services =
    | SessionRepository
    | WorktreeReads
    | CaptureGitVerifier
    | CaptureChainsRepo
    | StoreRefsRepo
    | WorktreesRepo
    | BlobStore
    | StoreServices
    | CaptureChannel;
  const scope = Scope.makeUnsafe();
  let context: Context.Context<Services>;
  const run = <A, E>(effect: Effect.Effect<A, E, Services>) =>
    Effect.runPromise(effect.pipe(Effect.provide(context)));
  beforeAll(async () => {
    context = await Effect.runPromise(
      Layer.build(layer).pipe(Effect.provideService(Scope.Scope, scope)),
    );
  });
  afterAll(async () => {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    fs.rmSync(world.scratch, { recursive: true, force: true });
  });

  const makeCheckout = (name: string) => {
    const checkout = path.join(world.scratch, name);
    sh(world.scratch, ["clone", "-q", world.work, checkout]);
    sh(checkout, ["checkout", "-q", "-b", "fix/login"]);
    fs.writeFileSync(path.join(checkout, "login.ts"), "export const login = () => true;\n");
    sh(checkout, ["add", "-A"]);
    sh(checkout, ["commit", "-q", "-m", "login"]);
    fs.writeFileSync(path.join(checkout, "staged.ts"), "staged\n");
    sh(checkout, ["add", "staged.ts"]);
    fs.appendFileSync(path.join(checkout, "a.txt"), "three\n");
    fs.writeFileSync(path.join(checkout, "notes.txt"), "untracked\n");
    return checkout;
  };

  it("lays capture 0 down from the snapshot: branch at H, ordinal 0 at M, review equal to the checkout's diff", async () => {
    const checkout = makeCheckout("checkout-one");
    const bundle = buildHandoffBundle(checkout, { machine: "dana-mbp" });
    const worktreeId = newWorktreeId();
    const branch = "mend/fix-login";
    const seen = await run(
      Effect.gen(function* () {
        const store = yield* testStore;
        const repo = yield* SessionRepository;
        const rows = yield* WorktreesRepo;
        const refs = yield* StoreRefsRepo;
        const captures = yield* CaptureChainsRepo;
        const blobs = yield* BlobStore;
        const admitted = yield* store.admitHandoff(
          world.storePath,
          "main",
          bundle.bytes,
          noFreshen,
        );
        const created = yield* repo.createWorktree(
          repositoryOf(world.project),
          { id: worktreeId, directory: worktreeId, branch },
          { kind: "handoff", admitted, ownerUserId: "user-dana", previous: "fix-login" },
          null,
        );
        const row = yield* rows.create({
          id: worktreeId,
          projectId: world.project.id,
          name: "fix-login",
          directory: worktreeId,
          branch: created.branch,
          baseSha: created.baseSha,
          baseRef: created.baseRef,
          handoff: created.handoff,
        });
        yield* repo.attachWorktree!(world.project.id, worktreeId);
        const chain = yield* captures.headOf(worktreeId);
        const manifestKey = chain?.head?.manifestKey ?? "";
        const manifest = yield* decodeManifest(manifestKey, yield* blobs.get(manifestKey));
        const branchRef = yield* refs.get(repositoryOf(world.project).id, `refs/heads/${branch}`);
        const baseRef = yield* refs.get(
          repositoryOf(world.project).id,
          `refs/mend/base/${worktreeId}`,
        );
        const verified = yield* (yield* CaptureGitVerifier).verify(worktreeId, manifest);
        const changed = yield* (yield* WorktreeReads).changedFiles(
          world.project.id,
          worktreeId,
          created.baseSha,
        );
        const ordinal0 = yield* repo.checkpoint({
          projectId: world.project.id,
          scope: worktreeId,
          worktreeName: worktreeId,
          index: 0,
          parent: null,
        });
        const ordinal1 = yield* repo.checkpoint({
          projectId: world.project.id,
          scope: worktreeId,
          worktreeName: worktreeId,
          index: 1,
          parent: ordinal0.sha,
        });
        const checkpointRef0 = yield* refs.get(
          repositoryOf(world.project).id,
          `refs/mend/checkpoints/${worktreeId}/0`,
        );
        const reviewed = yield* (yield* WorktreeReads).diffRange(
          world.project.id,
          worktreeId,
          ordinal0.sha,
          ordinal1.sha,
        );
        return {
          created,
          row,
          manifest,
          branchRef,
          baseRef,
          verified,
          changed,
          ordinal0,
          ordinal1,
          checkpointRef0,
          reviewed,
        };
      }),
    );
    expect(seen.created).toMatchObject({
      branch,
      baseSha: bundle.mergeBase,
      baseRef: "main",
      handoff: {
        machine: "dana-mbp",
        localBranch: "fix/login",
        head: bundle.head,
        index: bundle.index,
        checkpoint: bundle.checkpoint,
        mergeBase: bundle.mergeBase,
        worktreeTree: bundle.worktreeTree,
        indexTree: bundle.indexTree,
        ownerUserId: "user-dana",
        commitsAhead: Number(
          sh(checkout, ["rev-list", "--count", `${bundle.mergeBase}..${bundle.head}`]),
        ),
        previous: "fix-login",
      },
    });
    expect(bundle.mergeBase).toBe(world.baseSha);
    expect(seen.row.handoff?.deltaPack).toMatch(
      new RegExp(`^captures/${worktreeId}/0/packs/[0-9a-f]{64}$`),
    );
    expect(seen.branchRef?.sha).toBe(bundle.head);
    expect(seen.baseRef?.sha).toBe(bundle.mergeBase);
    expect(seen.manifest.sections.git.refs).toEqual({
      [`refs/heads/${branch}`]: bundle.head,
      [WORKTREE_TREE_REF]: bundle.worktreeTree,
      [INDEX_TREE_REF]: bundle.indexTree,
    });
    expect(seen.manifest.sections.git.packs).toHaveLength(2);
    expect(seen.manifest.sections.git.packs[1]).toBe(seen.row.handoff?.deltaPack);
    expect(seen.manifest.sections.git.fsck).toBe("verified");
    expect(seen.manifest.checkpoint).toEqual({
      ordinal: 0,
      sha: bundle.mergeBase,
      ref: `refs/mend/checkpoints/${worktreeId}/0`,
    });
    expect(seen.checkpointRef0?.sha).toBe(bundle.mergeBase);
    expect(seen.ordinal0.sha).toBe(bundle.mergeBase);
    expect(seen.ordinal1.sha).toBe(bundle.checkpoint);
    expect(seen.verified).toMatchObject({ outcome: "verified" });
    const expected = sh(checkout, ["diff", "--name-only", bundle.mergeBase, bundle.checkpoint])
      .split("\n")
      .toSorted();
    expect(seen.changed.value.map((file) => file.path).toSorted()).toEqual(expected);
    const reviewedPaths = [...seen.reviewed.value.matchAll(/^\+\+\+ b\/(.+)$/gm)]
      .map((match) => match[1] ?? "")
      .toSorted();
    expect(reviewedPaths).toEqual(expected);
    expect(expected).toEqual(["a.txt", "login.ts", "notes.txt", "staged.ts"]);
  });

  it("lists each handoff's branch before and after the other checkout's commits are cached", async () => {
    await run(
      Effect.gen(function* () {
        const store = yield* testStore;
        const repo = yield* SessionRepository;
        const rows = yield* WorktreesRepo;
        const reads = yield* WorktreeReads;
        const projectId = world.project.id;
        const handoff = Effect.fnUntraced(function* (name: string) {
          const checkout = makeCheckout(name);
          sh(checkout, ["branch", "-m", name]);
          sh(checkout, ["commit", "-qm", name]);
          const bundle = buildHandoffBundle(checkout);
          const admitted = yield* store.admitHandoff(
            world.storePath,
            "main",
            bundle.bytes,
            noFreshen,
          );
          const id = newWorktreeId();
          const branch = `mend/${name}`;
          const created = yield* repo.createWorktree(
            repositoryOf(world.project),
            { id, directory: id, branch },
            { kind: "handoff", admitted, ownerUserId: "user-dana", previous: null },
            null,
          );
          yield* rows.create({ ...created, id, name, projectId, directory: id });
          yield* repo.attachWorktree!(projectId, id);
          return { id, branch, head: bundle.head };
        });
        const left = yield* handoff("left");
        const right = yield* handoff("right");
        expect(left.head).not.toBe(right.head);
        for (const { id, branch, head } of [left, right, left]) {
          const listed = yield* reads.listBranches(projectId, id);
          expect(listed.value).toEqual([expect.objectContaining({ name: branch, sha: head })]);
        }
      }),
    );
  });

  it("refuses a name whose branch ref exists, even for the same admitted handoff: a retry takes the next name", async () => {
    const checkout = makeCheckout("checkout-two");
    const bundle = buildHandoffBundle(checkout, { cutAt: "2026-10-18T08:00:00.000Z" });
    const worktreeId = newWorktreeId();
    const branch = `mend/${worktreeId}`;
    const outcome = await run(
      Effect.gen(function* () {
        const store = yield* testStore;
        const repo = yield* SessionRepository;
        const admitted = yield* store.admitHandoff(
          world.storePath,
          "main",
          bundle.bytes,
          noFreshen,
        );
        const identity = { id: worktreeId, directory: worktreeId, branch };
        const start: WorktreeStart = {
          kind: "handoff",
          admitted,
          ownerUserId: "user-dana",
          previous: null,
        };
        yield* repo.createWorktree(repositoryOf(world.project), identity, start, null);
        return yield* repo
          .createWorktree(repositoryOf(world.project), identity, start, null)
          .pipe(Effect.result);
      }),
    );
    if (Result.isFailure(outcome) && outcome.failure._tag === "WorktreeNameTakenError") {
      expect(outcome.failure.branch).toBe(branch);
    } else {
      expect.unreachable("the taken name was not refused as taken");
    }
  });
});
