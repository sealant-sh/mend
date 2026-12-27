import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as nodePath from "node:path";

import { projectsGroup, ProjectDetail } from "@mend/api-contracts";
import { Auth } from "@mend/auth";
import {
  SkillInvalidError,
  type SkillBundleInput,
  type SkillOwner,
  AuditEventsRepo,
  FeatureCatalogueRepo,
  HotWorkspacesRepo,
  ImportedConversationsRepo,
  InstanceRolesRepo,
  OrganizationSettingsRepo,
  OrganizationMembersRepo,
  ProjectNotFoundError,
  type ProjectRepositories,
  ProjectsRepo,
  ProjectSettingsRepo,
  ResourcesRepo,
  ServiceForwardsRepo,
  ServicesRepo,
  SessionProcessesRepo,
  SessionRepositoriesRepo,
  SessionsRepo,
  SessionListsRepo,
  SkillsRepo,
  UserGitAccessRepo,
  WorktreeChangesRepo,
  WorktreesRepo,
  RemovalFencesRepo,
  SettingsRepo,
  makeEventPublisherMemory,
  SessionExecutorsRepo,
  SessionEmbedsRepo,
} from "@mend/db";
import { oneCheckout, ProjectRepositoriesTest } from "@mend/db/testing";
import {
  defaultWorkspaceImage,
  newOrganizationSettings,
  OrganizationId,
  ProjectId,
  SessionId,
  Sha,
  WorktreeId,
} from "@mend/domain";
import { UNREAD } from "@mend/domain/runtime-support-fixtures";
import {
  AMBIENT_REMOVED_GUIDANCE,
  REPOSITORY_CLONE_URL_GUIDANCE,
  Organization,
  Project,
  REPOSITORY_URL_CREDENTIAL_GUIDANCE,
  Session,
  Worktree,
  type SessionStatus,
} from "@mend/domain/workbench";
import { InferenceProvider } from "@mend/inference";
import { JobEnqueueError, JobRunner } from "@mend/jobs";
import {
  workspaceRuntimesReportOf,
  WorkspaceRuntimesReport,
  type SealantPlatformServices,
} from "@mend/sealant";
import { sealantPlatformMock } from "@mend/sealant/test-client";
import {
  ResourceStatusReads,
  WorktreeReads,
  type SessionEngineServices,
  LaunchActions,
  SessionCreateActions,
  ConversationActions,
  ChangeActions,
  TerminalActions,
  ServiceActions,
  MaintenanceActions,
  SessionMoves,
  SessionTakeover,
  FencedPreservations,
} from "@mend/sessions";
import {
  refuseRemoteCredentials,
  AgentBridge,
  DeploymentConfig,
  type FileListing,
  GitError,
  MendKeys,
  SourcePolicy,
  makeSourcePolicy,
  StoreConfig,
  StoreServicesLayer,
  type StoreServices,
} from "@mend/store";
import { storeMock } from "@mend/store/test-store";
import { it } from "@mend/test-ci/effect-vitest";
import { Effect, Layer, Option, Schema } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import { describe, expect } from "vitest";

import { ProjectAccess } from "../access.ts";
import { Adoptions } from "../adoptions.ts";
import { Budgets, makeBudgets, DEFAULT_BUDGET_LIMITS } from "../budgets.ts";
import { errorBoundary } from "../error-boundary.ts";
import { GithubIdentity } from "../github-identity.ts";
import { ProjectCreation } from "../project-creation.ts";
import { RemovalFenceLayer } from "../removal-refusal.ts";
import { Removal, RemovedProjects } from "../removal.ts";
import { TenancyConfig } from "../tenancy.ts";
import { AuthMiddlewareLayer } from "./api-live.ts";
import { Gh } from "./github.ts";
import { ProjectsHandlers } from "./workbench.ts";

const PROJECT_ID = ProjectId.make("project-visible");
const OTHER_PROJECT_ID = ProjectId.make("project-other");
const WORKTREE_ID = WorktreeId.make("worktree-visible");
const OTHER_WORKTREE_ID = WorktreeId.make("worktree-other");
const AUTHORIZATION = "Bearer project-detail-test";
const OTHER_AUTHORIZATION = "Bearer other-install-owner";
const NOW = new Date("2026-09-12T10:00:00.000Z");

const project = (id: ProjectId, name: string): Project =>
  new Project({
    id,
    name,
    organizationId: OrganizationId.make("org-test"),
    visibility: "shared",
    createdByUserId: null,
    originUrl: `https://example.invalid/${name}.git`,
    storePath: `/store/${name}/repo.git`,
    defaultBranch: "main",
    adoptedSha: Sha.make("0123456789abcdef"),
    autoTour: "inherit",
    autoSuggest: "inherit",
    autoName: "inherit",
    autoLand: "inherit",
    backgroundSessions: "inherit",
    gitAuthMode: "mend-key",
    workspaceImage: defaultWorkspaceImage,
    applyDotfiles: true,
    defaultShellProfile: true,
    inheritUserSkills: true,
    hotSessions: 0,
    installCommand: null,
    installEnabled: true,
    createdAt: NOW,
    updatedAt: NOW,
  });

const worktree = (id: WorktreeId, projectId: ProjectId, name: string): Worktree =>
  new Worktree({
    id,
    projectId,
    name,
    directory: name,
    branch: `mend/${name}`,
    baseSha: Sha.make("0123456789abcdef"),
    baseRef: "main",
    handoff: null,
    createdAt: NOW,
    updatedAt: NOW,
  });

interface SessionInput {
  readonly id: string;
  readonly status: SessionStatus;
  readonly hasTranscript: boolean | null;
  readonly projectId?: ProjectId;
  readonly worktreeId?: WorktreeId;
}

