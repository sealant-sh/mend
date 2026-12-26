import {
  ServerLogEvent,
  type ServerLogLevel,
  type ServerLogLine,
  type ServerLogService,
  serverLogStreamPath,
} from "@mend/api-contracts/server-log-events";
import { subscribeSse } from "@mend/api-contracts/sse";
import { useEffect, useState } from "react";

/** A log stream silent past two of its 20-second keepalives is dead, and opened again. */
const STREAM_IDLE = "50 seconds";

/** Lines the page keeps; older ones fall away as new ones arrive. */
export const LINES_KEPT = 5_000;

/** The process filter: which of the bundle's processes the page reads. */
export type ProcessChoice =
  | "all"
  | "worker"
  | "mend-api"
  | "sealant-api"
  | "ssh"
  | "web"
  | "t3"
  | "supervisor";

export const PROCESS_CHOICES: ReadonlyArray<{
  readonly value: ProcessChoice;
  readonly label: string;
  /** What the stream reads; every process when absent. */
  readonly services?: ReadonlyArray<ServerLogService>;
}> = [
  { value: "all", label: "All processes" },
  { value: "worker", label: "Worker and microVMs", services: ["sealant-worker"] },
  { value: "mend-api", label: "Mend API", services: ["mend-api"] },
  { value: "sealant-api", label: "Sealant API", services: ["sealant-api", "sealant-migrate"] },
  { value: "ssh", label: "SSH gateway", services: ["sealant-ssh-gateway"] },
  { value: "web", label: "Web", services: ["mend-web"] },
  { value: "t3", label: "T3 Code gateway", services: ["mend-t3-gateway"] },
  // What starts the others: when each started, and when one ended and was started again.
  { value: "supervisor", label: "Supervisor", services: ["supervisor"] },
];

export const servicesOfChoice = (
  choice: ProcessChoice,
): ReadonlyArray<ServerLogService> | undefined =>
  PROCESS_CHOICES.find((each) => each.value === choice)?.services;

/** The level filter. */
export type LevelChoice = "all" | "warn" | "error";

export const LEVEL_CHOICES: ReadonlyArray<{ readonly value: LevelChoice; readonly label: string }> =
  [
    { value: "all", label: "All levels" },
    { value: "warn", label: "Warnings and errors" },
    { value: "error", label: "Errors" },
  ];

const RANK: Record<ServerLogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

/** A launch the page narrows to: its workspace, and its session, whichever a line names. */
export interface LaunchFilter {
  readonly workspaceId: string | null;
  readonly sessionId: string;
}

export interface LineFilter {
  readonly level: LevelChoice;
  /** Words the line must contain, in any case; empty matches every line. */
  readonly search: string;
  readonly launch: LaunchFilter | null;
}

/** Whether a line names this launch: its fields, or its id anywhere in what it printed. */
const aboutLaunch = (line: ServerLogLine, launch: LaunchFilter): boolean =>
  line.sessionId === launch.sessionId ||
  (launch.workspaceId !== null &&
    (line.workspaceId === launch.workspaceId || line.message.includes(launch.workspaceId))) ||
  line.message.includes(launch.sessionId);

export const matchesLine = (line: ServerLogLine, filter: LineFilter): boolean => {
  if (filter.level !== "all" && RANK[line.level] < RANK[filter.level]) return false;
  if (filter.launch !== null && !aboutLaunch(line, filter.launch)) return false;
  const search = filter.search.trim().toLowerCase();
  if (search === "") return true;
  return `${line.service} ${line.message}`.toLowerCase().includes(search);
};

const pad = (value: number, width = 2) => String(value).padStart(width, "0");

/** `14:02:11.204`, in the browser's time zone. */
export const lineTime = (time: string): string => {
  const date = new Date(time);
  if (Number.isNaN(date.getTime())) return time;
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
};

