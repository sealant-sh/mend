import type {
  OrganizationSettingsRepo,
  UserAgentLoginsRepo,
  AgentMemoryRepo,
  SessionProcessesRepo,
  SetupRunsRepo,
  ServiceForwardsRepo,
  ConversationAdmissionsRepo,
  ConversationDispatchRepo,
  ConversationSteersRepo,
  ConversationTurnsRepo,
  ConversationItemsRepo,
  ConversationRequestsRepo,
  ConversationTerminalTurnsRepo,
  ConversationProtocolStateRepo,
  UserGitAuthorRepo,
  McpServersRepo,
  DopplerRepo,
  SessionRunsRepo,
  SessionPagesRepo,
  ServicesRepo,
  ServiceObservationsRepo,
  PreviewsRepo,
  ProjectRepositories,
  WorktreeChangesRepo,
  RemovalFencesRepo,
  CheckpointsRepo,
  SessionHistoryRepo,
  OrganizationsRepo,
  InstanceRolesRepo,
  HarnessLayoutsRepo,
  SessionNotFoundError,
  AgentMemoryHomesRepo,
  CaptureRetentionRepo,
  SessionLifecycleRepo,
  SessionCaptureDrainsRepo,
  SessionLaunchRecordsRepo,
  SessionExecutorEvidenceRepo,
  SessionExecutorsRepo,
  SessionListsRepo,
} from "@mend/db";
import { SessionsRepo, HotWorkspacesRepo, SessionChannelTokensRepo, WorktreesRepo } from "@mend/db";
import { SealantWorkspaceId, SessionId } from "@mend/domain";
import {
  type HotWorkspace,
  type Session,
  type SessionReferenceMount,
  type SessionExtraMount,
  sessionRootOf,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import { SealantCaptures } from "@mend/sealant";
import { SealantWorkspaces } from "@mend/sealant";
import type { PersonLayoutPlatform, WorkspaceRef, SealantPlatformServices } from "@mend/sealant";
import { type CaptureOwnerMap, asSealantUser } from "@mend/sealant";
import type { DeploymentConfig, SourcePolicy, MendKeys, AgentBridge } from "@mend/store";
import { type WorkspaceCaptureReplanned, type WorkspaceCaptureOwnerMap } from "@sealant/sdk";
import { Effect, Duration, Result, Option, Clock, Context, Layer } from "effect";

import type { CaptureRuntime, CaptureDrainPolicy } from "../capture-runtime.ts";
import { executorScopeOf, LaunchExecutorSockets } from "../executor-sockets.ts";
import type { HarnessLayoutConfig } from "../harness-layout-steps.ts";
import type { ResourceRuntime } from "../resources/runtime.ts";
import type { ServiceHost } from "../service-host.ts";
import { SessionRepository } from "../session-repository.ts";
import { SessionSocketHost } from "../session-socket.ts";
import type { WorktreeReads } from "../worktree-reads.ts";
import { standbyLaunchIdOf } from "./capture.ts";
import { CaptureObservations } from "./capture/capture-observations.ts";
import { ExecutorIdentity } from "./capture/executor-identity.ts";
import { LaunchRegistry } from "./capture/launch-registry.ts";
import { CaptureLaunchSetup } from "./capture/launch-setup.ts";
import { SessionGates } from "./capture/session-gates.ts";
import { WorkspaceLookups } from "./capture/workspace-lookups.ts";
import { ExecutorWiring } from "./executors/wiring.ts";
import { SessionPrincipals } from "./principals.ts";
import type { SessionScopeRegistry } from "./session-scope-registry.ts";

/**
 * How long a claimed standby's `capture.replan` may take before the launch goes cold: a delta
 * materialise of the head over the project base (the base itself is already on disk).
 */
const STANDBY_REPLAN_TIMEOUT = Duration.minutes(3);

/**
 * How many times a claim asks its standby to re-plan, inside `STANDBY_REPLAN_TIMEOUT` (SLNT-1053).
 * sealantd's re-plan is idempotent: one that failed before it acted changed nothing on the disk or
 * its identity, and one asked again after it took answers what it has (`unchanged`).
 */
const STANDBY_REPLAN_ASKS = 3;

/** A standby Mend is ending without saving: it holds no worktree, so nothing of a session's. */
const STANDBY_ENDING = "draining · a standby Mend is ending · nothing of a session's is on it";

/** What the service yields itself, its sibling services included. */
type StandbysRequirementsNoDeps =
  | SealantPlatformServices
  | SessionChannelTokensRepo
  | SessionsRepo
  | HotWorkspacesRepo
  | SessionSocketHost
  | WorktreesRepo
  | SessionRepository
  | SessionPrincipals
  | CaptureLaunchSetup
  | SessionGates
  | CaptureObservations
  | ExecutorIdentity
  | WorkspaceLookups
  | LaunchRegistry
  | ExecutorWiring;
/** The infrastructure the composition root provides. */
type StandbysRequirements =
  | SealantPlatformServices
  | SessionChannelTokensRepo
  | SessionsRepo
  | HotWorkspacesRepo
  | SessionSocketHost
  | WorktreesRepo
  | SessionRepository
  | SessionScopeRegistry
  | DeploymentConfig
  | OrganizationSettingsRepo
  | CaptureRuntime
  | NetworkConfig
  | CaptureDrainPolicy
  | UserAgentLoginsRepo
  | AgentMemoryRepo
  | SessionProcessesRepo
  | SetupRunsRepo
  | ServiceForwardsRepo
  | ResourceRuntime
  | ConversationAdmissionsRepo
  | ConversationDispatchRepo
  | ConversationSteersRepo
  | ConversationTurnsRepo
  | ConversationItemsRepo
  | ConversationRequestsRepo
  | ConversationTerminalTurnsRepo
  | ConversationProtocolStateRepo
  | UserGitAuthorRepo
  | McpServersRepo
  | DopplerRepo
  | SessionRunsRepo
  | SessionPagesRepo
  | ServicesRepo
  | ServiceObservationsRepo
  | PreviewsRepo
  | ServiceHost
  | WorktreeChangesRepo
  | WorktreeReads
  | RemovalFencesRepo
  | CheckpointsRepo
  | SessionHistoryRepo
  | OrganizationsRepo
  | SourcePolicy
  | InstanceRolesRepo
  | MendKeys
  | AgentBridge
  | HarnessLayoutsRepo
  | HarnessLayoutConfig
  | PersonLayoutPlatform;
const build = Effect.gen(function* () {
  // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
  // Epoch milliseconds remain comparable with persisted records and platform timestamps.
  const clock = yield* Clock.Clock;

  const sealantWorkspaces = yield* SealantWorkspaces;
  const sealantCaptures = yield* SealantCaptures;

  const channelTokens = yield* SessionChannelTokensRepo;

  const sessions = yield* SessionsRepo;

  const hotWorkspaces = yield* HotWorkspacesRepo;

  const socketHost = yield* SessionSocketHost;

  const worktreesRepo = yield* WorktreesRepo;

  const launchSockets = yield* LaunchExecutorSockets;

  const sessionRepo = yield* SessionRepository;
  const { capture } = yield* SessionPrincipals;
  const { restoredCaptureOf } = yield* CaptureLaunchSetup;
  const { stoppedDuringLaunch } = yield* SessionGates;
  const { pauseBetweenStandbyAsks, readClaimedStandby } = yield* CaptureObservations;
  const { standbyPlaceholderOf } = yield* ExecutorIdentity;
  const { awaitTerminated, lookupWorkspace } = yield* WorkspaceLookups;
  const { standbyLogins } = yield* LaunchRegistry;
  const { bindExecutorScope } = yield* ExecutorWiring;

  /**
   * Try to adopt a claimed hot workspace for the session that owns its id. Null means the
   * entry was unusable (dead container, half-stamped row): it is drained — keeping the
   * worktree, which the session now owns — and the caller falls through to the cold path.
   */
  const adoptClaimedWorkspace = Effect.fn("SessionEngine.adoptClaimedWorkspace")(function* (
    entry: HotWorkspace,
  ) {
    const unusable = () => drainHotWorkspace(entry, { keepWorktree: true }).pipe(Effect.as(null));
    if (
      entry.sealantWorkspaceId === null ||
      entry.workspaceImage === null ||
      entry.environment === null
    ) {
      return yield* unusable();
    }
    const workspaceId = entry.sealantWorkspaceId;
    const live = yield* Effect.gen(function* () {
      const status = yield* sealantWorkspaces.workspaceStatus(workspaceId);
      const workspace: WorkspaceRef = { id: workspaceId };
      return status === "queued" || status === "running" || status === "ready" ? workspace : null;
    }).pipe(Effect.catch(() => Effect.succeed(null)));
    if (live === null) {
      yield* Effect.logWarning("session engine: claimed hot workspace was dead — cold launch").pipe(
        Effect.annotateLogs({ sessionId: entry.id, workspaceId }),
      );
      return yield* unusable();
    }
    return {
      workspace: live,
      workspaceImage: entry.workspaceImage,
      boatKey: entry.boatKey,
      dotfiles: entry.dotfiles ?? { repository: null, snapshotSha: null, notApplied: [] },
      environmentManifest: entry.environment,
      referenceMounts: entry.referenceMounts,
      extraMounts: entry.extraMounts,
      // What prepare finds at claim: a person standby's runs after its replan
      // (docs/adr/0016).
      executorLayout: "shared" as const,
      layoutFallback: null,
      // As the standby's create decided it, never as a binding would answer now.
      remoteSsh: entry.remoteSsh,
      opencodeRestored: [],
      personDotfiles: [],
    };
  });

  /**
   * `workspace.capture.replan()` on a claimed standby (SDK 0.31.0, sealantd 0.15): the saved
   * capture it laid the worktree down from (`restoredFrom`, null when fresh) when the daemon
   * answered with this session's worktree under the lease epoch the claim took, the delta
   * report logged as observed. Anything else is null and the caller goes cold.
   *
   * A re-plan that failed is asked again, up to `STANDBY_REPLAN_ASKS` times inside
   * `STANDBY_REPLAN_TIMEOUT` (SLNT-1053: a dropped connection on sealantd's `plan.get` was the
   * usual cause on the box). sealantd's re-plan is idempotent: its `plan.get` comes first and
   * a failure there changes neither the disk nor its identity, and one asked again after it
   * took answers the identity it has (`unchanged`). A refusal of the owner map is not asked
   * again: it is the standby's boot, not the connection. A re-plan that timed out is not asked
   * again behind itself either: the budget is spent. When no ask answered, the executor's own
   * status says whether the re-plan took (`readClaimedStandby`): one that took is adopted.
   */
  const replanClaimedStandby = Effect.fnUntraced(function* (
    session: Session,
    workspace: WorkspaceRef,
    /** The owner map the standby booted with (`standbyOwnerMapOf`); null for a shared one. */
    expectedOwnerMap: CaptureOwnerMap | null,
  ) {
    if (capture === null) return null;
    // The re-plan reads its plan over the standby's capture.sock: served before it is asked,
    // which a Mend restarted since the standby booted has not done yet.
    yield* bindExecutorScope(workspace, "normal");
    const lease = yield* capture.chains.leaseOf(sessionRootOf(session));
    // Read under the claim's lease: the head this replan plans, unless the daemon names it.
    const headBefore = yield* restoredCaptureOf(sessionRootOf(session));
    const annotations = {
      sessionId: session.id,
      worktreeId: session.worktreeId,
      workspaceId: workspace.id,
    };
    const deadline = clock.currentTimeMillisUnsafe() + Duration.toMillis(STANDBY_REPLAN_TIMEOUT);
    let answered: WorkspaceCaptureReplanned | null = null;
    for (let ask = 1; answered === null && ask <= STANDBY_REPLAN_ASKS; ask++) {
      const left = deadline - clock.currentTimeMillisUnsafe();
      if (left <= 0) break;
      // sealantd reads the owner map only at boot (sealant#333) and its replan restores under
      // that map (`materialize_delta`), so the claim names the map it expects: none for a
      // shared standby, its owner's for a person one. sealant refuses any other
      // (`owner-map-mismatch`) before its daemon is reached, and the launch goes cold.
      const outcome = yield* sealantCaptures
        .captureReplan(workspace.id, { expectedOwnerMap })
        .pipe(Effect.timeoutOption(Duration.millis(left)), Effect.result);
      if (Result.isFailure(outcome)) {
        const ownerMapRefused =
          outcome.failure.code === "owner-map-mismatch" ||
          outcome.failure.code === "owner-map-unsupported";
        if (ownerMapRefused) {
          yield* Effect.logWarning(
            "session engine: standby replan · the standby booted with another owner map · cold launch",
          ).pipe(Effect.annotateLogs({ ...annotations, error: outcome.failure.message }));
          return null;
        }
        // Its owner's Stop beats the asks: nothing more is asked of a standby the Stop's own
        // drain now ends (SLNT-1053, box check of mend#1741: asked twice more, then cold).
        const again =
          ask < STANDBY_REPLAN_ASKS &&
          clock.currentTimeMillisUnsafe() < deadline &&
          !stoppedDuringLaunch(session.id);
        yield* Effect.logWarning(
          again
            ? "session engine: standby replan · refused · asking again"
            : "session engine: standby replan · refused",
        ).pipe(Effect.annotateLogs({ ...annotations, ask, error: outcome.failure.message }));
        if (!again) break;
        yield* pauseBetweenStandbyAsks;
        continue;
      }
      if (Option.isNone(outcome.success)) {
        yield* Effect.logWarning("session engine: standby replan · timed out").pipe(
          Effect.annotateLogs({
            ...annotations,
            ask,
            timeoutMs: Duration.toMillis(STANDBY_REPLAN_TIMEOUT),
          }),
        );
        break;
      }
      answered = outcome.success.value;
    }
    if (answered === null && stoppedDuringLaunch(session.id)) {
      yield* Effect.logInfo(
        "session engine: standby replan · stopped while it was asked · nothing more asked or started",
      ).pipe(Effect.annotateLogs(annotations));
      return null;
    }
    if (answered === null) {
      // No ask answered: the executor says whether the re-plan took. Its identity is set as
      // the re-plan's last step, so an executor that answers as this session's worktree
      // under the claim's live epoch is exactly what an answered re-plan leaves: adopted, its
      // head the one read under the claim (as an SDK that does not name it leaves it).
      // The row as the claim's acceptance left it: the standby on it, under its own launch.
      const accepted = yield* sessions.byId(session.id);
      const placeholder = yield* standbyPlaceholderOf(
        accepted,
        SealantWorkspaceId.make(workspace.id),
      );
      const claim = yield* capture.chains.leaseOf(sessionRootOf(session));
      const claimEpoch =
        claim !== null &&
        claim.live &&
        claim.executorId === session.id &&
        placeholder !== null &&
        claim.launchId === placeholder.launchId
          ? claim.epoch
          : null;
      const identity =
        placeholder === null
          ? ("unknown" as const)
          : yield* readClaimedStandby(accepted, workspace, placeholder, claimEpoch);
      if (identity === "session") {
        yield* Effect.logInfo(
          "session engine: capture mode · standby re-planned onto the worktree · its answer was lost · the executor answers as this session's · adopted",
        ).pipe(Effect.annotateLogs({ ...annotations, epoch: claimEpoch }));
        return { restoredFrom: headBefore };
      }
      yield* Effect.logWarning(
        identity === "standby"
          ? "session engine: standby replan · the standby answers under its placeholder · the re-plan never took · cold launch"
          : "session engine: standby replan · the standby's own status could not be read · drained as a relaunch drains · cold launch",
      ).pipe(Effect.annotateLogs(annotations));
      return null;
    }
    const report = answered;
    if (
      report.worktreeId !== sessionRootOf(session) ||
      (lease !== null && lease.live && report.epoch !== lease.epoch)
    ) {
      yield* Effect.logWarning(
        "session engine: standby replan · answered another identity · cold launch",
      ).pipe(
        Effect.annotateLogs({
          ...annotations,
          answeredWorktreeId: report.worktreeId,
          answeredEpoch: report.epoch,
          leaseEpoch: lease?.epoch ?? null,
        }),
      );
      return null;
    }
    // Each repository's part says itself what became of it: one that failed fails no call, and an
    // agent never starts on part of its project.
    const failed = (report.repositories ?? []).filter(({ outcome }) => outcome === "failed");
    if (failed.length > 0) {
      yield* Effect.logWarning(
        "session engine: standby replan · a repository could not be laid out · cold launch",
      ).pipe(
        Effect.annotateLogs({
          ...annotations,
          failed: failed.map(({ name, errorCode }) => `${name}: ${errorCode ?? "failed"}`),
        }),
      );
      return null;
    }
    yield* Effect.logInfo(
      "session engine: capture mode · standby re-planned onto the worktree · observed",
    ).pipe(
      Effect.annotateLogs({
        ...annotations,
        epoch: report.epoch,
        headN: report.headN ?? null,
        headCaptureId: report.headCaptureId ?? null,
        filesWritten: report.filesWritten,
        bytesWritten: report.bytesWritten,
        filesSkipped: report.filesSkipped,
        bytesSkipped: report.bytesSkipped,
        removed: report.removed,
        unchanged: report.unchanged,
        repositories: (report.repositories ?? []).map(({ name, outcome }) => `${name}: ${outcome}`),
      }),
    );
    // The head the plan carried, as the daemon reports it; an SDK that does not say it leaves
    // the head read under the claim.
    return {
      restoredFrom:
        report.headN === undefined ? headBefore : report.headN >= 1 ? report.headN : null,
    };
  });

  /**
   * Tear a pool entry down. `keepWorktree` is the claim/adopt path: the session now owns the
   * worktree and socket dir, so only the row (and a dead workspace) go.
   */
  const drainHotWorkspace = Effect.fnUntraced(function* (
    entry: HotWorkspace,
    options?: { readonly keepWorktree?: boolean },
  ) {
    // A session that adopted the standby's id owns the id's socket, worktree and every other
    // token of it (a cold launch after an unusable claim): only the standby's own token goes.
    const sessionHoldsId = () =>
      sessions.byId(SessionId.make(entry.id)).pipe(
        Effect.as(true),
        Effect.catchTag("SessionNotFoundError", () => Effect.succeed(false)),
      );
    const adoptedBefore = options?.keepWorktree === true || (yield* sessionHoldsId());
    // Capture mode: an unclaimed standby holds no worktree, and its capture route refuses
    // every upload (`standbyApiFor`), so nothing it could ship is a person's work. An ordinary
    // stop asks sealant to save its final flush first, which never happens: sealant keeps the
    // executor, paid for, until its owner discards it (SLNT-803). So it is discarded, once
    // its row is out of the pool in the same statement that checks no claim took it. A
    // claimed entry, or one a session adopted, is a session's and is stopped as one is.
    const retired =
      capture !== null &&
      entry.sealantWorkspaceId !== null &&
      !adoptedBefore &&
      (yield* hotWorkspaces.retire(entry.id, STANDBY_ENDING));
    // `retire` refuses a claimed row, but another drain that sealant did not confirm writes
    // failed over claimed, and its launch may have read the row as claimed first: that
    // launch's session exists by now and is adopting the workspace (SLNT-823).
    const adopted = adoptedBefore || (retired && (yield* sessionHoldsId()));
    const discard = retired && !adopted;
    if (entry.sealantWorkspaceId !== null) {
      const workspaceId = SealantWorkspaceId.make(entry.sealantWorkspaceId);
      // Read first, as before: a stop is asked only of a workspace sealant answers for.
      const answer = yield* sealantWorkspaces
        .workspaceStatus(workspaceId)
        .pipe(
          Effect.andThen(
            sealantWorkspaces.stopWorkspace(
              workspaceId,
              discard ? { discardUnsaved: true } : undefined,
            ),
          ),
          Effect.result,
          asSealantUser(entry.ownerUserId),
        );
      // Capture mode: sealant's stop answer is honoured as every other stop's is (e2e run 6).
      // Kept, still draining, or an end not observed: the standby may still be running its
      // final flush, so its token, its socket and its pool row stay — revoked, its flush
      // fails `401` for good — and the row reads failed, so nothing claims it and the next
      // reconcile pass asks again. Only an end the platform confirmed takes them.
      if (capture !== null) {
        const ended =
          Result.isSuccess(answer) && answer.success.retained === null
            ? answer.success.state === "stopped" ||
              (yield* awaitTerminated(workspaceId).pipe(asSealantUser(entry.ownerUserId)))
            : (yield* lookupWorkspace(workspaceId).pipe(asSealantUser(entry.ownerUserId))).kind ===
              "gone";
        if (!ended) {
          const why = Result.isFailure(answer)
            ? `stop refused · ${answer.failure.message}`
            : answer.success.retained !== null
              ? `kept by the platform · ${answer.success.retained.reason ?? "no reason given"}`
              : `stop ${answer.success.state} · end not observed`;
          yield* Effect.logWarning(
            "session engine: standby drain · end not observed · token and row kept",
          ).pipe(Effect.annotateLogs({ entryId: entry.id, workspaceId, why, discard }));
          yield* hotWorkspaces.setFailed(
            entry.id,
            discard
              ? `${STANDBY_ENDING} · ${why} · its VM may still be running and billed · Mend asks Sealant again at least every 10 minutes`
              : `draining · ${why}`,
          );
          return false;
        }
      }
    }
    yield* channelTokens
      .revokeLaunch(standbyLaunchIdOf(entry.id))
      .pipe(
        Effect.ignore({ log: "Warn", message: "session engine: revoke launch failed; skipped" }),
      );
    if (!adopted)
      yield* channelTokens
        .revoke(entry.id)
        .pipe(Effect.ignore({ log: "Warn", message: "session engine: revoke failed; skipped" }));
    if (!adopted) {
      yield* socketHost
        .stop(entry.id)
        .pipe(Effect.ignore({ log: "Warn", message: "session engine: stop failed; skipped" }));
      // Its executor is gone: the scope its launch named serves nothing more.
      if (launchSockets !== null) {
        yield* launchSockets.unbind(executorScopeOf(standbyLaunchIdOf(entry.id)));
      }
      // Only rows from before standby workspaces carry a pre-created worktree.
      if (entry.worktree !== null) {
        yield* sessionRepo.removeWorktreeForce(entry.projectId, entry.worktree).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: remove worktree force failed; skipped",
          }),
        );
      }
      // The pooled worktree row goes with its directory; a kept worktree
      // was adopted by a session, which owns the row now.
      if (entry.worktreeId !== null) {
        yield* worktreesRepo
          .remove(entry.worktreeId)
          .pipe(Effect.ignore({ log: "Warn", message: "session engine: remove failed; skipped" }));
      }
    }
    yield* hotWorkspaces.remove(entry.id);
    standbyLogins.delete(entry.id);
    return true;
  });
  return { drainHotWorkspace, adoptClaimedWorkspace, replanClaimedStandby };
});

