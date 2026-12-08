import type { HistoryPosition, TurnSelection } from "@mend/domain/workbench";
import type { OrchestrationMessageContext } from "@mend/t3-contracts";
import type { OrchestrationV2ThreadLaunchWorkspaceStrategy } from "@mend/t3-contracts";

import type { PendingRun } from "./shell.ts";
import { isUnsent, type SteerRecord } from "./steering.ts";

/** A promotion not yet sent may come back to its place, so it keeps an interrupt's hold. */
const holdsTheQueue = (record: SteerRecord) => record.promotion !== null && isUnsent(record);

/**
 * The gateway's queue of one thread (ADR 0012, "The gateway holds the queue"), as plain data and
 * the rules that move it. Every invariant lives here; the hub only reads what Mend says and carries
 * out the step this module chooses.
 *
 * A message never guesses which Mend turn is its own. If the session's agent is live, it is sent
 * with `POST /sessions/:id/turns`, which answers the turn: an exact identity. If the agent has
 * stopped (the idle stop), the session is launched again with no prompt, and once Mend reports the
 * agent live the message is sent the same way.
 *
 * Every wait is bounded and every retry waits for evidence:
 *
 * - A launch fails when the launch call fails, when Mend settles the session as ended after the
 *   launch answered, or when no live agent appears within `launchDeadlineMs`.
 * - A `POST /turns` answered "not live" while the row still reads the agent running (an idle stop
 *   finishing, Mend restarting, a launch answered before its agent attached) is sent again only
 *   after a backoff and a fresh read of the session, never in the same pass; after `sendDeadlineMs`
 *   the message fails with Mend's refusal. A relaunch starts that count again: a new agent. A
 *   fresh read is a read of the session's project begun after the refusal: one begun before it
 *   can still read the agent live after an idle stop (SLNT-1500), and a conversation read does
 *   not say whether the agent is live at all.
 * - A settled message (taken back, failed) is never rewritten by a late answer.
 *
 * Deadlines and retry times are on Effect's monotonic clock (`Clock.monotonicTimeNanos`, in
 * milliseconds), never wall time, so they are not kept across a restart: a restored message
 * waits for nothing but its turn.
 *
 * The queue is kept in the gateway's state file (`StoredEntry`, ADR 0012, "State"), so a restart
 * loses no message. A message being sent when the gateway stopped cannot be known to have reached
 * Mend or not; it comes back failed, saying so, and is never sent twice (`restoredEntry`).
 *
 * - `preparing`: a launch's opening message while the gateway prepares its new worktree
 *   (`worktree-setup.ts`). The preparation releases it to `queued` or fails it; a failed
 *   preparation can be retried. The queue's own `preparation`, not this message, is what holds
 *   the thread: a launch with no message, or one whose message was taken back, still sends
 *   nothing until its worktree is ready.
 * - `queued`: waiting behind an open turn, for its turn in the queue, or for a retry.
 * - `launching`: the session is being launched again; sent once the agent is live.
 * - `sending`: `POST /turns` is in flight.
 * - `failed`, `cancelled`: settled; kept a while so the client sees why.
 */

export type EntryState = "preparing" | "queued" | "launching" | "sending" | "failed" | "cancelled";

/** The new worktree a launch's opening message waits for: what t3code's run calls its preparation. */
export type WorkspacePreparation = Extract<
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  { readonly type: "worktree" }
>;

export interface QueuedPost {
  readonly id: string;
  readonly position: HistoryPosition;
  /** Prepared once and retained before the first HTTP call, including image paths and skills. */
  input: string | null;
  images: ReadonlyArray<{ readonly imageId: string; readonly path: string }>;
  uncertain: boolean;
  /**
   * The newest turn ordinal the gateway knew when it prepared `input`: Mend's turn for this post
   * comes after it. Absent on a post kept before the gateway recorded it.
   */
  afterOrdinal?: number | null | undefined;
}

/**
 * The turn Mend has already stored for a message whose `POST /messages` has not answered yet
 * (SLNT-1668). Mend inserts the turn and tells its readers before the answer reaches the gateway;
 * until the answer says which turn is the message's, a read showing the turn would draw it beside
 * the message being sent: the same words twice.
 *
 * The turn is taken for the message only while its post is on its way, and only when it is a
 * request turn no id is kept for, newer than every turn known when the post was prepared, whose
 * input is exactly the bytes the post carries. The answer, when it comes, settles it by id. A post
 * whose answer was lost is held for the person to resume (`POST_UNCERTAIN`) and takes nothing: its
 * hold stays where they can see it.
 */
