import { PgClient } from "@effect/sql-pg";
import {
  FolderId,
  OrganizationId,
  ProjectId,
  SessionId,
  defaultWorkspaceImage,
} from "@mend/domain";
import { emptyFeatureMap } from "@mend/domain/workbench";
import { Effect, Layer, Option, Queue, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MendDB } from "../src/client.ts";
import { MEND_EVENTS_CHANNEL, MendPointer } from "../src/events.ts";
import { migrations } from "../src/migrations.ts";
import { SessionReposLayer } from "../src/repos/agent-sessions/index.ts";
import { SessionListsRepo } from "../src/repos/agent-sessions/session-lists.ts";
import { AuditEventsRepo, type AuditLookup } from "../src/repos/audit-events.ts";
import { FoldersRepo } from "../src/repos/folders.ts";
import { HotWorkspacesRepo } from "../src/repos/hot-workspaces.ts";
import { InstanceRolesRepo } from "../src/repos/instance-roles.ts";
import { OrganizationReposLayer } from "../src/repos/organizations/index.ts";
import { OrganizationInvitationsRepo } from "../src/repos/organizations/organization-invitations.ts";
import { OrganizationMembersRepo } from "../src/repos/organizations/organization-members.ts";
import { OrganizationsRepo } from "../src/repos/organizations/organizations.ts";
import { ProjectReposLayer } from "../src/repos/projects/index.ts";
import { ProjectSettingsRepo } from "../src/repos/projects/project-settings.ts";
import { ProjectsRepo } from "../src/repos/projects/projects.ts";
import { PushDevicesRepo } from "../src/repos/push-devices.ts";
import { SshKeyRevocationsRepo } from "../src/repos/ssh-key-revocations.ts";
import { postgresTestConfig } from "./postgres.ts";

/** Runs in a throwaway PostgreSQL database. See postgresTestConfig for local opt-out. */
const postgres = postgresTestConfig();
const ADMIN_URL = postgres.adminUrl;
const SCRATCH_DB = `mend_organizations_test_${process.pid}_${Date.now()}`;

