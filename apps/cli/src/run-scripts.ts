import {
  isFinalProcessLogEvent,
  ProcessLogEvent,
  processLogStreamPath,
} from "@mend/api-contracts/process-log-events";
import { type SseFetch, sseStream } from "@mend/api-contracts/sse";
import { parseDuration, serviceStartCorrelation } from "@mend/domain/workbench";
import { Effect, Stream } from "effect";

import { GATEWAY_STATUSES, MendRequestError } from "./server-request.ts";

/**
 * What a script needs from `mend run`, `mend logs` and `mend wait`: a command the platform will
 * take, checked before anything is created; the command's recorded terminal output, as bytes; and
 * the command's end, with its exit code. Kept free of the CLI's globals so each piece is tested on
 * its own.
 */

// ─── the command a run takes ────────────────────────────────────────────────

/** The most words the platform takes in one command (sealant's `SESSION_ARGV_MAX_WORDS`). */
export const RUN_ARGV_MAX = 64;
/** The most UTF-8 bytes one word may hold (sealant's `SESSION_ARGV_MAX_WORD_BYTES`). */
export const RUN_ARGV_MAX_WORD_BYTES = 128 * 1024 - 1;
/** The most UTF-8 bytes the whole command may hold (sealant's `SESSION_ARGV_MAX_TOTAL_BYTES`). */
export const RUN_ARGV_MAX_TOTAL_BYTES = 1024 * 1024;

const whitespaceName = (character: string): string =>
  character === "\n" || character === "\r"
    ? "a newline"
    : character === "\t"
      ? "a tab"
      : character === " "
        ? "a space"
        : "whitespace";

/** A UTF-16 surrogate with no partner: it has no UTF-8 form (sealant's own test). */
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;

const utf8Bytes = (value: string): number => Buffer.byteLength(value, "utf8");

/**
 * Why the platform would refuse this command, or null when it takes it. sealant's rule
 * (`sessionArgvIssue` in `@sealant/api-contracts`, 0.39.0-next.712): at most 64 words; the program
 * non-empty with no leading or trailing whitespace; every argument any string (empty,
 * whitespace-led, multi-line) except one with a NUL byte or a lone surrogate; at most 131,071 bytes
 * a word and 1 MiB in all. A refusal there comes after the session exists, so `mend run` asks here
 * first and creates nothing. The word is named by its position, never quoted: a command can carry a
 * secret.
 */
export const runArgvIssue = (argv: ReadonlyArray<string>): string | null => {
  if (argv.length > RUN_ARGV_MAX) {
    return `the command has ${argv.length} words and the platform takes at most ${RUN_ARGV_MAX} · put them in a script and run that`;
  }
  const program = argv[0] ?? "";
  if (program === "") return "the program is empty";
  if (program.trim() !== program) {
    const leading = program.trimStart() !== program;
    const edge = leading ? program.charAt(0) : program.charAt(program.length - 1);
    return `the program ${leading ? "starts" : "ends"} with ${whitespaceName(edge)} · trim it and run again`;
  }
  let total = 0;
  for (const [index, word] of argv.entries()) {
    const which = index === 0 ? "the program" : `argument ${index}`;
    if (word.includes("\u0000")) {
      return `${which} contains a NUL byte, which no process argument can carry`;
    }
    if (LONE_SURROGATE.test(word)) {
      return `${which} is not well-formed Unicode (a lone surrogate)`;
    }
    const bytes = utf8Bytes(word);
    if (bytes > RUN_ARGV_MAX_WORD_BYTES) {
      return `${which} is ${bytes} bytes and the platform takes at most ${RUN_ARGV_MAX_WORD_BYTES} a word · put it in a script and run that`;
    }
    total += bytes;
  }
  if (total > RUN_ARGV_MAX_TOTAL_BYTES) {
    return `the command is ${total} bytes and the platform takes at most ${RUN_ARGV_MAX_TOTAL_BYTES} · put it in a script and run that`;
  }
  return null;
};

/** Shells that read commands from their terminal when given no script and no `-c`. */
const SHELLS = new Set(["bash", "sh", "dash", "ash", "zsh", "ksh", "mksh", "fish", "tcsh", "csh"]);

/**
 * Why `mend run` refuses this command as an interactive shell, or null. A shell given no script and
 * no `-c` (or `-i`/`-s`, which ask for exactly that) reads its commands from a terminal, and an
 * attached `mend run` only shows output: nothing typed reaches the shell, which waits forever. Only
 * shells are named: whether any other program reads its terminal can't be known before it runs. A
 * `--detach`ed run is not asked, since `mend attach` then types into it.
 */
