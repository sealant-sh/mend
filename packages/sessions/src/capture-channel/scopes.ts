import type { ProjectId, WorktreeId } from "@mend/domain";
import type { CaptureManifest } from "@mend/store";
import type { Effect } from "effect";

import type { RegisterSealOutcome } from "./wire.ts";

/**
 * What a plan tells the session beside its answer (review 2026-09-28 (13) #1, (14) #3): `waiting`
 * — the head's git section could not be verified now, and the executor was told to ask again;
 * `blocked` — git rejected the head's git section, and the executor was refused; `planned` — the
 * head was planned (whatever an earlier `waiting` or `blocked` said no longer holds). `launchId`:
 * the launch whose plan it is — the session hears only its current launch's (review 2026-09-28
 * (14) #1).
 */
export type CapturePlanNotice =
  | { readonly kind: "waiting"; readonly words: string; readonly launchId: string }
  | { readonly kind: "blocked"; readonly words: string; readonly launchId: string }
  | { readonly kind: "planned"; readonly launchId: string };

/**
 * The seal problem a git section Mend's verification failed is named by — at the register (the
 * section verified there) and on a re-ask (verified again by `lateSealChecks`): a verdict reached
 * on this capture's bytes in this process, never the row's older word alone.
 */
export const GIT_SECTION_FAILED = "git section failed";

/**
 * What the registrar answered a register about the `final_seal` it carried (`RegisterSealOutcome`),
 * told to the session the executor saves: `gitSectionFailed` when it was refused because the git
 * section of this very capture failed verification on this ask (`GIT_SECTION_FAILED`) — git's
 * word on its content, which no later ask changes. A seal withheld because a check could not
 * finish (`unavailable`, `verifying`) never says so, whatever the row recorded before.
 * `unfinished`: what those checks could not finish, in the checks' own words, when the seal was
 * withheld because of it (`unavailable`); absent otherwise. What the session says behind `final
 * seal not confirmed` (SLNT-1381).
 */
export interface CaptureSealNotice {
  readonly n: number;
  readonly captureId: string;
  readonly epoch: number;
  readonly outcome: RegisterSealOutcome;
  readonly gitSectionFailed: boolean;
  readonly unfinished?: string;
}

/** `the git section could not be verified`, with the verifier's own words when it gave some. */
export const gitSectionUnverified = (detail: string | null): string =>
  detail === null || detail.trim() === ""
    ? "the git section could not be verified"
    : `the git section could not be verified: ${detail.trim()}`;

/** Every `waiting` notice's words begin with this — a launch's words, cleared once it starts. */
export const PLAN_WAITING_PREFIX = "launch waiting · ";

/** Every `blocked` notice's words begin with this — cleared once a plan goes ahead. */
export const PLAN_BLOCKED_PREFIX = "launch blocked · ";

/** The session's words while a plan waits for Mend to verify capture `n`'s git section. */
export const planWaitingWords = (n: number): string =>
  `${PLAN_WAITING_PREFIX}capture ${n}'s git section could not be verified on the Mend host · asked again`;

/** The session's words once a plan was refused because git rejected capture `n`'s git section. */
export const planBlockedWords = (n: number): string =>
  `${PLAN_BLOCKED_PREFIX}capture ${n}'s git section failed verification · discard or contact the operator`;

/**
 * How many checks in a row may end with the same unexplained git words before the row is
 * recorded `failed` (review 2026-09-28 (14) #4).
 */
export const UNEXPLAINED_CHECKS_BOUND = 5;

/**
 * Capture uplink policy for a launch (ADR 0030 §5.A, SLNT-1588):
 * - `"standard"`: server compute with datacenter-class bandwidth.
 * - `"home-uplink"`: paired personal computer over a residential uplink; keeps `small` captures
 *   and `final`/drain flushes on the unthrottled fast lane while pacing sustained non-final `bulk`
 *   batches and using 5 MiB multipart parts so Wi-Fi blips retry less and `small` preempts faster.
 */
export type CaptureUplinkPolicy = "standard" | "home-uplink";

/** One checkout a root's plan names, and where it is laid out. */
export interface ScopeCheckout {
  /** The repository's name, and its directory's under `/workspace/repo`. */
  readonly name: string;
  readonly worktreeId: WorktreeId;
}

