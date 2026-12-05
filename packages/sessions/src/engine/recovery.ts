import { type ExecutorAccess } from "@mend/db";
import { type SessionProcess } from "@mend/domain/workbench";
import { Effect, Duration } from "effect";

import { mayWorkIn } from "../workspace-caller.ts";
import { readRelaunchPlan, encodeRelaunchPlan } from "./capture.ts";

/** A planned launch's opening prompt no process accepted yet: its plan stays. */
export const OPENING_PROMPT_NOT_DELIVERED = "opening prompt not delivered";

/** How many launches a planned relaunch tries in one process before it only keeps its plan. */
export const PLANNED_LAUNCH_ATTEMPTS = 3;

/** How many passes a removed person's wind-down makes over what is still live, and the pause. */
export const WIND_DOWN_ROUNDS = 3;

export const WIND_DOWN_RETRY = Duration.seconds(5);

/** How often the lease reaper's tick also reconciles who may work where (`reconcileAccess`). */
export const ACCESS_RECONCILE_MS = 60_000;

/** How many sessions a wind-down or an access reconciliation ends at once. */
export const WIND_DOWN_CONCURRENCY = 4;

/** The line of a session stopped because its owner is no longer a member of the organization. */
export const STOPPED_NOT_MEMBER = "stopped · you are no longer a member of this organization";

/** The line of a joined session stopped because its owner can no longer see the project. */
export const STOPPED_LOST_SIGHT =
  "stopped · you can no longer see this project, and this session ran in another person's workspace";

/** The line of a session stopped because the person whose executor it ran in lost access. */
export const EXECUTOR_RETIRED =
  "stopped · the workspace creator is no longer an organization member · start again in a workspace of your own";

/**
 * What becomes of a person's live session in an executor once access changes (reconciliation and
 * the restore of a running agent; review 3 of mend#558, P1). Null: it keeps running. Only lending
 * ends a session here: a session in its owner's own executor runs on its owner's own logins and
 * keeps running when the project merely goes private, as the setting promises ("their sessions
 * keep running until they end"). So:
 * - its owner is no longer a member of the project's organization: stopped, wherever it runs;
 * - it runs in someone else's executor and its owner can no longer see the project: stopped;
 * - it runs in someone else's executor whose creator is no longer a member: stopped, and the
 *   creator's own sessions stop by the first rule, so the executor is saved and retired.
 * A creator who is still a member is never retired, whatever they can see.
 */
export const accessStopReason = (
  access: ExecutorAccess,
  owner: string,
): { readonly code: string; readonly words: string } | null => {
  if (access.askerRole === null) return { code: "not_member", words: STOPPED_NOT_MEMBER };
  if (owner === access.creatorUserId) return null;
  if (!mayWorkIn(access.askerRole, owner, access.project)) {
    return { code: "no_standing", words: STOPPED_LOST_SIGHT };
  }
  if (access.creatorRole === null) return { code: "creator_not_member", words: EXECUTOR_RETIRED };
  return null;
};

/**
 * The observer's answer when the home could not be read this pass (a head that is not there or
 * still saving, a blob or manifest read that failed): no answer, so nothing is ended or started.
 */
export const HOME_UNREAD = "unread" as const;

/**
 * Where the external-agent observer reads one session's agents run by hand, and what else writes
 * there (`SessionEngine.observationSightOf`).
 */
export interface ObservationSight {
  /** Whose saved directory is read (docs/adr/0016); null for a shared home. */
  readonly person: string | null;
  /** The co-located home on disk, for the unreadable warning; null when read from captures. */
  readonly home: string | null;
  /**
   * The newest transcript of `harness` that could be this session's: conversation `following`'s
   * when named, else the newest no other session holds. The co-located home is the session's own
   * and takes its newest.
   */
  readonly locate: (
    harness: string,
    following: string | null,
  ) => Effect.Effect<
    | {
        readonly providerSessionId: string | null;
        readonly mtimeMs: number;
      }
    | null
    | typeof HOME_UNREAD
  >;
  /** Processes whose agents write into the same home: their writes are not external. */
  readonly writers: ReadonlyArray<SessionProcess>;
  /** Writes before this, less the skew, predate the session in a home that outlives it. */
  readonly sinceMs: number;
}

/**
 * A replacement's pickup that a launch under way held off: a plan of its own when none is
 * planned, else owed by the plan there, which is kept as it is. A launch plan's opening prompt
 * outlives the pickup; a plan that already owes one is left alone.
 */
export const owingPickup = (stored: string | null, harness: string): string => {
  if (stored === null) {
    return encodeRelaunchPlan({ kind: "pickup", harness, id: crypto.randomUUID() });
  }
  const plan = readRelaunchPlan(stored);
  if (plan.kind === "pickup" || plan.pickup != null) return stored;
  return encodeRelaunchPlan({ ...plan, id: plan.id ?? stored, pickup: harness });
};

/** After the owner's Stop, nothing owes a pickup: one alone goes, one owed by a plan comes off. */
export const withoutPickup = (stored: string | null): string | null => {
  if (stored === null) return null;
  const plan = readRelaunchPlan(stored);
  if (plan.kind === "pickup") return null;
  return plan.pickup == null ? stored : encodeRelaunchPlan({ ...plan, pickup: null });
};