export const interactiveShellIssue = (argv: ReadonlyArray<string>): string | null => {
  const program = argv[0] ?? "";
  const name = program.slice(program.lastIndexOf("/") + 1).replace(/^-/, "");
  if (!SHELLS.has(name)) return null;
  const words = argv.slice(1);
  for (const [index, word] of words.entries()) {
    // After `--`, a word is the script.
    if (word === "--") {
      if (index + 1 < words.length) return null;
      break;
    }
    if (word === "--command") return null;
    if (word === "--interactive") break;
    if (word.startsWith("--")) continue;
    if (/^[-+][a-zA-Z]+$/.test(word)) {
      if (word.startsWith("-") && word.includes("c")) return null;
      if (word.startsWith("-") && (word.includes("i") || word.includes("s"))) break;
      continue;
    }
    // The first word that is not an option is the script to run.
    return null;
  }
  return `${name} with no script or -c waits for input mend run never sends · for a shell: "Open a shell" on the web, mend shell <session>, or mend run --detach and mend attach · for commands: mend run -- ${name} -c '…'`;
};

// ─── a session's processes ──────────────────────────────────────────────────

/** The slice of a process row these commands read. */
export interface CommandProcess {
  readonly id?: string;
  readonly kind?: string;
  readonly label?: string | null;
  readonly status: string;
  readonly exitCode: number | null;
  readonly exitedAt: string | null;
  readonly sealantSessionId: string | null;
}

/** The slice of `GET /sessions/:id` these commands read. */
export interface CommandDetail {
  readonly session: { readonly id: string; readonly status: string };
  /** The process "the session's agent" means: for `mend run`, the command. */
  readonly currentAgent: CommandProcess | null;
  readonly processes?: ReadonlyArray<CommandProcess>;
}

/**
 * The process `mend logs` reads: the one whose id starts with `prefix`, else the session's
 * command (its current agent), else the newest process it held.
 */
export const pickProcess = (
  detail: CommandDetail,
  prefix: string | null,
): { readonly process: CommandProcess } | { readonly error: string } => {
  const processes = detail.processes ?? [];
  if (prefix !== null) {
    const matches = processes.filter((candidate) => candidate.id?.startsWith(prefix) === true);
    const [only] = matches;
    if (matches.length > 1) {
      return { error: `"${prefix}" matches ${matches.length} processes; type more of the id` };
    }
    if (only === undefined) return { error: `no process of this session matches "${prefix}"` };
    return { process: only };
  }
  const chosen = detail.currentAgent ?? processes.at(-1);
  if (chosen === undefined) return { error: "this session has run nothing yet" };
  return { process: chosen };
};

// ─── the command's end ──────────────────────────────────────────────────────

const SETTLED: ReadonlySet<string> = new Set(["completed", "failed", "stopped"]);

/**
 * The row of one process in a session read: the current agent or one of its processes. Where
 * both list it, a row that says it ended wins: the end is the fact being waited for.
 */
export const processRowOf = (
  detail: CommandDetail,
  processId: string,
): CommandProcess | undefined => {
  const rows = [
    ...(detail.currentAgent === null ? [] : [detail.currentAgent]),
    ...(detail.processes ?? []),
  ].filter((row) => row.id === processId);
  return rows.find((row) => row.exitedAt !== null) ?? rows[0];
};

/** How a session's command ended, as the server observed it. */
export interface CommandEnd {
  readonly processId: string | null;
  /** The process's own last status (`exited`, `stopped`), or the session's when none ended. */
  readonly status: string;
  readonly exitCode: number | null;
}

/**
 * The command's end, or null while it runs: its process ended, or the session settled (a launch
 * that failed before anything ran, an executor that was lost). A session that reads `idle` while a
 * shell holds the workspace is answered by its command's own row.
 *
 * With `processId`, only that process's end counts: the one `mend run` started, or the one a
 * script named. Without it, a session that is `starting` (a launch or a resume under way) has not
 * ended, whatever its current agent says: until the new process's row exists, the current agent is
 * the previous one, already exited.
 */
export const commandEndOf = (
  detail: CommandDetail,
  processId: string | null = null,
): CommandEnd | null => {
  const settled = SETTLED.has(detail.session.status);
  if (processId !== null) {
    const target = processRowOf(detail, processId);
    if (target !== undefined && target.exitedAt !== null) {
      return { processId, status: target.status, exitCode: target.exitCode };
    }
    if (settled) {
      return { processId, status: detail.session.status, exitCode: target?.exitCode ?? null };
    }
    return null;
  }
  if (detail.session.status === "starting") return null;
  const agent = detail.currentAgent;
  if (agent !== null && agent.exitedAt !== null) {
    return { processId: agent.id ?? null, status: agent.status, exitCode: agent.exitCode };
  }
  if (settled) {
    return {
      processId: agent?.id ?? null,
      status: detail.session.status,
      exitCode: agent?.exitCode ?? null,
    };
  }
  return null;
};

/**
 * The exit status a script gets: the command's own code, as the platform reported it. A code the
 * platform did not report, or one no process can exit with, reads as 1: nothing was observed to
 * succeed.
 */
export const exitStatusOf = (end: CommandEnd): number =>
  end.exitCode !== null &&
  Number.isInteger(end.exitCode) &&
  end.exitCode >= 0 &&
  end.exitCode <= 255
    ? end.exitCode
    : 1;

