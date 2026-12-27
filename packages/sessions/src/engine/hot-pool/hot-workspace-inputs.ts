import {
  type ProjectNotFoundError,
  type ProjectEnvironmentCorruptRecordError,
  UserDotfilesRepo,
  ProjectEnvironmentRepo,
  ProjectSecretsRepo,
  ProjectClusterBindingsRepo,
  ReferencesRepo,
  SkillsRepo,
  BoatKeysRepo,
  LinuxIdentitiesRepo,
  HotWorkspacesRepo,
  type SessionsRepo,
  ProjectRepositories,
  type ProjectsRepo,
  type OrganizationsRepo,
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
  type EventPublisher,
  type SecretFilesRepo,
  type ImportedConversationsRepo,
  type SessionRepositoriesRepo,
  type SessionGitOpsRepo,
  type PiProfilesRepo,
  type ScreensRepo,
  type ProjectMountsRepo,
  type ProjectLinksRepo,
  type FoldersRepo,
  type ProjectServiceRecipesRepo,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type PreviewControlsRepo,
  type HarnessLayoutsRepo,
  type ExecutorRetirementsRepo,
  type SharedConversationsRepo,
  type AgentMemoryHomesRepo,
  type SessionRollbacksRepo,
  type CaptureRetentionRepo,
  type SessionLaunchRecordsRepo,
  type SessionListsRepo,
  type SessionCaptureDrainsRepo,
  type SessionLifecycleRepo,
  type SessionExecutorsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionCaptureObservationsRepo,
  type SessionRecoveryReadsRepo,
  type SessionControlEventsRepo,
} from "@mend/db";
import { SessionId, SealantWorkspaceId, type AccessPolicyId } from "@mend/domain";
import { type Project, type WorktreeAccessPolicyPin } from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  withSealantRequestPriority,
  type PersonLayoutPlatform,
  type SealantPlatformServices,
} from "@mend/sealant";
import {
  worktreesRootOf,
  DotfilesStore,
  type DeploymentConfig,
  type SourcePolicy,
  type MendKeys,
  type AgentBridge,
  type SecretCipher,
} from "@mend/store";
import { type Harness } from "@sealant/sdk";
import { Effect, Context, Layer } from "effect";

