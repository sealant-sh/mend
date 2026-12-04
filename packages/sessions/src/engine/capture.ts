import type { OrganizationSettingsRepo } from "@mend/db";
import {
  SessionsRepo,
  HotWorkspacesRepo,
  WorktreesRepo,
  AgentMemoryRepo,
  SessionProcessesRepo,
  ServiceForwardsRepo,
  SessionChannelTokensRepo,
  SetupRunsRepo,
  UserAgentLoginsRepo,
} from "@mend/db";
import { SessionId, type ProjectId, type WorktreeId, SealantWorkspaceId } from "@mend/domain";
import { makeKeyedLocks } from "@mend/domain/keyed-locks";
import {
  type Session,
  type Project,
  type CaptureThroughput,
  type CaptureReading,
  CAPTURE_SEAL_UNRESTORABLE,
  captureSealUnfinishedDetail,
  observeCaptureThroughput,
  captureBehindReason,
  captureSaved,
  captureSnapFailing,
  captureSnapDetailOf,
  captureIncompleteReasonOf,
  captureUnsavedWordsOf,
  checkpointSourceWords,
  captureCaughtUp,
  CheckpointSource,
  type CapturePosition,
  saveCoversUnsaved,
  leaseWaitWords,
  holdsWorkspace,
  isWakeShell,
  CAPTURE_EXECUTOR_RETAINED,
  EFFORT_LEVELS,
  PERMISSION_MODES,
  SPEED_MODES,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  type ProcessUser,
  type CaptureFlushKind,
  asSealantUser,
  SealantPlatformError,
  forkSealantAwaited,
  forkSealantBackground,
  type WorkspaceStopOptions,
  SealantClient,
  type WorkspaceRef,
} from "@mend/sealant";
import {
  decodeManifest,
  bulkSectionFor,
  git,
  bulkSectionsByPlatform,
  DeploymentConfig,
} from "@mend/store";
import { inOwnTrace } from "@mend/telemetry";
import { type WorkspaceCaptureSource, type WorkspaceCredentialsOptions } from "@sealant/sdk";
import {
  Cache,
  Effect,
  Option,
  Result,
  Config,
  Duration,
  Cause,
  Deferred,
  Fiber,
  Exit,
  Schema,
  Clock,
  Context,
  Layer,
  Scope,
} from "effect";

