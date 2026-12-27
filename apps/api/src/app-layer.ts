import { createServer } from "node:http";
import { extname } from "node:path";

import { NodeHttpServer, NodeCrypto } from "@effect/platform-node";
import type { PgClient } from "@effect/sql-pg";
import {
  sessionCookiePolicy,
  Auth,
  ExecutorIdentity,
  type ExecutorIdentityFailure,
} from "@mend/auth";
import {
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
  type CaptureChainsRepo,
  type CaptureSealsRepo,
  type CaptureSummariesRepo,
  type CaptureUploadAuthorityRepo,
  type CaptureRetentionRepo,
  CaptureStoreReposLayer,
  StoreRefsRepo,
  MendDB,
  ChangePassesRepo,
  ProjectRepositories,
  type ProjectsRepo,
  ProjectSettingsRepo,
  ProjectReposLayer,
  SessionsRepo,
  SessionReposLayer,
  SealantIdentityStoreLayer,
  SettingsRepo,
  CheckpointsRepo,
  MigratorLayer,
  PgLayer,
  EngineLease,
  type EngineLeaseHeldError,
  EngineLeaseLost,
  OrganizationReposLayer,
  AgentMemoryReposLayer,
  ExecutorReposLayer,
  PreviewReposLayer,
  type SessionProcessesRepo,
  SessionProcessReposLayer,
  SessionPagesRepo,
  PullRequestProofUploadsRepo,
  ProofArtifactsRepo,
  ScreensRepo,
  WorktreeChangesRepo,
  BuiltInSettings,
  ComputePlacementRepo,
  FencedNodePreservationsRepo,
  HarnessLayoutReposLayer,
  UsersRepo,
  type SessionNotFoundError,
  MemberRevocationsRepo,
  ImportedConversationsRepo,
  McpAppsRepo,
  BriefCommentsRepo,
  BriefsRepo,
  ChangesRepo,
  ChangeLandingsRepo,
  ChangeToursRepo,
  FollowUpsRepo,
  HotWorkspacesRepo,
  BoatKeysRepo,
  InferenceCallsRepo,
  IssuesRepo,
  ProjectClusterBindingsRepo,
  ProjectLocalWorktreesRepo,
  ProjectEnvironmentRepo,
  ProjectMountsRepo,
  ProjectLinksRepo,
  ProjectSecretsRepo,
  ProjectServiceRecipesRepo,
  ResourceArchivesRepo,
  ResourcesRepo,
  ResourceOwnDatabasesRepo,
  ResourceLoadsRepo,
  SessionRepositoriesRepo,
  AccessPoliciesRepo,
  AuditEventsRepo,
  SessionControlEventsRepo,
  SessionSharedControlRepo,
  FoldersRepo,
  OrganizationSettingsRepo,
  InstanceRolesRepo,
  NotificationSettingsRepo,
  SessionInboxMarksRepo,
  QueuedSessionsRepo,
  SessionStartsRepo,
  UserAgentLoginsRepo,
  MessageSettingsRepo,
  SettleSettingsRepo,
  PersonSettingsRepo,
  SessionDefaultsRepo,
  PiProfilesRepo,
  SecretFilesRepo,
  SavedLayoutsRepo,
  McpServersRepo,
  DopplerRepo,
  JiraRepo,
  LinearRepo,
  FeatureCatalogueRepo,
  GithubLoginsRepo,
  ExecutorInstancesRepo,
  NodeRevocationsRepo,
  SshKeyRevocationsRepo,
  HarnessModelsRepo,
  PushDevicesRepo,
  DevicesRepo,
  AccessKeysRepo,
  ReferencesRepo,
  ReviewCommentsRepo,
  ReviewSlicesRepo,
  RunsRepo,
  ServiceForwardsRepo,
  ServiceObservationsRepo,
  SetupRunsRepo,
  ServicesRepo,
  PreviewGrantsRepo,
  PreviewPreparationsRepo,
  SkillsRepo,
  SlackDefaultsRepo,
  SlackEventClaimsRepo,
  SlackInstallsRepo,
  SlackLinksRepo,
  SlackThreadsRepo,
  SlackProofDeliveriesRepo,
  WorktreeSets,
  WorktreesRepo,
  RemovalFencesRepo,
  SessionGitOpsRepo,
  SessionRunsRepo,
  SessionChannelTokensRepo,
  UserDotfilesRepo,
  UserGitAccessRepo,
  UserGitAuthorRepo,
  UserEvents,
  EventPublisher,
  UpgradeTicketsRepo,
  SessionEmbedsRepo,
  EventBus,
} from "@mend/db";
import { builtInSettingsFor, type ChangeId, type SessionId } from "@mend/domain";
import { capturedServices } from "@mend/domain/captured-services";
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
  type InferenceError,
  CommentRouter,
  FailureSummarizer,
  liveToolsLayer,
  sealantProviderLayer,
  SessionNamer,
  TourComposer,
  RequestIntentReader,
  ThreadProjectReader,
} from "@mend/inference";
import {
  CaptureRetentionScheduleLayer,
  DependencyInstallWorkerLayer,
  ExpoPushSenderLayer,
  Dispatcher,
  JobRunner,
  type JobRunnerStartError,
  type JobWorkerError,
  ProofArtifactsWithSlackDeliveryLayer,
  SlackProofWorkerLayer,
  ProtocolIdleStopScheduleLayer,
  TerminalIdleStopScheduleLayer,
  ReviewPrepLayer,
  SessionNotifierLayer,
  RunStarter,
  startRunToolLayer,
  SummaryObserveWorkerLayer,
  type PushSendError,
  CaptureRetention,
  DependencyInstaller,
  InstallRunner,
  ProtocolIdleStop,
  TerminalIdleStop,
  SlackReports,
  SummaryObserver,
} from "@mend/jobs";
import {
  LandingDescriptions,
  type LandingGit,
  LandingGitCapturedLayer,
  LandingGitColocatedLayer,
  PullRequests,
  PullRequestWorkspaces,
  PullRequestWorkspacesLayer,
  Landing,
  LandingPullRequests,
} from "@mend/landing";
import { previewFrameAncestors, trustedProxyCidrs, NetworkConfig } from "@mend/network";
import { serveObserved } from "@mend/network/http-observation";
import {
  asSealantUser,
  PersonLayoutPlatform,
  type SealantClients,
  SealantEnv,
  SealantFromEnvLayer,
  ResourceScopes,
  CallerServices,
  WorkspaceRuntimesReport,
} from "@mend/sealant";
import {
  DEFAULT_LOCAL_SSH_LEASE_TTL_MS,
  DEFAULT_LOCAL_TICKET_TTL_MS,
  LocalAttachTickets,
  LocalAttachTicketsPolicy,
  FeatureInterviews,
  FeatureCatalogues,
  FeatureMapMcp,
  ProofCaptures,
  CaptureChannel,
  CaptureGitVerifier,
  CaptureRemotes,
  CaptureSources,
  CaptureDrainPolicy,
  CaptureRuntime,
  CaptureUploadPolicy,
  CaptureSeals,
  ComputePlacement,
  DotfilesCloner,
  FollowUpDelivery,
  ForwardAdapter,
  HarnessLayoutConfig,
  FollowUpLauncher,
  OrganizationExecutor,
  OrganizationExecutorServices,
  ExecutorCallRelay,
  MendRunExecutor,
  ExecutorTransport,
  MendMcp,
  ResourceImageResolver,
  ResourceDatabases,
  ResourceDefinitions,
  ResourcesChannelLayer,
  Resources,
  ResourceTableWrites,
  ResourceTableReads,
  ResourceStatusReads,
  ResourceLoadsChannelLayer,
  ResourceLoads,
  ResourceRemoval,
  ResourceRuntime,
  WorktreeServiceRestarts,
  ProtocolHost,
  ProtocolTurns,
  ReadOnlyPreviewAccessEnforcement,
  ReadOnlyPreviewBudget,
  ReadOnlyPreviewError,
  ReadOnlyPreviews,
  type AccessPolicies,
  AccessPoliciesLayer,
  LaunchExecutorSocketsLayer,
  AccessPolicyEnforcement,
  McpAppRequests,
  ScreenHost,
  Screens,
  ScreenRecorder,
  ScreenWorkerModule,
  ScreenWorkers,
  ServiceHost,
  PageCheckWorker,
  SessionPages,
  SessionEngineLayer as SessionEngineBaseLayer,
  FencedPreservations,
  SessionScopeRegistry,
  ProjectLocalWorktrees,
  SessionChannelNetworkHost,
  SessionChannelRegistry,
  SessionSocketHost,
  SessionRepositoryCapturedLayer,
  SessionRepository,
  SealantPlatformByWorkspaceCreatorLayer,
  WorkspaceCaller,
  WorkspaceGitHooks,
  WorktreeReads,
  type SessionEngineServices,
} from "@mend/sessions";
import { SlackApi } from "@mend/slack/client";
import { SlackSocket } from "@mend/slack/socket";
import {
  AgentBridge,
  BlobProxySigner,
  BlobStore,
  DeploymentConfig,
  DeploymentConfigError,
  DotfilesStore,
  FolderStore,
  MendKeys,
  RawBlobCache,
  SecretCipher,
  GitOpsRunner,
  StoreConfig,
  COLOCATED_STORE_DEPRECATION,
  sessionRuntimeOfferOf,
  type StoreReads,
  StoreRemotes,
  StoreServicesLayer,
  type StoreServices,
  BlobStoreConfig,
  BlobStoreConfigError,
  MendKeysConfig,
  SourcePolicy,
} from "@mend/store";
import { logFailureByName } from "@mend/telemetry";
import { Cause, Clock, Config, Duration, Effect, Layer, Option, Queue, Schema } from "effect";
import { FetchHttpClient, type HttpServerError } from "effect/http";
import type { Migrator, SqlClient, SqlError } from "effect/sql";