export const turnAwaitingAnswer = <
  T extends {
    readonly id: string;
    readonly ordinal: number;
    readonly input: string;
    readonly origin?: string | undefined;
  },
>(
  entry: Pick<QueueEntry, "post" | "state">,
  turns: ReadonlyArray<T>,
  taken: (turnId: string) => boolean,
): T | null => {
  const post = entry.post;
  if (
    entry.state !== "sending" ||
    post === null ||
    !post.uncertain ||
    post.input === null ||
    post.afterOrdinal == null
  )
    return null;
  const after = post.afterOrdinal;
  const input = post.input;
  return (
    turns
      .filter(
        (turn) =>
          turn.ordinal > after &&
          turn.origin !== "harness" &&
          turn.input === input &&
          !taken(turn.id),
      )
      .toSorted((left, right) => left.ordinal - right.ordinal)[0] ?? null
  );
};

export const HISTORY_HELD =
  "The conversation history changed, or this draft predates history tracking. Resume or edit it to send it against the current history.";
export const POST_UNCERTAIN =
  "Mend may have accepted this message. Resume to resolve its original receipt before retrying.";
const samePosition = (a: HistoryPosition, b: HistoryPosition | null | undefined) =>
  b != null && a.historyRevision === b.historyRevision && a.worktreeEpoch === b.worktreeEpoch;

export interface QueueEntry {
  post: QueuedPost | null;
  historyHeld: boolean;
  readonly selection: TurnSelection | null;
  readonly runId: string;
  readonly messageId: string;
  /** Rewritten only while the message waits (`edit`). */
  text: string;
  context?: OrchestrationMessageContext | undefined;
  /** The images it carries, by id (`images.ts`); replaced only while it waits. */
  imageIds: ReadonlyArray<string>;
  readonly requestedAt: string;
  /** The sender's device token: their message is sent as them. Never stored. */
  readonly token: string;
  /** The sender's bearer session, which the state file keeps instead of the token. */
  readonly sender: string;
  state: EntryState;
  error: string | null;
  /** How many launches this message asked for. */
  launches: number;
  /** While `launching`: the session's `updatedAt` as the launch answered it (Mend's clock). */
  launchAnsweredAt: string | null;
  /** While `launching`: when the gateway gives up waiting for a live agent (monotonic clock). */
  launchDeadline: number | null;
  /**
   * After a "not live" answer: not before this, and only once a project read begun after the
   * answer is applied. `retryEvidence` is the latest project read begun when Mend answered.
   */
  retryAt: number | null;
  retryEvidence: number;
  /** How many "not live" answers this message had; the backoff doubles with each. */
  notLiveAnswers: number;
  /** When the gateway stops retrying a message Mend keeps answering "not live", and why it said so. */
  sendDeadline: number | null;
  lastRefusal: string | null;
  /** Taken back while `sending`: the turn `POST /turns` answers is interrupted. */
  takenBack: boolean;
  /** Stop settled an in-flight POST; a later "not live" proves these words never reached Mend. */
  stoppedDuringSend: boolean;
  /** The opening message of a launch into a new worktree: the worktree it is prepared for. */
  readonly workspacePreparation: WorkspacePreparation | null;
  /** It failed while its workspace was prepared, so preparing it again is a retry. */
  preparationFailed: boolean;
}

/**
 * A claimed steer's words back in the queue: a promotion in its place, before what was queued
 * behind it; a composer message as the sender's own turn, at the end.
 */
export const requeueSteer = (queue: ThreadQueue, record: SteerRecord, token: string | null) => {
  const stored: StoredEntry = record.promotion?.entry ?? {
    selection: record.selection ?? null,
    runId: record.runId,
    messageId: record.messageId,
    text: record.text,
    context: record.context,
    requestedAt: record.requestedAt,
    sender: record.sender,
    state: "queued",
    error: null,
    launches: 0,
    imageIds: record.imageIds,
    workspacePreparation: null,
    preparationFailed: false,
  };
  const before = queue.entries.findIndex((entry) =>
    record.promotion?.successors.includes(entry.runId),
  );
  queue.entries.splice(before < 0 ? queue.entries.length : before, 0, restoredEntry(stored, token));
};

export const promotionSuccessors = (queue: ThreadQueue, runId: string): ReadonlyArray<string> => {
  const order = queue.entries.map((entry) => entry.runId);
  for (const record of queue.steers.toReversed()) {
    if (record.promotion === null || order.includes(record.runId)) continue;
    const before = order.findIndex((id) => record.promotion?.successors.includes(id));
    order.splice(before < 0 ? order.length : before, 0, record.runId);
  }
  return order.slice(order.indexOf(runId) + 1);
};

