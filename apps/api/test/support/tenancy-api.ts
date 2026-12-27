import { createServer } from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
  ExecutorCallsRepo,
  ExecutorConfigurationsRepo,
  ExecutorLinksRepo,
  SessionHistoryRepo,
  SessionMergeBacksRepo,
  SessionRollbacksRepo,
  SessionRollbackWorkersRepo,
  type BusSignal,
  EventBus,
  makeEventBus,
  EventPublisher,
  ProofArtifactsRepo,
  McpAppsRepo,
  DopplerRepo,
  JiraRepo,
  LinearRepo,
  FeatureCatalogueRepo,
  GithubLoginsRepo,
  ProjectNameTakenError,
  AccessKeysRepo,
  AccessPoliciesRepo,
  AuditEventsRepo,
  BoatKeysRepo,
  MemberRevocationsRepo,
  BriefCommentsRepo,
  BriefsRepo,
  ChangePassesRepo,
  ChangesRepo,
  ChangeLandingsRepo,
  ChangeToursRepo,
  CheckpointsRepo,
  DevicesRepo,
  FencedNodePreservationsRepo,
  SessionChannelTokensRepo,
  FollowUpsRepo,
  HotWorkspacesRepo,
  IssuesRepo,
  NotificationSettingsRepo,
  SessionInboxMarksRepo,
  PersonSettingsRepo,
  SessionDefaultsRepo,
  UserAgentLoginsRepo,
  MessageSettingsRepo,
  SettleSettingsRepo,
  OrganizationSettingsRepo,
  PiProfilesRepo,
  AgentMemoryRepo,
  AgentMemoryHomesRepo,
  AgentMemoryImportsRepo,
  SavedLayoutsRepo,
  SecretFilesRepo,
  McpServersRepo,
  HarnessModelsRepo,
  ProjectClusterBindingsRepo,
  ProjectEnvironmentRepo,
  ProjectLinksRepo,
  ProjectMountsRepo,
  ProjectSecretsRepo,
  ProjectServiceRecipesRepo,
  type ProjectsRepo,
  type ProjectSettingsRepo,
  ResourceArchivesRepo,
  ResourcesRepo,
  ResourceOwnDatabasesRepo,
  ResourceLoadsRepo,
  PreviewPreparationsRepo,
  PreviewsRepo,
  PreviewTailnetPortsRepo,
  PreviewControlsRepo,
  PushDevice,
  PushDevicesRepo,
  type FencedRow,
  type FenceTaken,
  RemovalFenced,
  RemovalFencedError,
  RemovalFenceId,
  RemovalFencesRepo,
  RemovedProjectError,
  RemovedProjectRefused,
  SessionAdmissionId,
  SetupRunsRepo,
  ReviewCommentsRepo,
  ReviewSlicesRepo,
  RunsRepo,
  ServiceForwardsRepo,
  ServiceObservationsRepo,
  SessionControlEventsRepo,
  SessionSharedControlRepo,
  SessionGitOpsRepo,
  SessionRepositoriesRepo,
  type SessionsRepo,
  SettingsRepo,
  StoreRefsRepo,
  SlackDefaultsRepo,
  SlackInstallsRepo,
  SlackLinksRepo,
  UserDotfilesRepo,
  UserEvents,
  UserGitAccessRepo,
  UserGitAuthorRepo,
  UsersRepo,
  UserFacts,
  type MendPointer,
  makeUpgradeTicketsMemory,
  makeSessionEmbedsMemory,
  SessionEmbedsRepo,
  ScreensRepo,
  UpgradeTicketsRepo,
  CaptureChainsRepo,
  CaptureSealsRepo,
  CaptureSummariesRepo,
  CaptureUploadAuthorityRepo,
  CaptureRetentionRepo,
  type SessionListsRepo,
  type SessionLifecycleRepo,
  type SessionLaunchRecordsRepo,
  type SessionCaptureDrainsRepo,
  type SessionCaptureObservationsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionExecutorsRepo,
  ProjectLocalWorktreesRepo,
  ComputePlacementRepo,
  type ProjectRepositories,
} from "@mend/db";
import type { LaterRepositories, MemoryPlace } from "@mend/db/testing";
import {
  AuditEventId,
  type DotfilesRepository,
  type SessionId,
  defaultSettings,
  type SessionRuntime,
  SessionRuntimeOffer,
  type WorkspaceRuntimesReading,
  newOrganizationSettings,
  defaultWorkspaceImage,
} from "@mend/domain";
import { serverBoatFactsFixture } from "@mend/domain/boat-key-fixtures";
import { DOCKER_AND_BOAT } from "@mend/domain/runtime-support-fixtures";
import {
  AuditEvent,
  canRemoveProject,
  McpAppError,
  Project,
  type ServerBoatFacts,
  emptyHarnessModelCatalog,
  type Session,
  type SessionProcess,
} from "@mend/domain/workbench";
import { InferenceProvider, InferenceError } from "@mend/inference";
import { JobRunner } from "@mend/jobs";
import {
  Landing,
  LandingGit,
  LandingPullRequests,
  PullRequests,
  PullRequestWorkspaces,
} from "@mend/landing";
import { makePublicNetwork, NetworkConfig, PublicOrigin } from "@mend/network";
import { observedWebHandler, serveObserved } from "@mend/network/http-observation";
import {
  SealantClients,
  workspaceRuntimesReportOf,
  SealantWorkspaces,
  SealantWorkspaceAccess,
  SealantCaptures,
  SealantRuns,
  SealantProcesses,
  SealantControlPlane,
  sealantNodesEmptyLayer,
} from "@mend/sealant";
import {
  AccessPolicyEnforcement,
  type ConversationFeed,
  McpAppConnections,
  McpAppRequests,
  OrganizationExecutor,
  OrganizationExecutorServices,
  ExecutorCallRelay,
  SessionRepository,
  SessionScopeRegistry,
  readWorktreeTables,
  ResourceTableReads,
  ResourceStatusReads,
  CaptureRuntime,
  DotfilesCloner,
  FollowUpDelivery,
  ForwardAdapter,
  ResourceImageResolver,
  ResourceRemoval,
  ResourceRuntime,
  ResourceDatabases,
  ResourceDefinitions,
  Resources,
  ResourceTableWrites,
  ResourceLoads,
  Screens,
  ServiceHost,
  ProjectLocalWorktrees,
  WorkspaceCaller,
  WorktreeReads,
  WORKTREE_STAMP,
  MEND_TOML_PATHS,
  WorktreeServiceRestarts,
  ComputePlacement,
  SessionCreateActions,
  LaunchActions,
  ConversationActions,
  ChangeActions,
  TerminalActions,
  ServiceActions,
  MaintenanceActions,
  SessionMoves,
  SessionTakeover,
  FencedPreservations,
  WorkspaceHostUserNamespaces,
  localAttachTicketsDisabledLayer,
  readOnlyPreviewsOffLayer,
} from "@mend/sessions";
import { SlackApi } from "@mend/slack/client";
import {
  BlobStore,
  GitOpsRunner,
  AgentBridge,
  DeploymentConfig,
  DotfilesStore,
  FolderStore,
  MendKeys,
  SecretCipher,
  StoreConfig,
  makeSourcePolicy,
  SourcePolicy,
  StoreRepositories,
  StoreWorktrees,
  StoreReads,
  StoreRemotes,
} from "@mend/store";
import { type StoreShape } from "@mend/store/test-store";
import {
  Clock,
  Context,
  Duration,
  Effect,
  Exit,
  Layer,
  ManagedRuntime,
  Logger,
  PubSub,
  Tracer,
  Queue,
  Redacted,
  Schema,
  Scope,
  Stream,
  ConfigProvider,
} from "effect";
import { HttpRouter, HttpServer } from "effect/http";

import { ProjectAccess } from "../../src/access.ts";
import { Adoptions } from "../../src/adoptions.ts";
import {
  Budgets,
  DEFAULT_BUDGET_LIMITS,
  makeBudgets,
  type BudgetLimits,
} from "../../src/budgets.ts";
import {
  ConnectionRegistry,
  makeConnectionRegistry,
  type ConnectionKind,
} from "../../src/connections.ts";
import { ConversationImport } from "../../src/conversation-import.ts";
import { embedIngress } from "../../src/embed-ingress.ts";
import { EmbedWatch } from "../../src/embed-watch.ts";
import { errorBoundary, type ErrorDetail } from "../../src/error-boundary.ts";
import { ExposureConfig, type ExposureOutcome } from "../../src/exposure.ts";
import { GithubIdentity } from "../../src/github-identity.ts";
import { HandoffStart } from "../../src/handoff-start.ts";
import { LIVE_STATES } from "../../src/live-states.ts";
import { MachineBoatReport } from "../../src/machine-boat.ts";
import { MemberRemoval } from "../../src/member-removal.ts";
import { NodeRevoker } from "../../src/node-revocation.ts";
import { OwnerLanding } from "../../src/owner-landing.ts";
import { PageViewTokens } from "../../src/page-view-tokens.ts";
import { type PreviewSetup, PreviewSetupConfig } from "../../src/preview-config.ts";
import { PreviewIdentity } from "../../src/preview-identity.ts";
import { ProjectCreation } from "../../src/project-creation.ts";
import { ProjectPreviews } from "../../src/project-previews.ts";
import { ProjectPullRequests } from "../../src/project-pull-requests.ts";
import { QueuedSessions } from "../../src/queued-sessions.ts";
import { Removal, RemovedProjects } from "../../src/removal.ts";
import { apiResponseHeaders } from "../../src/response-headers.ts";
import { MendApiLayer } from "../../src/routes/api-live.ts";
import { BoatKeyRemovalWait, type RemovalWait } from "../../src/routes/boat-key.ts";
import { ConversationStreamRoutes } from "../../src/routes/conversation-stream.ts";
import { EventsRoutes } from "../../src/routes/events.ts";
import { Gh } from "../../src/routes/github.ts";
import { ServiceTunnelRoutes } from "../../src/routes/service-tunnel.ts";
import { TtyRoutes } from "../../src/routes/tty.ts";
import { TerminalProjects, UrlBearers } from "../../src/routes/upgrade-tickets.ts";
import { CheckpointRequestLimit } from "../../src/routes/workbench.ts";
import { RawReadStallLimit } from "../../src/routes/worktrees.ts";
import { ScreenRtc } from "../../src/screen-rtc.ts";
import { ScreenWatch } from "../../src/screen-watch.ts";
import { DopplerApi } from "../../src/services/doppler.ts";
import { GithubApi } from "../../src/services/github-api.ts";
import { HostEnvironment } from "../../src/services/host-environment.ts";
import { JiraApi } from "../../src/services/jira.ts";
import { LinearApi } from "../../src/services/linear.ts";
import { SessionStart } from "../../src/session-start.ts";
import { SessionStarts } from "../../src/session-starts.ts";
import { SessionSteering } from "../../src/session-steering.ts";
import { SshKeyRevoker } from "../../src/ssh-key-revocation.ts";
import { TenancyConfig } from "../../src/tenancy.ts";
import {
  createTenancyWorld,
  type HarnessUser,
  type TenancyWorld,
  recording,
} from "./tenancy-harness.ts";

