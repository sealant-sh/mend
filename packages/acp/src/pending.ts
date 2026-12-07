import * as nodeFs from "node:fs";

import { Clock, Context, Duration, Effect, FileSystem, Layer, Option, Path } from "effect";

import {
  type PendingHandoff,
  PRIVATE_DIRECTORY,
  PRIVATE_FILE,
  Registry,
  RegistryError,
  registryDirectoryOf,
  type RegistryRow,
} from "./registry.ts";
import { AcpSettings } from "./settings.ts";

/**
 * A registry row whose first prompt's handoff is not over: its upload was never answered
 * (`sessionId` null), or Mend answered but the thread has sent no turn in the session yet.
 */
export type PendingRow = RegistryRow & { readonly pending: PendingHandoff };

/** The handoff Mend answered: the session it made or replayed. */
export interface Answer {
  readonly sessionId: string;
  readonly worktreeId: string | null;
}

/**
 * How long an unanswered handoff waits for its thread's next prompt. A person who stops a first
 * prompt sends the next one within seconds or minutes; a day also covers coming back the next
 * morning. Each kept bundle is at most the server's handoff limit (`MEND_BUDGET_BUNDLE_BYTES`,
 * 64 MiB by default), and there is one per thread whose process was killed mid-upload.
 */
export const PENDING_FOR = Duration.hours(24);

/** A bundle's file name, as `begin` writes it: nothing a row names can point outside the folder. */
const BUNDLE_NAME = /^[A-Za-z0-9._-]{1,240}\.bundle$/;

const isPending = (row: RegistryRow): row is PendingRow => row.pending !== undefined;

const logged = (what: string) => (error: RegistryError) =>
  Effect.logWarning(`mend acp could not ${what}`, error.message);

const make: Effect.Effect<
  PendingHandoffs["Service"],
  never,
  AcpSettings | Registry | FileSystem.FileSystem | Path.Path
