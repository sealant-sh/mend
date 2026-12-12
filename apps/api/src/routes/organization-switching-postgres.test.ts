import { PgClient } from "@effect/sql-pg";
import {
  accountOrganizationsGroup,
  invitationsGroup,
  operatorGroup,
  organizationGroup,
} from "@mend/api-contracts";
import { Auth } from "@mend/auth";
import {
  migrations,
  OrganizationSettingsRepo,
  OrganizationMembersRepo,
  OrganizationReposLayer,
  ProjectReposLayer,
  ResourceArchivesRepo,
  SessionProcessReposLayer,
  SessionReposLayer,
  SettingsRepo,
  AuditEventsRepo,
  DevicesRepo,
  InstanceRolesRepo,
  MemberRevocationsRepo,
  MendDB,
  ServicesRepo,
  SessionControlEventsRepo,
  SlackLinksRepo,
  UserEvents,
  UsersRepo,
  WorktreeChangesRepo,
  WorktreesRepo,
  SessionEmbedsRepo,
} from "@mend/db";
import { postgresTestConfig } from "@mend/db/testing";
import { defaultWorkspaceImage, newOrganizationSettings, OrganizationId } from "@mend/domain";
import { sealantNodesEmptyLayer } from "@mend/sealant";
import { sealantPlatformMock } from "@mend/sealant/test-client";
import { LaunchActions, MaintenanceActions } from "@mend/sessions";
import { DeploymentConfig } from "@mend/store";
import { layer } from "@mend/test-ci/effect-vitest";
import { Context, Effect, Layer, Option, Redacted, String as Str } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, beforeEach, describe, expect } from "vitest";

import { ProjectAccess } from "../access.ts";
import { ConnectionRegistry } from "../connections.ts";
import { MemberRemoval } from "../member-removal.ts";
import { NodeRevoker } from "../node-revocation.ts";
import { RemovalFenceLayer } from "../removal-refusal.ts";
import { SshKeyRevoker } from "../ssh-key-revocation.ts";
import { TenancyConfig } from "../tenancy.ts";
import { AuthMiddlewareLayer } from "./api-live.ts";
import { OperatorHandlers } from "./operator.ts";
import {
  AccountOrganizationsHandlers,
  InvitationsHandlers,
  OrganizationHandlers,
} from "./organization.ts";

const postgres = postgresTestConfig();
const database = `mend_organization_switching_${process.pid}_${Date.now()}`;
const databaseUrl = new URL(postgres.adminUrl);
databaseUrl.pathname = `/${database}`;

const A = OrganizationId.make("org-a");
const B = OrganizationId.make("org-b");

let tenancy: "single" | "multi" = "multi";
let organizationCreation: "anyone" | "operator" = "anyone";
const effects: Array<string> = [];

const admin = (statement: string) =>
  Effect.runPromise(
    Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(statement)).pipe(
      Effect.provide(PgClient.layer({ url: Redacted.make(postgres.adminUrl) })),
      Effect.scoped,
      Effect.asVoid,
    ),
  );

const databaseLayer = MendDB.layer.pipe(
  Layer.provideMerge(
    PgClient.layer({
      url: Redacted.make(databaseUrl.toString()),
      transformResultNames: Str.snakeToCamel,
      maxConnections: 8,
    }),
  ),
);

const authLayer = Layer.effect(
  Auth,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return {
      handler: () => Effect.succeed(new Response(null, { status: 404 })),
      issuePasswordReset: () => Effect.die("unused"),
      getSession: (headers: Headers) =>
        Effect.gen(function* () {
          const token = (headers.get("authorization") ?? "").replace(/^Bearer /, "");
          const rows = yield* sql<{
            readonly sessionId: string;
            readonly userId: string;
            readonly name: string;
            readonly email: string;
          }>`
            SELECT s.id AS "sessionId", u.id AS "userId", u.name, u.email
              FROM "session" s JOIN "user" u ON u.id = s."userId"
             WHERE s.token = ${token} AND u."deactivatedAt" IS NULL`.pipe(Effect.orDie);
          const [row] = rows;
          return row === undefined
            ? Option.none()
            : Option.some({
                user: { id: row.userId, name: row.name, email: row.email },
                expiresAt: new Date("2030-01-01T00:00:00.000Z"),
                credential: `session:${row.sessionId}` as const,
              });
        }),
    };
  }),
);

