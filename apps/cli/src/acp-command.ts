import * as os from "node:os";
import * as path from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeStdio from "@effect/platform-node/NodeStdio";
import {
  AcpAgent,
  LiveCopyLayer,
  AcpLogin,
  AcpSettings,
  type AcpSettingsShape,
  type AcpStatus,
  type AcpStatusError,
  type AcpStatusQuery,
  CheckoutCapture,
  LoginUnreadable,
  type MendLogin,
  readAcpStatus,
  Registry,
  type RegistryError,
  type RegistryRow,
  StatusSource,
} from "@mend/acp";
import { CONVERSATION_HARNESSES } from "@mend/domain/workbench";
import {
  Cause,
  type Config,
  Effect,
  Exit,
  type FileSystem,
  Layer,
  Logger,
  type Path,
  Redacted,
  type Runtime,
} from "effect";
import { FetchHttpClient, type HttpClient } from "effect/http";
import type * as Stdio from "effect/Stdio";

import { type CommandResult, needsInput, writeCommandResult } from "./command-result.ts";
import { redact } from "./doctor-bundle.ts";
import { redactCredentials, shellWord } from "./shared.ts";

/**
 * The agents `mend acp --with` starts: the harnesses Mend runs as a conversation, which is how
 * `mend acp` drives every session. Another harness runs only in a terminal, and its first prompt
 * would fail; `mend acp harnesses` prints this list for a tool's plugin to offer.
 */
export const ACP_HARNESSES: ReadonlyArray<string> = [...CONVERSATION_HARNESSES];
const DEFAULT_HARNESS = "claude";

/** What `mend acp` was asked to do. */
export type AcpArguments =
  | {
      readonly _tag: "Serve";
      readonly harness: string;
      readonly project: string | null;
      readonly client: string | null;
      readonly mirror: boolean;
      /** `--approvals`: Ask before acting for every turn, set by the tool; null leaves it to the option. */
      readonly approvals: "ask" | "bypass" | null;
    }
  /** ACP terminal sign-in: the tool runs `mend acp … --login` in a terminal. */
  | { readonly _tag: "Login" }
  | { readonly _tag: "Sessions"; readonly json: boolean; readonly thread: string | null }
  | {
      readonly _tag: "Status";
      readonly json: boolean;
      readonly query: AcpStatusQuery;
      /** False with `--no-line-counts`: the change's line counts are left out. */
      readonly lineCounts: boolean;
    }
  /** `mend acp harnesses`: the agents `--with` takes. */
  | { readonly _tag: "Harnesses"; readonly json: boolean }
  /** `mend acp status` asked wrongly: a usage answer, in the agent contract under `--json`. */
  | { readonly _tag: "StatusInvalid"; readonly json: boolean; readonly message: string }
  | { readonly _tag: "Invalid"; readonly message: string };

const STATUS_USAGE =
  "mend acp status <acp-session-id> | --client <name> --thread <id> [--no-line-counts] [--json]";

const parseStatusArguments = (args: ReadonlyArray<string>): AcpArguments => {
  const json = args.includes("--json");
  const lineCounts = !args.includes("--no-line-counts");
  const invalid = (message: string): AcpArguments => ({ _tag: "StatusInvalid", json, message });
  const ids: Array<string> = [];
  let client: string | null = null;
  let thread: string | null = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    const value = args[index + 1];
    if (arg === "--json" || arg === "--no-line-counts") continue;
    if (arg === "--client" || arg === "--thread") {
      if (value === undefined || value === "") return invalid(`${arg} needs a value`);
      if (arg === "--client") client = value;
      else thread = value;
      index += 1;
    } else if (arg.startsWith("-")) return invalid(`unknown option ${arg}`);
    else ids.push(arg);
  }
  const [id, extra] = ids;
  if (extra !== undefined) return invalid("name one ACP session");
  if (id !== undefined && (client !== null || thread !== null))
    return invalid("name an ACP session or a thread with --client and --thread, not both");
  if (id !== undefined)
    return { _tag: "Status", json, lineCounts, query: { _tag: "Session", acpSessionId: id } };
  if (client === null || thread === null)
    return invalid(
      client === null && thread === null
        ? "name an ACP session, or a thread with --client and --thread"
        : "a thread is named by --client and --thread together",
    );
  return { _tag: "Status", json, lineCounts, query: { _tag: "Thread", client, threadId: thread } };
};

