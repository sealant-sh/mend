import { open, stat } from "node:fs/promises";
import * as path from "node:path";

import {
  SERVER_LOG_SERVICES,
  ServerLogLine,
  type ServerLogService,
} from "@mend/api-contracts/server-log-events";
import { Schema } from "effect";

/**
 * Reads what the bundle's supervisor keeps of each process's output (`scripts/bundle-log-capture.mjs`):
 * `<dir>/<process>.jsonl`, and the file before it, `<process>.1.jsonl`, once the first filled up.
 * The supervisor writes, rotates and starts each file afresh; this only reads, and follows a file
 * across a rotation without losing or repeating a record.
 */

const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(ServerLogLine));

/** Where one process's file has been read to. */
interface Cursor {
  /** The inode read last, 0 before the file existed. */
  ino: number;
  /** Bytes of it already read. */
  offset: number;
  /** The end of a record not yet written whole. */
  partial: string;
}

const currentFile = (dir: string, service: ServerLogService) => path.join(dir, `${service}.jsonl`);
const rotatedFile = (dir: string, service: ServerLogService) =>
  path.join(dir, `${service}.1.jsonl`);

const statOrNull = (file: string) => stat(file).catch(() => null);

/** The bytes of `file` from `from` to `to`, as text; empty when it is gone. */
const readRange = async (file: string, from: number, to: number): Promise<string> => {
  if (to <= from) return "";
  const handle = await open(file, "r").catch(() => null);
  if (handle === null) return "";
  try {
    const buffer = Buffer.alloc(to - from);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, from);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
};

/** Whole records of `text` after `cursor.partial`; the unfinished end is kept in the cursor. */
const recordsOf = (cursor: Cursor, text: string): Array<ServerLogLine> => {
  const lines = (cursor.partial + text).split("\n");
  cursor.partial = lines.pop() ?? "";
  const records: Array<ServerLogLine> = [];
  for (const line of lines) {
    if (line === "") continue;
    const decoded = decodeLine(line);
    if (decoded._tag === "Some") records.push(decoded.value);
  }
  return records;
};

/** Oldest first; records of one time keep the order they were read in. */
const byTime = (records: Array<ServerLogLine>): Array<ServerLogLine> =>
  records
    .map((record, index) => ({ record, index }))
    .toSorted((a, b) => a.record.time.localeCompare(b.record.time) || a.index - b.index)
    .map(({ record }) => record);

/** The processes `?service=` names, comma-separated; every one when it names none it knows. */
export const servicesOf = (text: string | null): ReadonlyArray<ServerLogService> => {
  if (text === null || text.trim() === "") return SERVER_LOG_SERVICES;
  const wanted = new Set(text.split(",").map((each) => each.trim()));
  const known = SERVER_LOG_SERVICES.filter((service) => wanted.has(service));
  return known.length === 0 ? SERVER_LOG_SERVICES : known;
};

/**
 * One reader of the kept output of some processes: `backlog` once, for the latest records kept,
 * then `poll` for each record written since. Never throws for a file that is missing, rotated or
 * cut short: a process that has printed nothing yet has no file, and is read once it does.
 */
export class ServerLogReader {
  readonly #dir: string;
  readonly #services: ReadonlyArray<ServerLogService>;
  readonly #cursors = new Map<ServerLogService, Cursor>();

  constructor(dir: string, services: ReadonlyArray<ServerLogService>) {
    this.#dir = dir;
    this.#services = services;
  }

  /** The last `limit` records kept, of every process read, oldest first. */
  async backlog(limit: number): Promise<Array<ServerLogLine>> {
    const all: Array<ServerLogLine> = [];
    for (const service of this.#services) {
      const cursor: Cursor = { ino: 0, offset: 0, partial: "" };
      this.#cursors.set(service, cursor);
      const current = await statOrNull(currentFile(this.#dir, service));
      if (current === null) continue;
      const records = recordsOf(
        cursor,
        await readRange(currentFile(this.#dir, service), 0, current.size),
      );
      cursor.ino = current.ino;
      cursor.offset = current.size;
      // The file before it only when this one holds too few: it can be 2 MiB more to read.
      if (records.length < limit) {
        const rotated = await statOrNull(rotatedFile(this.#dir, service));
        if (rotated !== null) {
          const before: Cursor = { ino: 0, offset: 0, partial: "" };
          all.push(
            ...recordsOf(before, await readRange(rotatedFile(this.#dir, service), 0, rotated.size)),
          );
        }
      }
      all.push(...records);
    }
    const ordered = byTime(all);
    return ordered.length > limit ? ordered.slice(-limit) : ordered;
  }

  /** Every record written since the last read, oldest first. */
  async poll(): Promise<Array<ServerLogLine>> {
    const all: Array<ServerLogLine> = [];
    for (const service of this.#services) {
      const cursor = this.#cursors.get(service) ?? { ino: 0, offset: 0, partial: "" };
      this.#cursors.set(service, cursor);
      const file = currentFile(this.#dir, service);
      const current = await statOrNull(file);
      if (current === null) continue;
      if (cursor.ino !== 0 && current.ino !== cursor.ino) {
        // Rotated: the file read so far is now `.1`; finish it, then read the new one whole.
        const rotated = await statOrNull(rotatedFile(this.#dir, service));
        if (rotated !== null && rotated.ino === cursor.ino) {
          all.push(
            ...recordsOf(
              cursor,
              await readRange(rotatedFile(this.#dir, service), cursor.offset, rotated.size),
            ),
          );
        }
        cursor.partial = "";
        cursor.offset = 0;
      } else if (current.size < cursor.offset) {
        // Started afresh (the container restarted the supervisor): read it from its start.
        cursor.partial = "";
        cursor.offset = 0;
      }
      cursor.ino = current.ino;
      if (current.size > cursor.offset) {
        all.push(...recordsOf(cursor, await readRange(file, cursor.offset, current.size)));
        cursor.offset = current.size;
      }
    }
    return byTime(all);
  }
}
