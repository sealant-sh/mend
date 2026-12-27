import {
  AgentRequestId,
  AgentTurnId,
  ChangeId,
  CheckpointId,
  ProjectId,
  ProjectRepositoryId,
  ServiceId,
  SessionId,
  SessionProcessId,
  Timestamp,
} from "@mend/domain";
import {
  ComputeNodeRuntime,
  ComputePlacementTarget,
  HistoryAdmissionRefusedError,
  LaunchLogEntry,
  PullRequestState,
  WorktreePullRequest,
  WorktreeGitRefused,
} from "@mend/domain/workbench";
import {
  RollbackRequest,
  RollbackOperation,
  RollbackRefusedError,
  HistoryOperationId,
  HistoryPosition,
  ForkPoint,
  ForkOperation,
  MergeBackTransfer,
  SessionHistoryRefusedError,
  SessionHistoryView,
  TurnSelection,
} from "@mend/domain/workbench";
import {
  MessageInput,
  SessionMessageResult,
  AgentApprovalDecision,
  AgentInputAnswers,
  AgentItem,
  AgentRequest,
  AgentTurn,
  AgentTurnSteer,
  ConversationTurn,
  Checkpoint,
  CheckpointRestore,
  ConversationWait,
  ConversationWaitWork,
  FollowUp,
  LaunchMovedOnReason,
  PageRef,
  ReviewSlice,
  ServiceBrowserScheme,
  ServiceDeclarations,
  ServiceStartProgress,
  ServiceRecipe,
  ServiceView,
  Session,
  SessionMode,
  AgentActivity,
  SessionAsk,
  SessionControlEvent,
  SessionProcess,
  SessionProcessKind,
  SessionStatus,
  SetupStepFailure,
  WorkspaceRetirement,
} from "@mend/domain/workbench";
import { Change as SessionChange } from "@mend/domain/workbench";
import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

import { NotFound } from "./accounts.ts";
import { AuthMiddleware, BudgetExceeded, ProcessLogPage, EmbedAllowed } from "./common.ts";
import {
  AgentRequestResolved,
  HandoffRequest,
  HandoffUnsupported,
  PastedImage,
  PastedImageRejected,
  PastedImageUpload,
} from "./project-environment.ts";
import {
  CheckpointRequest,
  DeliverFollowUpRequest,
  LaunchRequest,
  NewWorkbenchSession,
  ProtocolSessionNotLive,
  SessionDetail,
  SessionServicesStopped,
  SubmitAgentTurnRequest,
} from "./project-environment.ts";
import {
  ObservationStamp,
  PathsOutsideGit,
  RemovalInProgress,
  RemovalReport,
  SessionActive,
  SessionAnnotation,
  SessionNotLive,
  StoreFailure,
} from "./workbench-views.ts";

/**
 * A client's own id for one Service start (a UUID). The attempt the start begins carries it, keyed
 * by its Service, as its launch correlation (`serviceStartCorrelation(serviceId, startId)`), so the
 * client finds that attempt even when an edge cut the start's answer. An id used before by the same
 * Service is refused; another Service's ids are not seen. A server older than the field ignores it.
 */
export const ServiceStartId = Schema.String.check(Schema.isUUID());

/**
 * A recipe start still waiting on a dependency when its request's hold ran out (ADR 0017,
 * delivery 9). Mend goes on with it; `GET /sessions/:id/services/starts/:startId` says where it
 * stands. 504, so a client older than that route reads it as a start that may still be working.
 */
export class ServiceStartUnderWay extends Schema.TaggedError<ServiceStartUnderWay>()(
  "ServiceStartUnderWay",
  { message: Schema.String },
  { httpApiStatus: 504 },
) {}

/**
 * A recipe start whose `[setup]` step did not finish, so nothing was started: `setup` holds the
 * step, how it ended and the end of its output, and `message` says it in words. 422, as the
 * `StoreFailure` it was before, so a client older than this tag reads the same words.
 */
export class ServiceSetupFailed extends Schema.TaggedError<ServiceSetupFailed>()(
  "ServiceSetupFailed",
  { message: Schema.String, setup: SetupStepFailure },
  { httpApiStatus: 422 },
) {}

export const RespondAgentRequest = Schema.Union([
  Schema.Struct({ decision: AgentApprovalDecision }),
  Schema.Struct({ answers: AgentInputAnswers }),
]);
export type RespondAgentRequest = typeof RespondAgentRequest.Type;

/** One conversation event of the canonical session record (chat surfaces render these). */
export class TranscriptEvent extends Schema.Class<TranscriptEvent>("TranscriptEvent")({
  kind: Schema.String,
  text: Schema.NullOr(Schema.String),
  name: Schema.NullOr(Schema.String),
  command: Schema.NullOr(Schema.String),
  output: Schema.NullOr(Schema.String),
  page: Schema.optionalKey(PageRef),
}) {}

export class SessionTranscript extends Schema.Class<SessionTranscript>("SessionTranscript")({
  sourceHarness: Schema.String,
  events: Schema.Array(TranscriptEvent),
}) {}

/** Rename one live supporting shell. */
export class RenameShellRequest extends Schema.Class<RenameShellRequest>("RenameShellRequest")({
  label: Schema.String,
}) {}

/**
 * Rejoin a settled session. `harness` null keeps the current harness; `fresh` explicitly stops
 * retained supporting processes before provisioning another workspace.
 */
export class ResumeRequest extends Schema.Class<ResumeRequest>("ResumeRequest")({
  harness: Schema.NullOr(Schema.String),
  fresh: Schema.optionalKey(Schema.Boolean),
}) {}

/**
 * A start's `harnessLayout` refused (docs/adr/0016, decision 14): it is the instance operator's,
 * and only for a start that creates its worktree.
 */
export class HarnessLayoutRefused extends Schema.TaggedError<HarnessLayoutRefused>()(
  "HarnessLayoutRefused",
  {
    /** Why, in words a client can show as they are. */
    message: Schema.String,
  },
  { httpApiStatus: 403 },
) {}

/**
 * Request body for `POST /sessions/:id/move` (ADR 0030 §5.B, SLNT-1588): drain the session's
 * current workspace with a final sealed capture and resume it on `targetPlacement`.
 */
export class MoveSessionRequest extends Schema.Class<MoveSessionRequest>("MoveSessionRequest")({
  targetPlacement: ComputePlacementTarget,
  /** Interrupt an active turn instead of refusing while a turn is running. */
  force: Schema.optionalKey(Schema.Boolean),
}) {}

/** Observed placement summary before or after a planned session move. */
export const MoveSessionPlacementView = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("server") }),
  Schema.Struct({
    kind: Schema.Literal("node"),
    nodeId: Schema.String,
    nodeName: Schema.NullOr(Schema.String),
    runtime: Schema.NullOr(ComputeNodeRuntime),
  }),
]);
export type MoveSessionPlacementView = typeof MoveSessionPlacementView.Type;

export const SessionMoveOutcome = Schema.Literals(["moved", "already-there", "stopped-saved"]);
export type SessionMoveOutcome = typeof SessionMoveOutcome.Type;

export const SessionMoveRefusalReason = Schema.Literals([
  "not-owner",
  "capture-disabled",
  "not-running",
  "turn-in-progress",
  "already-moving",
  "target-unavailable",
  "shared-worktree-personal-node",
  "sibling-sessions-active",
  "drain-failed",
]);
export type SessionMoveRefusalReason = typeof SessionMoveRefusalReason.Type;

/** Response for `POST /sessions/:id/move`. */
export class MoveSessionResponse extends Schema.Class<MoveSessionResponse>("MoveSessionResponse")({
  session: Session,
  outcome: SessionMoveOutcome,
  fromPlacement: MoveSessionPlacementView,
  toPlacement: MoveSessionPlacementView,
  savedCaptureN: Schema.NullOr(Schema.Int),
  epoch: Schema.NullOr(Schema.Int),
  message: Schema.String,
}) {}

/** A planned session move refused (409), naming why nothing was lost. */
export class SessionMoveRefused extends Schema.TaggedError<SessionMoveRefused>()(
  "SessionMoveRefused",
  {
    sessionId: SessionId,
    reason: SessionMoveRefusalReason,
    message: Schema.String,
  },
  { httpApiStatus: 409 },
) {}

/** Explicit owner confirmation for unplanned offline PC takeover (ADR 0030 §5.C, SLNT-1589). */
export class TakeoverSessionRequest extends Schema.Class<TakeoverSessionRequest>(
  "TakeoverSessionRequest",
)({
  confirmUnsavedLoss: Schema.Boolean,
}) {}

export const SessionTakeoverOutcome = Schema.Literals(["taken-over", "stopped-saved"]);
export type SessionTakeoverOutcome = typeof SessionTakeoverOutcome.Type;

