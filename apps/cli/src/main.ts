#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { text as streamText } from "node:stream/consumers";

import { ProjectPurgeReport, ProjectRemovalReport } from "@mend/api-contracts";
import { RemovedProject, Project } from "@mend/domain/workbench";
import {
  AGENT_AUTH_KEYS,
  AMBIENT_REMOVED_GUIDANCE,
  agentMemoryPathOf,
  agentAuthRefreshToken,
  agentStartingFacts,
  type AgentStartingProcess,
  boatKeyLine,
  type BoatKeyChoice,
  claudeGrantFacts,
  durationLine,
  isChosenDefault,
  keyDisconnectWords,
  keyRefusedWords,
  keySpendWords,
  type LoginChoice,
  type LoginClass,
  loginChoiceOf,
  loginWords,
  narrowCredential,
  parseDuration,
  repositoryCloneUrlIssue,
  storedSecretNameRefusal,
  unchosenLoginSummary,
  validatePiProfile,
} from "@mend/domain/workbench";
import { type AgentShareHandle, shareAgent, startAgentShare } from "@mend/local-git/agent-share";
import {
  type LaterRepositoryLike,
  matchProjectByCwd,
  normalizeProjectName,
} from "@mend/local-git/project-match";
import { tunnelListener } from "@mend/network/tunnel-client";
import { MEND_TOML, LEGACY_MEND_TOML, selectMendToml } from "@mend/sessions/recipes";
import { Schema } from "effect";

import { accessKeysCommand } from "./access-keys.ts";
import { agentAuthFailureWords, agentAuthGrant } from "./agent-auth-grant.ts";
import {
  conversationHistory,
  interruptConversation,
  launchConversation,
  respondConversation,
  stopAgentJson,
  waitConversation,
  type ConversationBoundary,
} from "./agent-conversation-command.ts";
import { installAgentSkill } from "./agent-install.ts";
import { agentLoginsLine, parseAgentLoginsArgs, type AgentLoginsDto } from "./agent-logins.ts";
import {
  claudeMemoryDirFor,
  importReportCounts,
  importReportLines,
  type ImportReport,
  importSourceFor,
  scanClaudeMemory,
  scanCodexMemory,
} from "./agent-memory.ts";
import {
  previewCommand,
  proofList,
  proofGet,
  screenLook,
  serviceListJson,
  type ObservationBoundary,
} from "./agent-observation-command.ts";
import { projectsJson, projectImageCommand } from "./agent-project-command.ts";
import { resourceJson } from "./agent-resource-command.ts";
import {
  changeCommand,
  diffCommand,
  commentAdd,
  commentSend,
  landJson,
} from "./agent-review-command.ts";
import { antigravityCli, antigravityGrant, antigravityTokenPath } from "./antigravity-grant.ts";
import { type FirstOutputGate, firstOutputGate, startingLabelOf } from "./attach-starting.ts";
import {
  ownerNameOf,
  type TerminalControlFacts,
  watchesTerminal,
  watchKey,
  watchNotice,
} from "./attach-watch.ts";
import { resolveBackgroundSessions } from "./background-sessions.ts";
import { boatCommand } from "./boat.ts";
import { claudeCli, claudeGrantDir, forgetGrant, readGrant } from "./claude-grant.ts";
import {
  claudeSecretOf,
  runSetupToken,
  SETUP_TOKEN_PREFIX,
  type SetupTokenFailure,
  type SetupTokenOutcome,
} from "./claude-setup-token.ts";
import { readClipboardImage } from "./clipboard.ts";
import { codexCli, codexGrant, personalCodexHome } from "./codex-grant.ts";
import {
  CommandInputError,
  needsInput,
  requestFailure,
  writeCommandResult,
  type CommandResult,
} from "./command-result.ts";
import { connectExecutor, openExecutorConsent } from "./connect-executor.ts";
import { configuredGitAuth } from "./dashboard-adoption.ts";
import { liveShellOf, type SessionProcessDto as ProcessRowDto } from "./dashboard-model.ts";
import { bundleCollectors, pathOf } from "./doctor-bundle-collectors.ts";
import { doctorBundleCommand, redact } from "./doctor-bundle.ts";
import {
  doctorCommand,
  formatCheck,
  type LocalCredentialReading,
  onPath,
  readGithubCliToken,
  runChecks,
} from "./doctor.ts";
import { dopplerCommand } from "./doppler.ts";
import {
  dotfilesRepositoryFacts,
  parseDotfilesRepoArgs,
  readSyncFiles,
  scanDotfileCandidates,
  type DotfilesRepositoryBody,
} from "./dotfiles.ts";
import { embedCommand } from "./embed-command.ts";
import { formatLoadReport, type EnvironmentLoadReportDto } from "./env.ts";
import {
  FLUSH_MS,
  isUnexpectedFailure,
  reportCrashes,
  startCliErrorReporter,
} from "./error-reporting.ts";
import { failureWords, noteRefusal } from "./failure-words.ts";
import { aliasedVerb, flagRefusal } from "./flag-gate.ts";
import { gitAuthorLine, parseGitAuthorArgs, type GitAuthorDto } from "./git-author.ts";
import { handoffCommand, type Launched, type Upload } from "./handoff.ts";
import {
  findCommand,
  manFileName,
  renderCommand,
  renderGroup,
  renderIndex,
  renderManIndex,
  renderManPage,
  usageOf,
} from "./help.ts";
import { useHttp1 } from "./http-client.ts";
import { importT3Command } from "./import-t3.ts";
import { type Download, landCommand, pickSession, pullCommand } from "./landing.ts";
import { followStart, startingLineOf, type StartOutcome } from "./launch-follow.ts";
import { providerLaunchEnv, throwawayLoginDir } from "./login-dir.ts";
import { loginJson } from "./login-json.ts";
import { loginCommand } from "./login.ts";
import { mcpServersCommand, promptHidden } from "./mcp-servers.ts";
import { messageCommand } from "./message.ts";
import { modelCatalogJson, modelCatalogLines, type HarnessModelCatalogDto } from "./models.ts";
import { nodeVersionIssue, quietSqliteWarning } from "./node-runtime.ts";
import { nodeCommand } from "./node/command.ts";
import { tryResolveLocalLoopbackTarget } from "./node/loopback-client.ts";
import { runSshProxyCommand } from "./node/loopback-ssh-proxy.ts";
import {
  adoptJson,
  connectJson,
  gitCheckCommand,
  resolveOnboardingProject,
} from "./onboarding-command.ts";
import { opencodeCli, personalOpencodeAuthPath } from "./opencode-grant.ts";
import {
  folderCommand,
  inviteCommand,
  membersCommand,
  operatorCommand,
  orgCommand,
  sessionShareCommand,
} from "./organization.ts";
import { type ApiCall, pairCommand, qrCommand, type T3GatewayDto } from "./pair.ts";
import { personalPiAuthPath, piCli } from "./pi-grant.ts";
import { isPiProfileCall, piAgentDir, piProfileLines, scanPiProfile } from "./pi-profile.ts";
import { parseProjectRepoArgs, projectRepoJson, runProjectRepo } from "./project-repositories.ts";
import { parseProjectRetentionArgs } from "./project-retention.ts";
import { providerAuthorizeUrl } from "./provider-login.ts";
import { isTerminalGone, leaveRawMode } from "./raw-mode.ts";
import { missingRecipeLine, type ServiceDeclarationsDto } from "./recipe-refusals.ts";
import { resourceLoadUpload } from "./resource-load.ts";
import { resourceCommand } from "./resource.ts";
import {
  beforeDeadline,
  type CommandDetail,
  type CommandEnd,
  commandEndOf,
  DURATION_ISSUE,
  endLine,
  exitStatusOf,
  followLogs,
  isSessionId,
  type LogStreamOutcome,
  streamLogs,
  parseLogsArgs,
  parseWaitArgs,
  pickProcess,
  pickServiceAttempt,
  processRowOf,
  interactiveShellIssue,
  runArgvIssue,
  SERVICE_PROCESS_ENDED,
  SERVICE_WORKSPACE_ENDED,
  answeredAttemptId,
  findStartAttempt,
  readWithin,
  serviceStartStateOf,
  type ServiceStartRead,
  type ServiceWaitOutcome,
  WAIT_TIMED_OUT,
  waitForCommand,
  waitForServiceStart,
  followServicePlan,
  planSetupLine,
  planStepLine,
  type ServicePlanOutcome,
  type ServiceStartProgressSlice,
  type ServiceStartSetupSlice,
} from "./run-scripts.ts";
import {
  secretFileLines,
  secretFilePathOf,
  secretFileUploadOf,
  type SecretFileDto,
} from "./secret-files.ts";
import { mayStillBeWorking, MendRequestError, noAnswerError, spoken } from "./server-request.ts";
import { runServerProcess } from "./server-runtime.ts";
import {
  nodeServerRuntime,
  readLocalServer,
  readServerInstallationFacts,
  serverCommand,
  serverJsonCommand,
} from "./server-setup.ts";
import { ServerStoreError, whenServerLockReleased } from "./server-store.ts";
import {
  isComposeFile,
  proposeForRepository,
  proposeSetup,
  renderMendToml,
  workspaceGlobs,
} from "./service-init.ts";
import {
  createServiceTunnels,
  listenLocal,
  serverEvents,
  type ServiceTunnels,
} from "./service-tunnels.ts";
import { moveCommand } from "./session-move.ts";
import { takeoverCommand } from "./session-takeover.ts";
import { settingsCommand } from "./settings.ts";
import { offerSetupSession, parseSetupSessionArgs } from "./setup-session.ts";
import {
  hasPersonFacts,
  sessionWorkspaceLines,
  workspaceLineList,
  workspaceReadsOf,
  worktreeJoinLine,
  worktreeListsPeople,
  type ConversationWaitDto,
  type LivePersonDto,
  type MemberNameDto,
  type WorkspaceRetirementDto,
} from "./shared-workspace.ts";
import {
  agentIsLive,
  type AgentProcessLike,
  cwdFacts,
  gitOriginUrl,
  gitTopLevel,
  HARNESS_COMMANDS,
  isDetachChunk,
  isPasteChunk,
  LIVE_STATUSES,
  pasteBytes,
  trackBracketedPaste,
  sessionDisplayName,
  jsonWithoutCredentials,
  redactCredentials,
  gitCurrentBranch,
  parseLaunchArgs,
  servicesHoldOf,
  captureLineOf,
  serviceViewAttempt,
  serviceViewStatus,
  type SessionCaptureLike,
  firstPositional,
  takeFlagValue,
  endpointOption,
} from "./shared.ts";
import { type AttachOutcome, type AttachResult } from "./shared.ts";
import { DEFAULT_SKILLS_DIR, scanSkillLibrary } from "./skills.ts";
import { removeThisMachineKey, sshCommand } from "./ssh-setup.ts";
import { isTerminal } from "./terminal.ts";
import {
  describeUninstall,
  executeUninstall,
  settleBuildCache,
  parseUninstallArgs,
  planDeletesData,
  planIsEmpty,
  planLines,
  planRefusal,
  UNINSTALL_USAGE,
  type UninstallScope,
} from "./uninstall.ts";
import {
  MINT_REFUSED_IN_TRANSIT,
  type MintTicket,
  upgradeTicketSupport,
  TICKET_SUPPORT_UNKNOWN,
  type UpgradeParams,
  type UpgradeTarget,
  upgradeUrl,
} from "./upgrade-url.ts";
import { cliVersion, fetchServerVersion, versionLines } from "./version.ts";
import { workspaceCommand } from "./workspace-replace.ts";
import { worktreesRmCommand } from "./worktree-remove.ts";

/**
 * The mend CLI (plan §7.2): the terminal-first entry into the workbench.
 *
 *   mend                                  the dashboard: projects + sessions, live
 *   mend adopt [source] [--name <name>]   clone a repo into the store
 *   mend codex|claude|opencode|pi [...]   session worktree + launch the harness there
 *   mend run -- <command...>              same, arbitrary command
 *   mend projects                         adopted projects
 *   mend project repo add|list|remove     the repositories a project owns
 *   mend sessions [--all]                 sessions with their review facts
 *   mend land <session>                   push the change to origin, open its pull request
 *   mend pull <session>                   fetch the change into this clone as mend/<name>
 *   mend handoff ["prompt"]               copy this checkout's branch into a new session
 *
 * The CLI talks to the Mend server API; the server owns the store, the
 * engine, and the database. Every launch — including `mend continue` — runs
 * supervised: a platform workspace mounts the session's worktree, a platform
 * PTY runs the harness, and the terminal here is one held WebSocket through
 * the Mend server (attachTty). Worktree isolation, checkpoints, the record,
 * the diff, and review all hang off that one path.
 *
 * Commands stay deliberately dependency-light: plain fetch + WebSocket, wire
 * DTOs as plain types (the server validates; the CLI renders). The one
 * exception is the dashboard, which lazy-loads @opentui/core and therefore
 * needs node:ffi (Node 26) — main gates and re-execs with the flag, so
 * everything else keeps running dependency-free on Node >= 22.
 */

interface CliConfig {
  readonly url: string;
  /** The url as the user actually set it (MEND_URL or the config file); null on a fresh machine. */
  readonly configuredUrl: string | null;
  readonly token: string | null;
  /** The device row the token belongs to — lets `mend logout` revoke it server-side. */
  readonly deviceId: string | null;
}

interface ProjectDto {
  readonly id: string;
  readonly name: string;
  readonly originUrl: string | null;
  readonly laterRepositories?: ReadonlyArray<LaterRepositoryLike>;
  readonly storePath: string;
  readonly defaultBranch: string;
  /** `mend-key` or `bridge`; a server from before 0.36 may still say `ambient`. */
  readonly gitAuthMode: string;
  /** Optional: an older server predates the background-sessions cascade. */
  readonly backgroundSessions?: "inherit" | "on" | "off";
  /** "Land when a turn completes"; optional: an older server predates landing. */
  readonly autoLand?: "inherit" | "on" | "off";
}

/** The account's dotfiles: repository knob + store snapshot (see `mend dotfiles`). */
interface DotfilesDto {
  readonly repository: DotfilesRepositoryBody | null;
  readonly snapshot: {
    readonly sha: string;
    readonly source: string;
    readonly committedAt: string;
    readonly files: ReadonlyArray<{ readonly path: string; readonly bytes: number }>;
  } | null;
}

/** The machine's Mend deploy key — public half only; the server never sends more. */
interface GitKeyDto {
  readonly exists: boolean;
  readonly publicKey: string | null;
  readonly fingerprint: string | null;
}

interface WorktreeDto {
  readonly id: string;
  readonly name: string;
  readonly directory: string;
  readonly branch: string;
  readonly baseSha: string;
  readonly baseRef: string | null;
  readonly createdAt: string;
  readonly handoff?: { readonly machine: string } | null;
}

interface SessionDto extends SessionCaptureLike {
  readonly id: string;
  readonly projectId: string;
  /** Present once the server is worktree-aware. */
  readonly worktreeId?: string;
  readonly harness: string;
  /**
   * The model and effort the session was started with, as the server resolved them
   * (docs/models-audit.md). Null when not recorded; absent on older servers.
   */
  readonly model?: string | null;
  readonly effort?: string | null;
  /** Which Boat key its workspace was created on (SLNT-797); absent on older servers. */
  readonly boatKey?: BoatKeyChoice | null;
  /** Who started the session; absent from an older server. */
  readonly ownerUserId?: string | null;
  readonly label: string | null;
  readonly worktree: string;
  readonly branch: string;
  readonly baseSha: string;
  readonly baseRef: string | null;
  readonly status: string;
  /** How its agent runs (SLNT-1235); null before any launch; absent from older servers. */
  readonly mode?: "conversation" | "terminal" | null;
  readonly summary: string | null;
  /** It waits for its first message over an imported conversation; absent from older servers. */
  readonly importedConversationWaiting?: boolean;
  /** False = settled without a conversation: nothing to resume, hidden by the dashboard. */
  readonly hasTranscript?: boolean | null;
  readonly createdAt: string;
  /**
   * The people with a process live in its executor (docs/adr/0016, decision 13): filled by
   * `GET /sessions` and the session view only; absent on older servers.
   */
  readonly livePeople?: ReadonlyArray<LivePersonDto>;
  readonly resourceStatusLines?: ReadonlyArray<string>;
  /** When shared control was turned on; null while it is off. Absent on older servers. */
  readonly sharedControlEnabledAt?: string | null;
  /** The people the owner gave shared control to, one by one; absent on older servers. */
  readonly sharedControlUserIds?: ReadonlyArray<string>;
  /** The workspace the session runs in now; null when none runs. */
  readonly sealantWorkspaceId?: string | null;
  /** The paired compute node hosting this session's workspace, when local; null for server compute. */
  readonly executorNodeId?: string | null;
  /**
   * The executor waits to be replaced (docs/adr/0016, decision 14): read with `livePeople`, so
   * the retirement's detail is asked for only when there is one. Absent on older servers.
   */
  readonly workspaceRetirement?: "marked" | "retiring" | null;
}

/** The DB-cheap review facts the server decorates a project's sessions with. */
interface SessionAnnotationDto {
  readonly sessionId: string;
  readonly openComments: number;
  readonly totalComments: number;
  readonly pendingFollowUp: boolean;
  /** The session's current agent process; null before the first launch. */
  readonly currentAgent: AgentProcessLike | null;
  /** Services that keep the workspace up; absent on older servers. */
  readonly liveServices?: number;
}

/** The slice of /sessions/:id the CLI reads: the row plus the agent process it currently means. */
interface SessionDetailLiteDto extends TerminalControlFacts {
  readonly session: SessionDto & { readonly ownerUserId?: string | null };
  readonly currentAgent: (AgentProcessLike & AgentStartingProcess) | null;
  /**
   * Every process the session has held, oldest first; read for the starting line's facts, and for
   * the open shell an attach rejoins once the agent has ended.
   */
  readonly processes?: ReadonlyArray<ProcessRowDto & AgentStartingProcess>;
  /** Services that keep the workspace up; absent on older servers. */
  readonly liveServices?: number;
}

// `$XDG_CONFIG_HOME/mend`, default `~/.config/mend`; a pre-XDG `~/.mend` stays authoritative
// when it is the only one present (mirrors @mend/store's resolver — the CLI stays dependency-light).
const mendCliHome = (): string => {
  const xdg = process.env["XDG_CONFIG_HOME"];
  const preferred = path.join(
    xdg === undefined || xdg === "" ? path.join(os.homedir(), ".config") : xdg,
    "mend",
  );
  const legacy = path.join(os.homedir(), ".mend");
  return !fs.existsSync(preferred) && fs.existsSync(legacy) ? legacy : preferred;
};

const CONFIG_PATH = path.join(mendCliHome(), "cli.json");

/** The CLI's config; throws when `cli.json` cannot be read. */
const loadConfig = (): CliConfig => {
  let fileConfig: unknown = {};
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      fileConfig = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    } catch {
      throw new Error(`could not parse ${CONFIG_PATH}`);
    }
  }
  // A field that is missing, or not text, reads as unset.
  const fileField = (key: "url" | "token" | "deviceId"): string | null => {
    if (typeof fileConfig !== "object" || fileConfig === null || !(key in fileConfig)) return null;
    const value: unknown = Reflect.get(fileConfig, key);
    return typeof value === "string" ? value : null;
  };
  const configuredUrl = process.env["MEND_URL"] ?? fileField("url");
  return {
    url: configuredUrl ?? "http://localhost:3105",
    configuredUrl,
    token: process.env["MEND_TOKEN"] ?? fileField("token"),
    deviceId: fileField("deviceId"),
  };
};

const fail = (message: string): never => {
  process.stderr.write(`mend: ${redactCredentials(message)}\n`);
  process.exit(1);
};

const parseMendUrl = (value: string): URL => {
  try {
    return new URL(value);
  } catch {
    return fail(`"${value}" is not a valid Mend URL`);
  }
};

/**
 * Where the CLI's own lines go. stdout, except under `mend run`, `mend logs` and `mend wait`: there
 * stdout carries the command's output (or `--json`) alone, so a script reads it as it is.
 */
let chrome: NodeJS.WriteStream = process.stdout;
const chromeToStderr = (): void => {
  chrome = process.stderr;
};

const paint = (code: string) => (text: string) => (chrome.isTTY ? `[${code}m${text}[0m` : text);
const dim = paint("2");
const green = paint("32");
const amber = paint("33");
const cobalt = paint("34");
/** Everything the CLI says itself; a URL's credentials never reach a terminal or a log. */
const say = (line: string) => chrome.write(`${redactCredentials(line)}\n`);
/**
 * A help page, printed as the catalog wrote it. It quotes no URL Mend was given, so it never needs
 * the credential redactor, whose reading of free text must not cut a page short.
 */
const sayPage = (page: string) => chrome.write(`${page}\n`);
const detachKeyEnabled = process.env["MEND_DETACH_KEY"] !== "none";
const detachHint = () => (detachKeyEnabled ? ` · detach: ${dim("Ctrl+]")}` : "");

type HerdrAgent = "codex" | "claude" | "opencode";

const herdrAgentOf = (harness: string): HerdrAgent | null => {
  if (harness === "codex" || harness === "claude" || harness === "opencode") return harness;
  return null;
};

const noHerdrHint = (): void => undefined;

const hintHerdrAttachment = (harness: string): (() => void) => {
  const agent = herdrAgentOf(harness);
  if (process.env["HERDR_ENV"] !== "1" || agent === null) return noHerdrHint;

  // Herdr deliberately reads HERDR_AGENT from any member of the foreground
  // process group. A pipe-tethered child carries the hint while Mend owns the
  // pane, without claiming lifecycle authority: Herdr's native screen rules
  // still derive working, idle, and blocked from the bridged agent UI.
  const carrier = spawn(
    process.execPath,
    ["-e", "process.stdin.resume();process.stdin.once('end',()=>process.exit(0))"],
    {
      env: { ...process.env, HERDR_AGENT: agent },
      stdio: ["pipe", "ignore", "ignore"],
    },
  );
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    carrier.stdin?.end();
    carrier.kill();
  };
  process.once("exit", stop);
  return () => {
    process.off("exit", stop);
    stop();
  };
};

