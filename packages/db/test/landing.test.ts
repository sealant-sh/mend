import { PgClient } from "@effect/sql-pg";
import {
  AgentTurnId,
  ChangeId,
  ChangeLandingId,
  CheckpointId,
  ProjectId,
  SessionId,
  SessionProcessId,
  Sha,
  WorktreeId,
} from "@mend/domain";
import { Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MendDBLive } from "../src/client.ts";
import { migrations } from "../src/migrations.ts";
import { ConversationAdmissionsRepo } from "../src/repos/agent-conversation/conversation-admissions.ts";
import { ConversationTurnsRepo } from "../src/repos/agent-conversation/conversation-turns.ts";
import { AgentConversationReposLayer } from "../src/repos/agent-conversation/index.ts";
import { SessionReposLayer } from "../src/repos/agent-sessions/index.ts";
import { SessionsRepo } from "../src/repos/agent-sessions/sessions.ts";
import {
  ChangeLandingsRepo,
  ChangeLandingsRepoLive,
  type NewChangeLanding,
} from "../src/repos/change-landings.ts";
import { ProjectReposLayer } from "../src/repos/projects/index.ts";
import { ProjectSettingsRepo } from "../src/repos/projects/project-settings.ts";
import { ProjectsRepo } from "../src/repos/projects/projects.ts";
import { WorktreeChangesRepo, WorktreeChangesRepoLive } from "../src/repos/worktree-changes.ts";
import { postgresTestConfig } from "./postgres.ts";

