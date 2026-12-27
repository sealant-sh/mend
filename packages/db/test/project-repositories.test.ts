import { PgClient } from "@effect/sql-pg";
import { ProjectId, ProjectRepositoryId, Sha, WorktreeId } from "@mend/domain";
import { STANDARD_PROJECT_ACCESS_POLICY } from "@mend/domain/workbench";
import { Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MendDB } from "../src/client.ts";
import { migrations } from "../src/migrations.ts";
import { ProjectRepositories } from "../src/repos/project-repositories.ts";
import {
  ProjectReposLayer,
  ProjectSettingsRepo,
  ProjectsRepo,
} from "../src/repos/projects/index.ts";
import { type FencedRow, RemovalFencesRepo } from "../src/repos/removal-fences.ts";
import { WorktreeSets } from "../src/repos/worktree-sets.ts";
import { accessPolicyPin, WorktreesRepo } from "../src/repos/worktrees.ts";
import { postgresTestConfig } from "./postgres.ts";

/** Runs in a throwaway PostgreSQL database. See postgresTestConfig for local opt-out. */
const postgres = postgresTestConfig();
const DATABASE = `mend_project_repositories_test_${process.pid}_${Date.now()}`;
const url = new URL(postgres.adminUrl);
url.pathname = `/${DATABASE}`;
const admin = PgClient.layer({ url: Redacted.make(postgres.adminUrl) });
const scratch = PgClient.layer({
  url: Redacted.make(url.toString()),
  transformResultNames: Str.snakeToCamel,
  transformQueryNames: Str.camelToSnake,
});
const repos = Layer.mergeAll(
  ProjectReposLayer,
  ProjectRepositories.layer,
  WorktreesRepo.layer,
  WorktreeSets.layer,
  RemovalFencesRepo.layer,
).pipe(Layer.provideMerge(MendDB.layer.pipe(Layer.provideMerge(scratch))));

const manage = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(admin), Effect.scoped));
const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | ProjectsRepo
    | ProjectSettingsRepo
    | ProjectRepositories
    | WorktreesRepo
    | WorktreeSets
    | RemovalFencesRepo
    | SqlClient.SqlClient
  >,
) => Effect.runPromise(effect.pipe(Effect.provide(repos), Effect.scoped));

const ORDERED = Object.entries(migrations).toSorted(([a], [b]) => a.localeCompare(b));
const NAME = "0259_project_repositories";
const migrate = (wanted: (name: string) => boolean) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.withTransaction(
      Effect.forEach(
        ORDERED.filter(([name]) => wanted(name)),
        ([, migration]) => migration,
        { discard: true },
      ),
    );
  });

const BASE = Sha.make("a".repeat(40));
const API = ProjectId.make("proj-api");
const GONE = ProjectId.make("proj-gone");
const SCRATCH = ProjectId.make("proj-scratch");
const API_WORKTREE = WorktreeId.make("wt-fix-login");

const insertProject = (id: string, name: string, origin: string | null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO projects (id, name, organization_id, origin_url, store_path,
        default_branch, adopted_sha, git_auth_mode, install_command)
      VALUES (${id}, ${name}, (SELECT id FROM organizations LIMIT 1), ${origin},
        ${`/store/${id}/repo.git`}, 'trunk', ${BASE}, 'bridge', 'pnpm install')`;
  });
/** Rows as a server that knows no sets writes them. */
const insertWorktree = (id: string, projectId: string, name: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO worktrees (id, project_id, name, directory, branch, base_sha)
      VALUES (${id}, ${projectId}, ${name}, ${id}, ${`mend/${name}`}, ${BASE})`;
    yield* sql`INSERT INTO agent_sessions
        (id, project_id, worktree_id, harness, worktree, branch, base_sha, status, owner_user_id)
      VALUES (${`s-${id}`}, ${projectId}, ${id}, 'codex', ${id}, ${`mend/${name}`}, ${BASE},
        'completed', 'dana')`;
    for (const ordinal of [0, 1])
      yield* sql`INSERT INTO checkpoints (id, worktree_id, session_id, ordinal, ref, sha, trigger)
        VALUES (${`c-${id}-${ordinal}`}, ${id}, ${`s-${id}`}, ${ordinal}, 'ref', ${BASE},
          'user-mark')`;
  });
const placed = (worktreeId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [session] = yield* sql<{ readonly set: string; readonly worktree: string }>`
      SELECT worktree_set_id AS set, worktree_id AS worktree FROM agent_sessions
      WHERE worktree_id = ${worktreeId}`;
    const checkpoints = yield* sql<{ readonly setOrdinal: number }>`
      SELECT set_ordinal FROM checkpoints WHERE worktree_id = ${worktreeId} ORDER BY ordinal`;
    const [worktree] = yield* sql<{ readonly setId: string; readonly repositoryId: string }>`
      SELECT set_id, repository_id FROM worktrees WHERE id = ${worktreeId}`;
    return { session, worktree, setOrdinals: checkpoints.map((row) => row.setOrdinal) };
  });