/** The raw server call — THROWS with a human message; the dashboard renders it. */
const request = async <T>(
  config: CliConfig,
  method: "GET" | "POST" | "PUT" | "DELETE",
  route: string,
  body?: unknown,
  redirect: RequestRedirect = "follow",
  signal?: AbortSignal,
): Promise<T> => {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (config.token !== null) headers["authorization"] = `Bearer ${config.token}`;
  let response: Response;
  const started = Date.now();
  const call = `${method} ${route}`;
  try {
    response = await fetch(`${config.url}/api${route}`, {
      method,
      headers,
      redirect,
      ...(signal === undefined ? {} : { signal }),
      // Spread, not `body: null` — fresh oxlint rejects a body key on GETs.
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (error) {
    // Only a connection that never opened is "cannot reach"; a request the server is still
    // working on (a first launch building an image) or one an edge cut says so instead.
    throw noAnswerError(error, config.url, call, Date.now() - started);
  }
  if (response.status === 401) {
    throw new MendRequestError(
      "http",
      config.token === null
        ? `not signed in to ${config.url} — run: mend login`
        : `unauthorized at ${config.url} — the saved token was rejected; run: mend login`,
      401,
    );
  }
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    throw noAnswerError(error, config.url, call, Date.now() - started, response.status);
  }
  if (!response.ok) {
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      // not JSON — words for the status stand
    }
    const failure = noteRefusal(call, response.status, failureWords(response.status, parsed));
    throw new MendRequestError("http", failure.words, response.status, {
      call,
      tag: failure.tag,
      body: parsed,
    });
  }
  // A route with nothing to return answers 204 with no body (`mend workspace replace`).
  if (text === "") return JSON.parse("null");
  try {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the caller names the answer's type, and the CLI trusts the server's shape for it without decoding
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${method} ${route} returned invalid JSON from ${config.url}`);
  }
};

/** The same call for one-shot commands: any failure prints and exits. */
const api = async <T>(
  config: CliConfig,
  method: "GET" | "POST" | "PUT" | "DELETE",
  route: string,
  body?: unknown,
): Promise<T> => {
  try {
    return await request<T>(config, method, route, body);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
};

/**
 * A raw GET for a body that is not JSON (`mend pull`'s git bundle): the status, the headers and
 * the bytes come back for the caller to read. Only an unreachable server or a rejected sign-in
 * fails here, the way `request` words them.
 */
const download =
  (config: CliConfig): Download =>
  async (route) => {
    const headers: Record<string, string> = {};
    if (config.token !== null) headers["authorization"] = `Bearer ${config.token}`;
    let response: Response;
    const started = Date.now();
    try {
      response = await fetch(`${config.url}/api${route}`, { headers });
    } catch (error) {
      return fail(noAnswerError(error, config.url, `GET ${route}`, Date.now() - started).message);
    }
    if (response.status === 401) {
      return fail(
        config.token === null
          ? `not signed in to ${config.url} — run: mend login`
          : `unauthorized at ${config.url} — the saved token was rejected; run: mend login`,
      );
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    return { status: response.status, header: (name) => response.headers.get(name), bytes };
  };

const upload =
  (config: CliConfig): Upload =>
  async (route, contentType, body) => {
    const headers: Record<string, string> = { "content-type": contentType };
    if (config.token !== null) headers["authorization"] = `Bearer ${config.token}`;
    const call = `POST ${route}`;
    const started = Date.now();
    const noAnswer = (error: unknown) => ({
      _tag: "no-answer" as const,
      message: noAnswerError(error, config.url, call, Date.now() - started).message,
    });
    let response: Response;
    try {
      response = await fetch(`${config.url}/api${route}`, { method: "POST", headers, body });
    } catch (error) {
      return noAnswer(error);
    }
    if (response.status === 401) {
      return fail(
        config.token === null
          ? `not signed in to ${config.url} — run: mend login`
          : `unauthorized at ${config.url} — the saved token was rejected; run: mend login`,
      );
    }
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      return noAnswer(error);
    }
    return {
      _tag: "answered",
      status: response.status,
      header: (name) => response.headers.get(name),
      bytes,
    };
  };

/**
 * One upgrade ticket for a WebSocket this process is about to open (upgrade-url.ts). The saved
 * token travels in this call's Authorization header, never in the socket's URL. A server older
 * than tickets answers 404 and an observed legacy health response before the token may ride a URL.
 */
let warnedLegacyBearer = false;
const mintTicket =
  (config: CliConfig, signal?: AbortSignal): MintTicket =>
  async (target, params) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (config.token !== null) headers["authorization"] = `Bearer ${config.token}`;
    const response = await fetch(`${config.url}/api/upgrade-tickets`, {
      method: "POST",
      headers,
      body: JSON.stringify({ target, ...params }),
      ...(signal === undefined ? {} : { signal }),
    });
    if (response.status === 404) {
      const support = await upgradeTicketSupport(config.url, fetch, signal);
      if (support === "supported") throw new Error(MINT_REFUSED_IN_TRANSIT);
      if (support === "unknown") throw new Error(TICKET_SUPPORT_UNKNOWN);
      if (config.token !== null && !warnedLegacyBearer) {
        warnedLegacyBearer = true;
        console.error(
          "mend: this server predates upgrade tickets, so the saved token rides the socket's URL. Upgrade the server to stop that.",
        );
      }
      return { kind: "unsupported" };
    }
    if (!response.ok) {
      const body: unknown = await response.json().catch(() => null);
      const call = "POST /api/upgrade-tickets";
      const failure = noteRefusal(call, response.status, failureWords(response.status, body));
      throw new MendRequestError("http", failure.words, response.status, {
        call,
        tag: failure.tag,
      });
    }
    const minted: unknown = await response.json();
    const ticket =
      typeof minted === "object" && minted !== null && "ticket" in minted
        ? minted.ticket
        : undefined;
    if (typeof ticket !== "string") throw new Error("upgrade ticket missing from the answer");
    return { kind: "ticket", ticket };
  };

/** A ready-to-connect WebSocket URL for one data plane, with a fresh ticket. */
const socketUrl = (
  config: CliConfig,
  target: UpgradeTarget,
  params: UpgradeParams,
  extra?: Readonly<Record<string, string>>,
  signal?: AbortSignal,
): Promise<URL> =>
  upgradeUrl({
    serverUrl: parseMendUrl(config.url).toString(),
    target,
    params,
    ...(extra === undefined ? {} : { extra }),
    mint: mintTicket(config, signal),
    legacyToken: config.token,
  });

/** The same call bound to one config — the dependency ./pair.ts takes. */
const boundApi =
  (config: CliConfig): ApiCall =>
  <T>(method: "GET" | "POST" | "PUT" | "DELETE", route: string, body?: unknown): Promise<T> =>
    api<T>(config, method, route, body);

/** A live elapsed-time spinner around a slow await — provisioning is not a hang. */
const withSpinner = async <T>(label: string | (() => string), work: Promise<T>): Promise<T> => {
  if (!chrome.isTTY) return work;
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  const started = Date.now();
  let frame = 0;
  const timer = setInterval(() => {
    const seconds = Math.round((Date.now() - started) / 1000);
    const text = typeof label === "string" ? label : label();
    // Clear first: a status line that got shorter must not leave the old one's tail behind.
    chrome.write(
      `\r\x1b[2K  ${frames[frame % frames.length]} ${redactCredentials(text)} ${dim(`${seconds}s`)} `,
    );
    frame += 1;
  }, 120);
  try {
    return await work;
  } finally {
    clearInterval(timer);
    chrome.write("\r\x1b[2K");
  }
};

/**
 * Start a session's agent (a launch, a resume, a mode switch) and follow the session until the agent
 * runs (launch-follow.ts). The spinner carries the server's own words for what it is doing
 * (`starting · building the workspace image`), and a start call that times out or is cut by an
 * edge keeps following instead of calling the server unreachable. Null `start` follows a session
 * something else started.
 */
const followStarting = async (
  config: CliConfig,
  sessionId: string,
  label: string,
  start: Promise<SessionDto> | null,
): Promise<StartOutcome<SessionDto>> => {
  let line = label;
  // The poll timers go when the follow ends: a pending one would hold the process open.
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        resolve();
      }, ms);
      timers.add(timer);
    });
  try {
    return await withSpinner(
      () => line,
      followStart<SessionDto>({
        start,
        read: () => request<SessionDetailLiteDto>(config, "GET", `/sessions/${sessionId}`),
        onLine: (next) => {
          // A bare `starting` says less than the label already on screen.
          line = next === "starting" ? label : next;
          if (!chrome.isTTY) say(dim(`  ${next}`));
        },
        sleep,
        now: Date.now,
      }),
    );
  } finally {
    for (const timer of timers) clearTimeout(timer);
  }
};

/** A followed start's end for one-shot commands: the running session, or a line and exit 1. */
const startedOrExit = (
  config: CliConfig,
  sessionId: string,
  outcome: StartOutcome<SessionDto>,
): SessionDto => {
  const id8 = sessionId.slice(0, 8);
  switch (outcome.kind) {
    case "live":
      return outcome.session;
    case "refused":
      return fail(outcome.message);
    case "settled":
      return fail(
        `session ${id8} · ${startingLineOf(outcome.session)} before its agent ran · ${config.url}/sessions/${sessionId}`,
      );
    case "unreachable":
      return fail(
        `${outcome.message} · the session may still be starting · follow it: mend attach ${id8}`,
      );
  }
};

const launchHandoff = async (
  config: CliConfig,
  sessionId: string,
  prompt: string,
): Promise<Launched> => {
  const outcome = await followStarting(
    config,
    sessionId,
    "starting the agent",
    request<SessionDto>(config, "POST", `/sessions/${sessionId}/launch`, { prompt }),
  );
  switch (outcome.kind) {
    case "live":
      return { _tag: "running" };
    case "refused":
      return { _tag: "not-started", words: outcome.message };
    case "settled":
      return {
        _tag: "not-started",
        words: `session ${sessionId.slice(0, 8)} · ${startingLineOf(outcome.session)} before its agent ran`,
      };
    case "unreachable":
      return { _tag: "no-answer", words: outcome.message };
  }
};

/** Start and follow, for one-shot commands. */
const startAndFollow = async (
  config: CliConfig,
  sessionId: string,
  label: string,
  start: Promise<SessionDto> | null,
): Promise<SessionDto> =>
  startedOrExit(config, sessionId, await followStarting(config, sessionId, label, start));

// ─── adopt ──────────────────────────────────────────────────────────────────

const adopt = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const nameFlag = args.indexOf("--name");
  const name =
    nameFlag !== -1 && args[nameFlag + 1] !== undefined ? String(args[nameFlag + 1]) : null;
  const authFlagIndex = args.indexOf("--auth");
  if (args.includes("--private") && args.includes("--shared")) {
    return fail("--private and --shared pick one visibility; pass one of them");
  }
  // Default: private. Only the adopter sees it until an owner shares it (docs/adr/0003).
  const visibility = args.includes("--shared") ? "shared" : "private";
  const positional = args.filter(
    (a, i) =>
      !a.startsWith("--") &&
      (nameFlag === -1 || i !== nameFlag + 1) &&
      (authFlagIndex === -1 || i !== authFlagIndex + 1),
  );
  const source = positional[0] ?? gitOriginUrl(process.cwd());
  if (source === null) {
    return fail(
      "No Git URL was given and this repository has no origin. Run mend adopt <git-url>.",
    );
  }
  const sourceIssue = repositoryCloneUrlIssue(source);
  if (sourceIssue !== null) return fail(sourceIssue);
  // Derived defaults are normalized ("Mend" → "mend"); explicit --name is sent as typed.
  const projectName = name ?? normalizeProjectName(path.basename(source, ".git"));

  const auth =
    authFlagIndex !== -1 && args[authFlagIndex + 1] !== undefined
      ? String(args[authFlagIndex + 1])
      : null;
  if (auth === "ambient") return fail(AMBIENT_REMOVED_GUIDANCE);
  if (auth !== null && auth !== "mend-key" && auth !== "bridge") {
    return fail(`--auth takes "mend-key" or "bridge", not "${auth}"`);
  }

  const project = await api<ProjectDto>(config, "POST", "/projects", {
    name: projectName,
    source,
    visibility,
    ...(auth === null ? {} : { gitAuthMode: auth }),
  });
  say(`${green("✓")} adopted · ${project.name} · ${dim(project.storePath)}`);
  say(`${dim("  default branch")} ${project.defaultBranch}`);
  say(
    `${dim("  visible to")} ${visibility === "private" ? "only you" : "everyone in the organization"}`,
  );
  // The API returns configuration; Git may rewrite the source before transport.
  const gitAuth = configuredGitAuth(project.gitAuthMode);
  if (gitAuth !== null)
    say(`${dim("  git auth mode")} ${gitAuth.value} ${dim(`(${gitAuth.note})`)}`);
  say(
    `${dim("  sessions start with:")} mend codex ${dim("(from anywhere —")} --project ${project.name}${dim(")")}`,
  );
  // Adopted from inside the checkout: say what Claude already learned about it here.
  const repoRoot = positional[0] === undefined ? cwdFacts(process.cwd()).repoRoot : null;
  const memory = repoRoot === null ? null : claudeMemoryDirFor(repoRoot);
  if (memory !== null) {
    const count = scanClaudeMemory(memory).files.length;
    say(
      `${dim("  claude memory")} ${count} file${count === 1 ? "" : "s"} on this machine ${dim("→ mend memory import")}`,
    );
  }
  await offerSetupSession({
    terminal: isTerminal(process.stdin) && isTerminal(process.stdout),
    question: async (text) => {
      const readline = await import("node:readline/promises");
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(text);
      } finally {
        rl.close();
      }
    },
    start: (agent) =>
      withAgentShare(config, () => launch(config, agent, ["--project", project.id], "setup")),
  });
};

// ─── session launch ─────────────────────────────────────────────────────────

const findProject = async (config: CliConfig, explicit: string | null, adoptCwd = false) => {
  const projects = await api<ReadonlyArray<ProjectDto>>(config, "GET", "/projects");
  if (explicit !== null) {
    const named = projects.find((p) => p.id === explicit || p.name === explicit);
    if (named === undefined) return fail(`no adopted project named "${explicit}"`);
    return named;
  }
  const cwd = process.cwd();
  const project = matchProjectByCwd(projects, cwdFacts(cwd));
  if (project !== undefined) return project;
  if (!adoptCwd) {
    return fail(
      `no adopted project matches ${cwd} — run "mend adopt" here first, or name one with --project`,
    );
  }
  // Launching from an un-adopted checkout may adopt its origin. The server never receives a
  // client filesystem path, even when client and server happen to be the same machine.
  const facts = cwdFacts(cwd);
  if (facts.repoRoot === null || facts.originUrl === null) {
    return fail(
      `${cwd} does not match an adopted project with a Git origin — run "mend adopt <git-url>" first`,
    );
  }
  const sourceIssue = repositoryCloneUrlIssue(facts.originUrl);
  if (sourceIssue !== null) return fail(sourceIssue);
  const adopted = await api<ProjectDto>(config, "POST", "/projects", {
    name: normalizeProjectName(path.basename(facts.repoRoot)),
    source: facts.originUrl,
  });
  say(`${green("✓")} adopted · ${adopted.name} · ${dim(adopted.storePath)}`);
  return adopted;
};

/** One-line TTY ask: the worktree's name comes first — it is the identity being created. */
const askWorktreeName = async (): Promise<string | null> => {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return null;
  const readline = await import("node:readline/promises");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`  worktree name ${dim("(enter for auto)")}: `)).trim();
    return answer === "" ? null : normalizeProjectName(answer);
  } finally {
    rl.close();
  }
};

/** The signed-in account's id, or null from a server that cannot say (before organizations). */
const viewerIdOf = (config: CliConfig): Promise<string | null> =>
  request<{ readonly userId: string }>(config, "GET", "/organization").then(
    (view) => view.userId,
    () => null,
  );

/**
 * What each live session says about its workspace (docs/adr/0016, decisions 13 and 14): the
 * shared workspace line, the waiting line, the retirement line and, for the change's owner, how
 * to replace it. Read from the rows already fetched (the project view carries who is live and the
 * retirement's state when per-person homes are possible): the viewer only where someone is
 * listed live, the waiting line only where someone else is live with shared control on, the
 * retirement only where one is under way. With per-person homes off the rows list nobody and no
 * retirement, so nothing more is asked. An older server's 404 reads as nothing to say.
 */
const workspaceLinesOf = async (
  config: CliConfig,
  sessions: ReadonlyArray<SessionDto>,
): Promise<ReadonlyMap<string, ReadonlyArray<string>>> => {
  const live = sessions;
  if (
    !hasPersonFacts(live) &&
    !live.some((session) => (session.resourceStatusLines ?? []).length > 0)
  )
    return new Map();
  const viewerRead = live.some((session) => (session.livePeople ?? []).length > 0)
    ? viewerIdOf(config)
    : Promise.resolve(null);
  const facts = await Promise.all(
    live.map(async (session) => {
      const reads = workspaceReadsOf(session);
      const [wait, retirement] = await Promise.all([
        reads.waiting
          ? request<ConversationWaitDto | null>(
              config,
              "GET",
              `/sessions/${session.id}/waiting`,
            ).catch(() => null)
          : null,
        reads.retirement
          ? request<WorkspaceRetirementDto | null>(
              config,
              "GET",
              `/sessions/${session.id}/workspace-retirement`,
            ).catch(() => null)
          : null,
      ]);
      return { session, wait, retirement };
    }),
  );
  const viewer = await viewerRead;
  const members = facts.some((fact) => fact.retirement !== null)
    ? await request<ReadonlyArray<MemberNameDto>>(config, "GET", "/organization/members").catch(
        () => [],
      )
    : [];
  return new Map(
    facts.map(({ session, wait, retirement }) => [
      session.id,
      workspaceLineList(
        sessionWorkspaceLines({
          sessionId: session.id,
          livePeople: session.livePeople ?? [],
          resourceStatusLines: session.resourceStatusLines ?? [],
          viewer,
          wait,
          retirement,
          members,
        }),
      ),
    ]),
  );
};

const launch = async (
  config: CliConfig,
  harness: string,
  args: ReadonlyArray<string>,
  purpose?: "setup",
  note?: string | null,
) => {
  // A run's stdout is its command's output (or --json); everything the CLI says goes to stderr.
  if (harness === "run") chromeToStderr();
  const parsed = parseLaunchArgs(args);
  if (parsed.error !== null) return fail(parsed.error);
  if (harness !== "run" && parsed.json) {
    return fail(`mend ${harness} takes no --json · mend run --json prints what it started`);
  }
  const structured =
    parsed.prompt !== null ||
    parsed.model !== null ||
    parsed.effort !== null ||
    parsed.ask ||
    parsed.fast;
  if (harness === "run" && structured) {
    return fail(`mend run takes no prompt or harness flags · ${usageOf("run")}`);
  }
  if (harness === "run" && parsed.autoLand !== null) {
    return fail(
      "mend run takes no landing flags — a command has no turns to land after; land it with mend land",
    );
  }
  if (harness === "run" && parsed.foreground) {
    return fail(
      "mend run takes no --foreground — Ctrl+C stops watching, not the command; mend stop ends it",
    );
  }
  const argv = harness === "run" ? parsed.custom : (HARNESS_COMMANDS[harness] ?? []);
  if (argv.length === 0) {
    return fail(harness === "run" ? usageOf("run") : `unknown harness ${harness}`);
  }
  // What the platform would refuse once the session exists, refused here with nothing created.
  const argvIssue =
    harness === "run"
      ? (runArgvIssue(argv) ?? (parsed.detach ? null : interactiveShellIssue(argv)))
      : null;
  if (argvIssue !== null) return fail(`${argvIssue} · nothing was created`);

  const project = await findProject(config, parsed.project, purpose !== "setup");
  // Say which project the cwd resolved to before anything is created — a
  // wrong guess should be visible here, not discovered in the tree later.
  say(
    `${green("✓")} project ${project.name} ${dim(`· ${project.defaultBranch}${parsed.project === null ? " · from cwd" : ""}`)}`,
  );
  // The worktree's name comes first, then the session details — it is the
  // identity every list leads with. `mend run` stays scriptable: flag only.
  // `--worktree` insists on joining: the name must already exist here.
  let worktreeName: string | null;
  // The project view, read once: the join check below reads the same rows.
  let projectView: ProjectDetailDto | null = null;
  if (purpose === "setup") {
    worktreeName = null;
  } else if (parsed.worktree !== null) {
    const detail = await api<ProjectDetailDto>(config, "GET", `/projects/${project.id}`);
    projectView = detail;
    const existing = detail.worktrees ?? [];
    if (detail.worktrees === undefined) {
      return fail("this server predates shared worktrees — use --name instead");
    }
    const match =
      existing.find((worktree) => worktree.name === parsed.worktree) ??
      (existing.filter((worktree) => worktree.name.startsWith(parsed.worktree ?? "")).length === 1
        ? existing.find((worktree) => worktree.name.startsWith(parsed.worktree ?? ""))
        : undefined);
    if (match === undefined) {
      const names = existing.map((worktree) => worktree.name).join(", ");
      return fail(
        `no worktree matches "${parsed.worktree}" in ${project.name}${names === "" ? "" : ` — have: ${names}`}`,
      );
    }
    worktreeName = match.name;
  } else {
    worktreeName = harness === "run" ? parsed.name : (parsed.name ?? (await askWorktreeName()));
  }
  // Say when the name joins an existing worktree — a join is a fact worth
  // stating before the session exists, not a surprise in the tree later.
  if (worktreeName !== null) {
    const detail =
      projectView ??
      (await api<ProjectDetailDto>(config, "GET", `/projects/${project.id}`).catch(() => null));
    const joined = detail?.worktrees?.find((worktree) => worktree.name === worktreeName);
    if (joined !== undefined) {
      const members = (detail?.sessions ?? []).filter(
        (candidate) => candidate.worktreeId === joined.id,
      ).length;
      say(
        `${green("✓")} joins worktree ${joined.name} ${dim(`· ${members} session${members === 1 ? "" : "s"} · branch ${joined.branch}`)}`,
      );
      // Where two people meet (docs/adr/0016, decision 13): said before the session starts,
      // from the project view's rows. The viewer is asked for only where the worktree lists
      // someone live; the CLI keeps no account id, so the shared-home line (which needs the
      // viewer where nobody is listed) is not said here.
      const rows = detail?.sessions ?? [];
      const viewer = worktreeListsPeople(rows, joined.id) ? await viewerIdOf(config) : null;
      const joinLine = worktreeJoinLine(rows, joined.id, viewer);
      if (joinLine !== null) say(`${amber("·")} ${joinLine}`);
    }
  }
  const lifecycle: "detach" | LifecycleMode =
    harness === "run"
      ? "background"
      : parsed.detach
        ? "detach"
        : parsed.foreground
          ? "foreground"
          : (await resolveBackgroundSessions(
                project.backgroundSessions,
                (route) => request(config, "GET", route),
                (line) => say(`${amber("·")} ${line}`),
              ))
            ? "background"
            : "foreground";
  // Foreground holds from the moment the session exists: a signal between
  // create and attach stops it too. attachTty owns signals while attached.
  let createdSessionId: string | null = null;
  let attachOwnsSignals = false;
  const onLaunchSignal = () => {
    if (attachOwnsSignals) return;
    const id = createdSessionId;
    if (id === null) process.exit(1);
    void stopSessionQuickly(config, id).then((stopped) => process.exit(stopped ? 0 : 1));
  };
  if (lifecycle === "foreground") {
    for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const) {
      process.on(signal, onLaunchSignal);
    }
  }
  const session = await api<SessionDto>(config, "POST", `/projects/${project.id}/sessions`, {
    harness,
    label: null,
    name: worktreeName,
    base: parsed.base,
    ...(parsed.autoLand === null ? {} : { autoLand: parsed.autoLand }),
    ...(purpose === undefined ? {} : { purpose }),
  });
  createdSessionId = session.id;
  if (lifecycle === "foreground") {
    stopForegroundSession = () => stopSessionQuickly(config, session.id);
  }
  say(`${green("✓")} worktree ${session.worktree} ${dim(`· branch ${session.branch}`)}`);
  const landing = autoLandLine(parsed.autoLand, project);
  if (landing !== null) say(landing);
  const baseWord = session.baseRef === null ? "" : `${session.baseRef} `;
  say(
    `${green("✓")} base ${baseWord}${dim(session.baseSha.slice(0, 12))} · session ${dim(session.id.slice(0, 8))}`,
  );
  say(`${cobalt("  watch")} · ${config.url}/sessions/${session.id}`);

  // Everything runs SUPERVISED (SDK 0.7.0): a workspace mounts the worktree,
  // a platform PTY runs argv, the record begins. Commands tail the record;
  // interactive harnesses get the full terminal bridge.
  if (harness === "run") {
    return supervisedRun(config, session, argv, { detach: parsed.detach, json: parsed.json });
  }
  // A harness start sends no argv, flags or not: the server composes the harness's own flags
  // (one shared mapping), applies its default model when none is named and records what runs
  // (docs/models-audit.md), and names the session from the prompt immediately.
  const launchBody = {
    ...((note ?? parsed.prompt) === null ? {} : { prompt: note ?? parsed.prompt }),
    ...(parsed.model === null ? {} : { model: parsed.model }),
    ...(parsed.effort === null ? {} : { effort: parsed.effort }),
    ...(parsed.ask ? { permissionMode: "ask" } : {}),
    ...(parsed.fast ? { speed: "fast" } : {}),
  };
  await startAndFollow(
    config,
    session.id,
    "provisioning workspace — a first launch builds the harness image (can take minutes)…",
    request<SessionDto>(config, "POST", `/sessions/${session.id}/launch`, launchBody),
  );
  if (lifecycle === "detach") {
    say(`${green("✓ recording")} · running detached`);
    say(`${cobalt("  attach")} · mend attach ${session.id.slice(0, 8)}`);
    return;
  }
  say(`${green("✓ recording")} · workspace mounts the worktree${detachHint()}`);
  // A new session has no Services yet; the agent's appear as it starts them.
  const tunnels = attachTunnels(config, parsed.noTunnel);
  await tunnels?.start(session.id);
  say("");
  attachOwnsSignals = true;
  await attachOrExit(config, session.id, session.harness, lifecycle, tunnels);
  await exitAfterSessionEnd(config, session.id, false);
};

/**
 * What `--land` / `--no-land` did, said once at launch; null without either flag. A project set
 * to off wins over the session's own override (docs/adr/0007, "When it is on").
 */
const autoLandLine = (override: boolean | null, project: ProjectDto): string | null => {
  if (override === null) return null;
  if (override && project.autoLand === "off") {
    return `${amber("·")} automatic landing · off for ${project.name} · the project's setting wins over --land`;
  }
  return `${green("✓")} automatic landing · ${override ? "on" : "off"} for this session ${dim("· from this terminal, land with mend land")}`;
};

// ─── the terminal bridge: raw stdin/stdout against the platform PTY ─────────

/**
 * How long an attach waits for the server to open the terminal: the ticket, then the upgrade,
 * which the server answers only once the platform attached the PTY.
 */
const ATTACH_CONNECT_TIMEOUT_MS = (() => {
  const configured = Number(process.env["MEND_ATTACH_TIMEOUT_MS"]);
  return Number.isFinite(configured) && configured > 0 ? configured : 30_000;
})();

/** What an attach says while the server has not opened the terminal yet, once a second. */
const connectingLine = (sessionId: string, elapsedMs: number): string =>
  `\r\x1b[2K  connecting to ${sessionId.slice(0, 8)} · ${Math.round(elapsedMs / 1000)}s · ${detachKeyEnabled ? "Ctrl+] or " : ""}Ctrl+C cancels`;

/**
 * Put this terminal in raw mode for an attach, before anything waits on the server: a terminal
 * left cooked echoes every key locally and sends nothing until Enter. When it cannot be done the
 * attach still runs, and says why on stderr instead of echoing silently.
 */
const takeTerminal = (): { readonly raw: boolean } => {
  if (!process.stdin.isTTY) {
    console.error(
      "mend: stdin is not a terminal, so it cannot be put in raw mode — keys reach the session a line at a time and echo here",
    );
    return { raw: false };
  }
  try {
    process.stdin.setRawMode(true);
  } catch (error) {
    console.error(
      `mend: could not put this terminal in raw mode (${error instanceof Error ? error.message : String(error)}) — keys reach the session a line at a time and echo here`,
    );
    return { raw: false };
  }
  if (!process.stdin.isRaw) {
    console.error(
      "mend: this terminal did not accept raw mode — keys reach the session a line at a time and echo here",
    );
    return { raw: false };
  }
  return { raw: true };
};

/** How long an attach waits, once connected, for the detail that says whether the caller types. */
const WATCH_READ_GRACE_MS = 3_000;

/** An attach's refusal to leave raw mode, said once its caller has done what the outcome asked. */
const sayRawModeRefusal = (refusal: Error | null): void => {
  if (refusal !== null)
    process.stderr.write(`mend: could not leave raw mode (${refusal.message})\n`);
};

/**
 * The terminal's size as the PTY should read it. A pty whose size was never set reads 0×0.
 */
const terminalSize = (): { readonly cols: number; readonly rows: number } => ({
  cols: process.stdout.columns || 80,
  rows: process.stdout.rows || 24,
});

/**
 * Attach this terminal to the session's PTY through the Mend server over ONE
 * WebSocket: binary frames are PTY bytes both ways, text frames carry control
 * JSON (resize up, end down). Auth happens once at connect (?ticket=); after
 * that a keystroke is a frame on an open socket — nothing else on the path.
 * Ctrl+] detaches — the session keeps running and can be reattached from
 * anywhere. Resolves when the session settles or the user detaches; the
 * caller decides what each outcome means (commands exit, the dashboard
 * resumes). With `handleSignals`, a terminal-window close (SIGHUP) or kill
 * resolves `interrupted` through the same restore path instead of leaving
 * raw mode pushed — the handler never exits the process itself.
 *
 * The terminal goes raw FIRST, then the ticket and the upgrade are asked for,
 * each bounded: a slow server shows `connecting · 12s` and can be cancelled,
 * never a cooked terminal that echoes keys and waits forever. Once open, the
 * size goes up twice (one row short, then the real one) so a full-screen agent
 * that only repaints on SIGWINCH redraws at once.
 *
 * Only the session's owner types in its terminal (docs/adr/0013). Anyone else
 * watches: the CLI says whose terminal it is, sends no keys or resizes, and
 * Ctrl+] or Ctrl+C detach.
 */
const attachTty = async (
  config: CliConfig,
  sessionId: string,
  harness: string,
  from: bigint,
  processId?: string,
  options?: { readonly readOnly?: boolean; readonly handleSignals?: boolean },
): Promise<AttachResult> => {
  const interactive = options?.readOnly !== true;
  const rawModeEnabled = interactive ? takeTerminal().raw : false;
  let rawModeRefusal: Error | null = null;
  let outcome: AttachOutcome;
  const connecting = new AbortController();
  let abortReason: "detached" | "interrupted" | "no-answer" | null = null;
  const abort = (reason: "detached" | "interrupted" | "no-answer") => {
    abortReason ??= reason;
    connecting.abort();
  };

  let ws: WebSocket | null = null;
  // Read once the session's detail answers: someone else's terminal is watched, not typed in.
  let watching = false;
  let detached = false;
  let sawEnd = false;
  let interrupted = false;
  let finishAttachment: (() => void) | undefined;
  const finished = new Promise<void>((resolve) => {
    finishAttachment = resolve;
  });
  const onSignal = () => {
    // Resolve the attach instead of exiting: the shared `finally` restores raw
    // mode and closes the socket, then the caller decides what the signal means.
    interrupted = true;
    abort("interrupted");
    ws?.close();
    finishAttachment?.();
  };
  const signals = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
  const sendResize = (size = terminalSize()) => {
    if (watching || ws === null || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ t: "resize", cols: size.cols, rows: size.rows }));
  };
  const onWinch = () => sendResize();
  let bracketedPaste = false;
  // Until the agent's first bytes: say it is starting instead of a blank screen (`firstOutputGate`).
  let starting: FirstOutputGate | null = null;
  const onTtyFrame = (event: MessageEvent) => {
    if (typeof event.data !== "string") {
      const bytes = Buffer.from(event.data);
      if (bytes.length === 0) return;
      starting?.pass();
      bracketedPaste = trackBracketedPaste(bytes, bracketedPaste);
      process.stdout.write(bytes);
      return;
    }
    try {
      const frame: unknown = JSON.parse(event.data);
      if (typeof frame !== "object" || frame === null || !("t" in frame) || frame.t !== "end") {
        return;
      }
      // Session lifecycle is authoritative. Start detaching immediately instead
      // of holding the user's terminal for the later close handshake and Mend's
      // settle/checkpoint/harvest work.
      sawEnd = true;
      ws?.close();
      finishAttachment?.();
    } catch {
      // Unknown text control frame — ignore.
    }
  };
  const forward = (bytes: Buffer) => {
    if (ws !== null && ws.readyState === WebSocket.OPEN) ws.send(new Uint8Array(bytes).buffer);
  };
  const onKeys = (data: Buffer) => {
    if (ws === null) {
      // Still connecting: nothing reads keys yet. Ctrl+] detaches and Ctrl+C interrupts, as they
      // would once attached; any other key is dropped rather than typed blind into an agent that
      // has not drawn yet.
      if (detachKeyEnabled && isDetachChunk(data)) abort("detached");
      else if (data.includes(0x03)) abort("interrupted");
      return;
    }
    if (watching) {
      // The owner's terminal: Ctrl+] or Ctrl+C leave it, and nothing else reaches it.
      if (watchKey(data, detachKeyEnabled) === null) return;
      detached = true;
      ws.close();
      finishAttachment?.();
      return;
    }
    if (detachKeyEnabled && isDetachChunk(data)) {
      // Ctrl+] — detach, leave the session running. Matched in both its
      // encodings: the inner TUI may have switched the user's terminal onto
      // the kitty keyboard protocol, where the key arrives as CSI-u. The
      // terminal comes back now, not after the server's close handshake.
      detached = true;
      ws.close();
      finishAttachment?.();
      return;
    }
    if (ws.readyState !== WebSocket.OPEN) return;
    if (isPasteChunk(data)) {
      // Ctrl+V — the agent's own clipboard is empty (the workspace has no
      // display), so an image on THIS machine's clipboard goes up to Mend and
      // its workspace path is pasted instead; codex and claude read the path.
      // No image, or no way to ask: the keystroke goes through untouched.
      void pasteClipboardImage(data);
      return;
    }
    // Copy into a plain ArrayBuffer (WebSocket.send rejects pooled Buffer views).
    ws.send(new Uint8Array(data).buffer);
  };
  const pasteClipboardImage = async (keystroke: Buffer): Promise<void> => {
    const image = await readClipboardImage();
    if (image === null) {
      forward(keystroke);
      return;
    }
    try {
      const stored = await request<{ readonly path: string }>(
        config,
        "POST",
        `/sessions/${sessionId}/images`,
        { contentsBase64: image.bytes.toString("base64") },
      );
      forward(pasteBytes(stored.path, bracketedPaste));
    } catch {
      // The TUI owns the screen; a bell is the only honest signal left.
      process.stdout.write("\x07");
    }
  };

  const openWebSocket = async (
    url: URL | string,
  ): Promise<WebSocket | "unavailable" | "aborted"> => {
    if (connecting.signal.aborted) return "aborted";
    const socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    const opened = await new Promise<boolean>((resolve) => {
      const onAbort = () => resolve(false);
      connecting.signal.addEventListener("abort", onAbort, { once: true });
      const settle = (value: boolean) => {
        connecting.signal.removeEventListener("abort", onAbort);
        resolve(value);
      };
      socket.addEventListener("open", () => settle(true), { once: true });
      socket.addEventListener("error", () => settle(false), { once: true });
    });
    if (opened && !connecting.signal.aborted) return socket;
    socket.close();
    return connecting.signal.aborted ? "aborted" : "unavailable";
  };

  /** The ticket, then the upgrade — both abandoned on cancel, a signal or the timeout. */
  const connect = async (
    sessionDetail: SessionDetailLiteDto | null,
  ): Promise<WebSocket | "unavailable" | "aborted"> => {
    // Fast path (ADR 0030 §7): when this session runs on this PC's paired `mend node`, attach
    // directly over `127.0.0.1:<port>/tty` using a single-use 30s ticket from the Mend server.
    // Any mismatch or failure falls back seamlessly to the Mend server path below.
    if (!watching && config.token !== null) {
      const localTarget = await tryResolveLocalLoopbackTarget({
        serverUrl: config.url,
        authHeaders: { authorization: `Bearer ${config.token}` },
        sessionId,
        executorNodeId: sessionDetail?.session.executorNodeId ?? null,
        workspaceId: sessionDetail?.session.sealantWorkspaceId ?? null,
        kind: "tty",
        ...(processId === undefined ? {} : { processId }),
        fromSequence: from,
        signal: connecting.signal,
      });
      if (connecting.signal.aborted) return "aborted";
      if (localTarget !== null) {
        const localSocket = await openWebSocket(localTarget.wsUrl);
        if (localSocket === "aborted" || localSocket !== "unavailable") {
          return localSocket;
        }
      }
    }
    // Process addressing reaches any PTY in the workspace (a shell); the
    // session form remains the agent's PTY.
    let url: URL;
    try {
      url = await socketUrl(
        config,
        "tty",
        processId === undefined ? { session: sessionId } : { process: processId },
        { from: from.toString() },
        connecting.signal,
      );
    } catch {
      return connecting.signal.aborted ? "aborted" : "unavailable";
    }
    return openWebSocket(url);
  };

  // Whether this caller types, from the session's detail; read beside the upgrade, never after it.
  const detailRead: Promise<SessionDetailLiteDto | null> = interactive
    ? request<SessionDetailLiteDto>(config, "GET", `/sessions/${sessionId}`).catch(() => null)
    : Promise.resolve(null);

  const started = Date.now();
  let connectingShown = false;
  const connectingTimer = setInterval(() => {
    if (!process.stdout.isTTY) return;
    connectingShown = true;
    process.stdout.write(connectingLine(sessionId, Date.now() - started));
  }, 1000);
  const deadline = setTimeout(() => abort("no-answer"), ATTACH_CONNECT_TIMEOUT_MS);
  const stopConnecting = () => {
    // One clear for both (Node's clearTimeout clears an interval too).
    for (const timer of [connectingTimer, deadline]) clearTimeout(timer);
    if (connectingShown) process.stdout.write("\r\x1b[2K");
    connectingShown = false;
  };
  let stopHerdrHint = noHerdrHint;
  try {
    if (options?.handleSignals === true) for (const signal of signals) process.on(signal, onSignal);
    // Read-only (logs): never forward stdin — Ctrl+C exits the CLI, the
    // socket drops, and the process inside keeps running untouched.
    if (interactive) {
      process.stdin.on("data", onKeys);
      process.stdin.resume();
    }
    // Whose terminal this is, before the socket opens: an open socket's output is read from the
    // moment it opens. A detail that has not answered in time is treated as typing; the server
    // drops a watcher's keys whatever this side decides.
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const detail = await Promise.race([
      detailRead,
      new Promise<null>((resolve) => {
        graceTimer = setTimeout(() => resolve(null), WATCH_READ_GRACE_MS);
      }),
    ]);
    clearTimeout(graceTimer);
    if (watchesTerminal(detail)) {
      watching = true;
      const members = await request<
        ReadonlyArray<{ readonly userId: string; readonly name: string }>
      >(config, "GET", "/organization/members").catch(() => []);
      process.stdout.write(
        `\r\x1b[2K${dim(redactCredentials(watchNotice(ownerNameOf(detail?.session.ownerUserId, members))))}\r\n` +
          `${dim(`read-only · ${detachKeyEnabled ? "Ctrl+] or " : ""}Ctrl+C detaches`)}\r\n\r\n`,
      );
    }
    const connected = await connect(detail);
    stopConnecting();
    if (connected === "unavailable") outcome = "unavailable";
    else if (connected === "aborted") outcome = abortReason ?? "interrupted";
    else {
      ws = connected;
      // The agent's own terminal, interactive, on a terminal that shows it: an agent that has not
      // drawn yet reads as starting, with the facts from its detail once they answer.
      if (interactive && processId === undefined && process.stdout.isTTY) {
        const gate = firstOutputGate({
          label: startingLabelOf(harness),
          write: (text) => process.stdout.write(text),
          now: Date.now,
          cancelHint: detachKeyEnabled ? "Ctrl+] detaches" : "",
        });
        starting = gate;
        void detailRead.then((read) => {
          if (read !== null) {
            gate.update(agentStartingFacts(read.currentAgent, read.processes, Date.now()));
          }
          return null;
        });
      }
      stopHerdrHint = hintHerdrAttachment(harness);
      const onClose = () => finishAttachment?.();
      if (ws.readyState === WebSocket.CLOSED) finishAttachment?.();
      else ws.addEventListener("close", onClose, { once: true });
      ws.addEventListener("message", onTtyFrame);
      // One row short, then the real size: the PTY sees a size change either way, so the agent
      // gets SIGWINCH and repaints now instead of on the first key.
      const size = terminalSize();
      if (size.rows > 1) sendResize({ cols: size.cols, rows: size.rows - 1 });
      setTimeout(() => sendResize(), 80);
      process.stdout.on("resize", onWinch);
      await finished;
      outcome = detached ? "detached" : interrupted ? "interrupted" : sawEnd ? "ended" : "dropped";
    }
  } finally {
    stopConnecting();
    starting?.stop();
    for (const signal of signals) process.off(signal, onSignal);
    process.stdin.off("data", onKeys);
    process.stdout.off("resize", onWinch);
    ws?.removeEventListener("message", onTtyFrame);
    // A refusal the terminal's going away does not explain goes back with the outcome: the caller
    // says it once the outcome's own step is done, so it never costs a foreground session its stop.
    rawModeRefusal = rawModeEnabled ? leaveRawMode(process.stdin) : null;
    if (interactive && ws !== null && process.stdout.isTTY) {
      // The inner TUI's terminal modes leaked onto OUR terminal through the
      // byte bridge — kitty keyboard protocol, bracketed paste, mouse
      // reporting, alternate screen, hidden cursor. The TUI keeps running
      // remotely; the local terminal must come back to shell sanity, or every
      // keystroke after a detach arrives as CSI-u junk. A reattach replays
      // the session from 0, which re-establishes whatever the TUI had set.
      process.stdout.write(TERMINAL_MODES_RESET);
    }
    process.stdin.pause();
    if (ws !== null && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING))
      ws.close();
    stopHerdrHint();
  }
  return { outcome, rawModeRefusal };
};

/**
 * What brings this terminal back to shell sanity after a remote program's bytes set its modes: the
 * kitty keyboard protocol, bracketed paste, mouse reporting, the alternate screen, a hidden cursor.
 */
const TERMINAL_MODES_RESET =
  "\x1b[<u\x1b[=0;1u" + // pop the kitty keyboard stack, then force flags 0
  "\x1b[?2004l" + // bracketed paste off
  "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l" + // mouse reporting off
  "\x1b[?1049l" + // leave the alternate screen (no-op when already left)
  "\x1b[?25h"; // show the cursor

/**
 * Which lifecycle the launching CLI enforces. Background (the default): every
 * way this CLI goes away leaves the session running. Foreground: the session
 * stops when this CLI exits for any reason other than the explicit detach key.
 */
type LifecycleMode = "background" | "foreground";

/** Stops already sent, by session: a signal and a closed terminal arrive together and share one. */
const quickStops = new Map<string, Promise<boolean>>();

/**
 * Best-effort stop under a signal's short grace window — a SIGHUP handler
 * cannot afford the ordinary retry path. True when the server accepted.
 */
const stopSessionQuickly = (config: CliConfig, sessionId: string): Promise<boolean> => {
  const sent = quickStops.get(sessionId);
  if (sent !== undefined) return sent;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (config.token !== null) headers["authorization"] = `Bearer ${config.token}`;
  const stopping = fetch(`${config.url}/api/sessions/${sessionId}/stop`, {
    method: "POST",
    headers,
    signal: AbortSignal.timeout(2500),
  }).then(
    (response) => response.ok,
    () => false,
  );
  quickStops.set(sessionId, stopping);
  return stopping;
};

/**
 * Foreground exit: stop the session, or say honestly that it may still run. The attach's refusal
 * to leave raw mode, if any, is said once the stop has its answer and never before: a write to a
 * stderr whose reader is gone (EPIPE) exits this CLI, and an exit ahead of the stop would leave the
 * session running (review 2 of mend#1061).
 */
const stopAndExit = async (
  config: CliConfig,
  sessionId: string,
  rawModeRefusal: Error | null,
): Promise<never> => {
  const id8 = sessionId.slice(0, 8);
  const stopped = await stopSessionQuickly(config, sessionId);
  sayRawModeRefusal(rawModeRefusal);
  if (stopped) {
    say(`${green("✓")} stopped · ${id8}`);
    say(`${cobalt("  review")} · ${config.url}/sessions/${sessionId}`);
    process.exit(0);
  }
  say(`${amber("could not stop")} — the session may still run · mend stop ${id8}`);
  process.exit(1);
};

/** What a terminal the server never opened reads as — the session itself is untouched. */
const noAnswerLine = (config: CliConfig, id8: string): string =>
  `${amber("no answer")} — ${config.url} did not open the terminal within ${spoken(ATTACH_CONNECT_TIMEOUT_MS)}; the session keeps running · try again: mend attach ${id8} · check the server: mend doctor`;

/**
 * How every one-shot command handles an attach outcome: detach says so and
 * always leaves the session running; a signal or a dropped socket answers to
 * the lifecycle mode; a settled session returns so the caller prints its facts.
 */
const finishAttach = async (
  config: CliConfig,
  sessionId: string,
  { outcome, rawModeRefusal }: AttachResult,
  mode: LifecycleMode = "background",
): Promise<void> => {
  const id8 = sessionId.slice(0, 8);
  // An outcome that stops the session says the refusal after the stop (`stopAndExit`); any other
  // has nothing to send first.
  const stopsFirst =
    mode === "foreground" &&
    (outcome === "no-answer" || outcome === "interrupted" || outcome === "dropped");
  if (!stopsFirst) sayRawModeRefusal(rawModeRefusal);
  if (outcome === "unavailable") {
    return fail(`tty attach unavailable: could not connect to ${config.url}`);
  }
  if (outcome === "no-answer") {
    say("");
    say(noAnswerLine(config, id8));
    if (mode === "foreground") return stopAndExit(config, sessionId, rawModeRefusal);
    process.exit(1);
  }
  if (outcome === "detached") {
    say("");
    say(`${amber("detached")} — the session keeps running; reattach: mend attach ${id8}`);
    process.exit(0);
  }
  if (outcome === "interrupted") {
    say("");
    if (mode === "foreground") return stopAndExit(config, sessionId, rawModeRefusal);
    say(`${amber("detached")} — the session keeps running; reattach: mend attach ${id8}`);
    process.exit(0);
  }
  if (outcome === "dropped") {
    say("");
    if (mode === "foreground") {
      // The drop may be the server settling the session — verify before stopping.
      let live: boolean;
      try {
        const detail = await request<SessionDetailLiteDto>(config, "GET", `/sessions/${sessionId}`);
        live = agentIsLive(detail.session, detail.currentAgent);
      } catch {
        sayRawModeRefusal(rawModeRefusal);
        say(`${amber("could not stop")} — the session may still run · mend stop ${id8}`);
        process.exit(1);
      }
      if (!live) {
        // Settled as the socket closed: nothing to stop, the caller prints the end facts.
        sayRawModeRefusal(rawModeRefusal);
        return;
      }
      return stopAndExit(config, sessionId, rawModeRefusal);
    }
    say(`${amber("disconnected")} — the session keeps running; reattach: mend attach ${id8}`);
    process.exit(0);
  }
};

const attachOrExit = async (
  config: CliConfig,
  sessionId: string,
  harness: string,
  mode: LifecycleMode = "background",
  tunnels: AttachTunnels | null = null,
) =>
  finishAttach(
    config,
    sessionId,
    await attachWithTunnels(tunnels, () =>
      attachTty(config, sessionId, harness, 0n, undefined, { handleSignals: true }),
    ),
    mode,
  );

