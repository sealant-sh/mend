/**
 * The `mend acp` child this extension speaks ACP to: one per pi session, started when it is first
 * needed. It holds the Mend login, never this extension. Expected failures come back as values:
 * `mend` missing, the child gone, or a JSON-RPC error with Mend's words.
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import * as path from "node:path";

import { HOST, resolveLaunch } from "./launch.ts";
import {
  inboundOf,
  type PermissionRequest,
  type RpcError,
  type SessionUpdate,
} from "./protocol.ts";

/** Why a request got no answer from Mend. */
export type AcpFailure =
  /** No `mend` on pi's PATH. */
  | { readonly _tag: "MendMissing" }
  /** The child exited, or could not be written to; its last words on stderr, credentials removed. */
  | { readonly _tag: "Exited"; readonly detail: string }
  /** `mend acp` answered with a JSON-RPC error. */
  | { readonly _tag: "Rpc"; readonly error: RpcError };

export type AcpResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly failure: AcpFailure };

/** What `session/request_permission` is answered with. */
export type PermissionAnswer =
  | { readonly outcome: { readonly outcome: "selected"; readonly optionId: string } }
  | { readonly outcome: { readonly outcome: "cancelled" } };

export interface AcpHandlers {
  readonly update: (sessionId: string, update: SessionUpdate) => void;
  readonly permission: (request: PermissionRequest) => Promise<PermissionAnswer>;
  /** The child ended while this extension still wanted it. */
  readonly exited: (failure: AcpFailure) => void;
}

export interface AcpLaunch {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
}

/** How long a closing child gets after stdin closes, and again after SIGTERM. */
const CLOSE_GRACE_MS = 3_000;
const KILL_GRACE_MS = 2_000;
const STDERR_TAIL = 2_000;
/**
 * The longest line `mend acp` may send. It bounds its own tool output (32,000 characters a call),
 * so a line past this is no ACP message: the child is ended rather than buffered without end.
 */
export const MAX_LINE_BYTES = 16 * 1024 * 1024;

/** A URL's user name and password, which a server address can carry. */
const USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/giu;
/** `Bearer …` and `token=…` shapes, in case a line carries one. */
const TOKEN = /(bearer\s+|token[=:]\s*)[A-Za-z0-9._~+/-]{8,}=*/giu;

/** Mend's own token shapes: access keys, device, login and enrolment tokens. */
const MEND_TOKEN = /\b(mak|mdt|mel|meg)_[A-Za-z0-9_-]{6,}/gu;

/**
 * Text with any URL's user name and password, and any Mend token, taken out. Everything `mend acp`
 * sends goes through this before pi sees it, so none of it reaches pi's session file. Nothing else
 * of what the agent ran or wrote is touched: that is the session's content.
 */
export const withoutSecrets = (text: string): string =>
  text.replace(USERINFO, "$1").replace(MEND_TOKEN, "$1_[redacted]");

/** Text from the child with credentials taken out, for showing or logging. */
export const withoutCredentials = (text: string): string =>
  withoutSecrets(text).replace(TOKEN, "$1[redacted]");

/** `value` with `withoutSecrets` applied to every string in it. */
const redacted = (value: unknown): unknown => {
  if (typeof value === "string") return withoutSecrets(value);
  if (Array.isArray(value)) return value.map(redacted);
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redacted(item)]));
  return value;
};

/** One line from `mend acp` with every string in it redacted; a line that is not JSON as it is. */
export const redactedLine = (line: string): string => {
  try {
    return JSON.stringify(redacted(JSON.parse(line)));
  } catch {
    return withoutSecrets(line);
  }
};

/**
 * Whether `command` names a program that can run: a path, or a name on `PATH`. Checked before
 * spawning because runtimes report a missing program differently (Node with an `error` event; the
 * Bun that runs a compiled pi with an exit), and "mend is not installed" has its own words.
 */
