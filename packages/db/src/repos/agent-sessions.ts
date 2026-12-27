import {
  type ContextSnapshotId,
  type OrganizationId,
  type ProjectId,
  SessionId,
  type Sha,
  type WorktreeId,
} from "@mend/domain";
import {
  type ComputePlacementTarget,
  OrganizationRole,
  type ProjectTenancy,
  type CapturePosition,
  Session,
  type SessionOrigin,
  type SessionPurpose,
} from "@mend/domain/workbench";
import { and, eq, isNotNull, or, sql } from "drizzle-orm";
import { DateTime, Effect, Schema } from "effect";

import { type MendDatabase } from "../client.ts";
import { agentSessions, projects } from "../schema/workbench.ts";
import { endGrantsOf } from "./session-shared-control.ts";

export class SessionNotFoundError extends Schema.TaggedError<SessionNotFoundError>()(
  "SessionNotFoundError",
  {
    sessionId: Schema.String,
  },
) {}

export interface NewSession {
  /** Caller-supplied: the engine mints the id before the row exists (socket dirs use it). */
  readonly id: SessionId;
  readonly projectId: ProjectId;
  /** The container this conversation runs in. */
  readonly worktreeId: WorktreeId;
  readonly harness: string;
  readonly label: string | null;
  /** Mirror of the worktree row's `directory` (pre-worktree readers). */
  readonly worktree: string;
  /** Mirror of the worktree row's `branch`. */
  readonly branch: string;
  /** Mirror of the worktree row's `baseSha`. */
  readonly baseSha: Sha;
  /** Mirror of the worktree row's `baseRef` (default branch when nothing was chosen). */
  readonly baseRef: string;
  readonly contextSnapshotId: ContextSnapshotId | null;
  /** Who provisioned the session — whose dotfiles apply at launch. */
  readonly ownerUserId: string | null;
  /** Where it was started from. */
  readonly origin: SessionOrigin;
  /**
   * Automatic landing for this session alone (docs/adr/0007-landing.md): `--land` / `--no-land`,
   * the composer's override, or a Slack request's `autopr=`. Absent or null follows the project.
   */
  readonly autoLand?: boolean | null;
  readonly purpose?: SessionPurpose | null;
  /** Requested compute placement for this session (ADR 0030); absent or null uses device/account default. */
  readonly requestedPlacement?: ComputePlacementTarget | null;
}

/** One flush answer as a session records it (see `Session.capturePending`). */
export interface CaptureObservation {
  readonly pending: number;
  readonly pendingBytes: number | null;
  readonly refused: number | null;
  readonly registeredAt: Date | null;
  readonly observedAt: Date;
  /**
   * A final flush's answer only: why it did not complete (null once it did). Absent leaves the
   * recorded reason as it was — a suspend flush says nothing about a final one.
   */
  readonly incompleteReason?: string | null;
  /**
   * With `incompleteReason`: what sealantd named behind it (the snap's error, the first path it
   * could not read). Absent leaves it as it was.
   */
  readonly incompleteDetail?: string | null;
  /**
   * Whether the executor's snaps are failing, from any reading (a status read, a flush): since
   * when and sealantd's last error; null once they succeed again. Absent leaves it as it was.
   */
  readonly failing?: { readonly since: Date; readonly error: string | null } | null;
  /**
   * A capture step the executor reported still running past its bound, from any reading; null
   * once a reading reports none. Absent leaves it as it was.
   */
  readonly overdue?: {
    readonly step: string;
    readonly since: Date | null;
    readonly runningMs: number;
    readonly boundMs: number | null;
  } | null;
}

/**
 * The executor's own word that its final flush completed (`captureSaved`): which executor, when
 * Mend observed it, and the chain position it named.
 */
export interface CaptureSavedObservation {
  readonly workspaceId: string;
  readonly at: Date;
  readonly n: number | null;
  /** The lease epoch the answering executor shipped under; null when the answer did not say. */
  readonly epoch: number | null;
  /** Where in its own history the executor answered (0087); what orders it, never `at`. */
  readonly position?: CapturePosition | null;
}