import { ProjectAccess } from "./access.ts";
import { Adoptions } from "./adoptions.ts";
import { AutomaticLandingLayer } from "./automatic-landing.ts";
import { budgetMessage, Budgets } from "./budgets.ts";
import { ConnectionRegistry } from "./connections.ts";
import { ConversationImport } from "./conversation-import.ts";
import { EmbedWatch } from "./embed-watch.ts";
import { ErrorDetail } from "./error-boundary.ts";
import { ExposureConfig, type ExposureRefused } from "./exposure.ts";
import { FeatureWorkflows } from "./feature-workflows.ts";
import { GithubIdentity } from "./github-identity.ts";
import { HandoffStart } from "./handoff-start.ts";
import { apiMiddleware } from "./http-middleware.ts";
import { TourRequestsLayer } from "./landing-tours.ts";
import { MachineBoatReport } from "./machine-boat.ts";
import { MemberRemoval } from "./member-removal.ts";
import { NodeRevocationScheduleLayer } from "./node-revocation-schedule.ts";
import { NodeRevoker } from "./node-revocation.ts";
import { OwnerLanding } from "./owner-landing.ts";
import { PageViewTokens } from "./page-view-tokens.ts";
import { PersonalModels } from "./personal-models.ts";
import { PreviewSetupConfig, type PreviewConfigRefused } from "./preview-config.ts";
import type { PreviewListenFailed } from "./preview-gateway.ts";
import { PreviewIdentity } from "./preview-identity.ts";
import { PreviewPreparationLayer } from "./preview-preparation.ts";
import { SlackPreviewReadsLayer } from "./preview-reads.ts";
import { servePreviews } from "./preview-serving.ts";
import { PreviewUrlsLayer } from "./preview-urls.ts";
import { ProjectCreation } from "./project-creation.ts";
import { ProjectPreviews } from "./project-previews.ts";
import { ProjectPullRequests } from "./project-pull-requests.ts";
import { PullRequestAdoptionLayer } from "./pull-request-adoption.ts";
import { QueuedSessions } from "./queued-sessions.ts";
import { RegistrationPolicyLayer } from "./registration-policy.ts";
import { RemoteCredentialCheckLayer } from "./remote-credential-check.ts";
import { Removal, RemovedProjects } from "./removal.ts";
import { type ReviewPassJob, runReviewPass } from "./review-pass-worker.ts";
import { MendApiLayer } from "./routes/api-live.ts";
import { AuthRoutes } from "./routes/auth-routes.ts";
import { ConversationStreamRoutes } from "./routes/conversation-stream.ts";
import { EventsRoutes } from "./routes/events.ts";
import { Gh } from "./routes/github.ts";
import { WorkspaceHostUserNamespacesLayer } from "./routes/machine.ts";
import {
  NODE_WS_MAX_FRAME_BYTES,
  NodeConnectWakeup,
  NodeRelayTargets,
  NodeTransportRoutes,
} from "./routes/node-transport.ts";
import { PreviewAuthRoutes } from "./routes/preview-auth.ts";
import { ProcessLogStreamRoutes } from "./routes/process-log-stream.ts";
import { ServerLogStreamRoutes } from "./routes/server-log-stream.ts";
import { TerminalProjects, UrlBearers } from "./routes/upgrade-tickets.ts";
import { WebSocketRoutes } from "./routes/websocket.ts";
import { ScreenRecorderLayer } from "./screen-recorder.ts";
import { ScreenRtc } from "./screen-rtc.ts";
import { ScreenVideoSource } from "./screen-video-source.ts";
import { ScreenWatch } from "./screen-watch.ts";
import { DopplerApi } from "./services/doppler.ts";
import { GithubApi } from "./services/github-api.ts";
import { HostEnvironment } from "./services/host-environment.ts";
import { JiraApi } from "./services/jira.ts";
import { LinearApi } from "./services/linear.ts";
import { nameSession } from "./session-naming.ts";
import { SessionStart } from "./session-start.ts";
import { SessionStarts } from "./session-starts.ts";
import { SessionSteering } from "./session-steering.ts";
import { SlackReportEventsLayer } from "./slack-report-events.ts";
import { SlackRunner } from "./slack-runner.ts";
import { SlackLinkedMentionWorkerLayer, SlackSocketsLayer } from "./slack-worker.ts";
import { SshKeyRevocationScheduleLayer } from "./ssh-key-revocation-schedule.ts";
import { SshKeyRevoker } from "./ssh-key-revocation.ts";
import { TenancyConfig, type TenancyRefused } from "./tenancy.ts";
import { UnsettledRepositorySweepLayer } from "./unsettled-repository-sweep.ts";
import { WorkspaceLandingLayer } from "./workspace-landing.ts";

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
const BuiltInSettingsLayer: Layer.Layer<never, Config.ConfigError | DeploymentConfigError> =
  Layer.effect(
    BuiltInSettings,
    Effect.gen(function* () {
      const deployment = yield* DeploymentConfig;
      return builtInSettingsFor(sessionRuntimeOfferOf(deployment)?.default ?? null);
    }),
  ).pipe(Layer.provide(DeploymentConfig.layer));

