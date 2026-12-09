import {
  CommandId,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS as methods,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
} from "@mend/t3-contracts";
import { assert, describe, it } from "@mend/test-ci/effect-vitest";
import * as Effect from "effect/Effect";

import { newEntry, turnAwaitingAnswer, type QueueEntry } from "../src/queue.ts";
import { startFakeMend, type FakeMend } from "./support/fake-mend.ts";
import { feed } from "./support/feed.ts";
import { gatewayTestLayer } from "./support/gateway.ts";
import { pairAndConnect } from "./support/rpc.ts";

/**
 * A message sent through the gateway shows once in t3code (SLNT-1668), though Mend stores its turn
 * and tells its readers before `POST /messages` answers.
 */

const THREAD = ThreadId.make("session-1");
const WORDS = "looks fine. use the changelog skill";

const send = (messageId: string) =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make(`command-${messageId}`),
    createdBy: "user",
    creationSource: "web",
    threadId: THREAD,
    messageId: MessageId.make(messageId),
    text: WORDS,
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
  }) as const;

/** An idle session with one finished turn, so the message is sent at once. */
const setup = (mend: FakeMend) => {
  mend.workbench.addProject("project-1", "mend");
  mend.workbench.addSession({
    id: "session-1",
    projectId: "project-1",
    harness: "claude",
    permissionMode: "bypass",
  });
  mend.workbench.addTurn("session-1", "Earlier", "completed");
};

/** The message ids of the user messages that carry the words, as t3code's timeline draws them. */
const shownAs = (projection: OrchestrationV2ThreadProjection) =>
  projection.visibleTurnItems.flatMap((row) =>
    row.item.type === "user_message" && row.item.text === WORDS ? [row.item.messageId] : [],
  );

const eventually = (condition: () => boolean, what: string) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (condition()) return;
      yield* Effect.sleep("30 millis");
    }
    return yield* Effect.die(new Error(`Timed out waiting for ${what}.`));
  });

const mendTurnsOf = (mend: FakeMend) => mend.workbench.turns.get("session-1") ?? [];

describe("a message whose answer has not come back (SLNT-1668)", () => {
  it.live("shows once while Mend's answer is on its way, also to a client that resumes", () =>
    Effect.gen(function* () {
      const mend = yield* startFakeMend;
      setup(mend);
      const answer = Promise.withResolvers<void>();
      // Mend takes the message and stores its turn; only its answer is held.
      mend.workbench.holds.push({
        method: "POST",
        path: /\/messages$/,
        until: answer.promise,
        reached: () => {},
      });
      yield* Effect.gen(function* () {
        yield* Effect.addFinalizer(() => Effect.sync(() => answer.resolve()));
        const { rpc } = yield* pairAndConnect(mend, "SENT-ONCE");
        const projection = rpc[methods.getThreadProjection]({ threadId: THREAD });
        // A client subscribed before it sends, and drops off just after.
        const before = yield* Effect.scoped(
          Effect.gen(function* () {
            const thread = yield* feed(rpc[methods.subscribeThread]({ threadId: THREAD }));
            const opened = yield* thread.next(
              (item): item is Extract<OrchestrationV2ThreadStreamItem, { kind: "snapshot" }> =>
                item.kind === "snapshot",
            );
            return opened.snapshotSequence;
          }),
        );
        yield* Effect.forkChild(rpc[methods.dispatchCommand](send("message-mine")));
        yield* eventually(() => mendTurnsOf(mend).length === 2, "Mend's turn for the message");
        // The gateway reads the turn while the answer is still held: its run is running.
        let during = yield* projection;
        for (let attempt = 0; attempt < 100; attempt++) {
          if (during.runs.some((run) => run.status === "running")) break;
          yield* Effect.sleep("30 millis");
          during = yield* projection;
        }
        assert.isTrue(
          during.runs.some((run) => run.status === "running"),
          "the gateway read Mend's turn before its answer",
        );
        assert.deepStrictEqual(shownAs(during), ["message-mine"]);
        assert.strictEqual(
          during.runs.find((run) => run.status === "running")?.userMessageId,
          "message-mine",
        );

        // The client that dropped off resumes after its sequence, and another opens afresh.
        const missed = yield* Effect.scoped(
          Effect.gen(function* () {
            const thread = yield* feed(
              rpc[methods.subscribeThread]({ threadId: THREAD, afterSequence: before }),
            );
            const items: Array<OrchestrationV2ThreadStreamItem> = [];
            yield* thread.quiet((item) => {
              items.push(item);
              return false;
            });
            return items;
          }),
        );
        const resumedRows = missed.flatMap((item) =>
          item.kind === "snapshot"
            ? shownAs(item.projection)
            : item.kind === "event" &&
                item.event.type === "turn-item.updated" &&
                item.event.payload.type === "user_message" &&
                item.event.payload.text === WORDS
              ? [item.event.payload.messageId]
              : [],
        );
        assert.isAbove(resumedRows.length, 0, "the resumed client hears of the message");
        assert.deepStrictEqual([...new Set(resumedRows)], ["message-mine"]);

        answer.resolve();
        yield* eventually(() => mend.workbench.messageReceipts.size === 1, "Mend's answer");
        yield* Effect.sleep("200 millis");
        const after = yield* projection;
        assert.deepStrictEqual(shownAs(after), ["message-mine"]);
        assert.lengthOf(after.runs, 2);
      }).pipe(Effect.scoped, Effect.provide(gatewayTestLayer(mend.url)));
    }),
  );
});

