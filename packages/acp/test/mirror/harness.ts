import { Effect, FileSystem, Layer, Path, type Scope } from "effect";

import { runPass, type PassOutcome } from "../../src/mirror/reconcile.ts";
import { MirrorSource } from "../../src/mirror/source.ts";
import { emptyState, type MirrorFrom } from "../../src/mirror/state.ts";
import {
  type Folding,
  loadState,
  prepareStateDir,
  saveState,
  type StateDir,
  stateDirOf,
} from "../../src/mirror/store.ts";
import { copyCheckout, makeCheckout, NodeFiles, type TestCheckout } from "./folder.ts";
import { layerMemory, MemoryMend, SERVER, type Tree, WORKTREE } from "./memory-source.ts";

export interface PassOptions {
  readonly fileBytes?: number;
  readonly folding?: Folding;
  readonly stamp?: string;
}

export interface Harness {
  readonly checkout: TestCheckout;
  readonly dir: StateDir;
  /** One pass, as a copy that just started would run it: the state read back from disk. */
  readonly pass: (
    options?: PassOptions,
  ) => Effect.Effect<PassOutcome, unknown, FileSystem.FileSystem | Path.Path | MirrorSource>;
}

let stamps = 0;

/**
 * A checkout of `start`, its copy state for a session that started there, and a pass to run.
 * With `copyOf`, a checkout `makeCheckout(start)` already made is copied instead of made again.
 */
export const harness = (
  start: Tree,
  options: {
    readonly from?: MirrorFrom;
    readonly neverCopied?: ReadonlyArray<string>;
    readonly copyOf?: TestCheckout;
  } = {},
): Effect.Effect<Harness, unknown, FileSystem.FileSystem | Path.Path | Scope.Scope> =>
  Effect.gen(function* () {
    const paths = yield* Path.Path;
    const checkout = yield* options.copyOf === undefined
      ? makeCheckout(start)
      : copyCheckout(options.copyOf);
    const dir = stateDirOf(paths, checkout.gitDir);
    yield* prepareStateDir(dir);
    yield* saveState(
      dir,
      emptyState({
        server: SERVER,
        sessionId: "session-1",
        worktreeId: WORKTREE,
        from: options.from ?? "start",
        neverCopied: options.neverCopied ?? [],
      }),
    );
    const pass = (passOptions: PassOptions = {}) =>
      Effect.gen(function* () {
        const source = yield* MirrorSource;
        const loaded = yield* loadState(dir, "test");
        if (loaded._tag !== "Loaded")
          return yield* Effect.die(new Error(`state is ${loaded._tag}`));
        const listing = yield* source.changedFiles(WORKTREE, loaded.state.from);
        stamps += 1;
        return yield* runPass(
          {
            top: checkout.top,
            dir,
            worktreeId: WORKTREE,
            fileBytes: passOptions.fileBytes ?? 64 * 1024 * 1024,
            folding: passOptions.folding ?? { case: false, unicode: false },
            stamp: passOptions.stamp ?? `pass-${stamps}`,
          },
          loaded.state,
          listing,
        );
      });
    return { checkout, dir, pass };
  });

/** The memory Mend and the real file system, fresh for one test. */
export const world = (
  start: Tree,
  base?: Tree,
): Layer.Layer<MirrorSource | MemoryMend | FileSystem.FileSystem | Path.Path> =>
  Layer.mergeAll(layerMemory(base === undefined ? { start } : { start, base }), NodeFiles);
