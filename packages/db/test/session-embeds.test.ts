import { createHash, randomUUID } from "node:crypto";

import { PgClient } from "@effect/sql-pg";
import { OrganizationId, ProjectId, SessionEmbedId, SessionId, WorktreeId } from "@mend/domain";
import { Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MendDB } from "../src/client.ts";
import { migrations } from "../src/migrations.ts";
import { DevicesRepo } from "../src/repos/devices.ts";
import { MemberRevocationsRepo } from "../src/repos/member-revocations.ts";
import { ProjectsRepo } from "../src/repos/projects/projects.ts";
import {
  isEmbedGrantSecret,
  type NewEmbedLink,
  SessionEmbedsRepo,
} from "../src/repos/session-embeds.ts";
import { SlackLinksRepo } from "../src/repos/slack-links.ts";
import type { TicketCredential } from "../src/repos/upgrade-tickets.ts";
import { UsersRepo } from "../src/repos/users.ts";
import { postgresTestConfig } from "./postgres.ts";

const postgres = postgresTestConfig();
const database = `mend_session_embeds_${process.pid}_${Date.now()}`;
const url = new URL(postgres.adminUrl);
url.pathname = `/${database}`;
const adminLayer = PgClient.layer({ url: Redacted.make(postgres.adminUrl) });
const scratchLayer = PgClient.layer({ url: Redacted.make(url.toString()) });
const reposLayer = Layer.mergeAll(
  SessionEmbedsRepo.layer,
  ProjectsRepo.layer,
  MemberRevocationsRepo.layer.pipe(
    Layer.provide(Layer.mergeAll(UsersRepo.layer, DevicesRepo.layer, SlackLinksRepo.layer)),
  ),
).pipe(Layer.provideMerge(MendDB.layer.pipe(Layer.provideMerge(scratchLayer))));
const withAdmin = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(adminLayer), Effect.scoped));
const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    SessionEmbedsRepo | MemberRevocationsRepo | ProjectsRepo | SqlClient.SqlClient
  >,
) => Effect.runPromise(effect.pipe(Effect.provide(reposLayer), Effect.scoped));
let created = false;

const FRAME = "http://127.0.0.1:38886";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

const signIn = Effect.fn("signIn")(function* (userId: string) {
  const client = yield* SqlClient.SqlClient;
  const id = `sign-in-${randomUUID()}`;
  yield* client`INSERT INTO "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "userId")
    VALUES (${id}, '2100-01-01T00:00:00Z', ${`token-${id}`}, now(), now(), ${userId})`;
  const credential: TicketCredential = `session:${id}`;
  return { id, credential };
});

const pairDevice = Effect.fn("pairDevice")(function* (userId: string) {
  const client = yield* SqlClient.SqlClient;
  const id = `device-${randomUUID()}`;
  yield* client`INSERT INTO device_tokens (id, user_id, name, platform, token_hash)
    VALUES (${id}, ${userId}, 'laptop', 'cli', ${`hash-${id}`})`;
  const credential: TicketCredential = `device:${id}`;
  return { id, credential };
});

const accessKey = Effect.fn("accessKey")(function* (userId: string) {
  const client = yield* SqlClient.SqlClient;
  const id = `key-${randomUUID()}`;
  yield* client`INSERT INTO device_tokens (id, user_id, name, platform, token_hash, kind, organization_id)
    VALUES (${id}, ${userId}, 'ci', 'access-key', ${`hash-${id}`}, 'access_key', 'org-a')`;
  const credential: TicketCredential = `key:${id}`;
  return { id, credential };
});

const linkFor = (credential: TicketCredential, overrides: Partial<NewEmbedLink> = {}) =>
  Effect.flatMap(SessionEmbedsRepo, (embeds) =>
    embeds.mint({
      userId: "alice",
      credential,
      organizationId: OrganizationId.make("org-a"),
      projectId: ProjectId.make("p-1"),
      sessionId: SessionId.make("s-1"),
      worktreeId: WorktreeId.make("wt-1"),
      frameOrigin: FRAME,
      client: "bb",
      ...overrides,
    }),
  );