const session = ({
  id,
  status,
  hasTranscript,
  projectId = PROJECT_ID,
  worktreeId = WORKTREE_ID,
}: SessionInput): Session =>
  new Session({
    id: SessionId.make(id),
    projectId,
    worktreeId,
    harness: "codex",
    providerSessionId: null,
    label: id,
    worktree: worktreeId === WORKTREE_ID ? "visible" : "other",
    branch: worktreeId === WORKTREE_ID ? "mend/visible" : "mend/other",
    baseSha: Sha.make("0123456789abcdef"),
    baseRef: "main",
    contextSnapshotId: null,
    referenceMounts: [],
    extraMounts: [],
    sealantRunId: null,
    sealantWorkspaceId: null,
    sealantSessionId: null,
    workspaceExpiresAt: null,
    workspaceTtlRenewedAt: null,
    workspaceTtlRenewalFailedAt: null,
    workspaceTtlRenewalError: null,
    workspaceImage: null,
    dotfiles: null,
    ownerUserId: "user-project-detail",
    hasTranscript,
    status,
    summary: null,
    lastSeenSequence: 0n,
    recordHistoryComplete: true,
    startedAt: NOW,
    settledAt: status === "completed" || status === "failed" || status === "stopped" ? NOW : null,
    createdAt: NOW,
    updatedAt: NOW,
  });

interface TestWorld {
  readonly projects: ReadonlyArray<Project>;
  readonly sessions: ReadonlyArray<Session>;
  readonly worktrees: ReadonlyArray<Worktree>;
  /** Services that keep each session's workspace up; sessions absent hold none. */
  readonly liveServices?: ReadonlyMap<SessionId, number>;
}

const projectsLayer = (
  world: TestWorld,
): Layer.Layer<ProjectsRepo | ProjectSettingsRepo | ProjectRepositories> =>
  ProjectRepositoriesTest.pipe(Layer.provideMerge(projectRowsLayer(world)));

const projectRowsLayer = (world: TestWorld): Layer.Layer<ProjectsRepo | ProjectSettingsRepo> =>
  Layer.mergeAll(
    Layer.mock(ProjectsRepo, {
      byId: (id) => {
        const found = world.projects.find((candidate) => candidate.id === id);
        return found === undefined
          ? Effect.fail(new ProjectNotFoundError({ projectId: id }))
          : Effect.succeed(found);
      },
      byName: (organizationId, name) =>
        Effect.succeed(
          world.projects.find(
            (candidate) => candidate.organizationId === organizationId && candidate.name === name,
          ) ?? null,
        ),
      listAll: () => Effect.succeed(world.projects),
      create: (input) =>
        Effect.succeed(
          new Project({
            ...project(input.id, input.name),
            organizationId: input.organizationId,
            visibility: input.visibility,
            createdByUserId: input.createdByUserId,
            originUrl: input.originUrl,
            storePath: input.storePath,
            defaultBranch: input.defaultBranch,
            adoptedSha: input.adoptedSha,
            gitAuthMode: input.gitAuthMode,
            workspaceImage: input.workspaceImage,
          }),
        ),
    }),
    Layer.mock(ProjectSettingsRepo, {
      setInstallEnabled: (id, installEnabled) => {
        const found = world.projects.find((candidate) => candidate.id === id);
        return found === undefined
          ? Effect.fail(new ProjectNotFoundError({ projectId: id }))
          : Effect.succeed(new Project({ ...found, installEnabled, updatedAt: NOW }));
      },
      setInstallCommand: (id, installCommand) => {
        const found = world.projects.find((candidate) => candidate.id === id);
        return found === undefined
          ? Effect.fail(new ProjectNotFoundError({ projectId: id }))
          : Effect.succeed(new Project({ ...found, installCommand, updatedAt: NOW }));
      },
    }),
  );

const sessionsLayer = (world: TestWorld): Layer.Layer<SessionsRepo | SessionListsRepo> =>
  Layer.mergeAll(
    Layer.mock(SessionsRepo, {
      byId: (id) => {
        const found = world.sessions.find((candidate) => candidate.id === id);
        return found === undefined
          ? Effect.die(`Unknown test session ${id}`)
          : Effect.succeed(found);
      },
    }),
    Layer.mock(SessionListsRepo, {
      listForProject: (projectId) =>
        Effect.succeed(world.sessions.filter((candidate) => candidate.projectId === projectId)),
      listForWorktree: (worktreeId) =>
        Effect.succeed(world.sessions.filter((candidate) => candidate.worktreeId === worktreeId)),
    }),
  );

const worktreesLayer = (world: TestWorld): Layer.Layer<WorktreesRepo> =>
  Layer.mock(WorktreesRepo, {
    byId: (id) => {
      const found = world.worktrees.find((candidate) => candidate.id === id);
      return found === undefined
        ? Effect.die(`Unknown test worktree ${id}`)
        : Effect.succeed(found);
    },
    checkoutsOf: (id) => {
      const found = world.worktrees.find((candidate) => candidate.id === id);
      return found === undefined
        ? Effect.die(`Unknown test worktree ${id}`)
        : Effect.succeed(oneCheckout(found));
    },
    listForProject: (projectId) =>
      Effect.succeed(world.worktrees.filter((candidate) => candidate.projectId === projectId)),
  });

const changesLayer = (world: TestWorld): Layer.Layer<WorktreeChangesRepo> =>
  Layer.mock(WorktreeChangesRepo, {
    annotationsForProject: () =>
      Effect.succeed(
        [...(world.liveServices?.keys() ?? [])].map((sessionId) => ({
          sessionId,
          changeId: null,
          pullRequest: null,
          pullRequests: [],
          openComments: 0,
          totalComments: 0,
          pendingFollowUp: false,
          fileCount: null,
        })),
      ),
  });