const runnable = (candidate: string): boolean => {
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

export const commandExists = (command: string, env: NodeJS.ProcessEnv = process.env): boolean => {
  if (command.includes(path.sep)) return runnable(command);
  const extensions = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  return (env["PATH"] ?? "")
    .split(path.delimiter)
    .filter((directory) => directory !== "")
    .some((directory) =>
      extensions.some((extension) => runnable(path.join(directory, `${command}${extension}`))),
    );
};

export class AcpClient {
  readonly #child: ChildProcessWithoutNullStreams | null;
  readonly #handlers: AcpHandlers;
  readonly #waiting = new Map<number, (result: AcpResult) => void>();
  #next = 1;
  #stderr = "";
  #closing = false;
  #exit: AcpFailure | null = null;
  /** The process itself has ended, which a broken pipe alone does not mean. */
  #gone = false;
  readonly exited: Promise<void>;

  constructor(launch: AcpLaunch, handlers: AcpHandlers) {
    this.#handlers = handlers;
    let exited!: () => void;
    this.exited = new Promise((resolve) => (exited = resolve));
    // Never through a shell: on Windows, npm's `mend.cmd` is run as its own script under Node.
    const resolved = resolveLaunch(launch.command, launch.args, {
      ...HOST,
      env: launch.env ?? process.env,
    });
    if (resolved === null || !commandExists(resolved.command, launch.env)) {
      this.#child = null;
      this.#exit = { _tag: "MendMissing" };
      exited();
      return;
    }
    const child = spawn(resolved.command, [...resolved.args], {
      cwd: launch.cwd,
      env: launch.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.#child = child;
    child.on("error", (error: NodeJS.ErrnoException) => {
      this.#gone = true;
      this.#finish(
        error.code === "ENOENT"
          ? { _tag: "MendMissing" }
          : { _tag: "Exited", detail: withoutCredentials(error.message) },
      );
      exited();
    });
    child.on("exit", () => {
      this.#gone = true;
      this.#finish({ _tag: "Exited", detail: this.#lastWords() });
      exited();
    });
    // A write to a child that is gone (EPIPE): no request sent now will ever be answered.
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      this.#finish({
        _tag: "Exited",
        detail: withoutCredentials(`mend acp stopped reading (${error.code ?? error.message})`),
      });
      child.kill("SIGTERM");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      this.#stderr = (this.#stderr + chunk.toString("utf8")).slice(-STDERR_TAIL);
    });
    // One JSON-RPC message per line (`\n`); `readline` would also split on U+2028 inside JSON text.
    // Framed in bytes and decoded per whole line, so a character split across two chunks stays whole.
    let parts: Array<Buffer> = [];
    let size = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      let start = 0;
      let end = chunk.indexOf(0x0a);
      while (end !== -1) {
        parts.push(chunk.subarray(start, end));
        this.#receive(Buffer.concat(parts).toString("utf8").replace(/\r$/u, ""));
        parts = [];
        size = 0;
        start = end + 1;
        end = chunk.indexOf(0x0a, start);
      }
      if (start < chunk.length) {
        parts.push(chunk.subarray(start));
        size += chunk.length - start;
      }
      if (size > MAX_LINE_BYTES) {
        parts = [];
        size = 0;
        this.#finish({
          _tag: "Exited",
          detail: "mend acp sent a line too long to be an ACP message",
        });
        child.kill("SIGTERM");
      }
    });
  }

  /** The child's last line on stderr, credentials removed. */
  #lastWords(): string {
    const lines = this.#stderr.trim().split("\n");
    return withoutCredentials(lines.at(-1) ?? "");
  }

  #finish(failure: AcpFailure): void {
    if (this.#exit !== null) return;
    this.#exit = failure;
    for (const resolve of this.#waiting.values()) resolve({ ok: false, failure });
    this.#waiting.clear();
    if (!this.#closing) this.#handlers.exited(failure);
  }

  #write(message: object): boolean {
    const child = this.#child;
    if (this.#exit !== null || child === null || !child.stdin.writable) return false;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    return true;
  }

  #receive(line: string): void {
    // Redacted on decode: tool arguments, diffs, links, words and errors alike.
    const inbound = inboundOf(redactedLine(line));
    switch (inbound._tag) {
      case "Update":
        this.#handlers.update(inbound.sessionId, inbound.update);
        return;
      case "Permission":
        void this.#handlers.permission(inbound.params).then(
          (result) => this.#write({ id: inbound.id, result }),
          () => this.#write({ id: inbound.id, result: { outcome: { outcome: "cancelled" } } }),
        );
        return;
      case "UnknownRequest":
        this.#write({
          id: inbound.id,
          error: { code: -32601, message: `Method not found: ${inbound.method}` },
        });
        return;
      case "Response":
      case "ErrorResponse": {
        if (typeof inbound.id !== "number") return;
        const resolve = this.#waiting.get(inbound.id);
        if (resolve === undefined) return;
        this.#waiting.delete(inbound.id);
        resolve(
          inbound._tag === "Response"
            ? { ok: true, value: inbound.result }
            : { ok: false, failure: { _tag: "Rpc", error: inbound.error } },
        );
        return;
      }
      case "Ignored":
        return;
    }
  }

  /**
   * Send a request; resolves with its result, or why there is none. With `timeoutMs`, a request
   * with no answer by then fails: every request but a prompt is answered at once.
   */
  request(method: string, params: object, timeoutMs?: number): Promise<AcpResult> {
    if (this.#exit !== null) return Promise.resolve({ ok: false, failure: this.#exit });
    const id = this.#next++;
    let resolveResult!: (result: AcpResult) => void;
    const answered = new Promise<AcpResult>((resolve) => (resolveResult = resolve));
    const settle = (result: AcpResult) => {
      if (timer !== undefined) clearTimeout(timer);
      this.#waiting.delete(id);
      resolveResult(result);
    };
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(
            () =>
              settle({
                ok: false,
                failure: { _tag: "Exited", detail: `mend acp did not answer ${method}` },
              }),
            timeoutMs,
          );
    this.#waiting.set(id, settle);
    if (!this.#write({ id, method, params }))
      settle({ ok: false, failure: this.#exit ?? { _tag: "Exited", detail: this.#lastWords() } });
    return answered;
  }

  notify(method: string, params: object): void {
    this.#write({ method, params });
  }

  /** Whether the child is still there to talk to. */
  get alive(): boolean {
    return this.#exit === null;
  }

  /**
   * End the child the way ACP says: stdin closed, then SIGTERM, then SIGKILL, each after a grace
   * period. `mend acp` never stops the Mend session when it ends.
   */
  async close(): Promise<void> {
    this.#closing = true;
    const child = this.#child;
    // A child whose input broke is still a process until it exits: it is ended all the same.
    if (this.#gone || child === null) return;
    if (child.stdin.writable) child.stdin.end();
    const waited = (ms: number) =>
      Promise.race([
        this.exited.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms).unref()),
      ]);
    if (await waited(CLOSE_GRACE_MS)) return;
    child.kill("SIGTERM");
    if (await waited(KILL_GRACE_MS)) return;
    child.kill("SIGKILL");
    await this.exited;
  }
}