> = Effect.gen(function* () {
  const settings = yield* AcpSettings;
  const registry = yield* Registry;
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const directory = registryDirectoryOf(settings.stateDirectory, paths);

  const failed = (operation: string) => (cause: unknown) =>
    new RegistryError({
      operation,
      message: `The session registry could not ${operation} under ${directory}`,
      cause,
    });

  const bundlePath = (row: PendingRow): Effect.Effect<string, RegistryError> =>
    BUNDLE_NAME.test(row.pending.bundle)
      ? Effect.succeed(paths.join(directory, row.pending.bundle))
      : Effect.fail(failed("name a bundle")(new Error(`unsafe bundle ${row.pending.bundle}`)));

  const removeBundle = (row: PendingRow) =>
    bundlePath(row).pipe(
      Effect.flatMap((file) =>
        fs.remove(file, { force: true }).pipe(Effect.mapError(failed("remove a bundle"))),
      ),
    );

  /** The row and its bundle: nothing of it reached Mend, or nothing of it is wanted any more. */
  const drop = (row: PendingRow) =>
    Effect.all([removeBundle(row), registry.remove(row.localId)], {
      concurrency: "unbounded",
      discard: true,
    }).pipe(Effect.catch(logged("drop an unanswered handoff")));

  const stale = (row: PendingRow) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const since = Date.parse(row.updatedAt);
      if (Number.isNaN(since) || now - since > Duration.toMillis(PENDING_FOR)) return true;
      const file = yield* bundlePath(row);
      return !(yield* fs.exists(file).pipe(Effect.mapError(failed("read a bundle"))));
    });

  const pendingOf = Effect.fn("PendingHandoffs.pendingOf")(function* (where: {
    readonly server: string;
    readonly cwd: string;
    readonly threadId: string;
  }) {
    const rows = yield* registry.list;
    const row = rows
      .filter(isPending)
      .find(
        (candidate) =>
          candidate.threadId === where.threadId &&
          candidate.server === where.server &&
          candidate.cwd === where.cwd,
      );
    if (row === undefined) return Option.none<PendingRow>();
    if (yield* stale(row)) {
      yield* drop(row);
      return Option.none<PendingRow>();
    }
    return Option.some(row);
  });

  const begin = Effect.fn("PendingHandoffs.begin")(function* (
    row: RegistryRow,
    pending: Omit<PendingHandoff, "bundle">,
    bundle: Uint8Array,
  ) {
    const written: PendingRow = {
      ...row,
      sessionId: null,
      worktreeId: null,
      pending: { ...pending, bundle: `${row.localId}.${crypto.randomUUID()}.bundle` },
    };
    const file = yield* bundlePath(written);
    yield* fs
      .makeDirectory(directory, { recursive: true, mode: PRIVATE_DIRECTORY })
      .pipe(
        Effect.andThen(fs.chmod(directory, PRIVATE_DIRECTORY)),
        Effect.mapError(failed("create its folder")),
      );
    // `wx`: the bundle is this attempt's alone, never one another writer left.
    yield* fs.writeFile(file, bundle, { flag: "wx", mode: PRIVATE_FILE }).pipe(
      Effect.andThen(registry.put(written)),
      Effect.onError(() => fs.remove(file, { force: true }).pipe(Effect.ignore)),
      Effect.mapError((error) =>
        error instanceof RegistryError ? error : failed("keep a bundle")(error),
      ),
    );
    return written;
  });

  /** The kept bundle, read only if it is a regular file there: no link is followed. */
  const bundleOf = Effect.fn("PendingHandoffs.bundleOf")(function* (row: PendingRow) {
    const file = yield* bundlePath(row);
    return yield* Effect.tryPromise({
      try: async (): Promise<Option.Option<Uint8Array>> => {
        let handle: nodeFs.promises.FileHandle;
        try {
          handle = await nodeFs.promises.open(
            file,
            nodeFs.constants.O_RDONLY | nodeFs.constants.O_NOFOLLOW,
          );
        } catch (error) {
          // Gone is an answer: the attempt has no bundle to send again.
          if (error instanceof Error && "code" in error && error.code === "ENOENT")
            return Option.none();
          throw error;
        }
        try {
          if (!(await handle.stat()).isFile()) throw new Error(`${file} is not a regular file`);
          return Option.some(new Uint8Array(await handle.readFile()));
        } finally {
          await handle.close();
        }
      },
      catch: failed("read a bundle"),
    });
  });

  const now = Clock.currentTimeMillis.pipe(Effect.map((ms) => new Date(ms).toISOString()));

  /** The attempt carried on under `localId`: the row moves there, its bundle stays. */
  const adopt = Effect.fn("PendingHandoffs.adopt")(function* (row: PendingRow, localId: string) {
    if (row.localId === localId) return row;
    const adopted: PendingRow = { ...row, localId, updatedAt: yield* now };
    yield* registry.put(adopted);
    yield* registry.remove(row.localId);
    return adopted;
  });

  /** Mend answered: the session goes in the row, which stays pending until the first turn. */
  const answered = Effect.fn("PendingHandoffs.answered")(function* (
    row: PendingRow,
    answer: Answer,
  ) {
    const written: PendingRow = {
      ...row,
      sessionId: answer.sessionId,
      worktreeId: answer.worktreeId,
      updatedAt: yield* now,
    };
    yield* registry.put(written);
    return written;
  });

  const settle = Effect.fn("PendingHandoffs.settle")(function* (localId: string) {
    const held = yield* registry
      .get(localId)
      .pipe(Effect.catch((error) => Effect.as(logged("read a session")(error), Option.none())));
    if (Option.isNone(held) || !isPending(held.value) || held.value.sessionId === null) return;
    const row = held.value;
    const { pending: _done, ...settled } = row;
    // The row first: a bundle goes only once a row that needs none stands.
    yield* registry
      .put({ ...settled, updatedAt: yield* now })
      .pipe(Effect.andThen(removeBundle(row)), Effect.catch(logged("clear an answered handoff")));
  });

  /**
   * Rows past `PENDING_FOR` or whose bundle is gone, and bundles no row names that are as old: a
   * thread that never came back, or a process killed between its bundle and its row.
   */
  const sweep = Effect.gen(function* () {
    const rows = yield* registry.list;
    const pending = rows.filter(isPending);
    const named = new Set(pending.map((row) => row.pending.bundle));
    yield* Effect.forEach(
      pending,
      (row) => Effect.flatMap(stale(row), (gone) => (gone ? drop(row) : Effect.void)),
      { discard: true },
    );
    if (!(yield* fs.exists(directory))) return;
    const at = yield* Clock.currentTimeMillis;
    const loose = (yield* fs.readDirectory(directory)).filter(
      (name) => BUNDLE_NAME.test(name) && !named.has(name),
    );
    yield* Effect.forEach(
      loose,
      (name) =>
        Effect.gen(function* () {
          const file = paths.join(directory, name);
          const info = yield* fs.stat(file);
          const modified = Option.getOrElse(info.mtime, () => new Date(at));
          if (at - modified.getTime() > Duration.toMillis(PENDING_FOR))
            yield* fs.remove(file, { force: true });
        }),
      { discard: true },
    );
  }).pipe(
    Effect.mapError(failed("sweep unanswered handoffs")),
    Effect.withSpan("PendingHandoffs.sweep"),
  );

  return PendingHandoffs.of({ pendingOf, begin, bundleOf, adopt, answered, settle, drop, sweep });
});

