import * as fs from "node:fs/promises";
import * as path from "node:path";

import { nativeBootstrapArgv } from "@mend/agent-protocol";
import type {
  OrganizationSettingsRepo,
  SessionChannelTokensRepo,
  UserAgentLoginsRepo,
  AgentMemoryRepo,
  SetupRunsRepo,
  UserGitAuthorRepo,
  McpServersRepo,
  DopplerRepo,
  SessionPagesRepo,
  ServiceObservationsRepo,
  PreviewsRepo,
  WorktreeChangesRepo,
  CheckpointsRepo,
  InstanceRolesRepo,
  BoatKeysRepo,
  SkillsRepo,
  PiProfilesRepo,
  ScreensRepo,
  ReferencesRepo,
  ProjectMountsRepo,
  ProjectLinksRepo,
  FoldersRepo,
  ProjectEnvironmentRepo,
  ProjectSecretsRepo,
  ProjectClusterBindingsRepo,
  ProjectServiceRecipesRepo,
} from "@mend/db";
import {
  type SessionOutcome,
  type NewSessionProcess,
  SessionNotFoundError,
  whileAdmitted,
  SessionProcessesRepo,
  ServicesRepo,
  SessionsRepo,
  SessionRunsRepo,
  WorktreesRepo,
  ProjectsRepo,
  HotWorkspacesRepo,
  SessionHistoryRepo,
  HarnessLayoutsRepo,
  AgentConversationRepo,
  ImportedConversationsRepo,
  RemovalFencesRepo,
  OrganizationsRepo,
  SecretFilesRepo,
  UserDotfilesRepo,
  SessionRepositoriesRepo,
  ServiceForwardsRepo,
  SessionGitOpsRepo,
  type EventPublisher,
} from "@mend/db";
import {
  SessionProcessId,
  type ServiceId,
  type WorktreeId,
  SessionId,
  SealantWorkspaceId,
  SealantRunId,
  workspaceOnThisServersDocker,
  imageHasScreen,
  type AgentTurnId,
  SessionGitOpId,
  type WorkspaceImage,
} from "@mend/domain";
import {
  isLiveProcess,
  type Session,
  type SessionRun,
  isWorkspaceWakeLaunch,
  hostUserNamespacesRefusal,
  captureStatusLine,
  type HarnessLayout,
  type LinuxIdentity,
  type SessionDotfiles,
  type SessionRepository as SessionRepositoryRow,
  withPermissionDefaults,
  agentStartingWords,
  type SessionProcess,
  canSteerSession,
  sharesControl,
  canSeeProject,
  type LaunchStart,
  isLiveAgentProcess,
  currentAgentProcess,
  lastPermissionMode,
  composeProtocolArgv,
  ProtocolHarnessUnsupportedError,
  AGENT_PROCESS_KINDS,
  resumesOwnHarness,
  noResumeLine,
  PROMPTABLE_HARNESSES,
  nextTerminalLaunch,
  WAITING_TURN_STOPPED,
  holdsWorkspace,
  isWakeShell,
  foldSessionLiveness,
  type ServiceStopCause,
  MODE_SWITCH_HARNESSES,
  AgentWait,
  terminalHoldOf,
  type AgentHookReport,
  liveTerminalAgentsOf,
  agentHookTarget,
  agentSignalOf,
  nextAgentWait,
  isAgentProcessKind,
  agentPushedBranches,
  type TerminalLaunch,
  type EffortLevel,
  HARNESS_EFFORTS,
  type SessionMode,
  type PermissionMode,
  type TurnSelection,
  TERMINAL_HOOK_HARNESSES,
  agentProcessesOf,
  BOAT_LAUNCH_REFUSAL_CODES,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  asSealantUser,
  SealantPlatformError,
  forkSealantBackground,
  withSealantRequestPriority,
  type PlacedLogins,
  type PlacedLogin,
  type ProcessUser,
  type PersonSessionOptions,
  SealantClient,
  PersonLayoutPlatform,
  type WorkspaceRef,
  type PlatformRun,
} from "@mend/sealant";
import type { DeploymentConfig, SourcePolicy, DotfilesStore } from "@mend/store";
import {
  worktreePathOf,
  sessionStatePathOf,
  harnessHomePathOf,
  processStatePathOf,
  NO_SIGNER_MESSAGE,
  sshTransportArgs,
  SecretCipher,
  MendKeys,
  AgentBridge,
} from "@mend/store";
import { inOwnTrace, traced, untraced } from "@mend/telemetry";
import {
  Effect,
  Duration,
  Option,
  Stream,
  Cause,
  Fiber,
  Exit,
  Clock,
  Context,
  Layer,
  Scope,
} from "effect";

import type { AccessPolicyStore } from "../access-policy.ts";
import { AccessPolicies } from "../access-policy.ts";
import { withPrompt } from "../agent-command.ts";
import { isOutputEntry } from "../agent-start.ts";
import { LAUNCH_CLAIM_TTL_SECONDS } from "../capture-channel.ts";
import type { CaptureRuntime } from "../capture-runtime.ts";
import { CaptureDrainPolicy } from "../capture-runtime.ts";
import {
  containerTokenRefused,
  CHANNEL_TOKEN_NOT_ACCEPTED,
  CHANNEL_NOT_LIVE_HERE,
  CHANNEL_MAY_NOT_ACT,
  pickupOnly,
} from "../channel-identity.ts";
import { withClaudeSessionId } from "../claude-settings.ts";
import { withCodexLogin } from "../codex-login.ts";
import {
  conversationArgv,
  isConversationHarness,
  isForeignReasoningRefusal,
} from "../conversation-home.ts";
import { handOverFailed } from "../conversation-steps.ts";
import type { DotfilesCloner } from "../dotfiles.ts";
import { type ResolvedDotfilesArchive } from "../dotfiles.ts";
import { type Continuation } from "../end-ownership.ts";
import type { ForwardAdapter } from "../forward.ts";
import { decideGitTransport } from "../git-policy.ts";
import { parseGitRemoteCommand } from "../git-transport.ts";
import type { HarnessLayoutConfig } from "../harness-layout-steps.ts";
import {
  layoutRefused,
  SHARED_AS_BEFORE,
  type LaunchLayout,
  remoteSshRootWords,
  isAuthenticationFailure,
} from "../harness-layout-steps.ts";
import { processUserOf, UNKNOWN_IMAGE_REASON } from "../harness-layout.ts";
import {
  withCodexMemoryOff,
  withHarnessSetup,
  launchesCodex,
  CODEX_SHELL_SNAPSHOT_OFF,
  CODEX_DAEMON_OFF,
} from "../harness-seeds.ts";
import {
  hasLiveHarnessState,
  HarnessStateIOError,
  HarnessStateCommandError,
  HARNESS_HOME_MOUNT_PATH,
  HarnessStateInvalidError,
  extractTranscript,
  distillOpeningPrompt,
  nativeResumeArgv,
  readHarnessStateManifest,
  type LocatedHarnessState,
  type HarnessStateManifest,
} from "../harness-state.ts";
import { WorkspaceHostUserNamespaces } from "../host-user-namespaces.ts";
import {
  type LaunchAdmission,
  Restart,
  refusalError,
  underWayRefusal,
  refusalOf,
  agentRanIn,
} from "../launch-admission.ts";
import { LAUNCH_UNDER_WAY_WORDS } from "../launch-gate.ts";
import {
  MEND_AGENT_PROCESS_ENV,
  agentProcessRefOf,
  McpCallerUnavailableError,
} from "../mend-mcp/caller.ts";
import { PersonalMcp, mcpPersonOf } from "../mend-mcp/personal.ts";
import {
  keepHarvestedSignIns,
  signInFenceOf,
  type KeepSignInsAnswer,
} from "../mend-mcp/sign-ins.ts";
import { convertNativeSession, type ConvertedNativeSession } from "../native-convert.ts";
import { writeOpencodeLaunchSnapshot } from "../opencode-state.ts";
import { personPlacesOf } from "../person-deliveries.ts";
import { personalPlaceOf, SHARED_PLACE } from "../person-readers.ts";
import {
  type ProtocolSharedControl,
  type HandOverCheck,
  type ProtocolHostHooks,
  type RehydrateProtocolProcessInput,
  ProtocolHost,
  protocolPipeOf,
} from "../protocol-host.ts";
import { ResourceRuntime } from "../resources/runtime.ts";
import type { ResourceStatusReads } from "../resources/status-reads.ts";
import { onScreenPath, screenEnvOf } from "../screen/script.ts";
import type { ServiceHost } from "../service-host.ts";
import type { PreviewUrls } from "../service-launch.ts";
import type { SessionRepository } from "../session-repository.ts";
import {
  workspaceScriptStaging,
  SESSION_SOCKET_MOUNT_PATH,
  type AgentHookOutcome,
  type SessionSocketApi,
  SessionSocketHost,
} from "../session-socket.ts";
import { WorkspaceCaller } from "../workspace-caller.ts";
import { WorkspaceGitHooks } from "../workspace-git-hooks.ts";
import type { WorktreeReads } from "../worktree-reads.ts";
import {
  encodeRelaunchPlan,
  planIdOf,
  standbyLaunchIdOf,
  launchCancelled,
  observedOf,
  RelaunchPlan,
  readRelaunchPlan,
  pickupOwedBy,
  CaptureEvidence,
  type DrainOutcome,
} from "./capture.ts";
import { type SwitchStep, ConversationState } from "./conversation-state.ts";
import {
  LAUNCH_STOP_UNOBSERVED_SUMMARY,
  runIsGone,
  SUPERVISE_RETRY,
  CLAIMED_STANDBY_NEVER_RAN,
  CaptureDrains,
} from "./drains.ts";
import {
  LegacyBenchReadOnlyError,
  SessionNotLiveError,
  ModeSwitchUnsupportedError,
  ServiceNotFoundError,
} from "./errors.ts";
import { neverShared, Executors } from "./executors.ts";
import { SessionPrincipals } from "./principals.ts";
import {
  platformShape,
  standbyOwnerMapOf,
  withDotfilesNotApplied,
  type PersonDelivered,
  setupSkippedWords,
  type TakenAhead,
  TakenAheadRef,
  WorkspaceProvisioning,
} from "./provisioning.ts";
import {
  SessionBusyError,
  CapturesNotSavedError,
  WorkspaceRetiringError,
  LaunchCancelledError,
  LaunchRefusedError,
  LaunchStepFailedError,
  ProtocolProcessError,
  HarnessUnsupportedError,
  ModeSwitchFailedError,
  HandOverFailedError,
  isEngineRefusal,
  launchUnderWayError,
  type EngineRefusal,
} from "./refusals.ts";
import { WORKSPACE_STOP, ServiceStarts } from "./service-starts.ts";
import {
  launchUnderWay as launchUnderWayIn,
  SessionScopeRegistry,
} from "./session-scope-registry.ts";
import { SECRET_FILES_SUMMARY_PREFIX, SessionWords } from "./session-words.ts";
import { Standbys } from "./standbys.ts";
import { failureWords, onFailureOrDefect, untilRecorded } from "./unrecorded.ts";
import { isLegacyBench, WorkspaceServices } from "./workspace-services.ts";

/**
 * What the login a protocol agent runs on spends: the one written into its conversation home, or
 * else its harness's login in the home it starts in.
 */
const protocolLoginOf = (
  harness: string,
  logins: PlacedLogins | undefined,
  conversation: { readonly login: PlacedLogin | undefined } | null,
): PlacedLogin | undefined => {
  if (conversation !== null) return conversation.login;
  return harness === "claude" || harness === "codex" ? logins?.[harness] : undefined;
};

/** Whether a push's ref commands created or moved a branch (not a tag, not a delete). */
const pushedBranches = (refUpdates: ReadonlyArray<string> | null): boolean =>
  agentPushedBranches(refUpdates ?? []).length > 0;

/**
 * The session line when an opencode launch could not read what its database held before it
 * started (`opencodeLaunchSnapshot`): nothing it starts can be told apart from what was there, so
 * resuming its conversation will be refused.
 */
const OPENCODE_SNAPSHOT_MISSING =
  "opencode · could not read its conversations before it started · this session's conversation may not be resumable";

/** A harvest of MCP sign-ins the channel keeps nothing of, and why (docs/adr/0024). */
const signInsRefused = (why: string): KeepSignInsAnswer => ({ _tag: "Refused", why });

/**
 * A harness opened on a prompt, with the model and effort the session was started with
 * (docs/models-audit.md): the follow-up a stopped PTY session gets runs on the model the session
 * reports, not on whatever the harness would pick today. Flags the harness does not take are left
 * out, as `composeLaunchArgv` leaves them out.
 *
 * How a harness takes an opening prompt: `withPrompt`, whose command stays a trailing vector, so
 * Mend's MCP flags are added at the launch (`withHarnessSetup`) and never reach the process's row.
 */
export const promptArgv = (
  launch: TerminalLaunch,
  prompt: string,
  options: {
    readonly model: string | null;
    readonly effort: EffortLevel | null;
  },
): ReadonlyArray<string> | null => {
  const model = options.model === null ? [] : ["--model", options.model];
  const effort =
    options.effort === null || !(HARNESS_EFFORTS[launch.harness] ?? []).includes(options.effort)
      ? null
      : options.effort;
  const tokens = (() => {
    switch (launch.harness) {
      case "claude":
        return [...launch.argv, ...model, ...(effort === null ? [] : ["--effort", effort])];
      case "codex":
        return [
          "codex",
          ...CODEX_SHELL_SNAPSHOT_OFF,
          ...CODEX_DAEMON_OFF,
          "-c",
          "features.memories=true",
          ...launch.argv.slice(1),
          ...model,
          ...(effort === null ? [] : ["-c", `model_reasoning_effort=${effort}`]),
        ];
      case "opencode":
        return [...launch.argv, ...model, "--prompt"];
      case "pi":
        return [...launch.argv, ...model, ...(effort === null ? [] : ["--thinking", effort])];
      case "antigravity":
        return [
          ...launch.argv,
          ...model,
          ...(effort === null ? [] : ["--effort", effort]),
          "--prompt-interactive",
        ];
      default:
        return null;
    }
  })();
  return tokens === null ? null : withPrompt(tokens, prompt);
};

/**
 * The argv an open-workbench PTY actually runs. `["bash"]` is the request
 * sentinel (UI, resume paths, shell tabs), but the process launched is the
 * image's configured login shell — the user's dotfiles only load in their
 * own shell. Custom images keep bash: their contract promises only a POSIX
 * sh, and dotfiles are skipped there anyway.
 */
export const interactiveShellArgv = (image: WorkspaceImage | null): ReadonlyArray<string> => [
  image !== null && image.mode === "family" ? image.shell : "bash",
];

/**
 * Whether a launch asked for the interactive shell: the sentinel is exactly `["bash"]`. A `bash`
 * with arguments (`mend run -- bash -c '…'`) is the person's own program and runs as itself, its
 * argv untouched: swapping in the login shell ran bash scripts in zsh (RC 0.36.0-next.761).
 */
const asksInteractiveShell = (argv: ReadonlyArray<string>): boolean =>
  argv.length === 1 && argv[0] === "bash";

/**
 * What a launch starts in the workspace it opens, a fresh executor or the lease holder's it joins:
 * the session's agent, or (`hold`) its owner's login shell and nothing of an agent.
 */
type LaunchRole = "agent" | "hold";

/** One launch's terms, the same for every executor it can land in. */
export interface LaunchPlan {
  readonly role: LaunchRole;
  readonly argv: ReadonlyArray<string>;
  readonly nativeImport: ConvertedNativeSession | null;
  /**
   * The harness state a cold launch restores: absent reads the session's own, null restores none
   * (a shell tolerates a session that never harvested state).
   */
  readonly state?: LocatedHarnessState | null;
  readonly launchCorrelationId: string | null;
  /** The provider conversation the launch continues, when its caller knows it. */
  readonly resumeId: string | null;
  readonly protocolStart: LaunchStart | null;
  readonly protocolAuthor: string | null;
}

/**
 * The mode a launch puts the session in (SLNT-1235): a conversation when it starts one, a
 * terminal for any other agent launch; null for a launch that only holds the workspace.
 */
const launchModeOf = (plan: LaunchPlan): SessionMode | null =>
  plan.role !== "agent" ? null : plan.protocolStart !== null ? "conversation" : "terminal";

/** An agent launch of `argv`, with whatever else of its terms the caller knows. */
export const agentLaunch = (
  argv: ReadonlyArray<string>,
  terms: Partial<Omit<LaunchPlan, "role" | "argv">> = {},
): LaunchPlan => ({
  role: "agent",
  argv,
  nativeImport: null,
  launchCorrelationId: null,
  resumeId: null,
  protocolStart: null,
  protocolAuthor: null,
  ...terms,
});

/** What a launch records once its PTY is open, by its role (`launchRecords` in the engine). */
interface LaunchRecords {
  /** A run of the session's harness, recorded and named on the session's row. */
  readonly recordsRun: boolean;
  /** The process row, made from the one an agent launch writes. */
  readonly process: (agent: NewSessionProcess) => NewSessionProcess;
  /** What the opened process is told of its own row, which its MCP calls name. */
  readonly processEnv: (id: SessionProcessId) => Readonly<Record<string, string>>;
  /** The session once its process runs: `running`, or what the fold reads. */
  readonly opened: (sessionId: SessionId) => Effect.Effect<void, SessionNotFoundError>;
  readonly supervise: (sessionId: SessionId, sealantRunId: SealantRunId) => Effect.Effect<void>;
}

const launchOpenOptions = (input: {
  readonly pipe: boolean;
  readonly person: {
    readonly user: ProcessUser;
    readonly env: Readonly<Record<string, string>>;
  } | null;
  /** What the worktree's resources give every process (ADR 0019): beneath everything else. */
  readonly resources: Readonly<Record<string, string>>;
  readonly env: Readonly<Record<string, string>>;
}): PersonSessionOptions | undefined => {
  const env = { ...input.resources, ...input.person?.env, ...input.env };
  const options = {
    ...(input.pipe ? { mode: "pipe" as const } : {}),
    ...(input.person === null ? {} : { user: input.person.user }),
    ...(Object.keys(env).length === 0 ? {} : { env }),
  };
  return Object.keys(options).length === 0 ? undefined : options;
};

interface ConversationStart {
  readonly start: LaunchStart;
  readonly providerSessionId: string | null;
  readonly argv: ReadonlyArray<string>;
}

interface TerminalSwitch {
  readonly saved:
    | { readonly kind: "harvested"; readonly state: LocatedHarnessState }
    | { readonly kind: "latest" };
  readonly retainedWorkspace: boolean;
  readonly permissionOverride: PermissionMode | undefined;
}

const conversationStartOf = (
  session: Session,
  previous: SessionProcess,
  providerSessionId: string | null,
  selection?: TurnSelection,
): Effect.Effect<ConversationStart, SealantPlatformError | EngineRefusal> => {
  const options =
    selection === undefined
      ? previous.protocolOptions
      : {
          model: selection.model,
          effort: selection.effort,
          permissionMode: previous.protocolOptions?.permissionMode ?? "bypass",
        };
  const start: LaunchStart = {
    mode: "protocol",
    ...(options?.model === null || options?.model === undefined ? {} : { model: options.model }),
    ...(options?.effort === null || options?.effort === undefined
      ? {}
      : { effort: options.effort }),
    permissionMode: options?.permissionMode ?? "bypass",
  };
  const argv = composeProtocolArgv(session.harness, start, providerSessionId ?? undefined);
  return argv instanceof ProtocolHarnessUnsupportedError
    ? Effect.fail(
        new HandOverFailedError({
          reason: "harness-unsupported",
          message: argv.message,
          cause: argv,
        }),
      )
    : Effect.succeed({ start, providerSessionId, argv });
};

const conversationEndedMeanwhile = () =>
  Effect.fail(
    new ModeSwitchFailedError({
      reason: "conversation-not-stopped",
      message:
        "The conversation ended while the terminal was being opened · resume the session to continue",
    }),
  );

/** Where a launch into a retained executor runs, beyond the session's own current workspace. */
interface RetainedLaunch {
  /** Capture mode: the lease holder's workspace, where a join runs as one more process. */
  readonly workspace?: WorkspaceRef;
  /**
   * With `workspace`: who owns the lease holder's session, so the home it writes into is known to
   * be theirs (docs/adr/0010): a join into another person's executor receives no secret files of
   * its own there.
   */
  readonly executorOwnerUserId?: string | null;
  /**
   * A hand-over of a shared conversation (docs/adr/0016, decision 6): the next process runs as
   * `sender`, and `stop` ends the conversation's current one, beside the staging. A failure leaves
   * the session as it is: the waiting turn fails with the words.
   */
  readonly handOver?: {
    readonly sender: string;
    readonly stop: Effect.Effect<void, SealantPlatformError | EngineRefusal>;
    /** The process `stop` ends, which the conversation's take is made from. */
    readonly replacing: string | null;
    /** Asked right before the stop, after every preparation (review 2, P2-2). */
    readonly beforeStop?: Effect.Effect<boolean>;
  };
}

/**
 * A terminal launch of a session whose saved state is its own harness's continues the
 * conversation that state names. One rule for every executor a launch can land in — a fresh one
 * or a lease holder's it joins — so the process row and the harness name the same conversation.
 * A protocol launch resumes through its own handshake and is left alone.
 */
const savedConversationArgv = (
  harness: string,
  manifest: HarnessStateManifest | null,
  protocolStart: LaunchStart | null,
  argv: ReadonlyArray<string>,
): ReadonlyArray<string> =>
  manifest !== null && manifest.harness === harness && protocolStart === null
    ? nativeResumeArgv(harness, manifest.providerSessionId, argv)
    : argv;

/** How long a hand-over to a sender that failed after its stop is not tried again (review 2, P3-3). */
const HAND_OVER_BACKOFF_MS = 60_000;

/**
 * Only a report that changes the agent's wait spends from this bound: a burst of no-op reports
 * (one `PostToolUse` per tool call, subagents included) never starves the `PermissionRequest` or
 * `Stop` after it. Every write, event, push and Slack edit comes from a counted report.
 */
const AGENT_WAIT_CHANGES_PER_MINUTE = 60;

/**
 * A report reads the wait, then moves it only while the row still holds what it read. Each lost
 * move is another writer's change landing in between, so a report is read again a few times and
 * then counts as overtaken by those changes.
 */
const AGENT_WAIT_MOVE_ATTEMPTS = 3;

/**
 * How long after a terminal agent's `Stop` its transcript is read again (SLNT-1235): the harness
 * may write the turn's last line just after the hook runs, and a turn is landed only once whole.
 */
const TERMINAL_INGEST_SETTLE = Duration.seconds(3);

/**
 * The harnesses whose terminal turns Mend reads into the conversation, types messages into and
 * returns to a conversation on its own: the ones whose hooks report their waits. Antigravity
 * switches modes but has none.
 */
export const TERMINAL_TRANSCRIPT_HARNESSES: ReadonlySet<string> = TERMINAL_HOOK_HARNESSES;

/**
 * How long a session taken over in a terminal waits, once no terminal is open on it, before it
 * goes back to being a conversation (SLNT-1235). Long enough that a dropped connection the CLI
 * opens again, or a detach and a quick `mend attach`, never restarts the agent; short enough that
 * a person who closed the terminal and opened the web finds the composer back within a minute.
 */
export const TERMINAL_RETURN_GRACE = Duration.seconds(45);

/**
 * Whether the session was a conversation before this terminal agent took it over (SLNT-1235): the
 * agent before it ran as one. A session started in a terminal is never moved behind anyone's back.
 */
const tookOverConversation = (rows: ReadonlyArray<SessionProcess>, agent: SessionProcess) => {
  const agents = agentProcessesOf(rows);
  const at = agents.findIndex((row) => row.id === agent.id);
  return at > 0 && agents[at - 1]?.kind === "agent-protocol";
};

/** A failure's own words, for a session line. */
const causeWords = (cause: Cause.Cause<unknown>): string => {
  const squashed = Cause.squash(cause);
  return squashed instanceof Error ? squashed.message : String(squashed);
};

/**
 * An executor create sealant refused (a 4xx), so it made nothing under that attempt: its own
 * refusal, or Mend's words for one (a login or layout the create was refused for).
 */
const createRefused = (error: unknown): boolean =>
  error instanceof SealantPlatformError
    ? error.status !== null && error.status >= 400 && error.status < 500
    : error instanceof LaunchRefusedError && error.reason !== "no-one-to-run-as";

/** Boat workspaces sealant refused before anything ran, by sealant's code for them. */
const BOAT_REFUSED_CODES: ReadonlySet<string> = new Set(BOAT_LAUNCH_REFUSAL_CODES);

/**
 * A launch that did not start, for its session line: refused before anything ran (a login the
 * person has not connected, a layout Mend cannot run, a Boat workspace sealant refused), in a join's
 * words, failed in Boat (the Boat failure table's words), or failed.
 */
export const launchEndWords = (error: unknown): string => {
  const message = error instanceof Error ? error.message : String(error);
  const refused =
    (error instanceof LaunchRefusedError &&
      (error.reason === "person-login" || error.reason === "harness-layout")) ||
    (error instanceof SealantPlatformError && BOAT_REFUSED_CODES.has(error.code));
  if (refused) return `launch refused · ${message}`;
  if (error instanceof SealantPlatformError && error.boat !== undefined) {
    return `launch failed · ${message}`;
  }
  return `launch failed: ${message}`;
};

/** A steerer's refusal, in a steerer's words ("Connect Claude to steer this session."). */
const steerWords = (message: string) =>
  message.replace("to start a session here.", "to steer this session.");

/**
 * The harness's argv with its permission defaults, behind its first-run seed (`harness-seeds.ts`:
 * the seeds merge into the harness's own files and leave a file they cannot read as it is).
 */
const withHarnessBootstrap = (
  harness: string,
  argv: ReadonlyArray<string>,
  options: Parameters<typeof withHarnessSetup>[2],
): ReadonlyArray<string> =>
  withHarnessSetup(harness, withPermissionDefaults(harness, argv), options);

/** The key an executor create is asked under: the session, when it was asked, a nonce. */
const executorCreateKeyFor = (sessionId: SessionId, askedAt: Date) =>
  `launch:${sessionId}:${askedAt.getTime()}:${crypto.randomUUID()}`;

/** When a create under `key` was asked (`executorCreateKeyFor`); null for any other key. */
const createAskedAtOf = (key: string): Date | null => {
  const ms = Number(key.split(":")[2]);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms) : null;
};

/**
 * Said once, as a run in an executor that is not its owner's starts (docs/adr/0010 decision 3): a
 * join, or a later run of a session that joined, in the home of the person whose launch made the
 * executor. None of the owner's files is written there, and the line names them, paths only.
 */
const secretFilesWithheldWords = (
  paths: ReadonlyArray<string>,
  executorOwner: "another person" | "unknown",
) =>
  `${SECRET_FILES_SUMMARY_PREFIX} · ${paths.length} not written · ${
    executorOwner === "another person"
      ? "this workspace is another person's"
      : "Mend cannot say whose workspace this is"
  } · ${paths.map((filePath) => `~/${filePath}`).join(" · ")}`;

/** A create sealant fenced before it made anything, found with no launch asking again. */
const LAUNCH_CANCELLED_SUMMARY = "launch cancelled · nothing was created";

/**
 * A launch whose create answer was lost, whose executor Mend found by its key and drained, and
 * which then ended (terminated, or found gone): nothing runs and nothing launches (e2e8 (i)).
 */
const LAUNCH_INTERRUPTED_SUMMARY =
  "launch interrupted · the create's answer was lost · its executor ended";

/** Between two looks at whether a Stop under way has settled. */
const STOP_SETTLE_LOOK = Duration.millis(250);

/**
 * How long a Stop waits for the platform to close its agent. Past it, a Stop whose drain ends the
 * whole executor leaves the agent to that drain's terminate; any other Stop reads it as refused.
 * Either way the Stop ends and releases its hold on the drain (SLNT-111).
 */
const STOP_CLOSE_DEADLINE = Duration.seconds(30);

/**
 * An ENGINE-launched agent row — one whose transcript writes are the engine's own work. An
 * open-workbench shell (kind agent-pty, harness "shell") writes no transcripts itself; it is
 * where external agents run, never a reason for the observer to look away.
 */
export const isEngineAgentProcess = (row: SessionProcess): boolean =>
  row.kind !== "agent-external" && isAgentProcessKind(row.kind) && row.harness !== "shell";

/** An exit that is nothing but an interruption: a shutdown, not an outcome. */
const interruptedOnly = <A, E>(exit: Exit.Exit<A, E>): boolean =>
  Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause);

/**
 * A launch asked while a previous executor still has to drain: a `launch` plan when anything was
 * asked of the agent (a correlation id, a protocol start), else a plain `resume`.
 */
const relaunchPlanOf = (input: {
  readonly harness: string;
  readonly argv: ReadonlyArray<string>;
  readonly hasNativeImport: boolean;
  readonly launchCorrelationId: string | null;
  readonly start: LaunchStart | null;
  readonly author: string | null;
  readonly resumeId: string | null;
}): Exclude<RelaunchPlan, { readonly kind: "pickup" }> & { readonly id: string } => {
  const id = crypto.randomUUID();
  const resume: Extract<RelaunchPlan, { readonly kind: "resume" }> & { readonly id: string } = {
    kind: "resume",
    harness: input.argv[0] === "bash" ? "shell" : input.harness,
    id,
  };
  if (input.hasNativeImport) return resume;
  if (input.launchCorrelationId === null && input.start === null) return resume;
  return {
    kind: "launch",
    argv: [...input.argv],
    launchCorrelationId: input.launchCorrelationId ?? `relaunch:${crypto.randomUUID()}`,
    start: input.start,
    author: input.author,
    resumeId: input.resumeId,
    id,
  };
};

/**
 * The pickup a launch's plan takes over from the plan it replaces: whatever that plan owed. A
 * pickup plan this very launch is carrying out (`carrying`) is not owed again: it is this launch.
 */
const pickupTakenOver = (stored: string | null, carrying: string | undefined): string | null => {
  if (stored === null) return null;
  const plan = readRelaunchPlan(stored);
  if (plan.kind === "pickup" && planIdOf(stored) === carrying) return null;
  return pickupOwedBy(plan);
};

/** What the service yields itself, its sibling services included. */
type SessionLaunchesRequirementsNoDeps =
  | SessionScopeRegistry
  | SealantClient
  | ResourceRuntime
  | WorkspaceCaller
  | AgentConversationRepo
  | CaptureDrainPolicy
  | WorkspaceHostUserNamespaces
  | ProtocolHost
  | SessionsRepo
  | HotWorkspacesRepo
  | UserDotfilesRepo
  | WorkspaceGitHooks
  | SecretFilesRepo
  | SessionRunsRepo
  | SessionProcessesRepo
  | ServicesRepo
  | ServiceForwardsRepo
  | SessionSocketHost
  | ProjectsRepo
  | WorktreesRepo
  | RemovalFencesRepo
  | SessionHistoryRepo
  | ImportedConversationsRepo
  | SessionRepositoriesRepo
  | OrganizationsRepo
  | AccessPolicies
  | SecretCipher
  | SessionGitOpsRepo
  | MendKeys
  | AgentBridge
  | HarnessLayoutsRepo
  | PersonLayoutPlatform
  | SessionPrincipals
  | SessionWords
  | CaptureEvidence
  | Executors
  | WorkspaceProvisioning
  | Standbys
  | ConversationState
  | WorkspaceServices
  | CaptureDrains
  | ServiceStarts;
