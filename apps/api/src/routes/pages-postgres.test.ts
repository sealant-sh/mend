import { PgClient } from "@effect/sql-pg";
import {
  AuthMiddleware,
  CurrentUser,
  PageFrame,
  pageViewGroup,
  pagesGroup,
} from "@mend/api-contracts";
import {
  OrganizationReposLayer,
  ProjectReposLayer,
  SessionPagesRepo,
  SessionProcessReposLayer,
  SessionReposLayer,
  migrations,
  InstanceRolesRepo,
  MendDB,
  ServicesRepo,
  WorktreeChangesRepo,
  WorktreesRepo,
} from "@mend/db";
import { postgresTestConfig } from "@mend/db/testing";
import { SessionId } from "@mend/domain";
import { layer } from "@mend/test-ci/effect-vitest";
import { Effect, Layer, Redacted, Schema } from "effect";
import { HttpRouter, HttpServer, HttpServerRequest } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, describe, expect } from "vitest";

import { ProjectAccess } from "../access.ts";
import { pageViewKeyOf, pageViewTokensOf, PageViewTokens } from "../page-view-tokens.ts";
import { RemovalFenceLayer } from "../removal-refusal.ts";
import { apiResponseHeaders } from "../response-headers.ts";
import { PageViewHandlers, PagesHandlers } from "./pages.ts";

const postgres = postgresTestConfig();
const database = `mend_page_http_${process.pid}_${Date.now()}`;
const url = new URL(postgres.adminUrl);
url.pathname = `/${database}`;
const admin = PgClient.layer({ url: Redacted.make(postgres.adminUrl) });
const db = MendDB.layer.pipe(
  Layer.provideMerge(PgClient.layer({ url: Redacted.make(url.toString()) })),
);
const repos = Layer.mergeAll(
  InstanceRolesRepo.layer,
  OrganizationReposLayer,
  ProjectReposLayer,
  ServicesRepo.layer,
  SessionPagesRepo.layer,
  SessionProcessReposLayer,
  SessionReposLayer,
  WorktreeChangesRepo.layer,
  WorktreesRepo.layer,
).pipe(Layer.provideMerge(db));
const services = Layer.mergeAll(
  Layer.succeed(PageViewTokens, pageViewTokensOf(pageViewKeyOf("pages-postgres-test-secret"))),
  ProjectAccess.layer,
).pipe(Layer.provideMerge(repos));
const auth = Layer.succeed(AuthMiddleware, (httpEffect) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const id = request.headers["authorization"]?.slice("Bearer ".length) ?? "outsider";
    return yield* Effect.provideService(httpEffect, CurrentUser, {
      user: { id, name: id, email: `${id}@test.invalid` },
      expiresAt: new Date(Date.now() + 60_000),
    });
  }),
);
const api = HttpApi.make("mend").add(pagesGroup).add(pageViewGroup).prefix("/api");
const routes = Layer.mergeAll(
  HttpApiBuilder.layer(api).pipe(
    Layer.provide(Layer.mergeAll(PagesHandlers, PageViewHandlers)),
    Layer.provide(auth),
    Layer.provide(RemovalFenceLayer),
  ),
  apiResponseHeaders,
);
const app = routes.pipe(Layer.provide(services), Layer.provide(HttpServer.layerServices));
const { handler, dispose } = HttpRouter.toWebHandler(app, { disableLogger: true });
let created = false;
const request = Effect.fn(function* (path: string, account?: string) {
  const context = yield* Effect.context<PageViewTokens | ProjectAccess | SessionPagesRepo>();
  return yield* Effect.promise(() =>
    handler(
      new Request(new URL(path, "http://mend.test"), {
        headers: {
          host: "mend.test",
          ...(account === undefined ? {} : { authorization: `Bearer ${account}` }),
        },
      }),
      context,
    ),
  );
});

