import {
  McpAppsRepo,
  AgentTurnNotFoundError,
  SessionProcessesRepo,
  SessionProcessObservationsRepo,
  SessionLaunchRecordsRepo,
  ConversationAdmissionsRepo,
  ConversationTurnsRepo,
  ConversationSteersRepo,
  ConversationProtocolStateRepo,
  ConversationDispatchRepo,
  ConversationItemsRepo,
  ConversationRequestsRepo,
} from "@mend/db";
import {
  AgentItemId,
  AgentTurnId,
  SealantWorkspaceId,
  SessionId,
  SessionProcessId,
} from "@mend/domain";
import {
  AgentItem,
  AgentTurn,
  SessionProcess,
  UNREPORTED_WORK_REFUSAL,
} from "@mend/domain/workbench";
import { SealantPlatformError } from "@mend/sealant";
import { it, TestClock } from "@mend/test-ci/effect-vitest";
import type { InteractiveSession } from "@sealant/sdk";
import { Effect, Fiber, Layer } from "effect";
import { SqlError } from "effect/sql";
import { describe, expect } from "vitest";

import { HandOverFailedError, LaunchStepFailedError } from "../src/engine/refusals.ts";
import { ProtocolHost } from "../src/protocol-host.ts";
import {
  type ConversationWait,
  INTERRUPTED_BY_HAND_OVER,
  type ProtocolHostHooks,
  type SharedControlDecision,
  waitedOut,
} from "../src/protocol-host/shared.ts";
import { ProtocolTurns } from "../src/protocol-host/turns.ts";
import { makeDispatchStore } from "./support/dispatch-store.ts";
import { pipeOf } from "./support/protocol-pipe.ts";
import { makeSteerStore } from "./support/steer-store.ts";

/** The host and its turns, driven as one in these tests. */
type HostAndTurns = ProtocolHost["Service"] & ProtocolTurns["Service"];
const hostAndTurns = Effect.all({ host: ProtocolHost, turns: ProtocolTurns }).pipe(
  Effect.map(({ host, turns }): HostAndTurns => ({ ...host, ...turns })),
);

/**
 * Shared steering's dispatch (docs/adr/0016, decision 6, Delivery 18), through the real protocol
 * host and the real Claude and Codex adapters over scripted pipes: one shared conversation, each
 * turn run by a process of its sender's user. A new sender's turn waits for the previous sender's
 * own work (a sub-agent, a goal, a background terminal, a monitor), which finishes as them, and
 * nothing is killed; then the conversation is handed to a process of the new sender's.
 */

const ALICE = "user-alice";
const BOB = "user-bob";
const sessionId = SessionId.make("session-shared");
const now = () => new Date();

const processOf = (
  id: string,
  harness: "claude" | "codex" | "antigravity",
  runsAs: string | null,
) =>
  new SessionProcess({
    id: SessionProcessId.make(id),
    sessionId,
    sealantWorkspaceId: SealantWorkspaceId.make("ws-1"),
    sealantSessionId: `pipe-${id}`,
    sealantRunId: null,
    launchCorrelationId: null,
    serviceId: null,
    attemptOrdinal: null,
    kind: "agent-protocol",
    harness,
    providerSessionId: harness === "codex" ? "thread-1" : "11111111-1111-4111-8111-111111111111",
    protocolOptions: null,
    label: harness,
    argv: [harness],
    status: "running",
    exitCode: null,
    workspacePort: null,
    protocol: "tcp",
    hostPort: null,
    createdAt: now(),
    exitedAt: null,
    updatedAt: now(),
    runsAs,
  });

/** Turns as the real repo keeps them: queued per process, one running per session, by ordinal. */
const conversationWorld = () => {
  const turns = new Map<AgentTurnId, AgentTurn>();
  let ordinal = 0;
  const update = (id: AgentTurnId, patch: Partial<AgentTurn>) => {
    const current = turns.get(id);
    if (current === undefined) throw new Error(`unknown turn ${id}`);
    const next = new AgentTurn({ ...current, ...patch });
    turns.set(id, next);
    return next;
  };
  const ordered = () => [...turns.values()].toSorted((a, b) => a.ordinal - b.ordinal);
  /** What happens just before a turn is failed: a Stop, say. */
  const faults: { beforeFail: Effect.Effect<void>; beforeRead: Effect.Effect<void> } = {
    beforeFail: Effect.void,
    beforeRead: Effect.void,
  };
  const steerStore = makeSteerStore(turns);
  const dispatchStore = makeDispatchStore(turns, () => ordinal++);
  const layer = Layer.mergeAll(
    Layer.mock(ConversationAdmissionsRepo, {
      ...steerStore.admissions,
      submitTurn: (_session, processId, input, author) =>
        Effect.sync(() => {
          const turn = new AgentTurn({
            id: AgentTurnId.make(`turn-${ordinal}`),
            sessionId,
            processId,
            ordinal: ordinal++,
            author,
            input,
            status: "queued",
            providerTurnId: null,
            error: null,
            usage: null,
            createdAt: now(),
            startedAt: null,
            endedAt: null,
          });
          turns.set(turn.id, turn);
          return turn;
        }),
      takeWaitingTurns: () => Effect.succeed(0),
    }),
    Layer.mock(ConversationDispatchRepo, {
      ...dispatchStore.dispatch,
      failTurn: (id, error) =>
        Effect.suspend(() => faults.beforeFail).pipe(
          Effect.flatMap(() =>
            ["queued", "running", "failed"].includes(turns.get(id)?.status ?? "")
              ? Effect.succeed(update(id, { status: "failed", error, endedAt: now() }))
              : Effect.fail(new AgentTurnNotFoundError({ turnId: id })),
          ),
        ),
      completeTurn: (providerTurnId, _session, status, _usage, error) =>
        Effect.sync(() => {
          const turn = ordered().find((candidate) => candidate.providerTurnId === providerTurnId);
          if (turn === undefined || (turn.status !== "running" && turn.status !== "queued")) {
            return null;
          }
          return update(turn.id, { status, error, endedAt: now() });
        }),
      cancelOpenForTurn: (turnId) =>
        Effect.sync(() => {
          const turn = turns.get(turnId);
          if (turn !== undefined && turn.status === "queued") {
            update(turnId, { status: "cancelled", endedAt: now() });
          }
        }),
      cancelQueuedTurn: (turnId) =>
        Effect.sync(() => {
          const turn = turns.get(turnId);
          if (turn === undefined || turn.status !== "queued") return null;
          update(turnId, { status: "cancelled", endedAt: now() });
          return turns.get(turnId) ?? null;
        }),
      cancelOpenForProcess: (processId) =>
        Effect.sync(() => {
          for (const turn of ordered()) {
            if (
              turn.processId === processId &&
              (turn.status === "queued" || turn.status === "running")
            )
              update(turn.id, { status: "cancelled", endedAt: now() });
          }
        }),
      requeueQueuedTurns: (from, to) =>
        Effect.sync(() => {
          for (const turn of ordered()) {
            if (turn.processId === from && turn.status === "queued")
              update(turn.id, { processId: to });
          }
        }),
    }),
    Layer.mock(ConversationSteersRepo, {
      ...steerStore.steers,
    }),
    Layer.mock(ConversationTurnsRepo, {
      ...steerStore.turns,
      listTurns: () => Effect.sync(ordered),
      byTurnId: (id) =>
        Effect.suspend(() => faults.beforeRead).pipe(Effect.as(turns.get(id) ?? null)),
      byProviderTurnId: (_session, providerTurnId) =>
        Effect.succeed(ordered().find((turn) => turn.providerTurnId === providerTurnId) ?? null),
      openTurns: () =>
        Effect.sync(() =>
          ordered().filter((turn) => turn.status === "queued" || turn.status === "running"),
        ),
      ...dispatchStore.turns,
      setTurnPayer: (id, payer) =>
        Effect.sync(() =>
          update(id, {
            billedUserId: payer.userId,
            billedAccountId: payer.accountId,
            billedAccountName: payer.accountName,
          }),
        ),
      traceOf: () => Effect.succeed(null),
    }),
    Layer.mock(ConversationItemsRepo, {
      upsertItem: (input) =>
        Effect.sync(
          () =>
            new AgentItem({
              id: AgentItemId.make(input.providerItemId),
              sessionId: input.sessionId,
              processId: input.processId,
              turnId: input.turnId,
              seq: 0,
              providerItemId: input.providerItemId,
              kind: input.kind,
              status: input.status,
              title: input.title,
              text: input.text,
              data: input.data,
              createdAt: now(),
              updatedAt: now(),
            }),
        ),
    }),
    Layer.mock(ConversationRequestsRepo, {
      resolveProviderRequest: () => Effect.void,
      listRequests: () => Effect.succeed([]),
      resetSendingResponses: () => Effect.void,
    }),
    Layer.mock(ConversationProtocolStateRepo, {
      ...steerStore.protocolState,
      protocolCursor: () => Effect.succeed({ nextSequence: 0n }),
      saveProtocolCursor: () => Effect.void,
    }),
  );
  return { turns, layer, ordered, update, faults };
};

