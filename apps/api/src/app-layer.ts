import { createServer } from "node:http";
import { extname } from "node:path";

import { NodeHttpServer, NodeCrypto } from "@effect/platform-node";
import type { PgClient } from "@effect/sql-pg";
import {
  sessionCookiePolicy,
  Auth,
  AuthLive,
  ExecutorIdentity,
  ExecutorIdentityLive,
  type ExecutorIdentityFailure,
} from "@mend/auth";
import {
  MemberRevocationsRepoLive,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationSteersRepo,
  type ConversationTurnsRepo,
  type ConversationItemsRepo,
  type ConversationRequestsRepo,
  type ConversationTerminalTurnsRepo,
  type ConversationProtocolStateRepo,
  AgentConversationReposLayer,
  SessionHistoryReposLayer,
  ImportedConversationsRepoLive,
  McpAppsRepoLive,
  BriefCommentsRepoLive,
  BriefsRepoLive,
  type CaptureChainsRepo,
  type CaptureSealsRepo,
  type CaptureSummariesRepo,
  type CaptureUploadAuthorityRepo,
  type CaptureRetentionRepo,
  CaptureStoreReposLayer,
  type StoreRefsRepo,
  StoreRefsRepoLive,
  type MendDB,
  ChangePassesRepo,
  ChangePassesRepoLive,
  type ProjectsRepo,
  ProjectReposLayer,
  SessionsRepo,
  SessionReposLayer,
  SealantIdentityStoreLive,
  SettingsRepo,
  ChangesRepoLive,
  type CheckpointsRepo,
  ChangeLandingsRepoLive,
  ChangeToursRepoLive,
  CheckpointsRepoLive,
  FollowUpsRepoLive,
  HotWorkspacesRepoLive,
  BoatKeysRepoLive,
  InferenceCallsRepoLive,
  IssuesRepoLive,
  MendDBLive,
  MigratorLive,
  PgLive,
  EngineLease,
  type EngineLeaseHeldError,
  EngineLeaseLost,
  ProjectClusterBindingsRepoLive,
  ProjectLocalWorktreesRepoLive,
  ProjectEnvironmentRepoLive,
  ProjectMountsRepoLive,
  ProjectLinksRepoLive,
  ProjectSecretsRepoLive,
  ProjectServiceRecipesRepoLive,
  ResourceArchivesRepoLive,
  ResourcesRepoLive,
  ResourceLoadsRepoLive,
  SessionRepositoriesRepoLive,
  AccessPoliciesRepoLive,
  AuditEventsRepoLive,
  SessionControlEventsRepoLive,
  SessionSharedControlRepoLive,
  FoldersRepoLive,
  OrganizationReposLayer,
  OrganizationSettingsRepoLive,
  InstanceRolesRepoLive,
  NotificationSettingsRepoLive,
  SessionInboxMarksRepoLive,
  QueuedSessionsRepoLive,
  SessionStartsRepoLive,
  UserAgentLoginsRepoLive,
  MessageSettingsRepoLive,
  SettleSettingsRepoLive,
  PersonSettingsRepoLive,
  SessionDefaultsRepoLive,
  PiProfilesRepoLive,
  AgentMemoryReposLayer,
  SecretFilesRepoLive,
  SavedLayoutsRepoLive,
  McpServersRepoLive,
  DopplerRepoLive,
  GithubLoginsRepoLive,
  ExecutorReposLayer,
  ExecutorInstancesRepoLive,
  SshKeyRevocationsRepoLive,
  HarnessModelsRepoLive,
  PushDevicesRepoLive,
  DevicesRepoLive,
  AccessKeysRepoLive,
  ReferencesRepoLive,
  ReviewCommentsRepoLive,
  ReviewSlicesRepoLive,
  RunsRepoLive,
  ServiceForwardsRepoLive,
  ServiceObservationsRepoLive,
  SetupRunsRepoLive,
  ServicesRepoLive,
  PreviewReposLayer,
  ScreensRepoLive,
  PreviewGrantsRepoLive,
  PreviewPreparationsRepoLive,
  SkillsRepoLive,
  SlackDefaultsRepoLive,
  SlackEventClaimsRepoLive,
  SlackInstallsRepoLive,
  SlackLinksRepoLive,
  SlackThreadsRepoLive,
  SlackProofDeliveriesRepoLive,
  WorktreeChangesRepoLive,
  WorktreesRepoLive,
  RemovalFencesRepoLive,
  SessionGitOpsRepoLive,
  type SessionProcessesRepo,
  SessionProcessReposLayer,
  SessionRunsRepoLive,
  SessionChannelTokensRepoLive,
  type SessionPagesRepo,
  SessionPagesRepoLive,
  ProofArtifactsRepoLive,
  PullRequestProofUploadsRepoLive,
  PullRequestProofUploadsRepo,
  ProofArtifactsRepo,
  type ScreensRepo,
  type WorktreeChangesRepo,
  BuiltInSettings,
  SettingsRepoLive,
  UserDotfilesRepoLive,
  UserGitAccessRepoLive,
  UserGitAuthorRepoLive,
  HarnessLayoutReposLayer,
  UserEventsLive,
  EventPublisherLive,
  type UsersRepo,
  UsersRepoLive,
  UpgradeTicketsRepoLive,
  EventBusLive,
  type SessionNotFoundError,
} from "@mend/db";
import { builtInSettingsFor, type ChangeId, type SessionId } from "@mend/domain";
import {
  ComposeTourJob,
  CompileBriefJob,
  NameSessionJob,
  ReadChangeJob,
  RouteCommentJob,
  SuggestChangeJob,
  SummarizeFailureJob,
  BriefCompiler,
  ChangeReader,
  ChangeSuggester,
  ChangeSuggesterLive,
  type InferenceError,
  CommentRouter,
  FailureSummarizer,
  liveToolsLayer,
  RequestIntentReaderLive,
  sealantProviderLayer,
  SessionNamer,
  SessionNamerLive,
  ThreadProjectReaderLive,
  TourComposer,
} from "@mend/inference";
import {
  CaptureRetentionLive,
  CaptureRetentionScheduleLive,
  DependencyInstallerLive,
  DependencyInstallWorkerLive,
  ExpoPushSenderLive,
  InstallRunnerEngineLive,
  Dispatcher,
  JobRunner,
  ProofArtifactsWithSlackDeliveryLive,
  SlackProofWorkerLive,
  ProtocolIdleStopLive,
  ProtocolIdleStopScheduleLive,
  TerminalIdleStopLive,
  TerminalIdleStopScheduleLive,
  ReviewPrepLive,
  runStarterLayer,
  SessionNotifierLive,
  SlackReportsLive,
  startRunToolLayer,
  SummaryObserverLive,
  SummaryObserveWorkerLive,
  type PushSendError,
} from "@mend/jobs";
import {
  LandingDescriptions,
  LandingDescriptionsLive,
  type LandingGit,
  LandingGitCapturedLive,
  LandingGitColocatedLive,
  LandingLive,
  LandingPullRequestsLive,
  type PullRequests,
  PullRequestsLive,
  PullRequestWorkspaces,
  PullRequestWorkspacesLive,
} from "@mend/landing";
import {
  previewFrameAncestors,
  trustedProxyCidrs,
  NetworkConfig,
  NetworkConfigLive,
} from "@mend/network";
import { serveObserved } from "@mend/network/http-observation";
import {
  asSealantUser,
  PersonLayoutPlatformLive,
  ResourceScopesLive,
  CallerServicesLive,
  type SealantClients,
  SealantEnv,
  SealantLiveFromEnv,
  WorkspaceRuntimesReportLive,
} from "@mend/sealant";
import {
  ProofCapturesLive,
  CaptureChannelLive,
  CaptureGitVerifierLive,
  CaptureRemotesLive,
  CaptureSourcesLive,
  CaptureDrainPolicyLive,
  CaptureRuntimeLive,
  CaptureUploadPolicyLive,
  CaptureRuntimeOff,
  CaptureSeals,
  CaptureSealsNone,
  CaptureSealsStoreLive,
  DotfilesClonerLive,
  FollowUpDeliveryLive,
  ForwardAdapterLive,
  HarnessLayoutConfigLive,
  FollowUpLauncherLive,
  OrganizationExecutorLive,
  OrganizationExecutorServicesLive,
  ExecutorCallRelay,
  ExecutorCallRelayLive,
  MendRunExecutorLive,
  ExecutorTransportLive,
  type MendMcp,
  MendMcpLive,
  MendMcpWithoutScreensLive,
  ResourceImageResolverLive,
  ResourceDatabasesLive,
  ResourceDefinitionsLive,
  ResourcesChannelLive,
  ResourcesLive,
  ResourceTableWritesLive,
  ResourceTableReadsLive,
  ResourceStatusReadsLive,
  ResourceLoadsLive,
  ResourceLoadsChannelLive,
  ResourceLoads,
  ResourceRemovalLive,
  ResourceRuntimeLive,
  WorktreeServiceRestartsLive,
  ProtocolHost,
  ProtocolTurns,
  type AccessPolicies,
  AccessPoliciesFromDatabase,
  LaunchExecutorSocketsFromEnv,
  AccessPolicyEnforcementLive,
  McpAppRequestsLive,
  ScreenHostLive,
  type Screens,
  ScreensLive,
  ScreenRecorder,
  ScreenWorkerModule,
  ScreenWorkersLive,
  ServiceHostLive,
  PageCheckWorker,
  SessionPagesLive,
  SessionEngineLayer as SessionEngineBaseLive,
  SessionScopeRegistry,
  ProjectLocalWorktreesLive,
  SessionChannelNetworkHostLive,
  SessionChannelRegistryLive,
  SessionSocketHostLive,
  SessionRepositoryCapturedLive,
  SessionRepositoryLocalLive,
  SealantPlatformByWorkspaceCreator,
  WorkspaceCallerLive,
  WorkspaceGitHooksLive,
  type WorktreeReads,
  WorktreeReadsCapturedLive,
  WorktreeReadsColocatedLive,
  type SessionEngineServices,
} from "@mend/sessions";
import { SlackApiLive } from "@mend/slack/client";
import { SlackSocketLive } from "@mend/slack/socket";
import {
  type AgentBridge,
  AgentBridgeLive,
  type BlobStore,
  BlobStoreConfigLive,
  BlobStoreLive,
  DeploymentConfig,
  type DotfilesStore,
  DotfilesStoreLive,
  FolderStore,
  FolderStoreLive,
  type MendKeys,
  type RawBlobCache,
  RawBlobCacheLive,
  RawBlobCacheOff,
  MendKeysConfigLive,
  MendKeysLive,
  type SecretCipher,
  SecretCipherLive,
  type GitOpsRunner,
  GitOpsRunnerLive,
  StoreConfig,
  COLOCATED_STORE_DEPRECATION,
  DeploymentConfigLive,
  sessionRuntimeOfferOf,
  SourcePolicyLive,
  StoreRemotes,
  StoreServicesLayer,
  type StoreServices,
} from "@mend/store";
import { logFailureByName } from "@mend/telemetry";
import { Cause, Config, Effect, Layer, Option, Schema } from "effect";
import { HttpServerResponse, FetchHttpClient, HttpRouter, type HttpServerError } from "effect/http";
import type { Migrator, SqlClient, SqlError } from "effect/sql";

