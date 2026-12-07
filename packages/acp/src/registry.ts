import { Context, Effect, FileSystem, Layer, Option, Path, Schema } from "effect";

import { AcpSettings } from "./settings.ts";

/** One ACP session this machine opened: what `mend acp sessions` lists. */
export const RegistryRow = Schema.Struct({
  /** The id the tool knows the session by. */
  localId: Schema.String,
  /** The Mend session, once the first prompt made it or a load named it. */
  sessionId: Schema.NullOr(Schema.String),
  worktreeId: Schema.NullOr(Schema.String),
  /** The Mend server's URL. */
  server: Schema.String,
  /** The tool's folder. */
  cwd: Schema.String,
  /** The tool's own thread id (`BB_THREAD_ID`, `PASEO_AGENT_ID`), when it passed one. */
  threadId: Schema.NullOr(Schema.String),
  /** `--client`: the tool that started `mend acp`. */
  client: Schema.NullOr(Schema.String),
  harness: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type RegistryRow = typeof RegistryRow.Type;

const decodeRow = Schema.decodeUnknownOption(Schema.fromJsonString(RegistryRow));

/** The registry's folder could not be read or written. */
export class RegistryError extends Schema.TaggedError<RegistryError>()("RegistryError", {
  operation: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

/** A local id: never a Mend session id, so a load can tell the two apart. */
export const LOCAL_PREFIX = "mend-acp-";

/** A local id names a file: anything else in one is refused rather than escaping the folder. */
const SAFE_ID = /^[A-Za-z0-9._-]{1,200}$/;

/** Whether `id` can name a row: a row's file is named by it, so no other id has one. */
export const isRegistryId = (id: string): boolean => SAFE_ID.test(id) && id !== "." && id !== "..";

/**
 * The server a row names, without the user name or password a login URL may carry: rows are
 * files on disk, and a server is compared by where it is, never by who signed in to it.
 */
export const registryServerOf = (url: string): string => {
  try {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    return parsed.href.replace(/\/$/, "");
  } catch {
    return url;
  }
};

const PRIVATE_DIRECTORY = 0o700;
const PRIVATE_FILE = 0o600;

const make: Effect.Effect<
  Registry["Service"],
  never,
  AcpSettings | FileSystem.FileSystem | Path.Path
> = Effect.gen(function* () {
  const settings = yield* AcpSettings;
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const directory = paths.join(settings.stateDirectory, "sessions");

  const failed = (operation: string) => (cause: unknown) =>
    new RegistryError({
      operation,
      message: `The session registry could not ${operation} under ${directory}`,
      cause,
    });

  const fileOf = (localId: string) =>
    isRegistryId(localId)
      ? Effect.succeed(paths.join(directory, `${localId}.json`))
      : Effect.fail(failed("name a file")(new Error(`unsafe local id ${localId}`)));

  const put = Effect.fn("Registry.put")(function* (row: RegistryRow) {
    const file = yield* fileOf(row.localId);
    // Rows name this machine's sessions and folders: only their owner reads them.
    yield* fs
      .makeDirectory(directory, { recursive: true, mode: PRIVATE_DIRECTORY })
      .pipe(
        Effect.andThen(fs.chmod(directory, PRIVATE_DIRECTORY)),
        Effect.mapError(failed("create its folder")),
      );
    const temporary = paths.join(
      directory,
      `.${row.localId}.${process.pid}.${crypto.randomUUID()}.tmp`,
    );
    // `wx`: a temporary file is this writer's alone, never one another writer left.
    yield* fs
      .writeFileString(
        temporary,
        `${JSON.stringify({ ...row, server: registryServerOf(row.server) })}\n`,
        { flag: "wx", mode: PRIVATE_FILE },
      )
      .pipe(
        Effect.andThen(fs.rename(temporary, file)),
        Effect.onError(() => fs.remove(temporary).pipe(Effect.ignore)),
        Effect.mapError(failed("write a session")),
      );
  });

  const read = (file: string) =>
    fs.readFileString(file).pipe(
      Effect.map(decodeRow),
      // A row removed between the listing and the read is no row.
      Effect.catchTag("PlatformError", (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed(Option.none()) : Effect.fail(error),
      ),
    );

  const get = Effect.fn("Registry.get")(function* (localId: string) {
    const file = yield* fileOf(localId);
    return yield* read(file).pipe(Effect.mapError(failed("read a session")));
  });

  const list = Effect.gen(function* () {
    const exists = yield* fs.exists(directory);
    if (!exists) return [];
    const names = yield* fs.readDirectory(directory);
    const rows = yield* Effect.forEach(
      names.filter((name) => name.endsWith(".json") && !name.startsWith(".")),
      (name) => read(paths.join(directory, name)),
      // Small files on a local disk; a few at a time keeps the open handles few.
      { concurrency: 8 },
    );
    return rows
      .flatMap((row) => Option.toArray(row))
      .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }).pipe(Effect.mapError(failed("list sessions")), Effect.withSpan("Registry.list"));

  return Registry.of({ put, get, list });
});

/**
 * The ACP sessions this machine opened, under `$XDG_STATE_HOME/mend/acp/sessions/`: one file per
 * session, named by its local id. A write goes to a temporary file beside it and is renamed over
 * it, so a reader sees a row whole or not at all, and a writer that dies leaves only a temporary
 * file every reader skips. Each `mend acp` process writes only the rows of the sessions it holds,
 * so several run at once with no lock to wait on or leave behind; two writing one row (a thread
 * that joined another's session) each write a whole row, and the later one stands.
 */
export class Registry extends Context.Service<
  Registry,
  {
    readonly put: (row: RegistryRow) => Effect.Effect<void, RegistryError>;
    readonly get: (localId: string) => Effect.Effect<Option.Option<RegistryRow>, RegistryError>;
    /** Every row, newest first. A file that is not a row is skipped. */
    readonly list: Effect.Effect<ReadonlyArray<RegistryRow>, RegistryError>;
  }
>()("@mend/acp/Registry") {
  static readonly layer: Layer.Layer<
    Registry,
    never,
    AcpSettings | FileSystem.FileSystem | Path.Path
  > = Layer.effect(Registry, make);
}

/** The row of a thread that already has a Mend session in this folder on this server. */
export const rowOfThread = (
  rows: ReadonlyArray<RegistryRow>,
  where: { readonly server: string; readonly cwd: string; readonly threadId: string },
): RegistryRow | undefined =>
  rows.find(
    (row) =>
      row.threadId === where.threadId &&
      row.server === where.server &&
      row.cwd === where.cwd &&
      row.sessionId !== null,
  );
