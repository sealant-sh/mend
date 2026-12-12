import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  WS_METHODS,
  CommandId,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2Run,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadStreamItem,
} from "@mend/t3-contracts";
import { assert, describe, it, TestClock } from "@mend/test-ci/effect-vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import { mendAnswersOf, mendDecisionOf } from "../src/commands.ts";
import type { MendCommand } from "../src/mend-client.ts";
import type { QueueTimings } from "../src/queue.ts";
import { startFakeMend, type FakeMend } from "./support/fake-mend.ts";
import { feed } from "./support/feed.ts";
import { openGatewayState } from "./support/gateway-state.ts";
import { gatewayTestLayer, type LaunchObserver } from "./support/gateway.ts";
import { keyedMessageFields } from "./support/keyed-message.ts";
import { pairAndConnect } from "./support/rpc.ts";
import { GatewayTimers, withGatewayTimers } from "./support/timers.ts";

/**
 * Phase 1's commands (ADR 0012, "The surface"): a follow-up, also after the idle stop; the
 * gateway's queue; an interrupt that holds it; and answers to what the agent asks under `ask`.
 */

const withGateway = <A, E, R>(
  test: (mend: FakeMend) => Effect.Effect<A, E, R>,
  statePath?: string,
  options: {
    readonly hubIdleTimeToLive?: Duration.Input;
    readonly queueTimings?: Partial<QueueTimings>;
    readonly launchObserver?: LaunchObserver;
  } = {},
) =>
  Effect.gen(function* () {
    const mend = yield* startFakeMend;
    return yield* test(mend).pipe(
      Effect.scoped,
      Effect.provide(gatewayTestLayer(mend.url, statePath, options)),
    );
  });

type Item = OrchestrationV2ThreadStreamItem;
type ShellItem = OrchestrationV2ShellStreamItem;

let commands = 0;
const commandId = () => CommandId.make(`command-${++commands}`);

const message = (threadId: string, messageId: string, text: string) =>
  ({
    type: "message.dispatch",
    commandId: commandId(),
    createdBy: "user",
    creationSource: "web",
    threadId: ThreadId.make(threadId),
    messageId: MessageId.make(messageId),
    text,
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
  }) as const;

/** The next upsert of a run that `accept` takes. */
const runEvent =
  (accept: (run: OrchestrationV2Run) => boolean) =>
  (item: Item): item is Extract<Item, { kind: "event" }> =>
    item.kind === "event" && item.event.type === "run.updated" && accept(item.event.payload);

/** Waits for a condition on the fake Mend, as a client waits for Mend to act. */
const eventually = (condition: () => boolean, what: string) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (condition()) return;
      yield* Effect.sleep("50 millis");
    }
    return yield* Effect.die(new Error(`Timed out waiting for ${what}.`));
  });

const setup = (
  mend: FakeMend,
  options: { readonly steer?: boolean; readonly ask?: boolean } = {},
) => {
  mend.workbench.addProject("project-1", "mend");
  mend.workbench.addSession({
    id: "session-1",
    projectId: "project-1",
    harness: "codex",
    permissionMode: options.ask === true ? "ask" : "bypass",
    ...(options.steer === undefined ? {} : { steer: options.steer }),
  });
};

const posts = (mend: FakeMend, suffix: string) =>
  mend.workbench.calls.filter(
    (call) =>
      call.method === "POST" &&
      (call.path.endsWith(suffix) || (suffix === "/turns" && call.path.endsWith("/messages"))),
  );

