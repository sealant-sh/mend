import { closeSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import * as path from "node:path";

/**
 * What the bundle's processes print, kept where Mend's API can read it (Settings → Server → Logs,
 * `mend server logs --service`). The supervisor still passes every byte through to its own stdout
 * and stderr unchanged, so `docker logs` reads as it always did; this keeps a second copy, one
 * JSON record per line, with secrets removed before anything is written.
 *
 * Each process has its own file, `<dir>/<process>.jsonl`, of at most `maxBytes`; when it is full
 * it becomes `<process>.1.jsonl` (the one before is dropped) and a new file starts. So a process
 * keeps between `maxBytes` and twice that, and a busy one never pushes a quiet one out. The files
 * live under /run, inside the container, and go with it: `docker logs` keeps the longer history.
 */

/** Where the bundle keeps them, handed to Mend's API as MEND_BUNDLE_LOG_DIR. */
export const BUNDLE_LOG_DIR = "/run/mend-bundle/logs";
/** A file is rotated once it holds this much: each process keeps 2–4 MiB. */
export const LOG_FILE_BYTES = 2 * 1024 * 1024;
/** A record's message is cut here; a longer line says it was cut. */
export const MAX_MESSAGE_CHARS = 16 * 1024;
/** A record waits this long for its indented continuation lines (annotations, a stack trace). */
export const CONTINUATION_WAIT_MS = 50;
/** A record takes at most this many continuation lines; the next starts a record of its own. */
const MAX_CONTINUATION_LINES = 200;

const REMOVED = "[removed]";

/** Environment names whose values are secrets, wherever the value then shows up in a line. */
const SECRET_NAME = /SECRET|TOKEN|PASSWORD|PASSWD|_KEY$|_KEYS$|_KEY_|DSN$|CREDENTIAL/i;
/** Names that hold where a secret is, not the secret: a path stays readable. */
const LOCATION_NAME = /_(?:PATH|FILE|DIR|ROOT|ROOTS|HOST|PORT)$/i;

/**
 * The secret values of an environment: every value of a secret-named variable at least 8
 * characters long, and the password of any URL in it. Longest first, so a value inside another is
 * replaced after it.
 *
 * @param {Readonly<Record<string, string | undefined>>} environment
 * @returns {string[]}
 */
export const secretValuesOf = (environment) => {
  const values = new Set();
  for (const [name, raw] of Object.entries(environment)) {
    const value = raw?.trim() ?? "";
    if (value === "") continue;
    const url = URL.parse(value);
    if (url !== null && url.password !== "") {
      const password = decodeURIComponent(url.password);
      if (password.length >= 4) values.add(password);
      if (url.password !== password && url.password.length >= 4) values.add(url.password);
    }
    // A URL is a secret only for its password: its host and path are what an operator reads.
    if (url !== null && /^[a-z][a-z0-9+.-]*:$/i.test(url.protocol) && value.includes("://"))
      continue;
    if (
      SECRET_NAME.test(name) &&
      !LOCATION_NAME.test(name) &&
      !value.startsWith("/") &&
      value.length >= 8
    )
      values.add(value);
  }
  return [...values].sort((a, b) => b.length - a.length);
};

/** Shapes of credentials, replaced wherever they appear. Each keeps what names the secret. */
const PATTERNS = [
  // A PEM private key's body (its markers and the base64 between them).
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REMOVED],
  // A header that carries a credential, its scheme included (`Authorization: Bearer x`).
  [
    /\b((?:proxy-)?authorization|cookie|set-cookie|x-api-key|x-mend-[a-z-]*token)(["']?\s*[:=]\s*["']?)(?:(?:Bearer|Basic|Token)\s+)?[^\s"',;]+/gi,
    `$1$2${REMOVED}`,
  ],
  // `Bearer x`, `Basic x` anywhere else: the scheme stays.
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/g, `$1 ${REMOVED}`],
  // The password in a URL: `postgres://mend:secret@db` keeps the user and the host.
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@"']+):[^\s@/"']+@/gi, `$1:${REMOVED}@`],
  // GitHub, OpenAI / Anthropic, Slack and AWS token shapes, and JWTs.
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, REMOVED],
  [/\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/g, REMOVED],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, REMOVED],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REMOVED],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REMOVED],
  // `password=x`, `"apiKey": "x"`, `token: x`: the name stays, its value goes.
  [
    /\b([\w.-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?)[\w.-]*)(["']?\s*[:=]\s*["']?)([^\s"',;&)}\]]{4,})/gi,
    `$1$2${REMOVED}`,
  ],
];

/**
 * A scrubber for one environment's secrets: their exact values, then every credential shape.
 *
 * @param {ReadonlyArray<string>} secrets values to remove wherever they appear
 * @returns {(text: string) => string}
 */
export const createScrubber = (secrets) => {
  const exact = secrets.filter((secret) => secret.length >= 4);
  return (text) => {
    let scrubbed = text;
    for (const secret of exact) {
      if (scrubbed.includes(secret)) scrubbed = scrubbed.split(secret).join(REMOVED);
    }
    for (const [pattern, replacement] of PATTERNS) {
      scrubbed = scrubbed.replace(pattern, replacement);
    }
    return scrubbed;
  };
};