import { ProjectAccessLive } from "./access.ts";
import { AdoptionsLive } from "./adoptions.ts";
import { AutomaticLandingLive } from "./automatic-landing.ts";
import { Budgets, BudgetsLive } from "./budgets.ts";
import { ConnectionRegistryLive } from "./connections.ts";
import { ConversationImportLive } from "./conversation-import.ts";
import { ErrorDetail, ErrorDetailLive } from "./error-boundary.ts";
import { ExposureConfigLive, type ExposureRefused } from "./exposure.ts";
import { GithubIdentityLive } from "./github-identity.ts";
import { HandoffStartLive } from "./handoff-start.ts";
import { apiMiddleware } from "./http-middleware.ts";
import { TourRequestsLive } from "./landing-tours.ts";
import { MachineBoatReportLive } from "./machine-boat.ts";
import { MemberRemovalLive } from "./member-removal.ts";
import { OwnerLandingLive } from "./owner-landing.ts";
import { PageViewTokensLive } from "./page-view-tokens.ts";
import {
  PreviewSetupConfig,
  PreviewSetupConfigLive,
  type PreviewConfigRefused,
} from "./preview-config.ts";
import type { PreviewListenFailed } from "./preview-gateway.ts";
import { PreviewIdentityLive } from "./preview-identity.ts";
import { PreviewPreparationLive } from "./preview-preparation.ts";
import { SlackPreviewReadsLive } from "./preview-reads.ts";
import { servePreviews } from "./preview-serving.ts";
import { PreviewUrlsLive } from "./preview-urls.ts";
import { ProjectCreationLive, UnsettledRepositorySweepLive } from "./project-creation.ts";
import { ProjectPreviewsLive } from "./project-previews.ts";
import { ProjectPullRequestsLive } from "./project-pull-requests.ts";
import { PullRequestAdoptionLive } from "./pull-request-adoption.ts";
import { QueuedSessionsLive } from "./queued-sessions.ts";
import { RegistrationPolicyLive } from "./registration-policy.ts";
import { RemoteCredentialCheckLive } from "./remote-credential-check.ts";
import { RemovalLive, RemovedProjectsLive } from "./removal.ts";
import { boundedWebRequest } from "./request-budgets.ts";
import { type ReviewPassJob, runReviewPass } from "./review-pass-worker.ts";
import { MendApiLive } from "./routes/api-live.ts";
import { ConversationStreamRoutes } from "./routes/conversation-stream.ts";
import { EventsRoutes } from "./routes/events.ts";
import { GhLive } from "./routes/github.ts";
import { WorkspaceHostUserNamespacesLive } from "./routes/machine.ts";
import { PreviewAuthRoutes } from "./routes/preview-auth.ts";
import { ProcessLogStreamRoutes } from "./routes/process-log-stream.ts";
import { TerminalProjectsLive, UrlBearersLive } from "./routes/upgrade-tickets.ts";
import { WebSocketRoutes } from "./routes/websocket.ts";
import { ScreenRecorderLive } from "./screen-recorder.ts";
import { ScreenRtcLive } from "./screen-rtc.ts";
import { ScreenVideoSourceLive } from "./screen-video-source.ts";
import { ScreenWatchLive } from "./screen-watch.ts";
import { DopplerApiLive } from "./services/doppler.ts";
import { GithubApiLive } from "./services/github-api.ts";
import { HostEnvironmentLive } from "./services/host-environment.ts";
import { serverImageArchitecture } from "./services/workspace-environment.ts";
import { nameSession } from "./session-naming.ts";
import { SessionStartLive } from "./session-start.ts";
import { SessionStartsLive } from "./session-starts.ts";
import { SessionSteeringLive } from "./session-steering.ts";
import { SlackReportEventsLive } from "./slack-report-events.ts";
import { SlackRunnerLive } from "./slack-runner.ts";
import { SlackLinkedMentionWorkerLive, SlackSocketsLive } from "./slack-worker.ts";
import { SshKeyRevocationScheduleLive, SshKeyRevokerLive } from "./ssh-key-revocation.ts";
import { TenancyConfigLive, type TenancyRefused } from "./tenancy.ts";
import { WorkspaceLandingLive } from "./workspace-landing.ts";