/** The attach itself, with the session's tunnels (when any) stated on the bottom row meanwhile. */
const attachWithTunnels = (
  tunnels: AttachTunnels | null,
  work: () => Promise<AttachResult>,
): Promise<AttachResult> => (tunnels === null ? work() : tunnels.attached(work));

/** Return terminal control as soon as the terminal reports the observed end. */
const exitAfterSessionEnd = async (
  config: CliConfig,
  sessionId: string,
  /** False after a harness this CLI just launched in a terminal: it never was a conversation. */
  mayHaveContinued = true,
): Promise<never> => {
  const continued = mayHaveContinued && (await continuedAsConversation(config, sessionId));
  say("");
  say(
    continued
      ? `${green("✓")} continued as a conversation · message it from the web, or with mend message ${sessionId.slice(0, 8)}`
      : `${green("✓")} session ended`,
  );
  say(`${cobalt("  review")} · ${config.url}/sessions/${sessionId}`);
  process.exit(0);
};

const ENDED_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "stopped"]);
const ENDED_BY_ITSELF: ReadonlySet<string> = new Set(["completed", "failed"]);

/**
 * Whether the terminal ended because the session went on as a conversation (SLNT-1235): from the
 * web's Continue as a conversation, or once the terminal closed. The switch records the new mode
 * a moment after the terminal ends, so the session is read again for a few seconds until it says.
 */
const continuedAsConversation = async (config: CliConfig, sessionId: string) => {
  for (let read = 0; read < 20; read++) {
    const detail = await request<SessionDetailLiteDto>(
      config,
      "GET",
      `/sessions/${sessionId}`,
    ).catch(() => null);
    // An older server records no mode: nothing to wait for.
    if (detail === null || detail.session.mode === undefined) return false;
    if (detail.session.mode === "conversation") return true;
    // The session ended, or its terminal agent ended by itself (a switch stops it): nothing is
    // switching. A terminal agent that still reads live may be one the switch is ending.
    const agent = detail.currentAgent;
    if (
      ENDED_STATUSES.has(detail.session.status) ||
      (agent !== null && agent.kind === "agent-pty" && ENDED_BY_ITSELF.has(agent.status))
    )
      return false;
    await pause(500);
  }
  return false;
};

/** Reattach a terminal to a running session (full scrollback replay, then live). */
const attach = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const prefix = args.find((a) => !a.startsWith("--"));
  const tunnels = attachTunnels(config, args.includes("--no-tunnel"));
  // No id: the picker IS the selection surface (the resolution `mend shell`
  // already uses), so attaching never demands an id the user must go look up.
  if (prefix === undefined) {
    const picked = await resolveLiveSession(config, undefined, "attach");
    return attachPicked(config, picked, tunnels);
  }
  const sessions = await api<ReadonlyArray<SessionDto>>(config, "GET", "/sessions");
  const match = sessions.find((s) => s.id.startsWith(prefix));
  if (match === undefined) return fail(`no active session matches "${prefix}"`);
  return attachPicked(config, match, tunnels);
};

/**
 * Words for a session that holds an imported conversation no agent has started over (SLNT-895):
 * it has no terminal to attach or resume, and its first message is what starts its agent.
 */
const waitingForFirstMessage = (session: SessionDto): string =>
  `session ${session.id.slice(0, 8)} is waiting for its first message · mend message ${session.id.slice(0, 8)} --resume "…" starts ${session.harness} on its imported conversation`;

/** Attach to one resolved session — the tail both `mend attach` paths share. */
const attachPicked = async (
  config: CliConfig,
  session: SessionDto,
  tunnels: AttachTunnels | null,
): Promise<never> => {
  // Nothing would ever start it: following its `starting` would wait for good.
  if (session.importedConversationWaiting === true) return fail(waitingForFirstMessage(session));
  say(
    `${green("✓")} attaching to ${sessionDisplayName(session)} · ${session.harness} ${dim(session.id.slice(0, 8))}${detachHint()}`,
  );
  // A session still starting has no terminal yet: follow it until its agent runs, then attach.
  if (session.status === "starting") {
    await startAndFollow(config, session.id, "starting — attaching once the agent runs…", null);
  }
  await tunnels?.start(session.id);
  say("");
  const attached = await attachWithTunnels(tunnels, () =>
    attachTty(config, session.id, session.harness, 0n, undefined, {
      handleSignals: true,
    }),
  );
  // A live protocol agent (a phone pickup) has no PTY behind it — the attach
  // reports "unavailable" with nothing wrong. Take the session over: end the
  // protocol agent, resume the same conversation as a TUI, then attach to it.
  if (attached.outcome === "unavailable") {
    const detail = await api<SessionDetailLiteDto>(config, "GET", `/sessions/${session.id}`);
    if (
      detail.currentAgent?.kind === "agent-protocol" &&
      agentIsLive(detail.session, detail.currentAgent)
    ) {
      sayRawModeRefusal(attached.rawModeRefusal);
      say(`${amber("taking over")} from the protocol session`);
      await startAndFollow(
        config,
        session.id,
        "reopening as a terminal — same conversation…",
        request<SessionDto>(config, "POST", `/sessions/${session.id}/handoff`, { to: "pty" }),
      );
      say("");
      await attachOrExit(config, session.id, session.harness, "background", tunnels);
      return exitAfterSessionEnd(config, session.id);
    }
    // The agent ended and a shell still holds the workspace open (SLNT-1445): get the person
    // back into that shell, as the dashboard's `a` does, rather than say the attach failed.
    const shell = liveShellOf(detail.processes ?? []);
    if (shell !== null) {
      sayRawModeRefusal(attached.rawModeRefusal);
      say(`no live terminal · rejoining the open shell`);
      say("");
      return finishShell(
        config,
        session.id,
        await attachTty(config, session.id, "shell", 0n, shell.id, { handleSignals: true }),
      );
    }
  }
  await finishAttach(config, session.id, attached);
  return exitAfterSessionEnd(config, session.id);
};

/**
 * Explicit stop — the one intent detaching never carries. Ends the agent; when no other session
 * runs in its workspace, the workspace and its Services stop too, once saved; the record and
 * review remain.
 */
const stopCommand = async (config: CliConfig, args: ReadonlyArray<string>) => {
  if (args.includes("--services")) {
    const prefix = args.find((arg) => !arg.startsWith("--"));
    const session = await resolveLiveSession(config, prefix, "stop --services");
    await stopServicesOf(config, session);
    return;
  }
  const all = args.includes("--all");
  const projectFlag = args.indexOf("--project");
  const projectName =
    projectFlag !== -1 && args[projectFlag + 1] !== undefined
      ? String(args[projectFlag + 1])
      : null;
  const prefix = firstPositional(args, ["--project"]);
  // Neither an id nor --all: pick the session to close, the same resolution
  // `mend attach` uses. --all and --project keep their bulk meaning.
  if (!all && prefix === undefined && projectName === null) {
    const picked = await resolveLiveSession(config, undefined, "stop");
    await stopSessions(config, [picked], false);
    return;
  }
  if (!all && prefix === undefined) {
    return fail(usageOf("stop"));
  }
  const [sessions, projects] = await Promise.all([
    api<ReadonlyArray<SessionDto>>(config, "GET", "/sessions"),
    api<ReadonlyArray<ProjectDto>>(config, "GET", "/projects"),
  ]);
  let scoped = sessions;
  if (projectName !== null) {
    const project = projects.find((p) => p.name === projectName);
    if (project === undefined) return fail(`no project named "${projectName}"`);
    scoped = sessions.filter((s) => s.projectId === project.id);
  }
  let targets: ReadonlyArray<SessionDto>;
  if (all) {
    targets = scoped;
    if (targets.length === 0) {
      say("no active sessions");
      return;
    }
  } else {
    const matches = scoped.filter((s) => s.id.startsWith(prefix ?? ""));
    if (matches.length === 0) return fail(`no active session matches "${prefix}"`);
    if (matches.length > 1) {
      return fail(`session prefix "${prefix}" is ambiguous — use more of the id`);
    }
    targets = matches;
  }
  await stopSessions(config, targets, all);
};

/** Stop each target and print its record link — the tail every stop path shares. */
const stopSessions = async (
  config: CliConfig,
  targets: ReadonlyArray<SessionDto>,
  summarise: boolean,
): Promise<void> => {
  for (const session of targets) {
    await api<SessionDto>(config, "POST", `/sessions/${session.id}/stop`);
    say(
      `${green("✓")} stopped · ${session.harness} · ${dim(session.id.slice(0, 8))} · ${session.branch}`,
    );
    // The workspace stops with the last session running in it; another session running there
    // keeps it up, and its Services with it: say which session, and what still holds it. Both
    // reads say nothing when they fail (`request` throws where `api` would exit): a server from
    // before the preview answers it 404, and the stop has already happened.
    const [after, preview] = await Promise.all([
      request<SessionDetailLiteDto>(config, "GET", `/sessions/${session.id}`).catch(() => null),
      request<StopPreviewDto>(config, "GET", `/sessions/${session.id}/stop-preview`).catch(
        () => null,
      ),
    ]);
    const keptBy = preview === null ? null : keptRunningLineOf(preview);
    if (keptBy !== null) say(amber("  " + keptBy));
    const hold =
      after === null
        ? null
        : servicesHoldOf(after.session, after.currentAgent, after.liveServices ?? 0);
    if (hold !== null) {
      say(`${amber("  " + hold)} · mend stop --services ${session.id.slice(0, 8)}`);
    }
    // Capture mode: the workspace goes once it has saved (docs/adr/0002); say what is left.
    const capture = after === null ? null : captureLineOf(after.session);
    if (capture !== null) {
      say(`${amber("  " + capture)} · the workspace stops once nothing is pending`);
    }
    say(`${cobalt("  review")} · ${config.url}/sessions/${session.id}`);
  }
  if (summarise) {
    say(`${green("✓")} stopped ${targets.length} session${targets.length === 1 ? "" : "s"}`);
  }
};

/** What Stop session would do, as `GET /sessions/:id/stop-preview` answers; absent on older servers. */
interface StopPreviewDto {
  readonly workspace: "stops" | "keeps-running" | "none";
  readonly runningSessions: ReadonlyArray<{
    readonly title: string;
    readonly ownerName: string | null;
  }>;
}

/** `the workspace keeps running for <title> (<owner>)` while other sessions run there; else null. */
const keptRunningLineOf = (preview: StopPreviewDto): string | null => {
  if (preview.workspace !== "keeps-running" || preview.runningSessions.length === 0) return null;
  const names = preview.runningSessions.map((running) =>
    running.ownerName === null ? running.title : `${running.title} (${running.ownerName})`,
  );
  return `the workspace keeps running for ${names.join(", ")}`;
};

/** Stop every live Service of the session; the workspace ends once nothing is live. */
const stopServicesOf = async (config: CliConfig, session: SessionDto): Promise<void> => {
  const result = await api<{ readonly stopped: number }>(
    config,
    "POST",
    `/sessions/${session.id}/services/stop`,
  );
  if (result.stopped === 0) {
    say(`no live services · ${session.harness} · ${dim(session.id.slice(0, 8))}`);
    return;
  }
  say(
    `${green("✓")} stopped ${result.stopped} service${result.stopped === 1 ? "" : "s"} · ${session.harness} · ${dim(session.id.slice(0, 8))} · ${session.branch}`,
  );
};

// ─── shell: the second pane — a real shell in the session's workspace ───────

interface SessionProcessDto {
  readonly id: string;
  readonly sessionId: string;
  readonly kind: string;
  readonly label: string | null;
  readonly status: string;
}

/** Compact picker: numbered live sessions, one keystroke of typing. */
const pickSessionInteractively = async (
  rows: ReadonlyArray<{ readonly session: SessionDto; readonly projectName: string }>,
): Promise<SessionDto> => {
  say(dim("more than one live session — pick one:"));
  rows.forEach((row, index) => {
    say(
      `  ${index + 1}. ${row.session.harness.padEnd(8)} ${dim(row.session.id.slice(0, 8))}  ${row.projectName}  ${dim(row.session.branch)}  ${dim(row.session.status)}`,
    );
  });
  const readline = await import("node:readline/promises");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question("  session #: ");
  rl.close();
  const chosen = rows[Number(answer.trim()) - 1];
  if (chosen === undefined) return fail(`"${answer.trim()}" is not one of the choices`);
  return chosen.session;
};

/**
 * The resolution order (docs/SESSION-SERVICES.md): an explicit id wins, then
 * the cwd's project narrows, one candidate is taken, several go to the
 * picker, and a non-interactive caller never gets a silent guess.
 */
const resolveLiveSession = async (
  config: CliConfig,
  prefix: string | undefined,
  command: string,
): Promise<SessionDto> => {
  const sessions = await api<ReadonlyArray<SessionDto>>(config, "GET", "/sessions?retained=1");
  if (prefix !== undefined) {
    const matches = sessions.filter((s) => s.id.startsWith(prefix));
    if (matches.length === 0) return fail(`no live or retained session matches "${prefix}"`);
    const exact = matches[0];
    if (matches.length > 1 || exact === undefined) {
      return fail(`session prefix "${prefix}" is ambiguous — use more of the id`);
    }
    return exact;
  }
  const projects = await api<ReadonlyArray<ProjectDto>>(config, "GET", "/projects");
  const project = matchProjectByCwd(projects, cwdFacts(process.cwd()));
  const candidates =
    project === undefined ? sessions : sessions.filter((s) => s.projectId === project.id);
  const only = candidates[0];
  if (only === undefined) {
    return fail(
      "no live or retained session — start one with mend codex|claude|opencode|pi|antigravity",
    );
  }
  if (candidates.length === 1) return only;
  if (!process.stdin.isTTY) {
    return fail(`several live sessions — name one: mend ${command} <session-id-prefix>`);
  }
  const nameById = new Map(projects.map((p) => [p.id, p.name]));
  return pickSessionInteractively(
    candidates.map((session) => ({
      session,
      projectName: nameById.get(session.projectId) ?? session.projectId.slice(0, 8),
    })),
  );
};

/**
 * A real interactive shell in the session's CURRENT workspace — same
 * /workspace/repo the agent is editing, same dependencies, same network. Not
 * a shell in the host checkout. The shell holds a workspace lease, so the
 * container survives the agent settling while the shell lives.
 */
const shellCommand = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const prefix = args.find((a) => !a.startsWith("--"));
  const session = await resolveLiveSession(config, prefix, "shell");
  say(
    `${green("✓")} shell in ${session.harness} session ${dim(session.id.slice(0, 8))} · ${dim(session.branch)}${detachHint()}`,
  );
  const shellProcess = await withSpinner(
    "opening a shell in the session workspace…",
    api<SessionProcessDto>(config, "POST", `/sessions/${session.id}/shell`),
  );
  say("");
  return finishShell(
    config,
    session.id,
    await attachTty(config, session.id, "shell", 0n, shellProcess.id, { handleSignals: true }),
  );
};

/** What an attach to a shell came to: `mend shell`, and `mend attach` rejoining one. */
const finishShell = (
  config: CliConfig,
  sessionId: string,
  { outcome, rawModeRefusal }: AttachResult,
): never => {
  // A shell stops nothing on its way out, so the refusal to leave raw mode, if any, is said at once.
  sayRawModeRefusal(rawModeRefusal);
  if (outcome === "unavailable") {
    return fail(`tty attach unavailable: could not connect to ${config.url}`);
  }
  say("");
  if (outcome === "no-answer") {
    say(noAnswerLine(config, sessionId.slice(0, 8)));
    process.exit(1);
  }
  if (outcome === "detached" || outcome === "interrupted" || outcome === "dropped") {
    say(`${amber("detached")} — the shell keeps running and holds the workspace open`);
    process.exit(0);
  }
  say(`${green("✓")} shell ended`);
  process.exit(0);
};

// ─── services: reachable ports, everywhere the session is ───────────────────

interface ServiceRecipeDto {
  readonly name: string;
  readonly command: string | null;
  readonly port: number;
  readonly protocol: "tcp" | "udp";
  readonly browserScheme: "http" | "https" | null;
  readonly shadowedBy: "file" | "project" | null;
}

interface ServiceEndpointDto {
  readonly authority: string;
  readonly hostPort: number;
  readonly scope: "loopback" | "private";
  readonly browserUrl: string | null;
  readonly mendAuthentication: "none";
}

interface ServiceViewDto {
  readonly service: {
    readonly id: string;
    readonly sessionId: string;
    readonly name: string;
    readonly workspacePort: number;
    readonly transport: "tcp" | "udp";
    readonly browserScheme: "http" | "https" | null;
    readonly currentAttemptId: string | null;
  };
  readonly attempts: ReadonlyArray<{
    readonly id: string;
    readonly argv: ReadonlyArray<string>;
    readonly status: string;
    readonly exitCode: number | null;
    readonly exitedAt: string | null;
    readonly sealantSessionId: string | null;
    readonly createdAt: string;
    readonly launchCorrelationId: string | null;
  }>;
  readonly currentForward: {
    readonly id: string;
    readonly hostPort: number | null;
    readonly state: "binding" | "bound" | "closed" | "failed";
  } | null;
  readonly latestObservation: {
    readonly forwardId: string;
    readonly state: "reachable" | "unreachable";
    readonly lastObservedAt: string;
  } | null;
  readonly workspaceExpiresAt: string | null;
  readonly workspaceTtlRenewedAt: string | null;
  readonly workspaceTtlRenewalFailedAt: string | null;
  readonly workspaceTtlRenewalError: string | null;
  readonly endpoints: ReadonlyArray<ServiceEndpointDto>;
  /** A recipe start's answer: how its `[setup]` went; absent from older servers. */
  readonly setup?: ServiceStartSetupSlice | null;
}

interface ProcessLogPageDto {
  readonly processId: string;
  readonly sealantSessionId: string;
  readonly sealantRunId: string | null;
  readonly requestedFrom: string;
  readonly firstSequence: string | null;
  readonly lastSequence: string | null;
  readonly nextFrom: string;
  readonly status: "exited" | "failed" | "running" | "starting";
  readonly chunks: ReadonlyArray<{
    readonly sequence: string;
    readonly dataBase64: string;
  }>;
  readonly telemetryLoss: "unknown";
  readonly telemetryNote: string;
}

interface ServiceDto {
  readonly id: string;
  readonly processId: string | null;
  readonly sessionId: string;
  readonly label: string;
  readonly status: string;
  readonly workspacePort: number;
  readonly hostPort: number | null;
  readonly authority: string | null;
  readonly browserUrl: string | null;
  readonly exposureScope: "loopback" | "private" | null;
  readonly mendAuthentication: "none" | null;
  readonly protocol: "tcp" | "udp";
  readonly browserScheme: "http" | "https" | null;
  readonly sealantSessionId: string | null;
  readonly attemptExitedAt: string | null;
  readonly argv: ReadonlyArray<string>;
  readonly workspaceExpiresAt: string | null;
  readonly workspaceTtlRenewedAt: string | null;
  readonly workspaceTtlRenewalFailedAt: string | null;
  readonly workspaceTtlRenewalError: string | null;
}

const flattenService = (view: ServiceViewDto): ServiceDto => {
  const attempt = serviceViewAttempt(view);
  const endpoint =
    view.endpoints.find((candidate) => candidate.scope === "private") ?? view.endpoints[0] ?? null;
  const browserUrl =
    view.endpoints.find((candidate) => candidate.browserUrl !== null)?.browserUrl ?? null;
  return {
    id: view.service.id,
    processId: attempt?.id ?? null,
    sessionId: view.service.sessionId,
    label: view.service.name,
    status: serviceViewStatus(view),
    workspacePort: view.service.workspacePort,
    hostPort: endpoint?.hostPort ?? null,
    authority: endpoint?.authority ?? null,
    browserUrl,
    exposureScope: endpoint?.scope ?? null,
    mendAuthentication: endpoint?.mendAuthentication ?? null,
    protocol: view.service.transport,
    browserScheme: view.service.browserScheme,
    sealantSessionId: attempt?.sealantSessionId ?? null,
    attemptExitedAt: attempt?.exitedAt ?? null,
    argv: attempt?.argv ?? [],
    workspaceExpiresAt: view.workspaceExpiresAt,
    workspaceTtlRenewedAt: view.workspaceTtlRenewedAt,
    workspaceTtlRenewalFailedAt: view.workspaceTtlRenewalFailedAt,
    workspaceTtlRenewalError: view.workspaceTtlRenewalError,
  };
};

const fetchServiceViews = (config: CliConfig, all = false) =>
  api<ReadonlyArray<ServiceViewDto>>(config, "GET", `/services${all ? "?all=1" : ""}`);

const fetchServices = async (config: CliConfig, all = false): Promise<ReadonlyArray<ServiceDto>> =>
  (await fetchServiceViews(config, all)).map(flattenService);

const mutateService = async (
  config: CliConfig,
  method: "POST",
  endpointPath: string,
  body?: unknown,
): Promise<ServiceDto> =>
  flattenService(await api<ServiceViewDto>(config, method, endpointPath, body));

/** Is the configured server this machine? Only then is its bind authority OUR address. */
const serverIsLocal = (config: CliConfig): boolean => {
  const host = parseMendUrl(config.url).hostname;
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
};

const serviceUrl = (service: ServiceDto): string =>
  service.browserUrl ??
  (service.authority === null
    ? "unbound"
    : `${service.authority}${service.protocol === "udp" ? " (udp)" : ""}`);

/**
 * Where THIS terminal reaches the Service. On a local server the bind
 * authority is our own address; on a remote one it is an address on the
 * server's network — the honest client path is the authenticated tunnel.
 */
const printServiceAccess = (config: CliConfig, service: ServiceDto, tunneling = false): void => {
  const gate = "no Mend sign-in on this port — network reach is the only gate";
  if (serverIsLocal(config)) {
    if (service.authority !== null) say(`  ${cobalt(serviceUrl(service))}  ${dim(gate)}`);
    return;
  }
  if (service.protocol === "udp") {
    // No tunnel for UDP: the server-side listener is the only path.
    if (service.authority !== null) {
      say(`  ${cobalt(serviceUrl(service))} ${dim(`on the server's network · ${gate}`)}`);
    }
    return;
  }
  if (!tunneling) {
    // Suggest the tunnel only when this command is not about to open it.
    const local = service.hostPort ?? service.workspacePort;
    say(
      `  ${cobalt(`mend service connect ${service.label}`)} ${dim(`→ 127.0.0.1:${local} on this machine, authenticated as you`)}`,
    );
  }
  if (service.authority !== null) {
    say(`  ${dim(`server-side listener ${service.authority} · ${gate}`)}`);
  }
};

const printWorkspaceTtlFailure = (service: ServiceDto): void => {
  if (service.workspaceTtlRenewalError === null) return;
  say(amber(`  workspace TTL renewal failed · ${service.workspaceTtlRenewalError}`));
  say(
    dim(
      `  last renewed ${service.workspaceTtlRenewedAt ?? "unknown"} · known expiry ${service.workspaceExpiresAt ?? "unknown"} · failed ${service.workspaceTtlRenewalFailedAt ?? "unknown"}`,
    ),
  );
};

const printServiceEndpoint = (config: CliConfig, service: ServiceDto, tunneling = false): void => {
  printServiceAccess(config, service, tunneling);
  printWorkspaceTtlFailure(service);
};

const printService = (config: CliConfig, service: ServiceDto) => {
  const status = service.status === "reachable" ? green(service.status) : amber(service.status);
  const port = `:${service.workspacePort ?? "?"}${service.protocol === "udp" ? "/udp" : ""}`;
  // Pad around the colored status by its bare length — ANSI codes break padEnd.
  const statusPad = " ".repeat(Math.max(1, 12 - service.status.length));
  // The attempt's process id is what mend logs --process and mend wait --process take.
  const processLine =
    service.processId === null ? "no process" : `process ${service.processId.slice(0, 8)}`;
  say(
    `${(service.label ?? service.id.slice(0, 8)).padEnd(14)} ${status}${statusPad}${dim(port.padEnd(7))} ${dim(`service ${service.id.slice(0, 8)} · ${processLine}`)}`,
  );
  printServiceAccess(config, service);
  printWorkspaceTtlFailure(service);
};

/**
 * Adopt an already-listening workspace port as a Service: Mend binds a host
 * port on its private interfaces and pumps every connection into the
 * session's workspace. No supervision — reachability is the observation.
 */
const serviceAdd = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const nameFlag = args.indexOf("--name");
  const name =
    nameFlag !== -1 && args[nameFlag + 1] !== undefined ? String(args[nameFlag + 1]) : null;
  const protocol = args.includes("--udp") ? ("udp" as const) : ("tcp" as const);
  const http = args.includes("--http");
  const https = args.includes("--https");
  if (http && https) return fail("Choose either --http or --https, not both.");
  const browserScheme = https ? ("https" as const) : http ? ("http" as const) : null;
  if (protocol === "udp" && browserScheme !== null) {
    return fail("UDP Services cannot use --http or --https");
  }
  const positional = args.filter(
    (a, i) => !a.startsWith("--") && (nameFlag === -1 || i !== nameFlag + 1),
  );
  const portRaw = positional.find((a) => /^\d+$/.test(a));
  if (portRaw === undefined) {
    return fail(usageOf("service add"));
  }
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return fail(`"${portRaw}" is not a port`);
  }
  const prefix = positional.find((a) => a !== portRaw);
  const session = await resolveLiveSession(config, prefix, "service add");

  const service = await mutateService(config, "POST", `/sessions/${session.id}/services`, {
    port,
    name,
    protocol,
    browserScheme,
  });
  say(`${green("✓")} Service ${service.label ?? ""} · ${service.status}`);
  printServiceEndpoint(config, service);
  if (protocol === "udp") {
    say(dim(`  udp — a reply is the only reachability signal; silence just relays`));
  } else if (service.status !== "reachable") {
    say(dim(`  nothing answered on :${port} yet — the URL goes live when something listens`));
  }
};

/** What `mend service list --json` prints, stable for scripts like `mend projects --json`. */
interface ServicesJson {
  readonly version: 1;
  readonly services: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly sessionId: string;
    /** The current attempt's process id; null for an adopted port, which has none. */
    readonly processId: string | null;
    /** As last observed: `reachable`, `unreachable`, or the attempt's or forward's state. */
    readonly status: string;
    readonly workspacePort: number;
    readonly protocol: "tcp" | "udp";
    readonly hostPort: number | null;
    readonly authority: string | null;
    readonly browserUrl: string | null;
  }>;
}

const serviceList = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const unknown = args.find((arg) => arg !== "--json");
  if (unknown !== undefined) {
    return fail(`unknown argument ${unknown} · ${usageOf("service list")}`);
  }
  const services = await fetchServices(config);
  if (args.includes("--json")) {
    printJson({
      version: 1,
      services: services.map((service) => ({
        id: service.id,
        name: service.label,
        sessionId: service.sessionId,
        processId: service.processId,
        status: service.status,
        workspacePort: service.workspacePort,
        protocol: service.protocol,
        hostPort: service.hostPort,
        authority: service.authority,
        browserUrl: service.browserUrl,
      })),
    } satisfies ServicesJson);
    return;
  }
  if (services.length === 0) {
    say(dim("no live services — mend service add <port> adopts a listening one"));
    return;
  }
  for (const service of services) printService(config, service);
};

/**
 * A Stop of `name` that no live Service answers to: each session of this repository (all of them
 * outside one) ends a start of it still under way, before the Service has a row. How many ended.
 */
const stopServiceStarts = async (config: CliConfig, name: string): Promise<number> => {
  const sessions = await api<ReadonlyArray<SessionDto>>(config, "GET", "/sessions?retained=1");
  const projects = await api<ReadonlyArray<ProjectDto>>(config, "GET", "/projects");
  const project = matchProjectByCwd(projects, cwdFacts(process.cwd()));
  const candidates =
    project === undefined ? sessions : sessions.filter((s) => s.projectId === project.id);
  const ended = await Promise.all(
    candidates.map((session) =>
      request<{ readonly ended: number }>(
        config,
        "POST",
        `/sessions/${session.id}/services/starts/stop`,
        { name },
      ).then(
        (answer) => answer.ended,
        () => 0,
      ),
    ),
  );
  return ended.reduce((sum, count) => sum + count, 0);
};

const serviceStop = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const needle = args.find((a) => !a.startsWith("--"));
  if (needle === undefined) return fail(usageOf("service stop"));
  const services = await fetchServices(config);
  const matches = services.filter(
    (service) => service.label === needle || service.id.startsWith(needle),
  );
  if (matches.length === 0) {
    if ((await stopServiceStarts(config, needle)) > 0) {
      say(`${green("✓")} stopped · ${needle}'s start, before its Service started`);
      return;
    }
    return fail(`no live service matches "${needle}"`);
  }
  const match = matches[0];
  if (matches.length > 1 || match === undefined) {
    return fail(`"${needle}" is ambiguous — use more of the id`);
  }
  const stoppedService = await mutateService(config, "POST", `/services/${match.id}/stop`);
  say(`${green("✓")} stopped · ${stoppedService.label ?? stoppedService.id.slice(0, 8)}`);
};

const findLiveService = async (config: CliConfig, needle: string): Promise<ServiceDto> => {
  const services = await fetchServices(config);
  const matches = services.filter(
    (service) => service.label === needle || service.id.startsWith(needle),
  );
  if (matches.length === 0) return fail(`no live service matches "${needle}"`);
  const match = matches[0];
  if (matches.length > 1 || match === undefined) {
    return fail(`"${needle}" is ambiguous — use more of the id`);
  }
  return match;
};

/**
 * Start and supervise a Service: the command runs as its own PTY process in
 * the session's workspace (own record = its logs), Mend waits for the
 * declared port to answer, then exposes it like any Service. The command
 * never occupies the agent's terminal or a tool call.
 */
/**
 * The point of starting a Service is reaching it. On a local server the
 * bound authority already answers on this machine, so start-and-return is
 * complete. On a remote server nothing local answers — stay attached and
 * tunnel the port here, exactly what `mend service connect` would do next.
 * Ctrl-C closes the tunnel, never the Service.
 */
const willAutoConnect = (config: CliConfig, service: ServiceDto, optOut: boolean): boolean =>
  !optOut && !serverIsLocal(config) && service.protocol !== "udp";

const autoConnect = async (config: CliConfig, service: ServiceDto): Promise<void> => {
  say(dim("  remote server — tunneling the port here · Ctrl-C stops the tunnel, not the Service"));
  await tunnelServices(config, [service], null);
};

/**
 * `--wait`: the exit status says how the start ended. 0 once the port answered; 1 when Mend refused
 * the start (or could not be asked); `SERVICE_PROCESS_ENDED` when the Service's process ended before
 * its port answered; `SERVICE_WORKSPACE_ENDED` when the session's workspace did; `WAIT_TIMED_OUT`
 * when the Service was still starting at the timeout. A Service that is building, installing or
 * booting keeps the wait going: the server holds the start for a minute, then the wait reads the
 * Service until one of those is observed. The Service keeps running in every case but the two ends.
 * UDP has no probe, and a recipe without a command is adopted with one probe, so neither can be
 * waited for. A waited start opens no tunnel: it returns, and `mend service connect` reaches the
 * port.
 */
const SERVICE_WAIT_DEFAULT_MS = (() => {
  const configured = Number(process.env["MEND_SERVICE_WAIT_MS"]);
  return Number.isFinite(configured) && configured > 0 ? configured : 10 * 60_000;
})();

/** A waited start's one deadline, set before its first request (review 2 of mend#611). */
interface ServiceWait {
  readonly deadline: number;
  readonly timeoutMs: number;
}

/**
 * The flags before `--` that take a value, so that value is not read as a session or a recipe.
 * `--timeout` is one of them.
 */
const SERVICE_RUN_VALUED = new Set(["--port", "--name", "--timeout"]);

/** `--wait [--timeout <duration>]` from the flags before `--`; null without `--wait`. */
const serviceWaitOf = (head: ReadonlyArray<string>): ServiceWait | null => {
  const timeoutFlag = head.indexOf("--timeout");
  const timeoutText = timeoutFlag === -1 ? undefined : head[timeoutFlag + 1];
  if (!head.includes("--wait")) {
    return timeoutFlag === -1
      ? null
      : fail("--timeout bounds --wait: pass --wait too, or leave --timeout out");
  }
  const timeoutMs =
    timeoutFlag === -1
      ? SERVICE_WAIT_DEFAULT_MS
      : timeoutText === undefined
        ? null
        : parseDuration(timeoutText);
  if (timeoutMs === null) return fail(`${DURATION_ISSUE} · ${usageOf("service run")}`);
  return { deadline: clock.now() + timeoutMs, timeoutMs };
};

/** The words before `--` that are not flags nor a flag's value: the session, the recipe. */
const serviceRunPositionals = (head: ReadonlyArray<string>): ReadonlyArray<string> =>
  head.filter(
    (arg, index) => !arg.startsWith("--") && !SERVICE_RUN_VALUED.has(head[index - 1] ?? ""),
  );

/** Say `message` on stderr and exit with `code`, once what was written so far has flushed. */
const failWith = (code: number, message: string): Promise<never> => {
  process.stderr.write(`mend: ${redactCredentials(message)}\n`);
  return exitFlushed(code);
};

/**
 * One step of a waited start before anything is started: `work`, unless the deadline passes first,
 * which exits 124. A null wait (no `--wait`) waits as before.
 */
const withinServiceWait = async <T>(work: Promise<T>, wait: ServiceWait | null): Promise<T> => {
  const bounded = await beforeDeadline(work, clock, wait?.deadline ?? null);
  if (bounded.done) return bounded.value;
  return failWith(
    WAIT_TIMED_OUT,
    `Mend gave no answer within ${durationLine(wait?.timeoutMs ?? 0)} · nothing was started`,
  );
};

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** `code 1`, or `no exit code reported`. */
const exitCodeText = (exitCode: number | null): string =>
  exitCode === null ? "no exit code reported" : `code ${exitCode}`;

/** One read of a starting Service: every Service, ended ones included, and its session's status. */
const readServiceStart = async (
  config: CliConfig,
  sessionId: string,
): Promise<ServiceStartRead<ServiceViewDto>> => {
  const [services, sessionStatus] = await Promise.all([
    request<ReadonlyArray<ServiceViewDto>>(config, "GET", "/services?all=1"),
    request<CommandDetail>(config, "GET", `/sessions/${sessionId}`).then(
      (detail): string | null => detail.session.status,
      (error: unknown) => {
        // A session the server no longer has took its workspace with it.
        if (error instanceof MendRequestError && error.kind === "http" && error.status === 404) {
          return null;
        }
        throw error;
      },
    ),
  ]);
  return { services, sessionStatus };
};

/** How a start request ended: the Service's view, or what it failed with. */
type StartAnswer =
  | { readonly ok: true; readonly view: ServiceViewDto }
  | { readonly ok: false; readonly error: unknown };

const sayRefusedSetup = (view: ServiceViewDto, alreadySaid: string | null = null): void => {
  if (view.setup?.state !== "refused") return;
  const words = planSetupLine(view.setup) ?? "setup · refused";
  if (words !== alreadySaid) say(`${amber("!")} ${words}`);
};