// oxlint-disable-next-line no-control-regex -- ANSI escapes are control characters by definition.
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g;

/** A line without terminal colour codes or a trailing carriage return. */
export const plainLine = (line) => line.replace(ANSI, "").replace(/\r$/, "");

const LEVEL_WORDS = {
  trace: "debug",
  debug: "debug",
  info: "info",
  notice: "info",
  warn: "warn",
  warning: "warn",
  error: "error",
  err: "error",
  fatal: "error",
  critical: "error",
  panic: "error",
};

/** pino's numeric levels. */
const levelOfNumber = (value) =>
  value >= 50 ? "error" : value >= 40 ? "warn" : value >= 30 ? "info" : "debug";

const levelOfWord = (word) => LEVEL_WORDS[String(word).toLowerCase()];

/**
 * How severe a record is: what it says of itself, as JSON (`level`, `severity`), logfmt
 * (`level=WARN`), Effect's pretty logger (`[14:02:11.204] WARN (#12)`) or a `[warn]`-style tag;
 * failing that, an unmarked stderr line that names an error. Everything else is info.
 *
 * @param {string} text the record's first line
 * @param {"stdout" | "stderr"} stream
 * @param {unknown} json the line parsed as a JSON object, or undefined
 * @returns {"debug" | "info" | "warn" | "error"}
 */
export const levelOf = (text, stream, json) => {
  if (json !== undefined && json !== null && typeof json === "object") {
    const level = json.level ?? json.severity ?? json.lvl;
    if (typeof level === "number") return levelOfNumber(level);
    const named = levelOfWord(level ?? "");
    if (named !== undefined) return named;
  }
  const marked =
    /(?:^|\s)level=["']?([A-Za-z]+)/.exec(text) ??
    /^\[[\d:.]+\]\s+([A-Z]+)\b/.exec(text) ??
    /^(?:[\d[]\S*\s+)?\[?(TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR|FATAL)\]?[\s:]/i.exec(text);
  const named = marked === null ? undefined : levelOfWord(marked[1]);
  if (named !== undefined) return named;
  if (stream === "stderr" && /\b(?:error|exception|fatal|uncaught|unhandled)\b/i.test(text))
    return "error";
  if (stream === "stderr" && /\bwarn(?:ing)?\b/i.test(text)) return "warn";
  return "info";
};

const ID = "([A-Za-z0-9][A-Za-z0-9_.:-]{3,127})";
const WORKSPACE_ID = new RegExp(
  `(?:\\b|_)(?:sealantWorkspaceId|workspaceId|workspace_id|workspace\\.id)["']?\\s*[:=]\\s*["']?${ID}`,
);
const SESSION_ID = new RegExp(
  `(?:\\b|_)(?:mendSessionId|sessionId|session_id|session\\.id)["']?\\s*[:=]\\s*["']?${ID}`,
);

/**
 * The workspace and session a record is about, when it names them: a JSON field, a logfmt pair or
 * an Effect annotation line (`workspaceId: …`), so an operator can follow one launch.
 *
 * @param {string} text the whole record
 * @returns {{ workspaceId?: string, sessionId?: string }}
 */
export const idsOf = (text) => {
  const workspace = WORKSPACE_ID.exec(text)?.[1];
  const session = SESSION_ID.exec(text)?.[1];
  return {
    ...(workspace === undefined ? {} : { workspaceId: workspace }),
    ...(session === undefined ? {} : { sessionId: session }),
  };
};

const parseJsonObject = (line) => {
  if (!line.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(line);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
};

/**
 * A line that belongs to the record before it: indented (an Effect logger's annotation lines, a
 * stack frame), or a bare closing bracket of a multi-line object.
 */
const isContinuation = (line) => /^[\t ]/.test(line) || /^[}\])]+,?$/.test(line);

/**
 * One process's output, as records: complete lines, an indented line joined to the one before it,
 * a partial line held until its end arrives. `emit` is called with each finished record's lines.
 * A record with no continuation yet waits `CONTINUATION_WAIT_MS`, then is finished.
 */
export class LineAssembler {
  #partial = "";
  /** @type {string[] | null} */
  #record = null;
  #timer = null;
  #emit;
  #waitMs;

  /**
   * @param {(lines: string[]) => void} emit
   * @param {{ waitMs?: number }} [options]
   */
  constructor(emit, { waitMs = CONTINUATION_WAIT_MS } = {}) {
    this.#emit = emit;
    this.#waitMs = waitMs;
  }