export interface ThreadQueue {
  steers: ReadonlyArray<SteerRecord>;
  entries: Array<QueueEntry>;
  /** An interrupt held the queue: nothing queued is sent until it is resumed. */
  held: boolean;
  /** The session's new worktree being prepared, or whose preparation failed; null once ready. */
  preparation: QueuePreparation | null;
}

/**
 * A new worktree's preparation (`worktree-setup.ts`), kept with the session's queue. While it runs,
 * nothing in the queue is sent. Once it failed, what was queued is held until a retry.
 */
export interface QueuePreparation {
  status: "running" | "failed" | "cancelled";
  /** The current attempt's launch answer, or its starting row until that answer arrives. */
  launchAnsweredAt?: string | null;
  /**
   * The Mend shell its setup script was typed into, once opened. Mend keeps that shell when the
   * gateway stops, so a retry stops it before typing the script again.
   */
  setupProcessId: string | null;
}

/** What the hub knows of the session right now, from Mend. */
export interface SessionView {
  /** The session is still a protocol thread the person sees. */
  readonly historyPosition?: HistoryPosition | null;
  readonly historyFenced?: boolean;
  readonly known: boolean;
  /** Its agent is running and takes turns. */
  readonly agentLive: boolean;
  /** A Mend turn is queued or running, whoever opened it. */
  readonly turnOpen: boolean;
  readonly status: string | null;
  readonly updatedAt: string | null;
  readonly summary: string | null;
  /**
   * When the latest project read the hub applied with this session began, as a tick of the hub's
   * project reads (`ProjectReadOrder`): a read begun later has a greater one.
   */
  readonly evidence: number;
}

export interface QueueTimings {
  /**
   * How long a relaunch may take to bring a live agent up. Mend answers a launch within 30 s
   * (`LAUNCH_ANSWER_WINDOW`) and goes on in the background; on the box a relaunch on a fresh
   * workspace took 67–80 s (2026-10-04), and a launch may also wait for the previous session's
   * workspace to save or for a workspace image to build. Ten minutes is well above all of that and
   * still ends a launch Mend forgot (a restart mid-launch) in bounded time.
   */
  readonly launchDeadlineMs: number;
  /** The first wait after a "not live" answer; it doubles up to `retryMaxMs`. */
  readonly retryBaseMs: number;
  readonly retryMaxMs: number;
  /**
   * How long Mend may keep answering "not live" to a message whose session reads live. The idle
   * stop takes 15–19 s to finish on the box, a restart re-hosts its processes on boot, and a launch
   * answered at its 30 s window attaches its agent shortly after: two minutes covers them.
   */
  readonly sendDeadlineMs: number;
}

export const DEFAULT_QUEUE_TIMINGS: QueueTimings = {
  launchDeadlineMs: 10 * 60_000,
  retryBaseMs: 1_000,
  retryMaxMs: 15_000,
  sendDeadlineMs: 2 * 60_000,
};

export type QueueStep =
  | { readonly kind: "send"; readonly entry: QueueEntry }
  | { readonly kind: "launch"; readonly entry: QueueEntry }
  | {
      readonly kind: "prepare";
      readonly entry: QueueEntry;
      readonly staleProcessId: string | null;
    };

/** How many messages a thread keeps showing once they settled. */
export const SETTLED_KEPT = 20;
/** How many launches one message may ask for before it fails (an agent that will not stay up). */
export const MAX_LAUNCHES = 2;
/** Session statuses that end a launch: provisioning failed or the agent went away. */
const ENDED: ReadonlySet<string> = new Set(["failed", "stopped", "completed"]);

export const emptyQueue = (): ThreadQueue => ({
  entries: [],
  steers: [],
  held: false,
  preparation: null,
});

export const newEntry = (input: {
  readonly historyPosition?: HistoryPosition | null | undefined;
  readonly postId?: string | undefined;
  readonly selection?: TurnSelection | null;
  readonly runId: string;
  readonly messageId: string;
  readonly text: string;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly requestedAt: string;
  readonly token: string;
  readonly sender: string;
  readonly imageIds?: ReadonlyArray<string>;
  readonly workspacePreparation?: WorkspacePreparation | null;
}): QueueEntry => ({
  post:
    input.historyPosition == null || input.postId === undefined
      ? null
      : {
          id: input.postId,
          position: input.historyPosition,
          input: null,
          images: [],
          uncertain: false,
        },
  historyHeld: false,
  selection: null,
  imageIds: [],
  workspacePreparation: null,
  ...input,
  state: "queued",
  error: null,
  launches: 0,
  launchAnsweredAt: null,
  launchDeadline: null,
  retryAt: null,
  retryEvidence: 0,
  notLiveAnswers: 0,
  sendDeadline: null,
  lastRefusal: null,
  takenBack: false,
  stoppedDuringSend: false,
  preparationFailed: false,
});

