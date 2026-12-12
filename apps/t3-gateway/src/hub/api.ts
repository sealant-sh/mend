import type { McpAppRef } from "@mend/domain/workbench";
import type { InteractionMode } from "@mend/domain/workbench";
import type {
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ArchivedShellStreamItem,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadProjection,
  OrchestrationV2DomainEvent,
  ServerSettings,
  OrchestrationV2ArchivedShellSnapshot,
  ProjectScript,
  Project,
  OrchestrationMessageContext,
  ModelSelection,
  OrchestrationV2Run,
} from "@mend/t3-contracts";
import type {
  ServerUpsertKeybindingInput,
  ResolvedKeybindingsConfig,
  KeybindingsConfigError,
  ServerRemoveKeybindingInput,
} from "@mend/t3-contracts";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import type { GatedMend } from "../device-gate.ts";
import type { SubscriberFellBehind } from "../fanout.ts";
import type { MessageImage } from "../images.ts";
import type { LifecycleChange } from "../lifecycle.ts";
import type { MendRequestResponse } from "../mend-client.ts";
import type { MendProject } from "../mend-workbench.ts";
import type {
  KeptSettings,
  ModelPreferencesPatch,
  ModelPreferencesTooLarge,
} from "../model-preferences.ts";
import type { PersonPreferencesPatch, PersonSettingsTooLarge } from "../person-settings.ts";
import type { PullRequestLinkCommand } from "../pull-request-links.ts";
import type * as Queueing from "../queue.ts";
import type { RecordedUsage } from "../recorded-usage.ts";
import type { RemovalKept } from "../removal.ts";
import type { WorkspaceSkills } from "../skills.ts";
import type { BearerSession, GatewayStateError, ThreadLaunchOptions } from "../state.ts";
import type * as Steering from "../steering.ts";
import type { Terminals } from "../terminals.ts";
import type { ThreadFinder } from "../thread-find.ts";
import type { WorktreeSetups } from "../worktree-setup.ts";
import type { ThreadCommandFailure, HubReadError, ThreadCommandRefused } from "./errors.ts";

/** A shell change after the snapshot. */
export type ShellDelta = Exclude<
  OrchestrationV2ShellStreamItem,
  { readonly kind: "snapshot" } | { readonly kind: "synchronized" }
>;

/** A change of the archived shell after its snapshot. */
export type ArchivedShellDelta = Exclude<
  OrchestrationV2ArchivedShellStreamItem,
  { readonly kind: "snapshot" }
>;

export interface ShellSubscription {
  /**
   * The shell as of subscribing, or, for a client resuming after a sequence the hub still covers,
   * only what changed after it (`replay.ts`). Every later change arrives in `changes`.
   */
  readonly start:
    | { readonly kind: "snapshot"; readonly snapshot: OrchestrationV2ShellSnapshot }
    | { readonly kind: "replay"; readonly deltas: ReadonlyArray<ShellDelta> };
  /** Fails with `SubscriberFellBehind` when the subscriber cannot keep up (`fanout.ts`). */
  readonly changes: Stream.Stream<ShellDelta, SubscriberFellBehind>;
}

/** One thread as of a sequence. */
export interface ThreadSnapshot {
  readonly snapshotSequence: number;
  readonly projection: OrchestrationV2ThreadProjection;
}

/**
 * A thread change after the snapshot: an entity upsert, or a fresh snapshot when something the
 * client holds went away (a snapshot is a legal reset).
 */
export type ThreadChange =
  | {
      readonly kind: "event";
      readonly sequence: number;
      readonly event: OrchestrationV2DomainEvent;
    }
  | ({ readonly kind: "snapshot" } & ThreadSnapshot);

export interface ThreadSubscription {
  /** The thread in full, or what changed after the sequence the client resumed after. */
  readonly start:
    | { readonly kind: "snapshot"; readonly snapshot: ThreadSnapshot }
    | { readonly kind: "replay"; readonly changes: ReadonlyArray<ThreadChange> };
  /** Fails with `SubscriberFellBehind` when the subscriber cannot keep up (`fanout.ts`). */
  readonly changes: Stream.Stream<ThreadChange, SubscriberFellBehind>;
}