describe("a message queued behind a running turn (SLNT-1672)", () => {
  it.live("shows only in T3's Queued panel until it is sent, then once in the timeline", () =>
    Effect.gen(function* () {
      const mend = yield* startFakeMend;
      mend.workbench.addProject("project-1", "mend");
      mend.workbench.addSession({
        id: "session-1",
        projectId: "project-1",
        harness: "claude",
        permissionMode: "bypass",
      });
      const working = mend.workbench.addTurn("session-1", "Earlier", "running");
      yield* Effect.gen(function* () {
        const { rpc } = yield* pairAndConnect(mend, "QUEUED-ONCE");
        const projection = rpc[methods.getThreadProjection]({ threadId: THREAD });
        const thread = yield* feed(rpc[methods.subscribeThread]({ threadId: THREAD }));
        yield* thread.next(
          (item): item is Extract<OrchestrationV2ThreadStreamItem, { kind: "snapshot" }> =>
            item.kind === "snapshot",
        );
        /** Whether a stream item draws the message as a timeline row. */
        const drawsTheMessage = (item: OrchestrationV2ThreadStreamItem) =>
          item.kind === "snapshot"
            ? shownAs(item.projection).includes(MessageId.make("message-queued"))
            : item.kind === "event" &&
              item.event.type === "turn-item.updated" &&
              item.event.payload.type === "user_message" &&
              item.event.payload.messageId === "message-queued";

        yield* rpc[methods.dispatchCommand](send("message-queued"));
        const queued = yield* projection;
        // What T3 Code's Queued panel reads: a queued run and its message.
        assert.strictEqual(
          queued.runs.find((run) => run.userMessageId === "message-queued")?.status,
          "queued",
        );
        assert.strictEqual(
          queued.messages.find((message) => message.id === "message-queued")?.text,
          WORDS,
        );
        // What its timeline reads: no row for it, in the projection or on the stream.
        assert.deepStrictEqual(shownAs(queued), []);
        assert.isUndefined(
          queued.turnItems.find(
            (item) => item.type === "user_message" && item.messageId === "message-queued",
          ),
        );
        assert.isTrue(yield* thread.quiet(drawsTheMessage), "the stream draws no queued row");

        // The running turn ends; the gateway sends the message and Mend opens its turn.
        mend.workbench.setTurn(working, "completed");
        yield* thread.next(
          (item): item is OrchestrationV2ThreadStreamItem => drawsTheMessage(item),
          "5 seconds",
        );
        let sent = yield* projection;
        for (let attempt = 0; attempt < 100; attempt++) {
          if (
            sent.runs.some(
              (run) => run.userMessageId === "message-queued" && run.status === "running",
            )
          )
            break;
          yield* Effect.sleep("30 millis");
          sent = yield* projection;
        }
        assert.strictEqual(
          sent.runs.find((run) => run.userMessageId === "message-queued")?.status,
          "running",
        );
        assert.lengthOf(mendTurnsOf(mend), 2, "Mend took the message once");
        assert.deepStrictEqual(shownAs(sent), ["message-queued"]);
      }).pipe(Effect.scoped, Effect.provide(gatewayTestLayer(mend.url)));
    }),
  );
});

const turn = (id: string, ordinal: number, input = WORDS, origin = "request") => ({
  id,
  ordinal,
  input,
  origin,
});
const none = () => false;

describe("turnAwaitingAnswer", () => {
  const sent = (
    afterOrdinal: number | null | undefined,
    uncertain = true,
    state: QueueEntry["state"] = "sending",
  ): QueueEntry => {
    const entry = newEntry({
      runId: "run",
      messageId: "message",
      text: WORDS,
      requestedAt: "2026-12-08T21:12:25Z",
      token: "token",
      sender: "sender",
      historyPosition: { historyRevision: 0, worktreeEpoch: 0 },
      postId: "20a6ca2d-3280-45c6-8348-e8bd39dd6bcb",
    });
    if (entry.post !== null) {
      entry.post.input = WORDS;
      entry.post.uncertain = uncertain;
      entry.post.afterOrdinal = afterOrdinal;
    }
    entry.state = state;
    return entry;
  };
  it("takes the first newer request turn with exactly the bytes sent", () => {
    const turns = [turn("old", 0), turn("theirs", 1, `${WORDS} `), turn("mine", 2), turn("x", 3)];
    assert.strictEqual(turnAwaitingAnswer(sent(0), turns, none)?.id, "mine");
  });

  it("never takes a turn from before the post, an agent's turn, or one already named", () => {
    assert.isNull(turnAwaitingAnswer(sent(1), [turn("old", 0), turn("older", 1)], none));
    assert.isNull(turnAwaitingAnswer(sent(0), [turn("agent", 1, WORDS, "harness")], none));
    assert.isNull(turnAwaitingAnswer(sent(0), [turn("kept", 1)], (id) => id === "kept"));
  });

  it("takes nothing once the post is certain, held after a lost answer, or kept without its ordinal", () => {
    assert.isNull(turnAwaitingAnswer(sent(0, false), [turn("mine", 1)], none));
    assert.isNull(turnAwaitingAnswer(sent(0, true, "queued"), [turn("mine", 1)], none));
    assert.isNull(turnAwaitingAnswer(sent(undefined), [turn("mine", 1)], none));
    assert.isNull(turnAwaitingAnswer(sent(null), [turn("mine", 1)], none));
  });
});
