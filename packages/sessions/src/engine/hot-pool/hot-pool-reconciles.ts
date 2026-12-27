import {
  ProjectClusterBindingsRepo,
  BoatKeysRepo,
  HotWorkspacesRepo,
  SessionListsRepo,
  SessionsRepo,
  OrganizationsRepo,
  ProjectRepositories,
  ProjectsRepo,
  type SessionChannelTokensRepo,
  type WorktreesRepo,
  type OrganizationSettingsRepo,
  type UserAgentLoginsRepo,
  type AgentMemoryRepo,
  type SessionProcessesRepo,
  type SetupRunsRepo,
  type ServiceForwardsRepo,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationSteersRepo,
  type ConversationTurnsRepo,
  type ConversationItemsRepo,
  type ConversationRequestsRepo,
  type ConversationTerminalTurnsRepo,
  type ConversationProtocolStateRepo,
  type UserGitAuthorRepo,
  type McpServersRepo,
  type DopplerRepo,
  type SessionRunsRepo,
  type SessionPagesRepo,
  type ServicesRepo,
  type ServiceObservationsRepo,
  type PreviewsRepo,
  type WorktreeChangesRepo,
  type RemovalFencesRepo,
  type CheckpointsRepo,
  type SessionHistoryRepo,
  type InstanceRolesRepo,
  type HarnessLayoutsRepo,
  type EventPublisher,
  type UserDotfilesRepo,
  type SecretFilesRepo,
  type ImportedConversationsRepo,
  type SessionRepositoriesRepo,
  type SessionGitOpsRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type ScreensRepo,
  type ReferencesRepo,
  type ProjectMountsRepo,
  type ProjectLinksRepo,
  type FoldersRepo,
  type ProjectEnvironmentRepo,
  type ProjectSecretsRepo,
  type ProjectServiceRecipesRepo,
  type SessionProcessObservationsRepo,
  OrganizationMembersRepo,
  type PreviewControlsRepo,
  type LinuxIdentitiesRepo,
  type ExecutorRetirementsRepo,
  type SharedConversationsRepo,
  type AgentMemoryHomesRepo,
  type SessionRollbacksRepo,
  type CaptureRetentionRepo,
  type SessionLaunchRecordsRepo,
  type SessionLifecycleRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionExecutorsRepo,
  type SessionCaptureObservationsRepo,
  type SessionRecoveryReadsRepo,
  type SessionControlEventsRepo,
} from "@mend/db";
import { type ProjectId, type OrganizationId } from "@mend/domain";
import { makeKeyedLocks } from "@mend/domain/keyed-locks";
import { type Project, type BoatLaunchKey, type HotWorkspace } from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  withSealantRequestPriority,
  asSealantUser,
  forkSealantBackground,
  type PersonLayoutPlatform,
  type SealantPlatformServices,
  SealantWorkspaces,
} from "@mend/sealant";
import {
  DeploymentConfig,
  type SourcePolicy,
  type MendKeys,
  type AgentBridge,
  type SecretCipher,
  type DotfilesStore,
} from "@mend/store";
import { quietWhenIdle, survivePass } from "@mend/telemetry";
import { Effect, Duration, Deferred, Clock, Context, Layer, Scope } from "effect";

