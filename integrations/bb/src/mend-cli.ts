/**
 * The `mend` CLI as this plugin uses it, on the machine where the thread's agent runs. The plugin
 * holds no Mend login of its own: every answer comes from the CLI, signed in as the person.
 *
 * What the CLI prints can carry a one-use link, so nothing here logs or keeps it: the caller gets
 * the parsed value and decides where it goes.
 */
import { execFile } from "node:child_process";

import { z } from "zod";

/** `mend embed … --json` (SLNT-1596): a link the Mend page trades for access, once, in a frame. */
const EmbedLinkFields = z.object({
  url: z.string().url(),
  expiresAt: z.string().min(1),
});

/** The CLI's v1 envelope around it (`{ v: 1, status: "done", data }`), or the fields alone. */
const EmbedLink = z.union([
  z.object({ status: z.literal("done"), data: EmbedLinkFields }).transform(({ data }) => data),
  EmbedLinkFields,
]);

/** One row of `mend acp sessions --json`: an ACP session this machine opened. */
const AcpSessionRow = z.object({
  sessionId: z.string().nullable(),
  server: z.string().url(),
  threadId: z.string().nullable(),
  client: z.string().nullable(),
  updatedAt: z.string(),
});

const AcpSessions = z.object({ sessions: z.array(AcpSessionRow) });

/** The CLI's versioned failure (`{ v, status, error: { code, message, fix } }`), when it wrote one. */
const CommandFailure = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});

/** Why the CLI gave no answer the tab can use. */
export type CliTrouble =
  /** No `mend` on the PATH of the process that runs bb's agents. */
  | { readonly _tag: "MendMissing" }
  /** The CLI has no login, or the server refused the one it has. */
  | { readonly _tag: "SignedOut" }
  /** Anything else, in the CLI's own words with credentials already taken out by it. */
  | { readonly _tag: "Failed"; readonly message: string };

export type EmbedOutcome =
  | { readonly _tag: "Link"; readonly url: string; readonly expiresAt: string }
  /** The thread has no Mend session yet: its first prompt starts one. */
  | { readonly _tag: "NoSession" }
  | CliTrouble;

export type SessionOutcome =
  | { readonly _tag: "Session"; readonly sessionUrl: string }
  | { readonly _tag: "NoSession" }
  | CliTrouble;

/** What running one command gave back. */
export interface CliRun {
  /** The exit code; null when the command never started or was killed. */
  readonly code: number | null;
  /** The command was not found. */
  readonly missing: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs `mend` with the given arguments. Tests pass their own `mend` through `PATH`. */
export type CliRunner = (args: ReadonlyArray<string>) => Promise<CliRun>;

const RUN_TIMEOUT_MS = 20_000;
const MAX_OUTPUT_BYTES = 256 * 1024;

/** `mend`, found on this process's PATH. */
export const runMend =
  (env: NodeJS.ProcessEnv = process.env): CliRunner =>
  (args) =>
    new Promise((resolve) => {
      execFile(
        "mend",
        [...args],
        { env, timeout: RUN_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true },
        (error, stdout, stderr) => {
          if (error === null) {
            resolve({ code: 0, missing: false, stdout, stderr });
            return;
          }
          const missing = "code" in error && error.code === "ENOENT";
          const code = typeof error.code === "number" ? error.code : null;
          resolve({ code, missing, stdout, stderr });
        },
      );
    });

/** The CLI's documented exit code for "not ready" (`mend embed`: the thread has no session yet). */
const NOT_READY = 4;

/**
 * The envelope's codes for a login the server will not take. SLNT-1596 names `mend embed`'s
 * own; until then the request layer's words below decide.
 */
const SIGNED_OUT_CODES = new Set(["signed_out", "not_signed_in", "unauthorized"]);

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** The first line of what the CLI said, without its `mend: ` prefix. */
const wordsOf = (run: CliRun): string => {
  const line = (run.stderr.trim() || run.stdout.trim()).split("\n")[0] ?? "";
  return line.replace(/^mend:\s*/u, "").slice(0, 300) || `mend exited with ${String(run.code)}`;
};

/** A run that failed, as the trouble the tab shows. */
const troubleOf = (run: CliRun): CliTrouble => {
  if (run.missing) return { _tag: "MendMissing" };
  const failure = CommandFailure.safeParse(parseJson(run.stdout.trim()));
  if (failure.success) {
    if (SIGNED_OUT_CODES.has(failure.data.error.code)) return { _tag: "SignedOut" };
    return { _tag: "Failed", message: failure.data.error.message };
  }
  // The CLI's request layer ends every login failure with the command that fixes it.
  if (/not signed in|run: mend login/u.test(run.stderr)) return { _tag: "SignedOut" };
  return { _tag: "Failed", message: wordsOf(run) };
};

/**
 * A link that opens the thread's Mend session in a frame on `frameOrigin`.
 *
 * `mend embed --thread <id> --client bb --frame-origin <origin> --json` (SLNT-1596).
 */
export const embedLink = async (
  run: CliRunner,
  input: { readonly threadId: string; readonly frameOrigin: string },
): Promise<EmbedOutcome> => {
  const result = await run([
    "embed",
    "--thread",
    input.threadId,
    "--client",
    "bb",
    "--frame-origin",
    input.frameOrigin,
    "--json",
  ]);
  if (result.code === NOT_READY) return { _tag: "NoSession" };
  if (result.code !== 0) return troubleOf(result);
  const link = EmbedLink.safeParse(parseJson(result.stdout.trim()));
  if (!link.success) return { _tag: "Failed", message: "mend embed printed no link" };
  return { _tag: "Link", url: link.data.url, expiresAt: link.data.expiresAt };
};

/**
 * The page of the thread's Mend session in Mend's web app, signed in by the browser's own cookie.
 * From `mend acp sessions --thread <id> --json`; the newest row with a session wins.
 */
export const sessionPage = async (
  run: CliRunner,
  input: { readonly threadId: string },
): Promise<SessionOutcome> => {
  const result = await run(["acp", "sessions", "--thread", input.threadId, "--json"]);
  if (result.code !== 0) return troubleOf(result);
  const listed = AcpSessions.safeParse(parseJson(result.stdout.trim()));
  if (!listed.success) return { _tag: "Failed", message: "mend acp sessions printed no list" };
  const newest = listed.data.sessions
    .filter((row) => row.threadId === input.threadId && row.sessionId !== null)
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  if (newest?.sessionId == null) return { _tag: "NoSession" };
  const server = newest.server.replace(/\/+$/u, "");
  return {
    _tag: "Session",
    sessionUrl: `${server}/sessions/${encodeURIComponent(newest.sessionId)}`,
  };
};