/** `exited · code 0`, or `stopped · no exit code reported`. */
export const endLine = (end: CommandEnd): string =>
  `${end.status} · ${end.exitCode === null ? "no exit code reported" : `code ${end.exitCode}`}`;

// ─── reading through blips ──────────────────────────────────────────────────

/** A call the server answered with a refusal (a 404, a 401): reading again will not change it. */
const isRefusal = (error: unknown): boolean =>
  error instanceof MendRequestError &&
  error.kind === "http" &&
  (error.status === null || !GATEWAY_STATUSES.has(error.status));

interface Clock {
  /** Resolves after `ms`, or at once, early, when `signal` aborts. */
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly now: () => number;
  /** How long reads may fail in a row before giving up. */
  readonly unreachableAfterMs?: number;
  readonly pollMs?: number;
}

/** What a bounded step came to: its value, or the deadline passed first. */
export type Bounded<T> = { readonly done: true; readonly value: T } | { readonly done: false };

/**
 * `work`, unless the deadline (on `clock`'s time) passes first. Null waits for it. A step the
 * deadline beat is left to finish on its own; nothing reads its answer.
 */
export const beforeDeadline = async <T>(
  work: Promise<T>,
  clock: Pick<Clock, "now" | "sleep">,
  deadline: number | null,
): Promise<Bounded<T>> => {
  if (deadline === null) return { done: true, value: await work };
  const left = deadline - clock.now();
  if (left <= 0) {
    work.catch(() => undefined);
    return { done: false };
  }
  // The deadline's timer goes as soon as the work answers: nothing waits on it after.
  const timer = new AbortController();
  try {
    return await Promise.race([
      work.then((value): Bounded<T> => ({ done: true, value })),
      clock.sleep(left, timer.signal).then((): Bounded<T> => ({ done: false })),
    ]);
  } finally {
    timer.abort();
  }
};

/**
 * One read, retried while it fails without an answer (a timeout, an edge cutting it, a restart)
 * for up to `unreachableAfterMs`. A refusal is thrown at once. The deadline bounds every attempt,
 * in flight or not, and every pause between them.
 */
const readThrough = async <T>(
  read: () => Promise<T>,
  clock: Clock,
  deadline: number | null,
): Promise<Bounded<T>> => {
  const unreachableAfterMs = clock.unreachableAfterMs ?? 60_000;
  const since = clock.now();
  for (;;) {
    try {
      return await beforeDeadline(read(), clock, deadline);
    } catch (error) {
      if (isRefusal(error) || clock.now() - since >= unreachableAfterMs) throw error;
      const pause =
        deadline === null
          ? (clock.pollMs ?? 1000)
          : Math.min(clock.pollMs ?? 1000, deadline - clock.now());
      if (pause <= 0) return { done: false };
      await clock.sleep(pause);
    }
  }
};

/** The value of a read no deadline bounds. */
const unbounded = async <T>(read: () => Promise<T>, clock: Clock): Promise<T> => {
  const got = await readThrough(read, clock, null);
  if (!got.done) throw new Error("a read with no deadline timed out");
  return got.value;
};

// ─── recorded output ────────────────────────────────────────────────────────

/** The slice of `GET /processes/:id/logs` the follower reads. */
export interface LogPage {
  readonly nextFrom: string;
  readonly status: "exited" | "failed" | "running" | "starting";
  readonly chunks: ReadonlyArray<{ readonly sequence: string; readonly dataBase64: string }>;
}

export interface FollowLogsOptions extends Clock {
  /** The record sequence to start at. */
  readonly from: string;
  /** Keep reading until the process ends; false prints what is recorded now and returns. */
  readonly follow: boolean;
  readonly read: (from: string) => Promise<LogPage>;
  /**
   * Resolves once the bytes are handed on (for stdout: written to the pipe or the terminal), so a
   * slow reader holds the next page back instead of letting output queue up in memory.
   */
  readonly write: (bytes: Uint8Array) => Promise<void>;
  /**
   * Once the process ended, how many reads in a row must find nothing new before the follow
   * stops: the last output can reach the record a moment after the exit does.
   */
  readonly quietReadsAfterEnd?: number;
}

/**
 * Write a process's recorded terminal output from `from`: every page there is, then, when
 * following, each new page until the process has ended and the record stops moving. Returns the
 * next sequence and the process's last status.
 */
export const followLogs = async (
  options: FollowLogsOptions,
): Promise<{ readonly next: string; readonly status: LogPage["status"] }> => {
  const pollMs = options.pollMs ?? 250;
  const quietReadsAfterEnd = options.quietReadsAfterEnd ?? 2;
  let cursor = options.from;
  let quiet = 0;
  for (;;) {
    const from = cursor;
    const page = await unbounded(() => options.read(from), options);
    for (const chunk of page.chunks) await options.write(Buffer.from(chunk.dataBase64, "base64"));
    const advanced = page.nextFrom !== cursor;
    cursor = page.nextFrom;
    // More may be recorded already: read again at once.
    if (advanced) {
      quiet = 0;
      continue;
    }
    if (!options.follow) return { next: cursor, status: page.status };
    if (page.status === "exited" || page.status === "failed") {
      quiet += 1;
      if (quiet >= quietReadsAfterEnd) return { next: cursor, status: page.status };
    }
    await options.sleep(pollMs);
  }
};