describe.skipIf(postgres.skip)("a project's repositories and worktree sets", () => {
  beforeAll(async () => {
    await manage(
      Effect.gen(function* () {
        yield* (yield* SqlClient.SqlClient).unsafe(`CREATE DATABASE ${DATABASE}`);
      }),
    );
    await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* migrate((name) => name < NAME);
        yield* insertProject(API, "The API", "git@github.com:acme/API Server.git/");
        yield* insertProject(GONE, "gone", "https://github.com/acme/gone.git");
        yield* insertProject(SCRATCH, "Σ", null);
        yield* insertWorktree(API_WORKTREE, API, "fix-login");
        yield* sql`UPDATE worktrees SET access_policy = ${JSON.stringify({
          ...STANDARD_PROJECT_ACCESS_POLICY,
          policyHash: "sha256:before",
          pinnedAt: "2026-12-01T00:00:00.000Z",
        })}::jsonb WHERE id = ${API_WORKTREE}`;
        yield* sql`UPDATE projects SET removal_phase = 'removed', removal_id = 'r',
          removal_since = now(), removed_at = now() WHERE id = ${GONE}`;
        yield* migrate((name) => name >= NAME);
      }),
    );
  }, 60_000);
  afterAll(async () => {
    await manage(
      Effect.gen(function* () {
        yield* (yield* SqlClient.SqlClient).unsafe(`DROP DATABASE ${DATABASE} WITH (FORCE)`);
      }),
    );
  });

  it("gives every project an upgrade finds, removed ones included, its repository where it stands", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const repositories = yield* ProjectRepositories;
        return {
          first: yield* repositories.firstOf(API),
          each: yield* repositories.firstOfEach([API, GONE, SCRATCH]),
          removed: yield* Effect.flip(repositories.firstOf(GONE)),
        };
      }),
    );
    expect(seen.first).toMatchObject({
      id: API,
      projectId: API,
      name: "api-server",
      storePath: "/store/proj-api/repo.git",
      defaultBranch: "trunk",
      adoptedSha: BASE,
      gitAuthMode: "bridge",
      installCommand: "pnpm install",
      position: 0,
    });
    expect([...seen.each.values()].map((repository) => repository.name).toSorted()).toEqual([
      "api-server",
      "gone",
      "repository",
    ]);
    expect(seen.removed._tag).toBe("ProjectNotFoundError");
  });

  it("gives every worktree an upgrade finds a set of its own, with its session and checkpoints in it", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const sets = yield* WorktreeSets;
        return { set: yield* sets.ofWorktree(API_WORKTREE), rows: yield* placed(API_WORKTREE) };
      }),
    );
    expect(seen.set).toMatchObject({
      id: API_WORKTREE,
      projectId: API,
      name: "fix-login",
      changeOwnerUserId: "dana",
      accessPolicy: { policyHash: "sha256:before" },
    });
    expect(seen.rows).toEqual({
      session: { set: API_WORKTREE, worktree: API_WORKTREE },
      worktree: { setId: API_WORKTREE, repositoryId: API },
      setOrdinals: [0, 1],
    });
  });

  it("takes rows from a server that knows no repositories or sets", async () => {
    const seen = await run(
      Effect.gen(function* () {
        yield* insertProject("proj-late", "late", "ssh://git@host.example/team/late");
        yield* insertWorktree("wt-late", "proj-late", "late-work");
        const repository = yield* (yield* ProjectRepositories).firstOf(ProjectId.make("proj-late"));
        const set = yield* (yield* WorktreeSets).ofWorktree(WorktreeId.make("wt-late"));
        return { repository, set, rows: yield* placed("wt-late") };
      }),
    );
    expect(seen.repository).toMatchObject({ id: "proj-late", name: "late" });
    expect(seen.set).toMatchObject({ name: "late-work", changeOwnerUserId: "dana" });
    expect(seen.rows).toEqual({
      session: { set: "wt-late", worktree: "wt-late" },
      worktree: { setId: "wt-late", repositoryId: "proj-late" },
      setOrdinals: [0, 1],
    });
  });

  it("writes git access and the install command to the repository and the project alike", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const settings = yield* ProjectSettingsRepo;
        yield* settings.setGitAuthMode(API, "mend-key");
        yield* settings.setInstallCommand(API, "make deps");
        return {
          repository: yield* (yield* ProjectRepositories).firstOf(API),
          project: yield* (yield* ProjectsRepo).byId(API),
        };
      }),
    );
    expect(seen.repository).toMatchObject({ gitAuthMode: "mend-key", installCommand: "make deps" });
    expect(seen.project).toMatchObject({ gitAuthMode: "mend-key", installCommand: "make deps" });
  });

  it("holds a name to one worktree of the project, and frees it with the worktree", async () => {
    const id = WorktreeId.make("wt-named");
    const create = (worktreeId: string) =>
      Effect.flatMap(WorktreesRepo, (worktrees) =>
        worktrees.create({
          id: WorktreeId.make(worktreeId),
          projectId: API,
          name: "named",
          directory: worktreeId,
          branch: `mend/${worktreeId}`,
          baseSha: BASE,
          baseRef: "trunk",
          handoff: null,
        }),
      );
    const seen = await run(
      Effect.gen(function* () {
        const worktrees = yield* WorktreesRepo;
        yield* create(id);
        const taken = yield* Effect.flip(create("wt-named-2"));
        const found = yield* worktrees.byName(API, "named");
        yield* worktrees.remove(id);
        const again = yield* create("wt-named-3");
        return { taken: taken.key, found: found?.id, again: again.id };
      }),
    );
    expect(seen).toEqual({ taken: "name", found: id, again: "wt-named-3" });
  });

  it("re-pins the set and its worktree together", async () => {
    const pin = accessPolicyPin(
      STANDARD_PROJECT_ACCESS_POLICY.rules,
      STANDARD_PROJECT_ACCESS_POLICY.source,
      new Date("2026-12-27T00:00:00.000Z"),
    );
    const seen = await run(
      Effect.gen(function* () {
        const sets = yield* WorktreeSets;
        const before = yield* sets.ofWorktree(API_WORKTREE);
        if (before === null) return null;
        yield* sets.setAccessPolicy(before.id, pin);
        return {
          set: yield* sets.ofWorktree(API_WORKTREE),
          worktree: yield* (yield* WorktreesRepo).byId(API_WORKTREE),
        };
      }),
    );
    expect(seen?.set?.accessPolicy).toEqual(pin);
    expect(seen?.worktree.accessPolicy).toEqual(pin);
  });

  it("keeps a project's repositories in order, one per name, with the first mirrored on the project", async () => {
    const project = ProjectId.make("proj-several");
    const first = ProjectRepositoryId.make(project);
    const adding = (id: string, name: string) => ({
      id: ProjectRepositoryId.make(id),
      projectId: project,
      name,
      originUrl: `https://gitlab.example/acme/${name}.git`,
      storePath: `/store/proj-several/repositories/${id}/repo.git`,
      defaultBranch: "main",
      adoptedSha: BASE,
      gitAuthMode: "mend-key" as const,
      installCommand: "cargo fetch",
    });
    const seen = await run(
      Effect.gen(function* () {
        const repositories = yield* ProjectRepositories;
        const projects = yield* ProjectsRepo;
        yield* insertProject(project, "several", "https://github.com/acme/api.git");
        yield* insertWorktree("wt-several", project, "work");
        const only = yield* repositories.remove(project, first);
        const web = yield* repositories.add(adding("r-web", "web"));
        const sdk = yield* repositories.add(adding("r-sdk", "sdk"));
        const taken = yield* Effect.flip(repositories.add(adding("r-web-2", "web")));
        const renamedOver = yield* Effect.flip(
          repositories.update(project, sdk.id, { name: "web" }),
        );
        const use = yield* repositories.useOf(project);
        // A later repository's settings are its own; the first one's are the project's too.
        yield* repositories.update(project, web.id, { defaultBranch: "next" });
        const branchBefore = (yield* projects.byId(project)).defaultBranch;
        yield* repositories.update(project, first, { defaultBranch: "stable" });
        const branchAfter = (yield* projects.byId(project)).defaultBranch;
        yield* (yield* WorktreesRepo).remove(WorktreeId.make("wt-several"));
        const removed = yield* repositories.remove(project, first);
        yield* insertWorktree("wt-after", project, "after");
        return {
          only,
          taken: taken._tag,
          renamedOver: renamedOver._tag,
          use: [...use],
          branchBefore,
          branchAfter,
          removed,
          left: (yield* repositories.listOf(project)).map(({ name }) => name),
          mirrored: yield* projects.byId(project),
          checkouts: (yield* (yield* WorktreesRepo).listForRepository(web.id)).map(({ id }) => id),
          elsewhere: yield* repositories.update(API, web.id, { name: "mine" }),
        };
      }),
    );
    expect(seen).toMatchObject({
      only: false,
      taken: "RepositoryNameTakenError",
      renamedOver: "RepositoryNameTakenError",
      use: [[first, { worktrees: 1, sessions: 1 }]],
      branchBefore: "trunk",
      branchAfter: "stable",
      removed: true,
      left: ["web", "sdk"],
      mirrored: {
        originUrl: "https://gitlab.example/acme/web.git",
        storePath: "/store/proj-several/repositories/r-web/repo.git",
        defaultBranch: "next",
        gitAuthMode: "mend-key",
        installCommand: "cargo fetch",
      },
      checkouts: ["wt-after"],
      elsewhere: null,
    });
  });

  it("shows a removal's mark on the set while the removal holds its worktree", async () => {
    const row: FencedRow = { kind: "worktree", id: API_WORKTREE };
    const mark = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const [found] = yield* sql<{ readonly phase: string | null }>`
        SELECT removal_phase AS phase FROM worktree_sets WHERE id = ${API_WORKTREE}`;
      return found?.phase;
    });
    const seen = await run(
      Effect.gen(function* () {
        const fences = yield* RemovalFencesRepo;
        const taken = yield* fences.take(row);
        if (taken._tag !== "held") return null;
        const during = yield* mark;
        yield* fences.release(row, taken.id);
        return { during, after: yield* mark };
      }),
    );
    expect(seen).toEqual({ during: "checking", after: null });
  });
});