/** What a waited start says once the port answered; a remote server's tunnel is the next command. */
const reportAnswered = (config: CliConfig, service: ServiceDto): void => {
  const name = service.label;
  say(`${green("✓")} Service ${name} · ${service.status}`);
  printServiceEndpoint(config, service, false);
  say(dim(`  logs: mend service logs ${name}`));
  if (willAutoConnect(config, service, false)) say(dim(`  connect: mend service connect ${name}`));
};

/**
 * Start a Service and wait until its port answers, the attempt this start began ends, its session
 * goes, or the timeout passes; exit with which (see `SERVICE_WAIT_DEFAULT_MS`). `start` sends the
 * request with this start's own id, which the server stamps on the attempt it begins: that attempt
 * is found once and judged alone, whatever another client starts, restarts or stops meanwhile.
 * Every request is under the wait's one deadline.
 */
const startServiceWaited = async (
  config: CliConfig,
  session: SessionDto,
  target: { readonly name: string; readonly port: number },
  wait: ServiceWait,
  spinner: string,
  start: (startId: string) => Promise<ServiceViewDto>,
  plan: ((startId: string) => Promise<ServiceStartProgressSlice | null>) | null = null,
): Promise<void> => {
  const { name, port } = target;
  const startId = crypto.randomUUID();
  let stepLine = spinner;
  const said = new Map<string, string>();
  const sayStep = (step: ServiceStartProgressSlice["steps"][number]) => {
    const words = planStepLine(step);
    if (words === null || said.get(step.name) === step.state) return;
    said.set(step.name, step.state);
    stepLine = `${words}…`;
    if (!chrome.isTTY) say(dim(`  ${words}`));
  };
  let setupSaid: string | null = null;
  const saySetup = (setup: ServiceStartSetupSlice) => {
    const words = planSetupLine(setup);
    if (words === null || setupSaid === words) return;
    setupSaid = words;
    stepLine = `${words}…`;
    if (!chrome.isTTY) say(dim(`  ${words}`));
  };
  const posting = new AbortController();
  if (plan !== null) {
    void (async () => {
      while (!posting.signal.aborted) {
        const progress = await plan(startId).catch(() => null);
        if (progress?.setup !== undefined && progress.setup !== null) saySetup(progress.setup);
        for (const step of progress?.steps ?? []) sayStep(step);
        await clock.sleep(2000, posting.signal);
      }
    })();
  }
  const after = durationLine(wait.timeoutMs);
  const stillStarting = (processId: string | null, more = ""): Promise<never> =>
    failWith(
      WAIT_TIMED_OUT,
      `${name} · still starting after ${after} · ${processId === null ? "" : `process ${processId.slice(0, 8)} runs · `}:${port} has not answered${more} · the Service keeps starting · mend logs --service ${name} --follow`,
    );
  const ended = (processId: string, status: string, exitCode: number | null, more: string) =>
    failWith(
      SERVICE_PROCESS_ENDED,
      `${name} · process ${processId.slice(0, 8)} ${status} · ${exitCodeText(exitCode)} · before :${port} answered · ${more}`,
    );
  const posted = await withSpinner(
    () => stepLine,
    beforeDeadline(
      start(startId).then(
        (view): StartAnswer => ({ ok: true, view }),
        (error: unknown): StartAnswer => ({ ok: false, error }),
      ),
      clock,
      wait.deadline,
    ),
  ).finally(() => posting.abort());
  if (!posted.done) return stillStarting(null, " · the start request has not returned");
  let attemptId: string | null = null;
  if (posted.value.ok) {
    const { view } = posted.value;
    sayRefusedSetup(view, setupSaid);
    attemptId = answeredAttemptId(view, startId);
    if (attemptId !== null) {
      const first = serviceStartStateOf(
        { services: [view], sessionStatus: session.status },
        { attemptId, sessionId: session.id, startId },
      );
      if (first.kind === "answered") return reportAnswered(config, flattenService(view));
      if (first.kind === "process-ended") {
        return ended(first.processId, first.status, first.exitCode, `mend logs --service ${name}`);
      }
    }
    say(
      `${amber("·")} ${name} · ${attemptId === null ? "started" : `process ${attemptId.slice(0, 8)} runs`} · :${port} has not answered yet · waiting up to ${after}; Mend probes the port every 20 s`,
    );
  } else {
    const { error } = posted.value;
    if (!mayStillBeWorking(error)) {
      // A refusal is this start's process ending only when the attempt carrying its id ended: a
      // Service another client started and stopped meanwhile proves nothing about this start.
      const read = await readWithin(
        () => request<ReadonlyArray<ServiceViewDto>>(config, "GET", "/services?all=1"),
        clock,
        wait.deadline,
      ).catch(() => null);
      const found =
        read?.done === true
          ? findStartAttempt(read.value, { attemptId: null, sessionId: session.id, startId })
          : undefined;
      if (found !== undefined && found.attempt.exitedAt !== null) {
        return ended(
          found.attempt.id,
          found.attempt.status,
          found.attempt.exitCode,
          errorText(error),
        );
      }
      return failWith(1, errorText(error));
    }
    const underWay =
      error instanceof MendRequestError && error.refused?.tag === "ServiceStartUnderWay";
    say(
      dim(
        underWay
          ? `  ${errorText(error)}`
          : `  the start got no answer (${errorText(error)}) · looking for the attempt it began…`,
      ),
    );
    if (plan !== null) {
      const followed = await withSpinner(
        () => stepLine,
        followServicePlan({
          read: () => plan(startId),
          deadline: wait.deadline,
          onStep: sayStep,
          onSetup: saySetup,
          ...clock,
        }).catch((): ServicePlanOutcome => ({ kind: "unknown" })),
      );
      if (followed.kind === "ended") return failWith(1, `${name} · ${followed.message}`);
      if (followed.kind === "timeout") {
        return stillStarting(null, " · its setup or dependencies are still starting");
      }
    }
  }
  const started = clock.now();
  let line = `${name} · starting · waiting for :${port} to answer…`;
  let nextReport = started + 60_000;
  const outcome: ServiceWaitOutcome<ServiceViewDto> = await withSpinner(
    () => line,
    waitForServiceStart({
      read: () => readServiceStart(config, session.id),
      target: { attemptId, sessionId: session.id, startId },
      deadline: wait.deadline,
      ...clock,
      onStarting: (state) => {
        const running =
          state.processId === null ? "" : ` · process ${state.processId.slice(0, 8)} runs`;
        line = `${name} · starting${running} · :${port} has not answered`;
        // Off a terminal there is no spinner: a line a minute says the wait is alive.
        if (!chrome.isTTY && clock.now() >= nextReport) {
          nextReport = clock.now() + 60_000;
          say(dim(`  ${line} · ${durationLine(clock.now() - started)} so far`));
        }
      },
    }),
  ).catch((error: unknown) => failFlushed(errorText(error)));
  switch (outcome.kind) {
    case "answered":
      // The view the answer was read in: nothing more is asked of the server.
      return reportAnswered(config, flattenService(outcome.view));
    case "process-ended":
      return ended(
        outcome.processId,
        outcome.status,
        outcome.exitCode,
        `mend logs --service ${name}`,
      );
    case "workspace-ended":
      return failWith(
        SERVICE_WORKSPACE_ENDED,
        `${name} · session ${session.id.slice(0, 8)} no longer exists, and its workspace went with it · before :${port} answered`,
      );
    case "timeout":
      return stillStarting(outcome.last?.kind === "starting" ? outcome.last.processId : null);
    case "no-attempt":
      return failWith(
        1,
        `${name} · the start got no answer, and no attempt carrying its id appeared within a minute (a server older than this CLI stamps none) · mend service list`,
      );
  }
};

const serviceRun = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const dashdash = args.indexOf("--");
  const usage = usageOf("service run");
  const head = dashdash === -1 ? args : args.slice(0, dashdash);
  const wait = serviceWaitOf(head);
  // No explicit command = a DECLARED Service: resolve the name against the
  // session worktree's mend.toml and start (or adopt) its recipe.
  if (dashdash === -1) {
    const positionals = serviceRunPositionals(head);
    const name = positionals.at(-1);
    if (name === undefined) return fail(usage);
    const prefix = positionals.length > 1 ? positionals[0] : undefined;
    const session = await withinServiceWait(
      resolveLiveSession(config, prefix, "service run"),
      wait,
    );
    const recipes = await withinServiceWait(
      api<ReadonlyArray<ServiceRecipeDto>>(config, "GET", `/sessions/${session.id}/recipes`),
      wait,
    );
    const recipe = recipes.find((entry) => entry.name === name);
    if (recipe === undefined) {
      // A server before 0.37 has no /declarations route: report without refusals.
      const declarations = await request<ServiceDeclarationsDto>(
        config,
        "GET",
        `/sessions/${session.id}/declarations`,
      ).catch(() => null);
      return fail(missingRecipeLine(name, recipes, declarations));
    }
    const setupAgain = head.includes("--setup") ? { setup: "always" } : {};
    const startRecipe = (startId: string) =>
      request<ServiceViewDto>(config, "POST", `/sessions/${session.id}/services/recipe`, {
        name: recipe.name,
        startId,
        ...setupAgain,
      });
    if (wait !== null) {
      if (recipe.protocol === "udp") {
        return fail(`--wait needs a TCP port: ${recipe.name} is UDP, which has no probe`);
      }
      if (recipe.command === null) {
        return fail(
          `--wait needs a command Mend starts: ${recipe.name} declares only a port, which Mend adopts once it answers within its ready timeout · run it without --wait, or give the recipe a command`,
        );
      }
      return startServiceWaited(
        config,
        session,
        { name: recipe.name, port: recipe.port },
        wait,
        `starting ${recipe.name} — waiting for :${recipe.port} to answer…`,
        startRecipe,
        (startId) =>
          request<ServiceStartProgressSlice>(
            config,
            "GET",
            `/sessions/${session.id}/services/starts/${startId}`,
          ).catch((error: unknown) => {
            if (
              error instanceof MendRequestError &&
              error.kind === "http" &&
              error.status === 404
            ) {
              return null;
            }
            throw error;
          }),
      );
    }
    const view = await withSpinner(
      recipe.command === null
        ? `adopting ${recipe.name} on :${recipe.port}…`
        : recipe.protocol === "udp"
          ? `starting ${recipe.name} (udp :${recipe.port})…`
          : `starting ${recipe.name} — waiting for :${recipe.port} to answer…`,
      api<ServiceViewDto>(config, "POST", `/sessions/${session.id}/services/recipe`, {
        name: recipe.name,
        ...setupAgain,
      }),
    );
    const service = flattenService(view);
    const tunneling = willAutoConnect(config, service, args.includes("--no-connect"));
    say(`${green("✓")} Service ${service.label ?? ""} · ${service.status}`);
    sayRefusedSetup(view);
    printServiceEndpoint(config, service, tunneling);
    say(dim(`  logs: mend service logs ${service.label ?? service.id.slice(0, 8)}`));
    if (tunneling) await autoConnect(config, service);
    return;
  }
  const argv = args.slice(dashdash + 1);
  if (argv.length === 0) return fail(usage);
  const portFlag = head.indexOf("--port");
  const port = portFlag === -1 ? Number.NaN : Number(head[portFlag + 1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return fail(usage);
  const nameFlag = head.indexOf("--name");
  const name =
    nameFlag !== -1 && head[nameFlag + 1] !== undefined ? String(head[nameFlag + 1]) : null;
  const protocol = head.includes("--udp") ? ("udp" as const) : ("tcp" as const);
  const http = head.includes("--http");
  const https = head.includes("--https");
  if (http && https) return fail(usage);
  const browserScheme = https ? ("https" as const) : http ? ("http" as const) : null;
  if (protocol === "udp" && browserScheme !== null) return fail(usage);
  if (protocol === "udp" && wait !== null) {
    return fail("--wait needs a TCP port: UDP has no probe, so nothing could be waited for");
  }
  // A flag's value is never the session: an absent flag reads -1 and shadows nothing.
  const prefix = serviceRunPositionals(head)[0];
  const session = await withinServiceWait(resolveLiveSession(config, prefix, "service run"), wait);
  const body = { argv, port, name, protocol, browserScheme };
  if (wait !== null) {
    // The server names the Service as the command when --name is absent.
    return startServiceWaited(
      config,
      session,
      { name: name ?? argv[0] ?? "service", port },
      wait,
      `starting ${name ?? argv[0]} — waiting for :${port} to answer…`,
      (startId) =>
        request<ServiceViewDto>(config, "POST", `/sessions/${session.id}/services/run`, {
          ...body,
          startId,
        }),
    );
  }
  const service = await withSpinner(
    protocol === "udp"
      ? `starting ${name ?? argv[0]} (udp :${port})…`
      : `starting ${name ?? argv[0]} — waiting for :${port} to answer…`,
    mutateService(config, "POST", `/sessions/${session.id}/services/run`, body),
  );
  const tunneling = willAutoConnect(config, service, head.includes("--no-connect"));
  say(`${green("✓")} Service ${service.label ?? ""} · ${service.status}`);
  printServiceEndpoint(config, service, tunneling);
  say(dim(`  logs: mend service logs ${service.label ?? service.id.slice(0, 8)}`));
  if (tunneling) await autoConnect(config, service);
};

/** Read sequence-addressed PTY output without attaching an input-capable terminal. */
const serviceLogs = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const fromFlag = args.indexOf("--from");
  const from = fromFlag === -1 ? "0" : args[fromFlag + 1];
  const needle = firstPositional(args, ["--from"]);
  if (needle === undefined || from === undefined || !/^(0|[1-9]\d*)$/.test(from)) {
    return fail(usageOf("service logs"));
  }
  const everything = await fetchServiceViews(config, true);
  const matches = everything.filter(
    (view) =>
      view.service.name === needle ||
      view.service.id.startsWith(needle) ||
      view.attempts.some((attempt) => attempt.id.startsWith(needle)),
  );
  if (matches.length === 0) return fail(`no service matches "${needle}"`);
  const view =
    matches.find((candidate) => {
      const current =
        candidate.service.currentAttemptId === null
          ? null
          : candidate.attempts.find((attempt) => attempt.id === candidate.service.currentAttemptId);
      return current !== null && current !== undefined && current.exitedAt === null;
    }) ?? matches[0];
  if (view === undefined) return fail(`no service matches "${needle}"`);
  const currentAttempt =
    view.service.currentAttemptId === null
      ? null
      : (view.attempts.find((candidate) => candidate.id === view.service.currentAttemptId) ?? null);
  const attempt =
    view.attempts.find((candidate) => candidate.id.startsWith(needle)) ??
    currentAttempt ??
    view.attempts.findLast((candidate) => candidate.sealantSessionId !== null) ??
    null;
  if (attempt?.sealantSessionId === null || attempt === null) {
    return fail(
      `"${needle}" is an adopted port — no process of Mend's, no logs. mend service run supervises.`,
    );
  }
  const label = view.service.name;
  say(
    dim(
      attempt.exitedAt === null
        ? `following ${label} from sequence ${from} — Ctrl+C detaches, the Service keeps running`
        : `${label} · ${attempt.status} — recorded output from sequence ${from}`,
    ),
  );
  say("");

  // As it is written, and an ended attempt's record replayed, from one stream: no reads on a timer.
  const followed = await followProcessLogs(config, attempt.id, from).catch((error: unknown) =>
    fail(`output not delivered · ${error instanceof Error ? error.message : String(error)}`),
  );
  say("");
  if (followed.kind === "unavailable") return fail(`log not readable · ${followed.message}`);
  say(dim(`stream ended · next sequence ${followed.next}`));
};

const serviceRestart = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const needle = args.find((a) => !a.startsWith("--"));
  if (needle === undefined) return fail(usageOf("service restart"));
  const service = await findLiveService(config, needle);
  const view = await withSpinner(
    `restarting ${service.label ?? service.id.slice(0, 8)}…`,
    api<ServiceViewDto>(config, "POST", `/services/${service.id}/restart`),
  );
  const restarted = flattenService(view);
  say(`${green("✓")} restarted · ${restarted.status}`);
  printServiceEndpoint(config, restarted);
};

/**
 * Scaffold mend.toml from the project's own manifests. Static suggestion,
 * not detection: package.json scripts and compose port mappings become
 * recipe proposals the user confirms and commits. Nothing runs.
 */
const serviceInit = async (args: ReadonlyArray<string>) => {
  const root = gitTopLevel(process.cwd()) ?? process.cwd();
  const existing = selectMendToml(
    fs.existsSync(path.join(root, MEND_TOML)) ? true : null,
    fs.existsSync(path.join(root, LEGACY_MEND_TOML)) ? true : null,
  );
  const target = path.join(root, existing?.path ?? MEND_TOML);
  if (fs.existsSync(target)) {
    return fail(`${target} already exists — edit it directly (init never merges)`);
  }
  const rootFiles = fs.readdirSync(root);
  const readRoot = (name: string) => fs.readFileSync(path.join(root, name), "utf8");
  // Monorepo sweep: every workspace package, named after its folder.
  const workspacePackages = workspaceGlobs(
    rootFiles.includes("pnpm-workspace.yaml") ? readRoot("pnpm-workspace.yaml") : null,
    rootFiles.includes("package.json") ? readRoot("package.json") : null,
  ).flatMap((glob) => {
    const parent = glob.replace(/\/?\*+$/, "");
    const dirs = glob.endsWith("*")
      ? fs.existsSync(path.join(root, parent))
        ? fs.readdirSync(path.join(root, parent)).map((dir) => path.join(parent, dir))
        : []
      : [glob];
    return dirs.flatMap((dir) => {
      const manifest = path.join(root, dir, "package.json");
      return fs.existsSync(manifest)
        ? [{ dir: dir.split(path.sep).join("/"), packageJson: fs.readFileSync(manifest, "utf8") }]
        : [];
    });
  });
  const proposals = proposeForRepository({
    rootFiles,
    packageJson: rootFiles.includes("package.json") ? readRoot("package.json") : null,
    workspacePackages,
    composeFiles: rootFiles.filter(isComposeFile).map((name) => ({ name, text: readRoot(name) })),
  });
  if (proposals.length === 0) {
    return fail(
      "nothing to propose — no server-ish package.json script with a nameable port, no compose ports",
    );
  }
  const toml = renderMendToml(
    proposals,
    proposeSetup(rootFiles, rootFiles.includes("package.json") ? readRoot("package.json") : null),
  );
  say(dim(`proposed ${target}:`));
  say("");
  // The preview loses URL credentials a package script carries; the file written keeps the
  // scripts as they are, since it is the project's own configuration.
  process.stdout.write(redactCredentials(toml));
  say("");
  if (!args.includes("--yes")) {
    if (!process.stdin.isTTY) {
      return fail("non-interactive — pass --yes to write the file");
    }
    const readline = await import("node:readline/promises");
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question("write it? [y/N] ");
    rl.close();
    if (answer.trim().toLowerCase() !== "y") {
      say(dim("nothing written"));
      return;
    }
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, toml);
  say(`${green("✓")} wrote ${target} — commit it, then: mend service run ${proposals[0]?.name}`);
};

/**
 * The location-independent data plane for Services: bind each Service's port
 * on THIS machine's loopback and pump every accepted connection over one
 * authenticated WebSocket to the server, which dials the same workspace
 * forward the server-side listener uses. No ports are opened anywhere but
 * here, and every connection carries the caller's Mend auth. Blocks until
 * interrupted — the listeners keep the process alive.
 */
const tunnelServices = async (
  config: CliConfig,
  services: ReadonlyArray<ServiceDto>,
  portOverride: number | null,
): Promise<void> => {
  for (const service of services) {
    const port = portOverride ?? service.hostPort ?? service.workspacePort;
    // One ticket per local connection: a ticket opens one tunnel once.
    const label = service.label ?? service.id.slice(0, 8);
    const server = tunnelListener(() => tunnelUrlFor(config, service.id, service.sessionId), {
      onClosed: (code, reason) =>
        say(
          `${amber("●")} ${label} ${dim(`connection closed · ${code} ${reason || "no reason"}`)}`,
        ),
    });
    await listenLocal(server, port, false).catch((error: NodeJS.ErrnoException) =>
      fail(
        error.code === "EADDRINUSE"
          ? `127.0.0.1:${port} is already in use here — pick one with: mend service connect ${service.label} --port <n>`
          : error.message,
      ),
    );
    say(`${green("●")} ${label} → 127.0.0.1:${port} ${dim(`(tunnel to ${config.url})`)}`);
  }
  say(dim("  connections are authenticated as you · Ctrl-C stops"));
  // The listeners keep the process alive until the user stops it.
  await new Promise(() => {});
};

/**
 * A fresh single-use URL for one connection through the Service tunnel.
 * When `sessionId` is known and runs on this PC's paired `mend node`, resolves the loopback
 * `127.0.0.1:<port>/service` fast path first and falls back seamlessly to the Mend server.
 */
const tunnelUrlFor = async (
  config: CliConfig,
  serviceId: string,
  sessionId?: string,
): Promise<URL> => {
  if (sessionId !== undefined && config.token !== null) {
    const localTarget = await tryResolveLocalLoopbackTarget({
      serverUrl: config.url,
      authHeaders: { authorization: `Bearer ${config.token}` },
      sessionId,
      serviceId,
      kind: "service",
    });
    if (localTarget !== null) {
      return new URL(localTarget.wsUrl);
    }
  }
  return socketUrl(config, "service-tunnel", { service: serviceId });
};

/**
 * Attach tunnels: the session's live browser Services on this machine's loopback for as long as
 * this terminal is attached (service-tunnels.ts). Null on a local server — the bound authority
 * already answers here — or when the caller opted out with --no-tunnel.
 */
const attachTunnels = (config: CliConfig, optOut: boolean): AttachTunnels | null => {
  if (optOut || serverIsLocal(config)) return null;
  let attached = false;
  const tell = (line: string): void => {
    if (!attached) {
      say(line);
      return;
    }
    // The agent's TUI owns the screen: state it on the bottom row and put the cursor back,
    // so the TUI's own drawing stays where it left it. Its next repaint of that row wins.
    const rows = process.stdout.rows ?? 24;
    process.stdout.write(`\x1b7\x1b[${rows};1H\x1b[2K${redactCredentials(line)}\x1b8`);
  };
  const sessionByServiceId = new Map<string, string>();
  const tunnels = createServiceTunnels({
    listServices: async () => {
      const listed = await fetchServices(config);
      for (const svc of listed) sessionByServiceId.set(svc.id, svc.sessionId);
      return listed;
    },
    tunnelUrl: (serviceId) => tunnelUrlFor(config, serviceId, sessionByServiceId.get(serviceId)),
    events: serverEvents(config),
    onOpen: (tunnel) => tell(`${green("●")} ${tunnel.line} ${dim("· tunnel, closes on detach")}`),
    onClose: (tunnel, reason) => {
      if (reason === "stopped") tell(dim(`○ ${tunnel.service.label} stopped · tunnel closed`));
    },
    onError: (service, message) => tell(amber(`${service.label} not tunneled · ${message}`)),
  });
  return {
    start: async (sessionId) => {
      // A slow server must not hold the terminal: whatever is not open yet opens mid-attach.
      await Promise.race([
        tunnels.focus(sessionId),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
    },
    attached: <A>(work: () => Promise<A>): Promise<A> => {
      attached = isTerminal(process.stdout);
      return work().finally(() => {
        attached = false;
      });
    },
    close: () => tunnels.close(),
  };
};

interface AttachTunnels {
  /** Open the session's tunnels now, printing one line each. */
  readonly start: (sessionId: string) => Promise<void>;
  /** Run an attach; tunnels opening or closing meanwhile are stated on the bottom row. */
  readonly attached: <A>(work: () => Promise<A>) => Promise<A>;
  readonly close: () => void;
}

/**
 * `mend service connect [name…] [--port <n>]`: the standalone entry to the
 * tunnel. The server's own listener binds the SERVER's interfaces
 * (`MEND_SERVICE_HOSTS`) — exactly right when the server is this machine,
 * unreachable when it is a Pod or a VPS; this brings the port here instead.
 */
const serviceConnect = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const portFlag = args.indexOf("--port");
  const portOverride = portFlag === -1 ? null : Number(args[portFlag + 1]);
  if (portOverride !== null && !Number.isInteger(portOverride)) {
    return fail("--port takes a port number");
  }
  const names = args.filter(
    (a, i) => !a.startsWith("--") && (portFlag === -1 || i !== portFlag + 1),
  );
  const live = (await fetchServices(config)).filter((s) => s.protocol === "tcp");
  const picked =
    names.length === 0
      ? live
      : live.filter((s) => names.some((n) => s.label === n || s.id.startsWith(n)));
  if (picked.length === 0) {
    return fail(
      names.length === 0
        ? "no live TCP services — mend service run starts one"
        : `no live TCP service matches "${names.join('", "')}"`,
    );
  }
  if (portOverride !== null && picked.length !== 1) {
    return fail("--port applies to exactly one service — name it");
  }
  await tunnelServices(config, picked, portOverride);
};

const serviceCommand = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const [verb, ...rest] = args;
  switch (verb) {
    case "run":
      return serviceRun(config, rest);
    case "add":
      return serviceAdd(config, rest);
    case "init":
      return serviceInit(rest);
    case "connect":
      return serviceConnect(config, rest);
    case "list":
      return serviceList(config, rest);
    case undefined:
      return serviceList(config, []);
    case "logs":
      return serviceLogs(config, rest);
    case "restart":
      return serviceRestart(config, rest);
    case "stop":
      return serviceStop(config, rest);
    default:
      // Sugar: `mend service mysql` reads as `mend service run mysql` — a
      // bare word that isn't a verb is a recipe name. A miss still explains
      // itself (declared recipes are listed in the failure).
      return serviceRun(config, [verb, ...rest]);
  }
};

// ─── memory: the agents' memory per person per project (docs/adr/0009) ───────

interface AgentMemoryEntryDto {
  readonly path: string;
  readonly harness: string;
  readonly name: string;
  readonly bytes: number;
  readonly updatedAt: string;
  readonly updatedBySession: string | null;
}

const kilobytes = (bytes: number) =>
  bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;

const memoryImport = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const repoRoot = cwdFacts(process.cwd()).repoRoot;
  if (repoRoot === null) return fail("run mend memory import inside the repository's checkout");
  const claudeDir = claudeMemoryDirFor(repoRoot);
  const claude = claudeDir === null ? null : scanClaudeMemory(claudeDir);
  const codex = await scanCodexMemory(repoRoot);
  for (const note of [...(claude?.notes ?? []), ...codex.notes]) say(dim(`  ${note}`));
  const files = [...(claude?.files ?? []), ...codex.files];
  if (files.length === 0) {
    return fail(`neither claude nor codex keeps memory for ${repoRoot} on this machine`);
  }
  const project = await findProject(config, takeFlagValue(args, "--project"));
  if (claude !== null && claude.files.length > 0) {
    say(
      `claude memory · ${claude.dir} · ${claude.files.length} file${claude.files.length === 1 ? "" : "s"}`,
    );
  }
  if (codex.files.length > 0) {
    say(
      `codex memory · ${codex.home} · ${codex.summaries} conversation summar${codex.summaries === 1 ? "y" : "ies"} of this repository`,
    );
  }
  // The same plan either way: a dry run asks the server what the import would do, and writes
  // nothing. This checkout on this machine is named, so the next import from here merges against
  // what this one sent.
  const dryRun = args.includes("--dry-run");
  // A dry run writes nothing here either: no machine id is made for it.
  const source = importSourceFor(mendCliHome(), repoRoot, { create: !dryRun });
  const report = await withSpinner(
    dryRun ? "planning" : "importing",
    api<ImportReport>(
      config,
      "POST",
      `/projects/${project.id}/memory/import${dryRun ? "/plan" : ""}`,
      source === null ? { files } : { files, source },
    ),
  );
  say(
    `${dryRun ? "would import" : green("imported")} into ${project.name} · ${importReportCounts(report)}`,
  );
  for (const line of importReportLines(report)) say(dim(line));
  say(
    dim(
      dryRun
        ? "--dry-run: nothing written"
        : "every version replaced is kept · sessions in the project receive it from the next launch",
    ),
  );
};

/** `mend memory`: what the agents remember about a project, for you. */
const memoryCommand = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const [verb, ...rest] = args;
  if (verb === "import") return memoryImport(config, rest);
  const flags = verb === "show" || verb === "rm" ? rest : args;
  const project = await findProject(config, takeFlagValue(flags, "--project"));
  const base = `/projects/${project.id}/memory`;
  if (verb === "show" || verb === "rm") {
    const name = rest.find(
      (arg, index) => !arg.startsWith("--") && rest[index - 1] !== "--project",
    );
    if (name === undefined) return fail(usageOf(`memory ${verb}`));
    const query = `?path=${encodeURIComponent(agentMemoryPathOf(name))}`;
    if (verb === "rm") {
      const removed = await api<{ readonly removed: boolean }>(
        config,
        "DELETE",
        `${base}/file${query}`,
      );
      return say(
        removed.removed ? `removed ${name} · kept as a version` : `${name}: not in memory`,
      );
    }
    const file = await api<{ readonly encoding: string; readonly contents: string }>(
      config,
      "GET",
      `${base}/file${query}`,
    );
    process.stdout.write(
      file.encoding === "utf8" ? file.contents : Buffer.from(file.contents, "base64"),
    );
    return;
  }
  const view = await api<{ readonly files: ReadonlyArray<AgentMemoryEntryDto> }>(
    config,
    "GET",
    base,
  );
  if (view.files.length === 0) {
    say(
      `${project.name}: no agent memory yet ${dim("· mend memory import brings this machine's")}`,
    );
    return;
  }
  const width = Math.max(...view.files.map((file) => file.name.length));
  for (const file of view.files) {
    say(
      `${file.harness.padEnd(7)} ${file.name.padEnd(width)}  ${kilobytes(file.bytes).padStart(8)}  ${dim(
        `${file.updatedAt.slice(0, 16).replace("T", " ")} · ${
          file.updatedBySession === null
            ? "imported"
            : `session ${file.updatedBySession.slice(0, 8)}`
        }`,
      )}`,
    );
  }
};

// ─── secrets: the person's secret files (docs/adr/0010) ───────────────────────

