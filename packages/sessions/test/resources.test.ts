import { PgClient } from "@effect/sql-pg";
import {
  ResourceArchivesRepo,
  SessionProcessesRepo,
  SessionProcessReposLayer,
  migrations,
  OrganizationReposLayer,
  ProjectsRepo,
  ProjectReposLayer,
  ResourcesRepo,
  ResourceOwnDatabasesRepo,
  ResourceLoadsRepo,
  SessionsRepo,
  SessionLifecycleRepo,
  SessionReposLayer,
  type StoredResourceInstance,
  type StoredResourceLoad,
  MendDB,
  ServicesRepo,
  ProjectEnvironmentRepo,
  ProjectSecretsRepo,
  UsersRepo,
  WorktreesRepo,
} from "@mend/db";
import { postgresTestConfig } from "@mend/db/testing";
import {
  AgentTurnId,
  OrganizationId,
  ProjectId,
  SealantWorkspaceId,
  SessionId,
  SessionMessageId,
  SessionProcessId,
  Sha,
  WorktreeId,
} from "@mend/domain";
import {
  AgentTurn,
  ImageDigest,
  ownDatabaseName,
  presetDefinition,
  PresetVersion,
  ResourceName,
  SessionStatus,
  type Viewer,
  type Project,
  type ServiceDependency,
} from "@mend/domain/workbench";
import {
  type ResourceScope,
  ResourceScopes,
  SealantPlatformError,
  type ScopeInstance,
  type ScopeInstanceSpec,
} from "@mend/sealant";
import { sealantPlatformMock } from "@mend/sealant/test-client";
import { layer } from "@mend/test-ci/effect-vitest";
import { ConfigProvider, Duration, Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, beforeEach, describe, expect } from "vitest";

import { ConversationActions } from "../src/engine/actions/conversation-actions.ts";
import { ServiceActions } from "../src/engine/actions/service-actions.ts";
import { SessionTurnRefusedError } from "../src/engine/errors.ts";
import {
  type AppendResourceTableResult,
  ResourceTableWrites,
} from "../src/resources/append-table.ts";
import { ResourceDatabases } from "../src/resources/databases.ts";
import { ResourceDefinitions } from "../src/resources/definitions.ts";
import { ResourceImageResolver } from "../src/resources/image-resolver.ts";
import { ResourceRemoval } from "../src/resources/removal.ts";
import { Resources } from "../src/resources/resources.ts";
import { ResourceRuntime } from "../src/resources/runtime.ts";
import { WorktreeServiceRestarts } from "../src/resources/service-restarts.ts";
import { ResourcesChannelLayer } from "../src/resources/session-commands.ts";
import { ResourceStatusReads } from "../src/resources/status-reads.ts";
import { ResourceTableReads } from "../src/resources/worktree-tables.ts";
import { SessionChannelRegistry } from "../src/session-channel.ts";
import { SessionRepository } from "../src/session-repository.ts";
import { WORKTREE_STAMP, WorktreeReads } from "../src/worktree-reads.ts";
import { execAnswer } from "./fake-workspace.ts";

const postgres = postgresTestConfig();
const SCRATCH_DB = `mend_resources_session_${process.pid}_${Date.now()}`;
const scratchUrl = new URL(postgres.adminUrl);
scratchUrl.pathname = `/${SCRATCH_DB}`;
const adminLayer = PgClient.layer({ url: Redacted.make(postgres.adminUrl) });

const PROJECT = ProjectId.make("p-res");
const WORKTREE = WorktreeId.make("wt-res");
const SESSION = SessionId.make("s-res");
const ORG = OrganizationId.make("org-res");
const OWN = ownDatabaseName(WORKTREE);
const DIGEST = ImageDigest.make(`sha256:${"a".repeat(64)}`);

/** The merge-gate verifier's file (mend#1201): an env value on the line that does not parse. */
const VERIFIER_FILE = `
[resource.mail]
image = "axllent/mailpit:v1.21"
ports = { smtp = 1025 }
env = { MP_UI_AUTH = "fake-value-gate1201" BAD }
device = "/dev/null"
`;

let file = { text: "", stamp: WORKTREE_STAMP };
let defaultFile: string | undefined;
let workspaceFile: string | undefined;

const reads = Layer.mock(WorktreeReads, {
  readDefaultBranchFile: () =>
    Effect.sync(() => ({
      value: {
        bytes: new TextEncoder().encode(defaultFile ?? file.text),
        size: (defaultFile ?? file.text).length,
        truncated: false,
        binary: false,
      },
      stamp: file.stamp,
    })),
  readFile: () =>
    Effect.sync(() => ({
      value: {
        bytes: new TextEncoder().encode(file.text),
        size: file.text.length,
        truncated: false,
        binary: false,
      },
      stamp: file.stamp,
    })),
});

/**
 * Sealant's scope, in memory: each call recorded, an instance a person stopped held against `use`,
 * and an exec answering the own database script's last line.
 */
const sealant = {
  calls: [] as Array<string>,
  commands: [] as Array<ReadonlyArray<string>>,
  specs: new Map<string, ScopeInstanceSpec>(),
  instances: new Map<string, ScopeInstance>(),
  upDelay: Duration.zero,
  execAnswer: "copied",
  failDumpOf: "",
  observations: 0,
  /** Workspaces whose link the scope refuses, with the code it refuses with. */
  linkRefusals: new Map<string, string>(),
};
const instanceOf = (
  key: string,
  spec: ScopeInstanceSpec,
  state: ScopeInstance["state"],
  stopReason: ScopeInstance["stopReason"],
): ScopeInstance => ({
  id: `rin:${key}`,
  key,
  alias: spec.alias,
  worktreeKey: spec.worktreeKey,
  specDigest: "d",
  desired: state.kind === "stopped" ? "stopped" : "running",
  stopReason,
  state,
  observedAt: new Date(),
  startedAt: null,
  lastReachedAt: null,
  volumes: [],
});
const fakeScope: ResourceScope = {
  id: "rdm:fake",
  up: (key, spec, cause) =>
    Effect.gen(function* () {
      sealant.calls.push(`up ${key} ${cause}`);
      sealant.specs.set(key, spec);
      yield* Effect.sleep(sealant.upDelay);
      const held = sealant.instances.get(key);
      if (held !== undefined && held.stopReason?.kind === "person" && cause === "use") return held;
      const running = instanceOf(key, spec, { kind: "running", since: new Date() }, null);
      sealant.instances.set(key, running);
      return running;
    }),
  get: (key) => Effect.succeed(sealant.instances.get(key) ?? null),
  list: () =>
    Effect.sync(() => {
      sealant.observations++;
      return [...sealant.instances.values()];
    }),
  stop: (key, by) =>
    Effect.sync(() => {
      sealant.calls.push(`stop ${key} ${by}`);
      const spec = sealant.specs.get(key);
      if (spec === undefined) throw new Error(`no instance ${key}`);
      const reason = { kind: "person" as const, by };
      const stopped = instanceOf(key, spec, { kind: "stopped", at: new Date(), reason }, reason);
      sealant.instances.set(key, stopped);
      return stopped;
    }),
  exec: (key, options) =>
    Effect.sync(() => {
      sealant.commands.push(options.argv);
      sealant.calls.push(`exec ${key} ${options.user} ${options.argv.slice(4).join(" ")}`);
      return {
        exitCode: options.argv[4] === sealant.failDumpOf ? 1 : 0,
        stdout: `${sealant.execAnswer}\n`,
        stderr: options.argv[4] === sealant.failDumpOf ? "dump check refused" : "",
        truncated: false,
        timedOut: false,
      };
    }),
  archiveScope: () => Effect.succeed([]),
  archive: (key) =>
    Effect.sync(() => {
      sealant.calls.push(`archive ${key}`);
      sealant.instances.delete(key);
      return [];
    }),
  link: (workspaceId, worktreeKey) =>
    Effect.suspend(() => {
      sealant.calls.push(`link ${workspaceId} ${worktreeKey}`);
      const code = sealant.linkRefusals.get(workspaceId);
      return code === undefined
        ? Effect.void
        : Effect.fail(
            new SealantPlatformError({
              code,
              status: 409,
              message: `refused: ${code}`,
              cause: null,
            }),
          );
    }),
};
const scopes = Layer.succeed(ResourceScopes, {
  of: (key) =>
    key === `mend:${PROJECT}` ? Effect.succeed(fakeScope) : Effect.die(`no scope ${key}`),
});

