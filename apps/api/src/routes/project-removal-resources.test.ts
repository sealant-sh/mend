import { PgClient } from "@effect/sql-pg";
import {
  migrations,
  ProjectsRepo,
  ProjectReposLayer,
  RemovalFencesRepo,
  ResourcesRepo,
  ResourceOwnDatabasesRepo,
  MendDB,
  ResourceArchivesRepo,
} from "@mend/db";
import { postgresTestConfig } from "@mend/db/testing";
import {
  ImageDigest,
  ownDatabaseName,
  presetDefinition,
  PresetVersion,
  ResourceName,
  ResourceDefinition,
  withPresetCommand,
} from "@mend/domain/workbench";
import { ResourceScopes, type ResourceScope } from "@mend/sealant";
import { WORKTREE_STAMP, ResourceRemoval } from "@mend/sessions";
import { it } from "@mend/test-ci/effect-vitest";
import { Effect, Layer, Redacted, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, describe, expect } from "vitest";

import { createTenancyApi, type TenancyApi } from "../../test/support/tenancy-api.ts";
import { ids } from "../../test/support/tenancy-harness.ts";

const project = ids("private-alice").project;
const worktree = ids("private-alice").worktree;
const postgres = postgresTestConfig();

/** What a project removal reads about its one worktree: nothing runs, saves or is past its base. */
const quietWorktree = (changed: ReadonlyArray<string> = []) =>
  ({
    engine: {
      launchUnderWay: () => false,
      captureHolds: () => Effect.succeed([]),
      reconcileHotSessions: () => Effect.void,
    },
    forwards: { listOpen: () => Effect.succeed([]) },
    reads: {
      changedFiles: () =>
        Effect.succeed({
          value: changed.map((path) => ({ path, additions: 1, deletions: 0 })),
          stamp: WORKTREE_STAMP,
        }),
    },
    landings: { listForChange: () => Effect.succeed([]) },
    hotWorkspaces: { listForProject: () => Effect.succeed([]) },
  }) as const;

describe("removing a project that has resources", () => {
  let api: TenancyApi | undefined;
  afterEach(async () => {
    await api?.dispose();
    api = undefined;
  });

  const removeWith = async (names: ReadonlyArray<string>, changed: ReadonlyArray<string> = []) => {
    api = await createTenancyApi(undefined, {
      implement: {
        ...quietWorktree(changed),
        resources: { declaredNames: () => Effect.succeed(names) },
        store: {
          removeProjectDirectory: () => Effect.succeed({ leftover: null }),
          removeProjectStore: () => Effect.succeed({ leftover: null }),
        },
      },
    });
    const response = await api.request("alice", "DELETE", `/api/projects/${project}`);
    return { response, calls: [...api.world.calls] };
  };

  it.live(
    "soft-removes without archiving, then records resource preservation before the store purge",
    () =>
      Effect.gen(function* () {
        const steps: Array<string> = [];
        const opened = yield* Effect.promise(() =>
          createTenancyApi(undefined, {
            implement: {
              ...quietWorktree(),
              resourceRemoval: {
                project: () =>
                  Effect.sync(() => {
                    steps.push("archive-recorded");
                    return ["@db · archived · volumes kept"];
                  }),
              },
              store: {
                removeProjectDirectory: () => Effect.succeed({ leftover: null }),
                removeProjectStore: () =>
                  Effect.sync(() => {
                    steps.push("store-purged");
                    return { leftover: null };
                  }),
              },
            },
          }),
        );
        api = opened;
        expect(
          (yield* Effect.promise(() =>
            opened.request("alice", "DELETE", `/api/projects/${project}`),
          )).status,
        ).toBe(200);
        expect(steps).toEqual([]);
        const purged = yield* Effect.promise(() =>
          opened.request("alice", "POST", `/api/removed-projects/${project}/purge`, {
            confirm: "private-alice",
          }),
        );
        expect(purged.status).toBe(200);
        expect(steps).toEqual(["archive-recorded", "store-purged"]);
        expect(yield* Effect.promise(() => purged.json())).toMatchObject({
          message: expect.stringContaining("@db · archived · volumes kept"),
        });
      }),
  );

  it.live("keeps work blockers while resources do not block soft removal", () =>
    Effect.gen(function* () {
      const { response, calls } = yield* Effect.promise(() =>
        removeWith(["db", "queue"], ["src/a.ts"]),
      );
      expect(response.status).toBe(409);
      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        _tag: "RemovalRefused",
        scope: "project",
        blockers: [{ _tag: "Unlanded", worktreeId: worktree }],
      });
      expect(calls.filter((call) => call.startsWith("store."))).toEqual([]);
    }),
  );
});

const pgLayer = (url: string) => PgClient.layer({ url: Redacted.make(url), maxConnections: 6 });

