import type {
  OrganizationSettingsRepo,
  SessionChannelTokensRepo,
  HotWorkspacesRepo,
  UserAgentLoginsRepo,
  SetupRunsRepo,
  ServiceForwardsRepo,
  SessionRunsRepo,
  SessionPagesRepo,
  ServiceObservationsRepo,
  PreviewsRepo,
  WorktreeChangesRepo,
  CheckpointsRepo,
  SessionNotFoundError,
  ImportedConversation,
  McpSignInObserved,
  McpSignInKept,
  ProjectNotFoundError,
} from "@mend/db";
import {
  SessionsRepo,
  UserDotfilesRepo,
  InstanceRolesRepo,
  BoatKeysRepo,
  ReferencesRepo,
  SkillsRepo,
  ProjectEnvironmentRepo,
  ProjectSecretsRepo,
  ProjectClusterBindingsRepo,
  ProjectMountsRepo,
  FoldersRepo,
  ProjectLinksRepo,
  OrganizationsRepo,
  ProjectsRepo,
  WorktreesRepo,
  ProjectServiceRecipesRepo,
  UserGitAuthorRepo,
  RemovalFencesRepo,
  PiProfilesRepo,
  AgentMemoryRepo,
  SessionProcessesRepo,
  SecretFilesRepo,
  DopplerRepo,
  McpServersRepo,
  HarnessLayoutsRepo,
  ImportedConversationsRepo,
  SessionHistoryRepo,
  AgentConversationRepo,
  SessionRepositoriesRepo,
  ScreensRepo,
  ServicesRepo,
} from "@mend/db";
import {
  type SessionId,
  type WorkspaceImage,
  SealantWorkspaceId,
  imageHasScreen,
  type WorktreeId,
  type SessionRuntime,
  type SealantRunId,
  type AgentTurnId,
  type CheckpointId,
  type Sha,
  type SessionProcessId,
  type ContextSnapshotId,
} from "@mend/domain";
import {
  isLiveAgentProcess,
  type SessionRepository as SessionRepositoryRow,
  type Session,
  type Project,
  type WorktreeAccessPolicyPin,
  type SessionPurpose,
  type LinuxIdentity,
  type SessionReferenceMount,
  type SessionExtraMount,
  type SessionDotfiles,
  type SessionProcess,
  type ProjectLink,
  type TurnBoundaryId,
  type NativeSeedId,
  type NativeFileRef,
  type NativeHistorySeed,
  type DisplayNumber,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  SealantClient,
  PersonLayoutPlatform,
  type WorkspaceRef,
  type SealantPlatformError,
  type ProcessUser,
  type PlacedLogins,
  type LoginProvider,
  type DotfilesArchive,
  type DotfilesBootstrap,
  type PlacedLogin,
} from "@mend/sealant";
import type { DeploymentConfig, MendKeys, AgentBridge } from "@mend/store";
import { SourcePolicy, DotfilesStore, SecretCipher } from "@mend/store";
import { type WorkspaceCredentialsOptions } from "@sealant/sdk";
import { Effect, Clock, Layer, Scope, type Brand } from "effect";
import * as Context from "effect/Context";