/**
 * The machine passes over a change run side by side: a tour composing for minutes must not hold
 * every other change's tour, read and suggestions behind it (pg-boss runs one job per queue and
 * process unless asked).
 */
const REVIEW_PASS_WORK = { localConcurrency: 3 } as const;

/**
 * The composition root (docs/archive/ARCHITECTURE.md §2): every service is wired here and
 * nowhere else. This process is the Mend API server — the typed contract, auth, the WebSocket
 * data planes, the session engine, and the workers. The web app is a separate, stateless process
 * (`apps/web`) that proxies `/api/*` here. MEND_MODE (`all` default · `api` · `worker`) picks
 * which halves run. `main.ts` launches `MainLayer`; the build test builds it over a throwaway
 * database.
 */

// ─── Data: Postgres, migrated before anything reads it ─────────────────────
// A Boat server's instance settings start on an environment Boat runs, and only an x86_64 one
// starts with the agent's screen on (`builtInSettingsFor`).
const BuiltInSettingsLive: Layer.Layer<never, Config.ConfigError> = Layer.effect(
  BuiltInSettings,
  Effect.gen(function* () {
    const deployment = yield* DeploymentConfig;
    return builtInSettingsFor(
      sessionRuntimeOfferOf(deployment)?.default ?? null,
      serverImageArchitecture,
    );
  }),
).pipe(Layer.provide(DeploymentConfigLive));

/** Every repository, over the database below them (`DatabaseLayer`). */
const RepositoriesLayer = Layer.mergeAll(
  McpAppsRepoLive,
  AgentConversationReposLayer,
  SessionHistoryReposLayer,
  ImportedConversationsRepoLive,
  UserDotfilesRepoLive,
  UserGitAccessRepoLive,
  UserGitAuthorRepoLive,
  HarnessLayoutReposLayer,
  UsersRepoLive,
  UserEventsLive,
  EventPublisherLive,
  HotWorkspacesRepoLive,
  BoatKeysRepoLive,
  SessionGitOpsRepoLive,
  SessionProcessReposLayer,
  ServicesRepoLive,
  PreviewReposLayer.pipe(Layer.provide(NodeCrypto.layer)),
  PreviewGrantsRepoLive,
  ScreensRepoLive,
  PreviewPreparationsRepoLive,
  ServiceForwardsRepoLive,
  ServiceObservationsRepoLive,
  SetupRunsRepoLive,
  SessionRunsRepoLive,
  CheckpointsRepoLive,
  AccessPoliciesRepoLive,
  AuditEventsRepoLive,
  SessionControlEventsRepoLive,
  SessionSharedControlRepoLive,
  FoldersRepoLive,
  OrganizationReposLayer,
  // A new organization's row copies the server's image, the built-in one until an operator saves.
  OrganizationSettingsRepoLive.pipe(Layer.provide(BuiltInSettingsLive)),
  InstanceRolesRepoLive,
  ProjectReposLayer,
  ProjectClusterBindingsRepoLive,
  ProjectEnvironmentRepoLive,
  ProjectMountsRepoLive,
  ProjectLinksRepoLive,
  ProjectSecretsRepoLive,
  ProjectServiceRecipesRepoLive,
  ResourceArchivesRepoLive,
  ResourcesRepoLive,
  ResourceLoadsRepoLive,
  SessionRepositoriesRepoLive,
  SettingsRepoLive.pipe(Layer.provide(BuiltInSettingsLive)),
  SkillsRepoLive,
  SlackInstallsRepoLive,
  SlackLinksRepoLive,
  SlackDefaultsRepoLive,
  SlackThreadsRepoLive,
  SlackProofDeliveriesRepoLive,
  SlackEventClaimsRepoLive,
  InferenceCallsRepoLive,
  FollowUpsRepoLive,
  ReviewCommentsRepoLive,
  ReviewSlicesRepoLive,
  WorktreeChangesRepoLive,
  WorktreesRepoLive,
  ProjectLocalWorktreesRepoLive,
  RemovalFencesRepoLive,
  NotificationSettingsRepoLive,
  SessionInboxMarksRepoLive,
  QueuedSessionsRepoLive,
  SessionStartsRepoLive,
  UserAgentLoginsRepoLive,
  MessageSettingsRepoLive,
  SettleSettingsRepoLive,
  PersonSettingsRepoLive,
  SessionDefaultsRepoLive,
  PiProfilesRepoLive,
  AgentMemoryReposLayer,
  SecretFilesRepoLive,
  SavedLayoutsRepoLive,
  McpServersRepoLive,
  DopplerRepoLive,
  GithubLoginsRepoLive,
  ExecutorReposLayer,
  ExecutorInstancesRepoLive,
  SshKeyRevocationsRepoLive,
  HarnessModelsRepoLive,
  PushDevicesRepoLive,
  DevicesRepoLive,
  AccessKeysRepoLive,
  ChangeToursRepoLive,
  ChangeLandingsRepoLive,
  ChangePassesRepoLive,
  ReferencesRepoLive,
  IssuesRepoLive,
  ChangesRepoLive,
  RunsRepoLive,
  BriefsRepoLive,
  BriefCommentsRepoLive,
  SessionReposLayer,
  SessionChannelTokensRepoLive,
  SessionPagesRepoLive,
  ProofArtifactsRepoLive,
  PullRequestProofUploadsRepoLive,
  UpgradeTicketsRepoLive,
);

/**
 * Postgres: Mend's pool and the Drizzle client over it, migrated before either is handed out.
 * The bottom tier of every mode's graph: the repositories and every adapter that queries the
 * database itself (the capture store's pointers, the engine lease, the job queue, the events bus)
 * name it in their own types, and nothing else above can reach it.
 */
const DatabaseLayer: Layer.Layer<
  MendDB | PgClient.PgClient | SqlClient.SqlClient,
  Config.ConfigError | SqlError.SqlError | Migrator.MigrationError
> = Layer.mergeAll(PgLive, MendDBLive.pipe(Layer.provide(PgLive))).pipe(
  // Migration 0230 copies the server's built-in image, which depends on its runtime.
  Layer.provide(MigratorLive.pipe(Layer.provide(BuiltInSettingsLive), Layer.provide(PgLive))),
);