export interface PersonHub {
  /** Stop a visible native task as this bearer, leaving provider confirmation to the record. */
  readonly stopNativeTask: (
    session: BearerSession,
    threadId: string,
    subagentId: string,
    runId?: string,
  ) => Effect.Effect<number, ThreadCommandFailure>;
  /** Resolve a visible thread alias before an app callback reaches Mend. */
  readonly sessionIdForThread: (threadId: string) => Effect.Effect<string | null, HubReadError>;
  /** Resolve an attachment only from this person's visible captured references. */
  readonly mcpAppOf: (attachmentId: string) => Effect.Effect<McpAppRef | null, HubReadError>;
  /** The shell now, once the hub has read Mend at least once. */
  readonly shellSnapshot: Effect.Effect<OrchestrationV2ShellSnapshot, HubReadError>;
  /** Visible recorded turns, with payer identity retained for the usage summary's filter. */
  readonly recordedUsage: Effect.Effect<ReadonlyArray<RecordedUsage>, HubReadError>;
  /**
   * The shell now, or what changed after `afterSequence` when the hub still covers it, and its
   * changes from here, for as long as the scope lasts.
   */
  readonly subscribeShell: (
    afterSequence: number | undefined,
  ) => Effect.Effect<ShellSubscription, HubReadError, Scope.Scope>;
  /**
   * A signal each time what t3code shows of the person's providers may have changed: Mend's
   * `accounts` pointer on their event stream, or the stream reconnecting (it may have missed one),
   * so their logins are read again (review R650-3), a workspace's skills read again (`skills`),
   * or a change to the models used in their visible threads (`models`).
   */
  readonly providerChanges: Effect.Effect<
    Stream.Stream<"accounts" | "skills" | "models", SubscriberFellBehind>,
    never,
    Scope.Scope
  >;
  /**
   * Reads again the skills Mend delivers to a session at `cwd` (a thread's worktree or a project's
   * root) and keeps them for the providers t3code is shown; null when the cwd is none of the
   * person's.
   */
  readonly refreshSkillsAt: (
    deviceToken: string,
    cwd: string,
  ) => Effect.Effect<WorkspaceSkills | null, HubReadError>;
  /** Every workspace's skills as last read, for the providers t3code is shown. */
  readonly workspaceSkills: () => ReadonlyArray<WorkspaceSkills>;
  /** Harness to the model IDs in this person's active and archived threads. */
  readonly threadModels: () => ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * The person's t3code server settings: t3code's defaults with the model preferences the gateway
   * keeps for them (`model-preferences.ts`).
   */
  readonly settings: (session: BearerSession) => Effect.Effect<KeptSettings, GatewayStateError>;
  /** Applies a model preferences patch for the person; their sockets hear the settings after it. */
  readonly updateModelPreferences: (
    session: BearerSession,
    patch: ModelPreferencesPatch,
  ) => Effect.Effect<ServerSettings, GatewayStateError | ModelPreferencesTooLarge>;
  /** Keeps supported client preferences and publishes them to this person's other devices. */
  readonly updatePersonPreferences: (
    session: BearerSession,
    patch: PersonPreferencesPatch,
  ) => Effect.Effect<ServerSettings, GatewayStateError | PersonSettingsTooLarge>;
  /** Native shortcut edits affect only this person, across their paired clients. */
  readonly upsertKeybinding: (
    session: BearerSession,
    input: ServerUpsertKeybindingInput,
    path: string,
  ) => Effect.Effect<ResolvedKeybindingsConfig, GatewayStateError | KeybindingsConfigError>;
  /** Removes a custom shortcut and restores any native defaults for its command. */
  readonly removeKeybinding: (
    session: BearerSession,
    input: ServerRemoveKeybindingInput,
  ) => Effect.Effect<ResolvedKeybindingsConfig, GatewayStateError>;
  /** The person's settings now, then again each time one of their clients changes them. */
  readonly subscribeSettings: (
    session: BearerSession,
  ) => Effect.Effect<
    Stream.Stream<KeptSettings, SubscriberFellBehind>,
    GatewayStateError,
    Scope.Scope
  >;
  /** The person's archived threads, as `orchestration.getArchivedShellSnapshot` answers. */
  readonly archivedShell: Effect.Effect<OrchestrationV2ArchivedShellSnapshot, HubReadError>;
  /** The archived threads now and their changes from here (`subscribeArchivedShell`). */
  readonly subscribeArchivedShell: Effect.Effect<
    {
      readonly snapshot: OrchestrationV2ArchivedShellSnapshot;
      readonly changes: Stream.Stream<ArchivedShellDelta, SubscriberFellBehind>;
    },
    HubReadError,
    Scope.Scope
  >;
  /** Whether Mend has refused this device token: the device was revoked. */
  readonly isRefused: (token: string) => boolean;
  /** Completes once Mend refuses this device token; a socket holding it closes then. */
  readonly refusal: (token: string) => Effect.Effect<void>;
  /** Mend's client for this person's calls, gated: a 401 refuses the token used. */
  readonly mend: GatedMend;
  /** One thread in full, or null when the person has no such thread. */
  readonly threadSnapshot: (threadId: string) => Effect.Effect<ThreadSnapshot | null, HubReadError>;
  readonly threadFinder: ThreadFinder;
  /**
   * One thread in full and its changes from here; the hub keeps its items current while any
   * subscription lasts. Null when the person has no such thread.
   */
  readonly subscribeThread: (
    threadId: string,
    afterSequence?: number,
  ) => Effect.Effect<ThreadSubscription | null, HubReadError, Scope.Scope>;
  /**
   * Publishes the created project into this person's shell before returning; fails, naming the
   * project Mend created, when the shell cannot hold it in time.
   */
  readonly createProject: (
    session: BearerSession,
    request: ProjectCreationRequest,
  ) => Effect.Effect<MendProject, ThreadCommandFailure>;
  /** Read a changed project back from Mend and publish its current shell. */
  readonly refreshProject: (projectId: string) => Effect.Effect<void, HubReadError>;
  /** What a t3code client may do to a thread, each answering the hub's sequence after it. */
  readonly commands: ThreadCommands;
  /**
   * Keeps the images a client attaches to a message (`assets.persistChatAttachments`) until the
   * message is sent; answers each as the message will carry it.
   */
  readonly persistImages: (input: {
    readonly threadId: string;
    readonly messageId: string;
    readonly uploads: ReadonlyArray<{
      readonly name: string;
      readonly mimeType: string;
      readonly sizeBytes: number;
      readonly dataUrl: string;
    }>;
  }) => Effect.Effect<ReadonlyArray<MessageImage>, ThreadCommandRefused>;
  /** Stores a completed signed image upload in the same image store, pending its first message. */
  readonly persistUploadedImage: (
    input: MessageImage & {
      readonly bytes: Uint8Array;
    },
  ) => Effect.Effect<void, ThreadCommandRefused>;
  /** Cancels an unclaimed signed upload; references already admitted to a thread stay intact. */
  readonly deleteUploadedImage: (imageId: string) => Effect.Effect<void, ThreadCommandRefused>;
  /**
   * The unified diff of a thread from the end of turn `fromTurnCount` (0: where its first turn
   * started) to the end of turn `toTurnCount`, from the worktree's checkpoint chain, read as the
   * person (`turn-checkpoints.ts`).
   */
  readonly turnDiff: (input: {
    readonly session: BearerSession;
    readonly threadId: string;
    readonly fromTurnCount: number;
    readonly toTurnCount: number;
    readonly ignoreWhitespace: boolean;
  }) => Effect.Effect<string, ThreadCommandFailure>;
  /** The person's terminals, Mend's shells reached over `/api/tty` (`terminals.ts`). */
  readonly terminals: Terminals;
  /** How each new worktree's preparation goes, by t3code thread id (`worktree-setup.ts`). */
  readonly worktreeSetups: Pick<WorktreeSetups, "stream" | "cancel">;
  /**
   * Keeps the project actions the person saved for one of their projects (t3code's
   * `projectScriptOverrides`), or lets go of them for null, and shows them as the project's scripts.
   */
  readonly saveProjectScripts: (
    projectId: string,
    scripts: ReadonlyArray<ProjectScript> | null,
  ) => Effect.Effect<void, ThreadCommandFailure>;
  /** One of the person's images, or null when it is not theirs. */
  readonly imageOf: (imageId: string) => MessageImage | null;
  /**
   * The change of the thread whose worktree is at `worktreePath` (what t3code's review calls its
   * `cwd`), or null when no thread of the person's is there or its worktree has no change yet.
   */
  readonly changeOfWorktree: (
    worktreePath: string,
  ) => Effect.Effect<WorktreeChange | null, HubReadError>;
  /**
   * What a t3code `cwd` is in Mend: a thread's worktree (its session), or a project's store path
   * (the project alone, read at its default branch). Null when it is neither of the person's.
   */
  readonly locationOf: (cwd: string) => Effect.Effect<CwdLocation | null, HubReadError>;
  /**
   * Where an absolute path is in one of the person's threads' worktrees, or null when it is in
   * none of them.
   */
  readonly worktreeFileOf: (
    path: string,
    threadId?: string,
  ) => Effect.Effect<WorktreeFile | null, HubReadError>;
  /**
   * Removes the worktree at `path` of the project at `cwd` in Mend (`vcs.removeWorktree`, sent once
   * t3code deleted its last thread), never with force: Mend's refusals stand. A worktree Mend no
   * longer has is removed already.
   */
  readonly removeWorktree: (input: {
    readonly session: BearerSession;
    readonly cwd: string;
    readonly path: string;
  }) => Effect.Effect<void, RemovalKept | HubReadError>;
  /**
   * Removes the project in Mend (`project.delete`), which has no force. Answers the project as
   * t3code's own server does, deleted, once the shell no longer holds it.
   */
  readonly removeProject: (input: {
    readonly session: BearerSession;
    readonly projectId: string;
  }) => Effect.Effect<Project, RemovalKept | HubReadError>;
}

