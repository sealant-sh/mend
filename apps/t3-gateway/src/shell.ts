import { dirname, join } from "node:path";

import type { SpeedMode } from "@mend/domain/workbench";
import type { SessionHistoryView, McpAppRef } from "@mend/domain/workbench";
import type { TurnSelection } from "@mend/domain/workbench";
import type { OrchestrationMessageContext } from "@mend/t3-contracts";
import {
  CommandId,
  CheckpointId,
  CheckpointScopeId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  RunAttemptId,
  ProviderTurnId,
  type OrchestrationV2ThreadProjection,
  RuntimeRequestId,
  ThreadId,
  type ModelSelection,
  type OrchestrationProjectShell,
  type ProjectScript,
  type OrchestrationV2AppThread,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2PendingRuntimeRequestSummary,
  type OrchestrationV2Run,
  type OrchestrationV2RunStatus,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
  type RuntimeMode,
  type ThreadPullRequestLink,
} from "@mend/t3-contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import { threadLineageOf } from "./fork-history.ts";
import type {
  MendItem,
  MendProcess,
  MendProject,
  MendRequest,
  MendSession,
  MendSessionAnnotation,
  MendTurn,
} from "./mend-workbench.ts";
import type { MessageContextReceipt } from "./message-context.ts";
import { modelOptionsOf, shownModelOf, type ThreadModelOptions } from "./model-options.ts";
import type { ThreadNotices } from "./notices.ts";
import { proposedPlansOf, type ThreadPlanningState } from "./planning.ts";
import { projectWorkspaceRootOf } from "./project-paths.ts";
import type { WorkspacePreparation } from "./queue.ts";
import { repositoryIdentityOf } from "./repository-identity.ts";
import { harnessOwnModelOf, harnessProvider, harnessSteeringOf } from "./server-config.ts";
import type { StoredImage, ThreadLifecycle } from "./state.ts";
import type { ShownSteer } from "./steering.ts";

/**
 * Mend's projects and protocol sessions as t3code's shell (ADR 0012, "Concepts"): a project is a
 * t3code project whose `workspaceRoot` is its store path, a protocol-mode codex or claude session
 * is a thread, and an agent turn is a run. Pure functions over what the gateway read from Mend;
 * the projection hub (`hub.ts`) keeps them live.
 *
 * t3code ids are Mend's own ids, so a thread is addressable before the gateway has stored
 * anything. Only a run or a message the gateway minted for a t3code client carries a t3code id,
 * which `runIds` and `messageIds` map back to Mend's turn.
 */

/**
 * The orchestration projection's schema version at the pinned tag
 * (`ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION` in t3:apps/server/src/orchestration-v2/ProjectionStore.ts;
 * the contracts carry only its type).
 */
export const PROJECTION_SCHEMA_VERSION = 2;

/** No projects and no threads: a person who sees nothing in Mend, or a gateway that read nothing. */
export const EMPTY_SHELL_SNAPSHOT: OrchestrationV2ShellSnapshot = {
  schemaVersion: PROJECTION_SCHEMA_VERSION,
  snapshotSequence: 0,
  projects: [],
  threads: [],
  archivedThreads: [],
};

