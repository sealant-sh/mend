import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { PgClient } from "@effect/sql-pg";
import {
  CaptureChainsRepo,
  CaptureStoreReposLayer,
  migrations,
  WorktreesRepo,
  CaptureSealsRepo,
  CaptureSummariesRepo,
  CaptureUploadAuthorityRepo,
  CaptureRetentionRepo,
  MendDB,
} from "@mend/db";
import { postgresTestConfig } from "@mend/db/testing";
import { ProjectId, WorktreeId } from "@mend/domain";
import {
  CaptureChannel,
  CaptureGitVerifier,
  CaptureRemotes,
  CaptureRuntime,
  CaptureSeals,
  CaptureSources,
  CaptureUploadPolicy,
} from "@mend/sessions";
import { makeMemoryCaptureStore } from "@mend/sessions/testing";
import { BlobStore, captureKeys, readCaptureFileBytes } from "@mend/store";
import { buildManifest, sectionOf, snapshotDirectory, uploadObjects } from "@mend/store/testing";
import { Effect, Layer, Redacted } from "effect";
import { SqlClient, type SqlError } from "effect/sql";
import * as Str from "effect/String";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CaptureRetention } from "../src/capture-retention.ts";

/**
 * Retention against registers that land while it runs (review 2026-09-27 #4). A final capture
 * names packs only a capture retention is thinning named; whichever of the two writes first,
 * the capture that registers must read back — and a capture whose objects retention is deleting
 * is refused, never acknowledged. Driven through the real register (`CaptureChannel.layer`) and
 * the real pass, over the in-memory pointer store and over Postgres.
 */

const DAY = 24 * 60 * 60 * 1000;
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mend-retention-race-"));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
let dirs = 0;
const freshDir = (label: string) => {
  dirs += 1;
  const at = path.join(scratch, `${label}-${dirs}`);
  fs.mkdirSync(at, { recursive: true });
  return at;
};

/**
 * Three captures: 0 and 2 hold the same tree (2 reuses 0's packs), 1 another. The text names the
 * worktree, so no two scenarios' packs share a digest (`packs.id` is the digest).
 */
const chainOf = (wt: WorktreeId) => {
  const source = freshDir("source");
  fs.writeFileSync(path.join(source, "saved.txt"), `original work ${wt}`);
  const old = snapshotDirectory(source, captureKeys(wt, 1), { format: 2 });
  fs.writeFileSync(path.join(source, "saved.txt"), `new work ${wt}`);
  const fresh = snapshotDirectory(source, captureKeys(wt, 1), { format: 2 });
  const zero = buildManifest({
    worktreeId: wt,
    epoch: 1,
    n: 0,
    parent: null,
    kind: "auto",
    workspace: sectionOf(old),
  });
  const one = buildManifest({
    worktreeId: wt,
    epoch: 1,
    n: 1,
    parent: zero.id,
    kind: "auto",
    workspace: sectionOf(fresh),
  });
  const two = buildManifest({
    worktreeId: wt,
    epoch: 1,
    n: 2,
    parent: one.id,
    kind: "final",
    workspace: sectionOf(old),
  });
  const objects = new Map([
    ...old.objects,
    ...fresh.objects,
    [zero.key, zero.bytes],
    [one.key, one.bytes],
    [two.key, two.bytes],
  ]);
  return { old, zero, one, two, objects };
};

type Built = ReturnType<typeof chainOf>["two"];

/**
 * The world one scenario runs in: the channel and the pass over `repoLayer` (wrapped by `hook`
 * so a test can run something at an exact point of either), one directory bucket.
 */
type CaptureStoreRepos =
  | CaptureChainsRepo
  | CaptureSealsRepo
  | CaptureSummariesRepo
  | CaptureUploadAuthorityRepo
  | CaptureRetentionRepo;

