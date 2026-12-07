import { createHash } from "node:crypto";

import {
  ObservationStamp,
  WorktreeChangedFile,
  WorktreeChangedFiles,
  WorktreeSkippedFile,
} from "@mend/api-contracts";
import { Context, Effect, Layer, PubSub, Ref, Stream } from "effect";

import {
  MirrorSource,
  NoCaptureYet,
  RawBusy,
  RawMissing,
  RawPreparing,
  RawTooLarge,
  type SourceEvent,
  SourceUnavailable,
  WorktreeGone,
} from "../../src/mirror/source.ts";

/**
 * A faithful in-memory Mend for the live copy's tests: a worktree's start tree, its base tree, and
 * a chain of captures; the listing diffs the latest capture against `start` or `base` the way
 * `GET /changed-files` does, and `raw` serves bytes pinned to a capture. Each test scripts it
 * through the `MemoryMend` control service.
 */

export type MemoryEntry =
  | { readonly kind: "file"; readonly bytes: Uint8Array; readonly executable?: boolean }
  | { readonly kind: "link"; readonly target: string };

export type Tree = ReadonlyMap<string, MemoryEntry>;

/** What a raw read does instead of answering, once each, in order, for one path. */
export type RawScript = "preparing" | "busy" | "too-large" | "missing" | "unreachable" | "corrupt";

const encoder = new TextEncoder();

export const file = (text: string, executable = false): MemoryEntry => ({
  kind: "file",
  bytes: encoder.encode(text),
  executable,
});
export const link = (target: string): MemoryEntry => ({ kind: "link", target });

export const treeOf = (entries: Record<string, MemoryEntry>): Tree =>
  new Map(Object.entries(entries));

/** Git's blob id, worked out here independently of the code under test. */
export const gitBlobId = (bytes: Uint8Array): string =>
  createHash("sha1").update(`blob ${bytes.byteLength}\u0000`).update(bytes).digest("hex");

const bytesOf = (entry: MemoryEntry): Uint8Array =>
  entry.kind === "file" ? entry.bytes : encoder.encode(entry.target);

const modeOf = (entry: MemoryEntry): "100644" | "100755" | "120000" =>
  entry.kind === "link" ? "120000" : entry.executable === true ? "100755" : "100644";

const sameEntry = (a: MemoryEntry, b: MemoryEntry): boolean =>
  modeOf(a) === modeOf(b) && gitBlobId(bytesOf(a)) === gitBlobId(bytesOf(b));

interface Capture {
  readonly id: string;
  readonly n: number;
  readonly tree: Tree;
}

interface World {
  readonly worktreeId: string;
  readonly baseSha: string;
  readonly start: Tree;
  readonly base: Tree;
  readonly captures: ReadonlyArray<Capture>;
  /** Paths the server lists as skipped, with the reason. */
  readonly skipped: ReadonlyArray<{
    readonly path: string;
    readonly reason: "gitlink" | "path" | "link";
  }>;
  readonly truncated: boolean;
  /** Raw reads that misbehave, by path, in order. */
  readonly rawScripts: ReadonlyMap<string, ReadonlyArray<RawScript>>;
  readonly unreachable: boolean;
  readonly gone: boolean;
  /** Every listing read, for tests that count passes. */
  readonly listings: number;
  /** Called with each listing before it answers: a test can hold a pass there. */
  readonly listingGate: Effect.Effect<void>;
}

/** The control side of the memory server. */
export class MemoryMend extends Context.Service<
  MemoryMend,
  {
    /** Registers a new capture of the session's files and announces it. */
    readonly capture: (tree: Tree) => Effect.Effect<string>;
    readonly script: (path: string, steps: ReadonlyArray<RawScript>) => Effect.Effect<void>;
    readonly update: (f: (world: World) => World) => Effect.Effect<void>;
    readonly announce: (event: SourceEvent) => Effect.Effect<void>;
    readonly world: Effect.Effect<World>;
  }
>()("@mend/acp/test/mirror/MemoryMend") {}

export const WORKTREE = "wt-1";
export const SERVER = "http://mend.test";

const listingOf = (
  world: World,
  from: "start" | "base",
  capture: Capture,
): WorktreeChangedFiles => {
  const before = from === "start" ? world.start : world.base;
  const after = capture.tree;
  const paths = [...new Set([...before.keys(), ...after.keys()])].toSorted();
  const files: Array<WorktreeChangedFile> = [];
  for (const path of paths) {
    const was = before.get(path);
    const now = after.get(path);
    if (was !== undefined && now !== undefined && sameEntry(was, now)) continue;
    if (now === undefined && was === undefined) continue;
    files.push(
      new WorktreeChangedFile({
        path,
        status: was === undefined ? "added" : now === undefined ? "deleted" : "modified",
        mode: now === undefined ? null : modeOf(now),
        size: now === undefined ? null : bytesOf(now).byteLength,
        blob: now === undefined ? null : gitBlobId(bytesOf(now)),
        previousBlob: was === undefined ? null : gitBlobId(bytesOf(was)),
        linkTarget: now?.kind === "link" ? now.target : null,
      }),
    );
  }
  return new WorktreeChangedFiles({
    observation: new ObservationStamp({
      state: "observed",
      source: "capture",
      captureN: capture.n,
      captureId: capture.id,
      seq: String(capture.n),
      partial: false,
      observedAt: new Date(0).toISOString(),
      label: `capture ${capture.n}`,
    }),
    from,
    files,
    skipped: world.skipped.map((skipped) => new WorktreeSkippedFile(skipped)),
    truncated: world.truncated,
  });
};

