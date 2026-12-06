import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PgClient } from "@effect/sql-pg";
import {
  AuthMiddleware,
  CurrentUser,
  ProofArtifactView,
  proofArtifactsGroup,
} from "@mend/api-contracts";
import {
  OrganizationReposLayer,
  ProjectReposLayer,
  ProofArtifactsRepo,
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
import {
  ChangeId,
  CheckpointId,
  ProjectId,
  ProofArtifactId,
  ScreenId,
  SessionId,
  Sha,
  WorktreeId,
} from "@mend/domain";
import { ProofArtifact, proofBlobKey } from "@mend/domain/workbench";
import { BlobStore } from "@mend/store";
import { layer } from "@mend/test-ci/effect-vitest";
import { Effect, Layer, Redacted, Schema } from "effect";
import { HttpRouter, HttpServer, HttpServerRequest } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, describe, expect } from "vitest";

import { ProjectAccess } from "../access.ts";
import { RemovalFenceLayer } from "../removal-refusal.ts";
import { ProofArtifactsHandlers } from "./proof-artifacts.ts";

const postgres = postgresTestConfig();
const database = `mend_proof_http_${process.pid}_${Date.now()}`;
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
  ProofArtifactsRepo.layer,
  SessionProcessReposLayer,
  SessionReposLayer,
  WorktreeChangesRepo.layer,
  WorktreesRepo.layer,
).pipe(Layer.provideMerge(db));
const root = await mkdtemp(join(tmpdir(), "mend-proof-http-"));
const services = Layer.mergeAll(
  ProjectAccess.layer.pipe(Layer.provideMerge(repos)),
  BlobStore.layerFs(root),
);
const auth = Layer.succeed(AuthMiddleware, (httpEffect) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const id = request.headers["authorization"]?.slice("Bearer ".length) ?? "outsider";
    return yield* Effect.provideService(httpEffect, CurrentUser, {
      user: { id, name: id, email: `${id}@test.invalid` },
      expiresAt: new Date(Date.now() + 60_000),
      credential: `device:${id}`,
    });
  }),
);
const app = HttpApiBuilder.layer(HttpApi.make("mend").add(proofArtifactsGroup).prefix("/api")).pipe(
  Layer.provide(ProofArtifactsHandlers),
  Layer.provide(auth),
  Layer.provide(services),
  Layer.provide(HttpServer.layerServices),
  Layer.provide(RemovalFenceLayer),
);
const { handler, dispose } = HttpRouter.toWebHandler(app, { disableLogger: true });
const request = Effect.fn(function* (
  path: string,
  account = "proof-reader",
  method = "GET",
  range?: string,
) {
  const context = yield* Effect.context<Layer.Success<typeof services>>();
  return yield* Effect.promise(() =>
    handler(
      new Request(`http://mend.test/api${path}`, {
        method,
        headers: { authorization: `Bearer ${account}`, ...(range === undefined ? {} : { range }) },
      }),
      context,
    ),
  );
});
const CHANGE = ChangeId.make("proof-http-change");
const ID = ProofArtifactId.make("proof-http-image");
const key = proofBlobKey(CHANGE, ID, "image/png");
const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
let created = false;