/** What the gateway knows of one protocol session: enough to project it as a thread. */
export interface ThreadSource {
  /** The authoritative shared Local identity read from Mend, when one exists. */
  readonly localWorktreeId?: string | null;
  readonly mcpAppRefs?: ReadonlyMap<string, McpAppRef>;
  readonly mergeBackIds?: ReadonlyMap<
    string,
    { readonly threadId: ThreadId; readonly runId: RunId }
  >;
  readonly nativeHistory?: SessionHistoryView | null;
  readonly historyThreadIds?: {
    readonly source: ThreadId;
    readonly root: ThreadId;
    readonly sourceRun?: RunId;
  } | null;
  readonly planning?: ThreadPlanningState;
  readonly messageContexts?: ReadonlyArray<MessageContextReceipt>;
  readonly planItems?: ReadonlyArray<MendItem>;
  readonly sourcePlanRefs?: ReadonlyMap<string, NonNullable<OrchestrationV2Run["sourcePlanRef"]>>;
  /**
   * The thread's id: the session's own, or, for a thread a t3code client launched, the id that
   * client gave it (`thread_ids` in the state file).
   */
  readonly threadId: ThreadId;
  readonly project: MendProject;
  readonly session: MendSession;
  /**
   * The session's current agent: a protocol process (`isProjectable`), or, for a launched thread
   * whose agent Mend has not started yet, the agent its launch asked for (`launchingAgentOf`).
   */
  readonly agent: MendProcess;
  /** The change of the session's worktree, when it has one. */
  readonly changeId: string | null;
  /** The paired person's links, projected into both the shell and full thread. */
  readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink>;
  /** Oldest first. */
  readonly turns: ReadonlyArray<MendTurn>;
  /** The list's last completed turn, until this waiting import is opened. */
  readonly importedHistory?: MendSessionAnnotation["importedHistory"];
  readonly requests: ReadonlyArray<MendRequest>;
  /** Mend turn id → the t3code run id the gateway minted for it, when it did. */
  readonly runIds: ReadonlyMap<string, string>;
  /** Mend turn id → the t3code message id its input was sent as, when a t3code client sent it. */
  readonly messageIds: ReadonlyMap<string, string>;
  /** Messages a t3code client sent that are not a Mend turn yet: the gateway's queue. */
  readonly pending: ReadonlyArray<PendingRun>;
  /** The steers its clients sent, settled or on their way (`steering.ts`). */
  readonly steers: ReadonlyArray<ShownSteer>;
  /**
   * For a watched thread, each ended turn's checkpoint and the files its turn changed
   * (`turn-checkpoints.ts`); empty for a thread nobody watches.
   */
  readonly turnCheckpoints: ReadonlyMap<string, TurnCheckpoint>;
  /** Another session takes checkpoints in the worktree: a turn's files may hold its work too. */
  readonly sharedWorktree: boolean;
  /**
   * The permission mode the person chose for the next new turn, when it differs from the one
   * it runs with (`thread.runtime-mode.set`); null otherwise.
   */
  readonly nextMode: "bypass" | "ask" | null;
  /** When the person archived the thread in t3code; null while it is not archived. */
  readonly archivedAt: string | null;
  /** The person's settle, snooze, pin and order of the thread, as they stand now (`lifecycleOf`). */
  readonly lifecycle: ThreadLifecycle;
  /** When the person last saw the thread (`visits.ts`); null when they never have. */
  readonly lastVisitedAt: string | null;
  /**
   * The model the person chose for the agent's next start, when it differs from the one the
   * session runs on (`model-options.ts`); null otherwise.
   */
  readonly nextModel: string | null;
  /**
   * The reasoning effort the person chose for the agent's next start, when it differs from the one
   * it runs with (`model-options.ts`); null otherwise.
   */
  readonly nextEffort: string | null;
  /** The viewer's service tier for new turns; running and queued turns keep their own. */
  readonly speed?: SpeedMode;
  /**
   * The images a message the gateway sent carried when Mend took its turn, by the message's
   * t3code id (`images.ts`), each with the path its turn named.
   */
  readonly imagesOf: (
    messageId: string,
  ) => ReadonlyArray<{ readonly image: StoredImage; readonly path: string }>;
  /** An interrupt held the queue; nothing queued is sent until the client resumes it. */
  readonly queueHeld: boolean;
  /**
   * What Mend says about people sharing the session's workspace (docs/adr/0016, decisions 6, 13
   * and 14): the full thread shows each as a notice, the shell the waiting line's work.
   */
  readonly notices: ThreadNotices;
}

/** The checkpoint Mend took when a turn ended, and what that turn changed. */
export interface TurnCheckpoint {
  readonly id: string;
  readonly ref: string;
  readonly capturedAt: string;
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly kind: string;
    readonly additions: number;
    readonly deletions: number;
  }>;
}

/** A turn's checkpoint as t3code names it in a thread. */
export const checkpointIdOf = (checkpointId: string): CheckpointId =>
  CheckpointId.make(`checkpoint:${checkpointId}`);

/**
 * One message in the gateway's queue (ADR 0012, "The gateway holds the queue"), as a run until
 * Mend opens its turn: `queued` behind an open turn, `starting` while Mend takes it,
 * `preparing` while a stopped session is launched again with it, `failed` when Mend refused it,
 * `cancelled` when the client took it back.
 */
export interface PendingRun {
  readonly context?: OrchestrationMessageContext | undefined;
  readonly selection?: TurnSelection | null;
  readonly runId: string;
  readonly messageId: string;
  readonly text: string;
  readonly images: ReadonlyArray<StoredImage>;
  readonly requestedAt: string;
  readonly state: "queued" | "starting" | "preparing" | "failed" | "cancelled";
  readonly error: string | null;
  /** A launch's opening message: the new worktree it waits for, as t3code's run names it. */
  readonly workspacePreparation: WorkspacePreparation | null;
  /** It failed while its worktree was prepared: t3code offers to retry the preparation. */
  readonly preparationFailed: boolean;
}

/**
 * Whether a session is a thread: its current agent is a protocol process of a harness t3code has
 * a driver for, or it awaits its first agent after import or a t3code launch. PTY and shell
 * sessions are hidden (ADR 0012, "Out of the MVP").
 */