export interface WorktreeFile {
  readonly projectId: string;
  /** A thread working in the worktree, to list its files by. */
  readonly sessionId: string;
  readonly worktreeId: string;
  /** From the worktree's top, `""` for the top itself. */
  readonly relativePath: string;
  /** As on `CwdLocation`: what was read of the worktree's files before it moved is stale. */
  readonly workspaceMutation: string | null;
}

export interface CwdLocation {
  readonly projectId: string;
  /** The thread's session; null for the project's own root. */
  readonly sessionId: string | null;
  /** The thread's worktree's change, when it has one. */
  readonly changeId: string | null;
  /** The thread's branch, or the project's default branch for its root. */
  readonly branch: string;
  readonly defaultBranch: string;
  /** What the worktree is based on, when Mend recorded it. */
  readonly baseRef: string | null;
  /** Whether the project came from a remote (its origin). */
  readonly hasOrigin: boolean;
  /** The thread's worktree; null for the project's root. */
  readonly worktreeId: string | null;
  /**
   * The last command or file change to finish in an open thread of the worktree, as t3code's
   * `workspaceMutationId` marks it: what was read of the worktree's files before it moved is stale.
   */
  readonly workspaceMutation: string | null;
}

export interface WorktreeChange {
  readonly changeId: string;
  /** The ref the worktree was based on, when Mend recorded one. */
  readonly baseRef: string | null;
}