/** `mend secrets`: the files written into every workspace a session of yours launches in. */
const secretsCommand = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const [verb, ...rest] = args;
  if (verb === "add" || verb === "rm") {
    const given = rest.find((arg, index) => !arg.startsWith("--") && rest[index - 1] !== "--from");
    if (given === undefined) return fail(usageOf(`secrets ${verb}`));
    const resolved = secretFilePathOf(given, os.homedir());
    if (resolved.issue !== null) return fail(resolved.issue);
    if (verb === "rm") {
      const removed = await api<{ readonly removed: boolean }>(
        config,
        "DELETE",
        `/me/secret-files?path=${encodeURIComponent(resolved.path)}`,
      );
      return say(
        removed.removed
          ? `removed ~/${resolved.path} ${dim("· sessions launched from now on do not receive it")}`
          : `~/${resolved.path}: not kept`,
      );
    }
    const from = takeFlagValue(rest, "--from");
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(from ?? 0);
    } catch (error) {
      return fail(
        from === null
          ? `nothing on stdin: pass --from <file> or pipe the content in`
          : `${from}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (bytes.byteLength === 0)
      return fail(from === null ? "nothing on stdin" : `${from} is empty`);
    const saved = await api<{
      readonly file: SecretFileDto;
      readonly action: "created" | "replaced";
    }>(config, "PUT", "/me/secret-files", secretFileUploadOf(resolved.path, bytes));
    say(
      `${green(saved.action)} ~/${saved.file.path} · ${saved.file.bytes} B ${dim(
        "· sessions launched from now on receive it",
      )}`,
    );
    return;
  }
  if (verb !== undefined && verb !== "list") return fail(usageOf("secrets"));
  const view = await api<{ readonly files: ReadonlyArray<SecretFileDto> }>(
    config,
    "GET",
    "/me/secret-files",
  );
  if (view.files.length === 0) {
    say(`no secret files ${dim("· mend secrets add <path> --from <file> keeps one")}`);
    return;
  }
  for (const line of secretFileLines(view.files)) say(line);
};

// ─── connect / accounts: the user's own provider credentials ────────────────

type ConnectedAccountProvider = "claude" | "codex" | "github" | "antigravity" | "pi" | "opencode";

interface ConnectedAccountWire {
  readonly id: string;
  readonly provider: ConnectedAccountProvider;
  readonly name: string;
  readonly kind: string;
  readonly status: "active" | "invalid" | "archived";
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly connectedAt: string;
  readonly lastUsedAt: string | null;
  readonly isDefault?: boolean | undefined;
  readonly login?: LoginClass | undefined;
}

interface ConnectedAccountDto extends ConnectedAccountWire {
  readonly isDefault: boolean;
}

interface SealantIdentityDto {
  readonly sealantUserId: string;
  readonly accounts: ReadonlyArray<ConnectedAccountDto>;
}

interface SealantIdentityWire {
  readonly sealantUserId: string;
  readonly accounts: ReadonlyArray<ConnectedAccountWire>;
}

const sealantIdentityOf = (wire: SealantIdentityWire): SealantIdentityDto => ({
  sealantUserId: wire.sealantUserId,
  accounts: wire.accounts.map((account) => ({ ...account, isDefault: isChosenDefault(account) })),
});

const isProvider = (value: string | undefined): value is ConnectedAccountProvider =>
  value === "claude" ||
  value === "codex" ||
  value === "github" ||
  value === "antigravity" ||
  value === "pi" ||
  value === "opencode";

const readIfExists = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);

/** The credential as THIS machine holds it — the same files the agent CLIs wrote at login. */
const localCredential = (provider: ConnectedAccountProvider): string | null => {
  const home = os.homedir();
  switch (provider) {
    case "codex":
      return readIfExists(
        path.join(process.env["CODEX_HOME"] ?? path.join(home, ".codex"), "auth.json"),
      );
    case "claude":
      return readIfExists(
        path.join(
          process.env["CLAUDE_CONFIG_DIR"] ?? path.join(home, ".claude"),
          ".credentials.json",
        ),
      );
    case "antigravity":
      return readIfExists(antigravityTokenPath(home));
    case "pi":
      return readIfExists(personalPiAuthPath());
    case "opencode":
      return readIfExists(personalOpencodeAuthPath());
    case "github": {
      // Unbounded on purpose: `mend connect github` may be waiting on a person typing their
      // keyring password at its unlock prompt.
      const result = spawnSync("gh", ["auth", "token"], { encoding: "utf8" });
      const token = result.status === 0 ? result.stdout.trim() : "";
      return token === "" ? null : token;
    }
  }
};

/** What doctor reads: the same credentials, with `gh` bounded so a locked keyring cannot hang it. */
const doctorLocalCredential = (provider: ConnectedAccountProvider): LocalCredentialReading =>
  provider === "github" ? readGithubCliToken() : localCredential(provider);

const isKeyAccount = (account: ConnectedAccountWire): boolean => account.login?.kind === "api-key";

/**
 * What a line says about one login. With `classes` (a provider holding a key) it names the login's
 * class in ADR 0018's words; a person with only subscriptions sees the line they always have.
 */
const accountFacts = (account: ConnectedAccountWire, classes = isKeyAccount(account)): string => {
  const meta = account.metadata;
  const pick = (key: string) => (typeof meta[key] === "string" ? meta[key] : null);
  const identity = pick("login") ?? pick("email") ?? pick("accountEmail") ?? pick("accountId");
  const key = isKeyAccount(account);
  const suffix = key ? null : pick("tokenSuffix");
  const facts = [
    account.status === "active"
      ? "connected"
      : account.status === "invalid"
        ? key && (account.provider === "claude" || account.provider === "codex")
          ? `reconnect needed · ${keyRefusedWords(account.provider)}`
          : "reconnect needed · the provider refused the login"
        : account.status,
    classes && account.login !== undefined
      ? loginWords(account.provider, account.login, "added-it")
      : null,
    identity,
    suffix === null ? null : `…${suffix}`,
    `since ${account.connectedAt.slice(0, 10)}`,
  ].filter((fact): fact is string => fact !== null);
  return facts.join(" · ");
};

const accountLine = (account: ConnectedAccountWire): string =>
  `${account.provider.padEnd(8)} ${accountFacts(account)}`;

/**
 * `mend accounts`: the signed-in user's own connected accounts on the platform — each person's
 * subscriptions and keys, under their own Sealant user (docs/SEALANT-IDENTITY.md). A provider
 * holding a key lists every login it holds, the default first.
 */
const accountsLines = async (config: CliConfig): Promise<ReadonlyArray<string>> => {
  const identity = sealantIdentityOf(
    await request<SealantIdentityWire>(config, "GET", "/me/sealant"),
  );
  const providers: ReadonlyArray<ConnectedAccountProvider> = [
    "claude",
    "codex",
    "antigravity",
    "opencode",
    "pi",
    "github",
  ];
  return [
    `platform user ${identity.sealantUserId}`,
    ...providers.flatMap((provider) => {
      const choice = loginChoiceOf(identity.accounts, provider);
      switch (choice._tag) {
        case "chosen": {
          const others = identity.accounts.filter(
            (account) =>
              account.provider === provider &&
              account.status !== "archived" &&
              account.id !== choice.account.id,
          );
          const classes = [choice.account, ...others].some(isKeyAccount);
          if (!classes) return [`  ${accountLine(choice.account)}`];
          return [
            `  ${provider.padEnd(8)} ${accountFacts(choice.account, classes)} · default`,
            ...others.map((account) => `  ${"".padEnd(8)} ${accountFacts(account, classes)}`),
          ];
        }
        case "unchosen": {
          const summary = unchosenLoginSummary(provider, choice.accounts.length);
          return [
            `  ${provider.padEnd(8)} ${summary.words} · ${summary.count} connected → ${summary.firstCommand}`,
            ...choice.accounts.map((account) => `    ${account.name} · ${accountFacts(account)}`),
          ];
        }
        case "none":
          return [`  ${provider.padEnd(8)} not connected`];
      }
    }),
  ];
};

const accountsCommand = async (config: CliConfig) => {
  let lines: ReadonlyArray<string>;
  try {
    lines = await accountsLines(config);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  for (const line of lines) process.stdout.write(`${redactCredentials(line)}\n`);
};

/** The Claude grant Mend keeps for itself on this machine, for `mend doctor`. */
const claudeGrantSecret = (): string | null => {
  const read = readGrant(claudeGrantDir(mendCliHome()));
  return read.kind === "missing" ? null : read.secret;
};

/**
 * `mend doctor --bundle`: the collectors, wired to this process's server, credentials and
 * environment. Every read the bundle makes is one an existing command already makes.
 */
const doctorBundle = (config: CliConfig, args: ReadonlyArray<string>) =>
  doctorBundleCommand(args, {
    defaultDir: path.join(mendCliHome(), "bundles"),
    now: () => new Date(),
    say,
    warn: (line) => process.stderr.write(`${redactCredentials(line)}\n`),
    collectors: (tail) =>
      bundleCollectors({
        cliVersion: cliVersion(),
        serverUrl: config.url,
        configuredUrl: config.configuredUrl,
        deviceId: config.deviceId,
        tokenSaved: config.token !== null,
        env: process.env,
        stdinTty: isTerminal(process.stdin),
        stdoutTty: isTerminal(process.stdout),
        get: (route) => request(config, "GET", route),
        doctor: async () => {
          const checks = await runChecks(config, {
            localCredential: doctorLocalCredential,
            claudeGrant: claudeGrantSecret,
            onPath,
          });
          return `${checks.map((check) => formatCheck(check)).join("\n")}\n`;
        },
        accounts: async () => `${(await accountsLines(config)).join("\n")}\n`,
        run: (command, commandArgs, timeoutMs) =>
          runServerProcess(command, commandArgs, process.env, { timeoutMs }),
        readServer: () => readServerInstallationFacts(nodeServerRuntime().configDir),
        pathOf,
        tail,
      }),
  });

/** A moment as a person reads it beside a credential, or `unknown` when nothing said. */
const minuteOrUnknown = (at: Date | null): string =>
  at === null ? "unknown" : at.toISOString().slice(0, 16);

/** Why `mend connect claude` has no token, and what to do instead. */
const SETUP_TOKEN_FAILURES: Record<SetupTokenFailure, string> = {
  "not-started":
    "claude: could not run claude setup-token — install Claude Code, set MEND_CLAUDE_BIN, " +
    "or pipe a token: claude setup-token | mend connect claude --from-stdin",
  "no-token":
    "claude: claude setup-token finished without printing a token — " +
    "run it yourself and pipe it: claude setup-token | mend connect claude --from-stdin",
  "needs-terminal": "claude: the sign-in did not complete",
  exited: "claude: the sign-in did not complete",
  interrupted: "claude: the sign-in did not complete",
  timeout: "claude: the sign-in did not complete",
};

/**
 * A Claude token of Mend's own, from `claude setup-token` (claude-setup-token.ts): it lasts a year
 * and never refreshes, so nothing races the person's own Claude login, which stays as it is.
 * Claude runs against a throwaway `CLAUDE_CONFIG_DIR`, deleted afterwards, and its output goes to
 * Mend, which shows the sign-in URL and keeps the token off the screen.
 */
const claudeSetupToken = async (): Promise<string> => {
  const cli = claudeCli();
  const home = mendCliHome();
  const dir = throwawayLoginDir(home, "claude-login-");
  say("  Mend needs a Claude token of its own: claude setup-token makes one that lasts a year");
  say(dim("  your own Claude login stays as it is"));
  let shown = false;
  let outcome: SetupTokenOutcome;
  try {
    outcome = await runSetupToken({
      bin: cli.bin,
      env: { ...providerLaunchEnv(cli.env), CLAUDE_CONFIG_DIR: dir },
      terminal: isTerminal(process.stdin),
      platform: process.platform,
      timeoutMs: null,
      onProgress: (text) => {
        if (shown) return;
        const url = providerAuthorizeUrl("claude", text);
        if (url === null) return;
        shown = true;
        // Claude holds the terminal in raw mode now: start each line at its first column.
        say(`\r  sign in to Claude in your browser: ${url}`);
        say(
          `\r${dim("  if the page shows a code, paste it here and press Enter · it stays hidden")}`,
        );
      },
    });
  } finally {
    // Before any `fail`, which exits the process.
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (outcome.kind === "failed") return fail(SETUP_TOKEN_FAILURES[outcome.reason]);
  // The grant an older CLI kept: never sent again, so nothing of it stays.
  const kept = claudeGrantDir(home);
  if (fs.existsSync(kept)) {
    forgetGrant(kept);
    say(dim(`  removed the login an older mend kept in ${kept}`));
  }
  return outcome.token;
};

/**
 * `mend connect claude|codex|github [--from-stdin] [--remove]`: send THIS machine's credential
 * for the provider to the platform under your own user. The file the provider's CLI wrote at
 * login is read (codex: ~/.codex/auth.json; claude: ~/.claude/.credentials.json; github:
 * `gh auth token`); `--from-stdin` takes a pasted token or file instead. A Claude credential is
 * narrowed to its `claudeAiOauth` grant first, so the MCP refresh tokens in the same file stay
 * here (ADR 0005). Mend forwards it once and stores nothing.
 */
interface PiProfileDto {
  readonly fileCount: number;
  readonly bytes: number;
  readonly revision: number;
  readonly updatedAt: string;
}

/**
 * `mend connect pi --profile`: this machine's pi setup, as the profile every pi session of yours
 * receives (pi-profile.ts). Not a login: that is `mend connect pi` without `--profile`.
 */
const connectPi = async (config: CliConfig, flags: ReadonlyArray<string>) => {
  if (flags.includes("--remove")) {
    const removed = await api<{ readonly removed: boolean }>(config, "DELETE", "/me/pi-profile");
    process.stdout.write(removed.removed ? "pi: profile removed\n" : "pi: no profile saved\n");
    return;
  }
  const scan = scanPiProfile(takeFlagValue(flags, "--dir") ?? piAgentDir());
  if ("error" in scan) return fail(scan.error);
  for (const line of piProfileLines(scan)) say(line);
  const issue = validatePiProfile(scan.files);
  if (issue !== null) return fail(`pi: ${issue}`);
  if (flags.includes("--dry-run")) {
    say(dim("  --dry-run: nothing sent"));
    return;
  }
  const saved = await withSpinner(
    "saving the pi profile",
    api<{ readonly profile: PiProfileDto; readonly changed: boolean }>(
      config,
      "PUT",
      "/me/pi-profile",
      { files: scan.files },
    ),
  );
  process.stdout.write(
    `pi       profile ${saved.changed ? "saved" : "unchanged"} · revision ${saved.profile.revision} · new pi sessions receive it\n`,
  );
};

const removableAccount = (
  provider: ConnectedAccountProvider,
  accounts: ReadonlyArray<ConnectedAccountDto>,
  name: string | null,
): ConnectedAccountDto => {
  if (name !== null) {
    const named = accounts.find(
      (account) =>
        account.provider === provider && account.name === name && account.status !== "archived",
    );
    return named ?? fail(`${provider}: no account named ${name} · nothing removed`);
  }
  const choice: LoginChoice<ConnectedAccountDto> = loginChoiceOf(accounts, provider);
  switch (choice._tag) {
    case "chosen":
      return choice.account;
    case "none":
      return fail(`${provider}: nothing connected`);
    case "unchosen": {
      const [only, ...others] = choice.accounts;
      if (others.length === 0) return only;
      const summary = unchosenLoginSummary(provider, choice.accounts.length);
      return fail(
        [
          `${provider}: ${summary.words}, so which one to remove is not known · nothing removed → ${summary.firstCommand}`,
          ...choice.accounts.map((account) => `  ${account.name} · ${accountFacts(account)}`),
        ].join("\n"),
      );
    }
  }
};

const connectCommand = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const [providerArg, ...flags] = args;
  if (providerArg === "executor")
    return connectExecutor(flags, {
      request: (method, route, body) => api<unknown>(config, method, route, body),
      say: (text) => process.stdout.write(text + "\n"),
      open: openExecutorConsent,
    });
  if (providerArg === "pi" && isPiProfileCall(flags)) return connectPi(config, flags);
  if (!isProvider(providerArg)) {
    return fail(usageOf("connect"));
  }
  const provider = providerArg;
  if (
    !process.stdin.isTTY &&
    (provider === "claude" ||
      provider === "codex" ||
      provider === "pi" ||
      provider === "opencode") &&
    !flags.some(
      (flag) =>
        flag === "--from-stdin" ||
        flag === "--use-my-login" ||
        flag === "--remove" ||
        flag === "--api-key",
    )
  ) {
    process.stderr.write(
      `mend: needs_input: pass --from-stdin or --use-my-login to mend connect ${provider}, or run it in a terminal for a browser login.\n`,
    );
    process.exitCode = 2;
    return;
  }
  const apiKey = flags.includes("--api-key");
  if (apiKey && provider === "github") {
    return fail(
      "github: takes a token, not an API key → gh auth token | mend connect github --from-stdin",
    );
  }
  const endpoint = endpointOption(flags);
  if (endpoint.kind === "refused") return fail(`${provider}: ${endpoint.reason}`);
  const removeAt = flags.indexOf("--remove");
  if (removeAt !== -1) {
    const named = flags[removeAt + 1];
    const identity = sealantIdentityOf(
      await api<SealantIdentityWire>(config, "GET", "/me/sealant"),
    );
    const account = apiKey
      ? (identity.accounts.find(
          (candidate) =>
            candidate.provider === provider &&
            candidate.status !== "archived" &&
            isKeyAccount(candidate),
        ) ?? fail(`${provider}: no API key connected · nothing removed`))
      : removableAccount(
          provider,
          identity.accounts,
          named === undefined || named.startsWith("--") ? null : named,
        );
    await api<ConnectedAccountWire>(config, "DELETE", `/me/sealant/accounts/${account.id}`);
    process.stdout.write(
      isKeyAccount(account) && (provider === "claude" || provider === "codex")
        ? `${provider}: disconnected · ${keyDisconnectWords(provider)}\n`
        : `${provider}: disconnected\n`,
    );
    return;
  }
  let secret: string | null;
  if (apiKey && provider === "antigravity") {
    return fail("antigravity: Antigravity takes a Google login, not an API key");
  }
  if (apiKey && (provider === "pi" || provider === "opencode")) {
    return fail(
      `${provider}: takes a ChatGPT login, not an API key · an API key goes in ${provider} itself, inside the session`,
    );
  }
  if (apiKey && process.stdin.isTTY) {
    return fail(
      `${provider}: --api-key reads the key from stdin, so it never shows on screen → pipe it in from a password manager or the clipboard`,
    );
  }
  if (flags.includes("--from-stdin") || apiKey) {
    const pasted = fs.readFileSync(0, "utf8").trim();
    if (pasted === "") return fail("nothing on stdin");
    // `claude setup-token | mend connect claude --from-stdin` sends the token alone.
    secret = provider === "claude" && !apiKey ? claudeSecretOf(pasted) : pasted;
  } else if (provider === "codex" && !flags.includes("--use-my-login")) {
    // A login of Mend's own, sent and not kept: the server is its only refresher
    // (docs/adr/0008-one-refresher-for-provider-logins.md).
    const grant = codexGrant({
      cli: codexCli(),
      personalAuthJson: readIfExists(path.join(personalCodexHome(), "auth.json")),
      say,
      parent: mendCliHome(),
    });
    if (grant.kind === "failed") return fail(grant.reason);
    secret = grant.secret;
  } else if (provider === "claude" && !flags.includes("--use-my-login")) {
    // A setup token of Mend's own: it never refreshes, so it never races this machine's Claude.
    secret = await claudeSetupToken();
  } else if (provider === "antigravity" && !flags.includes("--use-my-login")) {
    const grant = antigravityGrant({
      cli: antigravityCli(),
      personalTokenJson: readIfExists(antigravityTokenPath()),
      say,
      parent: mendCliHome(),
    });
    if (grant.kind === "failed") return fail(grant.reason);
    secret = grant.secret;
  } else if ((provider === "pi" || provider === "opencode") && !flags.includes("--use-my-login")) {
    // A ChatGPT login of the tool's own, sent and not kept: sealant is its only refresher.
    const grant = await agentAuthGrant({
      cli: provider === "pi" ? piCli() : opencodeCli(),
      personalAuthJson: localCredential(provider),
      say,
      parent: mendCliHome(),
    });
    if (grant.kind === "failed") return fail(agentAuthFailureWords(provider, grant.reason));
    secret = grant.secret;
  } else {
    secret = localCredential(provider);
    if (secret === null) {
      const where =
        provider === "github"
          ? "`gh auth login` first, or pipe a token: gh auth token | mend connect github --from-stdin"
          : provider === "codex"
            ? "`codex login` first, or: mend connect codex --from-stdin < auth.json"
            : provider === "antigravity"
              ? "`agy` first, or: mend connect antigravity --from-stdin < ~/.gemini/antigravity-cli/antigravity-oauth-token"
              : provider === "pi"
                ? "`pi auth login openai-codex` first, or: mend connect pi --from-stdin < ~/.pi/agent/auth.json"
                : provider === "opencode"
                  ? "`opencode auth login` first, or: mend connect opencode --from-stdin < ~/.local/share/opencode/auth.json"
                  : "`claude auth login` first, or: mend connect claude --from-stdin";
      return fail(`${provider}: no credential on this machine — ${where}`);
    }
    if (provider !== "github") {
      say(
        dim(
          "  --use-my-login: Mend and this machine will share one login, and whichever refreshes second is signed out",
        ),
      );
    }
  }
  // Only the Claude grant travels; the MCP refresh tokens beside it stay on this machine
  // (docs/adr/0005-claude-credentials-and-a-grant-of-mends-own.md). Of pi's and opencode's
  // auth.json, only the ChatGPT entry travels; the person's other logins there stay here.
  const narrowed = narrowCredential(provider, secret);
  if (
    (provider === "pi" || provider === "opencode") &&
    agentAuthRefreshToken(provider, secret) === null
  )
    return fail(
      `${provider}: no ChatGPT login in auth.json (no ${AGENT_AUTH_KEYS[provider]} entry with a refresh token)`,
    );
  if (narrowed.kind === "narrowed" && narrowed.dropped.length > 0) {
    say(dim(`  keeping ${narrowed.dropped.join(", ")} on this machine`));
  }
  const account = await withSpinner(
    `connecting ${provider}`,
    api<ConnectedAccountWire>(config, "POST", "/me/sealant/accounts", {
      provider,
      secret: narrowed.secret,
      ...(apiKey ? { login: "api-key" } : {}),
      ...(endpoint.kind === "url" ? { endpoint: endpoint.url } : {}),
      ...(flags.includes("--default") ? { makeDefault: true } : {}),
    }),
  );
  process.stdout.write(`${redactCredentials(accountLine(account))}\n`);
  if (apiKey && (provider === "claude" || provider === "codex"))
    say(dim(`  ${keySpendWords(provider)}`));
  if (provider === "pi")
    say(dim("  your pi setup is separate: mend connect pi --profile sends it"));
  if (provider === "claude" && !apiKey && narrowed.secret.startsWith(SETUP_TOKEN_PREFIX))
    say(dim("  a setup token: it lasts a year, then run mend connect claude again"));
  const facts = claudeGrantFacts(narrowed.secret);
  if (facts !== null) {
    say(
      dim(
        `  access expires ${minuteOrUnknown(facts.accessExpiresAt)} · grant expires ${minuteOrUnknown(facts.refreshExpiresAt)}`,
      ),
    );
  }
};

// ─── login: authorize this terminal through the browser (login.ts) ──────────

// Only these three fields persist; `configuredUrl` is derived on every load.
const saveCliConfig = (next: {
  readonly url: string;
  readonly token: string | null;
  readonly deviceId: string | null;
}) => {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    CONFIG_PATH,
    `${JSON.stringify({ url: next.url, token: next.token, deviceId: next.deviceId }, null, 2)}\n`,
    { mode: 0o600 },
  );
  fs.chmodSync(CONFIG_PATH, 0o600);
};

/** `mend login [--url <server>]` — the browser authorize walk; login.ts owns the flow. */
const login = async (config: CliConfig, args: ReadonlyArray<string>) => {
  await (args.includes("--json") ? loginJson : loginCommand)(args, {
    configuredUrl: config.configuredUrl,
    defaultUrl: config.url,
    save: (next) => {
      saveCliConfig({ url: next.url, token: next.token, deviceId: next.deviceId });
      if (!args.includes("--json")) say(dim(`  token saved to ${CONFIG_PATH} (0600)`));
    },
  });
};

/**
 * Signing out revokes the device server-side when it can — merely forgetting
 * a live token would leave it valid until someone found it in Settings →
 * Devices. A server that cannot be reached still loses the local copy.
 */
const logout = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const json = args.includes("--json");
  if (json) {
    if (args.some((arg) => arg !== "--json"))
      return finishAgentResult(
        needsInput("Unexpected logout argument.", "Run mend logout --json."),
      );
    let revoked = false;
    let failure: CommandResult<unknown> | null = null;
    if (config.token !== null && config.deviceId !== null) {
      try {
        await request(config, "DELETE", `/me/devices/${encodeURIComponent(config.deviceId)}`);
        revoked = true;
      } catch (error) {
        failure = requestFailure(error);
      }
    }
    saveCliConfig({ ...config, token: null, deviceId: null });
    const data = {
      signedOut: true,
      revocation: revoked ? "revoked" : config.token === null ? "not_needed" : "unconfirmed",
    };
    if (failure !== null && failure.status !== "done")
      return finishAgentResult({
        status: "failed",
        data,
        error: {
          ...failure.error,
          fix: "The local sign-in was removed. End this device under Settings > Devices on the server to confirm revocation.",
        },
      });
    return finishAgentResult({ status: "done", data });
  }
  if (!fs.existsSync(CONFIG_PATH) && config.token === null) {
    say(dim("nothing saved — already signed out"));
    return;
  }
  if (config.token !== null && config.deviceId !== null) {
    try {
      await request(config, "DELETE", `/me/devices/${config.deviceId}`);
      say(`${green("✓")} device revoked on ${config.url}`);
    } catch {
      say(dim("  could not revoke on the server — end it under Settings → Devices"));
    }
  }
  saveCliConfig({ ...config, token: null, deviceId: null });
  say(`${green("✓")} signed out · ${dim(`token removed from ${CONFIG_PATH}`)}`);
};

// ─── uninstall: the one command that deletes ────────────────────────────────

const UNINSTALL_CHOICES: ReadonlyArray<{ readonly scope: UninstallScope; readonly text: string }> =
  [
    { scope: "all", text: "everything · the server on this machine and this machine's Mend files" },
    { scope: "server", text: "the server only · containers, volumes, configuration, backups" },
    {
      scope: "home",
      text: "this machine's files only · sign-in, workspace ssh key, ~/.ssh/config block",
    },
  ];

/**
 * One line from the terminal, as the terminal's own line discipline delivers it: typed, pasted or
 * sent as one chunk, edited with backspace, ended by Enter. Null when the input ends first.
 */
const readTerminalLine = async (prompt: string): Promise<string | null> => {
  const readline = await import("node:readline");
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  process.stdout.write(prompt);
  try {
    return await new Promise<string | null>((resolve) => {
      rl.once("line", (line) => resolve(line));
      rl.once("close", () => resolve(null));
    });
  } finally {
    rl.close();
  }
};

/** One question on a terminal; a script must say what it wants with a flag. */
const askUninstallScope = async (): Promise<UninstallScope> => {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return fail(`${UNINSTALL_USAGE} · no terminal to ask on`);
  }
  say("what should go?");
  UNINSTALL_CHOICES.forEach((choice, index) => say(`  ${index + 1}. ${choice.text}`));
  const answer = ((await readTerminalLine("  1, 2 or 3: ")) ?? "").trim();
  const chosen = UNINSTALL_CHOICES[Number(answer) - 1];
  if (chosen === undefined) return fail(`${JSON.stringify(answer)} is not one of the choices`);
  return chosen.scope;
};

/**
 * The typed word stands in for a second look: data goes, so "y" is not enough. Anything else
 * removes nothing and exits 1, naming what was read, so a stray key is never a silent success.
 */
const confirmUninstall = async (word: string): Promise<void> => {
  if (!process.stdin.isTTY) return fail("non-interactive — pass --yes to remove");
  const answer = await readTerminalLine(
    word === "y" ? "remove? [y/N] " : `type ${word} to remove: `,
  );
  if (answer === null) return fail("input ended · nothing removed");
  if (answer.trim().toLowerCase() === word) return;
  return fail(
    answer.trim() === ""
      ? "nothing typed · nothing removed"
      : `read ${JSON.stringify(answer)}, not ${word} · nothing removed`,
  );
};

const uninstallCommand = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const parsed = parseUninstallArgs(args);
  if ("error" in parsed) return fail(parsed.error);
  const scope = parsed.scope ?? (await askUninstallScope());
  const server = nodeServerRuntime();
  const runtime = {
    server,
    cliHome: mendCliHome(),
    sshConfigFile: path.join(os.homedir(), ".ssh", "config"),
    signedIn:
      config.token === null || !fs.existsSync(CONFIG_PATH)
        ? null
        : { url: config.url, deviceId: config.deviceId },
    revokeDevice: async (): Promise<string | null> => {
      if (config.deviceId === null) return "no device id saved";
      try {
        await request(config, "DELETE", `/me/devices/${config.deviceId}`);
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
    removeWorkspaceSshKey: () =>
      removeThisMachineKey(
        (method, route, body) => request(config, method, route, body),
        mendCliHome(),
        config.url,
      ),
    forgetSignIn: () => saveCliConfig({ ...config, token: null, deviceId: null }),
  };
  // A busy server lock (another server command, or a stale lock) is a refusal in the store's words:
  // what holds it and how to clear it, never a stack trace (RC 0.36.0-next.754, D-F2).
  const plan = await describeUninstall(runtime, scope).catch((error: unknown) =>
    error instanceof ServerStoreError ? error : Promise.reject(error),
  );
  if (plan instanceof ServerStoreError) return fail(plan.message);
  say(dim(`mend uninstall · ${scope === "all" ? "everything" : scope}`));
  for (const line of planLines(plan, server.configDir)) say(`  ${line}`);
  if (planIsEmpty(plan)) {
    say(dim("nothing to remove"));
    return;
  }
  // What the plan needs must answer before anything is touched, and before anyone is asked.
  const refusal = planRefusal(plan);
  if (refusal !== null) return fail(refusal);
  if (planDeletesData(plan)) {
    say(
      plan.server !== null && plan.server !== "none" && "kind" in plan.server
        ? "the volumes listed are deleted with whatever they hold"
        : "repositories, worktrees, the database and its backups are deleted with the server, and every sign-in to it stops working",
    );
  }
  if (!parsed.yes) await confirmUninstall(planDeletesData(plan) ? "delete" : "y");
  // Docker's build cache is the daemon's, not only Mend's: its own question, never under --yes.
  const extras =
    plan.server !== null && plan.server !== "none" && !("kind" in plan.server)
      ? plan.server.extras
      : undefined;
  const clearCache =
    extras?.buildCache != null &&
    !parsed.yes &&
    /^y/i.test(
      (await readTerminalLine(
        `also clear Docker's build cache (${extras.buildCache}, shared by every build on this daemon)? [y/N] `,
      )) ?? "",
    );
  const outcome = await executeUninstall(runtime, plan);
  const remaining = [...outcome.remaining];
  const leftovers = [...outcome.leftovers];
  const notReached = [...(outcome.notReached ?? [])];
  if (
    extras?.buildCache != null &&
    plan.server !== null &&
    plan.server !== "none" &&
    !("kind" in plan.server)
  ) {
    const cache = await settleBuildCache(
      runtime,
      plan.server.dockerContext,
      extras.buildCache,
      clearCache,
      outcome,
    );
    if (cache.kind === "removed") say(cache.line);
    else {
      (cache.kind === "kept" ? leftovers : notReached).push(cache.line);
      remaining.push(`Docker's build cache (${extras.buildCache})`);
    }
  }
  if (scope === "all") remaining.push("the mend CLI itself (npm uninstall -g @sealant/mend)");
  for (const line of leftovers) say(dim(`  kept · ${line}`));
  for (const line of notReached) say(dim(`  not reached · ${line}`));
  if (outcome.failures.length > 0) {
    return fail(outcome.failures.join("\n"));
  }
  const removed =
    scope === "all"
      ? "Mend's server and this machine's Mend files are removed"
      : scope === "server"
        ? "the server is removed from this machine"
        : "this machine no longer holds Mend's sign-in or ssh files";
  say(
    `${green("✓")} ${removed}${remaining.length === 0 ? "" : ` · still here: ${remaining.join(", ")}`}`,
  );
};

// ─── keys: the machine's Mend deploy key (docs/GIT-ACCESS.md) ───────────────

/** Print the public key with the one instruction that makes it useful. */
const printGitKey = (key: GitKeyDto) => {
  if (key.publicKey === null) return;
  say(key.publicKey);
  if (key.fingerprint !== null) say(dim(`  ${key.fingerprint}`));
  say(dim("  add this to your git account's SSH keys (GitHub: settings → SSH keys) so"));
  say(dim("  every repository you can reach works; for one repository only, add it"));
  say(dim("  as that repository's deploy key instead (grant write if sessions push)"));
};

const keysShow = async (config: CliConfig) => {
  const key = await api<GitKeyDto>(config, "GET", "/keys/git");
  if (!key.exists) {
    say(
      `no Mend key yet ${dim("— mend keys init generates one (ed25519, stays on the server host)")}`,
    );
    return;
  }
  printGitKey(key);
};

const keysInit = async (config: CliConfig) => {
  const key = await api<GitKeyDto>(config, "POST", "/keys/git");
  say(`${green("✓")} Mend key ready ${dim("(private half stays on the server host)")}`);
  printGitKey(key);
};

const keysShare = async (config: CliConfig) => {
  const agentSock = process.env["SSH_AUTH_SOCK"];
  if (agentSock === undefined || agentSock === "") {
    return fail("SSH_AUTH_SOCK is not set — start (or plug in) your ssh-agent first");
  }
  await shareAgent({
    url: () => socketUrl(config, "keys-bridge", { host: os.hostname() }),
    agentSock,
    signal: new AbortController().signal,
    onEvent: (event) => {
      switch (event.kind) {
        case "connected":
          say(`${green("●")} sharing this machine's ssh-agent with ${config.url}`);
          say(dim(`  agent: ${agentSock} · signature requests print here · Ctrl-C stops sharing`));
          return;
        case "disconnected":
          say(
            dim(`not connected — retrying in ${Math.round(event.retryMs / 1000)}s (Ctrl-C stops)`),
          );
          return;
        case "sign-requested":
          say(`${amber("✎")} signature requested by mend ${dim(`(${event.context})`)}`);
          say(dim("  waiting — touch your key if it blinks (up to 60s)…"));
          return;
        case "identities-requested":
          say(dim(`  identities requested (${event.context})`));
          return;
        case "signed":
          say(`${green("✓")} signed ${dim(`(${event.seconds.toFixed(1)}s)`)}`);
          return;
        case "not-signed":
          say(`${amber("✗")} not signed — ${event.message}`);
          return;
      }
    },
  });
};

/** `mend git-author`: show, set, or clear the name and email this account's workspaces commit as. */
const gitAuthorCommand = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const asked = parseGitAuthorArgs(args);
  switch (asked.kind) {
    case "usage":
      return fail(usageOf("git-author"));
    case "invalid":
      return fail(asked.message);
    case "show":
      say(gitAuthorLine(await api<GitAuthorDto>(config, "GET", "/me/git-author")));
      return;
    case "clear": {
      const author = await api<GitAuthorDto>(config, "DELETE", "/me/git-author");
      say(`${green("✓")} git author · ${gitAuthorLine(author)}`);
      return;
    }
    case "set": {
      const author = await api<GitAuthorDto>(config, "PUT", "/me/git-author", {
        name: asked.name,
        email: asked.email,
      });
      say(`${green("✓")} git author · ${gitAuthorLine(author)}`);
      say(
        dim("  sessions launched from now on commit as this, unless their dotfiles say otherwise"),
      );
      return;
    }
  }
};

/** `mend agent-logins`: show or set which of your own logins your Claude and Codex sessions get. */
const agentLoginsCommand = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const asked = parseAgentLoginsArgs(args);
  switch (asked.kind) {
    case "usage":
      return fail(usageOf("agent-logins"));
    case "show":
      say(agentLoginsLine(await api<AgentLoginsDto>(config, "GET", "/me/agent-logins")));
      return;
    case "set": {
      const setting = await api<AgentLoginsDto>(config, "PUT", "/me/agent-logins", {
        selectedOnly: asked.selectedOnly,
      });
      say(`${green("✓")} agent logins · ${agentLoginsLine(setting)}`);
      say(dim("  sessions started from now on; a running session keeps what it has"));
      return;
    }
  }
};

interface GitAccessDto {
  readonly mode: "mend-key" | "bridge";
  readonly key: GitKeyDto;
  readonly bridge: { readonly connected: boolean; readonly clientName: string | null };
}

/**
 * `mend keys mode [mend-key|bridge]`: how this user's remotes are reached by
 * default. The Mend key lives on the server and works whenever the server
 * is up — detached sessions, the phone, the hot pool. Bridge signs with this
 * machine's ssh-agent and only works while a mend command is running here.
 */
const keysMode = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const [value] = args;
  if (value !== undefined && value !== "mend-key" && value !== "bridge") {
    return fail(`keys mode takes mend-key or bridge, not "${value}"`);
  }
  const access =
    value === undefined
      ? await api<GitAccessDto>(config, "GET", "/me/git-access")
      : await api<GitAccessDto>(config, "PUT", "/me/git-access", { mode: value });
  if (value !== undefined) say(`${green("✓")} git access · ${value}`);
  if (access.mode === "mend-key") {
    say(`mend-key ${dim("— your Mend key on the server signs; works whenever the server is up")}`);
    if (access.key.exists) printGitKey(access.key);
    else say(dim("  no key yet — mend keys init creates it"));
    return;
  }
  say(`bridge ${dim("— this machine's ssh-agent signs; only while a mend command runs here")}`);
  say(
    access.bridge.connected
      ? `${green("●")} signer connected · ${access.bridge.clientName ?? "unknown machine"}`
      : dim("  no signer connected — mend shares the agent whenever it runs (or: mend keys share)"),
  );
};

const keysCommand = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const [verb] = args;
  switch (verb) {
    case "init":
      return keysInit(config);
    case "share":
      return keysShare(config);
    case "mode":
      return keysMode(config, args.slice(1));
    case "show":
    case undefined:
      return keysShow(config);
    default:
      return fail(`unknown keys command "${verb}" · mend help keys lists them`);
  }
};

const formatDotfileBytes = (bytes: number): string =>
  bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;

const repositoryLine = (repository: DotfilesRepositoryBody | null): string =>
  repository === null
    ? `repo      ${dim("none")}`
    : `repo      ${repository.url} ${dim(`(${dotfilesRepositoryFacts(repository)})`)}`;

const dotfilesShow = async (config: CliConfig) => {
  const dotfiles = await api<DotfilesDto>(config, "GET", "/dotfiles");
  say(repositoryLine(dotfiles.repository));
  if (dotfiles.snapshot === null) {
    say(`snapshot  ${dim("none — sync from this machine: mend dotfiles sync --all")}`);
    return;
  }
  const snapshot = dotfiles.snapshot;
  say(
    `snapshot  ${snapshot.files.length} file${snapshot.files.length === 1 ? "" : "s"} · from ${snapshot.source} · ${dim(snapshot.sha.slice(0, 7))}`,
  );
  for (const file of snapshot.files) {
    say(`  ${file.path.padEnd(36)} ${dim(formatDotfileBytes(file.bytes))}`);
  }
};

/**
 * `mend dotfiles repo <url> [options] | --clear` — set or clear the repository the server clones at
 * every launch. The server tries the clone before it saves, so a success line means it cloned.
 */