/** A Claude or Codex on the far side of a pipe: says what the test pushes, records what Mend sends. */
const scriptedPipe = (
  id: string,
  answer: (message: Record<string, unknown>, push: (value: unknown) => void) => void,
) => {
  const pending: Array<{ sequence: bigint; data: Uint8Array }> = [];
  let notify: (() => void) | null = null;
  let sequence = 0n;
  const sent: Array<Record<string, unknown>> = [];
  let closed = false;
  const push = (value: unknown) => {
    pending.push({
      sequence: sequence++,
      data: new TextEncoder().encode(`${JSON.stringify(value)}\n`),
    });
    notify?.();
  };
  const pipe: InteractiveSession = {
    id,
    workspaceId: "ws-1",
    runId: `run-${id}`,
    mode: "pipe",
    send: (input) => {
      const text = typeof input === "string" ? input : new TextDecoder().decode(input);
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const message = Object.fromEntries(Object.entries(parsed));
        sent.push(message);
        const request = message["request"];
        if (
          message["type"] === "control_request" &&
          typeof request === "object" &&
          request !== null &&
          "subtype" in request &&
          request.subtype === "set_permission_mode"
        ) {
          push({
            type: "control_response",
            response: { subtype: "success", request_id: message["request_id"] },
          });
        } else if (message["method"] === "model/list") {
          push({
            id: message["id"],
            result: {
              data: [{ model: "gpt-test", isDefault: true, defaultReasoningEffort: "medium" }],
            },
          });
        } else answer(message, push);
      }
      return Promise.resolve();
    },
    output: (options) => {
      const signal = options?.signal;
      return (async function* () {
        for (;;) {
          if (signal?.aborted === true || closed) return;
          const next = pending.shift();
          if (next !== undefined) {
            yield next;
            continue;
          }
          await new Promise<void>((resolve) => {
            notify = resolve;
            if (pending.length > 0) resolve();
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          notify = null;
        }
      })();
    },
    resize: () => Promise.reject(new Error("pipe sessions have no terminal")),
    signal: () => Promise.resolve(),
    status: () => Promise.resolve({ status: closed ? "exited" : "running", outputHighWater: 0n }),
    close: () => {
      closed = true;
      notify?.();
      return Promise.resolve();
    },
    attach: () => Promise.reject(new Error("not in test")),
  };
  const userTurns = () =>
    sent.flatMap((message) => {
      if (message["type"] !== "user" && message["method"] !== "turn/start") return [];
      const content = JSON.stringify(message);
      return [content];
    });
  return { pipe, push, sent, userTurns };
};

const claudePipe = (id: string) => scriptedPipe(id, () => undefined);

/** A Codex app-server whose goal and background terminals the test turns on and off. */
const codexPipe = (id: string) => {
  const state = {
    goal: null as string | null,
    terminals: [] as Array<{ processId: string; command: string }>,
    turns: 0,
  };
  const pipe = scriptedPipe(id, (message, push) => {
    const rpc = message["id"];
    if (typeof rpc !== "number" && typeof rpc !== "string") return;
    switch (message["method"]) {
      case "thread/start":
      case "thread/resume":
        push({ id: rpc, result: { thread: { id: "thread-1" } } });
        return;
      case "turn/start":
        state.turns += 1;
        push({ id: rpc, result: { turn: { id: `${id}-turn-${state.turns}` } } });
        return;
      case "thread/goal/get":
        push({
          id: rpc,
          result: {
            goal:
              state.goal === null
                ? null
                : { threadId: "thread-1", objective: state.goal, status: "active" },
          },
        });
        return;
      case "thread/backgroundTerminals/list":
        push({ id: rpc, result: { data: state.terminals, nextCursor: null } });
        return;
      default:
        push({ id: rpc, result: {} });
    }
  });
  return { ...pipe, state };
};

const pause = (ms: number) =>
  Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
const waitUntil = (predicate: () => boolean, what: string) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 600; attempt += 1) {
      if (predicate()) return;
      yield* pause(5);
    }
    expect.fail(`never: ${what}`);
  });

interface Harnessed {
  readonly pipe: InteractiveSession;
  readonly push: (value: unknown) => void;
  readonly sent: Array<Record<string, unknown>>;
}

/**
 * A conversation of Alice's on a scripted harness, with the engine's side of steering stood in:
 * each turn runs as its sender, and a hand-over stops Alice's process and attaches Bob's, as the
 * engine's `handOverConversation` does.
 */