// ─── output as it is written ─────────────────────────────────────────────────

/** How a followed log stopped. */
export type LogStreamOutcome =
  | {
      readonly kind: "ended";
      /** The journal sequence after the last chunk written: `--follow --from` carries on there. */
      readonly next: string;
      readonly status: "exited" | "failed";
      readonly exitCode: number | null;
    }
  /** The platform would not read the log; asking again will not change it. */
  | { readonly kind: "unavailable"; readonly next: string; readonly message: string }
  /** The server has no log stream (one older than it): the record is read page by page instead. */
  | { readonly kind: "unsupported" };

export interface StreamLogsOptions {
  /** Mend's origin, as the CLI is configured with it. */
  readonly serverUrl: string;
  readonly processId: string;
  /** Sent on every connection: the bearer, when there is one. */
  readonly headers: Readonly<Record<string, string>>;
  /** The journal sequence to start at; "0" is the whole log. */
  readonly from: string;
  /** Resolves once the bytes are handed on, so a slow reader holds the stream back. */
  readonly write: (bytes: Uint8Array) => Promise<void>;
  readonly fetch?: SseFetch;
}

/**
 * A stream silent past two of its 20-second keepalives is dead (a laptop that slept), and is
 * opened again from the last chunk it delivered.
 */
const LOG_STREAM_IDLE = "50 seconds";

/** Thrown when the server refuses the stream for a reason other than not having it. */
export class LogStreamRefused extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`Mend refused the log stream (HTTP ${status})`);
    this.status = status;
  }
}

/**
 * Write a process's output as it is written (`GET /api/processes/:id/logs/stream`), from `from`,
 * until the process ends: no reads on a timer. A dropped stream is opened again from the last
 * chunk written (`Last-Event-ID`), so nothing is written twice or skipped.
 */
export const streamLogs = (options: StreamLogsOptions): Promise<LogStreamOutcome> => {
  /** The cursor after the last chunk written, and the frame the stream closed on. */
  const place: { next: string; final: ProcessLogEvent | null } = {
    next: options.from,
    final: null,
  };
  return Effect.runPromise(
    sseStream({
      url: `${options.serverUrl.replace(/\/$/u, "")}${processLogStreamPath(options.processId)}`,
      schema: ProcessLogEvent,
      headers: options.headers,
      fetch: options.fetch,
      lastEventId: options.from === "0" ? undefined : options.from,
      idleTimeout: LOG_STREAM_IDLE,
      // A newer server's frame reaches this CLI as nothing; a warning would land in the output.
      onMalformed: () => Effect.void,
    }).pipe(
      Stream.takeUntil((message) => isFinalProcessLogEvent(message.data)),
      Stream.runForEach((message) => {
        const event = message.data;
        if (event.t !== "output") {
          place.final = event;
          return Effect.void;
        }
        return Effect.promise(() => options.write(Buffer.from(event.dataBase64, "base64"))).pipe(
          Effect.map(() => {
            place.next = message.id ?? place.next;
          }),
        );
      }),
      Effect.map((): LogStreamOutcome => {
        const { next, final } = place;
        if (final === null || final.t === "output") {
          return { kind: "unavailable", next, message: "the stream ended without its end" };
        }
        return final.t === "end"
          ? { kind: "ended", next, status: final.status, exitCode: final.exitCode }
          : { kind: "unavailable", next, message: final.message };
      }),
      Effect.catch((error) =>
        Effect.succeed<LogStreamOutcome | Error>(
          error._tag !== "SseRefusedError"
            ? // A frame larger than the parser takes: the stream cannot go on.
              new Error("Mend sent a log frame too large to read")
            : error.status === 404
              ? { kind: "unsupported" }
              : new LogStreamRefused(error.status),
        ),
      ),
    ),
  ).then((outcome) => (outcome instanceof Error ? Promise.reject(outcome) : outcome));
};

// ─── waiting for the end ────────────────────────────────────────────────────

export type WaitOutcome =
  | { readonly kind: "ended"; readonly end: CommandEnd }
  /** The deadline passed first; `last` is the last read that answered, if any did. */
  | { readonly kind: "timeout"; readonly last: CommandDetail | null };

export interface WaitOptions extends Clock {
  readonly read: () => Promise<CommandDetail>;
  /** Only this process's end counts (`commandEndOf`); null takes the session's command. */
  readonly processId: string | null;
  /**
   * When to give up, on the clock's time; null waits as long as the command runs. One deadline
   * for every read, retry and pause: nothing outlives it.
   */
  readonly deadline: number | null;
}

