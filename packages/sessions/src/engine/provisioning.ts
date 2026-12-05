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
} from "@mend/domain";
import { isLiveAgentProcess } from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import { SealantClient, PersonLayoutPlatform } from "@mend/sealant";
import type { DeploymentConfig, MendKeys, AgentBridge } from "@mend/store";
import { SourcePolicy, DotfilesStore, SecretCipher } from "@mend/store";
import { Effect, Clock, Layer, Scope } from "effect";
import * as Context from "effect/Context";

import { AccessPolicyStore } from "../access-policy.ts";
import type { CaptureRuntime } from "../capture-runtime.ts";
import { CaptureDrainPolicy } from "../capture-runtime.ts";
import { DotfilesCloner } from "../dotfiles.ts";
import { HarnessLayoutConfig } from "../harness-layout-steps.ts";
import type { ResourceRuntime } from "../resources/runtime.ts";
import { ResourceStatusReads } from "../resources/status-reads.ts";
import { type ScreenUser } from "../screen/script.ts";
import type { ServiceHost } from "../service-host.ts";
import type { SessionRepository } from "../session-repository.ts";
import type { WorktreeReads } from "../worktree-reads.ts";
import { AgentMemoryMarks } from "./capture/agent-memory-marks.ts";
import { CaptureObservations } from "./capture/capture-observations.ts";
import { ExecutorIdentity } from "./capture/executor-identity.ts";
import { CaptureLaunchSetup } from "./capture/launch-setup.ts";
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
import { makePersonDeliveries } from "./provisioning/person-delivery.ts";
import { makePersonDotfiles } from "./provisioning/person-dotfiles.ts";
import { makePersonalMcpDelivery } from "./provisioning/personal-mcp.ts";
import { makeSecretFilesDelivery } from "./provisioning/secret-files-delivery.ts";
import { makeSessionRepositoryLinks } from "./provisioning/session-repositories.ts";
import { makeSkillsDelivery } from "./provisioning/skills-delivery.ts";
import { makeWorkspaceCreates } from "./provisioning/workspace-create.ts";
import { makeWorkspaceFiles } from "./provisioning/workspace-files.ts";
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

/**
 * What goes into a workspace before its agent starts: dotfiles, mounts, linked projects, skills,
 * profiles, memory, secret files and MCP servers, each as its person.
 */
export class WorkspaceProvisioning extends Context.Service<
  WorkspaceProvisioning,
  Effect.Success<typeof build>
>()("@mend/sessions/engine/WorkspaceProvisioning") {
  static readonly make: Effect.Effect<
    Effect.Success<typeof build>,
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