describe("message.dispatch", () => {
  it.live("shows starting before the authorization read answers, then keeps one run identity", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        setup(mend);
        const { rpc } = yield* pairAndConnect(mend, "SEND-FEEDBACK");
        const thread = yield* feed(
          rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
            threadId: ThreadId.make("session-1"),
          }),
        );
        yield* thread.next(
          (item): item is Extract<Item, { kind: "snapshot" }> => item.kind === "snapshot",
        );
        const detail = Promise.withResolvers<void>();
        yield* Effect.addFinalizer(() => Effect.sync(() => detail.resolve()));
        mend.workbench.holds.push({
          method: "GET",
          path: /\/api\/sessions\/session-1$/,
          until: detail.promise,
          reached: () => {},
        });
        const sending = yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
          ...message("session-1", "message-instant", "Start now"),
          dispatchMode: { type: "start_immediately" },
          deliveryIntent: "auto",
        }).pipe(Effect.forkChild);
        // The authorization read stays held until `detail` resolves below, so whatever the
        // runner's speed, a starting run seen here was shown before that read answered.
        const starting = yield* thread.next(
          runEvent((run) => run.userMessageId === "message-instant" && run.status === "starting"),
        );
        assert.lengthOf(posts(mend, "/turns"), 0);
        detail.resolve();
        yield* Fiber.join(sending);
        const running = yield* thread.next(
          runEvent((run) => run.userMessageId === "message-instant" && run.status === "running"),
        );
        if (starting.event.type === "run.updated" && running.event.type === "run.updated")
          assert.strictEqual(running.event.payload.id, starting.event.payload.id);
        const projection = yield* rpc[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
          threadId: ThreadId.make("session-1"),
        });
        assert.lengthOf(projection.runs, 1);
        assert.lengthOf(posts(mend, "/turns"), 1);
      }),
    ),
  );

  it.live("corrects immediate sending feedback with the authorization refusal", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        setup(mend, { steer: false });
        const { rpc } = yield* pairAndConnect(mend, "SEND-REFUSAL");
        const thread = yield* feed(
          rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
            threadId: ThreadId.make("session-1"),
          }),
        );
        yield* thread.next(
          (item): item is Extract<Item, { kind: "snapshot" }> => item.kind === "snapshot",
        );
        const detail = Promise.withResolvers<void>();
        yield* Effect.addFinalizer(() => Effect.sync(() => detail.resolve()));
        mend.workbench.holds.push({
          method: "GET",
          path: /\/api\/sessions\/session-1$/,
          until: detail.promise,
          reached: () => {},
        });
        const sending = yield* Effect.exit(
          rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
            message("session-1", "message-refused", "Start now"),
          ),
        ).pipe(Effect.forkChild);
        // The authorization read stays held until `detail` resolves, so a starting run seen here
        // was shown before the refusal answered.
        yield* thread.next(
          runEvent((run) => run.userMessageId === "message-refused" && run.status === "starting"),
        );
        detail.resolve();
        assert.isTrue(Exit.isFailure(yield* Fiber.join(sending)));
        yield* thread.next(
          runEvent((run) => run.userMessageId === "message-refused" && run.status === "failed"),
        );
        const error = yield* thread.next(
          (item): item is Extract<Item, { kind: "event" }> =>
            item.kind === "event" &&
            item.event.type === "turn-item.updated" &&
            item.event.payload.type === "error",
        );
        if (error.event.type === "turn-item.updated" && error.event.payload.type === "error")
          assert.include(error.event.payload.failure.message, "not yours to steer");
        assert.lengthOf(posts(mend, "/turns"), 0);
      }),
    ),
  );
  it.live(
    "never sends a second turn while one is open, though a read from before it was sent lands after",
    () =>
      withGateway((mend) =>
        Effect.gen(function* () {
          setup(mend);
          const open = mend.workbench.addTurn("session-1", "A long job");
          const { rpc } = yield* pairAndConnect(mend, "STALE-READ");
          yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
            message("session-1", "message-first", "First"),
          );
          yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
            message("session-1", "message-second", "Second"),
          );
          // Every read of the turns answers late what it read when asked.
          mend.workbench.turnsReadDelayMs = 300;
          mend.workbench.setTurn(open, "completed");
          // A second pointer while the first read is under way: its read starts once that one
          // lands, around when "First" is sent, and may answer from before Mend took it.
          // Real time: the first read is in flight on the fake Mend's 300 ms setTimeout
          yield* Effect.sleep("100 millis");
          mend.workbench.emit({
            type: "agent-conversation",
            sessionId: "session-1",
            projectId: "project-1",
          });
          yield* eventually(() => posts(mend, "/turns").length === 1, "the first message");
          // "First" runs in Mend: nothing else goes out, whatever read lands late.
          // Real time: late reads land on the fake Mend's 300 ms setTimeouts; nothing may go out
          yield* Effect.sleep("1500 millis");
          assert.strictEqual(posts(mend, "/turns").length, 1);
          mend.workbench.turnsReadDelayMs = 0;
          const [, first] = mend.workbench.turns.get("session-1") ?? [];
          if (first !== undefined) mend.workbench.setTurn(first, "completed");
          yield* eventually(() => posts(mend, "/turns").length === 2, "the second message");
        }),
      ),
  );

  it.live(
    "sends a follow-up as a turn, queues the next behind it, and keeps the client's ids",
    () =>
      withGateway((mend) =>
        Effect.gen(function* () {
          setup(mend);
          const { rpc } = yield* pairAndConnect(mend, "FOLLOWUP");
          const thread = yield* feed(
            rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
              threadId: ThreadId.make("session-1"),
            }),
          );
          yield* thread.next(
            (item): item is Extract<Item, { kind: "snapshot" }> => item.kind === "snapshot",
          );

          // The first message goes straight to the live agent.
          const result = yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
            message("session-1", "message-a", "Add a test"),
          );
          assert.isAbove(result.sequence, 0);
          yield* eventually(() => posts(mend, "/turns").length === 1, "the first turn");
          assert.deepStrictEqual(posts(mend, "/turns")[0]?.body, {
            ...keyedMessageFields(posts(mend, "/turns")[0]?.body),
            selection: {
              harness: "codex",
              model: "gpt-6.1-sol",
              effort: null,
              permissionMode: "bypass",
              interactionMode: "default",
            },
            input: "Add a test",
          });
          const running = yield* thread.next(
            runEvent((run) => run.userMessageId === "message-a" && run.status === "running"),
          );
          const runId = running.event.type === "run.updated" ? running.event.payload.id : null;
          assert.isTrue(runId?.startsWith("t3-run:"));

          // The second waits behind it, in the gateway's queue.
          yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
            message("session-1", "message-b", "Then run it"),
          );
          const queued = yield* thread.next(
            runEvent((run) => run.userMessageId === "message-b" && run.status === "queued"),
          );
          assert.isTrue(
            queued.event.type === "run.updated" && queued.event.payload.queuePosition === 1,
          );
          assert.strictEqual(posts(mend, "/turns").length, 1);

          // The turn ends; the queued message goes out, and the first run kept its id.
          const turn = mend.workbench.turns.get("session-1")?.[0];
          assert.isDefined(turn);
          if (turn === undefined) return;
          mend.workbench.setTurn(turn, "completed");
          yield* thread.next(runEvent((run) => run.id === runId && run.status === "completed"));
          yield* eventually(() => posts(mend, "/turns").length === 2, "the queued turn");
          assert.deepStrictEqual(posts(mend, "/turns")[1]?.body, {
            ...keyedMessageFields(posts(mend, "/turns")[1]?.body),
            selection: {
              harness: "codex",
              model: "gpt-6.1-sol",
              effort: null,
              permissionMode: "bypass",
              interactionMode: "default",
            },
            input: "Then run it",
          });
          yield* thread.next(
            runEvent((run) => run.userMessageId === "message-b" && run.status === "running"),
          );
        }),
      ),
  );

  it.live("sends to a waiting import before the client subscribes to its history", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        const { workbench } = mend;
        workbench.addProject("shop", "shop");
        workbench.addWaitingImport("shop", "order");
        const position = { historyRevision: 7, worktreeEpoch: 2 };
        workbench.nativeHistories.set("order", { observations: [], fork: null, position });
        const { rpc } = yield* pairAndConnect(mend, "BEFORE-VIEW");
        yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
          message("order", "follow-up", "Check tax as well"),
        );
        yield* eventually(() => posts(mend, "/turns").length === 1, "the first follow-up");
        assert.include(posts(mend, "/turns")[0]?.body, { input: "Check tax as well" });
        assert.deepInclude(posts(mend, "/turns")[0]?.body, { historyPosition: position });
      }),
    ),
  );

  it.live("starts an imported Antigravity conversation from its first T3 message", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        const { workbench } = mend;
        workbench.addProject("shop", "shop");
        const session = workbench.addSession({
          id: "imported",
          projectId: "shop",
          harness: "antigravity",
        });
        workbench.agents.delete(session.id);
        Object.assign(session, {
          importedConversationWaiting: true,
          importedPermissionMode: "ask",
          status: "starting",
          model: "gemini-4-neon",
          effort: "high",
        });
        workbench.addTurn(session.id, "Fix the total", "completed");
        const { rpc } = yield* pairAndConnect(mend, "FIRST-SEND");
        const config = yield* rpc[WS_METHODS.serverGetConfig]({});
        assert.isTrue(
          resolveProjectProviderInstanceEnabled(
            config.settings,
            null,
            ProviderInstanceId.make("antigravity"),
          ),
        );
        const thread = yield* feed(
          rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
            threadId: ThreadId.make(session.id),
          }),
        );
        const snapshot = yield* thread.next(
          (item): item is Extract<Item, { kind: "snapshot" }> => item.kind === "snapshot",
        );
        assert.strictEqual(snapshot.projection.providerSessions[0]?.status, "stopped");
        yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
          message(session.id, "follow-up", "And test it"),
        );
        yield* eventually(() => posts(mend, "/turns").length === 1, "the first follow-up");
        assert.deepStrictEqual(
          posts(mend, "/launch").map((post) => post.body),
          [{ mode: "protocol" }],
        );
        assert.deepStrictEqual(posts(mend, "/turns")[0]?.body, {
          ...keyedMessageFields(posts(mend, "/turns")[0]?.body),
          selection: {
            harness: "antigravity",
            model: "gemini-4-neon",
            effort: "high",
            permissionMode: "ask",
            interactionMode: "default",
          },
          input: "And test it",
        });
      }),
    ),
  );

  it.live(
    "launches a stopped session again with the message, bringing the agent up, then sending the message as a turn",
    () =>
      withGateway((mend) =>
        Effect.gen(function* () {
          setup(mend, { ask: true });
          // The 15-minute idle stop ended the agent.
          mend.workbench.stopAgent("session-1");
          const { rpc } = yield* pairAndConnect(mend, "RELAUNCH");
          const thread = yield* feed(
            rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
              threadId: ThreadId.make("session-1"),
            }),
          );
          const snapshot = yield* thread.next(
            (item): item is Extract<Item, { kind: "snapshot" }> => item.kind === "snapshot",
          );
          assert.strictEqual(snapshot.projection.providerSessions[0]?.status, "stopped");

          yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
            message("session-1", "message-c", "Pick it up again"),
          );
          yield* thread.next(
            runEvent((run) => run.userMessageId === "message-c" && run.status === "preparing"),
          );
          yield* eventually(() => posts(mend, "/launch").length === 1, "the launch");
          // No prompt and no options: the launch only brings the agent up, on what it last
          // recorded (mend#493), so ask stays ask and nothing the gateway cached can go stale.
          assert.deepStrictEqual(posts(mend, "/launch")[0]?.body, { mode: "protocol" });
          // Once Mend reports the agent live, the message goes out as a turn, whose id Mend answers.
          yield* eventually(() => posts(mend, "/turns").length === 1, "the message's turn");
          assert.deepStrictEqual(posts(mend, "/turns")[0]?.body, {
            ...keyedMessageFields(posts(mend, "/turns")[0]?.body),
            selection: {
              harness: "codex",
              model: "gpt-6.1-sol",
              effort: null,
              permissionMode: "ask",
              interactionMode: "default",
            },
            input: "Pick it up again",
          });
          const adopted = yield* thread.next(
            runEvent((run) => run.userMessageId === "message-c" && run.status === "running"),
          );
          assert.isTrue(
            adopted.event.type === "run.updated" && adopted.event.payload.id.startsWith("t3-run:"),
          );
        }),
      ),
  );

  it.live("refuses a session the person may not steer, with t3code's authorization error", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        setup(mend, { steer: false });
        const { rpc } = yield* pairAndConnect(mend, "NOTMINE");
        const exit = yield* Effect.exit(
          rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](message("session-1", "message-d", "Hi")),
        );
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit)) {
          assert.strictEqual(
            Option.getOrUndefined(Cause.findErrorOption(exit.cause))?._tag,
            "EnvironmentAuthorizationError",
          );
        }
        assert.strictEqual(posts(mend, "/turns").length, 0);

        // Changing the next-turn preference requires the same steering authorization.
        const fork = yield* Effect.exit(
          rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
            type: "queue.resume",
            commandId: commandId(),
            threadId: ThreadId.make("session-1"),
          }).pipe(
            Effect.andThen(
              rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
                type: "thread.interaction-mode.set",
                commandId: commandId(),
                threadId: ThreadId.make("session-1"),
                interactionMode: "plan",
              }),
            ),
          ),
        );
        assert.isTrue(Exit.isFailure(fork));
        if (Exit.isFailure(fork)) {
          assert.strictEqual(
            Option.getOrUndefined(Cause.findErrorOption(fork.cause))?._tag,
            "EnvironmentAuthorizationError",
          );
          assert.isFalse(Cause.hasDies(fork.cause));
        }
      }),
    ),
  );
});