export const parseAcpArguments = (args: ReadonlyArray<string>): AcpArguments => {
  if (args[0] === "status") return parseStatusArguments(args.slice(1));
  if (args[0] === "harnesses") {
    const unknown = args.slice(1).find((arg) => arg !== "--json");
    return unknown === undefined
      ? { _tag: "Harnesses", json: args.includes("--json") }
      : { _tag: "Invalid", message: `unknown option ${unknown} · mend help acp harnesses` };
  }
  if (args[0] === "sessions") {
    let json = false;
    let thread: string | null = null;
    for (let index = 1; index < args.length; index += 1) {
      const arg = args[index];
      if (arg === "--json") json = true;
      else if (arg === "--thread" && args[index + 1] !== undefined) {
        thread = args[index + 1] ?? null;
        index += 1;
      } else
        return { _tag: "Invalid", message: `unknown option ${arg ?? ""} · mend help acp sessions` };
    }
    return { _tag: "Sessions", json, thread };
  }
  let harness = DEFAULT_HARNESS;
  let project: string | null = null;
  let client: string | null = null;
  let mirror = true;
  let login = false;
  let approvals: "ask" | "bypass" | null = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = args[index + 1];
    if (arg === "--with" || arg === "--project" || arg === "--client" || arg === "--approvals") {
      if (value === undefined) return { _tag: "Invalid", message: `${arg} needs a value` };
      if (arg === "--with") harness = value;
      else if (arg === "--project") project = value;
      else if (arg === "--client") client = value;
      else if (value === "ask" || value === "bypass") approvals = value;
      else return { _tag: "Invalid", message: `--approvals takes ask or bypass, not "${value}"` };
      index += 1;
    } else if (arg === "--no-mirror") mirror = false;
    else if (arg === "--login") login = true;
    else return { _tag: "Invalid", message: `unknown option ${arg ?? ""} · mend help acp` };
  }
  if (!ACP_HARNESSES.includes(harness))
    return {
      _tag: "Invalid",
      message: `--with takes ${ACP_HARNESSES.join(", ")}, the agents Mend runs as a conversation, not "${harness}"`,
    };
  return login ? { _tag: "Login" } : { _tag: "Serve", harness, project, client, mirror, approvals };
};

/** `$XDG_STATE_HOME/mend/acp`, `~/.local/state/mend/acp` by default. */
export const acpStateDirectory = (env: NodeJS.ProcessEnv = process.env): string => {
  const state = env["XDG_STATE_HOME"];
  return path.join(
    state === undefined || state === "" ? path.join(os.homedir(), ".local", "state") : state,
    "mend",
    "acp",
  );
};

/** The tool's own thread id, from the environment bb and Paseo give the agents they start. */
export const toolThreadOf = (env: NodeJS.ProcessEnv = process.env): string | null => {
  for (const key of ["BB_THREAD_ID", "PASEO_AGENT_ID"]) {
    const value = env[key];
    if (value !== undefined && value !== "") return value;
  }
  return null;
};

export interface AcpBoundary {
  /** The CLI's login (`MEND_URL`, `MEND_TOKEN`, then `cli.json`); throws when it cannot be read. */
  readonly loadLogin: () => { readonly url: string; readonly token: string | null };
  /** `mend login`, for a tool's terminal sign-in. */
  readonly login: () => Promise<void>;
  readonly version: string;
}

export const loginOf = (boundary: AcpBoundary): Layer.Layer<AcpLogin> =>
  Layer.succeed(
    AcpLogin,
    AcpLogin.of({
      read: Effect.try({
        try: (): MendLogin => {
          const config = boundary.loadLogin();
          return {
            url: config.url,
            // An empty token is no token: it signs nothing in.
            token:
              config.token === null || config.token.trim() === ""
                ? null
                : Redacted.make(config.token),
          };
        },
        catch: (error) =>
          new LoginUnreadable({ message: error instanceof Error ? error.message : String(error) }),
      }),
    }),
  );

