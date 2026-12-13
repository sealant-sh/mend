import type { WorkspaceImage } from "@mend/domain";
import {
  type ComputeNodeRuntime,
  type Session,
  withPermissionDefaults,
  type SessionProcess,
  type LaunchStart,
  composeProtocolArgv,
  ProtocolHarnessUnsupportedError,
  isAgentProcessKind,
  type TerminalLaunch,
  type EffortLevel,
  HARNESS_EFFORTS,
  type SessionMode,
  type TurnSelection,
} from "@mend/domain/workbench";
import {
  SealantPlatformError,
  type PlacedLogins,
  type PlacedLogin,
  type ProcessUser,
  type PersonSessionOptions,
  type WorkspaceRef,
} from "@mend/sealant";
import { Effect, Cause } from "effect";

import { withPrompt } from "../../agent-command.ts";
import {
  withHarnessSetup,
  CODEX_SHELL_SNAPSHOT_OFF,
  CODEX_DAEMON_OFF,
} from "../../harness-seeds.ts";
import {
  nativeResumeArgv,
  type LocatedHarnessState,
  type HarnessStateManifest,
} from "../../harness-state.ts";
import type { ConvertedNativeSession } from "../../native-convert.ts";
import { HandOverFailedError, type EngineRefusal } from "../refusals.ts";

/**
 * What the login a protocol agent runs on spends: the one written into its conversation home, or
 * else its harness's login in the home it starts in.
 */
export const protocolLoginOf = (
  harness: string,
  logins: PlacedLogins | undefined,
  conversation: { readonly login: PlacedLogin | undefined } | null,
): PlacedLogin | undefined => {
  if (conversation !== null) return conversation.login;
  return harness === "claude" || harness === "codex" || harness === "antigravity"
    ? logins?.[harness]
    : undefined;
};

/**
 * The session line when an opencode launch could not read what its database held before it
 * started (`opencodeLaunchSnapshot`): nothing it starts can be told apart from what was there, so
 * resuming its conversation will be refused.
 */
export const OPENCODE_SNAPSHOT_MISSING =
  "opencode · could not read its conversations before it started · this session's conversation may not be resumable";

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
export const asksInteractiveShell = (argv: ReadonlyArray<string>): boolean =>
  argv.length === 1 && argv[0] === "bash";

/**
 * What a launch starts in the workspace it opens, a fresh executor or the lease holder's it joins:
 * the session's agent, or (`hold`) its owner's login shell and nothing of an agent.
 */
export type LaunchRole = "agent" | "hold";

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
  /** Paired device id of the calling credential, for per-device compute placement resolution. */
  readonly deviceId?: string | null;
}

/**
 * The mode a launch puts the session in (SLNT-1235): a conversation when it starts one, a
 * terminal for any other agent launch; null for a launch that only holds the workspace.
 */
export const launchModeOf = (plan: LaunchPlan): SessionMode | null =>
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

export const launchOpenOptions = (input: {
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

export interface ConversationStart {
  readonly start: LaunchStart;
  readonly providerSessionId: string | null;
  readonly argv: ReadonlyArray<string>;
}

export const conversationStartOf = (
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

/** Where a launch into a retained executor runs, beyond the session's own current workspace. */
export interface RetainedLaunch {
  /** Capture mode: the lease holder's workspace, where a join runs as one more process. */
  readonly workspace?: WorkspaceRef;
  /**
   * With `workspace`: who owns the lease holder's session, so the home it writes into is known to
   * be theirs (docs/adr/0010): a join into another person's executor receives no secret files of
   * its own there.
   */
  readonly executorOwnerUserId?: string | null;
  /**
   * With `workspace`: the paired compute node identity of the lease holder's workspace (null when
   * the holder runs on the server), propagated onto joined sessions so single-owner checks and UI
   * metadata remain accurate.
   */
  readonly executorNode?: {
    readonly nodeId: string;
    readonly nodeName: string | null;
    readonly runtime: ComputeNodeRuntime | null;
  } | null;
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
export const savedConversationArgv = (
  harness: string,
  manifest: HarnessStateManifest | null,
  protocolStart: LaunchStart | null,
  argv: ReadonlyArray<string>,
): ReadonlyArray<string> =>
  manifest !== null && manifest.harness === harness && protocolStart === null
    ? nativeResumeArgv(harness, manifest.providerSessionId, argv)
    : argv;

/** A failure's own words, for a session line. */
export const causeWords = (cause: Cause.Cause<unknown>): string => {
  const squashed = Cause.squash(cause);
  return squashed instanceof Error ? squashed.message : String(squashed);
};

/**
 * The harness's argv with its permission defaults, behind its first-run seed (`harness-seeds.ts`:
 * the seeds merge into the harness's own files and leave a file they cannot read as it is).
 */
export const withHarnessBootstrap = (
  harness: string,
  argv: ReadonlyArray<string>,
  options: Parameters<typeof withHarnessSetup>[2],
): ReadonlyArray<string> =>
  withHarnessSetup(harness, withPermissionDefaults(harness, argv), options);

/**
 * An ENGINE-launched agent row — one whose transcript writes are the engine's own work. An
 * open-workbench shell (kind agent-pty, harness "shell") writes no transcripts itself; it is
 * where external agents run, never a reason for the observer to look away.
 */
export const isEngineAgentProcess = (row: SessionProcess): boolean =>
  row.kind !== "agent-external" && isAgentProcessKind(row.kind) && row.harness !== "shell";