/**
 * An executor's answer that said it held work not saved (`captureUnsavedWordsOf`): which
 * executor, when Mend took it, and in what words. Taken after a completed final flush or a seal,
 * it revokes that save (cross-repo decision 10); the executor's evidence keeps every one no other
 * was made after (`withUnsavedAnswer`, decision 25).
 */
export interface CaptureUnsavedObservation {
  readonly workspaceId: string;
  readonly at: Date;
  readonly words: string;
  /** Where in its own history the executor answered (0087); what orders it, never `at`. */
  readonly position?: CapturePosition | null;
}

/**
 * What one physical executor answered about its capture, whichever session asked (migration
 * 0086, cross-repo decision 14): its latest completed final flush and its latest answer that said
 * it held unsaved work. A joined session's read of the executor it shares is evidence about the
 * same disk as its holder's.
 */
export interface ExecutorCaptureEvidence {
  readonly workspaceId: string;
  /** The launch Mend knew for the executor when it answered, when it knew one. */
  readonly launchId: string | null;
  readonly saved: CaptureSavedObservation | null;
  /**
   * Every answer that said it held unsaved work and that no other kept one was made after, in
   * the executor's own order (0090, cross-repo decision 25, review 2026-09-28 (9) #4): a save
   * stands only over every one. The latest received is last. Empty: none.
   */
  readonly unsaved: ReadonlyArray<CaptureUnsavedObservation>;
  /**
   * Bumped by every answer taken from the executor (0087, cross-repo decision 18): a decision
   * made on what it read commits only while this is still what it read.
   */
  readonly version: number;
}

/**
 * One answer to add to an executor's evidence: a saved one replaces the kept one unless the
 * executor made it before that one (`captureAnswerReplaces`); an unsaved one joins the kept ones
 * (`withUnsavedAnswer`). An answer of neither kind (clean, or saying nothing either way) still
 * counts: the version moves.
 */
export interface ExecutorCaptureAnswer {
  readonly worktreeId: WorktreeId;
  readonly launchId: string | null;
  readonly saved?: CaptureSavedObservation;
  readonly unsaved?: CaptureUnsavedObservation;
}

/**
 * One answer an executor gave, published (migration 0088, review 2026-09-28 (7) #3): the reading on
 * the session that asked, its saved or unsaved word on that session, the answer added to the
 * executor's evidence, and the fence its ask opened cleared — in one transaction, so no restart
 * or failed write leaves one without the others.
 */
export interface ExecutorReading {
  readonly sessionId: SessionId;
  readonly workspaceId: string;
  /** The fence the ask opened (`openEvidenceFence`) and the engine process that holds it. */
  readonly fence: { readonly ticket: number; readonly holder: string };
  readonly observation: CaptureObservation;
  /** Where in its own history the executor made the answer; null when it did not say. */
  readonly position: CapturePosition | null;
  readonly saved: CaptureSavedObservation | null;
  readonly unsaved: CaptureUnsavedObservation | null;
  readonly answer: ExecutorCaptureAnswer;
}

/** The owner's "discard unsaved and stop", as the session keeps it: when, and who. */
export interface CaptureDiscard {
  readonly at: Date;
  /** The owner's display name. */
  readonly by: string;
}

/** Terminal session states; `stopped` is the user's stop, not a failure. */
export type SessionOutcome = "completed" | "failed" | "stopped";

/**
 * A relaunch plan's compare-and-set: `written`; `moved`, another writer changed the plan first,
 * so read it again; `gone`, the session's row no longer exists, so nothing will ever be written.
 */
export type RelaunchWrite = "written" | "moved" | "gone";

/**
 * The index of supervised agent sessions (plan §5.5) — table `agent_sessions`
 * (better-auth owns `"session"`). The recording stays in Sealant, addressed by
 * `(sealantRunId, sequence)` through SessionRunsRepo. `lastSeenSequence` is only the latest run's
 * denormalized progress for existing list contracts; it is not a supervision cursor.
 */