/** Every engine service's methods: a test mocks the ones it needs by name, as `engine`. */
type EngineMethods = SessionCreateActions["Service"] &
  LaunchActions["Service"] &
  ConversationActions["Service"] &
  ChangeActions["Service"] &
  TerminalActions["Service"] &
  ServiceActions["Service"] &
  MaintenanceActions["Service"] &
  SessionMoves["Service"] &
  SessionTakeover["Service"] &
  FencedPreservations["Service"];

/** The engine's services, each recording its calls as `engine.<method>`. */
const engineRecordings = (
  implementation: Layer.PartialEffectful<EngineMethods>,
  calls: Array<string>,
) =>
  Layer.mergeAll(
    recording(SessionCreateActions, "engine", implementation, calls),
    recording(LaunchActions, "engine", implementation, calls),
    recording(ConversationActions, "engine", implementation, calls),
    recording(ChangeActions, "engine", implementation, calls),
    recording(TerminalActions, "engine", implementation, calls),
    recording(ServiceActions, "engine", implementation, calls),
    recording(MaintenanceActions, "engine", implementation, calls),
    recording(SessionMoves, "engine", implementation, calls),
    recording(SessionTakeover, "engine", implementation, calls),
    recording(FencedPreservations, "engine", implementation, calls),
  );

export interface TenancyApi {
  readonly world: TenancyWorld;
  /** Removal marks on worktree and project rows (`worktree:<id>`, `project:<id>`), in memory. */
  readonly removalMarks: Map<
    string,
    { readonly phase: "checking" | "deleting"; readonly id: string }
  >;
  /** Send a request as `user` (null: no credentials) and return the response. */
  readonly request: (
    user: HarnessUser | null,
    method: string,
    path: string,
    body?: unknown,
    headers?: Readonly<Record<string, string>>,
  ) => Promise<Response>;
  readonly postBytes: (
    user: HarnessUser | null,
    path: string,
    body: Uint8Array,
    contentType: string,
    signal?: AbortSignal,
  ) => Promise<Response>;
  /** Publish one NOTIFY payload into the in-memory event bus, as Postgres would. */
  readonly notify: (event: MendPointer) => Promise<void>;
  /**
   * Open `/api/events` as `user`; frames are read one at a time, `null` after the timeout, each
   * without its `id:` line (`ids` keeps those, in order). The stream's opening frame is read
   * before this returns, as `opening`: `opened`, or with `Last-Event-ID` in `headers`, `resync`.
   */
  readonly events: (
    user: HarnessUser | null,
    init?: { readonly headers?: Record<string, string> },
  ) => Promise<{
    readonly status: number;
    readonly opening: string | null;
    readonly ids: ReadonlyArray<string>;
    readonly next: (timeoutMs?: number) => Promise<string | null>;
    /** Whether the server ended the stream (a read reached its end). */
    readonly ended: () => boolean;
    readonly close: () => Promise<void>;
  }>;
  /**
   * Open `GET /api/sessions/:id/stream` as `user`, with request headers (`Last-Event-ID`) and a
   * query; frames read as `events` reads them.
   */
  readonly conversation: (
    user: HarnessUser | null,
    sessionId: string,
    init?: { readonly headers?: Record<string, string>; readonly query?: string },
  ) => Promise<{
    readonly status: number;
    readonly ids: ReadonlyArray<string>;
    readonly next: (timeoutMs?: number) => Promise<string | null>;
    readonly close: () => Promise<void>;
  }>;
  /** The session's conversation feed, as a live process holds it, for the harness's lifetime. */
  readonly conversationFeed: (sessionId: SessionId) => Promise<ConversationFeed>;
  /** Send a raw (WebSocket upgrade) route request: `/api/tty` and `/api/service-tunnel`. */
  readonly rawRequest: (user: HarnessUser | null, path: string) => Promise<Response>;
  /** How often the shared listen stream behind the event bus was started and ended. */
  readonly listen: { readonly starts: number; readonly ends: number };
  /** Long-lived connections of one kind the registry holds for `user` right now. */
  readonly openConnections: (user: HarnessUser, kind: ConnectionKind) => Promise<number>;
  /** What removing a member does to their connections: close every one this process holds. */
  readonly closeConnectionsOf: (user: HarnessUser) => Promise<number>;
  readonly deviceWrites: ReadonlyArray<string>;
  /** Where the Node-served API listens on loopback, with the `node` option. */
  readonly nodeOrigin: string | undefined;
  readonly dispose: () => Promise<void>;
}

const USER_NAMES: Readonly<Record<string, string>> = {
  alice: "Alice",
  carol: "Carol",
  bob: "Bob",
  dave: "Dave",
  erin: "Erin",
};

/** A removal mark's key in the in-memory marks: `worktree:<id>` or `project:<id>`. */
const keyOf = (row: FencedRow) => `${row.kind}:${row.id}`;

const network = makePublicNetwork(
  Schema.decodeUnknownSync(PublicOrigin)("http://api.internal"),
  [],
);

export const clearPageViewTokens: PageViewTokens["Service"] = {
  issue: (grant) =>
    Effect.succeed({
      token: Redacted.make(`${grant.pageId}.${grant.appearance}`),
      expiresAt: new Date("2030-01-01T00:00:00.000Z"),
    }),
  read: () => Effect.succeed(null),
};

/** Reads an event stream's frames one at a time, each without its `id:` line (kept in `ids`). */
const frameReader = (response: Response) => {
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  const ids: Array<string> = [];
  let pending = "";
  let ended = false;
  // One read at a time: a read that loses the timeout race stays in flight and is awaited
  // by the next call instead of being replaced (which would drop its chunk).
  let inFlight: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
  const next = async (timeoutMs = 200): Promise<string | null> => {
    while (!pending.includes("\n\n")) {
      if (reader === undefined) return null;
      inFlight ??= reader.read();
      const chunk = await Promise.race([
        inFlight,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
      ]);
      if (chunk === null) return null;
      inFlight = null;
      if (chunk.done) {
        ended = true;
        return null;
      }
      pending += decoder.decode(chunk.value);
    }
    const end = pending.indexOf("\n\n");
    const lines = pending.slice(0, end).split("\n");
    pending = pending.slice(end + 2);
    for (const line of lines) if (line.startsWith("id: ")) ids.push(line.slice(4));
    return lines.filter((line) => !line.startsWith("id: ")).join("\n");
  };
  return {
    ids,
    next,
    /** Whether the server ended the body: a read reached its end, not a timeout. */
    ended: () => ended,
    cancel: () => reader?.cancel().catch(() => undefined),
  };
};

/**
 * The whole Mend API over the tenancy world. Every service outside the authorization reads is a
 * recording mock with no implementation, so a handler that gets past authorization records the
 * first thing it touches and then fails; a refused request must record nothing.
 */
