import {
  type ProjectNotFoundError,
  type WorktreeNotFoundError,
  type SessionNotFoundError,
  type AgentRequestNotFoundError,
  type AgentRequestAlreadyResolvedError,
  type ScreenDisplaysFullError,
  type PreReleaseMigrationRecord,
} from "@mend/db";
import {
  type ProjectId,
  type SessionId,
  type CheckpointId,
  type WorktreeId,
  type SealantRunId,
  type SealantWorkspaceId,
  type AgentTurnId,
  type AgentRequestId,
  type OrganizationId,
  type SessionProcessId,
  type ServiceId,
  type PreviewId,
} from "@mend/domain";
import {
  type SessionOrigin,
  type SessionPurpose,
  type HarnessLayout,
  type Session,
  type CaptureDiscardFacts,
  type Service,
  type WorktreeBranchAction,
  type WorktreeBranchResult,
  type WorktreeGitRefused,
  type WorktreeCommitRequest,
  type WorktreeCommitResult,
  type WorktreePullResult,
  type CheckpointRestore,
  type RollbackRequest,
  type RollbackOperation,
  type RollbackRefusedError,
  type HistoryOperationId,
  type ForkRequest,
  type ForkOperation,
  type SessionHistoryRefusedError,
  type Worktree,
  type LaunchStart,
  type ProtocolHarnessUnsupportedError,
  type SessionRepository as SessionRepositoryRow,
  type TurnSelection,
  type AgentTurn,
  type HistoryAdmissionRefusedError,
  type SendMessageInput,
  type SessionMessageResult,
  type MessageKeyConflictError,
  type MessageTargetAmbiguousError,
  type ConversationWait,
  type ConversationWaitWork,
  type AgentTurnSteer,
  type AgentApprovalDecision,
  type AgentInputAnswers,
  type AgentRequest,
  type CheckpointTrigger,
  type Checkpoint,
  type ServiceStopCause,
  type SessionProcess,
  type Screen,
  type ScreenEndReason,
  type ServiceBrowserScheme,
  type ServiceView,
  type ServiceStartCause,
  type ServiceRecipe,
  type ServiceDeclarations,
  type ServiceStartProgress,
  type PreviewStartRequest,
  type PreviewPreparationHold,
  type PreviewPrepared,
  type CaptureReading,
  type PreReleaseMemory,
  type WorkspaceRetirement,
} from "@mend/domain/workbench";
import { type SealantPlatformError } from "@mend/sealant";
import { type GitError } from "@mend/store";
import { type Duration, type Effect, type Fiber, type Scope } from "effect";
import * as Context from "effect/Context";

import { type DotfilesResolveError } from "../dotfiles.ts";
import { type HarnessStateError } from "../harness-state.ts";
import {
  type LaunchAdmission,
  type SessionMovedOnError,
  type SessionAgentLiveError,
  type LaunchSlot,
} from "../launch-admission.ts";
import { type PlacedPastedImage, type PastedImageError } from "../pasted-images.ts";
import {
  type ProtocolHostNotLiveError,
  type MessageSendError,
  type TurnSteerError,
} from "../protocol-host.ts";
import { type SteerTurnInput } from "../protocol-steer.ts";
import { MEND_TOML, type RecipeFileError } from "../recipes.ts";
import { type ScreenNeedsPersonError } from "../screen-process.ts";
import { type ScreenPasswords } from "../screen/passwords.ts";
import { type ServiceBindError } from "../service-host.ts";
import { WORKSPACE_REPO } from "../service-launch.ts";
import { type AddableProject } from "../session-repositories.ts";
import {
  type HandoffReplayedError,
  type WorktreeStart,
  type WorktreeNameTakenError,
  type WorktreeStartUnsupportedError,
} from "../session-repository.ts";
import { type TranscriptEntry } from "../transcript-pages.ts";
import { type WorkspaceFileError } from "../workspace-files.ts";
import { type WorktreeCommitContext } from "../worktree-commit.ts";
import {
  WorktreeBaseConflictError,
  HarnessLayoutNotAppliedError,
  LegacyBenchReadOnlyError,
  SessionLaunchSetupError,
  SessionNotLiveError,
  ModeSwitchUnsupportedError,
  RepositoryAddError,
  SessionTurnRefusedError,
  CapturesBehindError,
  ShellProcessNotFoundError,
  ShellLabelError,
  ServiceStartError,
  ServiceStartUnderWayError,
  ServiceNotFoundError,
  PreviewStartDeclined,
  PreviewStartRefused,
  SessionResumeRefusedError,
  HoldUnsupportedError,
  NothingUnsavedError,
  PreReleaseMigrationError,
  WorkspaceReplaceRefusedError,
} from "./errors.ts";
import { type EngineRefusal } from "./refusals.ts";

export interface ProvisionInput {
  readonly projectId: ProjectId;
  readonly harness: string;
  readonly label: string | null;
  /**
   * Names the worktree. An existing name JOINS that worktree — a new
   * conversation inside it; an unused name creates it (branch `mend/<name>`);
   * null derives an anonymous worktree identity.
   */
  readonly name: string | null;
  readonly start: WorktreeStart;
  /** Who is provisioning — whose dotfiles apply at launch. Null when the caller is unknown. */
  readonly ownerUserId: string | null;
  /** Where the session was started from (docs/adr/0006-slack.md); absent is `mend`. */
  readonly origin?: SessionOrigin;
  /**
   * The session's own "Land when a turn completes" (docs/adr/0007-landing.md); absent or null
   * follows the project.
   */
  readonly autoLand?: boolean | null;
  readonly purpose?: SessionPurpose | null;
  /**
   * The operator-only layout (docs/adr/0016, decision 14), for a start that creates the worktree:
   * the benchmark picks `shared` or `person` per launch on fresh worktrees without flipping the
   * instance flag. Refused on an existing worktree whose layout differs. Callers check the role.
   */
  readonly harnessLayout?: HarnessLayout;
}

/** The worktree's `mend.toml` as a workspace sees it. */
export { WORKSPACE_MEND_TOML_SCRIPT } from "../recipes.ts";

export const WORKSPACE_MEND_TOML = `${WORKSPACE_REPO}/${MEND_TOML}`;

/**
 * "Discard unsaved and stop" asked of a session with no drain under way: there is nothing
 * unsaved Mend is holding a workspace for. A plain stop is the verb.
 */
