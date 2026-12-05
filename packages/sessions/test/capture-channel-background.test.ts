import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { CaptureChainsRepo, CaptureSealsRepo } from "@mend/db";
import { ProjectId, WorktreeId } from "@mend/domain";
import { BlobStore, BlobStoreError, BlobStoreFsLive, captureKeys } from "@mend/store";
import { buildManifest, sectionOf, snapshotDirectory, uploadObjects } from "@mend/store/testing";
import { Deferred, Effect, Exit, FiberSet, Layer, Logger, LogLevel, Scope } from "effect";
import * as Context from "effect/Context";
import { afterAll, describe, expect, it } from "vitest";

import {
  CaptureChannel,
  CaptureChannelLive,
  CaptureUploadPolicyDefault,
} from "../src/capture-channel.ts";
import { makeSealJobs, type SealVerdict } from "../src/capture-channel/seal-jobs.ts";
import { CaptureRemotesOff } from "../src/capture-remotes.ts";
import { CaptureSourcesOff } from "../src/capture-sources.ts";
import { CaptureGitVerifierOff } from "../src/capture-verify.ts";
import { makeMemoryCaptureStore } from "./capture-store-memory.ts";

/**
 * The capture channel's background work — a register's pack warm-up, a seal's checks and its
 * recorder — runs in the channel's own fibers: each is interrupted when the channel's layer
 * closes, and one that ends for any other reason before it finishes says so in the log.
 */

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mend-capture-background-"));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
let dirs = 0;
const freshDir = (label: string) => {
  dirs += 1;
  const at = path.join(scratch, `${label}-${dirs}`);
  fs.mkdirSync(at, { recursive: true });
  return at;
};

interface Logged {
  readonly level: LogLevel.LogLevel;
  readonly message: string;
}

/** Every line logged under the returned layer, and a wait for the first one `matches` accepts. */
const recordLogs = () => {
  const lines: Array<Logged> = [];
  const waiters: Array<{
    readonly matches: (line: Logged) => boolean;
    readonly found: () => void;
  }> = [];
  const layer = Logger.layer([
    Logger.make(({ message, logLevel }) => {
      const line = {
        level: logLevel,
        message: Array.isArray(message) ? message.map(String).join(" ") : String(message),
      };
      lines.push(line);
      for (const waiter of waiters) if (waiter.matches(line)) waiter.found();
    }),
  ]);
  const logged = (matches: (line: Logged) => boolean) =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          if (lines.some(matches)) resolve();
          else waiters.push({ matches, found: resolve });
        }),
    ).pipe(Effect.timeout("10 seconds"));
  return { lines, layer, logged };
};

/**
 * What a whole read of a watched key does instead of reading: `stall` waits until interrupted,
 * `fail` answers as a store that is not answering (a 503).
 */
interface ReadFault {
  keys: ReadonlySet<string>;
  mode: "stall" | "fail";
  readonly reached: Deferred.Deferred<void>;
  interrupted: boolean;
}

const channelWorld = (fault: ReadFault) => {
  const memory = makeMemoryCaptureStore();
  const root = freshDir("blobs");
  const faulty = Layer.effect(
    BlobStore,
    Effect.map(BlobStore, (store) => ({
      ...store,
      get: (key: string) =>
        fault.keys.has(key)
          ? Deferred.succeed(fault.reached, undefined).pipe(
              Effect.andThen(
                fault.mode === "stall"
                  ? Effect.never.pipe(
                      Effect.onInterrupt(() =>
                        Effect.sync(() => {
                          fault.interrupted = true;
                        }),
                      ),
                    )
                  : Effect.fail(
                      new BlobStoreError({
                        operation: "get",
                        key,
                        cause: new Error("503 Service Unavailable"),
                      }),
                    ),
              ),
            )
          : store.get(key),
    })),
  ).pipe(Layer.provide(BlobStoreFsLive(root)));
  const channel = CaptureChannelLive.pipe(
    Layer.provide(memory.layer),
    Layer.provide(faulty),
    Layer.provide(CaptureGitVerifierOff),
    Layer.provide(CaptureSourcesOff),
    Layer.provide(CaptureRemotesOff),
    Layer.provide(CaptureUploadPolicyDefault),
  );
  return { channel, outside: Layer.merge(memory.layer, BlobStoreFsLive(root)) };
};

/**
 * Register one capture that seals nothing (an `auto` one) on a channel built in `channelScope`,
 * with every whole read of its content packs faulted: only its pack warm-up reads them whole.
 */
const registerWarmingUp = (
  fault: ReadFault,
  channel: Layer.Layer<CaptureChannel>,
  channelScope: Scope.Closeable,
  label: string,
) =>
  Effect.gen(function* () {
    const wt = WorktreeId.make(`wt-background-${label}`);
    const channelContext = yield* Layer.buildWithScope(channel, channelScope);
    const api = Context.get(channelContext, CaptureChannel).apiFor({
      worktreeId: wt,
      projectId: ProjectId.make("p"),
      executorId: "executor",
      footprintBytes: 0,
    });
    const repo = yield* CaptureChainsRepo;
    yield* repo.init(wt);
    const plan = yield* api.planGet({ epoch: 0, manifest_format: 2 });
    const source = freshDir(label);
    fs.writeFileSync(path.join(source, "saved.txt"), `work product of ${label}`);
    const snapshot = snapshotDirectory(source, captureKeys(wt, plan.epoch), { format: 2 });
    const built = buildManifest({
      worktreeId: wt,
      epoch: plan.epoch,
      n: 0,
      parent: null,
      workspace: sectionOf(snapshot),
    });
    yield* uploadObjects(new Map([...snapshot.objects, [built.key, built.bytes]]));
    expect(snapshot.packs.length).toBeGreaterThan(0);
    fault.keys = new Set(snapshot.packs);
    const registered = yield* api.register({
      worktree_id: wt,
      epoch: built.manifest.epoch,
      n: built.manifest.n,
      parent: built.manifest.parent,
      capture_id: built.id,
      manifest_key: built.key,
      manifest: built.manifest,
    });
    expect(registered.head_capture_id).toBe(built.id);
  });