const dotfilesRepo = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const parsed = parseDotfilesRepoArgs(args);
  if (parsed.kind === "error") return fail(`${parsed.error}\n${usageOf("dotfiles repo")}`);
  const repository = parsed.kind === "clear" ? null : parsed.repository;
  if (repository !== null) say(dim(`cloning ${repository.url} on the server to check it…`));
  const result = await api<DotfilesDto>(config, "PUT", "/dotfiles/repository", { repository });
  if (result.repository === null) {
    say(
      `${green("✓")} cleared the dotfiles repository ${dim("— applies from the next session launch")}`,
    );
    return;
  }
  say(`${green("✓")} saved · the server cloned it once to check`);
  say(repositoryLine(result.repository));
  say(dim("applies from the next session launch"));
};

/**
 * `mend dotfiles sync` — capture home files ON THIS MACHINE and stream them into the server's
 * per-user dotfiles store. This is the whole point of the store: the server may be a VPS whose
 * home directory belongs to a service account, so contents are read here, where they live.
 */
const dotfilesSync = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const all = args.includes("--all");
  const requestedPaths = args.filter((arg) => !arg.startsWith("--"));
  const home = os.homedir();

  if (!all && requestedPaths.length === 0) {
    const found = scanDotfileCandidates(home);
    if (found.length === 0) {
      say(dim("no known config files found under ~"));
      return;
    }
    let group = "";
    for (const entry of found) {
      if (entry.group !== group) {
        group = entry.group;
        say(dim(group));
      }
      say(`  ${entry.path.padEnd(36)} ${dim(formatDotfileBytes(entry.bytes))}`);
    }
    say("");
    say(
      `sync everything with ${cobalt("mend dotfiles sync --all")}, or pick: ${cobalt("mend dotfiles sync .zshrc .gitconfig")}`,
    );
    return;
  }

  const selected = all ? scanDotfileCandidates(home).map((entry) => entry.path) : requestedPaths;
  if (selected.length === 0) return fail("nothing to sync — no known config files found under ~");
  const read = readSyncFiles(home, selected);
  if ("error" in read) return fail(read.error);

  const result = await api<DotfilesDto>(config, "POST", "/dotfiles/snapshot", {
    files: read.files,
    source: os.hostname(),
    merge: false,
  });
  const snapshot = result.snapshot;
  if (snapshot === null) return fail("the server accepted the sync but reports no snapshot");
  say(
    `${green("synced")} ${snapshot.files.length} file${snapshot.files.length === 1 ? "" : "s"} from ${os.hostname()} · ${dim(snapshot.sha.slice(0, 7))} ${dim("— applies from the next session launch")}`,
  );
};

// ─── env: the project env store ─────────────────────────────────────────────

interface ProjectEnvironmentDto {
  readonly revision: number;
  readonly variables: ReadonlyArray<{ readonly name: string; readonly updatedAt: string }>;
}
interface ProjectSecretsDto {
  readonly revision: number;
  readonly secrets: ReadonlyArray<{ readonly name: string; readonly updatedAt: string }>;
}
interface ProjectClusterBindingsDto {
  readonly revision: number;
  readonly bindings: ReadonlyArray<{
    readonly id: string;
    readonly kind: "secret" | "configmap";
    readonly objectName: string;
  }>;
  readonly serviceAccount: string | null;
  readonly clusterCapable: boolean;
}

const envLoad = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const explicitProject = takeFlagValue(args, "--project");
  // `--secret` alone sends everything to Secrets; `--secret A,B` only those names (for the
  // ordinary-looking ones that embed credentials, like DATABASE_URL). Routing is by NAME.
  const secretFlag = args.indexOf("--secret");
  const secretArg = secretFlag === -1 ? undefined : args[secretFlag + 1];
  const secretNames =
    secretArg !== undefined &&
    !secretArg.startsWith("--") &&
    !secretArg.includes("/") &&
    !secretArg.includes(".")
      ? secretArg
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s !== "")
      : [];
  const allSecret = secretFlag !== -1 && secretNames.length === 0;
  const consumed = new Set<number>();
  if (secretFlag !== -1 && secretNames.length > 0) consumed.add(secretFlag + 1);
  const positional = args.filter(
    (arg, i) => !arg.startsWith("--") && args[i - 1] !== "--project" && !consumed.has(i),
  );
  const file = path.resolve(positional[0] ?? ".env");
  let contents: string;
  try {
    contents = fs.readFileSync(file, "utf8");
  } catch {
    return fail(`cannot read ${file} — pass a path: mend env load path/to/.env`);
  }
  if (contents.trim() === "") {
    say(dim(`${file} is empty`));
    return;
  }
  const project = await findProject(config, explicitProject);
  const report = await api<EnvironmentLoadReportDto>(
    config,
    "POST",
    `/projects/${project.id}/environment/load`,
    { contents, allSecret, secretNames },
  );
  if (
    report.loaded.length === 0 &&
    report.rejected.length === 0 &&
    report.malformedLines.length === 0
  ) {
    say(dim(`${path.basename(file)} has no variables`));
    return;
  }
  say(`${green("✓")} loaded ${path.basename(file)} into ${project.name}`);
  for (const line of formatLoadReport(report, { dim, warn: amber })) say(line);
  const plaintextUrls = report.loaded.filter(
    (entry) => entry.lane === "configuration" && /_(URL|URI|DSN)$/.test(entry.name),
  );
  if (plaintextUrls.length > 0) {
    say(
      amber(
        `  ${plaintextUrls.map((entry) => entry.name).join(", ")} stored as plaintext configuration — if a value embeds a password, store it as a secret: mend env load --secret ${plaintextUrls.map((entry) => entry.name).join(",")}`,
      ),
    );
  }
  if (report.malformedLines.length > 0) {
    say(
      amber(
        `  skipped ${report.malformedLines.length} malformed line${report.malformedLines.length === 1 ? "" : "s"}: ${report.malformedLines.join(", ")}`,
      ),
    );
  }
  say(
    dim(
      `  configuration r${report.environmentRevision} · secrets r${report.secretRevision} — applies from the next workspace launch, including resume; running workspaces keep what they started with`,
    ),
  );
};

const envShow = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const project = await findProject(config, takeFlagValue(args, "--project"));
  const [environment, secrets, cluster] = await Promise.all([
    api<ProjectEnvironmentDto>(config, "GET", `/projects/${project.id}/environment`),
    api<ProjectSecretsDto>(config, "GET", `/projects/${project.id}/secrets`),
    api<ProjectClusterBindingsDto>(config, "GET", `/projects/${project.id}/cluster-bindings`),
  ]);
  say(
    `${project.name} ${dim(`· configuration r${environment.revision} · secrets r${secrets.revision} · cluster r${cluster.revision}`)}`,
  );
  if (
    environment.variables.length === 0 &&
    secrets.secrets.length === 0 &&
    cluster.bindings.length === 0 &&
    cluster.serviceAccount === null
  ) {
    say(dim(`  nothing stored — load a file: ${cobalt("mend env load")}`));
    return;
  }
  const bindingNames = cluster.bindings.map((b) => `${b.kind}/${b.objectName}`);
  const width = Math.max(
    0,
    ...environment.variables.map((v) => v.name.length),
    ...secrets.secrets.map((s) => s.name.length),
    ...bindingNames.map((name) => name.length),
  );
  for (const variable of environment.variables) {
    say(`  ${variable.name.padEnd(width)}  configuration ${dim("· plaintext")}`);
  }
  for (const secret of secrets.secrets) {
    say(`  ${secret.name.padEnd(width)}  secret ${dim("· value set, never shown")}`);
    const nameRefusal = storedSecretNameRefusal(secret.name);
    if (nameRefusal !== null) say(amber(`  ${" ".repeat(width)}  ${nameRefusal}`));
  }
  for (const name of bindingNames) {
    say(
      `  ${name.padEnd(width)}  cluster binding ${dim("· resolved by the platform at launch · contents unknown to Mend")}`,
    );
  }
  if (cluster.serviceAccount !== null) {
    say(
      `  ${cluster.serviceAccount.padEnd(width)}  service account ${dim("· workspace pod identity · allowlisted by the operator")}`,
    );
  }
  if (!cluster.clusterCapable && (cluster.bindings.length > 0 || cluster.serviceAccount !== null)) {
    say(
      amber(
        `  ${cluster.bindings.length} cluster binding${cluster.bindings.length === 1 ? "" : "s"}${cluster.serviceAccount === null ? "" : " · service account set"} · local runner — cluster bindings do not resolve here`,
      ),
    );
  }
};

/**
 * Cluster bindings (`.plans/cluster-env-sources.md`): NAMES of Kubernetes Secrets/ConfigMaps the
 * platform resolves at launch — Mend never holds the values. Every verb works on every install
 * (a non-cluster install must be able to remove bindings to launch); only resolution is
 * Kubernetes-only, and the platform refuses launches there, readably.
 */
const envCluster = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const explicitProject = takeFlagValue(args, "--project");
  const positional = args.filter((arg, i) => !arg.startsWith("--") && args[i - 1] !== "--project");
  const [verb, ...rest] = positional;
  const usage = usageOf("env cluster");
  const project = await findProject(config, explicitProject);
  const route = `/projects/${project.id}/cluster-bindings`;
  const appliesLine = () =>
    say(
      dim(
        "  applies from the next workspace launch; running workspaces keep what they started with",
      ),
    );

  if (verb === "add") {
    const [kind, objectName] = rest;
    if ((kind !== "secret" && kind !== "configmap") || objectName === undefined) {
      return fail(`env cluster add takes a kind and an object name\n${usage}`);
    }
    const result = await api<{ readonly revision: number }>(config, "POST", route, {
      kind,
      objectName,
    });
    say(`${green("✓")} bound ${kind}/${objectName} ${dim(`· cluster r${result.revision}`)}`);
    say(dim("  resolved by the platform at launch · contents unknown to Mend"));
    return appliesLine();
  }
  if (verb === "remove") {
    const [ref] = rest;
    const [kind, objectName] = ref?.split("/", 2) ?? [];
    if ((kind !== "secret" && kind !== "configmap") || objectName === undefined) {
      return fail(`env cluster remove takes <kind>/<name>, e.g. secret/app-env\n${usage}`);
    }
    const snapshot = await api<ProjectClusterBindingsDto>(config, "GET", route);
    const binding = snapshot.bindings.find((b) => b.kind === kind && b.objectName === objectName);
    if (binding === undefined) return fail(`${kind}/${objectName} is not bound on ${project.name}`);
    const result = await api<{ readonly revision: number }>(
      config,
      "DELETE",
      `${route}/${binding.id}`,
    );
    say(`${green("✓")} removed ${kind}/${objectName} ${dim(`· cluster r${result.revision}`)}`);
    return appliesLine();
  }
  if (verb === "sa") {
    const clear = args.includes("--clear");
    const [name] = rest;
    if (!clear && name === undefined)
      return fail(`env cluster sa takes a name or --clear\n${usage}`);
    const result = await api<{ readonly serviceAccount: string | null; readonly revision: number }>(
      config,
      "PUT",
      `${route}/service-account`,
      { serviceAccount: clear ? null : name },
    );
    say(
      result.serviceAccount === null
        ? `${green("✓")} cleared the workspace service account ${dim(`· cluster r${result.revision}`)}`
        : `${green("✓")} service account ${result.serviceAccount} ${dim(`· cluster r${result.revision}`)}`,
    );
    if (result.serviceAccount !== null) {
      say(
        amber(
          "  the session agent holds this role's full permissions for the whole session — bind a least-privilege role intended for untrusted code; names outside the platform allowlist fail the launch",
        ),
      );
    }
    return appliesLine();
  }
  return fail(`unknown env cluster command "${verb ?? ""}"\n${usage}`);
};

const envCommand = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const [verb, ...rest] = args;
  switch (verb) {
    case "load":
      return envLoad(config, rest);
    case "cluster":
      return envCluster(config, rest);
    case "show":
    case undefined:
      return envShow(config, rest);
    default:
      return fail(`unknown env command "${verb}" · mend help env lists them`);
  }
};

const dotfilesCommand = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const [verb, ...rest] = args;
  switch (verb) {
    case "sync":
      return dotfilesSync(config, rest);
    case "repo":
      return dotfilesRepo(config, rest);
    case "show":
    case undefined:
      return dotfilesShow(config);
    default:
      return fail(`unknown dotfiles command "${verb}" · mend help dotfiles lists them`);
  }
};

// ─── skills: the user/project skill libraries ───────────────────────────────

interface SkillDto {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly scope: "user" | "project";
  readonly fileCount: number;
  readonly bytes: number;
}
interface SkillsSyncReportDto {
  readonly created: ReadonlyArray<string>;
  readonly updated: ReadonlyArray<string>;
  readonly unchanged: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
}

/** With `--project` the project's library; bare, your own. */
const skillsList = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const forProject = args.includes("--project");
  const project = forProject ? await findProject(config, takeFlagValue(args, "--project")) : null;
  const skills = await api<ReadonlyArray<SkillDto>>(
    config,
    "GET",
    project === null ? "/skills" : `/projects/${project.id}/skills`,
  );
  const library = project === null ? "your library" : project.name;
  if (skills.length === 0) {
    say(dim(`no skills in ${library} — push a local one: mend skills push`));
    return;
  }
  for (const skill of skills) {
    say(
      `  ${skill.name.padEnd(28)} ${dim(`${skill.fileCount} file${skill.fileCount === 1 ? "" : "s"} · ${formatDotfileBytes(skill.bytes)}`)}`,
    );
    if (skill.description !== "") say(`    ${dim(skill.description)}`);
  }
};

/**
 * Scan the shared agent-skills directory (`~/.agents/skills` by convention)
 * and upload every bundle. The upload is the intent: same-named skills are
 * replaced, and `--prune` removes what the directory no longer carries.
 */
const skillsPush = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const dirFlag = takeFlagValue(args, "--dir");
  const root =
    dirFlag === null ? path.join(os.homedir(), DEFAULT_SKILLS_DIR) : path.resolve(dirFlag);
  const scanned = scanSkillLibrary(root);
  if ("error" in scanned) return fail(scanned.error);
  for (const note of scanned.notes) say(dim(`  ${note.skill}: ${note.message}`));
  if (scanned.skills.length === 0) return fail(`no skills found under ${root}`);
  const forProject = args.includes("--project");
  const project = forProject ? await findProject(config, takeFlagValue(args, "--project")) : null;
  const report = await api<SkillsSyncReportDto>(config, "POST", "/skills/sync", {
    scope: project === null ? "user" : "project",
    projectId: project?.id ?? null,
    skills: scanned.skills.map((skill) => ({
      name: skill.name,
      description: skill.description,
      files: skill.files,
    })),
    prune: args.includes("--prune"),
  });
  const library = project === null ? "your library" : project.name;
  const counts = [
    `${report.created.length} new`,
    `${report.updated.length} updated`,
    `${report.unchanged.length} unchanged`,
    ...(report.removed.length > 0 ? [`${report.removed.length} removed`] : []),
  ].join(" · ");
  say(
    `${green("pushed")} ${scanned.skills.length} skill${scanned.skills.length === 1 ? "" : "s"} from ${root} to ${library} · ${dim(counts)}`,
  );
  say(dim("sessions receive them from the next launch"));
};

const skillsCommand = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const [verb, ...rest] = args;
  switch (verb) {
    case "push":
      return skillsPush(config, rest);
    case "list":
      return skillsList(config, rest);
    case undefined:
      return skillsList(config, args);
    default:
      // Bare flags (`mend skills --project web`) read as the list.
      if (verb.startsWith("--")) return skillsList(config, args);
      return fail(`unknown skills command "${verb}" · mend help skills lists them`);
  }
};

// ─── completions: live sessions under TAB ───────────────────────────────────

/**
 * The data half of shell completion: one live session per line as
 * `id<TAB>description`. Scripts adapt the shape (zsh wants `id:desc`, bash
 * wants bare ids). Never fails — a dead server just completes nothing.
 */
const completeCommand = async (config: CliConfig, args: ReadonlyArray<string>) => {
  if (args[0] !== "session") return;
  try {
    const [sessions, projects] = await Promise.all([
      request<ReadonlyArray<SessionDto>>(config, "GET", "/sessions"),
      request<ReadonlyArray<ProjectDto>>(config, "GET", "/projects"),
    ]);
    const nameById = new Map(projects.map((p) => [p.id, p.name]));
    for (const session of sessions) {
      const project = nameById.get(session.projectId) ?? "";
      process.stdout.write(`${session.id}\t${session.harness} · ${project} · ${session.branch}\n`);
    }
  } catch {
    // Completion must never surface an error into the user's TAB press.
  }
};

const ZSH_COMPLETIONS = `#compdef mend
_mend() {
  local -a commands
  commands=(
    'adopt:adopt a repository into the store'
    'setup-session:set up this project with your agent'
    'codex:new session + codex' 'claude:new session + claude' 'opencode:new session + opencode' 'pi:new session + pi' 'antigravity:new session + antigravity' 'agy:new session + antigravity'
    'run:new session + arbitrary command'
    'logs:recorded terminal output of a session' 'wait:wait for the command of a session to end'
    'message:send words to a session'
    'embed:print a link that shows a session page inside another tool'
    'settings:see or change your own messaging setting'
    'attach:reattach to a running session' 'stop:stop the agent — record and review remain'
    'acp:drive a Mend session from bb, Paseo or Zed (ACP)'
    'move:move a running session between a paired computer and the server'
    'takeover:continue an offline paired-computer session on the server'
    'shell:open a shell in a live session workspace'
    'service:reachable ports — add, list, stop'
    'server:local server setup, lifecycle and upgrades'
    'uninstall:remove the server, local Mend files, or both'
    'keys:the machine Mend deploy key — init, show, share'
    'git-author:the name and email your workspaces commit as'
    'dotfiles:your dotfiles on the server — show, repo, sync'
    'node:this computer as a personal compute node — pair, up, status, revoke'
    'boat:Boat keys — status, connect, check, disconnect, wallet'
    'import:bring T3 Code'"'"'s threads into Mend as sessions'
    'skills:skill libraries — list, push'
    'memory:what the agents remember about a project — list, show, rm, import'
    'accounts:your connected accounts on the platform'
    'pair:pair a phone or a second machine' 'doctor:read-only checklist of this setup'
    'connect:send this machine'"'"'s claude/codex/antigravity/github credential, or your pi setup'
    'continue:resume with the pending follow-up' 'resume:rejoin a settled session'
    'rejoin:attach if live, otherwise resume'
    'land:push a session change to origin and open its pull request'
    'pull:fetch a session change into this clone'
    'handoff:copy this checkout branch into a new session'
    'refresh:fetch origin branches into the store' 'projects:adopted projects' 'sessions:sessions with review facts' 'status:active sessions'
    'ui:the dashboard' 'help:help'
  )
  if (( CURRENT == 2 )); then
    _describe 'command' commands
    return
  fi
  case $words[2] in
    setup-session) compadd -- claude codex antigravity agy --note --project ;;
    server)
      if (( CURRENT == 3 )); then
        compadd setup status start stop restart logs upgrade
      else
        case $words[3] in
          setup) compadd -- --yes --version --assets-dir --offline --context --port --ssh-port --bind --url --origin --docker-socket ;;
          upgrade) compadd -- --version --assets-dir --offline --from-preview ;;
          start|restart) compadd -- --offline ;;
          logs) compadd -- --tail --follow --service ;;
        esac
      fi
      ;;
    handoff)
      compadd -- --with --project --yes
      ;;
    acp) (( CURRENT == 3 )) && compadd -- sessions status harnesses --with --project --client --approvals --no-mirror ;;
    dotfiles) (( CURRENT == 3 )) && compadd -- show repo sync ;;
    node) (( CURRENT == 3 )) && compadd -- pair up status revoke ;;
    boat) (( CURRENT == 3 )) && compadd -- status connect check disconnect wallet ;;
    import) (( CURRENT == 3 )) && compadd -- t3 ;;
    settings)
      if (( CURRENT == 3 )); then
        compadd -- send-steers --json
      elif (( CURRENT == 4 )) && [[ $words[3] == send-steers ]]; then
        compadd -- on off --json
      else
        compadd -- --json
      fi
      ;;
    move|takeover)
      if (( CURRENT == 3 )); then
        local -a sessions
        sessions=(\${(f)"$(command mend __complete session 2>/dev/null | tr '\\t' ':')"})
        (( \${#sessions} )) && _describe 'session' sessions
      fi
      ;;
    shell|attach|stop|continue|resume|rejoin|land|pull|logs|wait|message|embed)
      local -a sessions
      sessions=(\${(f)"$(command mend __complete session 2>/dev/null | tr '\\t' ':')"})
      (( \${#sessions} )) && _describe 'session' sessions
      ;;
  esac
}
_mend "$@"
`;

const BASH_COMPLETIONS = `_mend() {
  local cur=\${COMP_WORDS[COMP_CWORD]}
  if [ "$COMP_CWORD" -eq 1 ]; then
    COMPREPLY=( $(compgen -W "adopt setup-session codex claude opencode pi antigravity agy run logs wait message embed settings attach stop acp move takeover shell service server uninstall keys git-author dotfiles node boat import skills memory connect pair doctor continue resume rejoin land pull handoff refresh projects sessions status ui help" -- "$cur") )
    return
  fi
  case \${COMP_WORDS[1]} in
    setup-session)
      COMPREPLY=( $(compgen -W "claude codex antigravity agy --note --project" -- "$cur") )
      ;;
    server)
      local options=""
      if [ "$COMP_CWORD" -eq 2 ]; then
        options="setup status start stop restart logs upgrade"
      else
        case \${COMP_WORDS[2]} in
          setup) options="--yes --version --assets-dir --offline --context --port --ssh-port --bind --url --origin --docker-socket" ;;
          upgrade) options="--version --assets-dir --offline --from-preview" ;;
          start|restart) options="--offline" ;;
          logs) options="--tail --follow --service" ;;
        esac
      fi
      COMPREPLY=( $(compgen -W "$options" -- "$cur") )
      ;;
    handoff)
      COMPREPLY=( $(compgen -W "--with --project --yes" -- "$cur") )
      ;;
    acp|dotfiles|node|boat|import)
      local options=""
      if [ "$COMP_CWORD" -eq 2 ]; then
        case \${COMP_WORDS[1]} in
          acp) options="sessions status harnesses --with --project --client --approvals --no-mirror" ;;
          dotfiles) options="show repo sync" ;;
          node) options="pair up status revoke" ;;
          boat) options="status connect check disconnect wallet" ;;
          import) options="t3" ;;
        esac
      fi
      COMPREPLY=( $(compgen -W "$options" -- "$cur") )
      ;;
    settings)
      local options="--json"
      if [ "$COMP_CWORD" -eq 2 ]; then
        options="send-steers --json"
      elif [ "$COMP_CWORD" -eq 3 ] && [ "\${COMP_WORDS[2]}" = send-steers ]; then
        options="on off --json"
      fi
      COMPREPLY=( $(compgen -W "$options" -- "$cur") )
      ;;
    move|takeover)
      [ "$COMP_CWORD" -eq 2 ] && COMPREPLY=( $(compgen -W "$(command mend __complete session 2>/dev/null | cut -f1)" -- "$cur") )
      ;;
    shell|attach|stop|continue|resume|rejoin|land|pull|logs|wait|message|embed)
      COMPREPLY=( $(compgen -W "$(command mend __complete session 2>/dev/null | cut -f1)" -- "$cur") )
      ;;
  esac
}
complete -F _mend mend
`;

/** Print the hook for the named shell; the user wires it into their rc file. */
const completionsCommand = (args: ReadonlyArray<string>) => {
  switch (args[0]) {
    case "zsh":
      process.stdout.write(ZSH_COMPLETIONS);
      return;
    case "bash":
      process.stdout.write(BASH_COMPLETIONS);
      return;
    default:
      return fail(`${usageOf("completions")} · e.g. mend completions zsh > "$fpath[1]/_mend"`);
  }
};

// ─── supervised run: platform workspace + PTY + record ──────────────────────

/** A sleep for the run, logs and wait loops; an abort ends it early and clears its timer. */
const pause = (ms: number, signal?: AbortSignal): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener(
    "abort",
    () => {
      clearTimeout(timer);
      resolve();
    },
    { once: true },
  );
  return promise;
};

const clock = { sleep: pause, now: Date.now };

/**
 * Print one JSON value on stdout, as the other --json commands do. Each string is redacted on its
 * own, so a credential never prints and the output is still JSON.
 */
const printJson = (value: unknown): void => {
  process.stdout.write(`${jsonWithoutCredentials(value)}\n`);
};

// ─── recorded output on this terminal ───────────────────────────────────────

/** Whether recorded bytes reached this terminal, which may have set its modes. */
let outputOnTerminal = false;
/** Recorded output owns delivery: a reader that went away is reported by its write (`writeOutput`). */
let recordedOutput = false;
/** A signal asked this CLI to stop: no more recorded output is written. */
let outputStopped = false;

/**
 * Put the terminal back once recorded output may have changed its modes, as an attach does on
 * its way out. Only on a terminal: redirected output gets no bytes of Mend's.
 */
const restoreTerminal = (): void => {
  if (!outputOnTerminal || !process.stdout.isTTY) return;
  outputOnTerminal = false;
  process.stdout.write(`${TERMINAL_MODES_RESET}\x1b[0m`);
};
// Every way out, `fail` and an uncaught error included: a terminal write is synchronous here.
process.once("exit", restoreTerminal);

/** The terminal this CLI wrote to went away: nothing it says is read any more. */
let terminalGone = false;
/** The pipe this CLI wrote to closed (`| head -1`): nothing it says is read any more. */
let readerGone = false;
/**
 * Set once a foreground session exists: its stop, which every way this CLI goes away still sends,
 * a closed terminal included.
 */
let stopForegroundSession: (() => Promise<boolean>) | null = null;

/** Exit once the foreground session's stop has an answer: 0 when the server took it. */
const exitOnceStopped = async (stop: () => Promise<boolean>): Promise<never> =>
  process.exit((await stop()) ? 0 : 1);

/**
 * A reader that stops reading (`| head -1`, `| grep -q`) closes the pipe early, and the next write
 * fails with EPIPE. That is the reader's choice, not a failure of the command: every command exits
 * 0 quietly, so a pipeline under `set -o pipefail` reads as the reader's own result: at once, or,
 * for a `mend server` command, once it has finished what it started and released its lock.
 * Recorded output (`mend run`, `mend logs`) says it itself and exits with the code it documents:
 * there the write reports the closed pipe.
 *
 * A terminal that closes (its window, `tmux kill-session`) fails the next write with EIO, often
 * before this CLI's SIGHUP handler has sent what it must: a foreground session's stop goes out
 * first, as on SIGHUP, and then the CLI exits without another word. A closed pipe exits the same
 * way once a foreground session exists: its stop first, never an exit ahead of it (review 2 of
 * mend#1061). Any other stream error is not swallowed.
 *
 * While `mend acp` serves, stdout is its ACP connection and its own: a closed pipe ends the
 * connection through its scope, which stops the agent's local work (a checkout copy in a child
 * process) before the process exits. An exit here would skip that.
 */
let acpOwnsStdout = false;

const onStreamError =
  (stream: NodeJS.WriteStream) =>
  (error: NodeJS.ErrnoException): void => {
    if (acpOwnsStdout && stream === process.stdout) return;
    // A write after the pipe closed fails again (EPIPE, or the stream is destroyed): already met.
    if (readerGone) return;
    const closedTerminal = stream.isTTY && (isTerminalGone(error.code) || error.code === "EPIPE");
    if (!closedTerminal && error.code !== "EPIPE") throw error;
    if (recordedOutput) return;
    if (closedTerminal) {
      if (terminalGone) return;
      terminalGone = true;
    } else readerGone = true;
    const stop = stopForegroundSession;
    if (stop === null) return whenServerLockReleased(() => process.exit(0));
    void exitOnceStopped(stop);
  };

process.stdout.on("error", onStreamError(process.stdout));
process.stderr.on("error", onStreamError(process.stderr));

/**
 * Hand recorded bytes to stdout and resolve once they are written: a reader slower than the record
 * holds the next page back, and nothing queues up in memory. A reader that went away (EPIPE)
 * rejects.
 */
const writeOutput = (bytes: Uint8Array): Promise<void> => {
  if (outputStopped) return Promise.reject(new Error("stopped by a signal"));
  if (process.stdout.isTTY) outputOnTerminal = true;
  // A closed pipe also arrives as an `error` event; the write's callback reports it here.
  recordedOutput = true;
  return new Promise((resolve, reject) => {
    process.stdout.write(bytes, (error) => {
      if (error === null || error === undefined) resolve();
      else reject(error);
    });
  });
};

/** Resolves once everything written to `stream` before it has left this process. */
const flushed = (stream: NodeJS.WriteStream): Promise<void> =>
  new Promise((resolve) => {
    if (stream.destroyed || !stream.writable) resolve();
    else stream.write("", () => resolve());
  });

/**
 * How long an exit waits for stdout and stderr to flush. Recorded output was already handed on
 * page by page, so what is left is Mend's own last lines; a reader that takes none of it for this
 * long is stuck, and an exit must not wait on it for ever (review 2 of mend#610).
 */
const EXIT_FLUSH_GRACE_MS = 5_000;

/**
 * Exit once stdout and stderr have flushed: `process.exit` drops whatever a pipe has not taken
 * yet, which cut 4 MiB of output to 64 KiB under a slow reader (review of mend#610). Bounded by
 * `EXIT_FLUSH_GRACE_MS`: past it the exit goes ahead, says the output may be incomplete, and fails
 * (1, or the code it was already failing with).
 */
const exitFlushed = async (code: number): Promise<never> => {
  restoreTerminal();
  const flush = await beforeDeadline(
    Promise.all([flushed(process.stdout), flushed(process.stderr)]),
    clock,
    clock.now() + EXIT_FLUSH_GRACE_MS,
  );
  if (!flush.done) {
    process.stderr.write(
      `mend: output may be incomplete · the reader took none of it for ${EXIT_FLUSH_GRACE_MS / 1000} s\n`,
    );
    process.exit(code === 0 ? 1 : code);
  }
  process.exit(code);
};

/** `fail`, after what was written so far has flushed. */
const failFlushed = (message: string): Promise<never> => {
  process.stderr.write(`mend: ${redactCredentials(message)}\n`);
  return exitFlushed(1);
};

/**
 * While recorded output can reach this terminal, a signal stops it: no more output is written, the
 * terminal is put back, `line` says what goes on without this CLI, and the CLI exits 128 + the
 * signal (129 SIGHUP, 130 SIGINT, 143 SIGTERM) once its last lines flush, within
 * `EXIT_FLUSH_GRACE_MS`. A second signal exits at once. Returns the undo.
 */
const stopOutputOnSignal = (line: string): (() => void) => {
  const signals: ReadonlyArray<readonly [NodeJS.Signals, number]> = [
    ["SIGHUP", 129],
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ];
  const handlers = signals.map(([signal, code]) => {
    const handler = () => {
      if (outputStopped) {
        restoreTerminal();
        process.exit(code);
      }
      outputStopped = true;
      say("");
      say(`${amber("·")} ${line}`);
      void exitFlushed(code);
    };
    process.on(signal, handler);
    return () => process.off(signal, handler);
  });
  return () => {
    for (const undo of handlers) undo();
  };
};

/** One page of a process's recorded terminal output. */
const readLogPage = (config: CliConfig, processId: string, from: string) =>
  request<ProcessLogPageDto>(
    config,
    "GET",
    `/processes/${processId}/logs?from=${encodeURIComponent(from)}&limit=256`,
  );

/** Write a process's recorded output to stdout from `from`; following, until it has ended. */
const writeProcessLogs = (config: CliConfig, processId: string, from: string, follow: boolean) =>
  followLogs({
    from,
    follow,
    read: (cursor) => readLogPage(config, processId, cursor),
    write: writeOutput,
    ...clock,
  });

/**
 * Write a process's output to stdout as it is written, from the journal sequence `from`, until it
 * has ended (`GET /api/processes/:id/logs/stream`). A server older than the stream answers it 404:
 * its record is followed page by page instead, as before.
 */
const followProcessLogs = async (
  config: CliConfig,
  processId: string,
  from: string,
): Promise<Exclude<LogStreamOutcome, { readonly kind: "unsupported" }>> => {
  const outcome = await streamLogs({
    serverUrl: config.url,
    processId,
    headers: config.token === null ? {} : { authorization: `Bearer ${config.token}` },
    from,
    write: writeOutput,
  });
  if (outcome.kind !== "unsupported") return outcome;
  const last = await writeProcessLogs(config, processId, from, true);
  return {
    kind: "ended",
    next: last.next,
    status: last.status === "failed" ? "failed" : "exited",
    exitCode: null,
  };
};

/**
 * Read the session until its command has ended, or the deadline passes. `processId` binds the wait
 * to one process: the one `mend run` started, or one a script names.
 */
const waitForSessionCommand = (
  config: CliConfig,
  sessionId: string,
  processId: string | null,
  deadline: number | null,
) =>
  waitForCommand({
    read: () => request<CommandDetail>(config, "GET", `/sessions/${sessionId}`),
    processId,
    deadline,
    ...clock,
  });

/** What `mend run --json` and `mend wait --json` print about a session's command. */
interface RunJson {
  readonly version: 1;
  readonly sessionId: string;
  readonly processId: string | null;
  readonly worktree: string;
  readonly branch: string;
  readonly url: string;
  /** The process's status as last observed: `running`, then how it ended (`exited`, `stopped`). */
  readonly status: string;
  /** The command's exit code, once it ended and the platform reported one. */
  readonly exitCode: number | null;
}

const runJsonOf = (
  config: CliConfig,
  session: SessionDto,
  processId: string | null,
  state: { readonly status: string; readonly exitCode: number | null },
): RunJson => ({
  version: 1,
  sessionId: session.id,
  processId,
  worktree: session.worktree,
  branch: session.branch,
  url: `${config.url}/sessions/${session.id}`,
  status: state.status,
  exitCode: state.exitCode,
});

/** A process's state as one read observed it: its row's, else the session's. */
const observedState = (
  detail: CommandDetail | null,
  processId: string | null,
  fallback: string,
): { readonly status: string; readonly exitCode: number | null } => {
  if (detail === null) return { status: fallback, exitCode: null };
  const row =
    (processId === null ? undefined : processRowOf(detail, processId)) ?? detail.currentAgent;
  return row === null
    ? { status: detail.session.status, exitCode: null }
    : { status: row.status, exitCode: row.exitCode };
};

/**
 * Say how the command ended and exit with its code, once stdout has flushed. Output that could not
 * be delivered fails the CLI too (1 when the command itself succeeded): a script must not read an
 * empty or cut stdout as the command's whole output. The command's own code is still said.
 */
const exitWithCommandEnd = (
  config: CliConfig,
  session: SessionDto,
  end: CommandEnd,
  json: boolean,
  undelivered: string | null = null,
): Promise<never> => {
  const commandCode = exitStatusOf(end);
  const code = undelivered !== null && commandCode === 0 ? 1 : commandCode;
  say(`${commandCode === 0 ? green("✓") : amber("·")} ${endLine(end)} · recorded`);
  if (undelivered !== null) {
    say(
      `${amber("·")} output not delivered · ${undelivered} · read it with mend logs ${session.id.slice(0, 8)}`,
    );
  }
  say(`${cobalt("  review")} · ${config.url}/sessions/${session.id}`);
  if (json) printJson(runJsonOf(config, session, end.processId, end));
  return exitFlushed(code);
};