const servicesLayer = (world: TestWorld): Layer.Layer<ServicesRepo> =>
  Layer.mock(ServicesRepo, {
    liveCountsForSessions: (sessionIds) =>
      Effect.succeed(
        new Map(
          [...(world.liveServices ?? new Map<SessionId, number>())].filter(([sessionId]) =>
            sessionIds.includes(sessionId),
          ),
        ),
      ),
  });

const processesLayer: Layer.Layer<SessionProcessesRepo> = Layer.mock(SessionProcessesRepo, {
  listForSessions: () => Effect.succeed([]),
});

const authLayer: Layer.Layer<Auth> = Layer.succeed(Auth, {
  handler: () => Effect.succeed(new Response(null, { status: 404 })),
  issuePasswordReset: () => Effect.die("unused"),
  getSession: (headers) =>
    Effect.succeed(
      headers.get("authorization") === AUTHORIZATION
        ? Option.some({
            user: {
              id: "user-project-detail",
              email: "project-detail@example.invalid",
              name: "Project detail test",
            },
            expiresAt: new Date("2026-09-13T10:00:00.000Z"),
          })
        : headers.get("authorization") === OTHER_AUTHORIZATION
          ? Option.some({
              user: {
                id: "other-install-owner",
                name: "Other install owner",
                email: "other@example.invalid",
              },
              expiresAt: new Date("2026-09-13T10:00:00.000Z"),
            })
          : Option.none(),
    ),
});

type ProjectRouteServices =
  | Budgets
  | Adoptions
  | ProjectCreation
  | AuditEventsRepo
  | SourcePolicy
  | ProjectsRepo
  | ProjectSettingsRepo
  | AgentBridge
  | StoreServices
  | UserGitAccessRepo
  | MendKeys
  | SessionsRepo
  | SessionListsRepo
  | SessionExecutorsRepo
  | SkillsRepo
  | WorktreeChangesRepo
  | SessionProcessesRepo
  | WorktreesRepo
  | ServicesRepo
  | ServiceForwardsRepo
  | SessionEngineServices
  | HotWorkspacesRepo
  | ImportedConversationsRepo
  | SealantPlatformServices
  | JobRunner
  | WorktreeReads
  | Gh
  | OrganizationMembersRepo
  | OrganizationSettingsRepo
  | SettingsRepo
  | WorkspaceRuntimesReport
  | InstanceRolesRepo
  | ProjectAccess
  | GithubIdentity
  | DeploymentConfig
  | SessionRepositoriesRepo
  | ResourcesRepo
  | RemovalFencesRepo
  | Removal
  | RemovedProjects
  | TenancyConfig
  | FeatureCatalogueRepo
  | ResourceStatusReads;

type UnusedProjectRouteServices = Exclude<
  ProjectRouteServices,
  | ProjectsRepo
  | ProjectSettingsRepo
  | SessionsRepo
  | SessionListsRepo
  | WorktreeChangesRepo
  | SessionProcessesRepo
  | WorktreesRepo
  | ServicesRepo
  | ProjectAccess
>;

const unusedProjectRouteLayers: Layer.Layer<UnusedProjectRouteServices> = Layer.mergeAll(
  Layer.mock(SessionExecutorsRepo, {}),
  Layer.succeed(Budgets, makeBudgets(DEFAULT_BUDGET_LIMITS)),
  ResourceStatusReads.layerNone,
  Layer.mock(ProjectCreation, {}),
  Adoptions.layer.pipe(Layer.provide(makeEventPublisherMemory().layer)),
  Layer.mock(AuditEventsRepo, {}),
  Layer.mock(FeatureCatalogueRepo, {}),
  Layer.mock(OrganizationSettingsRepo, {
    sessionRuntime: () => Effect.succeed(null),
    get: () => Effect.succeed(newOrganizationSettings(defaultWorkspaceImage)),
  }),
  Layer.mock(RemovalFencesRepo, {}),
  Layer.mock(Removal, {}),
  Layer.mock(RemovedProjects, {}),
  Layer.succeed(
    SourcePolicy,
    makeSourcePolicy({
      profile: "operator",
      allowedHosts: [],
      resolve: async () => ["140.82.112.3"],
    }),
  ),
  Layer.mock(AgentBridge, { socketPath: () => "/unused/project-detail-agent-bridge.sock" }),
  storeMock({}),
  Layer.mock(SkillsRepo, {}),
  Layer.mock(UserGitAccessRepo, { mode: () => Effect.succeed("mend-key") }),
  Layer.mock(MendKeys, {}),
  Layer.mock(ServiceForwardsRepo, {}),
  Layer.mock(LaunchActions, {
    launchUnderWay: () => false,
    personLayoutPossible: () => Effect.succeed(false),
  }),
  Layer.mock(SessionCreateActions, {}),
  Layer.mock(ConversationActions, {}),
  Layer.mock(ChangeActions, {}),
  Layer.mock(TerminalActions, {}),
  Layer.mock(ServiceActions, {}),
  Layer.mock(MaintenanceActions, {}),
  Layer.mock(SessionMoves, {}),
  Layer.mock(SessionTakeover, {}),
  Layer.mock(FencedPreservations, {}),
  Layer.mock(HotWorkspacesRepo, {}),
  Layer.mock(ImportedConversationsRepo, { undeliveredAmong: () => Effect.succeed(new Map()) }),
  sealantPlatformMock({}),
  Layer.mock(SettingsRepo, {}),
  workspaceRuntimesReportOf(UNREAD),
  Layer.mock(JobRunner, {}),
  Layer.mock(WorktreeReads, {}),
  Layer.mock(Gh, {}),
  Layer.mock(InstanceRolesRepo, { isOperator: () => Effect.succeed(false) }),
  Layer.mock(GithubIdentity, {}),
  // No session holds a worktree of these projects as a repository (docs/adr/0011).
  Layer.mock(SessionRepositoriesRepo, { listForProject: () => Effect.succeed([]) }),
  Layer.mock(ResourcesRepo, {}),
  Layer.succeed(DeploymentConfig, {
    mode: "local",
    sessionEndpoint: undefined,
    sessionStore: "captured",
  }),
  Layer.succeed(TenancyConfig, {
    mode: "single",
    organizationCreation: "anyone",
    gate: Effect.succeed([]),
  }),
  Layer.mock(OrganizationMembersRepo, {
    activeMembership: () =>
      Effect.succeed({
        organization: new Organization({
          id: OrganizationId.make("org-test"),
          name: "Test",
          createdByUserId: null,
          createdAt: new Date(0),
          updatedAt: new Date(0),
        }),
        role: "owner",
        joinedAt: new Date(0),
      }),
  }),
);

