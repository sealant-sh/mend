import { CurrentUser, NotFound, operatorGroup } from "@mend/api-contracts";
import { Auth } from "@mend/auth";
import {
  AuditEventsRepo,
  OrganizationsRepo,
  OrganizationInvitationsRepo,
  OrganizationMembersRepo,
  OrganizationNotFoundError,
  OrganizationNameTakenError,
  UserFacts,
  UsersRepo,
  type NewAuditEvent,
  OrganizationSettingsRepo,
  ProjectNotFoundError,
  ProjectsRepo,
  SessionEmbedsRepo,
  SessionListsRepo,
} from "@mend/db";
import {
  defaultWorkspaceImage,
  InvitationId,
  newOrganizationSettings,
  OrganizationId,
  ProjectId,
  SealantWorkspaceId,
  SessionId,
  WorktreeId,
} from "@mend/domain";
import { Invitation, Organization, OrganizationMember, Session } from "@mend/domain/workbench";
import { TestClock, layer } from "@mend/test-ci/effect-vitest";
import { Clock, Context, Effect, Layer, Option } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import { afterAll, beforeEach, describe, expect } from "vitest";

import { makeProject, makeSession } from "../../test/support/tenancy-harness.ts";
import { ProjectAccess } from "../access.ts";
import { ExposureConfig, type ExposureOutcome } from "../exposure.ts";
import { RemovalFenceLayer } from "../removal-refusal.ts";
import { evaluateGate, TenancyConfig } from "../tenancy.ts";
import { AuthMiddlewareLayer } from "./api-live.ts";
import { OperatorHandlers } from "./operator.ts";

const NOW = new Date("2026-09-17T10:00:00.000Z");
const ACME = OrganizationId.make("org-acme");
const acme = new Organization({
  id: ACME,
  name: "Acme",
  createdByUserId: null,
  createdAt: NOW,
  updatedAt: NOW,
});

const globex = new Organization({ ...acme, id: OrganizationId.make("org-globex"), name: "Globex" });
const organizationRows = new Map<OrganizationId, Organization>();
const roleChanges: Array<Parameters<OrganizationMembersRepo["Service"]["setRole"]>> = [];
const minted: Array<Parameters<OrganizationInvitationsRepo["Service"]["createInvitation"]>[0]> = [];

/** alice operates the instance; sam is a member of Acme; everyone else is nobody. */
const accounts = new Map([
  [
    "alice@example.invalid",
    new UserFacts({ id: "alice", name: "Alice", email: "alice@example.invalid" }),
  ],
  ["sam@example.invalid", new UserFacts({ id: "sam", name: "Sam", email: "sam@example.invalid" })],
]);
const writes: Array<string> = [];
const audited: Array<NewAuditEvent> = [];

/** Live sessions on the instance: one starting in Acme, one running in Acme. */
const ACME_PROJECT = ProjectId.make("project-acme");
const acmeProject = makeProject({
  id: ACME_PROJECT,
  organizationId: ACME,
  visibility: "private",
  createdByUserId: "sam",
  storePath: "/store/project-acme/repo.git",
});
const liveSession = (id: string, status: Session["status"], summary: string | null) =>
  new Session({
    ...makeSession(SessionId.make(id), ACME_PROJECT, WorktreeId.make("worktree-acme"), "sam"),
    status,
    summary,
    sealantWorkspaceId: SealantWorkspaceId.make(`ws-${id}`),
    createdAt: NOW,
  });
const liveSessions = [
  liveSession(
    "starting-one",
    "starting",
    "fix the login bug · building the workspace image · step 24/24",
  ),
  liveSession("running-one", "running", "editing src/auth.ts"),
];

const authLayer = Layer.succeed(Auth, {
  handler: () => Effect.succeed(new Response(null, { status: 404 })),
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
  issuePasswordReset: (userId) =>
    Effect.sync(() => {
      writes.push(`reset:${userId}`);
      return { token: `token-for-${userId}`, expiresAt: new Date("2026-09-18T10:00:00Z") };
    }),
});

/** The multi mode gate of a server with one organization, its git on the operator source policy. */
const GATE = evaluateGate({ serviceHosts: "127.0.0.1,0.0.0.0", operatorCount: 2 }).filter(
  (outcome) => outcome.id === "raw-service-ports" || outcome.id === "operator-present",
);