describe("review round 1", () => {
  it.live("a queued message outlives its last client", () =>
    withGateway(
      (mend) =>
        Effect.gen(function* () {
          setup(mend);
          const turn = mend.workbench.addTurn("session-1", "A long job");
          yield* Effect.scoped(
            Effect.gen(function* () {
              const { rpc } = yield* pairAndConnect(mend, "LEAVING");
              yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
                message("session-1", "message-left", "Then this"),
              );
            }),
          );
          // The client is gone for longer than an idle hub lives.
          // Real time: the gateway must take the real socket close before the idle window counts
          yield* Effect.sleep("800 millis");
          mend.workbench.setTurn(turn, "completed");
          yield* eventually(() => posts(mend, "/turns").length === 1, "the queued turn");
          assert.deepStrictEqual(posts(mend, "/turns")[0]?.body, {
            ...keyedMessageFields(posts(mend, "/turns")[0]?.body),
            selection: {
              harness: "codex",
              model: "gpt-6.1-sol",
              effort: null,
              permissionMode: "bypass",
              interactionMode: "default",
            },
            input: "Then this",
          });
        }),
      undefined,
      { hubIdleTimeToLive: "200 millis" },
    ),
  );

  it.live("a launch that fails after it answered fails the message with Mend's reason", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        setup(mend);
        mend.workbench.stopAgent("session-1");
        mend.workbench.launchBringsAgentUp = false;
        const { rpc } = yield* pairAndConnect(mend, "LAUNCHFAILS");
        const thread = yield* feed(
          rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
            threadId: ThreadId.make("session-1"),
          }),
        );
        yield* thread.next(
          (item): item is Extract<Item, { kind: "snapshot" }> => item.kind === "snapshot",
        );
        yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
          message("session-1", "message-doomed", "Try this"),
        );
        yield* eventually(() => posts(mend, "/launch").length === 1, "the launch");
        // Real time: the launch's answer reaches the gateway over a socket; nothing signals it
        yield* Effect.sleep("200 millis");
        // Provisioning fails after the launch answered.
        mend.workbench.failSession("session-1", "launch failed: Transport error (POST /v1/users)");
        yield* thread.next(
          runEvent((run) => run.userMessageId === "message-doomed" && run.status === "failed"),
        );
        const failure = yield* thread.next(
          (item): item is Extract<Item, { kind: "event" }> =>
            item.kind === "event" &&
            item.event.type === "turn-item.updated" &&
            item.event.payload.type === "error",
        );
        assert.isTrue(
          failure.event.type === "turn-item.updated" &&
            failure.event.payload.type === "error" &&
            failure.event.payload.failure.message ===
              "launch failed: Transport error (POST /v1/users)",
        );
        assert.strictEqual(posts(mend, "/turns").length, 0);
        // The queue is not blocked: the next message launches again.
        mend.workbench.launchBringsAgentUp = true;
        yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
          message("session-1", "message-again", "Try again"),
        );
        yield* eventually(() => posts(mend, "/launch").length === 2, "the second launch");
        yield* eventually(() => posts(mend, "/turns").length === 1, "its turn");
      }),
    ),
  );

  it.live("a message taken back while the session launches never goes out", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        setup(mend);
        mend.workbench.stopAgent("session-1");
        mend.workbench.launchLiveDelayMs = 800;
        const { rpc } = yield* pairAndConnect(mend, "TAKEBACK");
        const thread = yield* feed(
          rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
            threadId: ThreadId.make("session-1"),
          }),
        );
        yield* thread.next(
          (item): item is Extract<Item, { kind: "snapshot" }> => item.kind === "snapshot",
        );
        yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
          message("session-1", "message-back", "Never mind"),
        );
        const preparing = yield* thread.next(
          runEvent((run) => run.userMessageId === "message-back" && run.status === "preparing"),
        );
        const runId =
          preparing.event.type === "run.updated" ? preparing.event.payload.id : RunId.make("none");
        yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
          type: "run.interrupt",
          commandId: commandId(),
          threadId: ThreadId.make("session-1"),
          runId,
          holdQueue: true,
        });
        yield* thread.next(runEvent((run) => run.id === runId && run.status === "cancelled"));
        // The agent comes up; nothing is sent, and no turn is interrupted.
        // Real time: the agent comes up on the fake Mend's 800 ms setTimeout; nothing may go out
        yield* Effect.sleep("1500 millis");
        assert.strictEqual(posts(mend, "/turns").length, 0);
        assert.strictEqual(posts(mend, "/interrupt").length, 0);
      }),
    ),
  );

  it.live("a command sent twice at once is one message", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        setup(mend);
        const { rpc } = yield* pairAndConnect(mend, "TWICE");
        const command = message("session-1", "message-once", "Only once");
        yield* Effect.all(
          [
            rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](command),
            rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](command),
          ],
          { concurrency: 2 },
        );
        yield* eventually(() => posts(mend, "/turns").length === 1, "the turn");
        // Real time: rules out a second send over the socket; no gateway timer runs under it
        yield* Effect.sleep("300 millis");
        assert.strictEqual(posts(mend, "/turns").length, 1);
      }),
    ),
  );
});