const faultOf = (mode: ReadFault["mode"]): ReadFault => ({
  keys: new Set(),
  mode,
  reached: Deferred.makeUnsafe<void>(),
  interrupted: false,
});

describe("a register's pack warm-up runs in the channel's fibers", () => {
  it("is interrupted when the channel's layer closes", async () => {
    const fault = faultOf("stall");
    const world = channelWorld(fault);
    const logs = recordLogs();
    await Effect.runPromise(
      Effect.gen(function* () {
        const channelScope = yield* Scope.make();
        yield* registerWarmingUp(fault, world.channel, channelScope, "interrupted");
        // The register answered; its warm-up is still reading the pack.
        yield* Deferred.await(fault.reached).pipe(Effect.timeout("10 seconds"));
        expect(fault.interrupted).toBe(false);
        yield* Scope.close(channelScope, Exit.void).pipe(Effect.timeout("10 seconds"));
        expect(fault.interrupted).toBe(true);
      }).pipe(Effect.provide(Layer.merge(world.outside, logs.layer))),
    );
    // An interrupt is the channel closing, not a failure: nothing about the warm-up is logged.
    expect(logs.lines.filter((line) => line.message.includes("pack warm-up"))).toEqual([]);
  });

  it("logs a warm-up the store failed instead of dropping it", async () => {
    const fault = faultOf("fail");
    const world = channelWorld(fault);
    const logs = recordLogs();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const channelScope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(channelScope, Exit.void));
          yield* registerWarmingUp(fault, world.channel, channelScope, "failed");
          yield* logs.logged((line) => line.message.includes("pack warm-up"));
        }),
      ).pipe(Effect.provide(Layer.merge(world.outside, logs.layer))),
    );
    const warnings = logs.lines.filter((line) => line.message.includes("pack warm-up"));
    expect(warnings).toEqual([
      {
        level: "Warn",
        message:
          "capture channel: pack warm-up ended before every pack was verified · the seal checks read them again",
      },
    ]);
  });
});

describe("a seal job's checks and recorder run in the channel's fibers", () => {
  const record = {
    worktreeId: WorktreeId.make("wt-seal-job"),
    epoch: 1,
    captureId: "capture",
    n: 0,
    manifestKey: "captures/wt-seal-job/1/manifests/capture",
    names: [],
    seal: {
      executorId: "launch",
      holder: "executor",
      bootId: null,
      bootGeneration: null,
      observation: null,
    },
  };

  it("are interrupted when the channel closes, and the job still settles", async () => {
    const memory = makeMemoryCaptureStore();
    const logs = recordLogs();
    let interrupted = false;
    const settled = await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* CaptureSealsRepo;
        const channelScope = yield* Scope.make();
        const fibers = yield* FiberSet.make().pipe(Scope.provide(channelScope));
        const seals = makeSealJobs(repo, fibers);
        const checks = Effect.never.pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              interrupted = true;
            }),
          ),
        );
        const job = yield* seals.sealJobFor("seal-job", checks, true, { captureId: "capture" });
        yield* seals.recordWhenChecked(job, record);
        expect(yield* FiberSet.size(fibers)).toBe(2);
        yield* Scope.close(channelScope, Exit.void).pipe(Effect.timeout("10 seconds"));
        expect(interrupted).toBe(true);
        return yield* Deferred.await(job.settled).pipe(Effect.timeout("10 seconds"));
      }).pipe(Effect.provide(Layer.merge(memory.layer, logs.layer))),
    );
    // Interrupted checks conclude nothing: the job settles `unavailable`, asked again later.
    expect(settled.problems).toEqual([]);
    expect(settled.unavailable?.length).toBe(1);
    expect(memory.seals.size).toBe(0);
    expect(logs.lines.filter((line) => line.level === "Error")).toEqual([]);
    expect(logs.lines.filter((line) => line.message.includes("verified but not recorded"))).toEqual(
      [],
    );
  });

  it("logs checks that died, and settles their job unavailable", async () => {
    const memory = makeMemoryCaptureStore();
    const logs = recordLogs();
    const verdict: SealVerdict = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* CaptureSealsRepo;
          const seals = makeSealJobs(repo, yield* FiberSet.make());
          const job = yield* seals.sealJobFor(
            "seal-job",
            Effect.die(new Error("a bug in the checks")),
            true,
            { captureId: "capture" },
          );
          return yield* Deferred.await(job.verdict).pipe(Effect.timeout("10 seconds"));
        }),
      ).pipe(Effect.provide(Layer.merge(memory.layer, logs.layer))),
    );
    expect(verdict.problems).toEqual([]);
    expect(verdict.unavailable?.[0]).toContain("a bug in the checks");
    expect(logs.lines.filter((line) => line.level === "Error")).toEqual([
      { level: "Error", message: "capture channel: seal checks died · concluded nothing" },
    ]);
  });
});
