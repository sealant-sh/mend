import { ChangeLandingsView, SessionDetail } from "@mend/api-contracts";
import { type EmbedScope, SessionProcessesRepo } from "@mend/db";
import {
  Change,
  ChangeLanding,
  type ChangeTour,
  Checkpoint,
  CheckpointRestore,
  ReviewComment,
} from "@mend/domain/workbench";
import { Effect } from "effect";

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

export const narrowComment = (
  comment: ReviewComment,
  scope: EmbedScope,
  runs: ReadonlySet<string>,
): ReviewComment =>
  new ReviewComment({
    ...comment,
    ...(comment.answers === undefined
      ? {}
      : { answers: comment.answers.filter(({ sessionId }) => sessionId === scope.sessionId) }),
    sentToSessionId: comment.sentToSessionId === scope.sessionId ? comment.sentToSessionId : null,
    evidence: comment.evidence.filter(({ sealantRunId }) => runs.has(sealantRunId)),
  });

/** A tour is the record of the session that composed it: another session's is not shown. */
export const narrowTour = (tour: ChangeTour | null, scope: EmbedScope): ChangeTour | null =>
  tour === null || tour.sessionId !== scope.sessionId ? null : tour;

/** The worktree's change, without naming another session as the one it belongs to. */
export const narrowChange = (change: Change, scope: EmbedScope): Change =>
  change.sessionId === null || change.sessionId === scope.sessionId
    ? change
    : new Change({ ...change, sessionId: null });

/** A checkpoint of the worktree's chain, without the id and run of another session. */
export const narrowCheckpoint = (checkpoint: Checkpoint, scope: EmbedScope): Checkpoint =>
  checkpoint.sessionId === null || checkpoint.sessionId === scope.sessionId
    ? checkpoint
    : new Checkpoint({ ...checkpoint, sessionId: null, sealantRunId: null });

const narrowLanding = (landing: ChangeLanding, scope: EmbedScope): ChangeLanding =>
  landing.sessionId === null || landing.sessionId === scope.sessionId
    ? landing
    : new ChangeLanding({ ...landing, sessionId: null });

const narrowRestore = (restore: CheckpointRestore, scope: EmbedScope): CheckpointRestore =>
  restore.sessionId === null || restore.sessionId === scope.sessionId
    ? restore
    : new CheckpointRestore({ ...restore, sessionId: null });

/** The change's landings, naming no other session as its landing session or a landing's. */
export const narrowLandings = (
  view: ChangeLandingsView,
  scope: EmbedScope,
): ChangeLandingsView =>
  new ChangeLandingsView({
    ...view,
    sessionId: view.sessionId === scope.sessionId ? view.sessionId : null,
    landings: view.landings.map((landing) => narrowLanding(landing, scope)),
  });

/**
 * The session's detail: its own processes are its own; the worktree's chain, landings and
 * restores name no other session, and the worktree's shared-home memory report is left out.
 */
export const narrowDetail = (detail: SessionDetail, scope: EmbedScope): SessionDetail =>
  new SessionDetail({
    ...detail,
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