/** Every repository, over the database below them (`DatabaseLayer`). */
const RepositoriesLayer = Layer.mergeAll(
  McpAppsRepo.layer,
  AgentConversationReposLayer,
  SessionHistoryReposLayer,
  ImportedConversationsRepo.layer,
  UserDotfilesRepo.layer,
  UserGitAccessRepo.layer,
  UserGitAuthorRepo.layer,
  HarnessLayoutReposLayer,
  UsersRepo.layer,
  UserEvents.layer,
  EventPublisher.layer,
  HotWorkspacesRepo.layer,
  BoatKeysRepo.layer,
  SessionGitOpsRepo.layer,
  SessionProcessReposLayer,
  ServicesRepo.layer,
  PreviewReposLayer.pipe(Layer.provide(NodeCrypto.layer)),
  PreviewGrantsRepo.layer,
  ScreensRepo.layer,
  PreviewPreparationsRepo.layer,
  ServiceForwardsRepo.layer,
  ServiceObservationsRepo.layer,
  SetupRunsRepo.layer,
  SessionRunsRepo.layer,
  CheckpointsRepo.layer,
  ComputePlacementRepo.layer,
  FencedNodePreservationsRepo.layer,
  AccessPoliciesRepo.layer,
  AuditEventsRepo.layer,
  SessionControlEventsRepo.layer,
  SessionSharedControlRepo.layer,
  FoldersRepo.layer,
  OrganizationReposLayer,
  // A new organization's row copies the server's image, the built-in one until an operator saves.
  OrganizationSettingsRepo.layer.pipe(Layer.provide(BuiltInSettingsLayer)),
  InstanceRolesRepo.layer,
  ProjectReposLayer,
  ProjectRepositories.layer,
  ProjectClusterBindingsRepo.layer,
  ProjectEnvironmentRepo.layer,
  ProjectMountsRepo.layer,
  ProjectLinksRepo.layer,
  ProjectSecretsRepo.layer,
  ProjectServiceRecipesRepo.layer,
  ResourceArchivesRepo.layer,
  ResourcesRepo.layer,
  ResourceOwnDatabasesRepo.layer,
  ResourceOwnDatabasesRepo.layer,
  ResourceLoadsRepo.layer,
  SessionRepositoriesRepo.layer,
  SettingsRepo.layer.pipe(Layer.provide(BuiltInSettingsLayer)),
  SkillsRepo.layer,
  SlackInstallsRepo.layer,
  SlackLinksRepo.layer,
  SlackDefaultsRepo.layer,
  SlackThreadsRepo.layer,
  SlackProofDeliveriesRepo.layer,
  SlackEventClaimsRepo.layer,
  InferenceCallsRepo.layer,
  FollowUpsRepo.layer,
  ReviewCommentsRepo.layer,
  ReviewSlicesRepo.layer,
  WorktreeChangesRepo.layer,
  WorktreesRepo.layer,
  WorktreeSets.layer,
  ProjectLocalWorktreesRepo.layer,
  RemovalFencesRepo.layer,
  NotificationSettingsRepo.layer,
  SessionInboxMarksRepo.layer,
  QueuedSessionsRepo.layer,
  SessionStartsRepo.layer,
  UserAgentLoginsRepo.layer,
  MessageSettingsRepo.layer,
  SettleSettingsRepo.layer,
  PersonSettingsRepo.layer,
  SessionDefaultsRepo.layer,
  PiProfilesRepo.layer,
  AgentMemoryReposLayer,
  SecretFilesRepo.layer,
  SavedLayoutsRepo.layer,
  McpServersRepo.layer,
  DopplerRepo.layer,
  JiraRepo.layer,
  LinearRepo.layer,
  FeatureCatalogueRepo.layer,
  GithubLoginsRepo.layer,
  ExecutorReposLayer,
  ExecutorInstancesRepo.layer,
  NodeRevocationsRepo.layer,
  SshKeyRevocationsRepo.layer,
  HarnessModelsRepo.layer,
  PushDevicesRepo.layer,
  DevicesRepo.layer,
  AccessKeysRepo.layer,
  ChangeToursRepo.layer,
  ChangeLandingsRepo.layer,
  ChangePassesRepo.layer,
  ReferencesRepo.layer,
  IssuesRepo.layer,
  ChangesRepo.layer,
  RunsRepo.layer,
  BriefsRepo.layer,
  BriefCommentsRepo.layer,
  SessionReposLayer,
  SessionChannelTokensRepo.layer,
  SessionPagesRepo.layer,
  ProofArtifactsRepo.layer,
  PullRequestProofUploadsRepo.layer,
  UpgradeTicketsRepo.layer,
  SessionEmbedsRepo.layer,
);

/**
 * Postgres: Mend's pool and the Drizzle client over it, migrated before either is handed out.
 * The bottom tier of every mode's graph: the repositories and every adapter that queries the
 * database itself (the capture store's pointers, the engine lease, the job queue, the events bus)
 * name it in their own types, and nothing else above can reach it.
 */
const DatabaseLayer: Layer.Layer<
  MendDB | PgClient.PgClient | SqlClient.SqlClient,
  Config.ConfigError | DeploymentConfigError | SqlError.SqlError | Migrator.MigrationError
> = Layer.mergeAll(PgLayer, MendDB.layer.pipe(Layer.provide(PgLayer))).pipe(
  // Migration 0230 copies the server's built-in image, which depends on its runtime.
  Layer.provide(MigratorLayer.pipe(Layer.provide(BuiltInSettingsLayer), Layer.provide(PgLayer))),
);