/** Read the session until its command has ended, or the deadline passes. */
export const waitForCommand = async (options: WaitOptions): Promise<WaitOutcome> => {
  const pollMs = options.pollMs ?? 1000;
  let last: CommandDetail | null = null;
  for (;;) {
    const got = await readThrough(options.read, options, options.deadline);
    if (!got.done) return { kind: "timeout", last };
    last = got.value;
    const end = commandEndOf(got.value, options.processId);
    if (end !== null) return { kind: "ended", end };
    const left =
      options.deadline === null ? pollMs : Math.min(pollMs, options.deadline - options.now());
    if (left <= 0) return { kind: "timeout", last };
    await options.sleep(left);
  }
};

// ─── arguments ──────────────────────────────────────────────────────────────

export interface LogsArgs {
  readonly session: string | null;
  readonly follow: boolean;
  readonly from: string;
  readonly process: string | null;
  /** `--service <name-or-id>`: the Service's current attempt. */
  readonly service: string | null;
}

export interface WaitArgs {
  readonly session: string | null;
  /** `--process <id>`: wait for this process's end, not the session's current command. */
  readonly process: string | null;
  /** Milliseconds; null waits as long as the command runs. */
  readonly timeoutMs: number | null;
  readonly json: boolean;
}

type Parsed<T> = { readonly args: T } | { readonly error: string };

/** Flags with a value, the rest switches; one positional, the session. */
const splitArgs = (
  args: ReadonlyArray<string>,
  valued: ReadonlyArray<string>,
  switches: ReadonlyArray<string>,
):
  | {
      readonly values: ReadonlyMap<string, string>;
      readonly on: ReadonlySet<string>;
      readonly session: string | null;
    }
  | { readonly error: string } => {
  const values = new Map<string, string>();
  const on = new Set<string>();
  let session: string | null = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (valued.includes(arg)) {
      const value = args[index + 1];
      if (value === undefined) return { error: `${arg} needs a value` };
      values.set(arg, value);
      index += 1;
    } else if (switches.includes(arg)) {
      on.add(arg);
    } else if (arg.startsWith("-")) {
      return { error: `unknown flag ${arg}` };
    } else if (session !== null) {
      return { error: `one session only; "${arg}" is extra` };
    } else {
      session = arg;
    }
  }
  return { values, on, session };
};

/** `mend logs [session] [--follow|-f] [--from <sequence>] [--process <id> | --service <name>]`. */
export const parseLogsArgs = (args: ReadonlyArray<string>): Parsed<LogsArgs> => {
  const split = splitArgs(args, ["--from", "--process", "--service"], ["--follow", "-f"]);
  if ("error" in split) return split;
  const from = split.values.get("--from") ?? "0";
  if (!/^(0|[1-9]\d*)$/u.test(from)) return { error: "--from takes a sequence, e.g. 0" };
  const process = split.values.get("--process") ?? null;
  const service = split.values.get("--service") ?? null;
  if (process !== null && service !== null) {
    return { error: "--process and --service each name one process; pass one of them" };
  }
  return {
    args: {
      session: split.session,
      follow: split.on.has("--follow") || split.on.has("-f"),
      from,
      process,
      service,
    },
  };
};

/** `mend wait [session] [--timeout <duration>] [--process <id>] [--json]`. */
export const parseWaitArgs = (args: ReadonlyArray<string>): Parsed<WaitArgs> => {
  const split = splitArgs(args, ["--timeout", "--process"], ["--json"]);
  if ("error" in split) return split;
  const timeout = split.values.get("--timeout");
  const timeoutMs = timeout === undefined ? null : parseDuration(timeout);
  if (timeoutMs === null && timeout !== undefined) return { error: DURATION_ISSUE };
  return {
    args: {
      session: split.session,
      process: split.values.get("--process") ?? null,
      timeoutMs,
      json: split.on.has("--json"),
    },
  };
};

export const DURATION_ISSUE = "--timeout takes a duration above 0: 90 or 90s, 5m, 1h";

/**
 * The exit status `mend wait` and `mend service run --wait` give when the timeout passed first, as
 * `timeout(1)` does. What was waited for keeps running.
 */
export const WAIT_TIMED_OUT = 124;

/** A full session id: one `GET /sessions/:id` finds it, settled or not. */
export const isSessionId = (word: string): boolean =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(word);

// ─── a Service's start ──────────────────────────────────────────────────────

/**
 * How `mend service run --wait` ends, beyond 0 (the port answered), 1 (Mend refused the start or
 * could not be asked) and `WAIT_TIMED_OUT` (still starting when the timeout passed).
 */
export const SERVICE_PROCESS_ENDED = 2;
export const SERVICE_WORKSPACE_ENDED = 3;

/** The slice of a Service's view (`GET /services`) a wait and `mend logs --service` read. */
export interface ServiceViewSlice {
  readonly service: {
    readonly id: string;
    readonly sessionId: string;
    readonly name: string;
    readonly currentAttemptId: string | null;
  };
  readonly attempts: ReadonlyArray<{
    readonly id: string;
    readonly status: string;
    readonly exitCode?: number | null;
    readonly exitedAt: string | null;
    readonly sealantSessionId: string | null;
    readonly createdAt?: string;
    /** `serviceStartCorrelation(serviceId, startId)` on an attempt a start began under an id. */
    readonly launchCorrelationId?: string | null;
  }>;
  readonly currentForward: { readonly id: string } | null;
  readonly latestObservation: {
    readonly forwardId: string;
    readonly state: string;
    readonly lastObservedAt?: string;
  } | null;
}

