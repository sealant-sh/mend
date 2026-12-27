import type { ProjectNotFoundError, SessionNotFoundError } from "@mend/db";
import type { SessionId } from "@mend/domain";
import {
  BOAT_LAUNCH_REFUSAL_CODES,
  type HarnessLayout,
  type HistoryAdmissionRefusedError,
  type LaunchStart,
  type LinuxIdentity,
  type Project,
  type ProjectRepository,
  type Session,
  type SessionDotfiles,
  type Worktree,
} from "@mend/domain/workbench";
import { SealantPlatformError } from "@mend/sealant";
import { Cause, Effect } from "effect";

import type { ResolvedDotfilesArchive, DotfilesResolveError } from "../../dotfiles.ts";
import type { LaunchLayout } from "../../harness-layout-steps.ts";
import type {
  HarnessStateCommandError,
  HarnessStateInvalidError,
  HarnessStateIOError,
  HarnessStateNotFoundError,
} from "../../harness-state.ts";
import { type RelaunchPlan, pickupOwedBy, planIdOf, readRelaunchPlan } from "../capture.ts";
import type { ProcessWatch } from "../drains/process-watch.ts";
import type { LegacyBenchReadOnlyError, SessionLaunchSetupError } from "../errors.ts";
import type { CaptureHarvestsShape } from "../executors/capture-harvests.ts";
import type { ResolvedComputePlacement } from "../placement/index.ts";
import type { WorkspaceCreatesShape } from "../provisioning/workspace-create.ts";
import type { platformShape } from "../provisioning/workspace-inputs.ts";
import { LaunchRefusedError, type EngineRefusal } from "../refusals.ts";
import type { StandbysShape } from "../standbys.ts";
import { failureWords } from "../unrecorded.ts";
import type { LaunchPlan } from "./launch-plan.ts";

/** What a fresh launch can fail with, at any of its phases. */
export type FreshLaunchError =
  | SessionNotFoundError
  | LegacyBenchReadOnlyError
  | SealantPlatformError
  | EngineRefusal
  | ProjectNotFoundError
  | HarnessStateIOError
  | HarnessStateNotFoundError
  | HarnessStateInvalidError
  | HarnessStateCommandError
  | DotfilesResolveError
  | SessionLaunchSetupError
  | HistoryAdmissionRefusedError;

/** The saved harness state a relaunch restores, as the session's last settle harvested it. */
type LocatedHarnessState = NonNullable<
  Effect.Success<ReturnType<CaptureHarvestsShape["harnessStateFor"]>>
>;

/** A fresh launch admitted (`FreshLaunchAdmissions`): what every later phase starts from. */
export interface AdmittedLaunch {
  /** A wake of the session's workspace: it holds the workspace and starts no agent. */
  readonly waking: boolean;
  /** The plan the launch runs: a wake's is a hold. */
  readonly plan: LaunchPlan;
  readonly session: Session;
  readonly project: Project;
  /** The project's repository the worktree is a checkout of. */
  readonly repository: ProjectRepository;
  /** The session's worktree in the project's store. */
  readonly worktree: string;
  /** The owner asked that only their selected agent's login go into the workspace. */
  readonly selectedOnly: boolean;
  readonly shape: ReturnType<typeof platformShape>;
  /** The saved state's manifest; null when nothing was saved or the plan skips the restore. */
  readonly manifest: LocatedHarnessState["manifest"] | null;
  readonly stateDir: string;
  /** Capture mode: the key of this session's create that never answered, asked again. */
  readonly reusedCreateKey: string | null;
  /** The id the process row and the opening turn carry: a planned relaunch may mint one. */
  readonly correlationId: LaunchPlan["launchCorrelationId"];
  /** The person the launch runs as: the owner, or the account a wake names. */
  readonly ownerUserId: string;
  /** Actual caller triggering this launch (may differ from `ownerUserId` on shared conversations). */
  readonly launcherUserId: string | null;
  /** The session's socket directory, bound before the replacement executor exists. */
  readonly socketDir: string;
  /** Where this launch runs: the server or a resolved paired compute node. */
  readonly resolvedPlacement: ResolvedComputePlacement;
}