// ─── The central store (host-side git) + the session engine over it ────────
// One instance each: the API handlers and the worker share them (memoized —
// same layer reference, provided once at the root).
const StoreLive = StoreServicesLayer.pipe(Layer.provide(StoreConfig.layer));
// The per-user dotfiles store shares the same root (bare git repos under _dotfiles/).
const DotfilesStoreLayer: Layer.Layer<DotfilesStore, Config.ConfigError> = DotfilesStoreLive.pipe(
  Layer.provide(StoreConfig.layer),
);
// Organization folders share it too (_organizations/<id>/folders/).
const FolderStoreLayer: Layer.Layer<FolderStore, Config.ConfigError> = FolderStoreLive.pipe(
  Layer.provide(StoreConfig.layer),
);
const KeysLive: Layer.Layer<MendKeys, Config.ConfigError> = MendKeysLive.pipe(
  Layer.provide(MendKeysConfigLive),
);
// Project secrets are sealed at rest with a key beside the deploy key (secrets.key, 0600).
const SecretCipherLayer: Layer.Layer<SecretCipher, Config.ConfigError> = SecretCipherLive.pipe(
  Layer.provide(MendKeysConfigLive),
);
// One bridge instance: the WS route attaches signers, the API and engine ask it.
const BridgeLive: Layer.Layer<AgentBridge, Config.ConfigError> = AgentBridgeLive.pipe(
  Layer.provide(MendKeysConfigLive),
);
const ServiceHostLayer = ServiceHostLive.pipe(Layer.provide(ForwardAdapterLive));
// The processes this server hosts and what is said into their conversations: two services over
// one map of hosted processes, which both layers build once in this graph.
const ProtocolHostLayer = Layer.mergeAll(ProtocolHost.layer, ProtocolTurns.layer);
const McpAppRequestsLayer = McpAppRequestsLive.pipe(Layer.provide(ProtocolHostLayer));
// The session channel (docs/KUBERNETES.md): one registry shared by the per-session socket host
// and the optional network listener; the deployment mode decides whether sockets are created.
const SessionChannelRegistryLayer = SessionChannelRegistryLive;
const SessionSocketHostLayer = SessionSocketHostLive.pipe(
  Layer.provide(StoreConfig.layer),
  Layer.provide(DeploymentConfigLive),
  Layer.provide(SessionChannelRegistryLayer),
);
const SessionChannelNetworkLayer = SessionChannelNetworkHostLive.pipe(
  Layer.provide(DeploymentConfigLive),
  Layer.provide(SessionChannelRegistryLayer),
);
// `src/page-check-worker.ts` from source, `dist/page-check-worker.js` once bundled.
const PAGE_CHECK_WORKER = new URL(
  `./page-check-worker${extname(new URL(import.meta.url).pathname)}`,
  import.meta.url,
);
// `src/screen-worker.ts` from source, `dist/screen-worker.js` once bundled.
const SCREEN_WORKER = new URL(
  `./screen-worker${extname(new URL(import.meta.url).pathname)}`,
  import.meta.url,
);
// Every screen's input and its hand (ADR 0020). Building it boots what the last process left, so
// only the process that serves HTTP builds it: one process holds every hand.
const ScreensLayer = ScreensLive.pipe(
  Layer.provide(ScreenHostLive),
  Layer.provide(
    ScreenWorkersLive.pipe(Layer.provide(Layer.succeed(ScreenWorkerModule, SCREEN_WORKER))),
  ),
  Layer.provide(
    Layer.effectDiscard(
      Effect.flatMap(ProofArtifactsRepo, (artifacts) =>
        artifacts
          .settleStaleRecordings()
          .pipe(
            Effect.catch(() => Effect.logWarning("proof recordings were not reconciled at boot")),
          ),
      ),
    ),
  ),
);
// One pages service for both MCP servers below, checking pages on this build's own worker.
const SessionPagesLayer = SessionPagesLive.pipe(
  Layer.provide(Layer.succeed(PageCheckWorker, PAGE_CHECK_WORKER)),
);
// Its screen tools ask the one `Screens` beside the HTTP half.
const MendMcpLayer: Layer.Layer<
  MendMcp,
  Config.ConfigError,
  | ExecutorCallRelay
  | SessionPagesRepo
  | Screens
  | ScreenRecorder
  | ScreensRepo
  | UsersRepo
  | SessionEngineServices
  | ProofArtifactsRepo
  | WorktreeChangesRepo
  | BlobStore
  | AccessPolicies
  | ConversationTurnsRepo
> = MendMcpLive.pipe(
  Layer.provide(SessionPagesLayer),
  Layer.provide(ProofCapturesLive),
  Layer.provide(SessionChannelRegistryLayer),
);
// A worker-only process builds no `Screens`, and still serves the channel of every session it
// launches or resumes: its screen tools say where screens are driven.
const MendMcpWorkerLayer: Layer.Layer<
  MendMcp,
  Config.ConfigError,
  SessionPagesRepo | ExecutorCallRelay | AccessPolicies
> = MendMcpWithoutScreensLive.pipe(
  Layer.provide(SessionPagesLayer),
  Layer.provide(SessionChannelRegistryLayer),
);
// The session-workspace authority (identity-keyed port over Store + ProjectsRepo) and the
// identity-keyed worktree reads are selected at the boundary by MEND_SESSION_STORE (below):
// the capture store by default, the deprecated co-located adapters only on request. The engine
// takes them as requirements and never knows which adapter answers.
/**
 * This server's engine is its database's one engine (`EngineLease`): a second server started
 * against the same database refuses to start, and one that loses the lock to another server stops,
 * through the graceful shutdown a SIGTERM gets (`main.ts`).
 */
const EngineLeaseLayer = EngineLease.layer.pipe(
  Layer.provide(
    Layer.succeed(EngineLeaseLost, {
      onLost: () =>
        Effect.sync(() => {
          process.kill(process.pid, "SIGTERM");
        }),
    }),
  ),
);
const SessionEngineLayer = SessionEngineBaseLive.pipe(
  Layer.provide(EngineLeaseLayer),
  // docs/adr/0002, "Stop drains, then terminates": MEND_CAPTURE_DRAIN_STALL_SECONDS,
  // MEND_EXECUTOR_MAX_SECONDS and the planning margins.
  Layer.provide(CaptureDrainPolicyLive),
  Layer.provide(ProtocolHostLayer),
  Layer.provide(SessionSocketHostLayer),
  Layer.provide(DotfilesStoreLayer),
  Layer.provide(DeploymentConfigLive),
  // Whether this host's kernel lets workspaces' Docker services start: a launch on one that
  // refuses fails before it builds (the machine view's `userNamespaces`, read the same way).
  Layer.provide(WorkspaceHostUserNamespacesLive),
  Layer.provide(PreviewUrlsLive.pipe(Layer.provide(PreviewSetupConfigLive))),
);
// The capture store (docs/adr/0002-session-capture-store.md): the bucket and the git runner
// over it, plus the pointer repositories. Built for every install except one that opted back
// into the deprecated co-located store. The runner is given the same bucket const the layers
// above read, so both are one bucket.
const BlobStoreLayer = BlobStoreLive.pipe(Layer.provide(BlobStoreConfigLive));
const CaptureStoreLayer: Layer.Layer<
  | BlobStore
  | GitOpsRunner
  | CaptureChainsRepo
  | CaptureSealsRepo
  | CaptureSummariesRepo
  | CaptureUploadAuthorityRepo
  | CaptureRetentionRepo
  | StoreRefsRepo,
  Config.ConfigError,
  StoreServices | StoreConfig | MendDB | PgClient.PgClient
> = Layer.mergeAll(
  BlobStoreLayer,
  GitOpsRunnerLive.pipe(Layer.provide(BlobStoreLayer)),
  CaptureStoreReposLayer,
  StoreRefsRepoLive,
);
// A project's resources on Sealant (docs/adr/0019): every launch prepares them, and the routes and
// every session's channel act on the same runtime.
const ResourceScopesLayer = ResourceScopesLive.pipe(Layer.provide(SealantEnv.layer));
const ResourceRuntimeLayer = ResourceRuntimeLive.pipe(
  Layer.provide(Layer.merge(ResourceImageResolverLive, ResourceScopesLayer)),
);
// A Postgres resource's databases, on the same scopes; only a person's resource acts reach them.
const ResourceDatabasesLayer = ResourceDatabasesLive.pipe(Layer.provide(ResourceScopesLayer));
const FollowUpLauncherLayer = FollowUpLauncherLive.pipe(Layer.provide(SessionEngineLayer));
// Landing's pull request step (docs/adr/0007-landing.md, "Where each step runs"): `gh` in the
// session's live workspace, or in a short-lived one with the owner's GitHub credential only.
const PullRequestsLayer: Layer.Layer<
  PullRequests | PullRequestWorkspaces,
  never,
  | SealantClients
  | StoreConfig
  | ProofArtifactsRepo
  | PullRequestProofUploadsRepo
  | BlobStore
  | SessionProcessesRepo
> = Layer.mergeAll(
  PullRequestWorkspacesLive,
  PullRequestsLive.pipe(Layer.provide(PullRequestWorkspacesLive)),
);
const FollowUpDeliveryLayer = FollowUpDeliveryLive.pipe(Layer.provide(FollowUpLauncherLayer));