/** What Standbys offers the rest of the engine. */
export interface StandbysShape {
  readonly drainHotWorkspace: (
    entry: HotWorkspace,
    options?: { readonly keepWorktree?: boolean },
  ) => Effect.Effect<boolean>;
  readonly adoptClaimedWorkspace: (entry: HotWorkspace) => Effect.Effect<{
    workspace: WorkspaceRef;
    workspaceImage:
      | {
          readonly mode: "family";
          readonly os: "fedora" | "arch" | "nix" | "ubuntu";
          readonly packages: readonly string[];
          readonly shell: "bash" | "zsh" | "fish";
          readonly services: { readonly docker: boolean };
          readonly screen: boolean;
        }
      | {
          readonly mode: "custom";
          readonly baseImage: string;
          readonly packages: readonly string[];
          readonly setupCommands: readonly string[];
          readonly services: { readonly docker: boolean };
        };
    boatKey: "person" | "organization" | "server" | null;
    dotfiles: {
      readonly repository: { readonly url: string; readonly ref: string | null } | null;
      readonly snapshotSha: string | null;
      readonly notApplied: readonly {
        readonly source: "repository" | "snapshot";
        readonly reason: string;
      }[];
    };
    environmentManifest: {
      readonly environmentVariableNames: readonly string[];
      readonly secretNames: readonly string[];
      readonly environmentRevision: number;
      readonly secretRevision: number;
      readonly clusterBindingRevision?: number | undefined;
      readonly clusterBindingNames?: readonly string[] | undefined;
      readonly clusterServiceAccount?: string | null | undefined;
    };
    referenceMounts: readonly SessionReferenceMount[];
    extraMounts: readonly SessionExtraMount[];
    executorLayout: "shared";
    layoutFallback: null;
    remoteSsh: "owner" | "unbound" | "not-taken";
    opencodeRestored: never[];
    personDotfiles: never[];
  } | null>;
  readonly replanClaimedStandby: (
    session: Session,
    workspace: WorkspaceRef,
    expectedOwnerMap: WorkspaceCaptureOwnerMap | null,
  ) => Effect.Effect<{ restoredFrom: number | null } | null, SessionNotFoundError>;
}

/**
 * A claimed standby on its way to being a session's executor: its adoption, its re-plan, and the
 * drain that discards it when no session takes it (docs/formal/standby-discard).
 */
export class Standbys extends Context.Service<Standbys, StandbysShape>()(
  "@mend/sessions/engine/Standbys",
) {
  static readonly make: Effect.Effect<StandbysShape, never, StandbysRequirementsNoDeps> = build;
  static readonly layerNoDeps: Layer.Layer<Standbys, never, StandbysRequirementsNoDeps> =
    Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    Standbys,
    never,
    | StandbysRequirements
    | AgentMemoryHomesRepo
    | CaptureRetentionRepo
    | SessionLifecycleRepo
    | SessionCaptureDrainsRepo
    | SessionLaunchRecordsRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | ProjectRepositories
  > = this.layerNoDeps.pipe(
    Layer.provide(
      Layer.mergeAll(
        SessionPrincipals.layer,
        CaptureLaunchSetup.layer,
        SessionGates.layer,
        CaptureObservations.layer,
        ExecutorIdentity.layer,
        WorkspaceLookups.layer,
        LaunchRegistry.layer,
        ExecutorWiring.layer,
      ),
    ),
  );
}
