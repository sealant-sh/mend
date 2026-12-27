import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { CaptureChainsRepo, StoreRefsRepo } from "@mend/db";
import { repositoryOf } from "@mend/db/testing";
import {
  AgentTurnId,
  CheckpointId,
  OrganizationId,
  SealantRunId,
  SessionId,
  Sha,
} from "@mend/domain";
import {
  HistoryOperationId,
  NativeSeedId,
  TurnBoundaryId,
  type ForkOperation,
  type TurnBoundary,
} from "@mend/domain/workbench";
import {
  BlobStore,
  WORKTREE_TREE_REF,
  captureIdOf,
  captureKeys,
  decodeManifest,
  materialize,
} from "@mend/store";
import { buildManifest, snapshotDirectory, uploadObjects } from "@mend/store/testing";
import { Effect, Exit, Fiber, Layer, Schema, Scope } from "effect";
import type * as Context from "effect/Context";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CaptureChannel } from "../src/capture-channel.ts";
import { SessionRepositoryCapturedLayer } from "../src/session-repository-captured.ts";
import { SessionRepository } from "../src/session-repository.ts";
import { WorktreeReads, stampLabel } from "../src/worktree-reads.ts";
import {
  makeCaptureWorld,
  newWorktreeId,
  packEditedTree,
  sh,
  worktreeRowFor,
} from "./capture-world.ts";

/**
 * `SessionRepositoryCapturedLayer` (ADR-0002): the same port as the co-located adapter, served
 * from the bucket and the pointer store. An "executor" here is the test writing packs and
 * manifests by ADR-0015's rules and registering them through the pointer store.
 */
