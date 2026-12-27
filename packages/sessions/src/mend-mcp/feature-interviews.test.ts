import { ConversationRequestsRepo, ProjectSettingsRepo, SessionsRepo } from "@mend/db";
import {
  AgentRequestId,
  AgentTurnId,
  ProjectId,
  SessionId,
  SessionProcessId,
  Sha,
  WorktreeId,
} from "@mend/domain";
import {
  type FeatureMapAskInput,
  SKIP_QUESTION,
  START_MAPPING,
} from "@mend/domain/feature-interview";
import {
  AgentRequest,
  type AgentRequestStatus,
  emptyFeatureMap,
  type FeatureMap,
  type FeatureMapSnapshot,
} from "@mend/domain/workbench";
import { it, TestClock } from "@mend/test-ci/effect-vitest";
import { Duration, Effect, Fiber, Layer } from "effect";
import type { McpSchema } from "effect/ai";
import { describe, expect } from "vitest";

import { sessionRow } from "../../test/support/session-row.ts";
import { type MendAsk, ProtocolTurns } from "../protocol-host/turns.ts";
import { type Caller, MEND_MCP_STILL_WAITING, MEND_MCP_WAIT_HOLD } from "./caller.ts";
import { FeatureInterviews } from "./feature-interviews.ts";
import { settleInterviewRequest } from "./feature-map-writes.ts";

const SESSION = SessionId.make("00000000-0000-4000-8000-000000000001");
const session = sessionRow(SESSION, {
  projectId: ProjectId.make("p"),
  worktreeId: WorktreeId.make("w"),
  baseSha: Sha.make("a".repeat(40)),
});
const caller: Caller = {
  sessionId: SESSION,
  accountId: "ada",
  agentProcess: null,
  callKey: null,
};

const question = (topic: string): FeatureMapAskInput => ({
  topic,
  question: `What about ${topic}?`,
  facts: ["12 files say so."],
  options: [{ label: "This way", recommended: true }, { label: "That way" }],
});

/** One generating session, its map and its requests, as the repos hold them. */
const makeWorld = (discovery: Partial<NonNullable<FeatureMap["discovery"]>> = {}) => {
  const requests: AgentRequest[] = [];
  let stored: FeatureMapSnapshot = {
    revision: 1,
    map: {
      ...emptyFeatureMap,
      discovery: {
        key: "00000000-0000-4000-8000-000000000010",
        owner: "ada",
        branch: "main",
        harness: "codex",
        session: SESSION,
        mode: "replace",
        phase: "reading",
        previousCharter: null,
        ...discovery,
      },
    },
  };
  let conversation = true;
  const set = (
    at: number,
    change: Partial<Pick<AgentRequest, "answers">> & { readonly status: AgentRequestStatus },
  ) => {
    const request = requests[at];
    if (request === undefined) throw new Error(`no request ${at}`);
    requests[at] = new AgentRequest({ ...request, ...change });
  };
  const askPerson = (sessionId: SessionId, ask: MendAsk) =>
    Effect.sync(() => {
      if (!conversation) return null;
      const held = requests.find((each) => each.providerRequestId.endsWith(ask.key));
      if (held !== undefined) return held;
      const request = new AgentRequest({
        id: AgentRequestId.make(`r-${requests.length}`),
        sessionId,
        processId: SessionProcessId.make("p-1"),
        turnId: AgentTurnId.make("t-1"),
        kind: "user-input",
        providerRequestId: `mend-ask:t-1:${ask.key}`,
        providerItemId: null,
        title: ask.title,
        detail: ask.detail,
        questions: ask.questions,
        status: "pending",
        decision: null,
        decidedBy: null,
        answers: null,
        createdAt: new Date(0),
        decidedAt: null,
      });
      requests.push(request);
      return request;
    });
  const repos = Layer.mergeAll(
    Layer.mock(SessionsRepo)({
      byId: () => Effect.succeed(session),
    }),
    Layer.mock(ProjectSettingsRepo)({
      featureMap: () => Effect.sync(() => stored),
      saveFeatureMap: (_id, next) =>
        Effect.sync(() => {
          if (next.revision !== stored.revision) return null;
          stored = { revision: stored.revision + 1, map: next.map };
          return stored.revision;
        }),
    }),
    Layer.mock(ConversationRequestsRepo)({
      listRequests: () => Effect.sync(() => [...requests]),
      byRequestId: (id) => Effect.sync(() => requests.find((each) => each.id === id) ?? null),
    }),
  );
  return {
    requests,
    map: () => stored.map,
    answer: (at: number, ...values: string[]) =>
      set(at, { status: "resolved", answers: { answer: values } }),
    withdraw: (at: number) => set(at, { status: "cancelled" }),
    endConversation: () => {
      conversation = false;
    },
    repos,
    layer: FeatureInterviews.layer.pipe(
      Layer.provideMerge(repos),
      Layer.provide(Layer.mock(ProtocolTurns)({ askPerson })),
    ),
  };
};