// ─── better-auth mounted under /api/auth ────────────────────────────────────
const AuthRoutes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const auth = yield* Auth;
    yield* router.add("*", "/api/auth/*", (request) =>
      Effect.gen(function* () {
        // Read under the body budget: better-auth would otherwise buffer an undeclared body whole.
        const webRequest = yield* boundedWebRequest(request);
        if (webRequest === null) return HttpServerResponse.empty({ status: 413 });
        const response = yield* auth.handler(webRequest);
        return HttpServerResponse.fromWeb(response);
      }),
    );
  }),
);

// ─── HTTP: the API contract + auth + data planes on one port ───────────────
const ServerLive = Layer.unwrap(
  Effect.gen(function* () {
    const port = yield* Config.Int("PORT").pipe(Config.orElse(() => Config.succeed(3101)));
    const network = yield* NetworkConfig;
    const budgets = yield* Budgets;
    const trustedProxies = yield* trustedProxyCidrs;
    const errorDetail = yield* ErrorDetail;
    const { setup: previews } = yield* PreviewSetupConfig;
    const router = serveObserved(
      Layer.mergeAll(
        MendApiLive,
        AuthRoutes,
        EventsRoutes,
        ConversationStreamRoutes,
        ProcessLogStreamRoutes,
        WebSocketRoutes,
        PreviewAuthRoutes,
        // Headers, origin policy, the error boundary and the budgets, in the order they promise
        // (http-middleware.ts; MEND-05, MEND-11).
        apiMiddleware({
          network,
          budgets,
          trustedProxies,
          errorDetail,
          sessionCookie: sessionCookiePolicy(network).name,
        }),
      ),
    ).pipe(
      Layer.provide(sealantProviderLayer),
      Layer.provide(McpAppRequestsLayer),
      Layer.provide(ProjectCreationLive),
      Layer.provide(PullRequestWorkspacesLive),
      // Sessions started while their project still clones wait on this process's adoptions, and
      // start through the same SessionStart as every other session.
      Layer.provide(QueuedSessionsLive),
      // A start from a client makes and launches its session in one request, past the request
      // (SLNT-1239), through the same SessionStart.
      Layer.provide(SessionStartsLive),
      // The adoptions this process runs, read while they clone (GET /adoptions/:id).
      Layer.provide(AdoptionsLive),
      // Who may watch a screen, and which viewers are open: one for the routes and the socket.
      Layer.provide(ScreenRtcLive),
      Layer.provide(ScreenWatchLive),
      // The machine view reads the host's user namespaces as the session engine does.
      Layer.provide(WorkspaceHostUserNamespacesLive),
      Layer.provide(NodeHttpServer.layer(createServer, { port })),
    );
    const served = servePreviews(router, {
      setup: previews,
      appUrl: network.appUrl,
      trustedProxies,
      frameAncestors: previewFrameAncestors(network),
      identity: PreviewIdentityLive,
    }).pipe(
      // Removing a member revokes, closes their connections on every process, stops their sessions.
      Layer.provide(
        MemberRemovalLive.pipe(
          Layer.provide(SshKeyRevokerLive),
          Layer.provide(MemberRevocationsRepoLive),
        ),
      ),
      Layer.provide(ConnectionRegistryLive),
      // One LISTEN per process, fanned out to every SSE stream; under MEND_MODE=all the worker's
      // event workers share it (one memoized layer).
      Layer.provide(EventBusLive),
    );
    // The process that creates projects decides the repositories a crash left unclaimed.
    return Layer.merge(served, UnsettledRepositorySweepLive);
  }),
);

// ─── Worker: the dispatcher loop and the side-effect jobs it feeds ──────────
const decodeCompileBriefJob = Schema.decodeUnknownEffect(CompileBriefJob);
const decodeSummarizeFailureJob = Schema.decodeUnknownEffect(SummarizeFailureJob);
const decodeRouteCommentJob = Schema.decodeUnknownEffect(RouteCommentJob);
const decodeReadChangeJob = Schema.decodeUnknownEffect(ReadChangeJob);
const decodeComposeTourJob = Schema.decodeUnknownEffect(ComposeTourJob);
const decodeSuggestChangeJob = Schema.decodeUnknownEffect(SuggestChangeJob);
const decodeNameSessionJob = Schema.decodeUnknownEffect(NameSessionJob);

/** The inference job workers: a failed handler dies into the engine's retry. */
const InferenceWorkersLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const jobs = yield* JobRunner;
    const compiler = yield* BriefCompiler;
    const summarizer = yield* FailureSummarizer;
    const router = yield* CommentRouter;
    const reader = yield* ChangeReader;
    const tourComposer = yield* TourComposer;
    const suggester = yield* ChangeSuggester;
    const passes = yield* ChangePassesRepo;
    const sessionsForJobs = yield* SessionsRepo;
    // Session naming runs on the SESSION OWNER's connected subscription (plan §9.3, docs/SEALANT-
    // IDENTITY.md): it is their session's name, never the operator's spend.
    const asSessionOwner =
      (sessionId: SessionId) =>
      <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
        sessionsForJobs.byId(sessionId).pipe(
          Effect.option,
          Effect.flatMap((session) =>
            self.pipe(asSealantUser(Option.isSome(session) ? session.value.ownerUserId : null)),
          ),
        );
    // A pass runs on the login of whoever asked for it (ADR 0008), never the change owner's.
    const recorded = (
      kind: "tour" | "read" | "suggest",
      job: ReviewPassJob,
      pass: Effect.Effect<unknown, InferenceError>,
    ) => runReviewPass(kind, job, pass).pipe(Effect.provideService(ChangePassesRepo, passes));
    yield* jobs.work(
      "read-change",
      (payload) =>
        decodeReadChangeJob(payload).pipe(
          Effect.flatMap((job) => recorded("read", job, reader.read(job))),
          Effect.orDie,
        ),
      REVIEW_PASS_WORK,
    );
    // A completed tour reaches the pull request Mend opened without one (docs/adr/0007-landing.md,
    // "What the thread sees"), once per tour. Its failure is logged and never fails the tour.
    const descriptions = yield* LandingDescriptions;
    const webOrigin = (yield* NetworkConfig).appUrl;
    const describeAfterTour = (changeId: ChangeId) =>
      descriptions.afterTour({ changeId, webOrigin }).pipe(
        Effect.tap((described) =>
          described._tag === "updated"
            ? Effect.logInfo("landing: the pull request gained its tour").pipe(
                Effect.annotateLogs({
                  changeId,
                  pullRequest: described.number,
                }),
              )
            : Effect.void,
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("landing: the pull request did not gain its tour").pipe(
            Effect.annotateLogs({ changeId, cause: Cause.pretty(cause) }),
          ),
        ),
        Effect.asVoid,
      );
    yield* jobs.work(
      "compose-tour",
      (payload) =>
        decodeComposeTourJob(payload).pipe(
          Effect.flatMap((job) =>
            recorded("tour", job, tourComposer.compose(job)).pipe(
              Effect.andThen(describeAfterTour(job.changeId)),
            ),
          ),
          Effect.orDie,
        ),
      REVIEW_PASS_WORK,
    );
    yield* jobs.work(
      "suggest-change",
      (payload) =>
        decodeSuggestChangeJob(payload).pipe(
          Effect.flatMap((job) => recorded("suggest", job, suggester.suggest(job))),
          Effect.orDie,
        ),
      REVIEW_PASS_WORK,
    );
    yield* jobs.work("brief", (payload) =>
      decodeCompileBriefJob(payload).pipe(
        Effect.flatMap((job) => compiler.compile(job)),
        Effect.orDie,
      ),
    );
    yield* jobs.work("failure-brief", (payload) =>
      decodeSummarizeFailureJob(payload).pipe(
        Effect.flatMap((job) => summarizer.summarize(job)),
        Effect.orDie,
      ),
    );
    yield* jobs.work("route-comment", (payload) =>
      decodeRouteCommentJob(payload).pipe(
        Effect.flatMap((job) => router.route(job)),
        Effect.orDie,
      ),
    );
    // Session auto-naming (`session-naming.ts`): a job with the prompt inline (a composed start)
    // names at once; one without reads the first message from Mend's record, else polls the
    // harness's transcript, retried until the first prompt exists.
    const naming = yield* Effect.context<
      | SessionsRepo
      | ProjectsRepo
      | SettingsRepo
      | SessionEngineServices
      | SessionNamer
      | ConversationAdmissionsRepo
      | ConversationDispatchRepo
      | ConversationSteersRepo
      | ConversationTurnsRepo
      | ConversationItemsRepo
      | ConversationRequestsRepo
      | ConversationTerminalTurnsRepo
      | ConversationProtocolStateRepo
    >();
    yield* jobs.work("name-session", (payload) =>
      decodeNameSessionJob(payload).pipe(
        Effect.flatMap((job) => asSessionOwner(job.sessionId)(nameSession(job))),
        Effect.provideContext(naming),
        Effect.orDie,
      ),
    );
  }),
);

