import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  CommandId,
  ProjectId,
  ProviderInstanceId,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  RunId,
  ThreadId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadStreamItem,
} from "@mend/t3-contracts";
import { assert, describe, it } from "@mend/test-ci/effect-vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

import {
  DEFAULT_QUEUE_TIMINGS,
  nextStep,
  PREPARED_BEFORE_RESTART,
  restoredQueue,
  retryPreparation,
  SENDER_GONE,
  SENT_BEFORE_RESTART,
  storedOf,
  type SessionView,
  type StoredQueue,
} from "../src/queue.ts";
import { startFakeMend, type FakeMend } from "./support/fake-mend.ts";
import { feed } from "./support/feed.ts";
import { openGatewayState } from "./support/gateway-state.ts";
import { gatewayTestLayer } from "./support/gateway.ts";
import { keyedMessageFields } from "./support/keyed-message.ts";
import { pairAndConnect } from "./support/rpc.ts";

/**
 * The gateway's queue survives a restart (ADR 0012, "State", phase 2): kept in its own state file,
 * by bearer session and never by device token, and sent after a restart without waiting for a
 * client to come back.
 */

type Item = OrchestrationV2ThreadStreamItem;

let commands = 0;
const commandId = () => CommandId.make(`kept-command-${++commands}`);

const message = (messageId: string, text: string) =>
  ({
    type: "message.dispatch",
    commandId: commandId(),
    createdBy: "user",
    creationSource: "web",
    threadId: ThreadId.make("session-1"),
    messageId: MessageId.make(messageId),
    text,
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
  }) as const;

const runEvent =
  (accept: (run: OrchestrationV2Run) => boolean) =>
  (item: Item): item is Extract<Item, { kind: "event" }> =>
    item.kind === "event" && item.event.type === "run.updated" && accept(item.event.payload);

const eventually = (condition: () => boolean, what: string) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (condition()) return;
      yield* Effect.sleep("50 millis");
    }
    return yield* Effect.die(new Error(`Timed out waiting for ${what}.`));
  });

const turnPosts = (mend: FakeMend) =>
  mend.workbench.calls.filter(
    (call) =>
      call.method === "POST" && (call.path.endsWith("/turns") || call.path.endsWith("/messages")),
  );

const freshStatePath = () => join(mkdtempSync(join(tmpdir(), "t3-gateway-queue-")), "state.sqlite");

/** Runs `test` against a gateway on `statePath`, then stops that gateway. */
const gateway = <A, E, R>(mend: FakeMend, statePath: string, test: Effect.Effect<A, E, R>) =>
  Effect.scoped(test).pipe(Effect.provide(gatewayTestLayer(mend.url, statePath)));