/**
 * `mend run`: the command runs as the session's process in its workspace, and this terminal shows
 * what it prints, as the record has it, then exits with the command's exit code. stdout is the
 * command's output and nothing else (stdout and stderr together: it runs in a terminal). Ctrl+C
 * stops watching; the command keeps running. `--detach` returns once it runs, `--json` prints the
 * session and process ids (and with no `--detach`, how it ended) in place of the output.
 */
const supervisedRun = async (
  config: CliConfig,
  session: SessionDto,
  argv: ReadonlyArray<string>,
  options: { readonly detach: boolean; readonly json: boolean },
) => {
  const outcome = await followStarting(
    config,
    session.id,
    "provisioning workspace — a first launch builds the harness image (can take minutes)…",
    request<SessionDto>(config, "POST", `/sessions/${session.id}/launch`, { argv }),
  );
  // A short command can end before the follower sees it run: the session settled, and its
  // command's process says it ran.
  const ranAndEnded =
    outcome.kind === "settled"
      ? await request<CommandDetail>(config, "GET", `/sessions/${session.id}`).catch(() => null)
      : null;
  if (outcome.kind !== "live" && ranAndEnded?.currentAgent?.id === undefined) {
    startedOrExit(config, session.id, outcome);
    return;
  }
  const detail =
    ranAndEnded ?? (await api<CommandDetail>(config, "GET", `/sessions/${session.id}`));
  // The process this run started: its end, and nothing else, is the run's end.
  const processId = detail.currentAgent?.id ?? null;
  const id8 = session.id.slice(0, 8);
  if (options.detach) {
    // What was observed, a command that already ended included.
    const ended = commandEndOf(detail, processId);
    if (ended === null) {
      say(`${green("✓ recording")} · running detached · session ${dim(id8)}`);
      say(`${cobalt("  output")} · mend logs ${id8} --follow`);
      say(`${cobalt("  wait")} · mend wait ${id8}`);
    } else {
      say(`${amber("·")} ended before detaching · ${endLine(ended)} · session ${dim(id8)}`);
      say(`${cobalt("  output")} · mend logs ${id8}`);
    }
    if (options.json) {
      printJson(
        runJsonOf(
          config,
          session,
          processId,
          ended ?? observedState(detail, processId, detail.session.status),
        ),
      );
    }
    return;
  }
  say(
    `${green("✓ recording")} · ${argv[0] ?? "command"} · workspace mounts the worktree · Ctrl+C stops watching, not the command`,
  );
  say("");
  let undelivered: string | null = null;
  if (!options.json) {
    stopOutputOnSignal(
      `stopped watching · the command keeps running · mend logs ${id8} --follow · mend stop ${id8} ends it`,
    );
  }
  if (processId !== null && !options.json) {
    try {
      await writeProcessLogs(config, processId, "0", true);
    } catch (error) {
      undelivered = error instanceof Error ? error.message : String(error);
    }
  }
  const waited = await waitForSessionCommand(config, session.id, processId, null).catch(
    (error: unknown) => failFlushed(error instanceof Error ? error.message : String(error)),
  );
  if (waited.kind === "timeout") return failFlushed("the wait ended without a timeout");
  say("");
  await exitWithCommandEnd(config, session, waited.end, options.json, undelivered);
};

/**
 * The session a word names, settled ones included: a full id is read directly; a prefix of the id,
 * or a worktree's name, is looked for in every project, as `mend land` does.
 */
const resolveAnySession = async (
  config: CliConfig,
  word: string,
  read: typeof request = api,
  refuse: (message: string) => never = fail,
): Promise<SessionDto> => {
  if (isSessionId(word)) {
    return (await read<SessionDetailLiteDto>(config, "GET", `/sessions/${word}`)).session;
  }
  const projects = await read<ReadonlyArray<ProjectDto>>(config, "GET", "/projects");
  const details = await Promise.all(
    projects.map((project) =>
      read<ProjectDetailDto>(config, "GET", `/projects/${project.id}?deadEnds=include`),
    ),
  );
  const picked = pickSession(
    details.flatMap((detail) => detail.sessions),
    word,
  );
  if ("error" in picked) return refuse(picked.error);
  return picked.session;
};

/** The process a `mend logs` reads, and how to read it again. */
interface LogsTarget {
  readonly processId: string;
  /** `mend logs …` that reads it again, for the line a signal prints. */
  readonly again: string;
}

/**
 * `--service <name-or-id>`: the Service's current attempt, ended ones included (the record outlives
 * the process). Within the session when one is named.
 */
const serviceLogsTarget = async (
  config: CliConfig,
  needle: string,
  sessionWord: string | null,
): Promise<LogsTarget> => {
  const session = sessionWord === null ? null : await resolveAnySession(config, sessionWord);
  const picked = pickServiceAttempt(
    await fetchServiceViews(config, true),
    needle,
    session?.id ?? null,
  );
  if ("error" in picked) return fail(picked.error);
  return { processId: picked.processId, again: `mend logs --service ${needle}` };
};

/**
 * `mend logs [session] [--follow] [--from <sequence>] [--process <id> | --service <name>]`: a
 * session's recorded terminal output on stdout, as bytes. The session's command (or agent) by
 * default; another of its processes, a shell or a Service attempt, with --process (a Service's id
 * or name there reads its current attempt); a Service's current attempt with --service.
 */
const logsCommand = async (config: CliConfig, args: ReadonlyArray<string>) => {
  chromeToStderr();
  const parsed = parseLogsArgs(args);
  if ("error" in parsed) return fail(`${parsed.error} · ${usageOf("logs")}`);
  const { session: word, follow, from, process: processPrefix, service } = parsed.args;
  let target: LogsTarget;
  if (service !== null) {
    target = await serviceLogsTarget(config, service, word);
  } else {
    const session =
      word === null
        ? await resolveLiveSession(config, undefined, "logs")
        : await resolveAnySession(config, word);
    const id8 = session.id.slice(0, 8);
    const detail = await api<CommandDetail>(config, "GET", `/sessions/${session.id}`);
    const picked = pickProcess(detail, processPrefix);
    if ("error" in picked) {
      // `mend service list` prints a Service's id beside its process's: either one reads it.
      const asService =
        processPrefix === null
          ? null
          : pickServiceAttempt(await fetchServiceViews(config, true), processPrefix, session.id);
      if (asService === null || ("error" in asService && !asService.named)) {
        return fail(`session ${id8} · ${picked.error}`);
      }
      if ("error" in asService) return fail(`session ${id8} · ${asService.error}`);
      target = {
        processId: asService.processId,
        again: `mend logs ${id8} --process ${processPrefix}`,
      };
    } else {
      const chosen = picked.process;
      if (chosen.id === undefined || chosen.sealantSessionId === null) {
        return fail(
          `session ${id8} · this process has no recorded terminal (an adopted port, or a server older than process ids)`,
        );
      }
      target = {
        processId: chosen.id,
        again:
          processPrefix === null
            ? `mend logs ${id8}`
            : `mend logs ${id8} --process ${processPrefix}`,
      };
    }
  }
  stopOutputOnSignal(
    follow
      ? `stopped watching · the process keeps running · ${target.again} --follow`
      : "stopped reading the record",
  );
  try {
    if (follow) {
      const followed = await followProcessLogs(config, target.processId, from);
      restoreTerminal();
      if (followed.kind === "unavailable") {
        return failFlushed(`log not readable · ${followed.message}`);
      }
      say(dim(`\nrecord ended · ${followed.status} · next sequence ${followed.next}`));
    } else {
      await writeProcessLogs(config, target.processId, from, false);
      restoreTerminal();
    }
  } catch (error) {
    return failFlushed(
      `output not delivered · ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  await exitFlushed(0);
};

/**
 * `mend wait [session] [--timeout <duration>] [--process <id>] [--json]`: return once the session's
 * command has ended, with its exit code; 124 when the timeout passes first, and the command keeps
 * running. The timeout is one deadline over everything: finding the session, every read and retry,
 * and what `--json` prints, which is the last observation and never a further read.
 */
const waitCommand = async (config: CliConfig, args: ReadonlyArray<string>) => {
  chromeToStderr();
  const parsed = parseWaitArgs(args);
  if ("error" in parsed) return fail(`${parsed.error} · ${usageOf("wait")}`);
  const { session: word, timeoutMs, json, process: processPrefix } = parsed.args;
  const deadline = timeoutMs === null ? null : clock.now() + timeoutMs;
  const after = durationLine(timeoutMs ?? 0);
  const timedOut = async (
    session: SessionDto | null,
    processId: string | null,
    last: CommandDetail | null,
  ): Promise<never> => {
    say(
      session === null
        ? `${amber("·")} no session found within ${after}`
        : `${amber("·")} session ${session.id.slice(0, 8)} · still running after ${after} · the command keeps running`,
    );
    if (json && session !== null) {
      // The last observation: the process waited for, else the one that read named.
      const observed = processId ?? last?.currentAgent?.id ?? null;
      printJson(
        runJsonOf(config, session, observed, observedState(last, observed, session.status)),
      );
    }
    return exitFlushed(WAIT_TIMED_OUT);
  };
  const resolved = await beforeDeadline(
    word === null ? resolveLiveSession(config, undefined, "wait") : resolveAnySession(config, word),
    clock,
    deadline,
  );
  if (!resolved.done) return timedOut(null, null, null);
  const session = resolved.value;
  let processId: string | null = null;
  if (processPrefix !== null) {
    const read = await beforeDeadline(
      api<CommandDetail>(config, "GET", `/sessions/${session.id}`),
      clock,
      deadline,
    );
    if (!read.done) return timedOut(session, null, null);
    const picked = pickProcess(read.value, processPrefix);
    if ("error" in picked) return fail(`session ${session.id.slice(0, 8)} · ${picked.error}`);
    processId = picked.process.id ?? null;
  }
  const waited = await waitForSessionCommand(config, session.id, processId, deadline).catch(
    (error: unknown) => failFlushed(error instanceof Error ? error.message : String(error)),
  );
  if (waited.kind === "timeout") return timedOut(session, processId, waited.last);
  await exitWithCommandEnd(config, session, waited.end, json);
};

// ─── continue: pick up a pending follow-up ──────────────────────────────────

interface FollowUpDto {
  readonly id: string;
  readonly sessionId: string;
  readonly reviewSliceId: string | null;
  readonly checkpointAId: string | null;
  readonly checkpointBId: string | null;
  readonly diffDigest: string | null;
  readonly commentIds: ReadonlyArray<string>;
  readonly idempotencyKey: string | null;
  readonly instruction: string;
  readonly status: "pending" | "delivering" | "delivered" | "delivery_failed" | "superseded";
  readonly deliverySealantRunId: string | null;
  readonly deliveryError: string | null;
}

interface ProjectDetailDto {
  readonly project: ProjectDto;
  readonly sessions: ReadonlyArray<SessionDto>;
  readonly annotations: ReadonlyArray<SessionAnnotationDto>;
  /** Present when the server is worktree-aware — the capability signal. */
  readonly worktrees?: ReadonlyArray<WorktreeDto>;
}

/**
 * The second half of the review loop (plan §7.3): find the session with a
 * pending follow-up and retry the one server-owned delivery operation. The
 * server persists intent, launches, correlates membership, and finalizes.
 */
const continueSession = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const explicitSession = args.find((a) => !a.startsWith("--")) ?? null;

  let sessionId = explicitSession;
  let followUp: FollowUpDto | null = null;
  if (sessionId === null) {
    // Search the cwd's project, newest sessions first.
    const project = await findProject(config, null);
    const detail = await api<ProjectDetailDto>(config, "GET", `/projects/${project.id}`);
    for (const candidate of detail.sessions) {
      const pending = await api<FollowUpDto | null>(
        config,
        "GET",
        `/sessions/${candidate.id}/follow-up`,
      );
      if (pending !== null) {
        sessionId = candidate.id;
        followUp = pending;
        break;
      }
    }
    if (sessionId === null || followUp === null) {
      return fail("no session with a pending follow-up — send one from the review first");
    }
  } else {
    followUp = await api<FollowUpDto | null>(config, "GET", `/sessions/${sessionId}/follow-up`);
    if (followUp === null) return fail(`session ${sessionId} has no pending follow-up`);
  }

  const detail = await api<SessionDetailLiteDto>(config, "GET", `/sessions/${sessionId}`);
  const session = detail.session;
  say(`${green("✓")} follow-up for session ${dim(session.id.slice(0, 8))} · ${session.branch}`);
  say(dim("  instruction:"));
  for (const line of followUp.instruction.split("\n").slice(0, 6)) say(dim(`  │ ${line}`));
  if (followUp.instruction.split("\n").length > 6) say(dim("  │ …"));

  if (
    followUp.reviewSliceId === null ||
    followUp.checkpointAId === null ||
    followUp.checkpointBId === null ||
    followUp.diffDigest === null ||
    followUp.idempotencyKey === null
  ) {
    return fail("legacy follow-up — recreate it from a pinned Review before delivery");
  }

  const delivered = await withSpinner(
    "delivering persisted Review bundle — retries reconcile one process…",
    api<FollowUpDto>(config, "POST", `/sessions/${session.id}/follow-up/deliver`, {
      reviewSliceId: followUp.reviewSliceId,
      checkpointAId: followUp.checkpointAId,
      checkpointBId: followUp.checkpointBId,
      diffDigest: followUp.diffDigest,
      commentIds: followUp.commentIds,
      instruction: followUp.instruction,
      idempotencyKey: followUp.idempotencyKey,
    }),
  );
  if (delivered.status === "pending") {
    return fail("the session is active — the follow-up remains pending");
  }
  if (delivered.status === "delivery_failed") {
    return fail(delivered.deliveryError ?? "delivery failed before process membership finalized");
  }
  say(
    `${green("✓ recording")} · delivered to run ${delivered.deliverySealantRunId ?? "unknown"}${detachHint()}`,
  );
  say(`${cobalt("  watch")} · ${config.url}/sessions/${session.id}`);
  say("");
  await attachOrExit(config, session.id, session.harness);
  await exitAfterSessionEnd(config, session.id);
};

// ─── resume: rejoin a session — same worktree, restored harness state ───────

const ACTIVE_STATUSES = LIVE_STATUSES;

/** Whether a listed session's AGENT is live — the annotation carries its current agent process. */
const agentLiveIn = (detail: ProjectDetailDto, session: SessionDto): boolean =>
  agentIsLive(
    session,
    detail.annotations.find((annotation) => annotation.sessionId === session.id)?.currentAgent ??
      null,
  );

/**
 * Sessions are continuous work, not runs: `mend resume` rejoins one on a
 * fresh workspace — saved harness state restored, a claude resume is native
 * (conversation intact). `--with <harness>` re-opens the same work in a
 * DIFFERENT harness: the conversation crosses as a distilled opening prompt.
 */
const resumeCommand = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const withFlag = args.indexOf("--with");
  const withHarness =
    withFlag !== -1 && args[withFlag + 1] !== undefined ? String(args[withFlag + 1]) : null;
  const prefix = firstPositional(args, ["--with", "--project"]);

  const project = await findProject(config, takeFlagValue(args, "--project"));
  const detail = await api<ProjectDetailDto>(config, "GET", `/projects/${project.id}`);
  const match =
    prefix === undefined
      ? detail.sessions.find((s) => !agentLiveIn(detail, s))
      : detail.sessions.find((s) => s.id.startsWith(prefix));
  if (match === undefined) {
    return fail(
      prefix === undefined
        ? "no settled session to resume — mend status lists sessions"
        : `no session matches "${prefix}"`,
    );
  }
  if (match.importedConversationWaiting === true) return fail(waitingForFirstMessage(match));
  if (agentLiveIn(detail, match)) {
    return fail(
      `session ${match.id.slice(0, 8)} is live — attach: mend attach ${match.id.slice(0, 8)}`,
    );
  }

  say(
    `${green("✓")} resuming ${match.harness} · ${dim(match.id.slice(0, 8))}${withHarness === null ? "" : ` ${dim("as")} ${withHarness}`}`,
  );
  say(`${cobalt("  watch")} · ${config.url}/sessions/${match.id}`);
  // A formerly-protocol session (a phone pickup) resumed from a terminal must
  // come back as a TUI — the mode switch routes it there; a plain resume
  // would re-enter protocol mode with nothing to attach.
  const priorAgent =
    detail.annotations.find((annotation) => annotation.sessionId === match.id)?.currentAgent ??
    null;
  const protocolPrior = priorAgent?.kind === "agent-protocol" && withHarness === null;
  await startAndFollow(
    config,
    match.id,
    protocolPrior
      ? "reopening as a terminal — same conversation…"
      : "resuming — a fresh workspace restores the saved session state…",
    protocolPrior
      ? request<SessionDto>(config, "POST", `/sessions/${match.id}/handoff`, { to: "pty" })
      : request<SessionDto>(config, "POST", `/sessions/${match.id}/resume`, {
          harness: withHarness,
        }),
  );
  say(`${green("✓ recording")} · same worktree, conversation restored${detachHint()}`);
  say("");
  await attachOrExit(config, match.id, withHarness ?? match.harness);
  await exitAfterSessionEnd(config, match.id);
};

// ─── rejoin: one entrypoint for an outer multiplexer ────────────────────────

/**
 * Idempotent entrypoint for outer multiplexers: attach when the session is
 * live, otherwise restore and resume it before attaching. With no id, the
 * newest live session wins, falling back to the newest settled session;
 * --harness narrows the choice.
 */
const resumeForRejoin = async (config: CliConfig, sessionId: string, label: string) => {
  const outcome = await followStarting(
    config,
    sessionId,
    label,
    request<SessionDto>(config, "POST", `/sessions/${sessionId}/resume`, { harness: null }),
  );
  if (outcome.kind === "refused") {
    // Refused because it is live already (another terminal resumed it): attach to that.
    const refreshed = await api<SessionDetailLiteDto>(config, "GET", `/sessions/${sessionId}`);
    if (agentIsLive(refreshed.session, refreshed.currentAgent)) return false;
  }
  startedOrExit(config, sessionId, outcome);
  return true;
};

const rejoinCommand = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const harnessFlag = args.indexOf("--harness");
  const harness =
    harnessFlag !== -1 && args[harnessFlag + 1] !== undefined
      ? String(args[harnessFlag + 1])
      : null;
  const prefix = firstPositional(args, ["--harness"]);
  const tunnels = attachTunnels(config, args.includes("--no-tunnel"));

  const project = await findProject(config, null);
  const detail = await api<ProjectDetailDto>(config, "GET", `/projects/${project.id}`);
  const eligible = detail.sessions
    .filter((session) => harness === null || session.harness === harness)
    .toSorted((left, right) => right.createdAt.localeCompare(left.createdAt));
  const newest = eligible.find((session) => agentLiveIn(detail, session)) ?? eligible[0];
  const matches =
    prefix === undefined
      ? newest === undefined
        ? []
        : [newest]
      : eligible.filter((session) => session.id.startsWith(prefix));

  if (matches.length === 0) {
    const harnessDescription = harness === null ? "" : ` ${harness}`;
    return fail(
      prefix === undefined
        ? `no${harnessDescription} session to rejoin in project ${project.name}`
        : `no${harnessDescription} session matches "${prefix}" in project ${project.name}`,
    );
  }
  if (matches.length > 1) {
    return fail(`session prefix "${prefix}" is ambiguous — use more of the id`);
  }

  const session = matches[0];
  if (session === undefined) return fail("session selection failed");
  const alreadyLive = agentLiveIn(detail, session);
  say(
    `${green("✓")} rejoining ${sessionDisplayName(session)} · ${session.harness} ${dim(session.id.slice(0, 8))} · ${alreadyLive ? "already live" : "restoring"}`,
  );
  say(`${cobalt("  watch")} · ${config.url}/sessions/${session.id}`);

  let restored = false;
  const currentAgent =
    detail.annotations.find((annotation) => annotation.sessionId === session.id)?.currentAgent ??
    null;
  if (currentAgent?.kind === "agent-protocol") {
    // A protocol agent (a phone pickup) has no PTY to attach. Hand the session
    // off to a terminal: the TUI resumes the same provider conversation, with
    // the phone-authored turns in its scrollback.
    await startAndFollow(
      config,
      session.id,
      alreadyLive
        ? "taking over from the protocol session — same conversation…"
        : "reopening as a terminal — same conversation…",
      request<SessionDto>(config, "POST", `/sessions/${session.id}/handoff`, { to: "pty" }),
    );
    restored = true;
  } else if (!alreadyLive) {
    restored = await resumeForRejoin(
      config,
      session.id,
      "resuming — a fresh workspace restores the saved session state…",
    );
  }
  say(
    restored
      ? `${green("✓ recording")} · same worktree, conversation restored${detachHint()}`
      : `${green("✓ recording")} · attached to the live session${detachHint()}`,
  );
  await tunnels?.start(session.id);
  say("");
  let attached = await attachWithTunnels(tunnels, () =>
    attachTty(config, session.id, session.harness, 0n, undefined, {
      handleSignals: true,
    }),
  );
  if (attached.outcome === "unavailable") {
    // This attach is over and a second one follows: its refusal, if any, is said now.
    sayRawModeRefusal(attached.rawModeRefusal);
    const refreshed = await api<SessionDetailLiteDto>(config, "GET", `/sessions/${session.id}`);
    if (!agentIsLive(refreshed.session, refreshed.currentAgent)) {
      await resumeForRejoin(
        config,
        session.id,
        "session settled while attaching — restoring it once…",
      );
    }
    attached = await attachWithTunnels(tunnels, () =>
      attachTty(config, session.id, session.harness, 0n, undefined, {
        handleSignals: true,
      }),
    );
  }
  await finishAttach(config, session.id, attached);
  await exitAfterSessionEnd(config, session.id);
};

// ─── projects · sessions: the workbench at a glance ─────────────────────────

const projectRepoCommand = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const parsed = parseProjectRepoArgs(args);
  if ("error" in parsed) return fail(parsed.error);
  const work = runProjectRepo(
    {
      // The raw request, not `api`: a refusal must come back as words to print beside the override.
      api: (method, route, body) => request(config, method, route, body),
      project: (explicit) => findProject(config, explicit),
    },
    parsed.args,
  );
  try {
    const { lines } = await (parsed.args.verb === "add"
      ? withSpinner("adding the repository", work)
      : work);
    for (const line of lines) say(line);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
};

const projectsCommand = async (config: CliConfig, args: ReadonlyArray<string>) => {
  if (args[0] === "image")
    return finishAgentResult(
      await projectImageCommand(
        (method, route, body) => request(config, method, route, body),
        args.slice(1),
      ),
    );
  if (args[0] !== undefined && ["rm", "removed", "restore", "purge"].includes(args[0])) {
    const command = parseProjectRetentionArgs(args);
    if ("error" in command) return fail(command.error);
    if (command.command === "removed") {
      const rows = Schema.decodeUnknownSync(Schema.toCodecJson(Schema.Array(RemovedProject)))(
        await api<unknown>(config, "GET", "/removed-projects"),
      );
      for (const row of rows)
        say(
          `${row.id}  ${row.name} · ${row.state} · ${row.removedAt.toISOString()}${row.rights.restore ? " · Restore available" : ""}`,
        );
      if (rows.length === 0) say("No removed projects.");
      return;
    }
    const id = encodeURIComponent(command.id);
    if (command.command === "rm") {
      const result = Schema.decodeUnknownSync(Schema.toCodecJson(ProjectRemovalReport))(
        await api<unknown>(config, "DELETE", `/projects/${id}`),
      );
      return say(result.message);
    }
    if (command.command === "restore") {
      const result = Schema.decodeUnknownSync(Schema.toCodecJson(Project))(
        await api<unknown>(
          config,
          "POST",
          `/removed-projects/${id}/restore`,
          command.name === undefined ? {} : { name: command.name },
        ),
      );
      return say(`Restored ${result.name} · ${result.visibility}`);
    }
    const result = Schema.decodeUnknownSync(Schema.toCodecJson(ProjectPurgeReport))(
      await api<unknown>(config, "POST", `/removed-projects/${id}/purge`, {
        confirm: command.confirm,
      }),
    );
    return say(result.message);
  }

  const unknown = args.find((arg) => arg !== "--json");
  if (unknown !== undefined) return fail(`unknown argument ${unknown} · ${usageOf("projects")}`);
  const [projects, active] = await Promise.all([
    api<ReadonlyArray<ProjectDto>>(config, "GET", "/projects"),
    api<ReadonlyArray<SessionDto>>(config, "GET", "/sessions"),
  ]);
  const liveByProject = new Map<string, number>();
  for (const session of active) {
    liveByProject.set(session.projectId, (liveByProject.get(session.projectId) ?? 0) + 1);
  }
  // The cwd's project is marked — the same resolution mend claude|shell use.
  const here = matchProjectByCwd(projects, cwdFacts(process.cwd()));
  if (projects.length === 0) {
    say(dim("no adopted projects — mend adopt brings one in"));
    return;
  }
  const nameWidth = Math.max(...projects.map((p) => p.name.length));
  const branchWidth = Math.max(...projects.map((p) => p.defaultBranch.length));
  for (const project of projects) {
    const live = liveByProject.get(project.id) ?? 0;
    const liveLabel = live > 0 ? green(`${live} live`) : dim("—");
    const marker = project.id === here?.id ? cobalt("▸ ") : "  ";
    say(
      `${marker}${project.name.padEnd(nameWidth)}  ${dim(project.defaultBranch.padEnd(branchWidth))}  ${liveLabel}  ${dim(project.storePath)}`,
    );
  }
  if (here !== undefined) say(dim(`  ▸ ${here.name} is the cwd's project`));
};

interface ProjectBranchDto {
  readonly name: string;
  readonly sha: string;
  readonly committedAt: string;
  readonly isDefault: boolean;
}

/**
 * `mend refresh [project]`: fetch every origin branch into the project's
 * store (new sessions base on current tips), then show what it holds. The
 * project resolves like the launch commands: named, or the cwd's.
 */
const refreshCommand = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const explicit = args.find((a) => !a.startsWith("--")) ?? takeFlagValue(args, "--project");
  const project = await findProject(config, explicit ?? null);
  const branches = await api<ReadonlyArray<ProjectBranchDto>>(
    config,
    "POST",
    `/projects/${project.id}/refresh`,
  );
  say(`${green("✓")} refreshed ${project.name} ${dim(`· ${branches.length} branches`)}`);
  for (const branch of branches.slice(0, 12)) {
    const marker = branch.isDefault ? cobalt("▸ ") : "  ";
    say(
      `${marker}${branch.name}  ${dim(branch.sha.slice(0, 12))}  ${dim(branch.committedAt.slice(0, 10))}`,
    );
  }
  if (branches.length > 12) say(dim(`  … ${branches.length - 12} more`));
};

interface SessionRow {
  readonly session: SessionDto;
  readonly projectName: string;
  readonly annotation: SessionAnnotationDto | undefined;
  readonly handedOffFrom?: string;
}

interface SessionJson {
  readonly id: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly harness: string;
  readonly label: string | null;
  readonly worktree: string;
  readonly branch: string;
  readonly baseSha: string;
  readonly baseRef: string | null;
  readonly status: string;
  readonly summary: string | null;
  readonly createdAt: string;
  readonly reviewUrl: string;
  /**
   * Which Boat key the session's workspace was created on: `person` (its owner's own), the
   * organization's, or the server's; null off Boat and from older servers (SLNT-797).
   */
  readonly boatKey: BoatKeyChoice | null;
  readonly review: {
    readonly openComments: number;
    readonly totalComments: number;
    readonly pendingFollowUp: boolean;
  } | null;
  /**
   * What the executor still holds, when the server says (docs/adr/0002): pending captures,
   * bytes once sealantd reports them, refusals, a drain under way and whether it stopped moving,
   * and the line every surface shows. Null when the server says nothing.
   */
  readonly capture: {
    readonly pending: number | null;
    readonly pendingBytes: number | null;
    readonly refused: number | null;
    readonly drain: string | null;
    readonly notSaved: boolean;
    readonly line: string | null;
  } | null;
}

interface SessionsJson {
  readonly sessions: ReadonlyArray<SessionJson>;
}

/** The session's Services-hold line from its list facts; null without them or without a hold. */
const rowHold = (row: SessionRow): string | null =>
  // A workspace a stop is still saving (docs/adr/0002) reads what is left, first.
  captureLineOf(row.session) ??
  (row.annotation === undefined
    ? null
    : servicesHoldOf(row.session, row.annotation.currentAgent, row.annotation.liveServices ?? 0));

const printSessionRow = (
  row: SessionRow,
  workspaceLines: ReadonlyArray<string> = [],
  viewerId: string | null = null,
) => {
  const { session, annotation } = row;
  const live = ACTIVE_STATUSES.has(session.status);
  const status = session.status.padEnd(9);
  const facts: Array<string> = [];
  // A stop leaves Services running: a held workspace leads the facts, or the row reads as done.
  const hold = rowHold(row);
  if (hold !== null) facts.push(amber(hold));
  if (row.handedOffFrom !== undefined) facts.push(`handed off from ${row.handedOffFrom}`);
  if (session.importedConversationWaiting === true) facts.push("waiting for a first message");
  // Which key the workspace was created on (SLNT-797); a steerer's turn never moves it. The owner
  // reads their own key as theirs, as the web app says it.
  if (session.boatKey !== null && session.boatKey !== undefined) {
    const own = viewerId !== null && session.ownerUserId === viewerId;
    facts.push(boatKeyLine(session.boatKey, own ? "your" : "its owner's"));
  }
  if (session.label !== null) facts.push(session.label);
  if (annotation !== undefined && annotation.openComments > 0) {
    facts.push(amber(`${annotation.openComments} open`));
  }
  if (annotation !== undefined && annotation.pendingFollowUp)
    facts.push(amber("follow-up pending"));
  const base = session.baseRef === null ? session.baseSha.slice(0, 12) : session.baseRef;
  // The model the session was started with, as the server recorded it; nothing on older rows.
  const model =
    session.model === null || session.model === undefined
      ? ""
      : ` · ${session.model}${session.effort === null || session.effort === undefined ? "" : ` · ${session.effort}`}`;
  say(
    `${session.harness.padEnd(8)}  ${dim(session.id.slice(0, 8))}  ${live ? green(status) : dim(status)}  ${row.projectName}  ${dim(`${session.branch} · base ${base}${model}`)}${facts.length > 0 ? `  ${facts.join(dim(" · "))}` : ""}`,
  );
  // What the session says about its workspace, one line each under the row.
  for (const line of workspaceLines) say(`          ${dim(line)}`);
};

/** `mend models`: what the server lists per harness, the default marked (docs/models-audit.md). */
const modelsCommand = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const catalogs = await api<ReadonlyArray<HarnessModelCatalogDto>>(
    config,
    "GET",
    "/harnesses/models",
  );
  if (args.includes("--json")) return printJson(modelCatalogJson(catalogs));
  for (const line of modelCatalogLines(catalogs, dim)) say(line);
};

/**
 * Active sessions by default; --all sweeps every project's detail so settled
 * sessions arrive with their review facts (open comments, pending follow-up).
 */
const sessionsCommand = async (config: CliConfig, args: ReadonlyArray<string>) => {
  const all = args.includes("--all");
  // The explicitly selected legacy v2 view remains grouped by worktree.
  if (args.includes("--json=v2")) {
    const projectFlag = args.indexOf("--project");
    const projectName =
      projectFlag !== -1 && args[projectFlag + 1] !== undefined
        ? String(args[projectFlag + 1])
        : null;
    printJson(await buildWorktreesJson(config, projectName));
    return;
  }
  const json = args.includes("--json");
  const projectFlag = args.indexOf("--project");
  const projectName =
    projectFlag !== -1 && args[projectFlag + 1] !== undefined
      ? String(args[projectFlag + 1])
      : null;

  const call: ApiCall = json
    ? (method, route, body) => request(config, method, route, body)
    : boundApi(config);
  const projects = await call<ReadonlyArray<ProjectDto>>("GET", "/projects");
  const scope =
    projectName === null
      ? projects
      : projects.filter((p) => p.name === projectName || p.id === projectName);
  if (projectName !== null && scope.length === 0) {
    if (json)
      return finishAgentResult({
        status: "usage",
        error: {
          code: "project_not_found",
          message: `No adopted project has the id or name "${projectName}".`,
          fix: "Run mend projects --json and choose an existing project.",
        },
      });
    return fail(`no adopted project named "${projectName}"`);
  }

  let rows: Array<SessionRow>;
  if (all || projectName !== null || !json) {
    // --all means all: dead ends (settled, no conversation) included, which the server hides
    // otherwise for every client. The default human list reads the details too, for the facts
    // a status word cannot carry (a stopped agent's Services keeping its workspace up).
    const details = await Promise.all(
      scope.map((p) =>
        call<ProjectDetailDto>("GET", `/projects/${p.id}${all ? "?deadEnds=include" : ""}`),
      ),
    );
    const detailed = details.flatMap((detail) =>
      detail.sessions.map((session) => {
        const handoff = detail.worktrees?.find((w) => w.id === session.worktreeId)?.handoff ?? null;
        return {
          session,
          projectName: detail.project.name,
          annotation: detail.annotations.find((a) => a.sessionId === session.id),
          ...(handoff === null ? {} : { handedOffFrom: handoff.machine }),
        };
      }),
    );
    rows =
      all || projectName !== null
        ? detailed
        : detailed.filter(
            (row) => ACTIVE_STATUSES.has(row.session.status) || rowHold(row) !== null,
          );
  } else {
    const active = await call<ReadonlyArray<SessionDto>>("GET", "/sessions");
    const nameById = new Map(projects.map((p) => [p.id, p.name]));
    rows = active.map((session) => ({
      session,
      projectName: nameById.get(session.projectId) ?? session.projectId.slice(0, 8),
      annotation: undefined,
    }));
  }
  if (rows.length === 0) {
    if (json) {
      finishAgentResult({ status: "done", data: { sessions: [] } satisfies SessionsJson });
      return;
    }
    say(
      dim(all ? "no sessions" : "no active sessions — mend sessions --all includes settled ones"),
    );
    return;
  }
  rows.sort((a, b) => {
    const aLive = ACTIVE_STATUSES.has(a.session.status) ? 1 : 0;
    const bLive = ACTIVE_STATUSES.has(b.session.status) ? 1 : 0;
    if (aLive !== bLive) return bLive - aLive;
    return b.session.createdAt.localeCompare(a.session.createdAt);
  });
  if (json) {
    const payload: SessionsJson = {
      sessions: rows.map(({ session, projectName: rowProjectName, annotation }) => ({
        id: session.id,
        projectId: session.projectId,
        projectName: rowProjectName,
        harness: session.harness,
        label: session.label,
        worktree: session.worktree,
        branch: session.branch,
        baseSha: session.baseSha,
        baseRef: session.baseRef,
        status: session.status,
        summary: session.summary,
        createdAt: session.createdAt,
        reviewUrl: `${config.url.replace(/\/$/, "")}/sessions/${session.id}`,
        boatKey: session.boatKey ?? null,
        review:
          annotation === undefined
            ? null
            : {
                openComments: annotation.openComments,
                totalComments: annotation.totalComments,
                pendingFollowUp: annotation.pendingFollowUp,
              },
        capture:
          session.capturePending === undefined
            ? null
            : {
                pending: session.capturePending ?? null,
                pendingBytes: session.capturePendingBytes ?? null,
                refused: session.captureRefused ?? null,
                drain: session.captureDrain ?? null,
                notSaved: (session.captureNotSavedAt ?? null) !== null,
                line: captureLineOf(session),
              },
      })),
    };
    finishAgentResult({ status: "done", data: payload });
    return;
  }
  const workspaceLines = await workspaceLinesOf(
    config,
    rows.map((row) => row.session),
  );
  const viewerId = rows.some((row) => row.session.boatKey === "person")
    ? await viewerIdOf(config)
    : null;
  for (const row of rows) printSessionRow(row, workspaceLines.get(row.session.id), viewerId);
};