/** A message that can still reach Mend: only these hold the hub alive. */
export const canProgress = (entry: QueueEntry): boolean =>
  entry.state === "preparing" ||
  entry.state === "queued" ||
  entry.state === "launching" ||
  entry.state === "sending";

/** Whether any message in any queue can still progress, or any worktree is being prepared. */
export const anyProgress = (queues: Iterable<ThreadQueue>): boolean => {
  for (const queue of queues) {
    if (
      queue.steers.length > 0 ||
      queue.preparation?.status === "running" ||
      queue.entries.some(canProgress)
    )
      return true;
  }
  return false;
};

const hasQueued = (queue: ThreadQueue) => queue.entries.some((entry) => entry.state === "queued");

/** Keeps the queue's own rules after any change: an empty queue is not held, settled ones are few. */
const tidy = (queue: ThreadQueue) => {
  if (!hasQueued(queue) && !queue.steers.some(holdsTheQueue)) queue.held = false;
  const settled = queue.entries.filter(
    (entry) => entry.state === "failed" || entry.state === "cancelled",
  );
  const surplus = new Set(settled.slice(0, Math.max(0, settled.length - SETTLED_KEPT)));
  if (surplus.size > 0) queue.entries = queue.entries.filter((entry) => !surplus.has(entry));
};

/**
 * Ends a message Mend did not take; one taken back is just cancelled. A message already settled
 * (taken back, or failed for another reason) stays as it is: a late answer never rewrites it.
 */
export const fail = (queue: ThreadQueue, entry: QueueEntry, reason: string) => {
  if (!canProgress(entry)) return;
  entry.state = entry.takenBack ? "cancelled" : "failed";
  entry.error = entry.takenBack ? null : reason;
  entry.takenBack = false;
  tidy(queue);
};

/** Fails every message that could still progress, for one reason (the session went, the devices). */
export const failAll = (queue: ThreadQueue, reason: string) => {
  for (const entry of queue.entries) {
    if (!canProgress(entry)) continue;
    entry.state = entry.takenBack ? "cancelled" : "failed";
    entry.error = entry.takenBack ? null : reason;
    entry.takenBack = false;
  }
  tidy(queue);
};

/** The message became its Mend turn: it leaves the queue. */
export const adopted = (queue: ThreadQueue, entry: QueueEntry) => {
  queue.entries = queue.entries.filter((candidate) => candidate !== entry);
  tidy(queue);
};

/** `holdQueue` on any interrupt: what is still queued waits for a resume. */
export const holdIfQueued = (queue: ThreadQueue, holdQueue: boolean) => {
  if (holdQueue && (hasQueued(queue) || queue.steers.some(holdsTheQueue))) queue.held = true;
};

/** A whole-session Stop ends in-flight sends/launches, while keeping future queued messages. */
export const sessionStopped = (queue: ThreadQueue, stoppedAt: string) => {
  const preparation = queue.preparation;
  if (
    preparation?.status === "running" &&
    (preparation.launchAnsweredAt == null ||
      Date.parse(stoppedAt) > Date.parse(preparation.launchAnsweredAt))
  ) {
    preparationCancelled(
      queue,
      queue.entries.find((entry) => entry.state === "preparing")?.runId ?? null,
    );
  }
  for (const entry of queue.entries) {
    if (entry.state !== "sending" && entry.state !== "launching") continue;
    // A relaunch can still be reading the stopped row it answered with. Only a newer stop ends it.
    if (
      entry.state === "launching" &&
      entry.launchAnsweredAt !== null &&
      Date.parse(stoppedAt) <= Date.parse(entry.launchAnsweredAt)
    )
      continue;
    entry.stoppedDuringSend = entry.state === "sending" && !entry.takenBack;
    entry.state = "cancelled";
    entry.error = null;
    entry.takenBack = false;
  }
  tidy(queue);
};

export const resume = (queue: ThreadQueue) => {
  queue.held = false;
};

/** Explicit acknowledgement may renew an unsent draft only after any old POST was resolved. */
export const renew = (entry: QueueEntry, position: HistoryPosition, postId: string): boolean => {
  if (entry.post?.uncertain) return false;
  if (entry.state !== "queued" && !(entry.state === "failed" && entry.historyHeld)) return false;
  entry.post = { id: postId, position, input: null, images: [], uncertain: false };
  entry.historyHeld = false;
  entry.error = null;
  entry.state = "queued";
  return true;
};