export const isProjectable = (
  session: MendSession,
  agent: MendProcess | null,
  launched = false,
): boolean =>
  harnessProvider(session.harness) !== null &&
  (agent === null
    ? launched ||
      session.importedPermissionMode !== undefined ||
      session.importedConversationWaiting === true
    : agent.kind === "agent-protocol" &&
      (launched ||
        session.hasTranscript !== false ||
        !["stopped", "failed", "completed"].includes(session.status)));

/**
 * The agent a launched thread asked for while Mend has none for it: starting while the session
 * starts, otherwise not running. The gateway never reports it running; only Mend's own process
 * does.
 */
export const launchingAgentOf = (
  session: MendSession,
  options: {
    readonly model?: string | undefined;
    readonly effort?: string | undefined;
    readonly permissionMode?: "bypass" | "ask" | undefined;
  },
): MendProcess => {
  // A session provisioned in an existing worktree can say starting before anyone sends to it.
  const starting = session.status === "starting" && !session.importedConversationWaiting;
  return {
    id: `launching:${session.id}`,
    kind: "agent-protocol",
    harness: session.harness,
    status: starting ? "starting" : "exited",
    providerSessionId: null,
    protocolOptions: {
      model: options.model ?? session.model ?? null,
      effort: options.effort ?? session.effort ?? null,
      permissionMode:
        options.permissionMode ??
        session.importedPermissionMode ??
        (session.importedConversationWaiting ? "ask" : "bypass"),
    },
    createdAt: session.createdAt,
    exitedAt: starting ? null : session.updatedAt,
  };
};

// ─── Small conversions ───────────────────────────────────────────────────────

const EPOCH = DateTime.makeUnsafe(0);

/** A Mend timestamp as t3code's; an unreadable one reads as the epoch rather than failing. */
export const utc = (iso: string): DateTime.Utc =>
  Option.getOrElse(Option.map(DateTime.make(iso), DateTime.toUtc), () => EPOCH);

export const latestOf = (values: ReadonlyArray<string | null | undefined>): string | null => {
  let latest: string | null = null;
  let latestMillis = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    if (value === null || value === undefined) continue;
    const millis = Date.parse(value);
    if (!Number.isNaN(millis) && millis > latestMillis) {
      latest = value;
      latestMillis = millis;
    }
  }
  return latest;
};

const firstLine = (text: string, limit: number): string | null => {
  const line = text
    .split("\n")
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  if (line === undefined) return null;
  return line.length > limit ? `${line.slice(0, limit - 1).trimEnd()}…` : line;
};

/** The worktree's directory on Mend's host: beside the bare repository, in `worktrees/`. */
export const worktreePathOf = (
  project: MendProject,
  session: Pick<MendSession, "worktree">,
): string => join(dirname(project.storePath), "worktrees", session.worktree);

/** Mend's permission modes are t3code's runtime modes: `ask` asks, `bypass` does not. */
export const runtimeModeOf = (agent: MendProcess): RuntimeMode =>
  agent.protocolOptions?.permissionMode === "ask" ? "approval-required" : "full-access";

// ─── Ids ─────────────────────────────────────────────────────────────────────

export const threadIdOf = (source: ThreadSource): ThreadId => source.threadId;

/** The provider thread and session every thread has one of: the session's agent conversation. */
export const providerThreadIdOf = (session: MendSession): ProviderThreadId =>
  ProviderThreadId.make(`provider-thread:${session.id}`);
export const providerSessionIdOf = (session: MendSession): ProviderSessionId =>
  ProviderSessionId.make(`provider-session:${session.id}`);

export const runIdOf = (source: ThreadSource, turn: MendTurn): RunId =>
  RunId.make(source.runIds.get(turn.id) ?? turn.id);

/** A turn's input as a message: the id its t3code client sent it with, else one from the turn. */
export const userMessageIdOf = (source: ThreadSource, turn: MendTurn): MessageId =>
  MessageId.make(source.messageIds.get(turn.id) ?? `message:${turn.id}`);

export const turnNodeIdOf = (turnId: string): NodeId => NodeId.make(`node:turn:${turnId}`);
/** A native steer joins the running turn, so a Mend turn never has a second attempt. */
const ONLY_ATTEMPT = 1;
const turnAttemptIdOf = (turnId: string): RunAttemptId =>
  RunAttemptId.make(`attempt:${turnId}:${ONLY_ATTEMPT}`);
export const providerTurnIdOf = (turn: MendTurn | undefined): ProviderTurnId | null =>
  turn?.providerTurnId == null ? null : ProviderTurnId.make(`provider-turn:${turn.id}`);

