import {
  type ProjectNotFoundError,
  type ProjectEnvironmentCorruptRecordError,
  HotWorkspacesRepo,
  SessionsRepo,
  SessionListsRepo,
  OrganizationsRepo,
  SessionProcessesRepo,
  ServicesRepo,
  ServiceForwardsRepo,
  type OrganizationSettingsRepo,
  type SessionChannelTokensRepo,
  type UserAgentLoginsRepo,
  WorktreesRepo,
  type SessionHistoryRepo,
  type UserGitAuthorRepo,
  type HarnessLayoutsRepo,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationSteersRepo,
  type ConversationTurnsRepo,
  type ConversationItemsRepo,
  type ConversationRequestsRepo,
  type ConversationTerminalTurnsRepo,
  type ConversationProtocolStateRepo,
  type BoatKeysRepo,
  type UserDotfilesRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type AgentMemoryRepo,
  type SecretFilesRepo,
  type McpServersRepo,
  type DopplerRepo,
  type ScreensRepo,
  ProjectRepositories,
  type ProjectsRepo,
  type RemovalFencesRepo,
  type ImportedConversationsRepo,
  type ReferencesRepo,
  type ProjectMountsRepo,
  type ProjectLinksRepo,
  type SessionRepositoriesRepo,
  type FoldersRepo,
  type InstanceRolesRepo,
  type ProjectEnvironmentRepo,
  type ProjectSecretsRepo,
  type ProjectClusterBindingsRepo,
  type ProjectServiceRecipesRepo,
  type SetupRunsRepo,
  type SessionRunsRepo,
  type SessionPagesRepo,
  type ServiceObservationsRepo,
  type PreviewsRepo,
  type WorktreeChangesRepo,
  type CheckpointsRepo,
  type EventPublisher,
  type SessionGitOpsRepo,
  type SessionProcessObservationsRepo,
  OrganizationMembersRepo,
  type PreviewControlsRepo,
  type ExecutorRetirementsRepo,
  type LinuxIdentitiesRepo,
  type SharedConversationsRepo,
  type AgentMemoryHomesRepo,
  type SessionRollbacksRepo,
  type CaptureRetentionRepo,
  type SessionExecutorsRepo,
  type SessionLaunchRecordsRepo,
  type SessionLifecycleRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionCaptureObservationsRepo,
  type SessionRecoveryReadsRepo,
  type SessionControlEventsRepo,
} from "@mend/db";
import { SessionId } from "@mend/domain";
import {
  type ComputePlacementTarget,
  type Project,
  type Worktree,
  type SessionOrigin,
  type SessionPurpose,
  type Session,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  asSealantUser,
  type PersonLayoutPlatform,
  type SealantPlatformServices,
} from "@mend/sealant";
import {
  type DeploymentConfig,
  type DotfilesStore,
  type SourcePolicy,
  type SecretCipher,
  type MendKeys,
  type AgentBridge,
} from "@mend/store";
import { Effect, Result, Context, Layer } from "effect";

