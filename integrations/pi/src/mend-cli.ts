/**
 * The `mend` CLI as `/mend` uses it, signed in as the person: this extension holds no login. What
 * the CLI prints is parsed with a schema before anything reads it, and nothing here keeps or logs
 * a credential: the CLI's own output already has them taken out, and `withoutCredentials` runs on
 * any text shown from it.
 */
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

import { withoutCredentials } from "./acp-client.ts";

/** What running `mend <args>` gave back. */
export interface CliRun {
  /** No `mend` on pi's PATH. */
  readonly missing: boolean;
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type CliRunner = (args: ReadonlyArray<string>) => Promise<CliRun>;

/** The last line of `text` that is a JSON value, or undefined. */
/**
 * The CLI's JSON answer: the whole output when it is one JSON value (`mend acp sessions --json`
 * prints indented JSON), else its last line that is a JSON object (the v1 envelope is one line).
 */
const lastJson = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // Not one value: read it line by line.
  }
  for (const line of text.trim().split("\n").toReversed()) {
    if (!line.trimStart().startsWith("{")) continue;
    try {
      return JSON.parse(line) as unknown;
    } catch {
      // Not this line.
    }
  }
  return undefined;
};

/** Why the CLI gave no answer: in words a person can act on. */
export const troubleOf = (run: CliRun): string => {
  if (run.missing)
    return "mend is not on pi's PATH: install it with `npm install -g @sealant/mend`.";
  const said = withoutCredentials(
    (run.stderr.trim() || run.stdout.trim()).split("\n").at(-1) ?? "",
  );
  return said === "" ? `mend exited with code ${run.code}.` : said;
};

// ─── mend acp harnesses ──────────────────────────────────────────────────────

const HarnessList = Type.Object({
  data: Type.Object({ harnesses: Type.Array(Type.String()), default: Type.String() }),
});
export type HarnessList = Static<typeof HarnessList>["data"];

/** The agents `mend acp --with` takes, as this `mend` lists them; null when it cannot list them. */
export const listHarnesses = async (run: CliRunner): Promise<HarnessList | null> => {
  const result = await run(["acp", "harnesses", "--json"]);
  if (result.code !== 0) return null;
  const parsed = lastJson(result.stdout);
  return Value.Check(HarnessList, parsed) && parsed.data.harnesses.length > 0 ? parsed.data : null;
};

// ─── mend acp sessions ───────────────────────────────────────────────────────

const SessionRows = Type.Object({
  sessions: Type.Array(
    Type.Object({
      localId: Type.String(),
      sessionId: Type.Union([Type.String(), Type.Null()]),
      server: Type.String(),
      harness: Type.String(),
    }),
  ),
});
export type SessionRow = Static<typeof SessionRows>["sessions"][number];

export type RowOutcome =
  | { readonly _tag: "Row"; readonly row: SessionRow }
  | { readonly _tag: "NotStarted" }
  | { readonly _tag: "Trouble"; readonly message: string };

/** The Mend session an ACP session of this machine drives, from `mend acp sessions`. */
export const sessionRowOf = async (run: CliRunner, localId: string): Promise<RowOutcome> => {
  const result = await run(["acp", "sessions", "--json"]);
  if (result.missing || result.code !== 0) return { _tag: "Trouble", message: troubleOf(result) };
  const parsed = lastJson(result.stdout);
  if (!Value.Check(SessionRows, parsed))
    return {
      _tag: "Trouble",
      message: "mend acp sessions answered in a shape this extension cannot read.",
    };
  const row = parsed.sessions.find((candidate) => candidate.localId === localId);
  return row === undefined || row.sessionId === null
    ? { _tag: "NotStarted" }
    : { _tag: "Row", row };
};

/**
 * The session's page in Mend, or null when the registry's server is no plain web address: only
 * `http:` and `https:`, never a user name or password. The result is a parsed URL's own spelling, so
 * nothing in it is read as an option or a command by the program that opens it.
 */