export const turnGraphOf = (
  source: ThreadSource,
): Pick<OrchestrationV2ThreadProjection, "attempts" | "nodes" | "providerTurns"> => {
  const attempts: Array<OrchestrationV2ThreadProjection["attempts"][number]> = [];
  const nodes: Array<OrchestrationV2ThreadProjection["nodes"][number]> = [];
  const providerTurns: Array<OrchestrationV2ThreadProjection["providerTurns"][number]> = [];
  const selection = modelSelectionOf(source);
  const providerThreadId = providerThreadIdOf(source.session);
  const pending = pendingTurnIds(source);
  const provider = harnessProvider(source.session.harness);
  const { exposesNativeTurnId } = harnessSteeringOf(source.session.harness);
  source.turns.toSorted(byOrdinal).forEach((turn) => {
    const runId = runIdOf(source, turn);
    const rootNodeId = turnNodeIdOf(turn.id);
    const attemptId = turnAttemptIdOf(turn.id);
    const providerTurnId = providerTurnIdOf(turn);
    const status =
      turn.status === "queued"
        ? "pending"
        : turn.status === "running"
          ? "running"
          : turn.status === "completed"
            ? "completed"
            : turn.status === "interrupted"
              ? "interrupted"
              : turn.status === "cancelled"
                ? "cancelled"
                : "failed";
    const startedAt = turn.startedAt === null ? null : utc(turn.startedAt);
    const completedAt = turn.endedAt === null ? null : utc(turn.endedAt);
    attempts.push({
      id: attemptId,
      runId,
      attemptOrdinal: ONLY_ATTEMPT,
      rootNodeId,
      providerInstanceId: selection.instanceId,
      providerThreadId,
      providerTurnId,
      reason: "initial",
      status,
      startedAt,
      completedAt,
    });
    nodes.push({
      id: rootNodeId,
      rootNodeId,
      threadId: threadIdOf(source),
      runId,
      parentNodeId: null,
      kind: "root_turn",
      status:
        turn.withdrawnHistoryRevision != null
          ? "rolled_back"
          : status === "running" && pending.has(turn.id)
            ? "waiting"
            : status,
      countsForRun: true,
      providerThreadId,
      providerTurnId,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt,
      completedAt,
    });
    if (providerTurnId !== null)
      providerTurns.push({
        id: providerTurnId,
        providerThreadId,
        nodeId: rootNodeId,
        runAttemptId: attemptId,
        nativeTurnRef:
          exposesNativeTurnId && provider !== null && turn.providerTurnId != null
            ? { driver: provider.driver, nativeId: turn.providerTurnId, strength: "strong" }
            : null,
        ordinal: turn.ordinal + 1,
        status,
        startedAt,
        completedAt,
      });
  });
  if (
    source.turnCheckpoints.size > 0 ||
    source.nativeHistory?.observations.some((item) => item.kind === "ready")
  ) {
    const root = NodeId.make(`root:${source.threadId}`);
    nodes.push({
      id: root,
      rootNodeId: root,
      threadId: threadIdOf(source),
      runId: null,
      parentNodeId: null,
      kind: "system",
      status: "idle",
      countsForRun: false,
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: CheckpointScopeId.make(`scope:${source.threadId}`),
      startedAt: null,
      completedAt: null,
    });
  }
  return { attempts, nodes, providerTurns };
};

// ─── Entities ────────────────────────────────────────────────────────────────

/** Mend's run statuses are t3code's; a running turn its agent is waiting on a person for is `waiting`. */
const runStatusOf = (
  turn: MendTurn,
  pending: boolean,
  sentByGateway: boolean,
  behindRunning: boolean,
): OrchestrationV2RunStatus => {
  if (turn.withdrawnHistoryRevision != null) return "rolled_back";
  switch (turn.status) {
    // A turn the gateway sent with nothing running is about to run; one behind a running turn
    // (a steer Mend queued) waits in line.
    case "queued":
      return sentByGateway && !behindRunning ? "starting" : "queued";
    case "running":
      return pending ? "waiting" : "running";
    case "completed":
      return "completed";
    case "interrupted":
      return "interrupted";
    case "cancelled":
      return "cancelled";
    default:
      return "failed";
  }
};

const ACTIVE_RUN_STATUSES: ReadonlySet<OrchestrationV2RunStatus> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

export const isActiveRunStatus = (status: OrchestrationV2RunStatus): boolean =>
  ACTIVE_RUN_STATUSES.has(status);

export const modelSelectionOf = (source: ThreadSource): ModelSelection => {
  const provider = harnessProvider(source.session.harness);
  const thread = threadModelOptionsOf(source);
  const options = modelOptionsOf(thread);
  return {
    // Only sessions of a harness with a provider are threads (`isProjectable`).
    instanceId: provider?.instanceId ?? ProviderInstanceId.make(source.session.harness),
    model: shownModelOf(thread),
    ...(options === undefined ? {} : { options }),
  };
};