const worldOf = (
  repoBase: Layer.Layer<CaptureStoreRepos, SqlError.SqlError>,
  hooks: {
    readonly chains?: (inner: CaptureChainsRepo["Service"]) => CaptureChainsRepo["Service"];
    readonly retention?: (
      inner: CaptureRetentionRepo["Service"],
    ) => CaptureRetentionRepo["Service"];
  } = {},
  blobHook: (inner: typeof BlobStore.Service) => typeof BlobStore.Service = (inner) => inner,
) => {
  const repoLayer = Layer.mergeAll(
    Layer.effect(
      CaptureChainsRepo,
      Effect.map(CaptureChainsRepo, hooks.chains ?? ((inner) => inner)),
    ),
    Layer.effect(CaptureSealsRepo, CaptureSealsRepo),
    Layer.effect(CaptureSummariesRepo, CaptureSummariesRepo),
    Layer.effect(CaptureUploadAuthorityRepo, CaptureUploadAuthorityRepo),
    Layer.effect(
      CaptureRetentionRepo,
      Effect.map(CaptureRetentionRepo, hooks.retention ?? ((inner) => inner)),
    ),
  ).pipe(Layer.provide(repoBase));
  const blobRoot = freshDir("blobs");
  const blobs = Layer.effect(BlobStore, Effect.map(BlobStore, blobHook)).pipe(
    Layer.provide(BlobStore.layerFs(blobRoot)),
  );
  const channel = CaptureChannel.layer.pipe(
    Layer.provide(repoLayer),
    Layer.provide(blobs),
    Layer.provide(CaptureGitVerifier.layerOff),
    Layer.provide(CaptureSources.layerOff),
    Layer.provide(CaptureRemotes.layerOff),
    Layer.provide(CaptureUploadPolicy.layerDefaults),
  );
  const runtime = CaptureRuntime.layer.pipe(
    Layer.provide(channel),
    Layer.provide(CaptureSeals.layerNone),
    Layer.provide(repoLayer),
    Layer.provide(blobs),
  );
  const retention = CaptureRetention.layer.pipe(
    Layer.provide(runtime),
    Layer.provide(repoLayer),
    Layer.provide(Layer.mock(WorktreesRepo, { handoffPacks: () => Effect.succeed([]) })),
  );
  return {
    blobRoot,
    layer: Layer.mergeAll(retention, channel, repoLayer, blobs),
  };
};

const registerWith = (wt: WorktreeId) =>
  Effect.gen(function* () {
    const api = (yield* CaptureChannel).apiFor({
      worktreeId: wt,
      projectId: ProjectId.make("p"),
      executorId: "executor",
      footprintBytes: 0,
    });
    return (built: Built) =>
      api.register({
        worktree_id: wt,
        epoch: built.manifest.epoch,
        n: built.manifest.n,
        parent: built.manifest.parent,
        capture_id: built.id,
        manifest_key: built.key,
        manifest: built.manifest,
      });
  });

const outcome = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.map(() => "ok"),
    Effect.catch((error) =>
      Effect.succeed(
        "reason" in error && typeof error.reason === "string"
          ? `${error._tag}:${error.reason}`
          : error._tag,
      ),
    ),
  );

/** Read `saved.txt` back from a registered manifest: "ok" + its text, or the failure. */
const readBack = (built: Built) =>
  readCaptureFileBytes(built.manifest, "workspace", "saved.txt").pipe(
    Effect.map((bytes) => `ok:${Buffer.from(bytes).toString("utf8")}`),
    Effect.catch((error) => Effect.succeed(error._tag)),
  );

/**
 * `text` as `saved.txt`, snapshotted under generation `generation` of `epoch`
 * (`captures/<worktree>/<epoch>/g<generation>/`): what an executor uploads when register names a
 * key as condemned — the same content, under a key no condemnation named (cross-repo decision 6).
 */
const generationOf = (wt: WorktreeId, epoch: number, generation: number, text: string) => {
  const source = freshDir("generation");
  fs.writeFileSync(path.join(source, "saved.txt"), text);
  return snapshotDirectory(source, captureKeys(wt, epoch, generation), { format: 2 });
};