const scratchUrl = (() => {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${SCRATCH_DB}`;
  return url.toString();
})();
const adminLayer = PgClient.layer({ url: Redacted.make(ADMIN_URL) });
const scratchLayer = PgClient.layer({ url: Redacted.make(scratchUrl) });

const withAdmin = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(adminLayer), Effect.scoped));

const scratchDatabaseLayer = MendDB.layer.pipe(Layer.provideMerge(scratchLayer));
const reposLayer = Layer.mergeAll(
  OrganizationReposLayer,
  InstanceRolesRepo.layer,
  ProjectReposLayer,
  PushDevicesRepo.layer,
  FoldersRepo.layer,
  SessionReposLayer,
  HotWorkspacesRepo.layer,
  AuditEventsRepo.layer,
  SshKeyRevocationsRepo.layer,
).pipe(Layer.provideMerge(scratchDatabaseLayer));

type Services =
  | OrganizationsRepo
  | OrganizationMembersRepo
  | OrganizationInvitationsRepo
  | InstanceRolesRepo
  | ProjectsRepo
  | ProjectSettingsRepo
  | PushDevicesRepo
  | FoldersRepo
  | SessionListsRepo
  | HotWorkspacesRepo
  | AuditEventsRepo
  | SshKeyRevocationsRepo
  | SqlClient.SqlClient
  | PgClient.PgClient;

const run = <A, E>(effect: Effect.Effect<A, E, Services>) =>
  Effect.runPromise(effect.pipe(Effect.provide(reposLayer), Effect.scoped));

const ORDERED = Object.entries(migrations).toSorted(([a], [b]) => a.localeCompare(b));
const inAWeek = () => new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

describe.skipIf(postgres.skip)("organizations", () => {
  let acme = OrganizationId.make("");

  beforeAll(async () => {
    await withAdmin(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`CREATE DATABASE ${SCRATCH_DB}`);
      }),
    );
    acme = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* Effect.forEach(ORDERED, ([, migration]) => migration, { discard: true });
        yield* sql`
          INSERT INTO "user" ("id", "name", "email", "createdAt") VALUES
            ('alice', 'Alice', 'alice@example.com', '2026-01-01T00:00:00Z'),
            ('carol', 'Carol', 'carol@example.com', '2026-01-02T00:00:00Z'),
            ('bob', 'Bob', 'bob@example.com', '2026-01-03T00:00:00Z'),
            ('dave', 'Dave', 'dave@example.com', '2026-01-04T00:00:00Z'),
            ('erin', 'Erin', 'erin@example.com', '2026-01-05T00:00:00Z')`;
        const organizations = yield* OrganizationsRepo;
        return (yield* organizations.sole()).id;
      }),
    );
  });

  afterAll(async () => {
    await withAdmin(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`DROP DATABASE IF EXISTS ${SCRATCH_DB} WITH (FORCE)`);
      }),
    );
  });

  it("bootstraps the first account once, even when two registrations race", async () => {
    const result = await run(
      Effect.gen(function* () {
        const organizations = yield* OrganizationsRepo;
        const organizationMembers = yield* OrganizationMembersRepo;
        const roles = yield* InstanceRolesRepo;
        const outcomes = yield* Effect.all(
          [
            organizations.bootstrapFirstAccount("alice"),
            organizations.bootstrapFirstAccount("dave"),
          ],
          { concurrency: 2 },
        );
        const again = yield* organizations.bootstrapFirstAccount("alice");
        const operators = yield* roles.operators();
        const winner = operators[0] ?? "";
        const membership = yield* organizationMembers.membershipIn(acme, winner);
        return { outcomes, again, operators, role: membership?.role };
      }),
    );
    expect(result.outcomes.filter(Boolean)).toHaveLength(1);
    expect(result.again).toBe(false);
    expect(result.operators).toHaveLength(1);
    expect(result.role).toBe("owner");
  });

  it("an owner can hand over ownership but never leave the organization without one", async () => {
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const organizations = yield* OrganizationMembersRepo;
        // Reset to a known roster whatever the bootstrap race picked.
        yield* sql`DELETE FROM instance_roles`;
        yield* sql`DELETE FROM organization_members`;
        yield* organizations.addMember(acme, "alice", "owner", null);
        yield* organizations.addMember(acme, "carol", "member", "alice");
        const demoteLast = yield* organizations.setRole(acme, "alice", "member").pipe(Effect.flip);
        const removeLast = yield* organizations
          .removeMember(acme, "alice", { actorUserId: "carol", revocationLeaseMs: 0 })
          .pipe(Effect.flip);
        // Refused: no key of the owner who stays is owed.
        const owedAfterRefusal = yield* sql`SELECT user_id FROM ssh_key_revocations`;
        yield* organizations.setRole(acme, "carol", "owner");
        const concurrent = yield* Effect.all(
          [
            organizations.setRole(acme, "alice", "member").pipe(Effect.result),
            organizations.setRole(acme, "carol", "member").pipe(Effect.result),
          ],
          { concurrency: 2 },
        );
        const owners = (yield* organizations.members(acme)).filter(
          (member) => member.role === "owner",
        );
        const notMember = yield* organizations.setRole(acme, "bob", "owner").pipe(Effect.flip);
        return {
          demoteLast: demoteLast._tag,
          removeLast: removeLast._tag,
          owedAfterRefusal: owedAfterRefusal.length,
          demotions: concurrent.filter((outcome) => outcome._tag === "Success").length,
          owners: owners.length,
          notMember: notMember._tag,
        };
      }),
    );
    expect(result.demoteLast).toBe("LastOwnerError");
    expect(result.removeLast).toBe("LastOwnerError");
    expect(result.owedAfterRefusal).toBe(0);
    expect(result.demotions).toBe(1);
    expect(result.owners).toBe(1);
    expect(result.notMember).toBe("MemberNotFoundError");
  });

  it("an account belongs to several organizations, with its own role in each", async () => {
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const organizations = yield* OrganizationsRepo;
        const organizationMembers = yield* OrganizationMembersRepo;
        const globex = yield* organizations.create("Globex", null);
        yield* organizationMembers.addMember(globex.id, "bob", "owner", null);
        yield* organizationMembers.addMember(acme, "bob", "member", null);
        const twice = yield* organizationMembers
          .addMember(acme, "bob", "owner", null)
          .pipe(Effect.flip);
        const duplicateName = yield* organizations.create("  globex ", null).pipe(Effect.flip);
        const both = yield* organizationMembers.memberships("bob");
        const inAcme = yield* organizationMembers.roleOf(acme, "bob");
        const inGlobex = yield* organizationMembers.roleOf(globex.id, "bob");
        const removed = yield* organizationMembers.removeMember(acme, "bob", {
          actorUserId: "alice",
          revocationLeaseMs: 0,
        });
        const owed = yield* sql`SELECT user_id FROM ssh_key_revocations WHERE user_id = 'bob'`;
        const left = yield* organizationMembers.memberships("bob");
        return {
          twice: twice._tag,
          twiceOrganization:
            twice._tag === "AlreadyInOrganizationError" ? twice.organizationId : null,
          duplicateName: duplicateName._tag,
          both: both.map((membership) => [membership.organization.name, membership.role]),
          inAcme,
          inGlobex,
          removed: removed.revocationId,
          owed: owed.length,
          left: left.map((membership) => membership.organization.name),
        };
      }),
    );
    expect(result.twice).toBe("AlreadyInOrganizationError");
    expect(result.twiceOrganization).toBe(acme);
    expect(result.duplicateName).toBe("OrganizationNameTakenError");
    expect(result.both).toEqual([
      ["Globex", "owner"],
      ["Default", "member"],
    ]);
    expect(result.inAcme).toBe("member");
    expect(result.inGlobex).toBe("owner");
    expect(result.removed).toBeNull();
    expect(result.owed).toBe(0);
    expect(result.left).toEqual(["Globex"]);
  });

  it("each sign-in keeps its own organization: a switch moves only that sign-in, a new one starts where the account switched last", async () => {
    const result = await run(
      Effect.gen(function* () {
        const organizations = yield* OrganizationMembersRepo;
        const globex = (yield* organizations.memberships("bob"))[0]?.organization.id ?? acme;
        yield* organizations.addMember(acme, "bob", "member", null);
        const web = { userId: "bob", credential: "session:bob-web" } as const;
        const cli = { userId: "bob", credential: "device:bob-cli" } as const;
        const devToken = { userId: "bob", credential: null } as const;
        const webFirst = yield* organizations.activeMembership(web);
        const cliFirst = yield* organizations.activeMembership(cli);
        const switched = yield* organizations.switchActive(web, acme);
        const again = yield* organizations.switchActive(web, acme);
        const webAfter = yield* organizations.activeMembership(web);
        const cliAfter = yield* organizations.activeMembership(cli);
        const fresh = yield* organizations.activeMembership({
          userId: "bob",
          credential: "session:bob-later",
        });
        const unpinned = yield* organizations.activeMembership(devToken);
        const outsider = yield* organizations
          .switchActive(web, OrganizationId.make("org-nope"))
          .pipe(Effect.flip);
        const webAfterRefusal = yield* organizations.activeMembership(web);
        yield* organizations.removeMember(acme, "bob", {
          actorUserId: "alice",
          revocationLeaseMs: 0,
        });
        const webAfterRemoval = yield* organizations.activeMembership(web);
        const nobody = yield* organizations.activeMembership({
          userId: "dave",
          credential: "session:dave",
        });
        const name = (membership: { readonly organization: { readonly id: string } } | null) =>
          membership === null ? null : membership.organization.id === acme ? "acme" : "globex";
        return {
          globex: globex !== acme,
          webFirst: name(webFirst),
          cliFirst: name(cliFirst),
          switched: [name(switched), switched.role],
          again: name(again),
          webAfter: name(webAfter),
          cliAfter: name(cliAfter),
          fresh: name(fresh),
          unpinned: name(unpinned),
          outsider: outsider._tag,
          webAfterRefusal: name(webAfterRefusal),
          webAfterRemoval: name(webAfterRemoval),
          nobody,
        };
      }),
    );
    expect(result).toEqual({
      globex: true,
      webFirst: "globex",
      cliFirst: "globex",
      switched: ["acme", "member"],
      again: "acme",
      webAfter: "acme",
      cliAfter: "globex",
      fresh: "acme",
      unpinned: "acme",
      outsider: "MemberNotFoundError",
      webAfterRefusal: "acme",
      webAfterRemoval: "globex",
      nobody: null,
    });
  });

  it("a switch is announced once, for the sign-in that moved; staying put announces nothing", async () => {
    const result = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const organizations = yield* OrganizationMembersRepo;
          const pg = yield* PgClient.PgClient;
          yield* organizations.addMember(acme, "bob", "member", null);
          const signIn = { userId: "bob", credential: "session:bob-announce" } as const;
          const before = yield* organizations.activeMembership(signIn);
          const notices = yield* pg.listen(MEND_EVENTS_CHANNEL);
          const next = Queue.take(notices).pipe(
            Effect.map((notice) =>
              Schema.decodeUnknownSync(Schema.fromJsonString(MendPointer))(notice.payload),
            ),
            Effect.timeoutOption("1 second"),
          );
          yield* organizations.switchActive(signIn, acme);
          const first = yield* next;
          yield* organizations.switchActive(signIn, acme);
          const second = yield* next;
          yield* organizations.removeMember(acme, "bob", {
            actorUserId: "alice",
            revocationLeaseMs: 0,
          });
          return { startedElsewhere: before?.organization.id !== acme, first, second };
        }),
      ),
    );
    expect(result.startedElsewhere).toBe(true);
    expect(result.first).toEqual(
      Option.some({
        type: "sign-in-organization",
        userId: "bob",
        credential: "session:bob-announce",
      }),
    );
    expect(result.second).toEqual(Option.none());
  });

  it("an invitation is spent exactly once, even when two accounts race for it", async () => {
    const result = await run(
      Effect.gen(function* () {
        const organizations = yield* OrganizationInvitationsRepo;
        const minted = yield* organizations.createInvitation({
          organizationId: acme,
          role: "member",
          email: null,
          createdByUserId: "alice",
          expiresAt: inAWeek(),
        });
        const outcomes = yield* Effect.all(
          [
            organizations
              .acceptInvitation(minted.token, { id: "dave", email: "dave@example.com" })
              .pipe(Effect.result),
            organizations
              .acceptInvitation(minted.token, { id: "erin", email: "erin@example.com" })
              .pipe(Effect.result),
          ],
          { concurrency: 2 },
        );
        const resolved = yield* organizations.invitationByToken(minted.token);
        const unknown = yield* organizations.invitationByToken("not-a-token").pipe(Effect.flip);
        return {
          successes: outcomes.filter((outcome) => outcome._tag === "Success").length,
          state: resolved.state,
          unknown: unknown._tag,
        };
      }),
    );
    expect(result.successes).toBe(1);
    expect(result.state).toBe("accepted");
    expect(result.unknown).toBe("InvitationUnknownError");
  });

  it("an email-bound invitation refuses other accounts without naming the address", async () => {
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const organizations = yield* OrganizationInvitationsRepo;
        yield* sql`DELETE FROM organization_members WHERE user_id IN ('dave', 'erin')`;
        const minted = yield* organizations.createInvitation({
          organizationId: acme,
          role: "member",
          email: "  Erin@Example.com ",
          createdByUserId: "alice",
          expiresAt: inAWeek(),
        });
        const wrong = yield* organizations
          .acceptInvitation(minted.token, { id: "dave", email: "dave@example.com" })
          .pipe(Effect.flip);
        const right = yield* organizations.acceptInvitation(minted.token, {
          id: "erin",
          email: "ERIN@example.com",
        });
        return {
          stored: minted.invitation.email,
          wrong: wrong._tag,
          wrongKeys: Object.keys(wrong).filter((key) => key !== "_tag"),
          joined: right.member.role,
        };
      }),
    );
    expect(result.stored).toBe("erin@example.com");
    expect(result.wrong).toBe("InvitationNotForYouError");
    expect(result.wrongKeys).not.toContain("email");
    expect(result.joined).toBe("member");
  });

  it("revoked and expired invitations are refused; a member of another organization joins this one too", async () => {
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const organizationInvitations = yield* OrganizationInvitationsRepo;
        const organizationMembers = yield* OrganizationMembersRepo;
        const revoked = yield* organizationInvitations.createInvitation({
          organizationId: acme,
          role: "member",
          email: null,
          createdByUserId: "alice",
          expiresAt: inAWeek(),
        });
        yield* organizationInvitations.revokeInvitation(acme, revoked.invitation.id);
        const revokedAccept = yield* organizationInvitations
          .acceptInvitation(revoked.token, { id: "dave", email: "dave@example.com" })
          .pipe(Effect.flip);

        const expiring = yield* organizationInvitations.createInvitation({
          organizationId: acme,
          role: "member",
          email: null,
          createdByUserId: "alice",
          expiresAt: new Date(Date.now() + 60_000),
        });
        yield* sql`
          UPDATE organization_invitations
          SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day'
          WHERE id = ${expiring.invitation.id}`;
        const expiredAccept = yield* organizationInvitations
          .acceptInvitation(expiring.token, { id: "dave", email: "dave@example.com" })
          .pipe(Effect.flip);

        const open = yield* organizationInvitations.createInvitation({
          organizationId: acme,
          role: "member",
          email: null,
          createdByUserId: "alice",
          expiresAt: inAWeek(),
        });
        const fromAnotherOrganization = yield* organizationInvitations.acceptInvitation(
          open.token,
          {
            id: "bob",
            email: "bob@example.com",
          },
        );
        const spent = yield* organizationInvitations.invitationByToken(open.token);
        const bobIn = (yield* organizationMembers.memberships("bob")).map(
          (membership) => membership.role,
        );
        yield* organizationMembers.removeMember(acme, "bob", {
          actorUserId: "alice",
          revocationLeaseMs: 0,
        });
        const revokeOtherOrganization = yield* organizationInvitations
          .revokeInvitation(OrganizationId.make("org-nope"), open.invitation.id)
          .pipe(Effect.flip);
        return {
          revoked: revokedAccept._tag === "InvitationSpentError" ? revokedAccept.state : null,
          expired: expiredAccept._tag === "InvitationSpentError" ? expiredAccept.state : null,
          joined: fromAnotherOrganization.organization.id === acme,
          joinedRole: fromAnotherOrganization.member.role,
          spent: spent.state,
          bobIn,
          revokeOtherOrganization: revokeOtherOrganization._tag,
        };
      }),
    );
    expect(result.revoked).toBe("revoked");
    expect(result.expired).toBe("expired");
    expect(result.joined).toBe(true);
    expect(result.joinedRole).toBe("member");
    expect(result.spent).toBe("accepted");
    expect(result.bobIn).toEqual(["owner", "member"]);
    expect(result.revokeOtherOrganization).toBe("InvitationUnknownError");
  });

  it("an owner invitation promotes a member of the same organization", async () => {
    const role = await run(
      Effect.gen(function* () {
        const organizations = yield* OrganizationInvitationsRepo;
        const minted = yield* organizations.createInvitation({
          organizationId: acme,
          role: "owner",
          email: null,
          createdByUserId: "alice",
          expiresAt: inAWeek(),
        });
        const accepted = yield* organizations.acceptInvitation(minted.token, {
          id: "erin",
          email: "erin@example.com",
        });
        return accepted.member.role;
      }),
    );
    expect(role).toBe("owner");
  });

  it("project names are unique within an organization, not across the instance", async () => {
    const result = await run(
      Effect.gen(function* () {
        const organizations = yield* OrganizationMembersRepo;
        const projects = yield* ProjectsRepo;
        const [globex] = yield* organizations.memberships("bob");
        const base = {
          originUrl: null,
          defaultBranch: "main",
          adoptedSha: null,
          gitAuthMode: "mend-key" as const,
          workspaceImage: defaultWorkspaceImage,
        };
        const first = yield* projects.create({
          ...base,
          id: ProjectId.make("p-acme-api"),
          organizationId: acme,
          visibility: "private",
          createdByUserId: "alice",
          name: "api",
          storePath: "/store/p-acme-api/repo.git",
        });
        const elsewhere = yield* projects.create({
          ...base,
          id: ProjectId.make("p-globex-api"),
          organizationId: globex?.organization.id ?? acme,
          visibility: "shared",
          createdByUserId: "bob",
          name: "api",
          storePath: "/store/p-globex-api/repo.git",
        });
        const clash = yield* projects
          .create({
            ...base,
            id: ProjectId.make("p-acme-api-2"),
            organizationId: acme,
            visibility: "shared",
            createdByUserId: "carol",
            name: "api",
            storePath: "/store/p-acme-api-2/repo.git",
          })
          .pipe(Effect.flip);
        const shared = yield* projects.setVisibility(first.id, "shared");
        const acmeProjects = yield* projects.listForOrganization(acme);
        const byName = yield* projects.byName(acme, "api");
        return {
          clash: clash._tag,
          visibility: shared.visibility,
          acmeProjects: acmeProjects.map((project) => project.id),
          byName: byName?.id,
          elsewhere: elsewhere.organizationId !== first.organizationId,
        };
      }),
    );
    expect(result.clash).toBe("ProjectNameTakenError");
    expect(result.visibility).toBe("shared");
    expect(result.acmeProjects).toEqual(["p-acme-api"]);
    expect(result.byName).toBe("p-acme-api");
    expect(result.elsewhere).toBe(true);
  });

  it("only one editor can create a map at the same revision, and stale saves retain the winner", async () => {
    await run(
      Effect.gen(function* () {
        const projects = yield* ProjectsRepo;
        const settings = yield* ProjectSettingsRepo;
        const create = (name: string) =>
          projects.create({
            id: ProjectId.make(name),
            organizationId: acme,
            visibility: "private",
            createdByUserId: "alice",
            name,
            originUrl: null,
            storePath: "/store/" + name + "/repo.git",
            workspaceImage: defaultWorkspaceImage,
            defaultBranch: "main",
            adoptedSha: null,
            gitAuthMode: "mend-key",
          });
        const first = yield* create("map-one");
        const other = yield* create("map-two");
        const input = { revision: 0, map: { ...emptyFeatureMap, dismissed: ["Retired"] } };
        const writes = yield* Effect.all(
          [settings.saveFeatureMap(first.id, input), settings.saveFeatureMap(first.id, input)],
          { concurrency: 2 },
        );
        expect(writes).toContain(1);
        expect(writes).toContain(null);
        const current = yield* settings.featureMap(first.id);
        expect(current).toMatchObject({
          ...input,
          revision: 1,
          context: { environment: "0/0", configuration: expect.any(String) },
        });
        yield* settings.setInstallCommand(first.id, "pnpm install");
        const changed = yield* settings.featureMap(first.id);
        expect(changed.context?.configuration).not.toBe(current.context?.configuration);
        expect(changed.context?.environment).toBe(current.context?.environment);
        expect(yield* settings.saveFeatureMap(first.id, { ...current, map: emptyFeatureMap })).toBe(
          2,
        );
        expect(yield* settings.saveFeatureMap(first.id, current)).toBeNull();
        expect(yield* settings.featureMap(first.id)).toEqual({
          revision: 2,
          map: emptyFeatureMap,
          context: changed.context,
        });
        const key = crypto.randomUUID();
        const change = {
          id: crypto.randomUUID(),
          title: "Sync",
          goal: "Reconnect",
          worktree: null,
          features: [],
          updatedAt: 1,
          attempts: [],
          steps: [
            {
              id: crypto.randomUUID(),
              name: "Implement",
              sessions: [
                {
                  id: crypto.randomUUID(),
                  name: "Lead",
                  model: "",
                  harness: "codex" as const,
                  prompt: "",
                },
              ],
            },
          ],
          run: { id: crypto.randomUUID(), owner: "alice", step: 0, slot: 0 },
          files: [{ id: key, name: "example.log", type: "text/plain" as const, data: "YWJj" }],
        };
        expect(
          yield* settings.saveFeatureMap(first.id, {
            revision: 2,
            map: { ...emptyFeatureMap, changes: [change] },
          }),
        ).toBe(3);
        expect(yield* settings.runningFeatureMaps()).toContain(first.id);
        expect(
          (yield* settings.featureMap(first.id)).map.changes[0]?.files?.[0]?.data,
        ).toBeUndefined();
        expect(yield* settings.featureFile(first.id, key)).toBe("YWJj");
        expect(yield* settings.featureFile(other.id, key)).toBeNull();
        expect(yield* settings.featureMap(other.id)).toEqual({ revision: 0, map: emptyFeatureMap });
        const batched = yield* settings.featureMapsForProjects([first.id, other.id]);
        expect(batched).toHaveLength(1);
        expect(batched[0]?.projectId).toBe(first.id);
        expect(batched[0]?.map.changes[0]?.title).toBe("Sync");
        expect(yield* settings.featureMapsForProjects([])).toEqual([]);
      }),
    );
  });

  it("a project starts with the default shell profile on, and the switch turns it off", async () => {
    const result = await run(
      Effect.gen(function* () {
        const projects = yield* ProjectsRepo;
        const projectSettings = yield* ProjectSettingsRepo;
        const created = yield* projects.create({
          id: ProjectId.make("p-acme-shell"),
          organizationId: acme,
          visibility: "private",
          createdByUserId: "alice",
          name: "shell",
          originUrl: null,
          storePath: "/store/p-acme-shell/repo.git",
          workspaceImage: defaultWorkspaceImage,
          defaultBranch: "main",
          adoptedSha: null,
          gitAuthMode: "mend-key",
        });
        const turnedOff = yield* projectSettings.setDefaultShellProfile(created.id, false);
        const reread = yield* projects.byId(created.id);
        const missing = yield* projectSettings
          .setDefaultShellProfile(ProjectId.make("p-none"), true)
          .pipe(Effect.flip);
        return {
          created: created.defaultShellProfile,
          turnedOff: turnedOff.defaultShellProfile,
          reread: reread.defaultShellProfile,
          missing: missing._tag,
        };
      }),
    );
    expect(result).toEqual({
      created: true,
      turnedOff: false,
      reread: false,
      missing: "ProjectNotFoundError",
    });
  });

  it("a project read never returns a login or token in its origin, whatever the row holds", async () => {
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const projects = yield* ProjectsRepo;
        const created = yield* projects.create({
          id: ProjectId.make("p-acme-token"),
          organizationId: acme,
          visibility: "shared",
          createdByUserId: "alice",
          name: "token",
          originUrl: "https://oauth2:TOKEN-SECRET@gitlab.com/acme/token.git",
          storePath: "/store/p-acme-token/repo.git",
          workspaceImage: defaultWorkspaceImage,
          defaultBranch: "main",
          adoptedSha: null,
          gitAuthMode: "mend-key",
        });
        const [stored] = yield* sql<{ readonly url: string }>`
          SELECT origin_url AS url FROM projects WHERE id = 'p-acme-token'`;
        // What a server before 0.36 wrote, read back by this one.
        yield* sql`
          UPDATE projects SET origin_url = 'https://ghp_TOKEN-SECRET@github.com/acme/token.git'
          WHERE id = 'p-acme-token'`;
        const reread = yield* projects.byId(created.id);
        const listed = yield* projects.listForOrganization(acme);
        return {
          created: created.originUrl,
          stored: stored?.url,
          reread: reread.originUrl,
          listed: listed.find((project) => project.id === created.id)?.originUrl,
        };
      }),
    );
    expect(result).toEqual({
      created: "https://gitlab.com/acme/token.git",
      stored: "https://gitlab.com/acme/token.git",
      reread: "https://github.com/acme/token.git",
      listed: "https://github.com/acme/token.git",
    });
  });

  it("the last operator cannot be revoked", async () => {
    const result = await run(
      Effect.gen(function* () {
        const roles = yield* InstanceRolesRepo;
        yield* roles.grantOperator("alice", null);
        const last = yield* roles.revokeOperator("alice").pipe(Effect.flip);
        yield* roles.grantOperator("carol", "alice");
        yield* roles.revokeOperator("alice");
        return { last: last._tag, operators: yield* roles.operators() };
      }),
    );
    expect(result.last).toBe("LastOperatorError");
    expect(result.operators).toEqual(["carol"]);
  });

  it("push devices belong to the paired device that registered them: listing is per account, forgetting touches only that device", async () => {
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO device_tokens (id, user_id, name, platform, token_hash) VALUES
            ('phone-bob', 'bob', 'Bob', 'ios', 'hash-phone-bob'),
            ('phone-carol', 'carol', 'Carol', 'android', 'hash-phone-carol'),
            ('phone-alice', 'alice', 'Alice', 'android', 'hash-phone-alice')`;
        const devices = yield* PushDevicesRepo;
        const register = (userId: string, deviceTokenId: string, token: string) =>
          devices.register({ userId, deviceTokenId, token, platform: "ios" });
        yield* register("bob", "phone-bob", "tok-bob");
        yield* register("carol", "phone-carol", "tok-carol");
        const foreignDevice = yield* register("carol", "phone-bob", "tok-bob").pipe(Effect.flip);
        // The phone signs in as someone else: it moves to whoever registered it last.
        yield* register("alice", "phone-alice", "tok-carol");
        yield* devices.forget("phone-carol");
        return {
          foreignDevice: foreignDevice._tag,
          bob: (yield* devices.listForUsers(["bob"])).map((device) => device.token),
          alice: (yield* devices.listForUsers(["alice"])).map((device) => device.token),
          carol: (yield* devices.listForUsers(["carol"])).map((device) => device.token),
          nobody: yield* devices.listForUsers([]),
        };
      }),
    );
    expect(result).toEqual({
      foreignDevice: "PushCredentialEndedError",
      bob: ["tok-bob"],
      alice: ["tok-carol"],
      carol: [],
      nobody: [],
    });
  });

  it("folders: unique per organization, selected per project, kept while in use", async () => {
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const folders = yield* FoldersRepo;
        const docs = yield* folders.create({
          id: FolderId.make("folder-docs"),
          organizationId: acme,
          name: "docs",
          path: "/store/_organizations/acme/folders/folder-docs",
          createdByUserId: "alice",
        });
        const clash = yield* folders
          .create({
            id: FolderId.make("folder-docs-2"),
            organizationId: acme,
            name: "docs",
            path: "/store/_organizations/acme/folders/folder-docs-2",
            createdByUserId: "alice",
          })
          .pipe(Effect.flip);
        const notes = yield* folders.create({
          id: FolderId.make("folder-notes"),
          organizationId: acme,
          name: "notes",
          path: "/store/_organizations/acme/folders/folder-notes",
          createdByUserId: "alice",
        });
        const renamed = yield* folders.rename(notes.id, "runbooks");
        const renameClash = yield* folders.rename(notes.id, "docs").pipe(Effect.flip);
        const renameMissing = yield* folders
          .rename(FolderId.make("folder-missing"), "anything")
          .pipe(Effect.flip);
        yield* folders.remove(notes.id);
        yield* folders.setForProject(ProjectId.make("p-acme-api"), [
          { folderId: docs.id, name: "docs", readOnly: true },
        ]);
        const selected = yield* folders.listForProject(ProjectId.make("p-acme-api"));
        const inUse = yield* folders.remove(docs.id).pipe(Effect.flip);
        yield* folders.setForProject(ProjectId.make("p-acme-api"), []);
        yield* folders.remove(docs.id);
        const gone = yield* folders.byId(docs.id).pipe(Effect.flip);
        const listed = yield* folders.listForOrganization(acme);
        const [row] = yield* sql<{ readonly count: number }>`
          SELECT count(*)::int AS count FROM project_folders`;
        return {
          renamed: [renamed.id, renamed.name, renamed.path],
          renameClash: renameClash._tag,
          renameMissing: renameMissing._tag,
          clash: clash._tag,
          selected: selected.map((entry) => [entry.folder.name, entry.selection.readOnly]),
          inUse: inUse._tag === "FolderInUseError" ? inUse.projects : null,
          gone: gone._tag,
          listed: listed.length,
          selections: row?.count,
        };
      }),
    );
    expect(result).toEqual({
      renamed: ["folder-notes", "runbooks", "/store/_organizations/acme/folders/folder-notes"],
      renameClash: "FolderNameTakenError",
      renameMissing: "FolderNotFoundError",
      clash: "FolderNameTakenError",
      selected: [["docs", true]],
      inUse: 1,
      gone: "FolderNotFoundError",
      listed: 0,
      selections: 0,
    });
  });

  it("hot pools: claims match the owner, and recent owners exclude Mend's own sessions", async () => {
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sessions = yield* SessionListsRepo;
        const hot = yield* HotWorkspacesRepo;
        const project = ProjectId.make("p-acme-api");
        yield* sql`
          INSERT INTO worktrees (id, project_id, name, directory, branch, base_sha)
          VALUES ('wt-hot', ${project}, 'wt-hot', 'wt-hot', 'mend/wt/hot', ${"a".repeat(40)})`;
        yield* sql`
          INSERT INTO agent_sessions
            (id, project_id, worktree_id, harness, worktree, branch, base_sha, status, owner_user_id, label, created_at)
          VALUES
            ('s-old', ${project}, 'wt-hot', 'claude', 'w1', 'b1', 'abc', 'completed', 'bob', NULL, now() - interval '30 days'),
            ('s-carol', ${project}, 'wt-hot', 'claude', 'w2', 'b2', 'abc', 'completed', 'carol', NULL, now() - interval '2 days'),
            ('s-alice', ${project}, 'wt-hot', 'codex', 'w3', 'b3', 'abc', 'completed', 'alice', NULL, now() - interval '1 day'),
            ('s-alice-2', ${project}, 'wt-hot', 'codex', 'w4', 'b4', 'abc', 'completed', 'alice', NULL, now() - interval '3 days'),
            ('s-install', ${project}, 'wt-hot', 'shell', 'w5', 'b5', 'abc', 'completed', 'dave', 'install · mend', now())`;
        const owners = yield* sessions.recentOwnersForProject(
          project,
          new Date(Date.now() - 7 * 24 * 60 * 60 * 1000),
          "install · mend",
        );
        for (const owner of ["alice", "carol"]) {
          yield* hot.create({
            id: SessionId.make(`hot-${owner}`),
            projectId: project,
            worktreeId: null,
            ownerUserId: owner,
            fingerprint: "fp",
            harnessLayout: owner === "carol" ? "person" : "shared",
            worktree: null,
            branch: null,
            baseSha: null,
          });
          yield* sql`UPDATE hot_workspaces SET status = 'ready' WHERE id = ${`hot-${owner}`}`;
        }
        const bobClaim = yield* hot.claim(project, "fp", "bob");
        const carolClaim = yield* hot.claim(project, "fp", "carol");
        const carolAgain = yield* hot.claim(project, "fp", "carol");
        return {
          owners,
          bob: bobClaim?.id ?? null,
          carol: carolClaim?.id ?? null,
          carolLayout: carolClaim?.harnessLayout ?? null,
          carolAgain: carolAgain?.id ?? null,
        };
      }),
    );
    expect(result).toEqual({
      owners: ["alice", "carol"],
      bob: null,
      carol: "hot-carol",
      // The layout the standby booted in rides its row (docs/adr/0016, per-person standbys).
      carolLayout: "person",
      carolAgain: null,
    });
  });

  it("the organization session budget counts starting sessions and no other organization's", async () => {
    const counts = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sessions = yield* SessionListsRepo;
        const before = yield* sessions.countUnsettledForOrganization(acme);
        yield* sql`
          INSERT INTO worktrees (id, project_id, name, directory, branch, base_sha)
          VALUES ('wt-globex', 'p-globex-api', 'wt-globex', 'wt-globex', 'mend/wt/g', ${"a".repeat(40)})`;
        yield* sql`
          INSERT INTO agent_sessions
            (id, project_id, worktree_id, harness, worktree, branch, base_sha, status, owner_user_id, settled_at)
          VALUES
            ('s-starting', 'p-acme-api', 'wt-hot', 'claude', 'c1', 'cb1', 'abc', 'starting', 'alice', NULL),
            ('s-running', 'p-acme-api', 'wt-hot', 'claude', 'c2', 'cb2', 'abc', 'running', 'bob', NULL),
            ('s-settled', 'p-acme-api', 'wt-hot', 'claude', 'c3', 'cb3', 'abc', 'completed', 'bob', now()),
            ('s-elsewhere', 'p-globex-api', 'wt-globex', 'claude', 'c4', 'cb4', 'abc', 'running', 'erin', NULL)`;
        return { before, after: yield* sessions.countUnsettledForOrganization(acme) };
      }),
    );
    expect(counts.after - counts.before).toBe(2);
  });

  it("audit pages never skip events that share an instant", async () => {
    const pages = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const audit = yield* AuditEventsRepo;
        yield* sql`
          INSERT INTO audit_events (id, organization_id, actor_user_id, action, subject_type, subject_id, created_at)
          VALUES
            ('audit-a', ${acme}, 'alice', 'member.removed', 'member', 'x', '2026-09-17T10:00:00.123456Z'),
            ('audit-b', ${acme}, 'alice', 'member.removed', 'member', 'y', '2026-09-17T10:00:00.123456Z'),
            ('audit-c', ${acme}, 'alice', 'member.removed', 'member', 'z', '2026-09-17T10:00:00.123999Z')`;
        const first = yield* audit.listForOrganization(acme, { beforeId: null, limit: 2 });
        const second = yield* audit.listForOrganization(acme, {
          beforeId: first.at(-1)?.id ?? null,
          limit: 2,
        });
        return [first.map((event) => event.id), second.map((event) => event.id)];
      }),
    );
    expect(pages).toEqual([["audit-c", "audit-b"], ["audit-a"]]);
  });

  it("finds an event by its subject, its actor and one data field, and nothing else", async () => {
    const tip = "a".repeat(40);
    const found = await run(
      Effect.gen(function* () {
        const audit = yield* AuditEventsRepo;
        yield* audit.record({
          organizationId: acme,
          actorUserId: "alice",
          action: "change.bundle_downloaded",
          subjectType: "change",
          subjectId: "change-1",
          data: { tip, commits: 2 },
        });
        const lookup: AuditLookup = {
          organizationId: acme,
          actorUserId: "alice",
          action: "change.bundle_downloaded",
          subjectId: "change-1",
          field: "tip",
          value: tip,
        };
        return {
          served: yield* audit.recorded(lookup),
          otherTip: yield* audit.recorded({ ...lookup, value: "b".repeat(40) }),
          otherChange: yield* audit.recorded({ ...lookup, subjectId: "change-2" }),
          otherPerson: yield* audit.recorded({ ...lookup, actorUserId: "bob" }),
          otherField: yield* audit.recorded({ ...lookup, field: "base" }),
        };
      }),
    );
    expect(found).toEqual({
      served: true,
      otherTip: false,
      otherChange: false,
      otherPerson: false,
      otherField: false,
    });
  });

  it("a removal owes the member's SSH keys in its own transaction; the sweep claims, defers and settles it", async () => {
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const organizations = yield* OrganizationMembersRepo;
        const revocations = yield* SshKeyRevocationsRepo;
        yield* sql`DELETE FROM ssh_key_revocations`;
        yield* sql`DELETE FROM instance_roles`;
        yield* sql`DELETE FROM organization_members`;
        yield* organizations.addMember(acme, "alice", "owner", null);
        yield* organizations.addMember(acme, "erin", "member", "alice");
        // The remover holds the row for its own first attempt: not due for the sweep.
        const removed = yield* organizations.removeMember(acme, "erin", {
          actorUserId: "alice",
          revocationLeaseMs: 60_000,
        });
        const membership = yield* organizations.memberships("erin");
        const owed = yield* revocations.list();
        const leased = yield* revocations.claimDue(10, 60_000);
        yield* revocations.defer(removed.revocationId ?? "", {
          outstanding: 2,
          lastError: "platform down",
          retryInMs: 0,
        });
        // Two sweeps at once: exactly one of them takes the row.
        const [first, second] = yield* Effect.all(
          [revocations.claimDue(10, 60_000), revocations.claimDue(10, 60_000)],
          { concurrency: 2 },
        );
        const claimed = [...(first ?? []), ...(second ?? [])];
        const afterClaim = yield* revocations.claimDue(10, 60_000);
        const [taken] = claimed;
        // Erin is re-added and removed again: a new obligation, under a new id.
        yield* organizations.addMember(acme, "erin", "member", "alice");
        const again = yield* organizations.removeMember(acme, "erin", {
          actorUserId: "alice",
          revocationLeaseMs: 60_000,
        });
        // The older attempt can neither settle nor defer the newer obligation.
        yield* revocations.settle(taken?.id ?? "");
        yield* revocations.defer(taken?.id ?? "", {
          outstanding: 9,
          lastError: "stale",
          retryInMs: 0,
        });
        const newer = yield* revocations.list();
        yield* revocations.settle(again.revocationId ?? "");
        const settled = yield* revocations.list();
        return { removed, membership, owed, leased, claimed, afterClaim, newer, again, settled };
      }),
    );
    expect(result.membership).toEqual([]);
    expect(result.owed).toMatchObject([
      {
        id: result.removed.revocationId,
        userId: "erin",
        organizationId: acme,
        actorUserId: "alice",
        attempts: 0,
        outstanding: null,
      },
    ]);
    expect(result.leased).toEqual([]);
    expect(result.claimed).toMatchObject([
      { userId: "erin", attempts: 1, outstanding: 2, lastError: "platform down" },
    ]);
    expect(result.afterClaim).toEqual([]);
    expect(result.newer).toMatchObject([
      {
        id: result.again.revocationId,
        userId: "erin",
        attempts: 0,
        outstanding: null,
        lastError: null,
      },
    ]);
    expect(result.newer[0]?.id).not.toBe(result.claimed[0]?.id);
    expect(result.settled).toEqual([]);
  });
});
