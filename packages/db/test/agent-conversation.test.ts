import { PgClient } from "@effect/sql-pg";
import { ClientMessageId } from "@mend/domain";
import { SessionId, SessionProcessId } from "@mend/domain";
import { isWaitingTurn, MessageInput, type TurnSelection } from "@mend/domain/workbench";
import {
  type AgentTurnSteer,
  ConversationSteer,
  TURN_DELIVERY_UNCONFIRMED,
} from "@mend/domain/workbench";
import { Deferred, Effect, Fiber, Layer, Queue, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MendDBLive } from "../src/client.ts";
import { MEND_EVENTS_CHANNEL, MendPointer } from "../src/events.ts";
import { migrations } from "../src/migrations.ts";
import { ConversationAdmissionsRepo } from "../src/repos/agent-conversation/conversation-admissions.ts";
import { ConversationDispatchRepo } from "../src/repos/agent-conversation/conversation-dispatch.ts";
import { ConversationItemsRepo } from "../src/repos/agent-conversation/conversation-items.ts";
import { ConversationProtocolStateRepo } from "../src/repos/agent-conversation/conversation-protocol-state.ts";
import { ConversationRequestsRepo } from "../src/repos/agent-conversation/conversation-requests.ts";
import { ConversationSteersRepo } from "../src/repos/agent-conversation/conversation-steers.ts";
import { ConversationTurnsRepo } from "../src/repos/agent-conversation/conversation-turns.ts";
import { AgentConversationReposLayer } from "../src/repos/agent-conversation/index.ts";
import { NO_PAYER, newAttempt, sendNext } from "./dispatch.ts";
import { postgresTestConfig } from "./postgres.ts";

const postgres = postgresTestConfig();

/**
 * A steer as the conversation read returns it (`listConversationTurns`): with the key of the
 * message it came from, none for a steer admitted directly.
 */
const asRead = (steer: AgentTurnSteer) =>
  new ConversationSteer({ ...steer, clientMessageId: null });
const database = `mend_conversation_repo_${process.pid}_${Date.now()}`;
const url = new URL(postgres.adminUrl);
url.pathname = `/${database}`;
const adminLayer = PgClient.layer({ url: Redacted.make(postgres.adminUrl) });
const scratchLayer = PgClient.layer({ url: Redacted.make(url.toString()) });
const reposLayer = AgentConversationReposLayer.pipe(
  Layer.provideMerge(MendDBLive.pipe(Layer.provideMerge(scratchLayer))),
);
const withAdmin = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(adminLayer), Effect.scoped));
const withConversation = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | ConversationAdmissionsRepo
    | ConversationDispatchRepo
    | ConversationTurnsRepo
    | ConversationSteersRepo
    | ConversationItemsRepo
    | ConversationRequestsRepo
    | ConversationProtocolStateRepo
    | SqlClient.SqlClient
    | PgClient.PgClient
  >,
) => Effect.runPromise(effect.pipe(Effect.provide(reposLayer), Effect.scoped));
let created = false;

const ConstraintDiagnostic = Schema.Struct({ code: Schema.String, constraint: Schema.String });
const foreignKeyRefusal = (statement: Effect.Effect<unknown, SqlError>) =>
  statement.pipe(
    Effect.flip,
    Effect.map((error) => Schema.decodeUnknownSync(ConstraintDiagnostic)(error.reason.cause)),
  );

const untilWaiting = (relation: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const rows = yield* sql<{ readonly waiting: string }>`
        SELECT count(*)::text AS waiting FROM pg_locks l
        JOIN pg_stat_activity a ON a.pid = l.pid AND a.datname = current_database()
        LEFT JOIN pg_class c ON c.oid = l.relation
        WHERE NOT l.granted AND (c.relname = ${relation} OR l.locktype IN ('transactionid', 'tuple'))`;
      if (rows[0]?.waiting !== "0") return;
      yield* Effect.sleep("25 millis");
    }
    return yield* Effect.die(`nothing waited on ${relation}`);
  });

const runningTurn = Effect.gen(function* () {
  const repo = yield* ConversationAdmissionsRepo;
  const session = SessionId.make("sess-codex");
  const process = SessionProcessId.make("p-codex-1");
  const turn = yield* repo.submitTurn(session, process, "start", "user-1");
  yield* sendNext(session, process, "native");
  return { session, process, turn };
});