/** The session's new worktree is being prepared; its opening message, if any, waits for it. */
export const beginPreparation = (queue: ThreadQueue, opening: QueueEntry | null) => {
  queue.preparation = { status: "running", setupProcessId: null };
  if (opening !== null && opening.state === "queued") opening.state = "preparing";
};

/** The setup script's shell opened: kept, so a retry after a restart can stop it. */
export const setupProcessOpened = (queue: ThreadQueue, processId: string) => {
  if (queue.preparation !== null) queue.preparation.setupProcessId = processId;
};

/** The worktree is ready: the opening message takes its turn, and the queue moves again. */
export const prepared = (queue: ThreadQueue, runId: string | null) => {
  const entry = queue.entries.find((candidate) => candidate.runId === runId);
  if (queue.preparation?.status === "cancelled") return;
  queue.preparation = null;
  if (entry?.state === "preparing") entry.state = "queued";
};

/**
 * Preparing the worktree failed: the opening message fails, preparing it again is a retry, and
 * what was queued behind it is held, as on t3code's own server, so nothing goes out to an
 * unprepared worktree.
 */
export const preparationFailed = (queue: ThreadQueue, runId: string | null, reason: string) => {
  if (queue.preparation === null || queue.preparation.status === "cancelled") return;
  queue.preparation.status = "failed";
  const entry = queue.entries.find((candidate) => candidate.runId === runId);
  if (entry?.state === "preparing") {
    entry.state = "failed";
    entry.error = reason;
    entry.preparationFailed = true;
  }
  holdIfQueued(queue, true);
  tidy(queue);
};

/** Cancellation keeps unfinished setup for the next message, without a failure item. */
export const preparationCancelled = (queue: ThreadQueue, runId: string | null) => {
  if (queue.preparation !== null) queue.preparation.status = "cancelled";
  const entry = queue.entries.find((candidate) => candidate.runId === runId);
  if (entry !== undefined && (canProgress(entry) || entry.state === "cancelled")) {
    entry.state = "cancelled";
    entry.error = null;
    entry.preparationFailed = false;
    entry.takenBack = false;
  }
  holdIfQueued(queue, true);
  tidy(queue);
};

/**
 * `prepared-run.retry`: a message whose preparation failed is prepared again, and what its failure
 * held follows it again. Null when there is nothing to retry or the worktree is being prepared;
 * else the setup shell of the failed attempt, which the retry stops first.
 */
export const retryPreparation = (
  queue: ThreadQueue,
  runId: string,
): { readonly entry: QueueEntry; readonly staleProcessId: string | null } | null => {
  const entry = queue.entries.find((candidate) => candidate.runId === runId);
  if (entry === undefined || entry.state !== "failed" || !entry.preparationFailed) return null;
  if (queue.preparation?.status === "running") return null;
  const staleProcessId = queue.preparation?.setupProcessId ?? null;
  entry.state = "preparing";
  entry.error = null;
  entry.preparationFailed = false;
  entry.launches = 0;
  queue.held = false;
  queue.preparation = { status: "running", setupProcessId: null };
  return { entry, staleProcessId };
};

/** The message waiting in the queue under `runId`, or undefined once it is on its way or settled. */
const waiting = (queue: ThreadQueue, runId: string): QueueEntry | undefined =>
  queue.entries.find((entry) => entry.runId === runId && entry.state === "queued");

/**
 * New text for a message still waiting (`queued-run.edit`). False once it is on its way: what Mend
 * may already have is never rewritten.
 */
export const edit = (
  queue: ThreadQueue,
  runId: string,
  text: string,
  imageIds?: ReadonlyArray<string>,
  context?: OrchestrationMessageContext,
): boolean => {
  const entry = waiting(queue, runId);
  if (entry === undefined || entry.post?.uncertain) return false;
  entry.text = text;
  if (context !== undefined) entry.context = context;
  if (entry.post !== null) entry.post.input = null;
  // Absent leaves the images as they are, as t3code's own server does.
  if (imageIds !== undefined) entry.imageIds = imageIds;
  return true;
};

/**
 * Moves a waiting message right before another waiting one, or, when `beforeRunId` is null, after
 * the last one still waiting or on its way (`queued-run.reorder`, as t3code's own server places
 * it): never ahead of a message on its way. Messages on their way or settled keep their places.
 * False when either is not waiting.
 */
export const reorder = (queue: ThreadQueue, runId: string, beforeRunId: string | null): boolean => {
  const entry = waiting(queue, runId);
  if (entry === undefined) return false;
  if (beforeRunId === runId) return true;
  const target = beforeRunId === null ? null : waiting(queue, beforeRunId);
  if (target === undefined) return false;
  const rest = queue.entries.filter((candidate) => candidate !== entry);
  const at = target === null ? rest.findLastIndex(canProgress) + 1 : rest.indexOf(target);
  queue.entries = [...rest.slice(0, at), entry, ...rest.slice(at)];
  return true;
};