describe("a queue kept across a restart", () => {
  it.live(
    "sends a queued message after a restart, with no client connected, as the same run",
    () => {
      const statePath = freshStatePath();
      return Effect.gen(function* () {
        const mend = yield* startFakeMend;
        mend.workbench.addProject("project-1", "mend");
        mend.workbench.addSession({ id: "session-1", projectId: "project-1" });
        const open = mend.workbench.addTurn("session-1", "A long job");

        const runId = yield* gateway(
          mend,
          statePath,
          Effect.gen(function* () {
            const { rpc } = yield* pairAndConnect(mend, "BEFORE");
            const thread = yield* feed(
              rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
                threadId: ThreadId.make("session-1"),
              }),
            );
            yield* thread.next(
              (item): item is Extract<Item, { kind: "snapshot" }> => item.kind === "snapshot",
            );
            yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
              message("message-kept", "Then this"),
            );
            const queued = yield* thread.next(
              runEvent((run) => run.userMessageId === "message-kept" && run.status === "queued"),
            );
            return queued.event.type === "run.updated" ? queued.event.payload.id : null;
          }),
        );
        assert.isTrue(runId?.startsWith("t3-run:"));
        assert.strictEqual(turnPosts(mend).length, 0);

        // The state file names the sender by bearer session; no device token is in a queue row.
        const database = new DatabaseSync(statePath);
        const rows = database.prepare("SELECT * FROM queued_messages").all();
        database.close();
        assert.strictEqual(rows.length, 1);
        const token = mend.claims[0]?.token ?? "";
        assert.isAbove(token.length, 0);
        assert.notInclude(JSON.stringify(rows), token);

        yield* gateway(
          mend,
          statePath,
          Effect.gen(function* () {
            // No client connects: the gateway brings the person's hub back on its own.
            yield* eventually(() => mend.workbench.eventStreams > 0, "the restored hub");
            mend.workbench.setTurn(open, "completed");
            yield* eventually(() => turnPosts(mend).length === 1, "the kept message's turn");
            assert.deepStrictEqual(turnPosts(mend)[0]?.body, {
              ...keyedMessageFields(turnPosts(mend)[0]?.body),
              input: "Then this",
              selection: {
                harness: "codex",
                model: "gpt-6.1-sol",
                effort: null,
                permissionMode: "bypass",
                interactionMode: "default",
              },
            });

            // A client that comes back sees it as the run it queued.
            const { rpc } = yield* pairAndConnect(mend, "AFTER");
            const projection = yield* rpc[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
              threadId: ThreadId.make("session-1"),
            });
            const sent = projection.runs.find((run) => run.userMessageId === "message-kept");
            assert.strictEqual(sent?.id, runId);
          }),
        );
      });
    },
  );

  it.live("keeps a held queue held across a restart until the client resumes it", () => {
    const statePath = freshStatePath();
    return Effect.gen(function* () {
      const mend = yield* startFakeMend;
      mend.workbench.addProject("project-1", "mend");
      mend.workbench.addSession({ id: "session-1", projectId: "project-1" });
      const open = mend.workbench.addTurn("session-1", "A long job");

      yield* gateway(
        mend,
        statePath,
        Effect.gen(function* () {
          const { rpc } = yield* pairAndConnect(mend, "HOLD");
          yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](message("message-held", "Wait"));
          // t3code's interrupt always holds the queue.
          yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
            type: "run.interrupt",
            commandId: commandId(),
            threadId: ThreadId.make("session-1"),
            runId: RunId.make(open.id),
            holdQueue: true,
          });
        }),
      );

      yield* gateway(
        mend,
        statePath,
        Effect.gen(function* () {
          const { rpc } = yield* pairAndConnect(mend, "RESUME");
          const projection = yield* rpc[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
            threadId: ThreadId.make("session-1"),
          });
          const held = projection.runs.find((run) => run.userMessageId === "message-held");
          assert.strictEqual(held?.status, "queued");
          assert.isTrue(held?.queueHeld);
          // Real time: rules out a send of the held queue; no gateway timer runs under it
          yield* Effect.sleep("300 millis");
          assert.strictEqual(turnPosts(mend).length, 0);

          yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
            type: "queue.resume",
            commandId: commandId(),
            threadId: ThreadId.make("session-1"),
          });
          yield* eventually(() => turnPosts(mend).length === 1, "the resumed message");
          assert.deepStrictEqual(turnPosts(mend)[0]?.body, {
            ...keyedMessageFields(turnPosts(mend)[0]?.body),
            input: "Wait",
            selection: {
              harness: "codex",
              model: "gpt-6.1-sol",
              effort: null,
              permissionMode: "bypass",
              interactionMode: "default",
            },
          });
        }),
      );
    });
  });
});

/** A kept message as the state file has it now. */
const keptRow = (statePath: string, messageId: string) => {
  const database = new DatabaseSync(statePath);
  const row = database
    .prepare("SELECT state, error FROM queued_messages WHERE message_id = ?")
    .get(messageId);
  database.close();
  return row;
};

