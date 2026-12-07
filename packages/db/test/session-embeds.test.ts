import { createHash, randomUUID } from "node:crypto";

import { PgClient } from "@effect/sql-pg";
import { OrganizationId, ProjectId, SessionEmbedId, SessionId, WorktreeId } from "@mend/domain";
import { Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MendDB } from "../src/client.ts";
import { migrations } from "../src/migrations.ts";
import {
  isEmbedGrantSecret,
  type NewEmbedLink,
  SessionEmbedsRepo,
} from "../src/repos/session-embeds.ts";
import type { TicketCredential } from "../src/repos/upgrade-tickets.ts";
import { postgresTestConfig } from "./postgres.ts";

const postgres = postgresTestConfig();
const database = `mend_session_embeds_${process.pid}_${Date.now()}`;
const url = new URL(postgres.adminUrl);
url.pathname = `/${database}`;
const adminLayer = PgClient.layer({ url: Redacted.make(postgres.adminUrl) });
const scratchLayer = PgClient.layer({ url: Redacted.make(url.toString()) });
const reposLayer = SessionEmbedsRepo.layer.pipe(
  Layer.provideMerge(MendDB.layer.pipe(Layer.provideMerge(scratchLayer))),
);
const withAdmin = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(adminLayer), Effect.scoped));
const run = <A, E>(effect: Effect.Effect<A, E, SessionEmbedsRepo | SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(reposLayer), Effect.scoped));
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

const redeem = (id: SessionEmbedId, link: Redacted.Redacted) =>
  Effect.flatMap(SessionEmbedsRepo, (embeds) => embeds.redeem({ id, link }));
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
          ('bob', 'Bob', 'bob@example.com', now())`;
        yield* client`INSERT INTO organizations (id, name) VALUES ('org-a', 'A')`;
        yield* client`INSERT INTO organization_members (organization_id, user_id, role)
          VALUES ('org-a', 'alice', 'owner'), ('org-a', 'bob', 'member')`;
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
        ];
        return yield* Effect.forEach(hostile, (frameOrigin) =>
          linkFor(credential, { frameOrigin }).pipe(
            Effect.match({ onFailure: () => true, onSuccess: () => false }),
          ),
        );
      }),
    );
    expect(refused).toEqual([true, true, true, true, true, true]);
  });
});