export const threadModelOptionsOf = (source: ThreadSource): ThreadModelOptions => ({
  permissionMode:
    source.nextMode ?? (source.agent.protocolOptions?.permissionMode === "ask" ? "ask" : "bypass"),
  harness: source.session.harness,
  interactionMode: source.planning?.interactionMode ?? "default",
  runningModel:
    source.agent.protocolOptions?.model ??
    source.session.model ??
    harnessOwnModelOf(source.session.harness),
  nextModel: source.nextModel,
  runningEffort: source.agent.protocolOptions?.effort ?? null,
  nextEffort: source.nextEffort,
  speed: source.speed ?? "standard",
});

/** Requested selection for a run; legacy rows explicitly retain an unknown selection. */
const runSelectionOf = (
  source: ThreadSource,
  selection: TurnSelection | null | undefined,
): ModelSelection => {
  if (selection == null)
    return {
      instanceId:
        harnessProvider(source.session.harness)?.instanceId ??
        ProviderInstanceId.make(source.session.harness),
      model: "Selection not recorded",
    };
  const options = modelOptionsOf({
    harness: selection.harness,
    runningModel: selection.model ?? harnessOwnModelOf(selection.harness),
    runningEffort: selection.effort,
    nextModel: null,
    nextEffort: null,
    speed: selection.speed ?? "standard",
  });
  return {
    instanceId:
      harnessProvider(selection.harness)?.instanceId ?? ProviderInstanceId.make(selection.harness),
    model: selection.model ?? harnessOwnModelOf(selection.harness),
    ...(options === undefined ? {} : { options }),
  };
};

/** A project as t3code's shell shows it, with the actions the person saved for it. */
export const projectShellOf = (
  project: MendProject,
  scripts: ReadonlyArray<ProjectScript>,
  viewerId: string,
): OrchestrationProjectShell => ({
  id: ProjectId.make(project.id),
  title:
    project.scratchOwnerUserId === viewerId
      ? "No project"
      : project.name.trim().length > 0
        ? project.name
        : project.id,
  workspaceRoot: projectWorkspaceRootOf(project, viewerId),
  repositoryIdentity: repositoryIdentityOf(
    project.originUrl,
    projectWorkspaceRootOf(project, viewerId),
  ),
  // Each session keeps the model it was started with; a project has no default of its own here.
  defaultModelSelection: null,
  // A new thread defaults to an isolated worktree; Local explicitly selects the shared one.
  defaultThreadEnvMode: "worktree",
  scripts: [...scripts],
  createdAt: project.createdAt,
  updatedAt: project.updatedAt,
});

/**
 * The thread's title: the session's label, else its first message (sent, or still in the
 * gateway's queue), else its harness.
 */
export const threadTitleOf = (source: ThreadSource): string => {
  const label = source.session.label?.trim();
  if (label !== undefined && label.length > 0) return label;
  const first =
    source.turns.toSorted(byOrdinal).find((turn) => turn.origin !== "harness")?.input ??
    source.pending.find((entry) => entry.state !== "cancelled")?.text;
  const fromInput = first === undefined ? null : firstLine(first, 80);
  if (fromInput !== null) return fromInput;
  return `${harnessProvider(source.session.harness)?.displayName ?? source.session.harness} session`;
};

/**
 * When the thread last changed: the session row, or the newest turn, request or message in the
 * gateway's queue in it. A queued message is activity, as on t3code's own server; and one that
 * failed or was taken back completes its run when it was sent, so a visit at this time sees it.
 */
export const threadUpdatedAtOf = (source: ThreadSource): string =>
  latestOf([
    source.session.updatedAt,
    source.importedHistory?.createdAt,
    source.importedHistory?.startedAt,
    source.importedHistory?.endedAt,
    ...source.turns.flatMap((turn) => [turn.createdAt, turn.startedAt, turn.endedAt]),
    ...source.requests.flatMap((request) => [request.createdAt, request.decidedAt]),
    ...source.pending.map((entry) => entry.requestedAt),
    ...source.turns.flatMap((turn) => (turn.steers ?? []).map((steer) => steer.updatedAt)),
    ...source.steers.map((steer) => steer.requestedAt),
  ]) ?? source.session.updatedAt;

const utcOrNull = (iso: string | null): DateTime.Utc | null => (iso === null ? null : utc(iso));

