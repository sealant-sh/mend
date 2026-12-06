import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { PgClient } from "@effect/sql-pg";
import { ConnectedAccount, type ConnectAccountInput } from "@mend/api-contracts";
import { GithubLoginsRepo, migrations, MendDB } from "@mend/db";
import { postgresTestConfig } from "@mend/db/testing";
import type { SealantClients } from "@mend/sealant";
import { MendKeysConfig, SecretCipher } from "@mend/store";
import { it, layer } from "@mend/test-ci/effect-vitest";
import { Effect, Layer, Redacted } from "effect";
import { SqlClient, type SqlError } from "effect/sql";
import { afterAll, beforeAll, beforeEach, describe, expect } from "vitest";

import {
  type GithubStandIn,
  STAND_IN_WORLD,
  startGithubStandIn,
} from "../../test/support/github-stand-in.ts";
import { createTenancyApi, type TenancyApi } from "../../test/support/tenancy-api.ts";
import { makeGithubApi } from "../services/github-api.ts";
import { CONNECT_GITHUB_AGAIN } from "./github.ts";

/**
 * The repository list asks GitHub's API itself with Mend's sealed copy of the person's GitHub
 * login (docs/adr/0028): through the real routes, a real Postgres, the real cipher, and a stand-in
 * for GitHub's API on a local port that the server is pointed at by address.
 */

const TOKEN = Object.keys(STAND_IN_WORLD.tokens)[0] ?? "";
const postgres = postgresTestConfig();
const database = `mend_github_test_${process.pid}_${Date.now()}`;
const url = new URL(postgres.adminUrl);
url.pathname = `/${database}`;
const admin = PgClient.layer({ url: Redacted.make(postgres.adminUrl) });
const pg = PgClient.layer({ url: Redacted.make(url.toString()) });
const keys = fs.mkdtempSync(path.join(os.tmpdir(), "mend-github-keys-"));
const dependencies = Layer.mergeAll(
  GithubLoginsRepo.layer.pipe(Layer.provide(MendDB.layer)),
  SecretCipher.layer.pipe(Layer.provide(MendKeysConfig.layerFor(keys))),
).pipe(Layer.provideMerge(pg));
const runAdmin = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(admin), Effect.scoped));

const WORK_TOKEN = Object.keys(STAND_IN_WORLD.tokens)[1] ?? "";
const loginOfToken = (secret: string) => STAND_IN_WORLD.tokens[secret.trim()]?.login ?? "unknown";

/**
 * The platform's side: each person's GitHub logins as Sealant keeps them, with Mend's own client's
 * rules for the default. A connect writes the login it names, else the chosen default, else a new
 * one; the first login is the default, `makeDefault` makes one the default, and removing the
 * default leaves the only login left as the default.
 */
const platform = () => {
  const accounts = new Map<string, Array<ConnectedAccount>>();
  const held = (userId: string) => accounts.get(userId) ?? [];
  const connectedAccounts: SealantClients["Service"]["connectedAccounts"] = (userId) => ({
    list: () => Effect.sync(() => held(userId)),
    connect: (input: ConnectAccountInput) =>
      Effect.sync(() => {
        const before = held(userId);
        const name = input.name ?? before.find((one) => one.isDefault)?.name ?? "personal";
        const others = before.filter((one) => one.name !== name);
        const makeDefault = input.makeDefault === true || before.length === 0;
        const made = new ConnectedAccount({
          id: `cacc_${userId}_${name}`,
          provider: input.provider,
          name,
          kind: "gh-cli-token",
          status: "active",
          metadata: { login: loginOfToken(input.secret) },
          connectedAt: new Date("2026-11-19T10:00:00.000Z"),
          updatedAt: new Date("2026-11-19T10:00:00.000Z"),
          lastUsedAt: null,
          isDefault: makeDefault || before.find((one) => one.name === name)?.isDefault === true,
        });
        accounts.set(userId, [
          ...others.map((one) =>
            makeDefault && one.isDefault ? new ConnectedAccount({ ...one, isDefault: false }) : one,
          ),
          made,
        ]);
        return made;
      }),
    disconnect: (id) =>
      Effect.suspend(() => {
        const found = held(userId).find((one) => one.id === id);
        if (found === undefined) return Effect.die(new Error("no such account"));
        const left = held(userId).filter((one) => one.id !== id);
        const [only, ...more] = left;
        accounts.set(
          userId,
          found.isDefault && only !== undefined && more.length === 0
            ? [new ConnectedAccount({ ...only, isDefault: true })]
            : left,
        );
        return Effect.succeed(found);
      }),
  });
  return { accounts, connectedAccounts };
};