/**
 * What `queued-run.start` did: the message went first, or why it did not. `unknown` is a thread
 * Mend has not reported; `busy` a thread that is not stopped (a Mend turn open, or a message on its
 * way to Mend); `gone` a message no longer waiting.
 */
export type StartQueued = "started" | "unknown" | "busy" | "gone";

/**
 * `queued-run.start` (t3code's "Send now"), as t3code's server takes it: only on a stopped thread,
 * the waiting message goes first among those still waiting and the queue resumes. A person's "now"
 * is new evidence: a message waiting out a retry's backoff goes at once.
 */
export const startQueued = (queue: ThreadQueue, view: SessionView, runId: string): StartQueued => {
  if (!view.known) return "unknown";
  const entry = waiting(queue, runId);
  if (entry === undefined) return "gone";
  const onItsWay = queue.entries.some((other) => canProgress(other) && other.state !== "queued");
  if (view.turnOpen || onItsWay) return "busy";
  const first = queue.entries.find((candidate) => candidate.state === "queued");
  if (first !== undefined && first !== entry) reorder(queue, runId, first.runId);
  entry.retryAt = null;
  entry.retryEvidence = 0;
  resume(queue);
  return "started";
};

/**
 * Takes a message back, wherever it is on its way. Queued or launching, it is cancelled at once:
 * it stops blocking the thread and stops holding the hub (a launch already asked for may still
 * bring the agent up). Sending, its turn is interrupted when `POST /turns` answers. With
 * `holdQueue`, what is still queued then waits. False when the message is not in the queue or
 * already settled.
 */
export const takeBack = (queue: ThreadQueue, runId: string, holdQueue: boolean): boolean => {
  const entry = queue.entries.find((candidate) => candidate.runId === runId);
  if (entry === undefined || !canProgress(entry) || entry.takenBack) return false;
  if (entry.state === "sending") entry.takenBack = true;
  else entry.state = "cancelled";
  holdIfQueued(queue, holdQueue);
  tidy(queue);
  return true;
};

/** A launch answered: the agent is awaited from here (`launching` with its answer stamped). */
export const launchAnswered = (entry: QueueEntry, sessionUpdatedAt: string) => {
  if (entry.state === "launching") entry.launchAnsweredAt = sessionUpdatedAt;
};

/**
 * `POST /turns` answered that the agent is not live. The message goes back to the queue, to be
 * sent again after a backoff and a project read begun after this answer (never in the same pass),
 * until `sendDeadlineMs` has passed since the first such answer. `readsBegun` is the latest
 * project read's tick as Mend answered.
 */
export const notLive = (
  queue: ThreadQueue,
  entry: QueueEntry,
  input: {
    readonly now: number;
    readonly readsBegun: number;
    readonly refusal: string;
    readonly timings: QueueTimings;
  },
) => {
  if (entry.stoppedDuringSend && entry.state === "cancelled") {
    // An idle stop may finish just as a new follow-up is POSTed. This refusal proves there was
    // no admitted turn to stop, so the unsent follow-up keeps its place for the relaunch.
    entry.state = "queued";
    entry.stoppedDuringSend = false;
  }
  if (!canProgress(entry)) return;
  if (entry.takenBack) {
    fail(queue, entry, "");
    return;
  }
  const deadline = entry.sendDeadline ?? input.now + input.timings.sendDeadlineMs;
  if (input.now >= deadline) {
    fail(queue, entry, input.refusal);
    return;
  }
  entry.notLiveAnswers += 1;
  entry.state = "queued";
  entry.sendDeadline = deadline;
  entry.lastRefusal = input.refusal;
  entry.retryEvidence = input.readsBegun;
  entry.retryAt =
    input.now +
    Math.min(input.timings.retryMaxMs, input.timings.retryBaseMs * 2 ** (entry.notLiveAnswers - 1));
  tidy(queue);
};

/**
 * The next step for one thread, after any read or wake-up. Settles what Mend's state and the
 * clock decide (the session gone, a launch that ended or ran out of time, a retry past its
 * deadline), then picks at most one message to move: never a second while one is on its way,
 * never while a Mend turn is open, never while held, never a retry before its time and evidence.
 */