const ProjectsApi = HttpApi.make("mend").add(projectsGroup).prefix("/api");
const decodeProjectDetail = Schema.decodeUnknownSync(ProjectDetail);

const makeWorld = (
  sessions: ReadonlyArray<Session>,
  worktrees: ReadonlyArray<Worktree> = [worktree(WORKTREE_ID, PROJECT_ID, "visible")],
): TestWorld => ({
  projects: [project(PROJECT_ID, "visible"), project(OTHER_PROJECT_ID, "other")],
  sessions: [
    ...sessions,
    session({
      id: "other-project-session",
      projectId: OTHER_PROJECT_ID,
      worktreeId: OTHER_WORKTREE_ID,
      status: "completed",
      hasTranscript: true,
    }),
  ],
  worktrees: [...worktrees, worktree(OTHER_WORKTREE_ID, OTHER_PROJECT_ID, "other")],
});

/** Any route of the group, answered with the raw body of a 200; `overrides` win over the mocks. */
const requestRoute = Effect.fn(function* (
  world: TestWorld,
  path: string,
  authorization: string | null = AUTHORIZATION,
  init: RequestInit = {},
  overrides:
    | Layer.Layer<JobRunner | StoreServices>
    | Layer.Layer<JobRunner | StoreServices | SkillsRepo> = Layer.mergeAll(
    Layer.mock(JobRunner, {}),
    storeMock({}),
  ),
) {
  const projectRouteDependencies = ProjectAccess.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        projectsLayer(world),
        Layer.mock(InferenceProvider, {}),
        sessionsLayer(world),
        worktreesLayer(world),
        changesLayer(world),
        servicesLayer(world),
        processesLayer,
        unusedProjectRouteLayers,
        SessionEmbedsRepo.layerMemory,
        overrides,
      ),
    ),
  );
  const authMiddlewareLayer = AuthMiddlewareLayer.pipe(
    Layer.provide(authLayer),
    Layer.provide(SessionEmbedsRepo.layerMemory),
  );
  // The production error boundary, so an error body reads as a client would read it.
  const apiLayer = Layer.mergeAll(
    HttpApiBuilder.layer(ProjectsApi).pipe(
      Layer.provide(ProjectsHandlers),
      Layer.provide(authMiddlewareLayer),
      Layer.provide(RemovalFenceLayer),
    ),
    errorBoundary({ mode: "redacted" }),
  ).pipe(Layer.provide(HttpServer.layerServices));
  const context = yield* Layer.build(projectRouteDependencies);
  const { handler, dispose } = HttpRouter.toWebHandler(apiLayer, { disableLogger: true });

  yield* Effect.addFinalizer(() => Effect.promise(() => dispose()));
  const headers = new Headers(init.headers);
  if (authorization !== null) headers.set("authorization", authorization);
  if (init.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const response = yield* Effect.promise(() =>
    handler(new Request(`http://api.internal${path}`, { ...init, headers }), context),
  );
  if (response.status !== 200) return { response, body: null };
  const body: unknown = yield* Effect.promise(() => response.json());
  return { response, body };
});

const requestProject = Effect.fn(function* (
  world: TestWorld,
  path = `/api/projects/${PROJECT_ID}`,
  authorization: string | null = AUTHORIZATION,
  init: RequestInit = {},
) {
  const { response, body } = yield* requestRoute(world, path, authorization, init);
  return { response, detail: body === null ? null : decodeProjectDetail(body) };
});

const visibleIds = (detail: ProjectDetail): ReadonlyArray<string> =>
  detail.sessions.map((row) => row.id);

