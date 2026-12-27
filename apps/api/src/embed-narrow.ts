import { ChangeLandingsView, SessionDetail } from "@mend/api-contracts";
import { type EmbedScope, SessionProcessesRepo } from "@mend/db";
import {
  Change,
  ChangeLanding,
  type ChangeTour,
  Checkpoint,
  CheckpointRestore,
  ReviewComment,
  ReviewReply,
} from "@mend/domain/workbench";
import { Effect, Struct } from "effect";

/**
 * What an embed grant (docs/adr/0031) reads of a change it shares with sibling sessions. The
 * change is the worktree's, so its diff, people's comments and replies, and Mend's drafts are the
 * frame's to show. What is another session's own never leaves the server: its agent's answers, the
 * session a comment was sent to, record links into its runs, a tour composed from its record, and
 * its id as the change's landing session.
 */

/** The runs the grant's session recorded: record links into any other run are not its to read. */
export const embedRuns = (scope: EmbedScope) =>
  Effect.gen(function* () {
    const processes = yield* (yield* SessionProcessesRepo).listForSession(scope.sessionId);
    return new Set(
      processes.flatMap(({ sealantRunId }) =>
        sealantRunId === null || sealantRunId === undefined ? [] : [String(sealantRunId)],
      ),
    );
  });

/**
 * A comment or a reply as a grant reads it: what is another session's own stays on the server.
 * Sent to another session, it says it was sent (`sent`) without saying where, or in which of that
 * session's turns; its record links into other sessions' runs, and their agents' answers, go.
 */
const narrowSentFields = (
  item: ReviewComment | ReviewReply,
  scope: EmbedScope,
  runs: ReadonlySet<string>,
) => {
  const sentElsewhere = item.sentToSessionId !== null && item.sentToSessionId !== scope.sessionId;
  return {
    sentToSessionId: sentElsewhere ? null : item.sentToSessionId,
    sent: item.sentToSessionId !== null,
    evidence: item.evidence.filter(({ sealantRunId }) => runs.has(sealantRunId)),
    sentElsewhere,
  };
};

export const narrowReply = (
  reply: ReviewReply,
  scope: EmbedScope,
  runs: ReadonlySet<string>,
): ReviewReply => {
  const narrowed = narrowSentFields(reply, scope, runs);
  return new ReviewReply({
    ...reply,
    sentToSessionId: narrowed.sentToSessionId,
    sent: narrowed.sent,
    evidence: narrowed.evidence,
  });
};

export const narrowComment = (
  comment: ReviewComment,
  scope: EmbedScope,
  runs: ReadonlySet<string>,
): ReviewComment => {
  const narrowed = narrowSentFields(comment, scope, runs);
  return new ReviewComment({
    // The turn it went out in is a turn of the session it went to.
    ...(narrowed.sentElsewhere ? Struct.omit(comment, ["sentInTurn"]) : comment),
    sentToSessionId: narrowed.sentToSessionId,
    sent: narrowed.sent,
    evidence: narrowed.evidence,
    ...(comment.answers === undefined
      ? {}
      : { answers: comment.answers.filter(({ sessionId }) => sessionId === scope.sessionId) }),
    ...(comment.replies === undefined
      ? {}
      : { replies: comment.replies.map((reply) => narrowReply(reply, scope, runs)) }),
  });
};

/** A tour is the record of the session that composed it: another session's is not shown. */
export const narrowTour = (tour: ChangeTour | null, scope: EmbedScope): ChangeTour | null =>
  tour === null || tour.sessionId !== scope.sessionId ? null : tour;

/** The worktree's change, without naming another session as the one it belongs to. */
export const narrowChange = (change: Change, scope: EmbedScope): Change =>
  change.sessionId === null || change.sessionId === scope.sessionId
    ? change
    : new Change({ ...change, sessionId: null });

/**
 * A checkpoint of the worktree's chain, without another session's id, run or turn, and without a
 * legacy ref that names that session (new refs name only the worktree and the ordinal).
 */
export const narrowCheckpoint = (checkpoint: Checkpoint, scope: EmbedScope): Checkpoint => {
  if (checkpoint.sessionId === null || checkpoint.sessionId === scope.sessionId) return checkpoint;
  return new Checkpoint({
    ...Struct.omit(checkpoint, ["turnId"]),
    sessionId: null,
    sealantRunId: null,
    ref: `refs/mend/checkpoints/${checkpoint.worktreeId}/${checkpoint.ordinal}`,
  });
};

const narrowLanding = (landing: ChangeLanding, scope: EmbedScope): ChangeLanding =>
  landing.sessionId === null || landing.sessionId === scope.sessionId
    ? landing
    : new ChangeLanding({ ...landing, sessionId: null });

const narrowRestore = (restore: CheckpointRestore, scope: EmbedScope): CheckpointRestore =>
  restore.sessionId === null || restore.sessionId === scope.sessionId
    ? restore
    : new CheckpointRestore({ ...restore, sessionId: null });

/** The change's landings, naming no other session as its landing session or a landing's.
 * Landing is Mend's own window's, so what every other repository has to land is left out. */
export const narrowLandings = (view: ChangeLandingsView, scope: EmbedScope): ChangeLandingsView =>
  new ChangeLandingsView({
    ...Struct.omit(view, ["worktree"]),
    sessionId: view.sessionId === scope.sessionId ? view.sessionId : null,
    landings: view.landings.map((landing) => narrowLanding(landing, scope)),
  });

/**
 * The session's detail: its own processes are its own; the worktree's chain, landings and
 * restores name no other session, and the worktree's shared-home memory report is left out.
 */
export const narrowDetail = (detail: SessionDetail, scope: EmbedScope): SessionDetail =>
  new SessionDetail({
    ...Struct.omit(detail, ["repositoryLandings"]),
    change: detail.change === null ? null : narrowChange(detail.change, scope),
    checkpoints: detail.checkpoints.map((checkpoint) => narrowCheckpoint(checkpoint, scope)),
    landings: detail.landings.map((landing) => narrowLanding(landing, scope)),
    restores: detail.restores.map((restore) => narrowRestore(restore, scope)),
    preReleaseMemory: null,
  });

/**
 * Whether a landings read fetches origin: never for a grant (a fetch runs as the change's owner and
 * costs the remote a round trip the frame has no use for), and for the person when they ask.
 */
export const embedProbe = (embed: EmbedScope | null, requested: boolean): boolean =>
  embed === null && requested;

/**
 * Whether a landings read lists the change's proofs: the change-wide list names every session's
 * captures (their labels and addresses), so never for a grant.
 */
export const readsProofs = (embed: EmbedScope | null): boolean => embed === null;