describe.skipIf(postgres.skip)("conversation repository against current migrations", () => {
  beforeEach(async () => {
    created = false;
    await withAdmin(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`CREATE DATABASE ${database}`);
        created = true;
      }),
    );
    await withConversation(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        for (const [, migration] of Object.entries(migrations).toSorted(([a], [b]) =>
          a.localeCompare(b),
        ))
          yield* migration;
        for (const user of ["user-1", "user-2", "user-3", "user-race", "u-maria", "u-payer"])
          yield* sql`INSERT INTO "user" (id, name, email, "createdAt")
          VALUES (${user}, ${user}, ${`${user}@example.invalid`}, '2026-01-01T00:00:00Z')`;
        yield* sql`INSERT INTO projects (id,name,store_path,default_branch,organization_id,created_by_user_id)
        VALUES ('proj-1','fixture','/store/fixture/repo.git','main',(SELECT id FROM organizations LIMIT 1),'user-1')`;
        yield* sql`INSERT INTO worktrees (id,project_id,name,directory,branch,base_sha)
        VALUES ('wt-1','proj-1','fixture','fixture','mend/fixture',${"a".repeat(40)})`;
        yield* sql`INSERT INTO agent_sessions (id,project_id,worktree_id,owner_user_id,harness,worktree,branch,base_sha,status)
        VALUES ('sess-codex','proj-1','wt-1','user-1','codex','fixture','mend/fixture',${"a".repeat(40)},'running')`;
        yield* sql`INSERT INTO session_processes (id,session_id,sealant_workspace_id,kind,harness,status)
        VALUES ('p-codex-1','sess-codex','ws-1','agent-protocol','codex','running')`;
      }),
    );
  });
  afterEach(async () => {
    if (!created) return;
    await withAdmin(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`DROP DATABASE ${database} WITH (FORCE)`);
      }),
    );
  });

  it("keeps a start's messages as waiting turns until its first process takes them (SLNT-1237)", async () => {
    await withConversation(
      Effect.gen(function* () {
        const conversationAdmissions = yield* ConversationAdmissionsRepo;
        const conversationDispatch = yield* ConversationDispatchRepo;
        const sql = yield* SqlClient.SqlClient;
        const sessionId = SessionId.make("sess-codex");
        const processId = SessionProcessId.make("p-codex-1");
        const follow = (words: string, key: string) => ({
          sessionId,
          sender: "user-1",
          input: MessageInput.make(words),
          intent: "default" as const,
          clientMessageId: ClientMessageId.make(key),
        });
        // A running session takes no waiting turn: its process is the one to queue on.
        expect(
          yield* conversationAdmissions
            .admitTurnMessage(
              follow("too late", "33333333-3333-4333-8333-333333333331"),
              null,
              "no-own-running-turn",
            )
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "SessionStoppingError" });
        expect(
          yield* conversationAdmissions.queueOpeningTurn(sessionId, "nope", "user-1", "opening:x"),
        ).toBeNull();
        yield* sql`UPDATE agent_sessions SET status = 'starting' WHERE id = ${sessionId}`;
        const opening = yield* conversationAdmissions.queueOpeningTurn(
          sessionId,
          "Fix the login page.",
          "user-1",
          "opening:a",
        );
        expect(opening).toMatchObject({ status: "queued", ordinal: 0 });
        expect(opening !== null && isWaitingTurn(opening)).toBe(true);
        // Asked again under its id: the same turn, nothing new.
        expect(
          (yield* conversationAdmissions.queueOpeningTurn(
            sessionId,
            "Fix the login page.",
            "user-1",
            "opening:a",
          ))?.id,
        ).toBe(opening?.id);
        const next = yield* conversationAdmissions.admitTurnMessage(
          follow("Then add a test.", "33333333-3333-4333-8333-333333333332"),
          null,
          "no-own-running-turn",
        );
        expect(next._tag).toBe("Created");
        // A turn of Mend's has no process only while it waits or after it ended unsent.
        expect(
          yield* sql`UPDATE agent_turns SET status = 'running' WHERE session_id = ${sessionId}`.pipe(
            Effect.flip,
          ),
        ).toBeDefined();
        expect(yield* conversationAdmissions.takeWaitingTurns(sessionId, processId)).toBe(2);
        expect(yield* conversationAdmissions.takeWaitingTurns(sessionId, processId)).toBe(0);
        // The launch's own submit under its id finds the opening turn where it is now.
        const submitted = yield* conversationAdmissions.submitTurn(
          sessionId,
          processId,
          "Fix the login page.",
          "user-1",
          "opening:a",
        );
        expect(submitted).toMatchObject({ id: opening?.id, processId, status: "queued" });
        const claimed = yield* conversationDispatch.claimNextTurn(processId, newAttempt());
        expect(claimed?.input).toBe("Fix the login page.");
      }),
    );
  });

  it("ends waiting turns, and moves a waiting opening turn to a relaunch's id (SLNT-1237)", async () => {
    await withConversation(
      Effect.gen(function* () {
        const conversationAdmissions = yield* ConversationAdmissionsRepo;
        const conversationTurns = yield* ConversationTurnsRepo;
        const sql = yield* SqlClient.SqlClient;
        const sessionId = SessionId.make("sess-codex");
        const processId = SessionProcessId.make("p-codex-1");
        yield* sql`UPDATE agent_sessions SET status = 'starting' WHERE id = ${sessionId}`;
        const opening = yield* conversationAdmissions.queueOpeningTurn(
          sessionId,
          "first",
          "user-1",
          "opening:b",
        );
        yield* conversationAdmissions.rekeyWaitingTurn(sessionId, "opening:b", "relaunch:c");
        expect((yield* conversationTurns.byLaunchCorrelation(sessionId, "relaunch:c"))?.id).toBe(
          opening?.id,
        );
        expect(
          yield* conversationAdmissions.endWaitingTurns(sessionId, {
            status: "failed",
            error: "didn't start",
          }),
        ).toBe(1);
        expect(yield* conversationTurns.byTurnId(opening!.id)).toMatchObject({
          status: "failed",
          error: "didn't start",
        });
        // An ended waiting turn stays where it was: no process takes it.
        expect(yield* conversationAdmissions.takeWaitingTurns(sessionId, processId)).toBe(0);
      }),
    );
  });

  it("captures defaults at admission and preserves queued choices and steer fallback", async () => {
    await withConversation(
      Effect.gen(function* () {
        const conversationAdmissions = yield* ConversationAdmissionsRepo;
        const conversationSteers = yield* ConversationSteersRepo;
        const conversationTurns = yield* ConversationTurnsRepo;
        const sql = yield* SqlClient.SqlClient;
        const session = SessionId.make("sess-codex");
        const process = SessionProcessId.make("p-codex-1");
        yield* sql`UPDATE agent_sessions SET model = 'first', effort = 'low' WHERE id = ${session}`;
        const first = yield* conversationAdmissions.submitTurn(session, process, "first", "user-1");
        yield* sql`UPDATE agent_sessions SET model = 'second', effort = 'high' WHERE id = ${session}`;
        const second = yield* conversationAdmissions.submitTurn(
          session,
          process,
          "second",
          "user-1",
        );
        const selection: TurnSelection = {
          harness: "codex",
          model: "steer",
          effort: null,
          interactionMode: "plan",
        };
        const { steer } = yield* conversationSteers.admitTurnSteer({
          turnId: first.id,
          author: "user-1",
          input: "late",
          clientSteerId: "33333333-3333-4333-8333-333333333333",
          selection,
        });
        yield* sql`UPDATE agent_sessions SET model = 'third', effort = 'xhigh' WHERE id = ${session}`;
        const carried = yield* conversationSteers.queueTurnSteer(steer.id, process, "turn-ended");
        expect(carried.delivery._tag).toBe("Queued");
        expect((yield* conversationTurns.byTurnId(first.id))?.selection).toEqual({
          harness: "codex",
          model: "first",
          effort: "low",
          interactionMode: "default",
        });
        expect((yield* conversationTurns.byTurnId(second.id))?.selection).toEqual({
          harness: "codex",
          model: "second",
          effort: "high",
          interactionMode: "default",
        });
        if (carried.delivery._tag === "Queued")
          expect((yield* conversationTurns.byTurnId(carried.delivery.turnId))?.selection).toEqual(
            selection,
          );
      }),
    );
  });

  it("replays a keyed message before resolving new defaults and conflicts on changed explicit choices", async () => {
    await withConversation(
      Effect.gen(function* () {
        const conversationAdmissions = yield* ConversationAdmissionsRepo;
        const conversationTurns = yield* ConversationTurnsRepo;
        const sql = yield* SqlClient.SqlClient;
        const sessionId = SessionId.make("sess-codex");
        const processId = SessionProcessId.make("p-codex-1");
        const input = {
          sessionId,
          sender: "user-1",
          input: MessageInput.make("queued"),
          intent: "queue" as const,
          clientMessageId: ClientMessageId.make("22222222-2222-4222-8222-222222222222"),
        };
        const first = yield* conversationAdmissions.admitTurnMessage(
          input,
          processId,
          "queue-requested",
        );
        yield* sql`UPDATE agent_sessions SET model = 'changed', effort = 'high' WHERE id = ${sessionId}`;
        const replay = yield* conversationAdmissions.admitTurnMessage(
          input,
          processId,
          "queue-requested",
        );
        expect(replay._tag).toBe("Replay");
        expect(replay.result).toEqual(first.result);
        const error = yield* conversationAdmissions
          .messageByClientId({
            ...input,
            selection: {
              harness: "codex",
              model: "changed",
              effort: "high",
              interactionMode: "default",
            },
          })
          .pipe(Effect.flip);
        expect(error._tag).toBe("MessageKeyConflictError");
        expect(yield* conversationTurns.listTurns(sessionId)).toHaveLength(1);
      }),
    );
  });

  it("keeps an item's stored text when output that skipped records rebuilds only its tail", async () => {
    const texts = await withConversation(
      Effect.gen(function* () {
        const conversationAdmissions = yield* ConversationAdmissionsRepo;
        const conversationItems = yield* ConversationItemsRepo;
        const sessionId = SessionId.make("sess-codex");
        const processId = SessionProcessId.make("p-codex-1");
        const turn = yield* conversationAdmissions.submitTurn(
          sessionId,
          processId,
          "tell me",
          "user-1",
        );
        yield* sendNext(sessionId, processId, "provider-turn-skipped");
        const write = (
          providerItemId: string,
          providerOutputSeq: bigint,
          text: string,
          afterSkippedOutput: boolean,
        ) =>
          conversationItems.upsertItem({
            sessionId,
            processId,
            turnId: turn.id,
            providerItemId,
            providerTurnId: "provider-turn-skipped",
            providerOutputSeq,
            providerEventIndex: 0,
            kind: "assistant-message",
            status: "in-progress",
            title: null,
            text,
            data: null,
            afterSkippedOutput,
          });
        const stored = yield* write("item-before-gap", 10n, "Hello, wor", false);
        // The journal dropped records 0..19: the rebuilt item holds only what came after them.
        const shorter = yield* write("item-before-gap", 21n, "wor", true);
        const longerTail = yield* write("item-before-gap", 22n, "world, and a longer tail", true);
        // A snapshot that carries the whole text still lands.
        const whole = yield* write("item-before-gap", 23n, "Hello, world", true);
        const after = yield* write("item-after-gap", 24n, "New", true);
        return [stored.text, shorter.text, longerTail.text, whole.text, after.text];
      }),
    );
    expect(texts).toEqual(["Hello, wor", "Hello, wor", "Hello, wor", "Hello, world", "New"]);
  });

  it("preserves item id and seq through repository replay and cursor pagination", async () => {
    const result = await withConversation(
      Effect.gen(function* () {
        const conversationAdmissions = yield* ConversationAdmissionsRepo;
        const conversationDispatch = yield* ConversationDispatchRepo;
        const conversationItems = yield* ConversationItemsRepo;
        const conversationRequests = yield* ConversationRequestsRepo;
        const sessionId = SessionId.make("sess-codex");
        const processId = SessionProcessId.make("p-codex-1");
        const turn = yield* conversationAdmissions.submitTurn(
          sessionId,
          processId,
          "replay",
          "user-1",
        );
        const bound = yield* sendNext(sessionId, processId, "provider-turn-repository");
        if (bound.id !== turn.id) return yield* Effect.die("provider turn was not bound");
        const secondTurn = yield* conversationAdmissions.submitTurn(
          sessionId,
          processId,
          "queued second",
          "user-2",
        );
        const whileBusy = yield* conversationDispatch.claimNextTurn(processId, newAttempt());
        const first = yield* conversationItems.upsertItem({
          sessionId,
          processId,
          turnId: turn.id,
          providerItemId: "provider-item-repository",
          providerTurnId: "provider-turn-repository",
          providerOutputSeq: 10n,
          providerEventIndex: 0,
          kind: "assistant-message",
          status: "in-progress",
          title: null,
          text: "partial",
          data: null,
        });
        const updated = yield* conversationItems.upsertItem({
          sessionId,
          processId,
          turnId: turn.id,
          providerItemId: "provider-item-repository",
          providerTurnId: "provider-turn-repository",
          providerOutputSeq: 11n,
          providerEventIndex: 0,
          kind: "assistant-message",
          status: "completed",
          title: null,
          text: "final",
          data: null,
        });
        const replayed = yield* conversationItems.upsertItem({
          sessionId,
          processId,
          turnId: turn.id,
          providerItemId: "provider-item-repository",
          providerTurnId: "provider-turn-repository",
          providerOutputSeq: 11n,
          providerEventIndex: 0,
          kind: "assistant-message",
          status: "completed",
          title: null,
          text: "final",
          data: null,
        });
        const request = yield* conversationRequests.openRequest({
          sessionId,
          processId,
          turnId: turn.id,
          providerRequestId: "provider-request-repository",
          providerTurnId: "provider-turn-repository",
          providerItemId: "provider-item-repository",
          kind: "command-approval",
          title: "pnpm test",
          detail: { command: ["pnpm", "test"] },
          questions: null,
        });
        const pendingBefore = yield* conversationRequests.hasPendingRequests(sessionId);
        const resolved = yield* conversationRequests.resolveRequest(
          request.id,
          { decision: "accept" },
          "user-2",
        );
        const pendingAfter = yield* conversationRequests.hasPendingRequests(sessionId);
        const raceRequest = yield* conversationRequests.openRequest({
          sessionId,
          processId,
          turnId: turn.id,
          providerRequestId: "provider-request-race",
          providerTurnId: "provider-turn-repository",
          providerItemId: null,
          kind: "tool-permission",
          title: "tool",
          detail: null,
          questions: null,
        });
        yield* conversationRequests.prepareRequestResponse(
          raceRequest.id,
          { decision: "accept" },
          "user-race",
        );
        yield* conversationDispatch.cancelOpenForTurn(turn.id);
        const raceResolved = yield* conversationRequests.completeRequestResponse(raceRequest.id);
        yield* conversationDispatch.completeTurn(
          "provider-turn-repository",
          sessionId,
          "completed",
          null,
          null,
        );
        const claimedSecond = yield* conversationDispatch.claimNextTurn(processId, newAttempt());
        const deliveryRequest = yield* conversationRequests.openRequest({
          sessionId,
          processId,
          turnId: secondTurn.id,
          providerRequestId: "provider-request-delivery",
          providerTurnId: "provider-turn-delivery",
          providerItemId: null,
          kind: "tool-permission",
          title: "tool",
          detail: null,
          questions: null,
        });
        yield* conversationRequests.prepareRequestResponse(
          deliveryRequest.id,
          { decision: "accept" },
          "user-3",
        );
        yield* conversationRequests.failRequestResponse(deliveryRequest.id);
        yield* conversationDispatch.cancelOpenForProcess(processId);
        const cancelledDecision = yield* conversationRequests.byRequestId(deliveryRequest.id);
        const systemTurn = yield* conversationAdmissions.submitTurn(
          sessionId,
          processId,
          "follow-up",
          null,
          "follow-up:1",
        );
        const replayedSystemTurn = yield* conversationAdmissions.submitTurn(
          sessionId,
          processId,
          "follow-up",
          null,
          "follow-up:1",
        );
        return {
          first,
          updated,
          replayed,
          secondTurn,
          whileBusy,
          claimedSecond,
          pendingBefore,
          pendingAfter,
          resolved,
          raceResolved,
          cancelledDecision,
          systemTurn,
          replayedSystemTurn,
          page: yield* conversationItems.listItems(sessionId, first.seq, 100),
          after: yield* conversationItems.listItems(sessionId, updated.seq, 100),
          turnMessages: yield* conversationItems.turnMessages(turn.id),
          secondTurnMessages: yield* conversationItems.turnMessages(secondTurn.id),
        };
      }),
    );
    expect(result.whileBusy).toBeNull();
    expect(result.claimedSecond?.id).toBe(result.secondTurn.id);
    expect(result.pendingBefore).toBe(true);
    expect(result.pendingAfter).toBe(false);
    expect(result.resolved.decidedBy).toBe("user-2");
    expect(result.raceResolved.status).toBe("resolved");
    expect(result.raceResolved.decision).toBe("accept");
    expect(result.cancelledDecision?.status).toBe("cancelled");
    expect(result.cancelledDecision?.decision).toBe("accept");
    expect(result.cancelledDecision?.decidedBy).toBe("user-3");
    expect(result.replayedSystemTurn.id).toBe(result.systemTurn.id);
    expect(result.updated.id).toBe(result.first.id);
    expect(result.updated.seq).toBeGreaterThan(result.first.seq);
    expect(result.replayed.id).toBe(result.updated.id);
    expect(result.replayed.seq).toBe(result.updated.seq);
    expect(result.replayed.text).toBe("final");
    expect(
      result.page.filter((item) => item.providerItemId === "provider-item-repository"),
    ).toHaveLength(1);
    expect(result.after).toEqual([]);
    // The turn's messages: the one message, once, at its latest text.
    expect(result.turnMessages.map((item) => [item.kind, item.text])).toEqual([
      ["assistant-message", "final"],
    ]);
    expect(result.secondTurnMessages).toEqual([]);
  });

  // SLNT-1022: a follow-up's delivery lease ran out after a restart failed its turn unconfirmed,
  // and the retry with its key requeued that turn: Codex, which may have taken it, took it again.
  it("requeues a turn with its key only when it surely never reached the agent", async () => {
    const result = await withConversation(
      Effect.gen(function* () {
        const conversationAdmissions = yield* ConversationAdmissionsRepo;
        const conversationDispatch = yield* ConversationDispatchRepo;
        const sessionId = SessionId.make("sess-codex");
        const processId = SessionProcessId.make("p-codex-1");
        const resend = (key: string) =>
          conversationAdmissions.submitTurn(sessionId, processId, key, null, key);

        const unconfirmed = yield* resend("follow-up:unconfirmed");
        yield* conversationDispatch.claimNextTurn(processId, newAttempt());
        yield* conversationDispatch.failUnconfirmedTurn(unconfirmed.id);
        const unconfirmedRetry = yield* resend("follow-up:unconfirmed");

        const refused = yield* resend("follow-up:refused");
        const refusedAttempt = newAttempt();
        yield* conversationDispatch.claimNextTurn(processId, refusedAttempt);
        yield* conversationDispatch.failOwn(
          { sessionId, processId, attempt: refusedAttempt },
          "Codex refused the turn.",
        );
        const refusedRetry = yield* resend("follow-up:refused");
        return { unconfirmed, unconfirmedRetry, refused, refusedRetry };
      }),
    );
    expect(result.unconfirmedRetry).toMatchObject({
      id: result.unconfirmed.id,
      status: "failed",
      error: TURN_DELIVERY_UNCONFIRMED,
    });
    expect(result.refusedRetry).toMatchObject({
      id: result.refused.id,
      status: "queued",
      error: null,
    });
  });

  // SLNT-1021: Stop read the turn queued, dispatch claimed it, and Stop's cancel then matched
  // nothing. The cancel is now the read: it cancels only a queued turn, and says which.
  it("cancels a queued turn for a Stop in one statement, and never a claimed one", async () => {
    const result = await withConversation(
      Effect.gen(function* () {
        const conversationAdmissions = yield* ConversationAdmissionsRepo;
        const conversationDispatch = yield* ConversationDispatchRepo;
        const conversationTurns = yield* ConversationTurnsRepo;
        const sessionId = SessionId.make("sess-codex");
        const processId = SessionProcessId.make("p-codex-1");
        const claimed = yield* conversationAdmissions.submitTurn(
          sessionId,
          processId,
          "first",
          "user-1",
        );
        const queued = yield* conversationAdmissions.submitTurn(
          sessionId,
          processId,
          "second",
          "user-1",
        );
        yield* conversationDispatch.claimNextTurn(processId, newAttempt());
        return {
          claimed: yield* conversationDispatch.cancelQueuedTurn(claimed.id),
          queued: yield* conversationDispatch.cancelQueuedTurn(queued.id),
          claimedAfter: yield* conversationTurns.byTurnId(claimed.id),
          again: yield* conversationDispatch.cancelQueuedTurn(queued.id),
        };
      }),
    );
    expect(result.claimed).toBeNull();
    expect(result.claimedAfter?.status).toBe("running");
    expect(result.queued).toMatchObject({ status: "cancelled" });
    expect(result.queued?.endedAt).toBeInstanceOf(Date);
    expect(result.again).toBeNull();
  });

  it("records a turn the harness opened once the claim it waited for is put back", async () => {
    const result = await withConversation(
      Effect.gen(function* () {
        const conversationAdmissions = yield* ConversationAdmissionsRepo;
        const conversationDispatch = yield* ConversationDispatchRepo;
        const conversationTurns = yield* ConversationTurnsRepo;
        const conversationItems = yield* ConversationItemsRepo;
        const sessionId = SessionId.make("sess-codex");
        const processId = SessionProcessId.make("p-codex-1");
        // This case creates the follow-up it claims, independently of replay tests.
        yield* conversationAdmissions.submitTurn(
          sessionId,
          processId,
          "follow-up",
          null,
          "follow-up:1",
        );
        const attempt = newAttempt();
        const claimed = yield* conversationDispatch.claimNextTurn(processId, attempt);
        if (claimed === null) return yield* Effect.die("nothing to claim");
        const harness = {
          providerTurnId: "harness:init-1",
          reason: 'Dynamic workflow "tiny" completed',
          payer: NO_PAYER,
        };
        const whileClaimed = yield* conversationTurns.openHarnessTurn(
          sessionId,
          processId,
          harness.providerTurnId,
          harness.reason,
          harness.payer,
        );
        const kept = yield* conversationTurns.byTurnId(claimed.id);
        // The harness was busy in its own turn: the claim goes back and that turn takes the slot.
        const sentBack = yield* conversationDispatch.putBackOwn(
          { sessionId, processId, attempt },
          { harness },
        );
        const opened = yield* conversationTurns.byProviderTurnId(sessionId, harness.providerTurnId);
        const again = yield* conversationTurns.openHarnessTurn(
          sessionId,
          processId,
          harness.providerTurnId,
          "ignored",
          { userId: null, accountId: null, accountName: "ignored" },
        );
        const whileHarness = yield* conversationDispatch.claimNextTurn(processId, newAttempt());
        yield* conversationDispatch.completeTurn(
          "harness:init-1",
          sessionId,
          "completed",
          null,
          null,
        );
        const retry = newAttempt();
        const afterHarness = yield* conversationDispatch.claimNextTurn(processId, retry);
        // Claimed again and refused by a busy harness: back in the queue, unsent.
        const requeued = yield* conversationDispatch.putBackOwn({
          sessionId,
          processId,
          attempt: retry,
        });
        const task = (status: "in-progress" | "completed", seq: bigint, taskId = "wf1") =>
          conversationItems.upsertItem({
            sessionId,
            processId,
            turnId: claimed.id,
            providerItemId: `task:${taskId}`,
            providerTurnId: "provider-turn-repository",
            providerOutputSeq: seq,
            providerEventIndex: 0,
            kind: "task",
            status,
            title: "Workflow tiny",
            text: null,
            data: { taskId, status: status === "completed" ? "completed" : "running" },
          });
        yield* task("in-progress", 20n);
        const tasksRunning = yield* conversationTurns.taskActivity(processId);
        yield* task("completed", 21n);
        const tasksAfter = yield* conversationTurns.taskActivity(processId);
        // A task the process never reported ending reads stopped once the process ends.
        const orphan = yield* task("in-progress", 22n, "wf2");
        yield* conversationDispatch.cancelOpenForProcess(processId);
        const [stopped] = (yield* conversationItems.listItems(sessionId, orphan.seq, 10)).filter(
          (item) => item.providerItemId === "task:wf2",
        );
        const tasksEnded = yield* conversationTurns.taskActivity(processId);
        return {
          claimed,
          whileClaimed,
          kept,
          opened,
          again,
          sentBack,
          whileHarness,
          afterHarness,
          requeued,
          tasksRunning,
          tasksAfter,
          orphan,
          stopped,
          tasksEnded,
        };
      }),
    );
    expect(result.opened).toMatchObject({
      origin: "harness",
      author: null,
      input: 'Dynamic workflow "tiny" completed',
      status: "running",
      providerTurnId: "harness:init-1",
    });
    expect(result.opened?.ordinal).toBeGreaterThan(result.claimed.ordinal);
    expect(result.whileClaimed).toEqual({ _tag: "SlotHeld" });
    expect(result.kept).toMatchObject({ status: "running", providerTurnId: null });
    expect(result.again).toMatchObject({ _tag: "Recorded", turn: { id: result.opened?.id } });
    // A replayed open keeps the payer the first one recorded.
    expect(result.again._tag === "Recorded" && result.again.turn.billedAccountName).toBeNull();
    expect(result.sentBack).toMatchObject({ status: "queued", startedAt: null });
    expect(result.whileHarness).toBeNull();
    expect(result.afterHarness?.id).toBe(result.claimed.id);
    expect(result.requeued).toMatchObject({ status: "queued", startedAt: null });
    expect(result.tasksRunning.running).toBe(1);
    expect(result.tasksRunning.lastUpdatedAt).toBeInstanceOf(Date);
    expect(result.tasksAfter.running).toBe(0);
    expect(result.stopped).toMatchObject({
      status: "completed",
      data: { taskId: "wf2", status: "stopped" },
    });
    expect(result.stopped?.seq).toBeGreaterThan(result.orphan.seq);
    expect(result.tasksEnded.running).toBe(0);
  });

  it("round-trips the turn payer independently of its author", async () => {
    const recorded = await withConversation(
      Effect.gen(function* () {
        const conversationAdmissions = yield* ConversationAdmissionsRepo;
        const conversationTurns = yield* ConversationTurnsRepo;
        const sql = yield* SqlClient.SqlClient;
        const sessionId = SessionId.make("sess-codex");
        const processId = SessionProcessId.make("p-codex-1");
        const turn = yield* conversationAdmissions.submitTurn(
          sessionId,
          processId,
          "from Maria",
          "u-maria",
        );
        const unsent = yield* conversationTurns.byTurnId(turn.id);
        const billed = yield* conversationTurns.setTurnPayer(turn.id, {
          userId: "u-payer",
          accountId: null,
          accountName: "default",
        });
        const read = yield* conversationTurns.byTurnId(turn.id);
        return {
          unsent,
          billed,
          read,
          unknownPayer: yield* foreignKeyRefusal(
            sql`UPDATE agent_turns SET billed_user_id='u-nobody' WHERE id=${turn.id}`,
          ),
          deletePayer: yield* foreignKeyRefusal(sql`DELETE FROM "user" WHERE id='u-payer'`),
        };
      }),
    );
    expect(recorded.unsent).toMatchObject({
      billedUserId: null,
      billedAccountId: null,
      billedAccountName: null,
    });
    expect(recorded.read).toMatchObject({
      author: "u-maria",
      billedUserId: "u-payer",
      billedAccountId: null,
      billedAccountName: "default",
    });
    expect(recorded.billed.billedUserId).toBe("u-payer");
    // Historical 0107 proves introduction; these checks guard later current migrations too.
    expect(recorded.unknownPayer).toEqual({
      code: "23503",
      constraint: "agent_turns_billed_user_id_fkey",
    });
    expect(recorded.deletePayer).toEqual({
      code: "23503",
      constraint: "agent_turns_billed_user_id_fkey",
    });
  });
  it("never fails a turn a Stop cancelled while it was being sent", async () => {
    const result = await withConversation(
      Effect.gen(function* () {
        const conversationAdmissions = yield* ConversationAdmissionsRepo;
        const conversationDispatch = yield* ConversationDispatchRepo;
        const conversationTurns = yield* ConversationTurnsRepo;
        const sessionId = SessionId.make("sess-codex");
        const processId = SessionProcessId.make("p-codex-1");
        const sending = yield* conversationAdmissions.submitTurn(
          sessionId,
          processId,
          "sending",
          "user-1",
        );
        yield* conversationDispatch.claimNextTurn(processId, newAttempt());
        yield* conversationDispatch.cancelOpenForProcess(processId);
        const refused = yield* conversationDispatch.failTurn(sending.id, "late").pipe(Effect.flip);
        const queued = yield* conversationAdmissions.submitTurn(
          sessionId,
          processId,
          "queued",
          "user-1",
        );
        yield* conversationDispatch.failTurn(queued.id, "first words");
        const reworded = yield* conversationDispatch.failTurn(queued.id, "second words");
        return { refused, cancelled: yield* conversationTurns.byTurnId(sending.id), reworded };
      }),
    );
    expect(result.refused._tag).toBe("AgentTurnNotFoundError");
    expect(result.cancelled).toMatchObject({ status: "cancelled", error: null });
    expect(result.reworded).toMatchObject({ status: "failed", error: "second words" });
  });

  it("fails an unconfirmed turn only while it runs and no provider turn is bound to it", async () => {
    const result = await withConversation(
      Effect.gen(function* () {
        const conversationAdmissions = yield* ConversationAdmissionsRepo;
        const conversationDispatch = yield* ConversationDispatchRepo;
        const conversationTurns = yield* ConversationTurnsRepo;
        const sessionId = SessionId.make("sess-codex");
        const processId = SessionProcessId.make("p-codex-1");
        const bound = yield* conversationAdmissions.submitTurn(
          sessionId,
          processId,
          "bound",
          "user-1",
        );
        yield* sendNext(sessionId, processId, "provider-bound");
        const keptBound = yield* conversationDispatch.failUnconfirmedTurn(bound.id);
        yield* conversationDispatch.completeTurn(
          "provider-bound",
          sessionId,
          "completed",
          null,
          null,
        );
        const unbound = yield* conversationAdmissions.submitTurn(
          sessionId,
          processId,
          "unbound",
          "user-1",
        );
        yield* conversationDispatch.claimNextTurn(processId, newAttempt());
        const settled = yield* conversationDispatch.failUnconfirmedTurn(unbound.id);
        const queued = yield* conversationAdmissions.submitTurn(
          sessionId,
          processId,
          "queued",
          "user-1",
        );
        const keptQueued = yield* conversationDispatch.failUnconfirmedTurn(queued.id);
        return {
          keptBound,
          bound: yield* conversationTurns.byTurnId(bound.id),
          settled,
          keptQueued,
          queued: yield* conversationTurns.byTurnId(queued.id),
        };
      }),
    );
    expect(result.keptBound).toBeNull();
    expect(result.bound).toMatchObject({ status: "completed", providerTurnId: "provider-bound" });
    expect(result.settled).toMatchObject({
      status: "failed",
      providerTurnId: null,
      error: TURN_DELIVERY_UNCONFIRMED,
    });
    expect(result.keptQueued).toBeNull();
    expect(result.queued).toMatchObject({ status: "queued", error: null });
  });

  it("moves a claimed, unsent turn only by the attempt that claimed it", async () => {
    const result = await withConversation(
      Effect.gen(function* () {
        const conversationAdmissions = yield* ConversationAdmissionsRepo;
        const conversationDispatch = yield* ConversationDispatchRepo;
        const conversationTurns = yield* ConversationTurnsRepo;
        const sessionId = SessionId.make("sess-codex");
        const processId = SessionProcessId.make("p-codex-1");
        const claimOf = (attempt: ReturnType<typeof newAttempt>) => ({
          sessionId,
          processId,
          attempt,
        });
        const words = yield* conversationAdmissions.submitTurn(
          sessionId,
          processId,
          "words",
          "user-1",
        );
        const attempt = newAttempt();
        yield* conversationDispatch.claimNextTurn(processId, attempt);
        const stranger = claimOf(newAttempt());
        const strangerMoves = {
          bind: yield* conversationDispatch.bindOwnSend(stranger, "provider-stranger", NO_PAYER),
          putBack: yield* conversationDispatch.putBackOwn(stranger),
          fail: yield* conversationDispatch.failOwn(stranger, "stranger"),
        };
        const untouched = yield* conversationTurns.byTurnId(words.id);
        const payer = { userId: "u-payer", accountId: "acct-1", accountName: "work" };
        const bound = yield* conversationDispatch.bindOwnSend(
          claimOf(attempt),
          "provider-own",
          payer,
        );
        const boundAgain = yield* conversationDispatch.bindOwnSend(
          claimOf(attempt),
          "provider-own",
          payer,
        );
        const otherId = yield* conversationDispatch.bindOwnSend(
          claimOf(attempt),
          "provider-other",
          payer,
        );
        const putBackBound = yield* conversationDispatch.putBackOwn(claimOf(attempt));
        yield* conversationDispatch.completeTurn(
          "provider-own",
          sessionId,
          "completed",
          null,
          null,
        );
        const endedAgain = yield* conversationDispatch.bindOwnSend(
          claimOf(attempt),
          "provider-own",
          payer,
        );

        // A Stop ended the claim first: its send binds nothing.
        yield* conversationAdmissions.submitTurn(sessionId, processId, "stopped", "user-1");
        const stopped = newAttempt();
        yield* conversationDispatch.claimNextTurn(processId, stopped);
        yield* conversationDispatch.cancelOpenForProcess(processId);
        const afterStop = yield* conversationDispatch.bindOwnSend(
          claimOf(stopped),
          "provider-late",
          payer,
        );

        // Codex's own turn started while the send was out, and Codex rejected the send.
        yield* conversationAdmissions.submitTurn(sessionId, processId, "rejected", "user-1");
        const rejected = newAttempt();
        yield* conversationDispatch.claimNextTurn(processId, rejected);
        yield* conversationDispatch.bindOwnSend(claimOf(rejected), "autonomous", payer);
        const failed = yield* conversationDispatch.failOwn(claimOf(rejected), "model unavailable", {
          bound: "autonomous",
        });

        // Codex answered with another id than the one that started during the send.
        yield* conversationAdmissions.submitTurn(sessionId, processId, "answered", "user-1");
        const answered = newAttempt();
        yield* conversationDispatch.claimNextTurn(processId, answered);
        yield* conversationDispatch.bindOwnSend(claimOf(answered), "started-meanwhile", payer);
        const rebound = yield* conversationDispatch.bindOwnSend(
          claimOf(answered),
          "answered-id",
          payer,
          "started-meanwhile",
        );
        return {
          strangerMoves,
          untouched,
          bound,
          boundAgain,
          otherId,
          putBackBound,
          endedAgain,
          afterStop,
          failed,
          rebound,
        };
      }),
    );
    expect(result.strangerMoves).toEqual({ bind: null, putBack: null, fail: null });
    expect(result.untouched).toMatchObject({ status: "running", providerTurnId: null });
    expect(result.bound).toMatchObject({
      status: "running",
      providerTurnId: "provider-own",
      billedUserId: "u-payer",
      billedAccountName: "work",
    });
    expect(result.boundAgain?.id).toBe(result.bound?.id);
    expect(result.otherId).toBeNull();
    expect(result.putBackBound).toBeNull();
    expect(result.endedAgain).toMatchObject({
      status: "completed",
      providerTurnId: "provider-own",
    });
    expect(result.afterStop).toBeNull();
    expect(result.failed).toMatchObject({
      status: "failed",
      providerTurnId: null,
      error: "model unavailable",
    });
    expect(result.rebound).toMatchObject({ status: "running", providerTurnId: "answered-id" });
  });

  it("never moves a claim when the harness opens its own turn, and records one that ended waiting", async () => {
    const result = await withConversation(
      Effect.gen(function* () {
        const conversationAdmissions = yield* ConversationAdmissionsRepo;
        const conversationDispatch = yield* ConversationDispatchRepo;
        const conversationTurns = yield* ConversationTurnsRepo;
        const sessionId = SessionId.make("sess-codex");
        const processId = SessionProcessId.make("p-codex-1");
        const words = yield* conversationAdmissions.submitTurn(
          sessionId,
          processId,
          "words",
          "user-1",
        );
        const attempt = newAttempt();
        yield* conversationDispatch.claimNextTurn(processId, attempt);
        const opening = yield* conversationTurns.openHarnessTurn(
          sessionId,
          processId,
          "autonomous",
          "Codex started a turn on its own",
          NO_PAYER,
        );
        const ended = yield* conversationTurns.openHarnessTurn(
          sessionId,
          processId,
          "autonomous",
          "Codex started a turn on its own",
          NO_PAYER,
          { status: "completed", usage: null, error: null },
        );
        const claim = yield* conversationTurns.byTurnId(words.id);
        // The claim is failed: a harness turn that waits for the slot takes it in the same move.
        const failed = yield* conversationDispatch.failOwn(
          { sessionId, processId, attempt },
          "model unavailable",
          { harness: { providerTurnId: "waited", reason: "own turn", payer: NO_PAYER } },
        );
        const waited = yield* conversationTurns.byProviderTurnId(sessionId, "waited");
        return { opening, ended, claim, failed, waited };
      }),
    );
    expect(result.opening).toEqual({ _tag: "SlotHeld" });
    expect(result.ended).toMatchObject({
      _tag: "Recorded",
      turn: { origin: "harness", status: "completed", providerTurnId: "autonomous" },
    });
    expect(result.ended._tag === "Recorded" && result.ended.turn.endedAt).toBeInstanceOf(Date);
    expect(result.claim).toMatchObject({ status: "running", providerTurnId: null });
    expect(result.failed).toMatchObject({ status: "failed", error: "model unavailable" });
    expect(result.waited).toMatchObject({ origin: "harness", status: "running" });
  });

  it("puts back a claim from before attempts were recorded by its empty attempt", async () => {
    const result = await withConversation(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const conversationAdmissions = yield* ConversationAdmissionsRepo;
        const conversationDispatch = yield* ConversationDispatchRepo;
        const sessionId = SessionId.make("sess-codex");
        const processId = SessionProcessId.make("p-codex-1");
        const words = yield* conversationAdmissions.submitTurn(
          sessionId,
          processId,
          "words",
          "user-1",
        );
        const attempt = newAttempt();
        yield* conversationDispatch.claimNextTurn(processId, attempt);
        const [stamped] = yield* sql<{ readonly attempt: string | null }>`
          SELECT dispatch_attempt_id::text AS attempt FROM agent_turns WHERE id = ${words.id}`;
        const live = yield* conversationDispatch.unsentClaim(processId);
        yield* sql`UPDATE agent_turns SET dispatch_attempt_id = NULL WHERE id = ${words.id}`;
        const older = yield* conversationDispatch.unsentClaim(processId);
        const byLiveAttempt = yield* conversationDispatch.putBackOwn({
          sessionId,
          processId,
          attempt,
        });
        const byEmpty = yield* conversationDispatch.putBackOwn({
          sessionId,
          processId,
          attempt: null,
        });
        return { stamped: stamped?.attempt, attempt, live, older, byLiveAttempt, byEmpty };
      }),
    );
    expect(result.stamped).toBe(result.attempt);
    expect(result.live?.attempt).toBe(result.attempt);
    expect(result.older).toMatchObject({ attempt: null, turn: { status: "running" } });
    expect(result.byLiveAttempt).toBeNull();
    expect(result.byEmpty).toMatchObject({ status: "queued", startedAt: null });
  });

  it("adds each turn's dispatch attempt as a nullable uuid, once (0168)", async () => {
    const columns = await withConversation(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* migrations["0168_turn_dispatch_attempt"];
        return yield* sql<{ readonly type: string; readonly nullable: string }>`
          SELECT data_type AS type, is_nullable AS nullable FROM information_schema.columns
          WHERE table_name = 'agent_turns' AND column_name = 'dispatch_attempt_id'`;
      }),
    );
    expect(columns).toEqual([{ type: "uuid", nullable: "YES" }]);
  });

  it("keeps every admitted steer through completion and allocates ordinals once", async () => {
    await withConversation(
      Effect.gen(function* () {
        const conversationAdmissions = yield* ConversationAdmissionsRepo;
        const conversationSteers = yield* ConversationSteersRepo;
        const conversationDispatch = yield* ConversationDispatchRepo;
        const conversationTurns = yield* ConversationTurnsRepo;
        const session = SessionId.make("sess-codex");
        const process = SessionProcessId.make("p-codex-1");
        const turn = yield* conversationAdmissions.submitTurn(session, process, "start", "user-1");
        yield* sendNext(session, process, "native");
        const key = crypto.randomUUID();
        const [first, retry] = yield* Effect.all(
          [
            conversationSteers.admitTurnSteer({
              turnId: turn.id,
              author: "user-1",
              input: "  exact words\n",
              clientSteerId: key,
            }),
            conversationSteers.admitTurnSteer({
              turnId: turn.id,
              author: "user-1",
              input: "  exact words\n",
              clientSteerId: key.toUpperCase(),
            }),
          ],
          { concurrency: "unbounded" },
        );
        expect(first.steer.id).toBe(retry.steer.id);
        expect([first.created, retry.created].filter(Boolean)).toHaveLength(1);
        const [racing, completed] = yield* Effect.all(
          [
            conversationSteers.admitTurnSteer({
              turnId: turn.id,
              author: "user-1",
              input: "race",
              clientSteerId: null,
            }),
            conversationDispatch.completeTurn("native", session, "completed", null, null),
          ],
          { concurrency: "unbounded" },
        );
        expect(racing.created).toBe(true);
        expect(completed?.status).toBe("completed");
        const after = yield* conversationSteers.admitTurnSteer({
          turnId: turn.id,
          author: "user-1",
          input: "after",
          clientSteerId: null,
        });
        yield* conversationSteers.settleTurnSteer(first.steer.id, {
          _tag: "Accepted",
          evidence: "provider-acknowledged",
        });
        yield* conversationSteers.settleTurnSteer(first.steer.id, {
          _tag: "Unknown",
          reason: "failed",
        });
        yield* conversationSteers.queueTurnSteer(first.steer.id, process, "turn-ended");
        const carried = yield* conversationSteers.queueTurnSteer(
          after.steer.id,
          process,
          "turn-ended",
        );
        expect(
          yield* conversationSteers.queueTurnSteer(after.steer.id, process, "unsupported"),
        ).toEqual(carried);
        const turns = yield* conversationTurns.listConversationTurns(session);
        expect(turns).toHaveLength(2);
        expect(turns[0]?.steers.map((steer) => steer.ordinal)).toEqual([0, 1, 2]);
        expect(turns[0]?.steers[0]).toMatchObject({
          input: "  exact words\n",
          delivery: { _tag: "Accepted" },
        });
        expect(turns[0]?.steerSender).toBe("user-1");
        expect(turns[1]).toMatchObject({
          author: "user-1",
          input: "after",
          fromSteer: after.steer.id,
        });
        const correlated = yield* conversationTurns.byLaunchCorrelation(
          session,
          `steer:${after.steer.id}`,
        );
        expect(correlated?.id).toBe(carried.queuedTurnId);
      }),
    );
  });

  it("ends a running turn once, and a completion read again leaves the ended turn as it was", async () => {
    await withConversation(
      Effect.gen(function* () {
        const conversationDispatch = yield* ConversationDispatchRepo;
        const conversationTurns = yield* ConversationTurnsRepo;
        const { session, turn } = yield* runningTurn;
        const usage = {
          inputTokens: 12,
          outputTokens: 3,
          cachedInputTokens: null,
          totalTokens: 15,
          contextWindow: null,
        };
        const ended = yield* conversationDispatch.completeTurn(
          "native",
          session,
          "completed",
          usage,
          null,
        );
        expect(ended).toMatchObject({ id: turn.id, status: "completed", usage, error: null });
        const endedAt = (yield* conversationTurns.byTurnId(turn.id))?.endedAt;
        expect(endedAt).toBeInstanceOf(Date);
        yield* Effect.sleep("20 millis");
        // A restart's replay reads the same `turn.completed`, or a late one says otherwise.
        expect(
          yield* conversationDispatch.completeTurn("native", session, "completed", null, null),
        ).toBeNull();
        expect(
          yield* conversationDispatch.completeTurn("native", session, "failed", null, "late"),
        ).toBeNull();
        expect(yield* conversationTurns.byTurnId(turn.id)).toMatchObject({
          status: "completed",
          usage,
          error: null,
          endedAt,
        });
      }),
    );
  });

  it("deduplicates a person's key across turns and preserves every final delivery", async () => {
    await withConversation(
      Effect.gen(function* () {
        const conversationAdmissions = yield* ConversationAdmissionsRepo;
        const conversationSteers = yield* ConversationSteersRepo;
        const session = SessionId.make("sess-codex");
        const process = SessionProcessId.make("p-codex-1");
        const one = yield* conversationAdmissions.submitTurn(session, process, "one", "user-1");
        const two = yield* conversationAdmissions.submitTurn(session, process, "two", "user-1");
        const key = crypto.randomUUID();
        const [left, right] = yield* Effect.all(
          [one, two].map((turn) =>
            conversationSteers.admitTurnSteer({
              turnId: turn.id,
              author: "user-1",
              input: turn.input,
              clientSteerId: key,
            }),
          ),
          { concurrency: "unbounded" },
        );
        expect(left?.steer).toEqual(right?.steer);
        for (const delivery of [
          { _tag: "Accepted", evidence: "transport-written" },
          { _tag: "Unknown", reason: "uncertain" },
          { _tag: "NotSent", reason: "not-running" },
        ] as const) {
          const { steer } = yield* conversationSteers.admitTurnSteer({
            turnId: one.id,
            author: "user-1",
            input: delivery._tag,
            clientSteerId: null,
          });
          const settled = yield* conversationSteers.settleTurnSteer(steer.id, delivery);
          expect(
            yield* conversationSteers.settleTurnSteer(steer.id, {
              _tag: "Unknown",
              reason: "failed",
            }),
          ).toEqual(settled);
          expect(yield* conversationSteers.queueTurnSteer(steer.id, process, "turn-ended")).toEqual(
            settled,
          );
        }
      }),
    );
  });

  it("stamps when the agent took a steer, once, only for its own process and a steer that went in", async () => {
    await withConversation(
      Effect.gen(function* () {
        const conversationAdmissions = yield* ConversationAdmissionsRepo;
        const conversationSteers = yield* ConversationSteersRepo;
        const conversationTurns = yield* ConversationTurnsRepo;
        const sql = yield* SqlClient.SqlClient;
        const session = SessionId.make("sess-codex");
        const process = SessionProcessId.make("p-codex-1");
        const turn = yield* conversationAdmissions.submitTurn(session, process, "one", "user-1");
        const admit = (input: string) =>
          conversationSteers
            .admitTurnSteer({ turnId: turn.id, author: "user-1", input, clientSteerId: null })
            .pipe(Effect.map(({ steer }) => steer));

        const accepted = yield* admit("accepted");
        yield* conversationSteers.settleTurnSteer(accepted.id, {
          _tag: "Accepted",
          evidence: "provider-acknowledged",
        });
        expect(accepted.takenAt).toBeNull();
        expect(
          yield* conversationSteers.markTurnSteerTaken(
            accepted.id,
            SessionProcessId.make("p-other"),
          ),
        ).toBeNull();
        const taken = yield* conversationSteers.markTurnSteerTaken(accepted.id, process);
        expect(taken?.takenAt).toBeInstanceOf(Date);
        expect(taken?.delivery).toEqual({ _tag: "Accepted", evidence: "provider-acknowledged" });
        // A replayed report changes nothing.
        expect(yield* conversationSteers.markTurnSteerTaken(accepted.id, process)).toBeNull();
        const [read] = (yield* conversationTurns.listConversationTurns(session)).flatMap(
          (each) => each.steers,
        );
        expect(read?.takenAt).toEqual(taken?.takenAt);

        // Taken before the send's own answer is saved: the answer still settles it.
        const early = yield* admit("early");
        expect(
          (yield* conversationSteers.markTurnSteerTaken(early.id, process))?.takenAt,
        ).toBeInstanceOf(Date);
        const settled = yield* conversationSteers.settleTurnSteer(early.id, {
          _tag: "Accepted",
          evidence: "transport-written",
        });
        expect(settled.delivery._tag).toBe("Accepted");
        expect(settled.takenAt).toBeInstanceOf(Date);

        // Words that went as a next turn were never taken into this one.
        const carried = yield* admit("carried");
        yield* conversationSteers.queueTurnSteer(carried.id, process, "turn-ended");
        expect(yield* conversationSteers.markTurnSteerTaken(carried.id, process)).toBeNull();
        const [row] = yield* sql<{ readonly taken_at: Date | null }>`
          SELECT taken_at FROM agent_turn_steers WHERE id = ${carried.id}`;
        expect(row?.taken_at).toBeNull();
      }),
    );
  });

  it("keeps words as NotSent when the session stops, and never resends Sending after restart", async () => {
    await withConversation(
      Effect.gen(function* () {
        const conversationAdmissions = yield* ConversationAdmissionsRepo;
        const conversationSteers = yield* ConversationSteersRepo;
        const conversationTurns = yield* ConversationTurnsRepo;
        const sql = yield* SqlClient.SqlClient;
        const session = SessionId.make("sess-codex");
        const process = SessionProcessId.make("p-codex-1");
        const turn = yield* conversationAdmissions.submitTurn(session, process, "start", "user-1");
        const { steer } = yield* conversationSteers.admitTurnSteer({
          turnId: turn.id,
          author: "user-1",
          input: "keep me",
          clientSteerId: null,
        });
        yield* sql`UPDATE agent_sessions SET settled_at = now() WHERE id = ${session}`;
        const notSent = yield* conversationSteers.queueTurnSteer(steer.id, process, "turn-ended");
        expect(notSent).toMatchObject({
          input: "keep me",
          delivery: { _tag: "NotSent", reason: "turn-ended" },
          queuedTurnId: null,
        });
        const pending = yield* conversationSteers.admitTurnSteer({
          turnId: turn.id,
          author: "user-1",
          input: "uncertain words",
          clientSteerId: null,
        });
        yield* conversationSteers.recoverSendingSteers(process);
        const turns = yield* conversationTurns.listConversationTurns(session);
        expect(turns).toHaveLength(1);
        expect(turns[0]?.steers.find((row) => row.id === pending.steer.id)).toMatchObject({
          input: "uncertain words",
          delivery: { _tag: "Unknown", reason: "restart" },
        });
        expect(turns[0]?.steers[0]).toEqual(asRead(notSent));
      }),
    );
  });

  it("withdraws a carried steer's turn as NotSent unless a process took it", async () => {
    await withConversation(
      Effect.gen(function* () {
        const conversationSteers = yield* ConversationSteersRepo;
        const conversationTurns = yield* ConversationTurnsRepo;
        const conversationDispatch = yield* ConversationDispatchRepo;
        const { session, process, turn } = yield* runningTurn;
        const admit = (input: string) =>
          conversationSteers
            .admitTurnSteer({ turnId: turn.id, author: "user-1", input, clientSteerId: null })
            .pipe(Effect.map(({ steer }) => steer));
        const stranded = yield* conversationSteers.queueTurnSteer(
          (yield* admit("stranded")).id,
          process,
          "turn-ended",
        );
        const withdrawn = yield* conversationSteers.withdrawTurnSteer(stranded.id, process);
        expect(withdrawn).toMatchObject({
          input: "stranded",
          delivery: { _tag: "NotSent", reason: "turn-ended" },
          queuedTurnId: null,
        });
        expect((yield* conversationTurns.byTurnId(stranded.queuedTurnId ?? turn.id))?.status).toBe(
          "cancelled",
        );
        expect(yield* conversationSteers.withdrawTurnSteer(stranded.id, process)).toEqual(
          withdrawn,
        );
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO session_processes (id, session_id, sealant_workspace_id, kind, harness, status) VALUES ('next', ${session}, 'ws-1', 'agent-protocol', 'codex', 'running')`;
        const next = SessionProcessId.make("next");
        const moved = yield* conversationSteers.queueTurnSteer(
          (yield* admit("moved")).id,
          process,
          "turn-ended",
        );
        yield* conversationDispatch.requeueQueuedTurns(process, next);
        expect(yield* conversationSteers.withdrawTurnSteer(moved.id, process)).toEqual(moved);
        expect(yield* conversationTurns.byTurnId(moved.queuedTurnId ?? turn.id)).toMatchObject({
          status: "queued",
          processId: next,
        });
        yield* conversationDispatch.completeTurn("native", session, "completed", null, null);
        const taken = yield* conversationSteers.queueTurnSteer(
          (yield* admit("taken")).id,
          process,
          "turn-ended",
        );
        expect((yield* conversationDispatch.claimNextTurn(process, newAttempt()))?.id).toBe(
          taken.queuedTurnId,
        );
        expect(yield* conversationSteers.withdrawTurnSteer(taken.id, process)).toEqual(taken);
      }),
    );
  });

  it("round trips the control journal and refuses a conflicting checkpoint", async () => {
    await withConversation(
      Effect.gen(function* () {
        const repo = yield* ConversationProtocolStateRepo;
        const process = SessionProcessId.make("p-codex-1");
        const control = {
          ordinal: 0,
          controlId: crypto.randomUUID(),
          providerTurnId: "logical-turn",
          afterOutputLine: 3,
          action: "steer-now",
        } as const;
        yield* repo.recordProtocolControl(process, control);
        yield* repo.recordProtocolControl(process, control);
        expect(yield* repo.protocolControls(process)).toEqual([control]);
        expect(
          (yield* repo
            .recordProtocolControl(process, { ...control, afterOutputLine: 4 })
            .pipe(Effect.result))._tag,
        ).toBe("Failure");
        expect(
          (yield* repo
            .recordProtocolControl(process, { ...control, ordinal: 1 })
            .pipe(Effect.result))._tag,
        ).toBe("Failure");
        expect(yield* repo.protocolControls(process)).toEqual([control]);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM session_processes WHERE id = ${process}`;
        expect(yield* repo.protocolControls(process)).toEqual([]);
      }),
    );
  });
  it("never reports a control whose journal row committed as not written", async () => {
    await withConversation(
      Effect.gen(function* () {
        const repo = yield* ConversationProtocolStateRepo;
        const sql = yield* SqlClient.SqlClient;
        const process = SessionProcessId.make("p-codex-1");
        yield* sql`ALTER TABLE agent_protocol_control_journal RENAME TO journal_rows`;
        yield* sql`CREATE SEQUENCE journal_reads`;
        yield* sql.unsafe(`CREATE FUNCTION journal_read() RETURNS boolean LANGUAGE plpgsql AS $$
          BEGIN
            IF nextval('journal_reads') = 1 THEN RAISE EXCEPTION 'journal read failed'; END IF;
            RETURN true;
          END $$`);
        yield* sql`CREATE VIEW agent_protocol_control_journal AS
          SELECT * FROM journal_rows WHERE journal_read()`;
        const control = {
          ordinal: 0,
          controlId: crypto.randomUUID(),
          providerTurnId: "logical-turn",
          afterOutputLine: 2,
          action: "steer-now",
        } as const;
        const recorded = yield* repo.recordProtocolControl(process, control).pipe(Effect.result);
        const stored = yield* sql<{ readonly action: string }>`
          SELECT action FROM journal_rows WHERE control_id = ${control.controlId}`;
        expect({
          recorded: recorded._tag,
          armed: stored.some((row) => row.action === "steer-now"),
        }).toEqual({ recorded: recorded._tag, armed: recorded._tag === "Success" });
      }),
    );
  });

  it("admits a steer only after a completion holding the turn's row commits", async () => {
    await withConversation(
      Effect.gen(function* () {
        const conversationDispatch = yield* ConversationDispatchRepo;
        const conversationSteers = yield* ConversationSteersRepo;
        const conversationTurns = yield* ConversationTurnsRepo;
        const sql = yield* SqlClient.SqlClient;
        const { session, turn } = yield* runningTurn;
        const completing = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const completion = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const ended = yield* conversationDispatch.completeTurn(
                "native",
                session,
                "completed",
                null,
                null,
              );
              yield* Deferred.succeed(completing, undefined);
              yield* Deferred.await(release);
              return ended;
            }),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(completing);
        const admission = yield* conversationSteers
          .admitTurnSteer({ turnId: turn.id, author: "user-1", input: "late", clientSteerId: null })
          .pipe(Effect.forkChild);
        yield* untilWaiting("agent_turns");
        expect(admission.pollUnsafe()).toBeUndefined();
        yield* Deferred.succeed(release, undefined);
        expect((yield* Fiber.join(completion))?.status).toBe("completed");
        const admitted = yield* Fiber.join(admission);
        expect(admitted).toMatchObject({ created: true, steer: { delivery: { _tag: "Sending" } } });
        expect((yield* conversationTurns.byTurnId(turn.id))?.status).toBe("completed");
        const turns = yield* conversationTurns.listConversationTurns(session);
        expect(turns.map((row) => [row.status, row.steers.map((steer) => steer.input)])).toEqual([
          ["completed", ["late"]],
        ]);
      }),
    );
  });

  it("completes a turn only after an admission holding its row commits the steer", async () => {
    await withConversation(
      Effect.gen(function* () {
        const conversationSteers = yield* ConversationSteersRepo;
        const conversationDispatch = yield* ConversationDispatchRepo;
        const conversationTurns = yield* ConversationTurnsRepo;
        const sql = yield* SqlClient.SqlClient;
        const { session, turn } = yield* runningTurn;
        const locked = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        // SHARE mode lets the admission lock the turn row and read ordinals, then stops its insert.
        const holder = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`LOCK TABLE agent_turn_steers IN SHARE MODE`;
              yield* Deferred.succeed(locked, undefined);
              yield* Deferred.await(release);
            }),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(locked);
        const admission = yield* conversationSteers
          .admitTurnSteer({
            turnId: turn.id,
            author: "user-1",
            input: "first",
            clientSteerId: null,
          })
          .pipe(Effect.forkChild);
        yield* untilWaiting("agent_turn_steers");
        const completion = yield* conversationDispatch
          .completeTurn("native", session, "completed", null, null)
          .pipe(Effect.forkChild);
        yield* Effect.sleep("200 millis");
        expect(admission.pollUnsafe()).toBeUndefined();
        expect(completion.pollUnsafe()).toBeUndefined();
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(holder);
        const admitted = yield* Fiber.join(admission);
        expect((yield* Fiber.join(completion))?.status).toBe("completed");
        expect(admitted).toMatchObject({ created: true, steer: { ordinal: 0, input: "first" } });
        const turns = yield* conversationTurns.listConversationTurns(session);
        expect(turns.map((row) => [row.status, row.steers.map((steer) => steer.id)])).toEqual([
          ["completed", [admitted.steer.id]],
        ]);
      }),
    );
  });

  it("notifies conversation readers only once the steer and its fallback turn are readable", async () => {
    await withConversation(
      Effect.scoped(
        Effect.gen(function* () {
          const conversationTurns = yield* ConversationTurnsRepo;
          const conversationSteers = yield* ConversationSteersRepo;
          const pg = yield* PgClient.PgClient;
          const { session, process, turn } = yield* runningTurn;
          const notices = yield* pg.listen(MEND_EVENTS_CHANNEL);
          const next = Queue.take(notices).pipe(
            Effect.timeout("2 seconds"),
            Effect.map((notice) =>
              Schema.decodeUnknownSync(Schema.fromJsonString(MendPointer))(notice.payload),
            ),
          );
          const steers = conversationTurns
            .listConversationTurns(session)
            .pipe(Effect.map((turns) => turns.flatMap((row) => row.steers)));
          const admitted = yield* conversationSteers.admitTurnSteer({
            turnId: turn.id,
            author: "user-1",
            input: "visible at notification",
            clientSteerId: null,
          });
          expect(yield* next).toMatchObject({ type: "agent-conversation", sessionId: session });
          expect(yield* steers).toEqual([asRead(admitted.steer)]);
          const accepted = yield* conversationSteers.settleTurnSteer(admitted.steer.id, {
            _tag: "Accepted",
            evidence: "provider-acknowledged",
          });
          expect(yield* next).toMatchObject({ type: "agent-conversation", sessionId: session });
          expect(yield* steers).toEqual([asRead(accepted)]);
          const second = yield* conversationSteers.admitTurnSteer({
            turnId: turn.id,
            author: "user-1",
            input: "carried",
            clientSteerId: null,
          });
          yield* next;
          const queued = yield* conversationSteers.queueTurnSteer(
            second.steer.id,
            process,
            "turn-ended",
          );
          expect(yield* next).toMatchObject({ type: "agent-conversation", sessionId: session });
          const turns = yield* conversationTurns.listConversationTurns(session);
          expect(turns.flatMap((row) => row.steers)).toEqual([asRead(accepted), asRead(queued)]);
          expect(turns.find((row) => row.id === queued.queuedTurnId)).toMatchObject({
            input: "carried",
            status: "queued",
            fromSteer: queued.id,
          });
        }),
      ),
    );
  });
});
