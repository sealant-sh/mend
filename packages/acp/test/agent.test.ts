import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { assert, describe, expect, it } from "@effect/vitest";
import { SessionId } from "@mend/domain";
import { Effect, Fiber, Layer, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";

import { AcpAgent } from "../src/agent.ts";
import { Bridges } from "../src/bridges.ts";
import { FolderHandoff, FolderRefused } from "../src/folder.ts";
import { MendApi } from "../src/mend-api.ts";
import { AUTH_REQUIRED_MESSAGE } from "../src/protocol.ts";
import { Registry } from "../src/registry.ts";
import { AcpLogin, AcpSettings, type AcpSettingsShape } from "../src/settings.ts";
import { AcpWire } from "../src/wire.ts";
import { layerTestClient, TestClient, updatesIn, type Written } from "./support/client.ts";
import { layerMendMemory, MendMemory } from "./support/mend-memory.ts";

const FOLDER = "/home/a/app";

/** The folder, as a checkout of the one adopted project; `/elsewhere` is no checkout. */
const FolderFake: Layer.Layer<FolderHandoff, never, MendApi> = Layer.effect(
  FolderHandoff,
  Effect.gen(function* () {
    const mend = yield* MendApi;
    return FolderHandoff.of({
      projectOf: (cwd) =>
        cwd === "/elsewhere"
          ? Effect.fail(new FolderRefused({ message: "/elsewhere is not inside a git checkout" }))
          : Effect.flatMap(mend.projects, ([project]) =>
              project === undefined
                ? Effect.die("the memory Mend has one project")
                : Effect.succeed({
                    checkout: {
                      top: cwd,
                      gitDir: `${cwd}/.git`,
                      commonDir: `${cwd}/.git`,
                      originUrl: null,
                    },
                    project,
                  }),
            ),
      handOff: (folder, harness) =>
        mend
          .handOff(folder.project.id, harness, new Uint8Array())
          .pipe(Effect.map((received) => ({ ...received, leftOut: [] }))),
    });
  }),
);

const LoginFake: Layer.Layer<AcpLogin> = Layer.succeed(
  AcpLogin,
  AcpLogin.of({ read: Effect.succeed({ url: "http://mend.test", token: null }) }),
);

/** One state folder per test assembly, removed with it. */
const settingsLayer = (threadId: string | null): Layer.Layer<AcpSettings> =>
  Layer.effect(
    AcpSettings,
    Effect.acquireRelease(
      Effect.sync(() => fs.mkdtempSync(path.join(os.tmpdir(), "mend-acp-test-"))),
      (directory) => Effect.sync(() => fs.rmSync(directory, { recursive: true, force: true })),
    ).pipe(
      Effect.map(
        (stateDirectory): AcpSettingsShape => ({
          harness: "codex",
          project: null,
          client: "test",
          mirror: true,
          threadId,
          stateDirectory,
          version: "0.0.0-test",
        }),
      ),
    ),
  );

const assembly = (settings: Layer.Layer<AcpSettings>) =>
  AcpAgent.layerNoDeps.pipe(
    Layer.provideMerge(Bridges.layerNoDeps),
    Layer.provideMerge(Layer.mergeAll(AcpWire.layer, FolderFake, Registry.layer)),
    Layer.provideMerge(layerMendMemory),
    Layer.provideMerge(layerTestClient),
    Layer.provideMerge(Layer.mergeAll(settings, LoginFake, NodeFileSystem.layer, NodePath.layer)),
  );

/** A tool with no thread id: every `session/new` is a new session. */
const Plain = assembly(settingsLayer(null));
/** A bb thread: its `session/new` after a restart joins the session it already has. */
const Threaded = assembly(settingsLayer("bb-thread-1"));

const Answer = Schema.Struct({
  result: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  error: Schema.optionalKey(Schema.Struct({ code: Schema.Number, message: Schema.String })),
});
const answerOf = Schema.decodeUnknownSync(Answer);

const resultOf = (message: Written): Readonly<Record<string, unknown>> => {
  const { result } = answerOf(message);
  assert.isDefined(result);
  return result;
};

const errorOf = (message: Written): { readonly code: number; readonly message: string } => {
  const { error } = answerOf(message);
  assert.isDefined(error);
  return error;
};

const Blocks = Schema.Array(
  Schema.Struct({
    content: Schema.optionalKey(Schema.Struct({ text: Schema.optionalKey(Schema.String) })),
  }),
);
const Chunk = Schema.Struct({ text: Schema.optionalKey(Schema.String) });

/** The text of a tool call's content blocks. */
const text = (blocks: unknown): string =>
  Schema.decodeUnknownSync(Blocks)(blocks)
    .map((block) => block.content?.text ?? "")
    .join("");

/** The text of a message chunk's content. */
const chunkText = (content: unknown): string | undefined =>
  Schema.decodeUnknownOption(Chunk)(content).pipe((option) =>
    option._tag === "Some" ? option.value.text : undefined,
  );

/** Start the agent, initialize, and open a session in `FOLDER`. */
const opened = Effect.gen(function* () {
  const client = yield* TestClient;
  const agent = yield* AcpAgent;
  yield* agent.run.pipe(Effect.forkScoped);
  yield* client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  const created = yield* client.request("session/new", { cwd: FOLDER, mcpServers: [] });
  return String(resultOf(created.answer)["sessionId"]);
});

describe("mend acp", () => {
  it.effect("hands the folder off on the first prompt, streams the turn, and ends it", () =>
    Effect.gen(function* () {
      const client = yield* TestClient;
      const mend = yield* MendMemory;
      const sessionId = yield* opened;
      const prompting = yield* client
        .request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Fix the test" }] })
        .pipe(Effect.forkScoped);

      const turn = yield* mend.nextTurn;
      yield* mend.setTurn(turn.id, "running");
      const at = { turnId: turn.id };
      yield* mend.putItem(turn.sessionId, {
        ...at,
        id: "cmd",
        kind: "command-execution",
        status: "in-progress",
        data: { type: "commandExecution", command: "pnpm test", cwd: "/workspace/repo" },
      });
      yield* mend.putItem(turn.sessionId, {
        ...at,
        id: "cmd",
        kind: "command-execution",
        status: "completed",
        text: "1 passed",
        data: {
          type: "commandExecution",
          command: "pnpm test",
          cwd: "/workspace/repo",
          exitCode: 0,
        },
      });
      yield* mend.putItem(turn.sessionId, {
        ...at,
        id: "edit",
        kind: "file-change",
        status: "completed",
        data: {
          type: "fileChange",
          changes: [
            {
              path: "/workspace/repo/src/a.ts",
              kind: { type: "update" },
              diff: "@@ -1 +1 @@\n-a\n+b\n",
            },
          ],
        },
      });
      yield* mend.putItem(turn.sessionId, {
        ...at,
        id: "msg",
        kind: "assistant-message",
        status: "in-progress",
        text: "Fixed",
      });
      yield* mend.delta(turn.sessionId, "msg", 5, " it.");
      yield* mend.putItem(turn.sessionId, {
        ...at,
        id: "msg",
        kind: "assistant-message",
        status: "completed",
        text: "Fixed it.",
      });
      yield* mend.setTurn(turn.id, "completed");

      const { answer, before } = yield* Fiber.join(prompting);
      expect(resultOf(answer)).toEqual({ stopReason: "end_turn" });
      const updates = updatesIn(before);

      // One tool call says the session is starting, and is closed once the agent works.
      expect(updates[0]).toMatchObject({
        sessionUpdate: "tool_call",
        toolCallId: `mend-start:${sessionId}`,
        title: "Starting the Mend session",
        status: "in_progress",
      });
      expect(updates).toContainEqual(
        expect.objectContaining({ toolCallId: `mend-start:${sessionId}`, status: "completed" }),
      );

      const command = updates.find(
        (update) => update["toolCallId"] === "cmd" && update["sessionUpdate"] === "tool_call",
      );
      expect(command).toMatchObject({
        kind: "execute",
        title: "pnpm test",
        rawInput: { command: "pnpm test", cwd: FOLDER },
      });
      const commandOutput = updates.filter((update) => update["toolCallId"] === "cmd").at(-1);
      expect(commandOutput).toMatchObject({ status: "completed" });
      expect(text(commandOutput?.["content"])).toBe("1 passed");

      const edit = updates.find((update) => update["toolCallId"] === "edit");
      expect(edit).toMatchObject({
        sessionUpdate: "tool_call",
        kind: "edit",
        locations: [{ path: `${FOLDER}/src/a.ts` }],
        rawInput: { filePath: `${FOLDER}/src/a.ts`, unifiedDiff: "@@ -1 +1 @@\n-a\n+b\n" },
      });

      const said = updates
        .filter((update) => update["sessionUpdate"] === "agent_message_chunk")
        .map((update) => chunkText(update["content"]) ?? "")
        .join("");
      expect(said).toBe("Fixed it.");

      const calls = yield* mend.calls;
      expect(calls.filter((call) => call._tag === "handOff")).toHaveLength(1);
      expect(calls.find((call) => call._tag === "sendTurn")).toMatchObject({
        input: "Fix the test",
        queue: true,
        interactionMode: "default",
        permissionMode: "bypass",
      });
    }).pipe(Effect.provide(Plain)),
  );

  it.effect(
    "tells the rest of mend acp when a session attaches, and when its turns start and end",
    () =>
      Effect.gen(function* () {
        const client = yield* TestClient;
        const mend = yield* MendMemory;
        const bridges = yield* Bridges;
        const sessionId = yield* opened;
        const signals = yield* bridges.signals.pipe(
          Stream.filter((signal) => signal._tag !== "Resynced"),
          Stream.takeUntil((signal) => signal._tag === "TurnEnded"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;
        const prompting = yield* client
          .request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Go" }] })
          .pipe(Effect.forkScoped);
        const turn = yield* mend.nextTurn;
        yield* mend.setTurn(turn.id, "running");
        yield* mend.setTurn(turn.id, "completed");
        yield* Fiber.join(prompting);
        expect(
          (yield* Fiber.join(signals)).map((signal) => [
            signal._tag,
            "how" in signal ? signal.how : null,
          ]),
        ).toEqual([
          ["Attached", "started"],
          ["TurnStarted", null],
          ["TurnEnded", null],
        ]);
      }).pipe(Effect.provide(Plain)),
  );

  it.effect("sends a later prompt as a turn of its own, with plan mode when it is chosen", () =>
    Effect.gen(function* () {
      const client = yield* TestClient;
      const mend = yield* MendMemory;
      const sessionId = yield* opened;
      const options = yield* client.request("session/set_config_option", {
        sessionId,
        configId: "mode",
        value: "plan",
      });
      expect(resultOf(options.answer)["configOptions"]).toContainEqual(
        expect.objectContaining({ id: "mode", currentValue: "plan" }),
      );
      // The first prompt honours plan mode too: its turn carries the selection.
      const first = yield* client
        .request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Plan it" }] })
        .pipe(Effect.forkScoped);
      const firstTurn = yield* mend.nextTurn;
      yield* mend.setTurn(firstTurn.id, "completed");
      yield* Fiber.join(first);
      const second = yield* client
        .request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Now do it" }] })
        .pipe(Effect.forkScoped);
      const secondTurn = yield* mend.nextTurn;
      yield* mend.setTurn(secondTurn.id, "completed");
      yield* Fiber.join(second);

      const sent = (yield* mend.calls).filter((call) => call._tag === "sendTurn");
      expect(sent.map((call) => [call.input, call.interactionMode, call.queue])).toEqual([
        ["Plan it", "plan", true],
        ["Now do it", "plan", true],
      ]);
      // Each prompt is keyed on its own: a retry of one cannot send the other.
      expect(new Set(sent.map((call) => call.clientMessageId)).size).toBe(2);
      expect((yield* mend.calls).filter((call) => call._tag === "handOff")).toHaveLength(1);
    }).pipe(Effect.provide(Plain)),
  );

  it.effect("answers a failed turn with Mend's words", () =>
    Effect.gen(function* () {
      const client = yield* TestClient;
      const mend = yield* MendMemory;
      const sessionId = yield* opened;
      const prompting = yield* client
        .request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Go" }] })
        .pipe(Effect.forkScoped);
      const turn = yield* mend.nextTurn;
      yield* mend.setTurn(turn.id, "failed", "Codex is not signed in");
      const { answer } = yield* Fiber.join(prompting);
      expect(errorOf(answer).message).toBe("Codex is not signed in");
    }).pipe(Effect.provide(Plain)),
  );

  it.effect("cancels within 3 seconds even when Mend is slow to take the interrupt", () =>
    Effect.gen(function* () {
      const client = yield* TestClient;
      const mend = yield* MendMemory;
      const sessionId = yield* opened;
      const prompting = yield* client
        .request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Go" }] })
        .pipe(Effect.forkScoped);
      const turn = yield* mend.nextTurn;
      yield* mend.setTurn(turn.id, "running");
      yield* mend.setInterruptDelay(10_000);
      yield* client.send({ method: "session/cancel", params: { sessionId } });
      yield* TestClock.adjust("2 seconds");
      expect(prompting.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");
      const { answer } = yield* Fiber.join(prompting);
      expect(resultOf(answer)).toEqual({ stopReason: "cancelled" });
      expect((yield* mend.calls).filter((call) => call._tag === "interrupt")).toEqual([
        { _tag: "interrupt", turnId: turn.id },
      ]);
    }).pipe(Effect.provide(Plain)),
  );

  it.effect("asks the tool for an approval and sends its answer to Mend", () =>
    Effect.gen(function* () {
      const client = yield* TestClient;
      const mend = yield* MendMemory;
      const sessionId = yield* opened;
      const promptId = yield* client.start("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "Go" }],
      });
      const turn = yield* mend.nextTurn;
      yield* mend.putItem(turn.sessionId, {
        turnId: turn.id,
        id: "cmd",
        kind: "command-execution",
        status: "in-progress",
        data: { command: "pnpm test" },
      });
      yield* mend.ask(turn.sessionId, {
        id: "req-1",
        turnId: turn.id,
        kind: "command-approval",
        providerItemId: "cmd",
        title: "Run pnpm test?",
      });
      const { message: asked } = yield* client.until(
        (message) => message["method"] === "session/request_permission",
      );
      expect(asked["params"]).toMatchObject({
        sessionId,
        toolCall: { toolCallId: "cmd", kind: "execute", status: "pending" },
        options: [
          { optionId: "accept", kind: "allow_once" },
          { optionId: "accept-for-session", kind: "allow_always" },
          { optionId: "decline", kind: "reject_once" },
        ],
      });
      yield* client.send({
        id: asked["id"],
        result: { outcome: { outcome: "selected", optionId: "accept-for-session" } },
      });
      yield* mend.setTurn(turn.id, "completed");
      yield* client.until((message) => message["id"] === promptId);
      expect((yield* mend.calls).filter((call) => call._tag === "respond")).toEqual([
        { _tag: "respond", requestId: "req-1", answer: { decision: "accept-for-session" } },
      ]);
    }).pipe(Effect.provide(Plain)),
  );

  it.effect("drops the tool's late answer to a request someone answered in Mend first", () =>
    Effect.gen(function* () {
      const client = yield* TestClient;
      const mend = yield* MendMemory;
      const sessionId = yield* opened;
      const promptId = yield* client.start("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "Go" }],
      });
      const turn = yield* mend.nextTurn;
      yield* mend.ask(turn.sessionId, {
        id: "req-2",
        turnId: turn.id,
        kind: "file-change-approval",
      });
      const { message: asked } = yield* client.until(
        (message) => message["method"] === "session/request_permission",
      );
      yield* mend.answerElsewhere(turn.sessionId, "req-2");
      const { message: closing } = yield* client.until(
        (message) => updatesIn([message])[0]?.["toolCallId"] === "request:req-2",
      );
      expect(updatesIn([closing])[0]).toMatchObject({
        sessionUpdate: "tool_call_update",
        status: "completed",
      });
      yield* client.send({
        id: asked["id"],
        result: { outcome: { outcome: "selected", optionId: "decline" } },
      });
      yield* mend.setTurn(turn.id, "completed");
      yield* client.until((message) => message["id"] === promptId);
      expect((yield* mend.calls).filter((call) => call._tag === "respond")).toEqual([]);
    }).pipe(Effect.provide(Plain)),
  );

  it.effect("shows a single-choice question as a permission, its choices as the options", () =>
    Effect.gen(function* () {
      const client = yield* TestClient;
      const mend = yield* MendMemory;
      const sessionId = yield* opened;
      const promptId = yield* client.start("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "Go" }],
      });
      const turn = yield* mend.nextTurn;
      yield* mend.ask(turn.sessionId, {
        id: "req-3",
        turnId: turn.id,
        kind: "user-input",
        questions: [
          {
            id: "q1",
            header: null,
            question: "Which database?",
            multiSelect: false,
            options: [
              { label: "Postgres", description: null },
              { label: "SQLite", description: null },
            ],
          },
        ],
      });
      const { message: asked } = yield* client.until(
        (message) => message["method"] === "session/request_permission",
      );
      expect(asked["params"]).toMatchObject({
        toolCall: { title: "Which database?" },
        options: [
          { optionId: "answer:0", name: "Postgres" },
          { optionId: "answer:1", name: "SQLite" },
        ],
      });
      yield* client.send({
        id: asked["id"],
        result: { outcome: { outcome: "selected", optionId: "answer:1" } },
      });
      yield* mend.setTurn(turn.id, "completed");
      yield* client.until((message) => message["id"] === promptId);
      expect((yield* mend.calls).filter((call) => call._tag === "respond")).toEqual([
        { _tag: "respond", requestId: "req-3", answer: { answers: { q1: ["SQLite"] } } },
      ]);
    }).pipe(Effect.provide(Plain)),
  );

  it.effect("replays a session in conversation order before answering session/load", () =>
    Effect.gen(function* () {
      const client = yield* TestClient;
      const mend = yield* MendMemory;
      const agent = yield* AcpAgent;
      yield* agent.run.pipe(Effect.forkScoped);
      yield* client.request("initialize", { protocolVersion: 1 });
      const sessionId = "phone-session";
      yield* mend.addSession({
        id: SessionId.make(sessionId),
        worktreeId: "worktree-9",
        baseSha: "0".repeat(40),
        harness: "claude",
        mode: "conversation",
        label: "From the phone",
        updatedAt: new Date("2026-12-07T09:00:00.000Z"),
      });
      yield* mend.addTurn(sessionId, { id: "t1", input: "First ask", status: "completed" });
      yield* mend.addTurn(sessionId, { id: "t2", input: "Second ask", status: "completed" });
      // Stored out of order: the change feed is not conversation order.
      yield* mend.putItem(sessionId, {
        id: "b",
        turnId: "t2",
        kind: "assistant-message",
        status: "completed",
        text: "Second answer",
        at: new Date("2026-12-07T10:02:30.000Z"),
        stream: false,
      });
      yield* mend.putItem(sessionId, {
        id: "a",
        turnId: "t1",
        kind: "file-change",
        status: "completed",
        data: {
          name: "Edit",
          input: { file_path: "/workspace/repo/a.ts", old_string: "x", new_string: "y" },
        },
        at: new Date("2026-12-07T10:00:30.000Z"),
        stream: false,
      });
      const { answer, before } = yield* client.request("session/load", {
        sessionId,
        cwd: FOLDER,
        mcpServers: [],
      });
      expect(resultOf(answer)["configOptions"]).toBeDefined();
      expect(
        updatesIn(before).map((update) => [
          update["sessionUpdate"],
          update["toolCallId"] ?? chunkText(update["content"]),
        ]),
      ).toEqual([
        ["user_message_chunk", "First ask"],
        ["tool_call", "a"],
        ["user_message_chunk", "Second ask"],
        ["agent_message_chunk", "Second answer"],
      ]);
      expect(updatesIn(before)[1]).toMatchObject({
        content: [{ type: "diff", path: `${FOLDER}/a.ts`, oldText: "x", newText: "y" }],
        rawInput: { filePath: `${FOLDER}/a.ts`, oldString: "x", newString: "y" },
      });
    }).pipe(Effect.provide(Plain)),
  );

  it.effect("resumes without replaying, then streams a turn sent from elsewhere", () =>
    Effect.gen(function* () {
      const client = yield* TestClient;
      const mend = yield* MendMemory;
      const agent = yield* AcpAgent;
      yield* agent.run.pipe(Effect.forkScoped);
      yield* client.request("initialize", { protocolVersion: 1 });
      const sessionId = "resumed";
      yield* mend.addSession({
        id: SessionId.make(sessionId),
        worktreeId: null,
        baseSha: "0".repeat(40),
        harness: "codex",
        mode: "conversation",
        label: null,
        updatedAt: new Date(),
      });
      yield* mend.addTurn(sessionId, { id: "old", input: "Old ask", status: "completed" });
      yield* mend.putItem(sessionId, {
        id: "old-msg",
        turnId: "old",
        kind: "assistant-message",
        status: "completed",
        text: "Old answer",
        stream: false,
      });
      const { before } = yield* client.request("session/resume", {
        sessionId,
        cwd: FOLDER,
        mcpServers: [],
      });
      expect(updatesIn(before)).toEqual([]);
      // Someone sends a turn from the phone: the tool sees it as it happens.
      yield* mend.addTurn(sessionId, { id: "new", input: "From the phone", status: "running" });
      yield* mend.setTurn("new", "running");
      let heard: Written | undefined;
      while (heard === undefined) {
        const [update] = updatesIn([yield* client.next]);
        if (update?.["sessionUpdate"] === "user_message_chunk") heard = update;
      }
      expect(heard["content"]).toEqual({ type: "text", text: "From the phone" });
    }).pipe(Effect.provide(Plain)),
  );

  it.effect("joins the Mend session a thread already has, never handing the folder off twice", () =>
    Effect.gen(function* () {
      const client = yield* TestClient;
      const mend = yield* MendMemory;
      const first = yield* opened;
      const prompting = yield* client
        .request("session/prompt", { sessionId: first, prompt: [{ type: "text", text: "Go" }] })
        .pipe(Effect.forkScoped);
      const turn = yield* mend.nextTurn;
      yield* mend.setTurn(turn.id, "completed");
      yield* Fiber.join(prompting);
      // bb starts a new ACP session when a resume fails; the thread is the same.
      const again = yield* client.request("session/new", { cwd: FOLDER, mcpServers: [] });
      expect(resultOf(again.answer)["sessionId"]).toBe(first);
      const next = yield* client
        .request("session/prompt", { sessionId: first, prompt: [{ type: "text", text: "Again" }] })
        .pipe(Effect.forkScoped);
      const second = yield* mend.nextTurn;
      expect(second.sessionId).toBe(turn.sessionId);
      yield* mend.setTurn(second.id, "completed");
      yield* Fiber.join(next);
      expect((yield* mend.calls).filter((call) => call._tag === "handOff")).toHaveLength(1);
    }).pipe(Effect.provide(Threaded)),
  );

  it.effect("lists the conversation sessions of a folder's project, and this machine's", () =>
    Effect.gen(function* () {
      const client = yield* TestClient;
      const mend = yield* MendMemory;
      const sessionId = yield* opened;
      yield* mend.addSession({
        id: SessionId.make("convo"),
        worktreeId: null,
        baseSha: "0".repeat(40),
        harness: "codex",
        mode: "conversation",
        label: "Phone work",
        updatedAt: new Date("2026-12-07T08:00:00.000Z"),
      });
      yield* mend.addSession({
        id: SessionId.make("term"),
        worktreeId: null,
        baseSha: "0".repeat(40),
        harness: "codex",
        mode: "terminal",
        label: null,
        updatedAt: new Date(),
      });
      const byFolder = yield* client.request("session/list", { cwd: FOLDER });
      expect(resultOf(byFolder.answer)["sessions"]).toEqual([
        {
          sessionId: "convo",
          cwd: FOLDER,
          title: "Phone work",
          updatedAt: "2026-12-07T08:00:00.000Z",
        },
      ]);
      const prompting = yield* client
        .request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Go" }] })
        .pipe(Effect.forkScoped);
      yield* mend.setTurn((yield* mend.nextTurn).id, "completed");
      yield* Fiber.join(prompting);
      const mine = yield* client.request("session/list", {});
      expect(resultOf(mine.answer)["sessions"]).toEqual([
        expect.objectContaining({ sessionId, cwd: FOLDER }),
      ]);
    }).pipe(Effect.provide(Plain)),
  );

  it.effect("fails a first prompt from a folder Mend cannot take, with the words that fix it", () =>
    Effect.gen(function* () {
      const client = yield* TestClient;
      const agent = yield* AcpAgent;
      yield* agent.run.pipe(Effect.forkScoped);
      yield* client.request("initialize", { protocolVersion: 1 });
      const created = yield* client.request("session/new", { cwd: "/elsewhere", mcpServers: [] });
      const sessionId = resultOf(created.answer)["sessionId"];
      const { answer, before } = yield* client.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "Go" }],
      });
      expect(errorOf(answer).message).toContain("not inside a git checkout");
      expect(updatesIn(before).at(-1)).toMatchObject({ status: "failed" });
    }).pipe(Effect.provide(Plain)),
  );

  it.effect("tells a signed-out tool to run mend login", () =>
    Effect.gen(function* () {
      const client = yield* TestClient;
      const mend = yield* MendMemory;
      const agent = yield* AcpAgent;
      yield* agent.run.pipe(Effect.forkScoped);
      const init = yield* client.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { auth: { terminal: true } },
      });
      expect(resultOf(init.answer)["authMethods"]).toEqual([
        expect.objectContaining({
          id: "mend-login",
          description: "Run `mend login` in a terminal",
        }),
        expect.objectContaining({ id: "mend-login-terminal", type: "terminal", args: ["--login"] }),
      ]);
      yield* mend.signOut;
      const { answer } = yield* client.request("session/new", { cwd: FOLDER, mcpServers: [] });
      expect(errorOf(answer).code).toBe(-32000);
      expect(errorOf(answer).message.startsWith(AUTH_REQUIRED_MESSAGE.slice(0, 23))).toBe(true);
    }).pipe(Effect.provide(Plain)),
  );

  it.effect(
    "answers an unknown method, survives a malformed line, and ends when stdin closes",
    () =>
      Effect.gen(function* () {
        const client = yield* TestClient;
        const agent = yield* AcpAgent;
        const running = yield* agent.run.pipe(Effect.forkScoped);
        const early = yield* client.request("session/new", { cwd: FOLDER });
        expect(errorOf(early.answer).code).toBe(-32600);
        yield* client.request("initialize", { protocolVersion: 1 });
        yield* client.sendRaw("{not json\n");
        expect(errorOf(yield* client.next).code).toBe(-32700);
        const unknown = yield* client.request("session/fork", { sessionId: "x" });
        expect(errorOf(unknown.answer).code).toBe(-32601);
        yield* client.close;
        yield* Fiber.join(running);
      }).pipe(Effect.provide(Plain)),
  );
});