export const nextStep = (
  queue: ThreadQueue,
  view: SessionView,
  now: number,
  timings: QueueTimings,
): QueueStep | null => {
  if (!view.known) {
    failAll(queue, "The session is gone from Mend, or is no longer a protocol session.");
    return null;
  }
  for (const entry of queue.entries) {
    if (entry.state !== "queued" && entry.state !== "launching") continue;
    if (entry.post !== null && view.historyPosition == null) return null;
    if (
      entry.historyHeld ||
      entry.post?.uncertain ||
      entry.post === null ||
      !samePosition(entry.post.position, view.historyPosition) ||
      view.historyFenced
    ) {
      entry.historyHeld = true;
      entry.state = "queued";
      entry.error = entry.post?.uncertain ? POST_UNCERTAIN : HISTORY_HELD;
      queue.held = true;
    }
  }
  if (queue.held) return null;
  if (queue.preparation?.status === "running") return null;
  const launching = queue.entries.find((entry) => entry.state === "launching");
  if (launching !== undefined) {
    if (launching.launchAnsweredAt !== null && view.agentLive) {
      launching.state = "sending";
      return { kind: "send", entry: launching };
    }
    const endedAfterLaunch =
      launching.launchAnsweredAt !== null &&
      view.status !== null &&
      ENDED.has(view.status) &&
      view.updatedAt !== null &&
      Date.parse(view.updatedAt) > Date.parse(launching.launchAnsweredAt);
    if (endedAfterLaunch && view.status === "stopped") {
      preparationCancelled(queue, launching.runId);
    } else if (endedAfterLaunch) {
      fail(queue, launching, view.summary ?? `The session ${view.status} while it launched.`);
    } else if (launching.launchDeadline !== null && now >= launching.launchDeadline) {
      fail(
        queue,
        launching,
        `Mend did not bring the session's agent up within ${Math.round(timings.launchDeadlineMs / 60_000)} minutes.`,
      );
    } else {
      return null;
    }
  }
  if (queue.held) return null;
  if (queue.entries.some((entry) => entry.state === "sending")) return null;
  if (view.turnOpen) return null;
  const next = queue.entries.find((entry) => entry.state === "queued");
  if (next === undefined) return null;
  if (next.retryAt !== null) {
    if (next.sendDeadline !== null && now >= next.sendDeadline) {
      fail(queue, next, next.lastRefusal ?? "Mend kept answering that the agent is not live.");
      return nextStep(queue, view, now, timings);
    }
    if (now < next.retryAt || view.evidence <= next.retryEvidence) return null;
  }
  next.retryAt = null;
  if (queue.preparation?.status === "cancelled") {
    const staleProcessId = queue.preparation.setupProcessId;
    queue.preparation = {
      status: "running",
      setupProcessId: null,
      launchAnsweredAt: view.updatedAt,
    };
    next.state = "preparing";
    return { kind: "prepare", entry: next, staleProcessId };
  }
  if (view.agentLive) {
    next.state = "sending";
    return { kind: "send", entry: next };
  }
  if (next.launches >= MAX_LAUNCHES) {
    fail(queue, next, "Mend could not keep the session's agent running to take this message.");
    return nextStep(queue, view, now, timings);
  }
  next.state = "launching";
  next.launches += 1;
  next.launchAnsweredAt = null;
  next.launchDeadline = now + timings.launchDeadlineMs;
  // A new agent: the 409s the last one gave (and their deadline and backoff) say nothing about it.
  next.sendDeadline = null;
  next.notLiveAnswers = 0;
  next.lastRefusal = null;
  return { kind: "launch", entry: next };
};

/** When this thread's queue next needs a look without any read: a retry, or a launch deadline. */
export const nextWake = (queue: ThreadQueue): number | null => {
  let wake: number | null = null;
  for (const entry of queue.entries) {
    const at =
      entry.state === "launching"
        ? entry.launchDeadline
        : entry.state === "queued"
          ? entry.retryAt
          : null;
    if (at !== null && (wake === null || at < wake)) wake = at;
  }
  return wake;
};

/** The run status t3code shows for a message still in the queue. */
export const pendingStateOf = (entry: QueueEntry): PendingRun["state"] => {
  if (entry.takenBack) return "cancelled";
  switch (entry.state) {
    case "queued":
      return "queued";
    case "preparing":
    case "launching":
      return "preparing";
    case "sending":
      return "starting";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
  }
};

// ─── Kept across a restart ────────────────────────────────────────────────────

/** One message as the state file keeps it: no token, no clock, only what outlives a restart. */
export interface StoredEntry {
  readonly post?: QueuedPost | null;
  readonly historyHeld?: boolean;
  readonly selection?: TurnSelection | null;
  readonly runId: string;
  readonly messageId: string;
  readonly text: string;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly requestedAt: string;
  /** The sender's bearer session; their device token is looked up from it on restore. */
  readonly sender: string;
  readonly state: EntryState;
  readonly error: string | null;
  readonly launches: number;
  readonly imageIds: ReadonlyArray<string>;
  readonly workspacePreparation: WorkspacePreparation | null;
  readonly preparationFailed: boolean;
}

