/**
 * Real pi (the 1.8.0 CLI this package develops against) in RPC mode, for integration tests: its own
 * HOME and agent folder in a temporary directory, the extensions given, and the fake `mend`.
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const PI_CLI = fileURLToPath(
  new URL("../node_modules/@earendil-works/pi-coding-agent/dist/cli.js", import.meta.url),
);
export const EXTENSION = fileURLToPath(new URL("../src/index.ts", import.meta.url));
export const PROBE = fileURLToPath(new URL("./fixtures/probe.ts", import.meta.url));
export const FAKE_MEND = fileURLToPath(new URL("./fake-mend.mjs", import.meta.url));

export interface PiRecord {
  readonly type: string;
  readonly [key: string]: unknown;
}

/** A scratch world: pi's home and agent folder, a folder to work in, the fake's files. */
export const scratch = (settings: object = {}) => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-mend-it-"));
  const agent = path.join(root, "home", "agent");
  mkdirSync(path.join(agent, "mend"), { recursive: true });
  mkdirSync(path.join(root, "work"), { recursive: true });
  writeFileSync(path.join(agent, "settings.json"), `${JSON.stringify(settings)}\n`);
  return {
    root,
    agent,
    work: path.join(root, "work"),
    log: path.join(root, "fake.log"),
    probeLog: path.join(root, "probe.log"),
    state: path.join(root, "fake-state.json"),
    alive: path.join(root, "alive"),
  };
};
export type Scratch = ReturnType<typeof scratch>;

export interface StartedPi {
  readonly child: ChildProcessWithoutNullStreams;
  readonly records: Array<PiRecord>;
  readonly send: (record: object) => void;
  /** The first record from now on that `match` accepts; rejects after `ms`. */
  readonly next: (match: (record: PiRecord) => boolean, ms?: number) => Promise<PiRecord>;
  /** Send a prompt and wait for pi to settle, unless the command handled it. */
  readonly run: (message: string, ms?: number) => Promise<ReadonlyArray<PiRecord>>;
  readonly exited: Promise<number | null>;
}

export const startPi = (
  world: Scratch,
  options: {
    readonly extensions: ReadonlyArray<string>;
    readonly args?: ReadonlyArray<string>;
    readonly env?: Readonly<Record<string, string>>;
    /** A folder pi keeps its session file in; without one, pi keeps none. */
    readonly sessionDir?: string;
  },
): StartedPi => {
  const child = spawn(
    process.execPath,
    [
      PI_CLI,
      "--mode",
      "rpc",
      ...(options.sessionDir === undefined
        ? ["--no-session"]
        : ["--session-dir", options.sessionDir]),
      ...options.extensions.flatMap((extension) => ["-e", extension]),
      ...(options.args ?? []),
    ],
    {
      cwd: world.work,
      env: {
        ...process.env,
        HOME: path.join(world.root, "home"),
        PI_CODING_AGENT_DIR: world.agent,
        PI_OFFLINE: "1",
        PI_SKIP_VERSION_CHECK: "1",
        PI_TELEMETRY: "0",
        PI_MEND_COMMAND: FAKE_MEND,
        FAKE_MEND_LOG: world.log,
        FAKE_MEND_STATE: world.state,
        FAKE_MEND_ALIVE_DIR: world.alive,
        PROBE_LOG: world.probeLog,
        ...options.env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const records: Array<PiRecord> = [];
  const listeners = new Set<(record: PiRecord) => void>();
  let buffered = "";
  child.stdout.on("data", (chunk: Buffer) => {
    buffered += chunk.toString("utf8");
    let at = buffered.indexOf("\n");
    while (at !== -1) {
      const line = buffered.slice(0, at);
      buffered = buffered.slice(at + 1);
      at = buffered.indexOf("\n");
      try {
        const parsed: unknown = JSON.parse(line);
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          "type" in parsed &&
          typeof parsed.type === "string"
        ) {
          const record: PiRecord = { ...parsed, type: parsed.type };
          records.push(record);
          for (const listener of listeners) listener(record);
        }
      } catch {
        // Not a record.
      }
    }
  });
  child.stderr.on("data", () => undefined);
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  const send = (record: object) => child.stdin.write(`${JSON.stringify(record)}\n`);
  const next = (match: (record: PiRecord) => boolean, ms = 30_000) =>
    new Promise<PiRecord>((resolve, reject) => {
      const timer = setTimeout(() => {
        listeners.delete(listener);
        reject(new Error(`no matching pi record within ${ms} ms`));
      }, ms);
      const listener = (record: PiRecord) => {
        if (!match(record)) return;
        clearTimeout(timer);
        listeners.delete(listener);
        resolve(record);
      };
      listeners.add(listener);
    });
  const run = async (message: string, ms = 60_000) => {
    const from = records.length;
    const settled = next((record) => record.type === "agent_settled", ms);
    send({ type: "prompt", message });
    const response = await next(
      (record) => record.type === "response" && record.command === "prompt",
      ms,
    );
    const data = response.data;
    const handled =
      typeof data === "object" && data !== null && "disposition" in data
        ? data.disposition === "handled"
        : false;
    if (handled) settled.catch(() => undefined);
    else await settled;
    return records.slice(from);
  };
  return { child, records, send, next, run, exited };
};

/** Notifications the extensions sent, in order. */
export const notices = (records: ReadonlyArray<PiRecord>): ReadonlyArray<string> =>
  records.flatMap((record) =>
    record.type === "extension_ui_request" &&
    record.method === "notify" &&
    typeof record.message === "string"
      ? [record.message]
      : [],
  );