// ─── The central store (host-side git) + the session engine over it ────────
// One instance each: the API handlers and the worker share them (memoized —
// same layer reference, provided once at the root).
const StoreLayer = StoreServicesLayer.pipe(Layer.provide(StoreConfig.layer));
// The per-user dotfiles store shares the same root (bare git repos under _dotfiles/).
const DotfilesStoreLayer: Layer.Layer<DotfilesStore, Config.ConfigError> = DotfilesStore.layer.pipe(
  Layer.provide(StoreConfig.layer),
);
// Organization folders share it too (_organizations/<id>/folders/).
const FolderStoreLayer: Layer.Layer<FolderStore, Config.ConfigError> = FolderStore.layer.pipe(
  Layer.provide(StoreConfig.layer),
);
const KeysLayer: Layer.Layer<MendKeys, Config.ConfigError> = MendKeys.layer.pipe(
  Layer.provide(MendKeysConfig.layer),
);
// Project secrets are sealed at rest with a key beside the deploy key (secrets.key, 0600).
const SecretCipherLayer: Layer.Layer<SecretCipher, Config.ConfigError> = SecretCipher.layer.pipe(
  Layer.provide(MendKeysConfig.layer),
);
// One bridge instance: the WS route attaches signers, the API and engine ask it.
const BridgeLayer: Layer.Layer<AgentBridge, Config.ConfigError> = AgentBridge.layer.pipe(
  Layer.provide(MendKeysConfig.layer),
);
const ServiceHostLayer = ServiceHost.layer.pipe(Layer.provide(ForwardAdapter.layer));
// The processes this server hosts and what is said into their conversations: two services over
// one map of hosted processes, which both layers build once in this graph.
const ProtocolHostLayer = Layer.mergeAll(ProtocolHost.layer, ProtocolTurns.layer);
const McpAppRequestsLayer = McpAppRequests.layer.pipe(Layer.provide(ProtocolHostLayer));
// The session channel (docs/KUBERNETES.md): one registry shared by the per-session socket host
// and the optional network listener; the deployment mode decides whether sockets are created.
const SessionChannelRegistryLayer = SessionChannelRegistry.layer;
const SessionSocketHostLayer = SessionSocketHost.layer.pipe(
  Layer.provide(StoreConfig.layer),
  Layer.provide(DeploymentConfig.layer),
  Layer.provide(SessionChannelRegistryLayer),
);
const SessionChannelNetworkLayer = SessionChannelNetworkHost.layerWithBlobProxy.pipe(
  Layer.provide(DeploymentConfig.layer),
  Layer.provide(SessionChannelRegistryLayer),
  Layer.provide(BlobStoreConfig.layer),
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
const ScreensLayer = Screens.layer.pipe(
  Layer.provide(ScreenHost.layer),
  Layer.provide(
    ScreenWorkers.layer.pipe(Layer.provide(Layer.succeed(ScreenWorkerModule, SCREEN_WORKER))),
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
const SessionPagesLayer = SessionPages.layer.pipe(
  Layer.provide(Layer.succeed(PageCheckWorker, PAGE_CHECK_WORKER)),
);
// The feature map's tools, for both MCP servers below. An interview asks its questions in the
// conversations this server hosts.
const FeatureMapToolServicesLayer: Layer.Layer<
  FeatureMapMcp | FeatureInterviews | FeatureCatalogues,
  never,
  | FeatureCatalogueRepo
  | ProjectsRepo
  | StoreReads
  | ProjectSettingsRepo
  | SessionsRepo
  | WorktreesRepo
  | ConversationRequestsRepo
  | Layer.Services<typeof ProtocolHostLayer>
> = Layer.mergeAll(
  FeatureMapMcp.layer,
  FeatureCatalogues.layer,
  FeatureInterviews.layer.pipe(Layer.provide(ProtocolHostLayer)),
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
  | SessionsRepo
  | WorktreesRepo
  | ProjectSettingsRepo
  | Layer.Services<typeof FeatureMapToolServicesLayer>
> = MendMcp.layer.pipe(
  Layer.provide(SessionPagesLayer),
  Layer.provide(ProofCaptures.layer),
  Layer.provide(FeatureMapToolServicesLayer),
  Layer.provide(SessionChannelRegistryLayer),
);
// A worker-only process builds no `Screens`, and still serves the channel of every session it
// launches or resumes: its screen tools say where screens are driven.
const MendMcpWorkerLayer: Layer.Layer<
  MendMcp,
  Config.ConfigError,
  | SessionPagesRepo
  | ExecutorCallRelay
  | AccessPolicies
  | SessionsRepo
  | WorktreesRepo
  | ProjectSettingsRepo
  | Layer.Services<typeof FeatureMapToolServicesLayer>
> = MendMcp.layerWithoutScreens.pipe(
  Layer.provide(SessionPagesLayer),
  Layer.provide(FeatureMapToolServicesLayer),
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
const LocalAttachTicketsLayer = LocalAttachTickets.layer.pipe(
  Layer.provide(
    Layer.succeed(LocalAttachTicketsPolicy, {
      enabled: true,
      ticketTtlMs: DEFAULT_LOCAL_TICKET_TTL_MS,
      sshLeaseTtlMs: DEFAULT_LOCAL_SSH_LEASE_TTL_MS,
    }),
  ),
);
const SessionEngineLayer = SessionEngineBaseLayer.pipe(
  Layer.provide(EngineLeaseLayer),
  Layer.provide(LocalAttachTicketsLayer),
  // docs/adr/0002, "Stop drains, then terminates": MEND_CAPTURE_DRAIN_STALL_SECONDS,
  // MEND_EXECUTOR_MAX_SECONDS and the planning margins.
  Layer.provide(CaptureDrainPolicy.layer),
  Layer.provide(ProtocolHostLayer),
  Layer.provide(SessionSocketHostLayer),
  Layer.provide(DotfilesStoreLayer),
  Layer.provide(DeploymentConfig.layer),
  // Whether this host's kernel lets workspaces' Docker services start: a launch on one that
  // refuses fails before it builds (the machine view's `userNamespaces`, read the same way).
  Layer.provide(WorkspaceHostUserNamespacesLayer),
  Layer.provide(PreviewUrlsLayer.pipe(Layer.provide(PreviewSetupConfig.layer))),
);
// The capture store (docs/adr/0002-session-capture-store.md): the bucket and the git runner
// over it, plus the pointer repositories. Built for every install except one that opted back
// into the deprecated co-located store. The runner is given the same bucket const the layers
// above read, so both are one bucket.
const BlobStoreLayer = BlobStore.layerWithProxy.pipe(Layer.provide(BlobStoreConfig.layer));
const CaptureStoreLayer: Layer.Layer<
  | BlobStore
  | GitOpsRunner
  | CaptureChainsRepo
  | CaptureSealsRepo
  | CaptureSummariesRepo
  | CaptureUploadAuthorityRepo
  | CaptureRetentionRepo
  | StoreRefsRepo,
  Config.ConfigError | BlobStoreConfigError,
  StoreServices | StoreConfig | MendDB | PgClient.PgClient | BlobProxySigner
> = Layer.mergeAll(
  BlobStoreLayer,
  GitOpsRunner.layer.pipe(Layer.provide(BlobStoreLayer)),
  CaptureStoreReposLayer,
  StoreRefsRepo.layer,
);
// A project's resources on Sealant (docs/adr/0019): every launch prepares them, and the routes and
// every session's channel act on the same runtime.
const ResourceScopesLayer = ResourceScopes.layer.pipe(Layer.provide(SealantEnv.layer));
const ResourceRuntimeLayer = ResourceRuntime.layer.pipe(
  Layer.provide(Layer.merge(ResourceImageResolver.layer, ResourceScopesLayer)),
);
// A Postgres resource's databases, on the same scopes; only a person's resource acts reach them.
const ResourceDatabasesLayer = ResourceDatabases.layer.pipe(Layer.provide(ResourceScopesLayer));
const FollowUpLauncherLayer = FollowUpLauncher.layer.pipe(Layer.provide(SessionEngineLayer));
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
  PullRequestWorkspacesLayer,
  PullRequests.layer.pipe(Layer.provide(PullRequestWorkspacesLayer)),
);
const FollowUpDeliveryLayer = FollowUpDelivery.layer.pipe(Layer.provide(FollowUpLauncherLayer));

// ─── HTTP: the API contract + auth + data planes on one port ───────────────
/**
 * The port the API listens on: 0 to 65535, 0 asking the system for a free one. A malformed PORT
 * refuses to start; only an unset one takes 3101.
 */
export const ServerPort: Config.Config<number> = Config.schema(
  Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65535 })),
  "PORT",
).pipe(Config.withDefault(3101));

const NodeRelayTargetsLayer: Layer.Layer<
  never,
  never,
  DeploymentConfig | BlobStoreConfig | Budgets
> = Layer.effect(
  NodeRelayTargets,
  Effect.gen(function* () {
    const deployment = yield* DeploymentConfig;
    const blobConfig = yield* BlobStoreConfig;
    const budgets = yield* Budgets;
    let sessionChannelBaseUrl: string | null = null;
    if (deployment.sessionEndpoint !== undefined && deployment.sessionEndpoint.tls === undefined) {
      const listenPort = deployment.sessionEndpoint.listen.split(":").pop();
      if (listenPort !== undefined && /^\d+$/.test(listenPort)) {
        sessionChannelBaseUrl = `http://127.0.0.1:${listenPort}`;
      }
    }
    let storageBaseUrl: string | null = null;
    let storageHostHeader: string | null = null;
    if (blobConfig.target.kind === "s3" && blobConfig.target.endpoint !== undefined) {
      storageBaseUrl = blobConfig.target.endpoint.replace(/\/+$/, "");
      try {
        storageHostHeader = new URL(blobConfig.publicUrl ?? blobConfig.target.endpoint).host;
      } catch {
        storageBaseUrl = null;
        storageHostHeader = null;
      }
    }
    return {
      sessionChannelBaseUrl,
      storageBaseUrl,
      storageHostHeader,
      maxBodyBytes: budgets.limits.bundleBytes,
    };
  }),
);

const ServerLayer = Layer.unwrap(
  Effect.gen(function* () {
    const port = yield* ServerPort;
    const network = yield* NetworkConfig;
    const budgets = yield* Budgets;
    const trustedProxies = yield* trustedProxyCidrs;
    const errorDetail = yield* ErrorDetail;
    const { setup: previews } = yield* PreviewSetupConfig;
    const router = serveObserved(
      Layer.mergeAll(
        MendApiLayer,
        AuthRoutes,
        EventsRoutes,
        ConversationStreamRoutes,
        ProcessLogStreamRoutes,
        ServerLogStreamRoutes,
        WebSocketRoutes,
        NodeTransportRoutes,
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
      Layer.provide(NodeRelayTargetsLayer.pipe(Layer.provide(BlobStoreConfig.layer))),
      Layer.provide(McpAppRequestsLayer),
      Layer.provide(ProjectCreation.layer),
      Layer.provide(PullRequestWorkspacesLayer),
      // Sessions started while their project still clones wait on this process's adoptions, and
      // start through the same SessionStart as every other session.
      Layer.provide(QueuedSessions.layer),
      // A start from a client makes and launches its session in one request, past the request
      // (SLNT-1239), through the same SessionStart.
      Layer.provide(FeatureWorkflows),
      Layer.provide(SessionStarts.layer),
      // The adoptions this process runs, read while they clone (GET /adoptions/:id).
      Layer.provide(Adoptions.layer),
      // Who may watch a screen, and which viewers are open: one for the routes and the socket.
      Layer.provide(ScreenRtc.layer),
      Layer.provide(ScreenWatch.layer),
      // Which embed grants' streams stand (docs/adr/0031): one for the events route.
      Layer.provide(EmbedWatch.layerNoDeps),
      // The machine view reads the host's user namespaces as the session engine does.
      Layer.provide(WorkspaceHostUserNamespacesLayer),
      Layer.provide(SealantEnv.layer),
      Layer.provide(
        NodeHttpServer.layer(createServer, {
          port,
          websocket: {
            maxPayload: Math.max(NODE_WS_MAX_FRAME_BYTES, budgets.limits.frameBytes),
          },
        }),
      ),
    );
    const served = servePreviews(router, {
      setup: previews,
      appUrl: network.appUrl,
      trustedProxies,
      frameAncestors: previewFrameAncestors(network),
      identity: PreviewIdentity.layer,
    }).pipe(
      // Removing a member revokes, closes their connections on every process, stops their sessions.
      Layer.provide(
        MemberRemoval.layer.pipe(
          Layer.provide(SshKeyRevoker.layer),
          Layer.provide(NodeRevoker.layer),
          Layer.provide(MemberRevocationsRepo.layer),
        ),
      ),
      Layer.provide(ConnectionRegistry.layer),
      // One LISTEN per process, fanned out to every SSE stream; under MEND_MODE=all the worker's
      // event workers share it (one memoized layer).
      Layer.provide(EventBus.layer),
    );
    // The process that creates projects decides the repositories a crash left unclaimed.
    return Layer.merge(served, UnsettledRepositorySweepLayer);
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

/** The inference job workers: a failed handler, typed or not, fails into the engine's retry. */
const InferenceWorkersLayer = Layer.effectDiscard(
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
        Effect.catch((error) =>
          Effect.logWarning("landing: the pull request did not gain its tour", error).pipe(
            Effect.annotateLogs({ changeId }),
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
        ),
      REVIEW_PASS_WORK,
    );
    yield* jobs.work(
      "suggest-change",
      (payload) =>
        decodeSuggestChangeJob(payload).pipe(
          Effect.flatMap((job) => recorded("suggest", job, suggester.suggest(job))),
        ),
      REVIEW_PASS_WORK,
    );
    yield* jobs.work("brief", (payload) =>
      decodeCompileBriefJob(payload).pipe(Effect.flatMap((job) => compiler.compile(job))),
    );
    yield* jobs.work("failure-brief", (payload) =>
      decodeSummarizeFailureJob(payload).pipe(Effect.flatMap((job) => summarizer.summarize(job))),
    );
    yield* jobs.work("route-comment", (payload) =>
      decodeRouteCommentJob(payload).pipe(Effect.flatMap((job) => router.route(job))),
    );
    // Session auto-naming (`session-naming.ts`): a job with the prompt inline (a composed start)
    // names at once; one without reads the first message from Mend's record, else polls the
    // harness's transcript, retried until the first prompt exists.
    const naming = yield* capturedServices<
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
      ),
    );
  }),
);

/**
 * Slack (docs/adr/0006-slack.md): a Socket Mode connection per install, and the mention that
 * waited for a link. One runner serves both, and starts sessions through SessionStart.
 */
const SlackWorkerLayer = Layer.mergeAll(
  SlackSocketsLayer,
  SlackLinkedMentionWorkerLayer,
  SlackProofWorkerLayer,
).pipe(Layer.provide(SlackRunner.layer), Layer.provide(SlackSocket.layer));

const WorkerLayer = Layer.mergeAll(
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
  InferenceWorkersLayer,
  // Constructing the engine resumes supervision of unsettled sessions.
  SessionEngineLayer,
  // Pushes to registered phones when a session settles or waits on the user.
  SessionNotifierLayer.pipe(
    Layer.provide(ExpoPushSenderLayer.pipe(Layer.provide(FetchHttpClient.layer))),
  ),
  // Mentions of Mend in Slack start sessions as the linked person.
  SlackWorkerLayer,
  // Sessions started from Slack report into their thread: status, reactions, agent messages.
  SlackReportEventsLayer,
  // Lands a change when a turn completes and automatic landing is on (docs/adr/0007-landing.md).
  AutomaticLandingLayer,
  // Prepares a preview of the change when a turn ends.
  PreviewPreparationLayer,
  // Adopts a pull request the agent opened itself, after its push and when its turn ends.
  PullRequestAdoptionLayer,
  // Names the stores whose git config has a login, a token or an include: refused until fixed.
  RemoteCredentialCheckLayer,
  // Answers `mend land` inside a workspace: the change's owner's landing, as the Land panel's.
  WorkspaceLandingLayer,
  // Queues tour + suggestion passes at settle, per the automation cascade.
  ReviewPrepLayer,
  // Capture mode (ADR-0002 "Review", "Retention"): the observed pass over posted summaries,
  // and the hourly retention sweep. Both are inert under the co-located store.
  SummaryObserveWorkerLayer.pipe(Layer.provide(SummaryObserver.layer)),
  CaptureRetentionScheduleLayer.pipe(Layer.provide(CaptureRetention.layer)),
  // Archives a removed member's workspace SSH keys the platform did not take at removal, until
  // none of theirs is active (docs/WORKSPACE-SSH.md).
  SshKeyRevocationScheduleLayer.pipe(Layer.provide(SshKeyRevoker.layer)),
  // Revokes a removed member's paired compute nodes that Sealant did not take at removal, until
  // none matching is active (ADR 0030 Section 3).
  NodeRevocationScheduleLayer.pipe(Layer.provide(NodeRevoker.layer)),
  // Stops a protocol agent idle past MEND_PROTOCOL_IDLE_STOP_MINUTES, once across workers.
  ProtocolIdleStopScheduleLayer.pipe(Layer.provide(ProtocolIdleStop.layer)),
  // On Boat, stops a terminal session whose terminals have been quiet as long, the same way.
  TerminalIdleStopScheduleLayer.pipe(Layer.provide(TerminalIdleStop.layer)),
  // The Mend-controlled install that feeds the per-project dependency cache (decision 9).
  DependencyInstallWorkerLayer.pipe(
    Layer.provide(DependencyInstaller.layer.pipe(Layer.provide(InstallRunner.layer))),
  ),
).pipe(
  // Every worker that hears events is on the process's events bus (shared with the HTTP half
  // under MEND_MODE=all): one LISTEN per process, which reconnects after the database drops and
  // tells each subscriber to `resync`. A LISTEN of a worker's own pinned a pool connection, and
  // ended that worker for good when its connection dropped.
  Layer.provide(EventBus.layer),
  Layer.provide(Dispatcher.layer),
  Layer.provide(BriefCompiler.layer),
  Layer.provide(FailureSummarizer.layer),
  Layer.provide(CommentRouter.layer),
  Layer.provide(ChangeReader.layer),
  Layer.provide(TourComposer.layer),
  Layer.provide(ChangeSuggester.layer),
  // The Slack reporter, which the bus subscription and the Slack runner both ask to report.
  Layer.provide(SlackReports.layer.pipe(Layer.provide(SlackPreviewReadsLayer))),
  // The session namer, the Slack runner's reading of a thread for its project, and the reading
  // of a request's intent that automatic landing asks for.
  Layer.provide(
    Layer.mergeAll(SessionNamer.layer, ThreadProjectReader.layer, RequestIntentReader.layer),
  ),
  // Landing as a session's owner, for automatic landing and Slack's "Push and open pull request".
  Layer.provide(OwnerLanding.layer),
  Layer.provide(liveToolsLayer),
  // start_run: the one tool that reaches the run machinery.
  Layer.provide(startRunToolLayer),
  // Inference runs on the user's Sealant-connected subscriptions — Mend ships no model keys.
  Layer.provide(sealantProviderLayer),
  Layer.provide(RunStarter.layer),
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
  AccessPoliciesLayer,
  LaunchExecutorSocketsLayer.pipe(
    Layer.provide(Layer.merge(SessionChannelRegistryLayer, BlobStoreConfig.layer)),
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
  StoreLayer,
  StoreConfig.layer,
  DotfilesStoreLayer,
  FolderStoreLayer,
  KeysLayer,
  BridgeLayer,
  Gh.layer,
  HostEnvironment.layer,
);

/**
 * One Sealant client per user, provisioned on first use (docs/SEALANT-IDENTITY.md), and every
 * call about a workspace made as the person who created it, for whoever may work in it
 * (`WorkspaceCaller`): a second person's join reaches the holder's executor. What each runtime
 * supports is read from sealant and kept a minute (SLNT-795). Tiers, top down: the client by
 * workspace creator reads the caller, which reads the report, which reads the clients.
 */
const SealantClientsLayer = SealantFromEnvLayer.pipe(Layer.provide(SealantIdentityStoreLayer));

/** Where this instance answers, and the forwards and Services it runs for workspaces. */
const NetworkLayer = Layer.mergeAll(NetworkConfig.layer, ForwardAdapter.layer, ServiceHostLayer);

/**
 * Who a request is (better-auth, under the registration policy), and the integrations that act
 * for people: the organization's Executor, Slack's Web API (which the Slack routes check tokens
 * against and the Slack runner and reporter talk through, docs/adr/0006-slack.md), Doppler and
 * GitHub, over the executor identity and the sealed secrets.
 */
const IdentityLayer = Layer.mergeAll(
  Auth.layer.pipe(Layer.provide(RegistrationPolicyLayer)),
  Layer.mergeAll(
    Layer.mergeAll(
      OrganizationExecutor.layer,
      OrganizationExecutorServices.layer,
      ExecutorCallRelay.layer,
    ).pipe(
      Layer.provide(
        MendRunExecutor.layer.pipe(
          Layer.provide(CallerServices.layer.pipe(Layer.provide(SealantEnv.layer))),
          Layer.provide(StoreConfig.layer),
        ),
      ),
      Layer.provide(ExecutorTransport.layer),
    ),
    SlackApi.layer,
    DopplerApi.layer,
    JiraApi.layer,
    LinearApi.layer,
    GithubApi.layer,
  ),
);

/**
 * Deployment facts, the source policy (which git remotes Mend may reach, for the routes and the
 * engine), the dotfiles cloner (whose git access a dotfiles clone uses, for the save probe and
 * the launch), and per-person harness homes (docs/adr/0016): `MEND_HARNESS_LAYOUT` and the
 * platform's person-layout surface, passed through to sealant's SDK.
 */
const DeploymentLayer = Layer.mergeAll(
  DeploymentConfig.layer,
  BlobProxySigner.layer.pipe(Layer.provide(DeploymentConfig.layer)),
  SourcePolicy.layer,
  DotfilesCloner.layer,
  HarnessLayoutConfig.layer,
  PersonLayoutPlatform.layer,
);

/**
 * Everything beneath the session engine, the same in every mode, provided to `upper` tier by tier
 * from the top down: deployment and identity (over the executor identity and the sealed secrets),
 * the network, sealant, the data and the host, the repositories, and the database at the bottom.
 */
const overPlatform = <A, E, R>(upper: Layer.Layer<A, E, R>) =>
  upper.pipe(
    Layer.provide(Layer.merge(DeploymentLayer, IdentityLayer)),
    Layer.provide(ExecutorIdentity.layer),
    Layer.provide(SecretCipherLayer),
    Layer.provide(NetworkLayer),
    Layer.provide(SealantPlatformByWorkspaceCreatorLayer),
    Layer.provide(WorkspaceCaller.layer),
    Layer.provide(WorkspaceRuntimesReport.layer),
    Layer.provide(PersonalModels),
    Layer.provide(SealantClientsLayer),
    Layer.provide(Layer.merge(DataLayer, HostLayer)),
    Layer.provide(RepositoriesLayer),
    Layer.provide(DatabaseLayer),
  );

// ─── The application, by store kind and mode ───────────────────────────────

/** Which halves this process runs (`web` predates the api/web split: HTTP, no workers). */
export type MendMode = "all" | "api" | "worker";

/**
 * MEND_MODE, read once: by the root and by telemetry's service name. Unset, it is `all`; a value
 * that names no mode (`workr`) refuses to start, rather than running every half unasked.
 */
export const MendModeConfig: Config.Config<MendMode> = Config.schema(
  Schema.Literals(["all", "api", "worker", "web"]),
  "MEND_MODE",
).pipe(
  Config.withDefault("all" as const),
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
  | DeploymentConfigError
  | BlobStoreConfigError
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
  | EngineLeaseHeldError
  | JobRunnerStartError
  | JobWorkerError;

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
    Layer.provide(StoreLayer),
    Layer.provide(StoreConfig.layer),
  );
  // The capture channel (routes + register hub) and the engine's view of the capture store.
  // Register and plan verify git sections on the runner (`CaptureGitVerifier.layer`). Folders and
  // references travel with the plan, since a captured workspace binds no host path.
  const captureSources = CaptureSources.layer.pipe(Layer.provide(captureStore));
  const captureChannel = CaptureChannel.layer.pipe(
    Layer.provide(CaptureGitVerifier.layer.pipe(Layer.provide(captureStore))),
    Layer.provide(captureStore),
    Layer.provide(CaptureUploadPolicy.layer),
    Layer.provide(captureSources),
    // A captured repository is built by sealantd and has no remotes until the plan names them.
    Layer.provide(CaptureRemotes.layer),
  );
  // The store's sealed record of a completed final flush (cross-repo decision 1): with a
  // `complete: true` Mend observed itself, the only evidence the engine reads as saved — and
  // only while nothing the bucket could still replace underlies it (review 2026-09-28 (7) #8).
  // The capture runtime carries it; with the store off there is none to read.
  const captureRuntime = captured
    ? CaptureRuntime.layer.pipe(
        Layer.provide(captureChannel),
        Layer.provide(CaptureSeals.layer.pipe(Layer.provide(captureStore))),
        Layer.provide(captureStore),
      )
    : CaptureRuntime.layerOff;
  // The authority and the reads, by store kind: a directory beside Mend, or the chain head.
  const sessionRepository = captured
    ? SessionRepositoryCapturedLayer.pipe(
        Layer.provide(captureChannel),
        Layer.provide(captureStore),
        Layer.provide(StoreLayer),
      )
    : SessionRepository.layerLocal.pipe(Layer.provide(StoreLayer));
  // Only the API serves raw file reads: it keeps its own unpack cache under the store root, and
  // a worker-only process keeps none, so no two processes share one.
  const rawBlobCache: Layer.Layer<RawBlobCache, Config.ConfigError> =
    mode === "worker"
      ? RawBlobCache.layerOff
      : RawBlobCache.layer.pipe(Layer.provide(StoreConfig.layer));
  const capturedReads = WorktreeReads.layerCaptured.pipe(
    Layer.provide(captureStore),
    Layer.provide(StoreLayer),
    Layer.provide(rawBlobCache),
  );
  const colocatedReads = WorktreeReads.layerColocated.pipe(
    Layer.provide(StoreLayer),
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
  > = captured
    ? LandingGitCapturedLayer.pipe(Layer.provide(captureStore))
    : LandingGitColocatedLayer;
  // Landing, and the worker's description of a pull request once its tour completes. Both read
  // the pull request step and the git half, a tier of their own beneath (`LandingStepsLayer`).
  const landing = Layer.mergeAll(
    Landing.layer.pipe(Layer.provide(TourRequestsLayer)),
    LandingPullRequests.layer,
    LandingDescriptions.layer,
  );
  /** What landing reads, and the routes too: the pull request step and the git half. */
  const LandingStepsLayer = Layer.merge(PullRequestsLayer, landingGit);

  // What this mode serves. The one Screens goes to the routes that watch and take over screens
  // and to Mend's MCP server; a worker-only process builds none.
  const screens = ScreensLayer.pipe(Layer.provide(captureStore));
  const video = ScreenVideoSource.layer.pipe(Layer.provide(ScreenHost.layer));
  const recorder = ScreenRecorderLayer.pipe(Layer.provide(video));
  const served = Layer.mergeAll(
    ServerLayer,
    MendMcpLayer,
    Layer.effectDiscard(Effect.flatMap(ExecutorIdentity, (identity) => identity.listen)),
  ).pipe(Layer.provide(recorder), Layer.provide(video), Layer.provide(screens));
  const halves =
    mode === "api"
      ? served
      : mode === "worker"
        ? Layer.merge(WorkerLayer, MendMcpWorkerLayer)
        : Layer.mergeAll(served, WorkerLayer);
  const ServingLayer = Layer.mergeAll(
    halves,
    SessionChannelNetworkLayer,
    ResourcesChannelLayer.pipe(Layer.provide(SessionChannelRegistryLayer)),
    ResourceLoadsChannelLayer.pipe(Layer.provide(SessionChannelRegistryLayer)),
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
    SessionStart.layer,
    SessionSteering.layer,
    ProjectPullRequests.layer.pipe(Layer.provide(PullRequestWorkspacesLayer)),
    landing,
    HandoffStart.layer.pipe(Layer.provide(captureStore)),
    ConversationImport.layer,
    ResourceLoads.layer.pipe(Layer.provide(ResourceScopesLayer)),
    // The routes write a project's resource table as the runtime does, through one writer.
    Layer.mergeAll(
      ResourceTableWrites.layer,
      Resources.layer.pipe(Layer.provide(ResourceDatabasesLayer)),
      ResourceDefinitions.layer.pipe(Layer.provide(ResourceTableWrites.layer)),
    ).pipe(Layer.provide(Layer.merge(ResourceImageResolver.layer, WorktreeServiceRestarts.layer))),
    Layer.mergeAll(Removal.layer, RemovedProjects.layer).pipe(
      Layer.provide(landingGit),
      Layer.provide(ResourceRemoval.layer.pipe(Layer.provide(ResourceScopesLayer))),
    ),
    TerminalProjects.layer,
    // Single-use loopback attach tickets for paired-PC sessions (ADR 0030 §7, A27 explicit opt-in).
    LocalAttachTicketsLayer,
    // The routes read a project's local worktrees as its previews do, from one service.
    ProjectLocalWorktrees.layer,
    ProjectPreviews.layer.pipe(Layer.provide(ProjectLocalWorktrees.layer)),
    AccessPolicyEnforcement.layer.pipe(
      Layer.provide(
        Layer.effect(
          ReadOnlyPreviewAccessEnforcement,
          Effect.map(ReadOnlyPreviews, (ro) => ({
            stopForWorktree: ro.stopWorktreeForAccessPolicy,
            withWorktreePolicyLock: ro.withWorktreePolicyLock,
          })),
        ),
      ),
    ),
  );

  /**
   * Who may see what (docs/adr/0003), whose GitHub identity calls to GitHub may use, and the
   * machine view's Boat facts for the operator (SLNT-799).
   */
  const AccessLayer = Layer.mergeAll(
    ProjectAccess.layer,
    GithubIdentity.layer,
    MachineBoatReport.layer.pipe(Layer.provide(BlobStoreConfig.layer)),
  );

  /**
   * The instance's gates and limits. MEND_TENANCY refuses to build (so nothing serves) when the
   * mode may not run here; MEND_EXPOSURE (`ExposureConfig.layer`, the tier above these) refuses to
   * build a `public` instance while an observable gate item is open. It reads these settings, and
   * they reach it and everything above.
   */
  const SettingsLayer = Layer.mergeAll(
    TenancyConfig.layer,
    Budgets.layer,
    UrlBearers.layer,
    ErrorDetail.layer,
    PreviewSetupConfig.layer,
    PageViewTokens.layer,
  );

  /**
   * The store kind's adapters: authority, reads, capture runtime. The workspace git hooks ride
   * here, below the engine that reports into them and the worker that registers what runs, so
   * both hold the same one.
   */
  const StoreKindLayer = Layer.mergeAll(
    ResourceTableReads.layer.pipe(Layer.provide(Layer.merge(sessionRepository, worktreeReads))),
    sessionRepository,
    worktreeReads,
    captureRuntime,
    captureStore,
    WorkspaceGitHooks.layer,
  );

  // The process serves: nothing above it reads a service of its own, so what it builds stays
  // inside it. Each tier is provided to every tier above it, top down.
  return overPlatform(
    Layer.empty.pipe(
      Layer.provide(ServingLayer),
      Layer.provide(SessionServicesLayer),
      Layer.provide(LandingStepsLayer),
      Layer.provide(AccessLayer),
      Layer.provide(ExposureConfig.layer),
      Layer.provide(SettingsLayer),
      // The job queue, shared by the API (enqueue on comment) and the workers (one instance),
      // and over it the proof artifacts that queue their Slack delivery.
      Layer.provide(ProofArtifactsWithSlackDeliveryLayer),
      Layer.provide(JobRunner.layer),
      // Follow-up delivery owns persistence → process acceptance → correlation.
      Layer.provide(FollowUpDeliveryLayer),
      // The session engine and the store serve both the API handlers and the worker; the resource
      // runtime under it serves the routes too, as one. So does each session's live scope
      // (`SessionScopeRegistry`): the engine provides the same layer, so both hold one registry.
      Layer.provide(
        ReadOnlyPreviews.layer.pipe(
          Layer.provide(
            Layer.merge(
              SessionChannelRegistryLayer,
              Layer.effect(
                ReadOnlyPreviewBudget,
                Effect.gen(function* () {
                  const budgets = yield* Budgets;
                  const clock = yield* Clock.Clock;
                  return {
                    claim: (ownerUserId) =>
                      Effect.gen(function* () {
                        const { limits } = budgets;
                        const wait = budgets.previewStarts.take(
                          ownerUserId,
                          limits.accountPreviewStartsPerMinute,
                          clock.currentTimeMillisUnsafe(),
                        );
                        if (wait !== null) {
                          return yield* new ReadOnlyPreviewError({
                            code: "rate-limited",
                            budget: "accountPreviewStartsPerMinute",
                            limit: limits.accountPreviewStartsPerMinute,
                            retryAfterSeconds: wait,
                            message: budgetMessage(
                              "accountPreviewStartsPerMinute",
                              limits.accountPreviewStartsPerMinute,
                            ),
                          });
                        }
                        if (!(yield* budgets.previewStartSlot(ownerUserId))) {
                          return yield* new ReadOnlyPreviewError({
                            code: "rate-limited",
                            budget: "accountPreviewStartsInFlight",
                            limit: limits.accountPreviewStartsInFlight,
                            retryAfterSeconds: 5,
                            message: budgetMessage(
                              "accountPreviewStartsInFlight",
                              limits.accountPreviewStartsInFlight,
                            ),
                          });
                        }
                      }),
                  };
                }),
              ).pipe(Layer.provide(Budgets.layer)),
            ),
          ),
        ),
      ),
      Layer.provide(
        Layer.effect(
          NodeConnectWakeup,
          Effect.gen(function* () {
            const preservations = yield* FencedPreservations;
            const wakeQueue = yield* Queue.dropping<void>(1);
            yield* Effect.gen(function* () {
              yield* Queue.take(wakeQueue);
              yield* Effect.sleep(Duration.millis(250));
              yield* preservations.sweepAllPending().pipe(
                Effect.ignoreCause({
                  log: "Warn",
                  message: "fenced preservations: reconnect sweep failed",
                }),
              );
            }).pipe(
              Effect.forever,
              Effect.tapCause((cause) =>
                Effect.logError(
                  "fenced preservations: reconnect wakeup worker exited unexpectedly",
                ).pipe(Effect.annotateLogs({ cause: Cause.pretty(cause) })),
              ),
              Effect.forkScoped,
            );
            return () => {
              Queue.offerUnsafe(wakeQueue, undefined);
            };
          }),
        ),
      ),
      Layer.provide(SessionEngineLayer),
      Layer.provide(ComputePlacement.layer),
      Layer.provide(ResourceStatusReads.layer),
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
).pipe(Layer.provide(DeploymentConfig.layer));
