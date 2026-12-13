import * as Context from "effect/Context";
import * as Schedule from "effect/Schedule";

/** How much of a branch's name a new worktree's name keeps, before its suffix. */
export const WORKTREE_NAME_STEM = 53;

/**
 * How long a worktree removal waits for the worktree's deleted threads to finish their removal in
 * Mend (a stop drains and saves first), and how often it looks. Then Mend is asked anyway.
 */
export const REMOVAL_SETTLE_WAIT = "45 seconds";

export const REMOVAL_SETTLE_LOOK = "1 second";

/** Limit the raw commands and tool results decoded together before making previews. */
export const ITEM_PAGE = 128;

export const RECONNECT_BASE_MS = 500;

export const RECONNECT_MAX_MS = 15_000;

/**
 * How often every device token of the person is checked against Mend, pointer or not. Mend
 * publishes a `devices` pointer when a device is revoked, which checks at once; this bounds how
 * long an open socket of a revoked device is served when that pointer is missed.
 */
export const DEVICE_CHECK_INTERVAL = "15 seconds";

/** How long a failed full read waits before it is tried again. */
export const FULL_READ_RETRY = "3 seconds";
/**
 * A targeted refresh (a project, a conversation) Mend did not answer is asked for again after this
 * wait, doubled each time it fails again up to `TARGETED_RETRY_MAX_MS`: its pointer will not come
 * again, so dropping it would leave the thread or project stale until something else moves.
 */
export const TARGETED_RETRY_BASE_MS = 3_000;
export const TARGETED_RETRY_MAX_MS = 30_000;

/**
 * A live conversation's follow that stopped without a lasting refusal (a frame too large, a 4xx
 * other than 401, 403 or 404) is followed again after this wait, doubled each time up to 30 s,
 * while its session stays live. A 5xx or a dropped connection never stops it: the stream client
 * reconnects those itself.
 */
export const FOLLOW_RETRY = Schedule.min([
  Schedule.exponential("1 second"),
  Schedule.spaced("30 seconds"),
]).pipe(Schedule.jittered);

/** A stream that lasted this long resets the backoff: it was a drop, not a refusal loop. */
export const HEALTHY_STREAM_MS = 30_000;

/**
 * How long the words of a followed conversation are gathered before its thread is published: a
 * reply streams faster than a client draws it.
 */
export const STREAMED_PUBLISH = "100 millis";

/** How often project creation reads the created project before it answers. */
export const CREATED_READ_RETRY = "250 millis";

/**
 * How long a creation waits for the shell to hold the project before answering. t3code waits 10 s
 * for the project after the answer, and drops a socket silent for 15 s; half the first leaves room
 * for Mend's own creation call.
 */
export const CREATED_SHOWN_WITHIN = "5 seconds";

/** How long a kept queue waits before its person's hub reads Mend again after a failed read. */
export const QUEUE_RESTORE_RETRY = "30 seconds";

/**
 * How a start's check of its paired devices waits for a Mend that does not answer: from 30 s,
 * doubling, at most an hour apart.
 */
export const DEVICE_RECONCILE_RETRY = Schedule.min([
  Schedule.exponential("30 seconds"),
  Schedule.spaced("1 hour"),
]);

export const PLACEMENTS_AT_ONCE = 4;

/** How often a hub looks for images attached to a message never sent. */
export const IMAGE_PRUNE_INTERVAL = "1 hour";

export const AUTO_SETTLE_SWEEP_INTERVAL = "1 minute";

/** How many quiet threads' work the sweep reads from Mend at once. */
export const QUIET_WORK_READS = 4;

/** How long an image attached to a message that was never sent is kept. */
export const UNSENT_IMAGE_TTL_MS = 7 * 24 * 60 * 60_000;

/** How many turns of a thread get their files read for t3code's checkpoint cards. */
export const TURN_SLICES_READ = 50;

/** How many slices' files a hub keeps. */
export const SLICE_FILES_KEPT = 2_000;

/** How soon a thread waiting for a turn's checkpoint reads its chain again. */
export const CHAIN_REREAD_MS = 2_000;

/**
 * How many times, after a turn ends, the chain is read again for a checkpoint still missing: Mend
 * takes it within seconds, and a checkpoint that failed never comes.
 */
export const CHAIN_REREADS = 10;

/** How many sequences a hub reserves at a time (`reserveSequences`). */
export const SEQUENCE_BLOCK = 1_000_000;

/** What a removal costs the replay log: an id and a tag. */
export const REMOVAL_BYTES = 128;

/** What a replayed change's envelope (its kind, sequence, ids, event fields) adds, at most. */
export const ENVELOPE_BYTES = 512;

/** Per person, how much saved conversation data to keep for reopening idle imports. */
export const IdleImportBytes: Context.Reference<number> = Context.Reference<number>(
  "@mend/t3-gateway/IdleImportBytes",
  { defaultValue: () => 32 * 1024 * 1024 },
);

/** How long a thread stays watched after its last subscriber: a reconnect resumes it by replay. */
export const WATCH_GRACE = "2 minutes";

/** How long a hub outlives its last user: a client reconnecting finds it warm. */
export const HUB_IDLE_TTL = "2 minutes";
