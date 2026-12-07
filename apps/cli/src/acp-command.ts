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
  CheckoutCapture,
  LoginUnreadable,
  type MendLogin,
  Registry,
  type RegistryRow,
} from "@mend/acp";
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

import { redactCredentials, shellWord } from "./shared.ts";

const HARNESSES: ReadonlyArray<string> = ["claude", "codex", "antigravity", "opencode", "pi"];

/** What `mend acp` was asked to do. */
export type AcpArguments =
  | {
      readonly _tag: "Serve";
      readonly harness: string;
      readonly project: string | null;
      readonly client: string | null;
      readonly mirror: boolean;
    }
  /** ACP terminal sign-in: the tool runs `mend acp … --login` in a terminal. */
  | { readonly _tag: "Login" }
  | { readonly _tag: "Sessions"; readonly json: boolean; readonly thread: string | null }
  | { readonly _tag: "Invalid"; readonly message: string };

export const parseAcpArguments = (args: ReadonlyArray<string>): AcpArguments => {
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
  let harness = "claude";
  let project: string | null = null;
  let client: string | null = null;
  let mirror = true;
  let login = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = args[index + 1];
    if (arg === "--with" || arg === "--project" || arg === "--client") {
      if (value === undefined) return { _tag: "Invalid", message: `${arg} needs a value` };
      if (arg === "--with") harness = value;
      else if (arg === "--project") project = value;
      else client = value;
      index += 1;
    } else if (arg === "--no-mirror") mirror = false;
    else if (arg === "--login") login = true;
    else return { _tag: "Invalid", message: `unknown option ${arg ?? ""} · mend help acp` };
  }
  if (!HARNESSES.includes(harness))
    return { _tag: "Invalid", message: `--with takes ${HARNESSES.join(", ")}, not "${harness}"` };
  return login ? { _tag: "Login" } : { _tag: "Serve", harness, project, client, mirror };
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

/** `mend acp sessions`: the ACP sessions this machine opened, for a plugin to find its thread's. */
const sessions = (
  boundary: AcpBoundary,
  options: Extract<AcpArguments, { readonly _tag: "Sessions" }>,
): Promise<number> => {
  const RegistryLayer = Registry.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(AcpSettings, {
          harness: "claude",
          project: null,
          client: null,
          mirror: true,
          threadId: null,
          bb: false,
          stateDirectory: acpStateDirectory(),
          version: boundary.version,
        }),
        NodeFileSystem.layer,
        NodePath.layer,
      ),
    ),
  );
  const listed = Effect.gen(function* () {
    const registry = yield* Registry;
    return yield* registry.list;
  }).pipe(
    Effect.map((rows) =>
      options.thread === null ? rows : rows.filter((row) => row.threadId === options.thread),
    ),
    Effect.provide(RegistryLayer),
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
    case "Serve":
      serve(boundary, parsed);
      return "serving";
  }
};
