import { invitationsGroup, organizationGroup } from "@mend/api-contracts";
import { Auth } from "@mend/auth";
import {
  ResourceArchivesRepo,
  AuditEventsRepo,
  InstanceRolesRepo,
  InvitationUnknownError,
  LastOwnerError,
  OrganizationNameTakenError,
  OrganizationSettingsRepo,
  OrganizationMembersRepo,
  OrganizationsRepo,
  OrganizationInvitationsRepo,
  ProjectMountsRepo,
  ProjectNotFoundError,
  ProjectServiceRecipesRepo,
  ProjectsRepo,
  ProjectSettingsRepo,
  SettingsRepo,
  UserFacts,
  UsersRepo,
  type NewAuditEvent,
  type OrganizationMembership,
  SessionEmbedsRepo,
} from "@mend/db";
import {
  defaultSettings,
  InvitationId,
  MendSettings,
  OrganizationId,
  OrganizationSettings,
  ProjectId,
  type SessionRuntime,
  SessionRuntimeOffer,
  newOrganizationSettings,
  defaultWorkspaceImage,
} from "@mend/domain";
import { DOCKER_AND_BOAT } from "@mend/domain/runtime-support-fixtures";
import { Invitation, Organization, OrganizationMember, Project } from "@mend/domain/workbench";
import { workspaceRuntimesReportOf } from "@mend/sealant";
import { sealantPlatformMock } from "@mend/sealant/test-client";
import { LaunchActions, MaintenanceActions } from "@mend/sessions";
import { DeploymentConfig } from "@mend/store";
import { TestClock, layer } from "@mend/test-ci/effect-vitest";
import { Clock, Context, Effect, Layer, Option, Predicate } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import { afterAll, beforeEach, describe, expect } from "vitest";

import { makeProject } from "../../test/support/tenancy-harness.ts";
import { MemberRemoval, type RemoveMemberInput } from "../member-removal.ts";
import { RemovalFenceLayer } from "../removal-refusal.ts";
import { TenancyConfig } from "../tenancy.ts";
import { AuthMiddlewareLayer } from "./api-live.ts";
import {
  InvitationsHandlers,
  OrganizationHandlers,
  auditPage,
  invitationDays,
  invitationEmail,
} from "./organization.ts";

const NOW = new Date("2026-09-17T10:00:00.000Z");
const acme = new Organization({
  id: OrganizationId.make("org-acme"),
  name: "Acme",
  createdByUserId: null,
  createdAt: NOW,
  updatedAt: NOW,
});

const globex = new Organization({ ...acme, id: OrganizationId.make("org-globex"), name: "Globex" });
const roleChanges: Array<Parameters<OrganizationMembersRepo["Service"]["setRole"]>> = [];

const roles: Record<string, OrganizationMembership["role"] | undefined> = {
  alice: "owner",
  carol: "member",
  // The operator, demoted to member by an owner: still never theirs to reset.
  olivia: "member",
  // Alice's co-owner.
  owen: "owner",
};
const writes: Array<string> = [];
const audited: Array<NewAuditEvent> = [];
const removals: Array<RemoveMemberInput> = [];
/** Whose projects exist: bob left Acme, so his private project is orphaned. */
const projectRows = new Map<
  string,
  { organizationId: OrganizationId; createdByUserId: string | null }
>([
  ["p-bob", { organizationId: OrganizationId.make("org-acme"), createdByUserId: "bob" }],
  ["p-carol", { organizationId: OrganizationId.make("org-acme"), createdByUserId: "carol" }],
  ["p-elsewhere", { organizationId: OrganizationId.make("org-other"), createdByUserId: "zed" }],
]);
/** Bob also removed a private project before he left: kept, and listed nowhere. */
const removedRows = new Set(["p-bob-removed"]);
projectRows.set("p-bob-removed", {
  organizationId: OrganizationId.make("org-acme"),
  createdByUserId: "bob",
});
const minted: Array<Parameters<OrganizationInvitationsRepo["Service"]["createInvitation"]>[0]> = [];

const invitation = (email: string | null, expiresAt: Date) =>
  new Invitation({
    id: InvitationId.make("inv-1"),
    organizationId: acme.id,
    role: "member",
    email,
    createdByUserId: "alice",
    createdAt: NOW,
    expiresAt,
    acceptedByUserId: null,
    acceptedAt: null,
    revokedAt: null,
  });