  /** @param {string} text */
  push(text) {
    const lines = (this.#partial + text).split("\n");
    this.#partial = lines.pop() ?? "";
    // A partial line longer than any message is a record of its own already.
    if (this.#partial.length > MAX_MESSAGE_CHARS) {
      lines.push(this.#partial);
      this.#partial = "";
    }
    for (const raw of lines) {
      const line = plainLine(raw);
      if (line.trim() === "") continue;
      if (
        this.#record !== null &&
        isContinuation(line) &&
        this.#record.length <= MAX_CONTINUATION_LINES
      ) {
        this.#record.push(line);
        continue;
      }
      this.#finish();
      this.#record = [line];
    }
    this.#schedule();
  }

  /** The output ended: whatever is held is a record. */
  end() {
    if (this.#partial !== "") {
      const line = plainLine(this.#partial);
      this.#partial = "";
      if (line.trim() !== "") {
        if (this.#record !== null && isContinuation(line)) this.#record.push(line);
        else {
          this.#finish();
          this.#record = [line];
        }
      }
    }
    this.#finish();
  }

  #schedule() {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    if (this.#record === null) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#finish();
    }, this.#waitMs);
    this.#timer.unref?.();
  }

  #finish() {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    const record = this.#record;
    this.#record = null;
    if (record !== null) this.#emit(record);
  }
}

/**
 * One process's file: records appended, rotated once it holds `maxBytes`. Writes are synchronous
 * and small; a write that fails (a full disk) is dropped, and the passthrough to the container's
 * output is never held up by it.
 */
export class RollingLog {
  #file;
  #rotated;
  #maxBytes;
  #fd = null;
  #size = 0;
  #failed = false;

  /**
   * @param {string} dir
   * @param {string} name the process's name, its file's name
   * @param {{ maxBytes?: number }} [options]
   */
  constructor(dir, name, { maxBytes = LOG_FILE_BYTES } = {}) {
    this.#file = path.join(dir, `${name}.jsonl`);
    this.#rotated = path.join(dir, `${name}.1.jsonl`);
    this.#maxBytes = maxBytes;
  }

  /** @param {object} record */
  append(record) {
    const line = `${JSON.stringify(record)}\n`;
    try {
      if (this.#fd === null) this.#open();
      if (this.#size > 0 && this.#size + Buffer.byteLength(line) > this.#maxBytes) this.#rotate();
      this.#size += writeSync(this.#fd, line);
      this.#failed = false;
    } catch (error) {
      if (!this.#failed) {
        this.#failed = true;
        process.stderr.write(`[supervisor] could not keep a log line: ${String(error)}\n`);
      }
    }
  }

  close() {
    if (this.#fd === null) return;
    try {
      closeSync(this.#fd);
    } catch {
      // Already closed.
    }
    this.#fd = null;
  }

  #open() {
    this.#fd = openSync(this.#file, "a", 0o600);
    this.#size = statSync(this.#file).size;
  }

  #rotate() {
    this.close();
    renameSync(this.#file, this.#rotated);
    this.#open();
  }
}

/**
 * The capture for a set of processes: a scrubber for this environment's secrets and one file per
 * process. `sink(name)` gives a process's stdout and stderr handlers; `note(name, level, text)`
 * keeps a line the supervisor says itself.
 *
 * @param {{
 *   dir?: string,
 *   secrets?: ReadonlyArray<string>,
 *   maxBytes?: number,
 *   now?: () => Date,
 *   waitMs?: number,
 * }} [options]
 */
export const createLogCapture = ({
  dir = BUNDLE_LOG_DIR,
  secrets = [],
  maxBytes = LOG_FILE_BYTES,
  now = () => new Date(),
  waitMs = CONTINUATION_WAIT_MS,
} = {}) => {
  // A fresh start: what the last container kept is in `docker logs`, not here.
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const scrub = createScrubber(secrets);
  /** @type {Map<string, RollingLog>} */
  const files = new Map();
  const fileOf = (name) => {
    let file = files.get(name);
    if (file === undefined) {
      file = new RollingLog(dir, name, { maxBytes });
      files.set(name, file);
    }
    return file;
  };

  const keep = (name, stream, lines, level) => {
    const first = lines[0] ?? "";
    let message = scrub(lines.join("\n"));
    if (message.length > MAX_MESSAGE_CHARS) {
      message = `${message.slice(0, MAX_MESSAGE_CHARS)} … (cut at ${MAX_MESSAGE_CHARS} characters)`;
    }
    const json = lines.length === 1 ? parseJsonObject(first) : undefined;
    fileOf(name).append({
      time: now().toISOString(),
      service: name,
      stream,
      level: level ?? levelOf(first, stream, json),
      message,
      ...idsOf(message),
    });
  };

  return {
    dir,
    scrub,
    /** @param {string} name */
    sink(name) {
      const assemblers = {
        stdout: new LineAssembler((lines) => keep(name, "stdout", lines), { waitMs }),
        stderr: new LineAssembler((lines) => keep(name, "stderr", lines), { waitMs }),
      };
      return {
        /** @param {Buffer | string} chunk */
        stdout: (chunk) => assemblers.stdout.push(chunk.toString()),
        /** @param {Buffer | string} chunk */
        stderr: (chunk) => assemblers.stderr.push(chunk.toString()),
        end: () => {
          assemblers.stdout.end();
          assemblers.stderr.end();
        },
      };
    },
    /**
     * @param {string} name
     * @param {"info" | "warn" | "error"} level
     * @param {string} text
     */
    note(name, level, text) {
      keep(name, level === "info" ? "stdout" : "stderr", [plainLine(text)], level);
    },
    close() {
      for (const file of files.values()) file.close();
    },
  };
};