/** A claimed person standby's layout as its prepare found it, and its owner's dotfiles. */
export interface ClaimedPerson {
  readonly executorLayout: HarnessLayout;
  readonly layoutFallback: string | null;
  readonly opencodeRestored: ReadonlyArray<LinuxIdentity>;
  readonly personDotfiles: ReadonlyArray<ResolvedDotfilesArchive>;
  readonly dotfiles: SessionDotfiles;
}

/** The executor a fresh launch runs in: a claimed standby, adopted, or a cold one it created. */
export type ProvisionedExecutor =
  | NonNullable<Effect.Success<ReturnType<StandbysShape["adoptClaimedWorkspace"]>>>
  | Effect.Success<ReturnType<WorkspaceCreatesShape["provisionWorkspace"]>>;

/**
 * The executor a launch holds between its provision and its process row: what the launch's one
 * exit handler ends when the launch does not reach the row (`launchInternalBody`). Null outside
 * that window.
 */
export interface UnrecordedExecutor {
  cleanup: ((cause: Cause.Cause<unknown>) => Effect.Effect<void>) | null;
}

/**
 * What a fresh launch holds while it acquires its executor and until its process row names it.
 * Each phase reads it and sets what it learns, and the launch's exit handler reads it to end what
 * the launch holds (`holdUnrecorded`): a claimed standby that falls back to a cold executor
 * replaces most of it.
 */
export interface FreshLaunchHold {
  /** The session's socket directory: bound again when a claimed standby's end took it. */
  socketDir: string;
  /** The layout the executor runs in, decided for it before its create commits to it. */
  launchLayout: LaunchLayout;
  /** Capture mode: the lease this launch claimed for its executor. */
  launchClaim: { readonly epoch: number } | null;
  /** What the platform's cap counts from: a claimed standby's creation, else before the create. */
  executorStartedAt: Date;
  /**
   * The platform accepted a create of this launch: an executor may exist and keeps the lease. A
   * cold provision that failed before then ran no executor, and its claim is released.
   */
  executorCreated: boolean;
  /** The launch identity of the executor this launch asks for: set by each create before it is asked. */
  launchId: string | null;
  /** Co-located: the session's row names this launch's workspace (`recordAcceptedWorkspace`). */
  workspaceRecorded: boolean;
  /** The key this launch's create is asked under, written on the row right before it is asked. */
  createKey: string | null;
  /** The capture this launch's setup commands were skipped for, said once the launch starts. */
  setupSkippedFrom: number | null;
  /** The fence of the take on the session's conversation, until the process row records it. */
  heldFence: number | null;
}

/** One fresh launch, as its phases after the claim see it. */
export interface FreshLaunchContext {
  readonly sessionId: SessionId;
  readonly admitted: AdmittedLaunch;
  readonly hold: FreshLaunchHold;
  readonly unrecorded: UnrecordedExecutor;
  /** A claimed standby was adopted: the pool's row names its executor until the session's does. */
  readonly adopted: boolean;
  /** The session's worktree, read once its lease is claimed: its runtime and access policy. */
  readonly launchWorktree: Worktree;
}

/**
 * How a fresh launch settles its session after a step fails. A failed provision settles it, so a
 * fire-and-forget launcher (the web) never strands a row in "starting"; a defect too. Only an
 * interruption (a shutdown) leaves the row for the next start, and a launch its owner stopped
 * keeps the stop's words.
 */
