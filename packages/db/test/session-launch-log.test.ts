import { PgClient } from "@effect/sql-pg";
import { ProjectId, SessionId, Sha, WorktreeId } from "@mend/domain";
import {
  LAUNCH_LOG_MAX_ENTRIES,
  launchLogBuildStep,
  launchLogFailed,
  launchLogStarted,
  SessionStatus,
} from "@mend/domain/workbench";
import { Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MendDB } from "../src/client.ts";
import { migrations } from "../src/migrations.ts";
import { SessionReposLayer } from "../src/repos/agent-sessions/index.ts";
import { SessionLaunchRecordsRepo } from "../src/repos/agent-sessions/session-launch-records.ts";
import { SessionLifecycleRepo } from "../src/repos/agent-sessions/session-lifecycle.ts";
import { SessionsRepo } from "../src/repos/agent-sessions/sessions.ts";
import { postgresTestConfig } from "./postgres.ts";

const postgres = postgresTestConfig();
const SCRATCH_DB = `mend_launch_log_test_${process.pid}_${Date.now()}`;
const scratchUrl = new URL(postgres.adminUrl);
scratchUrl.pathname = `/${SCRATCH_DB}`;
const adminLayer = PgClient.layer({ url: Redacted.make(postgres.adminUrl) });
const reposLayer = SessionReposLayer.pipe(
  Layer.provideMerge(
    MendDB.layer.pipe(
      Layer.provideMerge(PgClient.layer({ url: Redacted.make(scratchUrl.toString()) })),
    ),
  ),
);

type Repos = SessionsRepo | SessionLifecycleRepo | SessionLaunchRecordsRepo | SqlClient.SqlClient;
const withAdmin = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(adminLayer), Effect.scoped));
const run = <A, E>(effect: Effect.Effect<A, E, Repos>) =>
  Effect.runPromise(effect.pipe(Effect.provide(reposLayer), Effect.scoped));

const PROJECT = ProjectId.make("p-launch-log");
const WORKTREE = WorktreeId.make("wt-launch-log");
const SESSION = SessionId.make("s-launch-log");
const OTHER = SessionId.make("s-launch-log-other");
const CAPPED = SessionId.make("s-launch-log-capped");

const step = (n: number) => launchLogBuildStep({ step: n, steps: 24, stepName: `RUN step ${n}` });

describe.skipIf(postgres.skip)("a session's launch log in Postgres", () => {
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
          INSERT INTO projects (id, name, store_path, default_branch, organization_id)
          VALUES (${PROJECT}, 'launch-log', '/store/p/repo.git', 'main',
                  (SELECT id FROM organizations LIMIT 1))`;
        yield* sql`
          INSERT INTO worktrees (id, project_id, name, directory, branch, base_sha)
          VALUES (${WORKTREE}, ${PROJECT}, 'wt', 'wt', 'mend/wt', 'abc')`;
        for (const id of [SESSION, OTHER, CAPPED]) {
          yield* (yield* SessionsRepo).create({
            id,
            projectId: PROJECT,
            worktreeId: WORKTREE,
            harness: "claude",
            label: null,
            worktree: "wt",
            branch: "mend/wt",
            baseSha: Sha.make("abc"),
            baseRef: "main",
            contextSnapshotId: null,
            ownerUserId: "alice",
            origin: "mend",
          });
        }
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

  it("keeps one launch's steps in order, starts over at the next launch, and never mixes sessions", async () => {
    const [first, second, other] = await run(
      Effect.gen(function* () {
        const log = yield* SessionLaunchRecordsRepo;
        yield* log.beginLaunchLog(SESSION, launchLogStarted());
        yield* log.appendLaunchLog(SESSION, step(1));
        yield* log.appendLaunchLog(SESSION, step(2));
        yield* log.beginLaunchLog(OTHER, launchLogStarted());
        yield* log.appendLaunchLog(OTHER, step(9));
        const first = yield* log.launchLogOf(SESSION);
        yield* log.beginLaunchLog(SESSION, launchLogStarted());
        yield* log.appendLaunchLog(SESSION, step(3));
        return [first, yield* log.launchLogOf(SESSION), yield* log.launchLogOf(OTHER)] as const;
      }),
    );
    expect(first.map((entry) => [entry.seq, entry.words, entry.detail])).toEqual([
      [1, "Launch started", null],
      [2, "Step 1 of 24", "RUN step 1"],
      [3, "Step 2 of 24", "RUN step 2"],
    ]);
    expect(second.map((entry) => [entry.seq, entry.words])).toEqual([
      [1, "Launch started"],
      [2, "Step 3 of 24"],
    ]);
    expect(other.map((entry) => entry.words)).toEqual(["Launch started", "Step 9 of 24"]);
  });

  it("stops at the cap, and logs a failure only while the session still starts", async () => {
    const [capped, failedWhileStarting, failedAfter] = await run(
      Effect.gen(function* () {
        const log = yield* SessionLaunchRecordsRepo;
        const lifecycle = yield* SessionLifecycleRepo;
        yield* log.beginLaunchLog(CAPPED, launchLogStarted());
        for (let n = 1; n <= LAUNCH_LOG_MAX_ENTRIES + 5; n++) {
          yield* log.appendLaunchLog(CAPPED, step(n));
        }
        // A new session reads `starting`: the failure goes in.
        yield* log.beginLaunchLog(SESSION, launchLogStarted());
        yield* log.appendLaunchLogWhileStarting(SESSION, launchLogFailed("launch failed: x"));
        const failedWhileStarting = yield* log.launchLogOf(SESSION);
        // Once the agent runs, a later failure is the session's, not the launch's.
        yield* lifecycle.setStatus(OTHER, "running", SessionStatus.literals);
        yield* log.appendLaunchLogWhileStarting(OTHER, launchLogFailed("agent exited"));
        return [
          yield* log.launchLogOf(CAPPED),
          failedWhileStarting,
          yield* log.launchLogOf(OTHER),
        ] as const;
      }),
    );
    expect(capped).toHaveLength(LAUNCH_LOG_MAX_ENTRIES);
    expect(capped.at(-1)?.seq).toBe(LAUNCH_LOG_MAX_ENTRIES);
    expect(failedWhileStarting.at(-1)).toMatchObject({
      kind: "failed",
      words: "Failed",
      detail: "launch failed: x",
    });
    expect(failedAfter.map((entry) => entry.kind)).not.toContain("failed");
  });

  it("goes with its session", async () => {
    const left = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM agent_sessions WHERE id = ${CAPPED}`;
        return yield* sql<{
          readonly n: number;
        }>`SELECT count(*)::int AS n FROM session_launch_events WHERE session_id = ${CAPPED}`;
      }),
    );
    expect(left[0]?.n).toBe(0);
  });
});