/** The infrastructure the composition root provides. */
type SessionLaunchesRequirements =
  | EventPublisher
  | SessionScopeRegistry
  | SealantClient
  | ResourceRuntime
  | WorkspaceCaller
  | AgentConversationRepo
  | CaptureDrainPolicy
  | WorkspaceHostUserNamespaces
  | ProtocolHost
  | SessionsRepo
  | HotWorkspacesRepo
  | UserDotfilesRepo
  | WorkspaceGitHooks
  | SecretFilesRepo
  | SessionRunsRepo
  | SessionProcessesRepo
  | ServicesRepo
  | ServiceForwardsRepo
  | SessionSocketHost
  | ProjectsRepo
  | WorktreesRepo
  | RemovalFencesRepo
  | SessionHistoryRepo
  | ImportedConversationsRepo
  | SessionRepositoriesRepo
  | OrganizationsRepo
  | AccessPolicies
  | SecretCipher
  | SessionGitOpsRepo
  | MendKeys
  | AgentBridge
  | HarnessLayoutsRepo
  | PersonLayoutPlatform
  | DeploymentConfig
  | OrganizationSettingsRepo
  | CaptureRuntime
  | NetworkConfig
  | SessionChannelTokensRepo
  | UserAgentLoginsRepo
  | AgentMemoryRepo
  | SetupRunsRepo
  | SessionRepository
  | UserGitAuthorRepo
  | McpServersRepo
  | DopplerRepo
  | SessionPagesRepo
  | ServiceObservationsRepo
  | PreviewsRepo
  | ServiceHost
  | WorktreeChangesRepo
  | WorktreeReads
  | CheckpointsRepo
  | SourcePolicy
  | InstanceRolesRepo
  | HarnessLayoutConfig
  | ResourceStatusReads
  | BoatKeysRepo
  | DotfilesStore
  | DotfilesCloner
  | SkillsRepo
  | PiProfilesRepo
  | ScreensRepo
  | ReferencesRepo
  | ProjectMountsRepo
  | ProjectLinksRepo
  | FoldersRepo
  | AccessPolicyStore
  | ProjectEnvironmentRepo
  | ProjectSecretsRepo
  | ProjectClusterBindingsRepo
  | ProjectServiceRecipesRepo
  | PreviewUrls
  | ForwardAdapter;