interface WorktreeJsonSession {
  readonly id: string;
  readonly harness: string;
  readonly label: string | null;
  readonly status: string;
  readonly summary: string | null;
  readonly createdAt: string;
}

interface WorktreeJson {
  readonly id: string | null;
  readonly name: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly branch: string;
  readonly baseSha: string;
  readonly baseRef: string | null;
  readonly createdAt: string;
  readonly reviewUrl: string | null;
  readonly review: {
    readonly openComments: number;
    readonly totalComments: number;
    readonly pendingFollowUp: boolean;
  } | null;
  readonly sessions: ReadonlyArray<WorktreeJsonSession>;
}

interface WorktreesJson {
  readonly version: 2;
  readonly worktrees: ReadonlyArray<WorktreeJson>;
}

/**
 * The worktree-grouped view both `mend worktrees --json` and
 * `mend sessions --json=v2` emit. Against a pre-worktree server every session
 * becomes its own pseudo worktree (`id: null`) — the envelope shape is stable
 * either way, so integrations pin on `version`, not server age.
 */
const toWorktreeJsonSession = (session: SessionDto): WorktreeJsonSession => ({
  id: session.id,
  harness: session.harness,
  label: session.label,
  status: session.status,
  summary: session.summary,
  createdAt: session.createdAt,
});

const buildWorktreesJson = async (
  config: CliConfig,
  projectName: string | null,
): Promise<WorktreesJson> => {
  const projects = await api<ReadonlyArray<ProjectDto>>(config, "GET", "/projects");
  const scope = projectName === null ? projects : projects.filter((p) => p.name === projectName);
  const details = await Promise.all(
    scope.map((p) => api<ProjectDetailDto>(config, "GET", `/projects/${p.id}`)),
  );
  const worktrees: Array<WorktreeJson> = [];
  for (const detail of details) {
    const reviewOf = (sessionIds: ReadonlySet<string>) => {
      const facts = detail.annotations.find((a) => sessionIds.has(a.sessionId));
      return facts === undefined
        ? null
        : {
            openComments: facts.openComments,
            totalComments: facts.totalComments,
            pendingFollowUp: detail.annotations.some(
              (a) => sessionIds.has(a.sessionId) && a.pendingFollowUp,
            ),
          };
    };
    const urlOf = (sessionIds: ReadonlySet<string>) => {
      const first = [...sessionIds][0];
      return first === undefined ? null : `${config.url.replace(/\/$/, "")}/sessions/${first}`;
    };
    if (detail.worktrees !== undefined) {
      for (const worktree of detail.worktrees) {
        const members = detail.sessions.filter((session) => session.worktreeId === worktree.id);
        const ids = new Set(members.map((session) => session.id));
        worktrees.push({
          id: worktree.id,
          name: worktree.name,
          projectId: detail.project.id,
          projectName: detail.project.name,
          branch: worktree.branch,
          baseSha: worktree.baseSha,
          baseRef: worktree.baseRef,
          createdAt: worktree.createdAt,
          reviewUrl: urlOf(ids),
          review: reviewOf(ids),
          sessions: members
            .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))
            .map(toWorktreeJsonSession),
        });
      }
    } else {
      for (const session of detail.sessions) {
        const ids = new Set([session.id]);
        worktrees.push({
          id: null,
          name: session.worktree,
          projectId: detail.project.id,
          projectName: detail.project.name,
          branch: session.branch,
          baseSha: session.baseSha,
          baseRef: session.baseRef,
          createdAt: session.createdAt,
          reviewUrl: urlOf(ids),
          review: reviewOf(ids),
          sessions: [toWorktreeJsonSession(session)],
        });
      }
    }
  }
  return { version: 2, worktrees };
};

/** `mend worktrees [--project <p>] [--json]` — the container-first listing; `rm` removes one. */
const worktreesCommand = async (config: CliConfig, args: ReadonlyArray<string>) => {
  if (args[0] === "rm") {
    // The raw request, not `api`: a refusal must come back as words to print beside the override.
    return worktreesRmCommand(
      {
        request: (method, route, body) => request(config, method, route, body),
        listWorktrees: async (project) => (await buildWorktreesJson(config, project)).worktrees,
        say,
        fail,
      },
      args.slice(1),
    );
  }
  const json = args.includes("--json");
  const projectFlag = args.indexOf("--project");
  const projectName =
    projectFlag !== -1 && args[projectFlag + 1] !== undefined
      ? String(args[projectFlag + 1])
      : null;
  const payload = await buildWorktreesJson(config, projectName);
  if (json) {
    printJson(payload);
    return;
  }
  if (payload.worktrees.length === 0) {
    say(dim("no worktrees yet — mend claude --name <worktree> starts one"));
    return;
  }
  for (const worktree of payload.worktrees) {
    const live = worktree.sessions.filter((session) => ACTIVE_STATUSES.has(session.status)).length;
    const facts: Array<string> = [
      `${worktree.sessions.length} session${worktree.sessions.length === 1 ? "" : "s"}`,
    ];
    if (live > 0) facts.push(green(`${live} live`));
    if (worktree.review !== null && worktree.review.openComments > 0) {
      facts.push(amber(`${worktree.review.openComments} open`));
    }
    const base = worktree.baseRef ?? worktree.baseSha.slice(0, 12);
    say(
      `${worktree.name.padEnd(24)}  ${worktree.projectName}  ${dim(`${worktree.branch} · base ${base}`)}  ${facts.join(dim(" · "))}`,
    );
    for (const session of worktree.sessions) {
      const status = session.status.padEnd(9);
      const name = session.label ?? `session ${session.id.slice(0, 8)}`;
      say(
        `  └ ${session.harness.padEnd(8)}  ${dim(session.id.slice(0, 8))}  ${ACTIVE_STATUSES.has(session.status) ? green(status) : dim(status)}  ${name}`,
      );
    }
  }
};

// ─── dashboard: the live TUI on bare `mend` ─────────────────────────────────

const hasNodeFfi = (): boolean => {
  try {
    createRequire(import.meta.url)("node:ffi");
    return true;
  } catch {
    return false;
  }
};

/**
 * The dashboard needs @opentui/core, whose Node backend binds the native
 * renderer over node:ffi — present from Node 26, and only behind
 * --experimental-ffi. Gate here and re-exec the same argv with the flag so
 * the user never types it; every other command stays on plain Node >= 22.
 */
const dashboard = async (
  config: CliConfig,
  options: { readonly openSnake?: boolean; readonly noTunnel?: boolean } = {},
) => {
  if (!process.stdout.isTTY) {
    sayPage(renderIndex());
    return;
  }
  if (!hasNodeFfi()) {
    const major = Number(process.versions.node.split(".")[0]);
    if (Number.isNaN(major) || major < 26) {
      return fail(
        `the dashboard needs Node >= 26 (node:ffi) — this is ${process.version}; every other command still works`,
      );
    }
    const rerun = spawnSync(
      process.execPath,
      ["--experimental-ffi", "--disable-warning=ExperimentalWarning", ...process.argv.slice(1)],
      { stdio: "inherit" },
    );
    process.exit(rerun.status ?? 0);
  }
  const { runDashboard } = await import("./dashboard.tsx");
  // Read apart from sharing: a bridge user in a terminal with no agent still adopts as bridge,
  // and hears from the server that no signer is connected.
  const gitAccessMode = await readGitAccessMode(config);
  const agentShare = await startShareIfBridge(config, gitAccessMode);
  // The selected session's browser Services, tunneled here while it stays selected. The
  // dashboard renders them in the session pane, so nothing prints.
  const tunnels: ServiceTunnels | null =
    options.noTunnel === true || serverIsLocal(config)
      ? null
      : createServiceTunnels({
          listServices: () => fetchServices(config),
          tunnelUrl: (serviceId) => tunnelUrlFor(config, serviceId),
          events: serverEvents(config),
        });
  try {
    await runDashboard({
      config,
      ...(options.openSnake === true ? { openSnake: true } : {}),
      autoAttach: process.env["MEND_AUTO_ATTACH"] !== "off",
      cwd: process.cwd(),
      cwdBranch: gitCurrentBranch(process.cwd()),
      api: <T>(method: "GET" | "POST" | "DELETE", route: string, body?: unknown) =>
        request<T>(config, method, route, body),
      attachTty: (sessionId: string, harness: string, processId?: string) =>
        attachTty(config, sessionId, harness, 0n, processId),
      agentShare,
      gitAccessMode,
      tunnels,
    });
  } finally {
    tunnels?.close();
    void agentShare?.close();
  }
};

// ─── entry ──────────────────────────────────────────────────────────────────

/**
 * Share this machine's ssh-agent for as long as the calling command runs —
 * only when the user's git access is bridge (mend keys mode). Their remotes
 * then sign here, and a base fetch before a worktree is created can't be
 * skipped for want of a signer. Any other mode, no agent, or an unreachable
 * server: nothing is shared. A newer share replaces an older one on the
 * server, so overlapping mend commands hand over rather than fight.
 */
const startShareIfBridge = async (
  config: CliConfig,
  savedMode?: GitAccessDto["mode"] | null,
): Promise<AgentShareHandle | null> => {
  if (agentSock() === null) return null;
  const mode = savedMode === undefined ? await readGitAccessMode(config) : savedMode;
  return mode === "bridge" ? shareThisAgent(config) : null;
};

const agentSock = (): string | null => {
  const sock = process.env["SSH_AUTH_SOCK"];
  return sock === undefined || sock === "" ? null : sock;
};

const shareThisAgent = (config: CliConfig): AgentShareHandle | null => {
  const sock = agentSock();
  return sock === null
    ? null
    : startAgentShare({
        url: () => socketUrl(config, "keys-bridge", { host: os.hostname() }),
        agentSock: sock,
      });
};

/** The caller's saved git access mode (`mend keys mode`), or null when the server could not say. */
const readGitAccessMode = async (config: CliConfig): Promise<GitAccessDto["mode"] | null> => {
  try {
    return (await request<GitAccessDto>(config, "GET", "/me/git-access")).mode;
  } catch {
    return null;
  }
};

/** Run one command under the share (see startShareIfBridge); stop it on the way out. */
const withAgentShare = async <T>(config: CliConfig, work: () => Promise<T>): Promise<T> => {
  const share = await startShareIfBridge(config);
  try {
    return await work();
  } finally {
    await share?.close();
  }
};

/** `mend help [command...]`: the index, a group, or one page. */
const helpCommand = (args: ReadonlyArray<string>) => {
  const json = args.includes("--json");
  const words = aliasedVerb(args.filter((word) => word !== "--json"));
  const doc = findCommand(words);
  const group = renderGroup(words[0] ?? "");
  const text = words.length === 0 ? renderIndex() : doc !== null ? renderCommand(doc) : group;
  if (text === null) {
    if (json)
      return finishAgentResult({
        status: "usage",
        error: {
          code: "command_not_found",
          message: `No command "${words.join(" ")}".`,
          fix: "Run mend help --json to list commands.",
        },
      });
    return fail(`no command "${words.join(" ")}" · mend help lists them`);
  }
  if (json) return finishAgentResult({ status: "done", data: { text } });
  sayPage(text);
};

/** `mend man [command...]`: the same page through man(1), or the text page without it. */
const manCommand = (words: ReadonlyArray<string>) => {
  const doc = words.length === 0 ? null : findCommand(words);
  if (words.length > 0 && doc === null) {
    return fail(`no command "${words.join(" ")}" · mend help lists them`);
  }
  const version = cliVersion();
  const page = doc === null ? renderManIndex(version) : renderManPage(doc, version);
  const file = path.join(os.tmpdir(), `mend-man-${process.pid}-${manFileName(doc)}`);
  fs.writeFileSync(file, page);
  const result = spawnSync("man", ["-l", file], { stdio: "inherit" });
  fs.rmSync(file, { force: true });
  if (result.error !== undefined || result.status !== 0) {
    sayPage(doc === null ? renderIndex() : renderCommand(doc));
  }
};

const main = async () => {
  const oldNode = nodeVersionIssue(process.version);
  if (oldNode !== null) {
    if (agentJsonRequested())
      return finishAgentResult({
        status: "failed",
        error: {
          code: "node_version",
          message: oldNode,
          fix: "Install Node.js 22.13.0 or newer, then retry.",
        },
      });
    return fail(oldNode);
  }
  quietSqliteWarning();
  // Before any request: every fetch and WebSocket goes over HTTP/1.1 (`http-client.ts`).
  useHttp1();
  const [command, ...rest] = process.argv.slice(2);
  // `mend <command> --help` (or -h) before the separator is that command's page,
  // never an argument: `mend run -- cmd --help` keeps its --help for cmd.
  const ownArgs = rest.slice(0, rest.indexOf("--") === -1 ? rest.length : rest.indexOf("--"));
  if (
    command !== undefined &&
    command !== "help" &&
    ownArgs.some((a) => a === "--help" || a === "-h")
  ) {
    return helpCommand([command, ...ownArgs.filter((a) => !a.startsWith("-"))]);
  }
  const refusal = flagRefusal(process.argv.slice(2));
  if (refusal !== null) {
    if (agentJsonRequested())
      return finishAgentResult({
        status: "usage",
        error: { code: "usage", message: refusal, fix: `Run mend help ${command ?? ""}.` },
      });
    return fail(refusal);
  }
  if (command === "help") return helpCommand(rest);
  // ACP on stdin and stdout: dispatched before anything else here can write to stdout.
  if (command === "acp" && rest[0] === "capture-checkout") {
    // The child a running `mend acp` copies the folder in: never a command a person types.
    const { acpCaptureCommand } = await import("./acp-capture.ts");
    process.exitCode = await acpCaptureCommand();
    return;
  }
  if (command === "acp") {
    // Loaded only here: the rest of the CLI never pays for Effect's platform modules.
    const { acpCommand, parseAcpArguments } = await import("./acp-command.ts");
    acpOwnsStdout = parseAcpArguments(rest)._tag === "Serve";
    const outcome = await acpCommand(rest, {
      loadLogin: () => loadConfig(),
      login: () => login(loadConfig(), []),
      version: cliVersion(),
    });
    if (outcome !== "serving") process.exitCode = outcome;
    return;
  }
  if (command === "agent" && rest[0] === "install")
    return finishAgentResult(await installAgentSkill(rest.slice(1)));
  if (command === "server") {
    if (agentJsonRequested()) return finishAgentResult(await serverJsonCommand(rest));
    const result = await serverCommand(rest);
    if (result._tag === "error") return fail(result.message);
    return;
  }
  if (command === "message") {
    process.exitCode = await messageCommand(rest, {
      connect: () => {
        const config = loadConfig();
        return {
          resolveSession: (word) =>
            resolveAnySession(config, word, request, (message) => {
              throw new Error(message);
            }),
          // A redirect after the POST is an answer: a follow-up hop's failure says nothing of the first.
          post: (route, body) => request<unknown>(config, "POST", route, body, "manual"),
          session: (sessionId) =>
            request<{
              readonly currentAgent?: unknown;
              readonly session?: { readonly settledAt?: string | null };
            }>(config, "GET", `/sessions/${encodeURIComponent(sessionId)}`),
          launchConversation: (sessionId, body) =>
            request<{ readonly id: string; readonly harness?: string; readonly status?: string }>(
              config,
              "POST",
              `/sessions/${encodeURIComponent(sessionId)}/launch`,
              body,
              "manual",
            ),
        };
      },
      readStdin: () => streamText(process.stdin),
      uuid: crypto.randomUUID,
      stdout: (text) => {
        process.stdout.write(text);
      },
      stderr: (text) => {
        process.stderr.write(text);
      },
    });
    return;
  }
  if (command === "mcp") {
    process.exitCode = await mcpServersCommand(rest, {
      connect: () => {
        const config = loadConfig();
        return { api: (method, route, body) => request(config, method, route, body) };
      },
      stdout: (text) => {
        process.stdout.write(text);
      },
      stderr: (text) => {
        process.stderr.write(text);
      },
      terminal: isTerminal(process.stdin),
      askHidden: (label) => promptHidden(label, process.stdin, process.stderr),
      readStdin: async () => {
        let text = "";
        for await (const chunk of process.stdin) text += String(chunk);
        return text;
      },
    });
    return;
  }
  if (command === "boat") {
    process.exitCode = await boatCommand(rest, {
      connect: () => {
        const config = loadConfig();
        return { api: (method, route, body) => request(config, method, route, body) };
      },
      stdout: (text) => {
        process.stdout.write(text);
      },
      stderr: (text) => {
        process.stderr.write(text);
      },
      terminal: isTerminal(process.stdin),
      askHidden: (label) => promptHidden(label, process.stdin, process.stderr),
      readStdin: () => streamText(process.stdin),
    });
    return;
  }
  if (command === "embed") {
    process.exitCode = await embedCommand(rest, {
      connect: () => {
        const config = loadConfig();
        // Signed out answers signed-out before anything else is read or asked: the registry, the
        // session's name, or the server (a plugin switches on the code).
        if (config.token === null || config.token === "")
          throw new Error("this computer has no Mend login");
        return {
          api: (method, route, body) => request(config, method, route, body),
          resolve: (word) =>
            resolveAnySession(config, word, request, (message) => {
              throw new CommandInputError(
                "session_unresolved",
                message,
                "Run mend sessions and pass a full session id.",
              );
            }),
        };
      },
      // Loaded only here: the rest of the CLI never pays for Effect's platform modules.
      registryRows: async () => (await import("./acp-command.ts")).readAcpRegistry(cliVersion()),
      stdout: (text) => {
        process.stdout.write(text);
      },
      stderr: (text) => {
        process.stderr.write(text);
      },
    });
    return;
  }
  if (command === "access-keys") {
    process.exitCode = await accessKeysCommand(rest, {
      connect: () => {
        const config = loadConfig();
        return {
          url: config.url,
          api: (method, route, body) => request(config, method, route, body),
        };
      },
      stdout: (text) => {
        process.stdout.write(text);
      },
      stderr: (text) => {
        process.stderr.write(text);
      },
      now: Date.now,
    });
    return;
  }
  if (command === "ssh" && rest[0] === "proxy") {
    let defaultServerUrl: string | null = null;
    let authHeaders: Readonly<Record<string, string>> | null = null;
    try {
      const cfg = loadConfig();
      defaultServerUrl = cfg.url;
      if (cfg.token !== null) {
        authHeaders = { authorization: `Bearer ${cfg.token}` };
      }
    } catch {
      // Unconfigured or logged-out client: `--check` exits 1 so OpenSSH uses the server gateway.
    }
    const proxyCode = await runSshProxyCommand({
      args: rest.slice(1),
      defaultServerUrl,
      configuredServerUrl: defaultServerUrl,
      authHeaders,
    });
    // Exit immediately so OpenSSH receives EOF on its ProxyCommand pipe even when stdin is open.
    process.exit(proxyCode);
  }
  if (command === "node") {
    process.exitCode = await nodeCommand(rest, {
      connect: () => {
        const config = loadConfig();
        return {
          url: config.url,
          api: (method, route, body) => request(config, method, route, body),
        };
      },
      defaultServerUrl: () => {
        try {
          return loadConfig().configuredUrl ?? loadConfig().url;
        } catch {
          return null;
        }
      },
      stdout: (text) => {
        process.stdout.write(text);
      },
      stderr: (text) => {
        process.stderr.write(text);
      },
      agentVersion: cliVersion(),
    });
    return;
  }
  if (command === "settings") {
    process.exitCode = await settingsCommand(rest, {
      connect: () => {
        const config = loadConfig();
        return {
          get: (route) => request<unknown>(config, "GET", route),
          put: (route, body) => request<unknown>(config, "PUT", route, body),
        };
      },
      stdout: (text) => {
        process.stdout.write(text);
      },
      stderr: (text) => {
        process.stderr.write(text);
      },
    });
    return;
  }
  let config: CliConfig;
  try {
    config = loadConfig();
  } catch (error) {
    if (agentJsonRequested())
      return finishAgentResult({
        status: "failed",
        error: {
          code: "config_unreadable",
          message: "The CLI configuration could not be read.",
          fix: "Repair cli.json in the Mend config directory, or use an isolated XDG_CONFIG_HOME and sign in again.",
        },
      });
    return fail(error instanceof Error ? error.message : String(error));
  }
  if (agentJsonRequested()) {
    const call: ApiCall = (method, route, body) => request(config, method, route, body);
    if (command === "login") return login(config, rest);
    if (command === "adopt") return finishAgentResult(await adoptJson(call, rest));
    if (command === "project" || (command === "projects" && rest[0] === "repo"))
      return finishAgentResult(
        await projectRepoJson(
          {
            api: call,
            project: async (explicit) => {
              const found = await resolveOnboardingProject(call, explicit);
              if (found !== null) return found;
              throw new CommandInputError(
                "project_not_found",
                "The selected project was not found.",
                "Run mend projects --json and pass an existing project id or name with --project.",
              );
            },
          },
          rest,
        ),
      );
    if (command === "projects") return finishAgentResult(await projectsJson(call, rest));
    if (command === "connect")
      return finishAgentResult(await connectJson(call, rest, localCredential));
    if (command === "git")
      return finishAgentResult(
        await withAgentShare(config, () => gitCheckCommand(call, rest.slice(1))),
      );
    if (command === "doctor" && rest.includes("--bundle"))
      return finishAgentResult({
        status: "usage",
        error: {
          code: "usage",
          message: "--json and --bundle select different doctor outputs.",
          fix: "Run mend doctor --json or mend doctor --bundle.",
        },
      });
  }
  const conversation: ConversationBoundary = {
    api: (method, route, body, signal) => request(config, method, route, body, "follow", signal),
    resolve: (word, signal) =>
      resolveAnySession(
        config,
        word,
        (target, method, route, body, redirect) =>
          request(target, method, route, body, redirect, signal),
        (message) => {
          throw new CommandInputError(
            "session_unresolved",
            message,
            "Run mend sessions and pass a full session id or an unambiguous worktree name.",
          );
        },
      ),
    url: config.url,
    readStdin: () => streamText(process.stdin),
  };
  const observation: ObservationBoundary = {
    ...conversation,
    fetchMedia: async (route, signal) => {
      const started = Date.now();
      let response: Response;
      try {
        response = await fetch(`${config.url}/api${route}`, {
          headers: config.token === null ? {} : { authorization: `Bearer ${config.token}` },
          redirect: "error",
          signal,
        });
      } catch (error) {
        throw noAnswerError(error, config.url, `GET ${route}`, Date.now() - started);
      }
      if (!response.ok) {
        const body: unknown = await response.json().catch(() => null);
        const call = `GET ${route}`;
        const failure = noteRefusal(call, response.status, failureWords(response.status, body));
        throw new MendRequestError("http", failure.words, response.status, {
          call,
          tag: failure.tag,
          body,
        });
      }
      return response;
    },
  };
  if (command === "preview") return finishAgentResult(await previewCommand(conversation, rest));
  if (command === "screen" && rest[0] === "look")
    return finishAgentResult(await screenLook(observation, rest.slice(1)));
  if (command === "proof" && rest[0] === "list")
    return finishAgentResult(await proofList(conversation, rest.slice(1)));
  if (command === "proof" && rest[0] === "get")
    return finishAgentResult(await proofGet(observation, rest.slice(1)));
  if (command === "service" && rest[0] === "list" && agentJsonRequested())
    return finishAgentResult(await serviceListJson(conversation, rest.slice(1)));
  if (command === "resource" && agentJsonRequested())
    return finishAgentResult(await resourceJson(conversation, rest, resourceLoadUpload(config)));
  if (command === "history")
    return finishAgentResult(await conversationHistory(conversation, rest));
  if (command === "change") return finishAgentResult(await changeCommand(conversation, rest));
  if (command === "diff") {
    const result = await diffCommand(conversation, rest);
    if (rest.includes("--json") || result.status !== "done") return finishAgentResult(result);
    process.stdout.write(redact(result.data.patch));
    if (result.data.truncated === true)
      process.stderr.write(
        "mend: this checkpoint patch is truncated; use --json to inspect omitted files.\n",
      );
    return;
  }
  if (command === "comment" && rest[0] === "add")
    return finishAgentResult(await commentAdd(conversation, rest.slice(1)));
  if (command === "comment" && rest[0] === "send")
    return finishAgentResult(await commentSend(conversation, rest.slice(1)));
  if (command === "land" && agentJsonRequested())
    return finishAgentResult(await withAgentShare(config, () => landJson(conversation, rest)));
  if (command === "respond")
    return finishAgentResult(await respondConversation(conversation, rest));
  if (command === "interrupt")
    return finishAgentResult(await interruptConversation(conversation, rest));
  if (command === "wait" && rest.includes("--turn"))
    return finishAgentResult(await waitConversation(conversation, rest));
  if (command === "stop" && agentJsonRequested())
    return finishAgentResult(await stopAgentJson(conversation, rest));
  if (
    (command === "claude" ||
      command === "codex" ||
      command === "pi" ||
      command === "opencode" ||
      command === "antigravity" ||
      command === "agy") &&
    (rest.includes("--conversation") || agentJsonRequested())
  )
    return finishAgentResult(
      await withAgentShare(config, () =>
        launchConversation(conversation, command === "agy" ? "antigravity" : command, rest),
      ),
    );
  switch (command) {
    case "adopt":
      return adopt(config, rest);
    case "setup-session": {
      const parsed = parseSetupSessionArgs(rest);
      if (parsed.kind === "error") return fail(parsed.message);
      return withAgentShare(config, () =>
        launch(config, parsed.agent, parsed.launchArgs, "setup", parsed.note),
      );
    }
    case "codex":
    case "claude":
    case "opencode":
    case "pi":
    case "antigravity":
    case "run":
      return withAgentShare(config, () => launch(config, command, rest));
    case "agy":
      return withAgentShare(config, () => launch(config, "antigravity", rest));
    case "logs":
      return logsCommand(config, rest);
    case "wait":
      return waitCommand(config, rest);
    case "attach":
      return withAgentShare(config, () => attach(config, rest));
    case "stop":
      return stopCommand(config, rest);
    case "move":
      return moveCommand(boundApi(config), rest, {
        spin: withSpinner,
        takeoverApi: (method, route, body) => request(config, method, route, body),
      });
    case "takeover":
      return takeoverCommand((method, route, body) => request(config, method, route, body), rest, {
        spin: withSpinner,
      });
    case "shell":
      return withAgentShare(config, () => shellCommand(config, rest));
    case "service":
      return serviceCommand(config, rest);
    case "login":
      return login(config, rest);
    case "logout":
      return logout(config, rest);
    case "uninstall":
      return uninstallCommand(config, rest);
    case "keys":
      return keysCommand(config, rest);
    case "git-author":
      return gitAuthorCommand(config, rest);
    case "agent-logins":
      return agentLoginsCommand(config, rest);
    case "dotfiles":
      return dotfilesCommand(config, rest);
    case "skills":
      return skillsCommand(config, rest);
    case "memory":
      return memoryCommand(config, rest);
    case "resource":
      return resourceCommand(
        boundApi(config),
        (explicit) => findProject(config, explicit),
        rest,
        resourceLoadUpload(config),
      );
    case "doppler": {
      const lines = await dopplerCommand(boundApi(config), rest).catch((error: unknown) =>
        fail(error instanceof Error ? error.message : String(error)),
      );
      for (const line of lines) say(line);
      return;
    }
    case "secrets":
      return secretsCommand(config, rest);
    case "accounts":
      return accountsCommand(config);
    case "connect":
      if (rest[0] === "status")
        return finishAgentResult(
          await connectJson(
            (method, route, body) => request(config, method, route, body),
            rest,
            localCredential,
          ),
        );
      return connectCommand(config, rest);
    case "git":
      return finishAgentResult(
        await withAgentShare(config, () =>
          gitCheckCommand(
            (method, route, body) => request(config, method, route, body),
            rest.slice(1),
          ),
        ),
      );
    case "pair":
      return pairCommand(rest, boundApi(config), config.url, async () => {
        // The gateway's address is an addition: a server that predates it, or a failed read,
        // leaves the code as it was.
        try {
          const machine = await request<{ readonly t3Gateway?: T3GatewayDto }>(
            config,
            "GET",
            "/machine",
          );
          return machine.t3Gateway ?? null;
        } catch {
          return null;
        }
      });
    case "invite":
      return inviteCommand(boundApi(config), config.url, rest);
    case "members":
      return membersCommand(boundApi(config));
    case "org":
      return orgCommand((method, route, body) => request(config, method, route, body), rest);
    case "folder":
      return folderCommand(boundApi(config), rest);
    case "operator":
      return operatorCommand(
        boundApi(config),
        (method, route, body) => request(config, method, route, body),
        config.url,
        rest,
      );
    case "session":
      if (rest[0] === "share") return sessionShareCommand(boundApi(config), rest.slice(1));
      if (rest[0] === "move") {
        return moveCommand(boundApi(config), rest.slice(1), {
          spin: withSpinner,
          takeoverApi: (method, route, body) => request(config, method, route, body),
        });
      }
      if (rest[0] === "takeover") {
        return takeoverCommand(
          (method, route, body) => request(config, method, route, body),
          rest.slice(1),
          { spin: withSpinner },
        );
      }
      return fail(`unknown session command "${rest[0] ?? ""}" · mend help session share`);
    case "workspace":
      return workspaceCommand(
        boundApi(config),
        (method, route, body) => request(config, method, route, body),
        rest,
      );
    // Hidden in the catalog: the installer renders its own QR through this.
    case "qr":
      return qrCommand(rest);
    case "doctor":
      if (rest.includes("--bundle")) return doctorBundle(config, rest);
      return withAgentShare(config, () =>
        doctorCommand(
          config,
          doctorLocalCredential,
          claudeGrantSecret,
          async () => {
            // The server `mend server setup` installed here, when there is one; a missing store or a
            // busy lock is nothing to say.
            try {
              return await readLocalServer(nodeServerRuntime().configDir);
            } catch {
              return null;
            }
          },
          rest.includes("--json"),
          {
            harness: takeFlagValue(rest, "--harness"),
            project: takeFlagValue(rest, "--project"),
            checkBoatKey: rest.includes("--check-boat-key"),
            api: (method, route, body) =>
              request(config, method, route, body, "follow", AbortSignal.timeout(130_000)),
          },
        ),
      );
    case "env":
      return envCommand(config, rest);
    case "ssh":
      return sshCommand(rest, boundApi(config), mendCliHome(), config.url, (prefix) =>
        resolveLiveSession(config, prefix, "ssh"),
      );
    case "completions":
      return completionsCommand(rest);
    case "__complete":
      return completeCommand(config, rest);
    case "continue":
      return continueSession(config, rest);
    case "resume":
      return withAgentShare(config, () => resumeCommand(config, rest));
    case "rejoin":
      return withAgentShare(config, () => rejoinCommand(config, rest));
    case "project":
      return projectRepoCommand(config, rest);
    case "projects":
      return rest[0] === "repo" ? projectRepoCommand(config, rest) : projectsCommand(config, rest);
    case "refresh":
      return refreshCommand(config, rest);
    case "land":
      // Bridge mode signs the push with this machine's ssh-agent, so the share runs meanwhile.
      return withAgentShare(config, () => landCommand(boundApi(config), rest));
    case "pull":
      return pullCommand(boundApi(config), download(config), rest);
    case "handoff":
      return handoffCommand(
        {
          api: boundApi(config),
          download: download(config),
          upload: upload(config),
          serverVersion: async () => (await fetchServerVersion(config.url)).version,
          launch: (sessionId, prompt) => launchHandoff(config, sessionId, prompt),
          readSession: async (sessionId) =>
            (await request<SessionDetailLiteDto>(config, "GET", `/sessions/${sessionId}`)).session,
          spin: (label, work) => withSpinner(label, work),
          serverUrl: config.url,
          accountGitAuthMode: () => readGitAccessMode(config),
          shareAgent: () => shareThisAgent(config),
        },
        rest,
      );
    case "import":
      if (rest[0] !== "t3")
        return fail(`unknown import command "${rest[0] ?? ""}" · mend help import t3`);
      process.exitCode = await importT3Command(
        {
          // Thrown, not exited: one checkout's or thread's failure is recorded and the run goes on.
          api: (method, route, body) => request(config, method, route, body),
          download: download(config),
          upload: upload(config),
          serverVersion: async () => (await fetchServerVersion(config.url)).version,
          spin: (label, work) => withSpinner(label, work),
          serverUrl: config.url,
          accountGitAuthMode: () => readGitAccessMode(config),
          shareAgent: () => shareThisAgent(config),
        },
        rest.slice(1),
      );
      return;
    case "sessions":
    case "status":
      return sessionsCommand(config, rest);
    case "models":
      return modelsCommand(config, rest);
    case "worktrees":
      return worktreesCommand(config, rest);
    case undefined:
    case "ui":
      return dashboard(config, { noTunnel: rest.includes("--no-tunnel") });
    case "snake":
      return dashboard(config, { openSnake: true, noTunnel: rest.includes("--no-tunnel") });
    case "help":
    case "--help":
    case "-h":
      return helpCommand(rest);
    case "man":
      return manCommand(rest);
    case "version":
    case "--version":
    case "-v":
      for (const line of versionLines(cliVersion(), await fetchServerVersion(config.url)))
        say(line);
      return;
    default:
      return fail(`unknown command "${command}" · mend help lists them`);
  }
};

const agentJsonRequested = (): boolean => {
  const argv = process.argv.slice(2);
  const boundary = argv.indexOf("--");
  const own = boundary === -1 ? argv : argv.slice(0, boundary);
  return (
    own.includes("--json") &&
    (findCommand(own.filter((word) => !word.startsWith("-")))?.agentContract === true ||
      own[0] === "resource")
  );
};

const finishAgentResult = (result: CommandResult<unknown>): void => {
  process.exitCode = writeCommandResult(result, (text) => {
    process.stdout.write(text);
  });
};

const errorReporter = await startCliErrorReporter();
if (errorReporter !== null) reportCrashes(errorReporter);
try {
  await main();
} catch (error) {
  if (errorReporter !== null && isUnexpectedFailure(error)) {
    errorReporter.report(error);
    await errorReporter.flush(FLUSH_MS);
  }
  if (agentJsonRequested()) finishAgentResult(requestFailure(error));
  else fail(error instanceof Error ? error.message : String(error));
}