export const launchSettles = (
  settleSession: ProcessWatch["Service"]["settleSession"],
  stoppedDuringLaunch: (sessionId: SessionId) => boolean,
  sessionId: SessionId,
) => ({
  settleOnFailure: <A>(effect: Effect.Effect<A, SealantPlatformError | EngineRefusal>) =>
    effect.pipe(
      Effect.tapCause((cause) =>
        Cause.hasInterruptsOnly(cause) || stoppedDuringLaunch(sessionId)
          ? Effect.void
          : settleSession(sessionId, "failed", launchEndWords(Cause.squash(cause))).pipe(
              Effect.ignore({
                log: "Warn",
                message: "session engine: settle session failed; skipped",
              }),
            ),
      ),
    ),
  /** Settles the session failed after a step's failure or defect; an interruption leaves it. */
  settleFailedUnlessInterrupted: (cause: Cause.Cause<unknown>, words: string) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.void
      : settleSession(sessionId, "failed", `${words}: ${failureWords(cause)}`).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: settle session failed; skipped",
          }),
        ),
});

/**
 * An executor create sealant refused (a 4xx), so it made nothing under that attempt: its own
 * refusal, or Mend's words for one (a login or layout the create was refused for).
 */
export const createRefused = (error: unknown): boolean =>
  error instanceof SealantPlatformError
    ? error.status !== null && error.status >= 400 && error.status < 500
    : error instanceof LaunchRefusedError && error.reason !== "no-one-to-run-as";

/** Boat workspaces sealant refused before anything ran, by sealant's code for them. */
const BOAT_REFUSED_CODES: ReadonlySet<string> = new Set(BOAT_LAUNCH_REFUSAL_CODES);

/**
 * A launch that did not start, for its session line: refused before anything ran (a login the
 * person has not connected, a layout Mend cannot run, a Boat workspace sealant refused), in a join's
 * words, failed in Boat (the Boat failure table's words), or failed.
 */
export const launchEndWords = (error: unknown): string => {
  const message = error instanceof Error ? error.message : String(error);
  const refused =
    (error instanceof LaunchRefusedError &&
      (error.reason === "person-login" ||
        error.reason === "harness-layout" ||
        error.reason === "compute-placement")) ||
    (error instanceof SealantPlatformError && BOAT_REFUSED_CODES.has(error.code));
  if (refused) return `launch refused · ${message}`;
  if (error instanceof SealantPlatformError && error.boat !== undefined) {
    return `launch failed · ${message}`;
  }
  return `launch failed: ${message}`;
};

/** The key an executor create is asked under: the session, when it was asked, a nonce. */
export const executorCreateKeyFor = (sessionId: SessionId, askedAt: Date) =>
  `launch:${sessionId}:${askedAt.getTime()}:${crypto.randomUUID()}`;

/**
 * A launch asked while a previous executor still has to drain: a `launch` plan when anything was
 * asked of the agent (a correlation id, a protocol start), else a plain `resume`.
 */
export const relaunchPlanOf = (input: {
  readonly harness: string;
  readonly argv: ReadonlyArray<string>;
  readonly hasNativeImport: boolean;
  readonly launchCorrelationId: string | null;
  readonly start: LaunchStart | null;
  readonly author: string | null;
  readonly resumeId: string | null;
}): Exclude<RelaunchPlan, { readonly kind: "pickup" }> & { readonly id: string } => {
  const id = crypto.randomUUID();
  const resume: Extract<RelaunchPlan, { readonly kind: "resume" }> & { readonly id: string } = {
    kind: "resume",
    harness: input.argv[0] === "bash" ? "shell" : input.harness,
    id,
  };
  if (input.hasNativeImport) return resume;
  if (input.launchCorrelationId === null && input.start === null) return resume;
  return {
    kind: "launch",
    argv: [...input.argv],
    launchCorrelationId: input.launchCorrelationId ?? `relaunch:${crypto.randomUUID()}`,
    start: input.start,
    author: input.author,
    resumeId: input.resumeId,
    id,
  };
};

/**
 * The pickup a launch's plan takes over from the plan it replaces: whatever that plan owed. A
 * pickup plan this very launch is carrying out (`carrying`) is not owed again: it is this launch.
 */
export const pickupTakenOver = (
  stored: string | null,
  carrying: string | undefined,
): string | null => {
  if (stored === null) return null;
  const plan = readRelaunchPlan(stored);
  if (plan.kind === "pickup" && planIdOf(stored) === carrying) return null;
  return pickupOwedBy(plan);
};