describe("review round 2", () => {
  it.live("a 401 on a message's own send refuses its device and closes its socket", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        setup(mend);
        const { rpc } = yield* pairAndConnect(mend, "SEND401");
        const thread = yield* feed(
          rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
            threadId: ThreadId.make("session-1"),
          }),
        );
        yield* thread.next(
          (item): item is Extract<Item, { kind: "snapshot" }> => item.kind === "snapshot",
        );
        mend.workbench.turnsUnauthorized = true;
        yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
          message("session-1", "message-401", "Sent by a revoked device"),
        );
        yield* eventually(() => posts(mend, "/turns").length === 1, "the send");
        // The socket closes without waiting for the device poll.
        // Real time: polls until the real socket closes
        yield* Effect.gen(function* () {
          for (;;) {
            const probe = yield* Effect.exit(
              rpc[WS_METHODS.serverProbe]({}).pipe(Effect.timeout("1 second")),
            );
            if (probe._tag === "Failure") return;
            yield* Effect.sleep("100 millis");
          }
        }).pipe(Effect.timeout("3 seconds"));
      }),
    ),
  );

  it.live(
    "revoking the last device fails what was queued, releases the lease, and stops reading",
    () =>
      withGateway(
        (mend) =>
          Effect.gen(function* () {
            setup(mend);
            mend.workbench.addTurn("session-1", "A long job");
            yield* Effect.scoped(
              Effect.gen(function* () {
                const { rpc } = yield* pairAndConnect(mend, "LASTDEVICE");
                yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
                  message("session-1", "message-queued", "Behind it"),
                );
                mend.revoke(mend.claims[0]?.token ?? "");
                mend.workbench.emit({ type: "user", userId: "user-1", facet: "devices" });
              }),
            );
            // The hub stops Mend's stream and is not held by the queue it failed.
            yield* eventually(() => mend.workbench.eventStreams === 0, "the stream to close");
            const reads = mend.workbench.calls.length;
            // Real time: rules out reads after the hub went; no gateway timer is left to run
            yield* Effect.sleep("1 second");
            assert.strictEqual(mend.workbench.calls.length, reads);
            assert.strictEqual(posts(mend, "/turns").length, 0);
          }),
        undefined,
        { hubIdleTimeToLive: "200 millis" },
      ),
  );

  it.live("interrupting a message on its way honours holdQueue", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        setup(mend);
        mend.workbench.stopAgent("session-1");
        mend.workbench.launchLiveDelayMs = 600;
        const { rpc } = yield* pairAndConnect(mend, "HOLDONWAY");
        const thread = yield* feed(
          rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
            threadId: ThreadId.make("session-1"),
          }),
        );
        yield* thread.next(
          (item): item is Extract<Item, { kind: "snapshot" }> => item.kind === "snapshot",
        );
        yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
          message("session-1", "message-1", "First"),
        );
        yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
          message("session-1", "message-2", "Second"),
        );
        const first = yield* thread.next(
          runEvent((run) => run.userMessageId === "message-1" && run.status === "preparing"),
        );
        const runId =
          first.event.type === "run.updated" ? first.event.payload.id : RunId.make("none");
        yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
          type: "run.interrupt",
          commandId: commandId(),
          threadId: ThreadId.make("session-1"),
          runId,
          holdQueue: true,
        });
        yield* thread.next(
          runEvent((run) => run.userMessageId === "message-2" && run.queueHeld === true),
        );
        // The agent comes up: the second message stays held.
        // Real time: the agent comes up on the fake Mend's 600 ms setTimeout; nothing may go out
        yield* Effect.sleep("1200 millis");
        assert.strictEqual(posts(mend, "/turns").length, 0);
        yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
          type: "queue.resume",
          commandId: commandId(),
          threadId: ThreadId.make("session-1"),
        });
        yield* eventually(() => posts(mend, "/turns").length === 1, "the resumed message");
        assert.deepStrictEqual(posts(mend, "/turns")[0]?.body, {
          ...keyedMessageFields(posts(mend, "/turns")[0]?.body),
          selection: {
            harness: "codex",
            model: "gpt-6.1-sol",
            effort: null,
            permissionMode: "bypass",
            interactionMode: "default",
          },
          input: "Second",
        });
      }),
    ),
  );

  it.live("a session that had failed before the relaunch does not fail the message", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        setup(mend);
        // An earlier launch failed; the session reads failed when the follow-up arrives.
        mend.workbench.failSession("session-1", "launch failed: an earlier attempt");
        const { rpc } = yield* pairAndConnect(mend, "STALEFAIL");
        const thread = yield* feed(
          rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
            threadId: ThreadId.make("session-1"),
          }),
        );
        yield* thread.next(
          (item): item is Extract<Item, { kind: "snapshot" }> => item.kind === "snapshot",
        );
        yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
          message("session-1", "message-ok", "Works now"),
        );
        yield* thread.next(
          runEvent((run) => run.userMessageId === "message-ok" && run.status === "running"),
        );
        assert.strictEqual(posts(mend, "/turns").length, 1);
      }),
    ),
  );

  it.live("another client's turn with the same text is never taken for the message", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        setup(mend);
        mend.workbench.stopAgent("session-1");
        mend.workbench.launchLiveDelayMs = 600;
        const { rpc } = yield* pairAndConnect(mend, "SAMETEXT");
        const thread = yield* feed(
          rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
            threadId: ThreadId.make("session-1"),
          }),
        );
        yield* thread.next(
          (item): item is Extract<Item, { kind: "snapshot" }> => item.kind === "snapshot",
        );
        yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
          message("session-1", "message-mine", "Run the tests"),
        );
        yield* eventually(() => posts(mend, "/launch").length === 1, "the launch");
        // Someone else's turn with the same words lands while the agent comes up.
        const theirs = mend.workbench.addTurn("session-1", "Run the tests", "completed");
        // Real time: the agent comes up on the fake Mend's 600 ms setTimeout
        yield* eventually(() => posts(mend, "/turns").length === 1, "the message's own turn");
        const mine = yield* thread.next(
          runEvent((run) => run.userMessageId === "message-mine" && run.status !== "preparing"),
        );
        // Theirs keeps its own id and message; ours is the turn POST /turns answered.
        const projection = yield* rpc[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
          threadId: ThreadId.make("session-1"),
        });
        const theirRun = projection.runs.find((run) => run.id === theirs.id);
        assert.isDefined(theirRun);
        assert.notStrictEqual(theirRun?.userMessageId, "message-mine");
        assert.isTrue(mine.event.type === "run.updated" && mine.event.payload.id !== theirs.id);
      }),
    ),
  );

  it.effect("a session removed with queued work fails it and lets the hub go", () =>
    withGateway(
      (mend) =>
        Effect.gen(function* () {
          const timers = yield* GatewayTimers;
          setup(mend);
          mend.workbench.addTurn("session-1", "A long job");
          yield* Effect.scoped(
            Effect.gen(function* () {
              const { rpc } = yield* pairAndConnect(mend, "REMOVED");
              const thread = yield* feed(
                rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
                  threadId: ThreadId.make("session-1"),
                }),
              );
              yield* TestClock.withLive(
                thread.next(
                  (item): item is Extract<Item, { kind: "snapshot" }> => item.kind === "snapshot",
                ),
              );
              yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
                message("session-1", "message-orphan", "Behind it"),
              );
              const shell = yield* feed(rpc[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}));
              mend.workbench.removeSession("session-1");
              yield* TestClock.withLive(
                shell.next(
                  (item): item is Extract<typeof item, { kind: "thread.removed" }> =>
                    item.kind === "thread.removed",
                ),
              );
            }),
          );
          // No client and nothing that can progress: the hub goes after its idle time, and its
          // stream with it.
          yield* timers.runOut(
            "200 millis",
            "the idle hub's time to live",
            Effect.sync(() => assert.strictEqual(mend.workbench.eventStreams, 1)),
          );
          yield* TestClock.withLive(
            eventually(() => mend.workbench.eventStreams === 0, "the hub to go"),
          );
          assert.strictEqual(posts(mend, "/turns").length, 0);
        }),
      undefined,
      { hubIdleTimeToLive: "200 millis" },
    ).pipe(withGatewayTimers),
  );
});