/** `built` again, naming `snapshot`'s workspace section, with its objects and its manifest. */
const renamed = (built: Built, snapshot: ReturnType<typeof generationOf>) => {
  const again = buildManifest({
    worktreeId: WorktreeId.make(built.manifest.worktree_id),
    epoch: built.manifest.epoch,
    n: built.manifest.n,
    parent: built.manifest.parent,
    kind: built.manifest.kind,
    workspace: sectionOf(snapshot),
  });
  return { built: again, objects: new Map([...snapshot.objects, [again.key, again.bytes]]) };
};

/**
 * The scenarios, parameterised over the pointer store: `setup` makes the worktree's rows and
 * claims its lease for 20 days; `retentionNow` is the pass's clock once the thinned capture is
 * past seven days and every pack past the grace; `age` moves the store's own clock there too
 * (memory) or does nothing (Postgres ages rows through `retentionNow` alone).
 */
interface Store {
  readonly label: string;
  readonly repo: () => Layer.Layer<CaptureStoreRepos, SqlError.SqlError>;
  readonly setup: (wt: WorktreeId) => Effect.Effect<void, never, CaptureChainsRepo>;
  readonly retentionNow: () => number;
  readonly age: () => void;
  /** Every deletion claim lapses now, as a pass's does once it stalls past its life. */
  readonly lapseClaims: () => Effect.Effect<void>;
}