describe.skipIf(postgres.skip)(
  "the repository list, asked of GitHub's API with Mend's copy",
  () => {
    let github: GithubStandIn;
    let api: TenancyApi;
    let sealant: ReturnType<typeof platform>;
    const logs: Array<string> = [];
    const events: Array<string> = [];
    /** Every body the API answered, to prove none of them carries the token. */
    const answered: Array<string> = [];

    const call = async (
      user: "carol" | "bob" | "erin" | "dave",
      method: string,
      route: string,
      body?: unknown,
    ) => {
      const response = await api.request(user, method, route, body);
      const text = await response.text();
      answered.push(text);
      const parsed: unknown = text === "" ? null : JSON.parse(text);
      return { status: response.status, body: parsed };
    };
    const sealedRows = () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{
          user_id: string;
          account_id: string;
          login: string | null;
          sealed_token: string;
        }>`SELECT user_id, account_id, login, sealed_token FROM user_github_logins ORDER BY user_id, account_id`;
      });

    beforeAll(async () => {
      await runAdmin(
        Effect.gen(function* () {
          yield* (yield* SqlClient.SqlClient).unsafe(`CREATE DATABASE ${database}`);
        }),
      );
    });
    const seedWorld = Effect.fn(function* () {
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        for (const [, migration] of Object.entries(migrations).toSorted(([a], [b]) =>
          a.localeCompare(b),
        ))
          yield* migration;
        yield* sql`INSERT INTO "user" (id, name, email, "createdAt") VALUES
          ('carol', 'Carol', 'carol@github.invalid', now()),
          ('bob', 'Bob', 'bob@github.invalid', now()),
          ('erin', 'Erin', 'erin@github.invalid', now()),
          ('dave', 'Dave', 'dave@github.invalid', now())`;
      });
      github = yield* Effect.promise(() => startGithubStandIn());
      sealant = platform();
      const githubLogins = yield* GithubLoginsRepo;
      const cipher = yield* SecretCipher;
      api = yield* Effect.promise(() =>
        createTenancyApi(undefined, {
          logs,
          implement: {
            githubLogins,
            cipher,
            githubApi: makeGithubApi(github.url),
            connectedAccounts: sealant.connectedAccounts,
            userEvents: {
              changed: (userId, facet) => Effect.sync(() => void events.push(`${userId}:${facet}`)),
            },
          },
        }),
      );
    });
    afterAll(async () => {
      await api?.dispose();
      await github?.close();
      await runAdmin(
        Effect.gen(function* () {
          yield* (yield* SqlClient.SqlClient).unsafe(
            `DROP DATABASE IF EXISTS ${database} WITH (FORCE)`,
          );
        }),
      );
      fs.rmSync(keys, { recursive: true, force: true });
    });

    const world = Layer.effectDiscard(seedWorld()).pipe(Layer.provideMerge(dependencies));
    // Real PostgreSQL and a GitHub stand-in on the live clock.
    layer(world, { excludeTestServices: true })("with migrated storage", (it) => {
      beforeEach(() => {
        github.requests.length = 0;
        github.revoked.clear();
        github.rateLimited = false;
        events.length = 0;
      });

      it.effect(
        "keeps a sealed copy on connect and lists owners and repositories as that login",
        () =>
          Effect.gen(function* () {
            const connected = yield* Effect.promise(() =>
              call("carol", "POST", "/api/me/sealant/accounts", {
                provider: "github",
                secret: `${TOKEN}\n`,
              }),
            );
            expect(connected.status).toBe(200);
            const [row] = yield* sealedRows();
            expect(row).toMatchObject({
              user_id: "carol",
              account_id: "cacc_carol_personal",
              login: "linus-p",
            });
            expect(row?.sealed_token).not.toContain(TOKEN);
            const unsealed = yield* Effect.gen(function* () {
              return yield* (yield* SecretCipher).decrypt(row?.sealed_token ?? "");
            });
            expect(unsealed).toBe(TOKEN);

            expect(
              (yield* Effect.promise(() => call("carol", "GET", "/api/github/status"))).body,
            ).toEqual({
              available: true,
              authenticated: true,
              login: "linus-p",
              detail: null,
            });
            // Status answers from what Mend holds: GitHub isn't asked.
            expect(github.requests).toEqual([]);

            expect(
              (yield* Effect.promise(() => call("carol", "GET", "/api/github/owners"))).body,
            ).toEqual({
              login: "linus-p",
              owners: [
                { login: "linus-p", kind: "user" },
                { login: "acme", kind: "organization" },
                { login: "northwind", kind: "organization" },
              ],
            });
            // Both pages of organizations were read, every call as carol's own login.
            expect(github.requests.map((request) => request.path).toSorted()).toEqual([
              "/user",
              "/user/orgs",
              "/user/orgs",
            ]);
            expect(new Set(github.requests.map((request) => request.authorization))).toEqual(
              new Set([`Bearer ${TOKEN}`]),
            );

            const own = yield* Effect.promise(() =>
              call("carol", "GET", "/api/github/repos?owner=linus-p"),
            );
            expect(own.body).toEqual([
              {
                nameWithOwner: "linus-p/dotfiles",
                description: "dotfiles, most recently pushed",
                visibility: "private",
                isFork: false,
                language: "TypeScript",
                stars: 0,
                pushedAt: "2026-11-19T12:00:00.000Z",
                url: "https://github.com/linus-p/dotfiles",
              },
              expect.objectContaining({ nameWithOwner: "linus-p/notes", visibility: "public" }),
            ]);
            const northwind = yield* Effect.promise(() =>
              call("carol", "GET", "/api/github/repos?owner=northwind"),
            );
            expect(northwind.body).toEqual([
              expect.objectContaining({ nameWithOwner: "northwind/checkout-api" }),
              expect.objectContaining({ nameWithOwner: "northwind/web" }),
              expect.objectContaining({ nameWithOwner: "northwind/checkout-web" }),
            ]);
            expect(
              (yield* Effect.promise(() => call("carol", "GET", "/api/github/repos?owner=acme")))
                .body,
            ).toEqual([]);
            const searched = yield* Effect.promise(() =>
              call("carol", "GET", "/api/github/repos?owner=northwind&query=checkout"),
            );
            expect(searched.body).toEqual([
              expect.objectContaining({ nameWithOwner: "northwind/checkout-api" }),
              expect.objectContaining({ nameWithOwner: "northwind/checkout-web" }),
            ]);
            expect(github.requests.map((request) => request.path).slice(-4)).toEqual([
              "/user/repos",
              "/orgs/northwind/repos",
              "/orgs/acme/repos",
              "/search/repositories",
            ]);
          }),
      );

      it.effect(
        "reports the rate limit and GitHub's other refusals as sentences, without the token",
        () =>
          Effect.gen(function* () {
            github.rateLimited = true;
            const limited = yield* Effect.promise(() => call("carol", "GET", "/api/github/owners"));
            expect(limited).toEqual({
              status: 422,
              body: {
                _tag: "GhFailure",
                message: expect.stringMatching(
                  /rate limit for your login is used up until 15:42 UTC/,
                ),
              },
            });
            github.rateLimited = false;
            const missing = yield* Effect.promise(() =>
              call("carol", "GET", "/api/github/repos?owner=nobody-here"),
            );
            expect(missing.body).toEqual({
              _tag: "GhFailure",
              message:
                "GitHub answered 404 when Mend asked for the repositories in nobody-here: Not Found",
            });
            // An owner that isn't a GitHub name never reaches GitHub.
            github.requests.length = 0;
            expect(
              (yield* Effect.promise(() => call("carol", "GET", "/api/github/repos?owner=--help")))
                .status,
            ).toBe(422);
            expect(github.requests).toEqual([]);
          }),
      );

      it.effect("removes the copy when GitHub refuses it, and the list asks to connect again", () =>
        Effect.gen(function* () {
          github.revoked.add(TOKEN);
          const refused = yield* Effect.promise(() =>
            call("carol", "GET", "/api/github/repos?owner=northwind"),
          );
          expect(refused.status).toBe(422);
          expect(refused.body).toMatchObject({
            message: expect.stringContaining("Connect GitHub again with mend connect github."),
          });
          expect(yield* sealedRows()).toEqual([]);
          expect(events).toEqual(["carol:accounts"]);
          // The platform still holds the login; Mend has no copy, so nothing reaches GitHub.
          github.requests.length = 0;
          expect(
            (yield* Effect.promise(() => call("carol", "GET", "/api/github/status"))).body,
          ).toEqual({
            available: true,
            authenticated: false,
            login: "linus-p",
            detail: CONNECT_GITHUB_AGAIN,
            connectAgain: true,
          });
          expect(
            (yield* Effect.promise(() => call("carol", "GET", "/api/github/owners"))).body,
          ).toEqual({
            _tag: "GhFailure",
            message: CONNECT_GITHUB_AGAIN,
          });
          expect(github.requests).toEqual([]);
        }),
      );

      it.effect(
        "asks a login connected before Mend kept copies to connect again, and never uses another person's",
        () =>
          Effect.gen(function* () {
            // Carol connects again; bob's login reached the platform before this change, with no copy.
            yield* Effect.promise(() =>
              call("carol", "POST", "/api/me/sealant/accounts", {
                provider: "github",
                secret: TOKEN,
              }),
            );
            yield* Effect.promise(() =>
              Effect.runPromise(
                sealant.connectedAccounts("bob").connect({ provider: "github", secret: TOKEN }),
              ),
            );
            github.requests.length = 0;
            expect(
              (yield* Effect.promise(() => call("bob", "GET", "/api/github/repos"))).body,
            ).toEqual({
              _tag: "GhFailure",
              message: CONNECT_GITHUB_AGAIN,
            });
            expect(
              (yield* Effect.promise(() => call("bob", "GET", "/api/github/status"))).body,
            ).toMatchObject({
              authenticated: false,
              detail: CONNECT_GITHUB_AGAIN,
              connectAgain: true,
            });
            // Someone with no GitHub login at all is told how to connect one.
            expect(
              (yield* Effect.promise(() => call("erin", "GET", "/api/github/owners"))).body,
            ).toMatchObject({
              _tag: "GhFailure",
              message: expect.stringContaining("Connect your GitHub login"),
            });
            expect(github.requests).toEqual([]);
          }),
      );

      it.effect("removes the copy when the person disconnects GitHub", () =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            call("carol", "POST", "/api/me/sealant/accounts", {
              provider: "github",
              secret: TOKEN,
            }),
          );
          expect(yield* sealedRows()).toHaveLength(1);
          expect(
            (yield* Effect.promise(() =>
              call("carol", "DELETE", "/api/me/sealant/accounts/cacc_carol_personal"),
            )).status,
          ).toBe(200);
          expect(yield* sealedRows()).toEqual([]);
        }),
      );

      it.effect("removes the copy with the person's account", () =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            call("carol", "POST", "/api/me/sealant/accounts", {
              provider: "github",
              secret: TOKEN,
            }),
          );
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`INSERT INTO "user" (id, name, email, "createdAt") VALUES ('gone', 'Gone', 'gone@github.invalid', now())`;
            const repo = yield* GithubLoginsRepo;
            yield* repo.keep("gone", {
              accountId: "cacc_gone",
              login: "gone",
              sealedToken: "v1.x.y.z",
            });
            yield* sql`DELETE FROM "user" WHERE id = 'gone'`;
          });
          expect((yield* sealedRows()).map((row) => row.user_id)).toEqual(["carol"]);
        }),
      );

      it.effect(
        "follows the person's default GitHub login when they connect, choose and remove logins",
        () =>
          Effect.gen(function* () {
            const connect = (body: Record<string, unknown>) =>
              call("dave", "POST", "/api/me/sealant/accounts", { provider: "github", ...body });
            /** Whose login the list answers as: what status names, and the token GitHub was asked with. */
            const listsAs = async () => {
              github.requests.length = 0;
              const status = await call("dave", "GET", "/api/github/status");
              const owners = await call("dave", "GET", "/api/github/owners");
              return {
                status: status.body,
                owners: owners.body,
                asked: [...new Set(github.requests.map((request) => request.authorization))],
              };
            };
            const daveCopies = Effect.fn(function* () {
              return (yield* sealedRows())
                .filter((row) => row.user_id === "dave")
                .map((row) => row.account_id);
            });

            // The first login is the default.
            expect((yield* Effect.promise(() => connect({ secret: TOKEN }))).status).toBe(200);
            expect((yield* Effect.promise(() => listsAs())).asked).toEqual([`Bearer ${TOKEN}`]);

            // A second login, connected without choosing it, leaves the list on the default.
            expect(
              (yield* Effect.promise(() => connect({ secret: WORK_TOKEN, name: "work" }))).status,
            ).toBe(200);
            expect(yield* daveCopies()).toEqual(["cacc_dave_personal", "cacc_dave_work"]);
            const second = yield* Effect.promise(() => listsAs());
            expect(second.status).toMatchObject({ authenticated: true, login: "linus-p" });
            expect(second.asked).toEqual([`Bearer ${TOKEN}`]);

            // Choosing the second as the default (mend connect github --default) moves the list to it.
            expect(
              (yield* Effect.promise(() =>
                connect({ secret: WORK_TOKEN, name: "work", makeDefault: true }),
              )).status,
            ).toBe(200);
            const chosen = yield* Effect.promise(() => listsAs());
            expect(chosen.status).toMatchObject({ authenticated: true, login: "linus-work" });
            expect(chosen.owners).toEqual({
              login: "linus-work",
              owners: [
                { login: "linus-work", kind: "user" },
                { login: "contoso", kind: "organization" },
              ],
            });
            expect(chosen.asked).toEqual([`Bearer ${WORK_TOKEN}`]);

            // Removing the default of two leaves the other as the default, and the list follows it.
            expect(
              (yield* Effect.promise(() =>
                call("dave", "DELETE", "/api/me/sealant/accounts/cacc_dave_work"),
              )).status,
            ).toBe(200);
            expect(yield* daveCopies()).toEqual(["cacc_dave_personal"]);
            const left = yield* Effect.promise(() => listsAs());
            expect(left.status).toMatchObject({ authenticated: true, login: "linus-p" });
            expect(left.asked).toEqual([`Bearer ${TOKEN}`]);

            // Removing the last leaves no copy, and the list says to connect GitHub.
            expect(
              (yield* Effect.promise(() =>
                call("dave", "DELETE", "/api/me/sealant/accounts/cacc_dave_personal"),
              )).status,
            ).toBe(200);
            expect(yield* daveCopies()).toEqual([]);
            const none = yield* Effect.promise(() => listsAs());
            expect(none.status).toMatchObject({ authenticated: false });
            expect(none.status).not.toHaveProperty("connectAgain");
            expect(none.asked).toEqual([]);
          }),
      );

      it.effect(
        "drops the copy of a login removed on the platform itself, and asks for the default's",
        () =>
          Effect.gen(function* () {
            yield* Effect.promise(() =>
              call("dave", "POST", "/api/me/sealant/accounts", {
                provider: "github",
                secret: TOKEN,
              }),
            );
            // Sealant forgets the login without Mend being told, and a login Mend never saw is the default.
            sealant.accounts.set("dave", []);
            yield* Effect.promise(() =>
              Effect.runPromise(
                sealant
                  .connectedAccounts("dave")
                  .connect({ provider: "github", secret: WORK_TOKEN, name: "work" }),
              ),
            );
            github.requests.length = 0;
            expect(
              (yield* Effect.promise(() => call("dave", "GET", "/api/github/status"))).body,
            ).toEqual({
              available: true,
              authenticated: false,
              login: "linus-work",
              detail: CONNECT_GITHUB_AGAIN,
              connectAgain: true,
            });
            expect((yield* sealedRows()).filter((row) => row.user_id === "dave")).toEqual([]);
            expect(github.requests).toEqual([]);
          }),
      );

      it.effect("never puts the token in a log line or an answer", () =>
        Effect.sync(() => {
          // Every test above ran through the same server; GitHub's stand-in even echoed the token back.
          expect(answered.length).toBeGreaterThan(10);
          for (const token of [TOKEN, WORK_TOKEN]) {
            expect(answered.join("\n")).not.toContain(token);
            expect(logs.join("\n")).not.toContain(token);
          }
          expect(logs.length).toBeGreaterThan(0);
        }),
      );
    });
  },
);