import { type AccessPolicies, type AccessPolicyStore } from "../../access-policy.ts";
import { type CaptureRuntime, type CaptureDrainPolicy } from "../../capture-runtime.ts";
import { type DotfilesCloner } from "../../dotfiles.ts";
import { type ForwardAdapter } from "../../forward.ts";
import { type StandbyLayout, type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { type WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import { hotFingerprint } from "../../hot-pool.ts";
import { type ProtocolHost } from "../../protocol-host.ts";
import type { ProtocolTurns } from "../../protocol-host/turns.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import {
  HOT_POOL_RECENT_OWNER_WINDOW,
  INSTALL_SESSION_LABEL,
  HOT_POOL_MAX_OWNERS,
  mayRunIn,
} from "../../run-eligibility.ts";
import { type ServiceHost } from "../../service-host.ts";
import { type PreviewUrls } from "../../service-launch.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { SessionSocketHost } from "../../session-socket.ts";
import { type WorkspaceCaller } from "../../workspace-caller.ts";
import { type WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import { type WorktreeReads } from "../../worktree-reads.ts";
import { workspaceIsLive } from "../capture.ts";
import { ExecutorWiring } from "../executors/wiring.ts";
import { settleWaiters, type LeavingBoatAccount, type HotReconcileState } from "../hot-pool.ts";
import { SocketApis } from "../launches/socket-api.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { SessionPrincipals } from "../principals.ts";
import { type BoatAccountStandbys } from "../service.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { Standbys } from "../standbys.ts";
import { HotWorkspaceInputs } from "./hot-workspace-inputs.ts";

/** Each project's pool of standby workspaces kept at its size, swept on boot, and drained from a Boat key being changed. */
export interface HotPoolReconcilesShape {
  readonly requestHotReconcile: (projectId: ProjectId) => Effect.Effect<void>;
  readonly hotPoolSweep: () => Effect.Effect<void>;
  readonly changingBoatKey: <A, E, R>(
    organizationId: OrganizationId,
    use: (standbys: BoatAccountStandbys) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
}

/** Each project's pool of standby workspaces kept at its size, swept on boot, and drained from a Boat key being changed. */
export class HotPoolReconciles extends Context.Service<HotPoolReconciles, HotPoolReconcilesShape>()(
  "@mend/sessions/engine/hot-pool/HotPoolReconciles",
) {
  static readonly make: Effect.Effect<
    HotPoolReconcilesShape,
    never,
    | Scope.Scope
    | SealantPlatformServices
    | DeploymentConfig
    | HotWorkspacesRepo
    | BoatKeysRepo
    | SessionSocketHost
    | ProjectClusterBindingsRepo
    | SessionPrincipals
    | ExecutorWiring
    | Standbys
    | SocketApis
    | HotWorkspaceInputs
    | OrganizationMembersRepo
    | SessionListsRepo
    | SessionsRepo
    | ProjectsRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const scope = yield* Effect.scope;
    const sealantWorkspaces = yield* SealantWorkspaces;
    const deployment = yield* DeploymentConfig;
    const sessionLists = yield* SessionListsRepo;
    const sessions = yield* SessionsRepo;
    const hotWorkspaces = yield* HotWorkspacesRepo;
    const boatKeys = yield* BoatKeysRepo;
    const socketHost = yield* SessionSocketHost;
    const projects = yield* ProjectsRepo;
    const organizations = yield* OrganizationMembersRepo;
    const projectClusterBindings = yield* ProjectClusterBindingsRepo;
    const { newWorktreeRuntime } = yield* SessionPrincipals;
    const { WORKSPACE_TTL_SECONDS } = yield* ExecutorWiring;
    const { drainHotWorkspace } = yield* Standbys;
    const { socketApiFor } = yield* SocketApis;
    const { standbyLayoutOf, hotInputsFor, provisionHotWorkspace } = yield* HotWorkspaceInputs;

    /**
     * The accounts a project's pool warms for (docs/adr/0003): owners of its recent sessions,
     * most recent first, who may still run in it. Nobody else's credentials warm a workspace.
     */
    const hotPoolOwners = Effect.fnUntraced(function* (project: Project) {
      const since = new Date(
        clock.currentTimeMillisUnsafe() - Duration.toMillis(HOT_POOL_RECENT_OWNER_WINDOW),
      );
      const recent = yield* sessionLists.recentOwnersForProject(
        project.id,
        since,
        INSTALL_SESSION_LABEL,
      );
      const eligible: Array<string> = [];
      for (const owner of recent) {
        if (eligible.length === HOT_POOL_MAX_OWNERS) break;
        if (yield* mayRunIn(organizations, project, owner)) eligible.push(owner);
      }
      return eligible;
    });

    /** By sealant Boat account id; an account belongs to one organization, whose lock holds it. */
    const leavingBoatAccounts = new Map<string, LeavingBoatAccount>();

    /** One reconcile pass; callers serialize through `requestHotReconcile`. */
    const reconcileHotPoolOnce = Effect.fn("SessionEngine.reconcileHotPoolOnce")(function* (
      projectId: ProjectId,
    ) {
      const project = yield* projects
        .byId(projectId)
        .pipe(Effect.catchTag("ProjectNotFoundError", () => Effect.succeed(null)));
      const entries = yield* hotWorkspaces.listForProject(projectId);
      if (project === null) {
        for (const entry of entries) yield* drainHotWorkspace(entry);
        return;
      }
      // Cluster bindings only resolve on a Kubernetes workspace runtime: warming here would
      // loop on the platform's create-time refusal. Skip with an observed line instead — a
      // subsequent cold start still refuses readably, naming the bindings.
      const clusterBindings = yield* projectClusterBindings
        .snapshot(projectId)
        .pipe(
          Effect.catchTag("ProjectNotFoundError", () =>
            Effect.die(new Error("project row vanished")),
          ),
        );
      const warmSkipped =
        deployment.mode !== "kubernetes" &&
        (clusterBindings.bindings.length > 0 || clusterBindings.serviceAccount !== null);
      if (warmSkipped) {
        yield* Effect.logInfo(
          `session engine: warm skipped · ${clusterBindings.bindings.length} cluster binding${clusterBindings.bindings.length === 1 ? "" : "s"}${clusterBindings.serviceAccount === null ? "" : " · service account set"} · local runner`,
        ).pipe(Effect.annotateLogs({ projectId }));
      }
      const target = warmSkipped ? 0 : Math.max(0, project.hotSessions);
      // A hot workspace runs as one account and only that account claims it (docs/adr/0003),
      // so the pool is kept per owner: the recent owners who may still run here, each with the
      // fingerprint the project resolves to for them.
      const recentOwners = target === 0 ? [] : yield* hotPoolOwners(project);
      // The key each owner's Boat launches name now. A person's own key keeps no standby
      // (SLNT-797): it would be a VM billed to them that they did not start, holding one of
      // their account's running VMs. Theirs drain as an owner the pool no longer serves.
      const launchKeys = new Map<string, BoatLaunchKey>();
      if ((yield* newWorktreeRuntime(project.organizationId)) === "boat") {
        for (const owner of new Set([
          ...recentOwners,
          ...entries.map((entry) => entry.ownerUserId),
        ])) {
          launchKeys.set(owner, yield* boatKeys.launchKey(project.organizationId, owner));
        }
      }
      const owners = recentOwners.filter((owner) => launchKeys.get(owner)?.decidedBy !== "person");
      // Owners whose standbys run in a Boat account a key change keeps standbys out of
      // (SLNT-803): none warms for them, and theirs drain, counted for that change.
      const leavingFor = new Map<string, LeavingBoatAccount>();
      for (const [owner, key] of launchKeys) {
        const leaving =
          key.sealantBoatAccountId === null
            ? undefined
            : leavingBoatAccounts.get(key.sealantBoatAccountId);
        if (leaving !== undefined) leavingFor.set(owner, leaving);
      }
      const fingerprints = new Map<string, string>();
      const layouts = new Map<string, StandbyLayout>();
      const unreadable = new Set<string>();
      for (const owner of owners) {
        if (leavingFor.has(owner)) continue;
        // A standby boots before any worktree is known, in the layout its owner's fresh
        // worktrees are predicted to run in (docs/adr/0016, per-person standbys): shared where
        // they run shared (an image or runtime that cannot run per person,
        // `MEND_HARNESS_LAYOUT=shared`), person, booted as its owner, where they run per
        // person. The layout and the image answer it rests on are in the fingerprint, so a
        // standby of the other layout drains and the claim never takes it.
        const standby = yield* standbyLayoutOf(project, owner);
        if (standby === null) {
          yield* Effect.logInfo(
            "session engine: hot pool · the layout could not be told · entries kept as they are",
          ).pipe(Effect.annotateLogs({ projectId, ownerUserId: owner }));
          unreadable.add(owner);
          continue;
        }
        const inputs = yield* hotInputsFor(project, owner).pipe(
          Effect.catch((error) =>
            Effect.logWarning("session engine: hot pool inputs unreadable").pipe(
              Effect.annotateLogs({ projectId, error: String(error) }),
              Effect.as(null),
            ),
          ),
        );
        if (inputs === null) unreadable.add(owner);
        else {
          fingerprints.set(owner, hotFingerprint(inputs, standby));
          layouts.set(owner, standby);
        }
      }
      const survivors = new Map<string, Array<HotWorkspace>>();
      const unconfirmed = new Map<string, number>();
      for (const entry of entries) {
        // Claimed entries belong to a launch in flight; the boot sweep reaps abandoned ones.
        if (entry.status === "claimed") continue;
        const leaving = leavingFor.get(entry.ownerUserId);
        if (leaving !== undefined) {
          if (yield* drainHotWorkspace(entry)) leaving.drained.add(entry.id);
          continue;
        }
        // Unreadable inputs decide nothing: this owner's entries wait for the next pass.
        if (unreadable.has(entry.ownerUserId)) continue;
        const kept = survivors.get(entry.ownerUserId) ?? [];
        if (
          entry.status === "ready" &&
          entry.fingerprint === fingerprints.get(entry.ownerUserId) &&
          kept.length < target
        ) {
          kept.push(entry);
          survivors.set(entry.ownerUserId, kept);
          continue;
        }
        // warming = a crashed provision (this pass is the only live one), failed = retry by
        // rebuild, stale fingerprint, an owner the pool no longer serves, or over-target = drain.
        // One whose end sealant has not confirmed may still be a running, paid VM: it counts
        // toward its owner's target, so none warms beside it (SLNT-803).
        if (!(yield* drainHotWorkspace(entry))) {
          unconfirmed.set(entry.ownerUserId, (unconfirmed.get(entry.ownerUserId) ?? 0) + 1);
        }
      }
      for (const [owner, fingerprint] of fingerprints) {
        // Probe survivors and keep the platform reaper away; a dead one drains instead.
        let count = unconfirmed.get(owner) ?? 0;
        for (const entry of survivors.get(owner) ?? []) {
          const workspaceId = entry.sealantWorkspaceId;
          const alive =
            workspaceId === null
              ? false
              : yield* sealantWorkspaces.workspaceStatus(workspaceId).pipe(
                  Effect.tap((status) =>
                    workspaceIsLive(status)
                      ? sealantWorkspaces.expireWorkspace(workspaceId, WORKSPACE_TTL_SECONDS).pipe(
                          Effect.ignore({
                            log: "Warn",
                            message: "session engine: expire workspace failed; skipped",
                          }),
                        )
                      : Effect.void,
                  ),
                  Effect.map(workspaceIsLive),
                  Effect.catch(() => Effect.succeed(false)),
                  asSealantUser(owner),
                );
          if (alive || !(yield* drainHotWorkspace(entry))) count += 1;
        }
        while (count < target) {
          const provisioned = yield* provisionHotWorkspace(
            project,
            owner,
            fingerprint,
            layouts.get(owner) ?? { layout: "shared" },
          ).pipe(asSealantUser(owner));
          // A failure leaves its row `failed` for the setup page; the next trigger retries.
          if (!provisioned) break;
          count += 1;
        }
      }
    });

    const hotReconcileStates = new Map<ProjectId, HotReconcileState>();

    const scheduleHotReconcile = Effect.fnUntraced(function* (
      projectId: ProjectId,
      settled: Deferred.Deferred<void> | null,
    ) {
      const running = hotReconcileStates.get(projectId);
      if (running !== undefined) {
        running.again = true;
        if (settled !== null) running.waiting.push(settled);
        return;
      }
      const state: HotReconcileState = {
        again: false,
        waiting: settled === null ? [] : [settled],
      };
      hotReconcileStates.set(projectId, state);
      const loop = Effect.gen(function* () {
        for (;;) {
          const served = state.waiting.splice(0);
          yield* reconcileHotPoolOnce(projectId).pipe(
            survivePass("session engine: hot pool reconcile failed", { projectId }),
            quietWhenIdle,
          );
          yield* settleWaiters(served);
          // Read and let go in one step, so a trigger landing now starts a loop of its own.
          const again = yield* Effect.sync(() => {
            if (state.again) {
              state.again = false;
              return true;
            }
            hotReconcileStates.delete(projectId);
            return false;
          });
          if (!again) return;
        }
      }).pipe(
        Effect.ensuring(
          Effect.suspend(() => {
            if (hotReconcileStates.get(projectId) === state) hotReconcileStates.delete(projectId);
            return settleWaiters(state.waiting.splice(0));
          }),
        ),
      );
      yield* forkSealantBackground(loop, scope);
    });

    const requestHotReconcile = (projectId: ProjectId) => scheduleHotReconcile(projectId, null);

    /** Waits for a reconcile of the project that starts after this call. */
    const settledHotReconcile = Effect.fnUntraced(function* (projectId: ProjectId) {
      const settled = yield* Deferred.make<void>();
      yield* scheduleHotReconcile(projectId, settled);
      yield* Deferred.await(settled);
    });

    /**
     * The standbys still in the pool whose VMs run in `boatAccountId`: every unclaimed row with
     * a workspace whose owner's launches name that account. A claimed one is a session's.
     */
    const standbysIn = Effect.fnUntraced(function* (
      organizationId: OrganizationId,
      boatAccountId: string,
      found: ReadonlyArray<Project>,
    ) {
      if ((yield* newWorktreeRuntime(organizationId)) !== "boat") return 0;
      const accounts = new Map<string, string | null>();
      let count = 0;
      for (const project of found) {
        for (const entry of yield* hotWorkspaces.listForProject(project.id)) {
          if (entry.status === "claimed" || entry.sealantWorkspaceId === null) continue;
          const account =
            accounts.get(entry.ownerUserId) ??
            (yield* boatKeys.launchKey(organizationId, entry.ownerUserId)).sealantBoatAccountId;
          accounts.set(entry.ownerUserId, account);
          if (account === boatAccountId) count += 1;
        }
      }
      return count;
    });

    /** One Boat key change per organization at a time (SLNT-803). */
    const boatKeyChanges = yield* makeKeyedLocks<OrganizationId>();

    const changingBoatKey = <A, E, R>(
      organizationId: OrganizationId,
      use: (standbys: BoatAccountStandbys) => Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E, R> =>
      boatKeyChanges.withLock(organizationId)(
        Effect.suspend(() => changeOnce(organizationId, use)),
      );

    /** One change's run, under its organization's permit. */
    const changeOnce = <A, E, R>(
      organizationId: OrganizationId,
      use: (standbys: BoatAccountStandbys) => Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E, R> => {
      const held = new Set<string>();
      const organizationProjects = projects.listForOrganization(organizationId);
      const drain = (boatAccountId: string, within: Duration.Duration) =>
        Effect.gen(function* () {
          const leaving = leavingBoatAccounts.get(boatAccountId) ?? {
            drained: new Set<string>(),
          };
          leavingBoatAccounts.set(boatAccountId, leaving);
          held.add(boatAccountId);
          const found = yield* organizationProjects;
          // One pass per project, each reading the database and asking sealant about its pool:
          // eight at once keeps an organization with many projects inside the database pool and
          // sealant's request budget, and still drains well within the key change's wait.
          yield* Effect.forEach(found, (project) => settledHotReconcile(project.id), {
            concurrency: 8,
            discard: true,
          }).pipe(Effect.timeoutOption(within));
          // Read from the pool itself, not from passes: one still waiting behind an earlier
          // pass has drained nothing yet, and sealant counts its VM all the same.
          return {
            drained: leaving.drained.size,
            stopping: yield* standbysIn(organizationId, boatAccountId, found),
          };
        }).pipe(Effect.withSpan("SessionEngine.changingBoatKey.drain"));
      const release = Effect.suspend(() => {
        if (held.size === 0) return Effect.void;
        for (const boatAccountId of held) leavingBoatAccounts.delete(boatAccountId);
        held.clear();
        return organizationProjects.pipe(
          Effect.flatMap((found) =>
            Effect.forEach(found, (project) => requestHotReconcile(project.id), {
              discard: true,
            }),
          ),
        );
      });
      return use({ drain }).pipe(Effect.ensuring(release));
    };

    const hotPoolSweep = Effect.fn("SessionEngine.hotPoolSweep")(function* () {
      const entries = yield* hotWorkspaces.listAll();
      const projectIds = new Set<ProjectId>();
      for (const entry of entries) {
        projectIds.add(entry.projectId);
        if (entry.status === "claimed") {
          // A claim whose session died before launch consumed it: the settled (or missing)
          // session tells the abandoned claim from one still launching.
          const session = yield* sessions
            .byId(entry.id)
            .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
          if (session === null) yield* drainHotWorkspace(entry);
          else if (session.settledAt !== null) {
            yield* drainHotWorkspace(entry, { keepWorktree: true });
          }
          continue;
        }
        if (entry.status === "ready") {
          yield* socketHost
            .start(entry.id, socketApiFor(entry.id))
            .pipe(withSealantRequestPriority("normal"))
            .pipe(Effect.ignore({ log: "Warn", message: "session engine: start failed; skipped" }));
        }
      }
      const allProjects = yield* projects.listAll();
      for (const project of allProjects) {
        if (project.hotSessions > 0) projectIds.add(project.id);
      }
      for (const projectId of projectIds) {
        yield* requestHotReconcile(projectId);
      }
    });

    return HotPoolReconciles.of({ requestHotReconcile, hotPoolSweep, changingBoatKey });
  });
  static readonly layerNoDeps: Layer.Layer<
    HotPoolReconciles,
    never,
    | SealantPlatformServices
    | DeploymentConfig
    | HotWorkspacesRepo
    | BoatKeysRepo
    | SessionSocketHost
    | ProjectClusterBindingsRepo
    | SessionPrincipals
    | ExecutorWiring
    | Standbys
    | SocketApis
    | HotWorkspaceInputs
    | OrganizationMembersRepo
    | SessionListsRepo
    | SessionsRepo
    | ProjectsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    HotPoolReconciles,
    never,
    | SessionControlEventsRepo
    | SealantPlatformServices
    | DeploymentConfig
    | HotWorkspacesRepo
    | BoatKeysRepo
    | SessionSocketHost
    | ProjectClusterBindingsRepo
    | SessionChannelTokensRepo
    | WorktreesRepo
    | SessionRepository
    | SessionScopeRegistry
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | CaptureDrainPolicy
    | UserAgentLoginsRepo
    | SetupRunsRepo
    | ServiceForwardsRepo
    | ResourceRuntime
    | UserGitAuthorRepo
    | McpServersRepo
    | DopplerRepo
    | SessionRunsRepo
    | SessionPagesRepo
    | ServicesRepo
    | ServiceObservationsRepo
    | ServiceHost
    | WorktreeChangesRepo
    | WorktreeReads
    | RemovalFencesRepo
    | CheckpointsRepo
    | SourcePolicy
    | InstanceRolesRepo
    | MendKeys
    | AgentBridge
    | HarnessLayoutConfig
    | PersonLayoutPlatform
    | EventPublisher
    | WorkspaceCaller
    | WorkspaceHostUserNamespaces
    | ProtocolHost
    | ProtocolTurns
    | UserDotfilesRepo
    | WorkspaceGitHooks
    | SecretFilesRepo
    | ImportedConversationsRepo
    | SessionRepositoriesRepo
    | AccessPolicies
    | SecretCipher
    | SessionGitOpsRepo
    | ResourceStatusReads
    | DotfilesStore
    | DotfilesCloner
    | SkillsRepo
    | PiProfilesRepo
    | ScreensRepo
    | ReferencesRepo
    | ProjectMountsRepo
    | ProjectLinksRepo
    | FoldersRepo
    | AccessPolicyStore
    | ProjectEnvironmentRepo
    | ProjectSecretsRepo
    | ProjectServiceRecipesRepo
    | PreviewUrls
    | ForwardAdapter
    | OrganizationsRepo
    | OrganizationMembersRepo
    | PreviewsRepo
    | PreviewControlsRepo
    | HarnessLayoutsRepo
    | LinuxIdentitiesRepo
    | ExecutorRetirementsRepo
    | SharedConversationsRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | SessionRollbacksRepo
    | CaptureRetentionRepo
    | SessionsRepo
    | SessionLaunchRecordsRepo
    | SessionLifecycleRepo
    | SessionListsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionCaptureObservationsRepo
    | ConversationAdmissionsRepo
    | ConversationDispatchRepo
    | ConversationItemsRepo
    | ConversationProtocolStateRepo
    | ConversationRequestsRepo
    | ConversationSteersRepo
    | ConversationTerminalTurnsRepo
    | ConversationTurnsRepo
    | ProjectsRepo
    | SessionProcessesRepo
    | SessionProcessObservationsRepo
    | SessionRecoveryReadsRepo
    | ComputePlacement
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          Standbys.layer,
          SessionPrincipals.layer,
          ExecutorWiring.layer,
          SocketApis.layer,
          HotWorkspaceInputs.layer,
        ),
      ),
    ),
  );
}