export interface StoredQueue {
  readonly steers?: ReadonlyArray<SteerRecord>;
  readonly held: boolean;
  readonly preparation: QueuePreparation | null;
  readonly entries: ReadonlyArray<StoredEntry>;
}

export const storedEntryOf = (entry: QueueEntry): StoredEntry => ({
  post: entry.post === null ? null : { ...entry.post },
  historyHeld: entry.historyHeld,
  selection: entry.selection,
  runId: entry.runId,
  messageId: entry.messageId,
  text: entry.text,
  context: entry.context,
  requestedAt: entry.requestedAt,
  sender: entry.sender,
  state: entry.state,
  error: entry.error,
  launches: entry.launches,
  imageIds: entry.imageIds,
  workspacePreparation: entry.workspacePreparation,
  preparationFailed: entry.preparationFailed,
});

export const storedOf = (queue: ThreadQueue): StoredQueue => ({
  steers: queue.steers,
  held: queue.held,
  preparation: queue.preparation === null ? null : { ...queue.preparation },
  entries: queue.entries.map(storedEntryOf),
});

/** What a message being sent when the gateway stopped says: it may or may not be in Mend. */
export const SENT_BEFORE_RESTART =
  "The gateway restarted while it was sending this message, so it cannot tell whether Mend took it. Look at the thread before sending it again.";
/** What a message says whose sender's device is no longer paired with the gateway. */
export const SENDER_GONE =
  "The device that sent this message is no longer paired with the gateway.";
/** What an opening message says whose worktree was being prepared when the gateway stopped. */
export const PREPARED_BEFORE_RESTART =
  "The gateway restarted while it prepared this thread's worktree. Retry to prepare it again.";

/**
 * A stored message as it comes back, with its sender's token, or null when the device is gone.
 * Waiting, or being launched for, it waits again from the start of its turn (a launch it asked
 * for still counts). Being sent, it failed: the gateway never guesses whether Mend took it. Its
 * worktree being prepared, it failed as a preparation does: a retry prepares it again.
 */
export const restoredEntry = (stored: StoredEntry, token: string | null): QueueEntry => {
  const entry = newEntry({
    selection: stored.selection ?? null,
    runId: stored.runId,
    messageId: stored.messageId,
    text: stored.text,
    context: stored.context,
    requestedAt: stored.requestedAt,
    token: token ?? "",
    sender: stored.sender,
    imageIds: stored.imageIds,
    workspacePreparation: stored.workspacePreparation,
  });
  entry.post = stored.post == null ? null : { ...stored.post };
  entry.historyHeld = stored.historyHeld ?? false;
  entry.launches = stored.launches;
  entry.preparationFailed = stored.preparationFailed;
  const settle = (state: "failed" | "cancelled", error: string | null) => {
    entry.state = state;
    entry.error = error;
    return entry;
  };
  switch (stored.state) {
    case "failed":
      return settle("failed", stored.error);
    case "cancelled":
      return settle("cancelled", null);
    case "sending":
      if (entry.post?.input != null) {
        entry.post.uncertain = true;
        entry.historyHeld = true;
        entry.error = POST_UNCERTAIN;
        return entry;
      }
      return settle("failed", SENT_BEFORE_RESTART);
    case "preparing":
      entry.preparationFailed = true;
      return settle("failed", PREPARED_BEFORE_RESTART);
    case "queued":
    case "launching":
      return token === null ? settle("failed", SENDER_GONE) : entry;
  }
};

/**
 * A stored queue as it comes back; held only while something is still queued. A worktree being
 * prepared when the gateway stopped comes back failed, holding what was queued, with the shell
 * its setup script ran in kept for the retry to stop.
 */
export const restoredQueue = (
  stored: StoredQueue,
  tokenOf: (sender: string) => string | null,
): ThreadQueue => {
  const cutShort =
    stored.preparation?.status === "running" ||
    stored.entries.some((entry) => entry.state === "preparing");
  const queue: ThreadQueue = {
    steers: stored.steers ?? [],
    entries: stored.entries.map((entry) => restoredEntry(entry, tokenOf(entry.sender))),
    held: stored.held,
    preparation: cutShort
      ? { status: "failed", setupProcessId: stored.preparation?.setupProcessId ?? null }
      : stored.preparation,
  };
  holdIfQueued(queue, cutShort);
  tidy(queue);
  return queue;
};