/** A trade under a ceiling no test reaches but the one that tests it. */
const redeem = (id: SessionEmbedId, link: Redacted.Redacted, ceiling = 50) =>
  Effect.flatMap(SessionEmbedsRepo, (embeds) => embeds.redeem({ id, link, ceiling })).pipe(
    Effect.flatMap((traded) =>
      traded === "ceiling"
        ? Effect.die("the account's ceiling refused the trade")
        : Effect.succeed(traded),
    ),
  );
const tradeUnder = (id: SessionEmbedId, link: Redacted.Redacted, ceiling: number) =>
  Effect.flatMap(SessionEmbedsRepo, (embeds) => embeds.redeem({ id, link, ceiling }));
const resolve = (grant: Redacted.Redacted) =>
  Effect.flatMap(SessionEmbedsRepo, (embeds) => embeds.resolve(grant));
const frameOf = (id: SessionEmbedId) =>
  Effect.flatMap(SessionEmbedsRepo, (embeds) => embeds.frameOrigin(id));

/** Moves the link's or the grant's deadline into the past. */
const age = (id: SessionEmbedId, columns: "link" | "grant") =>
  Effect.flatMap(SqlClient.SqlClient, (client) =>
    columns === "link"
      ? client`UPDATE session_embeds SET link_expires_at = now() - interval '1 second' WHERE id = ${id}`
      : client`UPDATE session_embeds SET grant_expires_at = now() - interval '1 second' WHERE id = ${id}`,
  );