/** A migrated database of its own, dropped when the test that made it ends. */
const scratchDatabase = Effect.fn(function* () {
  const name = `mend_project_removal_${process.pid}_${Date.now()}`;
  const url = new URL(postgres.adminUrl);
  url.pathname = `/${name}`;
  const admin = (statement: string) =>
    Effect.runPromise(
      Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(statement)).pipe(
        Effect.provide(pgLayer(postgres.adminUrl)),
        Effect.scoped,
        Effect.asVoid,
      ),
    );
  yield* Effect.acquireRelease(
    Effect.promise(() => admin(`CREATE DATABASE ${name}`)),
    () => Effect.promise(() => admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)),
  );
  const absentServer: ResourceScope = {
    id: "archived",
    get: () => Effect.succeed(null),
    list: () => Effect.succeed([]),
    archiveScope: () => Effect.succeed([]),
    up: () => Effect.die("removal must not start an archived server"),
    exec: () => Effect.die("removal must not need an archived server"),
    archive: () => Effect.die("there are no worktree instances"),
    stop: () => Effect.die("unused"),
    link: () => Effect.die("unused"),
  };
  const repos = Layer.mergeAll(
    ResourcesRepo.layer,
    ResourceOwnDatabasesRepo.layer,
    ProjectReposLayer,
    RemovalFencesRepo.layer,
    ResourceArchivesRepo.layer,
  ).pipe(Layer.provideMerge(MendDB.layer), Layer.provideMerge(pgLayer(url.toString())));
  const served = yield* Layer.build(
    ResourceRemoval.layer.pipe(
      Layer.provideMerge(
        Layer.merge(
          repos,
          Layer.succeed(ResourceScopes, { of: () => Effect.succeed(absentServer) }),
        ),
      ),
    ),
  );
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* Effect.forEach(
      Object.entries(migrations).toSorted(([a], [b]) => a.localeCompare(b)),
      ([, migration]) => migration,
      { discard: true },
    );
    yield* sql`INSERT INTO organizations (id, name) VALUES ('org-A', 'A')`;
    yield* sql`INSERT INTO "user" (id, name, email, "createdAt")
          VALUES ('alice', 'Alice', 'alice@example.invalid', now())`;
    yield* sql`INSERT INTO organization_members (organization_id, user_id, role)
          VALUES ('org-A', 'alice', 'owner')`;
    yield* sql`INSERT INTO projects (id, name, store_path, default_branch, organization_id,
            created_by_user_id, visibility)
          VALUES (${project}, 'api', '/store/api', 'main', 'org-A', 'alice', 'private')`;
  }).pipe(Effect.provideContext(served));
  return { served };
});

/** A store whose removals each wait to be told how they end, in the order they began. */
const heldStore = () => {
  const removals: Array<{ readonly end: (outcome: "fails" | "succeeds") => void }> = [];
  const waiters: Array<() => void> = [];
  return {
    removeProjectStore: () =>
      Effect.callback<{ readonly leftover: string | null }>((resume) => {
        removals.push({
          end: (outcome) =>
            resume(
              outcome === "succeeds"
                ? Effect.succeed({ leftover: null })
                : Effect.die(new Error("the store could not be removed")),
            ),
        });
        for (const wake of waiters.splice(0)) wake();
      }),
    /** The `n`th removal to reach the store, once it has. */
    removal: async (n: number) => {
      while (removals.length < n) await new Promise<void>((wake) => waiters.push(wake));
      const removal = removals[n - 1];
      if (removal === undefined) throw new Error(`removal ${n} never reached the store`);
      return removal;
    },
  };
};