export const SessionTakeoverRefusalReason = Schema.Literals([
  "not-owner",
  "capture-disabled",
  "not-on-node",
  "not-running",
  "node-online",
  "node-status-unavailable",
  "confirmation-required",
  "already-moving",
  "sibling-sessions-active",
  "lease-conflict",
]);
export type SessionTakeoverRefusalReason = typeof SessionTakeoverRefusalReason.Type;

/** Response for `POST /sessions/:id/takeover`. */
export class TakeoverSessionResponse extends Schema.Class<TakeoverSessionResponse>(
  "TakeoverSessionResponse",
)({
  session: Session,
  outcome: SessionTakeoverOutcome,
  fencedNodeId: Schema.String,
  fencedNodeName: Schema.NullOr(Schema.String),
  fencedEpoch: Schema.Int,
  newEpoch: Schema.NullOr(Schema.Int),
  baseCaptureN: Schema.NullOr(Schema.Int),
  preservationRecordId: Schema.String,
  message: Schema.String,
}) {}

/** An offline PC takeover refused (409), naming why or what capture window requires confirmation. */
export class SessionTakeoverRefused extends Schema.TaggedError<SessionTakeoverRefused>()(
  "SessionTakeoverRefused",
  {
    sessionId: SessionId,
    reason: SessionTakeoverRefusalReason,
    message: Schema.String,
    lastSavedCaptureN: Schema.optionalKey(Schema.NullOr(Schema.Int)),
    lastSavedAt: Schema.optionalKey(Schema.NullOr(Timestamp)),
  },
  { httpApiStatus: 409 },
) {}

export const FencedPreservationStatus = Schema.Literals([
  "pending_fence",
  "cleaned",
  "preserved",
  "exported",
  "discarded",
]);
export type FencedPreservationStatus = typeof FencedPreservationStatus.Type;

export class FencedPreservationView extends Schema.Class<FencedPreservationView>(
  "FencedPreservationView",
)({
  id: Schema.String,
  sessionId: SessionId,
  nodeId: Schema.String,
  nodeName: Schema.NullOr(Schema.String),
  fencedEpoch: Schema.Int,
  baseCaptureN: Schema.NullOr(Schema.Int),
  status: FencedPreservationStatus,
  preservationId: Schema.NullOr(Schema.String),
  changedFileCount: Schema.NullOr(Schema.Int),
  changedFiles: Schema.NullOr(Schema.Array(Schema.String)),
  byteSize: Schema.NullOr(Schema.Int),
  summary: Schema.NullOr(Schema.String),
  exportedBranch: Schema.NullOr(Schema.String),
  createdAt: Timestamp,
  resolvedAt: Schema.NullOr(Timestamp),
}) {}

export class ListFencedPreservationsResponse extends Schema.Class<ListFencedPreservationsResponse>(
  "ListFencedPreservationsResponse",
)({
  preservations: Schema.Array(FencedPreservationView),
  /** Live chain head capture number and registration timestamp for this session's worktree. */
  lastSavedCaptureN: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  lastSavedAt: Schema.optionalKey(Schema.NullOr(Timestamp)),
}) {}

export class ExportFencedPreservationRequest extends Schema.Class<ExportFencedPreservationRequest>(
  "ExportFencedPreservationRequest",
)({
  branchName: Schema.optionalKey(Schema.String),
}) {}

export class ExportFencedPreservationResponse extends Schema.Class<ExportFencedPreservationResponse>(
  "ExportFencedPreservationResponse",
)({
  preservation: FencedPreservationView,
  branchName: Schema.String,
  commitSha: Schema.String,
  pushed: Schema.Boolean,
  message: Schema.String,
}) {}

export class DiscardFencedPreservationResponse extends Schema.Class<DiscardFencedPreservationResponse>(
  "DiscardFencedPreservationResponse",
)({
  preservation: FencedPreservationView,
  nodeCleaned: Schema.Boolean,
  message: Schema.String,
}) {}

export const FencedPreservationRefusalReason = Schema.Literals([
  "not-owner",
  "not-preserved",
  "node-offline",
  "snapshot-missing",
  "payload-too-large",
  "export-failed",
  "invalid-branch",
]);
export type FencedPreservationRefusalReason = typeof FencedPreservationRefusalReason.Type;

export class FencedPreservationRefused extends Schema.TaggedError<FencedPreservationRefused>()(
  "FencedPreservationRefused",
  {
    sessionId: SessionId,
    reason: FencedPreservationRefusalReason,
    message: Schema.String,
  },
  { httpApiStatus: 409 },
) {}

export class SendSessionMessageRequest extends Schema.Class<SendSessionMessageRequest>(
  "SendSessionMessageRequest",
)({
  historyPosition: Schema.optionalKey(HistoryPosition),
  selection: Schema.optionalKey(TurnSelection),
  input: MessageInput,
  clientMessageId: Schema.optionalKey(Schema.String.check(Schema.isUUID())),
  queue: Schema.optionalKey(Schema.Literal(true)),
  /**
   * A session with no live conversation is resumed on its own harness first, and the words go as
   * its next turn, in this one request. Without it such a session refuses the message
   * (`ProtocolSessionNotLive`). A keyed retry replays the message and resumes nothing.
   */
  resume: Schema.optionalKey(Schema.Literal(true)),
}) {}