/**
 * Slack (docs/adr/0006-slack.md): a Socket Mode connection per install, and the mention that
 * waited for a link. One runner serves both, and starts sessions through SessionStart.
 */
const SlackWorkerLive = Layer.mergeAll(
  SlackSocketsLive,
  SlackLinkedMentionWorkerLive,
  SlackProofWorkerLive,
).pipe(Layer.provide(SlackRunnerLive), Layer.provide(SlackSocketLive));

const WorkerLive = Layer.mergeAll(
  Layer.effectDiscard(
    Effect.gen(function* () {
      const dispatcher = yield* Dispatcher;
      yield* Effect.forkScoped(dispatcher.run().pipe(logFailureByName("dispatcher: stopped")));
    }),
  ),
  Layer.effectDiscard(
    Effect.gen(function* () {
      const removed = yield* (yield* StoreRemotes).sweepHandoffQuarantines();
      if (removed.length > 0) {
        yield* Effect.logInfo("handoff: stale quarantines removed").pipe(
          Effect.annotateLogs({ count: removed.length }),
        );
      }
    }),
  ),
  InferenceWorkersLive,
  // Constructing the engine resumes supervision of unsettled sessions.
  SessionEngineLayer,
  // Pushes to registered phones when a session settles or waits on the user.
  SessionNotifierLive.pipe(
    Layer.provide(ExpoPushSenderLive.pipe(Layer.provide(FetchHttpClient.layer))),
  ),
  // Mentions of Mend in Slack start sessions as the linked person.
  SlackWorkerLive,
  // Sessions started from Slack report into their thread: status, reactions, agent messages.
  SlackReportEventsLive,
  // Lands a change when a turn completes and automatic landing is on (docs/adr/0007-landing.md).
  AutomaticLandingLive,
  // Prepares a preview of the change when a turn ends.
  PreviewPreparationLive,
  // Adopts a pull request the agent opened itself, after its push and when its turn ends.
  PullRequestAdoptionLive,
  // Names the stores whose git config has a login, a token or an include: refused until fixed.
  RemoteCredentialCheckLive,
  // Answers `mend land` inside a workspace: the change's owner's landing, as the Land panel's.
  WorkspaceLandingLive,
  // Queues tour + suggestion passes at settle, per the automation cascade.
  ReviewPrepLive,
  // Capture mode (ADR-0002 "Review", "Retention"): the observed pass over posted summaries,
  // and the hourly retention sweep. Both are inert under the co-located store.
  SummaryObserveWorkerLive.pipe(Layer.provide(SummaryObserverLive)),
  CaptureRetentionScheduleLive.pipe(Layer.provide(CaptureRetentionLive)),
  // Archives a removed member's workspace SSH keys the platform did not take at removal, until
  // none of theirs is active (docs/WORKSPACE-SSH.md).
  SshKeyRevocationScheduleLive.pipe(Layer.provide(SshKeyRevokerLive)),
  // Stops a protocol agent idle past MEND_PROTOCOL_IDLE_STOP_MINUTES, once across workers.
  ProtocolIdleStopScheduleLive.pipe(Layer.provide(ProtocolIdleStopLive)),
  // On Boat, stops a terminal session whose terminals have been quiet as long, the same way.
  TerminalIdleStopScheduleLive.pipe(Layer.provide(TerminalIdleStopLive)),
  // The Mend-controlled install that feeds the per-project dependency cache (decision 9).
  DependencyInstallWorkerLive.pipe(
    Layer.provide(DependencyInstallerLive.pipe(Layer.provide(InstallRunnerEngineLive))),
  ),
).pipe(
  // Every worker that hears events is on the process's events bus (shared with the HTTP half
  // under MEND_MODE=all): one LISTEN per process, which reconnects after the database drops and
  // tells each subscriber to `resync`. A LISTEN of a worker's own pinned a pool connection, and
  // ended that worker for good when its connection dropped.
  Layer.provide(EventBusLive),
  Layer.provide(Dispatcher.layer),
  Layer.provide(BriefCompiler.layer),
  Layer.provide(FailureSummarizer.layer),
  Layer.provide(CommentRouter.layer),
  Layer.provide(ChangeReader.layer),
  Layer.provide(TourComposer.layer),
  Layer.provide(ChangeSuggesterLive),
  // The Slack reporter, which the bus subscription and the Slack runner both ask to report.
  Layer.provide(SlackReportsLive.pipe(Layer.provide(SlackPreviewReadsLive))),
  // The session namer, the Slack runner's reading of a thread for its project, and the reading
  // of a request's intent that automatic landing asks for.
  Layer.provide(Layer.mergeAll(SessionNamerLive, ThreadProjectReaderLive, RequestIntentReaderLive)),
  // Landing as a session's owner, for automatic landing and Slack's "Push and open pull request".
  Layer.provide(OwnerLandingLive),
  Layer.provide(liveToolsLayer),
  // start_run: the one tool that reaches the run machinery.
  Layer.provide(startRunToolLayer),
  // Inference runs on the user's Sealant-connected subscriptions — Mend ships no model keys.
  Layer.provide(sealantProviderLayer),
  Layer.provide(runStarterLayer),
);

// ─── The platform beneath every mode ───────────────────────────────────────
// Named tiers. `overPlatform` provides them bottom up, each to every tier above it, so a layer
// reaches what it needs by sitting above it and naming it in its own type; no tier merges another's
// services into its own, and the root's annotation fails to compile when a need is not met.

/**
 * Over the repositories, the stored Access policies (ADR 0025's 2026-11-24 amendment): the
 * services the session engine, its launches, the Git signer and the MCP dispatcher's Executor
 * tools read. They have no default, so every layer that reads one must sit above this tier. And
 * the executors' own sockets (SLNT-1332), where the bundle serves the control root: the engine
 * binds them for every launch, on the registry the session channel answers from.
 */
const DataLayer = Layer.mergeAll(
  AccessPoliciesFromDatabase,
  LaunchExecutorSocketsFromEnv.pipe(
    Layer.provide(Layer.merge(SessionChannelRegistryLayer, BlobStoreConfigLive)),
  ),
);

/**
 * The host-side adapters that need nothing else: the central store and its root, the per-user
 * dotfiles store and the organization folders beside it, the machine's Mend git key
 * (docs/GIT-ACCESS.md — the mend-key auth mode), the ssh-agent bridge (signer presence and
 * bridged git ops), the host's GitHub CLI behind the api's Gh service (adoption discovery), and
 * the host's environment.
 */
const HostLayer = Layer.mergeAll(
  StoreLive,
  StoreConfig.layer,
  DotfilesStoreLayer,
  FolderStoreLayer,
  KeysLive,
  BridgeLive,
  GhLive,
  HostEnvironmentLive,
);