describe.skipIf(postgres.skip)("page frame access against Postgres", () => {
  beforeAll(async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* (yield* SqlClient.SqlClient).unsafe(`CREATE DATABASE ${database}`);
      }).pipe(Effect.provide(admin), Effect.scoped),
    );
    created = true;
  });
  const seedWorld = Effect.fn(function* () {
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const [, migration] of Object.entries(migrations).toSorted(([a], [b]) =>
        a.localeCompare(b),
      ))
        yield* migration;
      for (const id of ["page-owner", "page-reader", "outsider"]) {
        yield* sql`INSERT INTO "user" (id, name, email, "createdAt") VALUES (${id}, ${id}, ${`${id}@test.invalid`}, NOW())`;
      }
      yield* sql`INSERT INTO organization_members (organization_id,user_id,role)
        SELECT id, 'page-owner', 'owner' FROM organizations LIMIT 1`;
      yield* sql`INSERT INTO organization_members (organization_id,user_id,role)
        SELECT id, 'page-reader', 'member' FROM organizations LIMIT 1`;
      yield* sql`INSERT INTO projects (id,name,store_path,default_branch,organization_id,created_by_user_id,visibility)
        VALUES ('p-http-page','Pages','/store/pages.git','main',(SELECT id FROM organizations LIMIT 1),'page-owner','shared')`;
      yield* sql`INSERT INTO worktrees (id,project_id,name,directory,branch,base_sha)
        VALUES ('wt-http-page','p-http-page','Pages','pages','mend/pages','abc')`;
      yield* sql`INSERT INTO agent_sessions (id,project_id,worktree_id,owner_user_id,harness,worktree,branch,base_sha,status)
        VALUES ('s-http-page','p-http-page','wt-http-page','page-owner','claude','pages','mend/pages','abc','completed')`;
    });
  });
  afterAll(async () => {
    await dispose();
    if (created)
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* (yield* SqlClient.SqlClient).unsafe(`DROP DATABASE ${database} WITH (FORCE)`);
        }).pipe(Effect.provide(admin), Effect.scoped),
      );
  });

  const world = Layer.effectDiscard(seedWorld()).pipe(Layer.provideMerge(services));
  // Real PostgreSQL on the live clock, as the web handler's own copy of the services reads it.
  layer(world, { excludeTestServices: true })("with seeded pages", (it) => {
    it.effect("serves the stored page and refuses the next load after membership removal", () =>
      Effect.gen(function* () {
        const page = yield* Effect.flatMap(SessionPagesRepo, (pages) =>
          pages.publish({
            sessionId: SessionId.make("s-http-page"),
            callKey: "frame",
            accountId: "page-owner",
            agentProcessId: null,
            title: "Membership",
            height: 400,
            html: "<p>Stored in Postgres</p>",
          }),
        );
        expect(
          (yield* request(`/api/pages/${page.id}/frame?appearance=dark`, "outsider")).status,
        ).toBe(404);
        const response = yield* request(
          `/api/pages/${page.id}/frame?appearance=dark`,
          "page-reader",
        );
        expect(response.status).toBe(200);
        const frame = Schema.decodeUnknownSync(PageFrame)(
          yield* Effect.promise(() => response.json()),
        );
        const document = yield* request(frame.url);
        expect(document.status).toBe(200);
        expect(yield* Effect.promise(() => document.text())).toContain("<p>Stored in Postgres</p>");
        yield* Effect.gen(function* () {
          yield* (yield* SqlClient.SqlClient)`DELETE FROM organization_members WHERE user_id='page-reader'`;
        });
        expect((yield* request(frame.url)).status).toBe(404);
        expect(
          (yield* request(`/api/pages/${page.id}/frame?appearance=dark`, "page-reader")).status,
        ).toBe(404);
        expect(
          (yield* request(`/api/pages/${page.id}/frame?appearance=dark`, "page-owner")).status,
        ).toBe(200);
      }),
    );

    it.effect("frames a page from its metadata, never reading its body", () =>
      Effect.gen(function* () {
        const page = yield* Effect.flatMap(SessionPagesRepo, (pages) =>
          pages.publish({
            sessionId: SessionId.make("s-http-page"),
            callKey: "metadata-only",
            accountId: "page-owner",
            agentProcessId: null,
            title: "Metadata",
            height: 400,
            html: `<p>${"x".repeat(400_000)}</p>`,
          }),
        );
        const bodiless = Layer.effect(
          SessionPagesRepo,
          Effect.gen(function* () {
            const pages = yield* SessionPagesRepo;
            return {
              ...pages,
              byId: () => Effect.die(new Error("the frame route read the page's body")),
            };
          }),
        );
        const framing = HttpRouter.toWebHandler(
          routes.pipe(
            Layer.provide(bodiless),
            Layer.provide(services),
            Layer.provide(HttpServer.layerServices),
          ),
          { disableLogger: true },
        );
        yield* Effect.addFinalizer(() => Effect.promise(framing.dispose));
        const context = yield* Effect.context<PageViewTokens | ProjectAccess | SessionPagesRepo>();
        const framed = yield* Effect.promise(() =>
          framing.handler(
            new Request(
              new URL(`/api/pages/${page.id}/frame?appearance=dark`, "http://mend.test"),
              {
                headers: { host: "mend.test", authorization: "Bearer page-owner" },
              },
            ),
            context,
          ),
        );
        expect(framed.status).toBe(200);
        expect(yield* Effect.promise(() => framed.text())).not.toContain("xxxx");
      }),
    );
  });
});