/** Queues one message behind an open turn on a gateway, which then stops. */
const queueBehind = (mend: FakeMend, statePath: string, command: ReturnType<typeof message>) =>
  gateway(
    mend,
    statePath,
    Effect.gen(function* () {
      const { rpc } = yield* pairAndConnect(mend, "BEFORE");
      const thread = yield* feed(
        rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({ threadId: ThreadId.make("session-1") }),
      );
      yield* thread.next(
        (item): item is Extract<Item, { kind: "snapshot" }> => item.kind === "snapshot",
      );
      yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](command);
      yield* thread.next(
        runEvent((run) => run.userMessageId === command.messageId && run.status === "queued"),
      );
    }),
  );

describe("a kept message is sent once, by someone who may", () => {
  it.live("a command the client re-sends after a restart is the message already kept", () => {
    const statePath = freshStatePath();
    return Effect.gen(function* () {
      const mend = yield* startFakeMend;
      mend.workbench.addProject("project-1", "mend");
      mend.workbench.addSession({ id: "session-1", projectId: "project-1" });
      const open = mend.workbench.addTurn("session-1", "A long job");
      const command = message("message-once", "Only once");
      yield* queueBehind(mend, statePath, command);

      yield* gateway(
        mend,
        statePath,
        Effect.gen(function* () {
          const { rpc } = yield* pairAndConnect(mend, "AGAIN");
          // The client saw no answer before the restart, so it sends the same command again.
          yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](command);
          mend.workbench.setTurn(open, "completed");
          yield* eventually(() => turnPosts(mend).length === 1, "the kept message's turn");
          // Real time: rules out a second send over the socket; no gateway timer runs under it
          yield* Effect.sleep("500 millis");
          assert.strictEqual(turnPosts(mend).length, 1);
          const projection = yield* rpc[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
            threadId: ThreadId.make("session-1"),
          });
          assert.strictEqual(
            projection.runs.filter((run) => run.userMessageId === "message-once").length,
            1,
          );
        }),
      );
    });
  });

  it.live(
    "fails a kept message whose session was deleted in Mend while the gateway was down",
    () => {
      const statePath = freshStatePath();
      return Effect.gen(function* () {
        const mend = yield* startFakeMend;
        mend.workbench.addProject("project-1", "mend");
        mend.workbench.addSession({ id: "session-1", projectId: "project-1" });
        mend.workbench.addTurn("session-1", "A long job");
        yield* queueBehind(mend, statePath, message("message-orphan", "Nowhere to go"));
        mend.workbench.removeSession("session-1");

        yield* gateway(
          mend,
          statePath,
          eventually(
            () => keptRow(statePath, "message-orphan")?.state === "failed",
            "the orphaned message to fail",
          ),
        );
        assert.strictEqual(turnPosts(mend).length, 0);
        assert.strictEqual(mend.workbench.launches.length, 0);
      });
    },
  );

  it.live("fails a kept message whose sender may no longer steer the session: Mend refuses", () => {
    const statePath = freshStatePath();
    return Effect.gen(function* () {
      const mend = yield* startFakeMend;
      mend.workbench.addProject("project-1", "mend");
      mend.workbench.addSession({ id: "session-1", projectId: "project-1" });
      const open = mend.workbench.addTurn("session-1", "A long job");
      yield* queueBehind(mend, statePath, message("message-unsteered", "Not mine now"));
      // The owner turned shared control off while the gateway was down.
      mend.workbench.control.set("session-1", false);

      yield* gateway(
        mend,
        statePath,
        Effect.gen(function* () {
          yield* eventually(() => mend.workbench.eventStreams > 0, "the restored hub");
          mend.workbench.setTurn(open, "completed");
          yield* eventually(
            () => keptRow(statePath, "message-unsteered")?.state === "failed",
            "the refused message to fail",
          );
        }),
      );
      assert.lengthOf(mend.workbench.turns.get("session-1") ?? [], 1);
    });
  });

  it.live("never acknowledges a queued message the state file refused (593-R2-1)", () => {
    const statePath = freshStatePath();
    return Effect.gen(function* () {
      const mend = yield* startFakeMend;
      mend.workbench.addProject("project-1", "mend");
      mend.workbench.addSession({ id: "session-1", projectId: "project-1" });
      mend.workbench.addTurn("session-1", "A long job");
      yield* gateway(
        mend,
        statePath,
        Effect.gen(function* () {
          const { rpc } = yield* pairAndConnect(mend, "REFUSED-QUEUE");
          const database = new DatabaseSync(statePath);
          database.exec(
            "CREATE TRIGGER refuse_queue BEFORE INSERT ON queued_messages BEGIN SELECT RAISE(ABORT, 'disk failure'); END",
          );
          database.close();
          // Behind an open turn: before, it showed as queued and was gone after a restart.
          const exit = yield* Effect.exit(
            rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
              message("message-refused", "Must be kept"),
            ),
          );
          assert.isTrue(Exit.isFailure(exit));
          const error = Exit.isFailure(exit)
            ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
            : undefined;
          assert.include(JSON.stringify(error), "could not write this to its state file");
          const projection = yield* rpc[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
            threadId: ThreadId.make("session-1"),
          });
          assert.isFalse(projection.runs.some((run) => run.userMessageId === "message-refused"));
        }),
      );
    });
  });

  it.live(
    "sends a taken message once even when its turn's ids could not be kept (593-R2-2)",
    () => {
      const statePath = freshStatePath();
      return Effect.gen(function* () {
        const mend = yield* startFakeMend;
        mend.workbench.addProject("project-1", "mend");
        mend.workbench.addSession({ id: "session-1", projectId: "project-1" });
        const command = message("message-once", "Only once");
        yield* gateway(
          mend,
          statePath,
          Effect.gen(function* () {
            const { rpc } = yield* pairAndConnect(mend, "UNRECORDED");
            const database = new DatabaseSync(statePath);
            database.exec(
              "CREATE TRIGGER refuse_ids BEFORE INSERT ON message_ids BEGIN SELECT RAISE(ABORT, 'disk failure'); END",
            );
            database.close();
            yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](command);
            yield* eventually(() => turnPosts(mend).length === 1, "the turn");
            // Real time: the send's bookkeeping ends before the restart; nothing signals it
            yield* Effect.sleep("100 millis");
          }),
        );
        const first = mend.workbench.turns.get("session-1")?.[0];
        if (first !== undefined) mend.workbench.setTurn(first, "completed");
        // The client re-sends the exact command after the restart: it is the message Mend took.
        yield* gateway(
          mend,
          statePath,
          Effect.gen(function* () {
            const { rpc } = yield* pairAndConnect(mend, "UNRECORDED-AFTER");
            yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](command);
            // Real time: rules out a second send over the socket; no gateway timer runs under it
            yield* Effect.sleep("400 millis");
            assert.strictEqual(turnPosts(mend).length, 1);
          }),
        );
      });
    },
  );

  it.live("never sends a message it could not keep as on its way", () => {
    const statePath = freshStatePath();
    return Effect.gen(function* () {
      const mend = yield* startFakeMend;
      mend.workbench.addProject("project-1", "mend");
      mend.workbench.addSession({ id: "session-1", projectId: "project-1" });
      const open = mend.workbench.addTurn("session-1", "A long job");

      yield* gateway(
        mend,
        statePath,
        Effect.gen(function* () {
          const { rpc } = yield* pairAndConnect(mend, "UNKEPT");
          const thread = yield* feed(
            rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
              threadId: ThreadId.make("session-1"),
            }),
          );
          yield* thread.next(
            (item): item is Extract<Item, { kind: "snapshot" }> => item.kind === "snapshot",
          );
          yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
            message("message-unkept", "Keep me first"),
          );
          yield* thread.next(
            runEvent((run) => run.userMessageId === "message-unkept" && run.status === "queued"),
          );
          // The state file stops taking writes.
          const database = new DatabaseSync(statePath);
          database.exec("DROP TABLE queued_messages");
          database.close();
          mend.workbench.setTurn(open, "completed");
          yield* thread.next(
            runEvent((run) => run.userMessageId === "message-unkept" && run.status === "failed"),
          );
          const projection = yield* rpc[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
            threadId: ThreadId.make("session-1"),
          });
          assert.include(JSON.stringify(projection), "could not write this message");
          assert.strictEqual(turnPosts(mend).length, 0);
        }),
      );
    });
  });
});