const scenarios = (store: Store) => {
  it(`${store.label}: a final capture that registers while the pass runs keeps its packs`, async () => {
    const wt = WorktreeId.make(`wt-race-a-${process.pid}-${Date.now()}`);
    const chain = chainOf(wt);
    let onListPacks: Effect.Effect<unknown> = Effect.void;
    const world = worldOf(store.repo(), {
      retention: (inner) => ({
        ...inner,
        listPacks: (state) =>
          Effect.suspend(() => {
            const run = onListPacks;
            onListPacks = Effect.void;
            return run.pipe(Effect.andThen(inner.listPacks(state)));
          }),
      }),
    });
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* uploadObjects(chain.objects);
        yield* store.setup(wt);
        const register = yield* registerWith(wt);
        yield* register(chain.zero);
        yield* register(chain.one);
        store.age();
        // The pass has read the chains and thinned capture 0; the final capture lands now.
        const landed: Array<string> = [];
        onListPacks = outcome(register(chain.two)).pipe(
          Effect.tap((said) => Effect.sync(() => landed.push(said))),
        );
        const retention = yield* CaptureRetention;
        yield* retention.run(store.retentionNow());
        const head = (yield* (yield* CaptureChainsRepo).headOf(wt))?.head?.id;
        const afterRace = yield* readBack(chain.two);
        // The next pass sees capture 2 as the head and keeps what it names.
        yield* retention.run(store.retentionNow());
        const nextPass = yield* readBack(chain.two);
        return { landed, head, afterRace, nextPass };
      }).pipe(Effect.provide(world.layer)),
    );
    expect(result.landed).toEqual(["ok"]);
    expect(result.head).toBe(chain.two.id);
    expect(result.afterRace).toBe(`ok:original work ${wt}`);
    expect(result.nextPass).toBe(`ok:original work ${wt}`);
    for (const key of [...chain.old.packs, ...chain.old.dirPacks]) {
      expect(fs.existsSync(path.join(world.blobRoot, key)), key).toBe(true);
    }
  });

  it(`${store.label}: a register whose packs the pass condemns after it looked is refused, stays refused however the bytes come back, and lands under a new generation (review 3 #2)`, async () => {
    const wt = WorktreeId.make(`wt-race-b-${process.pid}-${Date.now()}`);
    const chain = chainOf(wt);
    let armed = false;
    let retentionRun: Effect.Effect<unknown> = Effect.void;
    const world = worldOf(store.repo(), {
      chains: (inner) => ({
        ...inner,
        // The register has HEAD-ed its packs and is about to verify and CAS: the pass runs
        // now, condemns the packs only thinned capture 0 named, and deletes them.
        captureById: (captureId) =>
          Effect.suspend(() => {
            if (!armed || captureId !== chain.two.id) return inner.captureById(captureId);
            armed = false;
            return retentionRun.pipe(Effect.andThen(inner.captureById(captureId)));
          }),
      }),
    });
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* uploadObjects(chain.objects);
        yield* store.setup(wt);
        const register = yield* registerWith(wt);
        yield* register(chain.zero);
        yield* register(chain.one);
        store.age();
        const retention = yield* CaptureRetention;
        retentionRun = retention.run(store.retentionNow());
        armed = true;
        const refused = yield* outcome(register(chain.two));
        const head = (yield* (yield* CaptureChainsRepo).headOf(wt))?.head?.id;
        const gone = chain.old.packs.every((key) => !fs.existsSync(path.join(world.blobRoot, key)));
        // The same objects uploaded again at the same keys: a condemned key is never registered
        // again, whatever became of its bytes.
        yield* uploadObjects(chain.old.objects);
        const sameKeys = yield* outcome(register(chain.two));
        // The executor uploads the content under a new generation; that lands and reads back.
        const next = renamed(chain.two, generationOf(wt, 1, 1, `original work ${wt}`));
        yield* uploadObjects(next.objects);
        const again = yield* outcome(register(next.built));
        const read = yield* readBack(next.built);
        // The next pass keeps what the head names.
        yield* retention.run(store.retentionNow());
        const nextPass = yield* readBack(next.built);
        return { refused, head, gone, sameKeys, again, read, nextPass };
      }).pipe(Effect.provide(world.layer)),
    );
    expect(result.gone).toBe(true);
    expect(result.refused).toBe("CaptureRouteError:missing-objects");
    expect(result.head).toBe(chain.one.id);
    expect(result.sameKeys).toBe("CaptureRouteError:missing-objects");
    expect(result.again).toBe("ok");
    expect(result.read).toBe(`ok:original work ${wt}`);
    expect(result.nextPass).toBe(`ok:original work ${wt}`);
  });

  it(`${store.label}: a pass that finished first never lets a register revive what an overlapping pass is still deleting (review 2026-09-28 #1)`, async () => {
    const wt = WorktreeId.make(`wt-race-c-${process.pid}-${Date.now()}`);
    // Capture 0 under epoch 1; capture 1 under epoch 2 (a new executor); capture 2 is its
    // final, holding capture 0's tree again — it reuses the epoch-1 packs.
    const source = freshDir("overlap-source");
    fs.writeFileSync(path.join(source, "saved.txt"), `original work ${wt}`);
    const old = snapshotDirectory(source, captureKeys(wt, 1), { format: 2 });
    fs.writeFileSync(path.join(source, "saved.txt"), `new work ${wt}`);
    const fresh = snapshotDirectory(source, captureKeys(wt, 2), { format: 2 });
    const zero = buildManifest({
      worktreeId: wt,
      epoch: 1,
      n: 0,
      parent: null,
      kind: "auto",
      workspace: sectionOf(old),
    });
    const one = buildManifest({
      worktreeId: wt,
      epoch: 2,
      n: 1,
      parent: zero.id,
      kind: "auto",
      workspace: sectionOf(fresh),
    });
    const two = buildManifest({
      worktreeId: wt,
      epoch: 2,
      n: 2,
      parent: one.id,
      kind: "final",
      workspace: sectionOf(old),
    });
    let afterRetire: Effect.Effect<unknown> = Effect.void;
    const world = worldOf(store.repo(), {
      retention: (inner) => ({
        ...inner,
        // Pass A has condemned capture 0's packs and retired their rows; before it deletes a
        // byte, `afterRetire` runs (once).
        setPackState: (ids, state) =>
          inner.setPackState(ids, state).pipe(
            Effect.andThen(
              Effect.suspend(() => {
                const run = afterRetire;
                afterRetire = Effect.void;
                return run;
              }),
            ),
          ),
      }),
    });
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* uploadObjects(
          new Map([
            ...old.objects,
            ...fresh.objects,
            [zero.key, zero.bytes],
            [one.key, one.bytes],
            [two.key, two.bytes],
          ]),
        );
        yield* store.setup(wt);
        const repo = yield* CaptureChainsRepo;
        const register = yield* registerWith(wt);
        yield* register(zero);
        yield* repo.release(wt, 1);
        yield* repo.claim(wt, "executor", 20 * 86_400).pipe(Effect.orDie);
        yield* register(one);
        store.age();
        const retention = yield* CaptureRetention;
        const bucket = yield* BlobStore;
        let during = "";
        afterRetire = Effect.gen(function* () {
          // Pass B sees the retired rows as untracked epoch-1 objects, deletes them and
          // settles their tombstones. The executor uploads them again and registers its
          // final: pass A still holds its claim, so the register is refused.
          yield* retention.run(store.retentionNow());
          yield* uploadObjects(old.objects).pipe(
            Effect.provideService(BlobStore, bucket),
            Effect.orDie,
          );
          during = yield* outcome(register(two));
        });
        // Pass A resumes and deletes what it condemned.
        yield* retention.run(store.retentionNow());
        const headAfterA = (yield* repo.headOf(wt))?.head?.id;
        // Pass A is done: the same keys stay refused; the content under a new generation lands
        // and reads back.
        yield* uploadObjects(old.objects);
        const sameKeys = yield* outcome(register(two));
        const next = renamed(two, generationOf(wt, 2, 1, `original work ${wt}`));
        yield* uploadObjects(next.objects);
        const again = yield* outcome(register(next.built));
        const read = yield* readBack(next.built);
        yield* retention.run(store.retentionNow());
        const nextPass = yield* readBack(next.built);
        const head = (yield* repo.headOf(wt))?.head?.id;
        return { during, headAfterA, sameKeys, again, read, nextPass, head, nextId: next.built.id };
      }).pipe(Effect.provide(world.layer)),
    );
    expect(result.during).toBe("CaptureRouteError:missing-objects");
    expect(result.headAfterA).toBe(one.id);
    expect(result.sameKeys).toBe("CaptureRouteError:missing-objects");
    expect(result.again).toBe("ok");
    expect(result.read).toBe(`ok:original work ${wt}`);
    expect(result.nextPass).toBe(`ok:original work ${wt}`);
    expect(result.head).toBe(result.nextId);
  });

  it(`${store.label}: a delete that lands after its pass's claim lapsed reaches no registered capture (review 3 #2)`, async () => {
    const wt = WorktreeId.make(`wt-race-d-${process.pid}-${Date.now()}`);
    const source = freshDir("late-delete");
    fs.writeFileSync(path.join(source, "saved.txt"), `old unique work ${wt}`);
    const old = snapshotDirectory(source, captureKeys(wt, 1), { format: 2 });
    fs.writeFileSync(path.join(source, "saved.txt"), `new work ${wt}`);
    const fresh = snapshotDirectory(source, captureKeys(wt, 2), { format: 2 });
    const zero = buildManifest({
      worktreeId: wt,
      epoch: 1,
      n: 0,
      parent: null,
      kind: "auto",
      workspace: sectionOf(old),
    });
    const one = buildManifest({
      worktreeId: wt,
      epoch: 2,
      n: 1,
      parent: zero.id,
      kind: "auto",
      workspace: sectionOf(fresh),
    });
    const two = buildManifest({
      worktreeId: wt,
      epoch: 2,
      n: 2,
      parent: one.id,
      kind: "final",
      workspace: sectionOf(old),
    });
    const victim = old.packs[0] ?? "";
    let onRemove: Effect.Effect<unknown> = Effect.void;
    const world = worldOf(store.repo(), {}, (inner) => ({
      ...inner,
      // Pass A renewed its claim and sent the delete; the request pauses before it takes
      // effect (a worker pause, a slow store) for as long as `onRemove` runs.
      remove: (key) =>
        Effect.suspend(() => {
          if (key !== victim) return inner.remove(key);
          const run = onRemove;
          onRemove = Effect.void;
          return run.pipe(Effect.andThen(inner.remove(key)));
        }),
    }));
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* uploadObjects(
          new Map([
            ...old.objects,
            ...fresh.objects,
            [zero.key, zero.bytes],
            [one.key, one.bytes],
            [two.key, two.bytes],
          ]),
        );
        yield* store.setup(wt);
        const repo = yield* CaptureChainsRepo;
        const register = yield* registerWith(wt);
        yield* register(zero);
        yield* repo.release(wt, 1);
        yield* repo.claim(wt, "executor", 20 * 86_400).pipe(Effect.orDie);
        yield* register(one);
        store.age();
        const retention = yield* CaptureRetention;
        const bucket = yield* BlobStore;
        const next = renamed(two, generationOf(wt, 2, 1, `old unique work ${wt}`));
        let sameKeys = "";
        let generation = "";
        let whilePaused = "";
        onRemove = Effect.gen(function* () {
          // Pass B deletes the same objects and settles their tombstones; A's claim lapses.
          yield* retention.run(store.retentionNow());
          yield* store.lapseClaims();
          // The executor uploads the content again: at the old keys it is refused for good; under
          // a new generation it lands.
          yield* uploadObjects(old.objects);
          sameKeys = yield* outcome(register(two));
          yield* uploadObjects(next.objects);
          generation = yield* outcome(register(next.built));
          whilePaused = yield* readBack(next.built);
        }).pipe(Effect.provideService(BlobStore, bucket), Effect.orDie);
        // Pass A: its delete of the old key lands after all of that.
        yield* retention.run(store.retentionNow());
        const afterA = yield* readBack(next.built);
        const head = (yield* repo.headOf(wt))?.head?.id;
        return { sameKeys, generation, whilePaused, afterA, head, nextId: next.built.id };
      }).pipe(Effect.provide(world.layer)),
    );
    expect(result.sameKeys).toBe("CaptureRouteError:missing-objects");
    expect(result.generation).toBe("ok");
    expect(result.whilePaused).toBe(`ok:old unique work ${wt}`);
    expect(result.head).toBe(result.nextId);
    expect(result.afterA).toBe(`ok:old unique work ${wt}`);
  });
};