/**
 * First-prompt handoffs that are not over (ADR 0029, "The registry"). A tool that stops a prompt
 * early may kill `mend acp` while Mend makes the session, or stop it before the session's first
 * turn. So the attempt is recorded before the upload: its registry row, marked pending, and the
 * bundle beside it (`0600`, in the registry's `0700` folder). It stays pending until the first turn
 * reaches the session. The thread's next process finds it, copies the folder again at its cut
 * time, and continues the session when nothing changed, or starts afresh when the folder did. The
 * bundle is freed with the first turn, when the attempt is dropped, or by the sweep once it is
 * past `PENDING_FOR`.
 */
export class PendingHandoffs extends Context.Service<
  PendingHandoffs,
  {
    /**
     * The handoff this thread left unanswered in this folder on this server. One past
     * `PENDING_FOR`, or whose bundle is gone, is dropped and none is returned.
     */
    readonly pendingOf: (where: {
      readonly server: string;
      readonly cwd: string;
      readonly threadId: string;
    }) => Effect.Effect<Option.Option<PendingRow>, RegistryError>;
    /** Keep the bundle and mark the row pending, before the upload starts. */
    readonly begin: (
      row: RegistryRow,
      pending: Omit<PendingHandoff, "bundle">,
      bundle: Uint8Array,
    ) => Effect.Effect<PendingRow, RegistryError>;
    /** The kept bundle; none when it is gone. A link or a file of another kind fails. */
    readonly bundleOf: (row: PendingRow) => Effect.Effect<Option.Option<Uint8Array>, RegistryError>;
    /** Carry the attempt on under another local id: the row moves, the bundle stays. */
    readonly adopt: (row: PendingRow, localId: string) => Effect.Effect<PendingRow, RegistryError>;
    /** Record Mend's answer in the row, which stays pending until the session's first turn. */
    readonly answered: (
      row: PendingRow,
      answer: Answer,
    ) => Effect.Effect<PendingRow, RegistryError>;
    /**
     * The first turn reached the session: the row is written as an ordinary one, then the bundle
     * goes. A row with no answer recorded keeps its bundle. A failure is logged and keeps it too.
     */
    readonly settle: (localId: string) => Effect.Effect<void>;
    /** The row and its bundle go: nothing of it reached Mend. A failure is logged. */
    readonly drop: (row: PendingRow) => Effect.Effect<void>;
    readonly sweep: Effect.Effect<void, RegistryError>;
  }
>()("@mend/acp/PendingHandoffs") {
  static readonly layerNoDeps: Layer.Layer<
    PendingHandoffs,
    never,
    AcpSettings | Registry | FileSystem.FileSystem | Path.Path
  > = Layer.effect(PendingHandoffs, make);

  /** With the registry it keeps its rows in. */
  static readonly layer: Layer.Layer<
    PendingHandoffs,
    never,
    AcpSettings | FileSystem.FileSystem | Path.Path
  > = PendingHandoffs.layerNoDeps.pipe(Layer.provide(Registry.layer));
}