describe("review round 3", () => {
  // Reproduction from the round-3 review (repro-wedge.test.ts), kept as a regression test.
  it.effect("a relaunch Mend forgets neither wedges the queue nor holds the hub", () =>
    withGateway(
      (mend) =>
        Effect.gen(function* () {
          const timers = yield* GatewayTimers;
          const { workbench } = mend;
          setup(mend);
          const session = workbench.sessions.get("session-1");
          workbench.stopAgent("session-1");
          workbench.launchBringsAgentUp = false;
          yield* Effect.scoped(
            Effect.gen(function* () {
              const { rpc } = yield* pairAndConnect(mend, "WEDGE");
              const thread = yield* feed(
                rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
                  threadId: ThreadId.make("session-1"),
                }),
              );
              yield* TestClock.withLive(
                thread.next(
                  (item): item is Extract<Item, { kind: "snapshot" }> => item.kind === "snapshot",
                ),
              );
              yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
                message("session-1", "message-first", "first"),
              );
              const preparing = yield* TestClock.withLive(
                thread.next(
                  runEvent(
                    (run) => run.userMessageId === "message-first" && run.status === "preparing",
                  ),
                ),
              );
              const runId =
                preparing.event.type === "run.updated"
                  ? preparing.event.payload.id
                  : RunId.make("none");
              // Mend answered the launch: the queue waits on its deadline.
              yield* timers.parked("1 second", "the first launch's deadline");
              // Mend restarts mid-launch: the row reads settled `stopped` again, updatedAt unchanged.
              if (session !== undefined) session.status = "stopped";
              workbench.emit({ type: "session", sessionId: "session-1", projectId: "project-1" });
              // Real time: the gateway's read of the stopped row lands with nothing to signal it
              yield* TestClock.withLive(Effect.sleep("300 millis"));
              // Taken back, it stops blocking at once: the next message moves.
              yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
                type: "run.interrupt",
                commandId: commandId(),
                threadId: ThreadId.make("session-1"),
                runId,
                holdQueue: false,
              });
              yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
                message("session-1", "message-second", "second"),
              );
              yield* TestClock.withLive(
                eventually(() => posts(mend, "/launch").length === 2, "the second launch"),
              );
              // And a launch that never brings the agent up fails at its deadline.
              yield* timers.runOut("1 second", "the second launch's deadline");
              yield* TestClock.withLive(
                thread.next(
                  runEvent(
                    (run) => run.userMessageId === "message-second" && run.status === "failed",
                  ),
                ),
              );
            }),
          );
          // Nothing can progress: the hub goes after its idle time.
          yield* timers.runOut(
            "200 millis",
            "the idle hub's time to live",
            Effect.sync(() => assert.strictEqual(workbench.eventStreams, 1)),
          );
          yield* TestClock.withLive(
            eventually(() => workbench.eventStreams === 0, "the hub to go"),
          );
          assert.strictEqual(posts(mend, "/turns").length, 0);
        }),
      undefined,
      { hubIdleTimeToLive: "200 millis", queueTimings: { launchDeadlineMs: 1_000 } },
    ).pipe(withGatewayTimers),
  );

  // Reproduction from the round-3 review (repro-hotloop.test.ts), kept as a regression test.
  it.effect(
    "a 409 while the row reads running is retried after a backoff and a fresh read, not looped",
    () =>
      withGateway(
        (mend) =>
          Effect.gen(function* () {
            const timers = yield* GatewayTimers;
            setup(mend);
            const { rpc } = yield* pairAndConnect(mend, "HOTLOOP");
            const thread = yield* feed(
              rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
                threadId: ThreadId.make("session-1"),
              }),
            );
            yield* TestClock.withLive(
              thread.next(
                (item): item is Extract<Item, { kind: "snapshot" }> => item.kind === "snapshot",
              ),
            );
            mend.workbench.turnsNotLive = true;
            yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
              message("session-1", "message-busy", "hello"),
            );
            // The first 409 waits out its backoff, the second waits out a doubled one: one second
            // in, the gateway has tried twice and waits.
            yield* timers.runOut("500 millis", "the backoff after the first 409");
            yield* timers.parked("1 second", "the backoff after the second 409");
            yield* TestClock.adjust("500 millis");
            const tried = posts(mend, "/turns").length;
            assert.isAtMost(tried, 2, `POST /turns ${tried} times in 1 s`);
            // Mend takes turns again: after its backoff and a fresh read, the message goes out.
            mend.workbench.turnsNotLive = false;
            yield* timers.runOut("1 second", "the backoff after the second 409");
            yield* TestClock.withLive(
              thread.next(
                runEvent((run) => run.userMessageId === "message-busy" && run.status === "running"),
                "10 seconds",
              ),
            );
            assert.isAtMost(posts(mend, "/turns").length, tried + 2);
          }),
        undefined,
        { queueTimings: { retryBaseMs: 500, retryMaxMs: 1_000 } },
      ).pipe(withGatewayTimers),
  );

  it.effect(
    "a message Mend keeps answering not-live fails at its deadline with Mend's reason",
    () =>
      withGateway(
        (mend) =>
          Effect.gen(function* () {
            const timers = yield* GatewayTimers;
            setup(mend);
            const { rpc } = yield* pairAndConnect(mend, "NOTLIVEDEADLINE");
            const thread = yield* feed(
              rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
                threadId: ThreadId.make("session-1"),
              }),
            );
            yield* TestClock.withLive(
              thread.next(
                (item): item is Extract<Item, { kind: "snapshot" }> => item.kind === "snapshot",
              ),
            );
            mend.workbench.turnsNotLive = true;
            yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
              message("session-1", "message-stuck", "hello"),
            );
            const failed = yield* TestClock.withLive(
              thread.next(
                runEvent((run) => run.userMessageId === "message-stuck" && run.status === "failed"),
                "10 seconds",
              ),
            ).pipe(Effect.forkChild);
            // Each 409 waits out its backoff, until the send deadline.
            yield* timers.drive(
              { within: "1500 millis", deadline: "10 seconds" },
              () => failed.pollUnsafe() !== undefined,
              "the send deadline",
            );
            yield* Fiber.join(failed);
            const failure = yield* TestClock.withLive(
              thread.next(
                (item): item is Extract<Item, { kind: "event" }> =>
                  item.kind === "event" &&
                  item.event.type === "turn-item.updated" &&
                  item.event.payload.type === "error",
              ),
            );
            assert.isTrue(
              failure.event.type === "turn-item.updated" &&
                failure.event.payload.type === "error" &&
                failure.event.payload.failure.message.includes("ProtocolSessionNotLive"),
            );
            assert.isAtMost(posts(mend, "/turns").length, 6);
          }),
        undefined,
        { queueTimings: { retryBaseMs: 200, retryMaxMs: 400, sendDeadlineMs: 1_500 } },
      ).pipe(withGatewayTimers),
  );

  it.live(
    "a relaunch that races another client's launch waits for the agent instead of failing",
    () =>
      withGateway((mend) =>
        Effect.gen(function* () {
          setup(mend);
          mend.workbench.stopAgent("session-1");
          mend.workbench.launchRefusal = {
            kind: "under way",
            words: "starting · a launch of this session is already under way · nothing new started",
          };
          mend.workbench.launchLiveDelayMs = 500;
          const { rpc } = yield* pairAndConnect(mend, "RACE");
          const thread = yield* feed(
            rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
              threadId: ThreadId.make("session-1"),
            }),
          );
          yield* thread.next(
            (item): item is Extract<Item, { kind: "snapshot" }> => item.kind === "snapshot",
          );
          yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
            message("session-1", "message-race", "Go on"),
          );
          // Real time: the agent comes up on the fake Mend's 500 ms setTimeout
          yield* eventually(() => posts(mend, "/turns").length === 1, "the message's turn");
          assert.strictEqual(posts(mend, "/launch").length, 1);
          yield* thread.next(
            runEvent((run) => run.userMessageId === "message-race" && run.status === "running"),
          );
        }),
      ),
  );
});