const textOf = (result: McpSchema.CallToolResult) => {
  const [first] = result.content;
  return first?.type === "text" ? first.text : "";
};

/** Run a call that waits, let `then` answer it once it was asked, and give its result. */
const answeredBy = (
  call: Effect.Effect<McpSchema.CallToolResult>,
  asked: () => boolean,
  then: () => void,
) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(call);
    while (!asked()) yield* Effect.yieldNow;
    then();
    yield* TestClock.adjust(Duration.seconds(1));
    return yield* Fiber.join(fiber);
  });

describe("feature_map_ask", () => {
  it.effect(
    "holds until a person answers, then the answer is the agent's and the charter's",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        const interviews = yield* FeatureInterviews;
        const result = yield* answeredBy(
          interviews.ask(caller, question("Feature size")),
          () => world.requests.length === 1,
          () => {
            expect(world.map().charter).toBeUndefined();
            world.answer(0, "That way", "but keep settings together");
          },
        );
        expect(textOf(result)).toContain("That way");
        expect(textOf(result)).toContain("but keep settings together");
        expect(world.map()).toMatchObject({
          discovery: { phase: "questions" },
          charter: { featureSize: "That way\nbut keep settings together" },
        });
        expect(world.requests[0]?.detail).toMatchObject({ number: 1, limit: 6 });
      }).pipe(Effect.provide(world.layer));
    },
  );

  it.effect("tells the bridge nobody answered, and asked again finds the same question", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      const interviews = yield* FeatureInterviews;
      const fiber = yield* Effect.forkChild(interviews.ask(caller, question("Scope")));
      while (world.requests.length === 0) yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.sum(MEND_MCP_WAIT_HOLD, Duration.seconds(1)));
      const waiting = yield* Fiber.join(fiber);
      expect(waiting).toMatchObject({ _meta: { [MEND_MCP_STILL_WAITING]: true } });
      // The answer lands while no call waits for it.
      world.answer(0, SKIP_QUESTION);
      const result = yield* interviews.ask(caller, question("scope"));
      expect(textOf(result)).toContain('go with your recommendation, "This way"');
      expect(world.requests).toHaveLength(1);
      expect(world.map().charter?.answers).toMatchObject([
        { topic: "Scope", answer: "This way", recommended: true },
      ]);
    }).pipe(Effect.provide(world.layer));
  });

  it.effect("asks six topics and refuses a seventh", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      const interviews = yield* FeatureInterviews;
      for (let at = 0; at < 6; at++)
        yield* answeredBy(
          interviews.ask(caller, question(`Topic ${at}`)),
          () => world.requests.length === at + 1,
          () => world.answer(at, "This way"),
        );
      const seventh = yield* interviews.ask(caller, question("Topic 6"));
      expect(seventh.isError).toBe(true);
      expect(world.requests).toHaveLength(6);
      // One already asked still has its answer.
      expect((yield* interviews.ask(caller, question("Topic 0"))).isError).toBeUndefined();
    }).pipe(Effect.provide(world.layer));
  });

  it.effect("stops the agent when the question was withdrawn, and never writes the charter", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      const interviews = yield* FeatureInterviews;
      const result = yield* answeredBy(
        interviews.ask(caller, question("Scope")),
        () => world.requests.length === 1,
        () => world.withdraw(0),
      );
      expect(result.isError).toBe(true);
      expect(world.map().charter).toBeUndefined();
    }).pipe(Effect.provide(world.layer));
  });

  it.effect("asks nobody for a session that generates no map, or runs in a terminal", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      const interviews = yield* FeatureInterviews;
      const other = {
        ...caller,
        sessionId: SessionId.make("00000000-0000-4000-8000-0000000000ff"),
      };
      expect((yield* interviews.ask(other, question("Scope"))).isError).toBe(true);
      world.endConversation();
      expect((yield* interviews.ask(caller, question("Scope"))).isError).toBe(true);
      expect(world.requests).toHaveLength(0);
    }).pipe(Effect.provide(world.layer));
  });
});

