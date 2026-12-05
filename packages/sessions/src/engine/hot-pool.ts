import type {
  OrganizationSettingsRepo,
  SessionChannelTokensRepo,
  UserAgentLoginsRepo,
  AgentMemoryRepo,
  SetupRunsRepo,
  WorktreesRepo,
  AgentConversationRepo,
  UserGitAuthorRepo,
  McpServersRepo,
  DopplerRepo,
  SessionRunsRepo,
  SessionPagesRepo,
  ServiceObservationsRepo,
  PreviewsRepo,
  WorktreeChangesRepo,
  RemovalFencesRepo,
  CheckpointsRepo,
  SessionHistoryRepo,
  InstanceRolesRepo,
  PiProfilesRepo,
  SecretFilesRepo,
  ScreensRepo,
  ImportedConversationsRepo,
  ProjectMountsRepo,
  ProjectLinksRepo,
  SessionRepositoriesRepo,
  FoldersRepo,
  ProjectServiceRecipesRepo,
  SessionGitOpsRepo,
  ProjectNotFoundError,
  ProjectEnvironmentCorruptRecordError,
} from "@mend/db";
import {
  UserDotfilesRepo,
  ProjectEnvironmentRepo,
  ProjectSecretsRepo,
  ProjectClusterBindingsRepo,
  ReferencesRepo,
  SkillsRepo,
  BoatKeysRepo,
  HarnessLayoutsRepo,
  HotWorkspacesRepo,
  SessionsRepo,
  OrganizationsRepo,
  ProjectsRepo,
  SessionProcessesRepo,
  ServicesRepo,
  ServiceForwardsRepo,
  type EventPublisher,
} from "@mend/db";
import { SessionId, SealantWorkspaceId, type ProjectId, type OrganizationId } from "@mend/domain";
import { makeKeyedLocks } from "@mend/domain/keyed-locks";
import {
  type Project,
  type WorktreeAccessPolicyPin,
  type BoatLaunchKey,
  type HotWorkspace,
  type Worktree,
  type SessionOrigin,
  type SessionPurpose,
  type Session,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import type { PersonLayoutPlatform } from "@mend/sealant";
import {
  withSealantRequestPriority,
  asSealantUser,
  forkSealantBackground,
  SealantClient,
} from "@mend/sealant";
import type { SourcePolicy, MendKeys, AgentBridge, SecretCipher } from "@mend/store";
import { worktreesRootOf, DotfilesStore, DeploymentConfig } from "@mend/store";
import { survivePass } from "@mend/telemetry";
import { type Harness } from "@sealant/sdk";
import { Effect, Duration, Deferred, Result, Clock, Context, Layer, Scope } from "effect";

import type { AccessPolicies } from "../access-policy.ts";
import {
  launchAccessPolicyOf,
  pinOrStandard,
  deliverableSecrets,
  AccessPolicyStore,
} from "../access-policy.ts";
import { LAUNCH_CLAIM_TTL_SECONDS } from "../capture-channel.ts";
import type { CaptureRuntime, CaptureDrainPolicy } from "../capture-runtime.ts";
import type { DotfilesCloner } from "../dotfiles.ts";
import type { ForwardAdapter } from "../forward.ts";
import type { HarnessLayoutConfig } from "../harness-layout-steps.ts";
import { type StandbyLayout, type LaunchLayout } from "../harness-layout-steps.ts";
import type { WorkspaceHostUserNamespaces } from "../host-user-namespaces.ts";
import {
  type HotFingerprintInputs,
  brokeredDigestOf,
  standbyWorktreeAlias,
  standbyEpochOf,
  hotFingerprint,
} from "../hot-pool.ts";
import type { ProtocolHost } from "../protocol-host.ts";
import type { ResourceRuntime } from "../resources/runtime.ts";
import type { ResourceStatusReads } from "../resources/status-reads.ts";
import {
  HOT_POOL_RECENT_OWNER_WINDOW,
  INSTALL_SESSION_LABEL,
  HOT_POOL_MAX_OWNERS,
  mayRunIn,
} from "../run-eligibility.ts";
import type { ServiceHost } from "../service-host.ts";
import type { PreviewUrls } from "../service-launch.ts";
import { SessionRepository } from "../session-repository.ts";
import { SessionSocketHost } from "../session-socket.ts";
import { mergeSkillLibraries } from "../skills.ts";
import type { WorkspaceCaller } from "../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../workspace-git-hooks.ts";
import type { WorktreeReads } from "../worktree-reads.ts";
import { standbyLaunchIdOf, workspaceIsLive } from "./capture.ts";
import { LaunchRegistry } from "./capture/launch-registry.ts";
import { CaptureLaunchSetup } from "./capture/launch-setup.ts";
import { Checkpoints } from "./executors/checkpoints.ts";
import { ExecutorLayouts } from "./executors/layouts.ts";
import { ExecutorWiring } from "./executors/wiring.ts";
import { SessionLaunches } from "./launches.ts";
import { SessionPrincipals } from "./principals.ts";
import { WorkspaceProvisioning } from "./provisioning.ts";
import { platformShape } from "./provisioning/workspace-create.ts";
import { type BoatAccountStandbys } from "./service.ts";
import type { SessionScopeRegistry } from "./session-scope-registry.ts";
import { Standbys } from "./standbys.ts";

/** Lets go everyone waiting on a hot-pool reconcile pass. */
const settleWaiters = (waiters: ReadonlyArray<Deferred.Deferred<void>>) =>
  Effect.forEach(waiters, (waiter) => Deferred.succeed(waiter, undefined), { discard: true });

/** A Boat account a key change keeps standbys out of, and the standbys seen to end there. */
interface LeavingBoatAccount {
  readonly drained: Set<string>;
}

/**
 * Coalesced per-project scheduling: at most one reconcile runs per project, and a trigger
 * landing mid-run re-runs it once more instead of stacking fibers.
 */
interface HotReconcileState {
  again: boolean;
  /** Settled once a pass that started after they asked has ended. */
  readonly waiting: Array<Deferred.Deferred<void>>;
}

/** What the service yields itself, its sibling services included. */
type HotPoolRequirementsNoDeps =
  | SealantClient
  | DeploymentConfig
  | SessionsRepo
  | HotWorkspacesRepo
  | BoatKeysRepo
  | UserDotfilesRepo
  | DotfilesStore
  | SkillsRepo
  | SessionProcessesRepo
  | ServicesRepo
  | ServiceForwardsRepo
  | SessionSocketHost
  | ProjectsRepo
  | ReferencesRepo
  | OrganizationsRepo
  | AccessPolicyStore
  | ProjectEnvironmentRepo
  | ProjectSecretsRepo
  | ProjectClusterBindingsRepo
  | SessionRepository
  | HarnessLayoutsRepo
  | SessionPrincipals
  | LaunchRegistry
  | CaptureLaunchSetup
  | ExecutorLayouts
  | ExecutorWiring
  | Checkpoints
  | WorkspaceProvisioning
  | Standbys
  | SessionLaunches;
/** The infrastructure the composition root provides. */
type HotPoolRequirements =
  | EventPublisher
  | SealantClient
  | DeploymentConfig
  | SessionsRepo
  | HotWorkspacesRepo
  | BoatKeysRepo
  | UserDotfilesRepo
  | DotfilesStore
  | SkillsRepo
  | SessionProcessesRepo
  | ServicesRepo
  | ServiceForwardsRepo
  | SessionSocketHost
  | ProjectsRepo
  | ReferencesRepo
  | OrganizationsRepo
  | AccessPolicyStore
  | ProjectEnvironmentRepo
  | ProjectSecretsRepo
  | ProjectClusterBindingsRepo
  | SessionRepository
  | HarnessLayoutsRepo
  | SessionScopeRegistry
  | OrganizationSettingsRepo
  | CaptureRuntime
  | NetworkConfig
  | SessionChannelTokensRepo
  | CaptureDrainPolicy
  | UserAgentLoginsRepo
  | AgentMemoryRepo
  | SetupRunsRepo
  | WorktreesRepo
  | ResourceRuntime
  | AgentConversationRepo
  | UserGitAuthorRepo
  | McpServersRepo
  | DopplerRepo
  | SessionRunsRepo
  | SessionPagesRepo
  | ServiceObservationsRepo
  | PreviewsRepo
  | ServiceHost
  | WorktreeChangesRepo
  | WorktreeReads
  | RemovalFencesRepo
  | CheckpointsRepo
  | SessionHistoryRepo
  | SourcePolicy
  | InstanceRolesRepo
  | MendKeys
  | AgentBridge
  | HarnessLayoutConfig
  | PersonLayoutPlatform
  | ResourceStatusReads
  | DotfilesCloner
  | PiProfilesRepo
  | SecretFilesRepo
  | ScreensRepo
  | ImportedConversationsRepo
  | ProjectMountsRepo
  | ProjectLinksRepo
  | SessionRepositoriesRepo
  | FoldersRepo
  | SecretCipher
  | ProjectServiceRecipesRepo
  | WorkspaceCaller
  | WorkspaceHostUserNamespaces
  | ProtocolHost
  | WorkspaceGitHooks
  | AccessPolicies
  | SessionGitOpsRepo
  | PreviewUrls
  | ForwardAdapter;
const build = Effect.gen(function* () {
  // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
  // Epoch milliseconds remain comparable with persisted records and platform timestamps.
  const clock = yield* Clock.Clock;

  const scope = yield* Effect.scope;

  const sealant = yield* SealantClient;

  const deployment = yield* DeploymentConfig;

  const sessions = yield* SessionsRepo;

  const hotWorkspaces = yield* HotWorkspacesRepo;

  const boatKeys = yield* BoatKeysRepo;

  const userDotfilesRepo = yield* UserDotfilesRepo;

  const dotfilesStore = yield* DotfilesStore;

  const skillsRepo = yield* SkillsRepo;

  const processes = yield* SessionProcessesRepo;

  const services = yield* ServicesRepo;

  const serviceForwards = yield* ServiceForwardsRepo;

  const socketHost = yield* SessionSocketHost;

  const projects = yield* ProjectsRepo;

  const references = yield* ReferencesRepo;

  const organizations = yield* OrganizationsRepo;

  const policyStore = yield* AccessPolicyStore;

  const projectEnvironment = yield* ProjectEnvironmentRepo;

  const projectSecrets = yield* ProjectSecretsRepo;

  const projectClusterBindings = yield* ProjectClusterBindingsRepo;

  const sessionRepo = yield* SessionRepository;

  // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
  // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
  // reads one row here and runs as before.
  const harnessLayouts = yield* HarnessLayoutsRepo;
  const { newWorktreeRuntime, capture } = yield* SessionPrincipals;
  const { standbyLogins } = yield* LaunchRegistry;
  const { selectedOnlyOf, ensureCaptureZero } = yield* CaptureLaunchSetup;
  const { layoutSteps } = yield* ExecutorLayouts;
  const { WORKSPACE_TTL_SECONDS, bindExecutorScope } = yield* ExecutorWiring;
  const { tryCheckpoint } = yield* Checkpoints;
  const {
    declaredMountsOf,
    resolveLinkedProjects,
    provisionWorkspace,
    appendWorkspaceNote,
    dotfilesNotPerPerson,
    headHoldsPeople,
    refuseWorkspaceRepositories,
  } = yield* WorkspaceProvisioning;
  const { drainHotWorkspace } = yield* Standbys;
  const { socketApiFor } = yield* SessionLaunches;

  // -----------------------------------------------------------------------------------------
  // Hot sessions — the per-project pool of pre-provisioned session skeletons. A skeleton is a
  // pre-generated session id, its worktree, its socket dir, and a live workspace mounting
  // them; `provision` claims one so the launch skips straight to opening the PTY.
  // -----------------------------------------------------------------------------------------

  /** The create-time-fixed inputs as the project resolves them RIGHT NOW for `ownerUserId`. */
  const hotInputsFor = Effect.fnUntraced(function* (
    project: Project,
    ownerUserId: string | null,
    /**
     * The claiming worktree's pin; omitted for a standby, which runs under the project's own
     * policy, as `provisionWorkspace` creates it.
     */
    accessPolicy?: WorktreeAccessPolicyPin | null,
  ) {
    const workspaceImage = project.workspaceImage;
    const dotfilesEnabled =
      project.applyDotfiles && workspaceImage.mode !== "custom" && ownerUserId !== null;
    const repository =
      dotfilesEnabled && ownerUserId !== null
        ? yield* userDotfilesRepo.repository(ownerUserId)
        : null;
    // The store snapshot is fingerprinted by its head commit (cheap); the cloned repository
    // only by its saved settings (url, ref, subdirectory, manager, bootstrap) — its content is
    // never pinned, so a push between reconciles rides until the next drain. Cold launches
    // always clone fresh.
    const snapshot =
      dotfilesEnabled && ownerUserId !== null
        ? yield* dotfilesStore.current(ownerUserId).pipe(Effect.orElseSucceed(() => null))
        : null;
    const environment = yield* projectEnvironment.snapshot(project.id);
    const secrets = yield* projectSecrets.snapshot(project.id);
    const clusterBindings = yield* projectClusterBindings.snapshot(project.id);
    const selectedReferences = yield* references
      .listForProject(project.id)
      .pipe(Effect.orElseSucceed(() => []));
    const declaredMounts = yield* declaredMountsOf(project);
    const skillLibraries = yield* skillsRepo.forLaunch(ownerUserId, project.id);
    const resolvedSkills = mergeSkillLibraries(skillLibraries, {
      inheritUserSkills: project.inheritUserSkills,
    });
    const runtime = yield* newWorktreeRuntime(project.organizationId);
    // The network policy and Brokered secrets are fixed at create (§8.3): a standby serves
    // only a worktree whose pin, less its revocations, reads the same.
    const hotPolicy = launchAccessPolicyOf(
      accessPolicy === undefined
        ? yield* policyStore.projectPolicy(project.id)
        : pinOrStandard(accessPolicy),
      yield* policyStore.revocationsForProject(project.id),
    );
    const inputs: HotFingerprintInputs = {
      runtime,
      accessPolicyHash: hotPolicy.fingerprintHash,
      brokeredSecrets: hotPolicy.rules.allowBrokeredSecrets
        ? brokeredDigestOf(
            deliverableSecrets(
              secrets.secrets.map((secret) => ({
                id: secret.id,
                brokered:
                  secret.delivery.mode === "brokered"
                    ? {
                        binding: secret.delivery.binding,
                        placeholder: secret.delivery.placeholder,
                      }
                    : null,
              })),
              hotPolicy,
            ).brokered.map((secret) => ({
              id: secret.id,
              bindHosts: secret.brokered?.binding.bindHosts ?? [],
            })),
          )
        : null,
      boatAccountId:
        runtime === "boat"
          ? (yield* boatKeys.launchKey(project.organizationId, ownerUserId)).sealantBoatAccountId
          : null,
      workspaceImage,
      applyDotfiles: project.applyDotfiles,
      inheritUserSkills: project.inheritUserSkills,
      skills: resolvedSkills.map((bundle) => ({
        id: bundle.skill.id,
        name: bundle.skill.name,
        revision: bundle.skill.revision,
      })),
      dotfiles: {
        repository:
          repository === null
            ? null
            : {
                url: repository.url,
                ref: repository.ref,
                subdirectory: repository.subdirectory,
                manager: repository.manager,
                bootstrap: repository.bootstrap,
              },
        snapshotSha: snapshot?.sha ?? null,
      },
      environmentRevision: environment.revision,
      secretRevision: secrets.revision,
      clusterBindingRevision: clusterBindings.revision,
      references: selectedReferences.map((r) => ({ name: r.name, path: r.path })),
      mounts: declaredMounts.map((m) => ({
        name: m.name,
        hostPath: m.hostPath,
        readOnly: m.readOnly,
      })),
      links: (yield* resolveLinkedProjects(project, ownerUserId)).map(({ link, linked }) => ({
        name: link.name,
        rootPath: worktreesRootOf(linked.storePath),
      })),
    };
    return inputs;
  });

  /** Provision one skeleton: worktree → row → socket → workspace → prewarm note → ready. */
  const provisionHotWorkspace = Effect.fn("SessionEngine.provisionHotWorkspace")(function* (
    project: Project,
    ownerUserId: string,
    fingerprint: string,
    standby: StandbyLayout,
  ) {
    // A person standby boots in its owner's per-person posture (docs/adr/0016, per-person
    // standbys): their Linux identity is made before the create, which names it.
    const standbyPerson =
      standby.layout === "shared"
        ? null
        : yield* harnessLayouts.ensureIdentity(ownerUserId).pipe(
            Effect.map(
              (launcher): Extract<LaunchLayout, { readonly layout: "person" }> => ({
                layout: "person",
                source: "flag",
                onMissing: "fallback",
                launcher,
                members: [],
                imageKey: standby.imageKey,
                runtime: standby.runtime,
              }),
            ),
            Effect.catch((error) =>
              Effect.logWarning(
                "session engine: person standby not warmed · no Linux identity for its owner",
              ).pipe(
                Effect.annotateLogs({ projectId: project.id, error: String(error) }),
                Effect.as(null),
              ),
            ),
          );
    if (standby.layout === "person" && standbyPerson === null) return false;
    const sessionId = SessionId.make(crypto.randomUUID());
    // A skeleton is a STANDBY workspace (ADR-0001): it mounts the project's worktrees root
    // and no worktree of its own. The claiming session brings whichever worktree it needs —
    // brand new or an existing one — and the launch binds it. Only the session id is
    // pre-generated: the harness home and socket dir are keyed by it and mounted here.
    // Capture mode: the standby materialises the project base the channel plans for it;
    // the base it was prepared from is fixed on the row, so a claim can tell a worktree it
    // can serve (capture 0 from that base) from one it cannot (`hot-pool.ts`).
    const entry = yield* hotWorkspaces.create({
      id: sessionId,
      projectId: project.id,
      worktreeId: null,
      ownerUserId,
      fingerprint,
      harnessLayout: standby.layout,
      worktree: null,
      branch: null,
      baseSha: null,
    });
    if (capture !== null && sessionRepo.prepareStandby !== undefined) {
      const prepared = yield* sessionRepo
        .prepareStandby(
          project.id,
          standbyWorktreeAlias(sessionId),
          standbyEpochOf(entry.createdAt),
          null,
          undefined,
        )
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("session engine: standby plan not prepared").pipe(
              Effect.annotateLogs({ projectId: project.id, error: String(error) }),
              Effect.as(null),
            ),
          ),
        );
      if (prepared === null) {
        yield* hotWorkspaces.setFailed(sessionId, "the standby's base plan could not be prepared");
        return false;
      }
      yield* hotWorkspaces.setBaseSha(sessionId, prepared.baseSha);
    }
    const socketDir = yield* socketHost
      .start(sessionId, socketApiFor(sessionId))
      .pipe(withSealantRequestPriority("normal"));
    const runtime = yield* newWorktreeRuntime(project.organizationId);
    const provisionAttempt = Effect.gen(function* () {
      const provisioned = yield* provisionWorkspace({
        project,
        runtime,
        sessionId,
        socketDir,
        // The unified image carries EVERY baked agent CLI and the shell shape's credential
        // ladder attaches all connected accounts, so one skeleton serves any harness.
        shape: platformShape("shell"),
        ownerUserId,
        onFailure: (message) => hotWorkspaces.setFailed(sessionId, message),
        // Its own launch (cross-repo decision 5), asked as the create's idempotency key in
        // capture mode; a claim carries it onto the session with the workspace.
        launchId: standbyLaunchIdOf(sessionId),
        ...(capture === null
          ? {}
          : {
              createKey: { key: standbyLaunchIdOf(sessionId), onAsking: Effect.void },
              // Nothing executes in a capture-mode standby before its claim (e2e9 F-B).
              deferPreparation: true,
              ...(standbyPerson === null ? {} : { standbyPerson }),
            }),
      });
      // Capture mode: the note is written at claim, as every launch writes it; an exec here
      // would clear sealantd's unclaimed marker (e2e9 F-B).
      if (capture === null) {
        yield* appendWorkspaceNote(
          provisioned.workspace,
          project,
          null,
          provisioned.referenceMounts,
          provisioned.extraMounts,
        );
      }
      if (standbyPerson !== null) standbyLogins.set(sessionId, provisioned.createdWith);
      yield* hotWorkspaces.setReady(sessionId, {
        sealantWorkspaceId: SealantWorkspaceId.make(provisioned.workspace.id),
        workspaceImage: provisioned.workspaceImage,
        dotfiles: provisioned.dotfiles,
        boatKey: provisioned.boatKey,
        environment: provisioned.environmentManifest,
        referenceMounts: provisioned.referenceMounts,
        extraMounts: provisioned.extraMounts,
        remoteSsh: provisioned.remoteSsh,
      });
      return true;
    });
    return yield* provisionAttempt.pipe(
      Effect.catch((error) =>
        Effect.logWarning("session engine: hot workspace provision failed").pipe(
          Effect.annotateLogs({
            projectId: project.id,
            hotWorkspaceId: entry.id,
            error: String(error),
          }),
          Effect.as(false),
        ),
      ),
    );
  });

  /**
   * The accounts a project's pool warms for (docs/adr/0003): owners of its recent sessions,
   * most recent first, who may still run in it. Nobody else's credentials warm a workspace.
   */
  const hotPoolOwners = Effect.fnUntraced(function* (project: Project) {
    const since = new Date(
      clock.currentTimeMillisUnsafe() - Duration.toMillis(HOT_POOL_RECENT_OWNER_WINDOW),
    );
    const recent = yield* sessions.recentOwnersForProject(project.id, since, INSTALL_SESSION_LABEL);
    const eligible: Array<string> = [];
    for (const owner of recent) {
      if (eligible.length === HOT_POOL_MAX_OWNERS) break;
      if (yield* mayRunIn(organizations, project, owner)) eligible.push(owner);
    }
    return eligible;
  });

  /**
   * What a fresh worktree's launch would be decided on for this owner (docs/adr/0016,
   * decision 1): the project's image, read only when the flag asks.
   */
  const freshLayoutInput = (project: Project, ownerUserId: string, harness: Harness) => {
    const image = Effect.suspend(() => Effect.succeed(project.workspaceImage));
    return {
      ownerUserId,
      image,
      harness,
      launcherHasDotfiles: image.pipe(
        Effect.flatMap((resolved) => dotfilesNotPerPerson(project, resolved, ownerUserId)),
        Effect.map((found) => found.notApplied.length > 0),
      ),
    };
  };

  /**
   * The layout this owner's standbys boot in (docs/adr/0016, per-person standbys): the one
   * their fresh worktrees' launches are predicted to run in. Null when it cannot be told now.
   * Outside capture mode every launch runs as before.
   */
  const standbyLayoutOf = (project: Project, ownerUserId: string) =>
    capture === null
      ? Effect.succeed<StandbyLayout | null>({ layout: "shared" })
      : layoutSteps.freshLaunchLayout(
          freshLayoutInput(project, ownerUserId, platformShape("shell").harness),
        );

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
            : yield* sealant.workspaceStatus(workspaceId).pipe(
                Effect.tap((status) =>
                  workspaceIsLive(status)
                    ? sealant.expireWorkspace(workspaceId, WORKSPACE_TTL_SECONDS).pipe(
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
    boatKeyChanges.withLock(organizationId)(Effect.suspend(() => changeOnce(organizationId, use)));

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
        yield* Effect.forEach(found, (project) => settledHotReconcile(project.id), {
          concurrency: "unbounded",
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
    },
  ) {
    // Capture mode: one executor per worktree (ADR-0002). A worktree another session's
    // executor holds is a join — it runs inside the holder, which the cold path finds at
    // launch — so no standby is spent on it. Mend's own short claims hold nothing.
    if (capture !== null) {
      // A holder whose lease lapsed without a release may still be running: the cold path
      // confirms its end before any new epoch (`leaseHolderWorkspace`).
      const lease = yield* capture.repo.leaseOf(worktree.id);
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
            headHoldsPeople(worktree.id),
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
      const claimed = yield* ensureCaptureZero(project.id, worktree.id).pipe(
        Effect.andThen(
          capture.repo.claim(
            worktree.id,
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
    for (const session of yield* sessions.listUnsettled()) {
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
  return {
    claimHotSession,
    requestHotReconcile,
    rebindExecutorScopes,
    hotPoolSweep,
    changingBoatKey,
  };
});

/** What HotPool offers the rest of the engine. */
export interface HotPoolShape {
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
    },
  ) => Effect.Effect<
    Session | null,
    ProjectNotFoundError | ProjectEnvironmentCorruptRecordError,
    never
  >;
  readonly requestHotReconcile: (projectId: ProjectId) => Effect.Effect<void, never, never>;
  readonly rebindExecutorScopes: () => Effect.Effect<void, never, never>;
  readonly hotPoolSweep: () => Effect.Effect<void, never, never>;
  readonly changingBoatKey: <A, E, R>(
    organizationId: OrganizationId,
    use: (standbys: BoatAccountStandbys) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
}

/**
 * Warm workspaces kept ready per project, their claims, and Boat key changes.
 */
export class HotPool extends Context.Service<HotPool, HotPoolShape>()(
  "@mend/sessions/engine/HotPool",
) {
  static readonly make: Effect.Effect<
    HotPoolShape,
    never,
    HotPoolRequirementsNoDeps | Scope.Scope
  > = build;
  static readonly layerNoDeps: Layer.Layer<HotPool, never, HotPoolRequirementsNoDeps> =
    Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<HotPool, never, HotPoolRequirements> = this.layerNoDeps.pipe(
    Layer.provide(
      Layer.mergeAll(
        SessionPrincipals.layer,
        LaunchRegistry.layer,
        CaptureLaunchSetup.layer,
        ExecutorLayouts.layer,
        ExecutorWiring.layer,
        Checkpoints.layer,
        WorkspaceProvisioning.layer,
        Standbys.layer,
        SessionLaunches.layer,
      ),
    ),
  );
}