describe("a relaunch Mend refuses because the agent is up (SLNT-167)", () => {
  it.live("delivers the queued message by POST /turns instead of failing it", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        setup(mend);
        mend.workbench.stopAgent("session-1");
        // Another client brought the agent up after this gateway read it stopped.
        mend.workbench.launchRefusal = { kind: "agent live" };
        const { rpc } = yield* pairAndConnect(mend, "LIVE");
        const thread = yield* feed(
          rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
            threadId: ThreadId.make("session-1"),
          }),
        );
        yield* thread.next(
          (item): item is Extract<Item, { kind: "snapshot" }> => item.kind === "snapshot",
        );
        yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
          message("session-1", "message-live", "Go on"),
        );
        yield* eventually(() => posts(mend, "/turns").length === 1, "the message's turn");
        assert.strictEqual(posts(mend, "/launch").length, 1);
        yield* thread.next(
          runEvent((run) => run.userMessageId === "message-live" && run.status === "running"),
        );
      }),
    ),
  );
});

describe("a send refused after the idle stop (SLNT-1500)", () => {
  it.effect(
    "is retried on a project read begun after the refusal, not one begun before the stop",
    () =>
      withGateway((mend) =>
        Effect.gen(function* () {
          const timers = yield* GatewayTimers;
          setup(mend);
          const { rpc } = yield* pairAndConnect(mend, "STALEREAD");
          const thread = yield* feed(
            rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
              threadId: ThreadId.make("session-1"),
            }),
          );
          yield* TestClock.withLive(
            thread.next(
              (item): item is Extract<Item, { kind: "snapshot" }> => item.kind === "snapshot",
            ),
          );
          // A project read reads the agent running, and answers only once released.
          const stale = Promise.withResolvers<void>();
          const reached = Promise.withResolvers<void>();
          yield* Effect.addFinalizer(() => Effect.sync(() => stale.resolve()));
          mend.workbench.holdProjectDetail = { until: stale.promise, reached: reached.resolve };
          mend.workbench.emit({ type: "project", projectId: "project-1" });
          yield* TestClock.withLive(
            Effect.promise(() => reached.promise).pipe(Effect.timeout("5 seconds")),
          );
          // The idle stop ends the agent; the gateway still reads it live and sends.
          mend.workbench.stopAgent("session-1");
          yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
            message("session-1", "message-stale", "Go on"),
          );
          // Mend refuses it; the backoff runs out while the stale read is still on its way.
          yield* timers.runOut("1 second", "the backoff after the refusal");
          assert.strictEqual(posts(mend, "/turns").length, 1);
          // The stale read lands, reading the agent running: no evidence for a retry. The read
          // begun after it reads the agent stopped, and the session is launched for the message.
          stale.resolve();
          yield* timers.drive(
            { within: "2 seconds", deadline: "10 seconds" },
            () => (mend.workbench.turns.get("session-1") ?? []).length === 1,
            "the message's turn",
          );
          assert.strictEqual(posts(mend, "/launch").length, 1);
          assert.strictEqual(posts(mend, "/turns").length, 2, "POST /turns: one refused, one sent");
        }),
      ).pipe(withGatewayTimers),
  );
});