/** What the `mend acp` process runs on: stdio, HTTP, the file system. */
export type AcpPlatform = Stdio.Stdio | HttpClient.HttpClient | FileSystem.FileSystem | Path.Path;

/**
 * The whole `mend acp` process as one layer: the agent with every service it uses, its logs on
 * stderr so nothing but ACP reaches stdout. The CLI supplies the Node platform, a test its own.
 */
export const acpProcessLayer = (input: {
  readonly settings: AcpSettingsShape;
  readonly login: Layer.Layer<AcpLogin>;
  readonly capture: Layer.Layer<CheckoutCapture>;
  readonly platform: Layer.Layer<AcpPlatform>;
}): Layer.Layer<AcpAgent, Config.ConfigError> =>
  // The agent and, beside it, the live copy of each session's files into the tool's folder; both
  // provide the same `Bridges.layer`, so they share one set of bridges.
  Layer.merge(AcpAgent.layer, LiveCopyLayer).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(AcpSettings, input.settings),
        input.login,
        input.capture,
        input.platform,
      ),
    ),
    Layer.provide(Layer.succeed(Logger.LogToStderr, true)),
  );

/**
 * The folder is copied in a child `mend acp capture-checkout`, started the way this process was:
 * git runs under spawnSync, and here it would stop this process reading the tool's messages.
 */
const captureOf = (): Layer.Layer<CheckoutCapture> => {
  const entry = process.argv[1];
  return entry === undefined
    ? CheckoutCapture.layerInProcess
    : CheckoutCapture.layerChild([
        process.execPath,
        ...process.execArgv,
        entry,
        "acp",
        "capture-checkout",
      ]);
};

/**
 * `mend acp` exits 0 when the tool closes stdin or stops it with a signal: neither is a failure,
 * and the Mend sessions it drove go on. Anything else is 1. `runMain` leaves a successful process
 * to drain its own handles; this one exits once every finalizer has run.
 */
const acpTeardown: Runtime.Teardown = (exit, onExit) => {
  const code = Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause) ? 0 : 1;
  onExit(code);
  process.exit(code);
};

/**
 * Speak ACP on stdin and stdout until stdin closes or a signal stops it. Nothing but ACP reaches
 * stdout: every log goes to stderr, and a failure is logged there before the process ends.
 */