/**
 * The person's device tokens the hub reads with: any of them speaks for the same person. A token
 * Mend refuses (a 401, or a revocation the hub checks for) ends everything held with it.
 */
export interface PersonTokens {
  /** A token Mend has not refused yet, or null when every known one was refused. */
  readonly current: () => string | null;
  /** Every token of the person the gateway holds and Mend has not refused. */
  readonly live: () => ReadonlyArray<string>;
  /** Mend refused this token: the device was revoked. Ends its sockets and bearer sessions. */
  readonly refuse: (token: string) => Effect.Effect<void>;
  readonly isRefused: (token: string) => boolean;
  /** Completes once the token is refused. */
  readonly refusal: (token: string) => Effect.Effect<void>;
  /** Completes once every token of the person the gateway holds was refused. */
  readonly noneLeft: Effect.Effect<void>;
}

export interface ThreadCommands {
  /** Save child context for the parent's next ordinary message without starting a run. */
  readonly mergeBack: (input: {
    readonly session: BearerSession;
    readonly commandId: string;
    readonly sourceThreadId: string;
    readonly targetThreadId: string;
    readonly sourcePoint: import("@mend/t3-contracts").OrchestrationV2ThreadForkSourcePoint;
  }) => Effect.Effect<number, ThreadCommandFailure>;
  readonly rollback: (input: {
    readonly session: BearerSession;
    readonly commandId: string;
    readonly threadId: string;
    readonly scopeId: string;
    readonly checkpointId: string;
    readonly restoreFiles?: boolean;
  }) => Effect.Effect<number, ThreadCommandFailure>;
  readonly fork: (input: {
    readonly session: BearerSession;
    readonly commandId: string;
    readonly sourceThreadId: string;
    readonly targetThreadId: string;
    readonly sourcePoint: import("@mend/t3-contracts").OrchestrationV2ThreadForkSourcePoint;
    readonly title?: string | undefined;
  }) => Effect.Effect<number, ThreadCommandFailure>;

