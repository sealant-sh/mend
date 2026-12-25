import { open, stat } from "node:fs/promises";
import * as path from "node:path";

import { BUNDLE_LOG_DIR } from "./bundle-log-capture.mjs";

/**
 * Prints what the bundle keeps of its processes' output (`scripts/bundle-log-capture.mjs`), for
 * `mend server logs --service`, which runs it in the Mend container with `docker compose exec`:
 *
 *   node bundle-logs.mjs --service sealant-worker[,mend-api] --tail 100
 *   node bundle-logs.mjs --service sealant-worker --cursor '<json>'
 *
 * The first prints the last `--tail` records of those processes, oldest first; the second prints
 * the records written since the cursor. Each ends by writing the cursor to read on from to stderr,
 * on a line of its own (`CURSOR_PREFIX` and JSON), so following is a short run every second or so
 * and nothing is left running in the container when the caller stops.
 */

export const CURSOR_PREFIX = "mend-log-cursor ";

/** One record as a line: `2026-12-25T14:02:11.204Z sealant-worker warn the message`. */
export const formatRecord = (record) =>
  `${record.time} ${record.service} ${record.level} ${record.message}`;

const parse = (line) => {
  try {
    const record = JSON.parse(line);
    return typeof record?.time === "string" && typeof record?.message === "string"
      ? record
      : undefined;
  } catch {
    return undefined;
  }
};

const readRange = async (file, from, to) => {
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

/** Whole records of `text`; a record not yet written whole is left for the next read. */
const recordsOf = (text) => {
  const end = text.lastIndexOf("\n");
  if (end === -1) return { records: [], used: 0 };
  const records = text
    .slice(0, end)
    .split("\n")
    .map(parse)
    .filter((record) => record !== undefined);
  return { records, used: Buffer.byteLength(text.slice(0, end + 1)) };
};

const byTime = (records) =>
  records
    .map((record, index) => ({ record, index }))
    .sort((a, b) => a.record.time.localeCompare(b.record.time) || a.index - b.index)
    .map(({ record }) => record);

/**
 * The last `tail` records of `services`, and where each file was read to.
 *
 * @param {string} dir
 * @param {ReadonlyArray<string>} services
 * @param {number} tail
 */
export const readTail = async (dir, services, tail) => {
  const all = [];
  const cursor = {};
  for (const service of services) {
    const file = path.join(dir, `${service}.jsonl`);
    const current = await stat(file).catch(() => null);
    cursor[service] = { ino: current?.ino ?? 0, offset: 0 };
    if (current === null) continue;
    const { records, used } = recordsOf(await readRange(file, 0, current.size));
    cursor[service].offset = used;
    if (records.length < tail) {
      const rotated = path.join(dir, `${service}.1.jsonl`);
      const before = await stat(rotated).catch(() => null);
      if (before !== null) all.push(...recordsOf(await readRange(rotated, 0, before.size)).records);
    }
    all.push(...records);
  }
  const ordered = byTime(all);
  return { records: ordered.length > tail ? ordered.slice(-tail) : ordered, cursor };
};

/**
 * The records written since `cursor`, and the cursor after them. A file rotated since is read to
 * its end first; a file started afresh is read from its start.
 *
 * @param {string} dir
 * @param {ReadonlyArray<string>} services
 * @param {Record<string, { ino: number, offset: number }>} cursor
 */
export const readSince = async (dir, services, cursor) => {
  const all = [];
  const next = {};
  for (const service of services) {
    const file = path.join(dir, `${service}.jsonl`);
    let { ino = 0, offset = 0 } = cursor[service] ?? {};
    const current = await stat(file).catch(() => null);
    if (current === null) {
      next[service] = { ino, offset };
      continue;
    }
    if (ino !== 0 && current.ino !== ino) {
      const rotated = path.join(dir, `${service}.1.jsonl`);
      const before = await stat(rotated).catch(() => null);
      if (before !== null && before.ino === ino)
        all.push(...recordsOf(await readRange(rotated, offset, before.size)).records);
      offset = 0;
    } else if (current.size < offset) {
      offset = 0;
    }
    const { records, used } = recordsOf(await readRange(file, offset, current.size));
    all.push(...records);
    next[service] = { ino: current.ino, offset: offset + used };
  }
  return { records: byTime(all), cursor: next };
};

const argument = (args, name) => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};

if (import.meta.main) {
  const args = process.argv.slice(2);
  const services = (argument(args, "--service") ?? "")
    .split(",")
    .map((each) => each.trim())
    .filter((each) => /^[a-z0-9-]+$/.test(each));
  if (services.length === 0) {
    process.stderr.write(
      "usage: bundle-logs.mjs --service <name>[,<name>] [--tail N | --cursor JSON]\n",
    );
    process.exit(2);
  }
  const dir = process.env.MEND_BUNDLE_LOG_DIR?.trim() || BUNDLE_LOG_DIR;
  const cursorText = argument(args, "--cursor");
  const result =
    cursorText === undefined
      ? await readTail(dir, services, Math.max(1, Number(argument(args, "--tail") ?? "100") || 100))
      : await readSince(dir, services, JSON.parse(cursorText));
  if (result.records.length > 0)
    process.stdout.write(`${result.records.map(formatRecord).join("\n")}\n`);
  process.stderr.write(`${CURSOR_PREFIX}${JSON.stringify(result.cursor)}\n`);
}