// ─── In memory ─────────────────────────────────────────────────────────────

describe("retention racing a register (in memory)", () => {
  let memory = makeMemoryCaptureStore();
  let time = 0;
  scenarios({
    label: "memory",
    repo: () => {
      memory = makeMemoryCaptureStore();
      time = 0;
      memory.clock.now = () => time;
      return memory.layer;
    },
    setup: (wt) =>
      Effect.gen(function* () {
        const repo = yield* CaptureChainsRepo;
        yield* repo.init(wt);
        yield* repo.claim(wt, "executor", 20 * 86_400).pipe(Effect.orDie);
      }),
    retentionNow: () => 10 * DAY,
    age: () => {
      time = 9 * DAY;
    },
    lapseClaims: () =>
      Effect.sync(() => {
        time += 2 * 60 * 60 * 1000;
      }),
  });
});

it("memory: a pass whose deletion claim lapsed deletes nothing more and leaves its tombstones undeleted", async () => {
  const wt = WorktreeId.make(`wt-race-lapse-${process.pid}`);
  const chain = chainOf(wt);
  const memory = makeMemoryCaptureStore();
  let time = 0;
  memory.clock.now = () => time;
  let afterRetire: Effect.Effect<unknown> = Effect.void;
  const world = worldOf(memory.layer, {
    retention: (inner) => ({
      ...inner,
      setPackState: (ids, state) =>
        inner.setPackState(ids, state).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              const run = afterRetire;
              afterRetire = Effect.void;
              return run;
            }),
          ),
        ),
    }),
  });
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      yield* uploadObjects(chain.objects);
      const repo = yield* CaptureChainsRepo;
      yield* repo.init(wt);
      yield* repo.claim(wt, "executor", 20 * 86_400).pipe(Effect.orDie);
      const register = yield* registerWith(wt);
      yield* register(chain.zero);
      yield* register(chain.one);
      time = 9 * DAY;
      // The pass stalls between the condemnation and its first delete past the claim's life.
      afterRetire = Effect.sync(() => {
        time += 2 * 60 * 60 * 1000;
      });
      const retention = yield* CaptureRetention;
      yield* retention.run(10 * DAY);
      const kept = chain.old.packs.every((key) => fs.existsSync(path.join(world.blobRoot, key)));
      const tombstones = [...memory.tombstones.values()].map((tombstone) => tombstone.deleted);
      // The next pass weighs the packs again, deletes them and settles their tombstones.
      yield* retention.run(time + DAY);
      return {
        kept,
        tombstones,
        nextGone: chain.old.packs.every((key) => !fs.existsSync(path.join(world.blobRoot, key))),
        nextTombstones: [...memory.tombstones.values()].map((tombstone) => tombstone.deleted),
      };
    }).pipe(Effect.provide(world.layer)),
  );
  expect(result.kept).toBe(true);
  expect(result.tombstones.length).toBeGreaterThan(0);
  expect(result.tombstones.every((deleted) => !deleted)).toBe(true);
  expect(result.nextGone).toBe(true);
  expect(result.nextTombstones.every((deleted) => deleted)).toBe(true);
});