describe("review round 4", () => {
  // Reproduction from the round-4 review (repro-deadline-carry.test.ts), kept as a regression test.
  it.effect(
    "a relaunch starts the send deadline and backoff again for the new agent",
    () =>
      withGateway(
        (mend) =>
          Effect.gen(function* () {
            const timers = yield* GatewayTimers;
            const { workbench } = mend;
            setup(mend);
            const { rpc } = yield* pairAndConnect(mend, "CARRY");
            const thread = yield* feed(
              rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
                threadId: ThreadId.make("session-1"),
              }),
            );
            yield* TestClock.withLive(
              thread.next(
                (item): item is Extract<Item, { kind: "snapshot" }> => item.kind === "snapshot",
              ),
            );
            // The idle stop has claimed the session: 409s while the row still reads running.
            workbench.turnsNotLive = true;
            yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
              message("session-1", "message-carry", "hello"),
            );
            yield* timers.runOut("100 millis", "the backoff after the first 409");
            yield* timers.runOut("200 millis", "the backoff after the second 409");
            yield* timers.parked("200 millis", "the backoff after the third 409");
            // The stop finishes and the gateway relaunches; the new agent outlasts the send
            // deadline.
            workbench.turnsNotLive = false;
            const agent = workbench.holdNextAgent();
            workbench.stopAgent("session-1");
            yield* timers.runOut("200 millis", "the backoff after the third 409");
            // Socket replies can park another gateway timer after the explicit advance above.
            // Drive those timers while awaiting the relaunch instead of freezing the TestClock.
            yield* timers.drive(
              { within: "1 second", deadline: "5 seconds" },
              () => posts(mend, "/launch").length === 1,
              "the relaunch",
            );
            yield* TestClock.adjust("2400 millis");
            // Its row reads running a moment before its protocol host attaches: one more 409.
            workbench.turnsNotLive = true;
            const tried = posts(mend, "/turns").length;
            agent.release();
            yield* timers.drive(
              { within: "1 second", deadline: "5 seconds" },
              () => posts(mend, "/turns").length > tried,
              "the new agent's 409",
            );
            // The new agent's 409s wait the first backoffs again, past the old deadline.
            yield* timers.runOut("100 millis", "the backoff after the new agent's first 409");
            yield* timers.parked("200 millis", "the backoff after the new agent's second 409");
            workbench.turnsNotLive = false;
            yield* timers.runOut("200 millis", "the backoff after the new agent's second 409");
            yield* TestClock.withLive(
              thread.next(
                runEvent(
                  (run) => run.userMessageId === "message-carry" && run.status === "running",
                ),
                "5 seconds",
              ),
            );
            assert.strictEqual(workbench.turns.get("session-1")?.length ?? 0, 1);
          }),
        undefined,
        { queueTimings: { retryBaseMs: 100, retryMaxMs: 200, sendDeadlineMs: 2_000 } },
      ).pipe(withGatewayTimers),
    20_000,
  );

  // Reproduction from the round-4 review (repro-cancel-flip.test.ts), kept as a regression test.
  it.live(
    "a message taken back while its launch is in flight stays cancelled when the launch fails",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
        const failed = yield* Deferred.make<Effect.Error<MendCommand<unknown>>>();
        const observer: LaunchObserver = {
          started: (sessionId, fiber) => {
            assert.strictEqual(sessionId, "session-1");
            return Deferred.succeed(started, fiber).pipe(Effect.asVoid);
          },
          failed: (sessionId, error) => {
            assert.strictEqual(sessionId, "session-1");
            return Deferred.succeed(failed, error).pipe(Effect.asVoid);
          },
        };
        return yield* withGateway(
          (mend) =>
            Effect.gen(function* () {
              const { workbench } = mend;
              setup(mend);
              workbench.stopAgent("session-1");
              const held = workbench.holdNextLaunch();
              yield* Effect.addFinalizer(() => Effect.sync(() => held.release(500)));
              const { rpc } = yield* pairAndConnect(mend, "FLIP");
              const thread = yield* feed(
                rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
                  threadId: ThreadId.make("session-1"),
                }),
              );
              yield* thread.next(
                (item): item is Extract<Item, { kind: "snapshot" }> => item.kind === "snapshot",
              );
              yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
                message("session-1", "message-flip", "hello"),
              );
              const preparing = yield* thread.next(
                runEvent(
                  (run) => run.userMessageId === "message-flip" && run.status === "preparing",
                ),
              );
              if (preparing.event.type !== "run.updated") {
                return yield* Effect.die(new Error("the preparing event must identify the run"));
              }
              const runId = preparing.event.payload.id;
              yield* Effect.promise(() => held.entered).pipe(Effect.timeout("5 seconds"));
              const launchFiber = yield* Deferred.await(started);
              yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
                type: "run.interrupt",
                commandId: commandId(),
                threadId: ThreadId.make("session-1"),
                runId,
                holdQueue: false,
              });
              yield* thread.next(runEvent((run) => run.id === runId && run.status === "cancelled"));
              held.release(500);
              const refusal = yield* Deferred.await(failed).pipe(Effect.timeout("5 seconds"));
              assert.deepInclude(refusal, { _tag: "MendUnavailable", status: 500 });
              // This is the real launchAgain caller, captured at the live client boundary. Its
              // completion includes processing the refusal and publishing the resulting queue.
              const processed = yield* Fiber.await(launchFiber).pipe(Effect.timeout("5 seconds"));
              assert.isTrue(
                Exit.isSuccess(processed),
                "the launch failure processing fiber must complete",
              );
              const after = yield* rpc[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
                threadId: ThreadId.make("session-1"),
              });
              assert.strictEqual(after.runs.find((run) => run.id === runId)?.status, "cancelled");
              assert.strictEqual(posts(mend, "/launch").length, 1);
            }),
          undefined,
          { launchObserver: observer },
        );
      }),
  );
});