import { AccessPolicyStore } from "../access-policy.ts";
import { type AgentMemoryDeliveryError } from "../agent-memory.ts";
import type { CaptureRuntime } from "../capture-runtime.ts";
import { CaptureDrainPolicy } from "../capture-runtime.ts";
import { type ConversationHarness, type ConversationReport } from "../conversation-home.ts";
import {
  DotfilesCloner,
  type DotfilesResolveError,
  type ResolvedDotfilesArchive,
} from "../dotfiles.ts";
import {
  HarnessLayoutConfig,
  type LaunchLayout,
  type PersonHome,
} from "../harness-layout-steps.ts";
import { type HarnessStateIOError, type HarnessStateCommandError } from "../harness-state.ts";
import { type McpPerson, type PersonalMcp } from "../mend-mcp/personal.ts";
import { type ConvertedNativeSession } from "../native-convert.ts";
import { type PickupPurpose } from "../pickup-tickets.ts";
import { type MendTomlFile, type RecipeFileError } from "../recipes.ts";
import type { ResourceRuntime } from "../resources/runtime.ts";
import { ResourceStatusReads } from "../resources/status-reads.ts";
import { type ScreenUser } from "../screen/script.ts";
import type { ServiceHost } from "../service-host.ts";
import { type AddableProject } from "../session-repositories.ts";
import type { SessionRepository, SessionRepositoryError } from "../session-repository.ts";
import { type WorkspaceFileError } from "../workspace-file-error.ts";
import { type WorkspaceFile, type ContainedPlacement } from "../workspace-files.ts";
import type { WorktreeReads } from "../worktree-reads.ts";
import { AgentMemoryMarks } from "./capture/agent-memory-marks.ts";
import { CaptureObservations } from "./capture/capture-observations.ts";
import { ExecutorIdentity } from "./capture/executor-identity.ts";
import { CaptureLaunchSetup } from "./capture/launch-setup.ts";
import {
  type SessionNotLiveError,
  type SessionLaunchSetupError,
  type RepositoryAddError,
} from "./errors.ts";
import { type PersonExec } from "./executors.ts";
import { AgentMemoryReads } from "./executors/agent-memory-reads.ts";
import { CapturedHomes } from "./executors/captured-homes.ts";
import { ExecutorLayouts } from "./executors/layouts.ts";
import { ExecutorPickups } from "./executors/pickups.ts";
import { PreReleaseMigration } from "./executors/pre-release-migration.ts";
import { ExecutorWiring } from "./executors/wiring.ts";
import { WorktreeCreation } from "./executors/worktree-creation.ts";
import { SessionPrincipals } from "./principals.ts";
import { makeAgentMemoryDelivery } from "./provisioning/agent-memory-delivery.ts";
import { makeConversationCarries } from "./provisioning/conversation-carry.ts";
import { makeConversationStarts } from "./provisioning/conversation-start.ts";
import { makeExecutorPrep } from "./provisioning/executor-prep.ts";
import { makePersonDeliveries, type PersonDelivered } from "./provisioning/person-delivery.ts";
import { makePersonDotfiles } from "./provisioning/person-dotfiles.ts";
import { type PersonDelivery } from "./provisioning/person-in-executor.ts";
import { makePersonalMcpDelivery } from "./provisioning/personal-mcp.ts";
import { makeSecretFilesDelivery } from "./provisioning/secret-files-delivery.ts";
import { makeSessionRepositoryLinks } from "./provisioning/session-repositories.ts";
import { makeSkillsDelivery } from "./provisioning/skills-delivery.ts";
import { makeWorkspaceCreates, type platformShape } from "./provisioning/workspace-create.ts";
import { makeWorkspaceFiles } from "./provisioning/workspace-files.ts";
import {
  type SessionBusyError,
  type EngineRefusal,
  type LaunchStepFailedError,
  type LaunchRefusedError,
} from "./refusals.ts";
import type { SessionScopeRegistry } from "./session-scope-registry.ts";
import { SessionWords } from "./session-words.ts";

/** What the service yields itself, its sibling services included. */
type WorkspaceProvisioningRequirementsNoDeps =
  | SealantClient
  | ResourceStatusReads
  | AgentConversationRepo
  | CaptureDrainPolicy
  | SessionsRepo
  | BoatKeysRepo
  | UserDotfilesRepo
  | UserGitAuthorRepo
  | DotfilesStore
  | DotfilesCloner
  | SkillsRepo
  | PiProfilesRepo
  | AgentMemoryRepo
  | SecretFilesRepo
  | McpServersRepo
  | DopplerRepo
  | SessionProcessesRepo
  | ScreensRepo
  | ServicesRepo
  | ProjectsRepo
  | WorktreesRepo
  | RemovalFencesRepo
  | SessionHistoryRepo
  | ImportedConversationsRepo
  | ReferencesRepo
  | ProjectMountsRepo
  | ProjectLinksRepo
  | SessionRepositoriesRepo
  | OrganizationsRepo
  | FoldersRepo
  | SourcePolicy
  | InstanceRolesRepo
  | AccessPolicyStore
  | ProjectEnvironmentRepo
  | ProjectSecretsRepo
  | ProjectClusterBindingsRepo
  | SecretCipher
  | ProjectServiceRecipesRepo
  | HarnessLayoutsRepo
  | HarnessLayoutConfig
  | PersonLayoutPlatform
  | SessionPrincipals
  | SessionWords
  | ExecutorIdentity
  | CaptureLaunchSetup
  | AgentMemoryMarks
  | CaptureObservations
  | ExecutorPickups
  | ExecutorLayouts
  | ExecutorWiring
  | WorktreeCreation
  | PreReleaseMigration
  | CapturedHomes
  | AgentMemoryReads;

/** The infrastructure the composition root provides. */
type WorkspaceProvisioningRequirements =
  | SealantClient
  | ResourceStatusReads
  | AgentConversationRepo
  | CaptureDrainPolicy
  | SessionsRepo
  | BoatKeysRepo
  | UserDotfilesRepo
  | UserGitAuthorRepo
  | DotfilesStore
  | DotfilesCloner
  | SkillsRepo
  | PiProfilesRepo
  | AgentMemoryRepo
  | SecretFilesRepo
  | McpServersRepo
  | DopplerRepo
  | SessionProcessesRepo
  | ScreensRepo
  | ServicesRepo
  | ProjectsRepo
  | WorktreesRepo
  | RemovalFencesRepo
  | SessionHistoryRepo
  | ImportedConversationsRepo
  | ReferencesRepo
  | ProjectMountsRepo
  | ProjectLinksRepo
  | SessionRepositoriesRepo
  | OrganizationsRepo
  | FoldersRepo
  | SourcePolicy
  | InstanceRolesRepo
  | AccessPolicyStore
  | ProjectEnvironmentRepo
  | ProjectSecretsRepo
  | ProjectClusterBindingsRepo
  | SecretCipher
  | ProjectServiceRecipesRepo
  | HarnessLayoutsRepo
  | HarnessLayoutConfig
  | PersonLayoutPlatform
  | SessionScopeRegistry
  | DeploymentConfig
  | OrganizationSettingsRepo
  | CaptureRuntime
  | NetworkConfig
  | ResourceRuntime
  | SessionChannelTokensRepo
  | HotWorkspacesRepo
  | UserAgentLoginsRepo
  | SetupRunsRepo
  | ServiceForwardsRepo
  | SessionRepository
  | SessionRunsRepo
  | SessionPagesRepo
  | ServiceObservationsRepo
  | PreviewsRepo
  | ServiceHost
  | WorktreeChangesRepo
  | WorktreeReads
  | CheckpointsRepo
  | MendKeys
  | AgentBridge;

