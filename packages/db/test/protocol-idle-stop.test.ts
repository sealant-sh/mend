import { PgClient } from "@effect/sql-pg";
import { ProjectId, SessionId, SessionProcessId, Sha, WorktreeId } from "@mend/domain";
import { SessionStatus } from "@mend/domain/workbench";
import { Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MendDBLive } from "../src/client.ts";
import { migrations } from "../src/migrations.ts";
import { ConversationAdmissionsRepo } from "../src/repos/agent-conversation/conversation-admissions.ts";
import { ConversationTurnsRepo } from "../src/repos/agent-conversation/conversation-turns.ts";
import { AgentConversationReposLayer } from "../src/repos/agent-conversation/index.ts";
import { SessionReposLayer } from "../src/repos/agent-sessions/index.ts";
import { SessionCaptureDrainsRepo } from "../src/repos/agent-sessions/session-capture-drains.ts";
import { SessionLifecycleRepo } from "../src/repos/agent-sessions/session-lifecycle.ts";
import { SessionsRepo } from "../src/repos/agent-sessions/sessions.ts";
import {
  SessionControlEventsRepo,
  SessionControlEventsRepoLive,
} from "../src/repos/session-control-events.ts";
import { postgresTestConfig } from "./postgres.ts";

/** Runs in a throwaway PostgreSQL database. See postgresTestConfig for local opt-out. */
const postgres = postgresTestConfig();
const ADMIN_URL = postgres.adminUrl;
const SCRATCH_DB = `mend_idle_stop_test_${process.pid}_${Date.now()}`;
const scratchUrl = (() => {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${SCRATCH_DB}`;
  return url.toString();
})();
const adminLayer = PgClient.layer({ url: Redacted.make(ADMIN_URL) });
const scratchLayer = PgClient.layer({ url: Redacted.make(scratchUrl) });
const reposLayer = Layer.mergeAll(
  SessionReposLayer,
  SessionControlEventsRepoLive,
  AgentConversationReposLayer,
).pipe(Layer.provideMerge(MendDBLive.pipe(Layer.provideMerge(scratchLayer))));

type Repos =
  | SessionsRepo
  | SessionLifecycleRepo
  | SessionCaptureDrainsRepo
  | SessionControlEventsRepo
  | ConversationAdmissionsRepo
  | ConversationTurnsRepo
  | SqlClient.SqlClient;

const withAdmin = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(adminLayer), Effect.scoped));
const run = <A, E>(effect: Effect.Effect<A, E, Repos>) =>
  Effect.runPromise(effect.pipe(Effect.provide(reposLayer), Effect.scoped));

const PROJECT = ProjectId.make("p-web");
const WORKTREE = WorktreeId.make("wt-1");
const IDLE = SessionId.make("s-idle");
const RECLAIM = SessionId.make("s-reclaim");
const TURNING = SessionId.make("s-turning");
const ASKING = SessionId.make("s-asking");
const SETTLED = SessionId.make("s-settled");
const QUIET = SessionId.make("s-quiet");
const DRAINED = SessionId.make("s-drained");
const RACES = Array.from({ length: 12 }, (_, i) => SessionId.make(`s-race-${i}`));

/** Long before any claim a test makes: nothing is stale. */
const LONG_AGO = new Date("2020-01-01T00:00:00Z");

describe.skipIf(postgres.skip)("the idle stop's claim, in Postgres", () => {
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
        const sessions = yield* SessionsRepo;
        const sessionLifecycle = yield* SessionLifecycleRepo;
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
        const base = {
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
          origin: "slack" as const,
        };
        for (const id of [IDLE, RECLAIM, TURNING, ASKING, SETTLED, QUIET, DRAINED, ...RACES]) {
          yield* sessions.create({ ...base, id });
          yield* sessionLifecycle.setStatus(id, "running", SessionStatus.literals);
          yield* sql`
            INSERT INTO session_processes (id, session_id, sealant_workspace_id, kind, status)
            VALUES (${`agent-${id}`}, ${id}, 'ws-1', 'agent-protocol', 'running')`;
          yield* sql`
            INSERT INTO agent_turns (id, session_id, process_id, ordinal, input, status)
            VALUES (${`turn-${id}`}, ${id}, ${`agent-${id}`}, 1, 'fix it',
                    ${id === TURNING ? "running" : "completed"})`;
        }
        yield* sql`
          INSERT INTO agent_requests
            (id, session_id, process_id, turn_id, kind, provider_request_id, status)
          VALUES ('request-1', ${ASKING}, ${`agent-${ASKING}`}, ${`turn-${ASKING}`},
                  'user-input', 'provider-request-1', 'pending')`;
        yield* sessionLifecycle.settle(SETTLED, "completed", null);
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

  it("lets exactly one of several workers claim an idle session", async () => {
    const claims = await run(
      Effect.gen(function* () {
        const sessions = yield* SessionLifecycleRepo;
        return yield* Effect.all(
          Array.from({ length: 4 }, () => sessions.claimIdleStop(IDLE, LONG_AGO)),
          { concurrency: "unbounded" },
        );
      }),
    );
    expect(claims.filter(Boolean)).toHaveLength(1);
    const session = await run(
      Effect.gen(function* () {
        return yield* (yield* SessionsRepo).byId(IDLE);
      }),
    );
    expect(session.idleStoppedAt).not.toBeNull();
  });

  it("refuses a session with a turn in flight, a pending request, or that has settled", async () => {
    const claims = await run(
      Effect.gen(function* () {
        const sessions = yield* SessionLifecycleRepo;
        return yield* Effect.all([
          sessions.claimIdleStop(TURNING, LONG_AGO),
          sessions.claimIdleStop(ASKING, LONG_AGO),
          sessions.claimIdleStop(SETTLED, LONG_AGO),
        ]);
      }),
    );
    expect(claims).toEqual([false, false, false]);
  });

  it("takes a stale claim again, gives one back, and clears it when the session reopens", async () => {
    await run(
      Effect.gen(function* () {
        const sessionLifecycle = yield* SessionLifecycleRepo;
        const sessions = yield* SessionsRepo;
        expect(yield* sessionLifecycle.claimIdleStop(RECLAIM, LONG_AGO)).toBe(true);
        // This case owns the claim; a later evaluation can take it over as stale.
        expect(yield* sessionLifecycle.claimIdleStop(RECLAIM, LONG_AGO)).toBe(false);
        expect(yield* sessionLifecycle.claimIdleStop(RECLAIM, new Date(Date.now() + 60_000))).toBe(
          true,
        );

        yield* sessionLifecycle.releaseIdleStop(RECLAIM);
        expect((yield* sessions.byId(RECLAIM)).idleStoppedAt).toBeNull();
        expect(yield* sessionLifecycle.claimIdleStop(RECLAIM, LONG_AGO)).toBe(true);

        // The stop settles it; the next reply reopens it, and a later idle spell may claim again.
        yield* sessionLifecycle.settle(
          RECLAIM,
          "stopped",
          "idle · stopped after 15 min · reply to resume",
        );
        expect(yield* sessionLifecycle.claimIdleStop(RECLAIM, LONG_AGO)).toBe(false);
        const stopped = yield* sessions.byId(RECLAIM);
        expect(stopped.status).toBe("stopped");
        expect(stopped.idleStoppedAt).not.toBeNull();
        yield* sessionLifecycle.reopen(RECLAIM, "running");
        expect((yield* sessions.byId(RECLAIM)).idleStoppedAt).toBeNull();
        expect(yield* sessionLifecycle.claimIdleStop(RECLAIM, LONG_AGO)).toBe(true);
      }),
    );
  });

  it("refuses a turn once the stop is claimed, and a queued turn keeps the claim away", async () => {
    const result = await run(
      Effect.gen(function* () {
        const sessions = yield* SessionLifecycleRepo;
        const conversationAdmissions = yield* ConversationAdmissionsRepo;
        const conversationTurns = yield* ConversationTurnsRepo;
        const claimed = yield* sessions.claimIdleStop(QUIET, LONG_AGO);
        // The host was read before the claim; the turn arrives after it.
        const refused = yield* conversationAdmissions
          .submitTurn(QUIET, SessionProcessId.make(`agent-${QUIET}`), "one more thing", "alice")
          .pipe(
            Effect.map(() => "queued"),
            Effect.catchTag("SessionStoppingError", (error) => Effect.succeed(error._tag)),
          );
        const queued = (yield* conversationTurns.openTurns(QUIET)).length;
        // Resumed: the claim is gone, a turn is queued, and it keeps a new claim away.
        yield* sessions.reopen(QUIET, "running");
        const admitted = yield* conversationAdmissions.submitTurn(
          QUIET,
          SessionProcessId.make(`agent-${QUIET}`),
          "one more thing",
          "alice",
        );
        const claimedWithTurn = yield* sessions.claimIdleStop(QUIET, LONG_AGO);
        return { claimed, refused, queued, admitted: admitted.status, claimedWithTurn };
      }),
    );
    expect(result.claimed).toBe(true);
    expect(result.refused).toBe("SessionStoppingError");
    expect(result.queued).toBe(0);
    expect(result.admitted).toBe("queued");
    expect(result.claimedWithTurn).toBe(false);
  });

  it("a turn and a stop claim racing: never both — a queued turn behind a claimed stop", async () => {
    const outcomes = await run(
      Effect.forEach(
        RACES,
        (id) =>
          Effect.gen(function* () {
            const sessions = yield* SessionLifecycleRepo;
            const conversations = yield* ConversationAdmissionsRepo;
            const [claimed, turn] = yield* Effect.all(
              [
                sessions.claimIdleStop(id, LONG_AGO),
                conversations
                  .submitTurn(id, SessionProcessId.make(`agent-${id}`), "go on", "alice")
                  .pipe(
                    Effect.map(() => true),
                    Effect.catchTag("SessionStoppingError", () => Effect.succeed(false)),
                  ),
              ],
              { concurrency: "unbounded" },
            );
            return { claimed, turn };
          }),
        { concurrency: "unbounded" },
      ),
    );
    for (const outcome of outcomes) {
      expect(outcome.claimed && outcome.turn).toBe(false);
      expect(outcome.claimed || outcome.turn).toBe(true);
    }
  });

  it("records the stop in the control log as idle-stop", async () => {
    const kinds = await run(
      Effect.gen(function* () {
        const control = yield* SessionControlEventsRepo;
        yield* control.record({
          sessionId: IDLE,
          actorUserId: "alice",
          kind: "idle-stop",
          refId: `agent-${IDLE}`,
        });
        return (yield* control.listForSession(IDLE)).map((event) => [event.kind, event.refId]);
      }),
    );
    expect(kinds).toEqual([["idle-stop", `agent-${IDLE}`]]);
  });

  it("stamps a terminal's client on the session and reads the stamps back for the terminal idle stop", async () => {
    const activity = await run(
      Effect.gen(function* () {
        const sessions = yield* SessionLifecycleRepo;
        const before = yield* sessions.terminalActivity([QUIET, SETTLED]);
        yield* sessions.touchTerminal(QUIET);
        return { before, after: yield* sessions.terminalActivity([QUIET, SETTLED]) };
      }),
    );
    expect(activity.before.size).toBe(0);
    expect([...activity.after.keys()]).toEqual([QUIET]);
    expect(activity.after.get(QUIET)).toBeInstanceOf(Date);
  });

  it("keeps a stop's summary through every settle racing its drain, until the session runs again", async () => {
    const IDLE_WORDS = "idle · stopped after 15 min · mend resume --with shell reopens it";
    const read = await run(
      Effect.gen(function* () {
        const sessionLifecycle = yield* SessionLifecycleRepo;
        const sessionCaptureDrains = yield* SessionCaptureDrainsRepo;
        const sessions = yield* SessionsRepo;
        yield* sessionLifecycle.setStopSummary(DRAINED, IDLE_WORDS);
        yield* sessionCaptureDrains.beginCaptureDrain(DRAINED, "stop", new Date());
        // The stop's own settle, then the process exiting under the drain, with no words.
        yield* sessionLifecycle.settle(DRAINED, "stopped", IDLE_WORDS);
        yield* sessionLifecycle.settle(DRAINED, "stopped", null);
        const draining = yield* sessions.byId(DRAINED);
        // The drain ends, and the settle after it brings its own words.
        yield* sessionCaptureDrains.endCaptureDrain(DRAINED);
        yield* sessionLifecycle.settle(DRAINED, "stopped", "harness exited");
        const settled = yield* sessions.byId(DRAINED);
        // Running again: what the next settle writes is its own.
        yield* sessionLifecycle.reopen(DRAINED, "running");
        yield* sessionLifecycle.settle(DRAINED, "completed", "done");
        return { draining, settled, again: yield* sessions.byId(DRAINED) };
      }),
    );
    expect([read.draining.status, read.draining.summary]).toEqual(["stopping", IDLE_WORDS]);
    expect([read.settled.status, read.settled.summary]).toEqual(["stopped", IDLE_WORDS]);
    expect([read.again.status, read.again.summary]).toEqual(["completed", "done"]);
  });
});
