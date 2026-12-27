import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { CaptureChainsRepo, WorktreesRepo } from "@mend/db";
import { repositoryOf } from "@mend/db/testing";
import {
  BlobStore,
  captureKeys,
  decodeManifest,
  packIdxKeyOf,
  sha256Hex,
  skippedFreshen,
  WORKTREE_TREE_REF,
  type StoreServices,
} from "@mend/store";
import { testStore } from "@mend/store/test-store";
import { buildHandoffBundle, buildManifest, uploadObjects } from "@mend/store/testing";
import { Effect, Exit, Layer, Scope, Stream } from "effect";
import type * as Context from "effect/Context";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { SessionRepositoryCapturedLayer } from "../src/session-repository-captured.ts";
import { SessionRepository } from "../src/session-repository.ts";
import { WorktreeReads } from "../src/worktree-reads.ts";
import { makeCaptureWorld, newWorktreeId, sh, worktreeRowFor } from "./capture-world.ts";

const noFreshen = {
  freshen: Effect.succeed(skippedFreshen("no credential in this test")),
  fileBytes: 0,
};
const OPTIONS = { limit: 20_000, maxBytes: 8 * 1024 * 1024, deadlineMs: 20_000 };

/** The checkout's files as they stand, as a tree, and a pack of what it needs above `base`. */
const packFiles = (
  checkout: string,
  parent: string,
  base: string,
  worktreeId: string,
  epoch: number,
) => {
  const env = { ...process.env, GIT_INDEX_FILE: path.join(checkout, ".git", "capture-index") };
  const git = (args: ReadonlyArray<string>, input?: string) =>
    execFileSync("git", args, { cwd: checkout, env, encoding: "utf8", input }).trim();
  git(["add", "-A"]);
  const tree = git(["write-tree"]);
  const commit = git([
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@localhost",
    "commit-tree",
    tree,
    "-p",
    parent,
    "-m",
    "capture",
  ]);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "mend-changed-files-pack-"));
  const name = git(["pack-objects", "--revs", path.join(out, "p")], `${commit}\n^${base}\n`);
  const pack = new Uint8Array(fs.readFileSync(path.join(out, `p-${name}.pack`)));
  const idx = new Uint8Array(fs.readFileSync(path.join(out, `p-${name}.idx`)));
  fs.rmSync(out, { recursive: true, force: true });
  const key = captureKeys(worktreeId, epoch).pack(sha256Hex(pack));
  return {
    tree,
    key,
    objects: new Map<string, Uint8Array>([
      [key, pack],
      [packIdxKeyOf(key), idx],
    ]),
  };
};

