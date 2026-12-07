import { type ProjectId, type SessionId } from "@mend/domain";
import {
  type SessionOrigin,
  type SessionPurpose,
  type HarnessLayout,
  type Session,
  type CaptureDiscardFacts,
  type ComputePlacementTarget,
  type Service,
  WORKSPACE_REPO,
} from "@mend/domain/workbench";
import { type Duration, type Effect } from "effect";

import { MEND_TOML } from "../recipes.ts";
import { type WorktreeStart } from "../session-repository.ts";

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
  /** Session-level compute placement override (server or a specific paired node). */
  readonly requestedPlacement?: ComputePlacementTarget | null;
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