/**
 * One Sealant client per user, provisioned on first use (docs/SEALANT-IDENTITY.md), and every
 * call about a workspace made as the person who created it, for whoever may work in it
 * (`WorkspaceCaller`): a second person's join reaches the holder's executor. What each runtime
 * supports is read from sealant and kept a minute (SLNT-795). Tiers, top down: the client by
 * workspace creator reads the caller, which reads the report, which reads the clients.
 */
const SealantClientsLayer = SealantLiveFromEnv.pipe(Layer.provide(SealantIdentityStoreLive));

/** Where this instance answers, and the forwards and Services it runs for workspaces. */
const NetworkLayer = Layer.mergeAll(NetworkConfigLive, ForwardAdapterLive, ServiceHostLayer);

/**
 * Who a request is (better-auth, under the registration policy), and the integrations that act
 * for people: the organization's Executor, Slack's Web API (which the Slack routes check tokens
 * against and the Slack runner and reporter talk through, docs/adr/0006-slack.md), Doppler and
 * GitHub, over the executor identity and the sealed secrets.
 */
const IdentityLayer = Layer.mergeAll(
  AuthLive.pipe(Layer.provide(RegistrationPolicyLive)),
  Layer.mergeAll(
    Layer.mergeAll(
      OrganizationExecutorLive,
      OrganizationExecutorServicesLive,
      ExecutorCallRelayLive,
    ).pipe(
      Layer.provide(
        MendRunExecutorLive.pipe(
          Layer.provide(CallerServicesLive.pipe(Layer.provide(SealantEnv.layer))),
          Layer.provide(StoreConfig.layer),
        ),
      ),
      Layer.provide(ExecutorTransportLive),
    ),
    SlackApiLive,
    DopplerApiLive,
    GithubApiLive,
  ),
);

/**
 * Deployment facts, the source policy (which git remotes Mend may reach, for the routes and the
 * engine), the dotfiles cloner (whose git access a dotfiles clone uses, for the save probe and
 * the launch), and per-person harness homes (docs/adr/0016): `MEND_HARNESS_LAYOUT` and the
 * platform's person-layout surface, passed through to sealant's SDK.
 */
const DeploymentLayer = Layer.mergeAll(
  DeploymentConfigLive,
  SourcePolicyLive,
  DotfilesClonerLive,
  HarnessLayoutConfigLive,
  PersonLayoutPlatformLive,
);

/**
 * Everything beneath the session engine, the same in every mode, provided to `upper` tier by tier
 * from the top down: deployment and identity (over the executor identity and the sealed secrets),
 * the network, sealant, the data and the host, the repositories, and the database at the bottom.
 */
const overPlatform = <A, E, R>(upper: Layer.Layer<A, E, R>) =>
  upper.pipe(
    Layer.provide(Layer.merge(DeploymentLayer, IdentityLayer)),
    Layer.provide(ExecutorIdentityLive),
    Layer.provide(SecretCipherLayer),
    Layer.provide(NetworkLayer),
    Layer.provide(SealantPlatformByWorkspaceCreator),
    Layer.provide(WorkspaceCallerLive),
    Layer.provide(WorkspaceRuntimesReportLive),
    Layer.provide(SealantClientsLayer),
    Layer.provide(Layer.merge(DataLayer, HostLayer)),
    Layer.provide(RepositoriesLayer),
    Layer.provide(DatabaseLayer),
  );

// ─── The application, by store kind and mode ───────────────────────────────

/** Which halves this process runs (`web` predates the api/web split: HTTP, no workers). */
export type MendMode = "all" | "api" | "worker";

/** MEND_MODE, read once: by the root and by telemetry's service name. Anything else is `all`. */
export const MendModeConfig: Config.Config<MendMode> = Config.schema(
  Schema.Literals(["all", "api", "worker", "web"]),
  "MEND_MODE",
).pipe(
  Config.orElse(() => Config.succeed("all" as const)),
  Config.map((mode) => (mode === "web" ? "api" : mode)),
);

/**
 * Why the root does not build: configuration, the database and its migrations, the instance's
 * gates (tenancy, exposure, previews), a port that does not listen, the boot-time reads of the
 * executor identity, the push sender and the sessions a restart picks up, and another server's
 * engine already running against the same database.
 */
export type AppError =
  | Config.ConfigError
  | SqlError.SqlError
  | Migrator.MigrationError
  | TenancyRefused
  | ExposureRefused
  | PreviewConfigRefused
  | PreviewListenFailed
  | HttpServerError.ServeError
  | ExecutorIdentityFailure
  | PushSendError
  | SessionNotFoundError
  | EngineLeaseHeldError;

/**
 * The whole process for one mode over one store kind. The layers that differ by store kind are
 * chosen here (MEND_SESSION_STORE): the capture store by default, the deprecated co-located
 * adapters only on request. The engine takes them as requirements and never knows which adapter
 * answers.
 */
