import { PgClient } from "@effect/sql-pg";
import { ProjectId, ProjectRepositoryId, SessionId, Sha, WorktreeId } from "@mend/domain";
import { Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MendDB } from "../src/client.ts";
import { migrations } from "../src/migrations.ts";
import { SessionsRepo } from "../src/repos/agent-sessions/index.ts";
import { StoreRefsRepo } from "../src/repos/store-refs.ts";
import { WorktreesRepo } from "../src/repos/worktrees.ts";
import { postgresTestConfig } from "./postgres.ts";

/** An install with rows from before migration 0261, upgraded. In a throwaway database. */
const postgres = postgresTestConfig();
const DATABASE = `mend_worktree_set_roots_upgrade_${process.pid}_${Date.now()}`;
const url = new URL(postgres.adminUrl);
url.pathname = `/${DATABASE}`;
const admin = PgClient.layer({ url: Redacted.make(postgres.adminUrl) });
const scratch = PgClient.layer({
  url: Redacted.make(url.toString()),
  transformResultNames: Str.snakeToCamel,
  transformQueryNames: Str.camelToSnake,
});
const repos = Layer.mergeAll(WorktreesRepo.layer, SessionsRepo.layer, StoreRefsRepo.layer).pipe(
  Layer.provideMerge(MendDB.layer.pipe(Layer.provideMerge(scratch))),
);
const manage = (statement: string) =>
  Effect.runPromise(
    Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(statement)).pipe(
      Effect.provide(admin),
      Effect.scoped,
    ),
  );
const run = <A, E>(
  effect: Effect.Effect<A, E, WorktreesRepo | SessionsRepo | StoreRefsRepo | SqlClient.SqlClient>,
) => Effect.runPromise(effect.pipe(Effect.provide(repos), Effect.scoped));

const UPGRADE = "0261_worktree_set_roots";
const migrate = (included: (name: string) => boolean) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.withTransaction(
      Effect.forEach(
        Object.entries(migrations)
          .filter(([name]) => included(name))
          .toSorted(([a], [b]) => a.localeCompare(b)),
        ([, migration]) => migration,
        { discard: true },
      ),
    ),
  );

const BASE = Sha.make("a".repeat(40));
const TIP = "b".repeat(40);
const ref = (name: string) => `refs/heads/mend/${name}`;

describe.skipIf(postgres.skip)("an install upgraded across migration 0261", () => {
  beforeAll(async () => {
    await manage(`CREATE DATABASE ${DATABASE}`);
    await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* migrate((name) => name < UPGRADE);
        for (const project of ["shop", "docs"]) {
          yield* sql`INSERT INTO projects (id, name, organization_id, store_path, default_branch)
            VALUES (${project}, ${project}, (SELECT id FROM organizations LIMIT 1),
              ${`/store/${project}/repo.git`}, 'main')`;
          yield* sql`INSERT INTO worktrees
              (id, project_id, name, directory, branch, base_sha, base_ref)
            VALUES (${`${project}-fix`}, ${project}, 'fix', 'fix', 'mend/fix', ${BASE}, 'main')`;
          yield* sql`INSERT INTO agent_sessions (id, project_id, worktree_id, harness, worktree,
              branch, base_sha, status, owner_user_id)
            VALUES (${`${project}-session`}, ${project}, ${`${project}-fix`}, 'codex', 'fix',
              'mend/fix', ${BASE}, 'stopped', 'dana')`;
          // The same branch name in two projects: each project's own ref.
          yield* sql`INSERT INTO store_refs (project_id, name, sha, version)
            VALUES (${project}, ${ref("fix")}, ${project === "shop" ? TIP : BASE}, 3)`;
        }
        yield* migrate((name) => name >= UPGRADE);
      }),
    );
  }, 60_000);
  afterAll(() => manage(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`));

  it("keeps every ref under its project's first repository, at its version", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const refs = yield* StoreRefsRepo;
        const moved = yield* refs.set(
          ProjectRepositoryId.make("shop"),
          ref("fix"),
          BASE,
          (yield* refs.get(ProjectRepositoryId.make("shop"), ref("fix")))?.version ?? null,
        );
        return {
          moved: moved.version,
          docs: yield* refs.get(ProjectRepositoryId.make("docs"), ref("fix")),
          ofWorktree: yield* refs.ofWorktree(WorktreeId.make("shop-fix")),
        };
      }),
    );
    expect(seen.moved).toBe(4);
    expect(seen.docs).toMatchObject({ sha: BASE, version: 3 });
    expect(seen.ofWorktree).toEqual({ repositoryId: "shop", refs: { [ref("fix")]: BASE } });
  });

  it("leaves worktrees and sessions with the layout of one repository", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const worktrees = yield* WorktreesRepo;
        return {
          listed: (yield* worktrees.listForProject(ProjectId.make("shop"))).map(({ id }) => id),
          checkouts: yield* worktrees.checkoutsOf(WorktreeId.make("shop-fix")),
          session: yield* (yield* SessionsRepo).byId(SessionId.make("shop-session")),
        };
      }),
    );
    expect(seen.listed).toEqual(["shop-fix"]);
    expect(seen.checkouts.rootId).toBeNull();
    expect(seen.checkouts.checkouts.map(({ repository }) => repository.id)).toEqual(["shop"]);
    expect(seen.session).toMatchObject({ worktreeId: "shop-fix", rootWorktreeId: null });
  });

  it("still takes a ref from a server that knows no repositories", async () => {
    const kept = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO store_refs (project_id, name, sha, version)
          VALUES ('docs', ${ref("older")}, ${TIP}, 1)`;
        return yield* (yield* StoreRefsRepo).get(ProjectRepositoryId.make("docs"), ref("older"));
      }),
    );
    expect(kept?.sha).toBe(TIP);
  });
});
