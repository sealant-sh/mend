import * as fs from "node:fs";

import { Effect } from "effect";

/**
 * Descriptor-level file operations that do not block the event loop. `node:fs/promises` wraps a
 * descriptor in a `FileHandle`; the contained walks below need the number itself (they reach a
 * directory again through `/proc/self/fd/<n>/…`), so these are Node's callback forms as promises.
 */

const settle =
  <A>(resolve: (value: A) => void, reject: (error: unknown) => void) =>
  (error: NodeJS.ErrnoException | null, value: A): void => {
    if (error === null) resolve(value);
    else reject(error);
  };

const settleVoid =
  (resolve: () => void, reject: (error: unknown) => void) =>
  (error: NodeJS.ErrnoException | null): void => {
    if (error === null) resolve();
    else reject(error);
  };

/** `open(2)`: the descriptor's number. */
export const openFd = (file: fs.PathLike, flags: number | string, mode?: number): Promise<number> =>
  new Promise((resolve, reject) => fs.open(file, flags, mode, settle(resolve, reject)));

export const closeFd = (fd: number): Promise<void> =>
  new Promise((resolve, reject) => fs.close(fd, settleVoid(resolve, reject)));

/** Close a descriptor and say nothing if it was already closed: for finalizers. */
export const closeFdQuietly = (fd: number): Promise<void> => closeFd(fd).catch(() => undefined);

export const fstatFd = (fd: number): Promise<fs.Stats> =>
  new Promise((resolve, reject) => fs.fstat(fd, settle(resolve, reject)));

export const fstatFdBigint = (fd: number): Promise<fs.BigIntStats> =>
  new Promise((resolve, reject) =>
    fs.fstat(fd, { bigint: true }, (error, stats) => {
      if (error === null) resolve(stats);
      else reject(error);
    }),
  );

export const fsyncFd = (fd: number): Promise<void> =>
  new Promise((resolve, reject) => fs.fsync(fd, settleVoid(resolve, reject)));

export const fchmodFd = (fd: number, mode: number): Promise<void> =>
  new Promise((resolve, reject) => fs.fchmod(fd, mode, settleVoid(resolve, reject)));

export const fchownFd = (fd: number, uid: number, gid: number): Promise<void> =>
  new Promise((resolve, reject) => fs.fchown(fd, uid, gid, settleVoid(resolve, reject)));

export const ftruncateFd = (fd: number, length = 0): Promise<void> =>
  new Promise((resolve, reject) => fs.ftruncate(fd, length, settleVoid(resolve, reject)));

/** Write all of `bytes` at the descriptor's position, however many writes that takes. */
export const writeAllFd = async (fd: number, bytes: Uint8Array): Promise<void> => {
  let at = 0;
  while (at < bytes.length) {
    const written = await new Promise<number>((resolve, reject) =>
      fs.write(fd, bytes, at, bytes.length - at, null, (error, count) => {
        if (error === null) resolve(count);
        else reject(error);
      }),
    );
    at += written;
  }
};

/** Read up to `length` bytes at `position` into `buffer` at `offset`: how many arrived. */
export const readFd = (
  fd: number,
  buffer: Uint8Array,
  offset: number,
  length: number,
  position: number | null,
): Promise<number> =>
  new Promise((resolve, reject) =>
    fs.read(fd, buffer, offset, length, position, (error, count) => {
      if (error === null) resolve(count);
      else reject(error);
    }),
  );

/** The whole rest of a descriptor's content. */
export const readAllFd = async (fd: number): Promise<Buffer> => {
  const chunks: Array<Buffer> = [];
  for (;;) {
    const chunk = Buffer.alloc(64 * 1024);
    const count = await readFd(fd, chunk, 0, chunk.length, null);
    if (count === 0) return Buffer.concat(chunks);
    chunks.push(chunk.subarray(0, count));
  }
};

/** Whether something is at `candidate`, as `existsSync` answers (links followed). */
export const pathExists = (candidate: fs.PathLike): Promise<boolean> =>
  fs.promises.access(candidate).then(
    () => true,
    () => false,
  );

/** `lstat`, or undefined when nothing is there (`throwIfNoEntry: false`). */
export const lstatIfExists = (candidate: fs.PathLike): Promise<fs.Stats | undefined> =>
  fs.promises.lstat(candidate).catch((error: unknown) => {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    ) {
      return undefined;
    }
    throw error;
  });

/**
 * `dir` made (with its parents) for `use`, then removed with everything in it on every exit:
 * success, failure, defect or interruption. A make or remove that fails is a defect, as the
 * synchronous calls these replace were.
 */
export const withDirectory = <A, E, R>(
  dir: string,
  use: (dir: string) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.promise(() => fs.promises.mkdir(dir, { recursive: true })).pipe(Effect.as(dir)),
    use,
    () => Effect.promise(() => fs.promises.rm(dir, { recursive: true, force: true })),
  );

/** A whole file's bytes, read without blocking; a failed read is a defect. */
export const readBytes = (file: string): Effect.Effect<Uint8Array> =>
  Effect.promise(async () => new Uint8Array(await fs.promises.readFile(file)));