/** One read of a starting Service: every Service listed, ended ones included, and its session. */
export interface ServiceStartRead<V extends ServiceViewSlice = ServiceViewSlice> {
  readonly services: ReadonlyArray<V>;
  /** The session's status, or null once the server no longer has the session. */
  readonly sessionStatus: string | null;
}

/**
 * The one attempt a wait judges: the attempt this client's start began, in the session it was
 * started in. `attemptId` once known (the start answered with it, or a read found it); until then
 * the start's own id, which the server stamps on that attempt keyed by its Service. Never
 * whichever attempt is current: another client may have started, restarted or stopped the Service.
 */
export interface ServiceStartTarget {
  readonly attemptId: string | null;
  readonly sessionId: string;
  readonly startId: string;
}

/** Whether `attempt` of `view`'s Service is the one a start with `startId` began. */
const begunBy = (
  view: ServiceViewSlice,
  attempt: ServiceViewSlice["attempts"][number],
  startId: string,
): boolean => attempt.launchCorrelationId === serviceStartCorrelation(view.service.id, startId);

/** The attempt `target` names, and the Service it belongs to, in what one read listed. */
export const findStartAttempt = <V extends ServiceViewSlice>(
  services: ReadonlyArray<V>,
  target: ServiceStartTarget,
): { readonly view: V; readonly attempt: V["attempts"][number] } | undefined => {
  for (const view of services) {
    if (view.service.sessionId !== target.sessionId) continue;
    const attempt = view.attempts.find((candidate) =>
      target.attemptId !== null
        ? candidate.id === target.attemptId
        : begunBy(view, candidate, target.startId),
    );
    if (attempt !== undefined) return { view, attempt };
  }
  return undefined;
};

/** What every start id stamp starts with: how an older server, which stamps none, is told apart. */
const STAMP_KIND = serviceStartCorrelation("", "").split(":")[0] ?? "service-start";

/**
 * The attempt a start answered with: the one carrying the start's id, or, from a server older
 * than start ids, the Service's current attempt as that very answer read it.
 */
export const answeredAttemptId = (view: ServiceViewSlice, startId: string): string | null => {
  const own = view.attempts.find((attempt) => begunBy(view, attempt, startId));
  if (own !== undefined) return own.id;
  // A server that stamps start ids stamped this start's attempt; only an older one stamps none.
  const stamps = view.attempts.some(
    (attempt) => attempt.launchCorrelationId?.startsWith(`${STAMP_KIND}:`) === true,
  );
  return stamps ? null : view.service.currentAttemptId;
};

const timeOf = (iso: string | undefined): number | null => {
  if (iso === undefined) return null;
  const at = Date.parse(iso);
  return Number.isFinite(at) ? at : null;
};

/**
 * Whether the port answered for this attempt: the attempt is the Service's current one, the
 * observation is of the Service's current forward, says `reachable`, and was made after the
 * attempt began (a restart keeps its predecessor's forward and, until its own probe, its
 * predecessor's observation). A server that sends no times is taken at its observation.
 */
const answeredFor = (
  view: ServiceViewSlice,
  attempt: ServiceViewSlice["attempts"][number],
): boolean => {
  const observation = view.latestObservation;
  if (view.service.currentAttemptId !== attempt.id || view.currentForward === null) return false;
  if (observation === null || observation.forwardId !== view.currentForward.id) return false;
  if (observation.state !== "reachable") return false;
  const began = timeOf(attempt.createdAt);
  const observed = timeOf(observation.lastObservedAt);
  return began === null || observed === null || observed >= began;
};

export type ServiceStartState<V extends ServiceViewSlice = ServiceViewSlice> =
  | { readonly kind: "answered"; readonly processId: string; readonly view: V }
  /** Its process runs and its port has not answered: building, installing, booting. */
  | { readonly kind: "starting"; readonly processId: string | null }
  | {
      readonly kind: "process-ended";
      readonly processId: string;
      readonly status: string;
      readonly exitCode: number | null;
    }
  /** The server no longer has the session: it went, its workspace with it. */
  | { readonly kind: "workspace-ended"; readonly sessionStatus: null };

/**
 * What one read says about the attempt a start began. Its own end comes first, whatever the session
 * reads: a session settles when its last process ends, while a workspace another session shares
 * stays up, so a settled session is no evidence the workspace ended first. A session the server no
 * longer has took its workspace with it. Then the port answering for this attempt. Anything else is
 * still starting.
 */