const serve = (
  boundary: AcpBoundary,
  options: Extract<AcpArguments, { readonly _tag: "Serve" }>,
): void => {
  const settings: AcpSettingsShape = {
    harness: options.harness,
    project: options.project,
    client: options.client,
    mirror: options.mirror,
    threadId: toolThreadOf(),
    bb: options.client === "bb" || (process.env["BB_THREAD_ID"] ?? "") !== "",
    ...(options.approvals === null ? {} : { approvals: options.approvals }),
    stateDirectory: acpStateDirectory(),
    version: boundary.version,
  };
  const MainLayer = acpProcessLayer({
    settings,
    login: loginOf(boundary),
    capture: captureOf(),
    platform: Layer.mergeAll(
      NodeStdio.layer,
      FetchHttpClient.layer,
      NodeFileSystem.layer,
      NodePath.layer,
    ),
  });
  const program = Effect.gen(function* () {
    const agent = yield* AcpAgent;
    yield* agent.run;
  }).pipe(
    Effect.tapCause((cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logError("mend acp stopped", cause),
    ),
  );
  NodeRuntime.runMain(
    program.pipe(Effect.provide(MainLayer), Effect.provideService(Logger.LogToStderr, true)),
    {
      disableErrorReporting: true,
      teardown: acpTeardown,
    },
  );
};

const sessionLine = (row: RegistryRow): string =>
  [
    row.localId,
    row.sessionId ?? "no session yet",
    row.client ?? "-",
    row.threadId ?? "-",
    shellWord(row.cwd),
  ].join("  ");

/** The settings a command that only reads the registry runs with: its folder is all it uses. */
const readerSettings = (boundary: { readonly version: string }): Layer.Layer<AcpSettings> =>
  Layer.succeed(AcpSettings, {
    harness: "claude",
    project: null,
    client: null,
    mirror: true,
    threadId: null,
    bb: false,
    stateDirectory: acpStateDirectory(),
    version: boundary.version,
  });

/** Every ACP session this machine opened, newest first, from the registry `mend acp` writes. */
const registryList = (
  boundary: { readonly version: string },
): Effect.Effect<ReadonlyArray<RegistryRow>, RegistryError> =>
  Effect.gen(function* () {
    const registry = yield* Registry;
    return yield* registry.list;
  }).pipe(
    Effect.provide(
      Registry.layer.pipe(
        Layer.provide(
          Layer.mergeAll(readerSettings(boundary), NodeFileSystem.layer, NodePath.layer),
        ),
      ),
    ),
  );

/**
 * The registry's rows for a caller outside Effect (`mend embed --thread`). Rejects with the
 * registry's own words when its folder cannot be read.
 */
export const readAcpRegistry = (version: string): Promise<ReadonlyArray<RegistryRow>> =>
  Effect.runPromise(Effect.result(registryList({ version }))).then((result) => {
    if (result._tag === "Failure") throw new Error(redactCredentials(result.failure.message));
    return result.success;
  });

/** `mend acp sessions`: the ACP sessions this machine opened, for a plugin to find its thread's. */
const sessions = (
  boundary: AcpBoundary,
  options: Extract<AcpArguments, { readonly _tag: "Sessions" }>,
): Promise<number> => {
  const listed = registryList(boundary).pipe(
    Effect.map((rows) =>
      options.thread === null ? rows : rows.filter((row) => row.threadId === options.thread),
    ),
  );
  return Effect.runPromise(Effect.result(listed)).then((result) => {
    if (result._tag === "Failure") {
      process.stderr.write(`mend: ${redactCredentials(result.failure.message)}\n`);
      return 1;
    }
    if (options.json)
      process.stdout.write(`${JSON.stringify({ sessions: result.success }, null, 2)}\n`);
    else if (result.success.length === 0) process.stdout.write("no ACP sessions on this machine\n");
    else for (const row of result.success) process.stdout.write(`${sessionLine(row)}\n`);
    return 0;
  });
};

/** What a person does about each `mend acp status` failure. */
const STATUS_FIXES: Readonly<Record<AcpStatusError["code"], string>> = {
  signed_out: "Run mend login, then retry.",
  other_server:
    "Sign in to the server the session was recorded on (mend login --url, or MEND_URL), then retry.",
  unreachable:
    "Check that the Mend server is up and that MEND_URL or mend login points at it, then retry.",
  refused: "Act on Mend's reason, then retry.",
  registry: "Check that this user can read $XDG_STATE_HOME/mend/acp/sessions/, then retry.",
};

/** What `mend acp status` says to a person: a few lines, the session's page last. */
export const statusLines = (status: AcpStatus): ReadonlyArray<string> => {
  switch (status.state) {
    case "no-session":
      return [
        status.acpSessionId === null
          ? "no ACP session for this thread on this machine"
          : "no Mend session yet: the thread's first prompt starts one",
      ];
    case "gone":
      return [`Mend session ${status.sessionId} is gone, or this login can no longer see it`];
    case "attached": {
      const { session, change } = status;
      const lines = [
        `${session.title} · ${session.status} · ${session.harness} · ${status.server}`,
      ];
      if (session.ask !== null)
        lines.push(
          `waiting on a ${session.ask.kind}${session.ask.subject === null ? "" : `: ${session.ask.subject}`}`,
        );
      if (session.failure !== null) lines.push(`failed: ${session.failure}`);
      lines.push(
        change === null
          ? "no change yet"
          : [
              "change:",
              change.files === null
                ? null
                : `${change.files} ${change.files === 1 ? "file" : "files"}`,
              change.additions === null || change.deletions === null
                ? null
                : `+${change.additions} -${change.deletions}`,
              `· ${change.openComments} open ${change.openComments === 1 ? "comment" : "comments"}`,
            ]
              .filter((word) => word !== null)
              .join(" "),
      );
      for (const preview of status.previews)
        lines.push(
          ["preview", preview.name, preview.state ?? "", preview.url ?? ""]
            .filter((word) => word !== "")
            .join("  "),
        );
      if (status.previews.length === 0 && status.previewsUnprepared !== null)
        lines.push(status.previewsUnprepared);
      for (const service of status.services)
        lines.push(
          [
            "service",
            service.name,
            service.state,
            service.reach === "tunnel" && service.connect !== null
              ? `needs a tunnel: ${service.connect}`
              : (service.url ?? ""),
          ]
            .filter((word) => word !== "")
            .join("  "),
        );
      if (status.linksReach === "this-machine")
        lines.push("these links open only on this machine: the server's address is a loopback one");
      lines.push(status.links.session);
      return lines;
    }
  }
};

/** `mend acp status` as the agent contract words it. */
export const statusResult = (
  outcome:
    | { readonly _tag: "Success"; readonly success: AcpStatus }
    | {
        readonly _tag: "Failure";
        readonly failure: AcpStatusError;
      },
): CommandResult<AcpStatus> =>
  outcome._tag === "Success"
    ? { status: "done", data: outcome.success }
    : {
        status: "failed",
        error: {
          code: outcome.failure.code,
          message: outcome.failure.message,
          fix: STATUS_FIXES[outcome.failure.code],
        },
      };

/**
 * `mend acp status`: which Mend session an ACP session or a tool's thread drives, and what a
 * tool's panel shows of it. A plugin runs it every few seconds while its panel is open.
 */
const status = async (
  boundary: AcpBoundary,
  options: Extract<AcpArguments, { readonly _tag: "Status" }>,
): Promise<number> => {
  const StatusLayer = Layer.mergeAll(Registry.layer, StatusSource.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        readerSettings(boundary),
        loginOf(boundary),
        FetchHttpClient.layer,
        NodeFileSystem.layer,
        NodePath.layer,
      ),
    ),
  );
  const outcome = await Effect.runPromise(
    Effect.result(
      readAcpStatus(options.query, { lineCounts: options.lineCounts }).pipe(
        Effect.provide(StatusLayer),
      ),
    ),
  );
  return writeStatus(statusResult(outcome), options.json, {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  });
};