describe("GET /projects/:id response", () => {
  it.effect("returns an empty project response without inventing hidden sessions", () =>
    Effect.gen(function* () {
      const { response, detail } = yield* requestProject(makeWorld([], []));

      expect(response.status).toBe(200);
      expect(detail?.project.id).toBe(PROJECT_ID);
      expect(detail?.sessions).toEqual([]);
      expect(detail?.hiddenEndedSessions).toBe(0);
      expect(detail?.worktrees).toEqual([]);
    }),
  );

  it.effect("reports zero while preserving live, captured, and unclassified sessions", () =>
    Effect.gen(function* () {
      const rows = [
        session({ id: "running", status: "running", hasTranscript: false }),
        session({ id: "captured", status: "failed", hasTranscript: true }),
        session({ id: "unclassified", status: "completed", hasTranscript: null }),
      ];
      const { detail } = yield* requestProject(makeWorld(rows));

      expect(detail?.hiddenEndedSessions).toBe(0);
      expect(detail === null ? [] : visibleIds(detail)).toEqual([
        "running",
        "captured",
        "unclassified",
      ]);
    }),
  );

  it.effect("hides and counts one ended session without a captured transcript", () =>
    Effect.gen(function* () {
      const rows = [
        session({ id: "hidden", status: "completed", hasTranscript: false }),
        session({ id: "captured", status: "completed", hasTranscript: true }),
      ];
      const { detail } = yield* requestProject(makeWorld(rows));

      expect(detail?.hiddenEndedSessions).toBe(1);
      expect(detail === null ? [] : visibleIds(detail)).toEqual(["captured"]);
      expect(detail?.worktreeAnnotations[0]?.sessions).toBe(1);
    }),
  );

  it.effect("hides and counts multiple ended sessions while retaining every live state", () =>
    Effect.gen(function* () {
      const rows = [
        session({ id: "hidden-completed", status: "completed", hasTranscript: false }),
        session({ id: "starting", status: "starting", hasTranscript: false }),
        session({ id: "hidden-failed", status: "failed", hasTranscript: false }),
        session({ id: "idle", status: "idle", hasTranscript: false }),
        session({ id: "hidden-stopped", status: "stopped", hasTranscript: false }),
        session({ id: "waiting", status: "waiting", hasTranscript: false }),
      ];
      const { detail } = yield* requestProject(makeWorld(rows));

      expect(detail?.hiddenEndedSessions).toBe(3);
      expect(detail === null ? [] : visibleIds(detail)).toEqual(["starting", "idle", "waiting"]);
      expect(detail?.worktreeAnnotations[0]?.liveSessions).toBe(3);
    }),
  );

  it.effect("returns the worktree and hidden count when every ended session is hidden", () =>
    Effect.gen(function* () {
      const rows = [
        session({ id: "completed", status: "completed", hasTranscript: false }),
        session({ id: "failed", status: "failed", hasTranscript: false }),
      ];
      const { detail } = yield* requestProject(makeWorld(rows));

      expect(detail?.sessions).toEqual([]);
      expect(detail?.hiddenEndedSessions).toBe(2);
      expect(detail?.worktrees.map((row) => row.id)).toEqual([WORKTREE_ID]);
      expect(detail?.worktreeAnnotations[0]?.sessions).toBe(0);
    }),
  );

  it.effect("includes dead ends on request and reports that the response hid none", () =>
    Effect.gen(function* () {
      const rows = [
        session({ id: "hidden", status: "completed", hasTranscript: false }),
        session({ id: "captured", status: "completed", hasTranscript: true }),
      ];
      const { detail } = yield* requestProject(
        makeWorld(rows),
        `/api/projects/${PROJECT_ID}?deadEnds=include`,
      );

      expect(detail?.hiddenEndedSessions).toBe(0);
      expect(detail === null ? [] : visibleIds(detail)).toEqual(["hidden", "captured"]);
      expect(detail?.worktreeAnnotations[0]?.sessions).toBe(2);
    }),
  );

  it.effect("keeps sessions and worktrees scoped to the requested project", () =>
    Effect.gen(function* () {
      const { detail } = yield* requestProject(
        makeWorld([
          session({ id: "requested-project-session", status: "completed", hasTranscript: true }),
        ]),
      );

      expect(detail?.project.id).toBe(PROJECT_ID);
      expect(detail === null ? [] : visibleIds(detail)).toEqual(["requested-project-session"]);
      expect(detail?.worktrees.map((row) => row.id)).toEqual([WORKTREE_ID]);
    }),
  );

  it.effect("runs the route's authorization middleware", () =>
    Effect.gen(function* () {
      const { response, detail } = yield* requestProject(makeWorld([]), undefined, null);

      expect(response.status).toBe(401);
      expect(detail).toBeNull();
    }),
  );

  it.effect("returns not found through the endpoint error schema", () =>
    Effect.gen(function* () {
      const { response, detail } = yield* requestProject(makeWorld([]), "/api/projects/missing");

      expect(response.status).toBe(404);
      expect(detail).toBeNull();
    }),
  );

  it.effect(
    "does not disclose an existing project's id, scope, or store path on adoption conflict",
    () =>
      Effect.gen(function* () {
        const world = makeWorld([]);
        const existing = world.projects[0];
        if (existing === undefined) throw new Error("The test world needs one existing project");

        const { response } = yield* requestProject(world, "/api/projects", AUTHORIZATION, {
          method: "POST",
          body: JSON.stringify({
            name: existing.name,
            source: "https://example.invalid/replacement.git",
          }),
        });
        const body: unknown = yield* Effect.promise(() => response.json());

        expect(response.status).toBe(422);
        expect(body).toEqual({
          _tag: "StoreFailure",
          message: `A project named "${existing.name}" already exists.`,
        });
        expect(JSON.stringify(body)).not.toContain(existing.id);
        expect(JSON.stringify(body)).not.toContain(existing.storePath);
      }),
  );

  it.effect.each([
    "https://oauth2:TOKEN-SECRET@github.com/org/leaky.git",
    "https://ghp_TOKEN-SECRET@github.com/org/leaky.git",
    "http://user:se'TOKEN-SECRET@github.com/org/leaky.git",
    'https://user:"TOKEN-SECRET"@github.com/org/leaky.git',
    "https://user:<TOKEN-SECRET>@github.com/org/leaky.git",
  ])(
    "refuses to adopt %s with the guidance an older client can show, clones nothing, and never echoes it",
    (source) =>
      Effect.gen(function* () {
        // The mocked store has no `adopt`: reaching it would answer 500.
        const { response } = yield* requestProject(makeWorld([]), "/api/projects", AUTHORIZATION, {
          method: "POST",
          body: JSON.stringify({ name: "leaky", source }),
        });
        const body = yield* Effect.promise(() => response.text());
        expect(response.status).toBe(422);
        expect(JSON.parse(body)).toEqual({
          _tag: "StoreFailure",
          message: REPOSITORY_URL_CREDENTIAL_GUIDANCE,
        });
        expect(body).not.toContain("TOKEN-SECRET");
        expect(body).not.toContain("leaky.git");
      }),
  );

  it.effect(
    "the public refresh route refuses Git's rewritten metadata destination before real transport",
    () =>
      Effect.gen(function* () {
        const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "mend-refresh-rewrite-"));
        const gitDir = nodePath.join(root, "repo.git");
        const requests: string[] = [];
        const recorder = http.createServer((request, response) => {
          requests.push(request.url ?? "");
          response.writeHead(404).end();
        });
        yield* Effect.promise(
          () => new Promise<void>((resolve) => recorder.listen(0, "127.0.0.1", resolve)),
        );
        const address = recorder.address();
        if (address === null || typeof address === "string")
          throw new Error("No recorder address.");
        try {
          execFileSync("git", ["init", "--bare", "-q", "--template=", gitDir]);
          const config = (key: string, value: string) =>
            execFileSync("git", ["-C", gitDir, "config", key, value]);
          const original = "http://140.82.112.3/public.git";
          config("remote.origin.url", original);
          config("url.http://169.254.169.254/private.git.insteadOf", original);
          config("http.proxy", `http://127.0.0.1:${address.port}`);
          const before = fs.readFileSync(nodePath.join(gitDir, "config"), "utf8");
          const initial = makeWorld([]);
          const world = {
            ...initial,
            projects: initial.projects.map((value) =>
              value.id === PROJECT_ID
                ? new Project({
                    ...value,
                    storePath: gitDir,
                    originUrl: original,
                    gitAuthMode: "mend-key",
                  })
                : value,
            ),
          };
          const { response } = yield* requestRoute(
            world,
            `/api/projects/${PROJECT_ID}/refresh`,
            AUTHORIZATION,
            { method: "POST" },
            Layer.mergeAll(
              Layer.mock(JobRunner, {}),
              StoreServicesLayer.pipe(Layer.provide(StoreConfig.layerFor(root))),
            ),
          );
          expect(response.status).toBe(422);
          expect(requests).toEqual([]);
          expect(yield* Effect.promise(() => response.text())).toContain(
            "169.254.169.254 is not a repository host",
          );
          expect(fs.readFileSync(nodePath.join(gitDir, "config"), "utf8")).toBe(before);
        } finally {
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) => {
                recorder.close((error) => {
                  if (error) {
                    reject(error);
                    return;
                  }
                  resolve();
                });
              }),
          );
          fs.rmSync(root, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "refuses a refresh of a store with a credential in its git config: what and who, no key text, path or command",
    () =>
      Effect.gen(function* () {
        // Review 5 of mend#640: an includeIf condition can hold a URL with a password (R5-2), and the
        // response scrubber mangled a copyable command (R5-3). The response says what and who; the
        // server log has the command.
        const gitDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "mend-refresh-refused-"));
        try {
          execFileSync("git", ["init", "--bare", "-q", gitDir]);
          const config = (...args: ReadonlyArray<string>) =>
            execFileSync("git", ["config", ...args], { cwd: gitDir });
          config(
            'includeIf.hasconfig:remote.*.url:https://u:p"SECRET-TAIL@github.com/review/*.path',
            "missing.gitconfig",
          );
          config("remote.origin.url", "ssh://git:SSH-TOKEN@github.com/review/fixture.git");
          config(
            "--add",
            "remote.origin.pushurl",
            "https://oauth2:TOKEN-SECRET@github.com/review/x.git",
          );
          const { response } = yield* requestRoute(
            makeWorld([]),
            `/api/projects/${PROJECT_ID}/refresh`,
            AUTHORIZATION,
            { method: "POST" },
            Layer.mergeAll(
              Layer.mock(JobRunner, {}),
              storeMock({ refreshFromOrigin: () => refuseRemoteCredentials(gitDir) }),
            ),
          );
          const body = yield* Effect.promise(() => response.text());
          expect(response.status).toBe(422);
          const { message } = Schema.decodeUnknownSync(
            Schema.fromJsonString(Schema.Struct({ _tag: Schema.String, message: Schema.String })),
          )(body);
          expect(message).toContain("an includeIf condition (an include, which Mend never writes)");
          expect(message).toContain("remote.origin.url (a login or token");
          expect(message).toContain("remote.origin.pushurl (a login or token");
          expect(message).toContain("the server log names the exact command");
          for (const absent of [
            "SECRET-TAIL",
            "SSH-TOKEN",
            "TOKEN-SECRET",
            "git --git-dir",
            gitDir,
            "<path>",
          ]) {
            expect(body).not.toContain(absent);
          }
        } finally {
          fs.rmSync(gitDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect("refuses a local path at adoption with its reason, not a bare 400", () =>
    Effect.gen(function* () {
      const { response } = yield* requestProject(makeWorld([]), "/api/projects", AUTHORIZATION, {
        method: "POST",
        body: JSON.stringify({ name: "local", source: "/srv/repos/local" }),
      });
      expect(response.status).toBe(422);
      expect(yield* Effect.promise(() => response.json())).toEqual({
        _tag: "StoreFailure",
        message: REPOSITORY_CLONE_URL_GUIDANCE,
      });
    }),
  );

  it.effect(
    "refuses ambient from an older client with the modes that replace it, before any clone",
    () =>
      Effect.gen(function* () {
        // The mocked store has no `adopt`: reaching it would answer 500.
        const adopt = yield* requestProject(makeWorld([]), "/api/projects", AUTHORIZATION, {
          method: "POST",
          body: JSON.stringify({
            name: "hello",
            source: "git@github.com:octocat/Hello-World.git",
            gitAuthMode: "ambient",
          }),
        });
        expect(adopt.response.status).toBe(422);
        expect(yield* Effect.promise(() => adopt.response.json())).toEqual({
          _tag: "StoreFailure",
          message: AMBIENT_REMOVED_GUIDANCE,
        });
        const switched = yield* requestProject(
          makeWorld([]),
          `/api/projects/${PROJECT_ID}/git-auth`,
          AUTHORIZATION,
          { method: "PUT", body: JSON.stringify({ gitAuthMode: "ambient" }) },
        );
        expect(switched.response.status).toBe(422);
        expect(yield* Effect.promise(() => switched.response.json())).toEqual({
          _tag: "StoreFailure",
          message: AMBIENT_REMOVED_GUIDANCE,
        });
        expect(AMBIENT_REMOVED_GUIDANCE).toContain("--auth mend-key");
        expect(AMBIENT_REMOVED_GUIDANCE).toContain("--auth bridge");
      }),
  );

  it.effect(
    "imports .agents/skills into the adopted project's library only, and keeps adoption when sync fails",
    () =>
      Effect.gen(function* () {
        const adoptedSha = Sha.make("1111111111111111111111111111111111111111");
        const skillMd = "---\nname: linear\ndescription: Linear ticket workflow\n---\nUse SLNT.\n";
        const encoder = new TextEncoder();
        const storeOverride = storeMock({
          adopt: () =>
            Effect.succeed({
              storePath: "/store/agent-home/repo.git",
              defaultBranch: "main",
              headSha: adoptedSha,
            }),
          listSubtreeBlobs: (_dir, _rev, prefix) =>
            Effect.succeed(
              prefix === ".agents/skills"
                ? [{ path: ".agents/skills/linear/SKILL.md", size: skillMd.length }]
                : [],
            ),
          readBlob: (_dir, _rev, relative) =>
            Effect.succeed(
              relative === ".agents/skills/linear/SKILL.md"
                ? {
                    bytes: encoder.encode(skillMd),
                    size: skillMd.length,
                    truncated: false,
                    binary: false,
                  }
                : null,
            ),
        });

        const synced: Array<{
          readonly owner: SkillOwner;
          readonly bundles: ReadonlyArray<SkillBundleInput>;
          readonly prune: boolean;
        }> = [];
        const ok = yield* requestRoute(
          makeWorld([]),
          "/api/projects",
          AUTHORIZATION,
          {
            method: "POST",
            body: JSON.stringify({
              name: "agent-home",
              source: "https://github.com/sealant-sh/agent-home.git",
            }),
          },
          Layer.mergeAll(
            Layer.mock(JobRunner, {}),
            storeOverride,
            Layer.mock(SkillsRepo, {
              sync: (owner, bundles, options) =>
                Effect.sync(() => {
                  synced.push({ owner, bundles, prune: options.prune });
                  return { created: ["linear"], updated: [], unchanged: [], removed: [] };
                }),
            }),
          ),
        );
        expect(ok.response.status).toBe(200);
        const createdId = Schema.decodeUnknownSync(Schema.Struct({ id: ProjectId }))(ok.body).id;
        expect(synced).toEqual([
          {
            owner: { scope: "project", projectId: createdId },
            prune: false,
            bundles: [
              {
                name: "linear",
                description: "Linear ticket workflow",
                files: [{ path: "SKILL.md", contents: skillMd }],
              },
            ],
          },
        ]);

        const degraded = yield* requestRoute(
          makeWorld([]),
          "/api/projects",
          AUTHORIZATION,
          {
            method: "POST",
            body: JSON.stringify({
              name: "agent-home-2",
              source: "https://github.com/sealant-sh/agent-home.git",
            }),
          },
          Layer.mergeAll(
            Layer.mock(JobRunner, {}),
            storeOverride,
            Layer.mock(SkillsRepo, {
              sync: () => Effect.fail(new SkillInvalidError({ message: "db hiccup" })),
            }),
          ),
        );
        expect(degraded.response.status).toBe(200);
      }),
  );

  it.effect("counts the Services that keep a session's workspace up", () =>
    Effect.gen(function* () {
      const rows = [
        session({ id: "held", status: "idle", hasTranscript: true }),
        session({ id: "quiet", status: "completed", hasTranscript: true }),
      ];
      const world = {
        ...makeWorld(rows),
        liveServices: new Map([
          [SessionId.make("held"), 3],
          [SessionId.make("quiet"), 0],
        ]),
      };
      const { detail } = yield* requestProject(world);

      const facts = new Map(
        (detail?.annotations ?? []).map((annotation) => [annotation.sessionId, annotation]),
      );
      expect(facts.get("held")?.liveServices).toBe(3);
      expect(facts.get("quiet")?.liveServices).toBe(0);
    }),
  );
});

/** Every job a route queued, in order. */
type EnqueuedJob = Parameters<JobRunner["Service"]["enqueue"]>[0];
const recordingJobs = (enqueued: Array<EnqueuedJob>) =>
  Layer.mock(JobRunner, {
    enqueue: (job) =>
      Effect.sync(() => {
        enqueued.push(job);
        return { _tag: "Absorbed", running: false };
      }),
  });
const put = (body: unknown): RequestInit => ({ method: "PUT", body: JSON.stringify(body) });

/** A ref the store does not know, as git answers it. */
const unknownRef = (ref: string) =>
  Effect.fail(new GitError({ args: ["ls-tree", ref], cwd: "/store", exitCode: 128, stderr: "" }));

const expectedInstallJob = (projectId: ProjectId, requester: string): EnqueuedJob => ({
  name: "dependency-install",
  payload: { projectId, requestedByUserId: requester },
  idempotencyKey: `dependency-install:${projectId}:2026-09-12T10:00:00.000Z`,
});

describe("automatic install routes", () => {
  const withProjects = (installEnabled: boolean): TestWorld => {
    const world = makeWorld([]);
    return {
      ...world,
      projects: world.projects.map((row) => new Project({ ...row, installEnabled })),
    };
  };
  const callers = [
    { projectId: PROJECT_ID, authorization: AUTHORIZATION, requester: "user-project-detail" },
    {
      projectId: OTHER_PROJECT_ID,
      authorization: OTHER_AUTHORIZATION,
      requester: "other-install-owner",
    },
  ];

  for (const [before, after, queued] of [
    [false, true, ["dependency-install"]],
    [true, true, []],
    [true, false, []],
    [false, false, []],
  ] as const) {
    it.effect(
      `PUT install-enabled ${before ? "on" : "off"} → ${after ? "on" : "off"} queues ${queued.length === 0 ? "nothing" : "the install job"}`,
      () =>
        Effect.gen(function* () {
          for (const caller of callers) {
            const enqueued: Array<EnqueuedJob> = [];
            const { response, body } = yield* requestRoute(
              withProjects(before),
              `/api/projects/${caller.projectId}/install-enabled`,
              caller.authorization,
              put({ installEnabled: after }),
              Layer.mergeAll(recordingJobs(enqueued), storeMock({})),
            );
            expect(response.status).toBe(200);
            expect(Schema.decodeUnknownSync(Project)(body)).toMatchObject({
              id: caller.projectId,
              installEnabled: after,
            });
            expect(enqueued.map((job) => job.name)).toEqual(queued);
            expect(enqueued).toEqual(
              queued.length === 0 ? [] : [expectedInstallJob(caller.projectId, caller.requester)],
            );
          }
        }),
    );
  }

  it.effect(
    "PUT install-command keeps the old payload, and queues nothing while automatic install is off",
    () =>
      Effect.gen(function* () {
        for (const installEnabled of [true, false])
          for (const caller of callers) {
            const enqueued: Array<EnqueuedJob> = [];
            const { response, body } = yield* requestRoute(
              withProjects(installEnabled),
              `/api/projects/${caller.projectId}/install-command`,
              caller.authorization,
              put({ installCommand: "  pnpm install  " }),
              Layer.mergeAll(recordingJobs(enqueued), storeMock({})),
            );
            expect(response.status).toBe(200);
            expect(Schema.decodeUnknownSync(Project)(body)).toMatchObject({
              id: caller.projectId,
              installCommand: "pnpm install",
            });
            expect(enqueued).toEqual(
              installEnabled ? [expectedInstallJob(caller.projectId, caller.requester)] : [],
            );
          }
      }),
  );

  it.effect.each([
    {
      route: "install-enabled",
      before: false,
      payload: { installEnabled: true },
      expected: { installEnabled: true },
    },
    {
      route: "install-command",
      before: true,
      payload: { installCommand: "  pnpm install  " },
      expected: { installCommand: "pnpm install" },
    },
  ])(
    "saving $route stays successful when its best-effort job enqueue fails",
    ({ route, before, payload, expected }) =>
      Effect.gen(function* () {
        const caller = callers[1];
        if (caller === undefined) throw new Error("Missing second install caller");
        const attempted: Array<EnqueuedJob> = [];
        const { response, body } = yield* requestRoute(
          withProjects(before),
          `/api/projects/${caller.projectId}/${route}`,
          caller.authorization,
          put(payload),
          Layer.mergeAll(
            Layer.mock(JobRunner, {
              enqueue: (job) => {
                attempted.push(job);
                return Effect.fail(
                  new JobEnqueueError({
                    job: job.name,
                    cause: new Error("owned fixture queue unavailable"),
                  }),
                );
              },
            }),
            storeMock({}),
          ),
        );
        expect(response.status).toBe(200);
        expect(Schema.decodeUnknownSync(Project)(body)).toMatchObject({
          id: caller.projectId,
          ...expected,
        });
        expect(attempted).toEqual([expectedInstallJob(caller.projectId, caller.requester)]);
      }),
  );

  const detect = Effect.fn(function* (
    listTopLevel: (ref: string) => Effect.Effect<FileListing, GitError>,
  ) {
    const { response, body } = yield* requestRoute(
      makeWorld([]),
      `/api/projects/${PROJECT_ID}/install-detection`,
      AUTHORIZATION,
      {},
      Layer.mergeAll(
        Layer.mock(JobRunner, {}),
        storeMock({ listTopLevel: (_dir, ref) => listTopLevel(ref) }),
      ),
    );
    expect(response.status).toBe(200);
    return body;
  });
  it.effect(
    "GET install-detection reads origin's default branch first, as a launch bases on it",
    () =>
      Effect.gen(function* () {
        const asked: Array<string> = [];
        const body = yield* detect((ref) =>
          Effect.sync(() => {
            asked.push(ref);
            return { files: ["package.json", "pnpm-lock.yaml", "src/"], truncated: false };
          }),
        );
        expect(body).toEqual({
          ref: "origin/main",
          read: true,
          command: "pnpm install --frozen-lockfile",
          from: "pnpm-lock.yaml",
        });
        expect(asked).toEqual(["refs/remotes/origin/main"]);
      }),
  );

  it.effect("GET install-detection falls back to the local branch when origin's is unknown", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const body = yield* detect((ref) => {
        asked.push(ref);
        return ref === "main"
          ? Effect.succeed({ files: ["README.md"], truncated: false })
          : unknownRef(ref);
      });
      expect(body).toEqual({ ref: "main", read: true, command: null, from: null });
      expect(asked).toEqual(["refs/remotes/origin/main", "main"]);
    }),
  );

  it.effect("GET install-detection says not read when no tree can be read", () =>
    Effect.gen(function* () {
      expect(yield* detect(unknownRef)).toEqual({
        ref: "main",
        read: false,
        command: null,
        from: null,
      });
    }),
  );
});