export const serviceStartStateOf = <V extends ServiceViewSlice>(
  read: ServiceStartRead<V>,
  target: ServiceStartTarget,
): ServiceStartState<V> => {
  const found = findStartAttempt(read.services, target);
  if (found !== undefined && found.attempt.exitedAt !== null) {
    return {
      kind: "process-ended",
      processId: found.attempt.id,
      status: found.attempt.status,
      exitCode: found.attempt.exitCode ?? null,
    };
  }
  if (read.sessionStatus === null) return { kind: "workspace-ended", sessionStatus: null };
  if (found === undefined) return { kind: "starting", processId: target.attemptId };
  return answeredFor(found.view, found.attempt)
    ? { kind: "answered", processId: found.attempt.id, view: found.view }
    : { kind: "starting", processId: found.attempt.id };
};

export type ServiceWaitOutcome<V extends ServiceViewSlice = ServiceViewSlice> =
  | Exclude<ServiceStartState<V>, { readonly kind: "starting" }>
  /** The deadline passed while the Service was still starting; `last` is the last state read. */
  | { readonly kind: "timeout"; readonly last: ServiceStartState<V> | null }
  /** The start got no answer, and no attempt of it appeared for `unreachableAfterMs`. */
  | { readonly kind: "no-attempt" };

export interface ServiceWaitOptions<V extends ServiceViewSlice> extends Clock {
  readonly read: () => Promise<ServiceStartRead<V>>;
  readonly target: ServiceStartTarget;
  /** When to give up, on the clock's time; null waits as long as the Service is starting. */
  readonly deadline: number | null;
  /** Called with each state read while the Service is still starting. */
  readonly onStarting?: (state: Extract<ServiceStartState, { readonly kind: "starting" }>) => void;
}

/**
 * Read a starting Service until its port answers for the attempt this start began, that attempt
 * ends, the session goes, or the deadline passes. The attempt is pinned the first time a read finds
 * it, and only it is judged from then on. A Service that is building, installing or booting keeps
 * the wait going however long that takes: only the deadline bounds it. Reads that get no answer are
 * retried, as `mend wait` does, and a refusal is thrown.
 */
export const waitForServiceStart = async <V extends ServiceViewSlice>(
  options: ServiceWaitOptions<V>,
): Promise<ServiceWaitOutcome<V>> => {
  const pollMs = options.pollMs ?? 2000;
  const discoverWithinMs = options.unreachableAfterMs ?? 60_000;
  const since = options.now();
  let target = options.target;
  let last: ServiceStartState<V> | null = null;
  for (;;) {
    const got = await readThrough(options.read, options, options.deadline);
    if (!got.done) return { kind: "timeout", last };
    const state = serviceStartStateOf(got.value, target);
    if (state.kind !== "starting") return state;
    last = state;
    if (state.processId === null) {
      if (options.now() - since >= discoverWithinMs) return { kind: "no-attempt" };
    } else if (target.attemptId === null) {
      target = { ...target, attemptId: state.processId };
    }
    options.onStarting?.(state);
    const left =
      options.deadline === null ? pollMs : Math.min(pollMs, options.deadline - options.now());
    if (left <= 0) return { kind: "timeout", last };
    await options.sleep(left);
  }
};

/**
 * The slice of a recipe start's progress (`GET /sessions/:id/services/starts/:startId`) the CLI
 * reads: each recipe of its plan, dependencies first and the Service asked for last.
 */
export interface ServiceStartProgressSlice {
  readonly service: string;
  readonly state: string;
  readonly steps: ReadonlyArray<{
    readonly name: string;
    readonly port: number;
    readonly state: string;
    readonly reason: string | null;
  }>;
  readonly message: string | null;
  /** `[setup]` in the plan; absent from a server before 0.37's setup, null with none declared. */
  readonly setup?: ServiceStartSetupSlice | null;
}

export interface ServiceStartSetupSlice {
  readonly state: string;
  readonly step: string | null;
  readonly reason: string | null;
}

export const planSetupLine = (setup: ServiceStartSetupSlice): string | null => {
  switch (setup.state) {
    case "waiting":
      return setup.reason === null ? null : `setup · waiting · ${setup.reason}`;
    case "running":
      return setup.step === null ? "setup · running" : `setup · running \`${setup.step}\``;
    case "ran":
      return "setup · done";
    case "unchanged":
      return "setup · unchanged since it last ran here · not run";
    case "refused":
      return `setup · refused · ${setup.reason ?? ".mend/mend.toml refuses [setup]"} · started without it`;
    case "failed":
      return `setup · did not finish${setup.reason === null ? "" : ` · ${setup.reason}`}`;
    case "stopped":
      return "setup · stopped";
    default:
      return null;
  }
};

/** One recipe of a plan as a person reads it. */
export const planStepLine = (step: ServiceStartProgressSlice["steps"][number]): string | null => {
  const because = step.reason === null ? "" : ` · ${step.reason}`;
  switch (step.state) {
    case "starting":
      return `${step.name} · starting · waiting for :${step.port} to answer`;
    case "ready":
      return `${step.name} · answered on :${step.port}`;
    case "reused":
      return `${step.name} · already running · answered on :${step.port}`;
    case "not-ready":
      return `${step.name} · :${step.port} has not answered${because}`;
    case "stopped":
      return `${step.name} · stopped`;
    case "failed":
      return `${step.name} · did not start${because}`;
    default:
      return null;
  }
};