/** What this instance's exposure gate leaves open, as the operator report reads it. */
const OPEN_ITEMS: ReadonlyArray<ExposureOutcome> = [
  {
    id: "https-origin",
    reason: "plain-origins",
    origins: ["http://10.0.0.216:3105"],
    established: "open",
    detail: "plain http origin(s): http://10.0.0.216:3105",
    fix: "set APP_URL and every MEND_ALLOWED_ORIGINS entry to https",
    blocksStart: true,
    observable: true,
  },
  {
    id: "reassessment",
    reason: "none",
    version: "dev",
    established: "open",
    detail: "no independent reassessment of dev is recorded",
    fix: "after an independent security reassessment of this exact release, set MEND_EXPOSURE_REASSESSED=dev",
    blocksStart: false,
    observable: false,
  },
];

const dependencies = Layer.mergeAll(
  authLayer,
  Layer.mergeAll(
    Layer.mock(OrganizationsRepo, {
      byId: (id) =>
        Effect.suspend(() => {
          const row = organizationRows.get(id);
          return row === undefined
            ? Effect.fail(new OrganizationNotFoundError({ organizationId: id }))
            : Effect.succeed(row);
        }),
      rename: (id, name) =>
        Effect.gen(function* () {
          const row = organizationRows.get(id);
          if (row === undefined)
            return yield* new OrganizationNotFoundError({ organizationId: id });
          if (
            [...organizationRows.values()].some((other) => other.id !== id && other.name === name)
          )
            return yield* new OrganizationNameTakenError({ name });
          const renamed = new Organization({ ...row, name });
          writes.push(`rename:${id}:${name}`);
          organizationRows.set(id, renamed);
          return renamed;
        }),
      create: () => Effect.sync(() => (writes.push("create"), acme)),
      listWithCounts: () =>
        Effect.sync(() =>
          [...organizationRows.values()].map((organization) => ({
            organization,
            memberCount: 1,
            ownerCount: 1,
          })),
        ),
    }),
    Layer.mock(SessionListsRepo, { listActive: () => Effect.succeed(liveSessions) }),
    Layer.mock(ProjectsRepo, {
      byId: (id) =>
        id === ACME_PROJECT
          ? Effect.succeed(acmeProject)
          : Effect.fail(new ProjectNotFoundError({ projectId: id })),
    }),
    Layer.mock(OrganizationInvitationsRepo, {
      createInvitation: (input) =>
        Effect.sync(() => {
          minted.push(input);
          return {
            token: "operator-invite-token",
            invitation: new Invitation({
              ...input,
              id: InvitationId.make("operator-invitation"),
              createdAt: NOW,
              acceptedByUserId: null,
              acceptedAt: null,
              revokedAt: null,
            }),
          };
        }),
    }),
    Layer.mock(OrganizationMembersRepo, {
      roleOf: (organizationId, userId) =>
        Effect.succeed(organizationId === ACME && userId === "sam" ? "member" : null),
      memberships: (userId) =>
        Effect.succeed(
          userId === "sam" ? [{ organization: acme, role: "member", joinedAt: NOW }] : [],
        ),
      setRole: (organizationId, userId, role) =>
        Effect.sync(() => {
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
  ),
  Layer.mock(UsersRepo, { byEmail: (email) => Effect.succeed(accounts.get(email) ?? null) }),
  Layer.mock(OrganizationSettingsRepo, {
    get: () => Effect.succeed(newOrganizationSettings(defaultWorkspaceImage)),
  }),
  Layer.mock(AuditEventsRepo, { record: (event) => Effect.sync(() => void audited.push(event)) }),
  Layer.succeed(TenancyConfig, {
    mode: "single",
    organizationCreation: "anyone",
    gate: Effect.succeed(GATE),
  }),
  Layer.succeed(ExposureConfig, {
    exposure: "private",
    gate: Effect.succeed(OPEN_ITEMS),
    gateWith: () => OPEN_ITEMS,
    t3Gateway: undefined,
    trustedProxies: [],
  }),
);

// Only alice operates: everyone else is refused the way ProjectAccess refuses them.
const operatorOnly = Layer.mock(ProjectAccess, {
  requireOperator: (id) =>
    Effect.gen(function* () {
      const caller = yield* CurrentUser;
      if (caller.user.id !== "alice") return yield* new NotFound({ id });
    }),
});

const api = HttpApi.make("mend").add(operatorGroup).prefix("/api");
const apiLayer = HttpApiBuilder.layer(api).pipe(
  Layer.provide(OperatorHandlers),
  Layer.provide(
    AuthMiddlewareLayer.pipe(
      Layer.provide(authLayer),
      Layer.provide(SessionEmbedsRepo.layerMemory),
    ),
  ),
  Layer.provide(HttpServer.layerServices),
  Layer.provide(RemovalFenceLayer),
);
const all = Layer.merge(dependencies, operatorOnly);
const { handler, dispose } = HttpRouter.toWebHandler(apiLayer, { disableLogger: true });

const call = Effect.fn(function* (
  user: string,
  method: string,
  path: string,
  body?: unknown,
  clock?: Clock.Clock,
) {
  const context = yield* Effect.context<Layer.Success<typeof all>>();
  return yield* Effect.promise(() =>
    handler(
      new Request(`http://api.internal/api${path}`, {
        method,
        headers: {
          authorization: `Bearer ${user}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      clock === undefined ? context : Context.add(context, Clock.Clock, clock),
    ),
  );
});

afterAll(() => dispose());

beforeEach(() => {
  organizationRows.clear();
  organizationRows.set(acme.id, acme);
  organizationRows.set(globex.id, globex);
  roleChanges.length = 0;
  minted.length = 0;
  writes.splice(0, writes.length);
  audited.splice(0, audited.length);
});

layer(all)("operator routes", (it) => {
  describe("operator recovery (docs/adr/0003)", () => {
    it.effect("answers 404 to anyone but the operator, before anything moves", () =>
      Effect.gen(function* () {
        const statuses = [
          (yield* call("sam", "GET", "/operator/organizations")).status,
          (yield* call("sam", "POST", "/operator/organizations", { name: "Globex" })).status,
          (yield* call("sam", "PUT", `/operator/organizations/${ACME}/name`, { name: "X" })).status,
          (yield* call("sam", "POST", `/operator/organizations/${ACME}/invitations`, {})).status,
          (yield* call("sam", "POST", `/operator/organizations/${ACME}/owners`, {
            email: "sam@example.invalid",
          })).status,
          (yield* call("sam", "POST", "/operator/password-resets", {
            email: "sam@example.invalid",
          })).status,
        ];
        expect({ statuses, writes, audited }).toEqual({
          statuses: [404, 404, 404, 404, 404, 404],
          writes: [],
          audited: [],
        });
      }),
    );

    it.effect("lists starting sessions with only their launch words, to the operator alone", () =>
      Effect.gen(function* () {
        expect((yield* call("sam", "GET", "/operator/launches")).status).toBe(404);
        const response = yield* call("alice", "GET", "/operator/launches");
        expect(response.status).toBe(200);
        expect(yield* Effect.promise(() => response.json())).toEqual([
          {
            sessionId: "starting-one",
            workspaceId: "ws-starting-one",
            organizationName: "Acme",
            phase: "building the workspace image · step 24/24",
            since: NOW.toISOString(),
          },
        ]);
      }),
    );

    it.effect("keeps one organization in single tenancy", () =>
      Effect.gen(function* () {
        const response = yield* call("alice", "POST", "/operator/organizations", {
          name: "Globex",
        });
        expect(response.status).toBe(422);
        expect(writes).toEqual([]);
      }),
    );

    it.effect("grants owner only to a member, and records it in that organization", () =>
      Effect.gen(function* () {
        const stranger = yield* call("alice", "POST", `/operator/organizations/${ACME}/owners`, {
          email: "nobody@example.invalid",
        });
        expect(stranger.status).toBe(422);
        const granted = yield* call("alice", "POST", `/operator/organizations/${ACME}/owners`, {
          email: "sam@example.invalid",
        });
        expect(granted.status).toBe(204);
        expect(writes).toEqual(["setRole:sam:owner"]);
        expect(roleChanges).toEqual([[ACME, "sam", "owner"]]);
        expect(audited).toEqual([
          {
            organizationId: ACME,
            actorUserId: "alice",
            action: "recovery.owner_granted",
            subjectType: "member",
            subjectId: "sam",
          },
        ]);
      }),
    );

    it.effect(
      "renames the selected organization and records the operator and normalized name",
      () =>
        Effect.gen(function* () {
          const response = yield* call(
            "alice",
            "PUT",
            `/operator/organizations/${globex.id}/name`,
            {
              name: "  Globex renamed  ",
            },
          );
          expect(response.status).toBe(200);
          expect(yield* Effect.promise(() => response.json())).toMatchObject({
            id: globex.id,
            name: "Globex renamed",
          });
          expect(writes).toEqual([`rename:${globex.id}:Globex renamed`]);
          expect(organizationRows.get(acme.id)).toEqual(acme);
          expect(organizationRows.get(globex.id)?.name).toBe("Globex renamed");
          expect(audited).toEqual([
            {
              organizationId: globex.id,
              actorUserId: "alice",
              action: "organization.renamed",
              subjectType: "organization",
              subjectId: globex.id,
              data: { name: "Globex renamed" },
            },
          ]);
        }),
    );

    it.effect.each([
      { id: "org-globex", name: "Acme", status: 422, tag: "OrganizationRejected" },
      { id: "missing-org", name: "New name", status: 404, tag: "NotFound" },
      { id: "org-globex", name: "   ", status: 422, tag: "OrganizationRejected" },
    ])("refuses rename $id/$name without mutation", ({ id, name, status, tag }) =>
      Effect.gen(function* () {
        const response = yield* call("alice", "PUT", `/operator/organizations/${id}/name`, {
          name,
        });
        expect(response.status).toBe(status);
        expect(yield* Effect.promise(() => response.json())).toMatchObject({ _tag: tag });
        expect([...organizationRows.values()]).toEqual([acme, globex]);
        expect({ writes, audited }).toEqual({ writes: [], audited: [] });
      }),
    );

    it.effect(
      "invites an owner into the selected organization with a normalized email and thirty-day cap",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW.getTime());
          const clock = yield* Clock.clockWith(Effect.succeed);
          const response = yield* call(
            "alice",
            "POST",
            `/operator/organizations/${globex.id}/invitations`,
            {
              email: "  New.Owner@Example.invalid  ",
              expiresInDays: 90,
            },
            clock,
          );
          expect(response.status).toBe(200);
          expect(yield* Effect.promise(() => response.json())).toEqual({
            path: "/join#operator-invite-token",
            expiresAt: "2026-10-17T10:00:00.000Z",
          });
          expect(minted).toEqual([
            {
              organizationId: globex.id,
              role: "owner",
              email: "new.owner@example.invalid",
              createdByUserId: "alice",
              expiresAt: new Date("2026-10-17T10:00:00.000Z"),
            },
          ]);
          expect(audited).toEqual([
            {
              organizationId: globex.id,
              actorUserId: "alice",
              action: "invitation.created",
              subjectType: "invitation",
              subjectId: "operator-invitation",
              data: { role: "owner", emailBound: true, byOperator: true },
            },
          ]);
        }),
    );

    it.effect.each([
      { id: "missing-org", email: "valid@example.invalid", status: 404 },
      { id: "org-globex", email: "invalid address", status: 422 },
    ])("does not mint an owner invitation for $id/$email", ({ id, email, status }) =>
      Effect.gen(function* () {
        const response = yield* call("alice", "POST", `/operator/organizations/${id}/invitations`, {
          email,
        });
        expect(response.status).toBe(status);
        expect({ minted, writes, audited }).toEqual({ minted: [], writes: [], audited: [] });
      }),
    );

    it.effect("does not promote a member of a different organization", () =>
      Effect.gen(function* () {
        const response = yield* call(
          "alice",
          "POST",
          `/operator/organizations/${globex.id}/owners`,
          {
            email: "sam@example.invalid",
          },
        );
        expect(response.status).toBe(422);
        expect({ roleChanges, writes, audited }).toEqual({
          roleChanges: [],
          writes: [],
          audited: [],
        });
      }),
    );

    it.effect(
      "hands over a reset link for an account in an organization, and none for anyone else",
      () =>
        Effect.gen(function* () {
          const unknown = yield* call("alice", "POST", "/operator/password-resets", {
            email: "nobody@example.invalid",
          });
          expect(unknown.status).toBe(422);
          // An account that exists but belongs to no organization (removed, or never joined).
          const outside = yield* call("alice", "POST", "/operator/password-resets", {
            email: "alice@example.invalid",
          });
          expect(outside.status).toBe(422);
          expect(writes).toEqual([]);
          const issued = yield* call("alice", "POST", "/operator/password-resets", {
            email: "sam@example.invalid",
          });
          expect(issued.status).toBe(200);
          yield* Effect.promise(() =>
            expect(issued.json()).resolves.toMatchObject({ path: "/reset#token-for-sam" }),
          );
          expect(writes).toEqual(["reset:sam"]);
          expect(audited.map((event) => [event.organizationId, event.action])).toEqual([
            [ACME, "recovery.password_reset_issued"],
          ]);
        }),
    );
  });

  describe("an operator's access key (docs/adr/0023, decision 10)", () => {
    const OPERATOR_ROUTES = [
      ["GET", "/operator/exposure", undefined],
      ["GET", "/operator/gate", undefined],
      ["GET", "/operator/organizations", undefined],
      ["POST", "/operator/organizations", { name: "Initech" }],
      ["PUT", `/operator/organizations/${ACME}/name`, { name: "Acme Two" }],
      ["POST", `/operator/organizations/${ACME}/invitations`, {}],
      ["POST", `/operator/organizations/${ACME}/owners`, { email: "sam@example.invalid" }],
      [
        "POST",
        `/operator/organizations/${ACME}/members`,
        { email: "sam@example.invalid", role: "owner" },
      ],
      ["POST", "/operator/password-resets", { email: "sam@example.invalid" }],
    ] as const;

    it.effect("is refused on every operator route, and nothing moves", () =>
      Effect.gen(function* () {
        const answers = [];
        for (const [method, path, body] of OPERATOR_ROUTES) {
          const response = yield* call("alice:key", method, path, body);
          answers.push([response.status, yield* Effect.promise(() => response.json())]);
        }
        expect({ answers, writes, roleChanges, minted, audited }).toEqual({
          answers: OPERATOR_ROUTES.map(() => [
            403,
            {
              _tag: "AccessKeyRefused",
              message:
                "An access key cannot perform operator actions. Sign in to Mend, or use a CLI signed in with mend login.",
            },
          ]),
          writes: [],
          roleChanges: [],
          minted: [],
          audited: [],
        });
      }),
    );

    it.effect("leaves the same operator signed in free to act", () =>
      Effect.gen(function* () {
        const read = yield* call("alice", "GET", "/operator/exposure");
        const renamed = yield* call("alice", "PUT", `/operator/organizations/${ACME}/name`, {
          name: "Acme Two",
        });
        expect([read.status, renamed.status]).toEqual([200, 200]);
        expect(audited.map((event) => event.action)).toEqual(["organization.renamed"]);
      }),
    );
  });

  describe("the multi mode gate (docs/adr/0003)", () => {
    it.effect("lists each item with its case and data beside what the command line prints", () =>
      Effect.gen(function* () {
        const response = yield* call("alice", "GET", "/operator/gate");
        expect(response.status).toBe(200);
        expect(yield* Effect.promise(() => response.json())).toEqual([
          {
            id: "raw-service-ports",
            reason: "exposed",
            addresses: ["0.0.0.0"],
            ok: false,
            detail: "raw service listeners on 0.0.0.0",
            fix: "unset MEND_SERVICE_HOSTS",
          },
          {
            id: "operator-present",
            reason: "operators",
            count: 2,
            ok: true,
            detail: "2 operator account(s)",
            fix: null,
          },
        ]);
      }),
    );
  });

  describe("the exposure report (docs/adr/0004)", () => {
    it.effect("is the operator's alone", () =>
      Effect.gen(function* () {
        expect((yield* call("sam", "GET", "/operator/exposure")).status).toBe(404);
      }),
    );

    it.effect(
      "states what was declared and how each item was established, with its case and data",
      () =>
        Effect.gen(function* () {
          const response = yield* call("alice", "GET", "/operator/exposure");
          expect(response.status).toBe(200);
          expect(yield* Effect.promise(() => response.json())).toEqual({
            declared: "private",
            items: [
              {
                id: "https-origin",
                reason: "plain-origins",
                origins: ["http://10.0.0.216:3105"],
                established: "open",
                detail: "plain http origin(s): http://10.0.0.216:3105",
                fix: "set APP_URL and every MEND_ALLOWED_ORIGINS entry to https",
                blocksStart: true,
              },
              {
                id: "reassessment",
                reason: "none",
                version: "dev",
                established: "open",
                detail: "no independent reassessment of dev is recorded",
                fix: "after an independent security reassessment of this exact release, set MEND_EXPOSURE_REASSESSED=dev",
                blocksStart: false,
              },
            ],
          });
        }),
    );
  });
});