describe.skipIf(postgres.skip)("session embeds in Postgres", () => {
  beforeAll(async () => {
    await withAdmin(
      Effect.gen(function* () {
        yield* (yield* SqlClient.SqlClient).unsafe(`CREATE DATABASE ${database}`);
      }),
    );
    created = true;
    await run(
      Effect.gen(function* () {
        const client = yield* SqlClient.SqlClient;
        yield* Effect.forEach(
          Object.entries(migrations).toSorted(([a], [b]) => a.localeCompare(b)),
          ([, migration]) => migration,
          { discard: true },
        );
        yield* client`INSERT INTO "user" ("id", "name", "email", "createdAt") VALUES
          ('alice', 'Alice', 'alice@example.com', now()),
          ('bob', 'Bob', 'bob@example.com', now()),
          ('carol', 'Carol', 'carol@example.com', now()),
          ('dave', 'Dave', 'dave@example.com', now())`;
        yield* client`INSERT INTO organizations (id, name) VALUES ('org-a', 'A'), ('org-b', 'B')`;
        yield* client`INSERT INTO organization_members (organization_id, user_id, role)
          VALUES ('org-a', 'alice', 'owner'), ('org-a', 'bob', 'member'),
            ('org-a', 'carol', 'member'), ('org-b', 'carol', 'owner'), ('org-a', 'dave', 'member')`;
        yield* client`INSERT INTO projects (id, name, store_path, default_branch, organization_id,
            visibility, created_by_user_id)
          VALUES ('p-1', 'p-1', '/store/p-1', 'main', 'org-a', 'shared', 'alice')`;
        yield* client`INSERT INTO worktrees (id, project_id, name, directory, branch, base_sha)
          VALUES ('wt-1', 'p-1', 'wt-1', 'wt-1', 'mend/wt-1', 'abc')`;
        yield* client`INSERT INTO agent_sessions (id, project_id, worktree_id, owner_user_id, harness,
            worktree, branch, base_sha, status)
          VALUES ('s-1', 'p-1', 'wt-1', 'alice', 'codex', 'wt-1', 'mend/wt-1', 'abc', 'running')`;
      }),
    );
  });

  afterAll(async () => {
    if (!created) return;
    await withAdmin(
      Effect.gen(function* () {
        yield* (yield* SqlClient.SqlClient).unsafe(
          `DROP DATABASE IF EXISTS ${database} WITH (FORCE)`,
        );
      }),
    );
  });

  it("stores only hashes, and a link redeems once into a grant scoped to its session", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const client = yield* SqlClient.SqlClient;
        const { credential } = yield* pairDevice("alice");
        const minted = yield* linkFor(credential);
        const first = yield* redeem(minted.id, minted.link);
        const second = yield* redeem(minted.id, minted.link);
        const rows = yield* client<{
          readonly link_hash: string;
          readonly grant_hash: string | null;
        }>`SELECT link_hash, grant_hash FROM session_embeds WHERE id = ${minted.id}`;
        const resolved = first === null ? null : yield* resolve(first.grant);
        return { minted, first, second, rows, resolved };
      }),
    );
    expect(seen.first).not.toBeNull();
    expect(seen.second).toBeNull();
    const link = Redacted.value(seen.minted.link);
    const grant = Redacted.value(seen.first?.grant ?? Redacted.make(""));
    expect(isEmbedGrantSecret(grant)).toBe(true);
    expect(seen.rows).toEqual([{ link_hash: sha(link), grant_hash: sha(grant) }]);
    expect(seen.resolved?.user).toEqual({ id: "alice", email: "alice@example.com", name: "Alice" });
    expect(seen.resolved?.scope).toMatchObject({
      embedId: seen.minted.id,
      userId: "alice",
      sessionId: "s-1",
      worktreeId: "wt-1",
      projectId: "p-1",
      organizationId: "org-a",
      frameOrigin: FRAME,
    });
  });

  it("lets exactly one of many racing redemptions win", async () => {
    const results = await run(
      Effect.gen(function* () {
        const { credential } = yield* pairDevice("alice");
        const minted = yield* linkFor(credential);
        return yield* Effect.all(
          Array.from({ length: 8 }, () => redeem(minted.id, minted.link)),
          { concurrency: "unbounded" },
        );
      }),
    );
    expect(results.filter((result) => result !== null)).toHaveLength(1);
  });

  it("spends nothing on a wrong secret or the wrong id", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { credential } = yield* pairDevice("alice");
        const minted = yield* linkFor(credential);
        const other = yield* linkFor(credential);
        const guessed = yield* redeem(minted.id, Redacted.make(`mel_${"A".repeat(43)}`));
        const crossed = yield* redeem(other.id, minted.link);
        const real = yield* redeem(minted.id, minted.link);
        return { guessed, crossed, real };
      }),
    );
    expect(seen.guessed).toBeNull();
    expect(seen.crossed).toBeNull();
    expect(seen.real).not.toBeNull();
  });

  it("refuses an expired link, and names a frame origin only while the row is live", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { credential } = yield* pairDevice("alice");
        const stale = yield* linkFor(credential);
        const liveBefore = yield* frameOf(stale.id);
        yield* age(stale.id, "link");
        const staleFrame = yield* frameOf(stale.id);
        const staleRedeem = yield* redeem(stale.id, stale.link);

        const used = yield* linkFor(credential);
        const redeemed = yield* redeem(used.id, used.link);
        // The link's own minute passing does not end a grant it was already traded for.
        yield* age(used.id, "link");
        const redeemedFrame = yield* frameOf(used.id);
        const stillResolves = redeemed === null ? null : yield* resolve(redeemed.grant);
        yield* age(used.id, "grant");
        const endedFrame = yield* frameOf(used.id);
        const endedResolve = redeemed === null ? null : yield* resolve(redeemed.grant);
        const unknown = yield* frameOf(SessionEmbedId.make(randomUUID()));
        return {
          liveBefore,
          staleFrame,
          staleRedeem,
          redeemedFrame,
          stillResolves,
          endedFrame,
          endedResolve,
          unknown,
        };
      }),
    );
    expect(seen.liveBefore).toBe(FRAME);
    expect(seen.staleFrame).toBeNull();
    expect(seen.staleRedeem).toBeNull();
    expect(seen.redeemedFrame).toBe(FRAME);
    expect(seen.stillResolves).not.toBeNull();
    expect(seen.endedFrame).toBeNull();
    expect(seen.endedResolve).toBeNull();
    expect(seen.unknown).toBeNull();
  });

  it("ends a grant with the sign-in, device or key that minted it, and with the account", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const client = yield* SqlClient.SqlClient;
        const grantOf = (credential: TicketCredential, userId = "alice") =>
          Effect.gen(function* () {
            const minted = yield* linkFor(credential, { userId });
            const redeemed = yield* redeem(minted.id, minted.link);
            if (redeemed === null) return yield* Effect.die("not redeemed");
            return redeemed;
          });

        const session = yield* signIn("alice");
        const bySignIn = yield* grantOf(session.credential);
        yield* client`DELETE FROM "session" WHERE id = ${session.id}`;

        const device = yield* pairDevice("alice");
        const byDevice = yield* grantOf(device.credential);
        yield* client`UPDATE device_tokens SET revoked_at = now() WHERE id = ${device.id}`;

        const key = yield* accessKey("alice");
        const byKey = yield* grantOf(key.credential);
        const keyStood = yield* resolve(byKey.grant);
        if (keyStood === null) return yield* Effect.die("the key's grant did not stand");
        const keyEmbed = keyStood.scope.embedId;
        yield* client`UPDATE device_tokens SET revoked_at = now() WHERE id = ${key.id}`;

        const bobDevice = yield* pairDevice("bob");
        const byBob = yield* grantOf(bobDevice.credential, "bob");
        yield* client`UPDATE "user" SET "deactivatedAt" = now() WHERE id = 'bob'`;

        // A credential that does not belong to the row's account never stands for it.
        const borrowed = yield* linkFor((yield* pairDevice("bob")).credential, { userId: "alice" });
        const borrowedRedeem = yield* redeem(borrowed.id, borrowed.link);

        const standing = yield* Effect.flatMap(SessionEmbedsRepo, (embeds) =>
          embeds.standing([bySignIn.scope.embedId, byDevice.scope.embedId, keyEmbed]),
        );
        return {
          signIn: yield* resolve(bySignIn.grant),
          device: yield* resolve(byDevice.grant),
          keyStood,
          key: yield* resolve(byKey.grant),
          deactivated: yield* resolve(byBob.grant),
          borrowedRedeem,
          standing,
        };
      }),
    );
    expect(seen.keyStood).not.toBeNull();
    expect(seen.signIn).toBeNull();
    expect(seen.device).toBeNull();
    expect(seen.key).toBeNull();
    expect(seen.deactivated).toBeNull();
    expect(seen.borrowedRedeem).toBeNull();
    expect(seen.standing).toEqual([false, false, false]);
  });

  it("refuses a link whose credential ended before it was redeemed, and counts live grants", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const client = yield* SqlClient.SqlClient;
        yield* client`INSERT INTO "user" ("id", "name", "email", "createdAt")
          VALUES ('erin', 'Erin', 'erin@example.com', now())`;
        yield* client`INSERT INTO organization_members (organization_id, user_id, role)
          VALUES ('org-a', 'erin', 'member')`;
        const device = yield* pairDevice("erin");
        const revokedFirst = yield* linkFor(device.credential, { userId: "erin" });
        const live = yield* linkFor(device.credential, { userId: "erin" });
        const unredeemed = yield* linkFor(device.credential, { userId: "erin" });
        yield* redeem(live.id, live.link);
        const counted = yield* Effect.flatMap(SessionEmbedsRepo, (embeds) =>
          embeds.liveGrants("erin"),
        );
        yield* client`UPDATE device_tokens SET revoked_at = now() WHERE id = ${device.id}`;
        return {
          counted,
          redeemAfterRevoke: yield* redeem(revokedFirst.id, revokedFirst.link),
          frameAfterRevoke: yield* frameOf(unredeemed.id),
          countedAfter: yield* Effect.flatMap(SessionEmbedsRepo, (embeds) =>
            embeds.liveGrants("erin"),
          ),
        };
      }),
    );
    expect(seen.counted).toBe(1);
    expect(seen.redeemAfterRevoke).toBeNull();
    expect(seen.frameAfterRevoke).toBeNull();
    expect(seen.countedAfter).toBe(0);
  });

  it("refuses a frame origin that is not exactly an origin, in the table itself", async () => {
    const refused = await run(
      Effect.gen(function* () {
        const { credential } = yield* pairDevice("alice");
        const hostile = [
          "http://a.example/path",
          "http://a.example; script-src *",
          "http://a.example\r\nX: y",
          "http://user@a.example",
          "null",
          "javascript:alert(1)",
          "https://*.example.com",
        ];
        return yield* Effect.forEach(hostile, (frameOrigin) =>
          linkFor(credential, { frameOrigin }).pipe(
            Effect.match({ onFailure: () => true, onSuccess: () => false }),
          ),
        );
      }),
    );
    expect(refused).toEqual([true, true, true, true, true, true, true]);
  });

  // Finding 6: losing sight of the project ends the row at the frame lookup, the trade and every
  // request, and turning private ends it for good.
  it("ends with its account's sight of the project, and for good once the project turns private", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const client = yield* SqlClient.SqlClient;
        const embeds = yield* SessionEmbedsRepo;
        const { credential } = yield* signIn("dave");
        const traded = yield* linkFor(credential, { userId: "dave" });
        const redeemed = yield* redeem(traded.id, traded.link);
        if (redeemed === null) return yield* Effect.die("the link did not redeem");
        const unspent = yield* linkFor(credential, { userId: "dave" });
        const before = {
          frame: yield* frameOf(traded.id),
          resolves: (yield* resolve(redeemed.grant)) !== null,
        };
        yield* client`UPDATE projects SET visibility = 'private' WHERE id = 'p-1'`;
        const hidden = {
          frame: yield* frameOf(traded.id),
          unspentFrame: yield* frameOf(unspent.id),
          resolves: (yield* resolve(redeemed.grant)) !== null,
          standing: yield* embeds.standing([traded.id]),
        };
        yield* embeds.revokeUnseen(ProjectId.make("p-1"));
        yield* client`UPDATE projects SET visibility = 'shared' WHERE id = 'p-1'`;
        const after = {
          frame: yield* frameOf(traded.id),
          resolves: (yield* resolve(redeemed.grant)) !== null,
          trade: yield* redeem(unspent.id, unspent.link),
        };
        return { before, hidden, after };
      }),
    );
    expect(seen).toEqual({
      before: { frame: FRAME, resolves: true },
      hidden: { frame: null, unspentFrame: null, resolves: false, standing: [false] },
      after: { frame: null, resolves: false, trade: null },
    });
  });

  it("ends for good when its account leaves the organization, and a return revives none", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const client = yield* SqlClient.SqlClient;
        const { credential } = yield* signIn("carol");
        const traded = yield* linkFor(credential, { userId: "carol" });
        const redeemed = yield* redeem(traded.id, traded.link);
        if (redeemed === null) return yield* Effect.die("the link did not redeem");
        yield* (yield* MemberRevocationsRepo).beginRemoval({
          organizationId: OrganizationId.make("org-a"),
          userId: "carol",
          actorUserId: "alice",
          revocationLeaseMs: 60_000,
        });
        const gone = (yield* resolve(redeemed.grant)) !== null;
        yield* client`INSERT INTO organization_members (organization_id, user_id, role)
          VALUES ('org-a', 'carol', 'member')`;
        return {
          gone,
          back: (yield* resolve(redeemed.grant)) !== null,
          frame: yield* frameOf(traded.id),
        };
      }),
    );
    expect(seen).toEqual({ gone: false, back: false, frame: null });
  });

  // Finding 12: the ceiling holds at the trade, so links minted near it never add up past it.
  it("never trades past the account's ceiling, however many links it minted or how they race", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const client = yield* SqlClient.SqlClient;
        yield* client`UPDATE session_embeds SET revoked_at = now() WHERE user_id = 'alice'`;
        const { credential } = yield* signIn("alice");
        const links = yield* Effect.forEach([1, 2, 3, 4, 5, 6], () => linkFor(credential));
        const traded = yield* Effect.forEach(links, (link) => tradeUnder(link.id, link.link, 2), {
          concurrency: "unbounded",
        });
        const refused = links.filter((_link, index) => traded[index] === "ceiling");
        return {
          grants: traded.filter((each) => each !== null && each !== "ceiling").length,
          ceilings: refused.length,
          // A link the ceiling refused stays unspent: it trades once a grant ends.
          stillLive: (yield* Effect.forEach(refused, (link) => frameOf(link.id))).every(
            (origin) => origin === FRAME,
          ),
          live: yield* (yield* SessionEmbedsRepo).liveGrants("alice"),
        };
      }),
    );
    expect(seen).toEqual({ grants: 2, ceilings: 4, stillLive: true, live: 2 });
  });

  // Round 3, finding 2: turning private and its revocation commit together or not at all.
  it("turns a project private only together with the end of the embeds it hides", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const client = yield* SqlClient.SqlClient;
        const projectsRepo = yield* ProjectsRepo;
        yield* client`INSERT INTO "user" ("id", "name", "email", "createdAt")
          VALUES ('frank', 'Frank', 'frank@example.com', now())`;
        yield* client`INSERT INTO organization_members (organization_id, user_id, role)
          VALUES ('org-a', 'frank', 'member')`;
        const { credential } = yield* signIn("frank");
        const traded = yield* linkFor(credential, { userId: "frank" });
        const redeemed = yield* redeem(traded.id, traded.link);
        if (redeemed === null) return yield* Effect.die("the link did not redeem");
        // A failure between the two writes: the revocation's statement fails.
        yield* client.unsafe(`CREATE FUNCTION refuse_embed_update() RETURNS trigger AS $$
          BEGIN RAISE EXCEPTION 'refused for the test'; END $$ LANGUAGE plpgsql`);
        yield* client.unsafe(`CREATE TRIGGER refuse_embed_update BEFORE UPDATE ON session_embeds
          FOR EACH ROW EXECUTE FUNCTION refuse_embed_update()`);
        const failed = yield* projectsRepo
          .setVisibility(ProjectId.make("p-1"), "private")
          .pipe(Effect.exit);
        const [afterFailure] = yield* client<{ readonly visibility: string }>`
          SELECT visibility FROM projects WHERE id = 'p-1' AND removed_at IS NULL`;
        yield* client.unsafe(`DROP TRIGGER refuse_embed_update ON session_embeds`);
        yield* client.unsafe(`DROP FUNCTION refuse_embed_update()`);
        yield* projectsRepo.setVisibility(ProjectId.make("p-1"), "private");
        yield* projectsRepo.setVisibility(ProjectId.make("p-1"), "shared");
        return {
          failed: failed._tag,
          visibilityAfterFailure: afterFailure?.visibility,
          resolvesAfterReshare: (yield* resolve(redeemed.grant)) !== null,
        };
      }),
    );
    expect(seen).toEqual({
      failed: "Failure",
      visibilityAfterFailure: "shared",
      resolvesAfterReshare: false,
    });
  });

  // Round 3, finding 7: a ceiling of 0 is off at the trade, as at the mint.
  it("trades any number of links under a ceiling of 0", async () => {
    const traded = await run(
      Effect.gen(function* () {
        const { credential } = yield* signIn("alice");
        const links = yield* Effect.forEach([1, 2, 3], () => linkFor(credential));
        return yield* Effect.forEach(links, (link) => tradeUnder(link.id, link.link, 0));
      }),
    );
    expect(traded.every((each) => each !== null && each !== "ceiling")).toBe(true);
  });
});