const stored = (state: StoredQueue["entries"][number]["state"], sender = "bearer-1") => ({
  runId: `run-${state}`,
  messageId: `message-${state}`,
  text: state,
  requestedAt: "2026-10-10T09:00:00.000Z",
  sender,
  state,
  error: state === "failed" ? "Mend refused it." : null,
  launches: state === "launching" ? 1 : 0,
  imageIds: [],
  workspacePreparation: null,
  preparationFailed: false,
});

const LIVE: SessionView = {
  historyPosition: { historyRevision: 0, worktreeEpoch: 0 },
  known: true,
  agentLive: true,
  turnOpen: false,
  status: "running",
  updatedAt: "2026-10-10T09:00:00.000Z",
  summary: null,
  evidence: 1,
};

describe("what a restart makes of each message", () => {
  it("queues again what waited, fails what was on its way, and keeps what settled", () => {
    const queue = restoredQueue(
      {
        held: true,
        preparation: null,
        entries: [
          stored("queued"),
          stored("launching"),
          stored("sending"),
          stored("failed"),
          stored("cancelled"),
        ],
      },
      () => "mdt_token",
    );
    assert.deepStrictEqual(
      queue.entries.map((entry) => [entry.state, entry.error]),
      [
        ["queued", null],
        ["queued", null],
        ["failed", SENT_BEFORE_RESTART],
        ["failed", "Mend refused it."],
        ["cancelled", null],
      ],
    );
    // A launch it already asked for still counts toward its limit.
    assert.strictEqual(queue.entries[1]?.launches, 1);
    assert.isTrue(queue.held);
    assert.deepStrictEqual(
      storedOf(queue).entries.map((entry) => entry.state),
      ["queued", "queued", "failed", "failed", "cancelled"],
    );
  });

  it("fails an opening message whose worktree was being prepared as a preparation, and holds what follows", () => {
    const preparing = {
      ...stored("preparing"),
      workspacePreparation: { type: "worktree" as const, baseRef: "main" },
    };
    const queue = restoredQueue(
      { held: false, preparation: null, entries: [preparing, stored("queued")] },
      () => "mdt_token",
    );
    assert.deepStrictEqual(
      queue.entries.map((entry) => [entry.state, entry.error, entry.preparationFailed]),
      [
        ["failed", PREPARED_BEFORE_RESTART, true],
        ["queued", null, false],
      ],
    );
    assert.isTrue(queue.held);
    assert.deepStrictEqual(storedOf(queue).entries[0]?.workspacePreparation, {
      type: "worktree",
      baseRef: "main",
    });
  });

  it.effect(
    "keeps an opening message its preparation released as queued through the state file, and sends it",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const path = join(mkdtempSync(join(tmpdir(), "t3-gateway-prepared-")), "state.sqlite");
          const released = {
            ...stored("queued"),
            post: {
              id: "20a6ca2d-3280-45c6-8348-e8bd39dd6bcb",
              position: { historyRevision: 0, worktreeEpoch: 0 },
              input: null,
              images: [],
              uncertain: false,
            },
            workspacePreparation: { type: "worktree" as const, baseRef: "main" },
          };
          const state = yield* openGatewayState(path);
          yield* state.saveQueue("user-1", "session-1", {
            held: false,
            preparation: null,
            entries: [released],
          });
          const [kept] = yield* state.loadQueues("user-1");
          assert.isDefined(kept);
          if (kept === undefined) return;
          const queue = restoredQueue(kept.queue, () => "mdt_token");
          assert.deepStrictEqual(
            queue.entries.map((entry) => [entry.state, entry.preparationFailed]),
            [["queued", false]],
          );
          assert.isNull(queue.preparation);
          const step = nextStep(queue, LIVE, 0, DEFAULT_QUEUE_TIMINGS);
          assert.strictEqual(step?.kind, "send");
        }),
      ),
  );

  it.effect(
    "brings a preparation a restart cut short back failed through the state file, with its setup shell",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const path = join(mkdtempSync(join(tmpdir(), "t3-gateway-cut-")), "state.sqlite");
          const opening = {
            ...stored("preparing"),
            workspacePreparation: { type: "worktree" as const, baseRef: "main" },
          };
          const state = yield* openGatewayState(path);
          yield* state.saveQueue("user-1", "session-1", {
            held: false,
            preparation: { status: "running", setupProcessId: "process-7" },
            entries: [opening, stored("queued")],
          });
          const [kept] = yield* state.loadQueues("user-1");
          assert.isDefined(kept);
          if (kept === undefined) return;
          const queue = restoredQueue(kept.queue, () => "mdt_token");
          assert.deepStrictEqual(queue.preparation, {
            status: "failed",
            setupProcessId: "process-7",
          });
          assert.deepStrictEqual(
            queue.entries.map((entry) => [entry.state, entry.preparationFailed]),
            [
              ["failed", true],
              ["queued", false],
            ],
          );
          assert.isTrue(queue.held);
          const retried = retryPreparation(queue, opening.runId);
          assert.strictEqual(retried?.staleProcessId, "process-7");
          assert.isNull(nextStep(queue, LIVE, 0, DEFAULT_QUEUE_TIMINGS));
        }),
      ),
  );

  it("fails a message whose sender is no longer paired, and lets go of a hold with nothing queued", () => {
    const queue = restoredQueue(
      { held: true, preparation: null, entries: [stored("queued", "gone")] },
      () => null,
    );
    assert.strictEqual(queue.entries[0]?.state, "failed");
    assert.strictEqual(queue.entries[0]?.error, SENDER_GONE);
    assert.isFalse(queue.held);
  });
});