describe.skipIf(postgres.skip)("proof artifact reads", () => {
  beforeAll(async () => {
    await Effect.runPromise(
      Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(`CREATE DATABASE ${database}`)).pipe(
        Effect.provide(admin),
        Effect.scoped,
      ),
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
      for (const id of ["proof-owner", "proof-reader", "outsider"])
        yield* sql`INSERT INTO "user" (id,name,email,"createdAt") VALUES (${id},${id},${`${id}@test.invalid`},NOW())`;
      yield* sql`INSERT INTO organization_members (organization_id,user_id,role) SELECT id,'proof-owner','owner' FROM organizations LIMIT 1`;
      yield* sql`INSERT INTO organization_members (organization_id,user_id,role) SELECT id,'proof-reader','member' FROM organizations LIMIT 1`;
      yield* sql`INSERT INTO projects (id,name,store_path,default_branch,organization_id,created_by_user_id,visibility) VALUES ('proof-http-project','Proof','/store/proof.git','main',(SELECT id FROM organizations LIMIT 1),'proof-owner','shared')`;
      yield* sql`INSERT INTO worktrees (id,project_id,name,directory,branch,base_sha) VALUES ('proof-http-worktree','proof-http-project','Proof','proof','mend/proof','abc')`;
      yield* sql`INSERT INTO agent_sessions (id,project_id,worktree_id,owner_user_id,harness,worktree,branch,base_sha,status) VALUES ('proof-http-session','proof-http-project','proof-http-worktree','proof-owner','claude','proof','mend/proof','abc','completed')`;
      yield* sql`INSERT INTO worktree_changes (id,project_id,worktree_id,branch,base_sha) VALUES (${CHANGE},'proof-http-project','proof-http-worktree','mend/proof','abc')`;
      yield* (yield* BlobStore).put(key, bytes);
      yield* (yield* ProofArtifactsRepo).insert(
        new ProofArtifact({
          id: ID,
          changeId: CHANGE,
          worktreeId: WorktreeId.make("proof-http-worktree"),
          projectId: ProjectId.make("proof-http-project"),
          sessionId: SessionId.make("proof-http-session"),
          turnId: null,
          title: "Task board",
          caption: "Completed task on board",
          source: {
            _tag: "Checkpoint",
            checkpointId: CheckpointId.make("checkpoint"),
            ordinal: 2,
            commit: Sha.make("abcdef123"),
          },
          capture: {
            _tag: "Screenshot",
            moment: { screenId: ScreenId.make("screen"), seq: 3 },
            media: { blobKey: key, mimeType: "image/png", bytes: bytes.length, sha256: "digest" },
          },
          launch: null,
          differences: null,
          observedFrom: new Date("2026-11-01T14:02:00Z"),
          observedTo: null,
          createdAt: new Date(),
        }),
        "capture",
      );
    });
  });
  afterAll(async () => {
    await dispose();
    if (created)
      await Effect.runPromise(
        Effect.flatMap(SqlClient.SqlClient, (sql) =>
          sql.unsafe(`DROP DATABASE ${database} WITH (FORCE)`),
        ).pipe(Effect.provide(admin), Effect.scoped),
      );
    await readdir(root);
    await rm(root, { recursive: true });
  });

  const world = Layer.effectDiscard(seedWorld()).pipe(Layer.provideMerge(services));
  // Real PostgreSQL and blob files on the live clock.
  layer(world, { excludeTestServices: true })("with a stored proof", (it) => {
    it.effect("returns UTC labels and stable media paths", () =>
      Effect.gen(function* () {
        const response = yield* request(`/proof-artifacts/${ID}`);
        expect(response.status).toBe(200);
        const view = Schema.decodeUnknownSync(ProofArtifactView)(
          yield* Effect.promise(() => response.json()),
        );
        expect(view.label).toBe("Task board · checkpoint #2 · observed 14:02 UTC");
        expect(Schema.encodeSync(ProofArtifactView)(view).artifact).not.toHaveProperty("side");
        expect(view.mediaPath).toBe(`/api/proof-artifacts/${ID}/media`);
        const list = yield* request(`/changes/${CHANGE}/proof-artifacts`);
        expect(yield* Effect.promise(() => list.json())).toEqual([
          Schema.encodeSync(ProofArtifactView)(view),
        ]);
      }),
    );
    it.effect("serves PNG bytes and HEAD metadata with private headers", () =>
      Effect.gen(function* () {
        const response = yield* request(`/proof-artifacts/${ID}/media`);
        expect(response.status).toBe(200);
        expect(new Uint8Array(yield* Effect.promise(() => response.arrayBuffer()))).toEqual(bytes);
        expect(response.headers.get("content-type")).toBe("image/png");
        expect(response.headers.get("accept-ranges")).toBe("bytes");
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        expect(response.headers.get("x-content-type-options")).toBe("nosniff");
        const head = yield* request(`/proof-artifacts/${ID}/media`, "proof-reader", "HEAD");
        expect(head.status).toBe(200);
        expect(head.headers.get("content-length")).toBe("8");
        expect(yield* Effect.promise(() => head.text())).toBe("");
      }),
    );
    it.effect.each([
      ["bytes=1-3", [80, 78, 71], "bytes 1-3/8"],
      ["bytes=-2", [26, 10], "bytes 6-7/8"],
      ["bytes=6-99", [26, 10], "bytes 6-7/8"],
    ] as const)("serves %s", ([range, expected, contentRange]) =>
      Effect.gen(function* () {
        const response = yield* request(
          `/proof-artifacts/${ID}/media`,
          "proof-reader",
          "GET",
          range,
        );
        expect(response.status).toBe(206);
        expect(response.headers.get("content-range")).toBe(contentRange);
        expect([...new Uint8Array(yield* Effect.promise(() => response.arrayBuffer()))]).toEqual(
          expected,
        );
      }),
    );
    it.effect("answers an unsatisfiable range with 416", () =>
      Effect.gen(function* () {
        const response = yield* request(
          `/proof-artifacts/${ID}/media`,
          "proof-reader",
          "GET",
          "bytes=8-",
        );
        expect(response.status).toBe(416);
        expect(response.headers.get("content-range")).toBe("bytes */8");
      }),
    );
    it.effect("refuses every read after a reader loses current project visibility", () =>
      Effect.gen(function* () {
        yield* Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`UPDATE projects SET visibility = 'private' WHERE id = 'proof-http-project'`,
        );
        for (const [path, method] of [
          [`/proof-artifacts/${ID}`, "GET"],
          [`/proof-artifacts/${ID}/media`, "GET"],
          [`/proof-artifacts/${ID}/media`, "HEAD"],
          [`/changes/${CHANGE}/proof-artifacts`, "GET"],
        ]) {
          expect((yield* request(path ?? "", "proof-reader", method)).status).toBe(404);
        }
        expect((yield* request(`/proof-artifacts/${ID}/media`, "proof-owner")).status).toBe(200);
        expect((yield* request(`/proof-artifacts/${ID}`, "outsider")).status).toBe(404);
      }),
    );
  });
});