describe.skipIf(postgres.skip)("two purges of one removed project, in Postgres", () => {
  let api: TenancyApi | undefined;
  afterEach(async () => {
    await api?.dispose();
    api = undefined;
  });

  it.live(
    "removes a worktree with a checked dump after its server row is gone, then removes and purges its project",
    () =>
      Effect.gen(function* () {
        const database = yield* scratchDatabase();
        const { served } = database;
        const { resources, ownDatabases, preservation } = yield* Effect.all({
          resources: ResourcesRepo,
          ownDatabases: ResourceOwnDatabasesRepo,
          preservation: ResourceRemoval,
        }).pipe(Effect.provideContext(served));
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO worktrees (id, project_id, name, directory, branch, base_sha)
        VALUES (${worktree}, ${project}, 'work', 'work', 'mend/work', 'abc')`;
          const spec = presetDefinition({
            name: ResourceName.make("db"),
            preset: "postgres",
            version: PresetVersion.make("17"),
          });
          const identity = yield* resources.ensureIdentity(project, "db");
          const row = yield* resources.remember(
            project,
            identity.id,
            null,
            spec,
            ImageDigest.make(`sha256:${"a".repeat(64)}`),
            "alice",
          );
          yield* ownDatabases.recordOwnDatabase(worktree, row.id, "empty");
          const at = new Date("2026-11-01T12:00:00Z");
          yield* ownDatabases.reserveRemovalDump(
            worktree,
            row.id,
            `${ownDatabaseName(worktree)}-removed-20261101T120000Z.dump`,
            at,
          );
          yield* ownDatabases.checkRemovalDump(worktree, row.id, at);
          yield* resources.removeInstance(row.id, null);
        }).pipe(Effect.provideContext(served));
        const opened = yield* Effect.promise(() =>
          createTenancyApi(undefined, {
            implement: {
              ...quietWorktree(),
              resources,
              resourceRemoval: preservation,
              store: {
                removeWorktreeForce: () => Effect.succeed({ leftover: null }),
                removeProjectDirectory: () => Effect.succeed({ leftover: null }),
                removeProjectStore: () => Effect.succeed({ leftover: null }),
              },
            },
          }),
        );
        api = opened;
        const removed = yield* Effect.promise(() =>
          opened.request("alice", "DELETE", `/api/worktrees/${worktree}`),
        );
        expect(removed.status).toBe(200);
        expect(yield* Effect.promise(() => removed.json())).toMatchObject({
          resourceStatusLines: [expect.stringContaining("saved when @db was archived")],
        });
        expect(
          (yield* ownDatabases.ownDatabaseRemovals(worktree).pipe(Effect.provideContext(served)))[0]
            ?.removedAt,
        ).toBeInstanceOf(Date);
        expect(
          (yield* Effect.promise(() =>
            opened.request("alice", "DELETE", `/api/projects/${project}`),
          )).status,
        ).toBe(200);
        const purged = yield* Effect.promise(() =>
          opened.request("alice", "POST", `/api/removed-projects/${project}/purge`, {
            confirm: "private-alice",
          }),
        );
        expect(purged.status).toBe(200);
      }),
    60_000,
  );

  it.live(
    "refuses a second purge while one deletes; a failed purge stays fenced, and the next purge finishes it",
    () =>
      Effect.gen(function* () {
        const database = yield* scratchDatabase();
        const { served } = database;
        const { resources, projects, removalFences } = yield* Effect.all({
          resources: ResourcesRepo,
          projects: ProjectsRepo,
          removalFences: RemovalFencesRepo,
        }).pipe(Effect.provideContext(served));
        const store = heldStore();
        const opened = yield* Effect.promise(() =>
          createTenancyApi(undefined, {
            implement: {
              ...quietWorktree(),
              resources,
              removalFences,
              projects: {
                byId: projects.byId,
                removedById: projects.removedById,
              },
              store: {
                removeProjectDirectory: () => Effect.succeed({ leftover: null }),
                removeProjectStore: store.removeProjectStore,
              },
            },
          }),
        );
        api = opened;
        expect(
          (yield* Effect.promise(() =>
            opened.request("alice", "DELETE", `/api/projects/${project}`),
          )).status,
        ).toBe(200);
        const purge = () =>
          opened.request("alice", "POST", `/api/removed-projects/${project}/purge`, {
            confirm: "api",
          });

        const first = purge();
        const firstAtStore = yield* Effect.promise(() => store.removal(1));
        const second = yield* Effect.promise(() => purge());
        expect(second?.status).toBe(409);
        expect(yield* Effect.promise(() => second?.json())).toMatchObject({
          blockers: [{ _tag: "RemovalUnderway" }],
        });

        firstAtStore.end("fails");
        expect((yield* Effect.promise(() => first))?.status).toBe(500);
        const restore = yield* Effect.promise(() =>
          opened.request("alice", "POST", `/api/removed-projects/${project}/restore`, {}),
        );
        expect(restore.status).toBe(409);

        const spec = withPresetCommand(
          Schema.decodeUnknownSync(ResourceDefinition)({
            name: "db",
            scope: "project",
            preset: "postgres",
            image: "postgres:17",
            command: null,
            ports: [{ name: "postgres", port: 5432, protocol: "tcp" }],
            env: {},
            volumes: [{ name: "data", mountPath: "/var/lib/postgresql/data" }],
            ready: { kind: "preset" },
            exports: {},
          }),
        );
        const declared = yield* resources
          .ensureIdentity(project, spec.name)
          .pipe(Effect.result)
          .pipe(Effect.provideContext(served));
        expect(Result.isFailure(declared) ? declared.failure : "accepted").toMatchObject({
          _tag: "ResourceDefinitionRefusedError",
          refusals: [{ key: "project" }],
        });

        const third = purge();
        const thirdAtStore = yield* Effect.promise(() => store.removal(2));
        thirdAtStore.end("succeeds");
        expect((yield* Effect.promise(() => third))?.status).toBe(200);
        const left = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<{ readonly projects: number }>`
          SELECT count(*)::int AS projects FROM projects WHERE id = ${project}`;
        }).pipe(Effect.provideContext(served));
        expect(left).toEqual([{ projects: 0 }]);
      }),
    60_000,
  );
});