const steeredWorld = (harness: "claude" | "codex" | "antigravity") => {
  const world = conversationWorld();
  const processA = processOf("process-a", harness, ALICE);
  const processB = processOf("process-b", harness, BOB);
  const waits: Array<ConversationWait | null> = [];
  const handOvers: Array<{ readonly sender: string; readonly at: number }> = [];
  const pipes: Record<string, Harnessed> = {};
  const live = new Set<string>([processA.id]);
  /** What the engine would decide instead, once something changed (control off, say). */
  const decision: { override: ((turn: AgentTurn) => SharedControlDecision) | null } = {
    override: null,
  };
  /**
   * The engine's preparation before the stop (the login, the user, the take), run before it asks
   * the host its last question; what the host answers decides whether anything stops.
   */
  const preparation: { during: Effect.Effect<void, SealantPlatformError | LaunchStepFailedError> } =
    {
      during: Effect.void,
    };
  /**
   * What the engine does between the old process's stop and the next one's attach: stage the
   * home, two sealant calls, open the pipe. About a second on the box, by which time the old
   * process's output has ended.
   */
  const nextStart: { after: Effect.Effect<void> } = { after: Effect.void };
  const atStop: Array<boolean> = [];
  const processes = Layer.mergeAll(
    Layer.mock(SessionProcessesRepo, {
      listForSession: () =>
        Effect.sync(() => [processA, processB].filter((process) => live.has(process.id))),
    }),
    Layer.mock(SessionProcessObservationsRepo, {
      setProviderSessionId: () => Effect.void,
    }),
  );
  const sessions = Layer.mock(SessionLaunchRecordsRepo, {
    setProviderSessionId: () => Effect.void,
  });
  const host = Layer.mergeAll(ProtocolHost.layer, ProtocolTurns.layer).pipe(
    Layer.provide(
      Layer.mock(McpAppsRepo, {
        contextForSession: () => Effect.succeed([]),
        byItem: () => Effect.succeed(null),
      }),
    ),
    Layer.provide(world.layer),
    Layer.provide(processes),
    Layer.provide(sessions),
  );
  const hooksFor = (runsAs: string, attachB: Effect.Effect<void>): ProtocolHostHooks => ({
    onRequestChanged: () => Effect.void,
    onTurnCompleted: () => Effect.void,
    sharedControl: {
      decide: (turn) =>
        Effect.succeed<SharedControlDecision>(
          decision.override !== null
            ? decision.override(turn)
            : (turn.author ?? ALICE) === runsAs
              ? { kind: "send" }
              : { kind: "hand-over", sender: turn.author ?? ALICE },
        ),
      waiting: (wait) => Effect.sync(() => void waits.push(wait)),
      handOver: (sender, _turnId, check) =>
        Effect.gen(function* () {
          handOvers.push({ sender, at: Date.now() });
          yield* preparation.during;
          const go = yield* check.stillQuiescent;
          atStop.push(go);
          if (!go) {
            return yield* new HandOverFailedError({ reason: "not-now", message: "not now" });
          }
          const protocolHost = yield* hostAndTurns;
          yield* protocolHost.detachForHandOver(processA.id);
          live.delete(processA.id);
          yield* nextStart.after;
          live.add(processB.id);
          yield* attachB;
        }).pipe(Effect.provide(host)),
    },
  });
  return {
    world,
    processA,
    processB,
    waits,
    handOvers,
    pipes,
    live,
    host,
    hooksFor,
    decision,
    preparation,
    nextStart,
    atStop,
  };
};

const attachAs = (process: SessionProcess, pipe: InteractiveSession, hooks: ProtocolHostHooks) =>
  Effect.flatMap(ProtocolHost, (host) =>
    host.attach({
      process,
      pipe: pipeOf(pipe),
      cwd: "/workspace/repo",
      permissionMode: "bypass",
      launchedWithLoginOf: ALICE,
      runsAs: process.runsAs,
      hooks,
    }),
  );