const build = Effect.gen(function* () {
  // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
  // Epoch milliseconds remain comparable with persisted records and platform timestamps.
  const clock = yield* Clock.Clock;

  const sessions = yield* SessionsRepo;

  const processes = yield* SessionProcessesRepo;

  const screens = yield* ScreensRepo;

  /**
   * The session's display in this workspace for a process it opens there as its person (ADR
   * 0020, "One display per session"): reserved at its first launch when the workspace's image
   * has a screen, kept for the session's life; null without a screen, without a person (the
   * screen runs only as one), or with every display taken.
   */
  const displayOfLaunch = (
    sessionId: SessionId,
    workspaceId: SealantWorkspaceId,
    image: WorkspaceImage | null,
    user: ScreenUser | null,
  ) =>
    user !== null && imageHasScreen(image)
      ? screens.reserve({ sessionId, workspaceId }).pipe(
          Effect.map((screen) => ({ display: screen.display, user })),
          Effect.catchTag("ScreenDisplaysFullError", () =>
            Effect.logWarning("session engine: no display left for the session's screen").pipe(
              Effect.annotateLogs({ sessionId, workspaceId }),
              Effect.as(null),
            ),
          ),
        )
      : Effect.succeed(null);

  /**
   * Whether the session still runs: unsettled, with a live agent. Read under the screen's own
   * lock, so a screen Mend starts by itself never lands after the session stopped.
   */
  const screenWanted = (sessionId: SessionId) =>
    Effect.gen(function* () {
      const session = yield* sessions
        .byId(sessionId)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      if (session === null || session.settledAt !== null) return false;
      return (yield* processes.listForSession(sessionId)).some(isLiveAgentProcess);
    });

  // A cold launch crosses several SDK boundaries. Keep their elapsed time visible in the
  // ordinary logs, without argv, paths, credentials, output or error contents.
  const timeLaunchStep =
    (sessionId: SessionId, phase: string) =>
    <A, E, R>(operation: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.suspend(() => {
        const started = clock.currentTimeNanosUnsafe();
        return operation.pipe(
          Effect.onExit((exit) =>
            Effect.logInfo("session engine: launch timing").pipe(
              Effect.annotateLogs({
                sessionId,
                phase,
                outcome: exit._tag,
                elapsedMs: Number(clock.currentTimeNanosUnsafe() - started) / 1_000_000,
              }),
            ),
          ),
        );
      });

  const { prepareExecutor } = yield* makeExecutorPrep;

  const {
    dotfilesNotPerPerson,
    resolveDotfiles,
    personDeliveryLock,
    awaitBootstrap,
    watchBootstrap,
    personBootstraps,
    applyPersonDotfiles,
  } = yield* makePersonDotfiles;

  const {
    refuseWorkspaceRepositories,
    provisionWorkspace,
    bindLinkedProjects,
    declaredMountsOf,
    resolveLinkedProjects,
  } = yield* makeWorkspaceCreates({ dotfilesNotPerPerson, prepareExecutor, resolveDotfiles });

  const {
    workspaceForSupportingProcess,
    readWorkspaceMendToml,
    applyGitAuthor,
    applyDefaultShellProfile,
    placeConvertedFiles,
    relocateHarnessHome,
    appendWorkspaceNote,
    writeWorkspaceFiles,
  } = yield* makeWorkspaceFiles;

  const { personalMcpFor, keepMcpSignIn, withPersonalPiMcp } = yield* makePersonalMcpDelivery({
    writeWorkspaceFiles,
  });

  const { deliverSkillsToWorkspace, deliverPiProfile } = yield* makeSkillsDelivery({
    withPersonalPiMcp,
    writeWorkspaceFiles,
  });

  const { handOverAgentMemory, deliverAgentMemory } = yield* makeAgentMemoryDelivery({
    writeWorkspaceFiles,
  });

  const { evictReservedSecretFiles, deliverSecretFiles } = yield* makeSecretFilesDelivery;

  const { carryCodexConversations, withholdCodexThreads, copyPreReleaseConversation } =
    yield* makeConversationCarries({ writeWorkspaceFiles });

  const { peopleLiveIn, scrubOpencodeAs, startAsPerson, headHoldsPeople, deliverToPerson } =
    yield* makePersonDeliveries({
      applyDefaultShellProfile,
      applyPersonDotfiles,
      carryCodexConversations,
      copyPreReleaseConversation,
      deliverAgentMemory,
      deliverPiProfile,
      deliverSecretFiles,
      deliverSkillsToWorkspace,
      personBootstraps,
      personDeliveryLock,
    });

  const {
    takeConversation,
    withClaudeSettings,
    conversationOf,
    undeliveredImportOf,
    startInConversation,
    prepareNativeFork,
    prepareImportedConversation,
    claudePlanFileFor,
    unusedHistoryReplacement,
    boundNativePaths,
    deliverNativeBootstrap,
  } = yield* makeConversationStarts({ writeWorkspaceFiles });

  const {
    relinkRepositories,
    listRepositories,
    addableProjects,
    addRepository,
    sessionRepositoryOrigins,
  } = yield* makeSessionRepositoryLinks({ workspaceForSupportingProcess });

  return {
    peopleLiveIn,
    takeConversation,
    workspaceForSupportingProcess,
    readWorkspaceMendToml,
    scrubOpencodeAs,
    startAsPerson,
    screenWanted,
    headHoldsPeople,
    dotfilesNotPerPerson,
    refuseWorkspaceRepositories,
    timeLaunchStep,
    provisionWorkspace,
    resolveDotfiles,
    prepareExecutor,
    bindLinkedProjects,
    applyGitAuthor,
    applyDefaultShellProfile,
    placeConvertedFiles,
    deliverToPerson,
    personDeliveryLock,
    evictReservedSecretFiles,
    relocateHarnessHome,
    deliverSkillsToWorkspace,
    handOverAgentMemory,
    deliverAgentMemory,
    carryCodexConversations,
    withholdCodexThreads,
    deliverPiProfile,
    deliverSecretFiles,
    relinkRepositories,
    withClaudeSettings,
    personalMcpFor,
    awaitBootstrap,
    conversationOf,
    undeliveredImportOf,
    startInConversation,
    prepareNativeFork,
    prepareImportedConversation,
    appendWorkspaceNote,
    displayOfLaunch,
    claudePlanFileFor,
    watchBootstrap,
    keepMcpSignIn,
    listRepositories,
    addableProjects,
    addRepository,
    sessionRepositoryOrigins,
    declaredMountsOf,
    resolveLinkedProjects,
    writeWorkspaceFiles,
    unusedHistoryReplacement,
    boundNativePaths,
    deliverNativeBootstrap,
    personBootstraps,
  };
});

/** What WorkspaceProvisioning offers the rest of the engine. */
export interface WorkspaceProvisioningShape {
  readonly peopleLiveIn: (workspaceId: SealantWorkspaceId) => Effect.Effect<ReadonlySet<string>>;
  readonly takeConversation: (
    sessionId: SessionId,
    launchId: string,
    replacedProcess: string | null,
  ) => Effect.Effect<number, SessionBusyError, never>;
  readonly workspaceForSupportingProcess: (
    session: Session,
  ) => Effect.Effect<WorkspaceRef, SealantPlatformError | SessionNotLiveError, never>;
  readonly readWorkspaceMendToml: (
    workspace: WorkspaceRef,
  ) => Effect.Effect<MendTomlFile, SealantPlatformError | RecipeFileError, never>;
  readonly scrubOpencodeAs: (
    sessionId: SessionId,
    workspace: WorkspaceRef,
    as: PersonExec,
    when: "before" | "after" | "prepare",
  ) => Effect.Effect<
    | { outcome: "skipped"; reason: null }
    | { outcome: "failed"; reason: string }
    | { outcome: "scrubbed"; reason: null },
    never,
    never
  >;
  readonly startAsPerson: (
    session: Session,
    workspace: WorkspaceRef,
    person: Effect.Effect<string | null>,
    harness: string,
    options?: {
      readonly agent: boolean;
      readonly resumeId?: string | null;
      readonly conversation?: boolean;
    },
  ) => Effect.Effect<
    {
      readonly user: ProcessUser;
      readonly env: Readonly<Record<string, string>>;
      readonly loginsLeftOut: ReadonlyArray<string>;
      readonly logins: PlacedLogins;
      readonly delivered: PersonDelivered | null;
    } | null,
    SealantPlatformError | EngineRefusal
  >;
  readonly screenWanted: (sessionId: SessionId) => Effect.Effect<boolean, never, never>;
  readonly headHoldsPeople: (worktreeId: WorktreeId) => Effect.Effect<boolean>;
  readonly dotfilesNotPerPerson: (
    project: Project,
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
        },
    accountId: string | null,
    reason?: string | undefined,
  ) => Effect.Effect<
    {
      repository: {
        readonly url: string;
        readonly ref: string | null;
        readonly subdirectory: string | null;
        readonly manager: "auto" | "chezmoi" | "stow" | "copy";
        readonly bootstrap: boolean;
      } | null;
      snapshot: null;
      snapshotSha: null;
      archives: never[];
      notApplied: { readonly source: "repository" | "snapshot"; readonly reason: string }[];
    },
    never,
    never
  >;
  readonly refuseWorkspaceRepositories: (
    project: Project,
    ownerUserId: string | null,
  ) => Effect.Effect<void, DotfilesResolveError, never>;
  readonly timeLaunchStep: (
    sessionId: SessionId,
    phase: string,
  ) => <A, E, R>(operation: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly provisionWorkspace: (input: {
    readonly project: Project;
    readonly runtime: SessionRuntime | null;
    readonly accessPolicy?: WorktreeAccessPolicyPin | null;
    readonly purpose?: SessionPurpose | null;
    readonly sessionId: SessionId;
    readonly socketDir: string;
    readonly shape: ReturnType<typeof platformShape>;
    readonly ownerUserId: string | null;
    readonly onFailure: (message: string, failure?: unknown) => Effect.Effect<void>;
    readonly onCreated?: (workspace: WorkspaceRef) => Effect.Effect<void>;
    readonly abandon?: (workspace: WorkspaceRef, message: string) => Effect.Effect<void>;
    readonly deferPreparation?: boolean;
    readonly warmHarness?: string;
    readonly restoredFrom?: number | null;
    readonly createKey?: { readonly key: string; readonly onAsking: Effect.Effect<void> };
    readonly launchId: string;
    readonly watchCreate?: (workspaceId: string) => Effect.Effect<void>;
    readonly layout?: { readonly launch: LaunchLayout; readonly worktreeId: WorktreeId };
    readonly standbyPerson?: Extract<LaunchLayout, { readonly layout: "person" }>;
    readonly resources?: "none";
  }) => Effect.Effect<
    {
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
      setupSkippedFrom: number | null;
      executorLayout: "shared" | "person";
      layoutFallback: string | null;
      remoteSsh: "not-taken" | "unbound" | "owner";
      createdWith: undefined;
      opencodeRestored: readonly LinuxIdentity[];
      environmentManifest: {
        environmentRevision: number;
        environmentVariableNames: string[];
        secretRevision: number;
        secretNames: string[];
        clusterBindingRevision: number;
        clusterBindingNames: string[];
        clusterServiceAccount: string | null;
      };
      dotfiles: {
        repository: { url: string; ref: string | null } | null;
        snapshotSha: string | null;
        notApplied: readonly {
          readonly source: "repository" | "snapshot";
          readonly reason: string;
        }[];
      };
      personDotfiles: ResolvedDotfilesArchive[];
      referenceMounts: SessionReferenceMount[];
      extraMounts: SessionExtraMount[];
    },
    | DotfilesResolveError
    | SealantPlatformError
    | LaunchStepFailedError
    | LaunchRefusedError
    | SessionLaunchSetupError,
    never
  >;
  readonly resolveDotfiles: (
    sessionId: SessionId,
    project: Project,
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
        },
    ownerUserId: string | null,
  ) => Effect.Effect<
    {
      repository: {
        readonly url: string;
        readonly ref: string | null;
        readonly subdirectory: string | null;
        readonly manager: "auto" | "chezmoi" | "stow" | "copy";
        readonly bootstrap: boolean;
      } | null;
      snapshot: { readonly sha: string; readonly data: string } | null;
      snapshotSha: string | null;
      archives: ResolvedDotfilesArchive[];
      notApplied: { readonly source: "repository" | "snapshot"; readonly reason: string }[];
    },
    never,
    never
  >;
  readonly prepareExecutor: (input: {
    readonly sessionId: SessionId;
    readonly purpose?: SessionPurpose | null;
    readonly workspace: WorkspaceRef;
    readonly workspaceImage: WorkspaceImage;
    readonly captured: boolean;
    readonly restoredFrom: number | null;
    readonly onFailure: (message: string, failure?: unknown) => Effect.Effect<void>;
    readonly abandon?: (workspace: WorkspaceRef, message: string) => Effect.Effect<void>;
    readonly warmHarness?: string;
    readonly layout?: {
      readonly launch: LaunchLayout;
      readonly launchId: string;
      readonly worktreeId: WorktreeId;
      readonly fallback: {
        readonly credentials: WorkspaceCredentialsOptions | undefined;
        readonly asked?: WorkspaceCredentialsOptions | undefined;
        readonly deferred?: ReadonlyArray<LoginProvider>;
        readonly harness: string | null;
        readonly dotfiles: ReadonlyArray<{
          readonly data: string;
          readonly manager: string;
          readonly bootstrap: boolean;
        }>;
      };
    };
  }) => Effect.Effect<
    {
      setupSkippedFrom: number | null;
      layout: "shared" | "person";
      fallback: string | null;
      opencode: readonly LinuxIdentity[];
      dotfilesNotApplied: string | null;
    },
    SealantPlatformError | LaunchStepFailedError | LaunchRefusedError | SessionLaunchSetupError,
    never
  >;
  readonly bindLinkedProjects: (
    workspace: WorkspaceRef,
    project: Project,
    ownerUserId: string | null,
  ) => Effect.Effect<void, never, never>;
  readonly applyGitAuthor: (
    sessionId: SessionId,
    workspace: WorkspaceRef,
    ownerUserId: string,
  ) => Effect.Effect<void, never, never>;
  readonly applyDefaultShellProfile: (
    sessionId: SessionId,
    workspace: WorkspaceRef,
    project: Project,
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
        },
    as?: PersonExec | undefined,
    options?: { readonly mark: boolean } | undefined,
  ) => Effect.Effect<boolean, never, never>;
  readonly placeConvertedFiles: (
    session: Session,
    workspace: WorkspaceRef,
    worktree: string,
    files: ConvertedNativeSession["files"],
    dirName: string,
  ) => Effect.Effect<void, HarnessStateIOError | HarnessStateCommandError | SealantPlatformError>;
  readonly deliverToPerson: (input: {
    readonly session: Session;
    readonly workspace: WorkspaceRef;
    readonly home: PersonHome;
    readonly agent: boolean;
    readonly harness: string;
    readonly dotfiles?: {
      readonly archives: ReadonlyArray<DotfilesArchive>;
      readonly record: SessionDotfiles;
    };
    readonly resumeId?: string | null;
    readonly conversation?: boolean;
  }) => Effect.Effect<
    { carried: readonly string[]; bootstrap: DotfilesBootstrap | null },
    LaunchStepFailedError | LaunchRefusedError,
    never
  >;
  readonly personDeliveryLock: (
    workspaceId: string,
    accountId: string,
  ) => { withPermit: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> };
  readonly evictReservedSecretFiles: (
    session: Session,
    workspace: WorkspaceRef,
  ) => Effect.Effect<undefined, LaunchStepFailedError, never>;
  readonly relocateHarnessHome: (
    session: Session,
    workspace: WorkspaceRef,
  ) => Effect.Effect<undefined, SealantPlatformError | LaunchStepFailedError, never>;
  readonly deliverSkillsToWorkspace: (
    session: Session,
    project: Project,
    workspace: WorkspaceRef,
    as?: PersonDelivery | undefined,
  ) => Effect.Effect<undefined, SealantPlatformError | WorkspaceFileError, never>;
  readonly handOverAgentMemory: (
    session: Session,
    workspace: WorkspaceRef,
  ) => Effect.Effect<void, SealantPlatformError | LaunchStepFailedError, never>;
  readonly deliverAgentMemory: (
    session: Session,
    project: Project,
    workspace: WorkspaceRef,
    as?: PersonDelivery | undefined,
  ) => Effect.Effect<
    void,
    SealantPlatformError | WorkspaceFileError | AgentMemoryDeliveryError,
    never
  >;
  readonly carryCodexConversations: (
    session: Session,
    project: Project,
    workspace: WorkspaceRef,
    as?: PersonExec | undefined,
  ) => Effect.Effect<string[], SealantPlatformError | WorkspaceFileError, never>;
  readonly withholdCodexThreads: (
    session: Session,
    workspace: WorkspaceRef,
    argv: readonly string[],
    carried: readonly string[],
  ) => Effect.Effect<boolean, never, never>;
  readonly deliverPiProfile: (
    session: Session,
    project: Project,
    workspace: WorkspaceRef,
    mcpOf: string | null,
    as?: PersonExec | undefined,
  ) => Effect.Effect<undefined, LaunchStepFailedError, never>;
  readonly deliverSecretFiles: (
    session: Session,
    workspace: WorkspaceRef,
    as?: PersonDelivery | undefined,
  ) => Effect.Effect<void, SealantPlatformError | SessionNotFoundError | WorkspaceFileError, never>;
  readonly relinkRepositories: (
    session: Session,
    workspace: WorkspaceRef,
  ) => Effect.Effect<readonly SessionRepositoryRow[], SealantPlatformError, never>;
  readonly withClaudeSettings: (
    session: Session,
    argv: ReadonlyArray<string>,
    runsAs: string | null,
    terminal: boolean,
    login: PlacedLogin | undefined,
  ) => Effect.Effect<ReadonlyArray<string>>;
  readonly personalMcpFor: (input: {
    readonly session: Session;
    readonly workspace: WorkspaceRef;
    readonly harness: string;
    readonly person: McpPerson;
    readonly as: { readonly accountId: string; readonly user: ProcessUser } | null;
  }) => Effect.Effect<{ readonly mcp: PersonalMcp; readonly words: string | null }>;
  readonly awaitBootstrap: (
    bootstrap: DotfilesBootstrap | null,
    waits: Effect.Effect<boolean, never, never>,
  ) => Effect.Effect<
    { words: null; watch: null } | { words: string; watch: DotfilesBootstrap },
    never,
    never
  >;
  readonly conversationOf: (
    session: Session,
    launchId: string | null,
    terminal?: boolean,
  ) => Effect.Effect<
    | { harness: ConversationHarness; owner: string; move: boolean; revisionKey: string }
    | { harness: ConversationHarness; owner: string; move: boolean; revisionKey?: never }
    | null,
    never,
    never
  >;
  readonly undeliveredImportOf: (
    session: Session,
  ) => Effect.Effect<ImportedConversation | null, never, never>;
  readonly startInConversation: (input: {
    readonly session: Session;
    readonly workspace: WorkspaceRef;
    readonly launchId: string;
    readonly conversation: {
      readonly harness: ConversationHarness;
      readonly owner: string;
      readonly move: boolean;
      readonly revisionKey?: string;
    };
    readonly sender: string;
    readonly personEnv: Readonly<Record<string, string>>;
    readonly providerSessionId: string | null;
    readonly model: string | null;
    readonly stop: Effect.Effect<void, SealantPlatformError | EngineRefusal> | null;
    readonly replacing?: string | null;
    readonly beforeStop?: Effect.Effect<boolean>;
  }) => Effect.Effect<
    {
      runsAs: string;
      env: Readonly<Record<string, string>>;
      resumePath: string | null;
      moved: boolean;
      staged: ConversationReport;
      fence: number | null;
      login: PlacedLogin | undefined;
    },
    SealantPlatformError | EngineRefusal,
    never
  >;
  readonly prepareNativeFork: (
    session: Session,
    workspace: WorkspaceRef,
    protocol: boolean,
    conversationOwner: string | null,
    resumePath: string | null,
  ) => Effect.Effect<
    | {
        kind: "seed";
        purpose: "fork" | "rollback";
        cutoff:
          | {
              readonly provider: "codex";
              readonly threadId: string;
              readonly throughTurnId: string;
              readonly historyMode: "legacy" | "paginated";
            }
          | {
              readonly provider: "claude";
              readonly sessionId: string;
              readonly throughMessageId: string;
            };
        sourcePath: string;
        childSessionId: string;
      }
    | { kind: "emptyOrigin"; purpose: "rollback"; childSessionId: string }
    | undefined,
    SealantPlatformError | LaunchStepFailedError | LaunchRefusedError,
    never
  >;
  readonly prepareImportedConversation: (
    session: Session,
    workspace: WorkspaceRef,
    protocol: boolean,
    conversationOwner: string | null,
  ) => Effect.Effect<
    { providerSessionId: string; resumePath: string | null } | undefined,
    LaunchRefusedError,
    never
  >;
  readonly appendWorkspaceNote: (
    workspace: WorkspaceRef,
    project: Project,
    worktree: string | null,
    referenceMounts: readonly SessionReferenceMount[],
    extraMounts: readonly SessionExtraMount[],
    repositories?: readonly SessionRepositoryRow[] | undefined,
    resourceWorktreeId?: WorktreeId | null | undefined,
    person?:
      | {
          readonly sessionId: SessionId;
          readonly user: ProcessUser;
          readonly env: Readonly<Record<string, string>>;
        }
      | null
      | undefined,
    proofScreen?: boolean,
    purpose?: "setup" | null | undefined,
  ) => Effect.Effect<void, never, never>;
  readonly displayOfLaunch: (
    sessionId: SessionId,
    workspaceId: SealantWorkspaceId,
    image: WorkspaceImage | null,
    user: ScreenUser | null,
  ) => Effect.Effect<{ display: DisplayNumber; user: ScreenUser } | null, never, never>;
  readonly claudePlanFileFor: (
    process: SessionProcess,
  ) => Effect.Effect<
    ((filePath: string, blockedPath: string) => Effect.Effect<boolean>) | undefined,
    never,
    never
  >;
  readonly watchBootstrap: (
    sessionId: SessionId,
    waited: { readonly words: string | null; readonly watch: DotfilesBootstrap | null },
  ) => Effect.Effect<void>;
  readonly keepMcpSignIn: (
    accountId: string,
    observed: McpSignInObserved,
  ) => Effect.Effect<McpSignInKept, never, never>;
  readonly listRepositories: (
    sessionId: SessionId,
  ) => Effect.Effect<readonly SessionRepositoryRow[], SessionNotFoundError, never>;
  readonly addableProjects: (
    sessionId: SessionId,
  ) => Effect.Effect<AddableProject[], SessionNotFoundError | ProjectNotFoundError, never>;
  readonly addRepository: (
    sessionId: SessionId,
    input: {
      readonly project: string;
      readonly name: string | null;
      readonly worktree: string | null;
    },
  ) => Effect.Effect<
    SessionRepositoryRow,
    SessionNotFoundError | RepositoryAddError | SessionRepositoryError,
    never
  >;
  readonly sessionRepositoryOrigins: (
    sessionId: SessionId,
  ) => Effect.Effect<string[], never, never>;
  readonly declaredMountsOf: (
    project: Project,
  ) => Effect.Effect<{ name: string; hostPath: string; readOnly: boolean }[], never, never>;
  readonly resolveLinkedProjects: (
    project: Project,
    ownerUserId: string | null,
  ) => Effect.Effect<{ readonly link: ProjectLink; readonly linked: Project }[], never, never>;
  readonly writeWorkspaceFiles: (
    session: Session,
    workspace: WorkspaceRef,
    files: readonly (WorkspaceFile & {
      readonly replaceWithin?: string;
      readonly secret?: boolean;
      readonly absent?: boolean;
      readonly within?: ContainedPlacement;
    })[],
    purpose?: PickupPurpose | undefined,
    as?: PersonExec | undefined,
  ) => Effect.Effect<undefined, WorkspaceFileError, never>;
  readonly unusedHistoryReplacement: (
    session: Session,
  ) => Effect.Effect<
    {
      binding: {
        readonly provider: "claude" | "codex";
        readonly providerSessionId: string;
        readonly ownerId: string;
        readonly key: string;
        readonly location: "holderHome" | "revisionHome";
        readonly verifiedDigest: string;
      };
      boundary: {
        readonly id: TurnBoundaryId;
        readonly sessionId: SessionId;
        readonly revision: number;
        readonly record: { readonly runId: SealantRunId; readonly seq: bigint };
        readonly anchor:
          | { readonly kind: "turn"; readonly turnId: AgentTurnId }
          | { readonly kind: "threadStart" }
          | { readonly kind: "forkBase"; readonly sourceBoundaryId: TurnBoundaryId };
        readonly observedAt: Date;
        readonly checkpointId: CheckpointId;
        readonly selection: {
          readonly model: string | null;
          readonly effort: "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | null;
          readonly harness: "claude" | "codex" | "antigravity";
          readonly interactionMode: "default" | "plan";
          readonly permissionMode?: "bypass" | "ask";
          readonly speed?: "standard" | "fast";
        };
        readonly nativeSeedId: NativeSeedId | null;
        readonly reviewBase: { readonly sha: Sha; readonly ref: string };
        readonly repositorySeed: {
          readonly packs: readonly string[];
          readonly objectFormat: "sha256" | "sha1";
          readonly worktreeTree: Sha;
          readonly indexTree: Sha;
        } | null;
        readonly checkpointSha: Sha;
        readonly gitHead: Sha;
        readonly nativeObservedAt: Date;
        readonly originProof?: {
          readonly processId: SessionProcessId;
          readonly beforeFirstDispatch: true;
          readonly contextSnapshotId: ContextSnapshotId | null;
        };
      };
    } | null,
    LaunchRefusedError,
    never
  >;
  readonly boundNativePaths: (
    workspace: WorkspaceRef,
    root: string,
    provider: ConversationHarness,
    providerSessionId: string,
    allowUnwritten?: boolean,
  ) => Effect.Effect<
    {
      readonly nativePaths: ReadonlyArray<string>;
      readonly nativeRefs: ReadonlyArray<NativeFileRef>;
    },
    LaunchRefusedError,
    never
  >;
  readonly deliverNativeBootstrap: (
    seed: {
      readonly manifest: NativeHistorySeed;
      readonly files: ReadonlyArray<{ readonly relativePath: string; readonly content: string }>;
    },
    session: Session,
    workspace: WorkspaceRef,
    root: string,
    nativeHome: string,
    childSessionId: string,
    purpose: "fork" | "rollback",
    as?: PersonExec | undefined,
  ) => Effect.Effect<
    {
      kind: "seed";
      purpose: "fork" | "rollback";
      cutoff:
        | {
            readonly provider: "codex";
            readonly threadId: string;
            readonly throughTurnId: string;
            readonly historyMode: "legacy" | "paginated";
          }
        | {
            readonly provider: "claude";
            readonly sessionId: string;
            readonly throughMessageId: string;
          };
      sourcePath: string;
      childSessionId: string;
    },
    SealantPlatformError | LaunchRefusedError,
    never
  >;
  readonly personBootstraps: Map<string, DotfilesBootstrap>;
}