const recorded = Layer.mergeAll(
  Layer.mergeAll(
    Layer.mock(LaunchActions, {
      launchUnderWay: () => false,
    }),
    Layer.mock(MaintenanceActions, {
      windDownPerson: (userId, organizationId) =>
        Effect.sync(() => void effects.push(`windDown:${userId}:${organizationId}`)).pipe(
          Effect.as({ stopped: 0, retired: [], remaining: 0 }),
        ),
      reconcileHotSessions: () => Effect.void,
    }),
  ),
  Layer.mock(ConnectionRegistry, {
    closeForUser: (userId) =>
      Effect.sync(() => void effects.push(`closeAll:${userId}`)).pipe(Effect.as(0)),
    closeForMembership: (userId, organizationId) =>
      Effect.sync(() => void effects.push(`closeIn:${userId}:${organizationId}`)).pipe(
        Effect.as(0),
      ),
  }),
  Layer.mock(SshKeyRevoker, {
    attempt: (owed) =>
      Effect.sync(() => void effects.push(`sshKeys:${owed.userId}`)).pipe(
        Effect.as({ removed: 0, outstanding: 0 }),
      ),
  }),
  Layer.mock(NodeRevoker, {
    attempt: () => Effect.succeed({ revoked: 0, outstanding: 0 }),
  }),
  Layer.mock(ResourceArchivesRepo, {}),
  Layer.mock(SettingsRepo, {}),
  // A new organization reads its settings once, which writes its copy of the server's image.
  Layer.mock(OrganizationSettingsRepo, {
    get: () => Effect.succeed(newOrganizationSettings(defaultWorkspaceImage)),
  }),
  sealantPlatformMock({}),
  Layer.succeed(TenancyConfig, {
    get mode() {
      return tenancy;
    },
    get organizationCreation() {
      return organizationCreation;
    },
    gate: Effect.succeed([]),
  }),
  Layer.succeed(DeploymentConfig, {
    mode: "local",
    sessionEndpoint: undefined,
    sessionStore: "captured",
  }),
);

const repos = Layer.mergeAll(
  OrganizationReposLayer,
  AuditEventsRepo.layer,
  UsersRepo.layer,
  InstanceRolesRepo.layer,
  ProjectReposLayer,
  SessionReposLayer,
  WorktreesRepo.layer,
  WorktreeChangesRepo.layer,
  SessionProcessReposLayer,
  ServicesRepo.layer,
  SessionControlEventsRepo.layer,
  UserEvents.layer,
  MemberRevocationsRepo.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(UsersRepo.layer, DevicesRepo.layer, SlackLinksRepo.layer)),
  ),
).pipe(Layer.provideMerge(databaseLayer));

const dependencies = Layer.mergeAll(ProjectAccess.layer, MemberRemoval.layer, authLayer).pipe(
  Layer.provideMerge(Layer.mergeAll(repos, recorded, sealantNodesEmptyLayer)),
);

const api = HttpApi.make("mend")
  .add(organizationGroup)
  .add(accountOrganizationsGroup)
  .add(invitationsGroup)
  .add(operatorGroup)
  .prefix("/api");
const apiLayerWith = (auth: Auth["Service"]) =>
  HttpApiBuilder.layer(api).pipe(
    Layer.provide(
      Layer.mergeAll(
        OrganizationHandlers,
        AccountOrganizationsHandlers,
        InvitationsHandlers,
        OperatorHandlers,
      ),
    ),
    Layer.provide(
      AuthMiddlewareLayer.pipe(
        Layer.provide(Layer.succeed(Auth, auth)),
        Layer.provide(SessionEmbedsRepo.layerMemory),
      ),
    ),
    Layer.provide(HttpServer.layerServices),
    Layer.provide(RemovalFenceLayer),
  );

let web: {
  readonly handler: (request: Request, context: Context.Context<never>) => Promise<Response>;
  readonly dispose: () => Promise<void>;
} | null = null;

