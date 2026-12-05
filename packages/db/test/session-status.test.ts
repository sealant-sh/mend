import { PgClient } from "@effect/sql-pg";
import { ProjectId, SessionId, Sha, WorktreeId } from "@mend/domain";
import { SessionStatus } from "@mend/domain/workbench";
import { Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MendDBLive } from "../src/client.ts";
import { migrations } from "../src/migrations.ts";
import { SessionReposLayer } from "../src/repos/agent-sessions/index.ts";
import { SessionLifecycleRepo } from "../src/repos/agent-sessions/session-lifecycle.ts";
import { SessionsRepo } from "../src/repos/agent-sessions/sessions.ts";
import { postgresTestConfig } from "./postgres.ts";

/** Runs in a throwaway PostgreSQL database. See postgresTestConfig for local opt-out. */
const postgres = postgresTestConfig();
const SCRATCH_DB = `mend_session_status_test_${process.pid}_${Date.now()}`;
const scratchUrl = (() => {
  const url = new URL(postgres.adminUrl);
  url.pathname = `/${SCRATCH_DB}`;
  return url.toString();
})();
const adminLayer = PgClient.layer({ url: Redacted.make(postgres.adminUrl) });
const reposLayer = SessionReposLayer.pipe(
  Layer.provideMerge(
    MendDBLive.pipe(Layer.provideMerge(PgClient.layer({ url: Redacted.make(scratchUrl) }))),
  ),
);

const withAdmin = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(adminLayer), Effect.scoped));
const run = <A, E>(
  effect: Effect.Effect<A, E, SessionsRepo | SessionLifecycleRepo | SqlClient.SqlClient>,
) => Effect.runPromise(effect.pipe(Effect.provide(reposLayer), Effect.scoped));

const PROJECT = ProjectId.make("p-web");
const WORKTREE = WorktreeId.make("wt-1");
let next = 0;

/** A fresh session, moved to `status` as a seed. */
const seeded = (status: SessionStatus) =>
  Effect.gen(function* () {
    const sessions = yield* SessionsRepo;
    const sessionLifecycle = yield* SessionLifecycleRepo;
    const id = SessionId.make(`s-status-${next++}`);
    yield* sessions.create({
      id,
      projectId: PROJECT,
      worktreeId: WORKTREE,
      harness: "claude",
      label: null,
      worktree: "wt-1",
      branch: "mend/wt-1",
      baseSha: Sha.make("abc"),
      baseRef: "main",
      contextSnapshotId: null,
      ownerUserId: "alice",
      origin: "mend",
    });
    yield* sessionLifecycle.setStatus(id, status, SessionStatus.literals);
    return id;
  });

describe.skipIf(postgres.skip)(
  "a session's status moves only from the status its writer read",
  () => {
    beforeAll(async () => {
      await withAdmin(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql.unsafe(`CREATE DATABASE ${SCRATCH_DB}`);
        }),
      );
      await run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const ordered = Object.entries(migrations).toSorted(([a], [b]) => a.localeCompare(b));
          yield* Effect.forEach(ordered, ([, migration]) => migration, { discard: true });
          yield* sql`
          INSERT INTO "user" ("id", "name", "email", "createdAt")
          VALUES ('alice', 'Alice', 'alice@example.com', '2026-01-01T00:00:00Z')`;
          yield* sql`
          INSERT INTO projects (id, name, store_path, default_branch, organization_id)
          VALUES (${PROJECT}, 'web', '/store/p-web/repo.git', 'main',
                  (SELECT id FROM organizations LIMIT 1))`;
          yield* sql`
          INSERT INTO worktrees (id, project_id, name, directory, branch, base_sha)
          VALUES (${WORKTREE}, ${PROJECT}, 'wt-1', 'wt-1', 'mend/wt-1', 'abc')`;
        }),
      );
    });

    afterAll(async () => {
      await withAdmin(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql.unsafe(`DROP DATABASE IF EXISTS ${SCRATCH_DB} WITH (FORCE)`);
        }),
      );
    });

    it("moves a session from the status the writer read, and says so", async () => {
      const after = await run(
        Effect.gen(function* () {
          const sessionLifecycle = yield* SessionLifecycleRepo;
          const sessions = yield* SessionsRepo;
          const id = yield* seeded("running");
          const moved = yield* sessionLifecycle.setStatus(id, "idle", ["running"]);
          return { moved, status: (yield* sessions.byId(id)).status };
        }),
      );
      expect(after).toEqual({ moved: true, status: "idle" });
    });

    it("never writes a live status over a session a settle ended after the writer read it", async () => {
      const after = await run(
        Effect.gen(function* () {
          const sessions = yield* SessionsRepo;
          const sessionLifecycle = yield* SessionLifecycleRepo;
          const id = yield* seeded("running");
          // The writer read `running`; a stop settled the session before its write landed.
          const read = (yield* sessions.byId(id)).status;
          yield* sessionLifecycle.settle(id, "stopped", "stopped by its owner");
          const moved = yield* sessionLifecycle.setStatus(id, "waiting", [read]);
          const row = yield* sessions.byId(id);
          return { moved, status: row.status, summary: row.summary };
        }),
      );
      expect(after).toEqual({ moved: false, status: "stopped", summary: "stopped by its owner" });
    });

    it("never moves a newer transition back to an older one", async () => {
      const after = await run(
        Effect.gen(function* () {
          const sessionLifecycle = yield* SessionLifecycleRepo;
          const sessions = yield* SessionsRepo;
          const id = yield* seeded("starting");
          // Two writers read `starting`: the newer one landed first.
          yield* sessionLifecycle.setStatus(id, "stopping", ["starting"]);
          const moved = yield* sessionLifecycle.setStatus(id, "running", ["starting"]);
          return { moved, status: (yield* sessions.byId(id)).status };
        }),
      );
      expect(after).toEqual({ moved: false, status: "stopping" });
    });

    it("moves nothing when no status is named", async () => {
      const after = await run(
        Effect.gen(function* () {
          const sessionLifecycle = yield* SessionLifecycleRepo;
          const sessions = yield* SessionsRepo;
          const id = yield* seeded("running");
          const moved = yield* sessionLifecycle.setStatus(id, "failed", []);
          return { moved, status: (yield* sessions.byId(id)).status };
        }),
      );
      expect(after).toEqual({ moved: false, status: "running" });
    });
  },
);