const organizationsLayer = Layer.mergeAll(
  Layer.mock(OrganizationMembersRepo, {
    activeMembership: ({ userId }) => {
      if (userId === "gina")
        return Effect.succeed({ organization: globex, role: "owner", joinedAt: NOW });
      const role = roles[userId];
      return Effect.succeed(
        role === undefined ? null : { organization: acme, role, joinedAt: NOW },
      );
    },
    memberCount: () => Effect.succeed(2),
    roleOf: (organizationId, userId) =>
      Effect.succeed(
        organizationId === globex.id
          ? userId === "gina"
            ? "owner"
            : userId === "george"
              ? "member"
              : null
          : organizationId === acme.id
            ? (roles[userId] ?? null)
            : null,
      ),
    members: () =>
      Effect.succeed(
        Object.entries(roles).flatMap(([userId, role]) =>
          role === undefined
            ? []
            : [
                new OrganizationMember({
                  organizationId: acme.id,
                  userId,
                  name: userId,
                  email: `${userId}@example.invalid`,
                  role,
                  joinedAt: NOW,
                }),
              ],
        ),
      ),
    setRole: (organizationId, userId, role) =>
      userId === "alice" && role === "member"
        ? Effect.fail(new LastOwnerError({ organizationId: acme.id }))
        : Effect.sync(() => {
            roleChanges.push([organizationId, userId, role]);
            writes.push(`setRole:${userId}:${role}`);
            return new OrganizationMember({
              organizationId,
              userId,
              name: userId,
              email: `${userId}@example.invalid`,
              role,
              joinedAt: NOW,
            });
          }),
  }),
  Layer.mock(OrganizationsRepo, {
    rename: (id, name) =>
      name.toLowerCase() === "globex"
        ? Effect.fail(new OrganizationNameTakenError({ name }))
        : Effect.sync(() => {
            writes.push(`rename:${id}:${name}`);
            return new Organization({ ...acme, id, name });
          }),
  }),
  Layer.mock(OrganizationInvitationsRepo, {
    listInvitations: () => Effect.sync(() => (writes.push("listInvitations"), [])),
    createInvitation: (input) =>
      Effect.sync(() => {
        writes.push("createInvitation");
        minted.push(input);
        return {
          invitation: new Invitation({
            ...invitation(input.email, input.expiresAt),
            organizationId: input.organizationId,
            role: input.role,
            createdByUserId: input.createdByUserId,
          }),
          token: "tok-secret",
        };
      }),
    revokeInvitation: () =>
      Effect.sync(() => (writes.push("revokeInvitation"), invitation(null, NOW))),
    invitationByToken: (token) =>
      token === "tok-open"
        ? Effect.succeed({
            invitation: invitation("bound@example.invalid", new Date("2026-09-24T10:00:00Z")),
            organization: acme,
            state: "open",
          })
        : Effect.fail(new InvitationUnknownError()),
  }),
);

const resets: Array<string> = [];

const authLayer = Layer.succeed(Auth, {
  handler: () => Effect.succeed(new Response(null, { status: 404 })),
  issuePasswordReset: (userId) =>
    Effect.sync(() => {
      resets.push(userId);
      return { token: `reset-${userId}`, expiresAt: new Date("2026-09-18T10:00:00Z") };
    }),
  getSession: (headers) => {
    const bearer = headers.get("authorization")?.replace("Bearer ", "") ?? "";
    // `<user>:key` is that person's access key (docs/adr/0023-access-keys.md).
    const [user = "", key] = bearer.split(":");
    return Effect.succeed(
      user === ""
        ? Option.none()
        : Option.some({
            user: { id: user, email: `${user}@example.invalid`, name: user },
            expiresAt: new Date("2026-09-18T10:00:00Z"),
            ...(key === undefined ? {} : { credential: `key:${user}-${key}` as const }),
          }),
    );
  },
});

const projectOf = (id: string): Project | null => {
  const row = projectRows.get(id);
  if (row === undefined) return null;
  const project = makeProject({
    id: ProjectId.make(id),
    organizationId: row.organizationId,
    visibility: "private",
    createdByUserId: row.createdByUserId,
    storePath: `/store/${id}/repo.git`,
  });
  // Carol's project keeps standbys on the inherited workspace environment.
  return id === "p-carol" ? new Project({ ...project, hotSessions: 2 }) : project;
};

/** The instance's settings, the operator's; organizations set their own over them. */
const instanceSettings = new MendSettings({ ...defaultSettings, autoLand: false, autoTour: true });
/** Each organization's own defaults, as the repo stores them. */
const organizationDefaultsStore = new Map<string, OrganizationSettings>();
/** Projects whose hot workspaces were asked to rewarm. */
const reconciled: Array<string> = [];
/** Each organization's choice of where its new sessions run, as the repo stores it. */
const runtimeChoices = new Map<string, SessionRuntime>();
const bothRuntimes = new SessionRuntimeOffer({ offered: ["docker", "boat"], default: "docker" });
/** What the server offers; a test may set it up the old way. */
const deployment: {
  readonly mode: "local";
  readonly sessionEndpoint: undefined;
  readonly sessionStore: "captured";
  sessionRuntimes: SessionRuntimeOffer | null;
} = {
  mode: "local",
  sessionEndpoint: undefined,
  sessionStore: "captured",
  sessionRuntimes: bothRuntimes,
};