describe("shared steering's dispatch (docs/adr/0016, Delivery 18)", () => {
  /**
   * Alice's Claude has something of its own in flight when Bob's turn arrives; Bob's turn waits,
   * the work finishes as Alice (a turn Claude opens on its own, on Alice's login), and then Bob's
   * process runs his turn, on his.
   */
  const claudeWaitsFor = (
    start: (alice: Harnessed) => void,
    end: (alice: Harnessed) => void,
    expectedWork: string,
  ) => {
    const steered = steeredWorld("claude");
    const alice = claudePipe("pipe-a");
    const bob = claudePipe("pipe-b");
    let attachBob: Effect.Effect<void> = Effect.void;
    const aliceHooks = steered.hooksFor(
      ALICE,
      Effect.suspend(() => attachBob),
    );
    attachBob = attachAs(steered.processB, bob.pipe, steered.hooksFor(BOB, Effect.void)).pipe(
      Effect.orDie,
      Effect.provide(steered.host),
    );
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachAs(steered.processA, alice.pipe, aliceHooks);
      // Alice's own turn, which starts the work and ends; Claude says it is idle.
      yield* host.submitTurn(sessionId, "start it", ALICE);
      yield* waitUntil(
        () => alice.sent.some((message) => message["type"] === "user"),
        "Alice's turn sent",
      );
      start(alice);
      alice.push({ type: "result", subtype: "success" });
      alice.push({ type: "system", subtype: "session_state_changed", state: "idle" });
      yield* pause(30);
      // Bob's turn: queued on the conversation, waiting for Alice's work.
      const bobs = yield* host.submitTurn(sessionId, "Bob's request", BOB);
      yield* waitUntil(() => steered.waits.some((wait) => wait !== null), "the waiting line");
      yield* pause(400);
      expect(steered.handOvers).toEqual([]);
      const line = steered.waits.findLast((wait) => wait !== null);
      expect(line?.runsAs).toBe(ALICE);
      expect(line?.sender).toBe(BOB);
      expect(line?.turnId).toBe(bobs.id);
      expect(line?.work.map((work) => work.kind)).toContain(expectedWork);
      expect(bob.sent).toEqual([]);
      // The work ends, and Claude answers it on its own: a turn of Alice's, on her login.
      end(alice);
      alice.push({
        type: "system",
        subtype: "init",
        uuid: "wake-1",
        session_id: "11111111-1111-4111-8111-111111111111",
      });
      alice.push({ type: "result", subtype: "success" });
      alice.push({ type: "system", subtype: "session_state_changed", state: "idle" });
      yield* waitUntil(() => steered.handOvers.length === 1, "the hand-over");
      expect(steered.handOvers[0]?.sender).toBe(BOB);
      const wake = steered.world.ordered().find((turn) => turn.origin === "harness");
      expect(wake).toMatchObject({
        status: "completed",
        billedUserId: ALICE,
        processId: steered.processA.id,
      });
      // Bob's turn, moved onto his process and sent there, runs on his login.
      yield* waitUntil(
        () => bob.sent.some((message) => message["type"] === "user"),
        "Bob's turn sent",
      );
      expect(JSON.stringify(bob.sent)).toContain("Bob's request");
      expect(steered.world.turns.get(bobs.id)).toMatchObject({
        processId: steered.processB.id,
        status: "running",
        billedUserId: BOB,
        billedAccountName: null,
      });
      // Alice's process never got Bob's words, and her own turn ran on hers.
      expect(JSON.stringify(alice.sent)).not.toContain("Bob's request");
      expect(steered.world.ordered()[0]).toMatchObject({ author: ALICE, billedUserId: ALICE });
      expect(steered.waits.at(-1)).toBeNull();
      yield* host.detach(steered.processB.id);
    }).pipe(Effect.scoped, Effect.provide(steered.host));
  };

  it.live("B's turn runs as B with A's conversation, once A's sub-agent has finished as A", () =>
    claudeWaitsFor(
      (alice) =>
        alice.push({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [{ task_id: "agent-1", task_type: "local_agent", description: "Agent A" }],
        }),
      (alice) => {
        alice.push({
          type: "system",
          subtype: "task_notification",
          task_id: "agent-1",
          status: "completed",
          summary: "Agent A finished",
        });
        alice.push({ type: "system", subtype: "background_tasks_changed", tasks: [] });
      },
      "sub-agent",
    ),
  );

  it.live("A's monitor delays B's turn, and finishes as A", () =>
    claudeWaitsFor(
      (alice) => {
        alice.push({
          type: "assistant",
          message: {
            id: "m1",
            content: [
              {
                type: "tool_use",
                id: "tu-monitor",
                name: "Monitor",
                input: { description: "watch the build", timeout_ms: 60000 },
              },
            ],
          },
        });
        alice.push({
          type: "user",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "tu-monitor", content: "started" }],
          },
          tool_use_result: { taskId: "monitor-1", timeoutMs: 60000, persistent: false },
        });
        alice.push({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [
            {
              task_id: "monitor-1",
              task_type: "local_bash",
              description: "watch the build",
              ambient: true,
            },
          ],
        });
      },
      (alice) => {
        alice.push({
          type: "system",
          subtype: "task_notification",
          task_id: "monitor-1",
          status: "completed",
          summary: "the build finished",
        });
        alice.push({ type: "system", subtype: "background_tasks_changed", tasks: [] });
      },
      "monitor",
    ),
  );

  /** The same with Codex: a goal or a background terminal of Alice's. */
  const codexWaitsFor = (
    start: (alice: ReturnType<typeof codexPipe>) => void,
    end: (alice: ReturnType<typeof codexPipe>) => void,
    expectedWork: string,
  ) => {
    const steered = steeredWorld("codex");
    const alice = codexPipe("pipe-a");
    const bob = codexPipe("pipe-b");
    let attachBob: Effect.Effect<void> = Effect.void;
    const aliceHooks = steered.hooksFor(
      ALICE,
      Effect.suspend(() => attachBob),
    );
    attachBob = attachAs(steered.processB, bob.pipe, steered.hooksFor(BOB, Effect.void)).pipe(
      Effect.orDie,
      Effect.provide(steered.host),
    );
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachAs(steered.processA, alice.pipe, aliceHooks);
      yield* host.submitTurn(sessionId, "start it", ALICE);
      yield* waitUntil(() => alice.state.turns === 1, "Alice's turn sent");
      start(alice);
      alice.push({
        method: "turn/completed",
        params: { threadId: "thread-1", turn: { id: "pipe-a-turn-1", status: "completed" } },
      });
      const bobs = yield* host.submitTurn(sessionId, "Bob's request", BOB);
      yield* waitUntil(
        () =>
          steered.waits.some(
            (wait) => wait?.work.some((work) => work.kind === expectedWork) === true,
          ),
        "the waiting line",
      );
      yield* pause(400);
      expect(steered.handOvers).toEqual([]);
      expect(bob.state.turns).toBe(0);
      // Codex continues on its own (the goal, or the terminal's output): a turn of Alice's.
      alice.push({
        method: "turn/started",
        params: { threadId: "thread-1", turn: { id: "codex-own-turn" } },
      });
      end(alice);
      alice.push({
        method: "turn/completed",
        params: { threadId: "thread-1", turn: { id: "codex-own-turn", status: "completed" } },
      });
      yield* waitUntil(() => steered.handOvers.length === 1, "the hand-over");
      const own = steered.world.ordered().find((turn) => turn.providerTurnId === "codex-own-turn");
      expect(own).toMatchObject({ origin: "harness", status: "completed", billedUserId: ALICE });
      // The 1 s settle after Codex's last turn: the hand-over came no sooner.
      const ownEnd = own?.endedAt?.getTime() ?? 0;
      expect((steered.handOvers[0]?.at ?? 0) - ownEnd).toBeGreaterThanOrEqual(900);
      yield* waitUntil(() => bob.state.turns === 1, "Bob's turn sent");
      // Billed once Codex answers the send (`bindOwnSend`), a moment after the write.
      yield* waitUntil(
        () => steered.world.turns.get(bobs.id)?.billedUserId === BOB,
        "Bob's turn billed",
      );
      expect(steered.world.turns.get(bobs.id)).toMatchObject({
        processId: steered.processB.id,
        billedUserId: BOB,
      });
      yield* host.detach(steered.processB.id);
    }).pipe(Effect.scoped, Effect.provide(steered.host));
  };

  it.live("A's goal delays B's turn, and finishes as A", () =>
    codexWaitsFor(
      (alice) => {
        alice.state.goal = "ship the release";
      },
      (alice) => {
        alice.state.goal = null;
      },
      "goal",
    ),
  );

  it.live("A's background terminal delays B's turn, and finishes as A", () =>
    codexWaitsFor(
      (alice) => {
        alice.state.terminals = [{ processId: "42", command: "npm run dev" }];
      },
      (alice) => {
        alice.state.terminals = [];
      },
      "terminal",
    ),
  );

  it.live(
    "a turn Codex starts on its own after the stop is recorded as interrupted by the hand-over, under A",
    () => {
      const steered = steeredWorld("codex");
      const alice = codexPipe("pipe-a");
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* attachAs(steered.processA, alice.pipe, steered.hooksFor(ALICE, Effect.void));
        // Told to stop: then Codex starts a turn on its own (a queued prompt) before it exits.
        alice.push({
          method: "turn/started",
          params: { threadId: "thread-1", turn: { id: "late-turn" } },
        });
        yield* waitUntil(
          () => steered.world.ordered().some((turn) => turn.providerTurnId === "late-turn"),
          "Codex's own turn",
        );
        yield* host.detachForHandOver(steered.processA.id);
        expect(
          steered.world.ordered().find((turn) => turn.providerTurnId === "late-turn"),
        ).toMatchObject({
          status: "interrupted",
          error: INTERRUPTED_BY_HAND_OVER,
          billedUserId: ALICE,
        });
      }).pipe(Effect.scoped, Effect.provide(steered.host));
    },
  );

  it.live("a takeover waits for A's background work, and nothing is killed", () => {
    const steered = steeredWorld("claude");
    const alice = claudePipe("pipe-a");
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachAs(steered.processA, alice.pipe, steered.hooksFor(ALICE, Effect.void));
      alice.push({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [{ task_id: "bash-1", task_type: "local_bash", description: "npm test" }],
      });
      alice.push({ type: "system", subtype: "session_state_changed", state: "idle" });
      const takeover = yield* Effect.forkChild(host.awaitQuiescent(steered.processA.id));
      yield* pause(400);
      expect(takeover.pollUnsafe()).toBeUndefined();
      // Nothing was stopped for it: no stop_task, no interrupt.
      expect(JSON.stringify(alice.sent)).not.toMatch(/stop_task|interrupt/);
      alice.push({ type: "system", subtype: "background_tasks_changed", tasks: [] });
      yield* Fiber.join(takeover);
      yield* host.detach(steered.processA.id);
    }).pipe(Effect.scoped, Effect.provide(steered.host));
  });

  /**
   * Bob's turn waits for Alice's background task; then it stops waiting for Bob (withdrawn, or
   * cancelled by turning shared control off or removing him, which the engine does by cancelling
   * his queued turns; or decided otherwise since). The queue is freed: no hand-over, nothing
   * written or started for Bob, and Alice's own next turn is sent to her process (review of
   * mend#572, P2-1).
   */
  const abandoned = (
    change: (steered: ReturnType<typeof steeredWorld>, bobs: AgentTurn) => void,
    bobsAfter: Partial<AgentTurn>,
  ) => {
    const steered = steeredWorld("claude");
    const alice = claudePipe("pipe-a");
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachAs(steered.processA, alice.pipe, steered.hooksFor(ALICE, Effect.void));
      alice.push({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [{ task_id: "bash-1", task_type: "local_bash", description: "npm test" }],
      });
      alice.push({ type: "system", subtype: "session_state_changed", state: "idle" });
      yield* pause(30);
      const bobs = yield* host.submitTurn(sessionId, "Bob's request", BOB);
      yield* waitUntil(() => steered.waits.some((wait) => wait !== null), "the waiting line");
      change(steered, bobs);
      yield* waitUntil(() => steered.waits.at(-1) === null, "the waiting line cleared");
      // Alice's work ends afterwards: still nothing is handed over.
      alice.push({ type: "system", subtype: "background_tasks_changed", tasks: [] });
      yield* pause(400);
      expect(steered.handOvers).toEqual([]);
      expect(steered.world.turns.get(bobs.id)).toMatchObject(bobsAfter);
      // Alice's own turn goes to her process; the queue is not held behind Bob's.
      const own = yield* host.submitTurn(sessionId, "Alice's next", ALICE);
      yield* waitUntil(
        () => JSON.stringify(alice.sent).includes("Alice's next"),
        "Alice's turn sent",
      );
      expect(steered.world.turns.get(own.id)).toMatchObject({
        processId: steered.processA.id,
        billedUserId: ALICE,
      });
      expect(JSON.stringify(alice.sent)).not.toContain("Bob's request");
      expect(steered.handOvers).toEqual([]);
      yield* host.detach(steered.processA.id);
    }).pipe(Effect.scoped, Effect.provide(steered.host));
  };

  it.live("a withdrawn waiting turn frees the queue and cancels the hand-over", () =>
    abandoned(
      (steered, bobs) => {
        steered.world.update(bobs.id, { status: "cancelled", endedAt: now() });
      },
      { status: "cancelled" },
    ),
  );

  it.live(
    "shared control turned off, or the sender removed, cancels the hand-over: nothing starts for them",
    () =>
      abandoned(
        (steered) => {
          // The engine's decision once control is off or Bob is gone: his turn is refused.
          steered.decision.override = (turn) =>
            (turn.author ?? ALICE) === ALICE
              ? { kind: "send" }
              : { kind: "refuse", words: "Shared control was turned off." };
        },
        { status: "failed", error: "Shared control was turned off." },
      ),
  );

  it("a session cron is waited for at most 10 minutes; what the harness would not say never times out into a stop", () => {
    const firstSeen = new Map<string, number>();
    const cron = { kind: "cron" as const, id: "cron-1", description: null, endable: false };
    const unknown = {
      kind: "unknown" as const,
      id: "thread/backgroundTerminals/list",
      description: null,
      endable: false,
    };
    const looked = { quiescent: false, openTurn: false, settleMs: 0, work: [cron] };
    expect(waitedOut(looked, firstSeen, 1_000).quiescent).toBe(false);
    expect(waitedOut(looked, firstSeen, 300_000).quiescent).toBe(false);
    // Ten minutes on: the cron no longer holds the hand-over (it ends with the process, said).
    expect(waitedOut(looked, firstSeen, 601_000)).toMatchObject({ quiescent: true, work: [] });
    // Unreported work is never dropped here, however long (the wait fails the turn instead).
    expect(
      waitedOut({ ...looked, work: [unknown] }, firstSeen, 100_000_000).work.map((w) => w.kind),
    ).toEqual(["unknown"]);
    // A task is never bounded; an open turn still holds it.
    expect(
      waitedOut(
        { ...looked, work: [{ kind: "task", id: "bash-1", description: null, endable: true }] },
        firstSeen,
        10_000_000,
      ).quiescent,
    ).toBe(false);
    expect(waitedOut({ ...looked, openTurn: true }, firstSeen, 10_000_000).quiescent).toBe(false);
  });

  /**
   * Alice's Claude, idle; Bob's turn waits and the hand-over begins. While the engine prepares it
   * (Bob's login, his user, the take), `during` runs; the host's last look at the stop decides.
   */
  const preparedHandOver = (
    during: (alice: Harnessed, steered: ReturnType<typeof steeredWorld>, bobs: AgentTurn) => void,
  ) => {
    const steered = steeredWorld("claude");
    const alice = claudePipe("pipe-a");
    const bob = claudePipe("pipe-b");
    let attachBob: Effect.Effect<void> = Effect.void;
    const aliceHooks = steered.hooksFor(
      ALICE,
      Effect.suspend(() => attachBob),
    );
    attachBob = attachAs(steered.processB, bob.pipe, steered.hooksFor(BOB, Effect.void)).pipe(
      Effect.orDie,
      Effect.provide(steered.host),
    );
    const turns: { bobs: AgentTurn | null } = { bobs: null };
    let prepared = 0;
    steered.preparation.during = Effect.suspend(() => {
      prepared += 1;
      if (prepared > 1 || turns.bobs === null) return Effect.void;
      during(alice, steered, turns.bobs);
      return pause(150);
    });
    return { steered, alice, bob, turns, aliceHooks };
  };

  it.live(
    "a turn A's agent opens while B's hand-over is prepared is never cut off: nothing stops, and B's turn waits again (review 2 of mend#572, P2-2)",
    () => {
      const { steered, alice, bob, turns, aliceHooks } = preparedHandOver((agent) => {
        // A wakeup fires: Claude opens a turn of its own, on Alice's login.
        agent.push({ type: "system", subtype: "session_state_changed", state: "running" });
        agent.push({
          type: "system",
          subtype: "init",
          uuid: "wake-1",
          session_id: "11111111-1111-4111-8111-111111111111",
        });
      });
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* attachAs(steered.processA, alice.pipe, aliceHooks);
        alice.push({ type: "system", subtype: "session_state_changed", state: "idle" });
        yield* pause(30);
        turns.bobs = yield* host.submitTurn(sessionId, "Bob's request", BOB);
        yield* waitUntil(() => steered.atStop.length === 1, "the first look at the stop");
        expect(steered.atStop).toEqual([false]);
        // Nothing was stopped: Alice's process is live, its own turn runs, Bob's waits.
        expect(steered.live.has(steered.processA.id)).toBe(true);
        expect(bob.sent).toEqual([]);
        const wake = steered.world.ordered().find((turn) => turn.origin === "harness");
        expect(wake).toMatchObject({ status: "running", billedUserId: ALICE });
        // Alice's own turn ends; then the hand-over goes on.
        alice.push({ type: "result", subtype: "success" });
        alice.push({ type: "system", subtype: "session_state_changed", state: "idle" });
        yield* waitUntil(() => steered.atStop.length === 2, "the second look at the stop");
        expect(steered.atStop).toEqual([false, true]);
        expect(steered.world.ordered().find((turn) => turn.origin === "harness")).toMatchObject({
          status: "completed",
          billedUserId: ALICE,
        });
        yield* waitUntil(
          () => bob.sent.some((message) => message["type"] === "user"),
          "Bob's turn sent",
        );
        expect(steered.world.turns.get(turns.bobs.id)).toMatchObject({
          processId: steered.processB.id,
          billedUserId: BOB,
        });
        yield* host.detach(steered.processB.id);
      }).pipe(Effect.scoped, Effect.provide(steered.host));
    },
  );

  it.live(
    "a turn withdrawn while its hand-over is prepared stops nothing and starts nothing (review 2 of mend#572, P2-2)",
    () => {
      const { steered, alice, bob, turns, aliceHooks } = preparedHandOver((_alice, world, bobs) => {
        world.world.update(bobs.id, { status: "cancelled", endedAt: now() });
      });
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* attachAs(steered.processA, alice.pipe, aliceHooks);
        alice.push({ type: "system", subtype: "session_state_changed", state: "idle" });
        yield* pause(30);
        turns.bobs = yield* host.submitTurn(sessionId, "Bob's request", BOB);
        yield* waitUntil(() => steered.atStop.length === 1, "the look at the stop");
        yield* pause(400);
        expect(steered.atStop).toEqual([false]);
        expect(steered.handOvers).toHaveLength(1);
        expect(steered.live.has(steered.processA.id)).toBe(true);
        expect(bob.sent).toEqual([]);
        expect(steered.world.turns.get(turns.bobs.id)?.status).toBe("cancelled");
        // The queue is Alice's again.
        yield* host.submitTurn(sessionId, "Alice's next", ALICE);
        yield* waitUntil(
          () => JSON.stringify(alice.sent).includes("Alice's next"),
          "Alice's turn sent",
        );
        yield* host.detach(steered.processA.id);
      }).pipe(Effect.scoped, Effect.provide(steered.host));
    },
  );

  it.live(
    "a Codex started before shared steering takes its owner's turns only, and is never stopped for another's (review 2 of mend#572, P2-1)",
    () => {
      const steered = steeredWorld("codex");
      // Codex 0.160.1 answering an app-server initialized without `experimentalApi`.
      const alice = scriptedPipe("pipe-a", (message, push) => {
        const rpc = message["id"];
        if (typeof rpc !== "number" && typeof rpc !== "string") return;
        switch (message["method"]) {
          case "thread/backgroundTerminals/list":
            push({
              id: rpc,
              error: {
                code: -32600,
                message: "thread/backgroundTerminals/list requires experimentalApi capability",
              },
            });
            return;
          case "turn/start":
            push({ id: rpc, result: { turn: { id: "alice-turn" } } });
            return;
          default:
            push({ id: rpc, result: {} });
        }
      });
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        // Mend restarted over it: the process is taken over, not initialized again.
        yield* host.rehydrate({
          process: steered.processA,
          // A current sealant: its ready frame says the journal holds nothing to replay.
          pipe: pipeOf(alice.pipe, undefined, 0n),
          cwd: "/workspace/repo",
          permissionMode: "bypass",
          launchedWithLoginOf: ALICE,
          runsAs: ALICE,
          hooks: steered.hooksFor(ALICE, Effect.void),
        });
        const bobs = yield* host.submitTurn(sessionId, "Bob's request", BOB);
        yield* waitUntil(
          () => steered.world.turns.get(bobs.id)?.status === "failed",
          "Bob's turn refused",
        );
        expect(steered.world.turns.get(bobs.id)?.error).toBe(
          "This agent was started before shared steering, so it takes only its owner's turns until it ends or restarts.",
        );
        expect(steered.handOvers).toEqual([]);
        expect(steered.waits).toEqual([]);
        expect(steered.live.has(steered.processA.id)).toBe(true);
        // Alice's own turn is sent as before.
        yield* host.submitTurn(sessionId, "Alice's own", ALICE);
        yield* waitUntil(
          () => alice.sent.some((message) => message["method"] === "turn/start"),
          "Alice's turn sent",
        );
        yield* host.detach(steered.processA.id);
      }).pipe(Effect.scoped, Effect.provide(steered.host));
    },
  );

  /**
   * The box, 2026-10-09 (benchmark 1ju0v2, mend 0.36.0-next.652): the first turn the second person
   * sent into the owner's session failed at their logins write, before anything stopped. Their turn
   * fails with the words; it, and every turn of theirs behind it, is never sent to the owner's
   * process, so nothing of theirs runs as the owner or on the owner's login.
   */
  it.live(
    "a hand-over refused before the stop fails B's waiting turn with its words, and never sends B's turns to A's process",
    () => {
      const steered = steeredWorld("claude");
      const alice = claudePipe("pipe-a");
      const bob = claudePipe("pipe-b");
      const words =
        "bob's logins could not be written into this workspace: the write exited with 1. Asked twice; nothing was started for bob.";
      steered.preparation.during = Effect.fail(
        new LaunchStepFailedError({ reason: "login-not-written", message: words }),
      );
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* attachAs(steered.processA, alice.pipe, steered.hooksFor(ALICE, Effect.void));
        yield* host.submitTurn(sessionId, "Alice's request", ALICE);
        yield* waitUntil(
          () => alice.sent.some((message) => message["type"] === "user"),
          "Alice's turn sent",
        );
        alice.push({ type: "result", subtype: "success" });
        alice.push({ type: "system", subtype: "session_state_changed", state: "idle" });
        yield* pause(30);
        const bobs = yield* host.submitTurn(sessionId, "Bob's request", BOB);
        const behind = yield* host.submitTurn(sessionId, "Bob's second request", BOB);
        yield* waitUntil(
          () => steered.world.turns.get(behind.id)?.status === "failed",
          "Bob's turns refused",
        );
        // Each of Bob's turns asked for its own hand-over; none reached the stop.
        expect(steered.handOvers.map((handOver) => handOver.sender)).toEqual([BOB, BOB]);
        expect(steered.atStop).toEqual([]);
        for (const id of [bobs.id, behind.id]) {
          const turn = steered.world.turns.get(id);
          expect(turn).toMatchObject({ status: "failed", error: words, providerTurnId: null });
          // Never sent, so billed to nobody: not to Alice.
          expect(turn?.billedUserId ?? null).toBeNull();
        }
        // Alice's process runs on, and never got a word of Bob's; nothing started for him.
        expect(steered.live.has(steered.processA.id)).toBe(true);
        expect(JSON.stringify(alice.sent)).not.toContain("Bob's");
        expect(bob.sent).toEqual([]);
        expect(steered.waits.at(-1)).toBeNull();
        // Alice's own next turn is hers, sent to her process, on her login.
        const own = yield* host.submitTurn(sessionId, "Alice's next", ALICE);
        yield* waitUntil(
          () => JSON.stringify(alice.sent).includes("Alice's next"),
          "Alice's turn sent",
        );
        expect(steered.world.turns.get(own.id)).toMatchObject({
          processId: steered.processA.id,
          billedUserId: ALICE,
        });
        yield* host.detach(steered.processA.id);
      }).pipe(Effect.scoped, Effect.provide(steered.host));
    },
  );

  it.live(
    "a Stop that cancels B's waiting turn as its hand-over fails leaves the queue moving",
    () => {
      const steered = steeredWorld("claude");
      const alice = claudePipe("pipe-a");
      steered.preparation.during = Effect.fail(
        new LaunchStepFailedError({
          reason: "login-not-written",
          message: "bob's logins could not be written into this workspace.",
        }),
      );
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* attachAs(steered.processA, alice.pipe, steered.hooksFor(ALICE, Effect.void));
        const bobs = yield* host.submitTurn(sessionId, "Bob's request", BOB);
        const behind = yield* host.submitTurn(sessionId, "Bob's second request", BOB);
        let stopped = false;
        steered.world.faults.beforeFail = Effect.sync(() => {
          if (stopped) return;
          stopped = true;
          steered.world.update(bobs.id, { status: "cancelled", endedAt: now() });
        });
        yield* waitUntil(
          () => steered.world.turns.get(behind.id)?.status === "failed",
          "the turn behind it refused",
        );
        expect(steered.world.turns.get(bobs.id)).toMatchObject({
          status: "cancelled",
          error: null,
        });
        yield* host.detach(steered.processA.id);
      }).pipe(Effect.scoped, Effect.provide(steered.host));
    },
  );

  /**
   * A Codex whose `thread/backgroundTerminals/list` fails every time, without refusing the method:
   * Bob's hand-over asked again every 250 ms for good, and his turn sat queued. It now gives up at
   * the deadline an agent that refuses to say gets, the same way.
   */
  it.effect(
    "a hand-over whose Codex keeps failing to say what it runs gives up at the deadline, and nothing is stopped",
    () => {
      const steered = steeredWorld("codex");
      let lists = 0;
      const alice = scriptedPipe("pipe-a", (message, push) => {
        const rpc = message["id"];
        if (typeof rpc !== "number" && typeof rpc !== "string") return;
        switch (message["method"]) {
          case "thread/start":
          case "thread/resume":
            push({ id: rpc, result: { thread: { id: "thread-1" } } });
            return;
          case "thread/backgroundTerminals/list":
            lists += 1;
            push({
              id: rpc,
              error: { code: -32603, message: "the terminal registry is unavailable" },
            });
            return;
          default:
            push({ id: rpc, result: {} });
        }
      });
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* attachAs(steered.processA, alice.pipe, steered.hooksFor(ALICE, Effect.void));
        const bobs = yield* host.submitTurn(sessionId, "Bob's request", BOB);
        yield* waitUntil(() => lists > 0, "a failed look");
        let elapsed = 0;
        while (steered.world.turns.get(bobs.id)?.status === "queued" && elapsed < 90) {
          yield* TestClock.adjust("1 second");
          elapsed += 1;
          yield* pause(5);
        }
        expect(steered.world.turns.get(bobs.id)).toMatchObject({
          status: "failed",
          error: UNREPORTED_WORK_REFUSAL,
        });
        // The deadline (60 s from the first failed look), and no sleep past it.
        expect(elapsed).toBeGreaterThanOrEqual(60);
        expect(elapsed).toBeLessThanOrEqual(61);
        expect(steered.handOvers).toEqual([]);
        expect(steered.live.has(steered.processA.id)).toBe(true);
        yield* host.detach(steered.processA.id);
      }).pipe(Effect.scoped, Effect.provide(steered.host));
    },
  );

  it.live("same-person turns pay nothing: no hand-over, no wait", () => {
    const steered = steeredWorld("claude");
    const alice = claudePipe("pipe-a");
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachAs(steered.processA, alice.pipe, steered.hooksFor(ALICE, Effect.void));
      alice.push({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [{ task_id: "bash-1", task_type: "local_bash", description: "npm test" }],
      });
      const turn = yield* host.submitTurn(sessionId, "more", ALICE);
      yield* waitUntil(
        () => alice.sent.some((message) => message["type"] === "user"),
        "Alice's turn sent",
      );
      expect(steered.handOvers).toEqual([]);
      expect(steered.waits).toEqual([]);
      expect(steered.world.turns.get(turn.id)?.billedUserId).toBe(ALICE);
      yield* host.detach(steered.processA.id);
    }).pipe(Effect.scoped, Effect.provide(steered.host));
  });

  /**
   * The box, 2026-10-09 (session e4028ea7): Bob's turn read `cancelled` on Alice's process and was
   * never sent, though Bob's process started. The stop aborts the old process's output; its adapter
   * then says "Claude process output ended", and the host swept that process's open turns, Bob's
   * waiting one with them, a second before Bob's process attached to take the queue.
   */
  it.live(
    "the waiting turn, and one sent while the conversation is between processes, run on B's process once A's output has ended",
    () => {
      const steered = steeredWorld("claude");
      const alice = claudePipe("pipe-a");
      const bob = claudePipe("pipe-b");
      let attachBob: Effect.Effect<void> = Effect.void;
      const aliceHooks = steered.hooksFor(
        ALICE,
        Effect.suspend(() => attachBob),
      );
      attachBob = attachAs(steered.processB, bob.pipe, steered.hooksFor(BOB, Effect.void)).pipe(
        Effect.orDie,
        Effect.provide(steered.host),
      );
      const between: { turn: AgentTurn | null } = { turn: null };
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        // The next process starts once Alice's has ended and its output with it; Bob sends a
        // second turn meanwhile, which queues on the conversation.
        steered.nextStart.after = Effect.gen(function* () {
          yield* pause(200);
          between.turn = yield* host.submitTurn(sessionId, "Bob's second request", BOB);
          yield* pause(200);
        }).pipe(Effect.orDie);
        yield* attachAs(steered.processA, alice.pipe, aliceHooks);
        yield* host.submitTurn(sessionId, "Alice's request", ALICE);
        yield* waitUntil(
          () => alice.sent.some((message) => message["type"] === "user"),
          "Alice's turn sent",
        );
        alice.push({ type: "result", subtype: "success" });
        alice.push({ type: "system", subtype: "session_state_changed", state: "idle" });
        yield* pause(30);
        const bobs = yield* host.submitTurn(sessionId, "Bob's request", BOB);
        yield* waitUntil(
          () => bob.sent.some((message) => message["type"] === "user"),
          "Bob's turn sent to his process",
        );
        expect(steered.handOvers.map((handOver) => handOver.sender)).toEqual([BOB]);
        expect(JSON.stringify(bob.sent)).toContain("Bob's request");
        expect(steered.world.turns.get(bobs.id)).toMatchObject({
          processId: steered.processB.id,
          status: "running",
          billedUserId: BOB,
          billedAccountName: null,
        });
        // The turn behind it waited on the conversation too, and runs next, on Bob's login.
        const second = between.turn;
        if (second === null) return expect.fail("Bob's second turn was not sent");
        expect(steered.world.turns.get(second.id)).toMatchObject({
          processId: steered.processB.id,
          status: "queued",
        });
        bob.push({ type: "result", subtype: "success" });
        yield* waitUntil(
          () => JSON.stringify(bob.sent).includes("Bob's second request"),
          "Bob's second turn sent",
        );
        expect(steered.world.turns.get(bobs.id)?.status).toBe("completed");
        expect(steered.world.turns.get(second.id)).toMatchObject({
          processId: steered.processB.id,
          status: "running",
          billedUserId: BOB,
        });
        expect(JSON.stringify(alice.sent)).not.toContain("Bob's");
        yield* host.detach(steered.processB.id);
      }).pipe(Effect.scoped, Effect.provide(steered.host));
    },
  );
  // SLNT-1478: a read of the waiting turn that storage did not answer ended the hand-over's fiber
  // with the queue held for Bob, and no turn of the conversation ran again.
  it.live("hands over once storage answers again after a blip while the turn waits", () => {
    const steered = steeredWorld("claude");
    const alice = claudePipe("pipe-a");
    const bob = claudePipe("pipe-b");
    let attachBob: Effect.Effect<void> = Effect.void;
    const aliceHooks = steered.hooksFor(
      ALICE,
      Effect.suspend(() => attachBob),
    );
    attachBob = attachAs(steered.processB, bob.pipe, steered.hooksFor(BOB, Effect.void)).pipe(
      Effect.orDie,
      Effect.provide(steered.host),
    );
    let lost = 0;
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachAs(steered.processA, alice.pipe, aliceHooks);
      // Storage away for the waiting turn's first read.
      steered.world.faults.beforeRead = Effect.suspend(() =>
        lost < 1
          ? Effect.sync(() => {
              lost += 1;
            }).pipe(
              Effect.andThen(
                Effect.die(
                  new SqlError.SqlError({
                    reason: new SqlError.ConnectionError({
                      cause: new Error("connection lost"),
                      message: "connection lost",
                    }),
                  }),
                ),
              ),
            )
          : Effect.void,
      );
      const bobs = yield* host.submitTurn(sessionId, "Bob's request", BOB);
      yield* waitUntil(
        () => bob.sent.some((message) => message["type"] === "user"),
        "Bob's turn sent to his process",
      );
      expect(lost).toBe(1);
      expect(steered.world.turns.get(bobs.id)).toMatchObject({
        processId: steered.processB.id,
        status: "running",
      });
      yield* host.detach(steered.processB.id);
    }).pipe(Effect.scoped, Effect.provide(steered.host));
  });

  for (const layout of ["person", "shared"] as const) {
    for (const authorless of [false, true])
      it.effect(
        `${layout}: only the ${authorless ? "recorded payer" : "author"} steers; ownership gives no exception`,
        () => {
          const steered = steeredWorld("claude");
          const peer = claudePipe("pipe-a");
          const process = new SessionProcess({
            ...steered.processA,
            runsAs: layout === "person" ? BOB : null,
          });
          return Effect.gen(function* () {
            const host = yield* hostAndTurns;
            yield* attachAs(process, peer.pipe, {
              onRequestChanged: () => Effect.void,
              onTurnCompleted: () => Effect.void,
            });
            const submitted = yield* host.submitTurn(sessionId, "Bob's turn", BOB);
            if (authorless) steered.world.update(submitted.id, { author: null });
            const payer = layout === "person" ? BOB : ALICE;
            const sender = authorless ? payer : BOB;
            const other = sender === ALICE ? BOB : ALICE;
            const refused = yield* host
              .steerTurn({ turnId: submitted.id, input: "wrong sender", sender: other })
              .pipe(Effect.flip);
            expect(refused).toMatchObject({
              _tag: "TurnSteerForbiddenError",
              reason: "not-sender",
            });
            expect(peer.userTurns()).toHaveLength(1);
            const receipt = yield* host.steerTurn({
              turnId: submitted.id,
              input: "same turn",
              sender,
            });
            expect(receipt.delivery).toEqual({ _tag: "Accepted", evidence: "transport-written" });
            expect(steered.world.turns.get(submitted.id)).toMatchObject({
              billedUserId: payer,
              author: authorless ? null : BOB,
            });
            expect(peer.userTurns()).toHaveLength(2);
            yield* host.detach(process.id);
          }).pipe(Effect.scoped, Effect.provide(steered.host));
        },
      );
  }

  it.live(
    "hands over an idle Antigravity process for a same-person login refresh even without background-work reporting",
    () => {
      const steered = steeredWorld("antigravity");
      const previous = steered.processA;
      const successor = new SessionProcess({ ...steered.processB, runsAs: ALICE });
      const agyPipe = (id: string, sessionIdOnWire: string) =>
        scriptedPipe(id, (message, push) => {
          const method = message["method"];
          const rpcId = message["id"];
          if (method === "initialize") {
            push({
              jsonrpc: "2.0",
              id: rpcId,
              result: {
                protocolVersion: 1,
                authMethods: [{ id: "oauth-personal", name: "Google" }],
              },
            });
          } else if (method === "authenticate") {
            push({ jsonrpc: "2.0", id: rpcId, result: {} });
          } else if (method === "session/new" || method === "session/resume") {
            push({
              jsonrpc: "2.0",
              id: rpcId,
              result: { sessionId: sessionIdOnWire, configOptions: [] },
            });
          } else if (method === "session/set_config_option") {
            push({ jsonrpc: "2.0", id: rpcId, result: { configOptions: [] } });
          }
        });
      const oldAgy = agyPipe("pipe-old", "agy-conv-1");
      const newAgy = agyPipe("pipe-new", "agy-conv-1");
      const promptsOf = (peer: ReturnType<typeof agyPipe>) =>
        peer.sent.filter((message) => message["method"] === "session/prompt");
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        let handedOver = 0;
        yield* host.attach({
          process: previous,
          pipe: pipeOf(oldAgy.pipe),
          cwd: "/workspace/repo",
          permissionMode: "bypass",
          runsAs: ALICE,
          launchedWithLoginOf: ALICE,
          hooks: {
            onRequestChanged: () => Effect.void,
            onTurnCompleted: () => Effect.void,
            sharedControl: {
              decide: () =>
                Effect.succeed({ kind: "hand-over", sender: ALICE, refreshLogin: true }),
              waiting: () => Effect.void,
              handOver: (sender, _turnId, check) =>
                Effect.gen(function* () {
                  expect(sender).toBe(ALICE);
                  expect(yield* check.stillQuiescent).toBe(true);
                  handedOver += 1;
                  yield* host.detachForHandOver(previous.id);
                  steered.live.delete(previous.id);
                  steered.live.add(successor.id);
                  yield* host.attach({
                    process: successor,
                    pipe: pipeOf(newAgy.pipe),
                    cwd: "/workspace/repo",
                    permissionMode: "bypass",
                    runsAs: ALICE,
                    launchedWithLoginOf: ALICE,
                    hooks: {
                      onRequestChanged: () => Effect.void,
                      onTurnCompleted: () => Effect.void,
                    },
                  });
                }),
            },
          },
        });
        const turn = yield* host.submitTurn(sessionId, "continue after token refresh", ALICE);
        yield* waitUntil(
          () => promptsOf(newAgy).length === 1,
          "turn dispatched on refreshed Antigravity process",
        );
        expect(handedOver).toBe(1);
        expect(promptsOf(oldAgy)).toHaveLength(0);
        expect(steered.world.turns.get(turn.id)).toMatchObject({
          processId: successor.id,
          status: "running",
        });
        yield* host.detach(successor.id);
      }).pipe(Effect.scoped, Effect.provide(steered.host));
    },
  );
});