describe("a startup Stop kept across refresh and restart", () => {
  it.live("retains only the person's gateway thread and admits its follow-up once", () =>
    Effect.gen(function* () {
      const statePath = freshStatePath();
      const mend = yield* startFakeMend;
      mend.workbench.addProject("project-1", "mend");
      mend.workbench.addSession({
        id: "unrelated-dead-end",
        projectId: "project-1",
        live: false,
        hasTranscript: false,
      });
      const threadId = ThreadId.make("draft-startup-kept");
      const held = mend.workbench.holdNextAgent();
      yield* Effect.addFinalizer(() => Effect.sync(() => held.release()));
      yield* gateway(
        mend,
        statePath,
        Effect.gen(function* () {
          const { rpc } = yield* pairAndConnect(mend, "STARTUP-BEFORE");
          yield* rpc[ORCHESTRATION_V2_WS_METHODS.launchThread]({
            commandId: commandId(),
            threadId,
            projectId: ProjectId.make("project-1"),
            title: "Stop and continue",
            generateTitle: false,
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" },
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "worktree", baseRef: "main" },
            initialMessage: {
              messageId: MessageId.make("opening-kept"),
              text: "Start",
              attachments: [],
            },
          });
          yield* eventually(() => mend.workbench.launches.length === 1, "the provider launch");
          const sessionId = mend.workbench.launches[0]?.sessionId;
          assert.isDefined(sessionId);
          if (sessionId === undefined) return;
          mend.workbench.stopAgent(sessionId);
          yield* Effect.sleep("1200 millis");
          const projection = yield* rpc[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
            threadId,
          });
          assert.strictEqual(projection.runs[0]?.status, "cancelled");
          assert.isEmpty(projection.turnItems.filter((item) => item.type === "error"));
          const shell = yield* feed(rpc[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}));
          const first = yield* shell.next(
            (item): item is Extract<typeof item, { kind: "snapshot" }> => item.kind === "snapshot",
          );
          assert.include(
            first.snapshot.threads.map((row) => row.id),
            threadId,
          );
          assert.notInclude(
            first.snapshot.threads.map((row) => row.id),
            ThreadId.make("unrelated-dead-end"),
          );
        }),
      );
      held.release();
      yield* gateway(
        mend,
        statePath,
        Effect.gen(function* () {
          const { rpc } = yield* pairAndConnect(mend, "STARTUP-AFTER");
          const projection = yield* rpc[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
            threadId,
          });
          assert.strictEqual(projection.runs[0]?.status, "cancelled");
          const command = { ...message("followup-kept", "Continue once"), threadId };
          yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](command);
          yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](command);
          yield* eventually(() => turnPosts(mend).length === 1, "one follow-up admission");
          const sessionId = mend.workbench.launches[0]?.sessionId ?? "";
          const turn = mend.workbench.turns.get(sessionId)?.[0];
          assert.isDefined(turn);
          if (turn === undefined) return;
          mend.workbench.setTurn(turn, "running");
          mend.workbench.addItem(turn, { kind: "assistant-message", text: "Continued once." });
          mend.workbench.setTurn(turn, "completed");
          yield* Effect.sleep("300 millis");
          const after = yield* rpc[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({ threadId });
          assert.lengthOf(
            after.turnItems.filter(
              (item) => item.type === "assistant_message" && item.text === "Continued once.",
            ),
            1,
          );
          assert.lengthOf(turnPosts(mend), 1);
          assert.isEmpty(after.turnItems.filter((item) => item.type === "error"));
        }),
      );
    }),
  );
});

