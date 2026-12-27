import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { PgClient } from "@effect/sql-pg";
import {
  AuthMiddleware,
  accessKeysGroup,
  accountOrganizationsGroup,
  cliAuthGroup,
  NotFound,
  organizationGroup,
  pairGroup,
  projectsGroup,
  RemovalFence,
  SessionNotSteerable,
  userDevicesGroup,
} from "@mend/api-contracts";
import { Auth, RegistrationPolicy } from "@mend/auth";
import {
  AgentConversationReposLayer,
  AuditEventsRepo,
  HotWorkspacesRepo,
  migrations,
  OrganizationSettingsRepo,
  OrganizationsRepo,
  OrganizationMembersRepo,
  OrganizationInvitationsRepo,
  OrganizationReposLayer,
  ProjectMountsRepo,
  ProjectServiceRecipesRepo,
  ProjectRepositories,
  ProjectsRepo,
  FeatureCatalogueRepo,
  ProjectReposLayer,
  ResourceArchivesRepo,
  ResourcesRepo,
  ServiceForwardsRepo,
  SessionProcessReposLayer,
  SessionRepositoriesRepo,
  SessionReposLayer,
  SettingsRepo,
  UpgradeTicketsRepo,
  upgradeTicketScope,
  AccessKeysRepo,
  DevicesRepo,
  InstanceRolesRepo,
  MemberRevocationsRepo,
  MendDB,
  ServicesRepo,
  SessionControlEventsRepo,
  ImportedConversationsRepo,
  SkillsRepo,
  SlackLinksRepo,
  UserEvents,
  UserGitAccessRepo,
  UserGitAuthorRepo,
  UsersRepo,
  WorktreeChangesRepo,
  WorktreesRepo,
  EventPublisher,
  SessionEmbedsRepo,
} from "@mend/db";
import { postgresTestConfig } from "@mend/db/testing";
import { type OrganizationId, ProjectId, SessionId, defaultWorkspaceImage } from "@mend/domain";
import { UNREAD } from "@mend/domain/runtime-support-fixtures";
import { InferenceProvider } from "@mend/inference";
import { JobRunner } from "@mend/jobs";
import { makePublicNetwork, NetworkConfig, PublicOrigin } from "@mend/network";
import { sealantNodesEmptyLayer, workspaceRuntimesReportOf } from "@mend/sealant";
import { sealantPlatformMock } from "@mend/sealant/test-client";
import {
  ResourceStatusReads,
  WorktreeReads,
  LaunchActions,
  MaintenanceActions,
} from "@mend/sessions";
import {
  AgentBridge,
  DeploymentConfig,
  MendKeys,
  makeSourcePolicy,
  SourcePolicy,
  StoreConfig,
  StoreServicesLayer,
} from "@mend/store";
import { layer } from "@mend/test-ci/effect-vitest";
import {
  ConfigProvider,
  Context,
  Effect,
  Layer,
  Option,
  Redacted,
  Schema,
  String as Str,
} from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, describe, expect } from "vitest";

import { ProjectAccess } from "../access.ts";
import { Adoptions } from "../adoptions.ts";
import { Budgets, DEFAULT_BUDGET_LIMITS, makeBudgets } from "../budgets.ts";
import { ConnectionRegistry } from "../connections.ts";
import { errorBoundary } from "../error-boundary.ts";
import { ExposureConfig } from "../exposure.ts";
import { GithubIdentity } from "../github-identity.ts";
import { MemberRemoval } from "../member-removal.ts";
import { NodeRevoker } from "../node-revocation.ts";
import { ProjectCreation } from "../project-creation.ts";
import { RemovalFenceLayer } from "../removal-refusal.ts";
import { Removal, RemovedProjects } from "../removal.ts";
import { SessionSteering } from "../session-steering.ts";
import { SshKeyRevoker } from "../ssh-key-revocation.ts";
import { TenancyConfig } from "../tenancy.ts";
import { AccessKeysHandlers } from "./access-keys.ts";
import { AuthMiddlewareLayer } from "./api-live.ts";
import { DevicePairingHandlers } from "./devices.ts";
import { Gh } from "./github.ts";
import { AccountOrganizationsHandlers, OrganizationHandlers } from "./organization.ts";
import { isUpgradeCaller, resolveUpgradeCaller } from "./upgrade-tickets.ts";
import { ProjectsHandlers } from "./workbench.ts";

/**
 * Access keys (docs/adr/0023-access-keys.md) as an automation uses them: minted over HTTP by a
 * signed-in person, presented as `Authorization: Bearer mak_…` to the real Auth, PostgreSQL and
 * the real project access and steering rules.
 */

const postgres = postgresTestConfig();
const database = `mend_access_keys_${process.pid}_${Date.now()}`;
const databaseUrl = new URL(postgres.adminUrl);
databaseUrl.pathname = `/${database}`;
const origin = "http://localhost:3105";
const network = makePublicNetwork(Schema.decodeUnknownSync(PublicOrigin)(origin), []);
const config = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    DATABASE_URL: databaseUrl.toString(),
    BETTER_AUTH_SECRET: "disposable-access-key-test-secret-32-bytes",
    MEND_STATIC_TOKEN: "",
  }),
);
const storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mend-access-keys-"));