export const createTenancyApi = async (
  /** Budgets for this world; the defaults unless a test wants one tight enough to reach. */
  limits: Partial<BudgetLimits> = {},
  options: {
    readonly logs?: string[];
    readonly profiles?: Partial<
      Record<HarnessUser, { readonly name: string; readonly email: string }>
    >;
    readonly spans?: Tracer.Span[];
    readonly browserHeaders?: boolean;
    /** The production error boundary, in this mode; none unless stated. */
    readonly errorDetail?: ErrorDetail["Service"];
    /** Also serve the API behind the Node HTTP adapter Mend runs on, at `nodeOrigin`. */
    readonly node?: boolean;
    readonly urlBearers?: "accept" | "refuse";
    readonly pageViewTokens?: PageViewTokens["Service"];
    readonly clock?: () => number;
    /** Effect-owned request deadlines, when a test drives them with TestClock. */
    readonly effectClock?: Clock.Clock;
    /** Cancellation of this fixture's ordinary API requests, including failed timeout probes. */
    readonly requestSignal?: AbortSignal;
    /** `MEND_EXPOSURE` and its gate as this world reports them; loopback and empty unless stated. */
    readonly exposure?: {
      readonly exposure: ExposureConfig["Service"]["exposure"];
      readonly gate: ReadonlyArray<ExposureOutcome>;
      readonly t3Gateway?: ExposureConfig["Service"]["t3Gateway"];
    };
    readonly previews?: PreviewSetup;
    /**
     * Credentials that no longer stand (`session:<account>`): add one to sign that sign-in out. Its
     * requests and streams are refused from then on, and what it minted ends.
     */
    readonly revokedCredentials?: ReadonlySet<string>;
    /** How often embed grants' open streams are swept (docs/adr/0031); the production default else. */
    readonly embedRecheckSweep?: string;
    /** Sessions added to the world, such as a teammate's in someone else's worktree. */
    readonly sessions?: ReadonlyArray<Session>;
    /** Processes added to the world, such as the terminal agent of one of those sessions. */
    readonly processes?: ReadonlyArray<SessionProcess>;
    /**
     * The dotfiles routes past authorization: the real store over this world's store root, each
     * account's repository kept in memory, and `cloner` for the clone a save tries first.
     */
    readonly dotfiles?: { readonly cloner: DotfilesCloner["Service"] };
    /** `MEND_TENANCY` and the source policy profile it brings; single (operator) unless stated. */
    readonly tenancy?: "single" | "multi";
    readonly sessionStore?: DeploymentConfig["Service"]["sessionStore"];
    /** A server set up the old way (`MEND_SESSION_RUNTIME`): it offers this one runtime. */
    readonly sessionRuntime?: "docker" | "host-vm" | "boat";
    /** What the server offers (`MEND_SESSION_RUNTIMES`); wins over `sessionRuntime`. */
    readonly sessionRuntimes?: SessionRuntimeOffer;
    /** Each organization's choice of where its new sessions run, by organization id. */
    readonly organizationRuntimes?: ReadonlyMap<string, SessionRuntime>;
    /** What Sealant reports each runtime supports; Docker and Boat as sealant 870 answers unless stated. */
    readonly workspaceRuntimes?: WorkspaceRuntimesReading;
    /** What the machine view tells an operator about Boat; the fixture's working server unless stated. */
    readonly machineBoat?: ServerBoatFacts;
    /**
     * What a few services answer, for tests that follow a request past authorization. Each is
     * still recorded; a method left out still fails as unimplemented.
     */
    /** How long a request that takes a checkpoint may run (`CheckpointRequestLimit`). */
    readonly checkpointRequestLimit?: Duration.Duration;
    /** How long a raw body waits for its reader (`RawReadStallLimit`). */
    readonly rawReadStall?: Duration.Duration;
    /** How long a Boat key removal waits for drained standbys, and how often it asks sealant. */
    readonly boatKeyRemovalWait?: RemovalWait;
    /** Runs as a removal takes its mark, before anything else it reads: for races. */
    readonly beforeTake?: Effect.Effect<void>;
    /** Runs as a handoff's stored snapshot is looked up, before the read: for races. */
    readonly beforeHandoffLookup?: Effect.Effect<void>;
    /** In place of the embed exchange's lifecycle read: for races after it answered. */
    readonly terminalProjects?: TerminalProjects["Service"];
    readonly implement?: {
      readonly organizationSettings?: Layer.PartialEffectful<OrganizationSettingsRepo["Service"]>;
      readonly settings?: Layer.PartialEffectful<SettingsRepo["Service"]>;
      readonly projectRepositories?: Partial<ProjectRepositories["Service"]>;
      readonly laterRepositories?: LaterRepositories;
      readonly worktreePlaces?: Map<string, MemoryPlace>;
      readonly pullRequests?: Layer.PartialEffectful<ProjectPullRequests["Service"]>;
      readonly history?: Layer.PartialEffectful<SessionHistoryRepo["Service"]>;
      readonly rollbacks?: Layer.PartialEffectful<SessionRollbacksRepo["Service"]>;
      readonly rollbackWorkers?: Layer.PartialEffectful<SessionRollbackWorkersRepo["Service"]>;
      readonly mergeBacks?: Layer.PartialEffectful<SessionMergeBacksRepo["Service"]>;
      readonly mcpAppsRepo?: Layer.PartialEffectful<McpAppsRepo["Service"]>;
      readonly mcpAppConnections?: Layer.PartialEffectful<McpAppConnections["Service"]>;
      readonly gitAccess?: Layer.PartialEffectful<UserGitAccessRepo["Service"]>;
      readonly gitAuthor?: Layer.PartialEffectful<UserGitAuthorRepo["Service"]>;
      readonly projectPreviews?: Layer.PartialEffectful<ProjectPreviews["Service"]>;
      readonly previews?: Layer.PartialEffectful<PreviewsRepo["Service"]>;
      readonly previewControls?: Layer.PartialEffectful<PreviewControlsRepo["Service"]>;
      readonly previewTailnetPorts?: Layer.PartialEffectful<PreviewTailnetPortsRepo["Service"]>;
      readonly preparations?: Layer.PartialEffectful<PreviewPreparationsRepo["Service"]>;
      readonly previewIdentity?: Layer.PartialEffectful<PreviewIdentity["Service"]>;
      readonly observations?: Layer.PartialEffectful<ServiceObservationsRepo["Service"]>;
      readonly storeRefs?: Layer.PartialEffectful<StoreRefsRepo["Service"]>;
      readonly slices?: Layer.PartialEffectful<ReviewSlicesRepo["Service"]>;
      readonly comments?: Layer.PartialEffectful<ReviewCommentsRepo["Service"]>;
      readonly followUps?: Layer.PartialEffectful<FollowUpsRepo["Service"]>;
      readonly followUpDelivery?: Layer.PartialEffectful<FollowUpDelivery["Service"]>;
      readonly workspaceCaller?: Partial<WorkspaceCaller["Service"]>;
      readonly audit?: Layer.PartialEffectful<AuditEventsRepo["Service"]>;
      readonly accessPolicies?: Layer.PartialEffectful<AccessPoliciesRepo["Service"]>;
      readonly accessPolicyEnforcement?: Layer.PartialEffectful<AccessPolicyEnforcement["Service"]>;
      readonly mounts?: Layer.PartialEffectful<ProjectMountsRepo["Service"]>;
      readonly recipes?: Layer.PartialEffectful<ProjectServiceRecipesRepo["Service"]>;
      readonly landings?: Layer.PartialEffectful<ChangeLandingsRepo["Service"]>;
      readonly githubWorkspaces?: PullRequestWorkspaces["Service"];
      readonly landing?: Layer.PartialEffectful<Landing["Service"]>;
      readonly landingPullRequests?: Layer.PartialEffectful<LandingPullRequests["Service"]>;
      readonly landingGit?: Layer.PartialEffectful<LandingGit["Service"]>;
      readonly gitOps?: Layer.PartialEffectful<SessionGitOpsRepo["Service"]>;
      readonly reads?: Layer.PartialEffectful<WorktreeReads["Service"]>;
      readonly checkpoints?: Layer.PartialEffectful<CheckpointsRepo["Service"]>;
      readonly engine?: Layer.PartialEffectful<EngineMethods>;
      readonly screensRepo?: Layer.PartialEffectful<ScreensRepo["Service"]>;
      readonly controlEvents?: Layer.PartialEffectful<SessionControlEventsRepo["Service"]>;
      readonly sharedControl?: Layer.PartialEffectful<SessionSharedControlRepo["Service"]>;
      readonly jobs?: Layer.PartialEffectful<JobRunner["Service"]>;
      readonly changePasses?: Layer.PartialEffectful<ChangePassesRepo["Service"]>;
      readonly piProfiles?: Layer.PartialEffectful<PiProfilesRepo["Service"]>;
      readonly agentMemory?: Layer.PartialEffectful<AgentMemoryRepo["Service"]>;
      readonly agentMemoryImports?: Layer.PartialEffectful<AgentMemoryImportsRepo["Service"]>;
      readonly agentMemoryHomes?: Layer.PartialEffectful<AgentMemoryHomesRepo["Service"]>;
      readonly sessionRepositories?: Layer.PartialEffectful<SessionRepositoriesRepo["Service"]>;
      readonly forwards?: Layer.PartialEffectful<ServiceForwardsRepo["Service"]>;
      readonly store?: Layer.PartialEffectful<StoreShape>;
      readonly proofBlobs?: Layer.PartialEffectful<BlobStore["Service"]>;
      readonly executor?: Layer.PartialEffectful<OrganizationExecutor["Service"]>;
      readonly executorServices?: Layer.PartialEffectful<OrganizationExecutorServices["Service"]>;
      readonly executorCallRelay?: Layer.PartialEffectful<ExecutorCallRelay["Service"]>;
      readonly executorConfigurations?: Layer.PartialEffectful<
        ExecutorConfigurationsRepo["Service"]
      >;
      readonly executorLinks?: Layer.PartialEffectful<ExecutorLinksRepo["Service"]>;
      readonly executorCalls?: Layer.PartialEffectful<ExecutorCallsRepo["Service"]>;
      readonly slackInstalls?: Layer.PartialEffectful<SlackInstallsRepo["Service"]>;
      readonly boatKeys?: Layer.PartialEffectful<BoatKeysRepo["Service"]>;
      /** sealant's Boat accounts, as the platform answers them (SLNT-790). */
      readonly boatAccounts?: Partial<
        Pick<
          SealantClients["Service"],
          | "createBoatAccount"
          | "listBoatAccounts"
          | "rotateBoatAccountKey"
          | "removeBoatAccount"
          | "checkBoatAccount"
          | "proveBoatAccount"
          | "setBoatAccountOrganization"
        >
      >;
      readonly slackDefaults?: Layer.PartialEffectful<SlackDefaultsRepo["Service"]>;
      readonly doppler?: Layer.PartialEffectful<DopplerRepo["Service"]>;
      readonly dopplerApi?: Layer.PartialEffectful<DopplerApi["Service"]>;
      readonly jira?: Layer.PartialEffectful<JiraRepo["Service"]>;
      readonly jiraApi?: Layer.PartialEffectful<JiraApi["Service"]>;
      readonly linear?: Layer.PartialEffectful<LinearRepo["Service"]>;
      readonly featureCatalogue?: Layer.PartialEffectful<FeatureCatalogueRepo["Service"]>;
      readonly linearApi?: Layer.PartialEffectful<LinearApi["Service"]>;
      readonly githubLogins?: Layer.PartialEffectful<GithubLoginsRepo["Service"]>;
      readonly userEvents?: Layer.PartialEffectful<UserEvents["Service"]>;
      readonly eventPublisher?: Layer.PartialEffectful<EventPublisher["Service"]>;
      readonly githubApi?: Layer.PartialEffectful<GithubApi["Service"]>;
      readonly secretFiles?: Layer.PartialEffectful<SecretFilesRepo["Service"]>;
      readonly savedLayouts?: Layer.PartialEffectful<SavedLayoutsRepo["Service"]>;
      readonly mcpServers?: Layer.PartialEffectful<McpServersRepo["Service"]>;
      readonly cipher?: Layer.PartialEffectful<SecretCipher["Service"]>;
      readonly environment?: Layer.PartialEffectful<ProjectEnvironmentRepo["Service"]>;
      readonly secrets?: Layer.PartialEffectful<ProjectSecretsRepo["Service"]>;
      readonly resourceTableWrites?: Layer.PartialEffectful<ResourceTableWrites["Service"]>;
      readonly resourceStatus?: ResourceStatusReads["Service"]["forWorktree"];
      readonly resources?: Layer.PartialEffectful<ResourcesRepo["Service"]>;
      readonly resourceOwnDatabases?: Layer.PartialEffectful<ResourceOwnDatabasesRepo["Service"]>;
      readonly links?: Layer.PartialEffectful<ProjectLinksRepo["Service"]>;
      /** In place of the in-memory removal marks: Postgres's (`removal-postgres.ts`), or a part. */
      readonly removalFences?: Partial<RemovalFencesRepo["Service"]>;
      readonly setupRuns?: Layer.PartialEffectful<SetupRunsRepo["Service"]>;
      readonly users?: Layer.PartialEffectful<UsersRepo["Service"]>;
      readonly devices?: Layer.PartialEffectful<DevicesRepo["Service"]>;
      readonly images?: Layer.PartialEffectful<ResourceImageResolver["Service"]>;
      /** What runs a project's resources on Sealant (docs/adr/0019). */
      readonly resourceLoads?: Layer.PartialEffectful<ResourceLoads["Service"]>;
      readonly resourceRemoval?: Layer.PartialEffectful<ResourceRemoval["Service"]>;
      readonly resourceArchives?: Layer.PartialEffectful<ResourceArchivesRepo["Service"]>;
      readonly resourceRuntime?: Layer.PartialEffectful<ResourceRuntime["Service"]>;
      readonly resourceDatabases?: Layer.PartialEffectful<ResourceDatabases["Service"]>;
      /** What restarts a worktree's Services after a switch; none run here. */
      readonly serviceRestarts?: Layer.PartialEffectful<WorktreeServiceRestarts["Service"]>;
      readonly projects?: Layer.PartialEffectful<ProjectsRepo["Service"]>;
      readonly projectSettings?: Layer.PartialEffectful<ProjectSettingsRepo["Service"]>;
      readonly sessions?: Layer.PartialEffectful<SessionsRepo["Service"]>;
      readonly sessionLists?: Layer.PartialEffectful<SessionListsRepo["Service"]>;
      readonly sessionLifecycle?: Layer.PartialEffectful<SessionLifecycleRepo["Service"]>;
      readonly sessionLaunchRecords?: Layer.PartialEffectful<SessionLaunchRecordsRepo["Service"]>;
      readonly sessionCaptureDrains?: Layer.PartialEffectful<SessionCaptureDrainsRepo["Service"]>;
      readonly sessionCaptureObservations?: Layer.PartialEffectful<
        SessionCaptureObservationsRepo["Service"]
      >;
      readonly sessionExecutorEvidence?: Layer.PartialEffectful<
        SessionExecutorEvidenceRepo["Service"]
      >;
      readonly sessionExecutors?: Layer.PartialEffectful<SessionExecutorsRepo["Service"]>;
      readonly hotWorkspaces?: Layer.PartialEffectful<HotWorkspacesRepo["Service"]>;
      readonly harnessModels?: Layer.PartialEffectful<HarnessModelsRepo["Service"]>;
      /** Each account's workspace SSH keys on the platform, and the gateway it reports. */
      readonly sshKeys?: SealantClients["Service"]["sshKeys"];
      /** Each person's connected accounts on the platform (GitHub, Claude, Codex logins). */
      readonly connectedAccounts?: SealantClients["Service"]["connectedAccounts"];
      readonly workspaceSshInfo?: SealantClients["Service"]["workspaceSshInfo"];
      readonly controlPlaneFeatures?: SealantClients["Service"]["controlPlaneFeatures"];
    };
  } = {},
): Promise<TenancyApi> => {
  const world = await createTenancyWorld(
    options.sessions,
    options.processes,
    {
      ...(options.beforeHandoffLookup === undefined
        ? {}
        : { beforeHandoffLookup: options.beforeHandoffLookup }),
      ...(options.implement?.projects === undefined
        ? {}
        : { projects: options.implement.projects }),
      ...(options.implement?.projectRepositories === undefined
        ? {}
        : { projectRepositories: options.implement.projectRepositories }),
      ...(options.implement?.laterRepositories === undefined
        ? {}
        : { laterRepositories: options.implement.laterRepositories }),
      ...(options.implement?.worktreePlaces === undefined
        ? {}
        : { worktreePlaces: options.implement.worktreePlaces }),
      ...(options.implement?.projectSettings === undefined
        ? {}
        : { projectSettings: options.implement.projectSettings }),
      ...(options.implement?.sessions === undefined
        ? {}
        : { sessions: options.implement.sessions }),
      ...(options.implement?.sessionLists === undefined
        ? {}
        : { sessionLists: options.implement.sessionLists }),
      ...(options.implement?.sessionLifecycle === undefined
        ? {}
        : { sessionLifecycle: options.implement.sessionLifecycle }),
      ...(options.implement?.sessionLaunchRecords === undefined
        ? {}
        : { sessionLaunchRecords: options.implement.sessionLaunchRecords }),
      ...(options.implement?.sessionCaptureDrains === undefined
        ? {}
        : { sessionCaptureDrains: options.implement.sessionCaptureDrains }),
      ...(options.implement?.sessionCaptureObservations === undefined
        ? {}
        : { sessionCaptureObservations: options.implement.sessionCaptureObservations }),
      ...(options.implement?.sessionExecutorEvidence === undefined
        ? {}
        : { sessionExecutorEvidence: options.implement.sessionExecutorEvidence }),
      ...(options.implement?.sessionExecutors === undefined
        ? {}
        : { sessionExecutors: options.implement.sessionExecutors }),
      ...(options.revokedCredentials === undefined
        ? {}
        : { revokedCredentials: options.revokedCredentials }),
    },
    options.profiles,
  );
  const ticketsLayer = Layer.mergeAll(
    Layer.succeed(
      UpgradeTicketsRepo,
      makeUpgradeTicketsMemory(options.clock, options.revokedCredentials, (scope) => {
        const pairs = new Set(scope.split("&"));
        const owners = [
          ...[...world.sessions.values()].filter((session) => pairs.has(`session=${session.id}`)),
          ...[...world.processes.values()].flatMap((process) =>
            pairs.has(`process=${process.id}`) ? [world.sessions.get(process.sessionId)] : [],
          ),
        ];
        return owners.some(
          (session) => session !== undefined && world.retainedProjects.has(session.projectId),
        )
          ? Effect.fail(
              new RemovedProjectError({
                cause: new RemovedProjectRefused("the ticket's project was removed"),
              }),
            )
          : Effect.void;
      }),
    ),
    Layer.succeed(
      SessionEmbedsRepo,
      makeSessionEmbedsMemory(options.clock, options.revokedCredentials),
    ),
    Layer.succeed(UrlBearers, { mode: options.urlBearers ?? "accept" }),
    Layer.succeed(PageViewTokens, options.pageViewTokens ?? clearPageViewTokens),
  );
  const budgetsLayer = Layer.succeed(Budgets, makeBudgets({ ...DEFAULT_BUDGET_LIMITS, ...limits }));
  const calls = world.calls;
  const deviceWrites: Array<string> = [];
  // Removal marks on the rows (RemovalFencesRepo), held in memory. A mark here never ages: it
  // refuses wherever Postgres's would, and more. What a mark's age decides is tested against
  // Postgres (`removal-postgres.ts`).
  const removalMarks = new Map<
    string,
    { readonly phase: "checking" | "deleting"; readonly id: string }
  >();
  const marked = (key: string) => removalMarks.has(key);
  /** Each purged project's `project.purged` audit entry, written as Postgres writes it with the purge. */
  const purged = new Map<string, AuditEvent>();
  /** `canRemoveProject` as the person's membership reads at the commit, as Postgres asks it. */
  const mayRemove = (project: Project, userId: string) => {
    const viewer = world.memberIn(project.organizationId, userId);
    return viewer !== null && canRemoveProject(project, viewer);
  };
  const inMemoryFences: RemovalFencesRepo["Service"] = {
    keep: (id, mark, userId) =>
      Effect.sync(() => {
        const project = world.projects.get(id);
        if (project === undefined || removalMarks.get(`project:${id}`)?.id !== mark)
          return "lost" as const;
        if (!mayRemove(project, userId)) return "forbidden" as const;
        world.retainedProjects.set(id, {
          project,
          removedAt: new Date(),
          removedByUserId: userId,
          state: "removed",
        });
        return "kept" as const;
      }),
    restore: (id, userId, name) =>
      Effect.gen(function* () {
        const kept = world.retainedProjects.get(id);
        if (kept === undefined)
          return world.projects.has(id) ? ("listed" as const) : ("gone" as const);
        if (!mayRemove(kept.project, userId)) return "forbidden" as const;
        if (kept.state === "purging") return "purging" as const;
        if (kept.state === "recovery-required") return "legacy" as const;
        const desiredName = name ?? kept.project.name;
        if (
          [...world.projects.values()].some(
            (p) =>
              !world.retainedProjects.has(p.id) &&
              p.organizationId === kept.project.organizationId &&
              p.name === desiredName,
          )
        )
          return yield* new ProjectNameTakenError({ name: desiredName });
        const scratchTaken = [...world.projects.values()].some(
          (p) =>
            !world.retainedProjects.has(p.id) &&
            p.scratchOwnerUserId !== null &&
            p.scratchOwnerUserId === kept.project.scratchOwnerUserId,
        );
        world.addProject(
          new Project({
            ...kept.project,
            name: desiredName,
            scratchOwnerUserId: scratchTaken ? null : kept.project.scratchOwnerUserId,
          }),
        );
        world.retainedProjects.delete(id);
        removalMarks.delete(`project:${id}`);
        return "restored" as const;
      }),
    finishPurge: (id, mark, userId) =>
      Effect.sync(() => {
        if (removalMarks.get(`project:${id}`)?.id !== mark) return false;
        world.calls.push(`projects.purge:${id}`);
        const kept = world.retainedProjects.get(id);
        if (kept !== undefined)
          purged.set(
            id,
            new AuditEvent({
              id: AuditEventId.make(`purged-${id}`),
              organizationId: kept.project.organizationId,
              actorUserId: userId,
              action: "project.purged",
              subjectType: "project",
              subjectId: id,
              data: {
                name: kept.project.name,
                visibility: kept.project.visibility,
              },
              createdAt: new Date(),
              accessKey: null,
            }),
          );
        world.purgeProject(id);
        removalMarks.delete(`project:${id}`);
        return true;
      }),
    takePurge: (id, userId, confirmed) =>
      Effect.sync((): Effect.Success<ReturnType<RemovalFencesRepo["Service"]["takePurge"]>> => {
        const kept = world.retainedProjects.get(id);
        if (kept === undefined) return { _tag: "gone" };
        if (!mayRemove(kept.project, userId)) return { _tag: "forbidden" };
        if (
          kept.project.name !== confirmed.name ||
          kept.removedAt.getTime() !== confirmed.removedAt.getTime()
        )
          return { _tag: "changed" };
        const mark = RemovalFenceId.make(`rmv_${crypto.randomUUID()}`);
        world.retainedProjects.set(id, { ...kept, state: "purging" });
        removalMarks.set(`project:${id}`, { phase: "deleting", id: mark });
        return { _tag: "finish", id: mark };
      }),
    take: (row) =>
      Effect.andThen(
        options.beforeTake ?? Effect.void,
        Effect.sync((): FenceTaken => {
          const exists =
            row.kind === "worktree" ? world.worktrees.has(row.id) : world.projects.has(row.id);
          if (!exists) return { _tag: "gone" };
          const projectId =
            row.kind === "project" ? row.id : world.worktrees.get(row.id)?.projectId;
          const relativeMarked =
            row.kind === "worktree"
              ? marked(`project:${projectId}`)
              : Array.from(world.worktrees.values()).some(
                  (worktree) => worktree.projectId === row.id && marked(`worktree:${worktree.id}`),
                );
          if (marked(keyOf(row)) || relativeMarked) return { _tag: "underway", stopped: null };
          const id = RemovalFenceId.make(`rmv_${crypto.randomUUID()}`);
          removalMarks.set(keyOf(row), { phase: "checking", id });
          return { _tag: "held", id };
        }),
      ),
    commit: (row, id) =>
      Effect.sync(() => {
        if (removalMarks.get(keyOf(row))?.id !== id) return false;
        removalMarks.set(keyOf(row), { phase: "deleting", id });
        return true;
      }),
    release: (row, id) =>
      Effect.sync(() => {
        if (removalMarks.get(keyOf(row))?.id === id) removalMarks.delete(keyOf(row));
      }),
    handOver: () => Effect.void,
    renew: (row, id) => Effect.sync(() => removalMarks.get(keyOf(row))?.id === id),
    admitsStart: (place) =>
      Effect.sync(
        () =>
          !marked(`project:${place.projectId}`) &&
          (place.worktreeId === null || !marked(`worktree:${place.worktreeId}`)),
      ),
    admit: (sessionId) =>
      Effect.suspend(() => {
        const session = world.sessions.get(sessionId);
        const refused =
          session !== undefined &&
          !LIVE_STATES.has(session.status) &&
          (marked(`project:${session.projectId}`) || marked(`worktree:${session.worktreeId}`));
        return refused
          ? Effect.fail(
              new RemovalFencedError({
                sessionId,
                cause: new RemovalFenced(`session ${sessionId} is being removed`),
              }),
            )
          : Effect.succeed(SessionAdmissionId.make(`adm_${sessionId}`));
      }),
    renewAdmission: () => Effect.void,
    endAdmission: () => Effect.void,
    // Its own sessions, and those the world's repositories name as holding it.
    sessionsIn: (worktreeId) =>
      Effect.gen(function* () {
        const held =
          options.implement?.sessionRepositories?.listForWorktree === undefined
            ? []
            : yield* options.implement.sessionRepositories.listForWorktree(worktreeId);
        const ids = new Set<SessionId>([
          ...Array.from(world.sessions.values())
            .filter((session) => session.worktreeId === worktreeId)
            .map((session) => session.id),
          ...held.map((row) => row.sessionId),
        ]);
        return [...ids].toSorted();
      }),
    startingIn: () => Effect.succeed([]),
  };
  const removalFences: RemovalFencesRepo["Service"] = {
    ...inMemoryFences,
    ...options.implement?.removalFences,
  };
  // Each account's saved dotfiles repository, when the world serves the dotfiles routes.
  const repositories = new Map<string, DotfilesRepository>();
  // Who turned on "Start my agents after install.sh" (docs/adr/0016).
  const startAfterInstall = new Set<string>();
  const userDotfiles: Layer.PartialEffectful<UserDotfilesRepo["Service"]> =
    options.dotfiles === undefined
      ? {}
      : {
          repository: (userId) => Effect.sync(() => repositories.get(userId) ?? null),
          setRepository: (userId, repository) =>
            Effect.sync(() => {
              if (repository === null) repositories.delete(userId);
              else repositories.set(userId, repository);
              return repository;
            }),
          startAgentsAfterInstall: (userId) => Effect.sync(() => startAfterInstall.has(userId)),
          setStartAgentsAfterInstall: (userId, value) =>
            Effect.sync(() => {
              if (value) startAfterInstall.add(userId);
              else startAfterInstall.delete(userId);
              return value;
            }),
        };
  const effects = Layer.mergeAll(
    Layer.mock(SessionHistoryRepo, {
      read: () => Effect.succeed({ observations: [], fork: null }),
      ...options.implement?.history,
      observations: () => Effect.succeed([]),
      fork: () => Effect.succeed(null),
    }),
    Layer.mock(SessionRollbacksRepo, {
      rollback: () => Effect.succeed(null),
      ...options.implement?.rollbacks,
    }),
    Layer.mock(SessionRollbackWorkersRepo, { ...options.implement?.rollbackWorkers }),
    Layer.mock(SessionMergeBacksRepo, { ...options.implement?.mergeBacks }),
    ProjectLocalWorktreesRepo.layerMemory,
    Layer.mergeAll(
      recording(
        AuditEventsRepo,
        "audit",
        {
          record: () => Effect.void,
          latest: ({ organizationId, action, subjectId }) =>
            Effect.sync(() => {
              const event = action === "project.purged" ? purged.get(subjectId) : undefined;
              return event?.organizationId === organizationId ? event : null;
            }),
          ...options.implement?.audit,
        },
        calls,
      ),
      recording(BriefCommentsRepo, "briefComments", {}, calls),
      recording(BriefsRepo, "briefs", {}, calls),
      recording(ChangePassesRepo, "changePasses", options.implement?.changePasses ?? {}, calls),
      recording(ChangesRepo, "legacyChanges", {}, calls),
      recording(ChangeLandingsRepo, "landings", options.implement?.landings ?? {}, calls),
      Layer.mock(PullRequests, { proofItems: () => Effect.succeed([]) }),
      recording(Landing, "landing", options.implement?.landing ?? {}, calls),
      recording(
        LandingPullRequests,
        "landingPullRequests",
        options.implement?.landingPullRequests ?? {},
        calls,
      ),
      recording(LandingGit, "landingGit", options.implement?.landingGit ?? {}, calls),
      recording(SessionGitOpsRepo, "gitOps", options.implement?.gitOps ?? {}, calls),
      recording(ChangeToursRepo, "changeTours", {}, calls),
      recording(
        CheckpointsRepo,
        "checkpoints",
        // A worktree that never went back to a checkpoint (SLNT-1259), unless a test says so.
        { restoresForWorktree: () => Effect.succeed([]), ...options.implement?.checkpoints },
        calls,
      ),
      recording(DevicesRepo, "devices", options.implement?.devices ?? {}, calls),
      recording(AccessKeysRepo, "accessKeys", {}, calls),
      recording(
        AccessPoliciesRepo,
        "accessPolicies",
        options.implement?.accessPolicies ?? {},
        calls,
      ),
      recording(
        AccessPolicyEnforcement,
        "accessPolicyEnforcement",
        options.implement?.accessPolicyEnforcement ?? {},
        calls,
      ),
      recording(FollowUpsRepo, "followUps", options.implement?.followUps ?? {}, calls),
      recording(HotWorkspacesRepo, "hotWorkspaces", options.implement?.hotWorkspaces ?? {}, calls),
      recording(IssuesRepo, "issues", {}, calls),
      recording(
        OrganizationSettingsRepo,
        "organizationSettings",
        {
          sessionRuntime: (organizationId) =>
            Effect.succeed(options.organizationRuntimes?.get(organizationId) ?? null),
          get: () => Effect.succeed(newOrganizationSettings(defaultWorkspaceImage)),
          ...options.implement?.organizationSettings,
        },
        calls,
      ),
      recording(ProjectClusterBindingsRepo, "clusterBindings", {}, calls),
      recording(ProjectEnvironmentRepo, "environment", options.implement?.environment ?? {}, calls),
      recording(ProjectLinksRepo, "links", options.implement?.links ?? {}, calls),
      // A session's repositories (docs/adr/0011): none in these worlds, so the detail lists none.
      recording(
        SessionRepositoriesRepo,
        "sessionRepositories",
        {
          listForSession: () => Effect.succeed([]),
          listForWorktree: () => Effect.succeed([]),
          listForProject: () => Effect.succeed([]),
          ...options.implement?.sessionRepositories,
        },
        calls,
      ),
      recording(ProjectMountsRepo, "mounts", options.implement?.mounts ?? {}, calls),
      recording(ProjectSecretsRepo, "secrets", options.implement?.secrets ?? {}, calls),
      recording(ProjectServiceRecipesRepo, "recipes", options.implement?.recipes ?? {}, calls),
      recording(
        ResourceRemoval,
        "resourceRemoval",
        {
          worktree: () => Effect.succeed([]),
          project: () => Effect.succeed([]),
          ...options.implement?.resourceRemoval,
        },
        calls,
      ),
      recording(
        ResourceArchivesRepo,
        "resourceArchives",
        {
          list: () => Effect.succeed([]),
          ...options.implement?.resourceArchives,
        },
        calls,
      ),
      recording(
        ResourcesRepo,
        "resources",
        {
          listWithChoices: () => Effect.succeed([]),
          bindingRows: (_, worktreeId) =>
            Effect.succeed({
              worktreeId,
              usesProjectResources: true,
              resources: [],
              instances: [],
              selections: [],
              ownDatabases: new Set(),
            }),
          listForWorktrees: () => Effect.succeed(new Map()),
          ...options.implement?.resources,
        },
        calls,
      ),
      recording(
        ResourceOwnDatabasesRepo,
        "resourceOwnDatabases",
        {
          ownDatabases: () => Effect.succeed(new Map()),
          ...options.implement?.resourceOwnDatabases,
        },
        calls,
      ),
      recording(
        PushDevicesRepo,
        "pushDevices",
        {
          register: ({ userId, deviceTokenId, token, platform }) =>
            Effect.sync(() => {
              deviceWrites.push(`register:${userId}:${deviceTokenId}:${token}`);
              return new PushDevice({ token, platform, userId });
            }),
          forget: (deviceTokenId) =>
            Effect.sync(() => {
              deviceWrites.push(`forget:${deviceTokenId}`);
            }),
        },
        calls,
      ),
      recording(ReviewCommentsRepo, "comments", options.implement?.comments ?? {}, calls),
      recording(UserDotfilesRepo, "userDotfiles", userDotfiles, calls),
      recording(NotificationSettingsRepo, "notificationSettings", {}, calls),
      recording(SessionInboxMarksRepo, "inboxMarks", {}, calls),
      recording(MessageSettingsRepo, "messageSettings", {}, calls),
      recording(SettleSettingsRepo, "settleSettings", {}, calls),
      recording(PersonSettingsRepo, "personSettings", {}, calls),
      recording(SessionDefaultsRepo, "sessionDefaults", {}, calls),
      recording(UserAgentLoginsRepo, "agentLogins", {}, calls),
    ),
    Layer.mergeAll(
      recording(ReviewSlicesRepo, "slices", options.implement?.slices ?? {}, calls),
      recording(
        SessionControlEventsRepo,
        "controlEvents",
        { record: () => Effect.void, ...options.implement?.controlEvents },
        calls,
      ),
      recording(
        SessionSharedControlRepo,
        "sharedControl",
        {
          people: () => Effect.succeed([]),
          asksOnOwnSessions: () => Effect.succeed(new Map()),
          ask: () => Effect.succeed(true),
          withdraw: () => Effect.succeed(true),
          grant: () => Effect.succeed(true),
          decline: () => Effect.succeed(true),
          takeBack: () => Effect.succeed(true),
          ...options.implement?.sharedControl,
        },
        calls,
      ),
      recording(RunsRepo, "runs", {}, calls),
      recording(ServiceForwardsRepo, "forwards", options.implement?.forwards ?? {}, calls),
      recording(
        ProjectPreviews,
        "projectPreviews",
        options.implement?.projectPreviews ?? {},
        calls,
      ),
      recording(PreviewsRepo, "previews", options.implement?.previews ?? {}, calls),
      recording(
        PreviewControlsRepo,
        "previewControls",
        options.implement?.previewControls ?? {},
        calls,
      ),
      recording(
        PreviewTailnetPortsRepo,
        "previewTailnetPorts",
        options.implement?.previewTailnetPorts ?? {},
        calls,
      ),
      recording(
        PreviewPreparationsRepo,
        "preparations",
        options.implement?.preparations ?? {},
        calls,
      ),
      recording(
        PreviewIdentity,
        "previewIdentity",
        options.implement?.previewIdentity ?? {},
        calls,
      ),
      recording(
        ServiceObservationsRepo,
        "observations",
        options.implement?.observations ?? {},
        calls,
      ),
      recording(
        SettingsRepo,
        "settings",
        {
          get: () => Effect.succeed(defaultSettings),
          ...options.implement?.settings,
        },
        calls,
      ),
      recording(UserEvents, "userEvents", options.implement?.userEvents ?? {}, calls),
      recording(
        EventPublisher,
        "eventPublisher",
        { publish: () => Effect.void, ...options.implement?.eventPublisher },
        calls,
      ),
      recording(UserGitAccessRepo, "gitAccess", options.implement?.gitAccess ?? {}, calls),
      recording(UserGitAuthorRepo, "gitAuthor", options.implement?.gitAuthor ?? {}, calls),
      recording(
        UsersRepo,
        "users",
        {
          byId: (id) =>
            Effect.succeed(
              id in USER_NAMES
                ? new UserFacts({
                    id,
                    name: USER_NAMES[id] ?? id,
                    email: `${id}@example.com`,
                  })
                : null,
            ),
          ...options.implement?.users,
        },
        calls,
      ),
      recording(RemovalFencesRepo, "removalFences", removalFences, calls),
      recording(
        SetupRunsRepo,
        "setupRuns",
        {
          unendedInWorktree: () => Effect.succeed(false),
          ...options.implement?.setupRuns,
        },
        calls,
      ),
      recording(JobRunner, "jobs", options.implement?.jobs ?? {}, calls),
      recording(SealantWorkspaces, "sealant", {}, calls),
      recording(SealantWorkspaceAccess, "sealant", {}, calls),
      recording(SealantCaptures, "sealant", {}, calls),
      recording(SealantRuns, "sealant", {}, calls),
      recording(SealantProcesses, "sealant", {}, calls),
      recording(SealantControlPlane, "sealant", {}, calls),
      recording(ForwardAdapter, "forwards", {}, calls),
      recording(ServiceHost, "serviceHost", { hold: () => Effect.void }, calls),
      recording(
        SealantClients,
        "sealantClients",
        {
          connectedAccounts:
            options.implement?.connectedAccounts ??
            (() => {
              throw new Error("the harness does not implement sealantClients.connectedAccounts");
            }),
          sshKeys:
            options.implement?.sshKeys ??
            (() => {
              throw new Error("the harness does not implement sealantClients.sshKeys");
            }),
          ...(options.implement?.workspaceSshInfo === undefined
            ? {}
            : { workspaceSshInfo: options.implement.workspaceSshInfo }),
          ...(options.implement?.controlPlaneFeatures === undefined
            ? {}
            : { controlPlaneFeatures: options.implement.controlPlaneFeatures }),
          ...options.implement?.boatAccounts,
        },
        calls,
      ),
      Layer.succeed(CaptureRuntime, { enabled: false }),
      recording(
        FollowUpDelivery,
        "followUpDelivery",
        options.implement?.followUpDelivery ?? {},
        calls,
      ),
      engineRecordings(
        {
          launchUnderWay: () => false,
          // No conversation launch is ever under way here: a resume is waited for to its end.
          awaitConversationStart: () => Effect.never,
          // Turning shared control off cancels the turns others queued (docs/adr/0016).
          cancelSteeredTurns: () => Effect.succeed(0),
          cancelQueuedTurnsBy: () => Effect.succeed(0),
          // No migration of a pre-release shared home and no retiring executor (docs/adr/0016).
          preReleaseMemory: () => Effect.succeed(null),
          workspaceRetirement: () => Effect.succeed(null),
          steersPerPerson: () => Effect.succeed(false),
          personLayoutPossible: () => Effect.succeed(false),
          ...options.implement?.engine,
        },
        calls,
      ),
      Layer.mock(ResourceLoadsRepo, { latest: () => Effect.succeed([]) }),
      recording(ResourceLoads, "resourceLoads", options.implement?.resourceLoads ?? {}, calls),
      recording(
        WorktreeReads,
        "reads",
        {
          readDefaultBranchFile: () => Effect.succeed({ value: null, stamp: WORKTREE_STAMP }),
          readFile: (_project, _worktree, relative) =>
            MEND_TOML_PATHS.some((path) => path === relative)
              ? Effect.succeed({ value: null, stamp: WORKTREE_STAMP })
              : Effect.die("reads.readFile is not implemented"),
          ...options.implement?.reads,
        },
        calls,
      ),
      recording(ResourceImageResolver, "images", options.implement?.images ?? {}, calls),
      // Nothing runs on Sealant here: a start runs, a stop holds as its person's, and every read
      // finds nothing started.
      recording(
        ResourceRuntime,
        "resourceRuntime",
        {
          prepare: () => Effect.succeed({ env: {}, views: [] }),
          envOf: () => Effect.succeed({ env: {}, left: [] }),
          start: () =>
            Effect.succeed({
              instance: { kind: "running" },
              observedAt: new Date(),
            }),
          stop: (_definition, _worktree, by) =>
            Effect.succeed({
              instance: { kind: "stopped", reason: { kind: "person", by } },
              observedAt: new Date(),
            }),
          observe: () => Effect.succeed({ kind: "observed", byKey: new Map() }),
          bindsAny: () => Effect.succeed(false),
          relink: () => Effect.succeed({ failed: [], atNextStart: [] }),
          ...options.implement?.resourceRuntime,
        },
        calls,
      ),
      recording(
        WorktreeServiceRestarts,
        "serviceRestarts",
        {
          restart: () => Effect.succeed([]),
          tell: () => Effect.succeed([]),
          ...options.implement?.serviceRestarts,
        },
        calls,
      ),
      // Whose identity a call about a workspace runs as: the principal in context here, since the
      // harness's platform has one user.
      recording(
        WorkspaceCaller,
        "workspaceCaller",
        {
          observe: () => (self) => self,
          mayAct: () => Effect.void,
          creatorOf: () => Effect.succeed(null),
          recorded: () => Effect.void,
          act: () => (self) => self,
          observeRun: () => (self) => self,
          observeRunStream: () => (self) => self,
          observeStream: () => (self) => self,
          ...options.implement?.workspaceCaller,
        },
        calls,
      ),
      recording(AgentBridge, "agentBridge", { socketPath: () => "/unused/agent.sock" }, calls),
      options.dotfiles === undefined
        ? recording(DotfilesStore, "dotfilesStore", {}, calls)
        : DotfilesStore.layer.pipe(Layer.provide(Layer.succeed(StoreConfig, { root: world.root }))),
      recording(DotfilesCloner, "dotfilesCloner", options.dotfiles?.cloner ?? {}, calls),
      recording(FolderStore, "folderStore", {}, calls),
      recording(MendKeys, "keys", {}, calls),
      recording(SecretCipher, "cipher", options.implement?.cipher ?? {}, calls),
    ),
    Layer.mergeAll(
      recording(StoreRepositories, "store", options.implement?.store ?? {}, calls),
      recording(StoreWorktrees, "store", options.implement?.store ?? {}, calls),
      recording(
        StoreReads,
        "store",
        { listSubtreeBlobs: () => Effect.succeed([]), ...options.implement?.store },
        calls,
      ),
      recording(StoreRemotes, "store", options.implement?.store ?? {}, calls),
      recording(Screens, "screens", {}, calls),
      recording(ScreenRtc, "screenRtc", {}, calls),
      recording(ScreensRepo, "screensRepo", options.implement?.screensRepo ?? {}, calls),
      recording(StoreRefsRepo, "storeRefs", options.implement?.storeRefs ?? {}, calls),
      recording(Gh, "gh", {}, calls),
      recording(
        PullRequestWorkspaces,
        "githubWorkspaces",
        options.implement?.githubWorkspaces ?? {},
        calls,
      ),
      recording(ProjectPullRequests, "pullRequests", options.implement?.pullRequests ?? {}, calls),
      recording(SlackApi, "slackApi", {}, calls),
      recording(SlackDefaultsRepo, "slackDefaults", options.implement?.slackDefaults ?? {}, calls),
      recording(SlackInstallsRepo, "slackInstalls", options.implement?.slackInstalls ?? {}, calls),
      recording(BoatKeysRepo, "boatKeys", options.implement?.boatKeys ?? {}, calls),
      recording(
        SlackLinksRepo,
        "slackLinks",
        // Removing a member reads their links first; nobody in this world has one.
        { listForUser: () => Effect.succeed([]) },
        calls,
      ),
      recording(HostEnvironment, "hostEnvironment", {}, calls),
      recording(PiProfilesRepo, "piProfiles", options.implement?.piProfiles ?? {}, calls),
      recording(AgentMemoryRepo, "agentMemory", options.implement?.agentMemory ?? {}, calls),
      recording(
        AgentMemoryImportsRepo,
        "agentMemoryImports",
        options.implement?.agentMemoryImports ?? {},
        calls,
      ),
      recording(
        AgentMemoryHomesRepo,
        "agentMemoryHomes",
        options.implement?.agentMemoryHomes ?? {},
        calls,
      ),
      recording(
        ExecutorConfigurationsRepo,
        "executorConfigurations",
        options.implement?.executorConfigurations ?? {},
        calls,
      ),
      recording(ExecutorLinksRepo, "executorLinks", options.implement?.executorLinks ?? {}, calls),
      recording(ExecutorCallsRepo, "executorCalls", options.implement?.executorCalls ?? {}, calls),
      recording(OrganizationExecutor, "executor", options.implement?.executor ?? {}, calls),
      recording(
        OrganizationExecutorServices,
        "executorServices",
        options.implement?.executorServices ?? {},
        calls,
      ),
      recording(
        ExecutorCallRelay,
        "executorCallRelay",
        options.implement?.executorCallRelay ?? {},
        calls,
      ),
      recording(DopplerRepo, "doppler", options.implement?.doppler ?? {}, calls),
      recording(DopplerApi, "dopplerApi", options.implement?.dopplerApi ?? {}, calls),
      recording(JiraRepo, "jira", options.implement?.jira ?? {}, calls),
      recording(JiraApi, "jiraApi", options.implement?.jiraApi ?? {}, calls),
      recording(LinearRepo, "linear", options.implement?.linear ?? {}, calls),
      recording(
        FeatureCatalogueRepo,
        "featureCatalogue",
        options.implement?.featureCatalogue ?? {},
        calls,
      ),
      recording(LinearApi, "linearApi", options.implement?.linearApi ?? {}, calls),
      recording(GithubLoginsRepo, "githubLogins", options.implement?.githubLogins ?? {}, calls),
      recording(GithubApi, "githubApi", options.implement?.githubApi ?? {}, calls),
      recording(SecretFilesRepo, "secretFiles", options.implement?.secretFiles ?? {}, calls),
      recording(SavedLayoutsRepo, "savedLayouts", options.implement?.savedLayouts ?? {}, calls),
      recording(McpServersRepo, "mcpServers", options.implement?.mcpServers ?? {}, calls),
      recording(SshKeyRevoker, "sshKeyRevoker", {}, calls),
      recording(NodeRevoker, "nodeRevoker", {}, calls),
      recording(MemberRevocationsRepo, "memberRevocations", {}, calls),
      recording(
        HarnessModelsRepo,
        "harnessModels",
        // A launch resolves its model against the catalog; worlds that say nothing have none.
        {
          forHarness: (harness) => Effect.succeed(emptyHarnessModelCatalog(harness)),
          ...options.implement?.harnessModels,
        },
        calls,
      ),
      Layer.succeed(NetworkConfig, network),
      workspaceRuntimesReportOf(options.workspaceRuntimes ?? DOCKER_AND_BOAT),
      Layer.succeed(MachineBoatReport, {
        read: () => Effect.succeed(options.machineBoat ?? serverBoatFactsFixture()),
        // The operator's check answers what the machine view would read afterwards.
        checkServerKey: () =>
          Effect.succeed((options.machineBoat ?? serverBoatFactsFixture()).serverKey),
      }),
      Layer.succeed(DeploymentConfig, {
        mode: "local",
        sessionEndpoint: undefined,
        sessionStore: options.sessionStore ?? "captured",
        sessionRuntimes:
          options.sessionRuntimes ??
          new SessionRuntimeOffer({
            offered: [options.sessionRuntime ?? "docker"],
            default: options.sessionRuntime ?? "docker",
          }),
      }),
      Layer.succeed(StoreConfig, { root: world.root }),
      Layer.succeed(TenancyConfig, {
        mode: options.tenancy ?? "single",
        organizationCreation: "anyone",
        gate: Effect.succeed([]),
      }),
      Layer.succeed(ExposureConfig, {
        exposure: options.exposure?.exposure ?? "loopback",
        gate: Effect.succeed(options.exposure?.gate ?? []),
        gateWith: () => options.exposure?.gate ?? [],
        t3Gateway: options.exposure?.t3Gateway,
        trustedProxies: [],
      }),
      Layer.succeed(PreviewSetupConfig, {
        setup: options.previews ?? { _tag: "Off" },
      }),
      // Every remote in the harness is public; the policy's own tests cover the refusals.
      Layer.succeed(
        SourcePolicy,
        makeSourcePolicy({
          profile: options.tenancy === "multi" ? "tenant" : "operator",
          allowedHosts: [],
          resolve: async () => ["140.82.112.3"],
        }),
      ),
    ),
  );
  const mcpAppDependencies = Layer.mergeAll(
    Layer.mock(McpAppsRepo, {
      listForSession: () => Effect.succeed([]),
      byItem: () => Effect.succeed(null),
      ...options.implement?.mcpAppsRepo,
    }),
    Layer.mock(McpAppConnections, {
      forProcess: () => Effect.fail(new McpAppError({ reason: "session-stopped" })),
      ...options.implement?.mcpAppConnections,
    }),
  );
  const dependencies = Layer.mergeAll(
    Layer.succeed(InferenceProvider, {
      respond: () =>
        Effect.fail(
          new InferenceError({
            message: "No inference response configured",
            cause: null,
          }),
        ),
    }),
    Layer.mock(SessionRepository, {}),
    Layer.mock(CaptureChainsRepo, {}),
    Layer.mock(CaptureSealsRepo, {}),
    Layer.mock(CaptureSummariesRepo, {}),
    Layer.mock(CaptureUploadAuthorityRepo, {}),
    Layer.mock(CaptureRetentionRepo, {}),
    Layer.mock(GitOpsRunner, {}),
    mcpAppDependencies,
    McpAppRequests.layer.pipe(Layer.provide(mcpAppDependencies)),
    Layer.mock(ProofArtifactsRepo, {
      listForChange: () => Effect.succeed([]),
      byId: () => Effect.succeed(null),
    }),
    Layer.mock(BlobStore, {
      identity: "test:proof",
      list: () => Effect.succeed([]),
      remove: () => Effect.void,
      ...options.implement?.proofBlobs,
    }),
    sealantNodesEmptyLayer,
    Layer.mock(ComputePlacementRepo, {
      forUser: () => Effect.succeed({ account: null, device: null, effective: null }),
      set: () => Effect.die("ComputePlacementRepo.set not wired in tenancy-api"),
      clear: () => Effect.void,
    }),
    ComputePlacement.layerServerOnly,
    world.authLayer,
    world.accessLayers,
    effects,
    options.checkpointRequestLimit === undefined
      ? Layer.empty
      : Layer.succeed(CheckpointRequestLimit, options.checkpointRequestLimit),
    options.rawReadStall === undefined
      ? Layer.empty
      : Layer.succeed(RawReadStallLimit, options.rawReadStall),
    options.boatKeyRemovalWait === undefined
      ? Layer.empty
      : Layer.succeed(BoatKeyRemovalWait, options.boatKeyRemovalWait),
  );
  // One registry for the whole world. The API, the socket routes and the event route are separate
  // web handlers here, each building its own layers; they must still see each other's connections,
  // as they do in the one production process.
  const registry = Effect.runSync(makeConnectionRegistry);
  const connections = Layer.succeed(ConnectionRegistry, {
    register: registry.register,
    reserve: registry.reserve,
    closeForUser: registry.closeForUser,
    closeForMembership: registry.closeForMembership,
    closeForCredential: registry.closeForCredential,
    closeForSession: registry.closeForSession,
    countFor: registry.countFor,
    countOnSession: registry.countOnSession,
  });
  const authorization = Layer.mergeAll(
    ProjectAccess.layer,
    // The one SessionStart the session and worktree routes start through, as the root provides it.
    SessionStart.layer,
    SessionSteering.layer,
    GithubIdentity.layer,
    MemberRemoval.layer,
    HandoffStart.layer,
    ConversationImport.layer,
    Layer.mergeAll(Resources.layer, ResourceDefinitions.layer).pipe(
      // Nothing runs on Sealant here: an archive finds no own database to save.
      Layer.provide(
        recording(
          ResourceDatabases,
          "resourceDatabases",
          {
            archive: () => Effect.succeed({ kind: "archived", startedForArchive: false }),
            ensureOwnDatabase: () => Effect.succeed(null),
            ...options.implement?.resourceDatabases,
          },
          calls,
        ),
      ),
      Layer.provide(
        recording(
          ResourceTableWrites,
          "resourceTableWrites",
          options.implement?.resourceTableWrites ?? {},
          calls,
        ),
      ),
      Layer.provideMerge(
        options.implement?.resourceStatus === undefined
          ? ResourceStatusReads.layer
          : Layer.mock(ResourceStatusReads, {
              forWorktree: options.implement.resourceStatus,
              forWorktrees: (projectId, worktreeIds) =>
                Effect.forEach(worktreeIds, (worktreeId) =>
                  options.implement?.resourceStatus === undefined
                    ? Effect.die("resource status override missing")
                    : options.implement
                        .resourceStatus(projectId, worktreeId)
                        .pipe(Effect.map((status) => [worktreeId, status] as const)),
                ).pipe(Effect.map((entries) => new Map(entries))),
            }),
      ),
    ),
    ProjectCreation.layer,
    ProjectLocalWorktrees.layer,
    localAttachTicketsDisabledLayer,
    readOnlyPreviewsOffLayer,
    Adoptions.layer,
    // Their routes only forward to the service, which queued-sessions.test.ts runs on Postgres.
    Layer.mock(QueuedSessions, {}),
    Layer.mock(SessionStarts, {}),
    Layer.mock(FencedNodePreservationsRepo, {
      markNodeRevoked: () => Effect.succeed([]),
      listAllPending: () => Effect.succeed([]),
      listPendingForNode: () => Effect.succeed([]),
      listForSession: () => Effect.succeed([]),
    }),
    Layer.mock(SessionChannelTokensRepo, {
      revokeLaunch: () => Effect.void,
    }),
    Removal.layer,
    RemovedProjects.layer,
    // The machine view reads no host here.
    WorkspaceHostUserNamespaces.layerUnobserved,
    options.terminalProjects === undefined
      ? TerminalProjects.layer
      : Layer.succeed(TerminalProjects, options.terminalProjects),
    // Screen viewers' recheck listens to a bus of its own: nothing here publishes to it, and the
    // event routes' listen counters stay theirs.
    ScreenWatch.layer.pipe(
      Layer.provide(
        Layer.effect(
          EventBus,
          Effect.map(PubSub.unbounded<BusSignal>(), (pubsub) => ({
            subscribe: PubSub.subscribe(pubsub),
          })),
        ),
      ),
    ),
  ).pipe(
    Layer.provideMerge(OwnerLanding.layer),
    Layer.provideMerge(ProjectAccess.layer),
    Layer.provideMerge(connections),
    Layer.provideMerge(budgetsLayer),
    Layer.provideMerge(ticketsLayer),
    Layer.provide(
      Layer.effect(
        ResourceTableReads,
        Effect.map(WorktreeReads, (reads) => ({
          forWorktree: (projectId, worktreeId) => readWorktreeTables(reads, projectId, worktreeId),
        })),
      ),
    ),
    Layer.provideMerge(dependencies),
  );
  const apiLayer = Layer.mergeAll(
    MendApiLayer,
    // As in production (http-middleware.ts): an embed's request loses its cookie first.
    embedIngress,
    options.browserHeaders ? apiResponseHeaders : Layer.empty,
    options.errorDetail === undefined ? Layer.empty : errorBoundary(options.errorDetail),
  ).pipe(Layer.provide(authorization), Layer.provide(HttpServer.layerServices));
  const runtime = ManagedRuntime.make(authorization);
  const services = await runtime.runPromise(Effect.context<Layer.Success<typeof authorization>>());
  const context =
    options.effectClock === undefined
      ? services
      : Context.add(services, Clock.Clock, options.effectClock);
  const logs = Logger.layer(
    options.logs === undefined
      ? []
      : [Logger.make((entry) => options.logs?.push(Logger.formatJson.log(entry)))],
  );
  const { handler, dispose } = observedWebHandler(
    apiLayer.pipe(
      Layer.provideMerge(
        Layer.succeed(
          Tracer.Tracer,
          Tracer.make({
            span(spanOptions) {
              const span = Tracer.nativeTracer.span(spanOptions);
              options.spans?.push(span);
              return span;
            },
          }),
        ),
      ),
      Layer.provideMerge(logs),
    ),
  );
  const nodeScope = Effect.runSync(Scope.make());
  const nodeOrigin = options.node
    ? await Effect.runPromise(
        Layer.buildWithScope(
          serveObserved(apiLayer, { disableListenLog: true }).pipe(
            Layer.provide(Layer.succeedContext(context)),
            Layer.provide(logs),
            Layer.provideMerge(
              NodeHttpServer.layer(createServer, {
                host: "127.0.0.1",
                port: 0,
              }),
            ),
          ),
          nodeScope,
        ).pipe(
          Effect.map((built) =>
            HttpServer.formatAddress(Context.get(built, HttpServer.HttpServer).address),
          ),
        ),
      )
    : undefined;
  const rawLayer = Layer.mergeAll(TtyRoutes, ServiceTunnelRoutes, embedIngress).pipe(
    Layer.provide(HttpServer.layerServices),
    Layer.provide(authorization),
  );
  const raw = HttpRouter.toWebHandler(rawLayer, { disableLogger: true });
  const source = Effect.runSync(Queue.unbounded<string>());
  // The stand-in for the one LISTEN: how often it was started and ended is what a lifecycle test
  // reads, since a stream tearing down must never end it for the others.
  const listen = { starts: 0, ends: 0 };
  // Subscriptions taken from the bus so far: how `events()` knows a stream is really listening,
  // observed instead of slept for.
  const subscriptions = { taken: 0 };
  const busLayer = Layer.effect(
    EventBus,
    Effect.map(
      makeEventBus(
        Effect.succeed(
          Stream.fromQueue(source).pipe(
            Stream.onStart(
              Effect.sync(() => {
                listen.starts += 1;
              }),
            ),
            Stream.ensuring(
              Effect.sync(() => {
                listen.ends += 1;
              }),
            ),
          ),
        ),
      ),
      (bus) => ({
        subscribe: Effect.tap(bus.subscribe, () =>
          Effect.sync(() => {
            subscriptions.taken += 1;
          }),
        ),
      }),
    ),
  );
  const eventsLayer = Layer.merge(EventsRoutes, embedIngress).pipe(
    Layer.provide(HttpServer.layerServices),
    // Embed grants' streams are rechecked on the same bus the routes hear (docs/adr/0031).
    Layer.provide(
      EmbedWatch.layerNoDeps.pipe(
        Layer.provide(busLayer),
        Layer.provide(authorization),
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown(
              options.embedRecheckSweep === undefined
                ? {}
                : { MEND_EMBED_RECHECK_SWEEP_EVERY: options.embedRecheckSweep },
            ),
          ),
        ),
      ),
    ),
    Layer.provide(busLayer),
    Layer.provide(authorization),
  );
  // One registry, as the root gives the engine and the routes: the harness holds feeds in it as a
  // live process would.
  const scopesScope = Effect.runSync(Scope.make());
  const scopes = Effect.runSync(SessionScopeRegistry.make.pipe(Scope.provide(scopesScope)));
  const conversationLayer = Layer.merge(ConversationStreamRoutes, embedIngress).pipe(
    Layer.provide(HttpServer.layerServices),
    Layer.provide(Layer.succeed(SessionScopeRegistry, scopes)),
    Layer.provide(authorization),
  );
  // Its keepalive ticks on an Effect clock, read only when the handler is built with it.
  const conversationRoutes = HttpRouter.toWebHandler(
    options.effectClock === undefined
      ? conversationLayer
      : Layer.merge(conversationLayer, Layer.succeed(Clock.Clock, options.effectClock)),
    { disableLogger: true },
  );
  // A streamed body runs on the handler's own services, not the request's context: the stream
  // reads an Effect clock only when the handler is built with it.
  const eventRoutes = HttpRouter.toWebHandler(
    options.effectClock === undefined
      ? eventsLayer
      : Layer.merge(eventsLayer, Layer.succeed(Clock.Clock, options.effectClock)),
    { disableLogger: true },
  );

  return {
    world,
    removalMarks,
    request: (user, method, path, body, extraHeaders) => {
      const headers = new Headers(extraHeaders);
      if (user !== null) headers.set("authorization", `Bearer ${user}`);
      if (body !== undefined)
        headers.set(
          "content-type",
          body instanceof Uint8Array ? "application/octet-stream" : "application/json",
        );
      return handler(
        new Request(`http://api.internal${path}`, {
          method,
          headers,
          ...(options.requestSignal === undefined ? {} : { signal: options.requestSignal }),
          ...(body === undefined
            ? {}
            : {
                body: body instanceof Uint8Array ? new Uint8Array(body) : JSON.stringify(body),
              }),
        }),
        context,
      );
    },
    postBytes: (user, path, body, contentType, signal) => {
      const headers = new Headers({ "content-type": contentType });
      if (user !== null) headers.set("authorization", `Bearer ${user}`);
      return handler(
        new Request(`http://api.internal${path}`, {
          method: "POST",
          headers,
          body: new Uint8Array(body),
          ...(signal === undefined ? {} : { signal }),
        }),
        context,
      );
    },
    notify: (event) =>
      Effect.runPromise(
        Queue.offer(source, JSON.stringify(event)).pipe(Effect.andThen(Effect.sleep("20 millis"))),
      ),
    events: async (user, init) => {
      const before = subscriptions.taken;
      const controller = new AbortController();
      const response = await eventRoutes.handler(
        new Request("http://api.internal/api/events", {
          headers: {
            ...(user === null ? {} : { authorization: `Bearer ${user}` }),
            ...init?.headers,
          },
          signal: controller.signal,
        }),
        context,
      );
      const { ids, next, ended, cancel } = frameReader(response);
      // The subscription starts when the body is first pulled. Pull, then wait until the bus has
      // handed this stream its subscription, so nothing published after `events()` returns can
      // be missed. A refused stream never subscribes and is not waited for.
      let opening = await next(1);
      if (response.status === 200) {
        const listening = () => subscriptions.taken > before;
        const deadline = Date.now() + 5_000;
        while (!listening() && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
        if (!listening()) throw new Error("the event stream never subscribed");
        opening ??= await next(5_000);
      }
      return {
        status: response.status,
        opening,
        ids,
        next,
        ended,
        close: async () => {
          controller.abort();
          await cancel();
        },
      };
    },
    conversation: async (user, sessionId, init) => {
      const controller = new AbortController();
      const response = await conversationRoutes.handler(
        new Request(
          `http://api.internal/api/sessions/${sessionId}/stream${init?.query === undefined ? "" : `?${init.query}`}`,
          {
            headers: {
              ...(user === null ? {} : { authorization: `Bearer ${user}` }),
              ...init?.headers,
            },
            signal: controller.signal,
          },
        ),
        context,
      );
      const { ids, next, cancel } = frameReader(response);
      return {
        status: response.status,
        ids,
        next,
        close: async () => {
          controller.abort();
          await cancel();
        },
      };
    },
    conversationFeed: (sessionId) =>
      Effect.runPromise(scopes.holdConversation(sessionId, "harness", Effect.never)),
    deviceWrites,
    listen,
    openConnections: (user, kind) => Effect.runPromise(registry.countFor(user, kind)),
    closeConnectionsOf: (user) => Effect.runPromise(registry.closeForUser(user)),
    rawRequest: (user, path) =>
      raw.handler(
        new Request(`http://api.internal${path}`, {
          headers: user === null ? {} : { authorization: `Bearer ${user}` },
        }),
        context,
      ),
    nodeOrigin,
    dispose: async () => {
      await Effect.runPromise(Scope.close(nodeScope, Exit.void));
      await dispose();
      await raw.dispose();
      await eventRoutes.dispose();
      await conversationRoutes.dispose();
      await Effect.runPromise(Scope.close(scopesScope, Exit.void));
      await runtime.dispose();
      await world.dispose();
    },
  };
};