const dependencies = Layer.mergeAll(
  SessionEmbedsRepo.layerMemory,
  Layer.mock(ResourceArchivesRepo, {
    list: () =>
      Effect.sync(() => {
        writes.push("archives");
        return [];
      }),
  }),
  authLayer,
  organizationsLayer,
  Layer.mock(InstanceRolesRepo, {
    isOperator: (userId) => Effect.succeed(userId === "alice" || userId === "olivia"),
  }),
  Layer.mock(AuditEventsRepo, {
    record: (event) => Effect.sync(() => void audited.push(event)),
    listForOrganization: () => Effect.sync(() => (writes.push("audit"), [])),
  }),
  Layer.mock(MemberRemoval, {
    remove: (input) =>
      input.userId === "alice"
        ? Effect.fail(new LastOwnerError({ organizationId: acme.id }))
        : Effect.sync(() => {
            removals.push(input);
            return { sshKeys: { removed: 2, outstanding: 1 } };
          }),
  }),
  Layer.mock(ProjectSettingsRepo, {}),
  Layer.mock(ProjectsRepo, {
    listForOrganization: (organizationId) =>
      Effect.succeed(
        [...projectRows.keys()]
          .filter((id) => !removedRows.has(id))
          .map(projectOf)
          .filter((project): project is Project => project?.organizationId === organizationId),
      ),
    removedForOrganization: (organizationId) =>
      Effect.succeed(
        [...removedRows].flatMap((id) => {
          const project = projectOf(id);
          return project?.organizationId === organizationId
            ? [{ project, removedAt: NOW, removedByUserId: "bob", state: "removed" as const }]
            : [];
        }),
      ),
    byId: (id) => {
      const project = removedRows.has(id) ? null : projectOf(id);
      return project === null
        ? Effect.fail(new ProjectNotFoundError({ projectId: id }))
        : Effect.succeed(project);
    },
    removedById: (id) => {
      const project = removedRows.has(id) ? projectOf(id) : null;
      return Effect.succeed(
        project === null
          ? null
          : { project, removedAt: NOW, removedByUserId: "bob", state: "removed" as const },
      );
    },
    setCreatedBy: (id, userId) =>
      Effect.sync(() => {
        writes.push(`setCreatedBy:${id}:${userId}`);
        const project = projectOf(id);
        if (project === null) throw new Error("no project");
        return project;
      }),
  }),
  Layer.mergeAll(
    Layer.mock(LaunchActions, {
      launchUnderWay: () => false,
    }),
    Layer.mock(MaintenanceActions, {
      reconcileHotSessions: (projectId) => Effect.sync(() => void reconciled.push(projectId)),
    }),
  ),
  Layer.mock(SettingsRepo, { get: () => Effect.succeed(instanceSettings) }),
  Layer.mock(ProjectMountsRepo, {}),
  Layer.mock(ProjectServiceRecipesRepo, {}),
  workspaceRuntimesReportOf(DOCKER_AND_BOAT),
  Layer.mock(OrganizationSettingsRepo, {
    get: (organizationId) =>
      Effect.sync(
        () =>
          organizationDefaultsStore.get(organizationId) ??
          newOrganizationSettings(defaultWorkspaceImage),
      ),
    modify: (organizationId, update) =>
      Effect.sync(() => {
        const next = update(
          organizationDefaultsStore.get(organizationId) ??
            newOrganizationSettings(defaultWorkspaceImage),
        );
        writes.push(`organizationSettings:${organizationId}`);
        organizationDefaultsStore.set(organizationId, next);
        return next;
      }),
    sessionRuntime: (organizationId) =>
      Effect.sync(() => runtimeChoices.get(organizationId) ?? null),
    setSessionRuntime: (organizationId, runtime) =>
      Effect.sync(() => {
        const before = runtimeChoices.get(organizationId) ?? null;
        writes.push(`sessionRuntime:${organizationId}:${runtime}`);
        if (runtime === null) runtimeChoices.delete(organizationId);
        else runtimeChoices.set(organizationId, runtime);
        return before;
      }),
  }),
  // Every package resolves to a canonical id except `nope`, which no catalog has.
  sealantPlatformMock({
    resolveWorkspacePackage: (packageName) =>
      Effect.succeed({
        requested: packageName,
        normalized: packageName,
        status: packageName === "nope" ? "not-found" : "resolved",
        canonicalId: packageName === "nope" ? null : `${packageName}-canonical`,
        supported: packageName !== "nope",
        packageName: packageName === "nope" ? null : packageName,
        alternatives: [],
      }),
  }),
  Layer.mock(UsersRepo, {
    byId: (id) =>
      Effect.succeed(
        roles[id] === undefined && id !== "bob"
          ? null
          : new UserFacts({ id, name: id === "bob" ? "Bob" : id, email: `${id}@example.invalid` }),
      ),
  }),
  Layer.succeed(TenancyConfig, {
    mode: "single",
    organizationCreation: "anyone",
    gate: Effect.succeed([]),
  }),
  Layer.succeed(DeploymentConfig, deployment),
);
const api = HttpApi.make("mend").add(organizationGroup).add(invitationsGroup).prefix("/api");
const apiLayer = HttpApiBuilder.layer(api).pipe(
  Layer.provide(Layer.mergeAll(OrganizationHandlers, InvitationsHandlers)),
  Layer.provide(
    AuthMiddlewareLayer.pipe(
      Layer.provide(authLayer),
      Layer.provide(SessionEmbedsRepo.layerMemory),
    ),
  ),
  Layer.provide(HttpServer.layerServices),
  Layer.provide(RemovalFenceLayer),
);
const { handler, dispose } = HttpRouter.toWebHandler(apiLayer, { disableLogger: true });

const call = Effect.fn(function* (
  user: string | null,
  path: string,
  init: RequestInit = {},
  clock?: Clock.Clock,
) {
  const context = yield* Effect.context<Layer.Success<typeof dependencies>>();

  const headers = new Headers(init.headers);
  if (user !== null) headers.set("authorization", `Bearer ${user}`);
  if (init.body !== undefined) headers.set("content-type", "application/json");
  return yield* Effect.promise(() =>
    handler(
      new Request(`http://api.internal${path}`, { ...init, headers }),
      clock === undefined ? context : Context.add(context, Clock.Clock, clock),
    ),
  );
});

afterAll(async () => {
  await dispose();
});

beforeEach(() => {
  roleChanges.length = 0;
  writes.splice(0, writes.length);
  minted.splice(0, minted.length);
  audited.splice(0, audited.length);
  removals.splice(0, removals.length);
  resets.splice(0, resets.length);
  reconciled.splice(0, reconciled.length);
  organizationDefaultsStore.clear();
  runtimeChoices.clear();
  deployment.sessionRuntimes = bothRuntimes;
});

const fedora = (packages: ReadonlyArray<string>) => ({
  mode: "family",
  os: "fedora",
  packages,
  shell: "zsh",
  services: { docker: true },
});