/**
 * A discard, as it went: the session after it, what Mend knew when it was asked
 * (`CaptureDiscardFacts`, the audit's substance), and when the workspace's end was observed.
 */
export interface CaptureDiscardResult {
  readonly session: Session;
  readonly facts: CaptureDiscardFacts;
  /**
   * When the platform ended the workspace with what was unsaved. Null when the drain the discard
   * waited for saved everything and ended the executor first: nothing was discarded, and the
   * session reads what that drain recorded (RC 0.36.0-next.761: a moving save that finished 82 s
   * after the discard read `unsaved work discarded`).
   */
  readonly discardedAt: Date | null;
}

/**
 * The workbench session engine (plan §7.2, M1) — the supervisor extracted from
 * the queue-era run starter (the M0 inventory, in git history), rewired onto sessions and
 * the central store:
 *
 * - `provision` creates the worktree, the session row, checkpoint 0
 *   (`session-start`), and the session's change row.
 * - `attachRun` binds an already-started Sealant run and forks supervision:
 *   record stream → last-seen sequence → progress events → settle →
 *   checkpoint. Launching the run is the caller's job — today that is a
 *   prompt-shaped harness run; when the platform ships store mounts and the
 *   interactive PTY surface (PLATFORM-FEEDBACK.md 2026-07-25) the launcher
 *   changes and supervision does not.
 * - `resume` re-attaches every unsettled session after a crash/restart from
 *   its stored sequence. Runs at layer construction.
 *
 * Fibers fork into the layer scope, so they live as long as the process.
 */
/**
 * What a capture flush came to (`SessionEngine.flushCaptures`): `flushed` when the executor
 * shipped and registered everything it held; `none` when it is known that no executor holds
 * anything more (the store is co-located, the worktree was never claimed, its holder was released
 * after it ended, or the platform confirmed the holder ended), so the registered head is all there
 * is; `incomplete` when the flush was refused, timed out or was partial — and whenever nobody can
 * say (a lapsed lease whose executor may still run, a holder being launched, a lookup that failed).
 * Unknown is never `none`.
 */
export type CaptureFlushObservation = "flushed" | "none" | "incomplete";

/**
 * What keeps a worktree's durable identity (its rows, lease and chain) from being removed in
 * capture mode (`SessionEngine.captureHolds`): an executor that may still hold work not yet saved.
 * `saving` a drain is under way; `not-saved` a drain stopped moving and kept its workspace;
 * `executor` a workspace the platform still reports up, or did not answer for; `lease` an
 * executor's lease, live or lapsed without a confirmed end.
 */
export interface CaptureHold {
  readonly sessionId: SessionId | null;
  readonly kind: "saving" | "not-saved" | "executor" | "lease";
}

/**
 * The standbys of one Boat key change (SLNT-803): `drained` ended as the platform confirmed, counted
 * once each across every pass; `stopping` are Mend's own standbys still in the pool there, not
 * claimed, whose VMs sealant may still count.
 */
export interface StandbyDrain {
  readonly drained: number;
  readonly stopping: number;
}

/** What a Boat key change does to the organization's standbys (`SessionEngine.changingBoatKey`). */
export interface BoatAccountStandbys {
  /**
   * Keeps standbys out of `boatAccountId` until the change ends, and waits, up to `within`, for a
   * reconcile of each of the organization's projects that started after this call: the counts
   * are what those passes, and any since the first call, drained there.
   */
  readonly drain: (boatAccountId: string, within: Duration.Duration) => Effect.Effect<StandbyDrain>;
}

/**
 * What a person's Stop session does to the session's workspace (docs/adr/0026, decision 7).
 *
 * - `stops`: no other session in the workspace is running, so the workspace and every live
 *   Service and shell in it stop with the session, after its work is saved.
 * - `keeps-running`: `runningSessions` are running there, so only the session stops; the
 *   workspace, its Services and its change stay, and the inactivity rules stop it later.
 * - `none`: nothing in the workspace is live (or the session never had one): there is no
 *   workspace to stop.
 *
 * Another session is **running** in the workspace when it has a live agent process there (a turn
 * running, a conversation between turns, an agent waiting on a person, a terminal agent, or a
 * shell session's or `mend run`'s own command), or when its launch is under way (starting). A
 * session whose agent has ended, with only a supporting shell, a Service or a screen left, is not
 * running: those end with the workspace. Stopping the workspace would stop a session with a live
 * agent too, and a person's Stop never stops someone else's session.
 */
export interface StopSessionReach {
  readonly workspace: "stops" | "keeps-running" | "none";
  /** The other sessions running in the workspace, oldest first; empty unless `keeps-running`. */
  readonly runningSessions: ReadonlyArray<SessionId>;
  /** The workspace's live Services, every session's: they stop only when the workspace does. */
  readonly services: ReadonlyArray<Service>;
}