const databaseLayer = MendDB.layer.pipe(
  Layer.provideMerge(
    PgClient.layer({
      url: Redacted.make(databaseUrl.toString()),
      transformResultNames: Str.snakeToCamel,
      maxConnections: 6,
    }),
  ),
);
const repos = Layer.mergeAll(
  AccessKeysRepo.layer,
  AgentConversationReposLayer,
  AuditEventsRepo.layer,
  DevicesRepo.layer,
  InstanceRolesRepo.layer,
  OrganizationReposLayer,
  FeatureCatalogueRepo.layer,
  ProjectReposLayer,
  ProjectRepositories.layer,
  ServicesRepo.layer,
  SessionProcessReposLayer,
  ImportedConversationsRepo.layer,
  SessionReposLayer,
  SkillsRepo.layer,
  UpgradeTicketsRepo.layer,
  UserGitAccessRepo.layer,
  UserGitAuthorRepo.layer,
  WorktreeChangesRepo.layer,
  WorktreesRepo.layer,
  SessionControlEventsRepo.layer,
  UserEvents.layer,
  MemberRevocationsRepo.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(UsersRepo.layer, DevicesRepo.layer, SlackLinksRepo.layer)),
  ),
);
const unused = Layer.mergeAll(
  Layer.succeed(
    SourcePolicy,
    makeSourcePolicy({ profile: "operator", allowedHosts: [], resolve: async () => [] }),
  ),
  Layer.mock(AgentBridge, { socketPath: () => "/unused/agent.sock" }),
  Layer.mock(MendKeys, {}),
  Layer.mock(ServiceForwardsRepo, {}),
  Layer.mock(ResourcesRepo, {}),
  ResourceStatusReads.layerNone,
  Layer.mergeAll(
    Layer.mock(LaunchActions, {
      launchUnderWay: () => false,
      personLayoutPossible: () => Effect.succeed(false),
    }),
    Layer.mock(MaintenanceActions, {
      reconcileHotSessions: () => Effect.void,
      windDownPerson: () => Effect.succeed({ stopped: 0, retired: [], remaining: 0 }),
    }),
  ),
  Layer.mock(ConnectionRegistry, {
    closeForUser: () => Effect.succeed(0),
    closeForMembership: () => Effect.succeed(0),
  }),
  Layer.mock(SshKeyRevoker, { attempt: () => Effect.succeed({ removed: 0, outstanding: 0 }) }),
  Layer.mock(NodeRevoker, { attempt: () => Effect.succeed({ revoked: 0, outstanding: 0 }) }),
  Layer.mock(ResourceArchivesRepo, {}),
  Layer.mock(OrganizationSettingsRepo, {}),
  Layer.mock(SettingsRepo, {}),
  Layer.mock(ProjectMountsRepo, {}),
  Layer.mock(ProjectServiceRecipesRepo, {}),
  workspaceRuntimesReportOf(UNREAD),
  Layer.mock(HotWorkspacesRepo, {}),
  sealantPlatformMock({}),
  Layer.mock(JobRunner, {}),
  Layer.mock(WorktreeReads, {}),
  Layer.mock(Gh, {}),
  Layer.mock(GithubIdentity, {}),
  Layer.mock(SessionRepositoriesRepo, { listForProject: () => Effect.succeed([]) }),
  Layer.mock(Removal, {}),
  Layer.mock(RemovedProjects, {}),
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
);
const authLayer = Auth.layer.pipe(
  Layer.provide(
    Layer.succeed(RegistrationPolicy, {
      decide: () => Effect.succeed({ kind: "bootstrap" }),
      registered: () => Effect.void,
    }),
  ),
);
const dependencies = Layer.mergeAll(
  SessionEmbedsRepo.layerMemory,
  Layer.succeed(Budgets, makeBudgets(DEFAULT_BUDGET_LIMITS)),
  SessionSteering.layer,
  ProjectCreation.layer,
  Layer.mock(InferenceProvider, {}),
  Adoptions.layer.pipe(Layer.provide(EventPublisher.layer)),
  MemberRemoval.layer.pipe(Layer.provide(sealantNodesEmptyLayer)),
).pipe(
  Layer.provideMerge(ProjectAccess.layer),
  Layer.provideMerge(
    Layer.mergeAll(
      repos,
      unused,
      authLayer,
      StoreServicesLayer.pipe(Layer.provide(StoreConfig.layerFor(storeRoot))),
    ),
  ),
  Layer.provideMerge(Layer.succeed(NetworkConfig, network)),
  Layer.provideMerge(databaseLayer),
  Layer.provide(config),
);
type Services = Layer.Success<typeof dependencies>;

/** The gate `POST /api/sessions/:id/messages` passes before it reaches the engine. */
const steeringGroup = HttpApiGroup.make("steering")
  .add(
    HttpApiEndpoint.post("steer", "/steer/:id", {
      params: Schema.Struct({ id: SessionId }),
      error: [NotFound, SessionNotSteerable],
    }),
  )
  .middleware(AuthMiddleware);
const testApi = HttpApi.make("mend")
  .add(accessKeysGroup)
  .add(userDevicesGroup)
  .add(pairGroup)
  .add(cliAuthGroup)
  .add(projectsGroup)
  .add(steeringGroup)
  .add(organizationGroup)
  .add(accountOrganizationsGroup)
  .middleware(RemovalFence)
  .prefix("/api");