/** A terminal-activity stamp that did not land (a query failed); the next stamp tries again. */
export class TerminalTouchError extends Schema.TaggedError<TerminalTouchError>()(
  "TerminalTouchError",
  { sessionId: SessionId, cause: Schema.Defect() },
) {}

/** Who created an executor and who may work in it (`SessionExecutorsRepo.executorAccessOf`). */
export interface ExecutorAccess {
  readonly creatorUserId: string;
  readonly project: ProjectTenancy;
  readonly creatorRole: OrganizationRole | null;
  readonly askerRole: OrganizationRole | null;
}

// Compile-time seam tripwire: the `...row` spread above silently ignores any
// column the Session schema doesn't know, so a column added to (or renamed in)
// agent_sessions MUST land in @mend/domain's Session in the same change — and
// vice versa. This fails to compile the moment either side drifts.
type SessionRow = typeof agentSessions.$inferSelect;
type ExactKeys<A, B> = [Exclude<keyof A, keyof B> | Exclude<keyof B, keyof A>] extends [never]
  ? true
  : never;
/**
 * Persistence-only bookkeeping deliberately absent from the Session surface:
 * the mode-switch ingest cursor, a relaunch's harness, the terminal idle stop's
 * clock (`touchTerminal`) and a stop's asked-for summary (`setStopSummary`) are read and
 * written through their own repo methods, never carried on the domain object. The set of the
 * session's worktree (docs/adr/0032) is read by joining it.
 * Everything else stays exact.
 */
type SessionBookkeepingColumns =
  | "nativeIngestCursor"
  | "captureDrainResume"
  | "captureFinalWorkspaceId"
  | "captureSavedWorkspaceId"
  | "captureSavedAt"
  | "captureSavedN"
  | "captureSavedEpoch"
  | "captureUnsavedWorkspaceId"
  | "captureUnsavedAt"
  | "captureUnsavedDetail"
  | "captureObservedPosition"
  | "executorResourceId"
  | "executorCreateKey"
  | "executorLaunchId"
  | "terminalActiveAt"
  | "stopSummary"
  | "worktreeSetId";
// `livePeople`, `workspaceRetirement` and `workspaceLauncherUserId` are read with the API's
// session list and view (`sessionViewColumns`), not columns; `importedConversationWaiting` by
// the API from the imported conversations' rows.
const sessionSeamIntact: ExactKeys<
  Omit<SessionRow, SessionBookkeepingColumns>,
  Omit<
    Session,
    | "livePeople"
    | "workspaceRetirement"
    | "workspaceLauncherUserId"
    | "resourceStatusLines"
    | "importedConversationWaiting"
    | "importedPermissionMode"
  >
> = true;
void sessionSeamIntact;

/**
 * Disable the owner's shared control in the caller's transaction, without notifications: with
 * everyone, and every grant to one person (docs/adr/0026, decision 7).
 */
export const disableOwnerSharedControl = Effect.fnUntraced(function* (
  db: Pick<MendDatabase, "update" | "delete">,
  userId: string,
  organizationId: OrganizationId,
) {
  const unshared = yield* db
    .update(agentSessions)
    .set({
      sharedControlEnabledByUserId: null,
      sharedControlEnabledAt: null,
      updatedAt: yield* DateTime.nowAsDate,
    })
    .where(
      and(
        eq(agentSessions.ownerUserId, userId),
        or(
          isNotNull(agentSessions.sharedControlEnabledAt),
          sql`cardinality(${agentSessions.sharedControlUserIds}) > 0`,
        ),
        sql`${agentSessions.projectId} IN (SELECT ${projects.id} FROM ${projects} WHERE ${projects.organizationId} = ${organizationId})`,
      ),
    )
    .returning({ id: agentSessions.id, projectId: agentSessions.projectId })
    .pipe(Effect.orDie);
  yield* endGrantsOf(
    db,
    unshared.map((session) => session.id),
  );
  return unshared;
});