describe("SessionRepositoryCapturedLayer", () => {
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
    | StoreRefsRepo
    | BlobStore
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
    fs.readdirSync(world.scratch);
    fs.rmSync(world.scratch, { recursive: true, force: true });
  });

  it("starts Local on main and preserves an existing captured branch head on another creation attempt", async () => {
    await run(
      Effect.gen(function* () {
        const repo = yield* SessionRepository;
        const refs = yield* StoreRefsRepo;
        const id = newWorktreeId();
        const identity = { id, directory: `local-${id}`, branch: world.project.defaultBranch };
        const first = yield* repo.createWorktree(
          repositoryOf(world.project),
          identity,
          { kind: "local", worktreeId: id },
          null,
        );
        expect(first.branch).toBe("main");
        const initial = yield* refs.get(repositoryOf(world.project).id, "refs/heads/main");
        if (initial === null) throw new Error("Local must retain its actual branch");
        const next = Sha.make(
          sh(world.project.storePath, [
            "commit-tree",
            `${world.baseSha}^{tree}`,
            "-p",
            world.baseSha,
            "-m",
            "local commit",
          ]),
        );
        const updated = yield* refs.set(
          repositoryOf(world.project).id,
          "refs/heads/main",
          next,
          initial.version,
        );
        const retry = yield* repo.createWorktree(
          repositoryOf(world.project),
          identity,
          { kind: "local", worktreeId: id },
          null,
        );
        expect(retry.baseSha).toBe(next);
        expect(yield* refs.get(repositoryOf(world.project).id, "refs/heads/main")).toEqual(updated);
      }),
    );
  });

  it("sends a workspace nothing for going back to where its change starts", async () => {
    const id = newWorktreeId();
    world.worktrees.set(id, worktreeRowFor(world, id, `mend/wt/${id}`));
    const pack = await run(
      Effect.gen(function* () {
        const repo = yield* SessionRepository;
        yield* repo.createWorktree(
          repositoryOf(world.project),
          { id, directory: id, branch: `mend/wt/${id}` },
          { kind: "base", base: null },
          null,
        );
        yield* repo.attachWorktree!(world.project.id, id);
        const base = yield* repo.checkpoint({
          projectId: world.project.id,
          scope: id,
          worktreeName: id,
          index: 0,
          parent: null,
          flushed: false,
        });
        return yield* repo.packCheckpoint!({
          projectId: world.project.id,
          worktreeId: id,
          captureId: base.captureId ?? null,
          sha: base.sha,
          have: Sha.make(world.baseSha),
        });
      }),
    );
    expect(pack).toBeNull();
  });

  it("moves a worktree's conversations to the folder around its repositories when it takes a second", async () => {
    const first = newWorktreeId();
    const root = newWorktreeId();
    world.worktrees.set(first, worktreeRowFor(world, first, `mend/wt/${first}`));
    world.worktrees.set(root, worktreeRowFor(world, root, `mend/wt/${first}`));
    const materialized = path.join(world.scratch, `root-${root}`);
    const manifest = await run(
      Effect.gen(function* () {
        const repo = yield* SessionRepository;
        const chains = yield* CaptureChainsRepo;
        const { attachRoot } = repo;
        if (attachRoot === undefined) throw new Error("the captured store lays out no root");
        yield* repo.createWorktree(
          repositoryOf(world.project),
          { id: first, directory: first, branch: `mend/wt/${first}` },
          { kind: "base", base: null },
          null,
        );
        yield* repo.attachWorktree!(world.project.id, first);
        // An agent worked there: its conversation is in the harness home, beside the checkout's.
        const { epoch } = yield* chains.claim(first, "executor");
        const zero = yield* chains.headOf(first);
        const tree = path.join(world.scratch, `home-${first}`);
        fs.mkdirSync(path.join(tree, "harness", ".codex", "sessions"), { recursive: true });
        fs.writeFileSync(path.join(tree, "harness", ".codex", "sessions", "a.jsonl"), "said\n");
        fs.writeFileSync(path.join(tree, "untracked.txt"), "the checkout's own\n");
        const snapshot = snapshotDirectory(tree, captureKeys(first, epoch), { chunkSize: 64 });
        const built = buildManifest({
          worktreeId: first,
          n: 1,
          parent: zero?.head?.id ?? null,
          epoch,
          kind: "turn",
          workspace: { root: snapshot.root, packs: snapshot.packs },
        });
        yield* uploadObjects(new Map([...snapshot.objects, [built.key, built.bytes]]));
        yield* chains.register({
          worktreeId: first,
          id: built.id,
          n: 1,
          parent: zero?.head?.id ?? null,
          epoch,
          seq: 1n,
          kind: "turn",
          manifestKey: built.key,
          sections: built.manifest.sections,
          gitFsck: "unverified",
        });
        yield* chains.release(first, epoch);

        yield* attachRoot(root, first);
        // A launch that died after it asks again, and changes nothing.
        const once = (yield* chains.headOf(root))?.head?.id;
        yield* attachRoot(root, first);
        const head = yield* chains.headOf(root);
        expect([head?.head?.id, head?.headN]).toEqual([once, 0]);
        expect((yield* chains.leaseOf(root))?.live).toBe(false);
        const key = head?.head?.manifestKey ?? "";
        const decoded = yield* decodeManifest(
          key,
          new Uint8Array(fs.readFileSync(path.join(world.blobRoot, key))),
        );
        yield* materialize(decoded, "workspace", materialized);
        return decoded;
      }),
    );
    expect(manifest.sections.git).toMatchObject({ packs: [], refs: {}, head: "" });
    expect(
      fs.readFileSync(path.join(materialized, "harness/.codex/sessions/a.jsonl"), "utf8"),
    ).toBe("said\n");
    // Only the home moves: the checkout's files stay the checkout's.
    expect(fs.existsSync(path.join(materialized, "untracked.txt"))).toBe(false);
  });

  it("createWorktree resolves the base; attachWorktree registers capture 0 with a materializable harness root and releases the lease", async () => {
    const worktreeId = newWorktreeId();
    const created = await run(
      Effect.gen(function* () {
        const repo = yield* SessionRepository;
        return yield* repo.createWorktree(
          repositoryOf(world.project),
          { id: worktreeId, directory: worktreeId, branch: `mend/wt/${worktreeId}` },
          { kind: "base", base: null },
          null,
        );
      }),
    );
    expect(created.baseRef).toBe("main");
    expect(created.baseSha).toBe(world.baseSha);
    world.worktrees.set(worktreeId, worktreeRowFor(world, worktreeId, created.branch));
    const seen = await run(
      Effect.gen(function* () {
        const repo = yield* SessionRepository;
        const refs = yield* StoreRefsRepo;
        const captures = yield* CaptureChainsRepo;
        yield* repo.attachWorktree!(world.project.id, worktreeId);
        // Idempotent: a retry after a crash between the row and capture 0 changes nothing.
        yield* repo.attachWorktree!(world.project.id, worktreeId);
        const chain = yield* captures.headOf(worktreeId);
        const lease = yield* captures.leaseOf(worktreeId);
        const branch = yield* refs.get(
          repositoryOf(world.project).id,
          `refs/heads/${created.branch}`,
        );
        const mount = yield* repo.worktreeMount(world.project.id, worktreeId);
        return { chain, lease, branch, mount };
      }),
    );
    expect(seen.mount).toBeUndefined();
    expect(seen.branch?.sha).toBe(world.baseSha);
    expect(seen.chain?.headN).toBe(0);
    expect(seen.chain?.head?.kind).toBe("checkpoint");
    expect(seen.chain?.head?.epoch).toBe(1);
    expect(seen.lease?.live).toBe(false);
    expect(seen.lease?.epoch).toBe(1);
    // The base pack sits under the project prefix, never an epoch's, and the manifest names it.
    // Materializing the initial workspace must create a real harness directory before daemon watch
    // setup. A rootless capture 0 reproduces the transcript-only cadence loss.
    const manifestKey = seen.chain?.head?.manifestKey ?? "";
    const materialized = path.join(world.scratch, `materialized-${worktreeId}`);
    const manifest = await run(
      Effect.gen(function* () {
        const decoded = yield* decodeManifest(
          manifestKey,
          new Uint8Array(fs.readFileSync(path.join(world.blobRoot, manifestKey))),
        );
        yield* materialize(decoded, "workspace", materialized);
        return decoded;
      }),
    );
    expect(manifest.sections.git.packs[0]).toMatch(/^projects\/proj-cap\/packs\/[0-9a-f]{64}$/);
    expect(fs.existsSync(path.join(world.blobRoot, manifest.sections.git.packs[0] ?? ""))).toBe(
      true,
    );
    // Rebuild the executor's git objects from the base pack alone, without host alternates.
    const executorRepo = path.join(world.scratch, `proof-executor-${worktreeId}`);
    const beforeDir = path.join(world.scratch, `proof-before-${worktreeId}`);
    fs.mkdirSync(executorRepo);
    fs.mkdirSync(beforeDir);
    sh(executorRepo, ["init", "-q"]);
    for (const key of manifest.sections.git.packs) {
      execFileSync("git", ["-C", executorRepo, "index-pack", "--stdin"], {
        input: fs.readFileSync(path.join(world.blobRoot, key)),
      });
    }
    const archive = execFileSync("git", ["-C", executorRepo, "archive", created.baseSha]);
    execFileSync("tar", ["-x", "-C", beforeDir], { input: archive });
    expect(fs.readFileSync(path.join(beforeDir, "a.txt"), "utf8")).toBe("one\ntwo\n");
    expect(fs.lstatSync(path.join(materialized, "harness")).isDirectory()).toBe(true);
    expect(fs.lstatSync(path.join(materialized, "harness")).isSymbolicLink()).toBe(false);
    expect(manifest.checkpoint).toEqual({
      ordinal: 0,
      sha: world.baseSha,
      ref: `refs/mend/checkpoints/${worktreeId}/0`,
    });
    expect(captureIdOf(fs.readFileSync(path.join(world.blobRoot, manifestKey)))).toBe(
      seen.chain?.head?.id,
    );
    // A SHA-1 project names no object format (sealantd reads absent as `sha1`).
    expect("object_format" in manifest.sections.git).toBe(false);
    // A second worktree on the same branch name is refused as taken.
    const clash = await run(
      Effect.gen(function* () {
        const repo = yield* SessionRepository;
        return yield* repo
          .createWorktree(
            repositoryOf(world.project),
            { id: worktreeId, directory: "other", branch: `mend/wt/${worktreeId}` },
            { kind: "base", base: null },
            null,
          )
          .pipe(Effect.flip);
      }),
    );
    expect(clash._tag).toBe("WorktreeNameTakenError");
  });

  it("prepareStandby builds the same real empty harness root", async () => {
    const alias = `standby-${newWorktreeId()}`;
    const prepared = await run(
      Effect.gen(function* () {
        const repo = yield* SessionRepository;
        if (repo.prepareStandby === undefined)
          throw new Error("captured repository has no standby");
        return yield* repo.prepareStandby(repositoryOf(world.project), alias, 42, null, undefined);
      }),
    );
    const materialized = path.join(world.scratch, alias);
    await run(materialize(prepared.manifest, "workspace", materialized));
    expect(prepared.manifest.sections.workspace).not.toBe("pending");
    expect(fs.readdirSync(materialized)).toEqual(["harness"]);
    expect(fs.lstatSync(path.join(materialized, "harness")).isDirectory()).toBe(true);
    expect(fs.lstatSync(path.join(materialized, "harness")).isSymbolicLink()).toBe(false);
  });

  it(
    "reads come from the head capture's worktree tree, stamped; a checkpoint is derived on the runner when the executor posted none",
    { timeout: 30_000 },
    async () => {
      const worktreeId = newWorktreeId();
      const branch = `mend/wt/${worktreeId}`;
      world.worktrees.set(worktreeId, worktreeRowFor(world, worktreeId, branch));
      await run(
        Effect.gen(function* () {
          const repo = yield* SessionRepository;
          yield* repo.createWorktree(
            repositoryOf(world.project),
            { id: worktreeId, directory: worktreeId, branch },
            { kind: "base", base: null },
            null,
          );
          yield* repo.attachWorktree!(world.project.id, worktreeId);
        }),
      );
      // Before any executor capture, the worktree equals the base.
      const untouched = await run(
        Effect.gen(function* () {
          const reads = yield* WorktreeReads;
          const matches = yield* reads.worktreeMatchesCommit(
            world.project.id,
            worktreeId,
            world.baseSha,
          );
          const files = yield* reads.listWorktreeFiles(world.project.id, worktreeId, 100);
          return { matches, files };
        }),
      );
      expect(untouched.matches.value).toBe(true);
      expect(untouched.files.value.files).toEqual(["a.txt", "keep.md"]);
      expect(stampLabel(untouched.matches.stamp)).toBe("observed at capture 0 · seq 0");

      // The executor claims, edits, and ships capture 1 (an `auto` capture — partial by rule).
      const cap0 = world.memory.chains.get(worktreeId)?.headCapture ?? "";
      const epoch = await run(
        Effect.gen(function* () {
          const captures = yield* CaptureChainsRepo;
          return (yield* captures.claim(worktreeId, "executor-1")).epoch;
        }),
      );
      expect(epoch).toBe(2);
      const edited = packEditedTree(world.work, worktreeId, epoch, world.baseSha, (dir) => {
        fs.writeFileSync(path.join(dir, "a.txt"), "one\ntwo\nthree\n");
        fs.writeFileSync(path.join(dir, "new.txt"), "untracked but captured\n");
        fs.rmSync(path.join(dir, "keep.md"));
      });
      const [basePack] = Schema.decodeUnknownSync(
        Schema.Struct({
          sections: Schema.Struct({ git: Schema.Struct({ packs: Schema.Array(Schema.String) }) }),
        }),
      )(
        JSON.parse(
          fs.readFileSync(
            path.join(world.blobRoot, world.memory.captures.get(cap0)?.manifestKey ?? ""),
            "utf8",
          ),
        ),
      ).sections.git.packs;
      if (basePack === undefined) throw new Error("capture 0 lists no git pack");
      const cap1 = buildManifest({
        worktreeId,
        n: 1,
        parent: cap0,
        epoch,
        seq: 41,
        kind: "auto",
        git: {
          packs: [basePack, edited.key],
          refs: { [`refs/heads/${branch}`]: world.baseSha, [WORKTREE_TREE_REF]: edited.tree },
          head: `refs/heads/${branch}`,
          fsck: "verified",
        },
      });
      await run(
        Effect.gen(function* () {
          yield* uploadObjects(new Map([...edited.objects, [cap1.key, cap1.bytes]]));
          const captures = yield* CaptureChainsRepo;
          yield* captures.register({
            worktreeId,
            id: cap1.id,
            n: 1,
            parent: cap0,
            epoch,
            seq: 41n,
            kind: "auto",
            manifestKey: cap1.key,
            sections: cap1.manifest.sections,
            gitFsck: "verified",
          });
        }),
      );
      const observed = await run(
        Effect.gen(function* () {
          const reads = yield* WorktreeReads;
          const diff = yield* reads.diffWorktree(world.project.id, worktreeId, world.baseSha);
          const files = yield* reads.changedFiles(world.project.id, worktreeId, world.baseSha);
          const matches = yield* reads.worktreeMatchesCommit(
            world.project.id,
            worktreeId,
            world.baseSha,
          );
          const listing = yield* reads.listWorktreeFiles(world.project.id, worktreeId, 100);
          return { diff, files, matches, listing };
        }),
      );
      expect(observed.diff.value).toContain("+three");
      expect(observed.diff.value).toContain("+untracked but captured");
      expect(observed.diff.value).toContain("-# keep");
      expect(observed.files.value.map((file) => file.path).toSorted()).toEqual([
        "a.txt",
        "keep.md",
        "new.txt",
      ]);
      expect(observed.matches.value).toBe(false);
      expect(observed.listing.value.files).toEqual(["a.txt", "new.txt"]);
      expect(observed.diff.stamp).toMatchObject({
        source: "capture",
        captureN: 1,
        captureId: cap1.id,
        seq: "41",
        kind: "auto",
        partial: true,
      });
      expect(stampLabel(observed.diff.stamp)).toBe("observed at capture 1 · seq 41 · partial");

      // Mend asks for checkpoint 1: nothing arrives from the executor within the wait, so the
      // runner derives the commit from the captured worktree tree and records it durably.
      const derived = await run(
        Effect.gen(function* () {
          const repo = yield* SessionRepository;
          const snapshot = yield* repo.checkpoint({
            projectId: world.project.id,
            scope: worktreeId,
            worktreeName: worktreeId,
            index: 1,
            parent: Sha.make(world.baseSha),
          });
          const refs = yield* StoreRefsRepo;
          const ref = yield* refs.get(repositoryOf(world.project).id, snapshot.ref);
          const reads = yield* WorktreeReads;
          // The derived commit is reachable by later reads through the recorded pack + ref.
          const range = yield* reads.diffRange(
            world.project.id,
            worktreeId,
            world.baseSha,
            snapshot.ref,
          );
          return { snapshot, ref, range };
        }),
      );
      expect(derived.snapshot.ref).toBe(`refs/mend/checkpoints/${worktreeId}/1`);
      expect(derived.snapshot.captureId).toBe(cap1.id);
      expect(derived.ref?.sha).toBe(derived.snapshot.sha);
      expect(derived.range.value).toContain("+three");
      const derivedPacks = [...world.memory.packs.values()].filter(
        (pack) => pack.worktreeId === worktreeId && pack.key.startsWith("projects/"),
      );
      expect(derivedPacks).toHaveLength(1);

      // When the executor's own `checkpoint` capture carries the ordinal, it wins outright.
      const checkpointRef = `refs/mend/checkpoints/${worktreeId}/2`;
      const cap2 = buildManifest({
        worktreeId,
        n: 2,
        parent: cap1.id,
        epoch,
        seq: 60,
        kind: "checkpoint",
        git: cap1.manifest.sections.git,
        checkpoint: { ordinal: 2, sha: derived.snapshot.sha, ref: checkpointRef },
      });
      const fromExecutor = await run(
        Effect.gen(function* () {
          yield* uploadObjects(new Map([[cap2.key, cap2.bytes]]));
          const captures = yield* CaptureChainsRepo;
          yield* captures.register({
            worktreeId,
            id: cap2.id,
            n: 2,
            parent: cap1.id,
            epoch,
            seq: 60n,
            kind: "checkpoint",
            manifestKey: cap2.key,
            sections: cap2.manifest.sections,
            gitFsck: "verified",
          });
          const repo = yield* SessionRepository;
          return yield* repo.checkpoint({
            projectId: world.project.id,
            scope: worktreeId,
            worktreeName: worktreeId,
            index: 2,
            parent: derived.snapshot.sha,
          });
        }),
      );
      expect(fromExecutor).toEqual({
        ref: checkpointRef,
        sha: derived.snapshot.sha,
        captureId: cap2.id,
        gitHead: world.baseSha,
      });
      // And a checkpoint that lands while Mend waits is taken from the wire.
      const cap3 = buildManifest({
        worktreeId,
        n: 3,
        parent: cap2.id,
        epoch,
        seq: 70,
        kind: "checkpoint",
        git: cap1.manifest.sections.git,
        checkpoint: {
          ordinal: 3,
          sha: derived.snapshot.sha,
          ref: `refs/mend/checkpoints/${worktreeId}/3`,
        },
      });
      const awaited = await run(
        Effect.gen(function* () {
          yield* uploadObjects(new Map([[cap3.key, cap3.bytes]]));
          const repo = yield* SessionRepository;
          const captures = yield* CaptureChainsRepo;
          const channel = yield* CaptureChannel;
          const waiting = yield* Effect.forkChild(
            repo.checkpoint({
              projectId: world.project.id,
              scope: worktreeId,
              worktreeName: worktreeId,
              index: 3,
              parent: derived.snapshot.sha,
            }),
          );
          yield* Effect.sleep("50 millis");
          yield* captures.register({
            worktreeId,
            id: cap3.id,
            n: 3,
            parent: cap2.id,
            epoch,
            seq: 70n,
            kind: "checkpoint",
            manifestKey: cap3.key,
            sections: cap3.manifest.sections,
            gitFsck: "verified",
          });
          const row = yield* captures.captureById(cap3.id);
          if (row !== null) channel.publish(row);
          return yield* Fiber.join(waiting);
        }),
      );
      expect(awaited.captureId).toBe(cap3.id);
      expect(awaited.ref).toBe(`refs/mend/checkpoints/${worktreeId}/3`);
      // A fork retains a complete Git closure, not references into the source capture chain.
      // This is the normal historical-response fork after more source captures have arrived.
      const childId = newWorktreeId();
      const boundaryId = TurnBoundaryId.make(`boundary-${childId}`);
      const retained = await run(
        Effect.flatMap(SessionRepository, (repo) =>
          repo.retainHistory({
            id: boundaryId,
            projectId: world.project.id,
            worktreeId,
            captureId: cap1.id,
            checkpointSha: derived.snapshot.sha,
            gitHead: Sha.make(world.baseSha),
            reviewBase: { sha: Sha.make(world.baseSha), ref: "main" },
          }),
        ),
      );
      expect(retained).not.toBeNull();
      const now = new Date();
      const childSessionId = SessionId.make(`session-${childId}`);
      const sourceSessionId = SessionId.make(`session-${worktreeId}`);
      const boundary: TurnBoundary = {
        id: boundaryId,
        sessionId: sourceSessionId,
        revision: 0,
        anchor: { kind: "turn", turnId: AgentTurnId.make("captured-selected") },
        checkpointId: CheckpointId.make("captured-selected"),
        checkpointSha: derived.snapshot.sha,
        nativeSeedId: NativeSeedId.make("retained-native"),
        selection: { harness: "codex", model: null, effort: null, interactionMode: "default" },
        gitHead: Sha.make(world.baseSha),
        reviewBase: { sha: Sha.make(world.baseSha), ref: "main" },
        repositorySeed: retained,
        observedAt: now,
        nativeObservedAt: now,
        record: { runId: SealantRunId.make("captured-run"), seq: 41n },
      };
      const op: ForkOperation = {
        id: HistoryOperationId.make(`fork-${childId}`),
        organizationId: OrganizationId.make("org-test"),
        actorId: "asker",
        commandId: `fork-${childId}`,
        intentDigest: "a".repeat(64),
        request: { sourceSessionId, at: { kind: "latestStable" }, title: null },
        intent: {
          kind: "fork",
          projectId: world.project.id,
          title: "Captured child",
          sourceBoundaryId: boundaryId,
          childSessionId,
          childWorktreeId: childId,
        },
        progress: { kind: "preparing" },
        createdAt: now,
        updatedAt: now,
      };
      world.history.observations.set(boundaryId, { kind: "ready", boundary });
      world.history.operations.set(op.id, op);
      const child = await run(
        Effect.gen(function* () {
          const repo = yield* SessionRepository;
          const made = yield* repo.createWorktree(
            repositoryOf(world.project),
            { id: childId, directory: childId, branch: `mend/fork/${childId}` },
            { kind: "fork", boundary },
            null,
          );
          world.worktrees.set(childId, worktreeRowFor(world, childId, made.branch));
          if (repo.attachWorktree !== undefined)
            yield* repo.attachWorktree(world.project.id, childId);
          const head = (yield* (yield* CaptureChainsRepo).headOf(childId))?.head;
          if (head === null || head === undefined)
            return yield* Effect.die("Child capture zero missing");
          return yield* decodeManifest(
            head.manifestKey,
            yield* (yield* BlobStore).get(head.manifestKey),
          );
        }),
      );
      expect(child.sections.git.head).toBe(`refs/heads/mend/fork/${childId}`);
      expect(child.sections.git.refs[child.sections.git.head]).toBe(world.baseSha);
      expect(child.sections.git.packs).toEqual(retained?.packs);
      expect(child.sections.git.packs).not.toContain(edited.key);
      const independent = path.join(world.scratch, `fork-proof-${childId}`);
      fs.mkdirSync(independent);
      sh(independent, ["init", "-q"]);
      for (const key of child.sections.git.packs)
        execFileSync("git", ["-C", independent, "index-pack", "--stdin"], {
          input: fs.readFileSync(path.join(world.blobRoot, key)),
        });
      sh(independent, ["read-tree", "--reset", "-u", derived.snapshot.sha]);
      sh(independent, ["reset", "--mixed", world.baseSha]);
      expect(fs.readFileSync(path.join(independent, "a.txt"), "utf8")).toBe("one\ntwo\nthree\n");
      expect(fs.readFileSync(path.join(independent, "new.txt"), "utf8")).toBe(
        "untracked but captured\n",
      );
      expect(sh(independent, ["diff", "--cached", "--name-only"])).toBe("");
      expect(sh(independent, ["rev-parse", "HEAD"])).toBe(world.baseSha);
      // Removal releases the lease; the chain stays for retention to thin.
      const released = await run(
        Effect.gen(function* () {
          const repo = yield* SessionRepository;
          yield* repo.removeWorktreeForce(world.project.id, worktreeId);
          const captures = yield* CaptureChainsRepo;
          return yield* captures.leaseOf(worktreeId);
        }),
      );
      expect(released?.live).toBe(false);
      expect(world.memory.chains.get(worktreeId)?.headN).toBe(3);
    },
  );

  it("attachWorktree backfills a legacy directory: capture 0 carries its uncommitted files and its HEAD, not the base", async () => {
    // A worktree the deprecated co-located store made: a real linked worktree in the store,
    // one commit past the base, with an edit nobody committed.
    const worktreeId = newWorktreeId();
    const branch = `mend/wt/${worktreeId}`;
    const dir = path.join(path.dirname(world.storePath), "worktrees", worktreeId);
    sh(world.storePath, ["worktree", "add", "-q", "-b", branch, dir, world.baseSha]);
    fs.writeFileSync(path.join(dir, "committed.txt"), "landed\n");
    sh(dir, ["add", "-A"]);
    sh(dir, ["commit", "-q", "-m", "agent commit"]);
    const headSha = sh(dir, ["rev-parse", "HEAD"]);
    fs.writeFileSync(path.join(dir, "draft.txt"), "still editing\n");
    world.worktrees.set(worktreeId, worktreeRowFor(world, worktreeId, branch));
    const seen = await run(
      Effect.gen(function* () {
        const repo = yield* SessionRepository;
        const refs = yield* StoreRefsRepo;
        const captures = yield* CaptureChainsRepo;
        yield* repo.attachWorktree!(world.project.id, worktreeId);
        const chain = yield* captures.headOf(worktreeId);
        const branchRef = yield* refs.get(repositoryOf(world.project).id, `refs/heads/${branch}`);
        const checkpointRef = yield* refs.get(
          repositoryOf(world.project).id,
          `refs/mend/checkpoints/${worktreeId}/0`,
        );
        return { chain, branchRef, checkpointRef };
      }),
    );
    expect(seen.chain?.headN).toBe(0);
    const manifestKey = seen.chain?.head?.manifestKey ?? "";
    const manifest = JSON.parse(fs.readFileSync(path.join(world.blobRoot, manifestKey), "utf8"));
    // The branch is where the directory's HEAD is; the checkpoint is a commit on top of it whose
    // tree holds the draft — nothing was rebased onto the row's base.
    expect(seen.branchRef?.sha).toBe(headSha);
    expect(manifest.sections.git.refs[`refs/heads/${branch}`]).toBe(headSha);
    const checkpointSha = manifest.checkpoint.sha;
    expect(checkpointSha).not.toBe(world.baseSha);
    expect(seen.checkpointRef?.sha).toBe(checkpointSha);
    expect(sh(world.storePath, ["rev-parse", `${checkpointSha}^`])).toBe(headSha);
    const tree = sh(world.storePath, ["ls-tree", "--name-only", `${checkpointSha}^{tree}`]);
    expect(tree.split("\n")).toEqual(expect.arrayContaining(["committed.txt", "draft.txt"]));
    expect(manifest.sections.git.refs[WORKTREE_TREE_REF]).toBe(
      sh(world.storePath, ["rev-parse", `${checkpointSha}^{tree}`]),
    );
    // The base pack's closure reaches the backfill commit, so an executor can materialise it.
    expect(fs.existsSync(path.join(world.blobRoot, manifest.sections.git.packs[0]))).toBe(true);
  });
});

