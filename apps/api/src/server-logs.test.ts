import { appendFile, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ServerLogReader, servicesOf } from "./server-logs.ts";

const record = (time: string, service: string, message: string) =>
  `${JSON.stringify({ time, service, stream: "stdout", level: "info", message })}\n`;

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "mend-server-logs-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("ServerLogReader", () => {
  it("sends the latest records of every process, oldest first, the file before included", async () => {
    await writeFile(
      path.join(dir, "sealant-worker.1.jsonl"),
      record("2026-12-25T10:00:00.000Z", "sealant-worker", "older"),
    );
    await writeFile(
      path.join(dir, "sealant-worker.jsonl"),
      record("2026-12-25T10:00:02.000Z", "sealant-worker", "newer"),
    );
    await writeFile(
      path.join(dir, "mend-api.jsonl"),
      record("2026-12-25T10:00:01.000Z", "mend-api", "between") + "not json\n",
    );
    const reader = new ServerLogReader(dir, ["sealant-worker", "mend-api"]);
    expect((await reader.backlog(10)).map((line) => line.message)).toEqual([
      "older",
      "between",
      "newer",
    ]);
    expect((await reader.backlog(2)).map((line) => line.message)).toEqual(["between", "newer"]);
  });

  it("follows new records, a half-written one, a rotation and a process that starts later", async () => {
    const worker = path.join(dir, "sealant-worker.jsonl");
    await writeFile(worker, record("2026-12-25T10:00:00.000Z", "sealant-worker", "first"));
    const reader = new ServerLogReader(dir, ["sealant-worker", "mend-web"]);
    expect(await reader.backlog(10)).toHaveLength(1);
    expect(await reader.poll()).toEqual([]);

    const second = record("2026-12-25T10:00:01.000Z", "sealant-worker", "second");
    await appendFile(worker, second.slice(0, 20));
    expect(await reader.poll()).toEqual([]);
    await appendFile(worker, second.slice(20));
    expect((await reader.poll()).map((line) => line.message)).toEqual(["second"]);

    // The supervisor rotates after one more record lands in the old file.
    await appendFile(worker, record("2026-12-25T10:00:02.000Z", "sealant-worker", "third"));
    await rename(worker, path.join(dir, "sealant-worker.1.jsonl"));
    await writeFile(worker, record("2026-12-25T10:00:03.000Z", "sealant-worker", "fourth"));
    await writeFile(
      path.join(dir, "mend-web.jsonl"),
      record("2026-12-25T10:00:04.000Z", "mend-web", "web up"),
    );
    expect((await reader.poll()).map((line) => line.message)).toEqual([
      "third",
      "fourth",
      "web up",
    ]);
    expect(await reader.poll()).toEqual([]);
  });

  it("reads a file started afresh from its start", async () => {
    const api = path.join(dir, "mend-api.jsonl");
    await writeFile(api, record("2026-12-25T10:00:00.000Z", "mend-api", "a long first record"));
    const reader = new ServerLogReader(dir, ["mend-api"]);
    await reader.backlog(10);
    await rm(api);
    await writeFile(api, record("2026-12-25T11:00:00.000Z", "mend-api", "again"));
    expect((await reader.poll()).map((line) => line.message)).toEqual(["again"]);
  });
});

describe("servicesOf", () => {
  it("reads the named processes, and every one when it names none it knows", () => {
    expect(servicesOf("sealant-worker, mend-api")).toEqual(["mend-api", "sealant-worker"]);
    expect(servicesOf("nope")).toHaveLength(8);
    expect(servicesOf(null)).toHaveLength(8);
  });
});