describe("a queue the gateway could not read at start", () => {
  it.live("refuses a new message and leaves the kept queue in the state file as it was", () => {
    const statePath = freshStatePath();
    const keptTexts = () => {
      const database = new DatabaseSync(statePath);
      try {
        return database
          .prepare("SELECT text FROM queued_messages ORDER BY position")
          .all()
          .map((row) => row["text"]);
      } finally {
        database.close();
      }
    };
    const setState = (state: string) => {
      const database = new DatabaseSync(statePath);
      try {
        database.prepare("UPDATE queued_messages SET state = ?").run(state);
      } finally {
        database.close();
      }
    };
    return Effect.gen(function* () {
      const mend = yield* startFakeMend;
      mend.workbench.addProject("project-1", "mend");
      mend.workbench.addSession({ id: "session-1", projectId: "project-1" });
      mend.workbench.addTurn("session-1", "A long job");
      yield* queueBehind(mend, statePath, message("message-original", "original"));
      assert.deepStrictEqual(keptTexts(), ["original"]);

      // A row the gateway cannot decode makes its start-up read of the queues fail.
      setState("unreadable");
      const logs: Array<string> = [];
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { rpc } = yield* pairAndConnect(mend, "UNREAD");
          const sent = yield* rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
            message("message-new", "new"),
          ).pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(sent));
          if (Exit.isFailure(sent))
            assert.include(Cause.pretty(sent.cause), "could not read its kept queues");
        }),
      ).pipe(Effect.provide(gatewayTestLayer(mend.url, statePath, { logs })));
      assert.isTrue(logs.some((line) => line.includes("could not read its kept queues")));
      assert.strictEqual(turnPosts(mend).length, 0);

      setState("queued");
      assert.deepStrictEqual(keptTexts(), ["original"]);
    });
  });
});
