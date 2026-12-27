import {
  type Session,
  type CaptureReading,
  captureSaved,
  captureCaughtUp,
  CheckpointSource,
  EFFORT_LEVELS,
  PERMISSION_MODES,
  SPEED_MODES,
} from "@mend/domain/workbench";
import { type CaptureFlushKind, SealantPlatformError, type WorkspaceRef } from "@mend/sealant";
import { catchUnlessInterrupted } from "@mend/telemetry";
import { Effect, Option, Duration, Schema } from "effect";

import { unreadableOutsideMemory } from "../agent-memory.ts";
import { PLAN_WAITING_PREFIX, PLAN_BLOCKED_PREFIX } from "../capture-channel.ts";
import { LaunchCancelledError } from "./refusals.ts";
import { type CaptureFlushObservation } from "./service.ts";
import { DEPENDENCY_INSTALL_SKIPPED_PREFIX } from "./session-words.ts";

export const launchCancelled = () =>
  new LaunchCancelledError({
    reason: "starting",
    message: "stopped while starting · the agent was not started",
  });

/**
 * `argv` run with `env` added to its environment, for an exec, which takes no env of its own. The
 * resources' values are addresses, never credentials, so they may be in an argv.
 */
export const withEnvArgv = (
  env: Readonly<Record<string, string>>,
  argv: ReadonlyArray<string>,
): ReadonlyArray<string> =>
  Object.keys(env).length === 0
    ? argv
    : ["env", ...Object.entries(env).map(([name, value]) => `${name}=${value}`), ...argv];

/**
 * Whether a flush answer says the home a memory hand-over moved is saved: caught up
 * (`captureCaughtUp`), a saved final, or caught up but for paths it could not read that all
 * lie outside the harness home's memory, every one of them named. A path that stays
 * unreadable for an executor's life (a file it may not open) would otherwise leave its
 * hand-over unsettled for good, and the launcher's memory credited to the previous person.
 */
export const placesMemoryHome = (reading: CaptureReading, kind: CaptureFlushKind): boolean => {
  if (captureCaughtUp(reading) || (kind === "final" && captureSaved(reading))) return true;
  if (reading.unreadable === null || reading.unreadablePaths.length < reading.unreadable) {
    return false;
  }
  return (
    captureCaughtUp({ ...reading, unreadable: 0, unreadablePaths: [] }) &&
    unreadableOutsideMemory(reading.unreadablePaths)
  );
};

/**
 * A standby executor's launch identity (cross-repo decision 5): minted with its pool row, before
 * its create, and asked as that create's idempotency key. One per physical standby: a pooled id
 * is never provisioned twice.
 */
export const standbyLaunchIdOf = (entryId: string) => `standby:${entryId}`;

/** A platform lookup that failed answers nothing: the caller reads that as undecided. */
export const noAnswer = () => Effect.succeed(null);

export const dependencyInstallSkippedWords = (n: number, repository: string | null = null) =>
  `${DEPENDENCY_INSTALL_SKIPPED_PREFIX}${repository === null ? "" : ` in ${repository}`} · capture ${n} manifest unavailable`;

/**
 * A summary without the plan notice appended to it (`noteCapturePlan`): what it said before a plan
 * waited or was refused; null when the notice was all it said.
 */
export const withoutPlanNotice = (summary: string | null): string | null => {
  if (summary === null) return null;
  for (const prefix of [PLAN_WAITING_PREFIX, PLAN_BLOCKED_PREFIX]) {
    if (summary.startsWith(prefix)) return null;
    const at = summary.indexOf(` · ${prefix}`);
    if (at >= 0) return summary.slice(0, at);
  }
  return summary;
};

/** Every "executor lost" summary starts with this; a replacement's first word ends it. */
export const EXECUTOR_LOST_PREFIX = "executor lost";

/**
 * What a drain said of its executor, for the work a Stop put off until the drain's final flush
 * (ADR 0002 decision 50): its last reading; `refused` when the executor answered nothing;
 * `sealed` when the store's seal stood for a lost answer; `none` when nothing drained.
 */
export type DrainWord = CaptureReading | "refused" | "none" | "sealed";

/**
 * What a look at the lease holder came to, when it came from a Stop's own reading instead of one
 * asked for the checkpoint (`flushLeaseHolder`): the observation, and where it came from.
 */
export interface SourcedObservation {
  readonly observed: CaptureFlushObservation;
  readonly source: CheckpointSource | null;
}

