import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { PgClient } from "@effect/sql-pg";
import { projectRepositoriesGroup, projectsGroup } from "@mend/api-contracts";
import { Auth } from "@mend/auth";
import {
  AuditEventsRepo,
  HotWorkspacesRepo,
  migrations,
  OrganizationsRepo,
  OrganizationMembersRepo,
  OrganizationReposLayer,
  ProjectRepositories,
  ProjectsRepo,
  FeatureCatalogueRepo,
  ProjectReposLayer,
  ResourcesRepo,
  ServiceForwardsRepo,
  SessionProcessReposLayer,
  SessionRepositoriesRepo,
  SessionReposLayer,
  UserGitAuthorRepo,
  InstanceRolesRepo,
  MendDB,
  OrganizationSettingsRepo,
  SettingsRepo,
  ServicesRepo,
  ImportedConversationsRepo,
  SkillsRepo,
  UserGitAccessRepo,
  WorktreeChangesRepo,
  WorktreesRepo,
  EventPublisher,
  SessionEmbedsRepo,
} from "@mend/db";
import { postgresTestConfig } from "@mend/db/testing";
import { type OrganizationId, ProjectId, defaultWorkspaceImage } from "@mend/domain";
import { DOCKER_AND_BOAT } from "@mend/domain/runtime-support-fixtures";
import { InferenceProvider } from "@mend/inference";
import { JobRunner } from "@mend/jobs";
import { workspaceRuntimesReportOf } from "@mend/sealant";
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
  UNSETTLED_REPOSITORY_MARKER,
  StoreServicesLayer,
} from "@mend/store";
import { serveGitOverHttp } from "@mend/store/testing";
import { layer } from "@mend/test-ci/effect-vitest";
import { Effect, Layer, Option, Redacted, Schema, String as Str } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, describe, expect } from "vitest";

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
import { ProjectRepositoriesHandlers, ProjectsHandlers } from "./workbench.ts";

/**
 * `POST /api/projects/new`, `POST /api/projects/scratch` and a project's repositories as a client
 * calls them: real
 * PostgreSQL (the keys that make names and scratch projects unique), real git in a throwaway
 * store, and the real project access rules for what another person can see.
 */

const postgres = postgresTestConfig();
const database = `mend_project_creation_${process.pid}_${Date.now()}`;
const databaseUrl = new URL(postgres.adminUrl);
databaseUrl.pathname = `/${database}`;

interface Person {
  readonly id: string;
  name: string;
  readonly email: string;
}
const people: Record<string, Person> = {
  anna: { id: "anna", name: "Anna Example", email: "anna@example.com" },
  ben: { id: "ben", name: "Ben Other", email: "ben@example.com" },
  cleo: { id: "cleo", name: "", email: "Cleo.Q+mend@example.com" },
  dora: { id: "dora", name: "Dora Elsewhere", email: "dora@example.com" },
  t3: { id: "t3", name: "Tess", email: "tess@example.com" },
  nobody: { id: "nobody", name: "No Org", email: "nobody@example.com" },
};

const authLayer: Layer.Layer<Auth> = Layer.succeed(Auth, {
  handler: () => Effect.succeed(new Response(null, { status: 404 })),
  issuePasswordReset: () => Effect.die("unused"),
  getSession: (headers) => {
    const person = people[(headers.get("authorization") ?? "").replace(/^Bearer /, "")];
    return Effect.succeed(
      person === undefined
        ? Option.none()
        : Option.some({
            user: { id: person.id, name: person.name, email: person.email },
            ...(person.id === "t3"
              ? { credential: "device:t3" as const, projectScope: "account" as const }
              : {}),
            expiresAt: new Date("2030-01-01T00:00:00.000Z"),
          }),
    );
  },
});

const storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mend-project-creation-"));

const databaseLayer = (startupParameters?: Readonly<Record<string, string>>) =>
  MendDB.layer.pipe(
    Layer.provideMerge(
      PgClient.layer({
        url: Redacted.make(databaseUrl.toString()),
        transformResultNames: Str.snakeToCamel,
        maxConnections: 8,
        startupParameters,
      }),
    ),
  );
