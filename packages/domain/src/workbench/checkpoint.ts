import { Schema } from "effect";

import { AgentTurnId, CheckpointId, SealantRunId, SessionId, Sha, WorktreeId } from "../ids.ts";
import { SequenceNumber, Timestamp } from "../timestamp.ts";

/** What caused a checkpoint to be taken (plan §5.6 "Checkpoints and slices"). */
export const CheckpointTrigger = Schema.Literals([
  "session-start",
  "command-settle",
  "turn-boundary",
  "review-open",
  "user-mark",
  "proof-capture",
  // Going back to a checkpoint (SLNT-1259): the files as they were before, then as they are after.
  "restore-save",
  "restore",
]);
export type CheckpointTrigger = typeof CheckpointTrigger.Type;

/** Which of a Stop's own readings a checkpoint taken during that Stop came from. */
export const CheckpointSourceKind = Schema.Literals(["stop-final", "stop-reading"]);
export type CheckpointSourceKind = typeof CheckpointSourceKind.Type;

/**
 * Where a checkpoint's view of the executor came from when it was not observed for the checkpoint
 * itself (mend#649). A review or a mark asked while a Stop was ending the executor is taken from
 * the Stop's own flush instead of asking the executor again: `stop-final`, the Stop's final save;
 * `stop-reading`, a reading the Stop took that did not save. `captureN` is the head that flush
 * reported (null: none reported, as when the store's seal stood for a lost answer), and
 * `observedAt` when Mend received it. The checkpoint's own `createdAt` is later: it says when the
 * snapshot was recorded, never when the disk was read.
 */
export class CheckpointSource extends Schema.Class<CheckpointSource>("CheckpointSource")({
  kind: CheckpointSourceKind,
  captureN: Schema.NullOr(Schema.Int),
  observedAt: Timestamp,
}) {}

/**
 * How a checkpoint's source reads, with `at` its `observedAt` as the client formats it:
 * `from the Stop's final save · capture 12 · 10:18`. Evidence of where the snapshot came from,
 * never a fresh observation.
 */
export const checkpointSourceWords = (
  source: { readonly kind: CheckpointSourceKind; readonly captureN: number | null },
  at: string,
): string =>
  [
    source.kind === "stop-final"
      ? "from the Stop's final save"
      : "from a Stop reading that did not save",
    ...(source.captureN === null ? [] : [`capture ${source.captureN}`]),
    at,
  ].join(" · ");

/**
 * Why Mend can't say a turn's checkpoint holds exactly the files that turn left (SLNT-1263). It is
 * still taken, and says so:
 *
 * - `capture-behind`: the workspace's capture didn't confirm it had saved the disk as the turn
 *   left it, so the checkpoint holds the newest files Mend had, which may miss the turn's last
 *   changes.
 * - `next-turn-started`: the next turn was sent before the checkpoint was taken, so it may hold
 *   that turn's first changes too.
 */
export const CheckpointUnconfirmed = Schema.Literals(["capture-behind", "next-turn-started"]);
export type CheckpointUnconfirmed = typeof CheckpointUnconfirmed.Type;

/**
 * A cheap snapshot of the worktree — a commit on a hidden ref that never
 * touches the visible branch — stamped with the exact record pointer current when it was
 * taken. The `(ref, sealantRunId, seq)` tuple joins the two truths: git carries what changed, the
 * record carries why. Sequence numbers restart for every Sealant run. The chain belongs to the
 * worktree: checkpoints from every session in it share one ordinal sequence, and any two define
 * a reviewable slice.
 */
export class Checkpoint extends Schema.Class<Checkpoint>("Checkpoint")({
  id: CheckpointId,
  worktreeId: WorktreeId,
  /**
   * Provenance: the conversation whose activity triggered the snapshot. Null
   * for worktree-level triggers (the worktree-start checkpoint, review opened
   * with no live session) and for checkpoints whose session was deleted.
   */
  sessionId: Schema.NullOr(SessionId),
  /** Position in the worktree's chain, dense from 0 (the worktree-start checkpoint). */
  ordinal: Schema.Int,
  /**
   * Position across the worktree's repositories (docs/adr/0032): one moment has one, in each of
   * them. Absent while it is `ordinal`, as it always is in a worktree of one repository; read it
   * with `setOrdinalOf`. A repository that joined later has fewer checkpoints of its own, so only
   * this number says which of them were taken together.
   */
  setOrdinal: Schema.optionalKey(Schema.Int),
  /**
   * Hidden ref: `refs/mend/checkpoints/<worktreeId>/<ordinal>` for new rows;
   * legacy rows keep their stored session-scoped refs, which stay resolvable.
   */
  ref: Schema.String,
  sha: Sha,
  /** Null only before the session's first platform run, or on honest legacy gaps. */
  sealantRunId: Schema.NullOr(SealantRunId),
  /** Record sequence the supervisor had seen when the snapshot was taken. */
  seq: SequenceNumber,
  trigger: CheckpointTrigger,
  createdAt: Timestamp,
  /** Absent when the checkpoint observed the executor itself (`CheckpointSource`). */
  source: Schema.optionalKey(CheckpointSource),
  /**
   * The conversation turn whose end this checkpoint was taken for (SLNT-1263): the conversation
   * puts it after that turn. Absent for every other checkpoint, and for turns' checkpoints taken
   * before Mend recorded it.
   */
  turnId: Schema.optionalKey(AgentTurnId),
  /** A turn's checkpoint Mend couldn't confirm holds exactly that turn's files; absent when it can. */
  unconfirmed: Schema.optionalKey(CheckpointUnconfirmed),
}) {}

/** The number a checkpoint has across the repositories of its worktree. */
export const setOrdinalOf = (checkpoint: {
  readonly ordinal: number;
  readonly setOrdinal?: number | undefined;
}): number => checkpoint.setOrdinal ?? checkpoint.ordinal;

/**
 * What one repository held at the moment numbered `setOrdinal`: its newest checkpoint taken by
 * then. Its first one, where its change starts, stands for every moment before it joined. Null for
 * a repository with no checkpoint. `chain` is oldest first.
 */
export const checkpointAt = <
  C extends { readonly ordinal: number; readonly setOrdinal?: number | undefined },
>(
  chain: ReadonlyArray<C>,
  setOrdinal: number,
): C | null =>
  chain.findLast((checkpoint) => setOrdinalOf(checkpoint) <= setOrdinal) ?? chain[0] ?? null;