import {
  launchAccessPolicyOf,
  pinOrStandard,
  deliverableSecrets,
  AccessPolicyStore,
  type AccessPolicies,
} from "../../access-policy.ts";
import { type CaptureRuntime, type CaptureDrainPolicy } from "../../capture-runtime.ts";
import { type DotfilesCloner } from "../../dotfiles.ts";
import { type ForwardAdapter } from "../../forward.ts";
import {
  type StandbyLayout,
  type LaunchLayout,
  type HarnessLayoutConfig,
} from "../../harness-layout-steps.ts";
import { type WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import {
  type HotFingerprintInputs,
  brokeredDigestOf,
  standbyCheckoutAlias,
  standbyWorktreeAlias,
  standbyEpochOf,
} from "../../hot-pool.ts";
import { type ProtocolHost } from "../../protocol-host.ts";
import type { ProtocolTurns } from "../../protocol-host/turns.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import { type ServiceHost } from "../../service-host.ts";
import { type PreviewUrls } from "../../service-launch.ts";
import { SessionRepository } from "../../session-repository.ts";
import { SessionSocketHost } from "../../session-socket.ts";
import { mergeSkillLibraries } from "../../skills.ts";
import { type WorkspaceCaller } from "../../workspace-caller.ts";
import { type WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import { type WorktreeReads } from "../../worktree-reads.ts";
import { standbyLaunchIdOf } from "../capture.ts";
import { LaunchRegistry } from "../capture/launch-registry.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { SocketApis } from "../launches/socket-api.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { SessionPrincipals } from "../principals.ts";
import { LinkedProjects } from "../provisioning/linked-projects.ts";
import { PersonDotfiles } from "../provisioning/person-dotfiles.ts";
import { WorkspaceCreates } from "../provisioning/workspace-create.ts";
import { WorkspaceFiles } from "../provisioning/workspace-files.ts";
import { platformShape } from "../provisioning/workspace-inputs.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";

/** What a standby workspace is made from (a project's inputs and the layout a fresh launch would get), and the standby itself provisioned. */
export interface HotWorkspaceInputsShape {
  /**
   * The layout this owner's standbys boot in (docs/adr/0016, per-person standbys): the one
   * their fresh worktrees' launches are predicted to run in. Null when it cannot be told now.
   * Outside capture mode every launch runs as before.
   */
  readonly standbyLayoutOf: (
    project: Project,
    ownerUserId: string,
  ) => Effect.Effect<StandbyLayout | null>;
  /** The create-time-fixed inputs as the project resolves them RIGHT NOW for `ownerUserId`. */
  readonly hotInputsFor: (
    project: Project,
    ownerUserId: string | null,
    accessPolicy?: {
      readonly rules: {
        readonly mode: "standard" | "restricted";
        readonly allowHosts: readonly {
          readonly host: string;
          readonly methods?: readonly string[] | undefined;
          readonly pathPrefixes?: readonly string[] | undefined;
          readonly ports?: readonly number[] | undefined;
          readonly inspectTls?: boolean | undefined;
        }[];
        readonly gitTransport: "disabled" | "read-only" | "read-write";
        readonly allowExecutorTools: boolean;
        readonly allowBrokeredSecrets: boolean;
        readonly requireVmIsolation: boolean;
        readonly allowedPrivateEgress: readonly string[];
      };
      readonly source: {
        readonly policyId: AccessPolicyId;
        readonly name: string;
        readonly revision: number;
      };
      readonly policyHash: string;
      readonly pinnedAt: Date;
    } | null,
  ) => Effect.Effect<
    HotFingerprintInputs,
    ProjectNotFoundError | ProjectEnvironmentCorruptRecordError
  >;
  /** Provision one skeleton: worktree → row → socket → workspace → prewarm note → ready. */
  readonly provisionHotWorkspace: (
    project: Project,
    ownerUserId: string,
    fingerprint: string,
    standby: StandbyLayout,
  ) => Effect.Effect<boolean>;
  /**
   * What a fresh worktree's launch would be decided on for this owner (docs/adr/0016,
   * decision 1): the project's image, read only when the flag asks.
   */
  readonly freshLayoutInput: (
    project: Project,
    ownerUserId: string,
    harness: Harness,
  ) => {
    ownerUserId: string;
    image: Effect.Effect<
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
        }
    >;
    harness: Harness;
    launcherHasDotfiles: Effect.Effect<boolean>;
  };
}

/** What a standby workspace is made from (a project's inputs and the layout a fresh launch would get), and the standby itself provisioned. */
export class HotWorkspaceInputs extends Context.Service<
  HotWorkspaceInputs,
  HotWorkspaceInputsShape
>()("@mend/sessions/engine/hot-pool/HotWorkspaceInputs") {
  static readonly make: Effect.Effect<
    HotWorkspaceInputsShape,
    never,
    | ProjectRepositories
    | HotWorkspacesRepo
    | BoatKeysRepo
    | UserDotfilesRepo
    | DotfilesStore
    | SkillsRepo
    | SessionSocketHost
    | ReferencesRepo
    | AccessPolicyStore
    | ProjectEnvironmentRepo
    | ProjectSecretsRepo
    | ProjectClusterBindingsRepo
    | SessionRepository
    | SessionPrincipals
    | LaunchRegistry
    | ExecutorLayouts
    | LinkedProjects
    | WorkspaceCreates
    | WorkspaceFiles
    | PersonDotfiles
    | SocketApis
    | LinuxIdentitiesRepo
  > = Effect.gen(function* () {
    const hotWorkspaces = yield* HotWorkspacesRepo;
    const projectRepositories = yield* ProjectRepositories;
    const boatKeys = yield* BoatKeysRepo;
    const userDotfilesRepo = yield* UserDotfilesRepo;
    const dotfilesStore = yield* DotfilesStore;
    const skillsRepo = yield* SkillsRepo;
    const socketHost = yield* SessionSocketHost;
    const references = yield* ReferencesRepo;
    const policyStore = yield* AccessPolicyStore;
    const projectEnvironment = yield* ProjectEnvironmentRepo;
    const projectSecrets = yield* ProjectSecretsRepo;
    const projectClusterBindings = yield* ProjectClusterBindingsRepo;
    const sessionRepo = yield* SessionRepository;

    // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
    // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
    // reads one row here and runs as before.
    const harnessLayouts = yield* LinuxIdentitiesRepo;
    const { newWorktreeRuntime, capture } = yield* SessionPrincipals;
    const { standbyLogins } = yield* LaunchRegistry;
    const { layoutSteps } = yield* ExecutorLayouts;
    const { declaredMountsOf, resolveLinkedProjects } = yield* LinkedProjects;
    const { provisionWorkspace } = yield* WorkspaceCreates;
    const { appendWorkspaceNote } = yield* WorkspaceFiles;
    const { dotfilesNotPerPerson } = yield* PersonDotfiles;
    const { socketApiFor } = yield* SocketApis;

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
      const repositories = capture === null ? [] : yield* projectRepositories.listOf(project.id);
      const inputs: HotFingerprintInputs = {
        ...(repositories.length < 2
          ? {}
          : { repositories: repositories.map(({ id, name }) => ({ id, name })) }),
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
        links: (yield* resolveLinkedProjects(project, ownerUserId)).map(({ link, ...linked }) => ({
          name: link.name,
          rootPath: worktreesRootOf(linked.repository.storePath),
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
        const { prepareStandby, prepareStandbyRoot } = sessionRepo;
        const epoch = standbyEpochOf(entry.createdAt);
        const repositories = yield* projectRepositories.listOf(project.id);
        const several = repositories.length > 1 && prepareStandbyRoot !== undefined;
        // As its channel plans it (`CaptureApis`): each repository under a placeholder of its own.
        const plans = Effect.forEach(
          repositories,
          (repository) =>
            prepareStandby(
              repository,
              several
                ? standbyCheckoutAlias(sessionId, repository.id)
                : standbyWorktreeAlias(sessionId),
              epoch,
              null,
              undefined,
            ),
          { concurrency: "unbounded" },
        );
        const prepared = yield* (
          several
            ? prepareStandbyRoot(standbyWorktreeAlias(sessionId), epoch).pipe(Effect.andThen(plans))
            : plans
        ).pipe(
          Effect.catch((error) =>
            Effect.logWarning("session engine: standby plan not prepared").pipe(
              Effect.annotateLogs({ projectId: project.id, error: String(error) }),
              Effect.as(null),
            ),
          ),
        );
        const [first] = prepared ?? [];
        if (first === undefined) {
          yield* hotWorkspaces.setFailed(
            sessionId,
            "the standby's base plan could not be prepared",
          );
          return false;
        }
        yield* hotWorkspaces.setBaseSha(sessionId, first.baseSha);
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

    return HotWorkspaceInputs.of({
      standbyLayoutOf,
      hotInputsFor,
      provisionHotWorkspace,
      freshLayoutInput,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    HotWorkspaceInputs,
    never,
    | ProjectRepositories
    | HotWorkspacesRepo
    | BoatKeysRepo
    | UserDotfilesRepo
    | DotfilesStore
    | SkillsRepo
    | SessionSocketHost
    | ReferencesRepo
    | AccessPolicyStore
    | ProjectEnvironmentRepo
    | ProjectSecretsRepo
    | ProjectClusterBindingsRepo
    | SessionRepository
    | SessionPrincipals
    | LaunchRegistry
    | ExecutorLayouts
    | LinkedProjects
    | WorkspaceCreates
    | WorkspaceFiles
    | PersonDotfiles
    | SocketApis
    | LinuxIdentitiesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    HotWorkspaceInputs,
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
    | SessionLaunchRecordsRepo
    | SessionListsRepo
    | SessionCaptureDrainsRepo
    | SessionLifecycleRepo
    | SessionExecutorsRepo
    | SessionExecutorEvidenceRepo
    | SessionCaptureObservationsRepo
    | SessionsRepo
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
          LinkedProjects.layer,
          Layer.mergeAll(LinkedProjects.layer, WorkspaceCreates.layer),
          WorkspaceFiles.layer,
          PersonDotfiles.layer,
          SessionPrincipals.layer,
          SocketApis.layer,
          LaunchRegistry.layer,
          ExecutorLayouts.layer,
        ),
      ),
    ),
  );
}