import { unreadableOutsideMemory } from "../agent-memory.ts";
import {
  type CapturePlanNotice,
  type CaptureSealNotice,
  type SessionCaptureApi,
  type CaptureRouteError,
  PLAN_WAITING_PREFIX,
  PLAN_BLOCKED_PREFIX,
} from "../capture-channel.ts";
import type { CaptureRuntime } from "../capture-runtime.ts";
import { readCaptureReport, CaptureDrainPolicy } from "../capture-runtime.ts";
import {
  PLATFORM_PROBE_SCRIPT,
  platformKeyOf,
  detectInstallCommand,
  parseNpmMirrorUrl,
  runInstallCommand,
  dependencyInstallDoneLine,
} from "../dependency-cache.ts";
import { EXECUTOR_SOCKET_CHANNEL_URL } from "../executor-sockets.ts";
import { narrowsToOwnLogin } from "../harness-layout-steps.ts";
import { HARNESS_HOME_MOUNT_PATH } from "../harness-state.ts";
import {
  standbyWorktreeAlias,
  standbyEpochOf,
  isStandbyPlaceholderAnswer,
  type StandbyPlaceholder,
} from "../hot-pool.ts";
import { makeLaunchGate } from "../launch-gate.ts";
import type { ResourceRuntime } from "../resources/runtime.ts";
import { makeScreenPasswords } from "../screen/passwords.ts";
import { SessionRepository } from "../session-repository.ts";
import { SessionPrincipals } from "./principals.ts";
import { LaunchCancelledError } from "./refusals.ts";
import { type CaptureFlushObservation } from "./service.ts";
import { stopUnderWay as stopUnderWayIn, SessionScopeRegistry } from "./session-scope-registry.ts";
import { DEPENDENCY_INSTALL_SKIPPED_PREFIX, SessionWords } from "./session-words.ts";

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
const placesMemoryHome = (reading: CaptureReading, kind: CaptureFlushKind): boolean => {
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
const noAnswer = () => Effect.succeed(null);

const dependencyInstallSkippedWords = (n: number) =>
  `${DEPENDENCY_INSTALL_SKIPPED_PREFIX} · capture ${n} manifest unavailable`;

/**
 * A summary without the plan notice appended to it (`noteCapturePlan`): what it said before a plan
 * waited or was refused; null when the notice was all it said.
 */
const withoutPlanNotice = (summary: string | null): string | null => {
  if (summary === null) return null;
  for (const prefix of [PLAN_WAITING_PREFIX, PLAN_BLOCKED_PREFIX]) {
    if (summary.startsWith(prefix)) return null;
    const at = summary.indexOf(` · ${prefix}`);
    if (at >= 0) return summary.slice(0, at);
  }
  return summary;
};

/** Every "executor lost" summary starts with this; a replacement's first word ends it. */
const EXECUTOR_LOST_PREFIX = "executor lost";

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
const keptDrainReading = (session: Session) =>
  JSON.stringify([
    session.captureDrain,
    session.sealantWorkspaceId,
    session.captureIncompleteReason,
    session.capturePending,
    session.capturePendingBytes,
    session.captureRefused,
  ]);

/** What replaces it once the replacement executor's first heartbeat or register lands. */
const EXECUTOR_REPLACED_SUMMARY = "picked up · executor replaced";

/**
 * How long a checkpoint waits for the lease holder's `capture.flush` before it observes whatever
 * head is registered: a full ship of a large small-class delta, not a cadence window.
 */
export const CHECKPOINT_FLUSH_TIMEOUT = Duration.seconds(20);

/** A status read reads a counter; it never waits on a ship. */
export const CAPTURE_STATUS_TIMEOUT = Duration.seconds(10);

/** Between two looks at whether such an answer was published. */
const EVIDENCE_SETTLE_LOOK = Duration.millis(25);

/**
 * How long a checkpoint's look at the lease holder may wait to publish the answer its flush got:
 * the executor's evidence permit is held only while one answer is published or one decision is
 * sent. Past it the checkpoint observes the registered head, and the answer stays unpublished
 * until a later one is (`fencedObservation`).
 */
const CHECKPOINT_PUBLISH_WAIT = Duration.seconds(20);

/** Between two looks at a running drain's word on its executor (`drainWordFor`). */
const DRAIN_WORD_LOOK = Duration.millis(50);

/** How many times a claim reads its standby's status to learn whether a re-plan took. */
const STANDBY_IDENTITY_READS = 3;

/** Workspace statuses a hot entry can still serve from; anything else drains it. */
/** What the platform says of one workspace (`lookupWorkspace`). */
type WorkspaceLookup =
  | { readonly kind: "found"; readonly workspace: WorkspaceRef; readonly status: string }
  | { readonly kind: "kept"; readonly workspace: WorkspaceRef; readonly status: string }
  | { readonly kind: "gone"; readonly status: string }
  | { readonly kind: "unknown"; readonly error: string };

/**
 * The drain states sealant records once a capture executor's drain is over and nothing of it is kept
 * (`WorkspaceCaptureDrain.state`, sealant's next SDK): removed after its drain, saved, gone, or its
 * unsaved captures discarded by the owner.
 */
const ENDED_DRAIN_STATES: ReadonlySet<string> = new Set(["stopped", "saved", "gone", "discarded"]);

export const workspaceIsLive = (status: string) =>
  status === "queued" || status === "running" || status === "ready";

/** What a lookup of a live lease holder's workspace found (`leaseHolderWorkspace`). */
type HolderLookup =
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
 * in between finishes it (`SessionsRepo.planRelaunch`):
 * - `resume`: a plain resume with the harness (or `shell`); nothing was asked of the agent;
 * - `launch`: the exact launch that was asked — its argv (a PTY follow-up's prompt rides in it),
 *   the protocol start with its opening prompt, who asked, and the correlation id the process and
 *   the opening turn carry, so the launch and its opening turn happen exactly once;
 * - `pickup`: an executor replacement's resume of the holder's agent, which a launch under way
 *   held off (SLNT-167).
 *
 * The column holds one plan, and every writer but the owner's Stop swaps it only from what it
 * read (`SessionsRepo.swapRelaunch`). `id` is whose plan it is: the launch that wrote it ends only
 * its own (`endPlannedLaunch`). `pickup` is a replacement's pickup this plan owes: a pickup held
 * off by a launch is added to that launch's plan rather than written over it, and is left as a
 * plan of its own if that launch starts nothing.
 */
const RelaunchStart = Schema.Struct({
  mode: Schema.optional(Schema.Literals(["pty", "protocol"])),
  prompt: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  effort: Schema.optional(Schema.Literals(EFFORT_LEVELS)),
  permissionMode: Schema.optional(Schema.Literals(PERMISSION_MODES)),
  speed: Schema.optional(Schema.Literals(SPEED_MODES)),
});

const PlanOwnership = {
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

const RelaunchPlanJson = Schema.fromJsonString(RelaunchPlan);

export const encodeRelaunchPlan = Schema.encodeSync(RelaunchPlanJson);

const decodeRelaunchPlan = Schema.decodeUnknownOption(RelaunchPlanJson);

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
const afterPlannedLaunch = (stored: string, launched: boolean): string | null => {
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
const markAnswered = (fence: { answered: boolean }) =>
  Effect.sync(() => {
    fence.answered = true;
  });

/** A log about evidence: its failure is its own, never the evidence's. */
const evidenceLog = (log: Effect.Effect<void>) => log.pipe(Effect.catchCause(() => Effect.void));

/** One ask's fence: its ticket, and how far its answer got. */
interface EvidenceFence {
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

/** What the service yields itself, its sibling services included. */
type CaptureEvidenceRequirementsNoDeps =
  | SessionScopeRegistry
  | SealantClient
  | SessionChannelTokensRepo
  | DeploymentConfig
  | CaptureDrainPolicy
  | SessionsRepo
  | HotWorkspacesRepo
  | UserAgentLoginsRepo
  | AgentMemoryRepo
  | SessionProcessesRepo
  | SetupRunsRepo
  | ServiceForwardsRepo
  | WorktreesRepo
  | SessionRepository
  | SessionPrincipals
  | SessionWords;
/** The infrastructure the composition root provides. */
type CaptureEvidenceRequirements =
  | SessionScopeRegistry
  | SealantClient
  | SessionChannelTokensRepo
  | DeploymentConfig
  | CaptureDrainPolicy
  | SessionsRepo
  | HotWorkspacesRepo
  | UserAgentLoginsRepo
  | AgentMemoryRepo
  | SessionProcessesRepo
  | SetupRunsRepo
  | ServiceForwardsRepo
  | WorktreesRepo
  | SessionRepository
  | OrganizationSettingsRepo
  | CaptureRuntime
  | NetworkConfig
  | ResourceRuntime;
/** How many projects' compressed footprints are kept, and for how long. */
const FOOTPRINT_PROJECTS = 1_024;
const FOOTPRINT_KEPT = Duration.minutes(5);

const build = Effect.gen(function* () {
  // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
  // Epoch milliseconds remain comparable with persisted records and platform timestamps.
  const clock = yield* Clock.Clock;

  const scope = yield* Effect.scope;

  // Each session's live state, locks and background fibers in this process.
  const sessionScopes = yield* SessionScopeRegistry;

  const sealant = yield* SealantClient;

  const channelTokens = yield* SessionChannelTokensRepo;

  const deployment = yield* DeploymentConfig;

  const drainPolicy = yield* CaptureDrainPolicy;

  const sessions = yield* SessionsRepo;

  const hotWorkspaces = yield* HotWorkspacesRepo;

  const agentLogins = yield* UserAgentLoginsRepo;

  const agentMemory = yield* AgentMemoryRepo;

  const processes = yield* SessionProcessesRepo;

  const setupRuns = yield* SetupRunsRepo;

  const serviceForwards = yield* ServiceForwardsRepo;

  const worktreesRepo = yield* WorktreesRepo;

  const sessionRepo = yield* SessionRepository;
  const { capture, seals } = yield* SessionPrincipals;
  const { resourceEnvOf, sayLaunchPhase } = yield* SessionWords;

  // ── Capture mode (ADR-0002) ─────────────────────────────────────────────────
  /**
   * The create-request half of a capture launch: the `capture` source carrying the session
   * channel token (sealed by sealant into the boot env file as `SEALANT_CAPTURE_TOKEN`). Null
   * under the co-located store.
   */
  /**
   * What the daemon is told about dialling the channel and the object store (sealantd
   * ADR-0015 "Transport"). For network channels only what the operator stated goes over:
   * without a statement the daemon requires verified HTTPS and refuses to boot otherwise, and
   * Mend does not soften that on its own. `MEND_EXECUTOR_NETWORK=private` is the statement for
   * a plain-HTTP network channel. When `overSocket` is true (`capture.sock` / vsock), nothing
   * leaves this machine's local socket and the channel URL is `EXECUTOR_SOCKET_CHANNEL_URL`
   * (`http://mend:3106`), so `plaintext: true` is stated for that local socket even when
   * remote workspaces on the same server require verified HTTPS (`compose.remote-endpoints.yaml`).
   */
  const captureTransport = (overSocket = false): Pick<WorkspaceCaptureSource, "transport"> => {
    const stated = deployment.executorTransport;
    const transport = {
      ...(overSocket || stated?.plaintext ? { plaintext: true } : {}),
      ...(stated?.channelCaPem === undefined ? {} : { channelCaPem: stated.channelCaPem }),
      ...(stated?.objectCaPem === undefined ? {} : { objectCaPem: stated.objectCaPem }),
    };
    return Object.keys(transport).length === 0 ? {} : { transport };
  };

  const captureSourceFor = (
    sessionId: SessionId,
    secretEnv: Record<string, string>,
    /**
     * The executor dials Mend through its `capture.sock`: the plan's URL is plain HTTP to
     * Mend's channel, whatever address the channel is published at, since nothing leaves the
     * socket but what Mend relays.
     */
    overSocket = false,
  ): Effect.Effect<{ readonly source: WorkspaceCaptureSource } | null> =>
    Effect.gen(function* () {
      if (capture === null) return null;
      const published = deployment.sessionEndpoint;
      const token = secretEnv["MEND_SESSION_TOKEN"];
      if (published === undefined || token === undefined) {
        return yield* Effect.die("capture mode: a launch needs the session channel token");
      }
      const endpoint = overSocket ? { url: EXECUTOR_SOCKET_CHANNEL_URL } : published;
      const session = yield* sessions.byId(sessionId).pipe(Effect.option);
      if (Option.isNone(session)) {
        // A standby executor: no worktree yet, so none is named — the daemon takes the
        // placeholder from the channel's plan answer, and its replan at claim takes the
        // worktree (`hot-pool.ts` "Capture-mode standby").
        const entry = yield* hotWorkspaces.byId(sessionId);
        if (entry === null) {
          return yield* Effect.die(
            "capture mode: a workspace needs its session row or its standby row",
          );
        }
        return {
          source: {
            kind: "capture",
            endpoint: endpoint.url,
            token,
            harnessHome: HARNESS_HOME_MOUNT_PATH,
            ...captureTransport(overSocket),
          },
        };
      }
      return {
        source: {
          kind: "capture",
          endpoint: endpoint.url,
          worktreeId: session.value.worktreeId,
          token,
          harnessHome: HARNESS_HOME_MOUNT_PATH,
          ...captureTransport(overSocket),
        },
      };
    });

  /**
   * Capture 0 for a worktree that has no chain yet: one made before captures (the deprecated
   * co-located store, or an install upgraded across decision 8) is attached now, so capture 0
   * carries its directory's current files (ADR-0002 "Consequences", amended). A no-op once
   * the chain has a head, and under the co-located store.
   */
  const ensureCaptureZero = Effect.fnUntraced(function* (
    projectId: ProjectId,
    worktreeId: WorktreeId,
  ) {
    if (capture === null || sessionRepo.attachWorktree === undefined) return;
    const chain = yield* capture.repo.headOf(worktreeId);
    if (chain?.head !== null && chain?.head !== undefined) return;
    yield* sessionRepo.attachWorktree(projectId, worktreeId);
  });

  /**
   * The saved capture a new executor lays the worktree down from (review 2026-09-28 (15) #1):
   * the head once the chain is past capture 0; null when the worktree is laid down fresh
   * (capture 0, no chain yet) and outside capture mode. Read under the launch's own lease
   * claim, so nothing registers between this read and the executor's plan.
   */
  const restoredCaptureOf = (worktreeId: WorktreeId): Effect.Effect<number | null> =>
    capture === null
      ? Effect.succeed(null)
      : capture.repo
          .headOf(worktreeId)
          .pipe(Effect.map((chain) => (chain !== null && chain.headN >= 1 ? chain.headN : null)));

  /**
   * Dependency trees (ADR-0002 amended 2026-09-13, decisions 2 and 9): the head the executor
   * materialised carries a bulk section only for the platform it was captured on. Observe
   * this executor's platform with one exec; when the head has no tree for it, run the
   * project's install command (the setting, else the lockfile's) in the workspace before the
   * harness starts. Lines, never verdicts: a failing install is the agent's to see next.
   *
   * Only a manifest that was read can say the platform has no tree (review 2026-09-28 (16)
   * #1). A failed or undecodable read runs no installer: the executor may have restored a
   * tree for this platform, with the user's edits in it, and `npm ci` would replace them.
   * The words for the session line are returned. With the manifest read, the install runs
   * only on a fresh worktree (no head) or when no tree for this platform was restored:
   * sealantd carries the restored `bulk` forward into every capture it registers after the
   * restore, so a later head still names it.
   *
   * "Automatic install" off: no install command runs, detected or saved. This decides only
   * what runs here; the tree the executor restored from the head, or a standby from the shared
   * cache (its plan, before this launch), is laid down either way. A cold launch never reads
   * the shared cache (`dependency-cache.ts`).
   */
  const installDependenciesIfNeeded = Effect.fn("SessionEngine.installDependenciesIfNeeded")(
    function* (
      session: Session,
      project: Project,
      workspace: WorkspaceRef,
      /** In a person-layout executor the install runs as the launcher (docs/adr/0016). */
      user?: ProcessUser,
    ) {
      if (capture === null || session.purpose === "setup") return null;
      if (!project.installEnabled) {
        yield* Effect.logInfo(
          "session engine: dependency install skipped · automatic install off",
        ).pipe(Effect.annotateLogs({ sessionId: session.id, projectId: project.id }));
        return null;
      }
      const probe = yield* sealant.exec(workspace.id, ["sh", "-c", PLATFORM_PROBE_SCRIPT]);
      const platform = platformKeyOf(probe.stdout);
      if (platform === null) {
        yield* Effect.logInfo("session engine: dependency install skipped · platform unknown").pipe(
          Effect.annotateLogs({ sessionId: session.id, probe: probe.stdout.slice(0, 80) }),
        );
        return null;
      }
      const head = (yield* capture.repo.headOf(session.worktreeId))?.head ?? null;
      const read =
        head === null
          ? null
          : yield* capture.blobs.get(head.manifestKey).pipe(
              Effect.flatMap((bytes) => decodeManifest(head.manifestKey, bytes)),
              Effect.map((manifest) => manifest.sections),
              Effect.result,
            );
      if (head !== null && read !== null && Result.isFailure(read)) {
        yield* Effect.logWarning(
          "session engine: dependency install skipped · manifest unavailable",
        ).pipe(
          Effect.annotateLogs({
            sessionId: session.id,
            platform,
            captureN: head.n,
            error: String(read.failure),
          }),
        );
        return dependencyInstallSkippedWords(head.n);
      }
      const sections = read === null || Result.isFailure(read) ? null : read.success;
      // What `plan.get` answered this executor: the head's tree for its platform, the head's
      // `bulk` or one its `other_bulk` carries (sealantd PR #101), else nothing to restore.
      const bulk = sections === null ? "pending" : bulkSectionFor(sections, platform);
      if (bulk !== "pending") {
        yield* Effect.logInfo("session engine: dependency tree observed for this platform").pipe(
          Effect.annotateLogs({ sessionId: session.id, platform, captureN: head?.n ?? null }),
        );
        return null;
      }
      const command =
        project.installCommand ??
        detectInstallCommand(
          (yield* git(["ls-tree", "--name-only", session.baseSha], project.storePath))
            .split("\n")
            .filter((name) => name !== ""),
        );
      if (command === null) {
        yield* Effect.logInfo(
          "session engine: dependency install skipped · no install command",
        ).pipe(Effect.annotateLogs({ sessionId: session.id, platform }));
        return null;
      }
      // The server's npm mirror (`mend server setup`): the install goes through it when the
      // project and the person set no registry of their own. Unset or unreadable: no mirror.
      const npmMirror =
        (yield* worktreesRepo.byId(session.worktreeId).pipe(Effect.orDie)).sessionRuntime === "boat"
          ? null
          : parseNpmMirrorUrl(
              yield* Config.String("MEND_NPM_MIRROR_URL").pipe(
                Config.withDefault(""),
                Effect.orElseSucceed(() => ""),
              ),
            );
      yield* Effect.logInfo("session engine: dependency install · running").pipe(
        Effect.annotateLogs({
          sessionId: session.id,
          platform,
          capturedFor: sections === null ? [] : [...bulkSectionsByPlatform(sections).keys()],
          command,
        }),
      );
      // The install gets the worktree's resources, as every process in it does: a postinstall
      // that migrates finds its database.
      const installEnv = yield* resourceEnvOf(session, workspace, null, false);
      // Counted from each exec's output and dropped: the lines carry the count, never the
      // text. A shortened install that failed on fetch retries runs once more with pnpm's
      // defaults, and says so on its own line.
      const outcome = yield* runInstallCommand(
        command,
        (script) =>
          sealant.exec(workspace.id, withEnvArgv(installEnv, ["sh", "-lc", script]), {
            cwd: "/workspace/repo",
            ...(user === undefined ? {} : { user }),
          }),
        npmMirror,
      ).pipe(Effect.annotateLogs({ sessionId: session.id, platform, command }));
      yield* Effect.logInfo(dependencyInstallDoneLine(outcome.exitCode, outcome.fetchRetries)).pipe(
        Effect.annotateLogs({
          sessionId: session.id,
          platform,
          command,
          fetchRetries: outcome.fetchRetries,
          retriedWithDefaults: outcome.retriedWithDefaults,
          npmMirror: outcome.npmMirror,
          stderr: outcome.exitCode === 0 ? "" : outcome.stderr.slice(-400),
        }),
      );
      return null;
    },
  );

  /** The project's compressed footprint (its base packs) prices the session's byte budget. */
  // One reading per project, kept a while and bounded: a repack is seen within minutes, and a
  // server's projects do not pile up here.
  const footprints = yield* Cache.make({
    capacity: FOOTPRINT_PROJECTS,
    timeToLive: FOOTPRINT_KEPT,
    lookup: (projectId: ProjectId) =>
      capture === null
        ? Effect.succeed(0)
        : capture.repo
            .listPacks()
            .pipe(
              Effect.map((packs) =>
                packs
                  .filter(
                    (pack) =>
                      pack.class === "git" &&
                      pack.worktreeId === null &&
                      pack.key.startsWith(`projects/${projectId}/packs/`),
                  )
                  .reduce((sum, pack) => sum + pack.bytes, 0),
              ),
            ),
  });
  const footprintFor = (projectId: ProjectId) => Cache.get(footprints, projectId);

  /**
   * A picked-up session still reads the loss after `reopen` ("executor lost · lease
   * expired at …" — `reopen` touches status alone). The replacement's first heartbeat or
   * register is the observation that ends it; the summary then says what was seen and
   * nothing more.
   */
  const observeReplacement = (sessionId: SessionId) =>
    Effect.gen(function* () {
      const found = yield* sessions.byId(sessionId).pipe(Effect.option);
      if (Option.isNone(found)) return;
      const session = found.value;
      if (
        session.settledAt !== null ||
        session.summary === null ||
        !session.summary.startsWith(EXECUTOR_LOST_PREFIX)
      ) {
        return;
      }
      yield* sessions.setSummary(sessionId, EXECUTOR_REPLACED_SUMMARY);
      yield* Effect.logInfo("session engine: capture mode · picked up · executor replaced").pipe(
        Effect.annotateLogs({ sessionId, worktreeId: session.worktreeId }),
      );
    });

  /**
   * The capture routes for one session, scoped to its worktree on every call — so a
   * standby executor (a pooled id with no session row yet) is answered as a standby until a
   * claim gives its id a session, after which the same routes serve the claimed worktree:
   * the executor's replan asks `plan.get` with no worktree named and is answered with it
   * (`hot-pool.ts` "Capture-mode standby").
   */
  /**
   * What a plan told the session (review 2026-09-28 (13) #1, (14) #1, #3), beside its summary:
   * a plan waiting for Mend to verify the head's git section (`launch waiting · …`) or refused
   * because git rejected it (`launch blocked · …`). The words are appended to what the summary
   * already says — never written over it: `executor lost · …` stays, for
   * `observeReplacement` to turn into `picked up · executor replaced` — and taken off again
   * once a plan goes ahead. Only the session's current launch is heard: a launch the session
   * moved on from (one whose readiness wait failed, still asking) says nothing here. Said once
   * per words: the executor asks again while it waits.
   */
  const noteCapturePlan = (sessionId: SessionId, notice: CapturePlanNotice) =>
    Effect.gen(function* () {
      const current = yield* sessions
        .byId(sessionId)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      if (current === null) return;
      const currentLaunch =
        (yield* sessions.executorCreateOf(sessionId)) ??
        (yield* sessions.executorLaunchOf(sessionId))?.launchId ??
        sessionId;
      if (notice.launchId !== currentLaunch) {
        yield* Effect.logInfo(
          "session engine: a plan notice from a launch that is not the session's current one · not said",
        ).pipe(Effect.annotateLogs({ sessionId, launchId: notice.launchId, currentLaunch }));
        return;
      }
      const base = withoutPlanNotice(current.summary);
      const next =
        notice.kind === "planned"
          ? base
          : base === null
            ? notice.words
            : `${base} · ${notice.words}`;
      if (next === current.summary) return;
      if (notice.kind !== "planned") {
        yield* Effect.logWarning(`session engine: ${notice.words}`).pipe(
          Effect.annotateLogs({ sessionId }),
        );
      }
      yield* sessions.setSummary(sessionId, next);
    });

  /**
   * The registrar's last answer about a `final_seal`, per worktree (`CaptureSealNotice`): what
   * `sealRefusedOver` reads. Every register carrying one replaces it, so a refusal stands only
   * until the next answer about that worktree's seal.
   */
  const sealAnswers = new Map<WorktreeId, CaptureSealNotice>();

  const captureApiFor = (sessionId: SessionId, launchId?: string): SessionCaptureApi => {
    /**
     * `named`: the worktree the request names (`worktree_id`), when it names one. A claimed
     * standby whose replan did not take still ships under its placeholder (`standby-<id>`):
     * its launch's routes stay the standby's — the worktree that launch actually holds — until
     * its replan succeeds and it names the session's worktree (e2e run 6: routed to the
     * session's, every upload of its drain was refused `wrong-worktree` and the drain wedged
     * for 686 s).
     */
    const scoped = <A>(
      call: (api: SessionCaptureApi) => Effect.Effect<A, CaptureRouteError>,
      named?: string | null,
    ): Effect.Effect<A, CaptureRouteError> =>
      Effect.gen(function* () {
        if (capture === null) return yield* Effect.die("capture routes outside capture mode");
        const found = yield* sessions.byId(sessionId).pipe(Effect.option);
        if (Option.isNone(found)) {
          const entry = yield* hotWorkspaces.byId(sessionId);
          const prepare = sessionRepo.prepareStandby;
          if (entry === null || prepare === undefined) {
            return yield* Effect.die("capture routes: no session and no standby for this id");
          }
          const alias = standbyWorktreeAlias(sessionId);
          const epoch = standbyEpochOf(entry.createdAt);
          return yield* call(
            capture.channel.standbyApiFor({
              alias,
              projectId: entry.projectId,
              executorId: sessionId,
              launchId: launchId ?? standbyLaunchIdOf(entry.id),
              epoch,
              plan: (platform) => prepare(entry.projectId, alias, epoch, entry.baseSha, platform),
            }),
          );
        }
        const session = found.value;
        const standbyLaunch = standbyLaunchIdOf(sessionId);
        if (
          capture !== null &&
          launchId === standbyLaunch &&
          named === standbyWorktreeAlias(sessionId)
        ) {
          return yield* call(
            capture.channel.standbyApiFor({
              alias: standbyWorktreeAlias(sessionId),
              projectId: session.projectId,
              executorId: sessionId,
              launchId: standbyLaunch,
              epoch:
                session.executorStartedAt === null ? 0 : standbyEpochOf(session.executorStartedAt),
              // Never asked: `plan.get` is routed to the session's worktree.
              plan: () => Effect.fail("the standby was claimed"),
            }),
          );
        }
        // The physical executor asking (cross-repo decision 5): the launch its token names
        // (what the network channel always passes). In-process callers without one read the
        // launch whose create is being asked (reserved on the row before the create, so a
        // cold boot planning before its create answers is that launch, never the session —
        // review 2026-09-28 (4) #10), else the session's current one, else the session id:
        // an executor launched before launch identities was planned as its session.
        const launch =
          launchId ??
          (yield* sessions.executorCreateOf(sessionId)) ??
          (yield* sessions.executorLaunchOf(sessionId))?.launchId ??
          sessionId;
        const api = capture.channel.apiFor({
          worktreeId: session.worktreeId,
          projectId: session.projectId,
          executorId: sessionId,
          launchId: launch,
          // Drained, kept or recovered: its uploads are what saves it (e2e run 5).
          unmetered: session.captureDrain !== null,
          planNotice: (notice) => noteCapturePlan(sessionId, notice),
          sealNotice: (notice) =>
            Effect.sync(() => {
              sealAnswers.set(session.worktreeId, notice);
            }),
          footprintBytes: yield* footprintFor(session.projectId),
        });
        return yield* call(api);
      });
    const observed = <A>(
      call: (api: SessionCaptureApi) => Effect.Effect<A, CaptureRouteError>,
      named?: string | null,
    ): Effect.Effect<A, CaptureRouteError> =>
      scoped(call, named).pipe(Effect.tap(() => observeReplacement(sessionId)));
    return {
      // A plan is always the session's: a replan names no worktree, and a plan under the
      // placeholder is never handed out once the standby was claimed.
      planGet: (input) => scoped((api) => api.planGet(input)),
      uploadUrls: (input) => scoped((api) => api.uploadUrls(input), input.worktree_id),
      uploadComplete: (input) => scoped((api) => api.uploadComplete(input), input.worktree_id),
      register: (input) => observed((api) => api.register(input), input.worktree_id),
      changeSummary: (input) => scoped((api) => api.changeSummary(input), input.worktree_id),
      heartbeat: (input) => observed((api) => api.heartbeat(input), input.worktree_id),
    };
  };

  /** What each executor was observed to ship, per workspace (`observeCaptureThroughput`). */
  const throughputs = new Map<string, CaptureThroughput>();

  /**
   * The last FINAL flush answer per workspace, and when. An executor sent a final flush admits
   * nothing new, so an answer a moment old is as good as a new one: a drain that starts right
   * after a harvest's FINAL (a kept round: `settle harvest`, then `drain · stop`) reads it
   * instead of asking again (`FINAL_ANSWER_REUSE`).
   */
  const recentFinals = new Map<
    string,
    { readonly reading: CaptureReading; readonly atMs: number }
  >();

  // ── An executor's evidence, one decision at a time (cross-repo decision 18) ──────────
  // Every answer asked of an executor is fenced from the moment it is asked until it is
  // published: while one is in flight, or one arrived and could not be published, the
  // executor's evidence is unknown — no seal stands for it and nothing reads it saved. The
  // fence is durable (0088, review 2026-09-28 (7) #3): written before the ask, and deleted
  // in the very transaction that publishes the answer — the session's reading, its saved or
  // unsaved word and the executor's evidence — so neither a restart nor another engine
  // process nor a failed write reads the executor settled on less than it answered. An ask
  // that comes back with no answer deletes its fence; one whose answer arrived and was not
  // published keeps it until an answer asked after it is published. Publication, and every
  // decision that attests or reads "saved" on the evidence, run under one permit per
  // executor, and a decision commits only while the evidence version it read is still the
  // current one.
  const evidenceLocks = yield* makeKeyedLocks<string>();

  const withEvidenceLock = <A, E, R>(
    workspaceId: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> => evidenceLocks.withLock(workspaceId)(effect);

  /** This engine process, as the fences it opens name it. */
  const fenceHolder = `engine:${crypto.randomUUID()}`;

  /** Nothing asked and unpublished: the evidence kept is all that was received. */
  const evidenceSettled = (workspaceId: string) =>
    sessions.evidenceFenced(workspaceId).pipe(Effect.map((fenced) => !fenced));

  /**
   * Whether every answer asked of the executor in `workspaceId` was published within `wait`:
   * looked at every `EVIDENCE_SETTLE_LOOK` until it is, or the wait runs out.
   */
  const awaitEvidenceSettled = Effect.fnUntraced(function* (
    workspaceId: string,
    wait: Duration.Duration,
  ) {
    const deadline = clock.currentTimeMillisUnsafe() + Duration.toMillis(wait);
    while (!(yield* evidenceSettled(workspaceId))) {
      if (clock.currentTimeMillisUnsafe() >= deadline) return false;
      yield* Effect.sleep(EVIDENCE_SETTLE_LOOK);
    }
    return true;
  });

  /**
   * Ask `ask` of the executor fenced: the fence is written before it and closed after it —
   * deleted when nothing arrived, kept (`unpublished`) when an answer arrived and was not
   * published. Null when the fence could not be written: nothing is asked unfenced.
   */
  const fencedObservation = <A, E, R>(
    workspaceId: string,
    ask: (fence: EvidenceFence) => Effect.Effect<A | null, E, R>,
  ): Effect.Effect<A | null, E, R> =>
    Effect.acquireUseRelease(
      sessions.openEvidenceFence(workspaceId, fenceHolder).pipe(
        Effect.map((ticket): EvidenceFence | null => ({
          ticket,
          holder: fenceHolder,
          answered: false,
          published: false,
        })),
        Effect.catchCause((cause) =>
          Effect.logWarning(
            "session engine: capture evidence · the fence could not be written · not asked",
          ).pipe(Effect.annotateLogs({ workspaceId, cause: Cause.pretty(cause) }), Effect.as(null)),
        ),
      ),
      (fence) => (fence === null ? Effect.succeed(null) : ask(fence)),
      (fence) =>
        fence === null || fence.published
          ? Effect.void
          : sessions
              .closeEvidenceFence(fence.ticket, fence.answered ? "unpublished" : "unanswered")
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning(
                    "session engine: capture evidence · the fence could not be closed · the executor's evidence stays unknown",
                  ).pipe(Effect.annotateLogs({ workspaceId, cause: Cause.pretty(cause) })),
                ),
              ),
    );

  /**
   * The executor's evidence as a decision reads it: what is kept, the version it read, and
   * whether it is settled. Null when nothing is kept.
   */
  const evidenceToken = Effect.fnUntraced(function* (workspaceId: string) {
    const evidence = yield* sessions.executorEvidenceOf(workspaceId);
    return {
      workspaceId,
      version: evidence?.version ?? 0,
      settled: yield* evidenceSettled(workspaceId),
    };
  });

  /** Whether the evidence a decision read is still the current one, and settled. */
  const evidenceStillCurrent = Effect.fnUntraced(function* (token: {
    readonly workspaceId: string;
    readonly version: number;
    readonly settled: boolean;
  }) {
    if (!token.settled || !(yield* evidenceSettled(token.workspaceId))) return false;
    const now = yield* sessions.executorEvidenceOf(token.workspaceId);
    return (now?.version ?? 0) === token.version;
  });

  /**
   * `workspace.capture.flush()` (SDK 0.31.0, sealantd ADR-0015) on one executor. `suspend`: a
   * small-class capture, then everything staged is shipped and registered; processes keep
   * running (checkpoints, mode switches, readings). `final`: the executor is ending — it stops
   * admitting processes, ends the running ones, snapshots both classes and ships everything;
   * only its `complete: true` is saved (`captureSaved`). Bounded by the daemon and by `timeout`
   * here. The answer is recorded on `session` as observed (pending, bytes and refusals once
   * sealantd reports them, the head's registration time), folded into the executor's
   * throughput, and logged — null when the flush was refused or timed out. Runs as the
   * executor's owner, whatever the caller's principal.
   */
  /**
   * A final flush waiting on its seal (`sealing`) reads `CAPTURE_SEAL_UNRESTORABLE` when the
   * registrar's last answer refused the seal of that very capture (its `n`, its epoch) because
   * its git section failed verification on that ask — git's word on the capture's content,
   * which no wait changes. The drain then reads `not saved` at once, says why and keeps the
   * workspace, instead of asking for the whole stall window (verify proof run 9, 2026-10-10: a
   * shallow project's Stop read `saving` for 5 minutes, then `final seal not confirmed`). A
   * seal withheld because a check could not finish keeps the ordinary wait, whatever the
   * capture's row recorded before (Astra review of mend#654). Any other answer is the
   * executor's as given.
   */
  const sealRefusedOver = (
    worktreeId: WorktreeId,
    reading: CaptureReading,
    kind: CaptureFlushKind,
  ): CaptureReading => {
    if (kind !== "final" || reading.complete !== false || reading.incompleteReason !== "sealing") {
      return reading;
    }
    const answer = sealAnswers.get(worktreeId);
    return answer !== undefined &&
      answer.gitSectionFailed &&
      answer.n === reading.headN &&
      (reading.epoch ?? answer.epoch) === answer.epoch
      ? { ...reading, incompleteReason: CAPTURE_SEAL_UNRESTORABLE }
      : reading;
  };

  /**
   * What a final flush waiting on its seal (`sealing`) says behind `final seal not confirmed`
   * when the registrar's last answer withheld that very capture's seal (its `n`, its epoch)
   * because its checks could not finish: what they could not check (SLNT-1381: a Stop whose
   * checks failed the same way on every ask read `final seal not confirmed` and nothing else
   * for an hour). Null for any other answer, or a reading of another capture.
   */
  const sealUnfinishedDetail = (worktreeId: WorktreeId, reading: CaptureReading): string | null => {
    if (reading.complete !== false || reading.incompleteReason !== "sealing") return null;
    const answer = sealAnswers.get(worktreeId);
    if (
      answer?.unfinished === undefined ||
      answer.n !== reading.headN ||
      (reading.epoch ?? answer.epoch) !== answer.epoch
    ) {
      return null;
    }
    return captureSealUnfinishedDetail(answer.unfinished);
  };

  const observeCaptureFlush = (
    session: Session,
    workspace: WorkspaceRef,
    why: string,
    timeout: Duration.Duration,
    kind: CaptureFlushKind,
  ) =>
    fencedObservation(workspace.id, (fence) =>
      observeCaptureFlushFenced(session, workspace, why, timeout, kind, fence),
    );

  const observeCaptureFlushFenced = Effect.fn("SessionEngine.observeCaptureFlush")(function* (
    session: Session,
    workspace: WorkspaceRef,
    why: string,
    timeout: Duration.Duration,
    kind: CaptureFlushKind,
    fence: EvidenceFence,
  ) {
    // A memory hand-over this executor recorded before this flush was asked, its position not
    // known yet: a caught-up answer under its epoch says where the moved home is saved.
    const pendingHome =
      capture === null ? null : ((yield* agentMemory.homeOf(session.worktreeId))?.pending ?? null);
    const unplacedHome =
      pendingHome !== null && pendingHome.n === null && pendingHome.workspaceId === workspace.id
        ? pendingHome
        : null;
    // Receipt is marked as the answer arrives (review 2026-09-28 (8) #4): from here its fence
    // clears only with its publication, whatever fails between.
    const outcome = yield* sealant.captureFlush(workspace.id, kind).pipe(
      Effect.tap(() => markAnswered(fence)),
      Effect.timeoutOption(timeout),
      Effect.result,
      asSealantUser(session.ownerUserId),
    );
    const annotations = {
      sessionId: session.id,
      worktreeId: session.worktreeId,
      workspaceId: workspace.id,
      why,
    };
    if (Result.isFailure(outcome)) {
      yield* Effect.logWarning("session engine: capture flush · refused").pipe(
        Effect.annotateLogs({ ...annotations, error: outcome.failure.message }),
      );
      return null;
    }
    if (Option.isNone(outcome.success)) {
      yield* Effect.logWarning("session engine: capture flush · timed out").pipe(
        Effect.annotateLogs({ ...annotations, timeoutMs: Duration.toMillis(timeout) }),
      );
      return null;
    }
    const report = outcome.success.value;
    const reading = sealRefusedOver(session.worktreeId, readCaptureReport(report), kind);
    // Published before anything else is done with it: a log is never what decides whether a
    // received answer becomes the executor's evidence.
    yield* recordReading(session, workspace.id, reading, kind, fence);
    if (
      unplacedHome !== null &&
      reading.headN !== null &&
      reading.epoch === unplacedHome.epoch &&
      placesMemoryHome(reading, kind)
    ) {
      yield* agentMemory.notePendingHomePosition(
        session.worktreeId,
        workspace.id,
        unplacedHome.epoch,
        reading.headN,
      );
    }
    if (kind === "final")
      recentFinals.set(workspace.id, { reading, atMs: clock.currentTimeMillisUnsafe() });
    throughputs.set(
      workspace.id,
      observeCaptureThroughput(throughputs.get(workspace.id) ?? null, {
        atMs: clock.currentTimeMillisUnsafe(),
        uploadedBytes: reading.uploadedBytes,
        registered: reading.registered,
      }),
    );
    // A suspend flush reads completed only when the head caught up with it — the same
    // predicate a landing takes (`captureCaughtUp`), never the queue alone.
    const behind = captureBehindReason(reading);
    const words =
      kind === "final"
        ? captureSaved(reading)
          ? "final · completed"
          : reading.complete === null
            ? "final · completion not reported"
            : "final · incomplete"
        : behind === null
          ? "completed"
          : `partial · ${behind}`;
    yield* evidenceLog(
      Effect.logInfo(`session engine: capture flush · ${words} · observed`).pipe(
        Effect.annotateLogs({
          ...annotations,
          kind,
          complete: reading.complete,
          incompleteReason: reading.incompleteReason,
          behind,
          epoch: report.epoch,
          headN: report.headN ?? null,
          pending: report.pending,
          pendingBytes: reading.pendingBytes,
          pendingBulk: reading.pendingBulk,
          refused: reading.refused,
          stagedBytes: report.stagedBytes,
          uploadedObjects: report.uploadedObjects,
          uploadedBytes: report.uploadedBytes,
          registered: report.registered,
          fenced: report.fenced,
          paused: report.paused,
        }),
      ),
    );
    return reading;
  });

  /**
   * Record one reading on the session (a flush's or a status read's): what is pending, and
   * whether a snap is failing (`capture failing since … · <error>`, logged once when it
   * starts). A final flush's answer also leaves why it did not complete, with what sealantd
   * named behind it.
   */
  const recordReading = Effect.fnUntraced(function* (
    session: Session,
    workspaceId: string,
    reading: CaptureReading,
    kind: CaptureFlushKind | "status",
    fence: EvidenceFence,
  ) {
    if (capture === null) return;
    // An answer arrived: from here its fence clears only with its publication (or with a
    // later answer's), never because the ask returned.
    fence.answered = true;
    yield* withEvidenceLock(
      workspaceId,
      persistReading(session, workspaceId, reading, kind, fence),
    );
  });

  const persistReading = Effect.fnUntraced(function* (
    session: Session,
    workspaceId: string,
    reading: CaptureReading,
    kind: CaptureFlushKind | "status",
    fence: EvidenceFence,
  ) {
    if (capture === null) return;
    const head = yield* capture.repo.headOf(session.worktreeId);
    const observedAt = new Date(clock.currentTimeMillisUnsafe());
    const failing = captureSnapFailing(reading)
      ? {
          since: reading.snapFailingSince ?? observedAt,
          error: reading.snapError ?? captureSnapDetailOf(reading),
        }
      : null;
    const incompleteReason = kind === "final" ? captureIncompleteReasonOf(reading) : undefined;
    const overdue = reading.overdue ?? null;
    const before = yield* sessions
      .byId(session.id)
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    // Where the executor made this answer (cross-repo decision 17): what orders it against
    // its other answers and its seal. `observedAt` is for display.
    const position = reading.position ?? null;
    // The executor's own word that its final flush completed: it stopped every writer,
    // snapshotted both classes and registered them, and admits nothing after that. How its
    // end reads from here on (`executorEndOf`), whatever registers on top of it.
    const saved = captureSaved(reading)
      ? {
          workspaceId,
          at: observedAt,
          n: reading.headN,
          epoch: reading.epoch ?? null,
          position,
        }
      : null;
    // The executor's own word that it holds work not saved (cross-repo decision 10): kept, so
    // an older save — a `complete: true` above, or the store's seal — reads revoked from here
    // on (`executorSealOf`, `executorEndOf`), whatever registers later without a new one.
    const unsavedWords = captureUnsavedWordsOf(reading);
    const unsaved =
      unsavedWords === null ? null : { workspaceId, at: observedAt, words: unsavedWords, position };
    // One transaction (review 2026-09-28 (7) #3): the session's reading and word, the answer
    // added to the executor's evidence — the executor's whoever asked (cross-repo decision
    // 14): a joined session's read describes the holder's disk too, and it outlives the
    // session that asked — and the fence cleared. Every answer moves the executor's evidence
    // version (cross-repo decision 18), whatever it said: a decision that read an older
    // version does not commit.
    yield* sessions.publishExecutorReading({
      sessionId: session.id,
      workspaceId,
      fence: { ticket: fence.ticket, holder: fence.holder },
      observation: {
        pending: reading.pending,
        pendingBytes: reading.pendingBytes,
        refused: reading.refused,
        registeredAt: head?.head?.createdAt ?? null,
        observedAt,
        failing,
        // A capture step past its bound (e2e8): recorded as observed, cleared once a reading
        // reports none — never idle, never saved while it lasts (`captureSaved`).
        overdue:
          overdue === null
            ? null
            : {
                step: overdue.step,
                since: overdue.startedAt,
                runningMs: overdue.runningMs,
                boundMs: overdue.boundMs,
              },
        ...(incompleteReason === undefined
          ? {}
          : {
              incompleteReason,
              incompleteDetail:
                incompleteReason === null
                  ? null
                  : (captureSnapDetailOf(reading) ??
                    sealUnfinishedDetail(session.worktreeId, reading)),
            }),
      },
      position,
      saved,
      unsaved,
      answer: {
        worktreeId: session.worktreeId,
        launchId: yield* executorLaunchIdOf(session, SealantWorkspaceId.make(workspaceId)),
        ...(saved === null ? {} : { saved }),
        ...(unsaved === null ? {} : { unsaved }),
      },
    });
    // Published with its fence cleared in the same write: nothing after this reopens it.
    fence.published = true;
    if (unsaved !== null) {
      // Kept as received; every decision leaves it out (`executorAnswersOf`, SLNT-1044).
      const placeholder = yield* standbyPlaceholderOf(
        session,
        SealantWorkspaceId.make(workspaceId),
      );
      if (placeholder !== null && isStandbyPlaceholderAnswer(position, placeholder)) {
        yield* evidenceLog(
          Effect.logInfo(
            "session engine: capture evidence · the claimed standby answered under its placeholder, before its re-plan took · not this session's unsaved work",
          ).pipe(
            Effect.annotateLogs({
              sessionId: session.id,
              workspaceId,
              via: kind,
              epoch: placeholder.epoch,
              launchId: placeholder.launchId,
              words: unsaved.words,
            }),
          ),
        );
      }
    }
    if (overdue !== null && before !== null && before.captureOverdueStep !== overdue.step) {
      yield* evidenceLog(
        Effect.logWarning("session engine: capture step overdue · observed").pipe(
          Effect.annotateLogs({
            sessionId: session.id,
            worktreeId: session.worktreeId,
            workspaceId,
            step: overdue.step,
            startedAt: overdue.startedAt?.toISOString() ?? null,
            runningMs: overdue.runningMs,
            boundMs: overdue.boundMs,
            via: kind,
          }),
        ),
      );
    }
    if (failing !== null && before !== null && before.captureFailingSince === null) {
      yield* evidenceLog(
        Effect.logWarning("session engine: capture failing · observed").pipe(
          Effect.annotateLogs({
            sessionId: session.id,
            worktreeId: session.worktreeId,
            workspaceId,
            since: failing.since.toISOString(),
            error: failing.error,
            snapsFailed: reading.snapsFailed,
            unreadable: reading.unreadable,
            unreadablePaths: reading.unreadablePaths.slice(0, 5).join(" "),
            via: kind,
          }),
        ),
      );
    }
  });

  /** When each session's executor was last asked for its capture status (ms). */
  /**
   * Executors whose own final flush (a `docker stop`, the platform saving ahead of its cap) Mend
   * followed with a stop: their saved end reads `stopped outside Mend · saved at …`.
   */
  const endedOutsideMend = new Set<SealantWorkspaceId>();

  /**
   * `workspace.capture.status()` on the session's running executor: nothing flushed, nothing
   * snapped. Recorded like a flush answer. Null when the SDK cannot ask (SDK 0.37.2), the
   * daemon refused or did not answer in time.
   */
  const observeCaptureStatus = (session: Session, workspace: WorkspaceRef) =>
    fencedObservation(workspace.id, (fence) =>
      observeCaptureStatusFenced(session, workspace, fence),
    ).pipe(Effect.map((answer) => answer?.reading ?? null));

  /**
   * The same status read, with the worktree the executor answered about: its own word on which
   * identity it captures under (`readClaimedStandby`).
   */
  const observeCaptureIdentity = (session: Session, workspace: WorkspaceRef) =>
    fencedObservation(workspace.id, (fence) =>
      observeCaptureStatusFenced(session, workspace, fence),
    );

  const observeCaptureStatusFenced = Effect.fnUntraced(function* (
    session: Session,
    workspace: WorkspaceRef,
    fence: EvidenceFence,
  ) {
    const outcome = yield* sealant.captureStatus(workspace.id).pipe(
      // A status the SDK could not ask for (null) is no answer.
      Effect.tap((status) => (status === null ? Effect.void : markAnswered(fence))),
      Effect.timeoutOption(CAPTURE_STATUS_TIMEOUT),
      Effect.result,
      asSealantUser(session.ownerUserId),
    );
    if (Result.isFailure(outcome)) {
      yield* Effect.logDebug("session engine: capture status · refused").pipe(
        Effect.annotateLogs({
          sessionId: session.id,
          workspaceId: workspace.id,
          error: outcome.failure.message,
        }),
      );
      return null;
    }
    if (Option.isNone(outcome.success) || outcome.success.value === null) return null;
    const reading = readCaptureReport(outcome.success.value);
    yield* recordReading(session, workspace.id, reading, "status", fence);
    return { reading, worktreeId: outcome.success.value.worktreeId };
  });

  /**
   * The asks of this process in order: a drain's FINAL and a checkpoint's look at a Stop each
   * take the next one. A sequence, not a clock: a wall clock set back, or two asks in one
   * millisecond, never orders an earlier answer after a later request (review of mend#649).
   */
  let asks = 0;

  const nextAsk = () => {
    asks += 1;
    return asks;
  };

  /**
   * Flush whoever holds a worktree's lease, when that is a session's live executor: the
   * head a checkpoint is observed from is then the disk as of now, not the last cadence
   * tick. `none` only when it is known that no executor holds anything more
   * (`CaptureFlushObservation`); `incomplete` when the flush was refused, timed out or left
   * small captures behind, and whenever that cannot be known — the caller then observes
   * whatever head is registered, or waits (`flushCaptures`, `landingCheckpoint`). Bulk still
   * uploading does not hold a checkpoint up once sealantd says which pending captures are bulk;
   * a small snap that failed, a path it could not read or a small refusal does, however empty
   * the queue (`captureCaughtUp`).
   */
  const flushLeaseHolder = Effect.fnUntraced(function* (
    worktreeId: WorktreeId,
    why: string,
    /**
     * `checkpoint`: a review's, a mark's — during a Stop it may be taken from the Stop's own
     * final save, as it stood then. `barrier`: a landing's, which must see the disk as it is
     * now — during a Stop it is never answered caught up (`awaitStopSettled`).
     */
    purpose: "checkpoint" | "barrier",
  ): Effect.fn.Return<CaptureFlushObservation | SourcedObservation> {
    if (capture === null) return "none" satisfies CaptureFlushObservation;
    const lease = yield* capture.repo.leaseOf(worktreeId);
    // Never claimed, or released after its holder ended: the registered head is everything.
    if (lease === null || lease.executorId === null) {
      return "none" satisfies CaptureFlushObservation;
    }
    // Mend's own short claim (capture 0 registering): nothing of an executor, but the chain is
    // moving under it right now.
    if (lease.executorId.startsWith("mend:")) {
      return (lease.live ? "incomplete" : "none") satisfies CaptureFlushObservation;
    }
    const holder = yield* sessions
      .byId(SessionId.make(lease.executorId))
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    if (!lease.live) {
      // A lapse is not an end. With no row nothing of that executor can register any more; a
      // row with no workspace is a launch cut short around its create, whose executor may
      // still hold work (`launchUnresolved`); otherwise only the platform's word that it
      // ended says so.
      const judged = yield* judgeLapsedLease(holder, lease, null);
      return (judged.state === "dead" ? "none" : "incomplete") satisfies CaptureFlushObservation;
    }
    if (holder === null || holder.sealantWorkspaceId === null) {
      return "incomplete" satisfies CaptureFlushObservation;
    }
    const workspaceId = holder.sealantWorkspaceId;
    // An executor already sent a final flush takes nothing else; asking the final kind again
    // ships what it holds.
    const ending = yield* workspaceFinalFlushed(worktreeId, workspaceId);
    // A Stop's drain sent the executor its final flush, the one that saves it, or Mend is
    // stopping it: nothing else is asked of it. Asked again, the executor answered, and
    // publishing that answer waited on the evidence permit the drain holds while the platform
    // stops the executor: a review opened during a Stop had no answer in 120 s (packaged
    // acceptance, arm64, 2026-10-10).
    if (stopUnderWayOn(workspaceId, ending)) {
      // A landing's barrier is the disk as it is now. A completed final may later answer
      // `changed` (ADR 0002 decision 7), so the Stop's save is never taken as caught up; the
      // landing waits for the Stop to settle, outside the checkpoint writer, or refuses.
      if (purpose === "barrier") {
        yield* Effect.logInfo(
          `session engine: ${why} · the session is stopping · its final save is not taken as caught up`,
        ).pipe(Effect.annotateLogs({ sessionId: holder.id, worktreeId, workspaceId }));
        return "incomplete" satisfies CaptureFlushObservation;
      }
      // A review's or a mark's checkpoint is the Stop's final save as it stood then, as the
      // Stop's own checkpoint is, and carries where it came from (`CheckpointSource`): the
      // capture and the time of that reading, never the checkpoint's own as a fresh one.
      const drained = yield* drainWordFor(workspaceId, nextAsk());
      if (drained !== null) {
        const observed = observedOf(drained.word) ?? "incomplete";
        yield* Effect.logInfo(
          `session engine: ${why} · ${
            drained.source === null
              ? "the registered head · the Stop's final save had not answered"
              : checkpointSourceWords(drained.source, drained.source.observedAt.toISOString())
          } · ${observed}`,
        ).pipe(Effect.annotateLogs({ sessionId: holder.id, worktreeId, workspaceId }));
        return { observed, source: drained.source };
      }
      // The drain ended meanwhile: the lease as it stands now.
      if (!terminating.has(workspaceId)) {
        return yield* flushLeaseHolder(worktreeId, why, purpose);
      }
      return "incomplete" satisfies CaptureFlushObservation;
    }
    // Read first, as the holder: a workspace sealant does not answer for within the flush's
    // bound is not flushed.
    const known = yield* sealant
      .workspaceStatus(workspaceId)
      .pipe(
        Effect.timeoutOption(CHECKPOINT_FLUSH_TIMEOUT),
        Effect.option,
        Effect.map(Option.flatten),
        asSealantUser(holder.ownerUserId),
      );
    if (Option.isNone(known)) return "incomplete" satisfies CaptureFlushObservation;
    // The flush is bounded by its own timeout, its publication by `CHECKPOINT_PUBLISH_WAIT`:
    // past both the checkpoint observes the registered head.
    const reading = yield* observeCaptureFlush(
      holder,
      { id: workspaceId },
      why,
      CHECKPOINT_FLUSH_TIMEOUT,
      ending ? "final" : "suspend",
    ).pipe(Effect.timeoutOption(Duration.sum(CHECKPOINT_FLUSH_TIMEOUT, CHECKPOINT_PUBLISH_WAIT)));
    if (Option.isNone(reading)) {
      yield* Effect.logWarning(
        "session engine: capture flush · its answer was not published in time · the registered head is observed",
      ).pipe(Effect.annotateLogs({ sessionId: holder.id, worktreeId, workspaceId, why }));
      return "incomplete" satisfies CaptureFlushObservation;
    }
    return (
      reading.value !== null && captureCaughtUp(reading.value) ? "flushed" : "incomplete"
    ) satisfies CaptureFlushObservation;
  });

  /**
   * A Stop is under way on the executor in `workspaceId`: Mend is stopping it, or a drain runs
   * on it and has sent it the final flush (`ending`). Nothing more is asked of it.
   */
  const stopUnderWayOn = (workspaceId: SealantWorkspaceId, ending: boolean) =>
    terminating.has(workspaceId) || (ending && drains.has(workspaceId));

  /**
   * A running drain's word on its executor, for a review's or a mark's checkpoint that took ask
   * `askedAs` (`nextAsk`): the drain's saved word once it read the executor saved, or a reading
   * the drain asked for after the checkpoint asked that did not save (an answer asked before it
   * says nothing of the disk since), each with where it came from (`CheckpointSource`). Null
   * once no drain runs on it. Waited for at most `CHECKPOINT_FLUSH_TIMEOUT` (the drain's final
   * flush may still be shipping): `refused` past it, from no reading, and the checkpoint
   * observes the registered head.
   */
  const drainWordFor = Effect.fnUntraced(function* (
    workspaceId: SealantWorkspaceId,
    askedAs: number,
  ): Effect.fn.Return<{
    readonly word: DrainWord;
    readonly source: CheckpointSource | null;
  } | null> {
    const deadline =
      clock.currentTimeNanosUnsafe() + Duration.toNanosUnsafe(CHECKPOINT_FLUSH_TIMEOUT);
    while (true) {
      const saved = drainSaved.get(workspaceId);
      if (saved !== undefined) {
        return {
          word: saved.word,
          source: new CheckpointSource({
            kind: "stop-final",
            captureN: saved.captureN,
            observedAt: saved.at,
          }),
        };
      }
      if (!drains.has(workspaceId)) return null;
      const latest = lastReadings.get(workspaceId);
      const asked = lastReadingAsks.get(workspaceId);
      if (latest !== undefined && asked !== undefined && asked.ask > askedAs) {
        return {
          word: latest,
          source: new CheckpointSource({
            kind: captureSaved(latest) ? "stop-final" : "stop-reading",
            captureN: latest.headN,
            observedAt: asked.at,
          }),
        };
      }
      if (clock.currentTimeNanosUnsafe() >= deadline) {
        return { word: "refused", source: null };
      }
      yield* Effect.sleep(DRAIN_WORD_LOOK);
    }
  });

  /**
   * What the platform says of one workspace, without running anything in it: `found` (live:
   * queued · running · ready, with its status), `gone` (stopped, or no such workspace),
   * `unknown` (no answer). Capture mode: any other terminal status (`retained`, `failed`,
   * `cancelled`) is `kept` — sealant retains a capture executor that ended without a completed
   * final flush (cross-repo decision 2), so its disk may hold work only it has, and sealant may
   * boot it again to save it; until sealant says otherwise its lease and its token stay (e2e run
   * 5). What sealant last observed of its drain says otherwise (e2e9 F-A: a `docker stop` outside
   * Mend that saved read `stopping` for good, sealant reporting it `failed` with its container
   * removed): a `failed` or `cancelled` executor whose drain ended (`stopped` — removed after
   * it — `saved`, `gone`, `discarded`) and that sealant does not retain is `gone`. So is a launch
   * that never ran an executor (no drain recorded, no runtime: its image build failed): no
   * disk holds anything of it, and sealant refused to stop it as "still launching" for good, so
   * its session read `stopping · saving` until the machine was wiped (RC 3, 2026-10-11).
   * Retained, still draining or kept, or a drain sealant cannot be asked about (SDK 0.37.2),
   * stays `kept`.
   */
  const lookupWorkspace = (workspaceId: SealantWorkspaceId): Effect.Effect<WorkspaceLookup> =>
    sealant.workspaceStatus(workspaceId).pipe(
      Effect.flatMap((status): Effect.Effect<WorkspaceLookup> => {
        const workspace: WorkspaceRef = { id: workspaceId };
        if (workspaceIsLive(status)) {
          return Effect.succeed({ kind: "found", workspace, status } as const);
        }
        if (capture === null || status === "stopped") {
          return Effect.succeed({ kind: "gone", status } as const);
        }
        const kept: WorkspaceLookup = { kind: "kept", workspace, status };
        if (status !== "failed" && status !== "cancelled") return Effect.succeed(kept);
        return sealant.captureDrain(workspaceId).pipe(
          Effect.flatMap(
            (drain): Effect.Effect<WorkspaceLookup, SealantPlatformError> =>
              drain.kind === "drain"
                ? Effect.succeed(
                    !drain.retained && ENDED_DRAIN_STATES.has(drain.state)
                      ? { kind: "gone", status }
                      : kept,
                  )
                : drain.kind === "none"
                  ? sealant
                      .launchedRuntime(workspace.id)
                      .pipe(
                        Effect.map(
                          (launched): WorkspaceLookup =>
                            launched === "never" ? { kind: "gone", status } : kept,
                        ),
                      )
                  : Effect.succeed(kept),
          ),
          Effect.orElseSucceed(() => kept),
        );
      }),
      Effect.catch((error) =>
        Effect.succeed(
          workspaceMissing(error)
            ? ({ kind: "gone", status: "missing" } as const)
            : ({ kind: "unknown", error: String(error) } as const),
        ),
      ),
      Effect.catchDefect((defect) =>
        Effect.succeed({ kind: "unknown", error: String(defect) } as const),
      ),
    );

  /**
   * Does the executor still answer? `dead` only on what the platform positively says: a
   * terminal status (stopped · failed · cancelled) or no such workspace. A live status is
   * confirmed with a one-shot exec, because a killed container stays `ready` on the control
   * plane until something touches it (observed three minutes after `docker kill` in the local
   * proof). Anything else — a sealant error, a timeout, an exec that did not answer — is
   * `unknown`: no pickup, no fence, look again on the next tick (ADR-0002 "Replacement and
   * pickup": confirm termination through the platform first).
   */
  const workspaceState = (workspaceId: SealantWorkspaceId) =>
    lookupWorkspace(workspaceId).pipe(
      Effect.flatMap((lookup) => {
        if (lookup.kind === "gone") return Effect.succeed("dead" as const);
        if (lookup.kind === "unknown") return Effect.succeed("unknown" as const);
        // Ended on its runtime, kept by the platform for recovery: never dead to Mend.
        if (lookup.kind === "kept") return Effect.succeed("kept" as const);
        return sealant.exec(lookup.workspace.id, ["true"]).pipe(
          Effect.map((result) => (result.exitCode === 0 ? "answering" : "unknown")),
          Effect.timeoutOption(Duration.seconds(30)),
          Effect.map(Option.getOrElse(() => "unknown" as const)),
          Effect.catch(() => Effect.succeed("unknown" as const)),
          Effect.catchDefect((defect) =>
            Effect.logWarning("session engine: executor answer probe died").pipe(
              Effect.annotateLogs({ workspaceId, defect: String(defect) }),
              Effect.as("unknown" as const),
            ),
          ),
        );
      }),
    );

  /**
   * Whether a final flush was sent to `workspaceId` by any session of the worktree: such an
   * executor admits nothing more (no exec, no session, no replan), so nothing is started,
   * joined or resumed in it — the next run is a fresh executor.
   */
  const workspaceFinalFlushed = Effect.fnUntraced(function* (
    worktreeId: WorktreeId,
    workspaceId: SealantWorkspaceId,
  ) {
    if (capture === null) return false;
    for (const member of yield* sessions.listForWorktree(worktreeId)) {
      if ((yield* sessions.finalFlushedWorkspace(member.id)) === workspaceId) return true;
    }
    return false;
  });

  /**
   * The executor in `workspaceId` as the worktree's lease still names it — the session its
   * channel token was issued for, and its epoch: held by `session`, or by the session whose
   * workspace it is. Null once released, or when another executor holds the worktree.
   */
  const leasedExecutorOf = Effect.fnUntraced(function* (
    session: Session,
    workspaceId: SealantWorkspaceId,
  ) {
    if (capture === null) return null;
    const lease = yield* capture.repo.leaseOf(session.worktreeId);
    if (lease === null || lease.executorId === null || lease.executorId.startsWith("mend:")) {
      return null;
    }
    const held = { executorId: lease.executorId, epoch: lease.epoch };
    if (lease.executorId === session.id) {
      return session.sealantWorkspaceId === null || session.sealantWorkspaceId === workspaceId
        ? held
        : null;
    }
    const holder = yield* sessions
      .byId(SessionId.make(lease.executorId))
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    return holder !== null && holder.sealantWorkspaceId === workspaceId ? held : null;
  });

  /**
   * The launch of the executor in `workspaceId`, as Mend knows it: the session's own when its
   * row names that workspace, else the lease holder's whose workspace it is. Null when
   * neither names one.
   */
  const executorLaunchIdOf = Effect.fnUntraced(function* (
    session: Session,
    workspaceId: SealantWorkspaceId,
  ) {
    const own = yield* sessions.executorLaunchOf(session.id);
    if (own !== null && own.workspaceId === workspaceId) return own.launchId;
    const leased = yield* leasedExecutorOf(session, workspaceId);
    if (leased === null) return null;
    const held = yield* sessions.executorLaunchOf(SessionId.make(leased.executorId));
    return held !== null && held.workspaceId === workspaceId ? held.launchId : null;
  });

  /**
   * Everything the executor in `workspaceId` answered about its capture, whoever asked
   * (cross-repo decision 14, review 2026-09-28 (5) #3): its own evidence — the latest
   * completed final flush and the latest answer that said it held unsaved work, as the
   * executor ordered them (0087, decision 17) — and the version read (decision 18). A
   * session's own row repeats answers the executor's row already holds, without the position
   * that orders them, so it is not consulted.
   */
  const executorAnswersOf = Effect.fnUntraced(function* (
    session: Session,
    workspaceId: SealantWorkspaceId,
  ) {
    const evidence = yield* sessions.executorEvidenceOf(workspaceId);
    const kept = evidence?.unsaved ?? [];
    // A claimed standby's answers under its placeholder are about the base it booted on, not
    // the worktree its claim re-planned it onto (SLNT-1044): kept as received, never weighed
    // as this executor's unsaved work. Left out here, where every decision reads them, so an
    // executor that kept one before this rule reads by it too.
    const placeholder =
      kept.length === 0 ? null : yield* standbyPlaceholderOf(session, workspaceId);
    return {
      saved: evidence?.saved ?? null,
      unsaved:
        placeholder === null
          ? kept
          : kept.filter((answer) => !isStandbyPlaceholderAnswer(answer.position, placeholder)),
      version: evidence?.version ?? 0,
      placeholder,
    };
  });

  /**
   * The placeholder the executor in `workspaceId` answered under before its claim's re-plan
   * took, when it is a claimed standby (`hot-pool.ts` "Capture-mode standby"): its launch, and
   * the synthetic epoch it booted under — its pool row's creation, which its claim recorded as
   * the executor's start. Null for any other executor, or when its start is not that one.
   */
  const standbyPlaceholderOf = Effect.fnUntraced(function* (
    session: Session,
    workspaceId: SealantWorkspaceId,
  ) {
    const launchId = yield* executorLaunchIdOf(session, workspaceId);
    const prefix = standbyLaunchIdOf("");
    if (launchId === null || !launchId.startsWith(prefix)) return null;
    // The standby's launch names its pool row, whose id the claiming session took.
    const holder =
      launchId === standbyLaunchIdOf(session.id)
        ? session
        : yield* sessions
            .byId(SessionId.make(launchId.slice(prefix.length)))
            .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    if (
      holder === null ||
      launchId !== standbyLaunchIdOf(holder.id) ||
      holder.sealantWorkspaceId !== workspaceId ||
      holder.executorStartedAt === null
    ) {
      return null;
    }
    return {
      launchId,
      epoch: standbyEpochOf(holder.executorStartedAt),
    } satisfies StandbyPlaceholder;
  });

  /** The pause between two asks of a claimed standby (`standbyRetryInterval`). */
  const pauseBetweenStandbyAsks = Effect.suspend(() =>
    Duration.isZero(drainPolicy.standbyRetryInterval)
      ? Effect.void
      : Effect.sleep(drainPolicy.standbyRetryInterval),
  );

  /**
   * Whether a claimed standby's re-plan took, in the executor's own words (SLNT-1053): its
   * status names the worktree and the epoch it captures under, never inferred from how a
   * re-plan failed. `standby`: still its `standby-<id>` placeholder under its synthetic epoch,
   * so the re-plan never took and nothing of a session was laid down by it. `session`: the
   * session's worktree under `claimEpoch`; sealantd sets that identity as the re-plan's last
   * step, after the head, sources and remotes are down, so the re-plan took and only its
   * answer was lost. `unknown`: no answer in `STANDBY_IDENTITY_READS` asks, or one that names
   * neither. Each answer is recorded as any status answer is.
   */
  const readClaimedStandby = Effect.fnUntraced(function* (
    session: Session,
    workspace: WorkspaceRef,
    placeholder: StandbyPlaceholder,
    claimEpoch: number | null,
  ) {
    const alias = standbyWorktreeAlias(placeholder.launchId.slice(standbyLaunchIdOf("").length));
    for (let ask = 1; ask <= STANDBY_IDENTITY_READS; ask++) {
      if (ask > 1) yield* pauseBetweenStandbyAsks;
      const answer = yield* observeCaptureIdentity(session, workspace);
      if (answer === null) continue;
      if (answer.worktreeId === alias && answer.reading.epoch === placeholder.epoch) {
        return "standby" as const;
      }
      if (
        claimEpoch !== null &&
        answer.worktreeId === session.worktreeId &&
        answer.reading.epoch === claimEpoch
      ) {
        return "session" as const;
      }
      return "unknown" as const;
    }
    return "unknown" as const;
  });

  /**
   * The store's sealed record (`CaptureSeals`) of the executor in `workspaceId`'s completed
   * final flush, bound to that executor and its epoch, with no capture registered after it
   * under that epoch. Null otherwise.
   */
  const executorSealRecordOf = Effect.fnUntraced(function* (
    session: Session,
    workspaceId: SealantWorkspaceId,
  ) {
    if (capture === null) return null;
    const executor = yield* leasedExecutorOf(session, workspaceId);
    if (executor === null) return null;
    // The seal names one physical executor — its launch (cross-repo decision 5) — and only
    // the launch recorded with this very workspace is the executor being asked about. No
    // launch recorded with it: nothing to attest.
    const launch = yield* sessions.executorLaunchOf(SessionId.make(executor.executorId));
    if (launch === null || launch.workspaceId !== workspaceId) return null;
    const seal = yield* seals.sealedCompletion(session.worktreeId, launch.launchId, executor.epoch);
    if (seal === null || seal.epoch !== executor.epoch) return null;
    if (seal.executorId !== launch.launchId) return null;
    const chain = yield* capture.repo.headOf(session.worktreeId);
    if (chain !== null && chain.headEpoch === executor.epoch && chain.headN > seal.n) {
      return null;
    }
    // Where the executor sealed, in its own order (`final_seal.boot_id`, `.boot_generation`,
    // `.observation`); a seal without that stamp is ordered against nothing.
    const position: CapturePosition = {
      epoch: seal.epoch,
      launchId: seal.executorId,
      bootId: seal.bootId ?? null,
      bootGeneration: seal.bootGeneration ?? null,
      observation: seal.observation ?? null,
      headN: seal.n,
    };
    return { seal, position, holder: SessionId.make(executor.executorId) };
  });

  /**
   * The sealed record (`executorSealRecordOf`) while it still stands: received evidence beats
   * stored evidence (cross-repo decision 10, review 2026-09-28 (4) #1) — an answer this
   * executor gave after the seal that said it held unsaved work (changed, unreadable, a
   * snapshot that failed, pending) revokes it. Whoever asked — the holder, the session
   * stopping, or any joined session of the same executor — the answer is the executor's
   * (`executorAnswersOf`, review 2026-09-28 (5) #3). Null otherwise.
   */
  const executorSealOf = Effect.fnUntraced(function* (
    session: Session,
    workspaceId: SealantWorkspaceId,
  ) {
    const record = yield* executorSealRecordOf(session, workspaceId);
    if (record === null) return null;
    const { seal } = record;
    // An answer asked and not yet persisted may say anything: nothing stands for it
    // (cross-repo decision 18).
    if (!(yield* evidenceSettled(workspaceId))) {
      yield* Effect.logWarning(
        "session engine: capture mode · sealed, but an answer of the executor is not recorded yet · the seal does not stand",
      ).pipe(
        Effect.annotateLogs({
          sessionId: session.id,
          workspaceId,
          epoch: seal.epoch,
          n: seal.n,
        }),
      );
      return null;
    }
    const { unsaved: answers } = yield* executorAnswersOf(session, workspaceId);
    // Ordered by the executor, never by the store's clock against a worker's (cross-repo
    // decision 17, review 2026-09-28 (6) #6): the seal stands only over unsaved answers made
    // strictly before it; one after it, at its head, or one nothing orders revokes it — any
    // one the executor's evidence keeps (decision 25, review 2026-09-28 (9) #4).
    const unsaved = answers.find((answer) => !saveCoversUnsaved(record.position, answer.position));
    if (unsaved !== undefined) {
      yield* Effect.logWarning(
        "session engine: capture mode · sealed, but the executor answered unsaved work the seal does not cover · the seal no longer stands",
      ).pipe(
        Effect.annotateLogs({
          sessionId: session.id,
          workspaceId,
          epoch: seal.epoch,
          n: seal.n,
          sealPosition: JSON.stringify(record.position),
          unsavedPosition: JSON.stringify(unsaved.position ?? null),
          unsaved: unsaved.words,
        }),
      );
      return null;
    }
    return seal;
  });

  /**
   * Capture mode: the session's row names no workspace, yet the worktree's lease still names
   * the session — its launch claimed the worktree and was cut short around the create (a
   * restart, an interruption, a create whose answer was lost). An executor may exist that
   * Mend cannot address, holding work nothing else has: that ownership is unresolved, and
   * nothing reads it as ended — no removal, no release, no new epoch over it.
   */
  const launchUnresolved = Effect.fnUntraced(function* (session: Session) {
    if (capture === null) return false;
    if (session.sealantWorkspaceId !== null && !(yield* createUnanswered(session.id))) {
      return false;
    }
    const lease = yield* capture.repo.leaseOf(session.worktreeId);
    if (lease === null || lease.executorId !== session.id) return false;
    // A lapsed one is resolved by the one judge: a launch the platform fenced made nothing,
    // and an executor confirmed gone holds nothing.
    if (lease.live) return true;
    return (yield* judgeLapsedLease(session, lease, null)).state !== "dead";
  });

  /**
   * An executor create the session asked for whose answer is not on its row
   * (`executor_create_key`): whatever its row names, the lease that names the session may
   * belong to an executor Mend has not seen (`resolveExecutorCreates` finds it).
   */
  const createUnanswered = (sessionId: SessionId) =>
    capture === null
      ? Effect.succeed(false)
      : sessions.executorCreateOf(sessionId).pipe(Effect.map((key) => key !== null));

  /** Sessions whose executor create is being asked in this process right now. */
  const creatingExecutors = new Set<SessionId>();

  /**
   * The logins each person standby's create wrote into its owner's home, by standby, for its
   * claim (docs/adr/0016, decision 5). Forgotten by a restart: a standby claimed then takes
   * nothing as held, and its launcher's first process asks sealant for their logins.
   */
  const standbyLogins = new Map<string, WorkspaceCredentialsOptions | undefined>();

  /** Images that ran no memory delivery for want of node: said once each (`deliverAgentMemory`). */
  const nodelessImages = new Set<string>();

  /** Worktrees whose home is being handed over right now: a join waits (`handOverAgentMemory`). */
  const memoryHandovers = new Set<WorktreeId>();

  /** The last read credited per person, project and session (`creditAgentMemory`). */
  const lastCredited = new Map<string, string>();

  /**
   * The workspace of the executor a lease is bound to, as its holder's row names it: a lease
   * bound to a launch is that launch's executor, and the row speaks for it only while it
   * records that very launch with its workspace. A lease bound to no launch (an older one)
   * is the row's workspace's, as before. Null: nothing here addresses that executor, so
   * nothing here can confirm its end — its lease is held, never released (review of #516:
   * a later replacement's end was taken for an earlier executor's, whose unsaved work its
   * released lease fenced off).
   */
  const leaseExecutorWorkspace = Effect.fnUntraced(function* (
    holder: Session,
    lease: { readonly launchId?: string | null },
  ) {
    if ((lease.launchId ?? null) === null) return holder.sealantWorkspaceId;
    const named = yield* sessions.executorLaunchOf(holder.id);
    return named !== null && named.launchId === lease.launchId ? named.workspaceId : null;
  });

  /**
   * The executor a lapsed lease is bound to, resolved on the platform's word when the holder's
   * row no longer names its launch: a launch id is the create's idempotency key, so sealant
   * finds the workspace the create made (`found`: that workspace's state decides), or fences
   * the key (`none`: nothing was made under it, nor ever will be — Mend's own launch cut
   * short between its claim and its create, by a restart, leaves exactly this). `unknown`
   * while it cannot be decided: a live lease (a launch under way may still create under its
   * key), an unbound one with no workspace, a create of the holder's not yet answered, a
   * launch of the holder's under way in this process other than the one asking, or a
   * platform that does not answer.
   */
  const resolveLeaseExecutor = Effect.fnUntraced(function* (
    holder: Session,
    lease: { readonly launchId?: string | null; readonly live: boolean },
    asking: SessionId | null,
  ) {
    const named = yield* leaseExecutorWorkspace(holder, lease);
    if (named !== null) return { kind: "workspace" as const, workspaceId: named };
    const launch = lease.launchId ?? null;
    const unknown = { kind: "unknown" as const };
    if (
      capture === null ||
      launch === null ||
      lease.live ||
      creatingExecutors.has(holder.id) ||
      (holder.id !== asking && launchGate.underWay(holder.id)) ||
      (yield* createUnanswered(holder.id))
    ) {
      return unknown;
    }
    const found = yield* sealant
      .findWorkspaceByKey(launch)
      .pipe(asSealantUser(holder.ownerUserId), Effect.catch(noAnswer));
    if (found === null) return unknown;
    if (found.kind === "found") {
      return {
        kind: "workspace" as const,
        workspaceId: SealantWorkspaceId.make(found.workspaceId),
      };
    }
    if (found.kind === "cancelled") return { kind: "none" as const };
    if (found.kind !== "none") return unknown;
    const fence = yield* sealant
      .fenceWorkspaceCreate(launch)
      .pipe(asSealantUser(holder.ownerUserId), Effect.catch(noAnswer));
    if (fence?.kind === "found") {
      return {
        kind: "workspace" as const,
        workspaceId: SealantWorkspaceId.make(fence.workspaceId),
      };
    }
    if (fence?.kind === "cancelled") {
      yield* Effect.logInfo(
        "session engine: capture mode · the lease's launch made no executor · its create is fenced",
      ).pipe(Effect.annotateLogs({ holderSessionId: holder.id, launch }));
      return { kind: "none" as const };
    }
    return unknown;
  });

  /**
   * The one judge of a lapsed lease: what is known of the executor it is bound to. Every path
   * that decides whether a lapsed lease is held or ended asks here — the launch wait, removal
   * holds, the flush before a checkpoint or a landing, an interrupted launch's ownership, the
   * reaper — so none judges it by whatever the holder's row names now (three review rounds
   * found one that did). `dead`: no row (nothing of that executor can register any more), a
   * launch the platform fenced (nothing was made), or its own workspace confirmed gone.
   * `workspaceId` is that executor's when known. Only for a lease that is not live.
   */
  const judgeLapsedLease = Effect.fnUntraced(function* (
    holder: Session | null,
    lease: { readonly launchId?: string | null; readonly live: boolean },
    asking: SessionId | null,
  ) {
    if (holder === null) return { state: "dead" as const, workspaceId: null };
    const resolved = yield* resolveLeaseExecutor(holder, lease, asking);
    if (resolved.kind === "none") return { state: "dead" as const, workspaceId: null };
    if (resolved.kind === "unknown") return { state: "unknown" as const, workspaceId: null };
    if (yield* createUnanswered(holder.id)) {
      return { state: "unknown" as const, workspaceId: resolved.workspaceId };
    }
    const state = yield* workspaceState(resolved.workspaceId).pipe(
      asSealantUser(holder.ownerUserId),
    );
    return { state, workspaceId: resolved.workspaceId };
  });

  /**
   * Who holds a worktree in capture mode, for a session that is not the holder:
   * - `free`: nobody (never claimed, released after its holder ended, or Mend's own short
   *   claim), or a holder whose end the platform confirmed — its lapsed lease is released here
   *   so the next claim may take a new epoch;
   * - `held`: another session's executor, reachable and not ending — a join runs inside it;
   * - `ending`: that executor is saving before it ends (a drain under way): nothing new may
   *   start in it, and no other executor may take the worktree until it has ended;
   * - `unreachable`: a live lease whose executor the platform no longer answers for — refused
   *   until the heartbeat lapses and its end is confirmed;
   * - `lapsed`: another executor's lease lapsed without a release (a partition) and the
   *   platform does not say it ended: it may still hold work it has not shipped, so no new
   *   epoch is granted over it (ADR-0002 "Replacement and pickup").
   *
   * The session's own earlier executor is a holder like any other: a lease bound to a launch
   * of this session other than `ownLaunch` (the create this launch asks again, if any) is
   * that executor's, and no claim takes it over until its end is confirmed and the lease
   * released. Its end is read only through that very executor: when the lease's launch is the
   * one the row names, through the row's workspace (a relaunch or a replacement has drained
   * it, so it reads `ending` until it ends; one kept alive by another session's process reads
   * `held`, and the launch joins it). A launch the row no longer names (an earlier replacement
   * whose row was overwritten) has nothing here that can confirm its end: the launch waits,
   * then is refused, and the lease is never released, since that executor may hold work it
   * has not shipped. Read as free, the launch went on to create an executor whose boot waited
   * in `plan.get` for that lease (alpha 2026-10-03, 8fe91d79: four replacements in a row, each
   * past the platform's readiness budget, `launch-retained`).
   */
  const leaseHolderWorkspace = Effect.fnUntraced(function* (
    session: Session,
    ownLaunch: string | null,
  ) {
    if (capture === null) return { kind: "free" as const };
    const lease = yield* capture.repo.leaseOf(session.worktreeId);
    const ownEarlierLaunch =
      lease !== null &&
      lease.executorId === session.id &&
      (lease.launchId ?? null) !== null &&
      lease.launchId !== ownLaunch;
    if (
      lease === null ||
      lease.executorId === null ||
      (lease.executorId === session.id && !ownEarlierLaunch) ||
      lease.executorId.startsWith("mend:")
    ) {
      return { kind: "free" as const };
    }
    const holder = yield* sessions
      .byId(SessionId.make(lease.executorId))
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    // A lapsed lease is judged by `judgeLapsedLease` alone; a live one's executor, to join or
    // to wait on, is the lease's own (`leaseExecutorWorkspace`), never the row's current one.
    const judged = lease.live ? null : yield* judgeLapsedLease(holder, lease, session.id);
    const workspaceId =
      judged !== null
        ? judged.workspaceId
        : holder === null
          ? null
          : yield* leaseExecutorWorkspace(holder, lease);
    if (judged !== null) {
      // Only a positively ended executor is released (`judgeLapsedLease`).
      const state = judged.state;
      if (state === "dead") {
        // Work its Stop put off is still owed: the holder is ending, not free. The drain that
        // ends it runs that work and releases the lease; this launch's own wait keeps its
        // cancellation and deadline instead of waiting here (Astra review, 2026-10-03).
        if (workspaceId !== null && workOwed(workspaceId)) {
          return { kind: "ending" as const, sessionId: lease.executorId, epoch: lease.epoch };
        }
        yield* capture.repo.release(session.worktreeId, lease.epoch);
        yield* Effect.logInfo(
          "session engine: capture mode · the previous holder ended · lease released",
        ).pipe(
          Effect.annotateLogs({
            sessionId: session.id,
            holderSessionId: lease.executorId,
            epoch: lease.epoch,
          }),
        );
        return { kind: "free" as const };
      }
      return {
        kind: "lapsed" as const,
        sessionId: lease.executorId,
        epoch: lease.epoch,
        state,
      };
    }
    // A drain that took its slot here and has not written its intent yet is ending it too.
    if (
      holder !== null &&
      (holder.captureDrain !== null ||
        (workspaceId !== null &&
          (drains.has(workspaceId) ||
            (yield* workspaceFinalFlushed(session.worktreeId, workspaceId)))))
    ) {
      return { kind: "ending" as const, sessionId: lease.executorId, epoch: lease.epoch };
    }
    // The holder's executor is its owner's, whoever asks (`WorkspaceCaller`), so it is looked
    // up as that owner, like every other holder check here. Asked as a joiner of another
    // person, sealant answered 404, read as `unreachable`, and the join waited `leaseWait` (30
    // min) on a holder that was running (alpha 2026-10-06, 9e486cfc). What it returns is
    // the holder's workspace by id: the join's own process is opened there under the caller rule
    // (`byWorkspaceCreator`), lent the holder's identity while both may work there.
    const lookup: HolderLookup =
      workspaceId === null || holder === null
        ? { kind: "none" }
        : yield* sealant.workspaceStatus(workspaceId).pipe(
            Effect.map(
              (status): HolderLookup =>
                workspaceIsLive(status)
                  ? { kind: "live", workspace: { id: workspaceId } }
                  : { kind: "not-live", state: status },
            ),
            asSealantUser(holder.ownerUserId),
            Effect.catch((error) =>
              Effect.succeed<HolderLookup>({
                kind: "failed",
                status: error.status,
                code: error.code,
                message: error.message,
              }),
            ),
            Effect.catchDefect((defect) =>
              Effect.succeed<HolderLookup>({
                kind: "failed",
                status: null,
                code: "defect",
                message: String(defect),
              }),
            ),
          );
    if (lookup.kind === "live") {
      return {
        kind: "held" as const,
        sessionId: lease.executorId,
        workspace: lookup.workspace,
      };
    }
    return {
      kind: "unreachable" as const,
      sessionId: lease.executorId,
      epoch: lease.epoch,
      expiresAt: lease.expiresAt?.toISOString() ?? "never",
      lookup:
        lookup.kind === "failed"
          ? { kind: "failed" as const, status: lookup.status, code: lookup.code }
          : lookup.kind === "not-live"
            ? { kind: "not-live" as const, state: lookup.state }
            : null,
      // For the log line: what the platform said, in its words.
      observed:
        lookup.kind === "failed"
          ? `${lookup.status ?? "no status"} ${lookup.code} · ${lookup.message}`
          : lookup.kind === "not-live"
            ? `workspace ${lookup.state}`
            : holder === null
              ? "the holder's session row is gone"
              : "no workspace on record for the lease's launch",
    };
  });

  /** One launch verb per session at a time (`launch-gate.ts`). */
  const launchGate = makeLaunchGate(sessionScopes);

  /**
   * Its owner stopped the session while a launch was under way (alpha 2026-10-01, 3c4e991b).
   * The stop came two seconds before the agent's process row: it found no agent to end,
   * settled `stopped` and drained the executor, and the launch went on, started the agent and
   * its row reopened the session as `running`, with nothing behind it once the drain ended the
   * machine. A launch looks here just before it starts the agent
   * (`refuseIfStoppedDuringLaunch`), and one that started it anyway is stopped again as it
   * ends (`oneLaunch`).
   */
  const stoppedDuringLaunch = (sessionId: SessionId) =>
    sessionScopes.peek(sessionId).stoppedDuringLaunch;

  /**
   * A conversation launch is under way for the session (`launchProtocol`), from its admission
   * to its end: a message sent meanwhile, before its process is hosted, waits for that process
   * on the server (SLNT-1237).
   */
  const conversationStarting = (sessionId: SessionId) =>
    sessionScopes.peek(sessionId).conversationStarting;

  /** The launch stands down before its agent starts: nothing of it runs after the stop. */
  const refuseIfStoppedDuringLaunch = (sessionId: SessionId) =>
    Effect.suspend(() =>
      stoppedDuringLaunch(sessionId) ? Effect.fail(launchCancelled()) : Effect.void,
    );

  /**
   * One executor per worktree, waited for rather than refused (alpha 2026-09-30: a session
   * started 15 s after another in its worktree ended failed `worktree leased · … saving`, and
   * the save finished 15 s later). While the holder is `ending` (saving before it ends),
   * `unreachable` or `lapsed`, the launch looks again every `leaseWaitInterval` and the session
   * reads `starting · waiting · the previous session in this worktree is saving`. It goes on
   * only on what a retry by hand would have gone on: the lease `free` — released after the
   * holder's end was confirmed (ADR-0002 "Replacement and pickup") — or `held` by a reachable
   * executor it joins. Nothing is stopped and nothing is assumed to have ended. Past
   * `leaseWait` the last reading is answered, and the caller refuses it as before.
   */
  const awaitWorktreeHolder = Effect.fnUntraced(
    function* (
      session: Session,
      ownLaunch: string | null,
      deadline: number = clock.currentTimeMillisUnsafe() + Duration.toMillis(drainPolicy.leaseWait),
    ) {
      let said: string | null = null;
      while (true) {
        const holder = yield* leaseHolderWorkspace(session, ownLaunch);
        if (sessionScopes.peek(session.id).worktreeWait === "stopped") {
          return yield* new LaunchCancelledError({
            reason: "worktree-wait",
            message:
              "stopped while waiting for the previous session in this worktree · nothing launched",
          });
        }
        // The holder's launch is still handing its home over: a join would start on the
        // previous person's memory, or have Codex's database moved from under it.
        const handingOver =
          holder.kind === "held" &&
          memoryHandovers.has(session.worktreeId) &&
          clock.currentTimeMillisUnsafe() < deadline;
        if (handingOver) {
          yield* Effect.sleep(drainPolicy.leaseWaitInterval);
          continue;
        }
        if (
          holder.kind === "free" ||
          holder.kind === "held" ||
          clock.currentTimeMillisUnsafe() >= deadline
        ) {
          if (said !== null) {
            yield* Effect.logInfo(
              `session engine: capture mode · launch waited for the worktree · ${holder.kind}`,
            ).pipe(Effect.annotateLogs({ sessionId: session.id }));
          }
          return holder;
        }
        const words = leaseWaitWords(holder);
        if (words !== said) {
          // Why, in the platform's words: a 404 while the holder's heartbeat is live is not
          // "not answering", and the line says what was observed.
          yield* Effect.logInfo(
            "session engine: capture mode · the worktree's previous executor has not ended · the launch waits",
          ).pipe(
            Effect.annotateLogs({
              sessionId: session.id,
              holderSessionId: holder.sessionId,
              holder: holder.kind,
              ...(holder.kind === "unreachable"
                ? { leaseLive: true, observed: holder.observed }
                : {}),
            }),
          );
          yield* sayLaunchPhase(session.id, words);
          said = words;
        }
        yield* Effect.sleep(drainPolicy.leaseWaitInterval);
      }
    },
    (effect, session, _ownLaunch, _deadline) =>
      sessionScopes.hold(session.id)(
        Effect.acquireUseRelease(
          sessionScopes.update(session.id, (state) => ({ ...state, worktreeWait: "waiting" })),
          () => effect,
          () => sessionScopes.update(session.id, (state) => ({ ...state, worktreeWait: "none" })),
        ),
      ),
  );

  /** One drain per workspace in this process; a second ask waits on the first. */
  const drains = new Map<SealantWorkspaceId, Deferred.Deferred<DrainOutcome>>();

  /**
   * Workspaces a drain saved and stopped while a discard of them was under way (`discards`):
   * the discard then ended nothing unsaved.
   */
  const savedWhileDiscarding = new Set<SealantWorkspaceId>();

  /**
   * Joins under way into each executor, from just before the join's last look at its holder
   * until its process row exists, and recipe starts from their `[setup]` until their plan
   * ends (`runPlanSetup`): they count as in use (`workspaceInUse`), so a drain that
   * begins meanwhile yields to them instead of flushing the executor shut under them. Each
   * side writes first and reads second (the drain its durable intent, the join this count),
   * so one always sees the other (RC 0.36.0-next.761: a `mend run` that joined while the
   * previous run's slow harvest still ran was refused by the final flush that followed it).
   */
  const workspaceHolds = new Map<SealantWorkspaceId, number>();

  const adjustHold = (workspaceId: SealantWorkspaceId, by: 1 | -1) => {
    const held = (workspaceHolds.get(workspaceId) ?? 0) + by;
    if (held > 0) workspaceHolds.set(workspaceId, held);
    else workspaceHolds.delete(workspaceId);
  };

  const enterJoin = (workspaceId: SealantWorkspaceId) =>
    Effect.sync(() => adjustHold(workspaceId, 1));

  const leaveJoin = (workspaceId: SealantWorkspaceId) =>
    Effect.sync(() => adjustHold(workspaceId, -1));

  /** The last reading each running drain took of its executor (`runDeferred`). */
  const lastReadings = new Map<SealantWorkspaceId, CaptureReading>();

  /**
   * Each running drain's word once it read its executor saved (`saved · terminating`): the
   * executor's final flush, which admits nothing after it. A checkpoint asked meanwhile reads
   * it instead of asking the executor again (`drainWordFor`).
   */
  const drainSaved = new Map<
    SealantWorkspaceId,
    { readonly word: DrainWord; readonly captureN: number | null; readonly at: Date }
  >();

  /**
   * Where the drain's last reading (`lastReadings`) stands among the asks of this process
   * (`nextAsk`), and when Mend received it: a checkpoint takes it only when the drain asked
   * for it after the checkpoint was asked (`drainWordFor`). Zero for an earlier FINAL the drain
   * reused, asked before it began.
   */
  const lastReadingAsks = new Map<
    SealantWorkspaceId,
    { readonly ask: number; readonly at: Date }
  >();

  /**
   * Executors whose stop Mend is sending (`terminateWorkspace`): their evidence permit is held
   * for as long as the platform takes to answer, so nothing is asked of them.
   */
  const terminating = new Map<SealantWorkspaceId, number>();

  /**
   * Workspaces whose put-off work a drain holds: from the drain's first look until a round
   * runs the queue to empty (saved, in use, gone). A kept round keeps it held, and the ends
   * that would otherwise run leftovers with a flush of their own leave it to the next round.
   */
  const queueHeld = new Set<SealantWorkspaceId>();

  /**
   * A piece of put-off work that ran past `deferredWorkLimit`: never interrupted (a harvest's
   * writes do not stop with its fiber, and a retry beside them could lose what it wrote), left
   * running with the executor kept, and waited for by the next round before anything else.
   */
  const deferredRunning = new Map<SealantWorkspaceId, Fiber.Fiber<void>>();

  /**
   * The one consumer of each workspace's queue (`runDeferred`) while it runs: a second asks
   * waits for it, bounded by its limit, so no round declares the queue finished while another
   * consumer still runs a piece of it.
   */
  const deferredConsumers = new Map<SealantWorkspaceId, Deferred.Deferred<void>>();

  /**
   * The last reading of each held executor that left a readable head (a FINAL that registered
   * it), kept across kept rounds for the harvest still owed: a later round that cannot read
   * the executor (gone, platform-kept) still knows the head is there to read.
   */
  const deferredEvidence = new Map<SealantWorkspaceId, DrainWord>();

  /**
   * Workspaces whose drain ran the queue to empty and is terminating the executor: an end
   * that arrives now puts nothing off (`endsAtFinal`) and flushes for itself, as before, so
   * nothing is admitted after the drain declared the queue finished. Cleared when the round
   * keeps the executor after all.
   */
  const queueClosed = new Set<SealantWorkspaceId>();

  /** Workspaces whose owner asked to discard what is unsaved: a running drain yields. */
  const discards = new Set<SealantWorkspaceId>();

  /** The session's forked stop tail (harvest, then the sweep) is still running here. */
  const stopTailRunning = (sessionId: SessionId) => sessionScopes.peek(sessionId).stopTail;

  /**
   * Until every Stop of the session in flight has ended, its tail and later Stops' included:
   * the discard waits for all of them before it releases the lease.
   */
  const stopTailsSettled = (sessionId: SessionId) =>
    Effect.asVoid(sessionScopes.awaitState(sessionId, (state) => state.stopsInFlight === 0));

  /**
   * Sessions a discard has stopped itself, counted per discard under way: a Stop arriving now
   * is answered and starts nothing, and one discard's end never unseals another's.
   */
  const discardSealed = new Map<SessionId, number>();

  /**
   * Work an end puts off until its drain's final flush, by workspace (ADR 0002 decision 50):
   * the stop's checkpoint and the harvest of each agent that ended. Before 2026-10-03 each
   * asked the executor for a flush of its own (`checkpoint · user-mark`, `process-end
   * harvest`, `settle harvest`), three snapshots and registers before the final one, 8.6 s
   * of a 25 s Stop on the box. The final flush holds everything those did, so when nothing
   * else holds the workspace they wait for it and read its head. Each is given the drain's
   * last reading of the executor: what it says of the head is what the flush of their own
   * would have said, so none is asked (a kept round sends one FINAL, decision 7). `refused`
   * when the drain asked and the executor did not answer: a flush of their own would not be
   * answered either, so the checkpoint is taken unflushed and the harvest waits for a later
   * sweep, as after a refused flush before. `none` when nothing drained (the workspace in use
   * after all): each runs as it ran before, flush and all. Whatever is left when the end's
   * tail is over runs then.
   */
  const deferredToFinal = new Map<
    SealantWorkspaceId,
    Array<(reading: DrainWord) => Effect.Effect<void>>
  >();

  const deferToFinal = (
    workspaceId: SealantWorkspaceId,
    work: (reading: DrainWord) => Effect.Effect<void>,
  ): boolean => {
    // Checked here, at the append, not before an async look: a drain that ran the queue to
    // empty and is terminating admits nothing more (`queueClosed`); the end that asked runs
    // its work itself, flush and all, as before (Astra review, 2026-10-03).
    if (queueClosed.has(workspaceId)) return false;
    const list = deferredToFinal.get(workspaceId);
    if (list === undefined) deferredToFinal.set(workspaceId, [work]);
    else list.push(work);
    return true;
  };

  /** Take what `workspaceId`'s end put off, at once: whoever takes it runs it, once. */
  const takeOneDeferred = (workspaceId: SealantWorkspaceId) => {
    const list = deferredToFinal.get(workspaceId);
    const next = list?.shift();
    if (list !== undefined && list.length === 0) deferredToFinal.delete(workspaceId);
    return next;
  };

  /**
   * Run what `workspaceId`'s end put off on the drain's word: first a piece a previous round
   * left running, then the queue to empty (work put off while a batch ran is taken too). Each
   * failure is said and none is fatal. True when all of it finished and the queue is empty,
   * and the hold on it is released; false when a piece ran past `limit`: it is left running
   * (`deferredRunning`), the rest put back, the hold kept, for the round that follows. With
   * `limit` null every piece is waited for (the executor is gone: there is no later round).
   */
  const runDeferred = (
    workspaceId: SealantWorkspaceId,
    reading: DrainWord,
    limit: Duration.Duration | null = drainPolicy.deferredWorkLimit,
    closeWhenEmpty = false,
  ): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const waitFor = (fiber: Fiber.Fiber<void>) =>
        limit === null
          ? Fiber.join(fiber).pipe(Effect.as(true))
          : Fiber.join(fiber).pipe(
              Effect.as(true),
              Effect.timeoutOrElse({
                duration: limit,
                orElse: () =>
                  Effect.logWarning(
                    "session engine: work deferred to the final flush did not finish in time · left running · executor kept",
                  ).pipe(
                    Effect.annotateLogs({ workspaceId, limit: Duration.format(limit) }),
                    Effect.as(false),
                  ),
              }),
            );
      while (true) {
        const busy = deferredConsumers.get(workspaceId);
        if (busy !== undefined) {
          const over =
            limit === null
              ? yield* Deferred.await(busy).pipe(Effect.as(true))
              : yield* Deferred.await(busy).pipe(
                  Effect.as(true),
                  Effect.timeoutOrElse({
                    duration: limit,
                    orElse: () => Effect.succeed(false),
                  }),
                );
          if (!over) return false;
          continue;
        }
        // The slot is taken, re-checked, and its release installed in one uninterruptible
        // step: an interruption between them would leave it taken forever (Astra review,
        // 2026-10-03). The consumer itself runs interruptible again.
        const outcome = yield* Effect.uninterruptibleMask((restore) =>
          Effect.suspend(() => {
            if (deferredConsumers.has(workspaceId)) return Effect.succeed(null);
            const mine = Deferred.makeUnsafe<void>();
            deferredConsumers.set(workspaceId, mine);
            return restore(consume(workspaceId, reading, waitFor, closeWhenEmpty)).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  deferredConsumers.delete(workspaceId);
                  Deferred.doneUnsafe(mine, Exit.succeed(undefined));
                }),
              ),
            );
          }),
        );
        if (outcome !== null) return outcome;
      }
    });

  /**
   * Run what was put off where no drain is owed to wait for it (a workspace found in use, an
   * end no drain holds): the consumer runs in the engine's scope, unbounded, so an
   * interruption of the caller (a request that gave up) leaves it running and nothing queued
   * without a consumer; the caller waits for it within the limit, then goes on.
   */
  /**
   * Before a lease is released under a workspace, whatever the path (a drain's end, a lapsed
   * holder read dead at a launch or by the reaper, a create cut short): what its Stop put off
   * runs to empty, every piece waited for, on the evidence the drain kept. No successor then
   * registers a head under a harvest still owed (Astra reviews, 2026-10-03). Nothing owed,
   * nothing running: at once.
   */
  const workOwed = (workspaceId: SealantWorkspaceId) =>
    deferredToFinal.has(workspaceId) ||
    deferredRunning.has(workspaceId) ||
    deferredConsumers.has(workspaceId);

  const owedBeforeRelease = (workspaceId: SealantWorkspaceId) =>
    Effect.suspend(() =>
      workOwed(workspaceId)
        ? runDeferred(
            workspaceId,
            deferredEvidence.get(workspaceId) ?? lastReadings.get(workspaceId) ?? "refused",
            null,
            true,
          ).pipe(Effect.asVoid)
        : Effect.void,
    );

  const runDeferredDetached = (workspaceId: SealantWorkspaceId, reading: DrainWord, wait = true) =>
    Effect.uninterruptible(
      // Awaited: the caller's own work, in its trace; left alone: a trace of its own.
      wait
        ? forkSealantAwaited(runDeferred(workspaceId, reading, null), scope)
        : forkSealantBackground(
            runDeferred(workspaceId, reading, null).pipe(
              inOwnTrace("mend.session.flush_deferred", {
                attributes: { "sealant.workspace_id": workspaceId },
              }),
            ),
            scope,
          ),
    ).pipe(
      Effect.flatMap((fiber) =>
        wait
          ? Fiber.join(fiber).pipe(
              Effect.asVoid,
              Effect.timeoutOrElse({
                duration: drainPolicy.deferredWorkLimit,
                orElse: () => Effect.void,
              }),
            )
          : Effect.void,
      ),
    );

  /** `runDeferred`'s body, under its consumer slot. */
  const consume = (
    workspaceId: SealantWorkspaceId,
    reading: DrainWord,
    waitFor: (fiber: Fiber.Fiber<void>) => Effect.Effect<boolean>,
    closeWhenEmpty: boolean,
  ): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      while (true) {
        // A piece running (left by a round that ran out of time, or by a consumer interrupted
        // while waiting for it) is waited for first, and cleared only once it is over.
        const running = deferredRunning.get(workspaceId);
        if (running !== undefined) {
          if (!(yield* waitFor(running))) return false;
          deferredRunning.delete(workspaceId);
          continue;
        }
        // One piece at a time: taken, forked in the engine's scope and recorded as running in
        // one uninterruptible step, so an interruption (a request that gave up, a shutdown)
        // leaves it running and recorded and the rest still queued. A queue found empty is
        // closed to admission in that same step when the round goes on to terminate: nothing
        // is admitted between the look and the close (Astra reviews, 2026-10-03).
        const started = yield* Effect.uninterruptible(
          Effect.suspend(() => {
            const next = takeOneDeferred(workspaceId);
            if (next === undefined) {
              if (closeWhenEmpty) queueClosed.add(workspaceId);
              queueHeld.delete(workspaceId);
              deferredEvidence.delete(workspaceId);
              return Effect.succeed(false);
            }
            return forkSealantBackground(
              next(reading).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("session engine: work deferred to the final flush failed").pipe(
                    Effect.annotateLogs({
                      workspaceId,
                      reading: typeof reading === "string" ? reading : "read",
                      cause: Cause.pretty(cause),
                    }),
                  ),
                ),
              ),
              scope,
            ).pipe(
              Effect.map((fiber) => {
                deferredRunning.set(workspaceId, fiber);
                return true;
              }),
            );
          }),
        );
        if (!started) return true;
      }
    });

  /**
   * Whether an end may put its work off to the drain's final flush: capture mode, and
   * nothing but what is ending holds the workspace (so the sweep that follows drains it).
   */
  const endsAtFinal = Effect.fnUntraced(function* (workspaceId: SealantWorkspaceId | null) {
    if (capture === null || workspaceId === null) return false;
    if (discards.has(workspaceId)) return false;
    if (queueClosed.has(workspaceId)) return false;
    const processLeases = (yield* processes.listLiveForWorkspace(workspaceId)).filter(
      (process) => holdsWorkspace(process.kind) && !isWakeShell(process),
    );
    const forwardLeases = (yield* serviceForwards.listOpen()).filter(
      (forward) => forward.sealantWorkspaceId === workspaceId,
    );
    return processLeases.length + forwardLeases.length === 0;
  });

  /**
   * Drains that kept their workspace, as the reaper last left them: what was observed then
   * (`keptDrainState`), what the last round read (`reading`), how long it waits, and when it
   * looks again. A kept drain is retried with a doubling wait while nothing changes: every
   * round is a final flush, and a final flush registers captures.
   */
  const keptDrains = new Map<
    SessionId,
    {
      readonly state: string;
      readonly reading: string;
      readonly waitMs: number;
      readonly nextAtMs: number;
    }
  >();

  /** Everything whose change between rounds is worth a look at once: that, and the head. */
  const keptDrainState = Effect.fnUntraced(function* (session: Session) {
    const chain = capture === null ? null : yield* capture.repo.headOf(session.worktreeId);
    return JSON.stringify([
      keptDrainReading(session),
      session.removalRequestedAt !== null,
      chain?.headN ?? null,
    ]);
  });

  /**
   * Record a round that kept its workspace: the first wait when the round read something new
   * (another reason, fewer pending), else the last wait doubled, up to the cap.
   */
  const noteKeptDrain = Effect.fnUntraced(function* (sessionId: SessionId) {
    const session = yield* sessions
      .byId(sessionId)
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    if (session === null || session.captureDrain === null) {
      keptDrains.delete(sessionId);
      return;
    }
    const previous = keptDrains.get(sessionId);
    const reading = keptDrainReading(session);
    const firstMs = Duration.toMillis(drainPolicy.keptRetryFirst);
    const waitMs =
      previous === undefined || previous.reading !== reading
        ? firstMs
        : Math.min(previous.waitMs * 2, Duration.toMillis(drainPolicy.keptRetryMax));
    keptDrains.set(sessionId, {
      state: yield* keptDrainState(session),
      reading,
      waitMs,
      nextAtMs: clock.currentTimeMillisUnsafe() + waitMs,
    });
  });

  /**
   * Release the worktree lease when its holder is the executor in `workspaceId`. A lease of
   * this session bound to a launch is that launch's: released for `workspaceId` only while
   * the row names that executor under that very launch, never for an earlier executor of the
   * session whose end is observed after a later one took the worktree.
   */
  const releaseLeaseOfWorkspace = Effect.fnUntraced(function* (
    session: Session,
    workspaceId: SealantWorkspaceId,
  ) {
    if (capture === null) return;
    const lease = yield* capture.repo.leaseOf(session.worktreeId);
    if (lease === null || lease.executorId === null || lease.executorId.startsWith("mend:")) {
      return;
    }
    // The holder asked for an executor whose answer is not on its row: the lease may be that
    // executor's, whatever ended here.
    if (yield* createUnanswered(SessionId.make(lease.executorId))) return;
    const holder =
      lease.executorId === session.id
        ? session
        : yield* sessions
            .byId(SessionId.make(lease.executorId))
            .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    if (holder === null || (yield* leaseExecutorWorkspace(holder, lease)) !== workspaceId) {
      return;
    }
    yield* owedBeforeRelease(workspaceId);
    const released = yield* capture.repo.release(session.worktreeId, lease.epoch);
    if (released) {
      yield* Effect.logInfo("session engine: worktree lease released").pipe(
        Effect.annotateLogs({
          sessionId: session.id,
          worktreeId: session.worktreeId,
          workspaceId,
          epoch: lease.epoch,
        }),
      );
    }
  });

  /** A removal asked while the workspace was up happens once it has gone. */
  const removeIfRequested = Effect.fnUntraced(function* (sessionId: SessionId) {
    const session = yield* sessions
      .byId(sessionId)
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    if (session === null || session.removalRequestedAt === null) return;
    yield* sessions.remove(sessionId);
    yield* sessionScopes.evict(sessionId);
    yield* Effect.logInfo("session engine: session removed after its workspace went").pipe(
      Effect.annotateLogs({ sessionId }),
    );
  });

  /**
   * Watch the platform until it reports the workspace terminated (a terminal status, or no
   * such workspace), bounded. True once observed.
   */
  const awaitTerminated = Effect.fnUntraced(function* (workspaceId: SealantWorkspaceId) {
    const deadline =
      clock.currentTimeMillisUnsafe() + Duration.toMillis(drainPolicy.terminationWait);
    while (true) {
      const lookup = yield* lookupWorkspace(workspaceId);
      if (lookup.kind === "gone") return true;
      if (clock.currentTimeMillisUnsafe() >= deadline) return false;
      yield* Effect.sleep(drainPolicy.pollInterval);
    }
  });

  /**
   * What a stop Mend asks of the platform carries: the caller's options, and the store's
   * sealed record of the executor's completed final flush when there is one
   * (`executorSealOf`) — sealant keeps an executor's disk unless it observed `complete: true`
   * itself or is told this. Nothing is attested that the store did not seal.
   */
  const stopOptionsFor = Effect.fnUntraced(function* (
    sessionId: SessionId,
    workspace: WorkspaceRef,
    options?: { readonly discardUnsaved: boolean },
  ): Effect.fn.Return<WorkspaceStopOptions | undefined> {
    const workspaceId = SealantWorkspaceId.make(workspace.id);
    const session = yield* sessions
      .byId(sessionId)
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    // The version of the executor's evidence the attestation is decided on (cross-repo
    // decision 18): it is sent only while that is still the current one.
    const read = yield* evidenceToken(workspaceId);
    const seal = session === null ? null : yield* executorSealOf(session, workspaceId);
    if (seal === null || session === null) return options;
    // sealant names an executor by its runtime identity, never by the Sealant workspace id: the
    // one recorded for the very launch the seal names, with this workspace (review
    // 2026-09-28 (3) #1). Never whichever runtime the workspace answers for now — a seal
    // never transfers to another physical executor.
    const holder = yield* leasedExecutorOf(session, workspaceId);
    const recorded =
      holder === null
        ? null
        : yield* sessions.executorResourceOf(SessionId.make(holder.executorId));
    const resourceId =
      recorded !== null &&
      recorded.workspaceId === workspaceId &&
      recorded.launchId === seal.executorId
        ? recorded.resourceId
        : null;
    if (resourceId === null) {
      yield* Effect.logWarning(
        "session engine: capture mode · sealed, but the executor's runtime identity is unknown · no completion sent",
      ).pipe(Effect.annotateLogs({ sessionId, workspaceId, epoch: seal.epoch, n: seal.n }));
      return options;
    }
    if (!(yield* evidenceStillCurrent(read))) {
      yield* Effect.logWarning(
        "session engine: capture mode · sealed, but the executor's evidence moved while the attestation was decided · no completion sent",
      ).pipe(Effect.annotateLogs({ sessionId, workspaceId, epoch: seal.epoch, n: seal.n }));
      return options;
    }
    return {
      ...options,
      completion: {
        captureN: seal.n,
        epoch: seal.epoch,
        executorId: resourceId,
        launchId: seal.executorId,
        sealedAt: seal.sealedAt.toISOString(),
        // The seal's own stamp (cross-repo decision 17): what sealant orders the attestation
        // by. A seal without one (an older daemon) sends none.
        ...(seal.bootId === undefined ||
        seal.bootId === null ||
        seal.observation === undefined ||
        seal.observation === null
          ? {}
          : {
              origin: {
                epoch: seal.epoch,
                launch: seal.executorId,
                bootId: seal.bootId,
                bootGeneration: seal.bootGeneration ?? 0,
                observation: seal.observation,
                headN: seal.n,
              },
            }),
      },
    };
  });

  /**
   * The channel tokens of the executor in `workspaceId`, once its end was observed: its
   * launch's (cross-repo decision 5), never another launch's — an executor that may still
   * need its own token keeps it. A workspace the row names no launch for was launched before
   * launch identities, as its session.
   */
  const revokeExecutorTokens = (sessionId: SessionId, workspaceId: SealantWorkspaceId) =>
    Effect.gen(function* () {
      const launch = yield* sessions.executorLaunchOf(sessionId);
      yield* channelTokens.revokeLaunch(
        launch !== null && launch.workspaceId === workspaceId ? launch.launchId : sessionId,
      );
    }).pipe(Effect.ignore);

  /**
   * Capture mode: the executor's runtime identity (`details().runtime.resourceId`), recorded
   * on the session beside its workspace once the platform reports it — what a stop's
   * completion attestation names (`stopOptionsFor`). Nothing when the SDK cannot say.
   */
  const noteExecutorResource = Effect.fnUntraced(function* (
    sessionId: SessionId,
    workspace: WorkspaceRef,
  ) {
    if (capture === null) return;
    const workspaceId = SealantWorkspaceId.make(workspace.id);
    const recorded = yield* sessions.executorResourceOf(sessionId);
    if (recorded !== null && recorded.workspaceId === workspaceId) return;
    // Only the runtime of the launch recorded with this workspace: a runtime another launch
    // made is another physical executor (sealant's `runtime.launchId`).
    const launch = yield* sessions.executorLaunchOf(sessionId);
    const resourceId = yield* sealant
      .runtimeResourceId(
        workspace.id,
        launch !== null && launch.workspaceId === workspaceId ? launch.launchId : undefined,
      )
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (resourceId !== null) {
      yield* sessions.recordExecutorResource(sessionId, workspaceId, resourceId);
    }
  });

  /**
   * A session Mend stopped only because its executor ran a final flush of its own reads what
   * that end was once it is saved — `stopped outside Mend · saved at … · capture n`, as a
   * session whose end Mend observed from outside does — not the bare `stopped` of the owner's
   * Stop (e2e run 9: one of ten deadline-preserved sessions read `stopped`, summary null).
   * Only over a settled `stopped` session with nothing else to say.
   */
  const sayEndedOutsideMend = Effect.fnUntraced(function* (sessionId: SessionId, words: string) {
    const session = yield* sessions
      .byId(sessionId)
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    if (
      session === null ||
      session.settledAt === null ||
      session.status !== "stopped" ||
      session.summary !== null
    ) {
      return;
    }
    yield* sessions.setSummary(sessionId, words);
  });

  /**
   * Whether anything Mend placed in the workspace still runs there: a live process or an open
   * Service forward. A drain that is not forced yields to it.
   */
  const workspaceInUse = Effect.fnUntraced(function* (workspaceId: SealantWorkspaceId) {
    return (
      (yield* processes.listLiveForWorkspace(workspaceId)).filter(
        (process) => holdsWorkspace(process.kind) && !isWakeShell(process),
      ).length +
      (yield* serviceForwards.listOpen()).filter(
        (forward) => forward.sealantWorkspaceId === workspaceId,
      ).length +
      (yield* setupRuns.runningIn(workspaceId)) +
      (workspaceHolds.get(workspaceId) ?? 0)
    );
  });

  /**
   * One drain, start to end: a FINAL flush (the executor stops admitting processes, ends the
   * running ones, then snapshots both classes and ships), read what is left, record it, repeat
   * — no deadline while anything moves. Saved (`complete`, nothing pending) → terminate. No
   * movement for the stall window, or nothing can move (fenced, refused, an executor that
   * cannot report `complete`) → `not saved · workspace kept`, recorded once for the owner and
   * every surface, and the intent stays for the next sweep. The final flush ends whatever runs
   * in the executor, so a drain that is not `force`d yields to anything in use BEFORE its first
   * flush, never after; a relaunch or a replacement is replacing this workspace on purpose.
   */
  /**
   * A drain round that keeps its executor, as the session reads it: not saved, why, and
   * (`retained`, the default) that the platform keeps it for recovery.
   */
  const recordKept = Effect.fn("SessionEngine.recordKept")(function* (
    sessionId: SessionId,
    workspaceId: SealantWorkspaceId,
    detail: string | null,
    retained = true,
  ) {
    const current = yield* sessions.byId(sessionId);
    // The first word follows the executor (e2e8 (i), HSB): one the platform keeps for recovery
    // runs nothing of the session's, so a session whose current executor it is reads
    // `stopping · retained`, never `running` beside it.
    if (
      retained &&
      current.settledAt === null &&
      current.sealantWorkspaceId === workspaceId &&
      (current.status === "running" ||
        current.status === "waiting" ||
        current.status === "idle" ||
        current.status === "starting")
    ) {
      yield* sessions.setStatus(sessionId, "stopping", [current.status]);
    }
    yield* sessions.recordCaptureObservation(sessionId, {
      pending: current.capturePending ?? 0,
      pendingBytes: current.capturePendingBytes,
      refused: current.captureRefused,
      registeredAt: current.captureRegisteredAt,
      observedAt: new Date(clock.currentTimeMillisUnsafe()),
      incompleteReason: retained ? CAPTURE_EXECUTOR_RETAINED : "in-progress",
      incompleteDetail: detail,
    });
    yield* sessions.markCaptureNotSaved(sessionId, new Date(clock.currentTimeMillisUnsafe()));
  });

  /** Sessions the reaper is already replacing; one replacement at a time per session. */
  const replacing = new Set<SessionId>();

  /** Sessions the owner stopped while this process replaced their executor: none relaunches. */
  const stoppedDuringReplacement = new Set<SessionId>();

  /** A Stop asked and not yet answered: a planned relaunch picked up meanwhile launches nothing. */
  const stopUnderWay = (sessionId: SessionId) => stopUnderWayIn(sessionScopes.peek(sessionId));

  /**
   * Sessions whose planned relaunch a launch in this process is carrying out, with the id of
   * the plan it carries out (`planIdOf`).
   */
  const relaunching = new Map<SessionId, string>();

  /**
   * The relaunch plan becomes `next(stored)`, from what was read, however often it moved. A
   * removed session has no plan to write.
   */
  const updatePlan = (
    sessionId: SessionId,
    next: (stored: string | null) => string | null,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      while (true) {
        const stored = yield* sessions.relaunchOf(sessionId);
        const wanted = next(stored);
        if (wanted === stored) return;
        if ((yield* sessions.swapRelaunch(sessionId, stored, wanted)) !== "moved") return;
      }
    });

  /** A launch carrying out plan `own` ran its course: that plan ends; another writer's stays. */
  const endPlannedLaunch = (sessionId: SessionId, own: string, launched: boolean) =>
    updatePlan(sessionId, (stored) =>
      stored === null || planIdOf(stored) !== own ? stored : afterPlannedLaunch(stored, launched),
    );

  /**
   * The network session channel (docs/KUBERNETES.md): when configured, every workspace is
   * told where the channel is and handed a per-session bearer token through the SECRET env
   * channel (so the platform's recorder redacts it). The token grants exactly what the
   * socket grants — this session's closures — and is revoked with the workspace.
   */
  const sessionChannelLaunchEnv = (sessionId: SessionId, launchId: string) =>
    Effect.gen(function* () {
      const endpoint = deployment.sessionEndpoint;
      if (endpoint === undefined) {
        return { env: {}, secretEnv: {} };
      }
      // A token for this launch alone (cross-repo decision 5): another launch's stays valid.
      const token = yield* channelTokens.issue(sessionId, launchId);
      return {
        env: { MEND_SESSION_ENDPOINT: endpoint.url, MEND_SESSION_ID: sessionId },
        secretEnv: { MEND_SESSION_TOKEN: token },
      };
    });

  /**
   * Whether a person chose "Give my sessions only the selected agent's login": asked only
   * where it decides something, a Claude or Codex start of their own.
   */
  const selectedOnlyOf = (accountId: string | null, harness: string) =>
    accountId === null || !narrowsToOwnLogin(harness)
      ? Effect.succeed(false)
      : agentLogins.forUser(accountId).pipe(Effect.map((setting) => setting.selectedOnly));

  const screenPasswords = makeScreenPasswords();
  return {
    executorLaunchIdOf,
    launchGate,
    flushLeaseHolder,
    observeCaptureFlush,
    workspaceFinalFlushed,
    adjustHold,
    executorAnswersOf,
    evidenceSettled,
    leasedExecutorOf,
    executorSealRecordOf,
    standbyPlaceholderOf,
    withEvidenceLock,
    evidenceStillCurrent,
    lookupWorkspace,
    observeCaptureStatus,
    lastCredited,
    sessionChannelLaunchEnv,
    captureSourceFor,
    nodelessImages,
    memoryHandovers,
    restoredCaptureOf,
    stoppedDuringLaunch,
    pauseBetweenStandbyAsks,
    readClaimedStandby,
    awaitTerminated,
    standbyLogins,
    creatingExecutors,
    enterJoin,
    leaveJoin,
    stopTailsSettled,
    workspaceState,
    terminating,
    stopOptionsFor,
    executorSealOf,
    revokeExecutorTokens,
    releaseLeaseOfWorkspace,
    workspaceInUse,
    runDeferred,
    recordKept,
    removeIfRequested,
    discards,
    deferredEvidence,
    lastReadings,
    endedOutsideMend,
    sayEndedOutsideMend,
    queueHeld,
    runDeferredDetached,
    recentFinals,
    nextAsk,
    awaitEvidenceSettled,
    lastReadingAsks,
    drainSaved,
    drains,
    queueClosed,
    noteKeptDrain,
    keptDrains,
    savedWhileDiscarding,
    launchUnresolved,
    workspaceHolds,
    endsAtFinal,
    deferToFinal,
    screenPasswords,
    stopUnderWayOn,
    leaseExecutorWorkspace,
    owedBeforeRelease,
    noteExecutorResource,
    selectedOnlyOf,
    relaunching,
    stopUnderWay,
    awaitWorktreeHolder,
    leaseHolderWorkspace,
    ensureCaptureZero,
    installDependenciesIfNeeded,
    refuseIfStoppedDuringLaunch,
    endPlannedLaunch,
    discardSealed,
    replacing,
    stoppedDuringReplacement,
    captureApiFor,
    conversationStarting,
    keptDrainState,
    stopTailRunning,
    judgeLapsedLease,
    updatePlan,
    throughputs,
  };
});

/**
 * Capture mode's evidence (ADR-0002): flushes and their fences, what each executor last reported,
 * the drain and deferred-work state every Stop reads, the footprint that prices a session's budget,
 * and each session's launch gate (`launch-gate.ts`).
 */
export class CaptureEvidence extends Context.Service<
  CaptureEvidence,
  Effect.Success<typeof build>
>()("@mend/sessions/engine/CaptureEvidence") {
  static readonly make: Effect.Effect<
    Effect.Success<typeof build>,
    never,
    CaptureEvidenceRequirementsNoDeps | Scope.Scope
  > = build;
  static readonly layerNoDeps: Layer.Layer<
    CaptureEvidence,
    never,
    CaptureEvidenceRequirementsNoDeps
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<CaptureEvidence, never, CaptureEvidenceRequirements> =
    this.layerNoDeps.pipe(
      Layer.provide(Layer.mergeAll(SessionPrincipals.layer, SessionWords.layer)),
    );
}