const SteeringHandlers = HttpApiBuilder.group(testApi, "steering", (handlers) =>
  handlers.handle("steer", ({ params }) =>
    Effect.gen(function* () {
      yield* (yield* SessionSteering).session(params.id);
    }),
  ),
);
const api = Layer.mergeAll(
  HttpApiBuilder.layer(testApi).pipe(
    Layer.provide(
      Layer.mergeAll(
        AccessKeysHandlers,
        DevicePairingHandlers.pipe(Layer.provide(ExposureConfig.layerTest)),
        ProjectsHandlers,
        SteeringHandlers,
        OrganizationHandlers,
        AccountOrganizationsHandlers,
      ),
    ),
    Layer.provide(AuthMiddlewareLayer.pipe(Layer.provide(SessionEmbedsRepo.layerMemory))),
    Layer.provide(RemovalFenceLayer),
  ),
  errorBoundary({ mode: "redacted" }),
).pipe(Layer.provide(HttpServer.layerServices));
const makeHandler = (context: Context.Context<Services>) =>
  HttpRouter.toWebHandler(api.pipe(Layer.provide(Layer.succeedContext(context))), {
    disableLogger: true,
  });
let web: ReturnType<typeof makeHandler> | undefined;

const admin = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(PgClient.layer({ url: Redacted.make(postgres.adminUrl) })),
      Effect.scoped,
    ),
  );
const sql = <A>(work: (client: SqlClient.SqlClient) => Effect.Effect<A, unknown>) =>
  Effect.flatMap(SqlClient.SqlClient, work).pipe(Effect.orDie);

const call = Effect.fn(function* (
  bearer: string | null,
  method: "GET" | "POST" | "PUT" | "DELETE",
  route: string,
  body?: unknown,
  scheme = "Bearer",
  accountProjects = false,
) {
  const context = yield* Effect.context<Services>();
  const current = web;
  if (current === undefined) return yield* Effect.die("the API is built with the seeded world");
  const headers = new Headers({ "content-type": "application/json" });
  if (accountProjects) headers.set("x-mend-project-scope", "account");
  if (bearer !== null) headers.set("authorization", `${scheme} ${bearer}`);
  const response = yield* Effect.promise(() =>
    current.handler(
      new Request(`${origin}/api${route}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      context,
    ),
  );
  const text = yield* Effect.promise(() => response.text());
  return { status: response.status, body: text === "" ? null : JSON.parse(text) };
});

const SignedUp = Schema.Struct({ user: Schema.Struct({ id: Schema.String }) });
const signUp = Effect.fn(function* (email: string, name: string) {
  const response = yield* Effect.flatMap(Auth, (auth) =>
    auth.handler(
      new Request(`${origin}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ email, name, password: "disposable-access-key-password" }),
      }),
    ),
  );
  expect(response.status).toBe(200);
  const account = Schema.decodeUnknownSync(SignedUp)(yield* Effect.promise(() => response.json()));
  const bearer = response.headers.get("set-auth-token");
  if (bearer === null) throw new Error("sign-up issued no bearer");
  return { id: account.user.id, bearer };
});

const WireKey = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  organizationId: Schema.String,
  createdAt: Schema.String,
  lastUsedAt: Schema.NullOr(Schema.String),
  expiresAt: Schema.NullOr(Schema.String),
});
const Created = Schema.Struct({ key: WireKey, secret: Schema.String });
const Listed = Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String }));
const WireProjects = Schema.Array(Schema.Struct({ id: Schema.String }));