export interface MemoryOptions {
  readonly start: Tree;
  /** The worktree it serves; `WORKTREE` when not given. */
  readonly worktreeId?: string;
  readonly base?: Tree;
  readonly baseSha?: string;
}

/** A memory Mend whose worktree starts from `start` and has no capture yet. */
export const layerMemory = (options: MemoryOptions): Layer.Layer<MirrorSource | MemoryMend> =>
  Layer.effectContext(
    Effect.gen(function* () {
      const world = yield* Ref.make<World>({
        worktreeId: options.worktreeId ?? WORKTREE,
        baseSha: options.baseSha ?? "0".repeat(40),
        start: options.start,
        base: options.base ?? options.start,
        captures: [],
        skipped: [],
        truncated: false,
        rawScripts: new Map(),
        unreachable: false,
        gone: false,
        listings: 0,
        listingGate: Effect.void,
      });
      const events = yield* PubSub.unbounded<SourceEvent>();

      const check = (worktreeId: string) =>
        Effect.gen(function* () {
          const now = yield* Ref.get(world);
          if (now.gone || worktreeId !== now.worktreeId)
            return yield* new WorktreeGone({ worktreeId });
          if (now.unreachable)
            return yield* new SourceUnavailable({
              operation: "listing",
              message: "Mend did not answer",
            });
          return now;
        });

      const source = MirrorSource.of({
        server: Effect.succeed(SERVER),
        changedFiles: (worktreeId, from) =>
          Effect.gen(function* () {
            const now = yield* check(worktreeId);
            yield* Ref.update(world, (w) => ({ ...w, listings: w.listings + 1 }));
            yield* now.listingGate;
            const latest = (yield* Ref.get(world)).captures.at(-1);
            if (latest === undefined) return yield* new NoCaptureYet({ worktreeId });
            return listingOf(yield* Ref.get(world), from, latest);
          }),
        raw: (worktreeId, path, captureId) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const now = yield* check(worktreeId).pipe(
                Effect.catchTag("WorktreeGone", () => Effect.fail(new RawMissing())),
              );
              const steps = now.rawScripts.get(path) ?? [];
              const step = steps[0];
              if (step !== undefined)
                yield* Ref.update(world, (w) => ({
                  ...w,
                  rawScripts: new Map([...w.rawScripts, [path, steps.slice(1)]]),
                }));
              switch (step) {
                case "preparing":
                  return yield* new RawPreparing();
                case "busy":
                  return yield* new RawBusy();
                case "too-large":
                  return yield* new RawTooLarge();
                case "missing":
                  return yield* new RawMissing();
                case "unreachable":
                  return yield* new SourceUnavailable({
                    operation: "raw",
                    message: "Mend did not answer",
                  });
              }
              const capture = now.captures.find((c) => c.id === captureId);
              const entry = capture?.tree.get(path);
              if (entry === undefined || entry.kind !== "file") return yield* new RawMissing();
              const bytes = step === "corrupt" ? encoder.encode(`not ${path}`) : entry.bytes;
              // Two chunks, as a network would.
              const half = Math.floor(bytes.byteLength / 2);
              return Stream.make(bytes.slice(0, half), bytes.slice(half));
            }),
          ),
        baseSha: (worktreeId) => check(worktreeId).pipe(Effect.map((now) => now.baseSha)),
        events: Stream.fromPubSub(events),
      });

      const control = MemoryMend.of({
        capture: (tree) =>
          Effect.gen(function* () {
            const now = yield* Ref.get(world);
            const n = now.captures.length + 1;
            const id = createHash("sha256").update(`capture ${n}`).digest("hex");
            yield* Ref.set(world, { ...now, captures: [...now.captures, { id, n, tree }] });
            yield* PubSub.publish(events, { _tag: "Capture", worktreeId: now.worktreeId });
            return id;
          }),
        script: (path, steps) =>
          Ref.update(world, (w) => ({
            ...w,
            rawScripts: new Map([...w.rawScripts, [path, steps]]),
          })),
        update: (f) => Ref.update(world, f),
        announce: (event) => PubSub.publish(events, event).pipe(Effect.asVoid),
        world: Ref.get(world),
      });

      return Context.make(MirrorSource, source).pipe(Context.add(MemoryMend, control));
    }),
  );