/**
 * Print `mend acp status`, as JSON or as lines, through the same redactor either way: a session's
 * title, failure or a Service's name is the agent's or a person's text, and a credential in it
 * (a bearer token, a Mend access key or device token) never reaches the terminal or a plugin.
 */
export const writeStatus = (
  result: CommandResult<AcpStatus>,
  json: boolean,
  write: { readonly out: (text: string) => void; readonly err: (text: string) => void },
): number => {
  if (json) return writeCommandResult(result, write.out);
  if (result.status === "done")
    for (const line of statusLines(result.data)) write.out(`${redact(line)}\n`);
  else if ("error" in result) write.err(`mend: ${redact(result.error.message)}\n`);
  return result.status === "done" ? 0 : 1;
};

/** `mend acp`: run as an ACP agent, list this machine's ACP sessions, or sign in for a tool. */
export const acpCommand = async (
  args: ReadonlyArray<string>,
  boundary: AcpBoundary,
): Promise<number | "serving"> => {
  const parsed = parseAcpArguments(args);
  switch (parsed._tag) {
    case "Invalid":
      process.stderr.write(`mend: ${parsed.message}\n`);
      return 2;
    case "Login":
      await boundary.login();
      return 0;
    case "Sessions":
      return sessions(boundary, parsed);
    case "StatusInvalid": {
      const usage = needsInput(parsed.message, `Run ${STATUS_USAGE}.`);
      if (parsed.json) return writeCommandResult(usage, (text) => process.stdout.write(text));
      process.stderr.write(`mend: ${parsed.message} · mend help acp status\n`);
      return 2;
    }
    case "Status":
      return status(boundary, parsed);
    case "Harnesses":
      if (parsed.json)
        return writeCommandResult(
          { status: "done", data: { harnesses: ACP_HARNESSES, default: DEFAULT_HARNESS } },
          (text) => process.stdout.write(text),
        );
      for (const harness of ACP_HARNESSES)
        process.stdout.write(`${harness}${harness === DEFAULT_HARNESS ? "  (default)" : ""}\n`);
      return 0;
    case "Serve":
      serve(boundary, parsed);
      return "serving";
  }
};