const dbLayer = MendDB.layer.pipe(
  Layer.provideMerge(PgClient.layer({ url: Redacted.make(scratchUrl.toString()) })),
);
const repos = Layer.mergeAll(
  ResourcesRepo.layer,
  ResourceOwnDatabasesRepo.layer,
  ResourceArchivesRepo.layer,
  ServicesRepo.layer,
  SessionProcessReposLayer,
  ProjectReposLayer,
  SessionReposLayer,
  UsersRepo.layer,
  WorktreesRepo.layer,
  OrganizationReposLayer,
  ProjectEnvironmentRepo.layer,
  ProjectSecretsRepo.layer,
).pipe(Layer.provideMerge(dbLayer));
const images = Layer.succeed(ResourceImageResolver, {
  resolve: () => Effect.succeed({ digest: DIGEST, resolvedBy: "registry.example" }),
});
const tableReads = ResourceTableReads.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      repos,
      reads,
      Layer.mock(SessionRepository, { worktreeMount: () => Effect.succeed(undefined) }),
      sealantPlatformMock({
        workspaceStatus: () => Effect.succeed("ready" as const),
        exec: () =>
          Effect.sync(() =>
            execAnswer(
              `.mend/mend.toml\n${Buffer.from(workspaceFile ?? file.text).toString("base64")}`,
            ),
          ),
      }),
    ),
  ),
);
const runtimeLayer = ResourceRuntime.layer.pipe(
  Layer.provide(
    ConfigProvider.layerAdd(
      ConfigProvider.fromUnknown({ MEND_RESOURCE_PREPARE_BOUND: "300 millis" }),
      { asPrimary: true },
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(repos, reads, tableReads, images, scopes)),
);
/** The loads the repo answers as each target's latest. */
let loadRows: ReadonlyArray<StoredResourceLoad> = [];
/** Each worktree whose Services a switch restarted, and by whom; it ran `web`. */
const restarted: Array<string> = [];
const told: Array<{ message: string; except: SessionId | null }> = [];
const tellFailures: string[] = [];
const restarts = Layer.succeed(WorktreeServiceRestarts, {
  restart: (worktreeId, by) =>
    Effect.sync(() => {
      restarted.push(`${worktreeId} ${by}`);
      return [{ name: "web", kind: "restarted" as const }];
    }),
  tell: (_, __, message, except) =>
    Effect.sync(() => {
      told.push({ message, except });
      return tellFailures;
    }),
});
let appended: { readonly name: string; readonly table: string } | null = null;
let writeResult: AppendResourceTableResult = { kind: "written", path: ".mend/mend.toml" };
const databasesLayer = ResourceDatabases.layer.pipe(Layer.provide(Layer.merge(repos, scopes)));
const resources = Layer.mergeAll(Resources.layer, ResourceDefinitions.layer).pipe(
  Layer.provide(
    Layer.mock(ResourceTableWrites, {
      appendResourceTable: (input) =>
        Effect.sync(() => {
          appended = input;
          return writeResult;
        }),
    }),
  ),
  Layer.provideMerge(ResourceStatusReads.layer),
  Layer.provide(tableReads),
  Layer.provide(Layer.mock(ResourceLoadsRepo, { latest: () => Effect.sync(() => loadRows) })),
  Layer.provideMerge(Layer.mergeAll(runtimeLayer, databasesLayer, restarts)),
);
const removalLayer = ResourceRemoval.layer.pipe(Layer.provideMerge(Layer.merge(repos, scopes)));
const channel = ResourcesChannelLayer.pipe(
  Layer.provideMerge(Layer.mergeAll(resources, removalLayer, SessionChannelRegistry.layer)),
);

const clock = { now: new Date("2026-10-30T10:00:00Z"), timeZone: "Europe/Athens" };
const maria: Viewer = { userId: "u-tom", organizationId: ORG, role: "member" };

const prepare = (
  dependencies: ReadonlyArray<ServiceDependency> = [],
  recipeEnv: Readonly<Record<string, string>> = {},
) =>
  Effect.flatMap(ResourceRuntime, (live) =>
    live.prepare({
      projectId: PROJECT,
      worktreeId: WORKTREE,
      workspaceId: "ws-1",
      launcher: "u-tom",
      dependencies,
      recipeEnv,
    }),
  );
const serve = Effect.gen(function* () {
  const read = (yield* SessionChannelRegistry).resources();
  if (read === undefined) return yield* Effect.die(new Error("the channel serves no resources"));
  return read;
});
/** `mend resource <argv>` from inside the session: its lines, or why it was refused. */
const fromSession = (...argv: ReadonlyArray<string>) =>
  Effect.flatMap(serve, (read) =>
    read(SESSION, argv, clock).pipe(
      Effect.map((answer) => answer.lines),
      Effect.catch((error) => Effect.succeed([`refused: ${error.message}`])),
    ),
  );

const ownRows = (worktreeId: WorktreeId) =>
  Effect.flatMap(ResourceOwnDatabasesRepo, (repo) => repo.ownDatabaseRemovals(worktreeId));

describe.skipIf(postgres.skip)("a project's resources, run and reached", () => {
  let db: StoredResourceInstance;
  let cache: StoredResourceInstance;

  beforeAll(async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`CREATE DATABASE ${SCRATCH_DB}`);
      }).pipe(Effect.provide(adminLayer), Effect.scoped),
    );
  });
  const seedWorld = Effect.fn(function* () {
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const ordered = Object.entries(migrations).toSorted(([a], [b]) => a.localeCompare(b));
      yield* Effect.forEach(ordered, ([, migration]) => migration, { discard: true });
      yield* sql`INSERT INTO organizations (id, name) VALUES (${ORG}, 'res')`;
      for (const [id, name] of [
        ["u-maria", "Maria"],
        ["u-tom", "Tom"],
      ]) {
        yield* sql`INSERT INTO "user" (id, name, email, "createdAt")
            VALUES (${id}, ${name}, ${`${id}@example.invalid`}, '2026-01-01T00:00:00Z')`;
        yield* sql`INSERT INTO organization_members (organization_id, user_id, role)
            VALUES (${ORG}, ${id}, 'member')`;
      }
      yield* sql`
          INSERT INTO projects (id, name, store_path, default_branch, organization_id, created_by_user_id, visibility)
          VALUES (${PROJECT}, 'res', '/store/p-res/repo.git', 'main', ${ORG}, 'u-maria', 'shared')`;
      yield* sql`
          INSERT INTO worktrees (id, project_id, name, directory, branch, base_sha, change_owner_user_id, change_owner_proven, change_owner_recorded)
          VALUES (${WORKTREE}, ${PROJECT}, 'wt-res', 'wt-res', 'mend/wt-res', 'abc', 'u-tom', true, true)`;
      yield* (yield* SessionsRepo).create({
        id: SESSION,
        projectId: PROJECT,
        worktreeId: WORKTREE,
        harness: "claude",
        label: null,
        worktree: "wt-res",
        branch: "mend/wt-res",
        baseSha: Sha.make("abc"),
        baseRef: "main",
        contextSnapshotId: null,
        ownerUserId: "u-tom",
        origin: "mend",
      });
    });
  });

  beforeEach(async () => {
    defaultFile = undefined;
    workspaceFile = undefined;
    appended = null;
    writeResult = { kind: "written", path: ".mend/mend.toml" };
    sealant.calls.length = 0;
    sealant.commands.length = 0;
    sealant.linkRefusals.clear();
    sealant.specs.clear();
    sealant.instances.clear();
    restarted.length = 0;
    told.length = 0;
    tellFailures.length = 0;
    sealant.upDelay = Duration.zero;
    sealant.failDumpOf = "";
    file = {
      text: '[resource.db]\npreset = "postgres"\nimage = "postgres:17"\nports = { postgres = 5432 }\nvolumes = { data = "/var/lib/postgresql/data" }\n[resource.cache]\npreset = "redis"\nimage = "redis:8"\nports = { redis = 6379 }\nvolumes = { data = "/data" }',
      stamp: WORKTREE_STAMP,
    };
  });
  /** Each test starts from the two remembered resources, and the project as it reads now. */
  const reset = Effect.fn(function* () {
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`TRUNCATE resource_definitions CASCADE`;
      yield* sql`UPDATE agent_sessions SET sealant_workspace_id = NULL WHERE id = ${SESSION}`;
      const repo = yield* ResourcesRepo;
      const ownDatabases = yield* ResourceOwnDatabasesRepo;
      for (const [name, preset, version] of [
        ["db", "postgres", "17"],
        ["cache", "redis", "8"],
      ] as const) {
        const identity = yield* repo.ensureIdentity(PROJECT, name);
        const spec = presetDefinition({
          name: ResourceName.make(name),
          preset,
          version: PresetVersion.make(version),
        });
        const row = yield* repo.remember(PROJECT, identity.id, null, spec, DIGEST, "u-tom");
        if (name === "db") db = row;
        else cache = row;
      }
    });
    sealant.observations = 0;
    awaitedProject = yield* Effect.flatMap(ProjectsRepo, (repo) => repo.byId(PROJECT));
  });

  afterAll(async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`DROP DATABASE IF EXISTS ${SCRATCH_DB} WITH (FORCE)`);
      }).pipe(Effect.provide(adminLayer), Effect.scoped),
    );
  });

  const project = () => Effect.flatMap(ProjectsRepo, (repo) => repo.byId(PROJECT));
  const start = (name = "db", level: "project" | "worktree" = "project", restart = false) =>
    Effect.flatMap(Resources, (actions) =>
      actions.start(awaitedProject, maria, name, { level, worktreeId: WORKTREE, restart }, clock),
    );
  let awaitedProject: Project;

  const world = Layer.effectDiscard(seedWorld()).pipe(Layer.provideMerge(channel));
  // Real PostgreSQL on the live clock; each test starts from the two remembered resources.
  layer(world, { excludeTestServices: true, timeout: 60_000 })("with migrated storage", (it) => {
    it.effect(
      "shares one observation across worktrees while preserving choices, instances and note metadata",
      () =>
        Effect.gen(function* () {
          yield* reset();
          const other = WorktreeId.make("wt-status-other");
          yield* Effect.addFinalizer(() =>
            Effect.orDie(
              Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                yield* sql`DELETE FROM worktrees WHERE id = ${other}`;
              }),
            ),
          );
          yield* start();
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`INSERT INTO worktrees (id, project_id, name, directory, branch, base_sha)
        VALUES (${other}, ${PROJECT}, 'status-other', 'status-other', 'mend/status-other', 'abc')`;
            const repo = yield* ResourcesRepo;
            const ownDatabases = yield* ResourceOwnDatabasesRepo;
            yield* repo.setSelection(PROJECT, WORKTREE, db.id, "worktree", "u-tom");
            yield* ownDatabases.recordOwnDatabase(WORKTREE, db.id, "copied");
            yield* repo.setSelection(PROJECT, other, db.id, "off", "u-tom");
            yield* repo.remember(PROJECT, cache.id, WORKTREE, cache.spec, DIGEST, "u-tom");
            yield* repo.setSelection(PROJECT, WORKTREE, cache.id, "worktree", "u-tom");
            yield* repo.setSelection(PROJECT, other, cache.id, "project", "u-tom");
          });
          sealant.observations = 0;
          const statuses = yield* Effect.flatMap(ResourceStatusReads, (statusReads) =>
            statusReads.forWorktrees(PROJECT, [WORKTREE, other, WORKTREE], { files: true }),
          );
          expect(sealant.observations).toBe(1);
          expect(statuses.size).toBe(2);
          expect(
            statuses.get(WORKTREE)?.find((row) => row.statusLine.startsWith("@db ·")),
          ).toMatchObject({
            statusLine: expect.stringContaining("own database"),
            envNames: expect.arrayContaining(["MEND_DB_URL", "MEND_DB_DATABASE"]),
            available: {
              name: "db",
              kind: "Postgres",
              level: "worktree",
              urlName: "MEND_DB_URL",
            },
            postgresName: "db",
          });
          expect(
            statuses.get(other)?.find((row) => row.statusLine.startsWith("@db ·"))?.statusLine,
          ).toContain("off");
          expect(
            statuses.get(WORKTREE)?.find((row) => row.statusLine.startsWith("@cache ·"))?.available
              ?.level,
          ).toBe("worktree");
          expect(
            statuses.get(other)?.find((row) => row.statusLine.startsWith("@cache ·"))?.available
              ?.level,
          ).toBe("project");
          expect(JSON.stringify([...statuses])).not.toContain("postgres://");
          for (const id of [WORKTREE, other]) {
            const direct = yield* Effect.flatMap(ResourceStatusReads, (statusReads) =>
              statusReads.forWorktree(PROJECT, id),
            );
            expect(statuses.get(id)?.map(({ statusLine: _, ...metadata }) => metadata)).toEqual(
              direct.map(({ statusLine: _, ...metadata }) => metadata),
            );
          }
          sealant.observations = 0;
          expect(
            yield* Effect.flatMap(ResourceStatusReads, (statusReads) =>
              statusReads.forWorktrees(PROJECT, [], { files: true }),
            ),
          ).toEqual(new Map());
          expect(sealant.observations).toBe(0);
        }),
    );

    it.effect(
      "starts the first workspace definition immediately, before capture, through the session CLI",
      () =>
        Effect.gen(function* () {
          yield* reset();
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`TRUNCATE resource_definitions CASCADE`;
            yield* sql`UPDATE agent_sessions SET sealant_workspace_id = 'ws-1' WHERE id = ${SESSION}`;
          });
          file.text = "";
          workspaceFile = '[resource.db]\npreset = "postgres"\nimage = "postgres:17"\n';
          expect(yield* fromSession("start", "db", "--project")).toEqual([
            expect.stringContaining("@db · running · project · shared database"),
          ]);
          workspaceFile = workspaceFile.replace("postgres:17", "postgres:16");
          expect(yield* start()).toMatchObject({
            kind: "needs-restart",
            statusLine: expect.stringContaining("definition differs"),
          });
          const listed = yield* Effect.flatMap(ResourceDefinitions, (actions) =>
            actions.list(awaitedProject, maria, WORKTREE, clock),
          );
          expect(listed.settings.find((entry) => entry.spec.name === "db")?.statusLine).toContain(
            "definition differs",
          );
          expect(file.text).toBe("");
        }),
    );

    for (const [serverVersion, fileVersion] of [
      ["17", "17"],
      ["16", "17"],
      ["17", "16"],
    ] as const) {
      it.effect(
        `starts a fresh live worktree's own database with server ${serverVersion} and file ${fileVersion}`,
        () =>
          Effect.gen(function* () {
            yield* reset();
            yield* Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`UPDATE agent_sessions SET sealant_workspace_id = 'ws-1' WHERE id = ${SESSION}`;
              const repo = yield* ResourcesRepo;
              const ownDatabases = yield* ResourceOwnDatabasesRepo;
              db = yield* repo.remember(
                PROJECT,
                db.id,
                null,
                presetDefinition({
                  name: ResourceName.make("db"),
                  preset: "postgres",
                  version: PresetVersion.make(serverVersion),
                }),
                DIGEST,
                "u-tom",
              );
            });
            file.text = file.text.replace("postgres:17", `postgres:${serverVersion}`);
            yield* start();
            file.text = "";
            workspaceFile = `[resource.db]\npreset = "postgres"\nimage = "postgres:${fileVersion}"\n`;
            const lines = yield* fromSession("start", "db", "--worktree");
            expect(lines[0]).toContain("@db · running");
            if (serverVersion !== fileVersion)
              expect(lines.join("\n")).toContain(
                `own database on the project server (postgres:${serverVersion}) · this worktree's file asks postgres:${fileVersion}`,
              );
            expect((yield* prepare()).env.MEND_DB_DATABASE).toBe(OWN);
            expect(sealant.specs.get(db.id)?.image).toBe(db.image);
          }),
      );
    }

    it.effect(
      "starts a newly appended worktree Postgres definition by creating its project server",
      () =>
        Effect.gen(function* () {
          yield* reset();
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`TRUNCATE resource_definitions CASCADE`;
            yield* sql`UPDATE agent_sessions SET sealant_workspace_id = 'ws-1' WHERE id = ${SESSION}`;
          });
          file.text = "";
          workspaceFile = '[resource.db]\npreset = "postgres"\nimage = "postgres:17"\n';
          const lines = yield* fromSession("start", "db", "--worktree");
          expect(lines[0]).toContain("@db · running");
          expect(lines.join("\n")).toContain("started the project server for it");
          expect((yield* prepare()).env.MEND_DB_DATABASE).toBe(OWN);
        }),
    );

    it.effect(
      "launch never starts a missing instance, adopts a file definition, or creates an own database",
      () =>
        Effect.gen(function* () {
          yield* reset();
          file.text +=
            '\n[resource.mail]\nimage = "axllent/mailpit:v1.21"\nports = { smtp = 1025 }';
          const answer = yield* prepare();
          expect(answer.env.MEND_DB_URL).toBe("postgres://postgres@db:5432/app");
          expect(sealant.calls).toEqual(["link ws-1 wt-res"]);
          expect(
            yield* Effect.flatMap(ResourcesRepo, (repo) => repo.byName(PROJECT, "mail")),
          ).toBeNull();
        }),
    );

    it.effect("wakes only idle-stopped instances, with their remembered spec", () =>
      Effect.gen(function* () {
        yield* reset();
        yield* start();
        yield* start("cache");
        const dbSpec = sealant.specs.get(db.id)!;
        sealant.instances.set(
          db.id,
          instanceOf(
            db.id,
            dbSpec,
            { kind: "stopped", at: new Date(), reason: { kind: "idle" } },
            { kind: "idle" },
          ),
        );
        const cacheSpec = sealant.specs.get(cache.id)!;
        const reason = { kind: "person" as const, by: "Maria" };
        sealant.instances.set(
          cache.id,
          instanceOf(cache.id, cacheSpec, { kind: "stopped", at: new Date(), reason }, reason),
        );
        file.text = file.text.replace('image = "postgres:17"', 'image = "postgres:18"');
        sealant.calls.length = 0;
        yield* prepare();
        expect(sealant.calls).toEqual(["link ws-1 wt-res", `up ${db.id} use`]);
        expect(sealant.specs.get(db.id)?.image).toBe(db.image);
      }),
    );

    it.effect("starts both non-Postgres levels explicitly and selects the worktree instance", () =>
      Effect.gen(function* () {
        yield* reset();
        yield* start("cache");
        const own = yield* start("cache", "worktree");
        expect(own.kind).toBe("started");
        expect(sealant.specs.get(`${cache.id}@${WORKTREE}`)?.worktreeKey).toBe(WORKTREE);
        const rows = yield* Effect.flatMap(ResourcesRepo, (repo) => repo.listForProject(PROJECT));
        expect(rows.filter((row) => row.spec.name === "cache")).toHaveLength(2);
        expect(restarted).toEqual([`${WORKTREE} u-tom`]);
      }),
    );

    it.effect(
      "requires restart for a differing definition and replaces it only when requested",
      () =>
        Effect.gen(function* () {
          yield* reset();
          file.text = file.text.replace('image = "postgres:17"', 'image = "postgres:18"');
          const refused = yield* start();
          expect(refused).toMatchObject({
            kind: "needs-restart",
            statusLine: "@db · project · definition differs from this worktree",
            hint: "mend resource start db --project --restart",
            worktrees: [{ id: WORKTREE, name: "wt-res" }],
          });
          expect(sealant.calls).toEqual([]);
          yield* start("db", "project", true);
          expect(sealant.specs.get(db.id)?.image).toContain("postgres:18@");
        }),
    );

    it.effect("requires restart independently for a changed worktree image", () =>
      Effect.gen(function* () {
        yield* reset();
        yield* start("cache", "worktree");
        file.text = file.text.replace('image = "redis:8"', 'image = "redis:9"');
        sealant.calls.length = 0;
        const answer = yield* start("cache", "worktree");
        expect(answer).toMatchObject({
          kind: "needs-restart",
          hint: "mend resource start cache --worktree --restart",
          worktrees: [{ id: WORKTREE, name: "wt-res" }],
        });
        expect(sealant.calls).toEqual([]);
        yield* start("cache", "worktree", true);
        expect(sealant.specs.get(`${cache.id}@${WORKTREE}`)?.image).toContain("redis:9@");
      }),
    );

    it.effect("refuses an invalid file even when an older instance is remembered", () =>
      Effect.gen(function* () {
        yield* reset();
        file.text = '[resource.db]\nimage = "postgres:17"\nports = { postgres = 70000 }';
        const answer = yield* fromSession("start", "db", "--project");
        expect(answer[0]).toContain("refused:");
        expect(sealant.calls).toEqual([]);
      }),
    );

    it.effect("allows off after the last remembered instance is removed", () =>
      Effect.gen(function* () {
        yield* reset();
        yield* Effect.flatMap(ResourcesRepo, (repo) => repo.removeInstance(cache.id, null));
        const answer = yield* Effect.flatMap(Resources, (actions) =>
          actions.use(awaitedProject, maria, WORKTREE, "cache", "off", clock),
        );
        expect(answer.mode).toBe("off");
      }),
    );

    it.effect("relinks every live workspace when a project resource is started", () =>
      Effect.gen(function* () {
        yield* reset();
        const other = SessionId.make("s-relink");
        const otherWorktree = WorktreeId.make("wt-relink");
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO worktrees(id, project_id, name, directory, branch, base_sha) VALUES (${otherWorktree}, ${PROJECT}, 'relink', 'relink', 'mend/relink', 'abc')`;
          const original = yield* (yield* SessionsRepo).byId(SESSION);
          yield* (yield* SessionsRepo).create({
            ...original,
            id: other,
            worktreeId: otherWorktree,
            worktree: "relink",
            branch: "mend/relink",
            baseRef: "main",
          });
          yield* sql`UPDATE agent_sessions SET status = 'running', sealant_workspace_id = CASE WHEN id = ${SESSION} THEN 'ws-first' ELSE 'ws-other' END WHERE id IN (${SESSION}, ${other})`;
        });
        yield* start();
        expect(sealant.calls).toContain("link ws-first wt-res");
        expect(sealant.calls).toContain("link ws-other wt-relink");
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE agent_sessions SET sealant_workspace_id = null, status = 'starting' WHERE id = ${SESSION}`;
          yield* sql`DELETE FROM agent_sessions WHERE id = ${other}`;
          yield* sql`DELETE FROM worktrees WHERE id = ${otherWorktree}`;
        });
      }),
    );

    it.effect("makes no Sealant call at launch for a worktree that binds no resource", () =>
      Effect.gen(function* () {
        yield* reset();
        const bare = WorktreeId.make("wt-binds-nothing");
        yield* Effect.addFinalizer(() =>
          Effect.orDie(
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`DELETE FROM worktrees WHERE id = ${bare}`;
            }),
          ),
        );
        const binds = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO worktrees(id, project_id, name, directory, branch, base_sha, uses_project_resources) VALUES (${bare}, ${PROJECT}, 'binds-nothing', 'binds-nothing', 'mend/binds-nothing', 'abc', false)`;
          const live = yield* ResourceRuntime;
          yield* live.prepare({
            projectId: PROJECT,
            worktreeId: bare,
            workspaceId: "ws-bare",
            launcher: "u-tom",
          });
          return {
            bare: yield* live.bindsAny(PROJECT, bare),
            bound: yield* live.bindsAny(PROJECT, WORKTREE),
          };
        });
        expect(binds).toEqual({ bare: false, bound: true });
        expect(sealant.calls).toEqual([]);
      }),
    );

    it.effect(
      "tells only sessions that now bind a resource they reach it at their next start, apart from failed links",
      () =>
        Effect.gen(function* () {
          yield* reset();
          const extra = [
            { session: "s-gains", worktree: "wt-gains", binds: true, workspace: "ws-gains" },
            { session: "s-bare", worktree: "wt-bare", binds: false, workspace: "ws-bare" },
            { session: "s-broken", worktree: "wt-broken", binds: true, workspace: "ws-broken" },
          ] as const;
          yield* Effect.addFinalizer(() =>
            Effect.orDie(
              Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                yield* sql`UPDATE agent_sessions SET sealant_workspace_id = null, status = 'starting' WHERE id = ${SESSION}`;
                for (const row of extra) {
                  yield* sql`DELETE FROM agent_sessions WHERE id = ${SessionId.make(row.session)}`;
                  yield* sql`DELETE FROM worktrees WHERE id = ${WorktreeId.make(row.worktree)}`;
                }
              }),
            ),
          );
          const labels = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const repo = yield* SessionsRepo;
            const original = yield* repo.byId(SESSION);
            for (const row of extra) {
              const worktreeId = WorktreeId.make(row.worktree);
              yield* sql`INSERT INTO worktrees(id, project_id, name, directory, branch, base_sha, uses_project_resources) VALUES (${worktreeId}, ${PROJECT}, ${row.worktree}, ${row.worktree}, ${`mend/${row.worktree}`}, 'abc', ${row.binds})`;
              yield* repo.create({
                ...original,
                id: SessionId.make(row.session),
                worktreeId,
                worktree: row.worktree,
                branch: `mend/${row.worktree}`,
                baseRef: "main",
              });
              yield* sql`UPDATE agent_sessions SET status = 'running', sealant_workspace_id = ${row.workspace} WHERE id = ${SessionId.make(row.session)}`;
            }
            yield* sql`UPDATE agent_sessions SET status = 'running', sealant_workspace_id = 'ws-linked' WHERE id = ${SESSION}`;
            const label = (id: string) =>
              repo
                .byId(SessionId.make(id))
                .pipe(Effect.map((session) => session.label ?? session.id));
            return { gains: yield* label("s-gains"), broken: yield* label("s-broken") };
          });
          sealant.linkRefusals.set("ws-gains", "workspace-without-resources");
          sealant.linkRefusals.set("ws-bare", "workspace-without-resources");
          sealant.linkRefusals.set("ws-broken", "scope-unavailable");
          const outcome = yield* Effect.flatMap(ResourceRuntime, (live) => live.relink(PROJECT));
          expect(outcome).toEqual({
            failed: [`could not link ${labels.broken}: refused: scope-unavailable`],
            atNextStart: [
              `${labels.gains} started without resources · it reaches them once it is stopped and started again`,
            ],
          });
          expect(sealant.calls.filter((call) => call.startsWith("link ")).toSorted()).toEqual([
            "link ws-bare wt-bare",
            "link ws-broken wt-broken",
            "link ws-gains wt-gains",
            "link ws-linked wt-res",
          ]);
        }),
    );

    it.effect(
      "uses a differing project Postgres server for its own database without replacing it",
      () =>
        Effect.gen(function* () {
          yield* reset();
          file.text = file.text.replace('image = "postgres:17"', 'image = "postgres:18"');
          const answer = yield* start("db", "worktree");
          expect(answer.kind === "started" && answer.message).toContain(
            "@db · own database on the project server (postgres:17) · this worktree's file asks postgres:18",
          );
          expect(sealant.specs.get(db.id)?.image).toBe(db.image);
          expect((yield* prepare()).env.MEND_DB_DATABASE).toBe(OWN);
          expect(
            (yield* Effect.flatMap(ResourcesRepo, (repo) => repo.listForProject(PROJECT))).filter(
              (row) => row.spec.name === "db",
            ),
          ).toHaveLength(1);
        }),
    );

    it.effect("creates the project server first when starting an own Postgres database", () =>
      Effect.gen(function* () {
        yield* reset();
        yield* Effect.flatMap(ResourcesRepo, (repo) => repo.removeInstance(db.id, null));
        const answer = yield* start("db", "worktree");
        expect(answer.kind === "started" && answer.message).toContain(
          "started the project server for it",
        );
        expect(sealant.calls.findIndex((line) => line.startsWith("up "))).toBeLessThan(
          sealant.calls.findIndex((line) => line.startsWith("exec ")),
        );
      }),
    );

    it.effect(
      "starts remembered state when the table is missing, and refuses an unknown name",
      () =>
        Effect.gen(function* () {
          yield* reset();
          file.text = "";
          expect(yield* start()).toMatchObject({
            kind: "started",
            message: "not in this worktree's .mend/mend.toml · started as it last ran",
          });
          expect(yield* fromSession("start", "missing", "--project")).toEqual([
            "refused: no [resource.missing] in this worktree's .mend/mend.toml",
          ]);
          expect(yield* fromSession("start", "db")).toEqual([
            "refused: choose a level: mend resource start db --project or --worktree",
          ]);
        }),
    );

    it.effect(
      "refuses use of a missing target, then switches, restarts Services and excludes the calling session",
      () =>
        Effect.gen(function* () {
          yield* reset();
          expect(yield* fromSession("use", "db", "worktree")).toEqual([
            "refused: @db · no own database yet · mend resource start db --worktree",
          ]);
          yield* start("db", "worktree");
          told.length = 0;
          restarted.length = 0;
          const answer = yield* fromSession("use", "db", "shared");
          expect(answer.join(" ")).toContain("Changed: MEND_DB_URL, MEND_DB_DATABASE.");
          expect(answer.join(" ")).toContain("Printing values does not update your shell.");
          expect(told).toEqual([{ message: answer[0], except: SESSION }]);
          expect(restarted).toEqual([`${WORKTREE} u-tom`]);
        }),
    );

    it.effect(
      "returns separate helper lines for starts and choices with switch notifications",
      () =>
        Effect.gen(function* () {
          yield* reset();
          const terminal =
            "the agent in other agent runs in a terminal, so Mend did not type this into it · pass it on or restart that session";
          tellFailures.push(terminal);
          const started = yield* fromSession("start", "db", "--worktree");
          expect(started).toHaveLength(3);
          expect(started[0]).toContain("running");
          expect(started[1]).toBe(told.at(-1)?.message);
          expect(started[2]).toBe(terminal);
          const selected = yield* fromSession("use", "db", "project");
          expect(selected).toEqual([told.at(-1)?.message, terminal]);
          expect([...started, ...selected].every((line) => !line.includes("\n"))).toBe(true);
        }),
    );

    it.effect(
      "resolves Service references and refuses missing or person-stopped dependencies",
      () =>
        Effect.gen(function* () {
          yield* reset();
          const resolved = yield* prepare([{ kind: "resource", name: "db", env: {} }], {
            DATABASE_URL: "${MEND_DB_URL}",
          });
          expect(resolved.env.DATABASE_URL).toBe("postgres://postgres@db:5432/app");
          yield* fromSession("use", "db", "off");
          expect((yield* prepare([{ kind: "resource", name: "db", env: {} }])).refusal).toBe(
            "process needs @db · @db is not running for this worktree · mend resource start db --project or --worktree",
          );
          yield* fromSession("use", "db", "project");
          yield* start();
          yield* Effect.flatMap(Resources, (actions) =>
            actions.stop(awaitedProject, maria, "db", { worktreeId: WORKTREE }, clock),
          );
          expect((yield* prepare([{ kind: "resource", name: "db", env: {} }])).refusal).toBe(
            "@db stopped by Tom",
          );
        }),
    );

    it.effect(
      "archives one instance, keeping identity, other instances and own database inventory",
      () =>
        Effect.gen(function* () {
          yield* reset();
          yield* start("cache", "worktree");
          const answer = yield* Effect.flatMap(Resources, (actions) =>
            actions.remove(awaitedProject, maria, "cache", {
              level: "worktree",
              worktreeId: WORKTREE,
            }),
          );
          expect(answer.statusLine).toBe("@cache · worktree · archived · volumes kept");
          expect(sealant.calls).toContain(`archive ${cache.id}@${WORKTREE}`);
          expect(
            yield* Effect.flatMap(ResourcesRepo, (repo) => repo.byName(PROJECT, "cache")),
          ).not.toBeNull();
        }),
    );

    const OTHER_WORKTREE = WorktreeId.make("wt-archive-b");
    const archiveDb = () =>
      Effect.flatMap(Resources, (actions) =>
        actions.remove(awaitedProject, maria, "db", {
          level: "project",
          worktreeId: WORKTREE,
        }),
      );
    const seedOwnDatabases = Effect.fn(function* () {
      yield* start("db", "worktree");
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO worktrees (id, project_id, name, directory, branch, base_sha)
        VALUES (${OTHER_WORKTREE}, ${PROJECT}, 'archive-b', 'archive-b', 'mend/archive-b', 'abc')
        ON CONFLICT (id) DO NOTHING`;
        yield* (yield* ResourceOwnDatabasesRepo).recordOwnDatabase(OTHER_WORKTREE, db.id, "empty");
      });
      sealant.calls.length = 0;
      sealant.commands.length = 0;
      sealant.linkRefusals.clear();
    });

    it.effect(
      "checks both own databases before archiving, removes their worktrees without a server, then archives the project",
      () =>
        Effect.gen(function* () {
          yield* reset();
          yield* seedOwnDatabases();
          expect((yield* archiveDb()).statusLine).toBe("@db · project · archived · volumes kept");
          for (const worktreeId of [WORKTREE, OTHER_WORKTREE]) {
            expect(yield* ownRows(worktreeId)).toEqual([
              expect.objectContaining({
                dumpName: expect.stringContaining(`${ownDatabaseName(worktreeId)}-removed-`),
                dumpAt: expect.any(Date),
                checkedAt: expect.any(Date),
                removedAt: null,
              }),
            ]);
          }
          const archiveIndex = sealant.calls.indexOf(`archive ${db.id}`);
          expect(
            sealant.calls.filter((call, i) => i < archiveIndex && call.includes("-removed-")),
          ).toHaveLength(2);
          expect(sealant.commands.some((argv) => argv[2]?.includes("drop database"))).toBe(false);
          sealant.calls.length = 0;
          const projectRow = yield* project();
          for (const worktreeId of [WORKTREE, OTHER_WORKTREE]) {
            const lines = yield* Effect.flatMap(ResourceRemoval, (removal) =>
              removal.worktree(projectRow, worktreeId),
            );
            expect(lines).toEqual([expect.stringContaining("saved when @db was archived")]);
            expect((yield* ownRows(worktreeId))[0]?.removedAt).toBeInstanceOf(Date);
          }
          expect(sealant.calls).toEqual([]);
          yield* Effect.flatMap(ResourceRemoval, (removal) => removal.project(projectRow));
          const archived = yield* Effect.flatMap(ResourceArchivesRepo, (repo) =>
            repo.byProject(PROJECT),
          );
          expect(archived?.complete).toBe(true);
        }),
    );

    it.effect(
      "refuses the archive if one own dump fails, names its worktree, and keeps the instance",
      () =>
        Effect.gen(function* () {
          yield* reset();
          yield* seedOwnDatabases();
          sealant.failDumpOf = ownDatabaseName(OTHER_WORKTREE);
          const result = yield* archiveDb().pipe(
            Effect.match({ onSuccess: () => "archived", onFailure: (error): unknown => error }),
          );
          expect(result).toMatchObject({
            message: expect.stringContaining(
              "@db · not archived · could not save the own databases of archive-b ·",
            ),
          });
          expect(sealant.calls).not.toContain(`archive ${db.id}`);
          expect(sealant.instances.get(db.id)?.state.kind).toBe("running");
          expect((yield* ownRows(OTHER_WORKTREE))[0]?.checkedAt).toBeNull();
          expect(
            yield* Effect.flatMap(ResourcesRepo, (repo) => repo.byName(PROJECT, "db")),
          ).not.toBeNull();
          sealant.failDumpOf = "";
          yield* archiveDb();
          expect((yield* ownRows(OTHER_WORKTREE))[0]?.checkedAt).toBeInstanceOf(Date);
        }),
    );

    it.effect.each(["idle", "person"] as const)(
      "starts a server stopped by %s to save the own databases for archive and says so",
      (kind) =>
        Effect.gen(function* () {
          yield* seedOwnDatabases();
          const instance = sealant.instances.get(db.id);
          if (instance === undefined) throw new Error("missing server");
          const reason = kind === "idle" ? { kind } : { kind, by: "Maria" };
          sealant.instances.set(db.id, {
            ...instance,
            state: { kind: "stopped", at: new Date(), reason },
            stopReason: reason,
          });
          expect((yield* archiveDb()).statusLine).toBe(
            "@db · project · archived · volumes kept · archive started its server",
          );
          expect(sealant.calls[0]).toBe(`up ${db.id} person`);
        }),
    );

    it.effect(
      "refuses to replace an archived server without saved dumps, naming every affected worktree",
      () =>
        Effect.gen(function* () {
          yield* reset();
          yield* seedOwnDatabases();
          const instance = sealant.instances.get(db.id);
          if (instance === undefined) throw new Error("missing server");
          sealant.instances.set(db.id, {
            ...instance,
            state: { kind: "archived", at: new Date() },
          });
          const result = yield* archiveDb().pipe(
            Effect.match({ onSuccess: () => "archived", onFailure: (error): unknown => error }),
          );
          expect(result).toMatchObject({
            message:
              "@db · not archived · could not save the own databases of archive-b, wt-res · server is archived · nothing archived or dropped · volumes kept",
          });
          expect(sealant.calls).toEqual([]);
          expect(sealant.commands).toEqual([]);
        }),
    );

    it.effect("archives without starting a server when there are no remaining own databases", () =>
      Effect.gen(function* () {
        yield* reset();
        yield* start();
        expect((yield* archiveDb()).statusLine).toBe("@db · project · archived · volumes kept");
        expect(sealant.calls.filter((call) => call.startsWith("exec "))).toEqual([]);
        yield* Effect.flatMap(ResourceOwnDatabasesRepo, (repo) =>
          repo.recordOwnDatabase(WORKTREE, db.id, "empty"),
        );
        yield* Effect.gen(function* () {
          const repo = yield* ResourcesRepo;
          const ownDatabases = yield* ResourceOwnDatabasesRepo;
          const at = new Date();
          yield* ownDatabases.reserveRemovalDump(
            WORKTREE,
            db.id,
            `${OWN}-removed-20261101T120000Z.dump`,
            at,
          );
          yield* ownDatabases.checkRemovalDump(WORKTREE, db.id, at);
          yield* ownDatabases.removeOwnDatabase(WORKTREE, db.id, at);
        });
        // Re-remember the server to exercise the already-removed inventory on a new archive.
        yield* Effect.flatMap(ResourcesRepo, (repo) =>
          repo.remember(PROJECT, db.id, null, db.spec, DIGEST, "u-tom"),
        );
        sealant.calls.length = 0;
        yield* archiveDb();
        expect(sealant.calls).toEqual([`archive ${db.id}`]);
      }),
    );

    it.effect.each([
      [
        { kind: "written", path: "mend.toml" },
        "@mail · added to mend.toml in wt-res · start it: mend resource start mail --project or --worktree",
      ],
      [
        { kind: "declared", path: ".mend/mend.toml" },
        "@mail · already declared in .mend/mend.toml",
      ],
      [
        { kind: "unparsed", path: "mend.toml", message: "mend.toml: invalid TOML" },
        "mend.toml: invalid TOML",
      ],
      [
        { kind: "unreachable", reason: "offline", table: "ignored" },
        "@mail · offline · add this table to .mend/mend.toml yourself:",
      ],
    ] satisfies ReadonlyArray<readonly [AppendResourceTableResult, string]>)(
      "helper add answers %# and never starts or remembers the definition",
      ([result, line]) =>
        Effect.gen(function* () {
          writeResult = result;
          const lines = yield* fromSession(
            "add",
            "mail",
            "--image",
            "axllent/mailpit:v1.21",
            "--port",
            "smtp=1025",
          );
          expect(lines[0]).toBe(line);
          expect(appended).toMatchObject({
            name: "mail",
            table: '[resource.mail]\nimage = "axllent/mailpit:v1.21"\nports = { smtp = 1025 }\n',
          });
          if (result.kind === "unreachable")
            expect(lines.slice(1).join("\n")).toBe(appended?.table.trimEnd());
          expect(sealant.calls).toEqual([]);
          expect(
            yield* Effect.flatMap(ResourcesRepo, (repo) => repo.byName(PROJECT, "mail")),
          ).toBeNull();
        }),
    );
    it.effect(
      "lists default-branch definitions even when the selected worktree lacks the table, and Start names that absence",
      () =>
        Effect.gen(function* () {
          yield* reset();
          defaultFile =
            '[resource.mail]\nimage = "axllent/mailpit:v1.21"\nports = { smtp = 1025 }\n';
          file.text = "";
          const page = yield* Effect.flatMap(ResourceDefinitions, (actions) =>
            actions.list(awaitedProject, maria, WORKTREE, clock, true),
          );
          expect(
            page.file.kind === "read" && page.file.tables.map((table) => table.spec.name),
          ).toEqual(["mail"]);
          expect(page.file.kind === "read" && page.file.worktreeId).toBeNull();
          expect(yield* fromSession("start", "mail", "--project")).toEqual([
            "refused: no [resource.mail] in this worktree's .mend/mend.toml",
          ]);
        }),
    );
    it.effect(
      "lists a running instance after its table is removed, independently of the default-branch definitions",
      () =>
        Effect.gen(function* () {
          yield* reset();
          yield* start("db");
          file.text = "";
          const page = yield* Effect.flatMap(ResourceDefinitions, (actions) =>
            actions.list(awaitedProject, maria, WORKTREE, clock, true),
          );
          expect(page.file.kind === "read" && page.file.tables).toEqual([]);
          expect(page.settings.find((entry) => entry.spec.name === "db")).toMatchObject({
            instance: "running",
            canRemove: true,
          });
        }),
    );
    it.effect("keeps malformed file source out of the status response", () =>
      Effect.gen(function* () {
        yield* reset();
        file.text = VERIFIER_FILE;
        const page = yield* Effect.flatMap(ResourceDefinitions, (actions) =>
          actions.list(awaitedProject, maria, WORKTREE, clock),
        );
        expect(page.file.kind).toBe("unparsed");
        expect(JSON.stringify(page)).not.toContain("fake-value-gate1201");
      }),
    );
    it.effect(
      "groups helper list definitions with their observations without a second not-started entry",
      () =>
        Effect.gen(function* () {
          yield* reset();
          yield* start("db");
          const lines = yield* fromSession("list");
          expect(lines.filter((line) => line.startsWith("@db"))).toHaveLength(1);
          expect(lines.find((line) => line.startsWith("@db"))).not.toContain("not started");
          expect(lines.find((line) => line.startsWith("  @db"))).toContain("running");
          file.text +=
            '\n[resource.mail]\nimage = "axllent/mailpit:v1.21"\nports = { smtp = 1025 }\n';
          expect((yield* fromSession("list")).find((line) => line.startsWith("@mail"))).toContain(
            "not started",
          );
        }),
    );
    it.effect.each([null, "shared control is off", ""])(
      "tells live conversation agents, reports terminal agents and preserves refusal reasons (%s)",
      (refusal) =>
        Effect.gen(function* () {
          const other = SessionId.make("s-other-agent");
          const shell = SessionId.make("s-shell-only");
          const sent: Array<{ sessionId: SessionId; sender: string; message: string }> = [];
          yield* Effect.gen(function* () {
            const sessions = yield* SessionsRepo;
            const sessionLifecycle = yield* SessionLifecycleRepo;
            const sql = yield* SqlClient.SqlClient;
            yield* sql`DELETE FROM agent_sessions WHERE project_id = ${PROJECT} AND id <> ${SESSION}`;
            const original = yield* sessions.byId(SESSION);
            yield* (yield* SessionProcessesRepo).create({
              sessionId: SESSION,
              sealantWorkspaceId: SealantWorkspaceId.make("ws-original"),
              sealantSessionId: null,
              kind: "agent-protocol",
              label: "current agent",
              argv: ["codex"],
            });
            for (const [id, label, kind] of [
              [other, "other agent", "agent-protocol"],
              [SessionId.make("s-terminal"), "terminal agent", "agent-pty"],
              [SessionId.make("s-stopped"), "stopped agent", "agent-protocol"],
              [SessionId.make("s-exited"), "exited agent", "agent-pty"],
              [shell, "shell only", "shell"],
            ] as const) {
              yield* sessions.create({
                ...original,
                id,
                label,
                baseRef: original.baseRef ?? "main",
              });
              yield* sessionLifecycle.setStatus(
                id,
                id === "s-stopped" ? "stopped" : "running",
                SessionStatus.literals,
              );
              const process = yield* (yield* SessionProcessesRepo).create({
                sessionId: id,
                sealantWorkspaceId: SealantWorkspaceId.make(`ws-${id}`),
                sealantSessionId: null,
                kind,
                label,
                argv: ["codex"],
              });
              if (id === "s-exited")
                yield* (yield* SessionProcessesRepo).markExited(process.id, "exited", 0);
            }
            yield* sessionLifecycle.setStatus(SESSION, "running", SessionStatus.literals);
            const live = WorktreeServiceRestarts.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.mock(ServiceActions, {}),
                  Layer.mock(ConversationActions, {
                    sendMessage: (input) =>
                      Effect.gen(function* () {
                        sent.push({
                          sessionId: input.sessionId,
                          sender: input.sender,
                          message: input.input,
                        });
                        if (refusal === null)
                          return {
                            _tag: "Turn" as const,
                            messageId: SessionMessageId.make(
                              "6dd5c2a6-0a8c-4980-8b24-bfb298ecf18f",
                            ),
                            explanation: "queued",
                            turn: new AgentTurn({
                              id: AgentTurnId.make("resource-switch-turn"),
                              sessionId: input.sessionId,
                              processId: SessionProcessId.make("resource-agent"),
                              ordinal: 0,
                              author: input.sender,
                              input: input.input,
                              status: "queued",
                              providerTurnId: null,
                              error: null,
                              usage: null,
                              createdAt: new Date(),
                              startedAt: null,
                              endedAt: null,
                            }),
                          };
                        return yield* new SessionTurnRefusedError({
                          sessionId: input.sessionId,
                          message: refusal,
                        });
                      }),
                  }),
                ),
              ),
            );
            const failed = yield* Effect.flatMap(WorktreeServiceRestarts, (service) =>
              service.tell(WORKTREE, "u-tom", "switch message", SESSION),
            ).pipe(Effect.provide(live));
            expect(failed).toEqual(
              expect.arrayContaining([
                "the agent in terminal agent runs in a terminal, so Mend did not type this into it · pass it on or restart that session",
                ...(refusal === null
                  ? []
                  : [
                      `could not tell the agent in other agent: ${refusal || "SessionTurnRefusedError"}`,
                    ]),
              ]),
            );
            expect(failed).toHaveLength(refusal === null ? 1 : 2);
          });
          expect(sent).toEqual([{ sessionId: other, sender: "u-tom", message: "switch message" }]);
        }),
    );
  });
});