const query = <A>(
  statement: (sql: SqlClient.SqlClient) => Effect.Effect<A, unknown, SqlClient.SqlClient>,
) => Effect.flatMap(SqlClient.SqlClient, statement);

const call = Effect.fn(function* (bearer: string, method: string, path: string, body?: unknown) {
  const current = web;
  if (current === null) throw new Error("the API is not up");
  const context = yield* Effect.context<Layer.Success<typeof dependencies>>();
  const headers = new Headers({ authorization: `Bearer ${bearer}` });
  if (body !== undefined) headers.set("content-type", "application/json");
  const response = yield* Effect.promise(() =>
    current.handler(
      new Request(`http://api.internal${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      context,
    ),
  );
  const text = yield* Effect.promise(() => response.text());
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed };
});

const field = (body: unknown, ...path: ReadonlyArray<string>): unknown =>
  path.reduce<unknown>(
    (value, key) =>
      typeof value === "object" && value !== null && key in value
        ? Reflect.get(value, key)
        : undefined,
    body,
  );

const activeOf = Effect.fn(function* (bearer: string) {
  return (
    field((yield* call(bearer, "GET", "/api/organization")).body, "organization", "id") ?? null
  );
});

const membershipsOf = (userId: string) =>
  Effect.gen(function* () {
    const memberships = yield* (yield* OrganizationMembersRepo).memberships(userId);
    return memberships
      .map((membership) => `${membership.organization.id}:${membership.role}`)
      .toSorted();
  });

const auditIn = (organizationId: OrganizationId) =>
  query(
    (sql) =>
      sql<{ readonly action: string; readonly actorUserId: string; readonly subjectId: string }>`
      SELECT action, actor_user_id AS "actorUserId", subject_id AS "subjectId"
        FROM audit_events WHERE organization_id = ${organizationId} ORDER BY created_at, id`,
  );

const signIn = (userId: string, token: string) =>
  query(
    (sql) =>
      sql`INSERT INTO "session" (id, "expiresAt", token, "userId")
          VALUES (${`s-${token}`}, now() + interval '1 day', ${token}, ${userId})`,
  );

const join = (organizationId: OrganizationId, userId: string, role: "owner" | "member") =>
  query(
    (sql) =>
      sql`INSERT INTO organization_members (organization_id, user_id, role)
          VALUES (${organizationId}, ${userId}, ${role})`,
  );

beforeAll(async () => {
  if (postgres.skip) return;
  await admin(`CREATE DATABASE ${database}`);
});
const seedWorld = Effect.fn(function* () {
  yield* query((sql) =>
    Effect.gen(function* () {
      yield* Effect.forEach(
        Object.entries(migrations).toSorted(([a], [b]) => a.localeCompare(b)),
        ([, migration]) => migration,
        { discard: true },
      );
      yield* sql`
        INSERT INTO "user" (id, name, email, "createdAt") VALUES
          ('alice', 'Alice', 'alice@example.com', '2026-01-01T00:00:00Z'),
          ('bob', 'Bob', 'bob@example.com', '2026-01-02T00:00:00Z'),
          ('carol', 'Carol', 'carol@example.com', '2026-01-03T00:00:00Z'),
          ('erin', 'Erin', 'erin@example.com', '2026-01-04T00:00:00Z'),
          ('oscar', 'Oscar', 'oscar@example.com', '2026-01-05T00:00:00Z'),
          ('gus', 'Gus', 'gus@example.com', '2026-01-06T00:00:00Z'),
          ('ada', 'Ada', 'ada@example.com', '2026-01-07T00:00:00Z')`;
      yield* sql`INSERT INTO organizations (id, name) VALUES ('org-a', 'Acme'), ('org-b', 'Beta')`;
      yield* sql`INSERT INTO instance_roles (user_id, role) VALUES ('oscar', 'operator')`;
    }),
  );
  yield* join(A, "alice", "owner");
  yield* join(A, "erin", "owner");
  yield* join(A, "carol", "member");
  yield* join(B, "bob", "owner");
  yield* join(A, "ada", "member");
  yield* query(
    (sql) =>
      sql`INSERT INTO organization_members (organization_id, user_id, role, created_at)
          VALUES ('org-b', 'erin', 'member', now() + interval '1 minute')`,
  );
  for (const [userId, token] of [
    ["alice", "alice"],
    ["bob", "bob"],
    ["carol", "carol"],
    ["erin", "erin-web"],
    ["erin", "erin-cli"],
    ["oscar", "oscar"],
    ["gus", "gus"],
    ["ada", "ada-web"],
    ["ada", "ada-cli"],
  ] as const) {
    yield* signIn(userId, token);
  }
  const auth = yield* Effect.gen(function* () {
    return yield* Auth;
  });
  web = HttpRouter.toWebHandler(apiLayerWith(auth), { disableLogger: true });
  const built = web;
  yield* Effect.addFinalizer(() => Effect.promise(() => built.dispose()));
});

afterAll(async () => {
  if (postgres.skip) return;
  await admin(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
});

beforeEach(() => {
  effects.length = 0;
  tenancy = "multi";
  organizationCreation = "anyone";
});

describe.skipIf(postgres.skip)("organizations in PostgreSQL", () => {
  const world = Layer.effectDiscard(seedWorld()).pipe(Layer.provideMerge(dependencies));
  // Real PostgreSQL and Auth on the live clock: sign-ins and invitations expire in real time.
  layer(world, { excludeTestServices: true, timeout: 60_000 })("with seeded people", (it) => {
    describe("organization switching (PostgreSQL)", () => {
      it.effect(
        "each sign-in keeps its own organization: the web switches to B, the CLI stays in A",
        () =>
          Effect.gen(function* () {
            expect(yield* activeOf("erin-web")).toBe(A);
            expect(yield* activeOf("erin-cli")).toBe(A);
            const switched = yield* call("erin-web", "PUT", "/api/account/organizations/active", {
              organizationId: B,
            });
            expect([switched.status, field(switched.body, "role")]).toEqual([200, "member"]);
            expect(yield* activeOf("erin-web")).toBe(B);
            expect(yield* activeOf("erin-cli")).toBe(A);
            const destination = "/api/account/organizations/t3-default";
            expect(
              (yield* call("erin-web", "PUT", destination, { organizationId: "gone" })).status,
            ).toBe(404);
            expect(
              (yield* call("erin-web", "PUT", destination, { organizationId: A })).status,
            ).toBe(204);
            const listed = yield* call("erin-web", "GET", "/api/account/organizations");
            expect(
              Array.isArray(listed.body)
                ? listed.body.map((row: unknown) => [
                    field(row, "organization", "name"),
                    field(row, "role"),
                    field(row, "active"),
                    field(row, "t3Default"),
                  ])
                : listed.body,
            ).toEqual([
              ["Acme", "owner", false, true],
              ["Beta", "member", true, false],
            ]);
            expect((yield* call("erin-web", "GET", "/api/organization/audit")).status).toBe(404);
            expect((yield* call("erin-cli", "GET", "/api/organization/audit")).status).toBe(200);
            expect((yield* auditIn(A)).concat(yield* auditIn(B))).toEqual([]);
          }),
      );

      it.effect("a new sign-in starts where the account switched last", () =>
        Effect.gen(function* () {
          yield* signIn("erin", "erin-phone");
          expect(yield* activeOf("erin-phone")).toBe(B);
        }),
      );

      it.effect(
        "switching to an organization the account is not in answers 404 and changes nothing",
        () =>
          Effect.gen(function* () {
            const refused = yield* call("bob", "PUT", "/api/account/organizations/active", {
              organizationId: A,
            });
            expect(refused.status).toBe(404);
            expect(yield* activeOf("bob")).toBe(B);
            expect(yield* membershipsOf("bob")).toEqual(["org-b:owner"]);
          }),
      );

      it.effect(
        "an invitation accepted by a signed-in member of A adds B, switches that sign-in, and makes no account",
        () =>
          Effect.gen(function* () {
            const minted = yield* call("bob", "POST", "/api/organization/invitations", {
              role: "member",
            });
            expect(minted.status).toBe(200);
            const token = String(field(minted.body, "token"));
            const accounts = yield* query((sql) => sql`SELECT count(*)::int AS n FROM "user"`);
            const accepted = yield* call("carol", "POST", "/api/invitations/accept", { token });
            expect([accepted.status, field(accepted.body, "organization", "id")]).toEqual([200, B]);
            expect(yield* membershipsOf("carol")).toEqual(["org-a:member", "org-b:member"]);
            expect(yield* activeOf("carol")).toBe(B);
            expect(yield* query((sql) => sql`SELECT count(*)::int AS n FROM "user"`)).toEqual(
              accounts,
            );
            expect(
              (yield* auditIn(B)).map((event) => `${event.action}:${event.subjectId}`),
            ).toContain("invitation.accepted:carol");
            const again = yield* call("carol", "POST", "/api/invitations/accept", { token });
            expect([again.status, field(again.body, "state")]).toEqual([409, "accepted"]);
          }),
      );

      it.effect(
        "an email-bound invitation still refuses a signed-in account with another email",
        () =>
          Effect.gen(function* () {
            const minted = yield* call("bob", "POST", "/api/organization/invitations", {
              role: "member",
              email: "someone@example.com",
            });
            const token = String(field(minted.body, "token"));
            const refused = yield* call("alice", "POST", "/api/invitations/accept", { token });
            expect(refused.status).toBe(422);
            expect(yield* membershipsOf("alice")).toEqual(["org-a:owner"]);
          }),
      );

      it.effect(
        "the operator adds an existing account: recorded in that organization's log, and the operator reads nothing there",
        () =>
          Effect.gen(function* () {
            const added = yield* call("oscar", "POST", `/api/operator/organizations/${B}/members`, {
              email: "alice@example.com",
              role: "member",
            });
            expect(added.status).toBe(204);
            expect(yield* membershipsOf("alice")).toEqual(["org-a:owner", "org-b:member"]);
            expect(
              (yield* auditIn(B)).find(
                (event) => event.action === "member.added" && event.subjectId === "alice",
              ),
            ).toEqual({ action: "member.added", actorUserId: "oscar", subjectId: "alice" });
            expect(yield* membershipsOf("oscar")).toEqual([]);
            expect((yield* call("oscar", "GET", "/api/organization/members")).status).toBe(404);
            const twice = yield* call("oscar", "POST", `/api/operator/organizations/${B}/members`, {
              email: "alice@example.com",
              role: "owner",
            });
            expect(twice.status).toBe(422);
            const unknown = yield* call(
              "oscar",
              "POST",
              `/api/operator/organizations/${B}/members`,
              {
                email: "nobody@example.com",
                role: "member",
              },
            );
            expect(unknown.status).toBe(422);
            const byOwner = yield* call("bob", "POST", `/api/operator/organizations/${B}/members`, {
              email: "gus@example.com",
              role: "member",
            });
            expect(byOwner.status).toBe(404);
          }),
      );

      it.effect(
        "with MEND_TENANCY=single the operator cannot add anyone to another organization",
        () =>
          Effect.gen(function* () {
            tenancy = "single";
            const refused = yield* call(
              "oscar",
              "POST",
              `/api/operator/organizations/${A}/members`,
              {
                email: "bob@example.com",
                role: "member",
              },
            );
            expect(refused.status).toBe(422);
            expect(yield* membershipsOf("bob")).toEqual(["org-b:owner"]);
          }),
      );

      it.effect("removal from A leaves B: the account, its sign-ins and its work in B go on", () =>
        Effect.gen(function* () {
          const removed = yield* call("alice", "DELETE", "/api/organization/members/erin");
          expect(removed.status).toBe(200);
          expect(yield* membershipsOf("erin")).toEqual(["org-b:member"]);
          expect(
            yield* query(
              (sql) => sql`SELECT user_id FROM t3_project_defaults WHERE user_id = 'erin'`,
            ),
          ).toEqual([]);
          expect(yield* activeOf("erin-cli")).toBe(B);
          expect(yield* activeOf("erin-web")).toBe(B);
          expect(effects.toSorted()).toEqual(["closeIn:erin:org-a", "windDown:erin:org-a"]);
          const account = yield* query(
            (sql) => sql`SELECT "deactivatedAt" AS deactivated FROM "user" WHERE id = 'erin'`,
          );
          expect(account).toEqual([{ deactivated: null }]);
        }),
      );

      it.effect(
        "leaving is refused for the only organization and for its last owner, and recorded as leaving",
        () =>
          Effect.gen(function* () {
            const only = yield* call("erin-web", "DELETE", `/api/account/organizations/${B}`);
            expect([only.status, field(only.body, "message")]).toEqual([
              422,
              "This is your only organization. Ask one of its owners to remove you instead.",
            ]);
            yield* join(A, "bob", "member");
            const lastOwner = yield* call("bob", "DELETE", `/api/account/organizations/${B}`);
            expect(lastOwner.status).toBe(422);
            expect(yield* membershipsOf("bob")).toEqual(["org-a:member", "org-b:owner"]);
            const left = yield* call("bob", "DELETE", `/api/account/organizations/${A}`);
            expect(left.status).toBe(204);
            expect(yield* membershipsOf("bob")).toEqual(["org-b:owner"]);
            expect((yield* auditIn(A)).at(-1)).toEqual({
              action: "member.left",
              actorUserId: "bob",
              subjectId: "bob",
            });
            const stranger = yield* call("bob", "DELETE", `/api/account/organizations/${A}`);
            expect(stranger.status).toBe(404);
          }),
      );

      it.effect(
        "removal from the last organization still deactivates the account and ends its sign-ins",
        () =>
          Effect.gen(function* () {
            const removed = yield* call("bob", "DELETE", "/api/organization/members/erin");
            expect(removed.status).toBe(200);
            expect(yield* membershipsOf("erin")).toEqual([]);
            expect(effects).toContain("closeAll:erin");
            expect(effects).toContain("sshKeys:erin");
            expect((yield* call("erin-web", "GET", "/api/account/organizations")).status).toBe(401);
          }),
      );
    });

    describe("a person creates an organization (PostgreSQL)", () => {
      const organizationCount = Effect.fn(function* () {
        return (yield* query(
          (sql) => sql<{ readonly n: number }>`SELECT count(*)::int AS n FROM organizations`,
        ))[0]?.n;
      });
      const offered = Effect.fn(function* (bearer: string) {
        return field(
          (yield* call(bearer, "GET", "/api/organization")).body,
          "canCreateOrganizations",
        );
      });

      it.effect(
        "a member creates one: they own it alone, this sign-in moves to it, the CLI's stays, and its log says so",
        () =>
          Effect.gen(function* () {
            expect(yield* offered("ada-web")).toBe(true);
            // The CLI's sign-in acts once first; one that never has starts where the account went last.
            expect(yield* activeOf("ada-cli")).toBe(A);
            const created = yield* call("ada-web", "POST", "/api/account/organizations", {
              name: "  Difference Engine  ",
            });
            expect([
              created.status,
              field(created.body, "organization", "name"),
              field(created.body, "role"),
              field(created.body, "active"),
            ]).toEqual([200, "Difference Engine", "owner", true]);
            const id = OrganizationId.make(String(field(created.body, "organization", "id")));
            expect(yield* membershipsOf("ada")).toEqual([`org-a:member`, `${id}:owner`].toSorted());
            expect(yield* activeOf("ada-web")).toBe(id);
            expect(yield* activeOf("ada-cli")).toBe(A);
            const view = (yield* call("ada-web", "GET", "/api/organization")).body;
            expect([field(view, "role"), field(view, "memberCount")]).toEqual(["owner", 1]);
            expect(yield* auditIn(id)).toEqual([
              { action: "organization.created", actorUserId: "ada", subjectId: id },
            ]);
            // Creating is written to the new organization's log only, never to the one it was made from.
            expect((yield* auditIn(A)).filter((event) => event.actorUserId === "ada")).toEqual([]);
          }),
      );

      it.effect("a taken name, in any letter case, is refused by its tag and makes nothing", () =>
        Effect.gen(function* () {
          const before = yield* organizationCount();
          const taken = yield* call("ada-cli", "POST", "/api/account/organizations", {
            name: "acme",
          });
          expect([taken.status, field(taken.body, "_tag"), field(taken.body, "name")]).toEqual([
            409,
            "OrganizationNameTaken",
            "acme",
          ]);
          expect(yield* organizationCount()).toBe(before);
          expect(yield* activeOf("ada-cli")).toBe(A);
        }),
      );

      it.effect("an empty name and a name that is not allowed are refused by their own tags", () =>
        Effect.gen(function* () {
          const before = yield* organizationCount();
          const empty = yield* call("ada-cli", "POST", "/api/account/organizations", {
            name: "   ",
          });
          expect([empty.status, field(empty.body, "_tag")]).toEqual([422, "OrganizationNameEmpty"]);
          const long = yield* call("ada-cli", "POST", "/api/account/organizations", {
            name: "a".repeat(65),
          });
          expect([long.status, field(long.body, "_tag")]).toEqual([
            422,
            "OrganizationNameNotAllowed",
          ]);
          expect(yield* organizationCount()).toBe(before);
        }),
      );

      it.effect("with MEND_TENANCY=single nobody creates one and the read says so", () =>
        Effect.gen(function* () {
          tenancy = "single";
          const before = yield* organizationCount();
          expect(yield* offered("ada-cli")).toBe(false);
          const refused = yield* call("ada-cli", "POST", "/api/account/organizations", {
            name: "Initech",
          });
          expect([refused.status, field(refused.body, "_tag")]).toEqual([
            422,
            "OrganizationRejected",
          ]);
          const operator = yield* call("oscar", "POST", "/api/operator/organizations", {
            name: "Initech",
          });
          expect([operator.status, field(operator.body, "_tag")]).toEqual([
            422,
            "OrganizationRejected",
          ]);
          expect(yield* organizationCount()).toBe(before);
        }),
      );

      it.effect(
        "with MEND_ORGANIZATION_CREATION=operator only the operator creates one, empty, as before",
        () =>
          Effect.gen(function* () {
            organizationCreation = "operator";
            expect(yield* offered("ada-cli")).toBe(false);
            const refused = yield* call("ada-cli", "POST", "/api/account/organizations", {
              name: "Initech",
            });
            expect([refused.status, field(refused.body, "_tag")]).toEqual([
              422,
              "OrganizationRejected",
            ]);
            const created = yield* call("oscar", "POST", "/api/operator/organizations", {
              name: "Initech",
            });
            expect([created.status, field(created.body, "name")]).toEqual([200, "Initech"]);
            const id = OrganizationId.make(String(field(created.body, "id")));
            const members = yield* query(
              (sql) =>
                sql`SELECT count(*)::int AS n FROM organization_members WHERE organization_id = ${id}`,
            );
            expect(members).toEqual([{ n: 0 }]);
            expect(yield* auditIn(id)).toEqual([
              { action: "organization.created", actorUserId: "oscar", subjectId: id },
            ]);
          }),
      );

      it.effect(
        "with MEND_ORGANIZATION_CREATION=operator an operator creates one from their own sign-in and owns it",
        () =>
          Effect.gen(function* () {
            organizationCreation = "operator";
            yield* query(
              (sql) => sql`INSERT INTO instance_roles (user_id, role) VALUES ('ada', 'operator')`,
            );
            try {
              expect(yield* offered("ada-web")).toBe(true);
              const created = yield* call("ada-web", "POST", "/api/account/organizations", {
                name: "Analytical Society",
              });
              expect([
                created.status,
                field(created.body, "role"),
                field(created.body, "active"),
              ]).toEqual([200, "owner", true]);
              const id = OrganizationId.make(String(field(created.body, "organization", "id")));
              expect(yield* activeOf("ada-web")).toBe(id);
              expect(yield* auditIn(id)).toEqual([
                { action: "organization.created", actorUserId: "ada", subjectId: id },
              ]);
              // The server says who may create, so Settings can name it without guessing.
              expect(
                field(
                  (yield* call("ada-web", "GET", "/api/organization")).body,
                  "organizationCreation",
                ),
              ).toBe("operator");
            } finally {
              yield* query((sql) => sql`DELETE FROM instance_roles WHERE user_id = 'ada'`);
            }
          }),
      );
    });
  });
});