export const sessionPageOf = (row: SessionRow & { readonly sessionId: string }): string | null => {
  if (!URL.canParse(row.server)) return null;
  const server = new URL(row.server);
  if (server.protocol !== "http:" && server.protocol !== "https:") return null;
  if (server.username !== "" || server.password !== "") return null;
  if (server.search !== "" || server.hash !== "") return null;
  // Set on the checked address itself: a path resolved against the origin, such as `//other/`,
  // would be read as a new host.
  const page = new URL(server.href);
  page.pathname = `${server.pathname.replace(/\/+$/u, "")}/sessions/${encodeURIComponent(row.sessionId)}`;
  if (page.origin !== server.origin || page.username !== "" || page.password !== "") return null;
  return page.href;
};

/**
 * How to open a web page on this platform with no shell and no program that reads its arguments
 * as commands: `cmd /c start` would interpret the address, so Windows uses the URL handler directly.
 */
export const openerFor = (
  platform: NodeJS.Platform,
  page: string,
): { readonly command: string; readonly args: ReadonlyArray<string> } =>
  platform === "darwin"
    ? { command: "open", args: [page] }
    : platform === "win32"
      ? { command: "rundll32", args: ["url.dll,FileProtocolHandler", page] }
      : { command: "xdg-open", args: [page] };

// ─── mend acp status ─────────────────────────────────────────────────────────

const Nullable = <T extends Parameters<typeof Type.Union>[0][number]>(schema: T) =>
  Type.Union([schema, Type.Null()]);

const Attached = Type.Object({
  state: Type.Literal("attached"),
  session: Type.Object({
    title: Type.String(),
    harness: Type.String(),
    status: Type.String(),
    failure: Nullable(Type.String()),
    turnOpen: Type.Boolean(),
  }),
  change: Nullable(
    Type.Object({
      files: Nullable(Type.Number()),
      additions: Nullable(Type.Number()),
      deletions: Nullable(Type.Number()),
      openComments: Type.Number(),
    }),
  ),
  previews: Type.Array(
    Type.Object({
      name: Type.String(),
      state: Nullable(Type.String()),
      url: Nullable(Type.String()),
    }),
  ),
  services: Type.Array(
    Type.Object({ name: Type.String(), state: Type.String(), url: Nullable(Type.String()) }),
  ),
  links: Type.Object({ session: Type.String(), review: Nullable(Type.String()) }),
});
export type AttachedStatus = Static<typeof Attached>;

const StatusAnswer = Type.Union([
  Type.Object({ data: Attached }),
  Type.Object({ data: Type.Object({ state: Type.Literal("no-session") }) }),
  Type.Object({ data: Type.Object({ state: Type.Literal("gone") }) }),
  Type.Object({ error: Type.Object({ code: Type.String(), message: Type.String() }) }),
]);

export type StatusOutcome =
  | { readonly _tag: "Attached"; readonly status: AttachedStatus }
  | { readonly _tag: "NotStarted" }
  | { readonly _tag: "Gone" }
  /** This `mend` has no `mend acp status`: it arrives with a later release. */
  | { readonly _tag: "Unsupported" }
  | { readonly _tag: "Trouble"; readonly message: string };

/** `mend acp status <local id> --json`: the session's state, change, previews and services. */
export const statusOf = async (run: CliRunner, localId: string): Promise<StatusOutcome> => {
  const result = await run(["acp", "status", localId, "--json"]);
  if (result.missing) return { _tag: "Trouble", message: troubleOf(result) };
  const parsed = lastJson(result.stdout);
  if (!Value.Check(StatusAnswer, parsed))
    return result.code === 0
      ? {
          _tag: "Trouble",
          message: "mend acp status answered in a shape this extension cannot read.",
        }
      : /unknown (?:option|flag)|usage:|mend help acp/iu.test(`${result.stderr}${result.stdout}`)
        ? { _tag: "Unsupported" }
        : { _tag: "Trouble", message: troubleOf(result) };
  if ("error" in parsed)
    return { _tag: "Trouble", message: withoutCredentials(parsed.error.message) };
  if (parsed.data.state === "no-session") return { _tag: "NotStarted" };
  if (parsed.data.state === "gone") return { _tag: "Gone" };
  return Value.Check(Attached, parsed.data)
    ? { _tag: "Attached", status: parsed.data }
    : {
        _tag: "Trouble",
        message: "mend acp status answered in a shape this extension cannot read.",
      };
};