export const appThreadOf = (source: ThreadSource): OrchestrationV2AppThread => {
  const id = threadIdOf(source);
  const lifecycle = source.lifecycle;
  return {
    pullRequests: source.pullRequests ?? [],
    createdBy: "user",
    creationSource: "server",
    id,
    projectId: ProjectId.make(source.project.id),
    title: threadTitleOf(source),
    providerInstanceId: modelSelectionOf(source).instanceId,
    modelSelection: modelSelectionOf(source),
    // The next new turn's mode; an already active turn keeps its captured policy.
    runtimeMode:
      source.nextMode === null
        ? runtimeModeOf(source.agent)
        : source.nextMode === "ask"
          ? "approval-required"
          : "full-access",
    interactionMode: source.planning?.interactionMode ?? "default",
    branch: source.session.branch.trim().length > 0 ? source.session.branch : null,
    worktreePath:
      source.localWorktreeId === source.session.worktreeId
        ? null
        : worktreePathOf(source.project, source.session),
    activeProviderThreadId: providerThreadIdOf(source.session),
    ...(source.nativeHistory?.rollback == null
      ? {}
      : {
          rollbackRequestId: CommandId.make(source.nativeHistory.rollback.commandId),
          rollbackFailure:
            source.nativeHistory.rollback.progress.kind === "recoveryRequired" ||
            source.nativeHistory.rollback.progress.kind === "failed"
              ? {
                  requestId: CommandId.make(source.nativeHistory.rollback.commandId),
                  message: source.nativeHistory.rollback.progress.reason.message,
                }
              : null,
        }),
    ...threadLineageOf(id, source.nativeHistory, source.historyThreadIds),
    createdAt: utc(source.session.createdAt),
    updatedAt: utc(threadUpdatedAtOf(source)),
    archivedAt: source.archivedAt === null ? null : utc(source.archivedAt),
    settledOverride: lifecycle.settledOverride,
    settledAt: utcOrNull(lifecycle.settledAt),
    unsettledAt: utcOrNull(lifecycle.unsettledAt),
    snoozedUntil: utcOrNull(lifecycle.snoozedUntil),
    snoozedAt: utcOrNull(lifecycle.snoozedAt),
    lastSnoozeWakeAt: utcOrNull(lifecycle.lastSnoozeWakeAt),
    pinnedAt: utcOrNull(lifecycle.pinnedAt),
    pinOrderKey: lifecycle.pinOrderKey,
    activeOrderKey: lifecycle.activeOrderKey,
    autoSettleDisabledAt: utcOrNull(lifecycle.autoSettleDisabledAt),
    lastVisitedAt: utcOrNull(source.lastVisitedAt),
    deletedAt: null,
  };
};

const pendingTurnIds = (source: ThreadSource): ReadonlySet<string> =>
  new Set(source.requests.filter((request) => request.status === "pending").map((r) => r.turnId));

/** One run per Mend turn, in conversation order. */
export const runsOf = (source: ThreadSource): ReadonlyArray<OrchestrationV2Run> => {
  const pending = pendingTurnIds(source);
  const modelSelection = modelSelectionOf(source);
  const providerThreadId = providerThreadIdOf(source.session);
  const turns = source.turns.toSorted(byOrdinal).map(
    (turn): OrchestrationV2Run => ({
      id: runIdOf(source, turn),
      ...(source.sourcePlanRefs?.get(runIdOf(source, turn)) === undefined
        ? {}
        : { sourcePlanRef: source.sourcePlanRefs.get(runIdOf(source, turn)) }),
      threadId: threadIdOf(source),
      ordinal: turn.ordinal + 1,
      providerInstanceId: modelSelection.instanceId,
      modelSelection: runSelectionOf(source, turn.selection),
      providerThreadId,
      userMessageId: userMessageIdOf(source, turn),
      rootNodeId: turnNodeIdOf(turn.id),
      activeAttemptId: turnAttemptIdOf(turn.id),
      status: runStatusOf(
        turn,
        pending.has(turn.id),
        source.runIds.has(turn.id),
        source.turns.some((other) => other.status === "running"),
      ),
      requestedAt: utc(turn.createdAt),
      startedAt: turn.startedAt === null ? null : utc(turn.startedAt),
      completedAt: turn.endedAt === null ? null : utc(turn.endedAt),
      checkpointId: (() => {
        const checkpoint = source.turnCheckpoints.get(turn.id);
        return checkpoint === undefined ? null : checkpointIdOf(checkpoint.id);
      })(),
      contextHandoffId: null,
    }),
  );
  let queuePosition = 0;
  const queued = source.pending.map((entry, index): OrchestrationV2Run => {
    const requestedAt = utc(entry.requestedAt);
    const settled = entry.state === "failed" || entry.state === "cancelled";
    return {
      id: RunId.make(entry.runId),
      ...(source.sourcePlanRefs?.get(entry.runId) === undefined
        ? {}
        : { sourcePlanRef: source.sourcePlanRefs.get(entry.runId) }),
      threadId: threadIdOf(source),
      ordinal: Math.max(0, ...turns.map((turn) => turn.ordinal + 1)) + index + 1,
      providerInstanceId: modelSelection.instanceId,
      modelSelection: runSelectionOf(source, entry.selection),
      providerThreadId,
      userMessageId: MessageId.make(entry.messageId),
      rootNodeId: null,
      activeAttemptId: null,
      status: pendingStatusOf(entry),
      ...(entry.state === "queued"
        ? { queuePosition: ++queuePosition, queueHeld: source.queueHeld }
        : {}),
      ...(entry.workspacePreparation === null
        ? {}
        : { workspacePreparation: entry.workspacePreparation }),
      requestedAt,
      startedAt: null,
      completedAt: settled ? requestedAt : null,
      checkpointId: null,
      contextHandoffId: null,
    };
  });
  return [...turns, ...queued];
};