export class SessionEngine extends Context.Service<
  SessionEngine,
  {
    /** A person's explicit branch action, against the one authoritative worktree. */
    readonly changeWorktreeBranch: (
      sessionId: SessionId,
      actor: string,
      action: WorktreeBranchAction,
    ) => Effect.Effect<WorktreeBranchResult, WorktreeGitRefused>;
    /** Commit locally as the change owner; generation runs only after admission and preview. */
    readonly commitWorktree: (
      sessionId: SessionId,
      actor: string,
      input: WorktreeCommitRequest,
      generate: (context: WorktreeCommitContext) => Effect.Effect<string, WorktreeGitRefused>,
    ) => Effect.Effect<WorktreeCommitResult, WorktreeGitRefused>;
    /** Fast-forward the owner's current branch from its configured upstream, without a turn. */
    readonly pullWorktree: (
      sessionId: SessionId,
      actor: string,
    ) => Effect.Effect<WorktreePullResult, WorktreeGitRefused>;
    /**
     * Going back to a checkpoint (SLNT-1259): the worktree's files go back to how they were at
     * `checkpointId`. Mend saves the files as they are first, as a checkpoint of their own, and
     * refuses while any session in the worktree has an agent at work. Every session in the
     * worktree tells its agent on its next message. The change's owner only.
     */
    readonly restoreCheckpoint: (
      sessionId: SessionId,
      checkpointId: CheckpointId,
      actor: string,
    ) => Effect.Effect<CheckpointRestore, WorktreeGitRefused>;
    /** Orders a whole landing against the same worktree's explicit Git actions. */
    readonly withWorktreeGit: <A, E, R>(
      worktreeId: WorktreeId,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | WorktreeGitRefused, R>;
    readonly rollbackSession: (input: {
      readonly actor: string;
      readonly commandId: string;
      readonly request: RollbackRequest;
    }) => Effect.Effect<RollbackOperation, RollbackRefusedError>;
    readonly recoverRollback: (input: {
      readonly actor: string;
      readonly operationId: HistoryOperationId;
      readonly expectedProgressVersion: number;
      readonly action: "finish" | "restoreSaved";
    }) => Effect.Effect<RollbackOperation, RollbackRefusedError>;
    readonly forkSession: (input: {
      readonly actor: string;
      readonly commandId: string;
      readonly request: ForkRequest;
    }) => Effect.Effect<ForkOperation, SessionHistoryRefusedError>;
    readonly provision: (
      input: ProvisionInput,
    ) => Effect.Effect<
      Session,
      | ProjectNotFoundError
      | GitError
      | WorktreeBaseConflictError
      | WorktreeNameTakenError
      | HandoffReplayedError
      | WorktreeStartUnsupportedError
      | HarnessLayoutNotAppliedError
    >;
    /**
     * The container half of provisioning: return the named worktree (join) or
     * create it — git worktree, row, ordinal-0 checkpoint, change row. A
     * worktree with zero sessions is a legal durable place.
     */
    readonly ensureWorktree: (
      projectId: ProjectId,
      input: { readonly name: string | null; readonly start: WorktreeStart },
      /** Whose git credential freshens the base (their Mend key, or their bridge). */
      ownerUserId: string | null,
    ) => Effect.Effect<
      Worktree,
      | ProjectNotFoundError
      | GitError
      | WorktreeBaseConflictError
      | WorktreeNameTakenError
      | HandoffReplayedError
      | WorktreeStartUnsupportedError
    >;
    /** A new conversation inside an existing worktree. */
    readonly provisionSessionIn: (
      worktreeId: WorktreeId,
      input: {
        readonly harness: string;
        readonly label: string | null;
        readonly ownerUserId: string | null;
        readonly origin?: SessionOrigin;
        readonly autoLand?: boolean | null;
        readonly purpose?: SessionPurpose | null;
      },
    ) => Effect.Effect<Session, WorktreeNotFoundError | ProjectNotFoundError | GitError>;
    readonly attachRun: (
      sessionId: SessionId,
      sealantRunId: SealantRunId,
      workspaceId: SealantWorkspaceId,
    ) => Effect.Effect<void, SessionNotFoundError>;
    /**
     * Run `effect` for as long as the engine runs, not as long as its caller: a caller that goes
     * away (a client that disconnected, an answer window that passed) leaves it running, and the
     * engine's shutdown interrupts it. The fiber is returned to join or to leave.
     */
    readonly detach: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<Fiber.Fiber<A, E>>;
    /**
     * Whether a launch verb (launch, resume, mode switch, follow-up) is under way for the session in
     * this process. A resumed session keeps its settled row until its agent runs; the API reads
     * it as `starting` meanwhile, and a second launch verb is refused (`session_starting`; a
     * public launch, in its own terms: `launch-admission.ts`).
     */
    readonly launchUnderWay: (sessionId: SessionId) => boolean;
    /**
     * Waits until no launch of the session is under way, however the one under way ends; at
     * once when none is. A message sent during a resume another request started waits here,
     * then goes into the session that resume brought back.
     */
    readonly awaitLaunch: (sessionId: SessionId) => Effect.Effect<void>;
    /**
     * The supervised launch (SDK 0.7.0): a workspace mounting the session's
     * worktree, an interactive PTY session running `argv` inside it, and
     * supervision attached — the record begins here. Every launch verb runs detached from its
     * caller (`detach`): a caller that goes away mid-launch never cuts it between the agent's
     * start and its process row (alpha 2026-09-30: a session whose agent ran read `starting`).
     */
    readonly launch: (
      sessionId: SessionId,
      argv: ReadonlyArray<string>,
      /**
       * What it may launch over (SLNT-167), checked once the launch holds the gate. Omitted:
       * `Restart`, a live agent's workspace stopped and replaced as it always was.
       */
      admission?: LaunchAdmission,
    ) => Effect.Effect<
      Session,
      | SessionNotFoundError
      | LegacyBenchReadOnlyError
      | ProjectNotFoundError
      | SealantPlatformError
      | EngineRefusal
      | HarnessStateError
      | SessionLaunchSetupError
      | DotfilesResolveError
      | SessionMovedOnError
      | SessionAgentLiveError
    >;
    /** Launch a supported harness as a structured byte protocol over a Sealant pipe session. */
    readonly launchProtocol: (
      sessionId: SessionId,
      start: LaunchStart,
      author: string | null,
      launchCorrelationId?: string | null,
      forceFreshWorkspace?: boolean,
      /** As `launch`'s; a live protocol agent is refused even on `Restart` (`session_active`). */
      admission?: LaunchAdmission,
    ) => Effect.Effect<
      Session,
      | SessionNotFoundError
      | LegacyBenchReadOnlyError
      | ProjectNotFoundError
      | SealantPlatformError
      | EngineRefusal
      | HarnessStateError
      | SessionLaunchSetupError
      | DotfilesResolveError
      | ProtocolHarnessUnsupportedError
      | SessionMovedOnError
      | SessionAgentLiveError
    >;
    /**
     * Mode switch: end the live agent in the OTHER mode, backfill PTY-era history from the native
     * transcript into the durable conversation, and continue the same provider session in the
     * requested mode. Idempotent when already live in that mode; a settled session degrades to a
     * mode-aware resume.
     */
    readonly switchMode: (
      sessionId: SessionId,
      to: "protocol" | "pty",
      start: LaunchStart,
      author: string | null,
    ) => Effect.Effect<
      Session,
      | SessionNotFoundError
      | SessionNotLiveError
      | LegacyBenchReadOnlyError
      | ProjectNotFoundError
      | SealantPlatformError
      | EngineRefusal
      | HarnessStateError
      | SessionLaunchSetupError
      | DotfilesResolveError
      | ProtocolHarnessUnsupportedError
      | ModeSwitchUnsupportedError
    >;
    /** Write a worktree file, waking its executor when needed and observing its capture afterward. */
    readonly writeWorktreeFile: (
      sessionId: SessionId,
      path: string,
      contents: string,
      sender: string,
    ) => Effect.Effect<
      void,
      | SessionNotFoundError
      | SessionNotLiveError
      | ProjectNotFoundError
      | WorkspaceFileError
      | SealantPlatformError
      | EngineRefusal
    >;
    /** Put a pasted image in the harness home, through the live executor in capture mode. */
    readonly storePastedImage: (
      sessionId: SessionId,
      bytes: Uint8Array,
      /**
       * Who pasted it: in a person-layout executor the file is written as them, into their own
       * saved directory (docs/adr/0016); a shared executor writes it as root, as before.
       */
      sender: string,
    ) => Effect.Effect<
      PlacedPastedImage,
      | SessionNotFoundError
      | SessionNotLiveError
      | ProjectNotFoundError
      | PastedImageError
      | SealantPlatformError
      | EngineRefusal
    >;
    /** The repositories the session holds beside its own worktree (docs/adr/0011). */
    readonly listRepositories: (
      sessionId: SessionId,
    ) => Effect.Effect<ReadonlyArray<SessionRepositoryRow>, SessionNotFoundError>;
    /**
     * The projects the session may add as repositories: its organization's projects its owner can
     * see, less its own project and the ones it already holds.
     */
    readonly addableProjects: (
      sessionId: SessionId,
    ) => Effect.Effect<ReadonlyArray<AddableProject>, SessionNotFoundError | ProjectNotFoundError>;
    /**
     * Add a project of the store as a repository of the session (docs/adr/0011): a worktree of
     * that project, named after the session's own worktree unless `worktree` says, at
     * `/workspace/repos/<name>`. The row answers at once in state `adding`; the files are brought
     * into the live workspace in the engine's lifetime, and the row reads `ready` or `failed`
     * with the reason once that is done. Refusals name their reason in the person's words.
     */
    readonly addRepository: (
      sessionId: SessionId,
      input: {
        readonly project: string;
        /** The directory name under `/workspace/repos/`; the project's name when null. */
        readonly name: string | null;
        /** The worktree to make in the project; the session's own worktree name when null. */
        readonly worktree: string | null;
      },
    ) => Effect.Effect<
      SessionRepositoryRow,
      | SessionNotFoundError
      | ProjectNotFoundError
      | RepositoryAddError
      | GitError
      | WorktreeBaseConflictError
    >;
    /**
     * Queue one authored turn on the conversation (docs/adr/0016, decision 6): in a person-layout
     * executor it runs on its sender's own login, in a process of their own user. Refused, before
     * anything is queued, for another person's turn to an opencode session, and for a sender who
     * has not connected the harness's provider or whose login needs reconnecting.
     */
    readonly submitTurn: (
      sessionId: SessionId,
      input: string,
      author: string | null,
      selection?: TurnSelection,
    ) => Effect.Effect<
      AgentTurn,
      ProtocolHostNotLiveError | SessionTurnRefusedError | HistoryAdmissionRefusedError
    >;
    /** The send rule: the caller's words steer their own running turn, or become their next turn. */
    readonly sendMessage: (
      input: SendMessageInput,
    ) => Effect.Effect<
      SessionMessageResult,
      | SessionNotFoundError
      | SessionTurnRefusedError
      | MessageSendError
      | MessageKeyConflictError
      | MessageTargetAmbiguousError
    >;
    /**
     * What holds the next sender's turn in a shared conversation, as both people see it
     * (decision 6, the waiting line); null when nothing waits.
     */
    readonly conversationWait: (sessionId: SessionId) => Effect.Effect<ConversationWait | null>;
    /**
     * End one piece of the previous sender's background work from the waiting line: the person
     * the conversation's process runs as, or the session's owner (decision 6).
     */
    readonly endBackgroundWork: (
      sessionId: SessionId,
      actor: string,
      work: { readonly kind: ConversationWaitWork["kind"]; readonly id: string },
    ) => Effect.Effect<
      void,
      SessionNotFoundError | ProtocolHostNotLiveError | SessionTurnRefusedError
    >;
    /**
     * Shared control was turned off (decision 6, "Refusals and cancellations"): every queued turn
     * of anyone but the owner is cancelled. Answers how many.
     */
    readonly cancelSteeredTurns: (sessionId: SessionId) => Effect.Effect<number>;
    /** A person left the organization: their queued turns in these sessions are cancelled. */
    readonly cancelQueuedTurnsBy: (
      userId: string,
      sessionIds: ReadonlyArray<SessionId>,
    ) => Effect.Effect<number>;
    /**
     * Whether a person may send a turn to a session's conversation now (decision 6): the words of
     * the refusal, or null. Read where a turn would resume the session (Slack).
     */
    readonly steeringRefusal: (session: Session, sender: string) => Effect.Effect<string | null>;
    readonly steerTurn: (
      input: SteerTurnInput,
    ) => Effect.Effect<AgentTurnSteer, TurnSteerError | SessionTurnRefusedError>;
    /** Interrupt the running protocol turn. */
    readonly interruptTurn: (turnId: AgentTurnId) => Effect.Effect<void, ProtocolHostNotLiveError>;
    /** Route and record one human response to a live provider request. */
    readonly respondRequest: (
      requestId: AgentRequestId,
      response:
        | { readonly decision: AgentApprovalDecision; readonly answers?: never }
        | { readonly answers: AgentInputAnswers; readonly decision?: never },
      decidedBy: string,
    ) => Effect.Effect<
      AgentRequest,
      | ProtocolHostNotLiveError
      | AgentRequestNotFoundError
      | AgentRequestAlreadyResolvedError
      | SessionTurnRefusedError
    >;
    /**
     * Launch the exact approved Review instruction with a durable process correlation. `author`
     * is who sent the review comments: the turn is theirs, so automatic landing (docs/adr/0007)
     * never takes it for the owner's unless it is.
     */
    readonly launchFollowUp: (
      sessionId: SessionId,
      instruction: string,
      launchCorrelationId: string,
      author: string | null,
    ) => Effect.Effect<
      Session,
      | SessionNotFoundError
      | SessionNotLiveError
      | LegacyBenchReadOnlyError
      | ProjectNotFoundError
      | SealantPlatformError
      | EngineRefusal
      | HarnessStateError
      | SessionLaunchSetupError
      | DotfilesResolveError
    >;
    /**
     * Schedule a hot-pool reconcile for the project (coalesced per project; returns
     * immediately). Call after any change to an input workspaces are created from — the
     * hot-sessions count itself, the image, dotfiles, skills, env, secrets, references, or mounts.
     */
    readonly reconcileHotSessions: (projectId: ProjectId) => Effect.Effect<void>;
    /**
     * Runs `use` as the organization's one Boat key change at a time (SLNT-803). While it runs,
     * an account `drain` named keeps no standby: none warms there and each reconcile drains the
     * ones there. When it ends, every project of the organization reconciles, so standbys warm
     * wherever its launches go then: back in the account if the key stayed, on the account its
     * sessions use now if it went.
     */
    readonly changingBoatKey: <A, E, R>(
      organizationId: OrganizationId,
      use: (standbys: BoatAccountStandbys) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /** Snapshot the worktree now — review-open and user-mark come through here. */
    readonly checkpointNow: (
      sessionId: SessionId,
      trigger: CheckpointTrigger,
    ) => Effect.Effect<Checkpoint, SessionNotFoundError | ProjectNotFoundError | GitError>;
    /**
     * A landing's checkpoint (docs/adr/0007-landing.md, step 1): in capture mode taken only once
     * the executor's captures caught up — a flush that registered what it holds, or a known
     * absence of anything more — and refused with `CapturesBehindError` otherwise, never taken
     * from a stale head. `captureId` is the capture it was derived from (null co-located): the
     * landing reads that capture and nothing newer.
     */
    readonly landingCheckpoint: (
      sessionId: SessionId,
      trigger: CheckpointTrigger,
    ) => Effect.Effect<
      { readonly checkpoint: Checkpoint; readonly captureId: string | null },
      SessionNotFoundError | ProjectNotFoundError | GitError | CapturesBehindError
    >;
    /**
     * Ask the executor holding the session's worktree to ship and register what its disk holds
     * (`capture.flush`), once any checkpoint under way has finished, and say what was observed.
     * Automatic landing asks before it reads a turn's change, so a stale head is neither landed
     * nor called empty (docs/adr/0007-landing.md, "When a completed turn lands").
     */
    readonly flushCaptures: (
      sessionId: SessionId,
      why: string,
    ) => Effect.Effect<CaptureFlushObservation, SessionNotFoundError>;
    /**
     * End every live agent process of the session (close its PTY, settle its run). Shells
     * survive a stop that ended a live agent — you may be sitting in one — and the session
     * reads `idle` while they hold the workspace; a stop with NO live agent left is aimed at
     * the session itself and closes the shells too, so an orphan shell can never hold a
     * stopped session open. Services keep their own lifecycle; `stopServices` is their verb.
     * `summary` is what the settled session reads instead of the harness's own; the idle stop
     * passes `idle · stopped after 15 min · reply to resume`. A person's Stop session is
     * `stopSession`, which runs this first.
     */
    readonly stop: (
      sessionId: SessionId,
      summary?: string | null,
    ) => Effect.Effect<void, SessionNotFoundError>;
    /**
     * A person's Stop session (docs/adr/0026, decision 7): `stop`, so the session's work is
     * captured and saved as every stop saves it; then, when no other session in its workspace is
     * running (`stopSessionReach`), every live Service and shell in that workspace stops, and the
     * workspace ends as after its last lease, saved first. When another session is running there,
     * only the session stops. The look comes after the session's own agent has ended, so two
     * Stops at once in one workspace cannot both leave it running. Answers what it found then.
     */
    readonly stopSession: (
      sessionId: SessionId,
      cause: ServiceStopCause,
    ) => Effect.Effect<StopSessionReach, SessionNotFoundError>;
    /** What a Stop session of this session would do now: the read the Stop dialog is built from. */
    readonly stopSessionReach: (
      sessionId: SessionId,
    ) => Effect.Effect<StopSessionReach, SessionNotFoundError>;
    /**
     * The second pane (docs/SESSION-SERVICES.md): a shell PTY in the
     * session's live workspace, beside the agent — same repo, same
     * dependencies, same network. Its process record is a workspace lease;
     * attach through the TTY route with `?process=<id>`.
     */
    readonly openShell: (
      sessionId: SessionId,
      /** Who opened it: in a person-layout executor it runs as them (docs/adr/0016). */
      openedBy?: string,
    ) => Effect.Effect<
      SessionProcess,
      | SessionNotFoundError
      | SessionNotLiveError
      | LegacyBenchReadOnlyError
      | SealantPlatformError
      | EngineRefusal
    >;
    /** Stop one supporting shell process group. Repeating a completed stop is idempotent. */
    readonly stopShell: (
      processId: SessionProcessId,
    ) => Effect.Effect<SessionProcess, ShellProcessNotFoundError>;
    /**
     * The session's screen (ADR 0020): Xvnc on the session's display, as its person, recorded as a
     * `screen` process. Idempotent: a live screen this process started is answered as it is.
     */
    readonly startScreen: (
      sessionId: SessionId,
    ) => Effect.Effect<
      Screen,
      | SessionNotFoundError
      | SessionNotLiveError
      | SealantPlatformError
      | EngineRefusal
      | ScreenDisplaysFullError
      | ScreenNeedsPersonError
    >;
    /**
     * Wake the workspace and start its screen, with no agent process or turn (ADR 0020).
     * Concurrent wakes wait their turn and read the workspace and screen again, starting each once.
     */
    readonly wakeScreen: (
      sessionId: SessionId,
    ) => Effect.Effect<
      void,
      | SessionNotFoundError
      | SessionNotLiveError
      | LegacyBenchReadOnlyError
      | ProjectNotFoundError
      | SealantPlatformError
      | EngineRefusal
      | HarnessStateError
      | SessionLaunchSetupError
      | DotfilesResolveError
      | ScreenDisplaysFullError
      | ScreenNeedsPersonError
    >;
    /** Ends the session's screen for `reason`; one already ended, or never started, is left. */
    readonly stopScreen: (sessionId: SessionId, reason: ScreenEndReason) => Effect.Effect<void>;
    /** The live screen's passwords, held only by the process that started or rekeyed it. */
    readonly screenPasswords: (sessionId: SessionId) => Effect.Effect<ScreenPasswords | null>;
    /**
     * A live screen an earlier process started, signed for again with fresh passwords its person
     * writes over the old, so it keeps running; false when that could not be done.
     */
    readonly rekeyScreen: (sessionId: SessionId) => Effect.Effect<boolean>;
    /** Rename one live supporting shell inside its owning session. */
    readonly renameShell: (
      processId: SessionProcessId,
      label: string,
    ) => Effect.Effect<SessionProcess, ShellProcessNotFoundError | ShellLabelError>;
    /**
     * The person typed into this process's terminal at `typedAt` (G4): a terminal agent that asked
     * for their permission or answer before then has it, so that wait clears; true when one did
     * (`keyAnswers`). A wait that opened after the key stays. Keys in a shell clear nothing.
     */
    readonly personTyped: (processId: SessionProcessId, typedAt: Date) => Effect.Effect<boolean>;
    /**
     * One of the owner's terminals open on a terminal agent, while the scope lasts (SLNT-1235).
     * Once the last one closes, a session taken over from a conversation goes back to being one
     * after a grace, at a turn boundary.
     */
    readonly terminalClient: (
      processId: SessionProcessId,
    ) => Effect.Effect<void, never, Scope.Scope>;
    /**
     * Adopt an already-listening workspace port as a Service
     * (docs/SESSION-SERVICES.md): bind a host listener on the private
     * interfaces and pump each accepted connection over a workspace forward.
     * No supervision, no logs — reachability is the whole observation.
     */
    readonly addService: (
      sessionId: SessionId,
      workspacePort: number,
      name: string | null,
      protocol?: "tcp" | "udp",
      browserScheme?: ServiceBrowserScheme,
    ) => Effect.Effect<
      ServiceView,
      | SessionNotFoundError
      | SessionNotLiveError
      | LegacyBenchReadOnlyError
      | SealantPlatformError
      | EngineRefusal
      | ServiceBindError
    >;
    /**
     * Start and supervise a Service (docs/SESSION-SERVICES.md): a PTY-backed
     * command in the session's workspace with its own record (= its logs),
     * awaited until the declared port answers, then exposed like an adopted
     * Service. Never occupies an agent tool call.
     */
    readonly runService: (
      sessionId: SessionId,
      argv: ReadonlyArray<string>,
      workspacePort: number,
      name: string | null,
      protocol?: "tcp" | "udp",
      browserScheme?: ServiceBrowserScheme,
      /**
       * Who asked: a person runs it as them in a person-layout executor, restarts too (docs/adr/
       * 0016), and their Start lets requests start its preview again (ADR 0017). Mend's when absent.
       */
      cause?: ServiceStartCause,
      /** The client's id for this start; the attempt carries `serviceStartCorrelation(startId)`. */
      startId?: string,
    ) => Effect.Effect<
      ServiceView,
      | SessionNotFoundError
      | SessionNotLiveError
      | LegacyBenchReadOnlyError
      | SealantPlatformError
      | EngineRefusal
      | ServiceBindError
      | ServiceStartError
    >;
    /**
     * The session's declared Services: its worktree's `mend.toml` plus the project's recipes.
     * The file is read beside the worktree when this deployment co-locates it, else from the
     * session's live workspace (capture mode); with no live workspace there the file is not
     * observable and only the project's recipes answer.
     */
    readonly listServiceRecipes: (
      sessionId: SessionId,
    ) => Effect.Effect<
      ReadonlyArray<ServiceRecipe>,
      | SessionNotFoundError
      | ProjectNotFoundError
      | RecipeFileError
      | SealantPlatformError
      | EngineRefusal
    >;
    /**
     * The same file read whole (ADR 0017, delivery 9): the recipes that list, each refused one
     * with the key it names, the keys this Mend ignores, and `[preview]`.
     */
    readonly serviceDeclarations: (
      sessionId: SessionId,
    ) => Effect.Effect<
      ServiceDeclarations,
      | SessionNotFoundError
      | ProjectNotFoundError
      | RecipeFileError
      | SealantPlatformError
      | EngineRefusal
    >;
    /**
     * Resolve and launch a declared recipe on the server so its provenance cannot be forged,
     * after the recipes it `depends` on; a dependency already live in this session is reused. A
     * dependency that fails or never answers stops the plan; the ones already started keep running.
     */
    readonly runServiceRecipe: (
      sessionId: SessionId,
      name: string,
      /**
       * Who asked: a person runs it as them in a person-layout executor, restarts too (docs/adr/
       * 0016), and their Start lets requests start its preview again (ADR 0017).
       */
      cause: ServiceStartCause,
      /** The client's id for this start; the attempt carries `serviceStartCorrelation(startId)`. */
      startId?: string,
      /** Run `[setup]` even where it already succeeded for its fingerprint. */
      options?: { readonly setupAgain?: boolean },
    ) => Effect.Effect<
      ServiceView,
      | SessionNotFoundError
      | SessionNotLiveError
      | LegacyBenchReadOnlyError
      | SealantPlatformError
      | EngineRefusal
      | ServiceBindError
      | ServiceStartError
      | ServiceStartUnderWayError
    >;
    /**
     * Where a recipe start stands, by the start id its client sent: each recipe of its plan, and
     * how it ended. Null for an id this server has no start under (an older start, a restart).
     */
    readonly serviceStartProgress: (
      sessionId: SessionId,
      startId: string,
    ) => Effect.Effect<ServiceStartProgress | null, SessionNotFoundError>;
    /**
     * Append a process attempt while preserving the stable Service and forward. A person's restart
     * lets requests start its preview again.
     */
    readonly restartService: (
      serviceId: ServiceId,
      cause: ServiceStartCause,
    ) => Effect.Effect<
      ServiceView,
      | ServiceNotFoundError
      | SealantPlatformError
      | EngineRefusal
      | ServiceStartError
      | ServiceBindError
    >;
    /** Stop only the still-selected idle attempt, preserving person controls and active work. */
    readonly stopIdlePreview: (
      previewId: PreviewId,
      attemptId: SessionProcessId,
      idleMs: number,
      beforeStop: Effect.Effect<void>,
    ) => Effect.Effect<boolean>;
    /**
     * Stop a Service: end its current attempt, close its forward, release its lease. A Stop by a
     * person (`previewControlDecider`) records first that they stopped its preview, whatever the
     * close then observes.
     */
    readonly stopService: (
      serviceId: ServiceId,
      cause: ServiceStopCause,
    ) => Effect.Effect<ServiceView, ServiceNotFoundError>;
    /**
     * Stop every live Service of the session — the action beside a stopped agent whose Services
     * keep the workspace up (docs/SESSION-SERVICES.md). Each goes as `stopService` goes; once
     * nothing is live the workspace ends as after any last lease. Answers how many it stopped.
     */
    readonly stopServices: (
      sessionId: SessionId,
      cause: ServiceStopCause,
    ) => Effect.Effect<number, SessionNotFoundError>;
    /**
     * A Stop by name that finds no live Service: it ends each start under way in the session that
     * would start `name`, its setup or a dependency included, before that Service has a row. A
     * person's Stop holds on the preview of the Service a start would have started, as
     * `stopService` does. Answers how many it ended.
     */
    readonly stopServiceStarts: (
      sessionId: SessionId,
      name: string,
      cause: ServiceStopCause,
    ) => Effect.Effect<number, SessionNotFoundError>;
    /**
     * Start a stopped preview's Service for a request to it (ADR 0017): its source attempt's
     * command (or its current recipe through setup and dependencies), as its last starter.
     * Co-located workspaces can restart without an agent; capture-backed ones must already be live.
     * Starts once per (preview, revision, source). Answers its attempt once it answered or left
     * `starting`; a start that was accepted keeps going after the caller's deadline.
     */
    readonly ensurePreviewRunning: (
      request: PreviewStartRequest,
      /**
       * Runs only when this request is the one that claims a new launch, inside the permit and the
       * launch's scope: what it holds lasts the launch, and its failure starts nothing.
       */
      claim: Effect.Effect<void, PreviewStartDeclined, Scope.Scope>,
    ) => Effect.Effect<SessionProcessId, PreviewStartRefused | PreviewStartDeclined>;
    /**
     * After a turn that changed the worktree (ADR 0017, "After the agent is done"): start the
     * worktree's `[preview]` Service from the file if nothing runs it, as the turn's sender (else
     * whoever last started it). A preview already running is left alone unless its recipe's
     * launch changed, which starts it again from the file, as the same person. Under the
     * lifecycle permit, just before the Service's attempt begins, the start is admitted again:
     * `hold` still holds, no person's Stop, nothing else running the preview. Answers once the
     * start ended, however it ended; a call for a turn whose start is under way in this process
     * follows that start, by its start id, to the same end.
     */
    readonly preparePreview: (
      sessionId: SessionId,
      turnId: AgentTurnId,
      hold: PreviewPreparationHold,
    ) => Effect.Effect<
      PreviewPrepared,
      SessionNotFoundError | ProjectNotFoundError | SealantPlatformError | EngineRefusal
    >;
    /**
     * Rejoin a session as a continuous piece of work — harness- and
     * machine-agnostic. Same worktree, same change, same conversation: the
     * fresh workspace restores the saved harness state (a claude resume is
     * NATIVE, memory intact); resuming WITH a different harness carries the
     * conversation across as a distilled opening prompt (text is the
     * interchange format — native state never crosses harnesses).
     */
    readonly resumeSession: (
      sessionId: SessionId,
      harness: string | null,
      fresh?: boolean,
    ) => Effect.Effect<
      Session,
      | SessionNotFoundError
      | SessionNotLiveError
      | LegacyBenchReadOnlyError
      | ProjectNotFoundError
      | SessionResumeRefusedError
      | SealantPlatformError
      | EngineRefusal
      | HarnessStateError
      | SessionLaunchSetupError
      | DotfilesResolveError
    >;
    /**
     * Restore a stopped workspace with an attachable wake shell, no agent or turn.
     * A live workspace is reused. Concurrent launches refuse with `session_starting`.
     * Wake shells do not hold the idle stop; `runsAs` defaults to the session owner.
     */
    readonly wakeWorkspace: (
      sessionId: SessionId,
      options: {
        readonly reason: "screen" | "preview" | "rollback" | "files" | "git";
        readonly runsAs?: string;
      },
    ) => Effect.Effect<
      Session,
      | SessionNotFoundError
      | SessionNotLiveError
      | LegacyBenchReadOnlyError
      | ProjectNotFoundError
      | SealantPlatformError
      | EngineRefusal
      | HarnessStateError
      | SessionLaunchSetupError
      | DotfilesResolveError
    >;
    /** Hold a never-launched session with its owner's ordinary shell. */
    readonly holdWorkspace: (
      sessionId: SessionId,
      slot: LaunchSlot,
    ) => Effect.Effect<
      Session,
      | HoldUnsupportedError
      | SessionNotFoundError
      | SessionNotLiveError
      | LegacyBenchReadOnlyError
      | ProjectNotFoundError
      | SealantPlatformError
      | EngineRefusal
      | HarnessStateError
      | SessionLaunchSetupError
      | DotfilesResolveError
    >;
    /**
     * One observation pass for external agents: a coding agent the user runs by hand (mend
     * shell, SSH, editor terminal) writes into the harness home, and fresh transcript writes —
     * on disk, or in the worktree's head capture — become observed `agent-external` process
     * rows, ended again when the writes go quiet. Runs on its own heartbeat; exposed for
     * deterministic ticks.
     */
    readonly observeExternalAgents: () => Effect.Effect<void>;
    /**
     * Capture mode's lease reaper tick (ADR-0002 "Replacement and pickup"): an expired lease
     * whose executor the platform no longer answers for settles its session honestly; a live
     * lease past the replacement age is replaced. A no-op under the co-located store; runs on
     * its own 10 s heartbeat, exposed for deterministic ticks.
     */
    readonly reapCaptureLeases: () => Effect.Effect<void>;
    /**
     * The owner's "discard unsaved and stop" (docs/adr/0002, "Stop drains, then terminates"):
     * the one act that ends a workspace while captures are still pending. Only for a session
     * with a drain under way (`NothingUnsavedError` otherwise); the caller confirms and audits.
     */
    readonly discardUnsavedAndStop: (
      sessionId: SessionId,
      /** Who discarded it (the owner's display name), kept on the session's line. */
      discardedBy?: string | null,
    ) => Effect.Effect<
      CaptureDiscardResult,
      SessionNotFoundError | NothingUnsavedError | SealantPlatformError | EngineRefusal
    >;
    /**
     * Capture mode: read the session's running executor's capture status (nothing flushed) and
     * record it — a snap that is failing reads `capture failing since … · <error>` on every
     * surface. At most once per `statusMinInterval` per session; skipped outside capture mode,
     * for a session that does not hold its worktree, and while a drain runs. The reaper does the
     * same on its own every `statusInterval`; this is the read a client's view asks for. Returns
     * at once; the read runs in the engine's scope.
     */
    readonly refreshCaptureStatus: (sessionId: SessionId) => Effect.Effect<void>;
    /**
     * Capture mode: flush the session's own executor and answer what it still holds, recorded on
     * the session. Null outside capture mode, when the session does not hold its worktree, or
     * when nobody answered.
     */
    readonly readCaptures: (
      sessionId: SessionId,
    ) => Effect.Effect<CaptureReading | null, SessionNotFoundError>;
    /**
     * Remove the session row once its workspace has gone: at once when it has no workspace or
     * the platform already ended it (`removed`); otherwise the request is recorded and the sweep
     * removes the row after the workspace goes — after its drain, in capture mode (`pending`).
     */
    readonly removeWhenStopped: (
      sessionId: SessionId,
    ) => Effect.Effect<"removed" | "pending", SessionNotFoundError>;
    /**
     * Everything a person who lost access left running, ended (mend#558 review, P1-1 and P1-2):
     * their agents, shells and Services in every executor, joined ones included, and every
     * executor they created retired through the normal Stop and capture path, the sessions of
     * others working in it stopped first with words telling them to start their own. A process
     * the platform would not close stays recorded live and is tried again; `remaining` counts
     * what was still live after the last try.
     */
    /**
     * Every live session checked against `accessStopReason`: what a member's removal left running,
     * after a restart too, and a joiner who can no longer see the project, are stopped; a session
     * in its owner's own executor never stops for a visibility change. Runs at boot and once a
     * minute. `stopped` counts what ended; `refused`, what the platform would not close.
     */
    readonly reconcileAccess: () => Effect.Effect<{
      readonly stopped: number;
      readonly refused: number;
      readonly retired: ReadonlyArray<SealantWorkspaceId>;
    }>;
    readonly windDownPerson: (
      userId: string,
      organizationId: OrganizationId,
    ) => Effect.Effect<{
      readonly stopped: number;
      readonly retired: ReadonlyArray<SealantWorkspaceId>;
      readonly remaining: number;
    }>;
    /**
     * Capture mode: what still holds the worktree's durable identity (`CaptureHold`). A removal
     * that deletes rows goes only when this is empty — once every drain saved and every executor
     * was observed ended — or after the owner's "discard unsaved and stop". Empty co-located.
     */
    readonly captureHolds: (worktreeId: WorktreeId) => Effect.Effect<ReadonlyArray<CaptureHold>>;
    /**
     * The session's conversation as the canonical record — read LIVE from the
     * running workspace's harness state (or from the store once settled).
     * The chat surfaces render this; the terminal stays the raw view.
     */
    readonly transcript: (sessionId: SessionId) => Effect.Effect<
      {
        readonly sourceHarness: string;
        readonly events: ReadonlyArray<TranscriptEntry>;
      },
      SessionNotFoundError
    >;
    /**
     * The migration of a worktree's old shared home (docs/adr/0016, decision 14): its memory
     * credited server-side from the worktree's last `shared`-layout capture once the worktree runs
     * per person (final), else from its head (provisional, run again later). Reads a capture and
     * records; moves nothing and execs nothing. Runs off every launch path; exposed for
     * deterministic runs. Null outside capture mode, or while another run of it is under way.
     */
    readonly migratePreReleaseMemory: (
      worktreeId: WorktreeId,
    ) => Effect.Effect<PreReleaseMigrationRecord | null, PreReleaseMigrationError>;
    /**
     * One pass over every live `shared` executor (decision 14): marked to retire when its
     * worktree's next launch would be `person`, and replaced on its own once nothing would stop
     * that anyone would miss and its final flush is saved. With `MEND_HARNESS_LAYOUT=shared` it does
     * nothing. Runs on its own heartbeat; exposed for deterministic ticks.
     */
    readonly sweepRetirements: () => Effect.Effect<void>;
    /**
     * Whether a steered turn in this session runs as its sender, on their own login, in the
     * neutral context (docs/adr/0016, decisions 6 and 13): its worktree runs each person as
     * themselves. With the flag off and nothing recorded, false with no read.
     */
    readonly steersPerPerson: (session: Session) => Effect.Effect<boolean>;
    /**
     * Whether any worktree may run per person (the flag on, or a layout recorded), from memory:
     * false means the API reads sessions without the per-person columns (live people, the
     * retirement), at no cost.
     */
    readonly personLayoutPossible: () => Effect.Effect<boolean>;
    /** What the migration of the worktree's old shared home recorded; null when it never ran. */
    readonly preReleaseMemory: (worktreeId: WorktreeId) => Effect.Effect<PreReleaseMemory | null>;
    /** The session's executor's retirement, as `viewer` may act on it; null when none. */
    readonly workspaceRetirement: (
      sessionId: SessionId,
      viewer: string,
    ) => Effect.Effect<WorkspaceRetirement | null, SessionNotFoundError>;
    /**
     * "Replace this workspace now" (decision 14): the change's owner ends the executor's terminal
     * sessions (resumable), shells, Services, containers and processes Mend did not start, after a
     * saved final flush, and the worktree's next launch runs per person. Refused while an agent's
     * turn or background work is in flight. Returns once the replacement is under way.
     */
    readonly replaceWorkspaceNow: (
      sessionId: SessionId,
      actor: string,
      /** The `fingerprint` of the retirement the owner was shown: nothing else is ended. */
      seen: string,
    ) => Effect.Effect<void, SessionNotFoundError | WorkspaceReplaceRefusedError>;
  }
>()("@mend/sessions/SessionEngine") {}