// e2e8 F4: a session on a SHA-256 project could not start. Capture 0 named 64-digit ids under no
// `object_format`, and sealantd restored them into a SHA-1 repository (`git read-tree <id>: Not a
// valid object name`); every recovery boot after was refused.
describe("SessionRepositoryCapturedLayer over a SHA-256 project", () => {
  const world = makeCaptureWorld({ objectFormat: "sha256" });
  const layer = Layer.mergeAll(
    SessionRepositoryCapturedLayer.pipe(Layer.provide(world.layer)),
    world.layer,
  );
  type Services = SessionRepository | CaptureChainsRepo;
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
    fs.readdirSync(world.scratch);
    fs.rmSync(world.scratch, { recursive: true, force: true });
  });

  it("capture 0 names the project's object format, and every id in it is of that format", async () => {
    expect(world.baseSha).toMatch(/^[0-9a-f]{64}$/);
    const worktreeId = newWorktreeId();
    const branch = `mend/wt/${worktreeId}`;
    world.worktrees.set(worktreeId, worktreeRowFor(world, worktreeId, branch));
    const head = await run(
      Effect.gen(function* () {
        const repo = yield* SessionRepository;
        yield* repo.createWorktree(
          repositoryOf(world.project),
          { id: worktreeId, directory: worktreeId, branch },
          { kind: "base", base: null },
          null,
        );
        yield* repo.attachWorktree!(world.project.id, worktreeId);
        return (yield* (yield* CaptureChainsRepo).headOf(worktreeId))?.head ?? null;
      }),
    );
    const manifestKey = head?.manifestKey ?? "";
    const manifest = await Effect.runPromise(
      decodeManifest(
        manifestKey,
        new Uint8Array(fs.readFileSync(path.join(world.blobRoot, manifestKey))),
      ),
    );
    expect(manifest.sections.git.object_format).toBe("sha256");
    for (const id of Object.values(manifest.sections.git.refs)) {
      expect(id).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(head?.gitFsck).toBe("verified");
    // A standby's base plan names it too.
    const standby = await run(
      Effect.gen(function* () {
        const repo = yield* SessionRepository;
        return yield* repo.prepareStandby!(
          repositoryOf(world.project),
          "standby-sha256",
          7,
          null,
          undefined,
        );
      }),
    );
    expect(standby.manifest.sections.git.object_format).toBe("sha256");
  });
});