/** What a drain's word says for a checkpoint put off until it; undefined asks a flush. */
export const observedOf = (reading: DrainWord): CaptureFlushObservation | undefined =>
  reading === "none"
    ? undefined
    : reading === "sealed" || (reading !== "refused" && captureCaughtUp(reading))
      ? "flushed"
      : "incomplete";

/** What a round of a kept drain read: the reason, what was pending, what was refused. */
export const keptDrainReading = (session: Session) =>
  JSON.stringify([
    session.captureDrain,
    session.sealantWorkspaceId,
    session.captureIncompleteReason,
    session.capturePending,
    session.capturePendingBytes,
    session.captureRefused,
  ]);

/** What replaces it once the replacement executor's first heartbeat or register lands. */
export const EXECUTOR_REPLACED_SUMMARY = "picked up · executor replaced";

/**
 * How long a checkpoint waits for the lease holder's `capture.flush` before it observes whatever
 * head is registered: a full ship of a large small-class delta, not a cadence window.
 */
export const CHECKPOINT_FLUSH_TIMEOUT = Duration.seconds(20);

/** A status read reads a counter; it never waits on a ship. */
export const CAPTURE_STATUS_TIMEOUT = Duration.seconds(10);

/** Between two looks at whether such an answer was published. */
export const EVIDENCE_SETTLE_LOOK = Duration.millis(25);

/**
 * How long a checkpoint's look at the lease holder may wait to publish the answer its flush got:
 * the executor's evidence permit is held only while one answer is published or one decision is
 * sent. Past it the checkpoint observes the registered head, and the answer stays unpublished
 * until a later one is (`fencedObservation`).
 */
export const CHECKPOINT_PUBLISH_WAIT = Duration.seconds(20);

/** Between two looks at a running drain's word on its executor (`drainWordFor`). */
export const DRAIN_WORD_LOOK = Duration.millis(50);

/** How many times a claim reads its standby's status to learn whether a re-plan took. */
export const STANDBY_IDENTITY_READS = 3;

/** Workspace statuses a hot entry can still serve from; anything else drains it. */
/** What the platform says of one workspace (`lookupWorkspace`). */
export type WorkspaceLookup =
  | { readonly kind: "found"; readonly workspace: WorkspaceRef; readonly status: string }
  | { readonly kind: "kept"; readonly workspace: WorkspaceRef; readonly status: string }
  | { readonly kind: "gone"; readonly status: string }
  | { readonly kind: "unknown"; readonly error: string };

/**
 * The drain states sealant records once a capture executor's drain is over and nothing of it is kept
 * (`WorkspaceCaptureDrain.state`, sealant's next SDK): removed after its drain, saved, gone, or its
 * unsaved captures discarded by the owner.
 */
export const ENDED_DRAIN_STATES: ReadonlySet<string> = new Set([
  "stopped",
  "saved",
  "gone",
  "discarded",
]);

export const workspaceIsLive = (status: string) =>
  status === "queued" || status === "running" || status === "ready";

/** What a lookup of a live lease holder's workspace found (`leaseHolderWorkspace`). */
export type HolderLookup =
  | { readonly kind: "none" }
  | { readonly kind: "live"; readonly workspace: WorkspaceRef }
  | { readonly kind: "not-live"; readonly state: string }
  | {
      readonly kind: "failed";
      readonly status: number | null;
      readonly code: string;
      readonly message: string;
    };

/**
 * The platform positively says there is no such workspace (a 404, or the contract's
 * `WorkspaceNotFoundError`). Every other failure is only a failure to answer.
 */
export const workspaceMissing = (error: unknown): boolean => {
  if (error instanceof SealantPlatformError) {
    return error.status === 404 || error.code === "WorkspaceNotFoundError";
  }
  return typeof error === "object" && error !== null && "status" in error && error.status === 404;
};

/**
 * What a relaunch launches once its old executor has drained, kept beside the drain so a restart
 * in between finishes it (`SessionCaptureDrainsRepo.planRelaunch`):
 * - `resume`: a plain resume with the harness (or `shell`); nothing was asked of the agent;
 * - `launch`: the exact launch that was asked — its argv (a PTY follow-up's prompt rides in it),
 *   the protocol start with its opening prompt, who asked, and the correlation id the process and
 *   the opening turn carry, so the launch and its opening turn happen exactly once;
 * - `pickup`: an executor replacement's resume of the holder's agent, which a launch under way
 *   held off (SLNT-167).
 *
 * The column holds one plan, and every writer but the owner's Stop swaps it only from what it
 * read (`SessionCaptureDrainsRepo.swapRelaunch`). `id` is whose plan it is: the launch that wrote it ends only
 * its own (`endPlannedLaunch`). `pickup` is a replacement's pickup this plan owes: a pickup held
 * off by a launch is added to that launch's plan rather than written over it, and is left as a
 * plan of its own if that launch starts nothing.
 */