const pendingStatusOf = (entry: PendingRun): OrchestrationV2RunStatus => {
  switch (entry.state) {
    case "queued":
      return "queued";
    case "starting":
      return "starting";
    case "preparing":
      return "preparing";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
  }
};

export const byOrdinal = (left: MendTurn, right: MendTurn): number => left.ordinal - right.ordinal;

/** Mend's request kinds are t3code's: approvals of a command, a file change or a tool, or a question. */
export const requestKindOf = (kind: string): OrchestrationV2RuntimeRequest["kind"] => {
  switch (kind) {
    case "command-approval":
      return "command";
    case "file-change-approval":
      return "file-change";
    case "user-input":
      return "user_input";
    default:
      return "permission";
  }
};

const requestStatusOf = (status: string): OrchestrationV2RuntimeRequest["status"] =>
  status === "pending" ? "pending" : status === "resolved" ? "resolved" : "cancelled";

/** Mend's approval decisions in t3code's words. */
const decisionOf = (decision: string | null): OrchestrationV2RuntimeRequest["decision"] => {
  switch (decision) {
    case "accept":
      return "accept";
    case "accept-for-session":
      return "acceptForSession";
    case "decline":
      return "decline";
    case "cancel":
      return "cancel";
    default:
      return undefined;
  }
};

/** The execution node a request hangs from; requests have no turn tree in Mend. */
export const requestNodeIdOf = (request: MendRequest): NodeId => turnNodeIdOf(request.turnId);

export const runtimeRequestsOf = (
  source: ThreadSource,
): ReadonlyArray<OrchestrationV2RuntimeRequest> =>
  source.requests.map((request) => {
    const decision = decisionOf(request.decision);
    return {
      id: RuntimeRequestId.make(request.id),
      nodeId: requestNodeIdOf(request),
      providerTurnId: providerTurnIdOf(source.turns.find((turn) => turn.id === request.turnId)),
      nativeRequestRef: null,
      kind: requestKindOf(request.kind),
      status: requestStatusOf(request.status),
      // Answered through Mend while the agent that asked is live.
      responseCapability: { type: "live", providerSessionId: providerSessionIdOf(source.session) },
      createdAt: utc(request.createdAt),
      resolvedAt: request.decidedAt === null ? null : utc(request.decidedAt),
      ...(decision === undefined ? {} : { decision }),
      ...(request.answers === null ? {} : { answers: request.answers }),
    };
  });

const pendingRequestSummaryOf = (
  source: ThreadSource,
): OrchestrationV2PendingRuntimeRequestSummary | null => {
  const pending = source.requests
    .filter((request) => request.status === "pending")
    .toSorted((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))[0];
  return pending === undefined
    ? null
    : {
        id: RuntimeRequestId.make(pending.id),
        kind: requestKindOf(pending.kind),
        createdAt: utc(pending.createdAt),
      };
};

/** Mend's kinds of background work in t3code's (`ConversationWaitWork` in @mend/domain). */
const backgroundKindOf = (kind: string): OrchestrationV2PendingBackgroundTask["kind"] => {
  switch (kind) {
    case "sub-agent":
      return "subagent";
    case "terminal":
      return "command";
    case "monitor":
      return "monitor";
    default:
      return "background_task";
  }
};

/**
 * What a waiting turn waits for (docs/adr/0016, decision 6), as t3code's "Waiting" roster: the
 * previous sender's own background work, each named as the harness named it. Empty when nothing
 * waits.
 */
export const waitingTasksOf = (
  notices: ThreadNotices,
): ReadonlyArray<OrchestrationV2PendingBackgroundTask> =>
  (notices.waiting?.work ?? []).map((work, index) => {
    const description = work.description?.trim() ?? "";
    const taskId = work.id.trim();
    return {
      taskId: taskId.length > 0 ? taskId : `${work.kind}:${index}`,
      kind: backgroundKindOf(work.kind),
      ...(description.length === 0 ? {} : { description }),
    };
  });

/**
 * The shell row: the thread and the state of its latest run, as t3code's own server derives it
 * (`latestRun.status ?? "idle"`, the newest active run, the newest pending request). Message
 * bodies stay out of the shell, as they do in t3code's.
 */