// ─── Postgres ──────────────────────────────────────────────────────────────

const postgres = postgresTestConfig();
const ADMIN_URL = postgres.adminUrl;
const SCRATCH_DB = `mend_retention_race_test_${process.pid}_${Date.now()}`;
const scratchUrl = (() => {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${SCRATCH_DB}`;
  return url.toString();
})();
const adminLayer = PgClient.layer({ url: Redacted.make(ADMIN_URL) });
const withAdmin = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(adminLayer), Effect.scoped));
// The production client's name transforms (`@mend/db` `client.ts`).
const pgLayer = Layer.provideMerge(
  CaptureStoreReposLayer,
  MendDB.layer.pipe(
    Layer.provideMerge(
      PgClient.layer({
        url: Redacted.make(scratchUrl),
        transformResultNames: Str.snakeToCamel,
        transformQueryNames: Str.camelToSnake,
      }),
    ),
  ),
);
describe.skipIf(postgres.skip)("retention racing a register (Postgres)", () => {
  const PROJECT = ProjectId.make("proj-race");
  beforeAll(async () => {
    await withAdmin(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`CREATE DATABASE ${SCRATCH_DB}`);
      }),
    );
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        for (const [, migration] of Object.entries(migrations).toSorted(([a], [b]) =>
          a.localeCompare(b),
        )) {
          yield* migration;
        }
        yield* sql`
          INSERT INTO projects (id, name, organization_id, origin_url, store_path, default_branch)
          VALUES (${PROJECT}, 'race-fixture', (SELECT id FROM organizations LIMIT 1), NULL,
                  '/store/race-fixture/repo.git', 'main')`;
      }).pipe(Effect.provide(pgLayer), Effect.scoped),
    );
  });
  afterAll(async () => {
    await withAdmin(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`DROP DATABASE IF EXISTS ${SCRATCH_DB} WITH (FORCE)`);
      }),
    );
  });
  scenarios({
    label: "postgres",
    repo: () => pgLayer,
    setup: (wt) =>
      Effect.gen(function* () {
        const repo = yield* CaptureChainsRepo;
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO worktrees (id, project_id, name, directory, branch, base_sha)
            VALUES (${wt}, ${PROJECT}, ${wt}, ${wt}, ${`mend/wt/${wt}`}, ${"a".repeat(40)})`;
        }).pipe(Effect.provide(pgLayer), Effect.scoped, Effect.orDie);
        yield* repo.init(wt);
        yield* repo.claim(wt, "executor", 20 * 86_400).pipe(Effect.orDie);
      }),
    retentionNow: () => Date.now() + 10 * DAY,
    age: () => undefined,
    lapseClaims: () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE capture_deletion_claims SET expires_at = now() - interval '1 second'`;
      }).pipe(Effect.provide(pgLayer), Effect.scoped, Effect.orDie),
  });
});