/** Runs in a throwaway PostgreSQL database. See postgresTestConfig for local opt-out. */
const postgres = postgresTestConfig();
const ADMIN_URL = postgres.adminUrl;
const SCRATCH_DB = `mend_landing_test_${process.pid}_${Date.now()}`;
const scratchUrl = (() => {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${SCRATCH_DB}`;
  return url.toString();
})();
const adminLayer = PgClient.layer({ url: Redacted.make(ADMIN_URL) });
const scratchLayer = PgClient.layer({ url: Redacted.make(scratchUrl) });
const reposLayer = Layer.mergeAll(
  ChangeLandingsRepoLive,
  SessionReposLayer,
  ProjectReposLayer,
  AgentConversationReposLayer,
  WorktreeChangesRepoLive,
).pipe(Layer.provideMerge(MendDBLive.pipe(Layer.provideMerge(scratchLayer))));

type Repos =
  | ChangeLandingsRepo
  | SessionsRepo
  | ProjectsRepo
  | ProjectSettingsRepo
  | ConversationAdmissionsRepo
  | ConversationTurnsRepo
  | WorktreeChangesRepo
  | SqlClient.SqlClient;

const withAdmin = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(adminLayer), Effect.scoped));
const run = <A, E>(effect: Effect.Effect<A, E, Repos>) =>
  Effect.runPromise(effect.pipe(Effect.provide(reposLayer), Effect.scoped));

const PROJECT = ProjectId.make("p-api");
const WORKTREE = WorktreeId.make("wt-1");
const SESSION = SessionId.make("s-1");
const CHANGE = ChangeId.make("c-1");
/** A minute past nine on the day the pull request tests run. */
const at = (minute: number) => new Date(`2026-10-03T09:${String(minute).padStart(2, "0")}:00Z`);
const CHECKPOINT = CheckpointId.make("cp-1");
const PROCESS = SessionProcessId.make("proc-1");
const sha = (c: string) => Sha.make(c.repeat(40));

const landingWith = (result: NewChangeLanding["result"]): NewChangeLanding => ({
  changeId: CHANGE,
  sessionId: SESSION,
  projectId: PROJECT,
  checkpoint: { id: CHECKPOINT, ref: "refs/mend/checkpoints/wt-1/1", sha: sha("c") },
  commitSha: sha("d"),
  remoteBranch: "mend/fix-login",
  oneOff: false,
  trigger: "automatic",
  userId: "alice",
  result,
});

describe.skipIf(postgres.skip)("landing in Postgres", () => {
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
          VALUES (${PROJECT}, 'api', '/store/p-api/repo.git', 'main',
                  (SELECT id FROM organizations LIMIT 1))`;
        yield* sql`
          INSERT INTO worktrees (id, project_id, name, directory, branch, base_sha)
          VALUES (${WORKTREE}, ${PROJECT}, 'fix-login', 'fix-login', 'mend/fix-login', 'abc')`;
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

  it("keeps the project's setting and a session's own override", async () => {
    await run(
      Effect.gen(function* () {
        const projects = yield* ProjectsRepo;
        const projectSettings = yield* ProjectSettingsRepo;
        const sessions = yield* SessionsRepo;
        expect((yield* projects.byId(PROJECT)).autoLand).toBe("inherit");
        expect((yield* projectSettings.setAutoLand(PROJECT, "off")).autoLand).toBe("off");
        expect((yield* projects.byId(PROJECT)).autoLand).toBe("off");
        yield* projectSettings.setAutoLand(PROJECT, "inherit");
        const cascade = {
          autoTour: "inherit",
          autoSuggest: "inherit",
          autoName: "inherit",
          backgroundSessions: "inherit",
        } as const;
        // The automation route writes it with the cascade, and leaves it when a client omits it.
        expect(
          (yield* projectSettings.setAutomation(PROJECT, { ...cascade, autoLand: "on" })).autoLand,
        ).toBe("on");
        expect((yield* projectSettings.setAutomation(PROJECT, cascade)).autoLand).toBe("on");
        yield* projectSettings.setAutoLand(PROJECT, "inherit");

        const base = {
          projectId: PROJECT,
          worktreeId: WORKTREE,
          harness: "claude",
          label: null,
          worktree: "fix-login",
          branch: "mend/fix-login",
          baseSha: Sha.make("abc"),
          baseRef: "main",
          contextSnapshotId: null,
          ownerUserId: "alice",
          origin: "mend" as const,
        };
        const landing = yield* sessions.create({ ...base, id: SESSION, autoLand: true });
        expect(landing.autoLand).toBe(true);
        const following = yield* sessions.create({ ...base, id: SessionId.make("s-2") });
        expect(following.autoLand).toBeNull();
        expect((yield* sessions.byId(SESSION)).autoLand).toBe(true);
      }),
    );
  });

  it("records a turn's intent, replacing an earlier reading", async () => {
    await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const conversationAdmissions = yield* ConversationAdmissionsRepo;
        const conversationTurns = yield* ConversationTurnsRepo;
        yield* sql`
          INSERT INTO session_processes
            (id, session_id, sealant_workspace_id, sealant_session_id, kind, status)
          VALUES (${PROCESS}, ${SESSION}, 'ws-1', 'pty-1', 'agent-protocol', 'running')`;
        const turn = yield* conversationAdmissions.submitTurn(
          SESSION,
          PROCESS,
          "why does it flake?",
          "alice",
        );
        expect([turn.intent, turn.intentSource]).toEqual([null, null]);

        const unread = yield* conversationTurns.setTurnIntent(turn.id, {
          intent: null,
          source: "unread",
        });
        expect([unread.intent, unread.intentSource]).toEqual([null, "unread"]);
        yield* conversationTurns.setTurnIntent(turn.id, { intent: "question", source: "read" });
        const [listed] = yield* conversationTurns.listTurns(SESSION);
        expect([listed?.intent, listed?.intentSource]).toEqual(["question", "read"]);

        const missing = yield* conversationTurns
          .setTurnIntent(AgentTurnId.make("t-missing"), {
            intent: "change",
            source: "option",
          })
          .pipe(Effect.flip);
        expect(missing._tag).toBe("AgentTurnNotFoundError");
      }),
    );
  });

  it("lets one worker claim an ended turn, and records what it decided", async () => {
    await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const conversationAdmissions = yield* ConversationAdmissionsRepo;
        const conversationTurns = yield* ConversationTurnsRepo;
        const landings = yield* ChangeLandingsRepo;
        const turn = yield* conversationAdmissions.submitTurn(
          SESSION,
          PROCESS,
          "fix the login test",
          "alice",
        );
        expect([turn.landing, turn.landingId]).toEqual([null, null]);

        // An open turn is not claimed: its end has not happened.
        expect(yield* conversationTurns.claimTurnLanding(turn.id)).toBeNull();
        yield* sql`UPDATE agent_turns SET status = 'completed', ended_at = now() WHERE id = ${turn.id}`;
        const [first, second] = yield* Effect.all(
          [
            conversationTurns.claimTurnLanding(turn.id),
            conversationTurns.claimTurnLanding(turn.id),
          ],
          { concurrency: 2 },
        );
        expect([first, second].filter((claimed) => claimed !== null)).toHaveLength(1);
        expect(yield* conversationTurns.claimTurnLanding(turn.id)).toBeNull();

        const change = ChangeId.make("c-turn");
        yield* sql`
          INSERT INTO worktree_changes (id, project_id, worktree_id, session_id, branch, base_sha)
          VALUES (${change}, ${PROJECT}, ${WORKTREE}, ${SESSION}, 'mend/fix-login', 'abc')`;
        const landed = yield* landings.record({
          ...landingWith({ outcome: "pushed", pushedSha: sha("e") }),
          changeId: change,
          checkpoint: null,
        });
        const decided = yield* conversationTurns.decideTurnLanding(turn.id, "attempted", landed.id);
        expect([decided.landing, decided.landingId]).toEqual(["attempted", landed.id]);

        // The turn keeps its decision when the landing goes with its change.
        yield* sql`DELETE FROM worktree_changes WHERE id = ${change}`;
        const [kept] = (yield* conversationTurns.listTurns(SESSION)).filter(
          (listed) => listed.id === turn.id,
        );
        expect([kept?.landing, kept?.landingId]).toEqual(["attempted", null]);

        const question = yield* conversationTurns.decideTurnLanding(turn.id, "question", null);
        expect(question.landing).toBe("question");
        const missing = yield* conversationTurns
          .decideTurnLanding(AgentTurnId.make("t-missing"), "skipped", null)
          .pipe(Effect.flip);
        expect(missing._tag).toBe("AgentTurnNotFoundError");
      }),
    );
  });

  it("records each landing with the facts its outcome has, newest first, and refreshes its pull request", async () => {
    await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const landings = yield* ChangeLandingsRepo;
        yield* sql`
          INSERT INTO worktree_changes (id, project_id, worktree_id, session_id, branch, base_sha)
          VALUES (${CHANGE}, ${PROJECT}, ${WORKTREE}, ${SESSION}, 'mend/fix-login', 'abc')`;
        yield* sql`
          INSERT INTO checkpoints (id, worktree_id, session_id, ordinal, ref, sha, trigger)
          VALUES (${CHECKPOINT}, ${WORKTREE}, ${SESSION}, 1, 'refs/mend/checkpoints/wt-1/1',
                  ${sha("c")}, 'turn-boundary')`;

        expect(yield* landings.latestForChange(CHANGE)).toBeNull();
        const opened = new Date("2026-09-24T10:00:00.000Z");
        const first = yield* landings.record(
          landingWith({
            outcome: "pull-request",
            pushedSha: sha("e"),
            pullRequest: {
              number: 412,
              url: "https://github.com/acme/api/pull/412",
              state: "open",
              title: null,
              observedAt: opened,
            },
          }),
        );
        expect(first).toMatchObject({
          changeId: CHANGE,
          sessionId: SESSION,
          checkpointId: CHECKPOINT,
          checkpointRef: "refs/mend/checkpoints/wt-1/1",
          checkpointSha: sha("c"),
          commitSha: sha("d"),
          remoteBranch: "mend/fix-login",
          pushedSha: sha("e"),
          trigger: "automatic",
          outcome: "pull-request",
          message: null,
          userId: "alice",
          pullRequest: { number: 412, state: "open", title: null, observedAt: opened },
        });

        yield* sql`SELECT pg_sleep(0.01)`;
        const refused = yield* landings.record({
          ...landingWith({
            outcome: "refused",
            message: "! [rejected] mend/fix-login -> mend/fix-login (fetch first)",
          }),
          commitSha: null,
          trigger: "manual",
          oneOff: true,
        });
        expect(refused).toMatchObject({ outcome: "refused", pushedSha: null, pullRequest: null });
        expect(refused.message).toContain("fetch first");

        // A one-off landing (`--no-pr` or a named `--branch`) reads back as one.
        expect(
          (yield* landings.listForChange(CHANGE)).map((landing) => [landing.id, landing.oneOff]),
        ).toEqual([
          [refused.id, true],
          [first.id, false],
        ]);
        expect((yield* landings.latestForChange(CHANGE))?.id).toBe(refused.id);

        const merged = new Date("2026-09-24T11:00:00.000Z");
        const refreshed = yield* landings.observePullRequest(first.id, {
          number: 412,
          url: "https://github.com/acme/api/pull/412",
          state: "merged",
          title: null,
          observedAt: merged,
        });
        expect(refreshed?.pullRequest).toEqual({
          number: 412,
          url: "https://github.com/acme/api/pull/412",
          state: "merged",
          title: null,
          observedAt: merged,
        });
        expect((yield* landings.byId(first.id))?.pullRequest?.state).toBe("merged");
        expect(
          yield* landings.observePullRequest(ChangeLandingId.make("l-none"), {
            number: 1,
            url: "https://github.com/acme/api/pull/1",
            state: "open",
            title: null,
            observedAt: merged,
          }),
        ).toBeNull();

        // A completed tour updates the pull request once, whichever worker claims it first.
        expect(yield* landings.claimTourDescription(first.id, "tour-1")).toBe(true);
        expect(yield* landings.claimTourDescription(first.id, "tour-1")).toBe(false);
        expect(yield* landings.claimTourDescription(first.id, "tour-2")).toBe(true);
        expect(yield* landings.claimTourDescription(ChangeLandingId.make("l-none"), "tour-2")).toBe(
          false,
        );

        // A failure before the checkpoint existed records no checkpoint and nothing pushed.
        const early = yield* landings.record({
          ...landingWith({ outcome: "failed", pushedSha: null, message: "checkpoint failed" }),
          checkpoint: null,
          commitSha: null,
        });
        expect(early).toMatchObject({
          checkpointId: null,
          checkpointRef: null,
          checkpointSha: null,
          pushedSha: null,
          message: "checkpoint failed",
        });

        // The record outlives the session and the checkpoint, and goes with the change.
        yield* sql`DELETE FROM checkpoints WHERE id = ${CHECKPOINT}`;
        const kept = yield* landings.byId(first.id);
        expect([kept?.checkpointId, kept?.checkpointSha]).toEqual([null, sha("c")]);
        yield* sql`DELETE FROM worktree_changes WHERE id = ${CHANGE}`;
        expect(yield* landings.listForChange(CHANGE)).toEqual([]);
      }),
    );
  });

  it("records a pull request opened outside Mend as an adoption that pushed nothing", async () => {
    await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const landings = yield* ChangeLandingsRepo;
        const change = ChangeId.make("c-adopt");
        yield* sql`
          INSERT INTO worktree_changes (id, project_id, worktree_id, session_id, branch, base_sha)
          VALUES (${change}, ${PROJECT}, ${WORKTREE}, ${SESSION}, 'mend/fix-login', 'abc')`;
        const observedAt = new Date("2026-09-25T10:00:00.000Z");
        const adopted = yield* landings.record({
          changeId: change,
          sessionId: SESSION,
          projectId: PROJECT,
          checkpoint: null,
          commitSha: null,
          remoteBranch: "fix-login",
          oneOff: false,
          trigger: "adopted",
          userId: "alice",
          result: {
            outcome: "adopted",
            pullRequest: {
              number: 367,
              url: "https://github.com/acme/api/pull/367",
              state: "open",
              title: "Fix the login loop",
              observedAt,
            },
            crossRepository: true,
            headOwner: "anna",
          },
        });
        expect(adopted).toMatchObject({
          trigger: "adopted",
          outcome: "adopted",
          pushedSha: null,
          checkpointSha: null,
          remoteBranch: "fix-login",
          pullRequestCrossRepository: true,
          pullRequestHeadOwner: "anna",
          pullRequest: { number: 367, state: "open", title: "Fix the login loop", observedAt },
        });
        // Refreshing its state keeps whose fork it is.
        const merged = yield* landings.observePullRequest(adopted.id, {
          number: 367,
          url: "https://github.com/acme/api/pull/367",
          state: "merged",
          title: "Fix the login loop, retitled",
          observedAt,
        });
        expect([
          merged?.pullRequest?.state,
          merged?.pullRequest?.title,
          merged?.pullRequestHeadOwner,
        ]).toEqual(["merged", "Fix the login loop, retitled", "anna"]);
        // An adoption names its pull request and pushes nothing, whatever a writer says.
        const pushedAdoption = yield* sql`
          UPDATE change_landings SET pushed_sha = ${sha("e")} WHERE id = ${adopted.id}`.pipe(
          Effect.flip,
        );
        expect(String(Reflect.get(Object(pushedAdoption.reason), "cause"))).toContain(
          "change_landings_outcome_facts_check",
        );
        const landedAsAdoption = yield* sql`
          UPDATE change_landings SET trigger = 'manual' WHERE id = ${adopted.id}`.pipe(Effect.flip);
        expect(String(Reflect.get(Object(landedAsAdoption.reason), "cause"))).toContain(
          "change_landings_outcome_facts_check",
        );
      }),
    );
  });

  it("gives a list each change's newest pull request, and whether it was opened outside Mend", async () => {
    await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const landings = yield* ChangeLandingsRepo;
        const sessions = yield* SessionsRepo;
        const worktree = WorktreeId.make("wt-pr");
        const session = SessionId.make("s-pr");
        const change = ChangeId.make("c-pr");
        yield* sql`
          INSERT INTO worktrees (id, project_id, name, directory, branch, base_sha)
          VALUES (${worktree}, ${PROJECT}, 'bump', 'bump', 'mend/bump', 'abc')`;
        yield* sessions.create({
          id: session,
          projectId: PROJECT,
          worktreeId: worktree,
          harness: "claude",
          label: null,
          worktree: "bump",
          branch: "mend/bump",
          baseSha: Sha.make("abc"),
          baseRef: "main",
          contextSnapshotId: null,
          ownerUserId: "alice",
          origin: "mend",
        });
        const changes = yield* WorktreeChangesRepo;
        const annotation = () =>
          Effect.map(changes.annotationsForProject(PROJECT), (rows) =>
            rows.find((row) => row.sessionId === session),
          );
        // No change row yet, and then a change with no landing: no pull request.
        expect((yield* annotation())?.pullRequest).toBeNull();

        yield* sql`
          INSERT INTO worktree_changes (id, project_id, worktree_id, session_id, branch, base_sha)
          VALUES (${change}, ${PROJECT}, ${worktree}, ${session}, 'mend/bump', 'abc')`;
        expect((yield* annotation())?.pullRequest).toBeNull();

        const landingOf = (result: NewChangeLanding["result"]): NewChangeLanding => ({
          changeId: change,
          sessionId: session,
          projectId: PROJECT,
          checkpoint: null,
          commitSha: null,
          remoteBranch: "mend/bump",
          oneOff: false,
          trigger: result.outcome === "adopted" ? "adopted" : "manual",
          userId: "alice",
          result,
        });
        yield* landings.record(
          landingOf({
            outcome: "pull-request",
            pushedSha: sha("e"),
            pullRequest: {
              number: 500,
              url: "https://github.com/acme/api/pull/500",
              state: "merged",
              title: "Bump deps",
              observedAt: at(1),
            },
          }),
        );
        yield* landings.record(
          landingOf({
            outcome: "adopted",
            pullRequest: {
              number: 501,
              url: "https://github.com/acme/api/pull/501",
              state: "open",
              title: "Bump deps again",
              observedAt: at(2),
            },
            crossRepository: false,
            headOwner: "acme",
          }),
        );
        // A later landing with no pull request leaves the newest one that has one.
        yield* landings.record(landingOf({ outcome: "refused", message: "rejected" }));

        expect((yield* annotation())?.pullRequest).toEqual({
          number: 501,
          url: "https://github.com/acme/api/pull/501",
          state: "open",
          title: "Bump deps again",
          observedAt: at(2),
          adopted: true,
        });
      }),
    );
  });
});
