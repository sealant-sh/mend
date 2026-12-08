import { PgClient } from "@effect/sql-pg";
import {
  ConversationAdmissionsRepo,
  ConversationTurnsRepo,
  AgentConversationReposLayer,
  MendDB,
  SessionProcessesRepo,
  SessionProcessReposLayer,
  SessionReposLayer,
  migrations,
  type MendDatabase,
  McpAppsRepo,
} from "@mend/db";
import { postgresTestConfig } from "@mend/db/testing";
import { ClientMessageId, SessionId, SessionProcessId } from "@mend/domain";
import {
  MessageInput,
  type SendMessageInput,
  waitingTurnProcessIdOf,
} from "@mend/domain/workbench";
import { Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { ConnectionError, SqlError } from "effect/sql/SqlError";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { ProtocolHost } from "../src/protocol-host.ts";
import { ProtocolTurns } from "../src/protocol-host/turns.ts";
import { makePipe } from "./support/codex-peer.ts";
import { pipeOf } from "./support/protocol-pipe.ts";

/** The host and its turns, driven as one in these tests. */
type HostAndTurns = ProtocolHost["Service"] & ProtocolTurns["Service"];
const hostAndTurns = Effect.all({ host: ProtocolHost, turns: ProtocolTurns }).pipe(
  Effect.map(({ host, turns }): HostAndTurns => ({ ...host, ...turns })),
);

const postgres = postgresTestConfig();
const database = `mend_message_host_${process.pid}_${Date.now()}`;
const url = new URL(postgres.adminUrl);
url.pathname = `/${database}`;
const adminLayer = PgClient.layer({ url: Redacted.make(postgres.adminUrl) });

let loseNextAcknowledgement = false;
const lostAcknowledgement = Layer.effect(
  MendDB,
  Effect.gen(function* () {
    const client = yield* MendDB;
    return new Proxy(client, {
      get(target, property, receiver) {
        if (property !== "transaction") return Reflect.get(target, property, receiver);
        return (...args: Parameters<MendDatabase["transaction"]>) => {
          const committed = target.transaction(...args);
          if (!loseNextAcknowledgement) return committed;
          loseNextAcknowledgement = false;
          return committed.pipe(
            Effect.andThen(
              Effect.fail(
                new SqlError({
                  reason: new ConnectionError({
                    cause: new Error("connection dropped"),
                    message: "commit acknowledgement lost",
                  }),
                }),
              ),
            ),
          );
        };
      },
    });
  }),
);
const repos = Layer.mergeAll(
  McpAppsRepo.layer,
  AgentConversationReposLayer.pipe(Layer.provide(lostAcknowledgement)),
  SessionReposLayer,
  SessionProcessReposLayer,
);
const testLayer = Layer.mergeAll(
  Layer.mergeAll(ProtocolHost.layer, ProtocolTurns.layer).pipe(Layer.provide(repos)),
  repos,
).pipe(
  Layer.provideMerge(
    MendDB.layer.pipe(Layer.provideMerge(PgClient.layer({ url: Redacted.make(url.toString()) }))),
  ),
);
const withAdmin = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(adminLayer), Effect.scoped));
const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | ProtocolHost
    | ProtocolTurns
    | ConversationAdmissionsRepo
    | ConversationTurnsRepo
    | SessionProcessesRepo
    | SqlClient.SqlClient
  >,
) => Effect.runPromise(effect.pipe(Effect.provide(testLayer), Effect.scoped));

const request = (sessionId: SessionId): SendMessageInput => ({
  sessionId,
  sender: "user-1",
  input: MessageInput.make("  exact words\n"),
  clientMessageId: ClientMessageId.make(crypto.randomUUID()),
  intent: "default",
});