/** `GET /worktrees/:id/changed-files` behind its route: a handed-off worktree, then one capture. */
describe("WorktreeReads.filesChangedSince over a captured worktree", () => {
  const world = makeCaptureWorld();
  const layer = Layer.mergeAll(
    SessionRepositoryCapturedLayer.pipe(Layer.provide(world.layer)),
    WorktreeReads.layerCaptured.pipe(Layer.provide(world.layer)),
    world.layer,
  );
  type Services =
    | SessionRepository
    | WorktreeReads
    | CaptureChainsRepo
    | WorktreesRepo
    | BlobStore
    | StoreServices;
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

  /** A checkout with a commit, a staged file, an unstaged edit and an untracked file. */
  const makeCheckout = () => {
    const checkout = path.join(world.scratch, "checkout");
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

  it("lists from the handoff's files with `start` and from the base commit with `base`; each blob is what raw serves at that capture", async () => {
    const checkout = makeCheckout();
    const bundle = buildHandoffBundle(checkout, { machine: "dana-mbp" });
    const worktreeId = newWorktreeId();
    const seen = await run(
      Effect.gen(function* () {
        const store = yield* testStore;
        const repo = yield* SessionRepository;
        const chains = yield* CaptureChainsRepo;
        const blobs = yield* BlobStore;
        const reads = yield* WorktreeReads;
        const admitted = yield* store.admitHandoff(
          world.storePath,
          "main",
          bundle.bytes,
          noFreshen,
        );
        const created = yield* repo.createWorktree(
          repositoryOf(world.project),
          { id: worktreeId, directory: worktreeId, branch: "mend/fix-login" },
          { kind: "handoff", admitted, ownerUserId: "user-dana", previous: null },
          null,
        );
        yield* (yield* WorktreesRepo).create({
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
        const listAt = (from: "start" | "base") =>
          reads.filesChangedSince(
            world.project.id,
            worktreeId,
            from === "start" ? { kind: "start" } : { kind: "commit", commit: created.baseSha },
            OPTIONS,
          );
        // At capture 0 the worktree holds exactly what it started from.
        const atStart = yield* listAt("start");

        // The session edits a handed-off file, adds one, and removes the untracked one.
        fs.writeFileSync(path.join(checkout, "login.ts"), "export const login = () => false;\n");
        fs.writeFileSync(path.join(checkout, "new.txt"), "fresh\n");
        fs.rmSync(path.join(checkout, "notes.txt"));
        const zero = (yield* chains.headOf(worktreeId))?.head;
        if (zero === undefined || zero === null) return yield* Effect.die("no capture 0");
        const zeroManifest = yield* decodeManifest(
          zero.manifestKey,
          yield* blobs.get(zero.manifestKey),
        );
        const { epoch } = yield* chains.claim(worktreeId, "executor-1");
        const edited = packFiles(checkout, bundle.head, created.baseSha, worktreeId, epoch);
        const built = buildManifest({
          worktreeId,
          n: 1,
          parent: zero.id,
          epoch,
          seq: 10,
          kind: "auto",
          git: {
            ...zeroManifest.sections.git,
            packs: [...zeroManifest.sections.git.packs, edited.key],
            refs: { ...zeroManifest.sections.git.refs, [WORKTREE_TREE_REF]: edited.tree },
          },
        });
        yield* uploadObjects(new Map([...edited.objects, [built.key, built.bytes]]));
        yield* chains.register({
          worktreeId,
          id: built.id,
          n: 1,
          parent: zero.id,
          epoch,
          seq: 10n,
          kind: "auto",
          manifestKey: built.key,
          sections: built.manifest.sections,
          gitFsck: "verified",
        });
        const sinceStart = yield* listAt("start");
        const sinceBase = yield* listAt("base");
        const fresh = yield* Effect.scoped(
          Effect.gen(function* () {
            const file = yield* reads.openRawFile(world.project.id, worktreeId, {
              path: "new.txt",
              within: "",
              view: { kind: "capture", captureId: sinceStart.stamp.captureId ?? "" },
            });
            return Buffer.concat(yield* Stream.runCollect(file.read(0, file.size)));
          }),
        );
        return { atStart, sinceStart, sinceBase, captureId: built.id, fresh };
      }),
    );
    const blob = (content: string) => sh(checkout, ["hash-object", "--stdin"], content);

    expect(seen.atStart.value).toEqual({ files: [], skipped: [], truncated: false });
    expect(seen.atStart.stamp.captureN).toBe(0);

    expect(seen.sinceStart.stamp.captureId).toBe(seen.captureId);
    expect(seen.sinceStart.value.truncated).toBe(false);
    expect(seen.sinceStart.value.files).toEqual([
      {
        path: "login.ts",
        status: "modified",
        mode: "100644",
        size: 34,
        blob: blob("export const login = () => false;\n"),
        previousBlob: blob("export const login = () => true;\n"),
        linkTarget: null,
      },
      {
        path: "new.txt",
        status: "added",
        mode: "100644",
        size: 6,
        blob: blob("fresh\n"),
        previousBlob: null,
        linkTarget: null,
      },
      {
        path: "notes.txt",
        status: "deleted",
        mode: null,
        size: null,
        blob: null,
        previousBlob: blob("untracked\n"),
        linkTarget: null,
      },
    ]);
    // From the base, the handoff's own work is listed too; the untracked file it carried and the
    // session removed is in neither tree.
    expect(seen.sinceBase.value.files.map(({ path: file, status }) => `${status} ${file}`)).toEqual(
      ["modified a.txt", "added login.ts", "added new.txt", "added staged.ts"],
    );
    // The bytes a raw read pinned to the listing's capture serves are the blob it named.
    const listed = seen.sinceStart.value.files.find((file) => file.path === "new.txt");
    expect(sh(checkout, ["hash-object", "--stdin"], seen.fresh.toString("utf8"))).toBe(
      listed?.blob,
    );
  });

  it("answers a worktree with no capture yet with the not-captured error, not an empty list", async () => {
    const worktreeId = newWorktreeId();
    world.worktrees.set(worktreeId, worktreeRowFor(world, worktreeId, `mend/wt/${worktreeId}`));
    const failure = await run(
      Effect.flip(
        Effect.flatMap(WorktreeReads, (reads) =>
          reads.filesChangedSince(world.project.id, worktreeId, { kind: "start" }, OPTIONS),
        ),
      ),
    );
    expect(failure).toMatchObject({ _tag: "WorktreeNotCapturedError" });
  });
});