const repos = Layer.mergeAll(
  FeatureCatalogueRepo.layer,
  ProjectReposLayer,
  ProjectRepositories.layer,
  OrganizationSettingsRepo.layer,
  SettingsRepo.layer,
  workspaceRuntimesReportOf(DOCKER_AND_BOAT),
  OrganizationReposLayer,
  UserGitAuthorRepo.layer,
  UserGitAccessRepo.layer,
  InstanceRolesRepo.layer,
  ImportedConversationsRepo.layer,
  SessionReposLayer,
  SkillsRepo.layer,
  WorktreesRepo.layer,
  WorktreeChangesRepo.layer,
  ServicesRepo.layer,
  SessionProcessReposLayer,
);
const unused = Layer.mergeAll(
  Layer.mock(AuditEventsRepo, { record: () => Effect.void }),
  Layer.succeed(
    SourcePolicy,
    makeSourcePolicy({
      profile: "operator",
      allowedHosts: ["127.0.0.1"],
      resolve: async () => [],
    }),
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
    }),
  ),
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
const dependencies = (startupParameters?: Readonly<Record<string, string>>) =>
  Layer.mergeAll(
    Layer.succeed(Budgets, makeBudgets(DEFAULT_BUDGET_LIMITS)),
    SessionEmbedsRepo.layerMemory,
    ProjectAccess.layer,
    ProjectCreation.layer,
    Layer.mock(InferenceProvider, {}),
    Adoptions.layer.pipe(Layer.provide(EventPublisher.layer)),
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        repos,
        unused,
        StoreServicesLayer.pipe(Layer.provide(StoreConfig.layerFor(storeRoot))),
      ),
    ),
    Layer.provideMerge(databaseLayer(startupParameters)),
  );
type Services = ResourceStatusReads | Layer.Success<ReturnType<typeof dependencies>>;
const services = dependencies();
/** Its connections resolve an unqualified pg_notify to the test's refusing one in public. */
const notifyRefusing = dependencies({ search_path: "public, pg_catalog" });

const api = Layer.mergeAll(
  HttpApiBuilder.layer(
    HttpApi.make("mend").add(projectsGroup).add(projectRepositoriesGroup).prefix("/api"),
  ).pipe(
    Layer.provide(Layer.mergeAll(ProjectsHandlers, ProjectRepositoriesHandlers)),
    Layer.provide(
      AuthMiddlewareLayer.pipe(
        Layer.provide(authLayer),
        Layer.provide(SessionEmbedsRepo.layerMemory),
      ),
    ),
    Layer.provide(RemovalFenceLayer),
  ),
  errorBoundary({ mode: "redacted" }),
).pipe(Layer.provide(HttpServer.layerServices));
const { handler, dispose: disposeHandler } = HttpRouter.toWebHandler(api, { disableLogger: true });

const admin = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(PgClient.layer({ url: Redacted.make(postgres.adminUrl) })),
      Effect.scoped,
    ),
  );

/** The fields of a Project on the wire these tests read. */
const WireProject = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  organizationId: Schema.String,
  visibility: Schema.String,
  createdByUserId: Schema.NullOr(Schema.String),
  originUrl: Schema.NullOr(Schema.String),
  storePath: Schema.String,
  defaultBranch: Schema.String,
  adoptedSha: Schema.NullOr(Schema.String),
  scratchOwnerUserId: Schema.NullOr(Schema.String),
});
type WireProject = typeof WireProject.Type;
const decodeProject = Schema.decodeUnknownSync(WireProject);
const decodeProjects = Schema.decodeUnknownSync(Schema.Array(WireProject));