describe("run.interrupt and the queue", () => {
  it.live("after Stop holds the queue, the shell's latest run is the stopped turn", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        setup(mend);
        const turn = mend.workbench.addTurn("session-1", "A long job");
        const { rpc } = yield* pairAndConnect(mend, "HELDLATEST");
        const thread = yield* feed(
          rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
            threadId: ThreadId.make("session-1"),
          }),
        );
        yield* thread.next(
          (item): item is Extract<Item, { kind: "snapshot" }> => item.kind === "snapshot",
        );
        yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
          message("session-1", "message-follow-up", "Follow up"),
        );
        yield* thread.next(
          runEvent((run) => run.userMessageId === "message-follow-up" && run.status === "queued"),
        );
        yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
          type: "run.interrupt",
          commandId: commandId(),
          threadId: ThreadId.make("session-1"),
          runId: RunId.make(turn.id),
          holdQueue: true,
        });
        yield* thread.next(runEvent((run) => run.id === turn.id && run.status === "interrupted"));

        // t3code reads a `queued` shell row as still connecting, and never takes the follow-up's
        // send as acknowledged: its composer would stay on "Submitting message". Its own server
        // passes over held queued runs for the latest run, and so does the gateway.
        const shell = yield* feed(rpc[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}));
        const { snapshot } = yield* shell.next(
          (item): item is Extract<ShellItem, { kind: "snapshot" }> => item.kind === "snapshot",
        );
        const row = snapshot.threads.find((candidate) => candidate.id === "session-1");
        assert.strictEqual(row?.latestRunId, turn.id);
        assert.strictEqual(row?.status, "interrupted");
      }),
    ),
  );

  it.live(
    "interrupts the turn, holds the queue until it is resumed, and cancels a queued run",
    () =>
      withGateway((mend) =>
        Effect.gen(function* () {
          setup(mend);
          const turn = mend.workbench.addTurn("session-1", "A long job");
          const { rpc } = yield* pairAndConnect(mend, "INTERRUPT");
          const thread = yield* feed(
            rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
              threadId: ThreadId.make("session-1"),
            }),
          );
          yield* thread.next(
            (item): item is Extract<Item, { kind: "snapshot" }> => item.kind === "snapshot",
          );

          yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
            message("session-1", "message-next", "Next"),
          );
          yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
            message("session-1", "message-later", "Later"),
          );
          const later = yield* thread.next(
            runEvent((run) => run.userMessageId === "message-later" && run.status === "queued"),
          );
          const laterId =
            later.event.type === "run.updated" ? later.event.payload.id : RunId.make("none");

          // t3code always interrupts with holdQueue.
          yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
            type: "run.interrupt",
            commandId: commandId(),
            threadId: ThreadId.make("session-1"),
            runId: RunId.make(turn.id),
            holdQueue: true,
          });
          assert.strictEqual(posts(mend, `/turns/${turn.id}/interrupt`).length, 1);
          // The queue is held before the turn ends, so nothing slips out behind it.
          yield* thread.next(runEvent((run) => run.status === "queued" && run.queueHeld === true));
          yield* thread.next(runEvent((run) => run.id === turn.id && run.status === "interrupted"));
          // Held: nothing goes out though no turn is open.
          // Real time: rules out a send over the socket; no gateway timer runs under it
          assert.isTrue(
            yield* thread.quiet(
              (item) =>
                item.kind === "event" &&
                item.event.type === "run.updated" &&
                item.event.payload.status === "starting",
            ),
          );
          assert.strictEqual(posts(mend, "/turns").length, 0);

          // The later message is taken back; it never reaches Mend.
          yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
            type: "queued-run.cancel",
            commandId: commandId(),
            threadId: ThreadId.make("session-1"),
            runId: laterId,
          });
          yield* thread.next(runEvent((run) => run.id === laterId && run.status === "cancelled"));

          // Resumed: the next message goes out.
          yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
            type: "queue.resume",
            commandId: commandId(),
            threadId: ThreadId.make("session-1"),
          });
          yield* eventually(() => posts(mend, "/turns").length === 1, "the resumed turn");
          assert.deepStrictEqual(posts(mend, "/turns")[0]?.body, {
            ...keyedMessageFields(posts(mend, "/turns")[0]?.body),
            selection: {
              harness: "codex",
              model: "gpt-6.1-sol",
              effort: null,
              permissionMode: "bypass",
              interactionMode: "default",
            },
            input: "Next",
          });
        }),
      ),
  );
});

describe("runtime-request.respond", () => {
  it.live("answers an approval and a question through Mend, and a dismissal cancels", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        setup(mend, { ask: true });
        const turn = mend.workbench.addTurn("session-1", "Clean up");
        const approval = mend.workbench.addRequest(turn, {
          kind: "command-approval",
          title: "rm -rf dist",
        });
        const question = mend.workbench.addRequest(turn, {
          kind: "user-input",
          questions: [
            {
              id: "scope",
              header: "Scope",
              question: "Which packages?",
              options: [
                { label: "all", description: null },
                { label: "web", description: "Only the web app" },
              ],
              multiSelect: true,
            },
          ],
        });
        const another = mend.workbench.addRequest(turn, { kind: "user-input", questions: [] });
        const { rpc } = yield* pairAndConnect(mend, "APPROVE");
        const thread = yield* feed(
          rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
            threadId: ThreadId.make("session-1"),
          }),
        );
        const snapshot = yield* thread.next(
          (item): item is Extract<Item, { kind: "snapshot" }> => item.kind === "snapshot",
        );
        const asked = snapshot.projection.turnItems.find(
          (item) => item.type === "user_input_request",
        );
        assert.isTrue(
          asked?.type === "user_input_request" &&
            asked.questions[0]?.options[0]?.description === "all" &&
            asked.questions[0]?.multiSelect === true,
        );

        yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
          type: "runtime-request.respond",
          commandId: commandId(),
          threadId: ThreadId.make("session-1"),
          requestId: RuntimeRequestId.make(approval.id),
          decision: "acceptForSession",
        });
        yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
          type: "runtime-request.respond",
          commandId: commandId(),
          threadId: ThreadId.make("session-1"),
          requestId: RuntimeRequestId.make(question.id),
          answers: { scope: ["all", "web"] },
        });
        yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
          type: "thread.user-input.dismiss",
          commandId: commandId(),
          threadId: ThreadId.make("session-1"),
          requestId: RuntimeRequestId.make(another.id),
        });
        assert.deepStrictEqual(
          posts(mend, "/respond").map((call) => [call.path, call.body]),
          [
            [`/api/requests/${approval.id}/respond`, { decision: "accept-for-session" }],
            [`/api/requests/${question.id}/respond`, { answers: { scope: ["all", "web"] } }],
            [`/api/requests/${another.id}/respond`, { decision: "cancel" }],
          ],
        );
        const resolved = yield* thread.next(
          (item): item is Extract<Item, { kind: "event" }> =>
            item.kind === "event" &&
            item.event.type === "runtime-request.updated" &&
            item.event.payload.id === approval.id &&
            item.event.payload.status === "resolved",
        );
        assert.isTrue(
          resolved.event.type === "runtime-request.updated" &&
            resolved.event.payload.decision === "acceptForSession",
        );

        // Answered once: a second answer is the command's typed refusal.
        const again = yield* Effect.exit(
          rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
            type: "runtime-request.respond",
            commandId: commandId(),
            threadId: ThreadId.make("session-1"),
            requestId: RuntimeRequestId.make(approval.id),
            decision: "accept",
          }),
        );
        assert.isTrue(Exit.isFailure(again));
        if (Exit.isFailure(again)) {
          assert.strictEqual(
            Option.getOrUndefined(Cause.findErrorOption(again.cause))?._tag,
            "OrchestrationV2DispatchCommandError",
          );
        }
      }),
    ),
  );
});

describe("the id map", () => {
  it.live("keeps the client's run and message ids for a turn across a gateway restart", () => {
    const statePath = join(mkdtempSync(join(tmpdir(), "t3-gateway-ids-")), "state.sqlite");
    return Effect.gen(function* () {
      yield* withGateway(
        (mend) =>
          Effect.gen(function* () {
            setup(mend);
            const { rpc } = yield* pairAndConnect(mend, "IDS");
            yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
              message("session-1", "message-kept", "Remember me"),
            );
            yield* eventually(() => posts(mend, "/turns").length === 1, "the turn");
          }),
        statePath,
      );
      const ids = yield* Effect.scoped(
        openGatewayState(statePath).pipe(Effect.flatMap((state) => state.listTurnIds())),
      );
      assert.strictEqual(ids.length, 1);
      assert.strictEqual(ids[0]?.messageId, "message-kept");
      assert.isTrue(ids[0]?.runId.startsWith("t3-run:"));
    });
  });

  it("maps t3code's answers and decisions to Mend's", () => {
    assert.strictEqual(mendDecisionOf("acceptAlways"), "accept-for-session");
    assert.strictEqual(mendDecisionOf("decline"), "decline");
    assert.deepStrictEqual(mendAnswersOf({ a: "yes", b: ["x", "y"], c: { answers: ["z"] } }), {
      a: ["yes"],
      b: ["x", "y"],
      c: ["z"],
    });
  });
});