export const threadShellOf = (
  source: ThreadSource,
  counts: { readonly itemCount: number; readonly visibleItemCount: number },
): OrchestrationV2ThreadShell => {
  const thread = appThreadOf(source);
  const runs = runsOf(source);
  // A held queued message is never the latest run, as in t3code's `latestUnheldRun`: its client
  // reads a `queued` row as still connecting, and keeps the person's last send "Submitting".
  const latestRun = runs.findLast(
    (run) => run.status !== "rolled_back" && !(run.status === "queued" && run.queueHeld === true),
  );
  const activeRun = runs.findLast((run) => isActiveRunStatus(run.status));
  const imported = source.importedHistory;
  // A message still in the gateway's queue is the person's latest too: t3code's own server has it
  // as a message the moment it is dispatched, and a launched thread's client waits for it.
  const latestUserMessage = latestOf([
    imported?.createdAt,
    source.turns
      .toSorted(byOrdinal)
      .findLast((t) => t.origin !== "harness" && t.withdrawnHistoryRevision == null)?.createdAt,
    ...source.turns.flatMap((turn) => (turn.steers ?? []).map((steer) => steer.createdAt)),
    ...source.steers
      .filter((steer) => steer.outcome.kind !== "returned")
      .map((steer) => steer.requestedAt),
    ...source.pending
      .filter((entry) => entry.state !== "cancelled")
      .map((entry) => entry.requestedAt),
  ]);
  return {
    createdBy: thread.createdBy,
    creationSource: thread.creationSource,
    id: thread.id,
    projectId: thread.projectId,
    title: thread.title,
    providerInstanceId: thread.providerInstanceId,
    modelSelection: thread.modelSelection,
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    branch: thread.branch,
    worktreePath: thread.worktreePath,
    lineage: thread.lineage,
    forkedFrom: thread.forkedFrom,
    activeProviderThreadId: thread.activeProviderThreadId,
    latestRunId: latestRun?.id ?? (imported === undefined ? null : RunId.make(imported.id)),
    latestRunRequestedAt: latestRun?.requestedAt ?? utcOrNull(imported?.createdAt ?? null),
    latestRunStartedAt: latestRun?.startedAt ?? utcOrNull(imported?.startedAt ?? null),
    latestRunCompletedAt: latestRun?.completedAt ?? utcOrNull(imported?.endedAt ?? null),
    activeRunId: activeRun?.id ?? null,
    activityRunStartedAt:
      activeRun === undefined ? null : (activeRun.startedAt ?? activeRun.requestedAt),
    activityRunStatus:
      activeRun !== undefined &&
      (activeRun.status === "preparing" ||
        activeRun.status === "starting" ||
        activeRun.status === "running" ||
        activeRun.status === "waiting")
        ? activeRun.status
        : null,
    status: latestRun?.status ?? (imported === undefined ? "idle" : "completed"),
    lastError: source.turns.toSorted(byOrdinal).at(-1)?.error ?? null,
    pendingRuntimeRequest: pendingRequestSummaryOf(source),
    latestVisibleMessage: null,
    latestUserMessageAt: latestUserMessage === null ? null : utc(latestUserMessage),
    hasActionableProposedPlan: proposedPlansOf(source, source.planItems ?? []).some(
      (plan) => plan.status === "active",
    ),
    pendingBackgroundTasks: waitingTasksOf(source.notices),
    pullRequests: thread.pullRequests ?? [],
    providerInstanceHistory: [thread.providerInstanceId],
    itemCount: imported === undefined ? counts.itemCount : imported.ordinal + 1,
    visibleItemCount: imported === undefined ? counts.visibleItemCount : imported.ordinal + 1,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    archivedAt: thread.archivedAt,
    settledOverride: thread.settledOverride,
    settledAt: thread.settledAt,
    unsettledAt: thread.unsettledAt ?? null,
    snoozedUntil: thread.snoozedUntil ?? null,
    snoozedAt: thread.snoozedAt ?? null,
    pinnedAt: thread.pinnedAt ?? null,
    pinOrderKey: thread.pinOrderKey ?? null,
    activeOrderKey: thread.activeOrderKey ?? null,
    autoSettleDisabledAt: thread.autoSettleDisabledAt ?? null,
    // Present, so t3code takes the gateway's read state as the person's on every device.
    lastVisitedAt: thread.lastVisitedAt,
    deletedAt: null,
  };
};

/**
 * The thread as t3code's settlement sweep reads it (`ProjectionSettlementCandidate`): the shell
 * row, and when the person last ended a snooze by hand.
 */
export const settlementCandidateOf = (source: ThreadSource) => ({
  ...threadShellOf(source, { itemCount: 0, visibleItemCount: 0 }),
  lastSnoozeWakeAt: utcOrNull(source.lifecycle.lastSnoozeWakeAt),
  latestUserAuthoredMessageAt: utcOrNull(
    latestOf(
      source.turns
        .filter((turn) => turn.origin !== "harness" && turn.author !== null)
        .map((turn) => turn.createdAt),
    ),
  ),
});

export type SettlementCandidate = ReturnType<typeof settlementCandidateOf>;
