/**
 * The `mend` CLI as this plugin uses it, on the machine where the thread's agent runs. The plugin
 * holds no Mend login of its own: every answer comes from the CLI, signed in as the person.
 *
 * What the CLI prints can carry a one-use link, so nothing it prints is shown or logged raw: the
 * tab shows only an envelope's `error.message`, Mend's own words, or a fixed sentence of ours.
 */
import { execFile } from "node:child_process";

import { z } from "zod";

/**
 * `mend embed … --json` (SLNT-1596), in the CLI's v1 envelope: on success a link the Mend page
 * trades for access, once, in a frame on the origin named; otherwise an `error.code` to switch on.
 */
const EmbedAnswer = z.union([
  z.object({
    status: z.literal("done"),
    data: z.object({ url: z.string().url(), expiresAt: z.string().min(1) }),
  }),
  z.object({
    status: z.string(),
    error: z.object({ code: z.string(), message: z.string() }),
  }),
]);

/** One row of `mend acp sessions --json`: an ACP session this machine opened. */
const AcpSessionRow = z.object({
  sessionId: z.string().nullable(),
  server: z.string(),
  threadId: z.string().nullable(),
  client: z.string().nullable(),
  updatedAt: z.string(),
});

const AcpSessions = z.object({ sessions: z.array(AcpSessionRow) });

/** Why the CLI gave no answer the tab can use. */
export type CliTrouble =
  /** No `mend` on the PATH of the process that runs bb's agents. */
  | { readonly _tag: "MendMissing" }
  /** The CLI has no login, or the server refused the one it has. */
  | { readonly _tag: "SignedOut" }
  /** Anything else: Mend's words from an envelope, or a fixed sentence of ours. */
  | { readonly _tag: "Failed"; readonly message: string };

export type EmbedOutcome =
  | { readonly _tag: "Link"; readonly url: string; readonly expiresAt: string }
  /** The thread has no Mend session yet: its first prompt starts one. */
  | { readonly _tag: "NoSession" }
  | CliTrouble;

export type SessionOutcome =
  | {
      readonly _tag: "Session";
      readonly sessionUrl: string;
      /** The origin of the server the `mend` CLI is signed in to: the only one the tab frames. */
      readonly mendOrigin: string;
    }
  | { readonly _tag: "NoSession" }
  | CliTrouble;

/** What running one command gave back. */
export interface CliRun {
  /** The exit code; null when the command never started or was killed. */
  readonly code: number | null;
  /** The command was not found. */
  readonly missing: boolean;
  readonly stdout: string;
}

/**
 * Runs `mend` with the given arguments, ended at once when `signal` aborts. Tests pass their own
 * `mend` through `PATH`.
 */
export type CliRunner = (args: ReadonlyArray<string>, signal?: AbortSignal) => Promise<CliRun>;

const RUN_TIMEOUT_MS = 20_000;
const MAX_OUTPUT_BYTES = 256 * 1024;

/** `mend`, found on this process's PATH. Its stderr is read by nobody: it is never shown. */
export const runMend =
  (env: NodeJS.ProcessEnv = process.env): CliRunner =>
  (args, signal) =>
    new Promise((resolve) => {
      execFile(
        "mend",
        [...args],
        {
          env,
          timeout: RUN_TIMEOUT_MS,
          maxBuffer: MAX_OUTPUT_BYTES,
          windowsHide: true,
          ...(signal === undefined ? {} : { signal }),
        },
        (error, stdout) => {
          if (error === null) {
            resolve({ code: 0, missing: false, stdout });
            return;
          }
          const missing = "code" in error && error.code === "ENOENT";
          const code = typeof error.code === "number" ? error.code : null;
          resolve({ code, missing, stdout });
        },
      );
    });

/** The CLI's documented exit code for "not ready" (`mend embed`: the thread has no session yet). */
const NOT_READY = 4;