const createKey = Effect.fn(function* (
  signIn: string,
  name: string,
  expiresInDays: number | null = 90,
) {
  const answer = yield* call(signIn, "POST", "/me/access-keys", { name, expiresInDays });
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return Schema.decodeUnknownSync(Created)(answer.body);
});
const listedIds = Effect.fn(function* (bearer: string, route: "/me/access-keys" | "/me/devices") {
  const answer = yield* call(bearer, "GET", route);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return Schema.decodeUnknownSync(Listed)(answer.body).map((row) => row.id);
});
const visibleProjects = Effect.fn(function* (bearer: string, accountProjects = false) {
  const answer = yield* call(bearer, "GET", "/projects", undefined, "Bearer", accountProjects);
  if (answer.status !== 200) return answer.status;
  return Schema.decodeUnknownSync(WireProjects)(answer.body)
    .map((project) => project.id)
    .toSorted();
});
const signInAgain = Effect.fn(function* (email: string) {
  const response = yield* Effect.flatMap(Auth, (auth) =>
    auth.handler(
      new Request(`${origin}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ email, password: "disposable-access-key-password" }),
      }),
    ),
  );
  expect(response.status).toBe(200);
  const bearer = response.headers.get("set-auth-token");
  if (bearer === null) throw new Error("sign-in issued no bearer");
  return bearer;
});
const ActiveOrganization = Schema.Struct({ organization: Schema.Struct({ id: Schema.String }) });
const activeOf = Effect.fn(function* (bearer: string) {
  const answer = yield* call(bearer, "GET", "/organization");
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return Schema.decodeUnknownSync(ActiveOrganization)(answer.body).organization.id;
});
const switchTo = Effect.fn(function* (bearer: string, organizationId: OrganizationId) {
  const answer = yield* call(bearer, "PUT", "/account/organizations/active", { organizationId });
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
});
const reads = (bearer: string, ...keys: ReadonlyArray<string>) =>
  Effect.forEach(
    keys,
    (key) =>
      Effect.map(
        call(bearer, "GET", `/projects/${project(key)}`),
        (answer) => [key, answer.status] as const,
      ),
    { concurrency: "unbounded" },
  ).pipe(Effect.map(Object.fromEntries));
const pinsOf = (userId: string) =>
  sql(
    (client) => client<{ readonly credential: string; readonly organizationId: string }>`
      SELECT credential, organization_id FROM credential_organizations
       WHERE user_id = ${userId} ORDER BY credential`,
  );
const keyPins = () =>
  sql(
    (client) =>
      client<{
        readonly credential: string;
      }>`SELECT credential FROM credential_organizations WHERE credential LIKE 'key:%'`,
  );

const auditOf = (organizationId: OrganizationId) =>
  Effect.flatMap(AuditEventsRepo, (audit) =>
    audit.listForOrganization(organizationId, { beforeId: null, limit: 200 }),
  );

interface Person {
  readonly id: string;
  readonly bearer: string;
}
let ana: Person;
let ben: Person;
let cleo: Person;
let acme: OrganizationId;
let globex: OrganizationId;

const project = (key: string) => ProjectId.make(`project-${key}`);
const anaSession = SessionId.make("session-ana");
const cleoSession = SessionId.make("session-cleo");

const caller = (headers: Headers, url: string) =>
  Effect.gen(function* () {
    return yield* resolveUpgradeCaller({
      auth: yield* Auth,
      tickets: yield* UpgradeTicketsRepo,
      organizations: yield* OrganizationMembersRepo,
      urlBearers: { mode: "accept" },
      headers,
      url: new URL(url),
      target: "tty",
    });
  });

describe.skipIf(postgres.skip)("access keys through real Auth and PostgreSQL", () => {
  beforeAll(() =>
    admin(
      Effect.flatMap(SqlClient.SqlClient, (client) => client.unsafe(`CREATE DATABASE ${database}`)),
    ),
  );
  const seedWorld = Effect.fn(function* () {
    yield* Effect.forEach(
      Object.entries(migrations).toSorted(([a], [b]) => a.localeCompare(b)),
      ([, migration]) => migration,
      { discard: true },
    );
    const built = makeHandler(yield* Effect.context<Services>());
    web = built;
    yield* Effect.addFinalizer(() => Effect.promise(() => built.dispose()));
    ana = yield* signUp("ana@example.invalid", "Ana");
    ben = yield* signUp("ben@example.invalid", "Ben");
    cleo = yield* signUp("cleo@example.invalid", "Cleo");
    const orgs = yield* Effect.gen(function* () {
      const organizations = yield* OrganizationsRepo;
      const organizationMembers = yield* OrganizationMembersRepo;
      const home = yield* organizations.create("Acme", null);
      const elsewhere = yield* organizations.create("Globex", null);
      yield* organizationMembers.addMember(home.id, ana.id, "owner", null);
      yield* organizationMembers.addMember(home.id, ben.id, "member", null);
      yield* organizationMembers.addMember(elsewhere.id, cleo.id, "owner", null);
      const projects = yield* ProjectsRepo;
      const rows = [
        { key: "a-shared", org: home.id, visibility: "shared", creator: ana.id },
        { key: "a-private-ana", org: home.id, visibility: "private", creator: ana.id },
        { key: "a-private-ben", org: home.id, visibility: "private", creator: ben.id },
        { key: "b-shared", org: elsewhere.id, visibility: "shared", creator: cleo.id },
      ] as const;
      for (const row of rows) {
        yield* projects.create({
          id: project(row.key),
          organizationId: row.org,
          visibility: row.visibility,
          createdByUserId: row.creator,
          name: row.key,
          originUrl: null,
          workspaceImage: defaultWorkspaceImage,
          storePath: `/elsewhere/${row.key}/repo.git`,
          defaultBranch: "main",
          adoptedSha: null,
          gitAuthMode: "mend-key",
        });
      }
      return { home: home.id, elsewhere: elsewhere.id };
    });
    acme = orgs.home;
    globex = orgs.elsewhere;
    yield* sql((client) =>
      Effect.gen(function* () {
        for (const [session, key, owner] of [
          [anaSession, "a-shared", ana.id],
          [cleoSession, "b-shared", cleo.id],
        ] as const) {
          yield* client`INSERT INTO worktrees (id,project_id,name,directory,branch,base_sha)
            VALUES (${`wt-${session}`},${project(key)},'wt','wt','mend/wt','abc')`;
          yield* client`INSERT INTO agent_sessions
            (id,project_id,worktree_id,harness,worktree,branch,base_sha,owner_user_id)
            VALUES (${session},${project(key)},${`wt-${session}`},'claude','wt','mend/wt','abc',${owner})`;
        }
      }),
    );
  });

  afterAll(async () => {
    await admin(
      Effect.flatMap(SqlClient.SqlClient, (client) =>
        client.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`),
      ),
    );
    fs.rmSync(storeRoot, { recursive: true, force: true });
  });

  const world = Layer.effectDiscard(seedWorld()).pipe(Layer.provideMerge(dependencies));
  // Real PostgreSQL and Auth on the live clock: sign-ins, expiries and audit times are real.
  layer(world, { excludeTestServices: true })("with a seeded world", (it) => {
    it.effect("works as a bearer on the API, as its person, in their organization only", () =>
      Effect.gen(function* () {
        const created = yield* createKey(ben.bearer, "ci-bot");
        expect(created.secret.startsWith(`mak_${created.key.id}_`)).toBe(true);
        expect(created.key).toMatchObject({
          name: "ci-bot",
          organizationId: acme,
          lastUsedAt: null,
        });
        expect(yield* visibleProjects(created.secret)).toEqual([
          project("a-private-ben"),
          project("a-shared"),
        ]);
        const otherProject = yield* call(created.secret, "GET", `/projects/${project("b-shared")}`);
        const otherSession = yield* call(created.secret, "POST", `/steer/${cleoSession}`);
        expect([otherProject.status, otherSession.status]).toEqual([404, 404]);
      }),
    );

    it.effect(
      "is refused once revoked, expired, deactivated, or its person leaves the organization",
      () =>
        Effect.gen(function* () {
          const revoked = yield* createKey(ben.bearer, "revoked");
          const expired = yield* createKey(ben.bearer, "expired");
          const departed = yield* createKey(cleo.bearer, "departed");
          for (const key of [revoked, expired, departed]) {
            expect(yield* visibleProjects(key.secret)).not.toBe(401);
          }

          expect(
            (yield* call(ben.bearer, "DELETE", `/me/access-keys/${revoked.key.id}`)).status,
          ).toBe(200);
          yield* sql(
            (client) =>
              client`UPDATE device_tokens SET expires_at = now() - interval '1 second' WHERE id = ${expired.key.id}`,
          );
          yield* sql(
            (client) =>
              client`DELETE FROM organization_members WHERE organization_id = ${globex} AND user_id = ${cleo.id}`,
          );
          expect({
            revoked: yield* visibleProjects(revoked.secret),
            expired: yield* visibleProjects(expired.secret),
            departed: yield* visibleProjects(departed.secret),
            // Expired keys stay listed until revoked, so their person sees why a job stopped.
            listed: (yield* listedIds(ben.bearer, "/me/access-keys")).includes(expired.key.id),
          }).toEqual({ revoked: 401, expired: 401, departed: 401, listed: true });
          yield* sql(
            (client) =>
              client`INSERT INTO organization_members (organization_id, user_id, role) VALUES (${globex}, ${cleo.id}, 'owner')`,
          );

          const deactivated = yield* signUp("dee@example.invalid", "Dee");
          yield* Effect.flatMap(OrganizationMembersRepo, (organizations) =>
            organizations.addMember(acme, deactivated.id, "member", null),
          );
          const deesKey = yield* createKey(deactivated.bearer, "dee");
          expect(yield* visibleProjects(deesKey.secret)).not.toBe(401);
          yield* sql(
            (client) =>
              client`UPDATE "user" SET "deactivatedAt" = now() WHERE id = ${deactivated.id}`,
          );
          expect(yield* visibleProjects(deesKey.secret)).toBe(401);
        }),
    );

    it.effect(
      "is proven by its whole form: a wrong secret, the bare secret or a URL never sign in",
      () =>
        Effect.gen(function* () {
          const created = yield* createKey(ben.bearer, "forms");
          const secret = created.secret.slice(`mak_${created.key.id}_`.length);
          const inUrl = yield* caller(
            new Headers(),
            `${origin}/api/tty?session=s1&token=${encodeURIComponent(created.secret)}`,
          );
          const inHeader = yield* caller(
            new Headers({ authorization: `Bearer ${created.secret}` }),
            `${origin}/api/tty?session=s1`,
          );
          const signInPage = yield* Effect.flatMap(Auth, (auth) =>
            auth.handler(
              new Request(`${origin}/api/auth/get-session`, {
                headers: { authorization: `Bearer ${created.secret}` },
              }),
            ),
          );
          expect({
            wrongSecret: yield* visibleProjects(`mak_${created.key.id}_${"A".repeat(43)}`),
            bareSecret: yield* visibleProjects(secret),
            anotherId: yield* visibleProjects(`mak_${crypto.randomUUID()}_${secret}`),
            lowerCaseScheme: (yield* call(created.secret, "GET", "/projects", undefined, "bearer"))
              .status,
            inUrl: isUpgradeCaller(inUrl) ? "accepted" : inUrl.status,
            inHeader: isUpgradeCaller(inHeader) ? inHeader.credential : inHeader.status,
            signInPage: signInPage.status,
          }).toEqual({
            wrongSecret: 401,
            bareSecret: 401,
            anotherId: 401,
            lowerCaseScheme: 200,
            inUrl: 400,
            inHeader: `key:${created.key.id}`,
            signInPage: 401,
          });
        }),
    );

    it.effect("steers another member's session only once its owner shares control", () =>
      Effect.gen(function* () {
        const created = yield* createKey(ben.bearer, "steer");
        const refused = yield* call(created.secret, "POST", `/steer/${anaSession}`);
        expect(refused).toMatchObject({ status: 403, body: { _tag: "SessionNotSteerable" } });
        yield* sql(
          (client) =>
            client`UPDATE agent_sessions SET shared_control_enabled_at = now(), shared_control_enabled_by_user_id = ${ana.id} WHERE id = ${anaSession}`,
        );
        const shared = yield* call(created.secret, "POST", `/steer/${anaSession}`);
        yield* sql(
          (client) =>
            client`UPDATE agent_sessions SET shared_control_enabled_at = NULL, shared_control_enabled_by_user_id = NULL WHERE id = ${anaSession}`,
        );
        expect(shared.status).toBe(204);
      }),
    );

    it.effect("cannot create or manage credentials; a sign-in and a device can", () =>
      Effect.gen(function* () {
        const created = yield* createKey(ana.bearer, "refused");
        const minted = yield* call(ana.bearer, "POST", "/me/devices", {
          name: "phone",
          platform: "ios",
        });
        expect(minted.status).toBe(200);
        const device = Schema.decodeUnknownSync(
          Schema.Struct({ token: Schema.String, device: Schema.Struct({ id: Schema.String }) }),
        )(minted.body);
        const asKey = [
          yield* call(created.secret, "GET", "/me/access-keys"),
          yield* call(created.secret, "POST", "/me/access-keys", {
            name: "x",
            expiresInDays: null,
          }),
          yield* call(created.secret, "DELETE", `/me/access-keys/${created.key.id}`),
          yield* call(created.secret, "POST", "/me/devices", { name: "x", platform: "other" }),
          yield* call(created.secret, "POST", "/me/devices/pairings"),
          yield* call(created.secret, "POST", "/me/cli-auth/ABCD-EFGH/approve"),
        ];
        expect(asKey.map((answer) => [answer.status, answer.body])).toEqual(
          asKey.map(() => [
            403,
            {
              _tag: "AccessKeyRefused",
              message:
                "An access key cannot create or manage credentials. Sign in to Mend, or use a CLI signed in with mend login.",
            },
          ]),
        );
        expect({
          signIn: (yield* call(ana.bearer, "GET", "/me/access-keys")).status,
          device: (yield* call(device.token, "GET", "/me/access-keys")).status,
          deviceApproves: (yield* call(device.token, "POST", "/me/cli-auth/ABCD-EFGH/approve"))
            .status,
        }).toEqual({ signIn: 200, device: 200, deviceApproves: 404 });
        expect(yield* listedIds(ana.bearer, "/me/access-keys")).toContain(created.key.id);
      }),
    );

    it.effect(
      "lists keys and devices apart, never with a secret, and revokes neither as the other",
      () =>
        Effect.gen(function* () {
          const created = yield* createKey(ana.bearer, "apart", null);
          const minted = yield* call(ana.bearer, "POST", "/me/devices", {
            name: "tablet",
            platform: "android",
          });
          const deviceId = Schema.decodeUnknownSync(
            Schema.Struct({ device: Schema.Struct({ id: Schema.String }) }),
          )(minted.body).device.id;
          const keyList = yield* call(ana.bearer, "GET", "/me/access-keys");
          const keys = yield* listedIds(ana.bearer, "/me/access-keys");
          const devices = yield* listedIds(ana.bearer, "/me/devices");
          expect({
            keyListed: keys.includes(created.key.id),
            deviceInKeys: keys.includes(deviceId),
            deviceListed: devices.includes(deviceId),
            keyInDevices: devices.includes(created.key.id),
            secretInList: JSON.stringify(keyList.body).includes(created.secret.slice(-20)),
            revokeKeyAsDevice: (yield* call(ana.bearer, "DELETE", `/me/devices/${created.key.id}`))
              .status,
            revokeDeviceAsKey: (yield* call(ana.bearer, "DELETE", `/me/access-keys/${deviceId}`))
              .status,
            revokeOthersKey: (yield* call(
              ben.bearer,
              "DELETE",
              `/me/access-keys/${created.key.id}`,
            )).status,
            stillWorks: Array.isArray(yield* visibleProjects(created.secret)),
          }).toEqual({
            keyListed: true,
            deviceInKeys: false,
            deviceListed: true,
            keyInDevices: false,
            secretInList: false,
            revokeKeyAsDevice: 404,
            revokeDeviceAsKey: 404,
            revokeOthersKey: 404,
            stillWorks: true,
          });
        }),
    );

    it.effect("is refused a key when its person belongs to no organization", () =>
      Effect.gen(function* () {
        const loner = yield* signUp("loner@example.invalid", "Loner");
        const answer = yield* call(loner.bearer, "POST", "/me/access-keys", {
          name: "nowhere",
          expiresInDays: 30,
        });
        expect(answer).toMatchObject({ status: 409, body: { _tag: "AccessKeyNeedsOrganization" } });
      }),
    );

    it.effect(
      "is audited when created, used and revoked, and names itself beside what it did",
      () =>
        Effect.gen(function* () {
          const created = yield* createKey(ana.bearer, "audited", 30);
          for (let request = 0; request < 3; request++) {
            expect(Array.isArray(yield* visibleProjects(created.secret))).toBe(true);
          }
          // A minute later the stamp moves again; still within the hour, so no second `used` row.
          yield* sql(
            (client) =>
              client`UPDATE device_tokens SET last_used_at = now() - interval '2 minutes' WHERE id = ${created.key.id}`,
          );
          yield* visibleProjects(created.secret);
          const changed = yield* call(
            created.secret,
            "PUT",
            `/projects/${project("a-private-ana")}/visibility`,
            { visibility: "shared" },
          );
          expect(changed.status, JSON.stringify(changed.body)).toBe(200);
          expect(
            (yield* call(ana.bearer, "DELETE", `/me/access-keys/${created.key.id}`)).status,
          ).toBe(200);
          const again = yield* createKey(ana.bearer, "again", 30);
          yield* visibleProjects(again.secret);
          yield* sql(
            (client) =>
              client`UPDATE device_tokens SET last_used_at = now() - interval '61 minutes' WHERE id = ${again.key.id}`,
          );
          yield* visibleProjects(again.secret);

          const events = yield* auditOf(acme);
          const about = (id: string) =>
            events
              .filter((event) => event.subjectId === id || event.accessKey?.id === id)
              .map((event) => ({
                action: event.action,
                actor: event.actorUserId,
                data: event.data,
                accessKey: event.accessKey,
              }))
              .toReversed();
          expect(about(created.key.id)).toEqual([
            {
              action: "access_key.created",
              actor: ana.id,
              data: { name: "audited" },
              accessKey: null,
            },
            {
              action: "access_key.used",
              actor: ana.id,
              data: { name: "audited" },
              accessKey: { id: created.key.id, name: "audited" },
            },
            {
              action: "project.visibility_changed",
              actor: ana.id,
              data: { visibility: "shared" },
              accessKey: { id: created.key.id, name: "audited" },
            },
            {
              action: "access_key.revoked",
              actor: ana.id,
              data: { name: "audited" },
              accessKey: null,
            },
          ]);
          expect(
            about(again.key.id).filter((event) => event.action === "access_key.used"),
          ).toHaveLength(2);
          const stamped = yield* sql(
            (client) =>
              client<{
                readonly lastUsedAt: Date | null;
              }>`SELECT last_used_at FROM device_tokens WHERE id = ${created.key.id}`,
          );
          expect(stamped[0]?.lastUsedAt).toBeInstanceOf(Date);
        }),
    );

    it.effect("ends the upgrade tickets it minted once revoked", () =>
      Effect.gen(function* () {
        const created = yield* createKey(ben.bearer, "tickets");
        const ticket = yield* Effect.gen(function* () {
          const session = yield* (yield* Auth).getSession(
            new Headers({ authorization: `Bearer ${created.secret}` }),
          );
          if (Option.isNone(session)) return yield* Effect.die("the key did not sign in");
          const credential = session.value.credential;
          if (credential === undefined) return yield* Effect.die("the key named no credential");
          return yield* (yield* UpgradeTicketsRepo).mint({
            userId: session.value.user.id,
            target: "tty",
            scope: upgradeTicketScope({ session: "s1" }),
            credential,
          });
        });
        const spend = () =>
          Effect.flatMap(UpgradeTicketsRepo, (tickets) =>
            tickets.consume({
              ticket: ticket.ticket,
              target: "tty",
              scope: upgradeTicketScope({ session: "s1" }),
              keep: true,
            }),
          );
        const before = yield* spend();
        expect(
          (yield* call(ben.bearer, "DELETE", `/me/access-keys/${created.key.id}`)).status,
        ).toBe(200);
        expect({ before: before?.credential, after: yield* spend() }).toEqual({
          before: `key:${created.key.id}`,
          after: null,
        });
      }),
    );
    describe("for an account in two organizations", () => {
      let fay: Person;
      let fayKey: string;

      const fayJoins = Effect.fn(function* () {
        fay = yield* signUp("fay@example.invalid", "Fay");
        yield* Effect.gen(function* () {
          const organizations = yield* OrganizationMembersRepo;
          yield* organizations.addMember(acme, fay.id, "member", null);
          yield* organizations.addMember(globex, fay.id, "member", null);
        });
      });
      it.layer(Layer.effectDiscard(fayJoins()))("once Fay belongs to both", (withFay) => {
        withFay.effect(
          "acts in the organization it was created in after the sign-in switches away",
          () =>
            Effect.gen(function* () {
              expect(yield* activeOf(fay.bearer)).toBe(acme);
              const created = yield* createKey(fay.bearer, "made-in-a");
              fayKey = created.secret;
              expect(created.key.organizationId).toBe(acme);
              yield* switchTo(fay.bearer, globex);
              const listed = yield* visibleProjects(created.secret);
              expect({
                signIn: yield* activeOf(fay.bearer),
                key: yield* activeOf(created.secret),
                listsA: Array.isArray(listed) && listed.includes(project("a-shared")),
                listsB: Array.isArray(listed) && listed.includes(project("b-shared")),
                reads: yield* reads(created.secret, "a-shared", "b-shared"),
                signInReads: yield* reads(fay.bearer, "a-shared", "b-shared"),
              }).toEqual({
                signIn: globex,
                key: acme,
                listsA: true,
                listsB: false,
                reads: { "a-shared": 200, "b-shared": 404 },
                signInReads: { "a-shared": 404, "b-shared": 200 },
              });
            }),
        );

        withFay.effect(
          "created in B acts in B wherever any sign-in is, and a new sign-in's pin never moves it",
          () =>
            Effect.gen(function* () {
              expect(yield* activeOf(fay.bearer)).toBe(globex);
              const created = yield* createKey(fay.bearer, "made-in-b");
              expect(created.key.organizationId).toBe(globex);
              yield* switchTo(fay.bearer, acme);
              const laptop = yield* signInAgain("fay@example.invalid");
              expect(yield* activeOf(laptop)).toBe(acme);
              yield* switchTo(laptop, globex);
              yield* switchTo(laptop, acme);
              expect({
                key: yield* activeOf(created.secret),
                reads: yield* reads(created.secret, "a-shared", "b-shared"),
                firstKey: yield* activeOf(fayKey),
              }).toEqual({
                key: globex,
                reads: { "a-shared": 404, "b-shared": 200 },
                firstKey: acme,
              });
            }),
        );

        withFay.effect(
          "is refused listing, switching, leaving, joining and creating organizations, and changes nothing",
          () =>
            Effect.gen(function* () {
              const invitation = yield* Effect.gen(function* () {
                const organizations = yield* OrganizationsRepo;
                const organizationInvitations = yield* OrganizationInvitationsRepo;
                const initech = yield* organizations.create("Initech", null);
                return yield* organizationInvitations.createInvitation({
                  organizationId: initech.id,
                  role: "member",
                  email: null,
                  createdByUserId: ana.id,
                  expiresAt: new Date(Date.now() + 86_400_000),
                });
              });
              const signedInBefore = yield* activeOf(fay.bearer);
              const pinsBefore = yield* pinsOf(fay.id);
              const asKey = [
                yield* call(fayKey, "GET", "/account/organizations"),
                yield* call(fayKey, "PUT", "/account/organizations/active", {
                  organizationId: globex,
                }),
                yield* call(fayKey, "DELETE", `/account/organizations/${acme}`),
                yield* call(fayKey, "POST", "/invitations/accept", { token: invitation.token }),
                yield* call(fayKey, "POST", "/account/organizations", { name: "Hooli" }),
              ];
              const memberships = yield* Effect.flatMap(OrganizationMembersRepo, (organizations) =>
                organizations.memberships(fay.id),
              );
              expect({
                answers: asKey.map((answer) => [
                  answer.status,
                  Reflect.get(Object(answer.body), "_tag"),
                ]),
                signIn: yield* activeOf(fay.bearer),
                pins: yield* pinsOf(fay.id),
                key: yield* activeOf(fayKey),
                memberships: memberships.map((held) => held.organization.id).toSorted(),
              }).toEqual({
                answers: asKey.map(() => [403, "AccessKeyRefused"]),
                signIn: signedInBefore,
                pins: pinsBefore,
                key: acme,
                memberships: [acme, globex].toSorted(),
              });
            }),
        );

        withFay.effect("is never pinned, however many requests it makes", () =>
          Effect.gen(function* () {
            for (let request = 0; request < 3; request++) {
              yield* visibleProjects(fayKey);
              yield* activeOf(fayKey);
              yield* reads(fayKey, "a-shared");
            }
            expect(yield* keyPins()).toEqual([]);
          }),
        );

        withFay.effect(
          "removal from A revokes the A key; the B key, the sign-in and the device go on, and B's leaving takes the B key",
          () =>
            Effect.gen(function* () {
              const inA = yield* createKey(fay.bearer, "removed-with-a");
              yield* switchTo(fay.bearer, globex);
              const inB = yield* createKey(fay.bearer, "kept-in-b");
              yield* switchTo(fay.bearer, acme);
              const minted = yield* call(fay.bearer, "POST", "/me/devices", {
                name: "phone",
                platform: "ios",
              });
              const device = Schema.decodeUnknownSync(Schema.Struct({ token: Schema.String }))(
                minted.body,
              ).token;
              expect(yield* activeOf(device)).toBe(acme);
              const home = yield* visibleProjects(device);
              if (!Array.isArray(home)) return yield* Effect.die("the paired device was refused");
              expect(home).toContain(project("a-shared"));
              expect(home).not.toContain(project("a-private-ben"));
              expect(home).not.toContain(project("b-shared"));
              expect(yield* visibleProjects(device, true)).toEqual([...home, project("b-shared")]);
              for (const token of [fay.bearer, inA.secret]) {
                expect(yield* visibleProjects(token, true)).toEqual(home);
              }
              expect(yield* visibleProjects(device)).toEqual(home);
              const inOtherOrg = yield* call(
                device,
                "GET",
                `/projects/${project("b-shared")}`,
                undefined,
                "Bearer",
                true,
              );
              expect(inOtherOrg.status).toBe(200);

              expect(
                (yield* call(ana.bearer, "DELETE", `/organization/members/${fay.id}`)).status,
              ).toBe(200);
              expect(yield* visibleProjects(device, true)).toEqual([project("b-shared")]);
              const revokedAt = (id: string) =>
                sql(
                  (client) =>
                    client<{
                      readonly revokedAt: Date | null;
                    }>`SELECT revoked_at FROM device_tokens WHERE id = ${id}`,
                ).pipe(Effect.map(([row]) => row?.revokedAt instanceof Date));
              expect({
                aKey: yield* visibleProjects(inA.secret),
                aKeyRevoked: yield* revokedAt(inA.key.id),
                bKey: yield* activeOf(inB.secret),
                signIn: yield* activeOf(fay.bearer),
                device: yield* activeOf(device),
              }).toEqual({
                aKey: 401,
                aKeyRevoked: true,
                bKey: globex,
                signIn: globex,
                device: globex,
              });

              yield* Effect.flatMap(OrganizationMembersRepo, (organizations) =>
                organizations.addMember(acme, fay.id, "member", null),
              );
              expect(yield* visibleProjects(inA.secret)).toBe(401);

              expect(
                (yield* call(fay.bearer, "DELETE", `/account/organizations/${globex}`)).status,
              ).toBe(204);
              expect({
                bKey: yield* visibleProjects(inB.secret),
                bKeyRevoked: yield* revokedAt(inB.key.id),
                signIn: yield* activeOf(fay.bearer),
                device: yield* activeOf(device),
              }).toEqual({ bKey: 401, bKeyRevoked: true, signIn: acme, device: acme });
            }),
        );
      });
    });
  });
});