describe("feature_map_propose_outline", () => {
  const outline = {
    areas: [
      { name: "Checkout", features: [{ name: "Cart totals" }] },
      { name: "Refunds", features: [{ name: "Partial refunds" }] },
    ],
  };

  it.effect("starts mapping with the outline as the person left it", () => {
    const world = makeWorld({ phase: "questions" });
    return Effect.gen(function* () {
      const interviews = yield* FeatureInterviews;
      const settings = yield* ProjectSettingsRepo;
      const fiber = yield* Effect.forkChild(interviews.proposeOutline(caller, outline));
      while (world.requests.length === 0) yield* Effect.yieldNow;
      const map = world.map();
      const { discovery } = map;
      expect(discovery?.phase).toBe("outline");
      const [checkout] = discovery?.outline?.areas ?? [];
      if (!discovery || !checkout) throw new Error("no outline");
      yield* settings.saveFeatureMap(ProjectId.make("p"), {
        revision: (yield* settings.featureMap(ProjectId.make("p"))).revision,
        map: {
          ...map,
          discovery: { ...discovery, outline: { areas: [{ ...checkout, name: "Buying" }] } },
        },
      });
      world.answer(0, START_MAPPING);
      yield* TestClock.adjust(Duration.seconds(1));
      const result = yield* Fiber.join(fiber);
      expect(textOf(result)).toContain('"area":"Buying"');
      expect(textOf(result)).not.toContain("Refunds");
      expect(world.map()).toMatchObject({
        discovery: { phase: "mapping" },
        charter: { slicing: { areas: ["Buying"] } },
      });
      // The same call again, its answer lost on the way, gets the accepted outline.
      expect(textOf(yield* interviews.proposeOutline(caller, outline))).toContain("Buying");
    }).pipe(Effect.provide(world.layer));
  });

  it.effect("maps nothing on words, and hands them over even when the call had ended", () => {
    const world = makeWorld({ phase: "questions" });
    return Effect.gen(function* () {
      const interviews = yield* FeatureInterviews;
      const fiber = yield* Effect.forkChild(interviews.proposeOutline(caller, outline));
      while (world.requests.length === 0) yield* Effect.yieldNow;
      yield* Fiber.interrupt(fiber);
      world.answer(0, "Merge Refunds into Checkout");
      const again = yield* interviews.proposeOutline(caller, outline);
      expect(textOf(again)).toContain("Merge Refunds into Checkout");
      expect(world.map().discovery?.phase).toBe("outline");
      const revised = { areas: outline.areas.slice(0, 1) };
      yield* answeredBy(
        interviews.proposeOutline(caller, revised),
        () => world.requests.length === 2,
        () => world.answer(1, START_MAPPING),
      );
      expect(world.map().charter?.slicing?.areas).toEqual(["Checkout"]);
    }).pipe(Effect.provide(world.layer));
  });
});

describe("settleInterviewRequest", () => {
  it.effect("writes nothing for another kind of request", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      const before = world.map();
      yield* settleInterviewRequest({
        sessionId: SESSION,
        detail: { toolName: "AskUserQuestion" },
        answers: { answer: ["This way"] },
        status: "resolved",
      });
      expect(world.map()).toBe(before);
    }).pipe(Effect.provide(world.repos));
  });
});