export class InvalidSessionMessage extends Schema.TaggedError<InvalidSessionMessage>()(
  "InvalidSessionMessage",
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

export class MessageKeyConflict extends Schema.TaggedError<MessageKeyConflict>()(
  "MessageKeyConflict",
  {
    message: Schema.String,
  },
  { httpApiStatus: 409 },
) {}

export class MessageTargetAmbiguous extends Schema.TaggedError<MessageTargetAmbiguous>()(
  "MessageTargetAmbiguous",
  {
    sessionId: SessionId,
    message: Schema.String,
  },
  { httpApiStatus: 409 },
) {}

export class SteerTurnRequest extends Schema.Class<SteerTurnRequest>("SteerTurnRequest")({
  historyPosition: Schema.optionalKey(HistoryPosition),
  selection: Schema.optionalKey(TurnSelection),
  input: Schema.String.check(Schema.isPattern(/\S/)),
  clientSteerId: Schema.optionalKey(Schema.String.check(Schema.isUUID())),
}) {}

export class TurnSteerForbidden extends Schema.TaggedError<TurnSteerForbidden>()(
  "TurnSteerForbidden",
  {
    turnId: AgentTurnId,
    reason: Schema.Literals(["not-sender", "no-sender"]),
    message: Schema.String,
  },
  { httpApiStatus: 403 },
) {}

/** A steer key reused for another turn or other words: the first steer keeps it. */
export class TurnSteerKeyConflict extends Schema.TaggedError<TurnSteerKeyConflict>()(
  "TurnSteerKeyConflict",
  { clientSteerId: Schema.String, message: Schema.String },
  { httpApiStatus: 409 },
) {}

export class InvalidTurnSteer extends Schema.TaggedError<InvalidTurnSteer>()(
  "InvalidTurnSteer",
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

export class SessionNotSteerable extends Schema.TaggedError<SessionNotSteerable>()(
  "SessionNotSteerable",
  {
    sessionId: SessionId,
    /** Why, in words a client can show as they are. */
    message: Schema.String,
    /**
     * Set when the sender's own login refused a message they sent to someone else's session
     * (docs/adr/0016, decision 6): the provider, and `missing` (none connected), `invalid` (it
     * expired or was revoked: connect it again) or `unchosen` (several, none chosen). The message
     * stays theirs to send again once it is connected. Absent from older servers.
     */
    login: Schema.optionalKey(
      Schema.Struct({
        provider: Schema.Literals(["claude", "codex", "antigravity"]),
        state: Schema.Literals(["missing", "invalid", "unchosen"]),
      }),
    ),
  },
  { httpApiStatus: 403 },
) {}

/**
 * "Discard unsaved and stop" asked of a session with no drain under way (docs/adr/0002, "Stop
 * drains, then terminates"): nothing unsaved is holding a workspace up. A plain stop is the verb.
 */
export class NothingUnsaved extends Schema.TaggedError<NothingUnsaved>()(
  "NothingUnsaved",
  { sessionId: SessionId, message: Schema.String },
  { httpApiStatus: 409 },
) {}

/** Another session running in the workspace, which keeps it up past a Stop session. */
export class StopSessionRunning extends Schema.Class<StopSessionRunning>("StopSessionRunning")({
  sessionId: SessionId,
  /** What the session is called wherever it is listed: the inbox row's title. */
  title: Schema.String,
  harness: Session.fields.harness,
  status: Session.fields.status,
  ownerUserId: Session.fields.ownerUserId,
  /** The owner's name; null for a session with no owner, or an account since removed. */
  ownerName: Schema.NullOr(Schema.String),
}) {}

/** A live Service in the workspace: it stops when the workspace stops, and only then. */
export class StopSessionService extends Schema.Class<StopSessionService>("StopSessionService")({
  serviceId: ServiceId,
  /** The session that declared it. */
  sessionId: SessionId,
  name: Schema.String,
  /** The port it answers on inside the workspace. */
  port: Schema.Int,
}) {}

/**
 * What Stop session would do now (docs/adr/0026, decision 7): the read the Stop dialog is built
 * from. The stop decides again when it runs, after the session's own agent has ended.
 *
 * - `workspace: "stops"`: no other session in the workspace is running, so the workspace and its
 *   Services stop too, once the session's work is saved.
 * - `workspace: "keeps-running"`: `runningSessions` are running there, so only this session stops;
 *   the workspace, its Services and its change stay, and the inactivity rules stop it later.
 * - `workspace: "none"`: nothing in the session's workspace is live; only the session stops.
 *
 * Another session is **running** when it has a live agent in the workspace (a turn running, a
 * conversation between turns, an agent waiting on a person's answer, a terminal agent, a shell
 * session's or `mend run`'s own command) or its start is under way. A session whose agent has
 * ended, with only a shell, a Service or a screen left, is not: those stop with the workspace.
 */
export class SessionStopPreview extends Schema.Class<SessionStopPreview>("SessionStopPreview")({
  sessionId: SessionId,
  workspace: Schema.Literals(["stops", "keeps-running", "none"]),
  /** Oldest first; empty unless `keeps-running`. */
  runningSessions: Schema.Array(StopSessionRunning),
  /** The workspace's live Services, every session's. Empty for `none`. */
  services: Schema.Array(StopSessionService),
  observedAt: Timestamp,
}) {}

/** The owner's confirmation, in the request itself: what is not saved is gone once this lands. */
export class DiscardUnsavedRequest extends Schema.Class<DiscardUnsavedRequest>(
  "DiscardUnsavedRequest",
)({
  confirm: Schema.Literal("discard unsaved"),
}) {}

/**
 * The switch for everyone (docs/adr/0003): `enabled: true` lets everyone who can see the project
 * steer; `enabled: false` leaves only the owner steering, which also ends every grant to one
 * person (docs/adr/0026, decision 7).
 */
export class SharedControlRequest extends Schema.Class<SharedControlRequest>(
  "SharedControlRequest",
)({
  enabled: Schema.Boolean,
}) {}

/**
 * One person in a session's shared control (docs/adr/0026, decision 7): asking for it, or
 * holding it because the owner granted their ask.
 */
export class SharedControlPerson extends Schema.Class<SharedControlPerson>("SharedControlPerson")({
  userId: Schema.String,
  state: Schema.Literals(["asked", "granted"]),
  askedAt: Timestamp,
  /** When the owner granted it; null while it is only asked. */
  grantedAt: Schema.NullOr(Timestamp),
  grantedByUserId: Schema.NullOr(Schema.String),
}) {}

/** What the viewer may do with a session's shared control now. */
export const SharedControlActs = Schema.Struct({
  /** Ask the owner for it: anyone who sees the session, cannot steer it and has not asked. */
  ask: Schema.Boolean,
  /** Withdraw their own open ask. */
  withdraw: Schema.Boolean,
  /** Grant or decline an open ask, and turn the switch for everyone on: the owner's alone. */
  decide: Schema.Boolean,
  /** Take a grant back, or turn the switch for everyone off: the owner or an organization owner. */
  takeBack: Schema.Boolean,
});
export type SharedControlActs = typeof SharedControlActs.Type;

/**
 * Who steers a session besides its owner, and who asks to (docs/adr/0026, decision 7).
 * `everyoneSince` is the switch for everyone that older clients know as on and off; `granted` are
 * the people the owner granted it to one by one. Both may be set: a person steers while either
 * covers them.
 */
export class SessionSharedControl extends Schema.Class<SessionSharedControl>(
  "SessionSharedControl",
)({
  sessionId: SessionId,
  ownerUserId: Schema.NullOr(Schema.String),
  /** Shared with everyone who can see the project since then; null while it is not. */
  everyoneSince: Schema.NullOr(Timestamp),
  /** People holding shared control one by one, oldest ask first. Everyone who sees it reads them. */
  granted: Schema.Array(SharedControlPerson),
  /**
   * Open asks, oldest first: every one for the session's owner, only the viewer's own for anyone
   * else. Settling the session ends them.
   */
  asked: Schema.Array(SharedControlPerson),
  /** Whether the viewer steers the session now. */
  steer: Schema.Boolean,
  acts: SharedControlActs,
  /**
   * A steered turn runs on its sender's own login (the worktree runs each person as themselves);
   * false, it spends the owner's logins (docs/adr/0013, docs/adr/0016). Words on both sides say so.
   */
  turnsOnSendersLogin: Schema.Boolean,
}) {}

/**
 * A step of shared control for one person did not happen, as the session stood when it ran
 * (docs/adr/0026, decision 7). `reason`: `ended` (the session has settled), `owner` (the asker owns
 * it, or nobody does), `steers` (the asker steers it already), `not-asked` (no open ask: withdrawn,
 * declined or granted meanwhile), `not-granted` (no grant: taken back already), `opencode`
 * (opencode sessions are one person's).
 */
export class SharedControlRefused extends Schema.TaggedError<SharedControlRefused>()(
  "SharedControlRefused",
  {
    sessionId: SessionId,
    reason: Schema.Literals(["ended", "owner", "steers", "not-asked", "not-granted", "opencode"]),
    /** Why, in words a client can show as they are. */
    message: Schema.String,
  },
  { httpApiStatus: 409 },
) {}

/**
 * End one piece of the previous sender's background work from the waiting line
 * (docs/adr/0016, decision 6): its `kind` and the harness's own `id`, as the line lists it.
 */
export class EndBackgroundWorkRequest extends Schema.Class<EndBackgroundWorkRequest>(
  "EndBackgroundWorkRequest",
)({
  kind: ConversationWaitWork.fields.kind,
  id: Schema.String,
}) {}

/**
 * "Replace this workspace now" refused (docs/adr/0016, decision 14): not the change's owner, no
 * replacement waiting, or an agent's turn in flight, which is never stopped.
 */
export class WorkspaceReplaceRefused extends Schema.TaggedError<WorkspaceReplaceRefused>()(
  "WorkspaceReplaceRefused",
  {
    sessionId: SessionId,
    /** Why, in words a client can show as they are. */
    message: Schema.String,
  },
  { httpApiStatus: 409 },
) {}

/**
 * "Replace this workspace now": the `fingerprint` of the retirement the owner was shown. Mend ends
 * nothing that was not listed there: when more would stop now, the replacement is refused.
 */
export class ReplaceWorkspaceRequest extends Schema.Class<ReplaceWorkspaceRequest>(
  "ReplaceWorkspaceRequest",
)({
  seen: Schema.String,
}) {}

/**
 * A launch named the attempt its client saw (`LaunchRequest.expected`) and the session moved on
 * from it: another launch is under way or ran, or the session settled again (SLNT-167). Nothing
 * was launched; `status` and `settledAt` are what the session reads now.
 */
export class SessionMovedOn extends Schema.TaggedError<SessionMovedOn>()(
  "SessionMovedOn",
  {
    sessionId: SessionId,
    status: SessionStatus,
    settledAt: Schema.NullOr(Timestamp),
    /** Why it moved on; a server before this field named none. */
    reason: Schema.optional(LaunchMovedOnReason),
    /** Why, in words a client can show as they are. */
    message: Schema.String,
  },
  { httpApiStatus: 409 },
) {}

/**
 * A launch over a live or starting agent, without `restart` (SLNT-167). Nothing was restarted;
 * attach to the agent, or launch with `restart` to replace it.
 */
export class SessionAgentLive extends Schema.TaggedError<SessionAgentLive>()(
  "SessionAgentLive",
  {
    sessionId: SessionId,
    status: SessionStatus,
    settledAt: Schema.NullOr(Timestamp),
    /** Why, in words a client can show as they are. */
    message: Schema.String,
  },
  { httpApiStatus: 409 },
) {}

/**
 * Where one person keeps a session in their inbox, when they moved it: snoozed until a time,
 * settled, or kept in the inbox (`inbox`) though its status would settle it. A session with no
 * mark sits where its status puts it. Marks are per person: settling a session hides it from your
 * inbox, never from anyone else's.
 */
export const SessionInboxMarkState = Schema.Literals(["inbox", "snoozed", "settled"]);
export type SessionInboxMarkState = typeof SessionInboxMarkState.Type;

export class SessionInboxMark extends Schema.Class<SessionInboxMark>("SessionInboxMark")({
  sessionId: SessionId,
  state: SessionInboxMarkState,
  /** When a snooze ends; set exactly when `state` is `snoozed`. */
  snoozedUntil: Schema.NullOr(Timestamp),
  markedAt: Timestamp,
}) {}

/** The session facts an inbox row shows, filters and acts on: fifteen of the session's fields. */
export const SessionInboxSession = Schema.Struct({
  id: Session.fields.id,
  projectId: Session.fields.projectId,
  worktreeId: Session.fields.worktreeId,
  harness: Session.fields.harness,
  label: Session.fields.label,
  branch: Session.fields.branch,
  status: Session.fields.status,
  /** How its agent runs (SLNT-1235); null before any launch; absent from older servers. */
  mode: Schema.optionalKey(Schema.NullOr(SessionMode)),
  ownerUserId: Session.fields.ownerUserId,
  sharedControlEnabledAt: Schema.NullOr(Timestamp),
  sharedControlUserIds: Session.fields.sharedControlUserIds,
  startedAt: Session.fields.startedAt,
  settledAt: Session.fields.settledAt,
  createdAt: Session.fields.createdAt,
  updatedAt: Session.fields.updatedAt,
  importedConversationWaiting: Session.fields.importedConversationWaiting,
});
export type SessionInboxSession = typeof SessionInboxSession.Type;

/** The worktree's change facts a row places and acts on (`SessionAnnotation`, trimmed). */
export const SessionInboxAnnotation = Schema.Struct({
  changeId: SessionAnnotation.fields.changeId,
  totalComments: Schema.Int,
  pendingFollowUp: Schema.Boolean,
  liveServices: Schema.Int,
  /** The kind of the session's current agent process: whether the row's menu offers Resume. */
  currentAgent: Schema.NullOr(Schema.Struct({ kind: SessionProcessKind })),
  /**
   * How many files the change has against its base, as Mend counted it at its last checkpoint;
   * null when no checkpoint was counted yet; absent from servers before the count (SLNT-1113).
   */
  fileCount: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  /**
   * The state of the change's newest pull request as `gh` last reported it, for the session's
   * glyph colour; null when the change has none; absent from older servers.
   */
  pullRequestState: Schema.optionalKey(Schema.NullOr(PullRequestState)),
  /**
   * Every pull request of the worktree, one for each repository that has one (docs/adr/0032): the
   * glyph's colour reads them together and its tab lists them. Absent from older servers.
   */
  pullRequests: Schema.optionalKey(Schema.Array(WorktreePullRequest)),
});
export type SessionInboxAnnotation = typeof SessionInboxAnnotation.Type;

/**
 * One row of a person's Sessions inbox, read from Mend's own records alone: what the row shows of
 * the session, its project's name, the title every list gives it, its worktree's change facts, and
 * why it waits when it does. Nothing here reads a worktree, a workspace or git, so one read lists
 * every session the person can see, across every project, at a few hundred bytes a row.
 */
export class SessionInboxRow extends Schema.Class<SessionInboxRow>("SessionInboxRow")({
  session: SessionInboxSession,
  projectName: Schema.String,
  /**
   * What every list and tab calls the session (`sessionTitleFrom`): its label; until it has one, the
   * first line of the first message it was sent; else "New session". Never its worktree's name.
   */
  title: Schema.String,
  /** The worktree's change facts; null for a session whose worktree has no change yet. */
  annotation: Schema.NullOr(SessionInboxAnnotation),
  /** The oldest request still open; null when nothing waits on a person. */
  ask: Schema.NullOr(SessionAsk),
  /**
   * The open asks for shared control of the reader's own session, oldest first (docs/adr/0026,
   * decision 7): each waits on them like a request does. Empty on anyone else's session; absent
   * from servers before per-person shared control.
   */
  sharedControlAsks: Schema.optionalKey(Schema.Array(SharedControlPerson)),
  /**
   * The session's worktree's name as lists show it (`worktreeTitle`): what a row names when
   * sessions share a workspace. Null when the worktree row is gone; absent from older servers, as are the two below.
   */
  worktreeName: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /**
   * Why a failed session ended, as Mend recorded it when the session settled ("launch failed:
   * …", "harness exited with code 1"); null for any other status.
   */
  failure: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /**
   * What a running session's agent is doing, from its newest conversation item; null when it isn't
   * running, is between turns, runs in terminal mode (no items), or its newest item says nothing
   * about work under way.
   */
  activity: Schema.optionalKey(Schema.NullOr(AgentActivity)),
  /**
   * Whether the agent is on a turn: true while a terminal agent or a command runs, or a
   * conversation has a turn queued or running; false between a conversation's turns (it still
   * reads `running`) and whenever the session isn't `running`. Absent from older servers, as are
   * the two below.
   */
  turnOpen: Schema.optionalKey(Schema.Boolean),
  /**
   * When something new last happened in the session: an agent process started (a launch or a
   * resume), a turn was sent, the agent asked, or someone answered it. A person's done or snooze
   * mark made before it no longer holds. Null when nothing has happened yet.
   */
  lastNewAt: Schema.optionalKey(Schema.NullOr(Timestamp)),
}) {}

const historyQuery = {
  before: Schema.optional(Schema.String),
  limit: Schema.optional(Schema.String),
};

/** A history cursor this server did not write, or no longer reads. */
export class InvalidHistoryCursor extends Schema.TaggedError<InvalidHistoryCursor>()(
  "InvalidHistoryCursor",
  { cursor: Schema.String },
  { httpApiStatus: 400 },
) {}

/** One window of the conversation's items, oldest first, and where the next older window starts. */
export class ConversationItemsPage extends Schema.Class<ConversationItemsPage>(
  "ConversationItemsPage",
)({
  items: Schema.Array(AgentItem),
  /** The cursor of the next older window; null when this one reaches the start. */
  next: Schema.NullOr(Schema.String),
  /** The session's highest item `seq`: `listItems` follows the window's updates from it. */
  feed: Schema.Int,
}) {}

/** The turns of one history window, oldest first. */
export class ConversationTurnsPage extends Schema.Class<ConversationTurnsPage>(
  "ConversationTurnsPage",
)({
  turns: Schema.Array(ConversationTurn),
  next: Schema.NullOr(Schema.String),
}) {}

/** The requests of one history window's turns, oldest first. */
export class ConversationRequestsPage extends Schema.Class<ConversationRequestsPage>(
  "ConversationRequestsPage",
)({
  requests: Schema.Array(AgentRequest),
  next: Schema.NullOr(Schema.String),
}) {}

/** Snooze until a time, settle, or keep the session in the inbox. */
export const SessionInboxMarkRequest = Schema.Union([
  Schema.TaggedStruct("Snoozed", { until: Timestamp }),
  Schema.TaggedStruct("Settled", {}),
  Schema.TaggedStruct("Inbox", {}),
]);
export type SessionInboxMarkRequest = typeof SessionInboxMarkRequest.Type;

export const sessionsGroup = HttpApiGroup.make("sessions")
  .add(
    HttpApiEndpoint.get("listActive", "/sessions", {
      query: { retained: Schema.optional(Schema.String) },
      success: Schema.Array(Session),
    }),
  )
  .add(
    // Every session the caller can see, in every project, as the inbox lists it. Database rows
    // only: settled sessions without a transcript are left out, as the project view leaves them.
    HttpApiEndpoint.get("inbox", "/session-inbox", {
      success: Schema.Array(SessionInboxRow),
    }),
  )
  .add(
    // One inbox row read again, as the list reads it, when the event stream says it moved; a
    // session the caller can no longer see, or the list leaves out, answers NotFound.
    HttpApiEndpoint.get("inboxRow", "/sessions/:id/inbox-row", {
      params: { id: SessionId },
      success: SessionInboxRow,
      error: NotFound,
    }),
  )
  .add(
    // The caller's own marks still in force: settled and kept ones, and snoozes not yet over.
    HttpApiEndpoint.get("inboxMarks", "/session-inbox-marks", {
      success: Schema.Array(SessionInboxMark),
    }),
  )
  .add(
    HttpApiEndpoint.put("setInboxMark", "/sessions/:id/inbox-mark", {
      params: { id: SessionId },
      payload: Schema.Struct({ mark: SessionInboxMarkRequest }),
      success: SessionInboxMark,
      error: [NotFound, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.post("create", "/projects/:id/sessions", {
      params: { id: ProjectId },
      payload: NewWorkbenchSession,
      success: Session,
      error: [NotFound, StoreFailure, BudgetExceeded, HarnessLayoutRefused, RemovalInProgress],
    }),
  )
  .add(
    // `resources=omit` leaves the worktree's resource lines out (their read can restore a capture
    // or exec into the workspace): a client that shows them reads `resourceStatus` beside it.
    HttpApiEndpoint.get("detail", "/sessions/:id", {
      params: { id: SessionId },
      query: { resources: Schema.optional(Schema.Literals(["omit"])) },
      success: SessionDetail,
      error: NotFound,
    }).annotate(EmbedAllowed, true),
  )
  .add(
    // The session's worktree resource lines, as the session view words them, mend.toml included.
    HttpApiEndpoint.get("resourceStatus", "/sessions/:id/resource-status", {
      params: { id: SessionId },
      success: Schema.Array(Schema.String),
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.post("wakeScreen", "/sessions/:id/screen/wake", {
      params: { id: SessionId },
      success: Schema.Void,
      error: [NotFound, SessionNotSteerable, StoreFailure, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.post("sendMessage", "/sessions/:id/messages", {
      params: { id: SessionId },
      payload: SendSessionMessageRequest,
      success: SessionMessageResult,
      error: [
        InvalidSessionMessage,
        NotFound,
        SessionNotSteerable,
        ProtocolSessionNotLive,
        HistoryAdmissionRefusedError,
        MessageKeyConflict,
        MessageTargetAmbiguous,
        RemovalInProgress,
        // A resume the message asked for that did not happen, in its own words.
        StoreFailure,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.post("submitTurn", "/sessions/:id/turns", {
      params: { id: SessionId },
      payload: SubmitAgentTurnRequest,
      success: AgentTurn,
      error: [
        NotFound,
        SessionNotSteerable,
        ProtocolSessionNotLive,
        HistoryAdmissionRefusedError,
        RemovalInProgress,
      ],
    }),
  )
  .add(
    // An image for the terminal: stored where the session's harness reads it, pasted as a path.
    HttpApiEndpoint.post("pasteImage", "/sessions/:id/images", {
      params: { id: SessionId },
      payload: PastedImageUpload,
      success: PastedImage,
      // SessionNotLive: capture mode places the image in the live workspace, and there is none.
      error: [
        NotFound,
        SessionNotSteerable,
        StoreFailure,
        PastedImageRejected,
        SessionNotLive,
        RemovalInProgress,
        HistoryAdmissionRefusedError,
      ],
    }),
  )
  .add(
    // docs/adr/0016, decision 6: what holds the next sender's turn in a shared conversation,
    // as both people see it; null when nothing waits.
    HttpApiEndpoint.get("conversationWait", "/sessions/:id/waiting", {
      params: { id: SessionId },
      success: Schema.NullOr(ConversationWait),
      error: NotFound,
    }),
  )
  .add(
    // docs/adr/0016, decision 14: the session's executor started before per-person homes and its
    // worktree's next launch runs each person as themselves: marked to retire, or being replaced,
    // with what would stop if it were replaced now. Null when none of that is under way.
    HttpApiEndpoint.get("workspaceRetirement", "/sessions/:id/workspace-retirement", {
      params: { id: SessionId },
      success: Schema.NullOr(WorkspaceRetirement),
      error: NotFound,
    }),
  )
  .add(
    // "Replace this workspace now": the change's owner; the executor goes after a saved final
    // flush, and the worktree's next launch runs each person as themselves.
    HttpApiEndpoint.post("replaceWorkspace", "/sessions/:id/workspace-retirement/replace", {
      params: { id: SessionId },
      payload: ReplaceWorkspaceRequest,
      error: [NotFound, WorkspaceReplaceRefused, RemovalInProgress],
    }),
  )
  .add(
    // Planned PC <-> server move (ADR 0030 §5.B, SLNT-1588): drain with a final sealed capture,
    // revoke outgoing local attach tickets, release the source lease, and resume on the target
    // placement under epoch E + 1.
    HttpApiEndpoint.post("move", "/sessions/:id/move", {
      params: { id: SessionId },
      payload: MoveSessionRequest,
      success: MoveSessionResponse,
      error: [NotFound, SessionMoveRefused, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.post("takeoverSession", "/sessions/:id/takeover", {
      params: { id: SessionId },
      payload: TakeoverSessionRequest,
      success: TakeoverSessionResponse,
      error: [NotFound, SessionTakeoverRefused, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.get("listFencedPreservations", "/sessions/:id/preservations", {
      params: { id: SessionId },
      success: ListFencedPreservationsResponse,
      error: [NotFound],
    }),
  )
  .add(
    HttpApiEndpoint.post(
      "exportFencedPreservation",
      "/sessions/:id/preservations/:preservationRecordId/export",
      {
        params: { id: SessionId, preservationRecordId: Schema.NonEmptyString },
        payload: ExportFencedPreservationRequest,
        success: ExportFencedPreservationResponse,
        error: [NotFound, FencedPreservationRefused],
      },
    ),
  )
  .add(
    HttpApiEndpoint.delete(
      "discardFencedPreservation",
      "/sessions/:id/preservations/:preservationRecordId",
      {
        params: { id: SessionId, preservationRecordId: Schema.NonEmptyString },
        success: DiscardFencedPreservationResponse,
        error: [NotFound, FencedPreservationRefused],
      },
    ),
  )
  .add(
    // The waiting line's action: the person whose process runs the work, or the session's
    // owner, ends one piece of it (Claude's task stop, Codex's terminal terminate, goal clear).
    // The sender or the owner withdraws the waiting turn with `interruptTurn`.
    HttpApiEndpoint.post("endBackgroundWork", "/sessions/:id/waiting/end", {
      params: { id: SessionId },
      payload: EndBackgroundWorkRequest,
      error: [
        NotFound,
        SessionNotSteerable,
        ProtocolSessionNotLive,
        HistoryAdmissionRefusedError,
        RemovalInProgress,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.post("steerTurn", "/turns/:id/steer", {
      params: { id: AgentTurnId },
      payload: SteerTurnRequest,
      success: AgentTurnSteer,
      error: [
        NotFound,
        SessionNotSteerable,
        TurnSteerForbidden,
        InvalidTurnSteer,
        TurnSteerKeyConflict,
        HistoryAdmissionRefusedError,
        ProtocolSessionNotLive,
        RemovalInProgress,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.post("interruptTurn", "/turns/:id/interrupt", {
      params: { id: AgentTurnId },
      error: [
        NotFound,
        SessionNotSteerable,
        ProtocolSessionNotLive,
        HistoryAdmissionRefusedError,
        RemovalInProgress,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.get("listTurns", "/sessions/:id/turns", {
      params: { id: SessionId },
      success: Schema.Array(ConversationTurn),
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.get("listItems", "/sessions/:id/items", {
      params: { id: SessionId },
      query: { after: Schema.optional(Schema.String), limit: Schema.optional(Schema.String) },
      success: Schema.Array(AgentItem),
      error: NotFound,
    }),
  )
  .add(
    // The conversation's history, newest first, a window at a time. `before` is the cursor the
    // newer window answered (absent: from the newest), `limit` the window's items (at most 100).
    // Items, turns and requests are each read for the same window, so each is paginated from the
    // newest end by one cursor and none reads the whole history.
    HttpApiEndpoint.get("historyItems", "/sessions/:id/history/items", {
      params: { id: SessionId },
      query: historyQuery,
      success: ConversationItemsPage,
      error: [NotFound, InvalidHistoryCursor],
    }),
  )
  .add(
    HttpApiEndpoint.get("historyTurns", "/sessions/:id/history/turns", {
      params: { id: SessionId },
      query: historyQuery,
      success: ConversationTurnsPage,
      error: [NotFound, InvalidHistoryCursor],
    }),
  )
  .add(
    HttpApiEndpoint.get("historyRequests", "/sessions/:id/history/requests", {
      params: { id: SessionId },
      query: historyQuery,
      success: ConversationRequestsPage,
      error: [NotFound, InvalidHistoryCursor],
    }),
  )
  .add(
    HttpApiEndpoint.get("listAgentRequests", "/sessions/:id/requests", {
      params: { id: SessionId },
      query: { pending: Schema.optional(Schema.String) },
      success: Schema.Array(AgentRequest),
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.post("respondAgentRequest", "/requests/:id/respond", {
      params: { id: AgentRequestId },
      payload: RespondAgentRequest,
      success: AgentRequest,
      error: [
        NotFound,
        SessionNotSteerable,
        ProtocolSessionNotLive,
        AgentRequestResolved,
        RemovalInProgress,
      ],
    }),
  )
  .add(
    // The session's launch log (`LaunchLogEntry`): what Mend saw of its latest launch, step by
    // step. Only this session's own launch; read under the same rule as the session.
    HttpApiEndpoint.get("launchLog", "/sessions/:id/launch-log", {
      params: { id: SessionId },
      success: Schema.Array(LaunchLogEntry),
      error: NotFound,
    }),
  )
  .add(
    // The plural process record (docs/SESSION-SERVICES.md): every PTY in the
    // session's workspace — agent, shells, Services — each addressable at the
    // TTY route via `?process=<id>`.
    HttpApiEndpoint.get("listProcesses", "/sessions/:id/processes", {
      params: { id: SessionId },
      success: Schema.Array(SessionProcess),
      error: NotFound,
    }),
  )
  .add(
    // The second pane (docs/SESSION-SERVICES.md): a shell PTY beside the
    // agent in the session's live workspace. Attach at /api/tty?process=<id>.
    HttpApiEndpoint.post("openShell", "/sessions/:id/shell", {
      params: { id: SessionId },
      success: SessionProcess,
      error: [
        NotFound,
        SessionNotSteerable,
        SessionNotLive,
        StoreFailure,
        RemovalInProgress,
        HistoryAdmissionRefusedError,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.post("stopShell", "/processes/:id/stop", {
      params: { id: SessionProcessId },
      success: SessionProcess,
      error: [NotFound, SessionNotSteerable, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.post("renameShell", "/processes/:id/label", {
      params: { id: SessionProcessId },
      payload: RenameShellRequest,
      success: SessionProcess,
      error: [NotFound, SessionNotSteerable, StoreFailure, RemovalInProgress],
    }),
  )
  .add(
    // Adopt an already-listening workspace port as a Service
    // (docs/SESSION-SERVICES.md): Mend binds a host port on the private
    // interfaces and pumps each connection over a workspace forward.
    HttpApiEndpoint.post("addService", "/sessions/:id/services", {
      params: { id: SessionId },
      payload: Schema.Struct({
        port: Schema.Int,
        name: Schema.NullOr(Schema.String),
        protocol: Schema.optional(Schema.Literals(["tcp", "udp"])),
        browserScheme: Schema.optional(ServiceBrowserScheme),
      }),
      success: ServiceView,
      error: [
        NotFound,
        SessionNotSteerable,
        SessionNotLive,
        StoreFailure,
        RemovalInProgress,
        HistoryAdmissionRefusedError,
      ],
    }),
  )
  .add(
    // Start and supervise a Service: a PTY-backed command in the session's
    // workspace, awaited until the declared port answers.
    HttpApiEndpoint.post("runService", "/sessions/:id/services/run", {
      params: { id: SessionId },
      payload: Schema.Struct({
        argv: Schema.Array(Schema.String),
        port: Schema.Int,
        name: Schema.NullOr(Schema.String),
        protocol: Schema.optional(Schema.Literals(["tcp", "udp"])),
        browserScheme: Schema.optional(ServiceBrowserScheme),
        startId: Schema.optional(ServiceStartId),
      }),
      success: ServiceView,
      error: [
        NotFound,
        SessionNotSteerable,
        SessionNotLive,
        StoreFailure,
        RemovalInProgress,
        HistoryAdmissionRefusedError,
      ],
    }),
  )
  .add(
    // Resolve the declaration on the server so recipe provenance is a trusted fact.
    HttpApiEndpoint.post("runServiceRecipe", "/sessions/:id/services/recipe", {
      params: { id: SessionId },
      payload: Schema.Struct({
        name: Schema.String,
        startId: Schema.optional(ServiceStartId),
        /** Run `[setup]` even where it already succeeded for its fingerprint. */
        setup: Schema.optional(Schema.Literals(["always"])),
      }),
      success: ServiceView,
      error: [
        NotFound,
        SessionNotSteerable,
        SessionNotLive,
        StoreFailure,
        ServiceSetupFailed,
        ServiceStartUnderWay,
        RemovalInProgress,
        HistoryAdmissionRefusedError,
      ],
    }).annotate(EmbedAllowed, true),
  )
  .add(
    // A Stop by a Service's name that no live Service answers: it ends each start under way in
    // the session that would start that Service, during its setup or a dependency's start.
    HttpApiEndpoint.post("stopServiceStarts", "/sessions/:id/services/starts/stop", {
      params: { id: SessionId },
      payload: Schema.Struct({ name: Schema.String }),
      success: Schema.Struct({ ended: Schema.Int }),
      error: [NotFound, SessionNotSteerable, RemovalInProgress],
    }),
  )
  .add(
    // Where a recipe start stands, by the id its client sent: Mend runs the start's plan to its
    // end whatever its request does, and a client follows it here.
    HttpApiEndpoint.get("serviceStart", "/sessions/:id/services/starts/:startId", {
      params: { id: SessionId, startId: ServiceStartId },
      success: ServiceStartProgress,
      error: [NotFound],
    }),
  )
  .add(
    // The worktree's declared Services (mend.toml): recipes, never processes.
    HttpApiEndpoint.get("listRecipes", "/sessions/:id/recipes", {
      params: { id: SessionId },
      success: Schema.Array(ServiceRecipe),
      error: [NotFound, StoreFailure],
    }).annotate(EmbedAllowed, true),
  )
  .add(
    // The same file read whole (ADR 0017, delivery 9): the recipes, each refused one with the key
    // it names, the keys this server ignores, and [preview]. A file that is not TOML fails as a
    // StoreFailure naming it.
    HttpApiEndpoint.get("declarations", "/sessions/:id/declarations", {
      params: { id: SessionId },
      success: ServiceDeclarations,
      error: [NotFound, StoreFailure],
    }),
  )
  .add(
    // What is running right now, across every session — one list, any device.
    // ?all=1 includes recently ended Services (post-mortem logs address them).
    HttpApiEndpoint.get("listServices", "/services", {
      query: { all: Schema.optional(Schema.String) },
      success: Schema.Array(ServiceView),
    }).annotate(EmbedAllowed, true),
  )
  .add(
    // A process's recorded output — the record outlives the process AND the
    // workspace, so a dead Service's logs stay readable.
    HttpApiEndpoint.get("processLogs", "/processes/:id/logs", {
      params: { id: SessionProcessId },
      query: {
        from: Schema.optional(Schema.String),
        limit: Schema.optional(Schema.String),
      },
      success: ProcessLogPage,
      error: [NotFound, StoreFailure],
    }),
  )
  .add(
    // Re-run the recorded command: same row, same host port, same URL.
    HttpApiEndpoint.post("restartService", "/services/:id/restart", {
      params: { id: ServiceId },
      success: ServiceView,
      error: [NotFound, SessionNotSteerable, StoreFailure, RemovalInProgress],
    }).annotate(EmbedAllowed, true),
  )
  .add(
    HttpApiEndpoint.post("stopService", "/services/:id/stop", {
      params: { id: ServiceId },
      success: ServiceView,
      error: [NotFound, SessionNotSteerable, RemovalInProgress],
    }).annotate(EmbedAllowed, true),
  )
  .add(
    // Settled sessions only — a live one answers 409; stop it first. Removes
    // the conversation record and its workspace ONLY: the worktree — with its
    // change, chain, and review — stands, removed by DELETE /worktrees/:id.
    HttpApiEndpoint.delete("remove", "/sessions/:id", {
      params: { id: SessionId },
      success: RemovalReport,
      error: [NotFound, SessionNotSteerable, SessionActive, StoreFailure, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.post("label", "/sessions/:id/label", {
      params: { id: SessionId },
      payload: Schema.Struct({ label: Schema.NullOr(Schema.String) }),
      success: Session,
      error: [NotFound, SessionNotSteerable, RemovalInProgress],
    }),
  )
  .add(
    // Stop session (docs/adr/0026, decision 7): the session's agent stops and its work is saved.
    // When no other session in its workspace is running (`stopPreview`), the workspace's
    // Services and shells stop too and the workspace ends once saved; when another is running,
    // only the session stops. The session answers as it reads after.
    HttpApiEndpoint.post("stop", "/sessions/:id/stop", {
      params: { id: SessionId },
      success: Session,
      error: [NotFound, SessionNotSteerable, RemovalInProgress],
    }),
  )
  .add(
    // What Stop session would do now: whether the workspace stops with it, or which running
    // sessions keep it up, and its live Services. Anyone who can see the session reads it.
    HttpApiEndpoint.get("stopPreview", "/sessions/:id/stop-preview", {
      params: { id: SessionId },
      success: SessionStopPreview,
      error: NotFound,
    }),
  )
  .add(
    // docs/adr/0002, "Stop drains, then terminates": the owner's one way to end a workspace while
    // its captures are still pending. Only while a drain is under way; audited.
    HttpApiEndpoint.post("discardUnsaved", "/sessions/:id/discard-unsaved", {
      params: { id: SessionId },
      payload: DiscardUnsavedRequest,
      success: Session,
      error: [NotFound, SessionNotSteerable, NothingUnsaved, StoreFailure, RemovalInProgress],
    }),
  )
  .add(
    // Services outlive a stop that leaves the workspace running (another session runs there),
    // and the idle stop; this stops every live one of the session, and the workspace ends once
    // nothing is live (docs/SESSION-SERVICES.md). With none live it stops nothing: `stopped: 0`.
    HttpApiEndpoint.post("stopServices", "/sessions/:id/services/stop", {
      params: { id: SessionId },
      success: SessionServicesStopped,
      error: [NotFound, SessionNotSteerable, RemovalInProgress],
    }),
  )
  .add(
    // docs/adr/0003: the owner turns shared control with everyone on or off; an organization owner
    // may turn it off. Off also ends every grant to one person (docs/adr/0026, decision 7).
    HttpApiEndpoint.put("sharedControl", "/sessions/:id/shared-control", {
      params: { id: SessionId },
      payload: SharedControlRequest,
      success: Session,
      error: [NotFound, SessionNotSteerable, RemovalInProgress],
    }),
  )
  .add(
    // docs/adr/0026, decision 7: shared control for one person. Who holds it and who asks, and
    // what the viewer may do about it.
    HttpApiEndpoint.get("sharedControlPeople", "/sessions/:id/shared-control", {
      params: { id: SessionId },
      success: SessionSharedControl,
      error: NotFound,
    }),
  )
  .add(
    // The caller asks the owner for shared control. Asking again while asked changes nothing.
    HttpApiEndpoint.post("askSharedControl", "/sessions/:id/shared-control/ask", {
      params: { id: SessionId },
      success: SessionSharedControl,
      error: [NotFound, SharedControlRefused, RemovalInProgress],
    }),
  )
  .add(
    // The caller withdraws their open ask.
    HttpApiEndpoint.post("withdrawSharedControl", "/sessions/:id/shared-control/withdraw", {
      params: { id: SessionId },
      success: SessionSharedControl,
      error: [NotFound, SharedControlRefused, RemovalInProgress],
    }),
  )
  .add(
    // The owner grants `userId`'s open ask: from now on that person steers the session.
    HttpApiEndpoint.post(
      "grantSharedControl",
      "/sessions/:id/shared-control/people/:userId/grant",
      {
        params: { id: SessionId, userId: Schema.String },
        success: SessionSharedControl,
        error: [NotFound, SessionNotSteerable, SharedControlRefused, RemovalInProgress],
      },
    ),
  )
  .add(
    // The owner declines `userId`'s open ask.
    HttpApiEndpoint.post(
      "declineSharedControl",
      "/sessions/:id/shared-control/people/:userId/decline",
      {
        params: { id: SessionId, userId: Schema.String },
        success: SessionSharedControl,
        error: [NotFound, SessionNotSteerable, SharedControlRefused, RemovalInProgress],
      },
    ),
  )
  .add(
    // The owner, or an organization owner, takes `userId`'s grant back: their queued turns are
    // not sent and their steering connections close; a turn of theirs already running finishes.
    HttpApiEndpoint.post(
      "takeBackSharedControl",
      "/sessions/:id/shared-control/people/:userId/take-back",
      {
        params: { id: SessionId, userId: Schema.String },
        success: SessionSharedControl,
        error: [NotFound, SessionNotSteerable, SharedControlRefused, RemovalInProgress],
      },
    ),
  )
  .add(
    // Who interrupted, attached, opened a shell, stopped or shared control; oldest first.
    HttpApiEndpoint.get("controlEvents", "/sessions/:id/control-events", {
      params: { id: SessionId },
      success: Schema.Array(SessionControlEvent),
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.get("nativeHistory", "/sessions/:id/native-history", {
      params: { id: SessionId },
      success: SessionHistoryView,
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.post("fork", "/sessions/:id/forks", {
      params: { id: SessionId },
      payload: Schema.Struct({
        commandId: Schema.String.check(Schema.isMinLength(1)),
        at: ForkPoint,
        title: Schema.NullOr(Schema.String),
        clientTarget: Schema.optional(Schema.String),
        clientSource: Schema.optional(Schema.String),
      }),
      success: ForkOperation,
      error: SessionHistoryRefusedError,
    }),
  )
  .add(
    HttpApiEndpoint.post("mergeBack", "/sessions/:id/merge-backs", {
      params: { id: SessionId },
      payload: Schema.Struct({
        commandId: Schema.String.check(Schema.isMinLength(1)),
        targetSessionId: SessionId,
        at: ForkPoint,
      }),
      success: MergeBackTransfer,
      error: SessionHistoryRefusedError,
    }),
  )
  .add(
    HttpApiEndpoint.post("rollback", "/sessions/:id/rollbacks", {
      params: { id: SessionId },
      payload: Schema.Struct({
        commandId: Schema.String.check(Schema.isMinLength(1)),
        at: RollbackRequest.fields.at,
        expected: RollbackRequest.fields.expected,
        restoreFiles: Schema.optional(Schema.Boolean),
      }),
      success: RollbackOperation,
      error: [NotFound, RollbackRefusedError, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.get("rollbackReceipt", "/sessions/:id/rollbacks/:operationId", {
      params: { id: SessionId, operationId: HistoryOperationId },
      success: RollbackOperation,
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.post("recoverRollback", "/sessions/:id/rollbacks/:operationId/recovery", {
      params: { id: SessionId, operationId: HistoryOperationId },
      payload: Schema.Struct({
        expectedProgressVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
        action: Schema.Literals(["finish", "restoreSaved"]),
      }),
      success: RollbackOperation,
      error: [NotFound, RollbackRefusedError, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.post("checkpoint", "/sessions/:id/checkpoints", {
      params: { id: SessionId },
      payload: CheckpointRequest,
      success: Checkpoint,
      error: [NotFound, StoreFailure, RemovalInProgress, HistoryAdmissionRefusedError],
    }),
  )
  .add(
    // Going back to a checkpoint (SLNT-1259): the worktree's files go back to how they were
    // there. The server saves the files first as a checkpoint of their own, and refuses (409)
    // while an agent in the worktree works. The change's owner only.
    HttpApiEndpoint.post("restoreCheckpoint", "/sessions/:id/checkpoints/:checkpointId/restore", {
      params: { id: SessionId, checkpointId: CheckpointId },
      success: CheckpointRestore,
      error: [NotFound, WorktreeGitRefused, RemovalInProgress],
    }),
  )
  .add(
    // The supervised launch (SDK 0.7.0): workspace mounts the worktree,
    // a PTY session runs argv inside it, supervision attaches — the record
    // begins here.
    HttpApiEndpoint.post("launch", "/sessions/:id/launch", {
      params: { id: SessionId },
      payload: LaunchRequest,
      success: Session,
      error: [
        NotFound,
        SessionNotSteerable,
        StoreFailure,
        BudgetExceeded,
        SessionMovedOn,
        SessionAgentLive,
        RemovalInProgress,
        HistoryAdmissionRefusedError,
      ],
    }),
  )
  .add(
    // Sessions are continuous work: rejoin one on a fresh workspace — same
    // worktree, restored harness state, native resume where the harness
    // supports it; a different harness receives the distilled conversation.
    HttpApiEndpoint.get("transcript", "/sessions/:id/transcript", {
      params: { id: SessionId },
      success: SessionTranscript,
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.post("resume", "/sessions/:id/resume", {
      params: { id: SessionId },
      payload: ResumeRequest,
      success: Session,
      error: [
        NotFound,
        SessionNotSteerable,
        StoreFailure,
        RemovalInProgress,
        HistoryAdmissionRefusedError,
      ],
    }),
  )
  .add(
    // Mode switch: continue the same provider session in the requested mode — PTY ⇄ protocol, one
    // live agent process at a time. The path, payload and error keep their released names.
    HttpApiEndpoint.post("switchMode", "/sessions/:id/handoff", {
      params: { id: SessionId },
      payload: HandoffRequest,
      success: Session,
      error: [
        NotFound,
        SessionNotSteerable,
        StoreFailure,
        HandoffUnsupported,
        RemovalInProgress,
        HistoryAdmissionRefusedError,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.get("followUpPending", "/sessions/:id/follow-up", {
      params: { id: SessionId },
      success: Schema.NullOr(FollowUp),
      error: NotFound,
    }).annotate(EmbedAllowed, true),
  )
  .add(
    // One server-owned operation: persist intent, launch, correlate membership,
    // then mark exactly the selected comments sent. Same key = same run.
    HttpApiEndpoint.post("followUpDeliver", "/sessions/:id/follow-up/deliver", {
      params: { id: SessionId },
      payload: DeliverFollowUpRequest,
      success: FollowUp,
      error: [NotFound, SessionNotSteerable, StoreFailure, RemovalInProgress],
    }).annotate(EmbedAllowed, true),
  )
  .middleware(AuthMiddleware);

export class ChangedFileView extends Schema.Class<ChangedFileView>("ChangedFileView")({
  path: Schema.String,
  additions: Schema.Int,
  deletions: Schema.Int,
}) {}

/** The change and its live diff — git is the source of truth, read at request time. */
export class ChangeDiff extends Schema.Class<ChangeDiff>("ChangeDiff")({
  change: SessionChange,
  diff: Schema.String,
  files: Schema.Array(ChangedFileView),
  /** Absent for clients that predate captures; always present from a capture-mode API. */
  observation: Schema.optionalKey(ObservationStamp),
  /** Paths the diff cannot show because git cannot reach them; absent or null when none. */
  outsideGit: Schema.optionalKey(Schema.NullOr(PathsOutsideGit)),
}) {}

/**
 * A reviewer's disposition on an existing comment. `draft` is absent by
 * design — it belongs to Mend-authored findings and is machine-set only.
 */
export class SetCommentStateRequest extends Schema.Class<SetCommentStateRequest>(
  "SetCommentStateRequest",
)({
  state: Schema.Literals(["open", "addressed", "dismissed"]),
}) {}

/**
 * Diff stats without the diff — cheap enough for a visible list row. The first change of a worktree
 * of several repositories answers for all of them, since that is the change a session names.
 */
export class ChangeStats extends Schema.Class<ChangeStats>("ChangeStats")({
  files: Schema.Int,
  additions: Schema.Int,
  deletions: Schema.Int,
  observation: Schema.optionalKey(ObservationStamp),
}) {}

/**
 * Which checkpoints a Review covers. `from`: `base` (the worktree's first checkpoint, the whole
 * change), `last-review` (the asker's last review, else the base), or a checkpoint of the change's
 * worktree. `to`: a checkpoint no earlier than `from`; left out, the change as it stands now.
 */
export class ReviewRange extends Schema.Class<ReviewRange>("ReviewRange")({
  from: Schema.Union([Schema.Literals(["base", "last-review"]), CheckpointId]),
  to: Schema.optionalKey(CheckpointId),
}) {}

export class OpenReviewRequest extends Schema.Class<OpenReviewRequest>("OpenReviewRequest")({
  idempotencyKey: Schema.String,
  /** Left out: the whole change as it stands now, as before ranges. */
  range: Schema.optionalKey(ReviewRange),
}) {}

/**
 * Where the asker last reviewed this change: the "to" checkpoint of the newest follow-up they sent
 * on it, and when they sent it.
 */
export class LastReview extends Schema.Class<LastReview>("LastReview")({
  checkpointId: CheckpointId,
  /** Its number across the worktree's repositories (`setOrdinalOf`). */
  ordinal: Schema.Int,
  at: Timestamp,
}) {}

/**
 * `whole` starts at the worktree's first checkpoint; `since-last-review` at the asker's last
 * review; `custom` anywhere else.
 */
export const ReviewRangeKind = Schema.Literals(["whole", "since-last-review", "custom"]);
export type ReviewRangeKind = typeof ReviewRangeKind.Type;

/**
 * One repository of a review across a worktree's repositories (docs/adr/0032), sliced from the same
 * moments as the others. Its diff and comments are read by its own change and slice.
 */
export class ReviewRepository extends Schema.Class<ReviewRepository>("ReviewRepository")({
  repositoryId: ProjectRepositoryId,
  /** Its name in the project, and its folder in the workspace. */
  name: Schema.String,
  changeId: ChangeId,
  branch: Schema.String,
  /** The ref its branch started from; null when only the commit is known. */
  baseRef: Schema.NullOr(Schema.String),
  /** Null when nothing changed in it over the range. The change the review was opened on has one. */
  slice: Schema.NullOr(ReviewSlice),
  checkpointA: Checkpoint,
  checkpointB: Checkpoint,
}) {}

export class OpenReviewResult extends Schema.Class<OpenReviewResult>("OpenReviewResult")({
  slice: ReviewSlice,
  checkpointA: Checkpoint,
  checkpointB: Checkpoint,
  /** True when no new review-open checkpoint was needed. */
  reused: Schema.Boolean,
  /** Absent from servers before ranges, which always opened the whole change. */
  range: Schema.optionalKey(Schema.Struct({ kind: ReviewRangeKind })),
  /** Absent from servers before ranges; null when the asker has sent no comments on this change. */
  lastReview: Schema.optionalKey(Schema.NullOr(LastReview)),
  /**
   * Every repository of the worktree, in the project's order, the opened change's own included.
   * Absent when the worktree is one repository.
   */
  repositories: Schema.optionalKey(Schema.Array(ReviewRepository)),
}) {}

/** A Review range Mend can't open: a checkpoint not in this change, or `from` after `to`. */
export class ReviewRangeRefused extends Schema.TaggedError<ReviewRangeRefused>()(
  "ReviewRangeRefused",
  {
    reason: Schema.Literals(["unknown-checkpoint", "reversed"]),
    message: Schema.String,
  },
  { httpApiStatus: 422 },
) {}

export class NewReviewReplyRequest extends Schema.Class<NewReviewReplyRequest>(
  "NewReviewReplyRequest",
)({
  body: Schema.String,
}) {}

/**
 * A reply Mend won't keep: to a reply (replies are one level deep), to one of Mend's drafts (add
 * it to your comments first), or with no words.
 */
export class ReviewReplyRefused extends Schema.TaggedError<ReviewReplyRefused>()(
  "ReviewReplyRefused",
  {
    reason: Schema.Literals(["reply-to-reply", "draft", "empty"]),
    message: Schema.String,
  },
  { httpApiStatus: 422 },
) {}

export class ReviewDiffHunkView extends Schema.Class<ReviewDiffHunkView>("ReviewDiffHunkView")({
  header: Schema.String,
  oldStart: Schema.Int,
  oldLines: Schema.Int,
  newStart: Schema.Int,
  newLines: Schema.Int,
  contextHash: Schema.String,
  patch: Schema.String,
}) {}

export class ReviewDiffFileView extends Schema.Class<ReviewDiffFileView>("ReviewDiffFileView")({
  oldPath: Schema.NullOr(Schema.String),
  newPath: Schema.NullOr(Schema.String),
  status: Schema.Literals([
    "added",
    "modified",
    "deleted",
    "renamed",
    "copied",
    "type-changed",
    "unmerged",
    "unknown",
  ]),
  additions: Schema.Int,
  deletions: Schema.Int,
  binary: Schema.Boolean,
  patch: Schema.String,
  hunks: Schema.Array(ReviewDiffHunkView),
}) {}

export class ReviewDiffView extends Schema.Class<ReviewDiffView>("ReviewDiffView")({
  change: SessionChange,
  slice: ReviewSlice,
  checkpointA: Checkpoint,
  checkpointB: Checkpoint,
  patch: Schema.String,
  /** Files as rendered for the requested whitespace and context controls. */
  files: Schema.Array(ReviewDiffFileView),
  /** Canonical files used to create stable comment anchors across rendering controls. */
  anchorFiles: Schema.Array(ReviewDiffFileView),
  /**
   * A live observation only; it never changes this response's patch. Of any repository of the
   * worktree: a review of several is out of date as soon as one of them moved.
   */
  worktreeChangedSinceSnapshot: Schema.Boolean,
  /** Which capture (or live worktree) `worktreeChangedSinceSnapshot` was observed on. */
  observation: Schema.optionalKey(ObservationStamp),
  /**
   * Worktree paths git cannot reach, counted in the current capture: saved, and in no patch
   * (this one included). Absent or null when none.
   */
  outsideGit: Schema.optionalKey(Schema.NullOr(PathsOutsideGit)),
  /**
   * Files the whole change (base to this slice's end) touches that this slice doesn't: changed
   * only before its range. Absent on a slice that starts at the base.
   */
  unchangedInRange: Schema.optionalKey(Schema.Array(Schema.String)),
}) {}

/** Null paths = change target; paths plus null side/lines = file target. */
export class SliceCommentTargetRequest extends Schema.Class<SliceCommentTargetRequest>(
  "SliceCommentTargetRequest",
)({
  oldPath: Schema.NullOr(Schema.String),
  newPath: Schema.NullOr(Schema.String),
  side: Schema.NullOr(Schema.Literals(["old", "new"])),
  startLine: Schema.NullOr(Schema.Int),
  endLine: Schema.NullOr(Schema.Int),
  hunkContextHash: Schema.NullOr(Schema.String),
}) {}

export class NewSliceReviewCommentRequest extends Schema.Class<NewSliceReviewCommentRequest>(
  "NewSliceReviewCommentRequest",
)({
  target: SliceCommentTargetRequest,
  body: Schema.String,
}) {}