  /** `queued-message.promote-to-steer`: a queued message steers the target run's turn. */
  readonly promote: (input: {
    readonly session: BearerSession;
    readonly threadId: string;
    readonly queuedRunId: string;
    readonly targetRunId: string;
  }) => Effect.Effect<number, ThreadCommandFailure>;
  /**
   * A message for the thread. The gateway queues it and sends it once no turn is open: as a turn
   * of the live agent, or, when the agent has stopped (the idle stop), as the opening turn of a
   * protocol launch on the options the session last recorded, so it comes back as it was.
   */
  readonly send: (input: {
    readonly session: BearerSession;
    readonly threadId: string;
    readonly commandId: string;
    readonly messageId: string;
    readonly text: string;
    readonly context?: OrchestrationMessageContext | undefined;
    /** Images kept with `persistImages`, by id. */
    readonly imageIds: ReadonlyArray<string>;
    /**
     * The model selection the message carries: a model or effort changed on the picker is kept
     * for its next new turn, the Fast tier or another provider is refused (`model-options.ts`).
     */
    readonly modelSelection?: ModelSelection | undefined;
    /** As the client sent them: `deliveryOf` decides, under the lock, whether it steers. */
    readonly dispatchMode: Steering.DispatchMode;
    readonly deliveryIntent?: Steering.DeliveryIntent;
    readonly sourcePlanRef?: NonNullable<OrchestrationV2Run["sourcePlanRef"]>;
  }) => Effect.Effect<number, ThreadCommandFailure>;
  /** Interrupts a running run, or takes back a queued one; `holdQueue` holds what is queued. */
  readonly interrupt: (input: {
    readonly session: BearerSession;
    readonly threadId: string;
    readonly runId: string;
    readonly holdQueue: boolean;
  }) => Effect.Effect<number, ThreadCommandFailure>;
  readonly cancelQueued: (
    threadId: string,
    runId: string,
  ) => Effect.Effect<number, ThreadCommandFailure>;
  /** Resumes a held queue (`queue.resume`). */
  readonly resumeQueue: (threadId: string) => Effect.Effect<number, ThreadCommandFailure>;
  /**
   * Sends a waiting message first and resumes the queue (`queued-run.start`), refused unless the
   * thread is stopped, as on t3code's server.
   */
  readonly startQueued: (
    threadId: string,
    runId: string,
  ) => Effect.Effect<number, ThreadCommandFailure>;
  /** New text for a message still waiting in the gateway's queue (`queued-run.edit`). */
  readonly editQueued: (
    threadId: string,
    runId: string,
    text: string,
    imageIds?: ReadonlyArray<string>,
    context?: OrchestrationMessageContext,
  ) => Effect.Effect<number, ThreadCommandFailure>;
  /** Moves a waiting message before another, or last (`queued-run.reorder`). */
  readonly reorderQueued: (
    threadId: string,
    runId: string,
    beforeRunId: string | null,
  ) => Effect.Effect<number, ThreadCommandFailure>;
  readonly respond: (input: {
    readonly session: BearerSession;
    readonly threadId: string;
    readonly requestId: string;
    readonly response: MendRequestResponse;
  }) => Effect.Effect<number, ThreadCommandFailure>;
  /**
   * A new thread (`orchestration.launchThread`): a Mend session the sender owns, in a new
   * worktree or one they join, launched in protocol mode on what the launch names. Its opening
   * message goes through the queue like any other, so it is sent as an exact turn once the agent
   * runs. A retry of the same command is the same thread.
   */
  readonly launch: (input: ThreadLaunch) => Effect.Effect<LaunchedThreadId, ThreadCommandFailure>;
  /**
   * `prepared-run.retry`: prepares again the worktree of an opening message whose preparation
   * failed, then sends the message as a launch's would be.
   */
  readonly retryPreparation: (input: {
    readonly session: BearerSession;
    readonly threadId: string;
    readonly runId: string;
  }) => Effect.Effect<number, ThreadCommandFailure>;
  /** The session's name in Mend (`thread.metadata.update` with a title). Mend lets only its owner. */
  /** Acknowledge T3 metadata only when it matches the checkout already observed by Mend. */
  readonly confirmBranch: (input: {
    readonly session: BearerSession;
    readonly threadId: string;
    readonly branch: string;
    readonly worktreePath?: string | null;
    readonly expectedBranch?: string | null;
  }) => Effect.Effect<number, ThreadCommandFailure>;
  readonly rename: (input: {
    readonly session: BearerSession;
    readonly threadId: string;
    readonly title: string;
  }) => Effect.Effect<number, ThreadCommandFailure>;
  /**
   * Stops the session (`provider-session.detach`, which t3code sends before a delete): its agent
   * and workspace stop; what is still queued is held, so nothing relaunches it unasked.
   */
  readonly stop: (input: {
    readonly session: BearerSession;
    readonly threadId: string;
  }) => Effect.Effect<number, ThreadCommandFailure>;
  /**
   * After the person settled the thread (`thread.settle`): stops its session, as `stop` does, when
   * they chose that in Mend (Settings → Sessions, `stopSessionOnSettle`), the session runs, and its
   * agent is not working: no turn open, no message on its way, no worktree being prepared. It runs
   * on its own after the settle is answered; what it finds never changes the settle, and a failure
   * is logged.
   */
  readonly stopAfterSettle: (input: {
    readonly session: BearerSession;
    readonly threadId: string;
  }) => Effect.Effect<void>;
  /**
   * Deletes the session in Mend (`thread.delete`), stopping it first when Mend says it is live.
   * Its worktree and change stay, as they do for every session Mend removes.
   */
  readonly remove: (input: {
    readonly session: BearerSession;
    readonly threadId: string;
  }) => Effect.Effect<number, ThreadCommandFailure>;
  /** Persist an actor's next-turn interaction without touching the provider. */
  readonly setInteractionMode: (input: {
    readonly session: BearerSession;
    readonly threadId: string;
    readonly commandId: string;
    readonly interactionMode: InteractionMode;
  }) => Effect.Effect<number, ThreadCommandFailure>;
  /**
   * The permission mode for the person's next new turn (`thread.runtime-mode.set`). Active
   * turns keep their captured policy; new turns apply the choice without restarting the process.
   */
  readonly setNextMode: (input: {
    readonly session: BearerSession;
    readonly threadId: string;
    readonly mode: "bypass" | "ask";
  }) => Effect.Effect<number, ThreadCommandFailure>;
  /**
   * The model and options picked for the thread (`thread.model-selection.set`), weighed as a
   * message's are: a model or effort waits for the agent's next start, and the thread says so.
   */
  readonly setNextSelection: (input: {
    readonly session: BearerSession;
    readonly threadId: string;
    readonly modelSelection: ModelSelection;
  }) => Effect.Effect<number, ThreadCommandFailure>;
  /**
   * Archives the thread in the person's view, or takes it out of the archive (`thread.archive`,
   * `thread.unarchive`). Mend has no archive: the session is not touched. What is still queued for
   * an archived thread is held, never sent while it is archived, and still there when it is not.
   */
  readonly setArchived: (input: {
    readonly threadId: string;
    readonly archived: boolean;
  }) => Effect.Effect<number, ThreadCommandFailure>;
  /** Link metadata belongs to the paired person and never steers the session. */
  readonly pullRequestLink: (
    command: PullRequestLinkCommand,
  ) => Effect.Effect<number, ThreadCommandFailure>;
  /**
   * Settles, snoozes, pins or orders the thread in the person's view, or undoes one
   * (`thread.settle`, `thread.snooze`, `thread.pin`, `thread.active.reorder`,
   * `thread.auto-settle.set` and their kin; `lifecycle.ts`). Mend has none of them: the session is
   * not touched.
   */
  readonly setLifecycle: (input: {
    /**
     * The client's command: one sent again (a retry of one it saw no answer to) is answered as it
     * first was, never applied twice, as t3code's own server answers from its command receipts.
     */
    readonly commandId: string;
    readonly threadId: string;
    readonly change: LifecycleChange;
  }) => Effect.Effect<number, ThreadCommandFailure>;
  /**
   * Records that the person saw the thread as it stood at `visitedAt` (`thread.visit`), or marks
   * it unread (`thread.mark-unread`; `visits.ts`). Mend has no read state: the session is not
   * touched.
   */
  readonly setVisited: (input: {
    readonly threadId: string;
    readonly change: { readonly kind: "visit"; readonly at: string } | { readonly kind: "unread" };
  }) => Effect.Effect<number, ThreadCommandFailure>;
}