layer(dependencies)("organization routes", (it) => {
  describe("organization routes (docs/adr/0003)", () => {
    it.effect("shows a member their organization and role", () =>
      Effect.gen(function* () {
        const response = yield* call("carol", "/api/organization");
        expect(response.status).toBe(200);
        yield* Effect.promise(() =>
          expect(response.json()).resolves.toMatchObject({
            organization: { name: "Acme" },
            role: "member",
            memberCount: 2,
            operator: false,
            userId: "carol",
            tenancy: "single",
            mountDelivery: "sources",
          }),
        );
      }),
    );

    it.effect("answers 404 to an account in no organization", () =>
      Effect.gen(function* () {
        const response = yield* call("dave", "/api/organization/members");
        expect(response.status).toBe(404);
      }),
    );

    it.effect("refuses owner actions to a member as 404, before any write", () =>
      Effect.gen(function* () {
        const create = yield* call("carol", "/api/organization/invitations", {
          method: "POST",
          body: JSON.stringify({ role: "owner" }),
        });
        const list = yield* call("carol", "/api/organization/invitations");
        const revoke = yield* call("carol", "/api/organization/invitations/inv-1", {
          method: "DELETE",
        });
        expect([create.status, list.status, revoke.status]).toEqual([404, 404, 404]);
        yield* Effect.promise(() =>
          expect(revoke.json()).resolves.toMatchObject({ _tag: "NotFound", id: "inv-1" }),
        );
        expect(writes).toEqual([]);
      }),
    );

    it.effect("lets an owner mint a link, returning the token once with its join path", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW.getTime());
        const clock = yield* Clock.clockWith(Effect.succeed);
        const response = yield* call(
          "alice",
          "/api/organization/invitations",
          {
            method: "POST",
            body: JSON.stringify({
              role: "member",
              email: " Carol@Example.invalid ",
              expiresInDays: 90,
            }),
          },
          clock,
        );
        expect(response.status).toBe(200);
        yield* Effect.promise(() =>
          expect(response.json()).resolves.toMatchObject({
            token: "tok-secret",
            path: "/join#tok-secret",
          }),
        );
        expect(minted).toEqual([
          {
            organizationId: acme.id,
            role: "member",
            email: "carol@example.invalid",
            createdByUserId: "alice",
            expiresAt: new Date("2026-10-17T10:00:00.000Z"),
          },
        ]);
        expect(audited).toEqual([
          {
            organizationId: acme.id,
            actorUserId: "alice",
            action: "invitation.created",
            subjectType: "invitation",
            subjectId: "inv-1",
            data: { role: "member", emailBound: true },
          },
        ]);
      }),
    );

    it.effect("mints in the other owner's organization and records that actor", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW.getTime());
        const clock = yield* Clock.clockWith(Effect.succeed);
        const response = yield* call(
          "gina",
          "/api/organization/invitations",
          {
            method: "POST",
            body: JSON.stringify({ role: "owner", expiresInDays: 2 }),
          },
          clock,
        );
        expect(response.status).toBe(200);
        expect(yield* Effect.promise(() => response.json())).toMatchObject({
          invitation: { organizationId: globex.id, role: "owner", createdByUserId: "gina" },
          token: "tok-secret",
          path: "/join#tok-secret",
        });
        expect(minted).toEqual([
          {
            organizationId: globex.id,
            role: "owner",
            email: null,
            createdByUserId: "gina",
            expiresAt: new Date("2026-09-19T10:00:00.000Z"),
          },
        ]);
        expect(audited).toEqual([
          {
            organizationId: globex.id,
            actorUserId: "gina",
            action: "invitation.created",
            subjectType: "invitation",
            subjectId: "inv-1",
            data: { role: "owner", emailBound: false },
          },
        ]);
      }),
    );

    it.effect("rejects a malformed email without minting", () =>
      Effect.gen(function* () {
        const response = yield* call("alice", "/api/organization/invitations", {
          method: "POST",
          body: JSON.stringify({ role: "member", email: "not an address" }),
        });
        expect(response.status).toBe(422);
        expect(writes).toEqual([]);
      }),
    );

    it.effect("previews a link without signing in, and without the bound email", () =>
      Effect.gen(function* () {
        const preview = (token: string) =>
          call(null, "/api/invitations/preview", {
            method: "POST",
            body: JSON.stringify({ token }),
          });
        const response = yield* preview("tok-open");
        expect(response.status).toBe(200);
        const body: unknown = yield* Effect.promise(() => response.json());
        expect(body).toMatchObject({ organizationName: "Acme", role: "member", state: "open" });
        expect(JSON.stringify(body)).not.toContain("bound@example.invalid");
        const unknown = yield* preview("nope");
        expect(unknown.status).toBe(404);
      }),
    );
  });

  describe("an owner renames their organization (route PR 45, S15)", () => {
    const rename = (user: string, name: string) =>
      call(user, "/api/organization/name", { method: "PUT", body: JSON.stringify({ name }) });

    it.effect(
      "renames the owner's own organization, trimmed, and records it as the operator's rename does",
      () =>
        Effect.gen(function* () {
          const renamed = yield* rename("alice", "  Acme Labs  ");
          expect(renamed.status).toBe(200);
          yield* Effect.promise(() =>
            expect(renamed.json()).resolves.toMatchObject({ id: acme.id, name: "Acme Labs" }),
          );
          expect({ writes, audited }).toEqual({
            writes: [`rename:${acme.id}:Acme Labs`],
            audited: [
              {
                organizationId: acme.id,
                actorUserId: "alice",
                action: "organization.renamed",
                subjectType: "organization",
                subjectId: acme.id,
                data: { name: "Acme Labs" },
              },
            ],
          });
        }),
    );

    it.effect("renames only the caller's active organization", () =>
      Effect.gen(function* () {
        expect((yield* rename("gina", "Globex Labs")).status).toBe(200);
        expect(writes).toEqual([`rename:${globex.id}:Globex Labs`]);
      }),
    );

    it.effect("refuses a member as 404, before anything is written or recorded", () =>
      Effect.gen(function* () {
        const refused = yield* rename("carol", "Carol's Acme");
        expect(refused.status).toBe(404);
        expect({ writes, audited }).toEqual({ writes: [], audited: [] });
      }),
    );

    it.effect("refuses each name the create rules refuse, with its own tag for the field", () =>
      Effect.gen(function* () {
        const answers = [
          yield* rename("alice", "   "),
          yield* rename("alice", "a".repeat(65)),
          yield* rename("alice", "Acme\u0007"),
          yield* rename("alice", "GLOBEX"),
        ];
        const bodies = yield* Effect.promise(() =>
          Promise.all(answers.map((answer) => answer.json())),
        );
        expect({
          statuses: answers.map((answer) => answer.status),
          tags: bodies.map((body: { _tag: string }) => body._tag),
        }).toEqual({
          statuses: [422, 422, 422, 409],
          tags: [
            "OrganizationNameEmpty",
            "OrganizationNameNotAllowed",
            "OrganizationNameNotAllowed",
            "OrganizationNameTaken",
          ],
        });
        expect(bodies[3]).toMatchObject({
          name: "GLOBEX",
          message: "There's already an organization called GLOBEX. Pick another name.",
        });
        expect({ writes, audited }).toEqual({ writes: [], audited: [] });
      }),
    );
  });

  describe("removing members, roles and departed members' projects (docs/adr/0003)", () => {
    it.effect("refuses every owner action to a member as 404, before anything moves", () =>
      Effect.gen(function* () {
        const statuses = [
          (yield* call("carol", "/api/organization/members/alice", { method: "DELETE" })).status,
          (yield* call("carol", "/api/organization/members/carol/role", {
            method: "PUT",
            body: JSON.stringify({ role: "owner" }),
          })).status,
          (yield* call("carol", "/api/organization/orphaned-projects")).status,
          (yield* call("carol", "/api/organization/projects/p-bob/takeover", { method: "POST" }))
            .status,
          (yield* call("carol", "/api/organization/audit")).status,
        ];
        expect({ statuses, writes, removals, audited }).toEqual({
          statuses: [404, 404, 404, 404, 404],
          writes: [],
          removals: [],
          audited: [],
        });
      }),
    );

    it.effect("an owner removes a member as themselves; the last owner cannot go", () =>
      Effect.gen(function* () {
        const removed = yield* call("alice", "/api/organization/members/carol", {
          method: "DELETE",
        });
        expect(removed.status).toBe(200);
        // The owner learns what the removal could not finish: a key the platform kept, still owed.
        expect(yield* Effect.promise(() => removed.json())).toEqual({
          sshKeysRemoved: 2,
          sshKeysOutstanding: 1,
        });
        expect(removals).toEqual([
          { organizationId: acme.id, userId: "carol", actorUserId: "alice" },
        ]);
        const stranger = yield* call("alice", "/api/organization/members/zed", {
          method: "DELETE",
        });
        expect(stranger.status).toBe(404);
        expect(removals).toHaveLength(1);
        const last = yield* call("alice", "/api/organization/members/alice", { method: "DELETE" });
        expect(last.status).toBe(422);
        yield* Effect.promise(() =>
          expect(last.json()).resolves.toMatchObject({ _tag: "OrganizationRejected" }),
        );
      }),
    );

    it.effect(
      "a role change is recorded, and demoting the last owner is refused without a record",
      () =>
        Effect.gen(function* () {
          const promoted = yield* call("alice", "/api/organization/members/carol/role", {
            method: "PUT",
            body: JSON.stringify({ role: "owner" }),
          });
          expect(promoted.status).toBe(200);
          const demoted = yield* call("alice", "/api/organization/members/alice/role", {
            method: "PUT",
            body: JSON.stringify({ role: "member" }),
          });
          expect(demoted.status).toBe(422);
          expect(roleChanges).toEqual([[acme.id, "carol", "owner"]]);
          expect(audited).toEqual([
            {
              organizationId: acme.id,
              actorUserId: "alice",
              action: "member.role_changed",
              subjectType: "member",
              subjectId: "carol",
              data: { role: "owner" },
            },
          ]);
        }),
    );

    it.effect("changes a role only in the caller's organization", () =>
      Effect.gen(function* () {
        const refused = yield* call("gina", "/api/organization/members/carol/role", {
          method: "PUT",
          body: JSON.stringify({ role: "owner" }),
        });
        expect(refused.status).toBe(404);
        expect({ roleChanges, audited }).toEqual({ roleChanges: [], audited: [] });
        const promoted = yield* call("gina", "/api/organization/members/george/role", {
          method: "PUT",
          body: JSON.stringify({ role: "owner" }),
        });
        expect(promoted.status).toBe(200);
        expect(yield* Effect.promise(() => promoted.json())).toMatchObject({
          organizationId: globex.id,
          userId: "george",
          role: "owner",
        });
        expect(roleChanges).toEqual([[globex.id, "george", "owner"]]);
        expect(audited).toEqual([
          {
            organizationId: globex.id,
            actorUserId: "gina",
            action: "member.role_changed",
            subjectType: "member",
            subjectId: "george",
            data: { role: "owner" },
          },
        ]);
      }),
    );

    it.effect(
      "lists and takes over only a departed member's project in the owner's organization",
      () =>
        Effect.gen(function* () {
          const orphaned = yield* call("alice", "/api/organization/orphaned-projects");
          const listed: unknown = yield* Effect.promise(() => orphaned.json());
          expect(JSON.stringify(listed)).toContain("p-bob");
          expect(JSON.stringify(listed)).not.toContain("p-carol");
          expect(JSON.stringify(listed)).not.toContain("p-elsewhere");

          const stillHere = yield* call("alice", "/api/organization/projects/p-carol/takeover", {
            method: "POST",
          });
          const elsewhere = yield* call(
            "alice",
            "/api/organization/projects/p-elsewhere/takeover",
            {
              method: "POST",
            },
          );
          expect([stillHere.status, elsewhere.status]).toEqual([422, 404]);
          expect(writes).toEqual([]);

          const taken = yield* call("alice", "/api/organization/projects/p-bob/takeover", {
            method: "POST",
          });
          expect(taken.status).toBe(200);
          expect(writes).toEqual(["setCreatedBy:p-bob:alice"]);
          expect(audited.map((event) => [event.action, event.subjectId, event.data])).toEqual([
            ["project.taken_over", "p-bob", { fromUserId: "bob" }],
          ]);
        }),
    );

    it.effect(
      "lists and takes over a departed member's removed project, so an owner can Restore or purge it",
      () =>
        Effect.gen(function* () {
          const orphaned: unknown = yield* call(
            "alice",
            "/api/organization/orphaned-projects",
          ).pipe(Effect.flatMap((response) => Effect.promise(() => response.json())));
          expect(JSON.stringify(orphaned)).toContain("p-bob-removed");
          const taken = yield* call("alice", "/api/organization/projects/p-bob-removed/takeover", {
            method: "POST",
          });
          expect(taken.status).toBe(200);
          expect(writes).toEqual(["setCreatedBy:p-bob-removed:alice"]);
        }),
    );

    it.effect("an owner hands a member a reset link; owners and other callers get none", () =>
      Effect.gen(function* () {
        const byMember = yield* call("carol", "/api/organization/members/carol/password-reset", {
          method: "POST",
        });
        const forOwner = yield* call("alice", "/api/organization/members/alice/password-reset", {
          method: "POST",
        });
        const forOperator = yield* call(
          "alice",
          "/api/organization/members/olivia/password-reset",
          {
            method: "POST",
          },
        );
        expect([byMember.status, forOwner.status, forOperator.status]).toEqual([404, 422, 422]);
        expect(resets).toEqual([]);

        const issued = yield* call("alice", "/api/organization/members/carol/password-reset", {
          method: "POST",
        });
        expect(issued.status).toBe(200);
        yield* Effect.promise(() =>
          expect(issued.json()).resolves.toMatchObject({ path: "/reset#reset-carol" }),
        );
        expect(resets).toEqual(["carol"]);
        expect(audited.map((event) => [event.action, event.subjectId])).toEqual([
          ["member.password_reset_issued", "carol"],
        ]);
      }),
    );

    it.effect(
      "never hands a reset link or an invitation to an access key, which still reads the organization",
      () =>
        Effect.gen(function* () {
          const reset = yield* call("alice:key", "/api/organization/members/carol/password-reset", {
            method: "POST",
          });
          const invitationsBefore = minted.length;
          const invited = yield* call("alice:key", "/api/organization/invitations", {
            method: "POST",
            body: JSON.stringify({ role: "member" }),
          });
          const read = yield* call("alice:key", "/api/organization");
          expect([reset.status, invited.status]).toEqual([403, 403]);
          expect(minted.length).toBe(invitationsBefore);
          yield* Effect.promise(() =>
            expect(reset.json()).resolves.toMatchObject({ _tag: "AccessKeyRefused" }),
          );
          expect({ read: read.status, resets, audited }).toEqual({
            read: 200,
            resets: [],
            audited: [],
          });
        }),
    );

    it.effect(
      "an owner's access key never changes who owns the organization (docs/adr/0023, decision 11)",
      () =>
        Effect.gen(function* () {
          const put = (user: string, member: string, role: string) =>
            call(user, `/api/organization/members/${member}/role`, {
              method: "PUT",
              body: JSON.stringify({ role }),
            });
          const refused = [
            yield* put("alice:key", "carol", "owner"),
            yield* put("alice:key", "owen", "member"),
            yield* put("alice:key", "owen", "owner"),
            yield* call("alice:key", "/api/organization/members/owen", { method: "DELETE" }),
          ];
          const bodies = yield* Effect.promise(() =>
            Promise.all(refused.map((response) => response.json())),
          );
          expect({ statuses: refused.map((response) => response.status), bodies }).toEqual({
            statuses: [403, 403, 403, 403],
            bodies: refused.map(() => ({
              _tag: "AccessKeyRefused",
              message:
                "An access key cannot change who owns this organization. Sign in to Mend, or use a CLI signed in with mend login.",
            })),
          });
          expect({ roleChanges, removals, audited }).toEqual({
            roleChanges: [],
            removals: [],
            audited: [],
          });

          const promoted = yield* put("alice", "carol", "owner");
          expect(promoted.status).toBe(200);
          expect(roleChanges).toEqual([[acme.id, "carol", "owner"]]);
        }),
    );

    it.effect("an owner's access key still makes the changes that leave ownership alone", () =>
      Effect.gen(function* () {
        const kept = yield* call("alice:key", "/api/organization/members/carol/role", {
          method: "PUT",
          body: JSON.stringify({ role: "member" }),
        });
        const removed = yield* call("alice:key", "/api/organization/members/carol", {
          method: "DELETE",
        });
        expect([kept.status, removed.status]).toEqual([200, 200]);
        expect({ roleChanges, removals }).toEqual({
          roleChanges: [[acme.id, "carol", "member"]],
          removals: [{ organizationId: acme.id, userId: "carol", actorUserId: "alice" }],
        });
      }),
    );

    it.effect("reads audit pages with a bounded limit after the previous page's last event", () =>
      Effect.sync(() => {
        expect(auditPage(undefined, undefined)).toEqual({ beforeId: null, limit: 50 });
        expect(auditPage("  ", "5000")).toEqual({ beforeId: null, limit: 200 });
        expect(auditPage("event-9", "0")).toEqual({ beforeId: "event-9", limit: 1 });
      }),
    );
  });

  describe("invitation limits", () => {
    it.effect("clamps expiry between one day and the maximum", () =>
      Effect.sync(() => {
        expect(invitationDays(undefined)).toBe(7);
        expect(invitationDays(0)).toBe(1);
        expect(invitationDays(90)).toBe(30);
      }),
    );

    it.effect("normalizes an email or names the problem", () =>
      Effect.sync(() => {
        expect(invitationEmail(undefined)).toEqual({ email: null });
        expect(invitationEmail("  ")).toEqual({ email: null });
        expect(invitationEmail(" A@B.io ")).toEqual({ email: "a@b.io" });
        expect(invitationEmail("nope")).toEqual({
          issue: "That does not look like an email address.",
        });
      }),
    );
  });

  const inheritAll = {
    workspaceImage: null,
    autoTour: null,
    autoSuggest: null,
    autoName: null,
    autoLand: null,
    backgroundSessions: null,
  };
  const put = (user: string, path: string, body: unknown) =>
    call(user, path, { method: "PUT", body: JSON.stringify(body) });

  describe("organization defaults (docs/adr/0003, instance-global resources)", () => {
    it.effect("shows a member what their projects inherit, read-only", () =>
      Effect.gen(function* () {
        organizationDefaultsStore.set(
          acme.id,
          new OrganizationSettings({
            ...newOrganizationSettings(defaultWorkspaceImage),
            autoLand: true,
          }),
        );
        const response = yield* call("carol", "/api/organization/settings");
        expect(response.status).toBe(200);
        yield* Effect.promise(() =>
          expect(response.json()).resolves.toMatchObject({
            // Its starting image is its own copy of the server's, Arch.
            organization: { ...inheritAll, workspaceImage: { os: "arch" }, autoLand: true },
            instance: { autoLand: false, autoTour: true },
            effective: { autoLand: true, autoTour: true },
            editable: false,
          }),
        );
        const owner = yield* call("alice", "/api/organization/settings");
        yield* Effect.promise(() =>
          expect(owner.json()).resolves.toMatchObject({ editable: true }),
        );
        expect((yield* call("dave", "/api/organization/settings")).status).toBe(404);
      }),
    );

    it.effect("refuses a member's changes as 404, before anything is written or recorded", () =>
      Effect.gen(function* () {
        const statuses = [
          (yield* put("carol", "/api/organization/settings", { ...inheritAll, autoLand: true }))
            .status,
          (yield* put("carol", "/api/organization/settings/workspace-environment", {
            workspaceImage: fedora(["jq"]),
          })).status,
        ];
        expect({ statuses, writes, audited, reconciled }).toEqual({
          statuses: [404, 404],
          writes: [],
          audited: [],
          reconciled: [],
        });
      }),
    );

    it.effect("an owner sets values over the instance; each change is recorded once", () =>
      Effect.gen(function* () {
        const response = yield* put("alice", "/api/organization/settings", {
          ...inheritAll,
          autoLand: true,
          autoTour: false,
          workspaceImage: fedora(["jq", "ripgrep"]),
        });
        expect(response.status).toBe(200);
        yield* Effect.promise(() =>
          expect(response.json()).resolves.toMatchObject({
            organization: {
              autoLand: true,
              autoTour: false,
              autoName: null,
              workspaceImage: { os: "fedora", packages: ["jq-canonical", "ripgrep-canonical"] },
            },
            effective: { autoLand: true, autoTour: false, autoName: true },
            editable: true,
          }),
        );
        expect(audited.map((event) => [event.action, event.subjectType, event.data])).toEqual([
          [
            "organization.settings_changed",
            "organization",
            { workspaceImage: "fedora · 2 packages", autoTour: false, autoLand: true },
          ],
        ]);
        // A new starting image is for new projects: Carol's keeps its own copy, and its standbys.
        expect(reconciled).toEqual([]);

        // Saving the same values again changes nothing, so nothing is recorded.
        const again = yield* put("alice", "/api/organization/settings", {
          ...inheritAll,
          autoLand: true,
          autoTour: false,
          workspaceImage: fedora(["jq-canonical", "ripgrep-canonical"]),
        });
        expect(again.status).toBe(200);
        expect(audited).toHaveLength(1);
        expect(reconciled).toEqual([]);
      }),
    );

    it.effect("refuses a whole save whose workspace packages do not resolve, writing nothing", () =>
      Effect.gen(function* () {
        const response = yield* put("alice", "/api/organization/settings", {
          ...inheritAll,
          autoLand: true,
          workspaceImage: fedora(["jq", "nope"]),
        });
        expect(response.status).toBe(422);
        yield* Effect.promise(() =>
          expect(response.json()).resolves.toMatchObject({
            _tag: "SettingsFailure",
            message: "Workspace packages did not resolve for fedora: nope (not-found).",
          }),
        );
        expect({ writes, audited }).toEqual({ writes: [], audited: [] });
      }),
    );

    it.effect(
      "saves the starting image alone, reports rejections, and copies the server's for an old client's null",
      () =>
        Effect.gen(function* () {
          const rejected = yield* put("alice", "/api/organization/settings/workspace-environment", {
            workspaceImage: fedora(["nope"]),
          });
          expect(rejected.status).toBe(200);
          yield* Effect.promise(() =>
            expect(rejected.json()).resolves.toMatchObject({
              saved: false,
              settings: { organization: { workspaceImage: { os: "arch" } } },
              // Validation includes the packages Mend adds to every image even when a configured one is
              // rejected: the Doppler CLI and the Postgres and Redis clients.
              resolutions: [
                { requested: "nope", status: "not-found" },
                { requested: "doppler", status: "resolved", canonicalId: "doppler-canonical" },
                { requested: "postgresql-client", status: "resolved" },
                { requested: "redis-cli", status: "resolved" },
              ],
            }),
          );
          expect(writes).toEqual([]);

          const saved = yield* put("alice", "/api/organization/settings/workspace-environment", {
            workspaceImage: fedora(["jq"]),
          });
          yield* Effect.promise(() =>
            expect(saved.json()).resolves.toMatchObject({
              saved: true,
              settings: {
                organization: { workspaceImage: { packages: ["jq-canonical"] } },
                effective: { workspaceImage: { os: "fedora" } },
              },
            }),
          );

          // A client from before SLNT-1155 sends null to follow the instance: Acme gets its own copy of
          // the server's image, Mend's default Arch, not a link to it.
          const inherited = yield* put(
            "alice",
            "/api/organization/settings/workspace-environment",
            {
              workspaceImage: null,
            },
          );
          yield* Effect.promise(() =>
            expect(inherited.json()).resolves.toMatchObject({
              saved: true,
              settings: {
                organization: { workspaceImage: { os: "arch" } },
                effective: { workspaceImage: { os: "arch" } },
              },
            }),
          );
          expect(audited.map((event) => event.data)).toEqual([
            { workspaceImage: "fedora · 1 package" },
            { workspaceImage: expect.stringMatching(/^arch · \d+ packages$/) },
          ]);
          expect(reconciled).toEqual([]);
        }),
    );
  });

  describe("where an organization's sessions run (SLNT-794)", () => {
    const runtimeOf = Effect.fn(function* (user: string) {
      const body: unknown = yield* call(user, "/api/organization/settings").pipe(
        Effect.flatMap((response) => Effect.promise(() => response.json())),
      );
      return Predicate.isObject(body) ? body["sessionRuntime"] : undefined;
    });

    it.effect(
      "an owner chooses among what the server offers; the other organization is unaffected",
      () =>
        Effect.gen(function* () {
          expect(yield* runtimeOf("alice")).toEqual({
            chosen: null,
            effective: "docker",
            offered: ["docker", "boat"],
            serverDefault: "docker",
          });
          const response = yield* put("alice", "/api/organization/settings/session-runtime", {
            sessionRuntime: "boat",
          });
          expect(response.status).toBe(200);
          yield* Effect.promise(() =>
            expect(response.json()).resolves.toMatchObject({
              sessionRuntime: { chosen: "boat", effective: "boat" },
              editable: true,
            }),
          );
          expect(audited.map((event) => [event.action, event.organizationId, event.data])).toEqual([
            ["organization.settings_changed", acme.id, { sessionRuntime: "boat" }],
          ]);
          // Standbys were built for Docker; Carol's project keeps some, so they rewarm.
          expect(reconciled).toEqual(["p-carol"]);
          // A member reads the choice; Globex, another organization, still gets the server's default.
          expect(yield* runtimeOf("carol")).toMatchObject({ chosen: "boat", effective: "boat" });
          expect(yield* runtimeOf("gina")).toMatchObject({ chosen: null, effective: "docker" });

          // Choosing it again changes nothing, so nothing is recorded; null follows the server again.
          yield* put("alice", "/api/organization/settings/session-runtime", {
            sessionRuntime: "boat",
          });
          expect(audited).toHaveLength(1);
          const back = yield* put("alice", "/api/organization/settings/session-runtime", {
            sessionRuntime: null,
          });
          yield* Effect.promise(() =>
            expect(back.json()).resolves.toMatchObject({
              sessionRuntime: { chosen: null, effective: "docker" },
            }),
          );
          expect(audited.at(-1)?.data).toEqual({ sessionRuntime: null });
        }),
    );

    it.effect("refuses a member's choice as 404, before anything is written or recorded", () =>
      Effect.gen(function* () {
        const response = yield* put("carol", "/api/organization/settings/session-runtime", {
          sessionRuntime: "boat",
        });
        expect({ status: response.status, writes, audited, reconciled }).toEqual({
          status: 404,
          writes: [],
          audited: [],
          reconciled: [],
        });
      }),
    );

    it.effect("offers a server set up the old way its one runtime, and refuses any other", () =>
      Effect.gen(function* () {
        deployment.sessionRuntimes = new SessionRuntimeOffer({
          offered: ["docker"],
          default: "docker",
        });
        expect(yield* runtimeOf("alice")).toEqual({
          chosen: null,
          effective: "docker",
          offered: ["docker"],
          serverDefault: "docker",
        });
        const response = yield* put("alice", "/api/organization/settings/session-runtime", {
          sessionRuntime: "boat",
        });
        expect(response.status).toBe(422);
        yield* Effect.promise(() =>
          expect(response.json()).resolves.toMatchObject({
            _tag: "SettingsFailure",
            message: expect.stringContaining("does not offer Boat"),
          }),
        );
        expect({ writes, audited }).toEqual({ writes: [], audited: [] });
      }),
    );

    it.effect(
      "follows the server's default when it stops offering what the organization chose",
      () =>
        Effect.gen(function* () {
          runtimeChoices.set(acme.id, "boat");
          deployment.sessionRuntimes = new SessionRuntimeOffer({
            offered: ["docker"],
            default: "docker",
          });
          expect(yield* runtimeOf("alice")).toMatchObject({ chosen: "boat", effective: "docker" });
        }),
    );

    it.effect("leaves the choice to Sealant on Kubernetes with no offer", () =>
      Effect.gen(function* () {
        deployment.sessionRuntimes = null;
        expect(yield* runtimeOf("alice")).toEqual({
          chosen: null,
          effective: null,
          offered: [],
          serverDefault: null,
        });
        const response = yield* put("alice", "/api/organization/settings/session-runtime", {
          sessionRuntime: "docker",
        });
        expect(response.status).toBe(422);
      }),
    );
  });

  it.effect("only organization owners read resource archives", () =>
    Effect.gen(function* () {
      const member = yield* call("carol", "/api/organization/resource-archives");
      expect(member.status).toBe(404);
      expect(writes).not.toContain("archives");
      const owner = yield* call("alice", "/api/organization/resource-archives");
      expect(owner.status).toBe(200);
      expect(yield* Effect.promise(() => owner.json())).toEqual([]);
      expect(writes).toContain("archives");
    }),
  );
});