export const RelaunchStart = Schema.Struct({
  mode: Schema.optional(Schema.Literals(["pty", "protocol"])),
  prompt: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  effort: Schema.optional(Schema.Literals(EFFORT_LEVELS)),
  permissionMode: Schema.optional(Schema.Literals(PERMISSION_MODES)),
  speed: Schema.optional(Schema.Literals(SPEED_MODES)),
});

export const PlanOwnership = {
  id: Schema.optional(Schema.String),
  pickup: Schema.optional(Schema.NullOr(Schema.String)),
};

export const RelaunchPlan = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("resume"), harness: Schema.String, ...PlanOwnership }),
  Schema.Struct({
    kind: Schema.Literal("launch"),
    argv: Schema.Array(Schema.String),
    launchCorrelationId: Schema.String,
    start: Schema.NullOr(RelaunchStart),
    author: Schema.NullOr(Schema.String),
    resumeId: Schema.NullOr(Schema.String),
    ...PlanOwnership,
  }),
  Schema.Struct({ kind: Schema.Literal("pickup"), harness: Schema.String, id: Schema.String }),
]);

export type RelaunchPlan = typeof RelaunchPlan.Type;

export const RelaunchPlanJson = Schema.fromJsonString(RelaunchPlan);

export const encodeRelaunchPlan = Schema.encodeSync(RelaunchPlanJson);

export const decodeRelaunchPlan = Schema.decodeUnknownOption(RelaunchPlanJson);

/** A stored plan; a bare harness is a `resume` of it (the first shape 0077 stored). */
export const readRelaunchPlan = (stored: string): RelaunchPlan =>
  Option.getOrElse(
    decodeRelaunchPlan(stored),
    (): RelaunchPlan => ({
      kind: "resume",
      harness: stored,
    }),
  );

/** Whose a stored plan is: its id, or, for one stored before plans had ids, the text itself. */
export const planIdOf = (stored: string): string => readRelaunchPlan(stored).id ?? stored;

/** The harness whose pickup a stored plan owes, or null. */
export const pickupOwedBy = (plan: RelaunchPlan): string | null =>
  plan.kind === "pickup" ? plan.harness : (plan.pickup ?? null);

/**
 * What a plan's launch leaves once it has run its course: nothing when it started an agent, which
 * the pickup it owed resumes too; a pickup plan of its own when it started nothing and owed one.
 */
export const afterPlannedLaunch = (stored: string, launched: boolean): string | null => {
  const plan = readRelaunchPlan(stored);
  const owed = plan.kind === "pickup" ? null : pickupOwedBy(plan);
  return launched || owed === null
    ? null
    : encodeRelaunchPlan({ kind: "pickup", harness: owed, id: crypto.randomUUID() });
};

/**
 * The executor answered an ask: its evidence fence now clears only with a publication (review
 * 2026-09-28 (8) #4).
 */
export const markAnswered = (fence: { answered: boolean }) =>
  Effect.sync(() => {
    fence.answered = true;
  });

/** A log about evidence: its failure is its own, never the evidence's. */
export const evidenceLog = (log: Effect.Effect<void>) =>
  log.pipe(catchUnlessInterrupted(() => Effect.void));

/** One ask's fence: its ticket, and how far its answer got. */
export interface EvidenceFence {
  readonly ticket: number;
  readonly holder: string;
  answered: boolean;
  published: boolean;
}

// ── Drain, then terminate (ADR-0002, "Stop drains, then terminates") ─────────
/**
 * What a drain came to: `terminated` (saved, stopped, termination observed); `stop-requested`
 * (saved and the stop taken, its end not observed yet: the lease stays until it lapses or the
 * end is seen); `gone` (the platform had already ended it — nothing left to save or stop); `kept`
 * (not saved: the workspace stays up and the intent stays for the next sweep); `in-use`
 * (something reopened the workspace while it drained: nothing stopped); `discarded` (the
 * owner's "discard unsaved and stop" took over).
 */
export type DrainOutcome =
  | "terminated"
  | "stop-requested"
  | "gone"
  | "kept"
  | "in-use"
  | "discarded";

/** What a drain carries from one pass to the next. */
export interface DrainState {
  previous: CaptureReading | null;
  progressAtMs: number;
  begun: boolean;
  standbyLooked: boolean;
}
/** How many projects' compressed footprints are kept, and for how long. */
export const FOOTPRINT_PROJECTS = 1_024;
export const FOOTPRINT_KEPT = Duration.minutes(5);