export type ServicePlanOutcome =
  | { readonly kind: "began" }
  | { readonly kind: "ended"; readonly message: string }
  /** The server has no start under this id: older than plans, or restarted since. */
  | { readonly kind: "unknown" }
  | { readonly kind: "timeout" };

/**
 * Poll a recipe start's plan until the Service asked for begins, the plan ends without it, or the
 * deadline passes. `onStep` hears each recipe once per state it reaches.
 */
export const followServicePlan = async (
  options: Clock & {
    readonly read: () => Promise<ServiceStartProgressSlice | null>;
    readonly deadline: number | null;
    readonly onStep?: (step: ServiceStartProgressSlice["steps"][number]) => void;
    readonly onSetup?: (setup: ServiceStartSetupSlice) => void;
  },
): Promise<ServicePlanOutcome> => {
  const pollMs = options.pollMs ?? 2000;
  const said = new Map<string, string>();
  let setupSaid: string | null = null;
  for (;;) {
    const got = await readThrough(options.read, options, options.deadline);
    if (!got.done) return { kind: "timeout" };
    const progress = got.value;
    if (progress === null) return { kind: "unknown" };
    const setup = progress.setup ?? null;
    if (setup !== null && setupSaid !== `${setup.state} ${setup.step}`) {
      setupSaid = `${setup.state} ${setup.step}`;
      options.onSetup?.(setup);
    }
    for (const step of progress.steps) {
      if (said.get(step.name) === step.state) continue;
      said.set(step.name, step.state);
      options.onStep?.(step);
    }
    if (progress.state === "failed" || progress.state === "stopped") {
      return { kind: "ended", message: progress.message ?? `${progress.service} was not started` };
    }
    const target = progress.steps.at(-1)?.state;
    if (
      progress.state === "started" ||
      target === "starting" ||
      target === "ready" ||
      target === "not-ready"
    ) {
      return { kind: "began" };
    }
    const left =
      options.deadline === null ? pollMs : Math.min(pollMs, options.deadline - options.now());
    if (left <= 0) return { kind: "timeout" };
    await options.sleep(left);
  }
};

/**
 * One read, retried while it fails without an answer, within the deadline: the value, or
 * `{ done: false }` when the deadline passed first. A refusal is thrown at once.
 */
export const readWithin = <T>(
  read: () => Promise<T>,
  clock: Clock,
  deadline: number | null,
): Promise<Bounded<T>> => readThrough(read, clock, deadline);

const candidateLine = (view: ServiceViewSlice): string =>
  `${view.service.id} (session ${view.service.sessionId.slice(0, 8)})`;

/**
 * The process `mend logs --service` reads: the current attempt of the Service `needle` names. A
 * Service's full id names it before anything else (a Service may be named like another's id); then
 * a name, then a prefix of an id. Within `sessionId` when one is given. Two Services one word names
 * are refused, each listed by its full id, which names it alone.
 */
export const pickServiceAttempt = (
  services: ReadonlyArray<ServiceViewSlice>,
  needle: string,
  sessionId: string | null,
):
  | { readonly service: ServiceViewSlice; readonly processId: string }
  /** `named`: some Service answers to `needle`, and the error is about it. */
  | { readonly error: string; readonly named: boolean } => {
  const inScope = services.filter(
    (view) => sessionId === null || view.service.sessionId === sessionId,
  );
  const byId = inScope.filter((view) => view.service.id === needle);
  const byName = inScope.filter((view) => view.service.name === needle);
  const matches =
    byId.length > 0
      ? byId
      : byName.length > 0
        ? byName
        : inScope.filter((view) => view.service.id.startsWith(needle));
  const [chosen] = matches;
  if (chosen === undefined) {
    return {
      error: `no Service ${sessionId === null ? "" : "of this session "}is named "${needle}" or has an id starting with it`,
      named: false,
    };
  }
  if (matches.length > 1) {
    return {
      error: `"${needle}" names ${matches.length} Services · name one by its id: ${matches.map(candidateLine).join(", ")}`,
      named: true,
    };
  }
  const name = chosen.service.name;
  const attemptId = chosen.service.currentAttemptId;
  if (attemptId === null) {
    return {
      error: `Service ${name} has no attempt yet: Mend has run no process for it, so nothing is recorded (an adopted port has none; mend service run starts one)`,
      named: true,
    };
  }
  const attempt = chosen.attempts.find((candidate) => candidate.id === attemptId);
  if (attempt === undefined || attempt.sealantSessionId === null) {
    return {
      error: `Service ${name}'s attempt ${attemptId.slice(0, 8)} has not opened its terminal yet, so nothing is recorded · try again in a moment`,
      named: true,
    };
  }
  return { service: chosen, processId: attemptId };
};