/** Effect's pretty logger's own time, level and fiber at the start of a line: the row shows both. */
const PRETTY_PREFIX = /^\[\d{2}:\d{2}:\d{2}\.\d{3}\] [A-Z]+ \(#\d+\)[^:\n]*: /;

/** What a row shows of a line: what was printed, without a time and level the row already shows. */
export const shownMessage = (message: string): string => message.replace(PRETTY_PREFIX, "");

/** The lines as text, one per line as they were printed, for Copy and Download. */
export const linesText = (lines: ReadonlyArray<ServerLogLine>): string =>
  lines.map((line) => `${line.time} ${line.service} ${line.level} ${line.message}`).join("\n");

/** What the page holds of the stream. */
export interface ServerLogState {
  /** The stream answered: until then there is nothing to say. */
  readonly opened: boolean;
  /** Every line the stream sent before `caught-up` has arrived. */
  readonly caughtUp: boolean;
  readonly lines: ReadonlyArray<ServerLogLine>;
  /** The server keeps no output here, in its own words. */
  readonly unavailable: string | null;
  /** Why the stream stopped for good. */
  readonly failure: string | null;
}

export const EMPTY_SERVER_LOG: ServerLogState = {
  opened: false,
  caughtUp: false,
  lines: [],
  unavailable: null,
  failure: null,
};

/**
 * The state after some frames. `fresh` says the stream was opened again: it starts again with what
 * the server kept, so the lines held so far are replaced, never repeated.
 */
export const withServerLogEvents = (
  state: ServerLogState,
  events: ReadonlyArray<ServerLogEvent>,
  fresh = false,
): ServerLogState => {
  if (events.length === 0 && !fresh) return state;
  const added: Array<ServerLogLine> = [];
  let caughtUp = fresh ? false : state.caughtUp;
  let unavailable = state.unavailable;
  for (const event of events) {
    if (event.t === "line") added.push(event.line);
    else if (event.t === "caught-up") caughtUp = true;
    else unavailable = event.message;
  }
  const base = fresh ? [] : state.lines;
  const lines = added.length === 0 ? base : [...base, ...added];
  return {
    opened: true,
    caughtUp,
    lines: lines.length > LINES_KEPT ? lines.slice(-LINES_KEPT) : lines,
    unavailable,
    failure: state.failure,
  };
};

/**
 * The server's process output for its operators (`GET /api/operator/logs/stream`): what it kept,
 * then each line as it is printed. Nothing is read on a timer; a dropped stream is opened again,
 * and starts again from what the server kept. Frames that arrive together are applied in one
 * render. Another process choice opens a new stream.
 */
export const useServerLog = (
  choice: ProcessChoice,
): { readonly state: ServerLogState; readonly retry: () => void } => {
  const [state, setState] = useState<ServerLogState>(EMPTY_SERVER_LOG);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setState(EMPTY_SERVER_LOG);
    const controller = new AbortController();
    let pending: Array<ServerLogEvent> = [];
    let fresh = true;
    let frame: number | null = null;
    const flush = () => {
      frame = null;
      const events = pending;
      const reopened = fresh;
      pending = [];
      fresh = false;
      setState((current) => withServerLogEvents(current, events, reopened));
    };
    const schedule = () => {
      frame ??= requestAnimationFrame(flush);
    };
    subscribeSse({
      url: serverLogStreamPath({ services: servicesOfChoice(choice) }),
      schema: ServerLogEvent,
      idleTimeout: STREAM_IDLE,
      signal: controller.signal,
      onConnection: (event) => {
        if (event._tag !== "opened") return;
        // A reconnect sends what the server kept again: what was held is replaced by it.
        pending = [];
        fresh = true;
        schedule();
      },
      onMessage: (message) => {
        pending.push(message.data);
        // Nothing follows `unavailable`: the stream is closed here.
        if (message.data.t === "unavailable") controller.abort();
        schedule();
      },
      onError: (error) =>
        setState((current) => ({ ...current, opened: true, failure: error.message })),
    });
    return () => {
      controller.abort();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [choice, attempt]);
  return { state, retry: () => setAttempt((count) => count + 1) };
};

/** Why the stream stopped, in words for the page: the server's answer when it refused. */
export const failureSentence = (failure: string): string => {
  const status = /status (\d{3})/.exec(failure)?.[1];
  if (status === "401")
    return "Mend couldn't read the logs: your sign-in has ended. Sign in again.";
  if (status === "403" || status === "404")
    return `Mend couldn't read the logs: the server refused (${status}). Only its operators can read them.`;
  if (status === "429")
    return "Mend couldn't read the logs: too many log streams are open on this server. Close one.";
  return status === undefined
    ? "Mend couldn't read the logs. Check your connection."
    : `Mend couldn't read the logs: the server answered ${status}.`;
};

/** A launch's words as the page shows them: `Building the workspace image, step 24 of 24`. */
export const launchWords = (words: string | null): string => {
  if (words === null) return "Starting";
  const plain = words
    .replace(/ · step (\d+)\/(\d+)/, ", step $1 of $2")
    .replace(/ · step (\d+)/, ", step $1")
    .replace(/^waiting · /, "")
    .replace(/^queued · waiting for a worker/, "waiting for a free machine");
  return plain.charAt(0).toUpperCase() + plain.slice(1);
};

/** How long since `since`: `40 s`, `11 min`, `2 h 5 min`. */
export const elapsedWords = (since: string, now: Date): string => {
  const seconds = Math.max(0, Math.floor((now.getTime() - new Date(since).getTime()) / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
};