/** Shown when the server the link points at is not the one the `mend` CLI is signed in to. */
export const WRONG_ORIGIN =
  "Mend answered with a link to another server than the one this machine's mend CLI is signed in to, so it was not opened.";

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** A run that gave no envelope: a fixed sentence naming the command, never what it printed. */
const troubleOf = (run: CliRun, command: string): CliTrouble =>
  run.missing
    ? { _tag: "MendMissing" }
    : {
        _tag: "Failed",
        message:
          run.code === null
            ? `${command} did not finish.`
            : `${command} failed (exit ${String(run.code)}). Is the mend CLI up to date?`,
      };

/**
 * An envelope's failure by its code. Mend's own words are shown as they are. `usage` means this
 * plugin called `mend embed` wrongly: it is logged, without the arguments, which name the thread.
 */
const failureOf = (error: { readonly code: string; readonly message: string }): EmbedOutcome => {
  switch (error.code) {
    case "no-session":
      return { _tag: "NoSession" };
    case "signed-out":
      return { _tag: "SignedOut" };
    case "usage":
      console.error("mend embed refused the arguments this plugin passed (usage)");
      return {
        _tag: "Failed",
        message: "This plugin and the mend CLI disagree on mend embed; update both.",
      };
    default:
      return { _tag: "Failed", message: error.message };
  }
};

/** An http(s) URL's origin; null for anything else. */
export const httpOriginOf = (url: string): string | null => {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null;
  } catch {
    return null;
  }
};

/**
 * The page of the thread's Mend session in Mend's web app, signed in by the browser's own cookie,
 * and the origin of the server the CLI is signed in to. From `mend acp sessions --thread <id>
 * --json`: the newest row bb started (`--client bb`) that has a session.
 */
export const sessionPage = async (
  run: CliRunner,
  input: { readonly threadId: string },
  signal?: AbortSignal,
): Promise<SessionOutcome> => {
  const result = await run(["acp", "sessions", "--thread", input.threadId, "--json"], signal);
  if (result.code !== 0) return troubleOf(result, "mend acp sessions");
  const listed = AcpSessions.safeParse(parseJson(result.stdout.trim()));
  if (!listed.success)
    return {
      _tag: "Failed",
      message: "mend acp sessions printed no list. Is the mend CLI up to date?",
    };
  const newest = listed.data.sessions
    .filter(
      (row) => row.threadId === input.threadId && row.client === "bb" && row.sessionId !== null,
    )
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  if (newest?.sessionId == null) return { _tag: "NoSession" };
  const mendOrigin = httpOriginOf(newest.server);
  if (mendOrigin === null)
    return { _tag: "Failed", message: "The mend CLI's server is not an http(s) address." };
  const server = newest.server.replace(/\/+$/u, "");
  return {
    _tag: "Session",
    sessionUrl: `${server}/sessions/${encodeURIComponent(newest.sessionId)}`,
    mendOrigin,
  };
};

/**
 * A link that opens the thread's Mend session in a frame on `frameOrigin`, only when it points at
 * the server the `mend` CLI is signed in to: the link's own word for where it goes is not trusted.
 *
 * `mend embed --thread <id> --client bb --frame-origin <origin> --json` (SLNT-1596).
 */
export const embedLink = async (
  run: CliRunner,
  input: { readonly threadId: string; readonly frameOrigin: string },
  signal?: AbortSignal,
): Promise<EmbedOutcome> => {
  const session = await sessionPage(run, { threadId: input.threadId }, signal);
  if (session._tag !== "Session") return session;
  const result = await run(
    [
      "embed",
      "--thread",
      input.threadId,
      "--client",
      "bb",
      "--frame-origin",
      input.frameOrigin,
      "--json",
    ],
    signal,
  );
  const answer = EmbedAnswer.safeParse(parseJson(result.stdout.trim()));
  if (answer.success) {
    if (!("data" in answer.data)) return failureOf(answer.data.error);
    if (httpOriginOf(answer.data.data.url) !== session.mendOrigin)
      return { _tag: "Failed", message: WRONG_ORIGIN };
    return { _tag: "Link", url: answer.data.data.url, expiresAt: answer.data.data.expiresAt };
  }
  if (result.code === NOT_READY) return { _tag: "NoSession" };
  return result.code === 0
    ? { _tag: "Failed", message: "mend embed printed no link. Is the mend CLI up to date?" }
    : troubleOf(result, "mend embed");
};
