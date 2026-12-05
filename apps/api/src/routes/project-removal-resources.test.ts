import { PgClient } from "@effect/sql-pg";
import {
  MendDBLive,
  migrations,
  ProjectsRepo,
  ProjectReposLayer,
  RemovalFencesRepo,
  RemovalFencesRepoLive,
  ResourcesRepo,
  ResourcesRepoLive,
  ResourceArchivesRepoLive,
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
import { WORKTREE_STAMP, ResourceRemoval, ResourceRemovalLive } from "@mend/sessions";
import { Effect, Layer, ManagedRuntime, Redacted, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, describe, expect, it } from "vitest";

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
        store: { removeProjectStore: () => Effect.succeed({ leftover: null }) },
      },
    });
    const response = await api.request("alice", "DELETE", `/api/projects/${project}`);
    return { response, calls: [...api.world.calls] };
  };

  it("soft-removes without archiving, then records resource preservation before the store purge", async () => {
    const steps: Array<string> = [];
    api = await createTenancyApi(undefined, {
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
          removeProjectStore: () =>
            Effect.sync(() => {
              steps.push("store-purged");
              return { leftover: null };
            }),
        },
      },
    });
    expect((await api.request("alice", "DELETE", `/api/projects/${project}`)).status).toBe(200);
    expect(steps).toEqual([]);
    const purged = await api.request("alice", "POST", `/api/removed-projects/${project}/purge`, {
      confirm: "private-alice",
    });
    expect(purged.status).toBe(200);
    expect(steps).toEqual(["archive-recorded", "store-purged"]);
    expect(await purged.json()).toMatchObject({
      message: expect.stringContaining("@db · archived · volumes kept"),
    });
  });

  it("keeps work blockers while resources do not block soft removal", async () => {
    const { response, calls } = await removeWith(["db", "queue"], ["src/a.ts"]);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      _tag: "RemovalRefused",
      scope: "project",
      blockers: [{ _tag: "Unlanded", worktreeId: worktree }],
    });
    expect(calls.filter((call) => call.startsWith("store."))).toEqual([]);
  });
});

const pgLayer = (url: string) => PgClient.layer({ url: Redacted.make(url), maxConnections: 6 });

const scratchDatabase = async () => {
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
  await admin(`CREATE DATABASE ${name}`);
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
    ResourcesRepoLive,
    ProjectReposLayer,
    RemovalFencesRepoLive,
    ResourceArchivesRepoLive,
  ).pipe(Layer.provideMerge(MendDBLive), Layer.provideMerge(pgLayer(url.toString())));
  const runtime = ManagedRuntime.make(
    ResourceRemovalLive.pipe(
      Layer.provideMerge(
        Layer.merge(
          repos,
          Layer.succeed(ResourceScopes, { of: () => Effect.succeed(absentServer) }),
        ),
      ),
    ),
  );
  const drop = async () => {
    await runtime.dispose();
    await admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  };
  try {
    await runtime.runPromise(
      Effect.gen(function* () {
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
      }),
    );
  } catch (error) {
    await drop();
    throw error;
  }
  return { runtime, drop };
};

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
  let database: Awaited<ReturnType<typeof scratchDatabase>> | undefined;
  afterEach(async () => {
    await api?.dispose();
    await database?.drop();
    api = undefined;
    database = undefined;
  });

  it("removes a worktree with a checked dump after its server row is gone, then removes and purges its project", async () => {
    database = await scratchDatabase();
    const { runtime } = database;
    const { resources, preservation } = await runtime.runPromise(
      Effect.all({ resources: ResourcesRepo, preservation: ResourceRemoval }),
    );
    await runtime.runPromise(
      Effect.gen(function* () {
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
        yield* resources.recordOwnDatabase(worktree, row.id, "empty");
        const at = new Date("2026-11-01T12:00:00Z");
        yield* resources.reserveRemovalDump(
          worktree,
          row.id,
          `${ownDatabaseName(worktree)}-removed-20261101T120000Z.dump`,
          at,
        );
        yield* resources.checkRemovalDump(worktree, row.id, at);
        yield* resources.removeInstance(row.id, null);
      }),
    );
    api = await createTenancyApi(undefined, {
      implement: {
        ...quietWorktree(),
        resources,
        resourceRemoval: preservation,
        store: {
          removeWorktreeForce: () => Effect.succeed({ leftover: null }),
          removeProjectStore: () => Effect.succeed({ leftover: null }),
        },
      },
    });
    const removed = await api.request("alice", "DELETE", `/api/worktrees/${worktree}`);
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({
      resourceStatusLines: [expect.stringContaining("saved when @db was archived")],
    });
    expect(
      (await runtime.runPromise(resources.ownDatabaseRemovals(worktree)))[0]?.removedAt,
    ).toBeInstanceOf(Date);
    expect((await api.request("alice", "DELETE", `/api/projects/${project}`)).status).toBe(200);
    const purged = await api.request("alice", "POST", `/api/removed-projects/${project}/purge`, {
      confirm: "private-alice",
    });
    expect(purged.status).toBe(200);
  }, 60_000);

  it("refuses a second purge while one deletes; a failed purge stays fenced, and the next purge finishes it", async () => {
    database = await scratchDatabase();
    const { runtime } = database;
    const { resources, projects, removalFences } = await runtime.runPromise(
      Effect.all({
        resources: ResourcesRepo,
        projects: ProjectsRepo,
        removalFences: RemovalFencesRepo,
      }),
    );
    const store = heldStore();
    api = await createTenancyApi(undefined, {
      implement: {
        ...quietWorktree(),
        resources,
        removalFences,
        projects: {
          byId: projects.byId,
          removedById: projects.removedById,
          storeClaimed: projects.storeClaimed,
        },
        store: { removeProjectStore: store.removeProjectStore },
      },
    });
    expect((await api.request("alice", "DELETE", `/api/projects/${project}`)).status).toBe(200);
    const purge = () =>
      api?.request("alice", "POST", `/api/removed-projects/${project}/purge`, { confirm: "api" });

    const first = purge();
    const firstAtStore = await store.removal(1);
    const second = await purge();
    expect(second?.status).toBe(409);
    expect(await second?.json()).toMatchObject({ blockers: [{ _tag: "RemovalUnderway" }] });

    firstAtStore.end("fails");
    expect((await first)?.status).toBe(500);
    const restore = await api.request(
      "alice",
      "POST",
      `/api/removed-projects/${project}/restore`,
      {},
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
    const declared = await runtime.runPromise(
      resources.ensureIdentity(project, spec.name).pipe(Effect.result),
    );
    expect(Result.isFailure(declared) ? declared.failure : "accepted").toMatchObject({
      _tag: "ResourceDefinitionRefusedError",
      refusals: [{ key: "project" }],
    });

    const third = purge();
    const thirdAtStore = await store.removal(2);
    thirdAtStore.end("succeeds");
    expect((await third)?.status).toBe(200);
    const left = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ readonly projects: number }>`
          SELECT count(*)::int AS projects FROM projects WHERE id = ${project}`;
      }),
    );
    expect(left).toEqual([{ projects: 0 }]);
  }, 60_000);
});