const build = Effect.gen(function* () {
  // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
  // Epoch milliseconds remain comparable with persisted records and platform timestamps.
  const clock = yield* Clock.Clock;

  const scope = yield* Effect.scope;

  // Each session's live state, locks and background fibers in this process.
  const sessionScopes = yield* SessionScopeRegistry;

  const sealant = yield* SealantClient;

  const resourceRuntime = yield* ResourceRuntime;

  // Whose platform identity a call about a workspace runs as (`workspace-caller.ts`): the
  // engine tells it when a creator is recorded, and asks it before restoring a process.
  const workspaceCaller = yield* WorkspaceCaller;

  const conversations = yield* AgentConversationRepo;

  const drainPolicy = yield* CaptureDrainPolicy;

  // Whether the host whose Docker runs the workspaces lets their Docker services start, read
  // at each launch (`launchInternal`).
  const hostUserNamespaces = yield* WorkspaceHostUserNamespaces;

  const protocolHost = yield* ProtocolHost;

  const sessions = yield* SessionsRepo;

  const hotWorkspaces = yield* HotWorkspacesRepo;

  const userDotfilesRepo = yield* UserDotfilesRepo;

  const gitHooks = yield* WorkspaceGitHooks;

  const secretFiles = yield* SecretFilesRepo;

  const sessionRuns = yield* SessionRunsRepo;

  const processes = yield* SessionProcessesRepo;

  const services = yield* ServicesRepo;

  const serviceForwards = yield* ServiceForwardsRepo;

  const socketHost = yield* SessionSocketHost;

  const projects = yield* ProjectsRepo;

  const worktreesRepo = yield* WorktreesRepo;

  const removalFences = yield* RemovalFencesRepo;

  const history = yield* SessionHistoryRepo;

  const importedConversations = yield* ImportedConversationsRepo;

  const sessionRepositories = yield* SessionRepositoriesRepo;

  const organizations = yield* OrganizationsRepo;

  const accessPolicies = yield* AccessPolicies;

  const secretCipher = yield* SecretCipher;

  const gitOps = yield* SessionGitOpsRepo;

  const mendKeys = yield* MendKeys;

  const agentBridge = yield* AgentBridge;

  // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
  // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
  // reads one row here and runs as before.
  const harnessLayouts = yield* HarnessLayoutsRepo;

  const personPlatform = yield* PersonLayoutPlatform;
  const { owned, capture, forkSessionBackground, helperStagedIn, detach, ownedSocketApi } =
    yield* SessionPrincipals;
  const {
    watchLaunchPhase,
    noteLaunchWords,
    resourceEnvOf,
    remoteSshResetLine,
    clearStaleStartSummary,
    launchLoginOfWorkspace,
    ACTIVE_STATUSES,
  } = yield* SessionWords;
  const {
    workspaceFinalFlushed,
    stopUnderWayOn,
    leaseExecutorWorkspace,
    workspaceState,
    owedBeforeRelease,
    noteExecutorResource,
    creatingExecutors,
    launchGate,
    selectedOnlyOf,
    relaunching,
    stopUnderWay,
    stoppedDuringLaunch,
    awaitWorktreeHolder,
    enterJoin,
    leaseHolderWorkspace,
    leaveJoin,
    ensureCaptureZero,
    restoredCaptureOf,
    standbyLogins,
    installDependenciesIfNeeded,
    refuseIfStoppedDuringLaunch,
    endPlannedLaunch,
    executorLaunchIdOf,
    discardSealed,
    replacing,
    stoppedDuringReplacement,
    endsAtFinal,
    deferToFinal,
    queueHeld,
    runDeferredDetached,
    captureApiFor,
    screenPasswords,
    stopTailsSettled,
  } = yield* CaptureEvidence;
  const {
    noteFirstOutput,
    agentProcessForRun,
    tryCheckpoint,
    refreshChangeHead,
    requireReplacementSender,
    settleRunsOfSettled,
    harnessStateFor,
    layoutSteps,
    opencodeLaunchSnapshot,
    createSessionRun,
    bindConversationProcess,
    renewWorkspaceLease,
    endOwnership,
    memoryLimitHitOf,
    retirementRefusalFor,
    liveHomeOwnerOf,
    flushBeforeHarvest,
    tryHarvest,
    harvestOrFail,
    redeemPickup,
    readServiceView,
    bindTransportToOrigin,
    bridgeContexts,
  } = yield* Executors;
  const {
    screenWanted,
    headHoldsPeople,
    dotfilesNotPerPerson,
    refuseWorkspaceRepositories,
    timeLaunchStep,
    provisionWorkspace,
    resolveDotfiles,
    prepareExecutor,
    bindLinkedProjects,
    applyGitAuthor,
    applyDefaultShellProfile,
    placeConvertedFiles,
    deliverToPerson,
    personDeliveryLock,
    scrubOpencodeAs,
    evictReservedSecretFiles,
    relocateHarnessHome,
    deliverSkillsToWorkspace,
    handOverAgentMemory,
    deliverAgentMemory,
    carryCodexConversations,
    withholdCodexThreads,
    deliverPiProfile,
    deliverSecretFiles,
    relinkRepositories,
    peopleLiveIn,
    withClaudeSettings,
    personalMcpFor,
    awaitBootstrap,
    conversationOf,
    undeliveredImportOf,
    startInConversation,
    prepareNativeFork,
    prepareImportedConversation,
    appendWorkspaceNote,
    displayOfLaunch,
    claudePlanFileFor,
    watchBootstrap,
    workspaceForSupportingProcess,
    startAsPerson,
    keepMcpSignIn,
    listRepositories,
    addableProjects,
    addRepository,
    sessionRepositoryOrigins,
  } = yield* WorkspaceProvisioning;
  const { drainHotWorkspace, adoptClaimedWorkspace, replanClaimedStandby } = yield* Standbys;
  const {
    OWNERS_PROCESS_ONLY,
    STEERED_AFTER_SHARING_OFF,
    recordConversationWait,
    failedHandOvers,
    activeLogins,
    steeringRefusal,
    namesFor,
    sealSessionOrigin,
    reloginAfterFailure,
    sayForeignReasoning,
    sealTurnBoundary,
    refuseSteeringAt,
    retainedWorkspaceAvailable,
    forkSelectionFor,
    agentIsLive,
    stopSessionReachOf,
    letGoForSwitch,
    probeConversation,
    sharedConversationIn,
    backfillNativeHistory,
  } = yield* ConversationState;
  const {
    closeProcessPty,
    restoreNotesOf,
    notStopped,
    stoppedAfterAll,
    markProcessExited,
    terminalClients,
    returnsPending,
    terminalClosedAt,
    terminalTypedAt,
    ingestTerminalTurns,
    controlEventsRepo,
    deliverTerminalTurns,
    noOp,
    agentWaitChanges,
    sessionDoppler,
    listServiceRecipes,
    mayRunCommand,
    addService,
    launchLoginOfProcess,
    holdingLaunch,
  } = yield* WorkspaceServices;
  const {
    settleSession,
    stopWorkspaceIfUnleased,
    observeAgentEnd,
    finishIfRecorded,
    reconcileSession,
    sweepWorkspace,
    screenProcess,
    stopWorkspaceQuietly,
    watchProcess,
    endAgentProcess,
    finishAgentProcess,
    confirmDeadExecutor,
    endDrain,
    stopShell,
  } = yield* CaptureDrains;
  const { stopServices, runServiceRecipe, runService, stopService, restartService } =
    yield* ServiceStarts;

  const ownedByProcess =
    (processId: SessionProcessId) =>
    <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      processes
        .byId(processId)
        .pipe(
          Effect.flatMap((process) =>
            process === null ? self.pipe(asSealantUser(null)) : owned(process.sessionId)(self),
          ),
        );

  const ownedByService =
    (serviceId: ServiceId) =>
    <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      services
        .byId(serviceId)
        .pipe(
          Effect.flatMap((service) =>
            service === null ? self.pipe(asSealantUser(null)) : owned(service.sessionId)(self),
          ),
        );

  /** The executor holding `worktreeId`'s lease, when a Stop is under way on it; else null. */
  const executorStopping = Effect.fnUntraced(function* (worktreeId: WorktreeId) {
    if (capture === null) return null;
    const lease = yield* capture.repo.leaseOf(worktreeId);
    if (lease === null || lease.executorId === null || lease.executorId.startsWith("mend:")) {
      return null;
    }
    const holder = yield* sessions
      .byId(SessionId.make(lease.executorId))
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    const workspaceId = holder?.sealantWorkspaceId ?? null;
    if (workspaceId === null) return null;
    const ending = yield* workspaceFinalFlushed(worktreeId, workspaceId);
    return stopUnderWayOn(workspaceId, ending) ? workspaceId : null;
  });

  /**
   * Wait, at most `wait`, for a Stop under way on the worktree's executor to settle (saved
   * and ended, or kept): a landing then reads the chain as the Stop left it, or asks the
   * executor as before. False when it has not settled in time. Asked outside the checkpoint
   * writer, which the Stop's own checkpoint needs before the executor can end.
   */
  const awaitStopSettled = Effect.fnUntraced(function* (
    worktreeId: WorktreeId,
    wait: Duration.Duration,
  ) {
    const startedAt = clock.currentTimeNanosUnsafe();
    const waitMs = Duration.toMillis(wait);
    while ((yield* executorStopping(worktreeId)) !== null) {
      if (Number(clock.currentTimeNanosUnsafe() - startedAt) / 1_000_000 >= waitMs) return false;
      yield* Effect.sleep(STOP_SETTLE_LOOK);
    }
    return true;
  });

  /**
   * A session's executor create whose answer is not on its row (`executor_create_key`): a
   * create whose answer was lost (a timeout, a restart mid-create). The key finds what it
   * made (sealant's `workspaces.findByIdempotencyKey`):
   * - `adopted`: an executor exists — it goes on the row as the session's under its launch
   *   (the key), and drains unless `drain` is false (the caller drains it itself);
   * - `reserved`: nothing is on record under the key as of the lookup — which is not proof
   *   (review 2026-09-28 (3) #21): the create may still be on its way and commit after it.
   *   The key stays, holding the worktree; a launch of the session asks the same create
   *   again under it, which can only ever make that one executor;
   * - `cancelled`: sealant fenced the key (`fenceWorkspaceCreate`): nothing is made under it
   *   now or later — the key clears, and the launch's own claim on the worktree is released
   *   when no other executor of the session can hold it;
   * - `unsupported`: the SDK cannot look (0.37.2) — ownership stays unresolved, holding the
   *   worktree and removal;
   * - `unknown`: the platform did not answer, or answered what Mend does not read — looked at
   *   again next tick.
   */
  const resolveExecutorCreate = (
    sessionId: SessionId,
    key: string,
    options?: { readonly drain?: boolean },
  ) =>
    Effect.gen(function* () {
      if (capture === null) return "gone" as const;
      const lookupFailed = (error: SealantPlatformError) =>
        Effect.logWarning("session engine: capture mode · executor create · lookup failed").pipe(
          Effect.annotateLogs({ sessionId, key, error: error.message }),
          Effect.as(null),
        );
      const found = yield* sealant.findWorkspaceByKey(key).pipe(Effect.catch(lookupFailed));
      if (found === null) return "unknown" as const;
      if (found.kind === "unsupported") return "unsupported" as const;
      if (found.kind === "unknown") {
        yield* Effect.logWarning(
          "session engine: capture mode · executor create · the lookup answered what Mend does not read · unresolved",
        ).pipe(Effect.annotateLogs({ sessionId, key, detail: found.detail }));
        return "unknown" as const;
      }
      const session = yield* sessions.byId(sessionId);
      let workspaceFound = found.kind === "found" ? found.workspaceId : null;
      if (workspaceFound === null) {
        // Nothing on record yet (or a create still open under the key). Only sealant's fence
        // makes that final: `cancelCreate` refuses a delayed original create for good.
        const fence =
          found.kind === "cancelled"
            ? ({ kind: "cancelled" } as const)
            : yield* sealant.fenceWorkspaceCreate(key).pipe(Effect.catch(lookupFailed));
        if (fence === null || fence.kind === "unknown" || fence.kind === "open") {
          return "unknown" as const;
        }
        if (fence.kind === "found") {
          workspaceFound = fence.workspaceId;
        } else if (fence.kind === "cancelled") {
          yield* sessions.clearExecutorCreate(sessionId, key);
          const lease = yield* capture.repo.leaseOf(session.worktreeId);
          // A lease bound to this very key is this create's, and the fence says nothing was
          // or will be made under it: released whatever the previous executor reads. The row's
          // own executor's lease (or an unbound one) only once that executor's end is read;
          // another launch's is not this one to free.
          const ofThisCreate = lease !== null && lease.launchId === key;
          const ofTheRowsExecutor =
            lease !== null &&
            !ofThisCreate &&
            ((lease.launchId ?? null) === null ||
              (session.sealantWorkspaceId !== null &&
                (yield* leaseExecutorWorkspace(session, lease)) === session.sealantWorkspaceId));
          const previousEnded =
            !ofTheRowsExecutor ||
            session.sealantWorkspaceId === null ||
            (yield* workspaceState(session.sealantWorkspaceId)) === "dead";
          const releasable =
            lease !== null &&
            lease.executorId === sessionId &&
            (ofThisCreate || (ofTheRowsExecutor && previousEnded));
          if (releasable) {
            if (ofTheRowsExecutor && session.sealantWorkspaceId !== null) {
              yield* owedBeforeRelease(session.sealantWorkspaceId);
            }
            yield* capture.repo.release(session.worktreeId, lease.epoch);
          }
          yield* Effect.logInfo(
            releasable
              ? "session engine: capture mode · executor create · fenced · none was made · lease released"
              : "session engine: capture mode · executor create · fenced · none was made · the lease stays · its holder's end is not confirmed",
          ).pipe(Effect.annotateLogs({ sessionId, key, epoch: lease?.epoch ?? null }));
          // Found by the reaper, with no launch asking again (a launch resolves its own key
          // with `drain: false` and goes on): a session left `starting` with no executor has
          // nothing running and nothing made — it reads so (e2e run 6).
          if (
            options?.drain !== false &&
            session.sealantWorkspaceId === null &&
            session.settledAt === null
          ) {
            yield* settleSession(sessionId, "stopped", LAUNCH_CANCELLED_SUMMARY);
          }
          return "cancelled" as const;
        } else {
          yield* Effect.logInfo(
            "session engine: capture mode · executor create · none on record yet · the key stays reserved",
          ).pipe(Effect.annotateLogs({ sessionId, key }));
          return "reserved" as const;
        }
      }
      const workspaceId = SealantWorkspaceId.make(workspaceFound);
      if (session.sealantWorkspaceId === workspaceId) {
        yield* sessions.clearExecutorCreate(sessionId, key);
        return "adopted" as const;
      }
      yield* sessions.recordAcceptedWorkspace(
        sessionId,
        workspaceId,
        createAskedAtOf(key) ?? new Date(clock.currentTimeMillisUnsafe()),
        key,
      );
      yield* workspaceCaller.recorded(workspaceId, session.ownerUserId);
      yield* noteExecutorResource(sessionId, { id: workspaceId });
      yield* Effect.logWarning(
        "session engine: capture mode · executor create · its answer was lost · the executor it made is the session's · draining it",
      ).pipe(Effect.annotateLogs({ sessionId, key, workspaceId }));
      if (options?.drain !== false) {
        yield* forkSealantBackground(
          stopWorkspaceIfUnleased(sessionId, { force: true, reason: "stop" }).pipe(
            Effect.flatMap((outcome) => settleInterruptedLaunch(sessionId, workspaceId, outcome)),
            asSealantUser(session.ownerUserId),
          ),
          scope,
        );
      }
      return "adopted" as const;
    }).pipe(
      owned(sessionId),
      // No row: nothing of that session can register any more (its row is its identity).
      Effect.catchTag("SessionNotFoundError", () => Effect.succeed("gone" as const)),
    );

  /**
   * Found by the reaper, with no launch asking again: a session left `starting` whose lost
   * create's executor was drained and then ended has nothing running and nothing launching —
   * it reads `stopped · launch interrupted · …`, never `starting` with no executor (e2e8 (i),
   * the case e2e run 6 fixed for a create that made nothing). Only once the executor's end was
   * observed (`terminated`, `gone`); one it kept reads its drain's own words. A stop the
   * platform took whose end was not observed (`stop-requested`) reads `stopping · … · stop
   * requested · end not observed yet`, and the reaper settles it once the executor is gone
   * (review 2026-09-28 (19) #2).
   */
  const settleInterruptedLaunch = (
    sessionId: SessionId,
    workspaceId: SealantWorkspaceId,
    outcome: DrainOutcome | "none",
  ) =>
    Effect.gen(function* () {
      if (outcome !== "terminated" && outcome !== "gone" && outcome !== "stop-requested") {
        return;
      }
      const session = yield* sessions.byId(sessionId);
      const awaitingEnd =
        session.status === "stopping" && session.summary === LAUNCH_STOP_UNOBSERVED_SUMMARY;
      if (
        session.settledAt !== null ||
        (session.status !== "starting" && !awaitingEnd) ||
        session.sealantWorkspaceId !== workspaceId ||
        creatingExecutors.has(sessionId) ||
        (yield* processes.listForSession(sessionId)).some(isLiveProcess)
      ) {
        return;
      }
      if (outcome === "stop-requested") {
        if (awaitingEnd) return;
        // The words first: a restart between the two writes leaves `starting` saying what was
        // observed, never `stopping` with an older run's words.
        yield* sessions.setSummary(sessionId, LAUNCH_STOP_UNOBSERVED_SUMMARY);
        yield* sessions.setStatus(sessionId, "stopping");
        yield* Effect.logWarning(
          "session engine: capture mode · executor create · its answer was lost · stop requested · end not observed yet · stopping",
        ).pipe(Effect.annotateLogs({ sessionId, workspaceId, outcome }));
        return;
      }
      yield* settleSession(sessionId, "stopped", LAUNCH_INTERRUPTED_SUMMARY);
      yield* Effect.logInfo(
        "session engine: capture mode · executor create · its answer was lost · its executor ended · stopped",
      ).pipe(Effect.annotateLogs({ sessionId, workspaceId, outcome }));
    }).pipe(Effect.catchTag("SessionNotFoundError", () => Effect.void));

  /**
   * Follow a session's run for as long as it lives, then settle it (SLNT-1393). No span covers
   * it: it runs for the session's whole life, detached from the launch that forked it
   * (`forkSealantBackground`). Following the record is untraced, one write per entry; the
   * first output and the run's end are each a trace of their own, linked to the launch.
   */
  const supervise = Effect.fnUntraced(function* (session: Session, sessionRun: SessionRun) {
    const runId = sessionRun.sealantRunId;
    const attributes = {
      "mend.session_id": session.id,
      "sealant.run_id": sessionRun.sealantRunId,
    };
    // The first output the record carries is when the agent drew its first screen: its
    // process row says so and the session line stops saying it is starting. Stamped before
    // the cursor moves past it, so a restart that resumes after it has nothing to miss.
    let firstOutputSeen = false;
    yield* sealant.recordStream(runId, { from: sessionRun.lastSeenSequence }).pipe(
      Stream.tap((entry) =>
        Effect.gen(function* () {
          if (!firstOutputSeen && isOutputEntry(entry)) {
            firstOutputSeen = true;
            yield* noteFirstOutput(session.id, sessionRun.sealantRunId, entry.occurredAt).pipe(
              inOwnTrace("mend.session.record_first_output", { attributes }),
              traced,
            );
          }
          yield* sessionRuns.saveLastSeenSequence(sessionRun.sealantRunId, entry.sequence);
          // Denormalized latest-run progress for existing list/UI contracts only. Supervision
          // never reads this session-level mirror.
          yield* sessions.saveLastSeenSequence(session.id, entry.sequence);
          yield* sessions.notifyProgress(session.id, entry.sequence, entry.summary);
        }),
      ),
      Stream.runDrain,
      // A broken stream is not a settled session — the wait below decides.
      Effect.catch((error) =>
        Effect.logWarning("session engine: record stream failed").pipe(
          Effect.annotateLogs({ sessionId: session.id, error: error.message }),
        ),
      ),
      untraced,
    );

    // Polls the run until it ends, which can be hours: untraced.
    const settled = yield* sealant.waitRun(runId).pipe(untraced);
    yield* settleSupervisedRun(session, sessionRun, settled).pipe(
      inOwnTrace("mend.session.settle_run", { attributes }),
    );
  });

  /** The supervised run ended as `settled`: record its agent's end, or settle the bare run. */
  const settleSupervisedRun = Effect.fnUntraced(function* (
    session: Session,
    sessionRun: SessionRun,
    settled: PlatformRun,
  ) {
    // The run ended, so the agent process recording it ended too. The PTY watcher races
    // this path; whichever observes the end first records it, and the other finds the row
    // already ended.
    const agentProcess = yield* agentProcessForRun(session.id, sessionRun.sealantRunId);
    // An exit sealant did not see reads -1, as the SDK's run result reads it.
    const exitCode = settled.exitCode ?? -1;
    // sealant settles an interactive session's run `completed` whatever its process exited with,
    // so the outcome reads the exit code as the PTY watcher does (`endProcess`): a launch that
    // exits non-zero is failed whichever of the two observes its end first (2026-10-05, two
    // joins that failed to start read `failed · exited with code 1` and `completed`). An
    // open-workbench shell's exit never judges the work.
    const outcome: SessionOutcome =
      settled.status !== "completed"
        ? "failed"
        : (agentProcess?.harness ?? session.harness) === "shell" || exitCode === 0
          ? "completed"
          : "failed";
    const summary = outcome === "failed" ? `harness exited with code ${exitCode}` : null;
    if (agentProcess !== null) {
      yield* observeAgentEnd(
        agentProcess,
        { how: "exited", exitCode, outcome, summary },
        finishIfRecorded(agentProcess, "turn-boundary"),
      );
      return;
    }
    // No process row of our own (a run attached from outside): the run record is the
    // only evidence, and the fold settles the session from it.
    yield* sessionRuns.settle(sessionRun.sealantRunId, outcome, summary);
    yield* reconcileSession(session.id, { sweep: false });
    const current = yield* sessions.byId(session.id).pipe(Effect.orElseSucceed(() => session));
    const currentRun = yield* sessionRuns.bySealantRunId(sessionRun.sealantRunId);
    yield* tryCheckpoint(current, "turn-boundary", {
      sealantRunId: sessionRun.sealantRunId,
      sequence: currentRun?.lastSeenSequence ?? sessionRun.lastSeenSequence,
    });
    yield* refreshChangeHead(current).pipe(Effect.ignore);
    yield* sweepWorkspace(session.id);
  });

  /**
   * Supervision lost the run for good (the control plane says it no longer exists, or the
   * supervisor died): record the failure on the process that carried it, or on the bare run
   * when no process row exists.
   */
  const failRun = (sessionId: SessionId, sealantRunId: SealantRunId, message: string) =>
    Effect.gen(function* () {
      const agentProcess = yield* agentProcessForRun(sessionId, sealantRunId);
      if (agentProcess !== null) {
        yield* observeAgentEnd(
          agentProcess,
          { how: "exited", exitCode: null, outcome: "failed", summary: message },
          finishIfRecorded(agentProcess, "turn-boundary"),
        );
        return;
      }
      yield* sessionRuns.settle(sealantRunId, "failed", message);
      yield* reconcileSession(sessionId, { sweep: false });
      yield* sweepWorkspace(sessionId);
    }).pipe(Effect.catchTag("SessionNotFoundError", () => Effect.void));

  /** Supervise a session's run for as long as this process lives. */
  const superviseExisting = (sessionId: SessionId, sealantRunId: SealantRunId) =>
    Effect.gen(function* () {
      const current = yield* sessions.byId(sessionId);
      if (current.settledAt !== null) return;
      const sessionRun = yield* sessionRuns.bySealantRunId(sealantRunId);
      if (sessionRun === null) {
        yield* settleSession(
          sessionId,
          "failed",
          `run ${sealantRunId} is missing from the session record index`,
        );
        return;
      }
      // A session with no owner has nobody to read its run as; retrying would never succeed.
      if (current.ownerUserId === null) {
        return yield* failRun(
          sessionId,
          sealantRunId,
          "this session has no owner to run as; start a new session",
        );
      }
      yield* Effect.gen(function* () {
        const process = yield* agentProcessForRun(sessionId, sealantRunId);
        yield* Effect.gen(function* () {
          // Picking the run up is a trace of its own, linked to what forked the supervisor;
          // following it, which lasts the session, is not (`supervise`).
          // The run read first: one sealant no longer knows settles the session here.
          yield* sealant.readRun(sealantRunId).pipe(
            inOwnTrace("mend.session.follow_run", {
              attributes: { "mend.session_id": sessionId, "sealant.run_id": sealantRunId },
            }),
          );
          yield* supervise(current, sessionRun);
        }).pipe(
          withSealantRequestPriority(() =>
            process?.kind === "agent-protocol"
              ? protocolHost.requestPriority(process.id)
              : "normal",
          ),
        );
      }).pipe(asSealantUser(current.ownerUserId));
    }).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("session engine: supervision interrupted; retrying").pipe(
          Effect.annotateLogs({ sessionId, error: error.message }),
        ),
      ),
      Effect.retry({
        while: (error) => error instanceof SealantPlatformError && !runIsGone(error),
        schedule: SUPERVISE_RETRY,
      }),
      Effect.catchTag("SealantPlatformError", (error) =>
        failRun(sessionId, sealantRunId, error.message),
      ),
      Effect.catchTag("SessionNotFoundError", () => Effect.void),
      Effect.catchDefect((defect) =>
        failRun(sessionId, sealantRunId, `supervision died: ${String(defect)}`),
      ),
    );

  /** One supervisor per run: attaching a run already supervised here starts no second one. */
  const forkSupervision = (sessionId: SessionId, sealantRunId: SealantRunId) =>
    forkSessionBackground(
      sessionId,
      `supervise:${sealantRunId}`,
      superviseExisting(sessionId, sealantRunId),
    );

  /**
   * What a launch records once its PTY is open, by its role, wherever it runs. An agent is a
   * run of the session's harness, named on the row, with its agent process, supervised; the
   * session reads `running`. A hold records the owner's shell in the agent's place, which the
   * row's PTY pointer makes the session's terminal, and nothing of an agent.
   */
  const launchRecords: Record<LaunchRole, LaunchRecords> = {
    agent: {
      recordsRun: true,
      process: (agent: NewSessionProcess): NewSessionProcess => agent,
      processEnv: (id: SessionProcessId) => ({ [MEND_AGENT_PROCESS_ENV]: id }),
      opened: (sessionId: SessionId) => sessions.reopen(sessionId, "running"),
      supervise: (sessionId: SessionId, sealantRunId: SealantRunId) =>
        forkSupervision(sessionId, sealantRunId).pipe(Effect.asVoid),
    },
    hold: {
      recordsRun: false,
      process: (agent: NewSessionProcess): NewSessionProcess => ({
        sessionId: agent.sessionId,
        sealantWorkspaceId: agent.sealantWorkspaceId,
        sealantSessionId: agent.sealantSessionId,
        sealantRunId: agent.sealantRunId ?? null,
        kind: "shell",
        launchCorrelationId: agent.launchCorrelationId ?? null,
        label: "shell 1",
        argv: agent.argv,
        runsAs: agent.runsAs ?? null,
      }),
      processEnv: () => ({}),
      opened: (sessionId: SessionId) =>
        reconcileSession(sessionId, { sweep: false }).pipe(Effect.asVoid),
      supervise: () => Effect.void,
    },
  };

  /**
   * The session's screen runs while the session does (ADR 0020, D7): started beside each agent
   * launched on its display, between the session's launches, and never in the launch's way. A
   * start that fails leaves the agent running and the screen ended, for its owner to retry.
   */
  const screenBesideAgent = (sessionId: SessionId) =>
    Effect.asVoid(
      forkSealantBackground(
        launchGate.runBetween(sessionId)(
          owned(sessionId)(screenProcess.startWhile(sessionId, screenWanted(sessionId))).pipe(
            inOwnTrace("mend.screen.start", { attributes: { "mend.session_id": sessionId } }),
            Effect.catch((error) =>
              Effect.logWarning("session engine: the session's screen did not start").pipe(
                Effect.annotateLogs({ sessionId, cause: error.message || error._tag }),
              ),
            ),
            Effect.asVoid,
          ),
        ),
        scope,
      ),
    );

  const launchInternalBody = Effect.fnUntraced(function* (
    sessionId: SessionId,
    requested: LaunchPlan,
  ) {
    const waking = isWorkspaceWakeLaunch(requested.launchCorrelationId);
    const plan: LaunchPlan = waking ? { ...requested, role: "hold", state: null } : requested;
    const {
      argv,
      nativeImport,
      state: stateOverride,
      launchCorrelationId,
      protocolStart,
      protocolAuthor,
      resumeId: protocolResumeId,
    } = plan;
    // Capture mode: a create of this session whose answer is not on its row holds the
    // session's ownership until it is reconciled (review 2026-09-28 (3) #5) — whoever
    // relaunches, the owning session included. Its key is asked first: an executor it made
    // goes on the row and the relaunch below drains it like any other; nothing on record
    // yet is not proof, so this launch asks the very same create again under that key (its
    // launch identity and its token with it); a platform that cannot say refuses the launch.
    let reusedCreateKey: string | null = null;
    if (capture !== null) {
      const pending = yield* sessions.executorCreateOf(sessionId);
      if (pending !== null) {
        const resolved = creatingExecutors.has(sessionId)
          ? ("in-flight" as const)
          : yield* resolveExecutorCreate(sessionId, pending, { drain: false });
        if (resolved === "reserved") reusedCreateKey = pending;
        else if (resolved !== "adopted" && resolved !== "cancelled" && resolved !== "gone") {
          const error = new SessionBusyError({
            reason: "executor-create-unresolved",
            message:
              resolved === "in-flight"
                ? "executor create in flight · this session's create has not answered yet · nothing started"
                : `executor create unresolved · the platform ${resolved === "unsupported" ? "cannot say" : "did not say"} whether this session's last create made an executor · nothing started · it may hold work not yet saved`,
          });
          yield* settleSession(sessionId, "failed", error.message).pipe(Effect.ignore);
          return yield* error;
        }
      }
    }
    if (plan.role === "agent")
      yield* requireReplacementSender(
        yield* sessions.byId(sessionId),
        protocolAuthor ?? (yield* sessions.byId(sessionId)).ownerUserId,
      ).pipe(Effect.mapError((error) => layoutRefused(error.message)));
    const session = yield* sessions.byId(sessionId);
    if (isLegacyBench(session)) {
      return yield* new LegacyBenchReadOnlyError({ sessionId });
    }
    // A launch over a settled row (a failed first attempt retried) records a new run: one
    // the settle left open takes the session's words first.
    yield* settleRunsOfSettled(sessionId);
    // A host that refuses unprivileged user namespaces stops every workspace's rootless
    // Docker service, after minutes of image build and a workspace created for nothing: the
    // launch fails here instead, before anything is built or created or any earlier workspace
    // is replaced, in doctor's words and with the fix. Read now, so a host the operator just
    // fixed launches without a restart. Only a workspace on this server's Docker runs on this
    // host's kernel; one elsewhere (a Boat VM) brings its own.
    const onThisHost = workspaceOnThisServersDocker(
      (yield* worktreesRepo.byId(session.worktreeId).pipe(Effect.orDie)).sessionRuntime,
    );
    const userNamespaces = onThisHost ? yield* hostUserNamespaces.observe() : null;
    if (userNamespaces !== null && !userNamespaces.allowed) {
      const error = new LaunchRefusedError({
        reason: "host-user-namespaces",
        message: hostUserNamespacesRefusal(userNamespaces.setting),
      });
      yield* settleSession(sessionId, "failed", `launch failed: ${error.message}`).pipe(
        Effect.ignore,
      );
      return yield* error;
    }
    const project = yield* projects.byId(session.projectId);
    const worktree = worktreePathOf(project.storePath, session.worktree);
    // A bash launch (shell session, shell resume) is an open workbench:
    // shape by what actually launches, not the session's harness identity.
    const shapedAs = argv[0] === "bash" ? "shell" : session.harness;
    const selectedOnly = yield* selectedOnlyOf(
      waking ? (plan.protocolAuthor ?? session.ownerUserId) : session.ownerUserId,
      shapedAs,
    );
    const shape = platformShape(shapedAs, selectedOnly);
    // An explicit null skips both the read and the restore (a shell
    // resume tolerates a session that never harvested state).
    const located =
      stateOverride === undefined
        ? yield* harnessStateFor(session).pipe(
            Effect.catchTag("HarnessStateNotFoundError", (error) =>
              session.sealantRunId === null ? Effect.succeed(null) : Effect.fail(error),
            ),
          )
        : stateOverride;
    const manifest = located?.manifest ?? null;
    const stateDir = located?.stateDir ?? sessionStatePathOf(project.storePath, session.id);
    // A relaunch is about to overwrite the row's workspace pointer; stop
    // the previous workspace first or it becomes unaddressable and leaks
    // until the platform TTL. Forced: leases cannot hold a workspace that
    // is being replaced. This must precede socket creation because teardown
    // removes the old socket directory.
    //
    // The id the process row and the opening turn carry; a relaunch planned below may mint one,
    // so a restart that finishes it launches and asks exactly once.
    let correlationId = launchCorrelationId;
    // Capture mode: the old executor drains first — the relaunch waits until nothing is
    // pending (the session reads `saving`), and a drain that does not save refuses the
    // relaunch and keeps the old workspace. A workspace another session's live process
    // runs in is not this session's to replace: it stays, and this launch goes cold.
    if (session.sealantWorkspaceId !== null) {
      const oldWorkspaceId = session.sealantWorkspaceId;
      const othersLive =
        capture !== null &&
        (yield* processes.listLiveForWorkspace(oldWorkspaceId)).some(
          (process) => process.sessionId !== sessionId,
        );
      if (!othersLive) {
        // Capture mode: the whole transition is durable — drain, terminate, then this launch —
        // so a restart in between finishes it (`resumeDrain`). Cleared when this launch has
        // run its course, whichever way (`launchInternal`).
        if (capture !== null) {
          const relaunch = relaunchPlanOf({
            harness: session.harness,
            argv,
            hasNativeImport: nativeImport !== null,
            launchCorrelationId,
            start: protocolStart,
            author: protocolAuthor,
            resumeId: protocolResumeId,
          });
          if (relaunch.kind === "launch") correlationId = relaunch.launchCorrelationId;
          // This launch's plan replaces what is planned (it was admitted in the gate), and
          // owes the pickup that plan owed.
          const carrying = relaunching.get(sessionId);
          const at = new Date(clock.currentTimeMillisUnsafe());
          while (true) {
            const stored = yield* sessions.relaunchOf(sessionId);
            const next = encodeRelaunchPlan({
              ...relaunch,
              pickup: pickupTakenOver(stored, carrying),
            });
            const wrote = yield* sessions.planRelaunch(sessionId, stored, next, at);
            if (wrote === "written") break;
            if (wrote === "gone") return yield* new SessionNotFoundError({ sessionId });
          }
          relaunching.set(sessionId, relaunch.id);
        }
        const outcome = yield* stopWorkspaceQuietly(sessionId, {
          force: true,
          reason: "relaunch",
        });
        if (outcome === "kept" || outcome === "discarded") {
          const drained = yield* sessions.byId(sessionId);
          const error = new CapturesNotSavedError({
            message: `${captureStatusLine(drained) ?? "not saved · workspace kept"} · the previous workspace holds captures not yet saved · resume again once it saves, or discard unsaved and stop`,
          });
          yield* settleSession(sessionId, "stopped", error.message).pipe(Effect.ignore);
          return yield* error;
        }
        // The owner stopped the session while its old executor saved: nothing relaunches.
        const planned = capture === null ? null : yield* sessions.relaunchOf(sessionId);
        if (
          capture !== null &&
          (stopUnderWay(sessionId) ||
            planned === null ||
            planIdOf(planned) !== relaunching.get(sessionId))
        ) {
          return yield* new LaunchCancelledError({
            reason: "relaunch",
            message: "stopped while the previous workspace saved · nothing relaunched",
          });
        }
      }
    }
    // The in-workspace control surface: the session's socket + helper,
    // bound AFTER old-workspace teardown but before the replacement exists
    // so the newly created directory is the one provisioning mounts.
    let socketDir = yield* socketHost
      .start(sessionId, socketApiFor(sessionId))
      .pipe(withSealantRequestPriority("normal"));
    // A failed provision settles the session — fire-and-forget launchers
    // (the web) must never strand a row in "starting" with no error. A defect too (a call
    // that throws, as an SDK refusal of Mend's own options does): only an interruption (a
    // shutdown) leaves the row for the next start.
    const settleOnFailure = <A>(effect: Effect.Effect<A, SealantPlatformError | EngineRefusal>) =>
      effect.pipe(
        Effect.tapCause((cause) =>
          Cause.hasInterruptsOnly(cause) || stoppedDuringLaunch(sessionId)
            ? Effect.void
            : settleSession(sessionId, "failed", launchEndWords(Cause.squash(cause))).pipe(
                Effect.ignore,
              ),
        ),
      );
    /** Settles the session failed after a step's failure or defect; an interruption leaves it. */
    const settleFailedUnlessInterrupted = (cause: Cause.Cause<unknown>, words: string) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : settleSession(sessionId, "failed", `${words}: ${failureWords(cause)}`).pipe(
            Effect.ignore,
          );
    // Agent launches use the session owner. A wake may name its initiating account;
    // neither borrows an account when none is recorded.
    const ownerUserId = waking ? (plan.protocolAuthor ?? session.ownerUserId) : session.ownerUserId;
    if (ownerUserId === null) {
      return yield* settleOnFailure(
        Effect.fail(
          new LaunchRefusedError({
            reason: "no-one-to-run-as",
            message: "this session has no owner to run as; start a new session",
          }),
        ),
      );
    }
    // A brand-new session may have claimed a hot workspace at provision — the
    // pre-provisioned skeleton whose id this session adopted. Adopt its live workspace and
    // skip the create entirely; a dead or half-stamped entry drains (keeping the worktree,
    // which the session owns) and the launch falls through to the cold path.
    // Per-person harness homes (docs/adr/0016, decision 14): the layout is decided before the
    // create, which commits to it. A refusal leaves nothing behind: no claim, no executor.
    // The co-located store runs as before.
    // The image the create will ask for, read only when the layout decision needs it.
    const launchImage = Effect.suspend(() => Effect.succeed(project.workspaceImage));
    const decideLayout = (layoutLaunchId: string, standby: HarnessLayout | null) =>
      capture === null
        ? Effect.succeed(SHARED_AS_BEFORE)
        : layoutSteps
            .decide({
              worktreeId: session.worktreeId,
              sessionId,
              launchId: layoutLaunchId,
              ownerUserId,
              organizationId: project.organizationId,
              harness: platformShape(session.harness).harness,
              image: launchImage,
              headHasPeople: headHoldsPeople(session.worktreeId),
              // A claimed standby's claim found this launch runs in the layout it booted
              // in, and that stands.
              ...(standby === null ? {} : { standby }),
              // Decision 1's fallback for dotfiles until the platform applies them per person.
              launcherHasDotfiles: launchImage.pipe(
                Effect.flatMap((image) => dotfilesNotPerPerson(project, image, ownerUserId)),
                Effect.map((found) => found.notApplied.length > 0),
              ),
            })
            .pipe(settleOnFailure);
    const claimedEntry =
      manifest === null && nativeImport === null ? yield* hotWorkspaces.byId(sessionId) : null;
    // A standby claimed before this check existed, or before its repositories changed, is
    // checked as a cold launch is before it runs anything: refused, it goes, worktree kept.
    if (claimedEntry !== null && claimedEntry.status === "claimed") {
      yield* refuseWorkspaceRepositories(project, ownerUserId).pipe(
        onFailureOrDefect((cause) =>
          drainHotWorkspace(claimedEntry, { keepWorktree: true }).pipe(
            Effect.andThen(
              settleSession(sessionId, "failed", `launch failed: ${failureWords(cause)}`),
            ),
            Effect.ignore,
          ),
        ),
      );
    }
    const adoptedStandby =
      claimedEntry !== null && claimedEntry.status === "claimed"
        ? yield* adoptClaimedWorkspace(claimedEntry)
        : null;
    // A claimed standby's layout, decided before anything is asked of it: its claim's
    // decision stands against what was learnt of the image since (`decide`'s `standby`).
    const standbyLayout =
      adoptedStandby !== null && claimedEntry !== null
        ? yield* decideLayout(standbyLaunchIdOf(claimedEntry.id), claimedEntry.harnessLayout)
        : null;
    // A standby serves only a launch decided in the layout it booted in (`standbyLayoutFor`).
    // A person standby's owner map is complete only for a fresh worktree of its owner's: a
    // decision for any other reason (the worktree turned person, or its head gained `people/`,
    // between the claim and now) would restore someone's saved directory under a map that
    // does not name them (review of mend#596, N1). Either way nothing has run in it yet: it
    // goes, and the launch goes on cold.
    // A standby holds every login its owner connected (`platformShape("shell")`). An owner
    // who chose their selected agent's login only after the claim, before this launch, gets
    // the narrower create: the standby goes the same way (review of mend#684, round 1).
    const standbyMismatch =
      standbyLayout !== null &&
      claimedEntry !== null &&
      (standbyLayout.layout !== claimedEntry.harnessLayout ||
        (standbyLayout.layout === "person" && standbyLayout.source !== "flag") ||
        selectedOnly);
    if (standbyMismatch && claimedEntry !== null) {
      yield* Effect.logInfo(
        selectedOnly
          ? "session engine: claimed standby holds more logins than its owner now gives · cold launch"
          : "session engine: claimed standby's layout does not serve this launch · cold launch",
      ).pipe(
        Effect.annotateLogs({
          sessionId,
          standby: claimedEntry.harnessLayout,
          decided: standbyLayout?.layout ?? null,
          source: standbyLayout?.source ?? null,
        }),
      );
      yield* drainHotWorkspace(claimedEntry, { keepWorktree: true }).pipe(Effect.ignore);
    }
    const adopted = standbyMismatch ? null : adoptedStandby;
    // An unusable standby (dead, half-stamped) was never replanned: nothing of the session's
    // is on it, so its claim is released at once rather than waited out by the cold path.
    if (capture !== null && claimedEntry !== null && adopted === null) {
      const lease = yield* capture.repo.leaseOf(session.worktreeId);
      if (
        lease !== null &&
        lease.executorId === sessionId &&
        lease.launchId === standbyLaunchIdOf(claimedEntry.id)
      ) {
        yield* capture.repo.release(session.worktreeId, lease.epoch);
        yield* Effect.logInfo(
          "session engine: capture mode · claimed standby unusable · its claim released · cold launch",
        ).pipe(Effect.annotateLogs({ sessionId, epoch: lease.epoch }));
      }
    }
    // Capture mode: one executor per worktree (ADR-0002 "The key is the worktree"). A join,
    // a sibling shell or a phone pickup runs as another process inside the lease holder's
    // executor; a launch that would need a second executor for a leased worktree is refused
    // with `worktree_leased`.
    if (capture !== null && adopted === null) {
      const waitStartedAt = clock.currentTimeMillisUnsafe();
      const waitDeadline = waitStartedAt + Duration.toMillis(drainPolicy.leaseWait);
      let holder = yield* awaitWorktreeHolder(session, reusedCreateKey, waitDeadline);
      // The join counts as in use first (`workspaceHolds`), then looks at its holder once more: a
      // drain that began before it was counted reads here, and the launch waits for it again,
      // then joins what holds the worktree or runs on a fresh executor.
      let joinedWorkspace: SealantWorkspaceId | null = null;
      while (holder.kind === "held" && joinedWorkspace === null) {
        const workspaceId = SealantWorkspaceId.make(holder.workspace.id);
        yield* enterJoin(workspaceId);
        const again = yield* leaseHolderWorkspace(session, reusedCreateKey).pipe(
          Effect.onError(() => leaveJoin(workspaceId)),
        );
        if (again.kind === "held" && again.workspace.id === holder.workspace.id) {
          joinedWorkspace = workspaceId;
          break;
        }
        yield* leaveJoin(workspaceId);
        yield* Effect.logInfo(
          `session engine: capture mode · the lease holder is ${again.kind} at the join · the launch waits`,
        ).pipe(Effect.annotateLogs({ sessionId, holderSessionId: holder.sessionId }));
        if (clock.currentTimeMillisUnsafe() >= waitDeadline) {
          holder = again;
          break;
        }
        holder = yield* awaitWorktreeHolder(session, reusedCreateKey, waitDeadline);
      }
      if (holder.kind === "held" && joinedWorkspace !== null) {
        const joinedId = joinedWorkspace;
        const holderSessionId = SessionId.make(holder.sessionId);
        yield* Effect.logInfo("session engine: capture mode · joining the lease holder").pipe(
          Effect.annotateLogs({ sessionId, holderSessionId: holder.sessionId }),
        );
        // Whose home the join runs in (docs/adr/0010): unknown reads as another person's.
        const holderOwner = yield* sessions.byId(SessionId.make(holder.sessionId)).pipe(
          Effect.map((held) => held.ownerUserId),
          Effect.orElseSucceed(() => null),
        );
        // A resume through a join opens the conversation it names, as a cold one does.
        return yield* launchInRetainedWorkspace(
          sessionId,
          {
            ...plan,
            argv: savedConversationArgv(session.harness, manifest, protocolStart, argv),
            nativeImport: null,
            launchCorrelationId: correlationId,
            resumeId:
              manifest !== null && manifest.harness === session.harness
                ? manifest.providerSessionId
                : protocolResumeId,
          },
          { workspace: holder.workspace, executorOwnerUserId: holderOwner },
        ).pipe(
          Effect.catchTag("SessionNotLiveError", (error) =>
            Effect.fail(
              new SessionBusyError({
                reason: "worktree-leased",
                message: `the lease holder's executor went away while joining: ${error.sessionId}`,
                cause: error,
              }),
            ),
          ),
          Effect.ensuring(leaveJoin(joinedId)),
          // A failed join may have kept a Stop from ending the holder's executor (it counted
          // as in use): that Stop is asked again, and it drains only what nothing holds. A join
          // that died or was interrupted may have kept it as well.
          Effect.onError(() =>
            forkSealantBackground(stopWorkspaceIfUnleased(holderSessionId), scope),
          ),
        );
      }
      if (holder.kind !== "free") {
        const message =
          holder.kind === "held"
            ? `worktree leased · session ${holder.sessionId}'s executor is saving before it ends · start again once it has`
            : holder.kind === "unreachable"
              ? `worktree leased · held by session ${holder.sessionId} under epoch ${holder.epoch} · the lease expires at ${holder.expiresAt} unless its heartbeat continues`
              : holder.kind === "ending"
                ? `worktree leased · session ${holder.sessionId}'s executor is saving before it ends · start again once it has`
                : `worktree leased · session ${holder.sessionId}'s lease lapsed under epoch ${holder.epoch} · its executor ${holder.state === "answering" ? "still answers" : "was not answered for"} · nothing stopped · it may hold work not yet saved`;
        const waitedMinutes = Math.round(
          (clock.currentTimeMillisUnsafe() - waitStartedAt) / 60_000,
        );
        const error = new SessionBusyError({
          reason: "worktree-leased",
          message: waitedMinutes >= 1 ? `${message} · waited ${waitedMinutes} min` : message,
        });
        yield* settleSession(sessionId, "failed", error.message).pipe(Effect.ignore);
        return yield* error;
      }
    }
    // Capture mode: a worktree without a chain was made before captures — attach it now,
    // so capture 0 carries its directory's current files (a claimed standby did this at
    // claim, before its lease was taken).
    if (capture !== null && adopted === null) {
      yield* ensureCaptureZero(project.id, session.worktreeId).pipe(
        Effect.mapError(
          (error) =>
            new LaunchStepFailedError({
              reason: "capture-zero-not-registered",
              message: `capture 0 could not be registered for worktree ${session.worktree}: ${error._tag === "GitError" ? error.stderr : error.message}`,
              cause: error,
            }),
        ),
        settleOnFailure,
      );
    }
    let launchClaim: { readonly epoch: number } | null = null;
    // The cold executor's launch identity, minted before its lease is claimed: the lease is
    // bound to it (cross-repo decision 11), and so are its token and its create.
    const coldLaunchKey =
      reusedCreateKey ?? executorCreateKeyFor(sessionId, new Date(clock.currentTimeMillisUnsafe()));
    let launchLayout: LaunchLayout =
      adopted !== null && standbyLayout !== null
        ? standbyLayout
        : yield* decideLayout(coldLaunchKey, null);
    // Capture mode: Mend claims the lease at launch (epoch + 1, the chain fenced in the
    // same statement) with a boot-sized TTL, bound to the launch; the executor learns the
    // epoch from its first plan and the first heartbeat brings the TTL back to the 30 s
    // cadence. The same create asked again (`reusedCreateKey`) is the same launch and keeps
    // that epoch — the executor it makes, whichever request commits, plans under it — for as
    // long as its ownership is unresolved: a claim that lapsed meanwhile is renewed under
    // its own epoch, never fenced by a new one (review 2026-09-28 (4) #14). Only a confirmed
    // cancellation or end (which releases the lease) lets a new epoch be taken.
    const reusedClaim =
      capture === null || reusedCreateKey === null
        ? null
        : yield* capture.repo.leaseOf(session.worktreeId);
    const reusedHeld =
      reusedClaim !== null &&
      reusedClaim.executorId === sessionId &&
      ((reusedClaim.launchId ?? null) === null || reusedClaim.launchId === reusedCreateKey);
    const renewedReserved =
      capture !== null &&
      adopted === null &&
      reusedClaim !== null &&
      reusedHeld &&
      !reusedClaim.live &&
      (yield* capture.repo.heartbeat(
        session.worktreeId,
        reusedClaim.epoch,
        LAUNCH_CLAIM_TTL_SECONDS,
        { executorId: sessionId, launchId: coldLaunchKey },
      ));
    if (
      capture !== null &&
      adopted === null &&
      reusedClaim !== null &&
      reusedHeld &&
      (reusedClaim.live || renewedReserved)
    ) {
      launchClaim = { epoch: reusedClaim.epoch };
    } else if (capture !== null && adopted === null) {
      launchClaim = yield* capture.repo
        .claim(session.worktreeId, sessionId, LAUNCH_CLAIM_TTL_SECONDS, coldLaunchKey)
        .pipe(
          Effect.mapError(
            () =>
              new SessionBusyError({
                reason: "worktree-leased",
                message: "worktree leased · another executor claimed it first",
              }),
          ),
          settleOnFailure,
        );
    }
    // A cold provision that failed before the platform accepted its create ran no executor:
    // the launch's own claim is released, or it would refuse the next launch of this very
    // worktree for its whole TTL. After the create, an executor may exist and keeps the lease.
    let executorCreated = false;
    // Capture mode: the executor the platform accepted is the session's at once — its
    // workspace on the row before any setup command, relocation, install or harness runs in
    // it (review 2026-09-28 #7). Whatever fails after that leaves an addressable executor that
    // holds removal and its worktree until its end is observed, and it is drained, never
    // stopped outright: it may hold work nothing else has.
    // The launch identity of the executor this launch is asking for (cross-repo decision 5):
    // set by each create before it is asked, never shared with another executor.
    let launchId: string | null = null;
    const acceptExecutor = (workspace: WorkspaceRef, launch: string) =>
      Effect.gen(function* () {
        executorCreated = true;
        if (capture === null) return;
        yield* sessions.recordAcceptedWorkspace(
          sessionId,
          SealantWorkspaceId.make(workspace.id),
          executorStartedAt,
          launch,
        );
        yield* workspaceCaller.recorded(workspace.id, ownerUserId);
        yield* noteExecutorResource(sessionId, workspace);
      });
    const abandonExecutor = (workspace: WorkspaceRef, message: string) =>
      capture === null
        ? sealant.stopWorkspace(workspace.id).pipe(Effect.ignore)
        : Effect.logWarning(
            "session engine: capture mode · the launch failed after its executor was created · draining it",
          ).pipe(
            Effect.annotateLogs({ sessionId, workspaceId: workspace.id, message }),
            Effect.andThen(
              forkSealantBackground(
                owned(sessionId)(
                  stopWorkspaceIfUnleased(sessionId, { force: true, reason: "stop" }),
                ),
                scope,
              ),
            ),
            Effect.asVoid,
          );
    // Set once the session's row names this co-located launch's workspace
    // (`recordAcceptedWorkspace`).
    let workspaceRecorded = false;
    /**
     * What an ended launch step leaves of its executor. A failure or a defect abandons it, as a
     * failed launch always has. An interruption (a shutdown) leaves an executor a row names — the
     * session's (`acceptExecutor` in capture mode, `recordAcceptedWorkspace`) or the pool's (a
     * claimed standby) — to whatever reads that row at the next start, and reaps one nothing
     * names, which would otherwise run until the platform's TTL.
     */
    const abandonAfter = (workspace: WorkspaceRef, cause: Cause.Cause<unknown>) =>
      Cause.hasInterruptsOnly(cause) && (capture !== null || adopted !== null || workspaceRecorded)
        ? Effect.void
        : abandonExecutor(workspace, failureWords(cause));
    // The key this launch's create is asked under, written on the row right before it is
    // asked (`createKey.onAsking`); null until then.
    let createKey: string | null = null;
    const releaseUnusedClaim = Effect.gen(function* () {
      if (capture === null || launchClaim === null || executorCreated) return;
      // A create asked again under a key whose earlier attempt never answered holds that
      // attempt's claim (review 2026-09-28 (5) #13): this attempt's failure says nothing of
      // the earlier one, which may still commit. The claim stays until the key resolves —
      // an executor found under it, or the platform's fence (`resolveExecutorCreate`).
      if (
        reusedCreateKey !== null &&
        (yield* sessions.executorCreateOf(sessionId)) === reusedCreateKey
      ) {
        return;
      }
      const lease = yield* capture.repo.leaseOf(session.worktreeId);
      if (lease?.executorId !== sessionId || lease.epoch !== launchClaim.epoch) return;
      yield* capture.repo.release(session.worktreeId, launchClaim.epoch);
      yield* Effect.logInfo(
        "session engine: capture mode · launch failed before any executor · lease released",
      ).pipe(Effect.annotateLogs({ sessionId, epoch: launchClaim.epoch }));
    });
    // The capture this launch's setup commands were skipped for (`prepareExecutor`): said on
    // the session line once the launch starts.
    let setupSkippedFrom: number | null = null;
    const provisionCold = (key: string) => {
      // One launch per physical executor: a fresh key, or — for a create whose answer was
      // lost and that nothing is on record for yet — the same key asked again, which can
      // only ever make that one executor. Minted before the lease is claimed for it.
      launchId = key;
      // Read after this launch's lease claim: the head the executor's plan lays down, and
      // whether the worktree binds a resource at this create.
      return Effect.all([
        restoredCaptureOf(session.worktreeId),
        resourceRuntime.bindsAny(project.id, session.worktreeId),
      ]).pipe(
        Effect.flatMap(([restoredFrom, bindsResources]) =>
          provisionColdFrom(key, restoredFrom, bindsResources),
        ),
        timeLaunchStep(sessionId, "provision"),
        Effect.tap((provisioned) =>
          Effect.sync(() => {
            setupSkippedFrom = provisioned.setupSkippedFrom;
          }),
        ),
      );
    };
    const launchWorktree = yield* worktreesRepo.byId(session.worktreeId).pipe(Effect.orDie);
    const sessionRuntime = launchWorktree.sessionRuntime;
    const provisionColdFrom = (
      key: string,
      restoredFrom: number | null,
      bindsResources: boolean,
    ) => {
      // The executor this provision's create answered with, once it has.
      let created: WorkspaceRef | null = null;
      return provisionWorkspace({
        project,
        purpose: session.purpose,
        runtime: sessionRuntime,
        accessPolicy: launchWorktree.accessPolicy,
        restoredFrom,
        ...(sessionRuntime === "boat" && !bindsResources ? { resources: "none" as const } : {}),
        sessionId,
        layout: { launch: launchLayout, worktreeId: session.worktreeId },
        socketDir,
        shape,
        ownerUserId,
        // A launch the owner stopped keeps the stop's words: its build failing afterwards
        // (stood down, or given up on) is not how the session ended.
        onFailure: (message, failure) =>
          stoppedDuringLaunch(sessionId)
            ? Effect.void
            : settleSession(
                sessionId,
                "failed",
                launchEndWords(failure === undefined ? message : failure),
              ).pipe(Effect.ignore),
        onCreated: (workspace) =>
          Effect.suspend(() => {
            created = workspace;
            return acceptExecutor(workspace, key);
          }),
        abandon: abandonExecutor,
        launchId: key,
        watchCreate: watchLaunchPhase(sessionId),
        ...(waking ? {} : { warmHarness: session.harness }),
        ...(capture === null
          ? {}
          : {
              createKey: {
                key,
                onAsking: Effect.gen(function* () {
                  creatingExecutors.add(sessionId);
                  yield* sessions.recordExecutorCreate(sessionId, key);
                  createKey = key;
                }),
              },
            }),
      }).pipe(
        // A defect too: the claim or the key is released or resolved as after any failure. An
        // interruption (a shutdown) leaves both as the row says, for the next start: the claim
        // lapses with its TTL and a key asked is resolved by the platform's fence.
        onFailureOrDefect((cause) => {
          const error = Cause.findErrorOption(cause);
          return createKey === null || executorCreated
            ? releaseUnusedClaim
            : // The create was asked and did not answer with a workspace. A refusal (4xx)
              // made none under THIS attempt; anything else may have made one Mend has not
              // seen. A key asked again after an earlier attempt that never answered stays
              // reserved whatever this attempt heard (review 2026-09-28 (5) #13): a
              // refusal — a validation sealant runs before its idempotent replay, an access
              // check — disproves nothing of that earlier request, which may still commit.
              // Only an executor found under the key or the platform's fence releases it.
              Option.isSome(error) && createRefused(error.value)
              ? createKey === reusedCreateKey
                ? Effect.logWarning(
                    "session engine: capture mode · executor create · asked again and refused · the earlier attempt is still unresolved · the key stays reserved",
                  ).pipe(
                    Effect.annotateLogs({
                      sessionId,
                      key: createKey,
                      status:
                        error.value._tag === "SealantPlatformError" ? error.value.status : null,
                      error: error.value.message,
                    }),
                  )
                : sessions
                    .clearExecutorCreate(sessionId, createKey)
                    .pipe(Effect.andThen(releaseUnusedClaim))
              : resolveExecutorCreate(sessionId, createKey).pipe(Effect.asVoid);
        }),
        // A provision that failed after its create answered abandons the executor itself
        // (`stop`). One that died or was interrupted there would leave it running.
        Effect.onError((cause) => {
          const workspace = created;
          return workspace === null || Option.isSome(Cause.findErrorOption(cause))
            ? Effect.void
            : abandonAfter(workspace, cause);
        }),
        Effect.ensuring(Effect.sync(() => creatingExecutors.delete(sessionId))),
      );
    };
    // What the platform's cap counts from: a claimed standby's own creation (it has been
    // running since it warmed), else the moment before the create — never later than the
    // executor's real start.
    let executorStartedAt =
      adopted !== null && claimedEntry !== null
        ? claimedEntry.createdAt
        : new Date(clock.currentTimeMillisUnsafe());
    let provisioned = adopted ?? (yield* provisionCold(coldLaunchKey));
    let claimedPerson: {
      readonly executorLayout: HarnessLayout;
      readonly layoutFallback: string | null;
      readonly opencodeRestored: ReadonlyArray<LinuxIdentity>;
      readonly personDotfiles: ReadonlyArray<ResolvedDotfilesArchive>;
      readonly dotfiles: SessionDotfiles;
    } | null = null;
    // Capture mode, a claimed standby (`hot-pool.ts` "Capture-mode standby"): its executor
    // booted on the project base under a placeholder; `capture.replan` makes it fetch the
    // plan again — the channel answers this session's worktree, the epoch the claim took
    // and the head — and materialise the head as a delta.
    //
    // The standby is this session's executor before it is asked anything (review 2026-09-28
    // (3) #1): on the row under its own launch, its pool row gone, so it is drained, kept or
    // recovered like any executor and keeps its token while its end is not confirmed. A
    // replan that never answered is asked again, and one that took and lost its answer is
    // adopted on the executor's own word (`replanClaimedStandby`). Otherwise the standby
    // ends as a relaunch ends it, and only once its end is observed does a cold executor
    // start — under a fresh epoch and its own launch, never the standby's. A standby that
    // still answers under its placeholder, in which nothing ever ran, is discarded rather
    // than drained: it holds nothing of any session and can never save (`runDrain`,
    // SLNT-1053). Kept: the launch is refused and nothing else starts.
    if (capture !== null && adopted !== null && claimedEntry !== null) {
      const standbyLaunch = standbyLaunchIdOf(claimedEntry.id);
      launchId = standbyLaunch;
      yield* acceptExecutor(provisioned.workspace, standbyLaunch);
      yield* hotWorkspaces.remove(claimedEntry.id);
      // A person standby applied no dotfiles at boot: its owner's are resolved beside the
      // replan, off its critical path, and applied as them once prepare has made them.
      const standbyDotfiles =
        launchLayout.layout === "person"
          ? yield* Effect.forkChild(
              personPlatform.dotfilesUser
                ? resolveDotfiles(sessionId, project, provisioned.workspaceImage, ownerUserId)
                : dotfilesNotPerPerson(project, provisioned.workspaceImage, ownerUserId),
            )
          : null;
      const replanned = yield* replanClaimedStandby(
        session,
        provisioned.workspace,
        launchLayout.layout === "person" ? standbyOwnerMapOf(launchLayout.launcher) : null,
      );
      // Stopped while it was asked: the Stop ends the standby with its own drain, and the
      // launch starts nothing (SLNT-1053).
      if (replanned === null && stoppedDuringLaunch(sessionId)) {
        return yield* launchCancelled();
      }
      if (replanned === null) {
        const outcome = yield* stopWorkspaceQuietly(sessionId, {
          force: true,
          reason: "relaunch",
        });
        if (outcome === "kept" || outcome === "discarded") {
          const drained = yield* sessions.byId(sessionId);
          // True whatever the drain found (SLNT-1053): the launch ran nothing in the standby,
          // and Mend could not confirm it took this session's worktree.
          const error = new CapturesNotSavedError({
            message: `${captureStatusLine(drained) ?? "not saved · workspace kept"} · ${CLAIMED_STANDBY_NEVER_RAN} · start again once it has ended, or discard unsaved and stop`,
          });
          yield* settleSession(sessionId, "failed", error.message).pipe(Effect.ignore);
          return yield* error;
        }
        // Only an end the platform confirmed lets another executor start: then its lease is
        // released and the next executor takes a fresh epoch.
        const standbyState = yield* workspaceState(
          SealantWorkspaceId.make(provisioned.workspace.id),
        );
        if (standbyState !== "dead") {
          const error = new CapturesNotSavedError({
            message: `the claimed standby's end is not observed yet · ${CLAIMED_STANDBY_NEVER_RAN} · nothing else started · start again once it has ended`,
          });
          yield* settleSession(sessionId, "failed", error.message).pipe(Effect.ignore);
          return yield* error;
        }
        // Stopped while the standby ended: no cold executor for a session its owner stopped.
        if (stoppedDuringLaunch(sessionId)) return yield* launchCancelled();
        executorCreated = false;
        // The standby's observed end took the session's channel with it (`terminateWorkspace`
        // stops the socket host: the network channel stops serving the session and its
        // socket directory goes). Bound again before the cold executor exists, as at the
        // launch's start: unbound, its boot's `plan.get` was answered "this session is not
        // live on this Mend instance", a bare 409 sealantd reads as `wrong parent` (box
        // check of mend#1741, SLNT-1053: 5 of 5 cold launches refused).
        socketDir = yield* socketHost
          .start(sessionId, socketApiFor(sessionId))
          .pipe(withSealantRequestPriority("normal"));
        const fallbackKey = executorCreateKeyFor(
          sessionId,
          new Date(clock.currentTimeMillisUnsafe()),
        );
        // A cold launch of its own: its layout is decided for its own executor, as any cold
        // launch's is, never carried over from the standby's.
        launchLayout = yield* decideLayout(fallbackKey, null);
        launchClaim = yield* capture.repo
          .claim(session.worktreeId, sessionId, LAUNCH_CLAIM_TTL_SECONDS, fallbackKey)
          .pipe(
            Effect.mapError(
              () =>
                new SessionBusyError({
                  reason: "worktree-leased",
                  message: "worktree leased · another executor claimed it first",
                }),
            ),
            settleOnFailure,
          );
        executorStartedAt = new Date(clock.currentTimeMillisUnsafe());
        provisioned = yield* provisionCold(fallbackKey);
      } else {
        // Stopped while it was asked, and it answered after: nothing runs in it now, setup
        // included; the Stop's own drain ends it (SLNT-1053).
        if (stoppedDuringLaunch(sessionId)) return yield* launchCancelled();
        // Claimed: what a cold launch runs right after its create runs now, and not before
        // (e2e9 F-B: an exec on an unclaimed standby clears sealantd's unclaimed marker). A
        // replan onto a saved head runs no setup command (review 2026-09-28 (15) #1).
        // A shared standby's prepare checks the image when the decision asked, as a cold
        // shared launch's does, so launches served by standbys learn it too (review 2 of
        // mend#582, N7). A person standby's is a cold person launch's: it makes the launcher's
        // user, checks the restore gave the worktree to the group, and on a wrong prediction
        // falls back to shared with the launcher's logins in `/root` (docs/adr/0016).
        const dotfiles = standbyDotfiles === null ? null : yield* Fiber.join(standbyDotfiles);
        const prepared = yield* prepareExecutor({
          sessionId,
          purpose: session.purpose,
          workspace: provisioned.workspace,
          workspaceImage: provisioned.workspaceImage,
          captured: true,
          restoredFrom: replanned.restoredFrom,
          onFailure: (message, failure) =>
            settleSession(
              sessionId,
              "failed",
              launchEndWords(failure === undefined ? message : failure),
            ).pipe(Effect.ignore),
          abandon: abandonExecutor,
          ...(waking ? {} : { warmHarness: session.harness }),
          ...(launchLayout.layout === "person" ||
          (launchLayout.layout === "shared" && launchLayout.recorded)
            ? {
                layout: {
                  launch: launchLayout,
                  launchId: standbyLaunch,
                  worktreeId: session.worktreeId,
                  fallback: {
                    // What the standby's create wrote, and asked for (`platformShape("shell")`).
                    credentials:
                      launchLayout.layout === "person"
                        ? standbyLogins.get(claimedEntry.id)
                        : undefined,
                    asked:
                      launchLayout.layout === "person" && standbyLogins.has(claimedEntry.id)
                        ? platformShape("shell").credentialAttempts[0]
                        : undefined,
                    harness: session.harness,
                    dotfiles: (dotfiles?.archives ?? []).map((archive) => ({
                      data: archive.data,
                      manager: archive.manager,
                      bootstrap: archive.bootstrap,
                    })),
                  },
                },
              }
            : {}),
        });
        standbyLogins.delete(claimedEntry.id);
        setupSkippedFrom = prepared.setupSkippedFrom;
        if (dotfiles !== null) {
          claimedPerson = {
            executorLayout: prepared.layout,
            layoutFallback: prepared.fallback,
            opencodeRestored: prepared.opencode,
            personDotfiles: prepared.layout === "person" ? dotfiles.archives : [],
            dotfiles: {
              repository:
                dotfiles.repository === null
                  ? null
                  : { url: dotfiles.repository.url, ref: dotfiles.repository.ref },
              snapshotSha: dotfiles.snapshotSha,
              notApplied: withDotfilesNotApplied(
                dotfiles.notApplied,
                { repository: dotfiles.repository, snapshotSha: dotfiles.snapshotSha },
                prepared.dotfilesNotApplied,
              ),
            },
          };
        }
      }
    }
    // A claimed person standby's layout, as its prepare found it, and its owner's dotfiles,
    // resolved at claim; anything else as provisioned.
    const launched = claimedPerson === null ? provisioned : { ...provisioned, ...claimedPerson };
    const { workspace, workspaceImage, environmentManifest } = provisioned;
    // A standby claimed outside capture mode is the session's from here on, as a cold create
    // is from its accepted create (`acceptExecutor`).
    if (capture !== null && !executorCreated) {
      yield* acceptExecutor(workspace, launchId ?? standbyLaunchIdOf(sessionId));
    }
    // Standby (ADR-0001): the workspace mounted the project's worktrees root; point its
    // working directory at THIS session's worktree before anything looks for the repo. The
    // daemon records the bind and the platform re-applies it on every relaunch. Capture
    // mode binds nothing: sealantd materialised the head capture, claimed the lease, and
    // the harness starts on the executor's own disk.
    if (capture === null) {
      yield* sealant
        .bindWorkspace(workspace.id, { subpath: session.worktree })
        .pipe(
          onFailureOrDefect((cause) =>
            settleSession(
              sessionId,
              "failed",
              `launch failed: could not bind the worktree — ${failureWords(cause)}`,
            ).pipe(Effect.ignore),
          ),
        );
      yield* bindLinkedProjects(workspace, project, ownerUserId);
    }
    yield* sessions.setWorkspaceImage(sessionId, workspaceImage);
    // Stamped alongside the image: what this session ACTUALLY launched with — the repo
    // url+ref that was cloned and the exact snapshot sha the store packed (for a hot
    // workspace: whatever the prewarm actually applied).
    yield* sessions.setDotfiles(sessionId, launched.dotfiles);
    yield* sessions.setBoatKey(sessionId, provisioned.boatKey);
    // The owner's git author (docs/GIT-ACCESS.md, "Git author"), for a cold workspace and a
    // claimed standby alike: system config, written before the harness starts, so dotfiles
    // and repository config still decide over it.
    // In a person-layout executor no `git config --system user.*` is written: each person's
    // author went into their own `~/.config/git/config` when their user was made
    // (docs/adr/0016, decision 4), the launcher's at prepare.
    if (launched.executorLayout !== "person") {
      yield* applyGitAuthor(sessionId, workspace, ownerUserId);
    }
    // In a person-layout executor every delivery is the launcher's own, into their own home,
    // as them (docs/adr/0016, Delivery 15, `deliverToPerson`): nothing goes into `/root` or the
    // shared harness home, which nobody's process reads there.
    const personExecutor = launched.executorLayout === "person";
    // Mend's default shell profile, beside it and for the same launches: dotfiles were
    // applied at boot, so only a file they left absent is written.
    if (!personExecutor) {
      yield* applyDefaultShellProfile(sessionId, workspace, project, workspaceImage);
    }

    // A relaunch restores the ORIGINAL harness's saved state into the
    // fresh workspace before anything starts — for a same-harness launch
    // that also turns it into a NATIVE resume (load-bearing: a failure
    // settles the launch); for a cross-harness or shell launch it is
    // best-effort context riding beside the import. Automatic: state was
    // harvested at the previous settle, nothing was asked of the user.
    // The bash sentinel means "an interactive shell", not literally bash:
    // launch the image's login shell so the owner's dotfiles apply to the
    // shell they actually get.
    const interactiveShell = asksInteractiveShell(argv);
    let shapedArgv = interactiveShell ? interactiveShellArgv(workspaceImage) : argv;
    if (manifest !== null) {
      // A live harness home already carries the state this archive would restore — and
      // newer: the harness wrote it up to the moment the last workspace ended. Boot
      // symlinks it back into `$HOME`; untarring an older settle-time capture over it
      // would only roll files back. Restore from the archive only when no live state
      // exists (legacy sessions, a cleared home). Capture mode: the harness home is the
      // workspace class of the head capture, materialised by sealantd — nothing to restore.
      const liveState =
        capture !== null ||
        (yield* hasLiveHarnessState(
          harnessHomePathOf(project.storePath, session.id),
          manifest.harness,
        ));
      if (!liveState) {
        const tarName = `.mend-harness-state-${session.id.slice(0, 8)}.tgz`;
        const archivePath = path.join(stateDir, "harness-state.tar.gz");
        const stagedPath = path.join(worktree, tarName);
        const restore = Effect.tryPromise({
          try: () => fs.copyFile(archivePath, stagedPath),
          catch: (cause) =>
            new HarnessStateIOError({
              sessionId,
              operation: "stage-archive",
              path: archivePath,
              message: `Could not stage saved ${manifest.harness} state for session ${sessionId}.`,
              cause,
            }),
        }).pipe(
          Effect.andThen(
            sealant.exec(workspace.id, [
              "sh",
              "-c",
              `tar -xzf "/workspace/repo/${tarName}" -C "$HOME"; ` +
                `code=$?; rm -f "/workspace/repo/${tarName}"; exit $code`,
            ]),
          ),
          Effect.flatMap((result) =>
            result.exitCode === 0
              ? Effect.void
              : Effect.fail(
                  new HarnessStateCommandError({
                    sessionId,
                    harness: manifest.harness,
                    operation: "restore-archive",
                    exitCode: result.exitCode,
                    stderr: result.stderr,
                    message: `Could not restore saved ${manifest.harness} state for session ${sessionId}.`,
                  }),
                ),
          ),
          // Belt: never leave the staging tarball in the worktree.
          Effect.ensuring(
            Effect.promise(() => fs.rm(stagedPath, { force: true })).pipe(Effect.ignore),
          ),
        );
        if (manifest.harness === session.harness) {
          yield* restore.pipe(
            Effect.onError((cause) =>
              settleFailedUnlessInterrupted(cause, "resume failed").pipe(
                Effect.andThen(abandonAfter(workspace, cause)),
                Effect.ignore,
              ),
            ),
          );
        } else {
          yield* restore.pipe(
            Effect.catch((error) =>
              Effect.logWarning("session engine: original-state restore failed").pipe(
                Effect.annotateLogs({
                  sessionId,
                  harness: manifest.harness,
                  error: String(error),
                }),
              ),
            ),
          );
        }
      }
      shapedArgv = savedConversationArgv(session.harness, manifest, protocolStart, shapedArgv);
    }

    if (nativeImport !== null && capture !== null) {
      // Staging rides the mounted worktree, which capture mode does not have. SEAM: a
      // converted session is delivered through the executor's own disk once the channel
      // grows a file-drop route; until then the target harness starts fresh.
      yield* Effect.logWarning(
        "session engine: capture mode · converted native session not placed (no mounted worktree)",
      ).pipe(Effect.annotateLogs({ sessionId }));
    } else if (nativeImport !== null) {
      // Cross-harness open: place the CONVERTED native session into the
      // fresh workspace's $HOME so the target harness resumes it as its
      // own — full history, its own session id, no distillation.
      yield* placeConvertedFiles(
        session,
        workspace,
        worktree,
        nativeImport.files,
        ".mend-native-import",
      ).pipe(
        Effect.onError((cause) =>
          settleFailedUnlessInterrupted(cause, "resume failed").pipe(
            Effect.andThen(abandonAfter(workspace, cause)),
            Effect.ignore,
          ),
        ),
      );
    }

    // The conversation lands EVERYWHERE: the workspace image carries every
    // supported harness, so harnesses not already covered — by the
    // original restore or the target import — get the saved conversation
    // converted into their own native format. A mend shell (or the agent
    // itself, switched mid-session) then opens it in place. Best-effort:
    // a missing transcript or failed conversion never fails a launch.
    if (manifest !== null && capture === null) {
      const covered = new Set<string>([manifest.harness]);
      if (nativeImport !== null) covered.add(session.harness);
      const uncovered = ["claude", "codex"].filter((h) => !covered.has(h));
      if (uncovered.length > 0) {
        const transcriptPath = path.join(stateDir, "transcript.native");
        const native = yield* Effect.tryPromise({
          try: () => fs.readFile(transcriptPath, "utf8"),
          catch: () => new Error("transcript unavailable"),
        }).pipe(Effect.orElseSucceed(() => ""));
        for (const other of uncovered) {
          if (native === "") break;
          const converted = convertNativeSession(manifest.harness, other, native, {
            cwd: "/workspace/repo",
            now: new Date(clock.currentTimeMillisUnsafe()).toISOString(),
          });
          if (converted === null) continue;
          yield* placeConvertedFiles(
            session,
            workspace,
            worktree,
            converted.files,
            `.mend-native-import-${other}`,
          ).pipe(
            Effect.catch((error) =>
              Effect.logWarning("session engine: sibling-harness import failed").pipe(
                Effect.annotateLogs({ sessionId, harness: other, error: String(error) }),
              ),
            ),
          );
        }
      }
    }

    if (provisioned.referenceMounts.length > 0) {
      yield* sessions.setReferenceMounts(sessionId, provisioned.referenceMounts);
    }
    if (provisioned.extraMounts.length > 0) {
      yield* sessions.setExtraMounts(sessionId, provisioned.extraMounts);
    }
    // Make harness state durable from the first turn. Restore, connected-account injection and
    // native imports write into $HOME first; this step moves them into the durable root and
    // replaces each harness directory with a symlink before the process starts. Capture mode's
    // root is local to sealantd, so it does not need the co-located permission keeper.
    // The launcher's own deliveries in a person executor (docs/adr/0016, Delivery 15): made by
    // prepare, so this is their first process here.
    const personDelivered: PersonDelivered | null =
      personExecutor && launchLayout.layout === "person"
        ? yield* deliverToPerson({
            session,
            workspace,
            home: {
              identity: launchLayout.launcher,
              user: processUserOf(launchLayout.launcher),
              made: true,
            },
            agent: true,
            harness: interactiveShell ? "shell" : session.harness,
            dotfiles: {
              archives: launched.personDotfiles,
              record: launched.dotfiles,
            },
            resumeId:
              manifest !== null && manifest.harness === session.harness
                ? manifest.providerSessionId
                : protocolResumeId,
          }).pipe(
            timeLaunchStep(sessionId, "person-delivery"),
            Effect.onError((cause) => abandonAfter(workspace, cause)),
            settleOnFailure,
          )
        : null;
    // A restored opencode database of anyone prepare made: scrubbed as them, off the launch
    // path (decision 8a); the launcher's own opencode was scrubbed before it starts above.
    if (personExecutor && launchLayout.layout === "person") {
      const scrubbedBeforeStart =
        session.harness === "opencode" && !interactiveShell
          ? launchLayout.launcher.accountId
          : null;
      for (const person of launched.opencodeRestored) {
        // The launcher's own opencode was scrubbed before it starts; it holds the database now.
        if (person.accountId === scrubbedBeforeStart) continue;
        yield* forkSealantBackground(
          personDeliveryLock(workspace.id, person.accountId).withPermit(
            scrubOpencodeAs(
              sessionId,
              workspace,
              {
                person,
                user: processUserOf(person),
                sessionId,
                places: personPlacesOf(HARNESS_HOME_MOUNT_PATH, person),
              },
              "prepare",
            ),
          ),
          scope,
        );
      }
    }
    // A secret file delivered at a path reserved since goes before its directory is captured,
    // or the launch stops here: relocating anyway could save it.
    if (!personExecutor) {
      yield* evictReservedSecretFiles(session, workspace).pipe(
        timeLaunchStep(sessionId, "reserved-secret-eviction"),
        Effect.onError((cause) =>
          capture === null ? Effect.void : abandonAfter(workspace, cause),
        ),
        settleOnFailure,
      );
    }
    // In a person executor nothing personal is relocated into `/root`'s place: each person's
    // home links its conversation state into their own saved directory, made at prepare.
    const relocation = relocateHarnessHome(session, workspace).pipe(
      timeLaunchStep(sessionId, "home-relocation"),
    );
    if (!personExecutor && capture === null) {
      // Keep the established co-located policy: report a failed mount relocation but let the
      // launch continue. Capture executors are disposable, so their failure is load-bearing.
      yield* relocation.pipe(
        Effect.catch((error) =>
          Effect.logWarning("session engine: harness-home relocation failed").pipe(
            Effect.annotateLogs({ sessionId, error: String(error) }),
          ),
        ),
      );
    } else if (!personExecutor) {
      yield* relocation.pipe(
        Effect.onError((cause) => abandonAfter(workspace, cause)),
        settleOnFailure,
      );
      // Capture mode mounts nothing: the skills the co-located store writes beside the
      // mounted harness home go into this workspace's own, now that it is in place.
      yield* deliverSkillsToWorkspace(session, project, workspace).pipe(
        timeLaunchStep(sessionId, "skills"),
        Effect.catch((error) =>
          Effect.logWarning("session engine: skills were not delivered to the workspace").pipe(
            Effect.annotateLogs({ sessionId, message: error.message }),
          ),
        ),
      );
    }
    // Codex in a person's own home summarises only their own conversations: nothing of anyone
    // else's is in their saved directory, so nothing is withheld (docs/adr/0016, decision 9).
    let codexMemoryOn = true;
    if (!personExecutor) {
      yield* handOverAgentMemory(session, workspace).pipe(
        timeLaunchStep(sessionId, "memory-handover"),
        Effect.onError((cause) => abandonAfter(workspace, cause)),
        settleOnFailure,
      );
      yield* deliverAgentMemory(session, project, workspace).pipe(
        timeLaunchStep(sessionId, "memory-delivery"),
        Effect.catch((error) =>
          Effect.logWarning("session engine: agent memory was not delivered").pipe(
            Effect.annotateLogs({ sessionId, message: error.message }),
          ),
        ),
      );
      const carried = yield* carryCodexConversations(session, project, workspace).pipe(
        timeLaunchStep(sessionId, "codex-conversations"),
        Effect.catchCause((cause) =>
          Effect.logWarning("session engine: codex conversations were not carried").pipe(
            Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) }),
            Effect.as([]),
          ),
        ),
      );
      codexMemoryOn = yield* withholdCodexThreads(session, workspace, shapedArgv, carried).pipe(
        timeLaunchStep(sessionId, "codex-thread-isolation"),
      );
      // Every failure stops the launch, and the workspace is reaped in both modes: its id is
      // not on the row yet.
      yield* deliverPiProfile(
        session,
        project,
        workspace,
        ownerUserId === session.ownerUserId ? ownerUserId : null,
      ).pipe(
        timeLaunchStep(sessionId, "pi-profile"),
        Effect.onError((cause) => abandonAfter(workspace, cause)),
        settleOnFailure,
      );
      // The owner's secret files (docs/adr/0010): into the executor's own home, which no
      // capture root covers, before the harness starts.
      yield* deliverSecretFiles(session, workspace).pipe(
        timeLaunchStep(sessionId, "secret-delivery"),
        Effect.catch((error) =>
          Effect.logWarning("session engine: secret files were not written").pipe(
            Effect.annotateLogs({ sessionId, message: error.message }),
            Effect.andThen(
              noteLaunchWords(
                sessionId,
                `${SECRET_FILES_SUMMARY_PREFIX} · not written · ${error.message}`,
              ),
            ),
          ),
        ),
      );
    }
    // Repositories added in an earlier launch (docs/adr/0011): their files came back with the
    // worktree, their links did not. A relink that cannot run costs the links, never the launch.
    const noRepositories: ReadonlyArray<SessionRepositoryRow> = [];
    const repositories = yield* relinkRepositories(session, workspace).pipe(
      timeLaunchStep(sessionId, "repository-links"),
      // Every cause but the launch's own interruption: a platform error, a store that did not
      // answer, a defect. None of them is the launch's to fail on.
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.logWarning("session engine: repositories were not relinked").pipe(
              Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) }),
              Effect.as(noRepositories),
            ),
      ),
    );
    // Prepare resources before the note observes them, including tables first adopted on launch.
    const resourceEnv = yield* resourceEnvOf(session, workspace, ownerUserId, true).pipe(
      timeLaunchStep(sessionId, "resources"),
    );
    // Per-person harness homes (docs/adr/0016): in a person-layout executor the launcher's
    // processes run as their own user, made at prepare (so this adds no exec). Elsewhere
    // nothing changes: the agent and the install run as root.
    const executorLayout = launched.executorLayout;
    const layoutFallback: string | null = launched.layoutFallback;
    const startAs =
      executorLayout === "person"
        ? yield* layoutSteps
            .processAs({
              workspace,
              launchId,
              accountId: ownerUserId,
              sessionId,
              worktreeId: session.worktreeId,
              harness: interactiveShell ? "shell" : session.harness,
              live: peopleLiveIn(SealantWorkspaceId.make(workspace.id)),
              onSshReset: remoteSshResetLine(sessionId),
            })
            .pipe(
              Effect.onError((cause) => abandonAfter(workspace, cause)),
              settleOnFailure,
            )
        : null;

    // Capture mode: the dependency tree for THIS executor's platform, before the harness.
    // Said on the session line once the launch starts, like `setupSkippedFrom`.
    let dependencyInstallSkipped: string | null = null;
    if (capture !== null) {
      dependencyInstallSkipped = yield* installDependenciesIfNeeded(
        session,
        project,
        workspace,
        startAs?.user,
      ).pipe(
        timeLaunchStep(sessionId, "dependencies"),
        Effect.catch((error) =>
          Effect.logWarning("session engine: dependency install did not run").pipe(
            Effect.annotateLogs({ sessionId, error: String(error) }),
            Effect.as(null),
          ),
        ),
      );
    }

    const claudePin =
      protocolStart === null
        ? withClaudeSessionId(shapedArgv, crypto.randomUUID())
        : { argv: shapedArgv, providerSessionId: null };
    const memoryShapedArgv = withCodexLogin(
      yield* withClaudeSettings(
        session,
        codexMemoryOn ? claudePin.argv : withCodexMemoryOff(claudePin.argv, { join: false }),
        startAs === null ? null : ownerUserId,
        protocolStart === null,
        startAs?.logins.claude,
      ),
      startAs?.logins.codex,
    );
    // opencode's conversations as they stand before it starts: what it starts afterwards is its
    // own (`opencodeConversationOf`). Read now, before the harness can write a new one.
    const opencodeAtLaunch =
      session.harness === "opencode" && !interactiveShell && protocolStart === null
        ? yield* opencodeLaunchSnapshot(
            session,
            project.storePath,
            null,
            personExecutor && session.ownerUserId !== null
              ? personalPlaceOf(session.ownerUserId)
              : SHARED_PLACE,
          ).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("session engine: opencode launch snapshot not read").pipe(
                Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) }),
                Effect.as(null),
              ),
            ),
          )
        : null;
    const personal =
      interactiveShell || plan.role !== "agent"
        ? { mcp: PersonalMcp.none("not an agent"), words: null }
        : yield* personalMcpFor({
            session,
            workspace,
            harness: session.harness,
            person: mcpPersonOf({
              runsAs: startAs === null ? null : ownerUserId,
              holder: ownerUserId,
              sessionOwner: session.ownerUserId,
              onceShared: !neverShared(session),
              terminal: protocolStart === null,
            }),
            as: startAs === null ? null : { accountId: ownerUserId, user: startAs.user },
          }).pipe(timeLaunchStep(sessionId, "mcp-servers"));
    const launchedArgv =
      protocolStart === null
        ? withHarnessBootstrap(session.harness, memoryShapedArgv, {
            captured: capture !== null,
            person: startAs !== null,
            mcp: personal.mcp,
          })
        : withHarnessSetup(session.harness, memoryShapedArgv, {
            captured: capture !== null,
            person: startAs !== null,
            mcp: personal.mcp,
          });
    // The launcher's agent starts after their `install.sh` ends, as it did when the script ran
    // at boot (docs/adr/0016, decision 11), bounded.
    const bootstrapWaited = yield* awaitBootstrap(
      personDelivered?.bootstrap ?? null,
      Effect.succeed(true),
    );
    // A once-shared conversation's agent starts in its conversation home, as its sender (the
    // owner, whose launch this is), in the neutral context (docs/adr/0016, decision 6).
    // A terminal agent of a once-shared session (a takeover) continues it there too, under
    // the same one-live-process take (review of mend#572, P2-3).
    const replacement = yield* history.nativeBinding?.(session.id) ?? Effect.succeed(null);
    const conversation =
      (startAs !== null || replacement !== null) && launchId !== null && !interactiveShell
        ? yield* conversationOf(session, launchId, protocolStart === null)
        : null;
    // Its files reach the home only after the hand-over below, so the hand-over starts fresh.
    const pendingImport =
      interactiveShell || plan.role !== "agent" ? null : yield* undeliveredImportOf(session);
    const inConversation =
      conversation === null || launchId === null
        ? null
        : yield* startInConversation({
            session,
            workspace,
            launchId,
            conversation,
            sender: ownerUserId,
            personEnv: startAs?.env ?? {},
            providerSessionId:
              pendingImport !== null
                ? null
                : (protocolResumeId ??
                  (manifest !== null && manifest.harness === session.harness
                    ? manifest.providerSessionId
                    : null)),
            model: protocolStart?.model ?? null,
            stop: null,
          }).pipe(
            Effect.onError((cause) => abandonAfter(workspace, cause)),
            settleOnFailure,
          );
    const homeArgv =
      conversation === null || inConversation === null
        ? launchedArgv
        : conversationArgv({
            harness: conversation.harness,
            argv:
              protocolStart === null
                ? withPermissionDefaults(session.harness, claudePin.argv)
                : shapedArgv,
            resumePath: inConversation.resumePath,
            terminal: protocolStart === null,
            login: inConversation.login,
            mcp: personal.mcp,
          });
    const releaseTake = Effect.suspend(() =>
      inConversation === null || inConversation.fence === null
        ? Effect.void
        : harnessLayouts.releaseConversation(sessionId, { fence: inConversation.fence }),
    );
    const nativeBootstrap = yield* prepareNativeFork(
      session,
      workspace,
      protocolStart !== null,
      conversation?.owner ?? null,
      inConversation?.resumePath ?? null,
    ).pipe(Effect.onError(() => releaseTake));
    const importedDelivery =
      nativeBootstrap === undefined && pendingImport !== null
        ? yield* prepareImportedConversation(
            session,
            workspace,
            protocolStart !== null,
            conversation?.owner ?? null,
          ).pipe(Effect.onError(() => releaseTake))
        : undefined;
    const startedArgv =
      nativeBootstrap === undefined ? homeArgv : nativeBootstrapArgv(homeArgv, nativeBootstrap);
    // After restore, deliveries and conversation-home selection, immediately before the agent.
    if (!interactiveShell)
      yield* appendWorkspaceNote(
        workspace,
        project,
        worktree,
        provisioned.referenceMounts,
        provisioned.extraMounts,
        repositories,
        session.worktreeId,
        startAs === null
          ? null
          : { sessionId, user: startAs.user, env: inConversation?.env ?? startAs.env },
        startAs !== null && imageHasScreen(workspaceImage),
        session.purpose,
      ).pipe(timeLaunchStep(sessionId, "workspace-note"));
    const records = launchRecords[plan.role];
    const processId = SessionProcessId.make(crypto.randomUUID());
    const onScreen = yield* displayOfLaunch(
      sessionId,
      SealantWorkspaceId.make(workspace.id),
      workspaceImage,
      startAs?.user ?? null,
    );
    const pty = yield* refuseIfStoppedDuringLaunch(sessionId).pipe(
      Effect.andThen(
        sealant.openSession(
          workspace.id,
          onScreen === null ? startedArgv : onScreenPath(startedArgv),
          launchOpenOptions({
            pipe: protocolStart !== null,
            person:
              startAs === null
                ? null
                : { user: startAs.user, env: inConversation?.env ?? startAs.env },
            resources: resourceEnv,
            env: {
              ...records.processEnv(processId),
              ...(startAs === null ? inConversation?.env : {}),
              ...(onScreen === null ? {} : screenEnvOf(onScreen.display, onScreen.user)),
            },
          }),
        ),
      ),
      timeLaunchStep(sessionId, "open-process"),
      Effect.onError(() => releaseTake),
      // Co-located: the workspace's id is not on the row yet — reap it here or it burns
      // until the platform TTL. Capture mode: the row names it (`acceptExecutor`), and it
      // drains before it goes. A stop that came first leaves the same executor behind.
      Effect.onError((cause) => abandonAfter(workspace, cause)),
      settleOnFailure,
    );
    const sealantRunId = SealantRunId.make(pty.runId);
    const claudeSessionFlag = startedArgv.indexOf("--session-id");
    const protocolProviderSessionId =
      protocolStart !== null && session.harness === "claude" && claudeSessionFlag >= 0
        ? (startedArgv.at(claudeSessionFlag + 1) ?? null)
        : null;
    // The PTY just opened is this launch's until its process row names it. Any end before that
    // — a refusal, a write that died, a shutdown — closes it, and its executor goes as after
    // any failed launch (`abandonAfter`): nothing else would ever end either.
    const launchedProcess = yield* untilRecorded(
      (cause) =>
        closeProcessPty(SealantWorkspaceId.make(workspace.id), pty.id).pipe(
          Effect.ignore,
          Effect.andThen(abandonAfter(workspace, cause)),
        ),
      (unrecorded) =>
        Effect.gen(function* () {
          if (records.recordsRun) {
            // Refused in words only over a run of the session still live, which the gates
            // above rule out.
            yield* createSessionRun({
              sessionId,
              harness: session.harness,
              sealantRunId,
              sealantWorkspaceId: SealantWorkspaceId.make(workspace.id),
              sealantSessionId: pty.id,
              ...environmentManifest,
            });
          }
          yield* sessions.setSealantIds(
            sessionId,
            records.recordsRun ? sealantRunId : null,
            SealantWorkspaceId.make(workspace.id),
          );
          if (capture === null) {
            yield* sessions.recordAcceptedWorkspace(
              sessionId,
              SealantWorkspaceId.make(workspace.id),
              executorStartedAt,
              launchId ?? standbyLaunchIdOf(sessionId),
            );
            workspaceRecorded = true;
          } else yield* sessions.setExecutorStartedAt(sessionId, executorStartedAt);
          yield* sessions.setSealantSessionId(sessionId, pty.id);
          // The skeleton is consumed: the session row now owns the workspace,
          // worktree, and socket, and the pool entry has nothing left to say.
          if (adopted !== null) {
            yield* hotWorkspaces.remove(sessionId);
          }
          // The plural record: the agent is one process in this workspace, not
          // its owner. The singular pointer above is a compatibility mirror of
          // this row's PTY id while list readers migrate to `currentAgent`.
          return yield* unrecorded.record(
            processes.create(
              records.process({
                id: processId,
                sessionId,
                sealantWorkspaceId: SealantWorkspaceId.make(workspace.id),
                sealantSessionId: pty.id,
                sealantRunId,
                launchCorrelationId: correlationId,
                kind: protocolStart === null ? "agent-pty" : "agent-protocol",
                harness: interactiveShell ? "shell" : session.harness,
                providerSessionId: interactiveShell
                  ? null
                  : (nativeImport?.providerSessionId ??
                    (manifest !== null && manifest.harness === session.harness
                      ? manifest.providerSessionId
                      : (protocolProviderSessionId ?? protocolResumeId)) ??
                    claudePin.providerSessionId),
                protocolOptions:
                  protocolStart === null
                    ? null
                    : {
                        model: protocolStart.model ?? null,
                        effort: protocolStart.effort ?? null,
                        permissionMode: protocolStart.permissionMode ?? "bypass",
                      },
                label: session.harness,
                argv: shapedArgv,
                // The person a process runs as is recorded on it (docs/adr/0016, decision 1).
                runsAs: inConversation?.runsAs ?? (startAs === null ? null : ownerUserId),
              }),
            ),
          );
        }),
    ).pipe(Effect.onError(() => releaseTake));
    // The session runs this way from here on (SLNT-1235): its agent has started.
    const startedMode = launchModeOf(plan);
    if (startedMode !== null) yield* sessions.setMode(sessionId, startedMode);
    if (inConversation !== null && inConversation.fence !== null) {
      yield* bindConversationProcess(launchedProcess, inConversation.fence).pipe(
        onFailureOrDefect((cause) =>
          closeProcessPty(SealantWorkspaceId.make(workspace.id), pty.id).pipe(
            Effect.andThen(
              observeAgentEnd(
                launchedProcess,
                // Refused: another start took this conversation. A bind that died is a failed
                // launch.
                Option.isSome(Cause.findErrorOption(cause))
                  ? {
                      how: "stopped",
                      exitCode: null,
                      outcome: "stopped",
                      summary: "another start took this conversation",
                    }
                  : {
                      how: "exited",
                      exitCode: null,
                      outcome: "failed",
                      summary: `launch failed: ${failureWords(cause)}`,
                    },
                () => Effect.void,
              ),
            ),
            Effect.ignore,
          ),
        ),
        settleOnFailure,
      );
    }
    if (opencodeAtLaunch !== null) {
      yield* writeOpencodeLaunchSnapshot(
        processStatePathOf(project.storePath, sessionId, launchedProcess.id),
        opencodeAtLaunch,
      ).pipe(
        Effect.catch((error) =>
          Effect.logWarning("session engine: opencode launch snapshot not kept").pipe(
            Effect.annotateLogs({ sessionId, error: String(error) }),
          ),
        ),
      );
    }
    if (protocolStart !== null) {
      yield* protocolHost
        .attach({
          process: launchedProcess,
          pipe: protocolPipeOf(sealant, launchedProcess.sealantWorkspaceId, pty.id),
          cwd: "/workspace/repo",
          claudePlanFile: yield* claudePlanFileFor(launchedProcess),
          model: protocolStart.model,
          effort: protocolStart.effort,
          permissionMode: protocolStart.permissionMode ?? "bypass",
          hooks: protocolHooksFor(
            launchedProcess,
            session.providerSessionId === null &&
              inConversation?.resumePath == null &&
              importedDelivery === undefined,
          ),
          // The session's own workspace, created or claimed with its owner's login.
          launchedWithLoginOf: session.ownerUserId,
          nativeBootstrap,
          resumePath: inConversation?.resumePath ?? importedDelivery?.resumePath ?? null,
          runsAs: launchedProcess.runsAs,
          login: protocolLoginOf(session.harness, startAs?.logins, inConversation),
        })
        .pipe(
          timeLaunchStep(sessionId, "protocol-initialize"),
          // A defect too. An interruption (a shutdown) leaves the process row for recovery.
          onFailureOrDefect((cause) =>
            Effect.gen(function* () {
              yield* protocolHost.detach(launchedProcess.id);
              yield* conversations.cancelOpenForProcess(launchedProcess.id);
              yield* closeProcessPty(launchedProcess.sealantWorkspaceId, pty.id).pipe(
                Effect.ignore,
              );
              yield* observeAgentEnd(
                launchedProcess,
                {
                  how: stoppedDuringLaunch(sessionId) ? "stopped" : "exited",
                  exitCode: null,
                  outcome: stoppedDuringLaunch(sessionId) ? "stopped" : "failed",
                  summary: stoppedDuringLaunch(sessionId)
                    ? null
                    : `protocol initialization failed: ${failureWords(cause)}`,
                },
                finishIfRecorded(launchedProcess, "turn-boundary"),
              ).pipe(Effect.catchTag("SessionNotFoundError", () => Effect.void));
            }).pipe(Effect.ignore),
          ),
        );
    }
    // The agent runs and its process row exists: the session reads `running` now, before any
    // bookkeeping that asks the platform something (its resource id, its TTL), so a slow or
    // unanswered call there never leaves a running agent reading `starting` (alpha
    // 2026-09-30, cc05cb8a and 48763b65).
    //
    // Always reopen, not only for follow-ups: a plain launch on a row that
    // already settled (a failed first attempt retried) must clear
    // settled_at, or the first-settle-wins guard ignores this run's exit
    // and the row reads "running" forever — unstoppable and undeletable.
    yield* records.opened(sessionId);
    // The agent runs over the delivered files: a later launch resumes its saved state, and
    // the import is never delivered again.
    if (importedDelivery !== undefined) yield* importedConversations.markDelivered(sessionId);
    if (onScreen !== null) yield* screenBesideAgent(sessionId);
    yield* clearStaleStartSummary(sessionId);
    // After the stale words go, as the setup line does: said before, it went with them.
    if (opencodeAtLaunch === null && session.harness === "opencode" && !interactiveShell) {
      yield* noteLaunchWords(sessionId, OPENCODE_SNAPSHOT_MISSING).pipe(Effect.ignore);
    }
    if (personal.words !== null) {
      yield* noteLaunchWords(sessionId, personal.words).pipe(Effect.ignore);
    }
    yield* watchBootstrap(sessionId, bootstrapWaited);
    // An optional login sealant left out (pi's or opencode's ChatGPT), said once it started.
    for (const words of startAs?.loginsLeftOut ?? []) {
      yield* noteLaunchWords(sessionId, words).pipe(Effect.ignore);
    }
    if (setupSkippedFrom !== null) {
      yield* noteLaunchWords(sessionId, setupSkippedWords(setupSkippedFrom));
    }
    // Why this workspace takes one person, when it was not just the flag (docs/adr/0016). An
    // image still being checked says nothing: that is the start's own business.
    const layoutWords =
      layoutFallback ?? (launchLayout.layout === "shared" ? launchLayout.reason : null);
    if (layoutWords !== null && layoutWords !== UNKNOWN_IMAGE_REASON) {
      yield* noteLaunchWords(sessionId, layoutWords).pipe(Effect.ignore);
    }
    // Remote-SSH runs as root while the agent runs as the person: said, whatever the reason.
    if (executorLayout === "person" && launched.remoteSsh !== "owner") {
      yield* noteLaunchWords(sessionId, remoteSshRootWords(launched.remoteSsh)).pipe(Effect.ignore);
    }
    if (dependencyInstallSkipped !== null) {
      yield* noteLaunchWords(sessionId, dependencyInstallSkipped);
    }
    // Until its record carries output, the agent reads as starting on its new machine, not
    // as a blank screen; supervision takes the words off at its first output
    // (`noteFirstOutput`). A protocol agent draws nothing until asked: it never says so.
    const startingWords =
      protocolStart === null && !interactiveShell
        ? agentStartingWords(session.harness, true)
        : null;
    if (startingWords !== null) yield* noteLaunchWords(sessionId, startingWords);
    yield* records.supervise(sessionId, sealantRunId);

    // The agent process ends on its own; the fold over every process decides the session.
    yield* forkSealantBackground(watchProcess(launchedProcess), scope);
    // The runtime is launched by now, where it may not have been at the create.
    yield* noteExecutorResource(sessionId, workspace);
    yield* renewWorkspaceLease(sessionId, launchedProcess.sealantWorkspaceId);
    if (protocolStart !== null) {
      const openingInput = protocolStart.prompt?.trim() ?? "";
      if (openingInput !== "") {
        yield* protocolHost.submitTurn(sessionId, openingInput, protocolAuthor, correlationId).pipe(
          timeLaunchStep(sessionId, "opening-turn"),
          Effect.mapError(
            (error) =>
              new ProtocolProcessError({
                reason: "not-live",
                message:
                  error._tag === "HistoryAdmissionRefusedError"
                    ? error.message
                    : `Protocol process did not accept its opening turn: ${error.processId}`,
                cause: error,
              }),
          ),
        );
      }
    }
    return yield* sessions.byId(sessionId);
  });

  /**
   * A launch, and the end of any relaunch it planned: once it has run its course — launched,
   * refused or failed — nothing of its plan is left for a restart to finish, but a pickup it
   * owed and did not start is (`endPlannedLaunch`). A process that dies first leaves the plan
   * for the reaper (`resumeDrain`).
   */
  // A launch runs the agent on the platform before the session reads live again: admitted
  // first (0166), so a removal that marks the session's worktree meanwhile reads it as
  // starting, and refused before anything runs while one already does.
  const launchInternal: typeof launchInternalBody = (sessionId, ...rest) =>
    whileAdmitted(removalFences, sessionId, launchInternalBody(sessionId, ...rest)).pipe(
      timeLaunchStep(sessionId, "total"),
      Effect.onExit((exit) =>
        Effect.suspend(() => {
          const own = relaunching.get(sessionId);
          relaunching.delete(sessionId);
          // Interrupted (a shutdown, a scope closing): the plan stays for the next start.
          return own === undefined || interruptedOnly(exit)
            ? Effect.void
            : endPlannedLaunch(sessionId, own, Exit.isSuccess(exit));
        }),
      ),
    );

  /**
   * Shared steering for an agent process that runs as a person (docs/adr/0016, decision 6):
   * every queued turn runs as its sender, Mend's own as the owner. A turn of the person the
   * process runs as is sent to it; another sender's turn, or any turn once shared control
   * asks for the neutral context of a conversation not moved yet, hands the conversation to a
   * new process once this one's own work has finished. Same-person turns pay nothing more.
   */
  const sharedControlFor = (agentProcess: SessionProcess): ProtocolSharedControl | undefined => {
    const runsAs = agentProcess.runsAs;
    if (!isConversationHarness(agentProcess.harness)) return undefined;
    if (runsAs === null) {
      // A process whose person is not recorded: in a person-layout executor it can only be
      // its owner's, started before steering, and only its owner sends turns to it until it
      // restarts; never someone else's turn on the owner's login (review of mend#572, P1-1).
      // Elsewhere (a shared executor, the flag off) nothing changes.
      return layoutSteps.personPossible()
        ? {
            decide: (turn) =>
              Effect.gen(function* () {
                const session = yield* sessions.byId(turn.sessionId);
                if (turn.author === null || turn.author === session.ownerUserId) {
                  return { kind: "send" } as const;
                }
                const launchId = yield* executorLaunchIdOf(
                  session,
                  agentProcess.sealantWorkspaceId,
                );
                return (launchId === null && capture !== null) ||
                  (yield* layoutSteps.layoutOfLaunch(launchId)) === "person"
                  ? ({ kind: "refuse", words: OWNERS_PROCESS_ONLY } as const)
                  : ({ kind: "send" } as const);
              }).pipe(
                Effect.catchTag("SessionNotFoundError", () =>
                  Effect.succeed({ kind: "send" } as const),
                ),
              ),
            waiting: () => Effect.void,
            handOver: () => Effect.void,
          }
        : undefined;
    }
    return {
      decide: (turn) =>
        Effect.gen(function* () {
          const session = yield* sessions.byId(turn.sessionId);
          const owner = session.ownerUserId;
          if (owner === null) return { kind: "send" } as const;
          const sender = turn.author ?? owner;
          // Shared control turned off, or taken back from this sender, while the turn
          // waited (docs/adr/0026, decision 7).
          if (!canSteerSession(session, sender)) {
            return { kind: "refuse", words: STEERED_AFTER_SHARING_OFF } as const;
          }
          const moved = (yield* harnessLayouts.sharedConversationOf(session.id)) !== null;
          if (sender === runsAs && (moved || !sharesControl(session))) {
            return { kind: "send" } as const;
          }
          return { kind: "hand-over", sender } as const;
        }).pipe(
          Effect.catchTag("SessionNotFoundError", () => Effect.succeed({ kind: "send" } as const)),
        ),
      waiting: (wait) => recordConversationWait(wait, agentProcess.sessionId),
      handOver: (sender, turnId, check) =>
        handOverConversation(agentProcess, sender, turnId, check),
    };
  };

  /**
   * The stop of decision 6, once the process is quiescent: a turn its harness starts on its
   * own from now is recorded as interrupted by the hand-over, under its person; its input is
   * closed (the session hung up: the SDK has no end of input for a pipe, PLATFORM-FEEDBACK.md)
   * and the process recorded as ended, which frees the conversation for its next process. Its
   * capture and harvest run off the hand-over's path.
   */
  const stopForHandOver = (
    agentProcess: SessionProcess,
    toWhom: string,
    continuation: Continuation,
  ) =>
    Effect.gen(function* () {
      yield* protocolHost.detachForHandOver(agentProcess.id);
      if (agentProcess.sealantSessionId !== null) {
        const closed = yield* closeProcessPty(
          agentProcess.sealantWorkspaceId,
          agentProcess.sealantSessionId,
        );
        if (!closed) {
          return yield* new HandOverFailedError({
            reason: "process-not-stopped",
            message:
              "This conversation's process could not be stopped, so nothing was started. Try again.",
          });
        }
      }
      const recorded = yield* endAgentProcess(
        agentProcess,
        {
          how: "stopped",
          exitCode: null,
          outcome: "stopped",
          summary: `handed over to ${toWhom}`,
        },
        continuation,
      ).pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed("already-ended")));
      if (recorded === "recorded") {
        yield* finishAgentProcess(agentProcess, "turn-boundary", false).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("session engine: a handed-over process was not finished").pipe(
              Effect.annotateLogs({ processId: agentProcess.id, cause: Cause.pretty(cause) }),
            ),
          ),
          forkSealantBackground(scope),
        );
      }
    });

  const launchInRetainedWorkspace: typeof launchInRetainedWorkspaceBody = (sessionId, ...rest) =>
    whileAdmitted(removalFences, sessionId, launchInRetainedWorkspaceBody(sessionId, ...rest));

  const launchConversation = (
    sessionId: SessionId,
    next: ConversationStart,
    workspace: WorkspaceRef,
    handOver: NonNullable<RetainedLaunch["handOver"]>,
  ) =>
    launchInRetainedWorkspace(
      sessionId,
      agentLaunch(next.argv, { resumeId: next.providerSessionId, protocolStart: next.start }),
      { workspace, handOver },
    );

  /**
   * In the launch gate, start to end, its fallback included (SLNT-167): between its stop and
   * its start no agent of the session runs, and a launch admitted then would tear down the
   * next sender's. One under way makes it not now, and the host tries again.
   */
  const handOverConversation = (
    agentProcess: SessionProcess,
    sender: string,
    turnId: AgentTurnId,
    check: HandOverCheck,
  ): Effect.Effect<void, SealantPlatformError | EngineRefusal> =>
    gatedLaunch(
      agentProcess.sessionId,
      Effect.fail(handOverFailed("not-now", LAUNCH_UNDER_WAY_WORDS)),
    )(
      Effect.gen(function* () {
        // A hand-over to this sender that failed after its stop a moment ago is not tried again
        // at once: each try stops the conversation's process and starts it again (review 2 of
        // mend#572, P3-3).
        const backoffKey = `${agentProcess.sessionId}\u0000${sender}`;
        const failedBefore = failedHandOvers.get(backoffKey);
        const now = yield* Clock.currentTimeMillis;
        if (failedBefore !== undefined && now - failedBefore.at < HAND_OVER_BACKOFF_MS) {
          return yield* handOverFailed(
            "backing-off",
            `The last hand-over of this conversation failed less than a minute ago (${failedBefore.words}), so this turn was not started and nothing was stopped. Send it again in a minute.`,
          );
        }
        const session = yield* sessions.byId(agentProcess.sessionId);
        // Read first: a workspace sealant no longer knows refuses the hand-over before anything
        // stops.
        yield* sealant.workspaceStatus(agentProcess.sealantWorkspaceId);
        const workspace: WorkspaceRef = { id: agentProcess.sealantWorkspaceId };
        const next = yield* conversationStartOf(
          session,
          agentProcess,
          (yield* processes.byId(agentProcess.id))?.providerSessionId ??
            agentProcess.providerSessionId ??
            session.providerSessionId,
          check.selection,
        );
        // The sender's login, asked once more before anything stops: a login that went missing
        // or invalid while the turn waited refuses here, with the old process still running
        // (review of mend#572, P2-2).
        if (sender !== agentProcess.runsAs) {
          activeLogins.delete(
            `${sender}\u0000${session.harness === "claude" ? "claude" : "codex"}`,
          );
          const refused = yield* steeringRefusal(session, sender);
          if (refused !== null) {
            return yield* new LaunchRefusedError({ reason: "person-login", message: refused });
          }
        }
        const nameOf = yield* namesFor(session.id);
        const handedOver = yield* endOwnership.continueFrom([agentProcess], [], (continuation) =>
          Effect.gen(function* () {
            let stopped = false;
            const stop = check.stillQuiescent.pipe(
              Effect.flatMap((quiet) =>
                quiet
                  ? stopForHandOver(agentProcess, nameOf(sender), continuation)
                  : Effect.fail(
                      handOverFailed("not-now", "The conversation has work in progress."),
                    ),
              ),
              Effect.tap(() =>
                Effect.sync(() => {
                  stopped = true;
                }),
              ),
            );
            const launch = (
              as: string,
              stopping: Effect.Effect<void, SealantPlatformError | EngineRefusal>,
            ) =>
              launchConversation(
                session.id,
                next,
                workspace,
                stopped
                  ? { sender: as, stop: stopping, replacing: null }
                  : {
                      sender: as,
                      stop: stopping,
                      replacing: agentProcess.id,
                      beforeStop: check.stillQuiescent,
                    },
              );
            yield* launch(sender, stop).pipe(
              Effect.catch((error) =>
                Effect.gen(function* () {
                  if (!stopped) {
                    // Another start took the conversation first (a takeover into a terminal, a
                    // resume): nothing was stopped, and the turn keeps waiting for the
                    // conversation's next process (review 2 of mend#572, P3-1).
                    if (error instanceof SessionBusyError && error.reason === "conversation-held") {
                      return yield* handOverFailed("not-now", error.message);
                    }
                    return yield* Effect.fail(error);
                  }
                  // The old process stopped and the new one could not start: the waiting turn fails
                  // with the words, and the conversation goes on in a process of the person who ran
                  // it before, on their own login, taking the turns queued behind (P2-2).
                  const words = steerWords(error.message);
                  if (!(error instanceof LaunchRefusedError && error.reason === "person-login")) {
                    failedHandOvers.set(backoffKey, {
                      at: yield* Clock.currentTimeMillis,
                      words,
                    });
                  }
                  yield* conversations.failTurn(turnId, words).pipe(Effect.ignore);
                  const previous = agentProcess.runsAs ?? session.ownerUserId;
                  // No process takes the conversation's queue: the turns behind the waiting one,
                  // never sent, end with the stopped process, as at any stop.
                  const dropQueue = conversations.cancelOpenForProcess(agentProcess.id);
                  if (previous === null) {
                    yield* dropQueue;
                  } else {
                    yield* launchConversation(session.id, next, workspace, {
                      sender: previous,
                      stop: Effect.void,
                      replacing: null,
                    }).pipe(
                      Effect.catchCause((cause) =>
                        Effect.gen(function* () {
                          yield* dropQueue;
                          // Nothing runs the conversation now: the hand-over's hold ends here, so the
                          // session settles before its line says why, and the words stay on it.
                          yield* endOwnership.release(continuation);
                          yield* reconcileSession(session.id, { sweep: false }).pipe(Effect.ignore);
                          // Said on the session line, not only in a log (review 2, P3-2).
                          yield* noteLaunchWords(
                            session.id,
                            `stopped · ${nameOf(sender)}'s turn could not start (${words}), and ${nameOf(previous)}'s agent could not be started again: ${causeWords(cause).replace(/\.+$/, "")}. Resume the session to continue.`,
                          ).pipe(Effect.ignore);
                          yield* Effect.logWarning(
                            "session engine: the conversation could not be started again after a failed hand-over",
                          ).pipe(
                            Effect.annotateLogs({
                              sessionId: session.id,
                              cause: Cause.pretty(cause),
                            }),
                          );
                        }),
                      ),
                    );
                  }
                  return yield* Effect.fail(error);
                }),
              ),
            );
          }),
        );
        if (handedOver.kind === "ending") {
          return yield* handOverFailed(
            "not-now",
            "The conversation's process is ending, so nothing was stopped.",
          );
        }
        if (handedOver.kind === "held") {
          return yield* handOverFailed(
            "not-now",
            "Another start is replacing the conversation's process, so nothing was stopped.",
          );
        }
        failedHandOvers.delete(backoffKey);
        // The session crons the waiting turn stopped waiting for ended with the process: said.
        if (check.endedCrons > 0) {
          yield* noteLaunchWords(
            session.id,
            `${check.endedCrons} scheduled prompt${check.endedCrons === 1 ? "" : "s"} of ${nameOf(agentProcess.runsAs ?? sender)}'s ended with their agent after ${nameOf(sender)}'s turn waited 10 minutes`,
          ).pipe(Effect.ignore);
        }
      }).pipe(
        Effect.mapError((error) =>
          error._tag === "SealantPlatformError" || isEngineRefusal(error)
            ? error
            : handOverFailed(
                "failed",
                `The conversation could not be handed over: ${error.message}`,
                error,
              ),
        ),
        Effect.ensuring(
          Effect.suspend(() => {
            // The fold held while the hand-over ran: now it reads the processes as they are, so a
            // hand-over that left no process running settles here, once.
            return reconcileSession(agentProcess.sessionId, { sweep: false }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning(
                  "session engine: the session was not reconciled after a hand-over",
                ).pipe(
                  Effect.annotateLogs({
                    sessionId: agentProcess.sessionId,
                    cause: Cause.pretty(cause),
                  }),
                ),
              ),
            );
          }),
        ),
      ),
    );

  /** The engine-side observations a protocol adapter reports back; both launch paths and rehydrate share them. */
  const protocolHooksFor = (agentProcess: SessionProcess, fresh = false): ProtocolHostHooks => {
    const ordinaryControl = sharedControlFor(agentProcess);
    const sharedControl: ProtocolSharedControl = {
      decide: (turn) =>
        Effect.gen(function* () {
          const fork = yield* history.fork(turn.sessionId);
          const binding = yield* history.nativeBinding?.(turn.sessionId) ?? Effect.succeed(null);
          if (fork !== null && binding === null) {
            const session = yield* sessions.byId(turn.sessionId).pipe(Effect.orDie);
            const sender = turn.author ?? session.ownerUserId;
            if (sender === null || !isConversationHarness(session.harness))
              return { kind: "refuse", words: "This fork has no supported provider identity." };
            if (fork.operation.progress.kind !== "complete")
              return {
                kind: "refuse",
                words:
                  "This fork has not bound its native conversation. Retry its preparation before sending.",
              };
            if (
              sender !== session.ownerUserId &&
              (!canSteerSession(session, sender) ||
                capture === null ||
                agentProcess.runsAs === null)
            )
              return {
                kind: "refuse",
                words: "This fork can only use its owner's login in this environment.",
              };
            const project = yield* projects.byId(session.projectId).pipe(Effect.orDie);
            const member = yield* organizations.membershipIn(project.organizationId, sender);
            if (
              member === null ||
              !canSeeProject(project, {
                userId: sender,
                organizationId: member.organization.id,
                role: member.role,
              })
            )
              return {
                kind: "refuse",
                words: "This account can no longer access the fork's project.",
              };
            if ((yield* personPlatform.loginOf(sender, session.harness))._tag !== "active")
              return {
                kind: "refuse",
                words: "Connect and select your own provider login before sending to this fork.",
              };
          }
          return ordinaryControl === undefined
            ? { kind: "send" }
            : yield* ordinaryControl.decide(turn);
        }),
      waiting: (wait) => ordinaryControl?.waiting(wait) ?? Effect.void,
      handOver: (sender, turnId, check) =>
        ordinaryControl?.handOver(sender, turnId, check) ?? Effect.void,
    };
    return {
      ...(sharedControl === undefined ? {} : { sharedControl }),
      beforeDispatch: () => sealSessionOrigin(agentProcess, fresh),
      onSessionReady: (providerSessionId) =>
        Effect.gen(function* () {
          const fork = yield* history.fork(agentProcess.sessionId);
          const binding = yield* (
            history.nativeBinding?.(agentProcess.sessionId) ?? Effect.succeed(null)
          );
          if (
            fork !== null &&
            binding === null &&
            !(yield* history.bindNative(agentProcess.sessionId, providerSessionId))
          )
            yield* Effect.die(
              "The native fork identity conflicts with its durable receipt. Recovery is required.",
            );
        }),
      restoreNotes: (turn) => restoreNotesOf(turn),
      replaceSelection: (sender, turn, check) =>
        handOverConversation(agentProcess, sender, turn.id, check),
      onRequestChanged: (changedSessionId) =>
        reconcileSession(changedSessionId, { sweep: false }).pipe(
          Effect.catchTag("SessionNotFoundError", () => Effect.void),
          Effect.asVoid,
        ),
      onTurnCompleted: (turn, native) =>
        Effect.gen(function* () {
          // A turn refused for its login, in a person executor: its person's logins are
          // written into their home once more (docs/adr/0016, decision 5), off the turn's path.
          if (
            layoutSteps.personPossible() &&
            turn.status === "failed" &&
            isAuthenticationFailure(turn.error)
          ) {
            yield* reloginAfterFailure(agentProcess).pipe(forkSealantBackground(scope));
          }
          // A provider that refused reasoning another account made (decision 6): the turn
          // fails with the reason and who can continue; nothing is retried.
          if (
            layoutSteps.personPossible() &&
            turn.status === "failed" &&
            isForeignReasoningRefusal(turn.error)
          ) {
            yield* sayForeignReasoning(turn, agentProcess).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("session engine: a refused turn's words were not set").pipe(
                  Effect.annotateLogs({ turnId: turn.id, cause: Cause.pretty(cause) }),
                ),
              ),
            );
          }
          // A command the agent ran may have been stopped at the workspace's memory limit:
          // said under this turn, off the turn's path.
          yield* memoryLimitHitOf(agentProcess, "process").pipe(
            Effect.flatMap((hit) =>
              hit === null
                ? Effect.void
                : conversations.setTurnMemoryLimit(turn.id, hit).pipe(Effect.ignore),
            ),
            forkSealantBackground(scope),
          );
          const currentSession = yield* sessions.byId(turn.sessionId);
          const run =
            agentProcess.sealantRunId === null
              ? null
              : yield* sessionRuns.bySealantRunId(agentProcess.sealantRunId);
          yield* sealTurnBoundary(currentSession, agentProcess, turn, native, {
            sealantRunId: agentProcess.sealantRunId,
            sequence: run?.lastSeenSequence ?? 0n,
          });
          yield* refreshChangeHead(currentSession).pipe(Effect.ignore);
        }).pipe(Effect.catchTag("SessionNotFoundError", () => Effect.void)),
    };
  };

  const launchProtocol = Effect.fn("SessionEngine.launchProtocol")(function* (
    sessionId: SessionId,
    requested: LaunchStart,
    author: string | null,
    launchCorrelationId: string | null = null,
    forceFreshWorkspace = false,
    /**
     * A mode switch's: the agent it just ended held the current workspace, and its
     * successor starts there (one live agent process at a time, same executor).
     */
    handedOver = false,
  ) {
    const session = yield* sessions.byId(sessionId);
    yield* requireReplacementSender(session, author).pipe(
      Effect.mapError((error) => layoutRefused(error.message)),
    );
    // A start that opens with another person's words is their turn: refused, as at submit,
    // when it could not run on their own login (review of mend#572, P2-2).
    if ((requested.prompt?.trim() ?? "") !== "") yield* refuseSteeringAt(session, author);
    const rows = yield* processes.listForSession(sessionId);
    if (rows.some(isLiveAgentProcess)) {
      return yield* new SessionBusyError({
        reason: "agent-live",
        message: "The session already has a live agent process.",
      });
    }
    // A conversation from here on (SLNT-1235): a page that opens it while it starts reads so.
    yield* sessions.setMode(sessionId, "conversation");
    const previous = currentAgentProcess(rows);
    // A continuation that names neither a model nor an effort (a resume, a stopped session's
    // follow-up) runs on what the session was started with (docs/models-audit.md); a start
    // that names either is taken as given.
    const withModel: LaunchStart =
      requested.model === undefined && requested.effort === undefined
        ? {
            ...requested,
            ...(session.model === null ? {} : { model: session.model }),
            ...(session.effort === null ? {} : { effort: session.effort }),
          }
        : requested;
    // A first agent over an imported conversation (SLNT-895) resumes it by its own id, in
    // the permission mode it ran in, unless the start names one.
    const pendingImport = previous === null ? yield* undeliveredImportOf(session) : null;
    const recordedPermissionMode =
      lastPermissionMode(rows) ?? pendingImport?.permissionMode ?? undefined;
    const start: LaunchStart =
      requested.permissionMode === undefined && recordedPermissionMode !== undefined
        ? { ...withModel, permissionMode: recordedPermissionMode }
        : withModel;
    // Any prior same-harness agent resumes by provider id — a PTY-born
    // session picked up in protocol mode continues the same conversation
    // (mode switch), not a fresh one.
    const binding = yield* history.nativeBinding?.(sessionId) ?? Effect.succeed(null);
    const providerSessionId =
      binding?.providerSessionId ??
      (previous !== null && previous.harness === session.harness
        ? (previous.providerSessionId ?? undefined)
        : (pendingImport?.nativeId ?? undefined));
    const composed = composeProtocolArgv(session.harness, start, providerSessionId);
    if (composed instanceof ProtocolHarnessUnsupportedError) {
      return yield* Effect.fail(composed);
    }
    // Admitted and composable: the model and effort this launch runs on are the session's
    // from here, written before the workspace builds so the row says what runs.
    yield* sessions.setLaunchOptions(sessionId, {
      model: start.model ?? null,
      effort: start.effort ?? null,
    });
    // The first message is the session's opening turn from here (SLNT-1237), before the
    // workspace builds: a reload or another device reads it, and the session's title from it,
    // while the agent starts. It waits for the process this launch brings up, which takes it
    // first; the submit at the launch's end finds it by the correlation id and moves nothing
    // more. A launch that carries its own id (a follow-up's) keeps submitting at the end.
    const openingInput = start.prompt?.trim() ?? "";
    const correlation =
      launchCorrelationId ?? (openingInput === "" ? null : `opening:${crypto.randomUUID()}`);
    // Messages sent from here until its process is hosted wait for it (`sendMessage`), the
    // opening turn written first; set before anything this launch awaits can fail, and cleared
    // however it ends.
    const starting = (conversationStarting: boolean) =>
      sessionScopes.update(sessionId, (state) => ({ ...state, conversationStarting }));
    return yield* sessionScopes.hold(sessionId)(
      Effect.acquireUseRelease(
        starting(true),
        () =>
          Effect.gen(function* () {
            if (launchCorrelationId === null && correlation !== null) {
              yield* conversations
                .queueOpeningTurn(sessionId, openingInput, author, correlation)
                .pipe(Effect.catchTag("HistoryAdmissionRefusedError", () => Effect.succeed(null)));
            }
            // A fresh-workspace relaunch must carry the harvested state with it: the composed
            // argv resumes by provider id, and without the restored transcript the harness
            // refuses the resume ("No conversation found"). A first launch (no prior protocol
            // process) keeps the explicit null, which skips the read and stays hot-claimable.
            const located =
              providerSessionId === undefined || binding !== null
                ? null
                : yield* harnessStateFor(session).pipe(
                    Effect.catchTag("HarnessStateNotFoundError", () => Effect.succeed(null)),
                  );
            const launchPlan = agentLaunch(composed, {
              launchCorrelationId: correlation,
              resumeId: providerSessionId ?? null,
              protocolStart: start,
              protocolAuthor: author,
            });
            const launchFresh = () => launchInternal(sessionId, { ...launchPlan, state: located });
            const retainCurrentWorkspace =
              !forceFreshWorkspace && (yield* retainedWorkspaceAvailable(session, handedOver));
            return yield* retainCurrentWorkspace
              ? launchInRetainedWorkspace(sessionId, launchPlan).pipe(
                  Effect.catchTag("SessionNotLiveError", launchFresh),
                )
              : launchFresh();
          }),
        () => starting(false),
      ),
    );
  });

  /** Start the next coding-agent run without replacing a workspace retained by live leases. */
  const launchInRetainedWorkspaceBody = Effect.fn("SessionEngine.launchInRetainedWorkspace")(
    function* (sessionId: SessionId, plan: LaunchPlan, retained: RetainedLaunch = {}) {
      const {
        argv,
        nativeImport,
        launchCorrelationId,
        resumeId: providerSessionId,
        protocolStart,
        protocolAuthor,
      } = plan;
      const workspaceOverride = retained.workspace ?? null;
      const executorOwnerUserId = retained.executorOwnerUserId ?? null;
      const handOver = retained.handOver ?? null;
      const session = yield* sessions.byId(sessionId);
      if (plan.role === "agent")
        yield* requireReplacementSender(session, protocolAuthor ?? session.ownerUserId).pipe(
          Effect.mapError((error) => layoutRefused(error.message)),
        );

      // As at a cold launch: a run the session's settle left open takes its words first.
      yield* settleRunsOfSettled(sessionId);
      const project = yield* projects.byId(session.projectId);
      const worktree = worktreePathOf(project.storePath, session.worktree);
      const workspace =
        workspaceOverride ??
        (yield* workspaceForSupportingProcess(session).pipe(
          Effect.catchTag("SealantPlatformError", () =>
            Effect.fail(new SessionNotLiveError({ sessionId })),
          ),
        ));
      // Read before this launch writes the workspace onto the session's row: a session that
      // joined another person's executor keeps running there on that person's login.
      const workspaceLogin = yield* launchLoginOfWorkspace(
        session,
        SealantWorkspaceId.make(workspace.id),
      );
      const launchedWithLoginOf = protocolStart === null ? null : workspaceLogin;
      if (nativeImport !== null) {
        yield* placeConvertedFiles(
          session,
          workspace,
          worktree,
          nativeImport.files,
          ".mend-native-import-retained",
        );
      }
      yield* socketHost
        .start(sessionId, socketApiFor(sessionId))
        .pipe(withSealantRequestPriority("normal"))
        .pipe(Effect.ignore);
      if (capture !== null && !helperStagedIn.has(workspace.id)) {
        const executorLayout = yield* layoutSteps.layoutOfLaunch(
          yield* executorLaunchIdOf(session, SealantWorkspaceId.make(workspace.id)),
        );
        yield* sealant
          .exec(workspace.id, [
            "sh",
            "-c",
            workspaceScriptStaging(SESSION_SOCKET_MOUNT_PATH, {
              gitCredentialHelper: executorLayout === "person",
            }),
          ])
          .pipe(
            Effect.flatMap((result) =>
              result.exitCode === 0
                ? Effect.sync(() => helperStagedIn.add(workspace.id))
                : Effect.logWarning(
                    "session engine: the mend helper was not restaged in the executor",
                  ).pipe(Effect.annotateLogs({ sessionId, stderr: result.stderr })),
            ),
            Effect.catch((error) =>
              Effect.logWarning(
                "session engine: the mend helper was not restaged in the executor",
              ).pipe(Effect.annotateLogs({ sessionId, message: error.message })),
            ),
          );
      }
      const interactiveShell = asksInteractiveShell(argv);
      // Per-person harness homes (docs/adr/0016): in a person-layout executor the session's
      // owner runs as their own user, made there at their first process (a join's one more
      // exec, and the worktree repair beside it, never awaited), and their own deliveries go
      // into their own home beside their logins (Delivery 15). Null in a shared executor,
      // which asks nothing more than before.
      //
      // Shared steering (decision 6): a conversation's process runs as the person whose turn
      // it runs. A hand-over names them; a start that opens with a steerer's turn while control
      // is shared starts as them, so their turn needs no hand-over of its own.
      const sender =
        handOver?.sender ??
        (protocolStart !== null &&
        protocolAuthor !== null &&
        canSteerSession(session, protocolAuthor) &&
        isConversationHarness(session.harness)
          ? protocolAuthor
          : session.ownerUserId);
      const settleUnlessHandedOver = (words: string) =>
        handOver === null ? settleSession(sessionId, "failed", words) : Effect.void;
      /** Settles the session failed after a step's failure or defect; an interruption leaves it. */
      const settleFailedUnlessInterrupted = (cause: Cause.Cause<unknown>, words: string) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : settleSession(sessionId, "failed", `${words}: ${failureWords(cause)}`).pipe(
              Effect.ignore,
            );
      // An executor marked to retire takes nobody but its launcher, and nobody while it is
      // being replaced (docs/adr/0016, decision 14).
      const retired = yield* retirementRefusalFor(SealantWorkspaceId.make(workspace.id), sender);
      if (retired !== null) {
        yield* settleUnlessHandedOver(retired);
        return yield* new WorkspaceRetiringError({ message: retired });
      }
      const personStart = yield* startAsPerson(
        session,
        workspace,
        Effect.succeed(sender),
        interactiveShell ? "shell" : session.harness,
        // A hand-over needs only the sender's user, home and logins: in the conversation
        // home nothing personal of theirs is read, and what their tools read (their secret
        // files, their dotfiles) arrived at their first process here (Performance).
        {
          agent: handOver === null,
          resumeId: interactiveShell ? null : providerSessionId,
          conversation: handOver !== null,
        },
      ).pipe(
        onFailureOrDefect((cause) => {
          const error = Option.getOrUndefined(Cause.findErrorOption(cause));
          return settleUnlessHandedOver(
            // A start refused before anything ran (a login not connected, a launch Mend
            // cannot name) is no failed resume: the session never ran here.
            error !== undefined &&
              error._tag === "LaunchRefusedError" &&
              (error.reason === "person-login" || error.reason === "harness-layout")
              ? `launch refused · ${error.message}`
              : error !== undefined &&
                  error._tag === "LaunchStepFailedError" &&
                  error.reason === "pi-profile-not-delivered"
                ? `launch failed: ${error.message}`
                : `resume failed: ${failureWords(cause)}`,
          ).pipe(Effect.ignore);
        }),
      );
      const startAs = personStart;
      // In a person executor the person's own secret files were written above, as them.
      let withheldSecretFiles: ReadonlyArray<string> = [];
      let executorOwner: string | null = null;
      if (personStart === null) {
        // A secret file delivered at a path reserved since goes before its directory is
        // captured, or the resume stops here: relocating anyway could save it.
        yield* evictReservedSecretFiles(session, workspace).pipe(
          onFailureOrDefect((cause) => settleFailedUnlessInterrupted(cause, "resume failed")),
        );
        const relocation = relocateHarnessHome(session, workspace);
        if (capture === null) {
          yield* relocation.pipe(
            Effect.catch((error) =>
              Effect.logWarning("session engine: harness-home relocation failed").pipe(
                Effect.annotateLogs({ sessionId, error: String(error) }),
              ),
            ),
          );
        } else {
          // A retained executor may predate this layout. Re-run the idempotent relocation
          // before every join or resume rather than start another process with an ephemeral
          // HOME.
          yield* relocation.pipe(
            onFailureOrDefect((cause) => settleFailedUnlessInterrupted(cause, "resume failed")),
          );
        }
        // The owner's secret files again (docs/adr/0010): a retained executor may predate a
        // file the owner added or replaced since its launch, and this run reads the home as
        // it is now. Only into a home that is the owner's (decision 3): whose it is is decided
        // from the executor, never from how the launch reached it. A join names the lease
        // holder's owner; any other retained run (resume, follow-up, shell resume, mode
        // switch) reads whose launch made the executor (`launchLoginOfWorkspace`), because a
        // session that once joined another person's executor keeps that executor on its row.
        // Delivering there would put the owner's files where the holder's agent reads them,
        // replace the holder's own at the same path, and remove the holder's files as stale.
        // Unknown reads as another person's: nothing is written, and the session line says
        // so.
        executorOwner = workspaceOverride === null ? workspaceLogin : executorOwnerUserId;
        const homeIsOwners = session.ownerUserId !== null && executorOwner === session.ownerUserId;
        withheldSecretFiles =
          homeIsOwners || session.ownerUserId === null
            ? []
            : (yield* secretFiles.list(session.ownerUserId)).map((file) => file.path);
        if (homeIsOwners) {
          yield* deliverSecretFiles(session, workspace).pipe(
            Effect.catch((error) =>
              Effect.logWarning("session engine: secret files were not written").pipe(
                Effect.annotateLogs({ sessionId, message: error.message }),
              ),
            ),
          );
        } else if (session.ownerUserId !== null) {
          yield* Effect.logInfo(
            executorOwner === null
              ? "session engine: secret files not written · Mend cannot say whose the executor is"
              : "session engine: secret files not written · the executor is another person's",
          ).pipe(Effect.annotateLogs({ sessionId, withheld: withheldSecretFiles.length }));
        }
      }
      // A retained workspace may hold a repository whose add this server did not see end
      // (docs/adr/0011): settle it from what the workspace holds, as a fresh launch would.
      // Never the launch's to fail on.
      yield* relinkRepositories(session, workspace).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logWarning("session engine: repositories were not relinked").pipe(
                Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) }),
              ),
        ),
      );
      // With no pi live here, a pi launch runs on its owner's freshly delivered profile, on
      // none, or not at all, as a fresh launch does (`deliverPiProfile`): the harness home may
      // hold whoever's pi ran here last. With a pi live here, whoever's it is, the launch runs
      // on the profile already there; pi reads one profile per harness home, and per-person
      // homes (docs/adr/0016) are what give each person their own (`deliverToPerson`).
      if (personStart === null && session.harness === "pi" && !interactiveShell) {
        const piLive = (yield* processes.listLiveForWorkspace(
          SealantWorkspaceId.make(workspace.id),
        )).some((process) => process.harness === "pi" && AGENT_PROCESS_KINDS.has(process.kind));
        if (!piLive) {
          // A home that shares one set of logins gets the person's servers only when it is
          // theirs (docs/adr/0024).
          const mcpOf =
            executorOwner !== null && executorOwner === session.ownerUserId ? executorOwner : null;
          yield* deliverPiProfile(session, project, workspace, mcpOf).pipe(
            onFailureOrDefect((cause) => settleFailedUnlessInterrupted(cause, "launch failed")),
          );
        }
      }
      const shapedArgv = interactiveShell ? interactiveShellArgv(session.workspaceImage) : argv;
      // A Codex in a home that is not the launcher's (a join) touches no thread's memory mode:
      // the home owner's selection stands. It starts with its memory off and makes no thread
      // anyone's Codex will summarise. In a person executor every home is its person's own.
      // Decided on what runs, not the harness's name: a `mend run -- codex` is a Codex too.
      const ownHome =
        personStart !== null ||
        capture === null ||
        !launchesCodex(shapedArgv) ||
        (session.ownerUserId !== null &&
          (yield* liveHomeOwnerOf(session, SealantWorkspaceId.make(workspace.id))) ===
            session.ownerUserId);
      const codexMemoryOn =
        personStart !== null ||
        (ownHome && (yield* withholdCodexThreads(session, workspace, shapedArgv, [])));
      const claudePin =
        protocolStart === null
          ? withClaudeSessionId(shapedArgv, crypto.randomUUID())
          : { argv: shapedArgv, providerSessionId: null };
      const memoryShapedArgv = withCodexLogin(
        yield* withClaudeSettings(
          session,
          codexMemoryOn ? claudePin.argv : withCodexMemoryOff(claudePin.argv, { join: !ownHome }),
          personStart === null ? null : sender,
          protocolStart === null,
          personStart?.logins.claude,
        ),
        personStart?.logins.codex,
      );
      // opencode's conversations as they stand before it starts: what it starts afterwards is its
      // own (`opencodeConversationOf`). Read now, before the harness can write a new one.
      const opencodeAtLaunch =
        session.harness === "opencode" && !interactiveShell && protocolStart === null
          ? yield* opencodeLaunchSnapshot(
              session,
              project.storePath,
              workspace,
              personStart !== null && session.ownerUserId !== null
                ? personalPlaceOf(session.ownerUserId)
                : SHARED_PLACE,
            ).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("session engine: opencode launch snapshot not read").pipe(
                  Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) }),
                  Effect.as(null),
                ),
              ),
            )
          : null;
      const personRunsAs = personStart === null ? null : (sender ?? session.ownerUserId);
      const personal =
        interactiveShell || plan.role !== "agent"
          ? { mcp: PersonalMcp.none("not an agent"), words: null }
          : yield* personalMcpFor({
              session,
              workspace,
              harness: session.harness,
              person: mcpPersonOf({
                runsAs: personRunsAs,
                holder: executorOwner,
                sessionOwner: session.ownerUserId,
                onceShared: !neverShared(session),
                terminal: protocolStart === null,
              }),
              as:
                personStart === null || personRunsAs === null
                  ? null
                  : { accountId: personRunsAs, user: personStart.user },
            });
      const launchedArgv =
        protocolStart === null
          ? withHarnessBootstrap(session.harness, memoryShapedArgv, {
              captured: capture !== null,
              person: personStart !== null,
              mcp: personal.mcp,
            })
          : withHarnessSetup(session.harness, memoryShapedArgv, {
              captured: capture !== null,
              person: personStart !== null,
              mcp: personal.mcp,
            });
      // A person's `install.sh` at their first process here: their agent starts beside it,
      // unless they turned on "Start my agents after install.sh" (docs/adr/0016, decision 11).
      const bootstrapWaited = yield* awaitBootstrap(
        personStart?.delivered?.bootstrap ?? null,
        session.ownerUserId === null
          ? Effect.succeed(false)
          : userDotfilesRepo.startAgentsAfterInstall(session.ownerUserId),
      );
      // A once-shared conversation's agent starts in its conversation home, as its sender,
      // in the neutral context (docs/adr/0016, decision 6).
      // A terminal agent of a once-shared session (a takeover) continues it there too, under
      // the same one-live-process take (review of mend#572, P2-3).
      const replacement = yield* history.nativeBinding?.(session.id) ?? Effect.succeed(null);
      const executorLaunch =
        (personStart === null && replacement === null) ||
        interactiveShell ||
        !isConversationHarness(session.harness)
          ? null
          : yield* executorLaunchIdOf(session, SealantWorkspaceId.make(workspace.id));
      const conversation =
        executorLaunch === null
          ? null
          : yield* conversationOf(session, executorLaunch, protocolStart === null);
      // Its files reach the home only after the hand-over below, so the hand-over starts fresh.
      const pendingImport = interactiveShell ? null : yield* undeliveredImportOf(session);
      const inConversation =
        conversation === null || executorLaunch === null || sender === null
          ? null
          : yield* startInConversation({
              session,
              workspace,
              launchId: executorLaunch,
              conversation,
              sender,
              personEnv: personStart?.env ?? {},
              providerSessionId: pendingImport !== null ? null : providerSessionId,
              model: protocolStart?.model ?? null,
              stop: handOver?.stop ?? null,
              replacing: handOver?.replacing ?? null,
              ...(handOver?.beforeStop === undefined ? {} : { beforeStop: handOver.beforeStop }),
            }).pipe(
              onFailureOrDefect((cause) => {
                const error = Option.getOrUndefined(Cause.findErrorOption(cause));
                return settleUnlessHandedOver(
                  error instanceof LaunchRefusedError && error.reason === "person-login"
                    ? `launch refused · ${error.message}`
                    : `resume failed: ${failureWords(cause)}`,
                ).pipe(Effect.ignore);
              }),
            );
      const releaseRetainedTake = Effect.suspend(() =>
        inConversation === null || inConversation.fence === null
          ? Effect.void
          : harnessLayouts.releaseConversation(sessionId, { fence: inConversation.fence }),
      );
      // A hand-over outside a conversation home (none should reach here): the old process
      // still stops before the next one starts, never beside it.
      if (handOver !== null && inConversation === null) yield* handOver.stop;
      const homeArgv =
        conversation === null || inConversation === null
          ? launchedArgv
          : conversationArgv({
              harness: conversation.harness,
              argv:
                protocolStart === null
                  ? withPermissionDefaults(session.harness, claudePin.argv)
                  : shapedArgv,
              resumePath: inConversation.resumePath,
              terminal: protocolStart === null,
              login: inConversation.login,
              mcp: personal.mcp,
            });
      const nativeBootstrap = yield* prepareNativeFork(
        session,
        workspace,
        protocolStart !== null,
        conversation?.owner ?? null,
        inConversation?.resumePath ?? null,
      ).pipe(Effect.onError(() => releaseRetainedTake));
      const importedDelivery =
        nativeBootstrap === undefined && pendingImport !== null
          ? yield* prepareImportedConversation(
              session,
              workspace,
              protocolStart !== null,
              conversation?.owner ?? null,
            ).pipe(Effect.onError(() => releaseRetainedTake))
          : undefined;
      const startedArgv =
        nativeBootstrap === undefined ? homeArgv : nativeBootstrapArgv(homeArgv, nativeBootstrap);
      const resourceEnv = yield* resourceEnvOf(session, workspace, sender, true);
      if (!interactiveShell) {
        // A retained executor already has its mounts. Read its launch record, never provision
        // the project's current settings again; a joined session has no mount record of its own.
        yield* Effect.gen(function* () {
          const holder = yield* sessions.executorSessionOf(SealantWorkspaceId.make(workspace.id));
          const mounted = holder ?? session;
          const repositorySessions =
            holder === null || holder.id === sessionId ? [sessionId] : [holder.id, sessionId];
          const repositories = (yield* Effect.forEach(repositorySessions, (id) =>
            sessionRepositories.listForSession(id),
          )).flat();
          yield* appendWorkspaceNote(
            workspace,
            project,
            worktree,
            mounted.referenceMounts,
            mounted.extraMounts,
            repositories,
            session.worktreeId,
            startAs === null
              ? null
              : { sessionId, user: startAs.user, env: inConversation?.env ?? startAs.env },
            startAs !== null &&
              imageHasScreen(
                (yield* sessions.executorSessionOf(SealantWorkspaceId.make(workspace.id)))
                  ?.workspaceImage ?? session.workspaceImage,
              ),
            session.purpose,
          );
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.logWarning("session engine: the workspace note was not written").pipe(
                  Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) }),
                ),
          ),
        );
      }
      const records = launchRecords[plan.role];
      const processId = SessionProcessId.make(crypto.randomUUID());
      const workspaceId = SealantWorkspaceId.make(workspace.id);
      // The screen runs as the session's owner: a steerer's process cannot open its cookie.
      const onScreen =
        startAs === null || sender !== session.ownerUserId
          ? null
          : yield* displayOfLaunch(
              sessionId,
              workspaceId,
              (yield* sessions.executorSessionOf(workspaceId))?.workspaceImage ??
                session.workspaceImage,
              startAs.user,
            );
      const pty = yield* refuseIfStoppedDuringLaunch(sessionId).pipe(
        Effect.andThen(
          sealant.openSession(
            workspace.id,
            onScreen === null ? startedArgv : onScreenPath(startedArgv),
            launchOpenOptions({
              pipe: protocolStart !== null,
              person:
                startAs === null
                  ? null
                  : { user: startAs.user, env: inConversation?.env ?? startAs.env },
              resources: resourceEnv,
              env: {
                ...records.processEnv(processId),
                ...(startAs === null ? inConversation?.env : {}),
                ...(onScreen === null ? {} : screenEnvOf(onScreen.display, onScreen.user)),
              },
            }),
          ),
        ),
        Effect.onError(() => releaseRetainedTake),
        onFailureOrDefect((cause) =>
          settleUnlessHandedOver(`resume failed: ${failureWords(cause)}`).pipe(Effect.ignore),
        ),
      );
      const sealantRunId = SealantRunId.make(pty.runId);
      const claudeSessionFlag = startedArgv.indexOf("--session-id");
      const protocolProviderSessionId =
        protocolStart !== null && session.harness === "claude" && claudeSessionFlag >= 0
          ? (startedArgv.at(claudeSessionFlag + 1) ?? null)
          : null;
      // The PTY just opened in the retained workspace is this launch's until its process row
      // names it: any end before that — a refusal, a write that died, a shutdown — closes it.
      // The workspace stays with what holds it.
      const agentProcess = yield* untilRecorded(
        () => closeProcessPty(SealantWorkspaceId.make(workspace.id), pty.id).pipe(Effect.ignore),
        (unrecorded) =>
          Effect.gen(function* () {
            if (records.recordsRun) {
              const previousRun = yield* sessionRuns.latestForSession(sessionId);
              // Refused in words only over a run of the session still live.
              yield* createSessionRun({
                sessionId,
                harness: session.harness,
                sealantRunId,
                sealantWorkspaceId: SealantWorkspaceId.make(workspace.id),
                sealantSessionId: pty.id,
                ...(previousRun === null
                  ? {}
                  : {
                      environmentRevision: previousRun.environmentRevision,
                      environmentVariableNames: previousRun.environmentVariableNames,
                      secretRevision: previousRun.secretRevision,
                      secretNames: previousRun.secretNames,
                    }),
              });
            }
            yield* sessions.setSealantIds(
              sessionId,
              records.recordsRun ? sealantRunId : null,
              SealantWorkspaceId.make(workspace.id),
            );
            yield* sessions.setSealantSessionId(sessionId, pty.id);
            return yield* unrecorded.record(
              processes.create(
                records.process({
                  id: processId,
                  sessionId,
                  sealantWorkspaceId: SealantWorkspaceId.make(workspace.id),
                  sealantSessionId: pty.id,
                  sealantRunId,
                  launchCorrelationId,
                  kind: protocolStart === null ? "agent-pty" : "agent-protocol",
                  harness: interactiveShell ? "shell" : session.harness,
                  providerSessionId: interactiveShell
                    ? null
                    : (nativeImport?.providerSessionId ??
                      protocolProviderSessionId ??
                      providerSessionId ??
                      claudePin.providerSessionId),
                  protocolOptions:
                    protocolStart === null
                      ? null
                      : {
                          model: protocolStart.model ?? null,
                          effort: protocolStart.effort ?? null,
                          permissionMode: protocolStart.permissionMode ?? "bypass",
                        },
                  label: session.harness,
                  argv: shapedArgv,
                  // The person a process runs as is recorded on it (docs/adr/0016, decision 1).
                  runsAs: inConversation?.runsAs ?? (personStart === null ? null : sender),
                }),
              ),
            );
          }),
        // The take goes back with the start that failed, not 2 minutes later (review 2, P3-2).
      ).pipe(Effect.onError(() => releaseRetainedTake));
      // The session runs this way from here on (SLNT-1235): its agent has started.
      const startedMode = launchModeOf(plan);
      if (startedMode !== null) yield* sessions.setMode(sessionId, startedMode);
      if (inConversation !== null && inConversation.fence !== null) {
        yield* bindConversationProcess(agentProcess, inConversation.fence).pipe(
          onFailureOrDefect((cause) =>
            closeProcessPty(SealantWorkspaceId.make(workspace.id), pty.id).pipe(
              Effect.andThen(
                observeAgentEnd(
                  agentProcess,
                  // Refused: another start took this conversation. A bind that died is a
                  // failed resume.
                  Option.isSome(Cause.findErrorOption(cause))
                    ? {
                        how: "stopped",
                        exitCode: null,
                        outcome: "stopped",
                        summary: "another start took this conversation",
                      }
                    : {
                        how: "exited",
                        exitCode: null,
                        outcome: "failed",
                        summary: `resume failed: ${failureWords(cause)}`,
                      },
                  () => Effect.void,
                ),
              ),
              // A hand-over's own failure is its waiting turn's, never the session's (review of
              // mend#572, P3-5).
              Effect.andThen(settleUnlessHandedOver(`resume failed: ${failureWords(cause)}`)),
              Effect.ignore,
            ),
          ),
        );
      }
      if (opencodeAtLaunch !== null) {
        yield* writeOpencodeLaunchSnapshot(
          processStatePathOf(project.storePath, sessionId, agentProcess.id),
          opencodeAtLaunch,
        ).pipe(
          Effect.catch((error) =>
            Effect.logWarning("session engine: opencode launch snapshot not kept").pipe(
              Effect.annotateLogs({ sessionId, error: String(error) }),
            ),
          ),
        );
      }
      if (protocolStart !== null) {
        yield* protocolHost
          .attach({
            process: agentProcess,
            pipe: protocolPipeOf(sealant, agentProcess.sealantWorkspaceId, pty.id),
            cwd: "/workspace/repo",
            claudePlanFile: yield* claudePlanFileFor(agentProcess),
            model: protocolStart.model,
            effort: protocolStart.effort,
            permissionMode: protocolStart.permissionMode ?? "bypass",
            hooks: protocolHooksFor(
              agentProcess,
              session.providerSessionId === null &&
                inConversation?.resumePath == null &&
                importedDelivery === undefined,
            ),
            launchedWithLoginOf,
            nativeBootstrap,
            resumePath: inConversation?.resumePath ?? importedDelivery?.resumePath ?? null,
            // The payer of every turn the process runs: the person it runs as (decision 6).
            runsAs: agentProcess.runsAs,
            login: protocolLoginOf(session.harness, personStart?.logins, inConversation),
          })
          .pipe(
            // A defect too. An interruption (a shutdown) leaves the process row for recovery.
            onFailureOrDefect((cause) =>
              Effect.gen(function* () {
                yield* protocolHost.detach(agentProcess.id);
                yield* conversations.cancelOpenForProcess(agentProcess.id);
                yield* closeProcessPty(agentProcess.sealantWorkspaceId, pty.id).pipe(Effect.ignore);
                yield* observeAgentEnd(
                  agentProcess,
                  {
                    how: stoppedDuringLaunch(sessionId) ? "stopped" : "exited",
                    exitCode: null,
                    outcome: stoppedDuringLaunch(sessionId) ? "stopped" : "failed",
                    summary: stoppedDuringLaunch(sessionId)
                      ? null
                      : `protocol initialization failed: ${failureWords(cause)}`,
                  },
                  finishIfRecorded(agentProcess, "turn-boundary"),
                ).pipe(Effect.catchTag("SessionNotFoundError", () => Effect.void));
              }).pipe(Effect.ignore),
            ),
          );
      }
      // See launchInternal: reopen unconditionally so a retried row settles again, and before
      // the TTL renewal asks the platform anything.
      yield* records.opened(sessionId);
      // The agent runs over the delivered files: a later launch resumes its saved state, and
      // the import is never delivered again.
      if (importedDelivery !== undefined) yield* importedConversations.markDelivered(sessionId);
      if (onScreen !== null) yield* screenBesideAgent(sessionId);
      // The retained executor answered and started this process: what an earlier look at it
      // concluded (`executor not answering · …`) no longer holds (review 2026-09-28 (12) #5).
      yield* clearStaleStartSummary(sessionId);
      if (opencodeAtLaunch === null && session.harness === "opencode" && !interactiveShell) {
        yield* noteLaunchWords(sessionId, OPENCODE_SNAPSHOT_MISSING).pipe(Effect.ignore);
      }
      if (personal.words !== null) {
        yield* noteLaunchWords(sessionId, personal.words).pipe(Effect.ignore);
      }
      yield* watchBootstrap(sessionId, bootstrapWaited);
      // An optional login sealant left out (pi's or opencode's ChatGPT), said once it started.
      for (const words of personStart?.loginsLeftOut ?? []) {
        yield* noteLaunchWords(sessionId, words).pipe(Effect.ignore);
      }
      // After the stale words go, which would take a `secret files · …` line with them.
      if (withheldSecretFiles.length > 0) {
        yield* noteLaunchWords(
          sessionId,
          secretFilesWithheldWords(
            withheldSecretFiles,
            executorOwner === null ? "unknown" : "another person",
          ),
        ).pipe(Effect.ignore);
      }
      // As at a cold launch, on the machine that is already up (`agentStartingWords`).
      const startingWords =
        protocolStart === null && !interactiveShell
          ? agentStartingWords(session.harness, false)
          : null;
      if (startingWords !== null) yield* noteLaunchWords(sessionId, startingWords);
      yield* records.supervise(sessionId, sealantRunId);
      yield* forkSealantBackground(watchProcess(agentProcess), scope);
      yield* renewWorkspaceLease(sessionId, agentProcess.sealantWorkspaceId);
      if (protocolStart !== null) {
        const openingInput = protocolStart.prompt?.trim() ?? "";
        if (openingInput !== "") {
          yield* protocolHost
            .submitTurn(
              sessionId,
              openingInput,
              protocolAuthor,
              null,
              yield* forkSelectionFor(sessionId, undefined),
            )
            .pipe(
              Effect.mapError(
                (error) =>
                  new ProtocolProcessError({
                    reason: "not-live",
                    message:
                      error._tag === "HistoryAdmissionRefusedError"
                        ? error.message
                        : `Protocol process did not accept its opening turn: ${error.processId}`,
                    cause: error,
                  }),
              ),
            );
        }
      }
      return yield* sessions.byId(sessionId);
    },
  );

  const resumeSession = Effect.fn("SessionEngine.resumeSession")(function* (
    sessionId: SessionId,
    harness: string | null,
    fresh = false,
    switched: TerminalSwitch | null = null,
  ) {
    const forcePty = switched !== null;
    const handedOver = switched?.retainedWorkspace ?? false;
    const requestedPermissionMode = switched?.permissionOverride;
    const session = yield* sessions.byId(sessionId);
    yield* requireReplacementSender(session, session.ownerUserId).pipe(
      Effect.mapError((error) => layoutRefused(error.message)),
    );

    if (isLegacyBench(session)) {
      return yield* new LegacyBenchReadOnlyError({ sessionId });
    }
    // A `mend run` command has no agent to come back: it resumes as a shell or another harness.
    if ((harness ?? session.harness) === session.harness && !resumesOwnHarness(session.harness)) {
      return yield* new HarnessUnsupportedError({
        harness: session.harness,
        message: noResumeLine(session.harness),
      });
    }
    // A settled session resumes with no run of it open: one left `running` when it settled
    // takes the session's words now, before the launch below records the next one.
    yield* settleRunsOfSettled(sessionId);
    if (yield* agentIsLive(session)) {
      // Capture mode: "already live" holds only while the worktree lease does. An expired
      // lease with a dead executor is a PICKUP, never `session_active` — confirm the
      // termination on the platform, fence the old token, and fall through to a relaunch
      // whose first plan claims epoch + 1 (ADR-0002 "Replacement and pickup").
      const pickup = capture === null ? "live-lease" : yield* confirmDeadExecutor(session);
      if (pickup === "live-lease") {
        return yield* new SessionBusyError({
          reason: "agent-live",
          message: "The session is already live — attach to it instead of resuming.",
        });
      }
      // Only a positively dead executor is picked up: one that still answers holds what it
      // has not shipped, and one the platform did not answer for may too. Nothing is stopped.
      if (pickup === "answering") {
        return yield* new SessionBusyError({
          reason: "executor-paused",
          message:
            "executor paused · lease expired · it still answers · nothing stopped · it resumes once its heartbeat lands",
        });
      }
      if (pickup === "unknown") {
        return yield* new SessionBusyError({
          reason: "executor-unknown",
          message:
            "lease expired · the platform did not answer for the executor · nothing stopped · try again",
        });
      }
      // Ended on its runtime and kept by the platform: its disk may hold work only it has,
      // and the platform may boot it again to save it. Nothing new starts over it.
      if (pickup === "kept") {
        return yield* new CapturesNotSavedError({
          message:
            "not saved · executor kept for recovery · nothing started · resume again once it saves, or discard unsaved and stop",
        });
      }
    }
    const target = harness ?? session.harness;
    const rows = yield* processes.listForSession(sessionId);
    // The session's recorded mode says how it comes back (SLNT-1235).
    if (!forcePty && session.mode === "conversation" && target === session.harness) {
      return yield* launchProtocol(
        sessionId,
        // No permission mode named: the relaunch keeps the one recorded (`launchProtocol`).
        { mode: "protocol" },
        null,
        null,
        fresh,
      ).pipe(
        Effect.catchTag("ProtocolHarnessUnsupportedError", (error) =>
          Effect.fail(
            new HarnessUnsupportedError({
              harness: error.harness,
              message: error.message,
              cause: error,
            }),
          ),
        ),
      );
    }
    const retainCurrentWorkspace =
      !fresh && (yield* retainedWorkspaceAvailable(session, handedOver));
    // A shell resume reopens the worktree with no agent: saved state
    // restored when it exists — and none required, because the session
    // that died before harvesting is exactly the one worth a shell. The
    // session keeps its harness identity; only this launch runs a shell.
    // launchInternal lays the conversation down for every supported
    // harness, so either agent opens it natively from inside the shell.
    if (target === "shell") {
      // A shell opens no conversation: saved state it cannot read, or a conversation Mend
      // cannot tell is the session's (opencode, review 2026-10-04 round 4), is no state here,
      // never a refusal.
      const located = yield* harnessStateFor(session).pipe(
        Effect.catchTags({
          HarnessStateNotFoundError: () => Effect.succeed(null),
          HarnessStateIOError: () => Effect.succeed(null),
          HarnessStateInvalidError: () => Effect.succeed(null),
        }),
      );
      yield* sessions.reopen(sessionId, "running");
      return yield* retainCurrentWorkspace
        ? launchInRetainedWorkspace(sessionId, agentLaunch(["bash"]))
        : launchInternal(sessionId, agentLaunch(["bash"], { state: located }));
    }
    if (!PROMPTABLE_HARNESSES.has(target)) {
      return yield* new HarnessUnsupportedError({
        harness: target,
        message: `Unknown harness "${target}" — resumable harnesses: ${[...PROMPTABLE_HARNESSES].join(", ")}, shell.`,
      });
    }

    const located = yield* (
      switched?.saved.kind === "harvested"
        ? Effect.succeed(switched.saved.state)
        : harnessStateFor(session)
    ).pipe(
      Effect.mapError((error) =>
        error._tag === "HarnessStateNotFoundError" && session.harness === "opencode"
          ? new HarnessStateInvalidError({
              sessionId,
              path: error.path,
              message: `opencode left no conversation Mend can tell is session ${sessionId}'s; refusing to open another one.`,
              cause: error,
            })
          : error,
      ),
    );
    const { stateDir, manifest } = located;
    const terminal = nextTerminalLaunch(rows, target, requestedPermissionMode);
    let argv = terminal.argv;
    let nativeImport: ConvertedNativeSession | null = null;
    if (
      manifest.harness === target &&
      (target === "claude" || target === "codex" || target === "opencode") &&
      manifest.providerSessionId === null
    ) {
      return yield* new HarnessStateInvalidError({
        sessionId,
        path: path.join(stateDir, "manifest.json"),
        message: `Saved ${target} state has no native session id; refusing to start session ${sessionId} from scratch.`,
        cause: new Error("providerSessionId is null"),
      });
    }
    if (manifest.harness !== target) {
      const transcriptPath = path.join(stateDir, "transcript.native");
      const native = yield* Effect.tryPromise({
        try: () => fs.readFile(transcriptPath, "utf8"),
        catch: (cause) =>
          new HarnessStateIOError({
            sessionId,
            operation: "read-transcript",
            path: transcriptPath,
            message: `Could not read the saved ${manifest.harness} transcript for session ${sessionId}.`,
            cause,
          }),
      });
      if (native === "") {
        return yield* new HarnessStateInvalidError({
          sessionId,
          path: transcriptPath,
          message: `The saved ${manifest.harness} transcript for session ${sessionId} is empty.`,
          cause: new Error("transcript.native is empty"),
        });
      }
      // TRUE cross-harness open: convert the saved native session into
      // the TARGET harness's own format and resume it natively — full
      // history, as if the target had run it.
      nativeImport = convertNativeSession(manifest.harness, target, native, {
        cwd: "/workspace/repo",
        now: new Date(clock.currentTimeMillisUnsafe()).toISOString(),
      });
      if (nativeImport === null) {
        const turns = extractTranscript(manifest.harness, native);
        if (turns.length === 0) {
          return yield* new HarnessStateInvalidError({
            sessionId,
            path: transcriptPath,
            message: `The saved ${manifest.harness} transcript cannot be opened with ${target}; refusing to start session ${sessionId} from scratch.`,
            cause: new Error("no convertible transcript turns"),
          });
        }
        const openingArgv = promptArgv(terminal, distillOpeningPrompt(manifest.harness, turns), {
          model: null,
          effort: null,
        });
        if (openingArgv === null) {
          return yield* new HarnessStateInvalidError({
            sessionId,
            path: transcriptPath,
            message: `${target} cannot import the saved ${manifest.harness} conversation; refusing to start session ${sessionId} from scratch.`,
            cause: new Error("target harness has no opening-prompt adapter"),
          });
        }
        argv = openingArgv;
      } else {
        argv = nativeResumeArgv(target, nativeImport.providerSessionId, terminal.argv);
        yield* sessions.setProviderSessionId(sessionId, nativeImport.providerSessionId);
      }
    }
    if (retainCurrentWorkspace) argv = savedConversationArgv(target, manifest, null, argv);
    if (target !== session.harness) {
      yield* sessions.setHarness(sessionId, target);
      // The converted launch names no model: the new harness picks its own, and the row
      // says so rather than keeping the old harness's (docs/models-audit.md).
      yield* sessions.setLaunchOptions(sessionId, { model: null, effort: null });
    }
    yield* sessions.reopen(sessionId, "running");
    return yield* retainCurrentWorkspace
      ? launchInRetainedWorkspace(
          sessionId,
          agentLaunch(argv, {
            nativeImport,
            resumeId: manifest.harness === target ? manifest.providerSessionId : null,
          }),
        )
      : launchInternal(sessionId, agentLaunch(argv, { nativeImport, state: located }));
  });

  /**
   * A Stop is in flight from its entry to its tail's end (`stopTailsDone`), so a discard can
   * wait for every one of them; under a discard that has stopped the session itself
   * (`discardSealed`) a Stop is already answered and starts nothing that could read under the
   * lease the discard is about to release (Astra review, 2026-10-03). Entry and release are
   * one uninterruptible step; the Stop itself runs interruptible.
   */
  const stop = (
    sessionId: SessionId,
    summary: string | null = null,
  ): Effect.Effect<void, SessionNotFoundError> =>
    sessionScopes.hold(sessionId)(
      Effect.uninterruptibleMask((restore) =>
        Effect.suspend(() => {
          if ((discardSealed.get(sessionId) ?? 0) > 0) return Effect.void;
          // Counted in the step that installs its release: a Stop interrupted before its
          // first read must not release another Stop's count (Astra review of mend#1099, B2).
          const inFlight = { tail: false };
          return sessionScopes
            .update(sessionId, (state) => ({
              ...state,
              stopsAsked: state.stopsAsked + 1,
              stopsInFlight: state.stopsInFlight + 1,
            }))
            .pipe(
              Effect.andThen(restore(stopUnguarded(sessionId, summary, inFlight))),
              Effect.ensuring(
                // Once per Stop: another Stop of the session still under way keeps the guard.
                // A Stop that forked its tail is in flight until that tail ends.
                sessionScopes.update(sessionId, (state) => ({
                  ...state,
                  stopsAsked: Math.max(0, state.stopsAsked - 1),
                  stopsInFlight: inFlight.tail
                    ? state.stopsInFlight
                    : Math.max(0, state.stopsInFlight - 1),
                })),
              ),
            );
        }),
      ),
    );

  const stopUnguarded = Effect.fn("SessionEngine.stop")(function* (
    sessionId: SessionId,
    summary: string | null,
    inFlight: { tail: boolean },
  ) {
    const session = yield* sessions.byId(sessionId);
    // What this stop asks the session to read (the idle stop's words) is recorded before
    // anything ends: a process exiting under the stop's drain, or the drain's end, settles the
    // session too, and each settle then writes these words in place of its own (box,
    // 0.37.0-next.1396.preview.195: a racing settle left an idle stop reading `stopped`).
    if (summary !== null) yield* sessions.setStopSummary(sessionId, summary);
    // The owner's Stop beats a replacement or a planned relaunch from the moment it is asked,
    // not from when its closes return (review 4 of mend#558, P2): a replacement that saves
    // and ends meanwhile launches nothing. Withdrawn only if the close is refused below. The
    // durable conversion still follows the close, so a restart inside that window resumes
    // the replacement or relaunch it had (accepted: the refused case needs it kept).
    const guardedReplacement = replacing.has(sessionId) && !stoppedDuringReplacement.has(sessionId);
    if (guardedReplacement) stoppedDuringReplacement.add(sessionId);
    // A launch still waiting for the worktree's previous executor launches nothing now, and
    // one further along stands down before its agent starts, or is stopped again as it ends.
    yield* sessionScopes.update(sessionId, (state) => ({
      ...state,
      worktreeWait: state.worktreeWait === "waiting" ? "stopped" : state.worktreeWait,
      stoppedDuringLaunch: state.stoppedDuringLaunch || launchUnderWayIn(state),
    }));
    // What was sent while it started never goes now (SLNT-1237): no process may take it.
    yield* conversations.endWaitingTurns(sessionId, {
      status: "cancelled",
      error: WAITING_TURN_STOPPED,
    });
    yield* screenProcess.stop(sessionId, "session-stopped");
    const rows = yield* processes.listForSession(sessionId);
    endOwnership.stopContinuations(rows.map((row) => row.id));
    const activeRun = yield* sessionRuns.activeForSession(sessionId);
    // Capture mode: when nothing but what this stop ends holds the workspace, the stop is a
    // drain, and the session reads `stopping · saving` from this answer on — recorded before
    // the agent ends, so the fold never settles a session whose container still runs. The
    // intent is durable: if this process dies before the tail below reaches it, the reaper
    // takes it up after the restart. The owner's stop wins over a relaunch or a replacement
    // still saving the old executor: the drain goes on, and nothing launches after it, here
    // or after a restart.
    // Whether this very stop began the drain intent (a refused close withdraws only its own).
    let beganDrain = false;
    // Whether the drain this stop is under ends the whole executor: nothing else holds it.
    let drainEndsExecutor = false;
    if (capture !== null && session.sealantWorkspaceId !== null) {
      const workspaceId = session.sealantWorkspaceId;
      const liveAgents = rows.filter(isLiveAgentProcess);
      // A stop that ends a live agent Mend started keeps the session's shells; one with none
      // to end closes them too (below).
      const ending = new Set(
        (liveAgents.some(isEngineAgentProcess)
          ? liveAgents
          : [...liveAgents, ...rows.filter((row) => row.kind === "shell" && isLiveProcess(row))]
        ).map((row) => row.id),
      );
      const held =
        (yield* processes.listLiveForWorkspace(workspaceId)).filter(
          (process) =>
            holdsWorkspace(process.kind) && !isWakeShell(process) && !ending.has(process.id),
        ).length +
        (yield* serviceForwards.listOpen()).filter(
          (forward) => forward.sealantWorkspaceId === workspaceId,
        ).length;
      if (held === 0) {
        drainEndsExecutor = true;
        beganDrain = session.captureDrain === null;
        yield* sessions.beginCaptureDrain(
          sessionId,
          "stop",
          new Date(clock.currentTimeMillisUnsafe()),
        );
      }
    }
    // Stop = end the agent. Every live agent process closes (the daemon reaps its process
    // group) and is recorded as stopped; the fold then reads `idle` while shells or Services
    // hold the workspace, `stopping` while a drain saves it, or settles `stopped` at once.
    const ended: Array<SessionProcess> = [];
    // Agents this stop closed whose end someone else recorded first: the PTY watcher sees a
    // process end the moment the close kills it, and can record that before this stop does
    // (box, 2026-11-20, SLNT-1205). This stop still ended a live agent, so the shells stay.
    const closedHere: Array<SessionProcess> = [];
    // Agents the platform would not close: still live, so this stop ends nothing more.
    const notEnded: Array<SessionProcess> = [];
    for (const agent of rows.filter(isLiveAgentProcess)) {
      if (agent.kind === "agent-protocol") {
        yield* protocolHost.detach(agent.id);
        yield* conversations.cancelOpenForProcess(agent.id);
      }
      if (agent.sealantSessionId !== null) {
        const closed = yield* closeProcessPty(
          agent.sealantWorkspaceId,
          agent.sealantSessionId,
        ).pipe(Effect.timeoutOption(STOP_CLOSE_DEADLINE));
        if (Option.isNone(closed) && drainEndsExecutor) {
          // The tail's sweep reaps it and the drain's terminate ends it with its executor.
          yield* Effect.logWarning(
            "session engine: a stop's close did not answer · the drain ends the executor",
          ).pipe(Effect.annotateLogs({ sessionId, processId: agent.id }));
          continue;
        }
        if (Option.isNone(closed) || !closed.value) {
          yield* notStopped(agent);
          notEnded.push(agent);
          continue;
        }
      }

      const recorded = yield* endAgentProcess(
        agent,
        { how: "stopped", exitCode: null, outcome: "stopped", summary },
        { kind: "stop" },
      );
      if (recorded === "recorded") ended.push(agent);
      else if (agent.sealantSessionId !== null) closedHere.push(agent);
    }
    // A refused close whose process ended meanwhile anyway (a replacement's terminate reaped
    // it) is not a refusal: its words come off, and this stop goes on as one that ended it
    // (review 5 of mend#558, P3-1).
    const stillRefused: Array<SessionProcess> = [];
    for (const agent of notEnded) {
      const row = yield* processes.byId(agent.id);
      if (row === null || row.exitedAt !== null) yield* stoppedAfterAll(agent);
      else stillRefused.push(agent);
    }
    notEnded.splice(0, notEnded.length, ...stillRefused);
    if (notEnded.length > 0 && ended.length === 0) {
      // A close that failed is not "no agent to close" (review 2 of mend#558, P1): the agent
      // still runs, so its shells stay, its run stays open, nothing settles, and no tail runs
      // the settle-path cleanup over an executor that is still in use. The drain intent taken
      // above on the assumption that it would end is withdrawn. The next stop tries again.
      // Only an intent this stop began: a relaunch's or a replacement's drain stays theirs,
      // and so do their guards.
      if (beganDrain) yield* endDrain(sessionId);
      // Nothing stopped: the session does not read this stop's words.
      if (summary !== null) yield* sessions.setStopSummary(sessionId, null);
      // Its guards go only if no other Stop of the session is still under way; the count
      // itself is released once, as this stop ends (`stop`).
      if (guardedReplacement && sessionScopes.peek(sessionId).stopsAsked <= 1) {
        stoppedDuringReplacement.delete(sessionId);
      }
      return;
    }
    // A successful Stop supersedes pending launches. A refused close leaves their durable
    // intent intact so a restart can still resume the replacement or relaunch.
    if (capture !== null) {
      // Marked before the clear: a replacement's pickup whose plan lands after it takes
      // that plan back off (`pickUpReplaced`).
      if (replacing.has(sessionId)) stoppedDuringReplacement.add(sessionId);
      yield* sessions.clearRelaunch(sessionId);
      yield* sessions.stopCaptureDrain(sessionId);
      // A replacement or relaunch this stop beat saved and ended its executor while the close
      // was under way: its drain is over and launches nothing, so no drain end settles the
      // session. This stop does, once nothing of it is live and the executor's end is
      // observed (review 5 of mend#558, P3-2). An end not observed yet is left to the
      // reaper's observed-end path, as before.
      if (
        session.captureDrain !== null &&
        session.captureDrain !== "stop" &&
        session.sealantWorkspaceId !== null
      ) {
        const now = yield* sessions.byId(sessionId);
        if (
          now.captureDrain === null &&
          foldSessionLiveness(yield* processes.listForSession(sessionId)) === "settled" &&
          (yield* workspaceState(session.sealantWorkspaceId)) === "dead"
        ) {
          yield* settleSession(sessionId, "stopped", summary);
        }
      }
    }
    if (!ended.some(isEngineAgentProcess)) {
      // No agent to close — a run attached without a process, a launch still in flight,
      // or agents that already exited. A stop aimed here means THE SESSION dies (amended
      // 2026-08-31): close the supporting shells too, or an orphan bash from a dropped
      // attach holds the workspace and the session reads idle forever — the
      // refuses-to-die failure mode. A stop that DID end a live agent keeps its shells:
      // you may be sitting in one watching the agent, and a second stop takes them too.
      // A shell session's own shell and an observed agent are no such agent: there is
      // nothing to watch, so a `mend shell` beside them closes with them (box, next.786,
      // 2026-10-11: it held the session `idle` after its Stop). Services stay either way —
      // declared infrastructure with its own verb.
      // A live agent this stop closed itself, whose end the watcher recorded first, is still
      // an agent this stop ended: the shells stay, and the fold below reads them.
      const liveShells = closedHere.some(isEngineAgentProcess)
        ? []
        : rows.filter((row) => row.kind === "shell" && isLiveProcess(row));
      for (const shell of liveShells) {
        if (
          shell.sealantSessionId !== null &&
          !(yield* closeProcessPty(shell.sealantWorkspaceId, shell.sealantSessionId))
        ) {
          yield* notStopped(shell);
          continue;
        }

        yield* markProcessExited(shell.id, "stopped", null);
      }
      if (activeRun !== null) {
        yield* sessionRuns.settle(activeRun.sealantRunId, "stopped", summary);
      }
      // Read again, not `rows`: what this Stop did not end itself may have ended during its
      // close (a reaper takeover, a replacement's terminate), and the fold reads what is.
      const after = yield* processes.listForSession(sessionId);
      if (foldSessionLiveness(after) === "settled") {
        yield* settleSession(sessionId, "stopped", summary);
      }
    }
    // A row that already carries settled_at but still reads active (rows
    // launched before reopen-on-launch) is a no-op for first-settle-wins;
    // a user stop must still land, so force the status.
    const afterSettle = yield* sessions.byId(sessionId);
    if (afterSettle.settledAt !== null && ACTIVE_STATUSES.has(afterSettle.status)) {
      yield* Effect.logWarning("session engine: stop healed an active-but-settled row").pipe(
        Effect.annotateLogs({ sessionId, settledAt: String(afterSettle.settledAt) }),
      );
      yield* sessions.setStatus(sessionId, "stopped");
    }
    // The settle carries the summary through the agent's run; a stopped session whose run
    // said otherwise (or that had none) still reads the one asked for.
    if (summary !== null && afterSettle.status === "stopped" && afterSettle.summary !== summary) {
      yield* sessions.setSummary(sessionId, summary);
    }
    const cursor = {
      sealantRunId: activeRun?.sealantRunId ?? null,
      sequence: activeRun?.lastSeenSequence ?? 0n,
    };
    const workspaceId = session.sealantWorkspaceId;
    // The tail below drains the workspace: the stop's checkpoint reads that final flush's
    // head, and this answer does not wait for a flush of its own (decision 50). Not so (the
    // workspace held by more than what ends): the mark is taken now, flush and all.
    const atFinal = workspaceId !== null && (yield* endsAtFinal(workspaceId));
    const markNow = Effect.gen(function* () {
      yield* tryCheckpoint(session, "user-mark", cursor);
      yield* refreshChangeHead(session).pipe(Effect.ignore);
    });
    if (!atFinal) yield* markNow;
    // The workspace outlives the PTY just long enough to harvest, then
    // dies (unless a lease holds it; in capture mode once it has saved);
    // forked so a stop request answers immediately. If this process dies
    // first, the next boot's leftover sweep (and the capture reaper) finish
    // the job.
    // Marked and forked in one step: marked but never forked, the reaper would skip this
    // session for good (Astra review, 2026-10-03).
    yield* Effect.uninterruptible(
      Effect.suspend(() => {
        // The mark is put off, and the tail marked and forked, in this one step: put off
        // but never forked, nothing would run it. Admission refused (a drain closed the
        // queue meanwhile): the tail takes the mark itself first, flush and all.
        const deferred =
          atFinal &&
          workspaceId !== null &&
          deferToFinal(workspaceId, (reading) =>
            Effect.gen(function* () {
              yield* tryCheckpoint(session, "user-mark", cursor, observedOf(reading));
              yield* refreshChangeHead(session).pipe(Effect.ignore);
            }),
          );
        inFlight.tail = true;
        const tail = (
          ended.length > 0
            ? Effect.forEach(ended, (agent) => finishAgentProcess(agent, null, true, true), {
                discard: true,
              })
            : sweepWorkspace(sessionId, true)
        ).pipe(
          // No drain holds it (none ran, or one ran the queue already): what is still put off
          // runs now, as it would have before. A drain that kept the executor leaves it for the
          // round that saves.
          Effect.ensuring(
            Effect.suspend(() =>
              workspaceId === null || queueHeld.has(workspaceId)
                ? Effect.void
                : runDeferredDetached(workspaceId, "none").pipe(Effect.asVoid),
            ),
          ),
          Effect.ensuring(
            sessionScopes.update(sessionId, (state) => ({ ...state, stopTail: false })),
          ),
        );
        // The tail holds the session's scope until it ends: the counts it settles are there.
        return sessionScopes
          .update(sessionId, (state) => ({ ...state, stopTail: true }))
          .pipe(
            Effect.andThen(
              forkSealantBackground(
                sessionScopes.hold(sessionId)(
                  (atFinal && !deferred ? Effect.andThen(markNow, tail) : tail).pipe(
                    // Around the whole of it, the inline mark included: a mark that dies must
                    // not leave the session marked as tailing for good (Astra review,
                    // 2026-10-03).
                    Effect.ensuring(
                      sessionScopes.update(sessionId, (state) => ({
                        ...state,
                        stopTail: false,
                        stopsInFlight: Math.max(0, state.stopsInFlight - 1),
                      })),
                    ),
                  ),
                ),
                scope,
              ),
            ),
          );
      }),
    );
  });

  /**
   * The rest of a person's Stop session once its own `stop` has run: when nothing else in the
   * workspace is running, every live Service there stops (each session's, as `stopServices`
   * stops them), then every live supporting shell, and the workspace ends as after its last
   * lease (`stopWorkspaceIfUnleased`: in capture mode a drain, saved before it terminates).
   * A session whose agent this stop could not close still runs: nothing more stops.
   */
  const stopSession = Effect.fn("SessionEngine.stopSession")(function* (
    sessionId: SessionId,
    cause: ServiceStopCause,
  ) {
    yield* stop(sessionId, null);
    const session = yield* sessions.byId(sessionId);
    const reach = yield* stopSessionReachOf(session);
    if (reach.workspace !== "stops" || session.sealantWorkspaceId === null) return reach;
    if ((yield* processes.listForSession(sessionId)).some(isLiveAgentProcess)) return reach;
    const workspaceId = session.sealantWorkspaceId;
    const members = new Set([
      sessionId,
      ...(yield* processes.listLiveForWorkspace(workspaceId)).map((row) => row.sessionId),
      ...reach.services.map((service) => service.sessionId),
    ]);
    for (const memberId of members) {
      yield* owned(memberId)(stopServices(memberId, cause)).pipe(
        Effect.catchTag("SessionNotFoundError", () => Effect.succeed(0)),
      );
    }
    for (const shell of yield* processes.listLiveForWorkspace(workspaceId)) {
      if (shell.kind !== "shell" || isWakeShell(shell)) continue;
      yield* owned(shell.sessionId)(stopShell(shell.id)).pipe(
        Effect.catchTag("ShellProcessNotFoundError", () => Effect.void),
      );
    }
    // Each end above asked for the workspace's end already; asked once more for an end that
    // raced them (a Service whose forward closed under its own stop). It ends only what nothing
    // holds, and a drain already under way is the one that ends it.
    yield* stopWorkspaceIfUnleased(sessionId);
    yield* Effect.logInfo("session engine: stop session · the workspace stops with it").pipe(
      Effect.annotateLogs({ sessionId, workspaceId, services: reach.services.length }),
    );
    return reach;
  });

  /**
   * Cross-mode pickup: one live agent process at a time, the provider
   * session id the durable identity. Ends the other-mode agent gracefully
   * (harvesting synchronously — the relaunch needs the provider id and
   * transcript now), backfills PTY-era history for protocol pickups, and
   * continues the same conversation in the requested mode.
   */
  const switchMode = Effect.fn("SessionEngine.switchMode")(function* (
    sessionId: SessionId,
    to: "protocol" | "pty",
    start: LaunchStart,
    author: string | null,
  ) {
    for (;;) {
      const session = yield* sessions.byId(sessionId);
      if (isLegacyBench(session)) {
        return yield* new LegacyBenchReadOnlyError({ sessionId });
      }
      if (!MODE_SWITCH_HARNESSES.has(session.harness)) {
        return yield* new ModeSwitchUnsupportedError({
          sessionId,
          harness: session.harness,
          to,
        });
      }
      const rows = yield* processes.listForSession(sessionId);
      const liveAgents = rows.filter(isLiveAgentProcess);
      const wantedKind = to === "protocol" ? "agent-protocol" : "agent-pty";
      if (liveAgents.some((agent) => agent.kind === wantedKind)) {
        return session;
      }
      const conversation =
        to === "pty" ? (liveAgents.find((agent) => agent.kind === "agent-protocol") ?? null) : null;
      const ahead: TakenAhead = { sessionId, fence: null };
      const switched = yield* endOwnership
        .continueFrom(
          liveAgents,
          rows.map((row) => row.id),
          (continuation) => {
            const step: SwitchStep = { session, start, ahead, continuation };
            return (
              conversation === null
                ? switchModeEnding(step, to, author, liveAgents, rows)
                : switchConversationToTerminal(
                    step,
                    conversation,
                    liveAgents.filter((agent) => agent.id !== conversation.id),
                  )
            ).pipe(
              Effect.provideService(TakenAheadRef, ahead),
              Effect.ensuring(
                Effect.suspend(() => {
                  const fence = ahead.fence;
                  if (fence === null) return Effect.void;
                  ahead.fence = null;
                  return harnessLayouts.releaseConversation(sessionId, { fence });
                }),
              ),
            );
          },
        )
        .pipe(
          Effect.ensuring(
            reconcileSession(sessionId, { sweep: false }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning(
                  "session engine: the session was not reconciled after a mode switch",
                ).pipe(Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) })),
              ),
            ),
          ),
        );
      if (switched.kind === "ending") {
        yield* switched.ended;
        continue;
      }
      if (switched.kind === "held") {
        return yield* launchUnderWayError();
      }
      return switched.value;
    }
  });

  const reattachConversation = Effect.fnUntraced(function* (conversation: SessionProcess) {
    if (conversation.sealantSessionId === null) return;
    const status = yield* sealant.sessionStatus(
      conversation.sealantWorkspaceId,
      conversation.sealantSessionId,
    );
    yield* protocolHost.rehydrate(
      yield* rehydrateInputOf(
        conversation,
        protocolPipeOf(sealant, conversation.sealantWorkspaceId, conversation.sealantSessionId),
        BigInt(status.outputHighWater),
      ),
    );
  });

  const endForSwitch = Effect.fnUntraced(function* (
    step: SwitchStep,
    agent: SessionProcess,
    to: "protocol" | "pty",
    shared: boolean,
  ) {
    yield* letGoForSwitch(step, agent, to, shared);
    if (
      agent.sealantSessionId !== null &&
      !(yield* closeProcessPty(agent.sealantWorkspaceId, agent.sealantSessionId))
    ) {
      yield* notStopped(agent);
      return null;
    }
    const recorded = yield* endAgentProcess(
      agent,
      { how: "stopped", exitCode: null, outcome: "stopped", summary: `switched to ${to}` },
      step.continuation,
    );
    if (recorded !== "recorded") return null;
    // Synchronous, not the forked finish tail: the relaunch needs the harvested provider id
    // and transcript now. Capture mode must register the final write first; there is no sleep
    // or cadence guess between process close and harvest.
    const captureReady = yield* flushBeforeHarvest(
      step.session,
      agent.sealantWorkspaceId,
      "mode switch harvest",
    );
    if (!captureReady) {
      return yield* new ModeSwitchFailedError({
        reason: "capture-incomplete",
        message: "The final agent state was not captured; the mode switch was stopped.",
      });
    }
    yield* tryHarvest(agent);
    return agent;
  });

  const switchConversationToTerminal = Effect.fn("SessionEngine.switchConversationToTerminal")(
    function* (
      step: SwitchStep,
      conversation: SessionProcess,
      others: ReadonlyArray<SessionProcess>,
    ) {
      const { session, start, continuation } = step;
      const probe = yield* probeConversation(session, conversation);
      yield* refuseIfStoppedDuringLaunch(session.id);
      const shared = yield* sharedConversationIn(session.id, [conversation, ...others]);
      // The conversation ends last: from its recorded end on, whatever fails starts it again.
      for (const agent of others) yield* endForSwitch(step, agent, "pty", shared);
      yield* letGoForSwitch(step, conversation, "pty", shared);
      if (
        conversation.sealantSessionId !== null &&
        !(yield* closeProcessPty(conversation.sealantWorkspaceId, conversation.sealantSessionId))
      ) {
        return yield* conversationNotClosed(step, conversation);
      }
      return yield* Effect.gen(function* () {
        const recorded = yield* endAgentProcess(
          conversation,
          { how: "stopped", exitCode: null, outcome: "stopped", summary: "switched to pty" },
          continuation,
        );
        if (recorded !== "recorded") {
          yield* refuseIfStoppedDuringLaunch(session.id);
          return yield* conversationEndedMeanwhile();
        }
        return yield* terminalFromSaved(
          session,
          conversation,
          probe.providerSessionId,
          start,
          conversation.sealantWorkspaceId === session.sealantWorkspaceId,
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : conversationAfterNoTerminal(step, conversation, probe.providerSessionId, cause),
        ),
      );
    },
  );

  const conversationNotClosed = Effect.fnUntraced(function* (
    { session, ahead }: SwitchStep,
    conversation: SessionProcess,
  ) {
    const row = yield* processes.byId(conversation.id);
    if (stoppedDuringLaunch(session.id) || row === null || row.exitedAt !== null) {
      yield* refuseIfStoppedDuringLaunch(session.id);
      return yield* conversationEndedMeanwhile();
    }
    if (
      ahead.fence !== null &&
      (yield* harnessLayouts.bindConversation(session.id, ahead.fence, conversation.id))
    ) {
      ahead.fence = null;
    }
    const reattached = yield* reattachConversation(conversation).pipe(Effect.exit);
    if (Exit.isFailure(reattached)) yield* notStopped(conversation);
    return yield* new ModeSwitchFailedError({
      reason: "conversation-not-stopped",
      message: Exit.isFailure(reattached)
        ? "The conversation's process could not be stopped, so no terminal was opened · stop the session and resume it"
        : conversation.runsAs === null
          ? "The conversation's process could not be stopped, so no terminal was opened · its open turns were cancelled · the conversation goes on"
          : "The conversation's process could not be stopped, so no terminal was opened · the conversation goes on",
    });
  });

  const terminalFromSaved = Effect.fnUntraced(function* (
    session: Session,
    conversation: SessionProcess,
    providerSessionId: string,
    start: LaunchStart,
    retainedWorkspace: boolean,
  ) {
    yield* refuseIfStoppedDuringLaunch(session.id);
    const captureReady = yield* flushBeforeHarvest(
      session,
      conversation.sealantWorkspaceId,
      "mode switch harvest",
    );
    if (!captureReady) {
      return yield* new ModeSwitchFailedError({
        reason: "capture-incomplete",
        message: "the conversation's last state was not captured",
      });
    }
    yield* harvestOrFail(conversation, providerSessionId);
    const project = yield* projects.byId(session.projectId);
    const stateDir = processStatePathOf(project.storePath, session.id, conversation.id);
    const manifest = yield* readHarnessStateManifest(stateDir, session.id);
    if (
      manifest.harness !== (conversation.harness ?? session.harness) ||
      manifest.providerSessionId !== providerSessionId
    ) {
      return yield* new ModeSwitchFailedError({
        reason: "state-changed",
        message: `the saved conversation is ${manifest.providerSessionId ?? "none"}, not ${providerSessionId}`,
      });
    }
    yield* refuseIfStoppedDuringLaunch(session.id);
    const resumed = yield* resumeSession(session.id, null, false, {
      saved: { kind: "harvested", state: { stateDir, manifest } },
      retainedWorkspace,
      permissionOverride: start.permissionMode,
    });
    yield* awaitTerminalAt(session.id);
    return resumed;
  });

  const conversationAfterNoTerminal = <E>(
    { session, continuation }: SwitchStep,
    conversation: SessionProcess,
    providerSessionId: string,
    cause: Cause.Cause<E>,
  ) =>
    Effect.gen(function* () {
      const as = conversation.runsAs ?? session.ownerUserId;
      const live = (yield* processes.listForSession(session.id)).some(isLiveAgentProcess);
      if (stoppedDuringLaunch(session.id) || live || as === null) {
        return yield* Effect.failCause(cause);
      }
      const words = causeWords(cause).replace(/\.+$/, "");
      const restarted = yield* Effect.gen(function* () {
        const workspace: WorkspaceRef = { id: conversation.sealantWorkspaceId };
        const next = yield* conversationStartOf(session, conversation, providerSessionId);
        return yield* launchConversation(session.id, next, workspace, {
          sender: as,
          stop: Effect.void,
          replacing: null,
        });
      }).pipe(Effect.exit);
      if (Exit.isSuccess(restarted)) {
        return yield* new ModeSwitchFailedError({
          reason: "terminal-not-opened",
          message: `The terminal did not open (${words}) · the conversation goes on`,
          cause: Cause.squash(cause),
        });
      }
      yield* endOwnership.release(continuation);
      yield* reconcileSession(session.id, { sweep: false }).pipe(Effect.ignore);
      const again = causeWords(restarted.cause).replace(/\.+$/, "");
      yield* noteLaunchWords(
        session.id,
        `stopped · the terminal did not open (${words}), and the conversation could not be started again: ${again}. Resume the session to continue.`,
      ).pipe(Effect.ignore);
      yield* Effect.logWarning(
        "session engine: the conversation could not be started again after a mode switch",
      ).pipe(Effect.annotateLogs({ sessionId: session.id, cause: Cause.pretty(restarted.cause) }));
      return yield* new ModeSwitchFailedError({
        reason: "terminal-not-opened",
        message: `The terminal did not open (${words}), and the conversation could not be started again (${again}) · resume the session to continue`,
        cause: Cause.squash(cause),
      });
    });

  const switchModeEnding = Effect.fn("SessionEngine.switchModeEnding")(function* (
    step: SwitchStep,
    to: "protocol" | "pty",
    author: string | null,
    liveAgents: ReadonlyArray<SessionProcess>,
    rows: ReadonlyArray<SessionProcess>,
  ) {
    const { session, start } = step;
    const sessionId = session.id;
    const shared = yield* sharedConversationIn(sessionId, liveAgents);
    // Graceful takeover: end the other-mode agents. endAgentProcess records
    // without the sweep tail, so the workspace stays leased across the gap.
    let handedOver: SessionProcess | null = null;
    for (const agent of liveAgents) {
      handedOver = (yield* endForSwitch(step, agent, to, shared)) ?? handedOver;
    }
    const sourceAgent = handedOver ?? currentAgentProcess(rows);
    const retainedWorkspace =
      handedOver !== null && handedOver.sealantWorkspaceId === session.sealantWorkspaceId;
    if (to === "protocol") {
      // History lands before the opening protocol turn, so the phone's
      // first render is already the full conversation.
      yield* backfillNativeHistory(session, sourceAgent).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("session engine: native backfill failed").pipe(
            Effect.annotateLogs({ sessionId, cause: String(cause) }),
          ),
        ),
      );
      // The agent it ended held the session's workspace: its successor starts in it, never in
      // a fresh one. A fresh workspace cost the 2026-10-02 pickup 2 min 14 s: the old one's
      // save and stop, then a boot and a restore, for a process swap.
      return yield* launchProtocol(
        sessionId,
        { ...start, mode: "protocol" },
        author,
        null,
        false,
        retainedWorkspace,
      );
    }
    const resumed = yield* resumeSession(sessionId, null, false, {
      saved: { kind: "latest" },
      retainedWorkspace,
      permissionOverride: start.permissionMode,
    }).pipe(
      Effect.catchTag("HarnessStateNotFoundError", () =>
        Effect.fail(
          new ModeSwitchFailedError({
            reason: "nothing-saved",
            message: "No saved harness state to reopen as a terminal — resume the session instead.",
          }),
        ),
      ),
    );
    yield* awaitTerminalAt(sessionId);
    return resumed;
  });

  /**
   * A conversation reopened as a terminal (SLNT-1235) resumes with no prompt, so its agent
   * waits at its prompt, though no turn's end said so: the composer's words can go at once.
   * If no terminal is ever open on it, it goes back to a conversation after the grace. Only
   * for an agent whose hooks report its waits: no hook would ever clear an Antigravity
   * terminal's prompt, so it would read idle while it works, and it stays a terminal until
   * the person switches it back.
   */
  const awaitTerminalAt = Effect.fnUntraced(function* (sessionId: SessionId) {
    const agent = currentAgentProcess(yield* processes.listForSession(sessionId));
    if (
      agent === null ||
      agent.kind !== "agent-pty" ||
      !isLiveProcess(agent) ||
      agent.harness === null ||
      !TERMINAL_TRANSCRIPT_HARNESSES.has(agent.harness)
    )
      return;
    const now = new Date(clock.currentTimeMillisUnsafe());
    if (agent.waiting === null) {
      const prompt = new AgentWait({ kind: "prompt", tool: null, since: now });
      if (yield* processes.setWaiting(agent.id, sessionId, null, prompt))
        yield* reconcileSession(sessionId, { sweep: false }).pipe(Effect.ignore);
    }
    yield* returnLater(agent.id);
  });

  /**
   * A session taken over in a terminal goes back to being a conversation once no terminal is
   * open on it (SLNT-1235): only past the grace, only at a turn boundary, never while the
   * agent asks something in the terminal, and only for a session that was a conversation
   * before the takeover. A turn still running is waited for (`returnsPending`), never ended.
   * Words typed there and not sent are lost with the TUI; the conversation says so.
   */
  const returnToConversation = Effect.fnUntraced(function* (processId: SessionProcessId) {
    if ((terminalClients.get(processId) ?? 0) > 0) {
      returnsPending.delete(processId);
      return;
    }
    // A terminal closed within the grace: its own timer comes back for it once the grace is
    // over, so a timer armed earlier (at the takeover, or after a restart) never cuts it short.
    const closedAt = terminalClosedAt.get(processId);
    if (
      closedAt !== undefined &&
      clock.currentTimeMillisUnsafe() - closedAt < Duration.toMillis(TERMINAL_RETURN_GRACE)
    )
      return;
    const agent = yield* processes.byId(processId);
    if (
      agent === null ||
      agent.kind !== "agent-pty" ||
      !isLiveProcess(agent) ||
      agent.harness === null ||
      !TERMINAL_TRANSCRIPT_HARNESSES.has(agent.harness)
    ) {
      returnsPending.delete(processId);
      return;
    }
    const rows = yield* processes.listForSession(agent.sessionId);
    if (!tookOverConversation(rows, agent)) {
      returnsPending.delete(processId);
      return;
    }
    if (agent.waiting === null || agent.waiting.kind !== "prompt") {
      returnsPending.add(processId);
      return;
    }
    returnsPending.delete(processId);
    const unsent = terminalHoldOf(agent.waiting, terminalTypedAt.get(agent.id) ?? null);
    const session = yield* sessions.byId(agent.sessionId);
    yield* owned(session.id)(
      Effect.gen(function* () {
        // Every finished turn is in the conversation before the terminal agent ends.
        yield* ingestTerminalTurns(agent.id).pipe(Effect.ignore);
        yield* switchMode(
          session.id,
          "protocol",
          {
            mode: "protocol",
            ...(session.model === null ? {} : { model: session.model }),
            ...(session.effort === null ? {} : { effort: session.effort }),
          },
          null,
        );
      }),
    );
    const owner = agent.runsAs ?? session.ownerUserId;
    if (owner !== null && controlEventsRepo !== undefined) {
      yield* controlEventsRepo.record({
        sessionId: session.id,
        actorUserId: owner,
        kind: "continued-after-terminal",
        refId: agent.id,
      });
      if (unsent === "typed")
        yield* controlEventsRepo.record({
          sessionId: session.id,
          actorUserId: owner,
          kind: "terminal-unsent-left",
          refId: agent.id,
        });
    }
    yield* Effect.logInfo(
      "session engine: continued as a conversation after the terminal closed",
    ).pipe(Effect.annotateLogs({ sessionId: session.id, processId, unsent: unsent === "typed" }));
  });

  const returnLater = (processId: SessionProcessId): Effect.Effect<void> =>
    Effect.asVoid(
      detach(
        Effect.sleep(TERMINAL_RETURN_GRACE).pipe(
          Effect.andThen(returnToConversation(processId)),
          Effect.catchCause((cause) =>
            Effect.logWarning("session engine: the session did not go back to a conversation").pipe(
              Effect.annotateLogs({ processId, cause: Cause.pretty(cause) }),
            ),
          ),
        ),
      ),
    );

  /**
   * After a terminal agent's turn ends and lands: a session whose terminal closed goes back
   * to a conversation, which takes any message still waiting; otherwise the next message
   * waiting for the terminal is typed into it.
   */
  const afterTerminalTurn = (processId: SessionProcessId) =>
    Effect.suspend(() =>
      returnsPending.has(processId)
        ? returnToConversation(processId)
        : deliverTerminalTurns(processId),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("session engine: after a terminal turn").pipe(
          Effect.annotateLogs({ processId, cause: Cause.pretty(cause) }),
        ),
      ),
    );

  const agentHook = Effect.fnUntraced(function* (
    sessionId: SessionId,
    report: AgentHookReport,
  ): Effect.fn.Return<AgentHookOutcome> {
    if (report.providerSessionId === null) return noOp(sessionId, "unidentified");
    for (let attempt = 0; attempt < AGENT_WAIT_MOVE_ATTEMPTS; attempt++) {
      const live = liveTerminalAgentsOf(yield* processes.listForSession(sessionId), report.harness);
      if (live.length === 0) return noOp(sessionId, "no-live-agent");
      const target = agentHookTarget(report, live);
      if (target._tag === "unidentified" || target._tag === "other-process") {
        return noOp(sessionId, target._tag);
      }
      if (
        target._tag === "claim" &&
        !(yield* processes.claimProviderSessionId(
          target.process.id,
          sessionId,
          target.providerSessionId,
        ))
      ) {
        return noOp(sessionId, "other-process");
      }
      const agent = target.process;
      // A finished turn lands in the conversation (SLNT-1235), off the hook's path. The
      // harness may write its last line just after the hook, so it is read again shortly.
      if (report.event === "Stop" && attempt === 0) {
        const ingest = ingestTerminalTurns(agent.id).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("session engine: terminal turns not landed").pipe(
              Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) }),
            ),
          ),
        );
        yield* detach(
          ingest.pipe(
            Effect.andThen(Effect.sleep(TERMINAL_INGEST_SETTLE)),
            Effect.andThen(ingest),
            Effect.andThen(afterTerminalTurn(agent.id)),
          ),
        );
      }
      const signal = agentSignalOf(report);
      if (signal === null) {
        return target._tag === "claim" ? "ignored" : noOp(sessionId, "ignored");
      }
      const now = clock.currentTimeMillisUnsafe();
      const next = nextAgentWait(agent.waiting, signal, new Date(now));
      if (next === agent.waiting) return noOp(sessionId, "unchanged");
      // Spent before the move so concurrent reports cannot all pass the bound, and given
      // back when the move finds the wait moved or the agent gone.
      const retryAfterSeconds = agentWaitChanges.take(
        sessionId,
        AGENT_WAIT_CHANGES_PER_MINUTE,
        now,
      );
      if (retryAfterSeconds !== null) return { _tag: "too-many", retryAfterSeconds };
      if (yield* processes.setWaiting(agent.id, sessionId, agent.waiting, next)) {
        yield* reconcileSession(sessionId, { sweep: false }).pipe(Effect.orDie);
        return "applied";
      }
      agentWaitChanges.release(sessionId, now);
    }
    return "unchanged";
  });

  const socketClosures = (sessionId: SessionId, actor: string | null): SessionSocketApi => ({
    doppler: (input) => sessionDoppler(sessionId, actor, input),
    // Pickups (`pickup-tickets.ts`): over the socket, the session's own; over the channel, for
    // the launch and the person the token names. A person's grant binds its own person, so
    // their token never redeems anyone else's ticket.
    pickup: (ticket) => redeemPickup({ sessionId, launchId: null, accountId: actor }, ticket),
    pickupAs: (grant) => (ticket) =>
      redeemPickup(
        {
          sessionId,
          launchId: grant.launchId,
          accountId: actor ?? grant.accountId,
          ...(grant.writeOnly === true ? { writeOnly: true } : {}),
        },
        ticket,
      ),
    ...(capture === null || actor !== null
      ? {}
      : {
          capture: captureApiFor(sessionId),
          captureAs: (launchId: string) => captureApiFor(sessionId, launchId),
        }),
    recipes: () =>
      listServiceRecipes(sessionId).pipe(
        Effect.mapError((error) => new Error(error.message)),
        Effect.orDie,
      ),
    listServices: () =>
      services
        .listForSession(sessionId)
        .pipe(Effect.flatMap((rows) => Effect.forEach(rows, (row) => readServiceView(row.id)))),
    runServiceRecipe: (name) =>
      mayRunCommand(sessionId, actor).pipe(
        Effect.andThen(
          runServiceRecipe(sessionId, name, { kind: "workspace", runsAs: actor }, null),
        ),
        Effect.mapError((error) => new Error(error.message)),
        Effect.orDie,
      ),
    runService: (argv, port, name, protocol, browserScheme) =>
      mayRunCommand(sessionId, actor).pipe(
        Effect.andThen(
          runService(
            sessionId,
            argv,
            port,
            name,
            protocol ?? "tcp",
            browserScheme ?? null,
            "explicit-run",
            { kind: "workspace", runsAs: actor },
            null,
          ),
        ),
        Effect.mapError((error) => new Error(error.message)),
        Effect.orDie,
      ),
    addService: (port, name, protocol, browserScheme) =>
      addService(sessionId, port, name, protocol, browserScheme ?? null).pipe(
        Effect.mapError((error) => new Error(error.message)),
        Effect.orDie,
      ),
    stopService: (serviceReference) =>
      Effect.gen(function* () {
        const service = yield* services.byReference(serviceReference);
        if (service === null || service.sessionId !== sessionId) {
          return yield* new ServiceNotFoundError({ processId: serviceReference });
        }
        return yield* stopService(service.id, WORKSPACE_STOP);
      }).pipe(
        Effect.mapError((error) => new Error(error.message)),
        Effect.orDie,
      ),
    restartService: (serviceReference) =>
      Effect.gen(function* () {
        const service = yield* services.byReference(serviceReference);
        if (service === null || service.sessionId !== sessionId) {
          return yield* new ServiceNotFoundError({ processId: serviceReference });
        }
        return yield* restartService(service.id, { kind: "workspace", runsAs: actor });
      }).pipe(
        Effect.mapError((error) => new Error(error.message)),
        Effect.orDie,
      ),
    // The agent's own `mend stop` is a Stop session too. The Services it stops are stopped by
    // the workspace itself (WORKSPACE_STOP), so no person holds their previews stopped.
    stopSession: () =>
      stopSession(sessionId, WORKSPACE_STOP).pipe(
        Effect.asVoid,
        Effect.mapError((error) => new Error(error.message)),
        Effect.orDie,
      ),
    // The landing worker answers (`WorkspaceGitHooks`): it depends on the engine, so it
    // cannot be one of the engine's dependencies.
    land: () => gitHooks.landRequested(sessionId, actor),
    agentHook: (report) => whileAdmitted(removalFences, sessionId, agentHook(sessionId, report)),
    // Only a person's grant: a screen runs as its person, never as the workspace itself.
    ...(actor === null
      ? {}
      : { screenSecret: () => Effect.sync(() => screenPasswords.fetch(sessionId, actor)) }),
    resourceSession: () => Effect.succeed(sessionId),
    mcpCaller: (named) =>
      Effect.all({
        accountId:
          actor !== null
            ? Effect.succeed(actor)
            : sessions.byId(sessionId).pipe(Effect.map((session) => session.ownerUserId)),
        agentProcess:
          named === null
            ? Effect.succeed(null)
            : processes
                .listForSession(sessionId)
                .pipe(Effect.map((rows) => agentProcessRefOf(rows, named))),
      }).pipe(
        Effect.map((caller) => ({ sessionId, ...caller })),
        Effect.catchDefect(() =>
          Effect.fail(
            new McpCallerUnavailableError({
              message: "session channel: this request could not be answered now",
            }),
          ),
        ),
        Effect.catchTag("SessionNotFoundError", () =>
          Effect.die(new Error("this session is no longer in Mend")),
        ),
      ),
    // A sign-in is the person's whose servers the process carries, by the one rule delivery
    // uses (`mcpPersonOf`): in a person executor the token's person; in a home that is shared,
    // its holder's own session only. A process must name itself: its start decides whether
    // a Forget since then still holds.
    keepMcpSignIns: (named, harvest) =>
      Effect.gen(function* () {
        if (named === null)
          return signInsRefused("the request names no agent process of this session");
        const row = (yield* processes.listForSession(sessionId)).find(
          (process) => process.id === named && isAgentProcessKind(process.kind),
        );
        if (row === undefined)
          return signInsRefused("no agent process of this session has that id");
        const session = yield* sessions.byId(sessionId);
        const holder =
          actor !== null
            ? actor
            : session.sealantWorkspaceId === null
              ? session.ownerUserId
              : yield* launchLoginOfWorkspace(session, session.sealantWorkspaceId);
        return yield* keepHarvestedSignIns({
          ownHome: actor !== null,
          person: mcpPersonOf({
            runsAs: actor,
            holder,
            sessionOwner: session.ownerUserId,
            onceShared: !neverShared(session),
            terminal: row.kind === "agent-pty",
          }),
          processStartedAt: signInFenceOf(row.createdAt, harvest.readAt),
          entries: harvest.entries,
          seal: (document) => secretCipher.encrypt(document),
          keep: keepMcpSignIn,
        });
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("session engine: MCP sign-ins not kept").pipe(
                Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) }),
                Effect.as(signInsRefused("Mend could not keep them now")),
              ),
        ),
      ),
    // Repositories in a session (docs/adr/0011): the helper's `mend repo` verbs. A refusal
    // reaches the helper as its message.
    listRepositories: () =>
      listRepositories(sessionId).pipe(
        Effect.mapError((error) => new Error(error.message)),
        Effect.orDie,
      ),
    addableProjects: () =>
      addableProjects(sessionId).pipe(
        Effect.mapError((error) => new Error(error.message)),
        Effect.orDie,
      ),
    addRepository: (input) =>
      addRepository(sessionId, input).pipe(
        Effect.mapError((error) => new Error(error.message)),
        Effect.orDie,
      ),
    // The credential seam (docs/GIT-ACCESS.md): session → project → auth
    // mode, resolved per request so a mode change applies to the next op
    // without touching the workspace. The op is recorded before the
    // connection opens — a transport that dies mid-pump still has a row.
    gitTransport: ({ host, port, command }) =>
      Effect.gen(function* () {
        const session = yield* sessions.byId(sessionId);
        const project = yield* projects.byId(session.projectId);
        const parsed = parseGitRemoteCommand(command);
        if (parsed === null) {
          return yield* Effect.fail(
            new Error(
              "this socket carries git transport only (git-upload-pack, git-receive-pack, git-upload-archive)",
            ),
          );
        }
        if (host.startsWith("-")) {
          return yield* Effect.fail(
            new Error(`refusing ssh target "${host}" — it reads as an option`),
          );
        }
        // The worktree's Access policy caps the signer; a push names the project's own
        // repository, a fetch its host (git-policy.ts).
        const policy = yield* accessPolicies.forSession(sessionId);
        // A push may also reach the origin of a repository the session holds (ADR 0011).
        const repositoryOrigins =
          parsed.kind === "push"
            ? yield* sessionRepositoryOrigins(sessionId)
            : ([] as ReadonlyArray<string>);
        const decision = decideGitTransport({
          ceiling: policy.gitTransport,
          kind: parsed.kind,
          repository: parsed.repository,
          target: { host, port },
          originUrl: project.originUrl,
          repositoryOrigins,
          bindToOrigin: bindTransportToOrigin,
        });
        if (!decision.ok) {
          yield* Effect.logInfo("session git transport refused").pipe(
            Effect.annotateLogs({ sessionId, host, kind: parsed.kind, why: decision.message }),
          );
          return yield* Effect.fail(new Error(decision.message));
        }
        const mode = project.gitAuthMode;
        // The session's owner signs: their Mend key, never another user's. In a person
        // executor the process's person signs (docs/adr/0016, decision 4): the token they
        // presented is theirs, with their key or their own bridge.
        const owner = actor ?? session.ownerUserId;
        const keyPath =
          mode === "mend-key"
            ? (yield* mendKeys
                .ensure(owner)
                .pipe(
                  Effect.mapError(
                    (error) => new Error(`could not create the Mend key: ${error.stderr}`),
                  ),
                )).privateKeyPath
            : null;
        // Bridge mode signs on another machine: require the signer NOW —
        // an honest fast refusal in the workspace terminal beats an ssh
        // that hangs against an agent socket nobody serves.
        // The owner's own signer, never another account's (docs/adr/0003).
        let env: Record<string, string> | undefined;
        if (mode === "bridge") {
          if (owner === null) {
            return yield* Effect.fail(
              new Error("this session has no owner, so no signer can be chosen"),
            );
          }
          const bridgeStatus = yield* agentBridge.status(owner);
          if (!bridgeStatus.connected) {
            return yield* Effect.fail(new Error(NO_SIGNER_MESSAGE));
          }
          env = { SSH_AUTH_SOCK: agentBridge.socketPath(owner) };
        }
        const op = yield* gitOps.record({
          sessionId,
          projectId: project.id,
          host,
          port,
          kind: parsed.kind,
          command,
          authMode: mode,
        });
        // Attribution for the share CLI: ended in gitTransportDone.
        if (mode === "bridge" && owner !== null) {
          const end = yield* agentBridge.begin(
            owner,
            `project ${project.name} → ${host} (${parsed.kind})`,
          );
          bridgeContexts.set(op.id, end);
        }
        yield* Effect.logInfo("session git transport").pipe(
          Effect.annotateLogs({
            sessionId,
            project: project.name,
            host,
            kind: parsed.kind,
            command,
            authMode: mode,
            opId: op.id,
          }),
        );
        return {
          opId: op.id,
          kind: parsed.kind,
          argv: ["ssh", ...sshTransportArgs(mode, keyPath, port), "--", host, command],
          ...(env === undefined ? {} : { env }),
        };
      }).pipe(
        Effect.mapError((error) => new Error(error.message)),
        Effect.orDie,
      ),
    gitTransportDone: (opId, exitCode, refUpdates) =>
      Effect.gen(function* () {
        yield* Effect.sync(() => {
          bridgeContexts.get(opId)?.();
          bridgeContexts.delete(opId);
        });
        yield* gitOps.finish(SessionGitOpId.make(opId), exitCode, refUpdates);
        yield* Effect.logInfo("session git transport closed").pipe(
          Effect.annotateLogs({
            sessionId,
            opId,
            exitCode,
            refUpdates: refUpdates === null ? undefined : refUpdates.join(", "),
          }),
        );
        // A push that moved branches on origin: a pull request from one may follow.
        if (exitCode === 0 && pushedBranches(refUpdates)) {
          const session = yield* sessions.byId(sessionId);
          yield* gitHooks.branchesPushed({ sessionId, worktreeId: session.worktreeId });
        }
      }).pipe(Effect.ignore),
  });

  /**
   * What the network channel serves a token of a launch (docs/adr/0016, decision 4), keyed on
   * that launch's recorded layout, so an executor started before this release keeps working:
   * - the launch's own token: in a shared executor, everything, as before; in a person
   *   executor, the capture routes only (sealantd's), and git and every helper route refused;
   * - a person's token: this session's routes as that person, if the session is live in that
   *   launch's executor and they may act on it; never the capture routes.
   */
  const channelGrant = Effect.fnUntraced(function* (
    sessionId: SessionId,
    base: SessionSocketApi,
    grant: {
      readonly launchId: string;
      readonly accountId: string | null;
      readonly writeOnly?: boolean;
    },
  ) {
    const layout = yield* layoutSteps.layoutOfLaunch(grant.launchId);
    const launchCapture = base.captureAs?.(grant.launchId);
    if (grant.accountId === null) {
      // The launch's own token names nobody: a pickup through it is held to the launch.
      const launchPickup = base.pickupAs?.({ launchId: grant.launchId, accountId: null });
      return {
        ok: true as const,
        api:
          layout === "person"
            ? containerTokenRefused(launchCapture, launchPickup)
            : { ...base, capture: launchCapture, pickup: launchPickup, channelFor: undefined },
      };
    }
    if (layout !== "person") {
      return { ok: false as const, status: 401, message: CHANNEL_TOKEN_NOT_ACCEPTED };
    }
    const session = yield* sessions
      .byId(sessionId)
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    const live =
      session !== null &&
      session.sealantWorkspaceId !== null &&
      (yield* executorLaunchIdOf(session, session.sealantWorkspaceId)) === grant.launchId;
    if (session === null) {
      return { ok: false as const, status: 409, message: CHANNEL_NOT_LIVE_HERE };
    }
    if (!canSteerSession(session, grant.accountId)) {
      return { ok: false as const, status: 403, message: CHANNEL_MAY_NOT_ACT };
    }
    // Still a member who can see the project (review of mend#553, P3-4): a person removed
    // from the organization, or kept out of a private project, loses their token's reach at
    // once, not when the launch ends.
    const project = yield* projects
      .byId(session.projectId)
      .pipe(Effect.catchTag("ProjectNotFoundError", () => Effect.succeed(null)));
    const role =
      project === null
        ? null
        : yield* organizations.roleOf(project.organizationId, grant.accountId);
    if (
      project === null ||
      role === null ||
      (project.visibility === "private" && project.createdByUserId !== grant.accountId)
    ) {
      return { ok: false as const, status: 403, message: CHANNEL_MAY_NOT_ACT };
    }
    const closures = socketClosures(sessionId, grant.accountId);
    // A person's token redeems only that person's tickets, of this launch.
    const pickup = closures.pickupAs?.({
      launchId: grant.launchId,
      accountId: grant.accountId,
      ...(grant.writeOnly === true ? { writeOnly: true } : {}),
    });
    // Their session's process has not started in this launch's executor yet (a join, whose row
    // names the executor once its process opens), and the executor holds the session's
    // worktree: only their own deliveries are answered, which arrive before that process
    // starts (docs/adr/0016, Delivery 15). A session anywhere else reaches nothing.
    if (!live) {
      const lease = capture === null ? null : yield* capture.repo.leaseOf(session.worktreeId);
      return pickup === undefined || lease?.launchId !== grant.launchId
        ? { ok: false as const, status: 409, message: CHANNEL_NOT_LIVE_HERE }
        : { ok: true as const, api: pickupOnly(pickup) };
    }
    // A one-off write's token: its own files' pickups, and nothing else of the session.
    if (grant.writeOnly === true) {
      return pickup === undefined
        ? { ok: false as const, status: 403, message: CHANNEL_MAY_NOT_ACT }
        : { ok: true as const, api: pickupOnly(pickup) };
    }
    return {
      ok: true as const,
      api: {
        ...ownedSocketApi(sessionId, closures),
        pickup,
        channelFor: undefined,
      },
    };
  });

  const socketApiFor = (sessionId: SessionId): SessionSocketApi => {
    const base = ownedSocketApi(sessionId, socketClosures(sessionId, null));
    return {
      ...base,
      channelFor: (grant) =>
        channelGrant(sessionId, base, grant).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("session channel: a token could not be checked").pipe(
              Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) }),
              Effect.as({
                ok: false as const,
                status: 503,
                message: "session channel: this request could not be answered now",
              }),
            ),
          ),
        ),
    };
  };

  const rehydrateInputOf = Effect.fnUntraced(function* (
    protocolProcess: SessionProcess,
    pipe: RehydrateProtocolProcessInput["pipe"],
    highWater: RehydrateProtocolProcessInput["highWater"],
  ) {
    yield* requireReplacementSender(
      yield* sessions.byId(protocolProcess.sessionId),
      protocolProcess.runsAs ?? (yield* launchLoginOfProcess(protocolProcess)),
    ).pipe(Effect.mapError((error) => layoutRefused(error.message)));
    const options = protocolProcess.protocolOptions;
    return {
      process: protocolProcess,
      pipe,
      cwd: "/workspace/repo",
      claudePlanFile: yield* claudePlanFileFor(protocolProcess),
      model: options?.model ?? undefined,
      effort: options?.effort ?? undefined,
      permissionMode: options?.permissionMode ?? "bypass",
      hooks: protocolHooksFor(protocolProcess),
      launchedWithLoginOf: yield* launchLoginOfProcess(protocolProcess),
      runsAs: protocolProcess.runsAs,
      highWater,
    } satisfies RehydrateProtocolProcessInput;
  });

  const stopAfterStoppedLaunch = (sessionId: SessionId) =>
    Effect.suspend(() =>
      stoppedDuringLaunch(sessionId)
        ? stop(sessionId).pipe(
            Effect.andThen(stopTailsSettled(sessionId)),
            Effect.catchCause((cause) =>
              Effect.logWarning(
                "session engine: the stop after a stopped launch did not finish",
              ).pipe(Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) })),
            ),
            Effect.ensuring(
              sessionScopes.update(sessionId, (state) => ({
                ...state,
                stoppedDuringLaunch: false,
              })),
            ),
          )
        : Effect.void,
    );

  const stoppedLaunch =
    (sessionId: SessionId) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.tap(() => refuseIfStoppedDuringLaunch(sessionId)),
        Effect.catchCause((cause) =>
          Effect.andThen(refuseIfStoppedDuringLaunch(sessionId), Effect.failCause(cause)),
        ),
        Effect.ensuring(stopAfterStoppedLaunch(sessionId)),
      );

  const gatedLaunch =
    <A2, E2, R2>(sessionId: SessionId, refused: Effect.Effect<A2, E2, R2>) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) => {
      const attempt: Effect.Effect<A | A2, E | E2 | LaunchCancelledError, R | R2> = Effect.suspend(
        () => {
          if (!launchGate.underWay(sessionId)) {
            return launchGate.runOr(
              sessionId,
              refused,
            )(stoppedLaunch(sessionId)(holdingLaunch(sessionId)(effect)));
          }
          if (!stoppedDuringLaunch(sessionId)) return refused;
          return launchGate
            .awaitCurrent(sessionId)
            .pipe(
              Effect.flatMap((release) =>
                release === "cancelled"
                  ? Effect.fail(launchCancelled())
                  : release === "superseded"
                    ? refused
                    : attempt,
              ),
            );
        },
      );
      return attempt;
    };

  const oneLaunch = (sessionId: SessionId) =>
    gatedLaunch(sessionId, Effect.fail(launchUnderWayError()));

  /**
   * An agent Mend recovers on its own after a restart (SLNT-167). It waits for a launch under
   * way instead of being refused, then holds the gate as any launch does: no launch is admitted
   * against the agent it is about to replace, and it never starts over what such a launch
   * started. It reads what it recovers again once it holds the gate.
   */
  const queuedLaunch =
    (sessionId: SessionId) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      launchGate.runWhenFree(sessionId)(stoppedLaunch(sessionId)(holdingLaunch(sessionId)(effect)));

  const launch = (sessionId: SessionId, argv: ReadonlyArray<string>) =>
    launchInternal(sessionId, agentLaunch(argv));

  /**
   * A launch verb, run detached and joined: the caller waits for it as before, but a caller
   * interrupted meanwhile (an HTTP client that gave up, a phone app sent to the background)
   * interrupts only its wait. Before, it cut the launch wherever it stood — after the agent
   * started and before its process row and `running` were written (alpha 2026-09-30).
   */
  const detached = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.forkIn(effect, scope).pipe(Effect.flatMap(Fiber.join));

  /**
   * The public launch verbs only (SLNT-167): the launch runs over what its caller named, as
   * the session reads once the launch holds the gate, after any Stop queued ahead of it. A
   * refusal tears nothing down and writes nothing; while another launch verb holds the gate,
   * the refusal says so in the same terms. Resume, handoff and follow-up keep `oneLaunch`.
   */
  const admittedLaunch =
    (sessionId: SessionId, { over, onAdmitted }: LaunchAdmission = { over: Restart }) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      gatedLaunch(
        sessionId,
        sessions
          .byId(sessionId)
          .pipe(
            Effect.flatMap((session) =>
              Effect.fail(refusalError(sessionId, underWayRefusal(over, session.settledAt))),
            ),
          ),
      )(
        Effect.gen(function* () {
          const session = yield* sessions.byId(sessionId);
          const refusal = refusalOf(over, {
            status: session.status,
            settledAt: session.settledAt,
            agentLive: yield* agentIsLive(session, "replaceable"),
            underWay: false,
            agentRan: agentRanIn(yield* processes.listForSession(sessionId)),
          });
          if (refusal !== null) return yield* refusalError(sessionId, refusal);
          if (onAdmitted !== undefined) yield* onAdmitted;
          return yield* effect;
        }),
      );
  return {
    socketApiFor,
    detached,
    forkSupervision,
    launchProtocol,
    launchInRetainedWorkspace,
    launchInternal,
    oneLaunch,
    awaitStopSettled,
    executorStopping,
    returnLater,
    ownedByProcess,
    stop,
    resolveExecutorCreate,
    resumeSession,
    launchInternalBody,
    settleInterruptedLaunch,
    queuedLaunch,
    rehydrateInputOf,
    screenBesideAgent,
    ownedByService,
    returnToConversation,
    admittedLaunch,
    launch,
    stopSession,
    gatedLaunch,
    switchMode,
  };
});

/**
 * Starting, resuming, stopping and draining sessions, and handing a session between its terminal
 * and its conversation: one launch at a time per session (`SessionScopeRegistry`).
 */
export class SessionLaunches extends Context.Service<
  SessionLaunches,
  Effect.Success<typeof build>
>()("@mend/sessions/engine/SessionLaunches") {
  static readonly make: Effect.Effect<
    Effect.Success<typeof build>,
    never,
    SessionLaunchesRequirementsNoDeps | Scope.Scope
  > = build;
  static readonly layerNoDeps: Layer.Layer<
    SessionLaunches,
    never,
    SessionLaunchesRequirementsNoDeps
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<SessionLaunches, never, SessionLaunchesRequirements> =
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          SessionWords.layer,
          CaptureEvidence.layer,
          Executors.layer,
          WorkspaceProvisioning.layer,
          Standbys.layer,
          ConversationState.layer,
          WorkspaceServices.layer,
          CaptureDrains.layer,
          ServiceStarts.layer,
        ),
      ),
    );
}