/**
 * What goes into a workspace before its agent starts: dotfiles, mounts, linked projects, skills,
 * profiles, memory, secret files and MCP servers, each as its person.
 */
export class WorkspaceProvisioning extends Context.Service<
  WorkspaceProvisioning,
  WorkspaceProvisioningShape
>()("@mend/sessions/engine/WorkspaceProvisioning") {
  static readonly make: Effect.Effect<
    WorkspaceProvisioningShape,
    never,
    WorkspaceProvisioningRequirementsNoDeps | Scope.Scope
  > = build;
  static readonly layerNoDeps: Layer.Layer<
    WorkspaceProvisioning,
    never,
    WorkspaceProvisioningRequirementsNoDeps
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    WorkspaceProvisioning,
    never,
    WorkspaceProvisioningRequirements
  > = this.layerNoDeps.pipe(
    Layer.provide(
      Layer.mergeAll(
        SessionPrincipals.layer,
        SessionWords.layer,
        ExecutorIdentity.layer,
        CaptureLaunchSetup.layer,
        AgentMemoryMarks.layer,
        CaptureObservations.layer,
        ExecutorPickups.layer,
        ExecutorLayouts.layer,
        ExecutorWiring.layer,
        WorktreeCreation.layer,
        PreReleaseMigration.layer,
        CapturedHomes.layer,
        AgentMemoryReads.layer,
      ),
    ),
  );
}