/** A fresh session with one live agent process, attached to the host over `peer`. */
const attached = (name: string, peer: ReturnType<typeof makePipe>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sessionId = SessionId.make(`sess-${name}`);
    const processId = SessionProcessId.make(`p-${name}`);
    yield* sql`INSERT INTO agent_sessions (id,project_id,worktree_id,owner_user_id,harness,worktree,branch,base_sha,status)
      VALUES (${sessionId},'proj-1','wt-1','user-1','codex','fixture','mend/fixture',${"a".repeat(40)},'running')`;
    yield* sql`INSERT INTO session_processes (id,session_id,sealant_workspace_id,kind,harness,status)
      VALUES (${processId},${sessionId},'ws-1','agent-protocol','codex','running')`;
    const host = yield* hostAndTurns;
    const process = yield* (yield* SessionProcessesRepo).byId(processId);
    if (process === null) return yield* Effect.die("missing process");
    yield* host.attach({
      process,
      pipe: pipeOf(peer.pipe),
      cwd: "/workspace/repo",
      permissionMode: "bypass",
      launchedWithLoginOf: "user-1",
      hooks: { onRequestChanged: () => Effect.void, onTurnCompleted: () => Effect.void },
    });
    return { host, sessionId, processId };
  });

describe.skipIf(postgres.skip)("a message whose commit acknowledgement was lost", () => {
  let created = false;
  beforeAll(async () => {
    await withAdmin(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`CREATE DATABASE ${database}`);
        created = true;
      }),
    );
    await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        for (const [, migration] of Object.entries(migrations).toSorted(([a], [b]) =>
          a.localeCompare(b),
        ))
          yield* migration;
        yield* sql`INSERT INTO "user" (id, name, email, "createdAt")
          VALUES ('user-1', 'user-1', 'user-1@example.invalid', '2026-01-01T00:00:00Z')`;
        yield* sql`INSERT INTO projects (id,name,store_path,default_branch,organization_id,created_by_user_id)
          VALUES ('proj-1','fixture','/store/fixture/repo.git','main',(SELECT id FROM organizations LIMIT 1),'user-1')`;
        yield* sql`INSERT INTO worktrees (id,project_id,name,directory,branch,base_sha)
          VALUES ('wt-1','proj-1','fixture','fixture','mend/fixture',${"a".repeat(40)})`;
      }),
    );
  }, 120_000);
  beforeEach(() => {
    loseNextAcknowledgement = false;
  });
  afterAll(async () => {
    if (!created) return;
    created = false;
    await withAdmin(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`DROP DATABASE ${database} WITH (FORCE)`);
      }),
    );
  }, 60_000);

  it("keeps a start's opening turn and a message sent while it starts, then sends both in order", async () => {
    const peer = makePipe(["native-opening", "native-next"]);
    await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const conversationAdmissions = yield* ConversationAdmissionsRepo;
        const conversationTurns = yield* ConversationTurnsRepo;
        const host = yield* hostAndTurns;
        const sessionId = SessionId.make("sess-start");
        const processId = SessionProcessId.make("p-start");
        // SLNT-1237: a start the server knows of before any agent process of it exists.
        yield* sql`INSERT INTO agent_sessions (id,project_id,worktree_id,owner_user_id,harness,worktree,branch,base_sha,status)
          VALUES (${sessionId},'proj-1','wt-1','user-1','codex','fixture','mend/fixture',${"a".repeat(40)},'starting')`;
        const opening = yield* conversationAdmissions.queueOpeningTurn(
          sessionId,
          "Fix the login page.",
          "user-1",
          "opening:start",
        );
        const next = { ...request(sessionId), input: MessageInput.make("Then add a test.") };
        const receipt = yield* host.sendMessage(
          next,
          { _tag: "Turn", reason: "no-own-running-turn" },
          "start",
        );
        expect(receipt).toMatchObject({ _tag: "Turn", turn: { status: "queued" } });
        // Read again, as a reload would: both are the session's, in order, before its agent runs.
        expect((yield* conversationTurns.listTurns(sessionId)).map((turn) => turn.input)).toEqual([
          "Fix the login page.",
          "Then add a test.",
        ]);
        expect(peer.written.filter((frame) => frame.method === "turn/start")).toHaveLength(0);
        yield* sql`INSERT INTO session_processes (id,session_id,sealant_workspace_id,kind,harness,status)
          VALUES (${processId},${sessionId},'ws-1','agent-protocol','codex','running')`;
        const process = yield* (yield* SessionProcessesRepo).byId(processId);
        if (process === null) return yield* Effect.die("missing process");
        yield* host.attach({
          process,
          pipe: pipeOf(peer.pipe),
          cwd: "/workspace/repo",
          permissionMode: "bypass",
          launchedWithLoginOf: "user-1",
          hooks: { onRequestChanged: () => Effect.void, onTurnCompleted: () => Effect.void },
        });
        // The launch's own submit of its opening turn moves nothing more.
        const submitted = yield* host.submitTurn(
          sessionId,
          "Fix the login page.",
          "user-1",
          "opening:start",
        );
        expect(submitted.id).toBe(opening?.id);
        const starts = () =>
          peer.written
            .filter((frame) => frame.method === "turn/start")
            .map((frame) => frame.params?.input?.[0]?.text);
        expect(starts()).toEqual(["Fix the login page."]);
        peer.push({
          method: "turn/completed",
          params: { threadId: "thread-1", turn: { id: "native-opening", status: "completed" } },
        });
        for (let tries = 0; starts().length < 2 && tries < 200; tries++)
          yield* Effect.sleep("10 millis");
        expect(starts()).toEqual(["Fix the login page.", "Then add a test."]);
        yield* host.detach(processId);
      }),
    );
  });

  it("keeps a message sent while a settled conversation resumes for the agent it brings up, and none for a stopping one (SLNT-1666)", async () => {
    const peer = makePipe(["native-next"]);
    await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const conversationTurns = yield* ConversationTurnsRepo;
        const host = yield* hostAndTurns;
        const sessionId = SessionId.make("sess-resume");
        const processId = SessionProcessId.make("p-resume");
        // A stopped conversation: its row stays settled while a resume builds its workspace.
        yield* sql`INSERT INTO agent_sessions (id,project_id,worktree_id,owner_user_id,harness,worktree,branch,base_sha,status,settled_at)
          VALUES (${sessionId},'proj-1','wt-1','user-1','codex','fixture','mend/fixture',${"a".repeat(40)},'stopped',now())`;
        const turn = { _tag: "Turn", reason: "no-own-running-turn" } as const;
        // Not a first start: refused as one, as before.
        const asStart = yield* host
          .sendMessage(request(sessionId), turn, "start")
          .pipe(Effect.flip);
        expect(asStart._tag).toBe("ProtocolHostNotLiveError");
        const next = { ...request(sessionId), input: MessageInput.make("Then add a test.") };
        const receipt = yield* host.sendMessage(next, turn, "resume");
        expect(receipt).toMatchObject({
          _tag: "Turn",
          turn: { status: "queued", processId: waitingTurnProcessIdOf(sessionId) },
        });
        // The resumed agent is hosted before its row reopens the session as running.
        yield* sql`INSERT INTO session_processes (id,session_id,sealant_workspace_id,kind,harness,status)
          VALUES (${processId},${sessionId},'ws-1','agent-protocol','codex','running')`;
        const process = yield* (yield* SessionProcessesRepo).byId(processId);
        if (process === null) return yield* Effect.die("missing process");
        yield* host.attach({
          process,
          pipe: pipeOf(peer.pipe),
          cwd: "/workspace/repo",
          permissionMode: "bypass",
          launchedWithLoginOf: "user-1",
          hooks: { onRequestChanged: () => Effect.void, onTurnCompleted: () => Effect.void },
        });
        const starts = () =>
          peer.written
            .filter((frame) => frame.method === "turn/start")
            .map((frame) => frame.params?.input?.[0]?.text);
        for (let tries = 0; starts().length < 1 && tries < 200; tries++)
          yield* Effect.sleep("10 millis");
        expect(starts()).toEqual(["Then add a test."]);
        expect((yield* conversationTurns.listTurns(sessionId)).map((row) => row.processId)).toEqual(
          [processId],
        );
        yield* host.detach(processId);

        // A stop drain holds the workspace: nothing waits for an agent there.
        const draining = SessionId.make("sess-resume-stopping");
        yield* sql`INSERT INTO agent_sessions (id,project_id,worktree_id,owner_user_id,harness,worktree,branch,base_sha,status)
          VALUES (${draining},'proj-1','wt-1','user-1','codex','fixture','mend/fixture',${"a".repeat(40)},'stopping')`;
        const refused = yield* host
          .sendMessage(request(draining), turn, "resume")
          .pipe(Effect.flip);
        expect(refused._tag).toBe("ProtocolHostNotLiveError");
        expect(yield* conversationTurns.listTurns(draining)).toEqual([]);
      }),
    );
  });

  it("still dispatches the turn it admitted to an idle conversation", async () => {
    const peer = makePipe(["native"]);
    await run(
      Effect.gen(function* () {
        const { host, sessionId, processId } = yield* attached("turn", peer);
        const input = request(sessionId);
        loseNextAcknowledgement = true;
        const receipt = yield* host.sendMessage(input, {
          _tag: "Turn",
          reason: "no-own-running-turn",
        });
        expect(loseNextAcknowledgement).toBe(false);
        expect(receipt).toMatchObject({
          _tag: "Turn",
          turn: {
            input: input.input,
            status: "running",
            providerTurnId: "native",
            selection: { harness: "codex", model: null, effort: null },
          },
        });
        expect(peer.written.filter((frame) => frame.method === "turn/start")).toHaveLength(1);
        expect(yield* host.sendMessage(input, { _tag: "Turn", reason: "queue-requested" })).toEqual(
          receipt,
        );
        expect(peer.written.filter((frame) => frame.method === "turn/start")).toHaveLength(1);
        yield* host.detach(processId);
      }),
    );
  });

  it("still delivers the steer it admitted to the running turn", async () => {
    const peer = makePipe(["native"]);
    await run(
      Effect.gen(function* () {
        const { host, sessionId, processId } = yield* attached("steer", peer);
        const running = yield* host.submitTurn(sessionId, "start", "user-1");
        const input = request(sessionId);
        loseNextAcknowledgement = true;
        const receipt = yield* host.sendMessage(input, { _tag: "Steer", turnId: running.id });
        expect(loseNextAcknowledgement).toBe(false);
        expect(receipt).toMatchObject({
          _tag: "Steer",
          steer: {
            input: input.input,
            selection: { harness: "codex", model: null, effort: null },
            delivery: { _tag: "Accepted", evidence: "provider-acknowledged" },
          },
        });
        const steers = peer.written.filter((frame) => frame.method === "turn/steer");
        expect(steers).toHaveLength(1);
        expect(steers[0]?.params).toEqual({
          threadId: "thread-1",
          clientUserMessageId: receipt._tag === "Steer" ? receipt.steer.id : null,
          expectedTurnId: "native",
          input: [{ type: "text", text: input.input }],
        });
        yield* host.detach(processId);
      }),
    );
  });
  it("delivers retained fork context once on the provider wire, preserving the message and payer", async () => {
    const peer = makePipe(["native-merge"]);
    await run(
      Effect.gen(function* () {
        const { host, sessionId, processId } = yield* attached("merge-back", peer);
        const sql = yield* SqlClient.SqlClient;
        const context = {
          id: "wire-transfer",
          sourceSessionId: "deleted-child",
          targetSessionId: sessionId,
          sourceTurnId: "child-turn",
          sourceOrdinal: 0,
          sourceRevision: 0,
          summary: "amber is the fork result",
          createdAt: new Date().toISOString(),
        };
        yield* sql`INSERT INTO session_merge_backs (id,organization_id,actor_id,command_id,source_session_id,target_session_id,request,context)
        VALUES ('wire-transfer',(SELECT id FROM organizations LIMIT 1),'child-owner','wire-command','deleted-child',${sessionId},'{}'::jsonb,${JSON.stringify(context)}::jsonb)`;
        const input = request(sessionId);
        loseNextAcknowledgement = true;
        const receipt = yield* host.sendMessage(input, {
          _tag: "Turn",
          reason: "no-own-running-turn",
        });
        expect(receipt).toMatchObject({
          _tag: "Turn",
          turn: { input: input.input, author: "user-1", billedUserId: "user-1" },
        });
        const frames = peer.written.filter((frame) => frame.method === "turn/start");
        expect(frames).toHaveLength(1);
        expect(frames[0]?.params?.input?.[0]?.text).toContain("amber is the fork result");
        expect(frames[0]?.params?.input?.[0]?.text).toContain(input.input);
        expect(yield* host.sendMessage(input, { _tag: "Turn", reason: "queue-requested" })).toEqual(
          receipt,
        );
        expect(peer.written.filter((frame) => frame.method === "turn/start")).toHaveLength(1);
        const [saved] =
          yield* sql`SELECT status,target_turn_id FROM session_merge_backs WHERE id='wire-transfer'`;
        expect(saved?.status).toBe("consumed");
        yield* host.detach(processId);
      }),
    );
  });
});