/** Adopt a remote, create a named project, or ensure the person's scratch project. */
export type ProjectCreationRequest =
  | { readonly kind: "adopt"; readonly name: string; readonly source: string }
  | { readonly kind: "named"; readonly name: string }
  | { readonly kind: "scratch" };

/**
 * Where a launched thread works: a new worktree made and prepared as t3code's strategy asks
 * (`worktree-setup.ts`), or an existing one it joins.
 */
export type ThreadWorkspace =
  | {
      readonly kind: "new";
      readonly strategy: Queueing.WorkspacePreparation;
      readonly name: string | null;
    }
  | { readonly kind: "join"; readonly worktreePath: string }
  | { readonly kind: "root" };

export interface ThreadLaunch {
  readonly session: BearerSession;
  readonly commandId: string;
  /** The client's id for the thread, or null for the session's own. */
  readonly threadId: string | null;
  readonly projectId: string;
  readonly harness: string;
  /** The session's label in Mend, or null to leave it unnamed (named from its first message). */
  readonly label: string | null;
  readonly workspace: ThreadWorkspace;
  readonly options: ThreadLaunchOptions;
  readonly message: {
    readonly messageId: string;
    readonly text: string;
    readonly context?: OrchestrationMessageContext | undefined;
    readonly imageIds: ReadonlyArray<string>;
  } | null;
}

export interface LaunchedThreadId {
  readonly threadId: string;
  /** The command was launched before: this is that thread. */
  readonly resumed: boolean;
}