export interface CaptureScope {
  readonly worktreeId: WorktreeId;
  /**
   * The checkouts around which `worktreeId` is the root (`Session.rootWorktreeId`). Its plan names
   * each, claimed for the same launch. Absent for a checkout, which plans itself alone.
   */
  readonly checkouts?: ReadonlyArray<ScopeCheckout>;
  /** Planned beside a root, whose own plan carries what travels once per workspace. */
  readonly besideRoot?: boolean;
  readonly projectId: ProjectId;
  /**
   * The executor is being drained, kept or recovered (the session has a drain under way): its
   * `upload.urls` calls are not metered, and neither `upload.urls` nor `capture.register`
   * refuses its bytes for the byte quota — it is saving what only it holds (cross-repo decision
   * 30).
   */
  readonly unmetered?: boolean;
  /** Who a claim is recorded for — the session whose executor this is. */
  readonly executorId: string;
  /**
   * Which physical executor of that session is asking: its launch identity, the create's
   * idempotency key its channel token was issued for (cross-repo decision 5). `plan.get` names
   * it as the executor; a `final_seal` is recorded only when it names it. Absent: the session id,
   * what an executor launched before launch identities was planned as.
   */
  readonly launchId?: string;
  /** The project's compressed footprint in bytes (its base git packs); 0 = unknown, floor applies. */
  readonly footprintBytes: number;
  /** Uplink pacing profile (`"home-uplink"` on paired PCs, `"standard"` on server compute). */
  readonly uplinkPolicy?: CaptureUplinkPolicy;
  /**
   * Told what a plan did instead of restoring the head, or that it could not plan yet (review
   * 2026-09-28 (13) #1): the engine says it in the session's summary. Absent: logged only.
   */
  readonly planNotice?: (notice: CapturePlanNotice) => Effect.Effect<void>;
  /** Told every seal answer a register gave (`CaptureSealNotice`). Absent: logged only. */
  readonly sealNotice?: (notice: CaptureSealNotice) => Effect.Effect<void>;
}

/** What a standby's `plan.get` is answered with: the base plan Mend prepared for it. */
export interface StandbyPlan {
  readonly captureId: string;
  readonly manifestKey: string;
  readonly manifest: CaptureManifest;
}

/**
 * The routes for a standby executor — no worktree, no lease, no chain (`hot-pool.ts`
 * "Capture-mode standby"). `plan.get` answers the base plan under the placeholder name and the
 * synthetic epoch (the daemon booted without a worktree id and takes both from the answer);
 * heartbeats are acknowledged so the daemon never pauses; anything that would write is refused
 * as `lease-lost` until a claim gives this executor a worktree and its replan asks again.
 */
export interface StandbyScope {
  readonly alias: string;
  readonly projectId: ProjectId;
  readonly executorId: string;
  /** The standby executor's launch identity (`CaptureScope.launchId`). */
  readonly launchId?: string;
  readonly epoch: number;
  /** The plan for the platform the executor names, when it names one. */
  readonly plan: (platform: string | undefined) => Effect.Effect<StandbyPlan, unknown>;
  /**
   * Each repository of a project with several, planned from the standby's first boot: one that
   * booted without them holds a Git repository at `/workspace/repo` and can never take a worktree
   * of this project. Each has a placeholder of its own.
   */
  readonly checkouts?: ReadonlyArray<StandbyCheckout>;
}

/** One repository a standby is planned with. */
export interface StandbyCheckout {
  readonly name: string;
  readonly alias: string;
  readonly plan: (platform: string | undefined) => Effect.Effect<StandbyPlan, unknown>;
}

/**
 * The capture routes for a dedicated read-only server preview workspace (ADR 0030 §6, SLNT-1586).
 * `plan.get` returns the worktree's head capture under a synthetic read-only epoch without
 * claiming or mutating `worktree_leases`; heartbeats succeed without touching leases; every write
 * route (`upload.urls`, `upload.complete`, `capture.register`, `change.summary`) refuses with
 * `403 read-only-preview`.
 */
export interface ReadOnlyPreviewScope {
  readonly worktreeId: WorktreeId;
  /** The checkouts around which `worktreeId` is the root, planned beside it (`CaptureScope`). */
  readonly checkouts?: ReadonlyArray<ScopeCheckout>;
  readonly projectId: ProjectId;
  readonly executorId: string;
  readonly launchId: string;
  /** Synthetic non-authoritative epoch returned in `plan.get`; never written to `worktree_leases`. */
  readonly epoch: number;
  /** Optional observer invoked when `plan.get` resolves the head capture to materialize. */
  readonly onPlanned?: (
    head: { readonly n: number; readonly captureId: string } | null,
  ) => Effect.Effect<void>;
}