import { type AccessPolicyStore, type AccessPolicies } from "../../access-policy.ts";
import { LAUNCH_CLAIM_TTL_SECONDS } from "../../capture-channel.ts";
import { type CaptureRuntime, type CaptureDrainPolicy } from "../../capture-runtime.ts";
import { type DotfilesCloner } from "../../dotfiles.ts";
import { type ForwardAdapter } from "../../forward.ts";
import { type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { type WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import { hotFingerprint } from "../../hot-pool.ts";
import { type ProtocolHost } from "../../protocol-host.ts";
import type { ProtocolTurns } from "../../protocol-host/turns.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import { mayRunIn } from "../../run-eligibility.ts";
import { type ServiceHost } from "../../service-host.ts";
import { type PreviewUrls } from "../../service-launch.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { type SessionSocketHost } from "../../session-socket.ts";
import { type WorkspaceCaller } from "../../workspace-caller.ts";
import { type WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import { type WorktreeReads } from "../../worktree-reads.ts";
import { standbyLaunchIdOf } from "../capture.ts";
import { CaptureLaunchSetup } from "../capture/launch-setup.ts";
import { Checkpoints } from "../executors/checkpoints.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { ExecutorWiring } from "../executors/wiring.ts";
import { WorktreeCreation } from "../executors/worktree-creation.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { SessionPrincipals } from "../principals.ts";
import { LinkedProjects } from "../provisioning/linked-projects.ts";
import { PersonDeliveries } from "../provisioning/person-delivery.ts";
import { platformShape } from "../provisioning/workspace-inputs.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { Standbys } from "../standbys.ts";
import { HotPoolReconciles } from "./hot-pool-reconciles.ts";
import { HotWorkspaceInputs } from "./hot-workspace-inputs.ts";

/** A new session given a standby workspace from its project's pool, and the executor scopes a claimed standby's rows are bound to again. */
export interface HotSessionClaimsShape {
  /**
   * Adopt a ready skeleton for a new session: atomically pop a fingerprint-matching entry,
   * freshen its worktree to the requested base (a bind mount — the running container sees
   * the reset immediately), and create the session row under the POOLED id, which the
   * worktree, branch, and socket dir already carry. Null falls back to the cold path.
   */
  /**
   * Claim a ready standby skeleton for a session in `worktree`: the session adopts the
   * pooled id (its harness home and socket dir are already mounted), and the launch binds
   * the worktree. Null means nothing matched the project's current fingerprint.
   */
  readonly claimHotSession: (
    project: Project,
    worktree: Worktree,
    input: {
      readonly harness: string;
      readonly label: string | null;
      readonly ownerUserId: string | null;
      readonly origin?: SessionOrigin;
      readonly autoLand?: boolean | null;
      readonly purpose?: SessionPurpose | null;
      readonly requestedPlacement?: ComputePlacementTarget | null;
    },
  ) => Effect.Effect<Session | null, ProjectNotFoundError | ProjectEnvironmentCorruptRecordError>;
  /**
   * Boot-and-heartbeat pass: abandoned claims and dead entries drain, live ready entries get
   * their socket re-bound (deterministic dir — the running container's mount comes back to
   * life untouched), and every project with a target or leftovers reconciles. Doubles as the
   * TTL-refresh heartbeat every 10 minutes.
   */
  /**
   * Every executor a session or a standby still holds, its scope served again as sealant
   * reports it: `capture.sock` and `session.sock`, or `capture.sock` alone for one kept for
   * recovery. One that cannot be read is left; its next launch or claim binds it.
   */
  readonly rebindExecutorScopes: () => Effect.Effect<void>;
}

/** A new session given a standby workspace from its project's pool, and the executor scopes a claimed standby's rows are bound to again. */
export class HotSessionClaims extends Context.Service<HotSessionClaims, HotSessionClaimsShape>()(
  "@mend/sessions/engine/hot-pool/HotSessionClaims",
) {
  static readonly make: Effect.Effect<
    HotSessionClaimsShape,
    never,
    | HotWorkspacesRepo
    | ServicesRepo
    | ServiceForwardsRepo
    | SessionPrincipals
    | CaptureLaunchSetup
    | ExecutorLayouts
    | ExecutorWiring
    | Checkpoints
    | PersonDeliveries
    | LinkedProjects
    | Standbys
    | HotWorkspaceInputs
    | HotPoolReconciles
    | WorktreeCreation
    | WorktreesRepo
    | ProjectRepositories
    | OrganizationMembersRepo
    | SessionListsRepo
    | SessionsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    const sessions = yield* SessionsRepo;
    const sessionLists = yield* SessionListsRepo;
    const hotWorkspaces = yield* HotWorkspacesRepo;
    const processes = yield* SessionProcessesRepo;
    const services = yield* ServicesRepo;
    const serviceForwards = yield* ServiceForwardsRepo;
    const organizations = yield* OrganizationMembersRepo;
    const { capture } = yield* SessionPrincipals;
    const { selectedOnlyOf, ensureCaptureZero } = yield* CaptureLaunchSetup;
    const { layoutSteps } = yield* ExecutorLayouts;
    const { bindExecutorScope } = yield* ExecutorWiring;
    const { tryCheckpoint } = yield* Checkpoints;
    const { headHoldsPeople } = yield* PersonDeliveries;
    const { refuseWorkspaceRepositories } = yield* LinkedProjects;
    const { drainHotWorkspace } = yield* Standbys;
    const { spreadWorktree } = yield* WorktreeCreation;
    const worktrees = yield* WorktreesRepo;
    const projectRepositories = yield* ProjectRepositories;
    const { freshLayoutInput, hotInputsFor } = yield* HotWorkspaceInputs;
    const { requestHotReconcile } = yield* HotPoolReconciles;

    /**
     * Adopt a ready skeleton for a new session: atomically pop a fingerprint-matching entry,
     * freshen its worktree to the requested base (a bind mount — the running container sees
     * the reset immediately), and create the session row under the POOLED id, which the
     * worktree, branch, and socket dir already carry. Null falls back to the cold path.
     */
    /**
     * Claim a ready standby skeleton for a session in `worktree`: the session adopts the
     * pooled id (its harness home and socket dir are already mounted), and the launch binds
     * the worktree. Null means nothing matched the project's current fingerprint.
     */
    const claimHotSession = Effect.fnUntraced(function* (
      project: Project,
      worktree: Worktree,
      input: {
        readonly harness: string;
        readonly label: string | null;
        readonly ownerUserId: string | null;
        readonly origin?: SessionOrigin;
        readonly autoLand?: boolean | null;
        readonly purpose?: SessionPurpose | null;
        readonly requestedPlacement?: ComputePlacementTarget | null;
      },
    ) {
      // Capture mode: one executor per worktree (ADR-0002). A worktree another session's
      // executor holds is a join — it runs inside the holder, which the cold path finds at
      // launch — so no standby is spent on it. Mend's own short claims hold nothing.
      const { rootId } =
        capture === null
          ? { rootId: null }
          : yield* worktrees.checkoutsOf(worktree.id).pipe(Effect.orDie);
      if (capture !== null) {
        // A worktree that once held several repositories keeps its folder around them. A standby
        // of a project with one now has a Git repository there, and can't take it.
        if (rootId !== null && (yield* projectRepositories.listOf(project.id)).length === 1)
          return null;
        // A holder whose lease lapsed without a release may still be running: the cold path
        // confirms its end before any new epoch (`leaseHolderWorkspace`).
        const lease = yield* capture.chains.leaseOf(rootId ?? worktree.id);
        if (lease !== null && lease.executorId !== null && !lease.executorId.startsWith("mend:")) {
          return null;
        }
      }
      // Only the owner's own standby serves the session, and only while they may run here.
      const ownerUserId = input.ownerUserId;
      if (ownerUserId === null) return null;
      // A standby is made before its harness is known, with every login its owner connected
      // (`platformShape("shell")`): it never serves a Claude or Codex session of an owner who
      // chose that agent's login only. That launch goes cold, with the narrower create.
      if (yield* selectedOnlyOf(ownerUserId, input.harness)) return null;
      // A standby is created before any worktree is known, in one layout (docs/adr/0016): it
      // serves a worktree with no layout yet whose launch is predicted to run in that layout,
      // which the fingerprint carries, so a standby of the other layout is never claimed. A
      // worktree already person goes cold.
      const standby =
        capture === null
          ? { layout: "shared" as const }
          : yield* layoutSteps.standbyLayoutFor(
              worktree.id,
              freshLayoutInput(project, ownerUserId, platformShape(input.harness).harness),
              headHoldsPeople(rootId ?? worktree.id),
            );
      if (standby === null) return null;
      // A person standby's owner map names its owner as the worktree's: it serves only a
      // worktree whose change owner they are (the first session's owner), or will be.
      if (standby.layout === "person") {
        const changeOwner = worktree.changeOwnerUserId;
        if (changeOwner !== null && changeOwner !== ownerUserId) return null;
      }
      if (!(yield* mayRunIn(organizations, project, ownerUserId))) return null;
      // A standby already mounts the project's store and references: one Mend would refuse is
      // left untouched, unclaimed, and the launch goes cold, where the same gate refuses it.
      const refused = yield* refuseWorkspaceRepositories(project, ownerUserId).pipe(
        Effect.as(false),
        Effect.catchTag("DotfilesResolveError", () => Effect.succeed(true)),
      );
      if (refused) return null;
      const inputs = {
        ...(yield* hotInputsFor(project, ownerUserId, worktree.accessPolicy)),
        runtime: worktree.sessionRuntime,
      };
      const entry = yield* hotWorkspaces.claim(
        project.id,
        hotFingerprint(inputs, standby),
        ownerUserId,
      );
      if (entry === null) return null;
      if (capture !== null) {
        // Capture 0 first (a worktree made before captures has no chain yet), then the lease
        // at a fresh epoch with this executor as holder: the launch's `capture.replan` is
        // answered with exactly that worktree, epoch and head (`hot-pool.ts`). A refusal (a
        // lease taken meanwhile, capture 0 not registrable) drains the consumed entry and
        // goes cold.
        const claimed = yield* spreadWorktree(project, worktree, ownerUserId).pipe(
          Effect.tap(() => ensureCaptureZero(project.id, worktree.id)),
          Effect.andThen((spreadTo) =>
            capture.chains.claim(
              spreadTo.rootId ?? worktree.id,
              entry.id,
              LAUNCH_CLAIM_TTL_SECONDS,
              standbyLaunchIdOf(entry.id),
            ),
          ),
          Effect.result,
        );
        if (Result.isFailure(claimed)) {
          yield* Effect.logInfo(
            "session engine: standby not claimable for this worktree · cold provision",
          ).pipe(
            Effect.annotateLogs({
              projectId: project.id,
              worktreeId: worktree.id,
              reason: String(claimed.failure),
            }),
          );
          yield* drainHotWorkspace(entry);
          yield* requestHotReconcile(project.id);
          return null;
        }
      }
      // The replacement warms in the background while this session launches.
      yield* requestHotReconcile(project.id);
      const session = yield* sessions.create({
        id: entry.id,
        projectId: project.id,
        worktreeId: worktree.id,
        harness: input.harness,
        label: input.label,
        ownerUserId: input.ownerUserId,
        origin: input.origin ?? "mend",
        autoLand: input.autoLand ?? null,
        purpose: input.purpose ?? null,
        requestedPlacement: input.requestedPlacement ?? null,
        worktree: worktree.directory,
        branch: worktree.branch,
        baseSha: worktree.baseSha,
        baseRef: worktree.baseRef ?? worktree.baseSha,
        contextSnapshotId: null,
      });
      yield* tryCheckpoint(session, "session-start", { sealantRunId: null, sequence: 0n });
      return session;
    });

    /**
     * Boot-and-heartbeat pass: abandoned claims and dead entries drain, live ready entries get
     * their socket re-bound (deterministic dir — the running container's mount comes back to
     * life untouched), and every project with a target or leftovers reconciles. Doubles as the
     * TTL-refresh heartbeat every 10 minutes.
     */
    /**
     * Every executor a session or a standby still holds, its scope served again as sealant
     * reports it: `capture.sock` and `session.sock`, or `capture.sock` alone for one kept for
     * recovery. One that cannot be read is left; its next launch or claim binds it.
     */
    const rebindExecutorScopes = Effect.fn("SessionEngine.rebindExecutorScopes")(function* () {
      const held = new Map<string, string | null>();
      for (const session of yield* sessionLists.listUnsettled()) {
        if (session.sealantWorkspaceId !== null) {
          held.set(session.sealantWorkspaceId, session.ownerUserId);
        }
      }
      // A workspace outlives its session while a Service runs there or a forward is open
      // (docs/SESSION-SERVICES.md); its executor still dials its sockets.
      const outliving = new Map<string, SessionId>();
      for (const process of yield* processes.listLive()) {
        outliving.set(process.sealantWorkspaceId, process.sessionId);
      }
      const serviceOfForward = new Map(
        (yield* services.listAll()).flatMap((service) =>
          service.currentForwardId === null ? [] : [[service.currentForwardId, service] as const],
        ),
      );
      for (const forward of yield* serviceForwards.listOpen()) {
        const service = serviceOfForward.get(forward.id);
        if (service !== undefined) outliving.set(forward.sealantWorkspaceId, service.sessionId);
      }
      for (const [workspaceId, sessionId] of outliving) {
        if (held.has(workspaceId)) continue;
        const owner = yield* sessions.byId(sessionId).pipe(
          Effect.map((session) => session.ownerUserId),
          Effect.orElseSucceed(() => null),
        );
        held.set(workspaceId, owner);
      }
      for (const entry of yield* hotWorkspaces.listAll()) {
        if (entry.sealantWorkspaceId !== null && !held.has(entry.sealantWorkspaceId)) {
          held.set(entry.sealantWorkspaceId, entry.ownerUserId);
        }
      }
      yield* Effect.forEach(
        [...held.entries()],
        ([workspaceId, ownerUserId]) =>
          bindExecutorScope({ id: workspaceId }, "reported").pipe(
            Effect.ignore({
              log: "Warn",
              message: "session engine: bind executor scope failed; skipped",
            }),
            asSealantUser(ownerUserId),
          ),
        { concurrency: 4, discard: true },
      );
    });

    return HotSessionClaims.of({ claimHotSession, rebindExecutorScopes });
  });
  static readonly layerNoDeps: Layer.Layer<
    HotSessionClaims,
    never,
    | HotWorkspacesRepo
    | ServicesRepo
    | ServiceForwardsRepo
    | SessionPrincipals
    | CaptureLaunchSetup
    | ExecutorLayouts
    | ExecutorWiring
    | Checkpoints
    | PersonDeliveries
    | LinkedProjects
    | Standbys
    | HotWorkspaceInputs
    | HotPoolReconciles
    | WorktreeCreation
    | WorktreesRepo
    | ProjectRepositories
    | OrganizationMembersRepo
    | SessionListsRepo
    | SessionsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    HotSessionClaims,
    never,
    | SessionControlEventsRepo
    | HotWorkspacesRepo
    | ServicesRepo
    | ServiceForwardsRepo
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SessionRepository
    | SealantPlatformServices
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | WorktreesRepo
    | ResourceRuntime
    | CaptureDrainPolicy
    | UserGitAuthorRepo
    | PersonLayoutPlatform
    | HarnessLayoutConfig
    | ResourceStatusReads
    | BoatKeysRepo
    | UserDotfilesRepo
    | DotfilesStore
    | DotfilesCloner
    | SkillsRepo
    | PiProfilesRepo
    | SecretFilesRepo
    | McpServersRepo
    | DopplerRepo
    | ScreensRepo
    | RemovalFencesRepo
    | ImportedConversationsRepo
    | ReferencesRepo
    | ProjectMountsRepo
    | ProjectLinksRepo
    | SessionRepositoriesRepo
    | FoldersRepo
    | SourcePolicy
    | InstanceRolesRepo
    | AccessPolicyStore
    | ProjectEnvironmentRepo
    | ProjectSecretsRepo
    | ProjectClusterBindingsRepo
    | SecretCipher
    | ProjectServiceRecipesRepo
    | SetupRunsRepo
    | SessionRunsRepo
    | SessionPagesRepo
    | ServiceObservationsRepo
    | ServiceHost
    | WorktreeChangesRepo
    | WorktreeReads
    | CheckpointsRepo
    | MendKeys
    | AgentBridge
    | SessionSocketHost
    | EventPublisher
    | WorkspaceCaller
    | WorkspaceHostUserNamespaces
    | ProtocolHost
    | ProtocolTurns
    | WorkspaceGitHooks
    | AccessPolicies
    | SessionGitOpsRepo
    | PreviewUrls
    | ForwardAdapter
    | OrganizationsRepo
    | OrganizationMembersRepo
    | PreviewsRepo
    | PreviewControlsRepo
    | HarnessLayoutsRepo
    | ExecutorRetirementsRepo
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | SessionRollbacksRepo
    | CaptureRetentionRepo
    | SessionsRepo
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | SessionLifecycleRepo
    | SessionListsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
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
          SessionPrincipals.layer,
          CaptureLaunchSetup.layer,
          ExecutorLayouts.layer,
          PersonDeliveries.layer,
          LinkedProjects.layer,
          Standbys.layer,
          Checkpoints.layer,
          ExecutorWiring.layer,
          HotWorkspaceInputs.layer,
          HotPoolReconciles.layer,
          WorktreeCreation.layer,
        ),
      ),
    ),
  );
}