const call = Effect.fn(function* (
  as: string,
  method: "GET" | "POST" | "PUT" | "PATCH",
  route: string,
  body?: unknown,
) {
  const context = yield* Effect.context<Services>();
  const response = yield* Effect.promise(() =>
    handler(
      new Request(`http://api.internal${route}`, {
        method,
        headers: { authorization: `Bearer ${as}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      context,
    ),
  );
  const text = yield* Effect.promise(() => response.text());
  return { status: response.status, body: text === "" ? null : JSON.parse(text) };
});

const projectOf = (answer: { readonly status: number; readonly body: unknown }): WireProject => {
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return decodeProject(answer.body);
};
const create = Effect.fn(function* (as: string, name: string) {
  return projectOf(yield* call(as, "POST", "/api/projects/new", { name }));
});
const ensureScratch = Effect.fn(function* (as: string) {
  return projectOf(yield* call(as, "POST", "/api/projects/scratch", {}));
});
const listedIds = Effect.fn(function* (as: string) {
  const answer = yield* call(as, "GET", "/api/projects");
  expect(answer.status).toBe(200);
  return decodeProjects(answer.body).map((project) => project.id);
});
const storeDirectories = () => fs.readdirSync(storeRoot).filter((entry) => !entry.startsWith("_"));
const gitIn = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", [...args], { cwd, encoding: "utf8" }).trim();
/** A row that holds a name, with no repository behind it: a name another project has. */
const holdName = (organizationId: OrganizationId, name: string, createdByUserId = "ben") =>
  Effect.gen(function* () {
    const id = ProjectId.make(crypto.randomUUID());
    yield* (yield* ProjectsRepo).create({
      id,
      organizationId,
      visibility: "private",
      createdByUserId,
      name,
      originUrl: "https://example.invalid/held.git",
      workspaceImage: defaultWorkspaceImage,
      storePath: `/elsewhere/${id}/repo.git`,
      defaultBranch: "main",
      adoptedSha: null,
      gitAuthMode: "mend-key",
    });
  });

/** The body of an add from another project's store, and from a URL. */
const fromProject = (projectId: string) => ({ source: { from: "project", projectId } });
const fromUrl = (url: string) => ({ source: { from: "url", url } });

let acme: OrganizationId;

describe.skipIf(postgres.skip)("project creation, against PostgreSQL and git", () => {
  beforeAll(async () => {
    await admin(
      Effect.gen(function* () {
        yield* (yield* SqlClient.SqlClient).unsafe(`CREATE DATABASE ${database}`);
      }),
    );
  });
  const seedWorld = Effect.fn(function* () {
    acme = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const ordered = Object.entries(migrations).toSorted(([a], [b]) => a.localeCompare(b));
      yield* Effect.forEach(ordered, ([, migration]) => migration, { discard: true });
      for (const person of Object.values(people)) {
        yield* sql`INSERT INTO "user" ("id", "name", "email", "createdAt")
            VALUES (${person.id}, ${person.name}, ${person.email}, now())`;
      }
      const organizations = yield* OrganizationsRepo;
      const organizationMembers = yield* OrganizationMembersRepo;
      const home = yield* organizations.create("Acme", null);
      const elsewhere = yield* organizations.create("Elsewhere", null);
      yield* organizationMembers.addMember(home.id, "anna", "owner", null);
      yield* organizationMembers.addMember(home.id, "ben", "member", null);
      yield* organizationMembers.addMember(home.id, "cleo", "member", null);
      yield* organizationMembers.addMember(elsewhere.id, "dora", "owner", null);
      yield* organizationMembers.addMember(home.id, "t3", "member", null);
      yield* organizationMembers.addMember(elsewhere.id, "t3", "member", null);
      yield* sql.unsafe(`CREATE FUNCTION public.pg_notify(text, text) RETURNS void
          LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'notification refused'; END $$`);
      return home.id;
    });
  });

  afterAll(async () => {
    await disposeHandler();
    await admin(
      Effect.gen(function* () {
        yield* (yield* SqlClient.SqlClient).unsafe(
          `DROP DATABASE IF EXISTS ${database} WITH (FORCE)`,
        );
      }),
    );
    fs.rmSync(storeRoot, { recursive: true, force: true });
  });

  const world = Layer.effectDiscard(seedWorld()).pipe(Layer.provideMerge(services));
  // Real PostgreSQL and git on the live clock.
  layer(world, { excludeTestServices: true })("with seeded people", (it) => {
    describe("POST /api/projects/new", () => {
      it.effect(
        "answers a private project with no origin, one Initial commit by the caller on main",
        () =>
          Effect.gen(function* () {
            const project = yield* create("anna", "my-app");
            expect(project).toMatchObject({
              name: "my-app",
              organizationId: acme,
              visibility: "private",
              createdByUserId: "anna",
              originUrl: null,
              defaultBranch: "main",
              scratchOwnerUserId: null,
            });
            expect(project.storePath).toBe(path.join(storeRoot, project.id, "repo.git"));
            expect(project.adoptedSha).toBe(gitIn(project.storePath, "rev-parse", "main"));
            expect(
              fs.existsSync(
                path.join(path.dirname(project.storePath), UNSETTLED_REPOSITORY_MARKER),
              ),
            ).toBe(false);
            expect(gitIn(project.storePath, "log", "--all", "--format=%an|%ae|%cn|%ce|%s|%P")).toBe(
              "Anna Example|anna@example.com|Anna Example|anna@example.com|Initial commit|",
            );
            expect(gitIn(project.storePath, "show", "main:README.md")).toBe("# my-app");
            expect(gitIn(project.storePath, "remote")).toBe("");
            expect(yield* listedIds("anna")).toContain(project.id);

            const branches = yield* call("anna", "GET", `/api/projects/${project.id}/branches`);
            expect(branches.body).toMatchObject([{ name: "main", isDefault: true }]);
          }),
      );

      it.effect("commits as the caller's git author setting when they saved one", () =>
        Effect.gen(function* () {
          yield* Effect.gen(function* () {
            yield* (yield* UserGitAuthorRepo).set("ben", {
              name: "Ben At Work",
              email: "ben@work.example",
            });
          });
          const project = yield* create("ben", "bens-notes");
          expect(gitIn(project.storePath, "log", "-1", "--format=%an|%ae|%cn|%ce")).toBe(
            "Ben At Work|ben@work.example|Ben At Work|ben@work.example",
          );
        }),
      );

      it.effect(
        "takes the first free name from name-2, counting projects the caller cannot see",
        () =>
          Effect.gen(function* () {
            yield* holdName(acme, "notes", "ben");
            yield* holdName(acme, "notes-2", "ben");
            yield* holdName(acme, "notes-4", "anna");
            const third = yield* create("anna", "notes");
            expect(third.name).toBe("notes-3");
            expect(gitIn(third.storePath, "show", "main:README.md")).toBe("# notes-3");
            expect(JSON.stringify(third)).not.toContain("/elsewhere/");
            expect((yield* create("anna", "notes")).name).toBe("notes-5");

            expect((yield* create("dora", "notes")).name).toBe("notes");
          }),
      );

      it.effect("gives concurrent creations of one name each their own name and repository", () =>
        Effect.gen(function* () {
          const before = storeDirectories().length;
          const made = yield* Effect.all(
            Array.from({ length: 5 }, () => create("anna", "race")),
            { concurrency: "unbounded" },
          );
          expect(made.map((project) => project.name).toSorted()).toEqual([
            "race",
            "race-2",
            "race-3",
            "race-4",
            "race-5",
          ]);
          expect(storeDirectories().length).toBe(before + 5);
          for (const project of made) {
            expect(gitIn(project.storePath, "show", "main:README.md")).toBe(`# ${project.name}`);
          }
        }),
      );

      it.effect(
        "removes the repository and registers nothing when the event notification fails",
        () =>
          Effect.gen(function* () {
            const before = storeDirectories();
            const answer = yield* call("anna", "POST", "/api/projects/new", {
              name: "unannounced",
            }).pipe(
              // Local: the refusing world's own pool. A shared memo map would hand back the repos
              // already built over the first world's connections.
              Effect.provide(notifyRefusing, { local: true }),
            );
            expect(answer.status, JSON.stringify(answer.body)).toBe(422);
            expect(storeDirectories()).toEqual(before);
            const rows = yield* Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              return yield* sql`SELECT id FROM projects WHERE name = 'unannounced'`;
            });
            expect(rows).toEqual([]);
            expect((yield* create("anna", "unannounced")).name).toBe("unannounced");
          }),
      );
    });

    it.effect(
      "T3 requires a destination and preserves existing scratch when the default changes",
      () =>
        Effect.gen(function* () {
          const members = yield* OrganizationMembersRepo;
          const other = (yield* members.memberships("t3")).find((m) => m.organization.id !== acme);
          if (other === undefined) return yield* Effect.die("missing second membership");
          const refused = yield* call("t3", "POST", "/api/projects/new", { name: "unspecified" });
          expect(refused.status).toBe(422);
          expect(refused.body).toMatchObject({ message: expect.stringContaining("Settings") });
          yield* members.setT3Destination("t3", other.organization.id);
          const scratch = yield* ensureScratch("t3");
          expect(scratch.organizationId).toBe(other.organization.id);
          yield* members.setT3Destination("t3", acme);
          expect((yield* ensureScratch("t3")).id).toBe(scratch.id);
          expect(yield* create("t3", "selected")).toMatchObject({
            organizationId: acme,
            visibility: "private",
          });
        }),
    );

    describe("POST /api/projects/scratch", () => {
      it.effect("makes the caller's scratch project on first use, then answers it again", () =>
        Effect.gen(function* () {
          const before = storeDirectories().length;
          const scratch = yield* ensureScratch("anna");
          expect(scratch).toMatchObject({
            name: "scratch-anna-example",
            visibility: "private",
            createdByUserId: "anna",
            scratchOwnerUserId: "anna",
            originUrl: null,
            defaultBranch: "main",
          });
          expect(gitIn(scratch.storePath, "log", "--all", "--format=%an|%s|%P")).toBe(
            "Anna Example|Initial commit|",
          );
          const again = yield* ensureScratch("anna");
          expect(again.id).toBe(scratch.id);
          expect(storeDirectories().length).toBe(before + 1);
        }),
      );

      it.effect("keeps its name and identity when the account is renamed", () =>
        Effect.gen(function* () {
          const first = yield* ensureScratch("anna");
          people["anna"] = { id: "anna", email: "anna@example.com", name: "Anna Renamed" };
          try {
            const after = yield* ensureScratch("anna");
            expect(after).toMatchObject({ id: first.id, name: "scratch-anna-example" });
          } finally {
            people["anna"] = { id: "anna", email: "anna@example.com", name: "Anna Example" };
          }
        }),
      );

      it.effect(
        "names it from the email and commits as the email's local part when the account has no name",
        () =>
          Effect.gen(function* () {
            const scratch = yield* ensureScratch("cleo");
            expect(scratch.name).toBe("scratch-cleo-q-mend");
            expect(gitIn(scratch.storePath, "log", "--all", "--format=%an|%ae|%cn|%ce|%s")).toBe(
              "Cleo.Q+mend|Cleo.Q+mend@example.com|Cleo.Q+mend|Cleo.Q+mend@example.com|Initial commit",
            );
            const named = yield* create("cleo", "cleos-notes");
            expect(gitIn(named.storePath, "log", "-1", "--format=%an|%ae")).toBe(
              "Cleo.Q+mend|Cleo.Q+mend@example.com",
            );
          }),
      );

      it.effect(
        "converges concurrent first uses on one project and removes every losing repository",
        () =>
          Effect.gen(function* () {
            const before = storeDirectories().length;
            const answers = yield* Effect.all(
              Array.from({ length: 10 }, () => ensureScratch("ben")),
              { concurrency: "unbounded" },
            );
            expect(new Set(answers.map((project) => project.id)).size).toBe(1);
            expect(storeDirectories().length).toBe(before + 1);
            const marked = yield* Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              return yield* sql<{ readonly id: string }>`
            SELECT id FROM projects WHERE scratch_owner_user_id = 'ben'`;
            });
            expect(marked.map((row) => row.id)).toEqual([answers[0]?.id]);
          }),
      );

      it.effect("refuses a caller in no organization and makes nothing", () =>
        Effect.gen(function* () {
          const before = storeDirectories();
          const answer = yield* call("nobody", "POST", "/api/projects/scratch", {});
          expect(answer.status).toBe(422);
          expect(answer.body).toMatchObject({
            message: "This account belongs to no organization, so it cannot create projects.",
          });
          expect(storeDirectories()).toEqual(before);
        }),
      );

      it.effect("leaves an ordinary scratch-named project alone and makes its own beside it", () =>
        Effect.gen(function* () {
          yield* holdName(acme, "scratch-eve");
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`INSERT INTO "user" ("id", "name", "email", "createdAt")
            VALUES ('eve', 'Eve', 'eve@example.com', now())`;
            yield* (yield* OrganizationMembersRepo).addMember(acme, "eve", "member", null);
          });
          people["eve"] = { id: "eve", name: "Eve", email: "eve@example.com" };
          const scratch = yield* ensureScratch("eve");
          expect(scratch).toMatchObject({ name: "scratch-eve-2", scratchOwnerUserId: "eve" });
          expect((yield* ensureScratch("eve")).id).toBe(scratch.id);
        }),
      );
    });

    describe("a project's repositories", () => {
      it.effect("copies another project's repository in, and changes nothing about that one", () =>
        Effect.gen(function* () {
          const checkout = yield* create("anna", "checkout");
          const backOffice = yield* create("anna", "checkout-admin");
          gitIn(backOffice.storePath, "update-ref", "refs/heads/next", "main");
          const refs = gitIn(backOffice.storePath, "for-each-ref");
          const url = `/api/projects/${checkout.id}/repositories`;

          const added = yield* call("anna", "POST", url, fromProject(backOffice.id));
          expect(added.status, JSON.stringify(added.body)).toBe(200);
          expect(added.body).toMatchObject({
            projectId: checkout.id,
            name: "checkout-admin",
            defaultBranch: "main",
            adoptedSha: backOffice.adoptedSha,
            position: 1,
            worktrees: 0,
            sessions: 0,
          });
          const directory = path.join(storeRoot, checkout.id, "repositories");
          expect(fs.readdirSync(directory)).toEqual([added.body.id]);

          const moved = yield* call("anna", "PATCH", `${url}/${added.body.id}`, {
            name: "admin",
            defaultBranch: "next",
            installCommand: " make deps ",
          });
          expect(moved.body).toMatchObject({
            name: "admin",
            defaultBranch: "next",
            installCommand: "make deps",
          });
          const branches = yield* call("anna", "GET", `${url}/${added.body.id}/branches`);
          expect(branches.body).toContainEqual(
            expect.objectContaining({ name: "next", isDefault: true }),
          );

          const listed = yield* call("anna", "GET", url);
          expect(listed.body.map((row: { readonly name: string }) => row.name)).toEqual([
            "checkout",
            "admin",
          ]);
          expect(gitIn(backOffice.storePath, "for-each-ref")).toBe(refs);
          expect(gitIn(backOffice.storePath, "symbolic-ref", "--short", "HEAD")).toBe("main");
          const theirs = yield* call("anna", "GET", `/api/projects/${backOffice.id}/repositories`);
          expect(theirs.body).toHaveLength(1);
        }),
      );

      it.effect(
        "clones a Git URL into the project's own store, and keeps nothing of a failed one",
        () =>
          Effect.gen(function* () {
            // The served repository is on this machine, which only the operator may clone from.
            yield* (yield* InstanceRolesRepo).grantOperator("anna", null);
            const served = fs.mkdtempSync(path.join(os.tmpdir(), "mend-served-"));
            const source = yield* create("anna", "served-source");
            execFileSync("git", [
              "clone",
              "--bare",
              "-q",
              source.storePath,
              `${served}/Web-UI.git`,
            ]);
            const git = yield* Effect.promise(() => serveGitOverHttp(served));
            const project = yield* create("anna", "from-url");
            const url = `/api/projects/${project.id}/repositories`;
            const added = yield* call("anna", "POST", url, fromUrl(git.url("Web-UI.git")));
            const missing = yield* call("anna", "POST", url, fromUrl(git.url("missing.git")));
            const local = yield* call("anna", "POST", url, fromUrl(source.storePath));
            yield* Effect.promise(() => git.close());
            fs.rmSync(served, { recursive: true, force: true });

            expect(added.status, JSON.stringify(added.body)).toBe(200);
            expect(added.body).toMatchObject({
              name: "web-ui",
              originUrl: git.url("Web-UI.git"),
              gitAuthMode: "mend-key",
              adoptedSha: source.adoptedSha,
            });
            expect([missing.status, local.status]).toEqual([422, 422]);
            const directory = path.join(storeRoot, project.id, "repositories");
            expect(fs.readdirSync(directory)).toEqual([added.body.id]);
          }),
      );

      it.effect("refuses a name it has, a branch it lacks and an unnamed one of several", () =>
        Effect.gen(function* () {
          const web = yield* create("anna", "web-app");
          const apiApp = yield* create("anna", "api-app");
          const url = `/api/projects/${web.id}/repositories`;
          const added = yield* call("anna", "POST", url, fromProject(apiApp.id));
          const again = yield* call("anna", "POST", url, fromProject(apiApp.id));
          expect([again.status, again.body.message]).toEqual([
            422,
            "The project already has a repository named api-app.",
          ]);
          const branch = yield* call("anna", "PATCH", `${url}/${added.body.id}`, {
            defaultBranch: "nope",
          });
          expect(branch.status).toBe(422);
          const third = yield* create("anna", "third");
          const which = yield* call(
            "anna",
            "POST",
            `/api/projects/${third.id}/repositories`,
            fromProject(web.id),
          );
          expect([which.status, which.body.message]).toEqual([
            422,
            "web-app has several repositories: web-app, api-app. Say which one to add.",
          ]);
          // The refused adds left no clone behind.
          const directory = path.join(storeRoot, web.id, "repositories");
          expect(fs.readdirSync(directory)).toEqual([added.body.id]);
          expect(fs.existsSync(path.join(storeRoot, third.id, "repositories"))).toBe(false);
        }),
      );

      it.effect("answers a source the caller cannot see as a missing project", () =>
        Effect.gen(function* () {
          const mine = yield* create("ben", "bens-own");
          const hidden = yield* create("anna", "annas-own");
          const answer = yield* call(
            "ben",
            "POST",
            `/api/projects/${mine.id}/repositories`,
            fromProject(hidden.id),
          );
          expect([answer.status, answer.body.id]).toEqual([404, hidden.id]);
        }),
      );
    });

    describe("what another person sees", () => {
      it.effect("shows neither a created project nor a scratch project to another member", () =>
        Effect.gen(function* () {
          const created = yield* create("anna", "private-one");
          const scratch = yield* ensureScratch("anna");
          const bens = yield* listedIds("ben");
          expect(bens).not.toContain(created.id);
          expect(bens).not.toContain(scratch.id);
          for (const id of [created.id, scratch.id]) {
            expect((yield* call("ben", "GET", `/api/projects/${id}/branches`)).status).toBe(404);
          }
          expect((yield* ensureScratch("ben")).id).not.toBe(scratch.id);
        }),
      );

      it.effect("refuses to share a scratch project, and shares a created one", () =>
        Effect.gen(function* () {
          const scratch = yield* ensureScratch("anna");
          const refused = yield* call("anna", "PUT", `/api/projects/${scratch.id}/visibility`, {
            visibility: "shared",
          });
          expect(refused.status).toBe(422);
          expect(refused.body).toMatchObject({ message: "Scratch projects are private." });
          const created = yield* create("anna", "to-share");
          const shared = yield* call("anna", "PUT", `/api/projects/${created.id}/visibility`, {
            visibility: "shared",
          });
          expect(projectOf(shared).visibility).toBe("shared");
        }),
      );
    });
  });
});