const appLayerFor = (mode: MendMode, captured: boolean): Layer.Layer<never, AppError> => {
  // Each store-kind layer below names what it reads; the repositories and the database it reaches
  // come from the platform's tiers (`overPlatform`).
  const captureStore = CaptureStoreLayer.pipe(
    Layer.provide(StoreLive),
    Layer.provide(StoreConfig.layer),
  );
  // The capture channel (routes + register hub) and the engine's view of the capture store.
  // Register and plan verify git sections on the runner (`CaptureGitVerifierLive`). Folders and
  // references travel with the plan, since a captured workspace binds no host path.
  const captureSources = CaptureSourcesLive.pipe(Layer.provide(captureStore));
  const captureChannel = CaptureChannelLive.pipe(
    Layer.provide(CaptureGitVerifierLive.pipe(Layer.provide(captureStore))),
    Layer.provide(captureStore),
    Layer.provide(CaptureUploadPolicyLive),
    Layer.provide(captureSources),
    // A captured repository is built by sealantd and has no remotes until the plan names them.
    Layer.provide(CaptureRemotesLive),
  );
  const captureRuntime = captured
    ? CaptureRuntimeLive.pipe(Layer.provide(captureChannel), Layer.provide(captureStore))
    : CaptureRuntimeOff;
  // The store's sealed record of a completed final flush (cross-repo decision 1): with a
  // `complete: true` Mend observed itself, the only evidence the engine reads as saved — and
  // only while nothing the bucket could still replace underlies it (review 2026-09-28 (7) #8).
  const captureSeals: Layer.Layer<
    CaptureSeals,
    Layer.Error<typeof captureStore>,
    Layer.Services<typeof captureStore>
  > = captured ? CaptureSealsStoreLive.pipe(Layer.provide(captureStore)) : CaptureSealsNone;
  // The authority and the reads, by store kind: a directory beside Mend, or the chain head.
  const sessionRepository = captured
    ? SessionRepositoryCapturedLive.pipe(
        Layer.provide(captureChannel),
        Layer.provide(captureStore),
        Layer.provide(StoreLive),
      )
    : SessionRepositoryLocalLive.pipe(Layer.provide(StoreLive));
  // Only the API serves raw file reads: it keeps its own unpack cache under the store root, and
  // a worker-only process keeps none, so no two processes share one.
  const rawBlobCache: Layer.Layer<RawBlobCache, Config.ConfigError> =
    mode === "worker" ? RawBlobCacheOff : RawBlobCacheLive.pipe(Layer.provide(StoreConfig.layer));
  const capturedReads = WorktreeReadsCapturedLive.pipe(
    Layer.provide(captureStore),
    Layer.provide(StoreLive),
    Layer.provide(rawBlobCache),
  );
  const colocatedReads = WorktreeReadsColocatedLive.pipe(
    Layer.provide(StoreLive),
    Layer.provide(rawBlobCache),
  );
  const worktreeReads: Layer.Layer<
    WorktreeReads,
    Layer.Error<typeof capturedReads>,
    Layer.Services<typeof capturedReads> | Layer.Services<typeof colocatedReads>
  > = captured ? capturedReads : colocatedReads;
  // Landing's git half by store kind: the runner cache for a capture-backed worktree, the
  // project's bare store beside Mend for a co-located one. The routes read it too (the probe).
  const landingGit: Layer.Layer<
    LandingGit,
    Layer.Error<typeof captureStore>,
    SessionEngineServices | StoreServices | CheckpointsRepo | Layer.Services<typeof captureStore>
  > = captured ? LandingGitCapturedLive.pipe(Layer.provide(captureStore)) : LandingGitColocatedLive;
  // Landing, and the worker's description of a pull request once its tour completes. Both read
  // the pull request step and the git half, a tier of their own beneath (`LandingStepsLayer`).
  const landing = Layer.mergeAll(
    LandingLive.pipe(Layer.provide(TourRequestsLive)),
    LandingPullRequestsLive,
    LandingDescriptionsLive,
  );
  /** What landing reads, and the routes too: the pull request step and the git half. */
  const LandingStepsLayer = Layer.merge(PullRequestsLayer, landingGit);

  // What this mode serves. The one Screens goes to the routes that watch and take over screens
  // and to Mend's MCP server; a worker-only process builds none.
  const screens = ScreensLayer.pipe(Layer.provide(captureStore));
  const video = ScreenVideoSourceLive.pipe(Layer.provide(ScreenHostLive));
  const recorder = ScreenRecorderLive.pipe(Layer.provide(video));
  const served = Layer.mergeAll(
    ServerLive,
    MendMcpLayer,
    Layer.effectDiscard(Effect.flatMap(ExecutorIdentity, (identity) => identity.listen)),
  ).pipe(Layer.provide(recorder), Layer.provide(video), Layer.provide(screens));
  const halves =
    mode === "api"
      ? served
      : mode === "worker"
        ? Layer.merge(WorkerLive, MendMcpWorkerLayer)
        : Layer.mergeAll(served, WorkerLive);
  const ServingLayer = Layer.mergeAll(
    halves,
    SessionChannelNetworkLayer,
    ResourcesChannelLive.pipe(Layer.provide(SessionChannelRegistryLayer)),
    ResourceLoadsChannelLive.pipe(Layer.provide(SessionChannelRegistryLayer)),
    ...(mode === "worker"
      ? []
      : [Layer.effectDiscard(Effect.flatMap(ResourceLoads, (loads) => loads.recover))]),
  );

  /**
   * The services the routes, the workers and the session channel act through: starting sessions
   * (one `SessionStart` for the routes, the queue, client starts and Slack), session steering,
   * landing (docs/adr/0007-landing.md), receiving a handoff (docs/decisions.md, 2026-10-17), a
   * project's resources (docs/adr/0019), removal, previews, and "Apply updated policy" with a
   * revocation's push to running workspaces (ADR 0025's 2026-11-24 amendment), through sealant.
   */
  const SessionServicesLayer = Layer.mergeAll(
    SessionStartLive,
    SessionSteeringLive,
    ProjectPullRequestsLive.pipe(Layer.provide(PullRequestWorkspacesLive)),
    landing,
    HandoffStartLive.pipe(Layer.provide(captureStore)),
    ConversationImportLive,
    ResourceLoadsLive.pipe(Layer.provide(ResourceScopesLive.pipe(Layer.provide(SealantEnv.layer)))),
    // The routes write a project's resource table as the runtime does, through one writer.
    Layer.mergeAll(
      ResourceTableWritesLive,
      ResourcesLive.pipe(Layer.provide(ResourceDatabasesLayer)),
      ResourceDefinitionsLive.pipe(Layer.provide(ResourceTableWritesLive)),
    ).pipe(Layer.provide(Layer.merge(ResourceImageResolverLive, WorktreeServiceRestartsLive))),
    Layer.mergeAll(RemovalLive, RemovedProjectsLive).pipe(
      Layer.provide(landingGit),
      Layer.provide(ResourceRemovalLive.pipe(Layer.provide(ResourceScopesLayer))),
    ),
    TerminalProjectsLive,
    // The routes read a project's local worktrees as its previews do, from one service.
    ProjectLocalWorktreesLive,
    ProjectPreviewsLive.pipe(Layer.provide(ProjectLocalWorktreesLive)),
    AccessPolicyEnforcementLive,
  );

  /**
   * Who may see what (docs/adr/0003), whose GitHub identity calls to GitHub may use, and the
   * machine view's Boat facts for the operator (SLNT-799).
   */
  const AccessLayer = Layer.mergeAll(
    ProjectAccessLive,
    GithubIdentityLive,
    MachineBoatReportLive.pipe(Layer.provide(BlobStoreConfigLive)),
  );

  /**
   * The instance's gates and limits. MEND_TENANCY refuses to build (so nothing serves) when the
   * mode may not run here; MEND_EXPOSURE (`ExposureConfigLive`, the tier above these) refuses to
   * build a `public` instance while an observable gate item is open. It reads these settings, and
   * they reach it and everything above.
   */
  const SettingsLayer = Layer.mergeAll(
    TenancyConfigLive,
    BudgetsLive,
    UrlBearersLive,
    ErrorDetailLive,
    PreviewSetupConfigLive,
    PageViewTokensLive,
  );

  /**
   * The store kind's adapters: authority, reads, capture runtime. The workspace git hooks ride
   * here, below the engine that reports into them and the worker that registers what runs, so
   * both hold the same one.
   */
  const StoreKindLayer = Layer.mergeAll(
    ResourceTableReadsLive.pipe(Layer.provide(Layer.merge(sessionRepository, worktreeReads))),
    sessionRepository,
    worktreeReads,
    captureRuntime,
    captureStore,
    captureSeals,
    WorkspaceGitHooksLive,
  );

  // The process serves: nothing above it reads a service of its own, so what it builds stays
  // inside it. Each tier is provided to every tier above it, top down.
  return overPlatform(
    Layer.empty.pipe(
      Layer.provide(ServingLayer),
      Layer.provide(SessionServicesLayer),
      Layer.provide(LandingStepsLayer),
      Layer.provide(AccessLayer),
      Layer.provide(ExposureConfigLive),
      Layer.provide(SettingsLayer),
      // The job queue, shared by the API (enqueue on comment) and the workers (one instance),
      // and over it the proof artifacts that queue their Slack delivery.
      Layer.provide(ProofArtifactsWithSlackDeliveryLive),
      Layer.provide(JobRunner.pgBossLayer),
      // Follow-up delivery owns persistence → process acceptance → correlation.
      Layer.provide(FollowUpDeliveryLayer),
      // The session engine and the store serve both the API handlers and the worker; the resource
      // runtime under it serves the routes too, as one. So does each session's live scope
      // (`SessionScopeRegistry`): the engine provides the same layer, so both hold one registry.
      Layer.provide(SessionEngineLayer),
      Layer.provide(ResourceStatusReadsLive),
      Layer.provide(ResourceRuntimeLayer),
      Layer.provide(SessionScopeRegistry.layer),
      Layer.provide(StoreKindLayer),
    ),
  );
};

/**
 * The process, as `main.ts` launches it: the mode and the store kind read from configuration,
 * then the one graph for them. Its requirements are `never`, so a layer whose dependency no tier
 * provides fails to compile here.
 */
export const MainLayer: Layer.Layer<never, AppError> = Layer.unwrap(
  Effect.gen(function* () {
    const mode = yield* MendModeConfig;
    const deployment = yield* DeploymentConfig;
    yield* Effect.logInfo("mend api starting").pipe(
      Effect.annotateLogs({ mode, sessionStore: deployment.sessionStore }),
    );
    const captured = deployment.sessionStore === "captured";
    if (!captured) yield* Effect.logWarning(COLOCATED_STORE_DEPRECATION);
    return appLayerFor(mode, captured);
  }),
).pipe(Layer.provide(DeploymentConfigLive));
