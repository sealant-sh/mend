import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { assert, describe, expect, it } from "@effect/vitest";
import { SessionId } from "@mend/domain";
import { Deferred, Effect, Fiber, Layer, Option, Schema, Stream } from "effect";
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
                      top: cwd.startsWith(`${FOLDER}/`) ? FOLDER : cwd,
                      gitDir: `${cwd}/.git`,
                      commonDir: `${cwd}/.git`,
                      originUrl: null,
                    },
                    project,
                  }),
            ),
      handOff: (folder, attempt) =>
        mend.handOff(folder.project.id, attempt.harness, new Uint8Array()).pipe(
          Effect.tap(attempt.record),
          Effect.map((received) => ({ ...received, leftOut: [], started: null })),
        ),
      // `/home/a/app/web` is a subfolder of the checkout at `/home/a/app`.
      rootOf: (cwd) => Effect.succeed(cwd.startsWith(`${FOLDER}/`) ? FOLDER : cwd),
    });
  }),
);

const LoginFake: Layer.Layer<AcpLogin> = Layer.succeed(
  AcpLogin,
  AcpLogin.of({ read: Effect.succeed({ url: "http://mend.test", token: null }) }),
);

/** One state folder per test assembly, removed with it. */
const settingsLayer = (
  threadId: string | null,
  bb = false,
  approvals?: AcpSettingsShape["approvals"],
): Layer.Layer<AcpSettings> =>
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
          bb,
          ...(approvals === undefined ? {} : { approvals }),
          stateDirectory,
          version: "0.0.0-test",
        }),
      ),
    ),
  );

const assembly = (settings: Layer.Layer<AcpSettings>) =>
  AcpAgent.layerNoDeps.pipe(
    Layer.provideMerge(Bridges.layerNoDeps),
    Layer.provide(Layer.mergeAll(AcpWire.layer, FolderFake)),
    Layer.provideMerge(Registry.layer),
    Layer.provideMerge(layerMendMemory),
    Layer.provideMerge(layerTestClient),
    Layer.provide(Layer.mergeAll(settings, LoginFake, NodeFileSystem.layer, NodePath.layer)),
  );

/** One `mend acp` process: its own wire and bridges, over the Mend and state folder it is given. */
const connection = AcpAgent.layerNoDeps.pipe(
  Layer.provideMerge(Bridges.layerNoDeps),
  Layer.provide(Layer.mergeAll(AcpWire.layer, FolderFake)),
  Layer.provideMerge(Registry.layer),
  Layer.provideMerge(layerTestClient),
);

/** What two processes of one bb thread share: Mend, the state folder, the login. */
const sharedByThread = Layer.mergeAll(
  layerMendMemory,
  settingsLayer("bb-thread-9", true),
  LoginFake,
  NodeFileSystem.layer,
  NodePath.layer,
);

/** A tool with no thread id: every `session/new` is a new session. */
const Plain = assembly(settingsLayer(null));
/** A bb thread: its `session/new` after a restart joins the session it already has. */
const Threaded = assembly(settingsLayer("bb-thread-1"));
/** bb itself: `BB_THREAD_ID` set, so its own instructions block is known. */
const Bb = assembly(settingsLayer("bb-thread-2", true));
/** bb under Full Access: `--approvals bypass`, so bb's own picker decides Ask before acting. */
const BbFullAccess = assembly(settingsLayer("bb-thread-3", true, "bypass"));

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
        launchPermission: null,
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
        launchPermission: null,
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
        launchPermission: null,
      });
      yield* mend.addSession({
        id: SessionId.make("term"),
        worktreeId: null,
        baseSha: "0".repeat(40),
        harness: "codex",
        mode: "terminal",
        label: null,
        updatedAt: new Date(),
        launchPermission: null,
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
      // bb names the command it runs for terminal sign-in beside this: ours names none.
      expect(errorOf(answer).message).toMatch(/^Authentication required: sign in to Mend/);
      expect(errorOf(answer).message).not.toContain("mend login");
    }).pipe(Effect.provide(Plain)),
  );

  it.effect("names mend login to a tool that cannot sign in through a terminal", () =>
    Effect.gen(function* () {
      const client = yield* TestClient;
      const mend = yield* MendMemory;
      const agent = yield* AcpAgent;
      yield* agent.run.pipe(Effect.forkScoped);
      yield* client.request("initialize", { protocolVersion: 1 });
      yield* mend.signOut;
      const { answer } = yield* client.request("session/new", { cwd: FOLDER, mcpServers: [] });
      expect(errorOf(answer).message.startsWith(AUTH_REQUIRED_MESSAGE)).toBe(true);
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
  it.effect(
    "keeps a reopened session's model and Ask before acting until the person changes them",
    () =>
      Effect.gen(function* () {
        const client = yield* TestClient;
        const mend = yield* MendMemory;
        const agent = yield* AcpAgent;
        yield* agent.run.pipe(Effect.forkScoped);
        yield* client.request("initialize", { protocolVersion: 1 });
        const sessionId = "asks-first";
        yield* mend.addSession({
          id: SessionId.make(sessionId),
          worktreeId: null,
          baseSha: "0".repeat(40),
          harness: "codex",
          mode: "conversation",
          label: null,
          updatedAt: new Date(),
          launchPermission: "ask",
        });
        yield* mend.addTurn(sessionId, {
          id: "t1",
          input: "Careful now",
          status: "completed",
          selection: {
            harness: "codex",
            model: "gpt-6.1-sol",
            effort: "high",
            interactionMode: "default",
            permissionMode: "ask",
          },
        });
        const { answer } = yield* client.request("session/load", {
          sessionId,
          cwd: FOLDER,
          mcpServers: [],
        });
        expect(resultOf(answer)["configOptions"]).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: "approvals", currentValue: "ask" }),
            expect.objectContaining({ id: "model", currentValue: "gpt-6.1-sol" }),
            expect.objectContaining({ id: "thought_level", currentValue: "high" }),
          ]),
        );
        const prompting = yield* client
          .request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Go on" }] })
          .pipe(Effect.forkScoped);
        const turn = yield* mend.nextTurn;
        yield* mend.setTurn(turn.id, "completed");
        yield* Fiber.join(prompting);
        expect((yield* mend.calls).find((call) => call._tag === "sendTurn")).toMatchObject({
          input: "Go on",
          permissionMode: "ask",
        });
      }).pipe(Effect.provide(Plain)),
  );

  it.effect(
    "with --approvals, a reopened session runs every turn as the tool says and offers no second control",
    () =>
      Effect.gen(function* () {
        const client = yield* TestClient;
        const mend = yield* MendMemory;
        const agent = yield* AcpAgent;
        yield* agent.run.pipe(Effect.forkScoped);
        yield* client.request("initialize", { protocolVersion: 1 });
        const sessionId = "asked-before";
        yield* mend.addSession({
          id: SessionId.make(sessionId),
          worktreeId: null,
          baseSha: "0".repeat(40),
          harness: "codex",
          mode: "conversation",
          label: null,
          updatedAt: new Date(),
          launchPermission: "ask",
        });
        yield* mend.addTurn(sessionId, {
          id: "t1",
          input: "Careful now",
          status: "completed",
          selection: {
            harness: "codex",
            model: "gpt-6.1-sol",
            effort: "high",
            interactionMode: "default",
            permissionMode: "ask",
          },
        });
        const { answer } = yield* client.request("session/load", {
          sessionId,
          cwd: FOLDER,
          mcpServers: [],
        });
        const options = resultOf(answer)["configOptions"];
        expect(options).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: "model", currentValue: "gpt-6.1-sol" }),
          ]),
        );
        expect(options).not.toEqual(
          expect.arrayContaining([expect.objectContaining({ id: "approvals" })]),
        );
        const refused = yield* client.request("session/set_config_option", {
          sessionId,
          configId: "approvals",
          value: "ask",
        });
        expect(errorOf(refused.answer).code).toBe(-32602);
        const prompting = yield* client
          .request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Go on" }] })
          .pipe(Effect.forkScoped);
        const turn = yield* mend.nextTurn;
        yield* mend.setTurn(turn.id, "completed");
        yield* Fiber.join(prompting);
        expect((yield* mend.calls).find((call) => call._tag === "sendTurn")).toMatchObject({
          input: "Go on",
          permissionMode: "bypass",
        });
      }).pipe(Effect.provide(BbFullAccess)),
  );

  it.effect(
    "stops a start cancelled during the handoff before the agent, and runs the next prompt after it",
    () =>
      Effect.gen(function* () {
        const client = yield* TestClient;
        const mend = yield* MendMemory;
        const sessionId = yield* opened;
        const gate = yield* Deferred.make<void>();
        yield* mend.holdHandoffs(gate);
        const firstId = yield* client.start("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: "First" }],
        });
        yield* client.until((message) =>
          JSON.stringify(message).includes("Copying this folder's branch"),
        );
        yield* client.send({ method: "session/cancel", params: { sessionId } });
        const { message: first } = yield* client.until((message) => message["id"] === firstId);
        expect(resultOf(first)).toEqual({ stopReason: "cancelled" });
        // Sent while the cancelled start still hands off: it waits, and never hands off again.
        const secondId = yield* client.start("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: "Second" }],
        });
        yield* Effect.yieldNow;
        expect((yield* mend.calls).map((call) => call._tag)).toEqual([]);
        yield* Deferred.succeed(gate, undefined);
        const turn = yield* mend.nextTurn;
        yield* mend.setTurn(turn.id, "completed");
        const { message: second } = yield* client.until((message) => message["id"] === secondId);
        expect(resultOf(second)).toEqual({ stopReason: "end_turn" });
        const calls = yield* mend.calls;
        expect(calls.map((call) => call._tag)).toEqual(["handOff", "launch", "sendTurn"]);
        expect(calls.find((call) => call._tag === "sendTurn")).toMatchObject({ input: "Second" });
      }).pipe(Effect.provide(Plain)),
  );

  it.effect("replays the whole conversation on every load", () =>
    Effect.gen(function* () {
      const client = yield* TestClient;
      const mend = yield* MendMemory;
      const agent = yield* AcpAgent;
      yield* agent.run.pipe(Effect.forkScoped);
      yield* client.request("initialize", { protocolVersion: 1 });
      const sessionId = "loaded-twice";
      yield* mend.addSession({
        id: SessionId.make(sessionId),
        worktreeId: null,
        baseSha: "0".repeat(40),
        harness: "codex",
        mode: "conversation",
        label: null,
        updatedAt: new Date(),
        launchPermission: null,
      });
      yield* mend.addTurn(sessionId, { id: "t1", input: "Ask", status: "completed" });
      yield* mend.putItem(sessionId, {
        id: "m1",
        turnId: "t1",
        kind: "assistant-message",
        status: "completed",
        text: "Answer",
        stream: false,
      });
      const load = { sessionId, cwd: FOLDER, mcpServers: [] };
      const first = yield* client.request("session/load", load);
      const second = yield* client.request("session/load", load);
      const shape = (before: ReadonlyArray<Written>) =>
        updatesIn(before).map((update) => [update["sessionUpdate"], chunkText(update["content"])]);
      expect(shape(first.before)).toEqual([
        ["user_message_chunk", "Ask"],
        ["agent_message_chunk", "Answer"],
      ]);
      expect(shape(second.before)).toEqual(shape(first.before));
    }).pipe(Effect.provide(Plain)),
  );

  it.effect("keeps no session a failed load named", () =>
    Effect.gen(function* () {
      const client = yield* TestClient;
      const agent = yield* AcpAgent;
      yield* agent.run.pipe(Effect.forkScoped);
      yield* client.request("initialize", { protocolVersion: 1 });
      const load = yield* client.request("session/load", {
        sessionId: "no-such-session",
        cwd: FOLDER,
        mcpServers: [],
      });
      expect(errorOf(load.answer).code).toBe(-32002);
      const prompt = yield* client.request("session/prompt", {
        sessionId: "no-such-session",
        prompt: [{ type: "text", text: "Go" }],
      });
      expect(errorOf(prompt.answer).code).toBe(-32002);
    }).pipe(Effect.provide(Plain)),
  );

  it.effect("keeps a question the tool dismissed open in Mend, and says where to answer it", () =>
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
        id: "req-4",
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
      yield* client.send({ id: asked["id"], result: { outcome: { outcome: "cancelled" } } });
      const { message: told } = yield* client.until(
        (message) => updatesIn([message])[0]?.["sessionUpdate"] === "agent_message_chunk",
      );
      expect(chunkText(updatesIn([told])[0]?.["content"])).toContain(
        `The agent is still asking: Which database?. Answer it in Mend: http://mend.test/sessions/${turn.sessionId}`,
      );
      // Answered in Mend later, the tool's call for it closes.
      yield* mend.answerElsewhere(turn.sessionId, "req-4");
      yield* client.until(
        (message) =>
          updatesIn([message])[0]?.["toolCallId"] === "request:req-4" &&
          updatesIn([message])[0]?.["status"] === "completed",
      );
      yield* mend.setTurn(turn.id, "completed");
      yield* client.until((message) => message["id"] === promptId);
      expect((yield* mend.calls).filter((call) => call._tag === "respond")).toEqual([]);
    }).pipe(Effect.provide(Plain)),
  );

  it.effect("puts an edit at its place in the checkout when the tool opened a subfolder", () =>
    Effect.gen(function* () {
      const client = yield* TestClient;
      const mend = yield* MendMemory;
      const agent = yield* AcpAgent;
      yield* agent.run.pipe(Effect.forkScoped);
      yield* client.request("initialize", { protocolVersion: 1 });
      const created = yield* client.request("session/new", {
        cwd: `${FOLDER}/web`,
        mcpServers: [],
      });
      const sessionId = String(resultOf(created.answer)["sessionId"]);
      const prompting = yield* client
        .request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Edit" }] })
        .pipe(Effect.forkScoped);
      const turn = yield* mend.nextTurn;
      yield* mend.putItem(turn.sessionId, {
        turnId: turn.id,
        id: "edit",
        kind: "file-change",
        status: "completed",
        data: {
          type: "fileChange",
          changes: [{ path: "/workspace/repo/src/a.ts", kind: { type: "update" }, diff: "" }],
        },
      });
      yield* mend.setTurn(turn.id, "completed");
      const { before } = yield* Fiber.join(prompting);
      expect(updatesIn(before).find((update) => update["toolCallId"] === "edit")).toMatchObject({
        locations: [{ path: `${FOLDER}/src/a.ts` }],
      });
    }).pipe(Effect.provide(Plain)),
  );

  it.effect("sends a prompt again under the same key when Mend took it but did not answer", () =>
    Effect.gen(function* () {
      const client = yield* TestClient;
      const mend = yield* MendMemory;
      const sessionId = yield* opened;
      yield* mend.loseAnswers(1);
      const prompting = yield* client
        .request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Once" }] })
        .pipe(Effect.forkScoped);
      const turn = yield* mend.nextTurn;
      yield* TestClock.adjust("1 second");
      yield* mend.setTurn(turn.id, "completed");
      const { answer } = yield* Fiber.join(prompting);
      expect(resultOf(answer)).toEqual({ stopReason: "end_turn" });
      const sent = (yield* mend.calls).filter((call) => call._tag === "sendTurn");
      expect(sent).toHaveLength(2);
      expect(new Set(sent.map((call) => call.clientMessageId)).size).toBe(1);
    }).pipe(Effect.provide(Plain)),
  );

  it.effect("leaves bb's own instructions out of the turn it sends", () =>
    Effect.gen(function* () {
      const client = yield* TestClient;
      const mend = yield* MendMemory;
      const sessionId = yield* opened;
      const prompting = yield* client
        .request("session/prompt", {
          sessionId,
          prompt: [
            {
              type: "text",
              text: "<system_instructions>\nYou are working inside bb. Run `bb status`.\n</system_instructions>",
            },
            { type: "text", text: "Fix the test" },
          ],
        })
        .pipe(Effect.forkScoped);
      const turn = yield* mend.nextTurn;
      yield* mend.setTurn(turn.id, "completed");
      yield* Fiber.join(prompting);
      expect(turn.input).toBe("Fix the test");
    }).pipe(Effect.provide(Bb)),
  );

  it.effect(
    "announces in full a call this process never sent, when it changes after a resume",
    () =>
      Effect.gen(function* () {
        const client = yield* TestClient;
        const mend = yield* MendMemory;
        const agent = yield* AcpAgent;
        yield* agent.run.pipe(Effect.forkScoped);
        yield* client.request("initialize", { protocolVersion: 1 });
        const sessionId = "restarted";
        yield* mend.addSession({
          id: SessionId.make(sessionId),
          worktreeId: null,
          baseSha: "0".repeat(40),
          harness: "codex",
          mode: "conversation",
          label: null,
          updatedAt: new Date(),
          launchPermission: null,
        });
        yield* mend.addTurn(sessionId, { id: "t1", input: "Wait", status: "running" });
        const command = {
          id: "sleep",
          turnId: "t1",
          kind: "command-execution" as const,
          data: { command: "sleep 30", cwd: "/workspace/repo" },
        };
        yield* mend.putItem(sessionId, { ...command, status: "in-progress", stream: false });
        const { before } = yield* client.request("session/resume", {
          sessionId,
          cwd: FOLDER,
          mcpServers: [],
        });
        expect(updatesIn(before)).toEqual([]);
        yield* mend.putItem(sessionId, { ...command, status: "completed", text: "slept" });
        const { message } = yield* client.until(
          (written) => updatesIn([written])[0]?.["toolCallId"] === "sleep",
        );
        expect(updatesIn([message])[0]).toMatchObject({
          sessionUpdate: "tool_call",
          kind: "execute",
          title: "sleep 30",
          status: "completed",
        });
      }).pipe(Effect.provide(Plain)),
  );

  it.effect("starts a turn's second message on a paragraph of its own", () =>
    Effect.gen(function* () {
      const client = yield* TestClient;
      const mend = yield* MendMemory;
      const sessionId = yield* opened;
      const prompting = yield* client
        .request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Go" }] })
        .pipe(Effect.forkScoped);
      const turn = yield* mend.nextTurn;
      const at = { turnId: turn.id, kind: "assistant-message" as const };
      yield* mend.putItem(turn.sessionId, { ...at, id: "m1", status: "in-progress", text: "as" });
      yield* mend.delta(turn.sessionId, "m1", 2, " provided.");
      yield* mend.putItem(turn.sessionId, {
        ...at,
        id: "m1",
        status: "completed",
        text: "as provided.",
      });
      yield* mend.putItem(turn.sessionId, {
        ...at,
        id: "m2",
        status: "completed",
        text: "The command",
      });
      yield* mend.setTurn(turn.id, "completed");
      const { before } = yield* Fiber.join(prompting);
      const said = updatesIn(before)
        .filter((update) => update["sessionUpdate"] === "agent_message_chunk")
        .map((update) => chunkText(update["content"]) ?? "")
        .join("");
      expect(said).toBe("as provided.\n\nThe command");
    }).pipe(Effect.provide(Plain)),
  );

  it.effect("drives another tool's session on load without taking over its row", () =>
    Effect.gen(function* () {
      const client = yield* TestClient;
      const mend = yield* MendMemory;
      const registry = yield* Registry;
      const agent = yield* AcpAgent;
      yield* agent.run.pipe(Effect.forkScoped);
      yield* client.request("initialize", { protocolVersion: 1 });
      yield* mend.addSession({
        id: SessionId.make("shared"),
        worktreeId: null,
        baseSha: "0".repeat(40),
        harness: "codex",
        mode: "conversation",
        label: null,
        updatedAt: new Date(),
        launchPermission: null,
      });
      const bbRow = {
        localId: "mend-acp-bb-thread",
        sessionId: "shared",
        worktreeId: null,
        server: "http://mend.test",
        cwd: FOLDER,
        threadId: "bb-thread-7",
        client: "bb",
        harness: "codex",
        createdAt: "2026-12-07T09:00:00.000Z",
        updatedAt: "2026-12-07T09:00:00.000Z",
      };
      yield* registry.put(bbRow);
      // This connection is another tool (client "test", no thread) loading bb's session.
      const loaded = yield* client.request("session/load", {
        sessionId: bbRow.localId,
        cwd: FOLDER,
        mcpServers: [],
      });
      expect(resultOf(loaded.answer)["configOptions"]).toBeDefined();
      const kept = yield* registry.get(bbRow.localId);
      expect(Option.getOrNull(kept)).toMatchObject({ client: "bb", threadId: "bb-thread-7" });
    }).pipe(Effect.provide(Plain)),
  );

  it.effect("sends bb a question as a link to Mend, never as a permission it would answer", () =>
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
        id: "req-bb",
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
      const { message, before } = yield* client.until(
        (written) => updatesIn([written])[0]?.["sessionUpdate"] === "agent_message_chunk",
      );
      expect(chunkText(updatesIn([message])[0]?.["content"])).toContain(
        "The agent is asking: Which database?. Answer it in Mend:",
      );
      yield* mend.setTurn(turn.id, "completed");
      const rest = yield* client.until((written) => written["id"] === promptId);
      expect(
        [...before, ...rest.before].some(
          (written) => written["method"] === "session/request_permission",
        ),
      ).toBe(false);
    }).pipe(Effect.provide(Bb)),
  );

  it.effect("says nothing more about a question when the person stops the turn", () =>
    Effect.gen(function* () {
      const client = yield* TestClient;
      const mend = yield* MendMemory;
      const sessionId = yield* opened;
      const promptId = yield* client.start("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "Go" }],
      });
      const turn = yield* mend.nextTurn;
      yield* mend.setTurn(turn.id, "running");
      yield* mend.ask(turn.sessionId, {
        id: "req-stop",
        turnId: turn.id,
        kind: "user-input",
        questions: [
          {
            id: "q1",
            header: null,
            question: "Which database?",
            multiSelect: false,
            options: [{ label: "Postgres", description: null }],
          },
        ],
      });
      const { message: asked } = yield* client.until(
        (written) => written["method"] === "session/request_permission",
      );
      // As ACP asks of a tool: the stop, then `cancelled` for every prompt still open.
      yield* client.send({ method: "session/cancel", params: { sessionId } });
      yield* client.send({ id: asked["id"], result: { outcome: { outcome: "cancelled" } } });
      const { message: answer, before } = yield* client.until(
        (written) => written["id"] === promptId,
      );
      expect(resultOf(answer)).toEqual({ stopReason: "cancelled" });
      // Whatever the stop left to say is on the wire before a later answer.
      const later = yield* client.request("session/list", {});
      expect(JSON.stringify([...before, ...later.before])).not.toContain("still asking");
      expect((yield* mend.calls).filter((call) => call._tag === "respond")).toEqual([]);
    }).pipe(Effect.provide(Plain)),
  );

  it.effect("joins a start stopped before its launch from bb's next process, and launches it", () =>
    Effect.gen(function* () {
      const mend = yield* MendMemory;
      const gate = yield* Deferred.make<void>();
      yield* mend.holdHandoffs(gate);
      // The first process: the person stops the prompt while the folder is handed off.
      yield* Effect.gen(function* () {
        const client = yield* TestClient;
        const agent = yield* AcpAgent;
        yield* agent.run.pipe(Effect.forkScoped);
        yield* client.request("initialize", { protocolVersion: 1 });
        const created = yield* client.request("session/new", { cwd: FOLDER, mcpServers: [] });
        const sessionId = String(resultOf(created.answer)["sessionId"]);
        const promptId = yield* client.start("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: "First" }],
        });
        yield* client.until((written) =>
          JSON.stringify(written).includes("Copying this folder's branch"),
        );
        yield* client.send({ method: "session/cancel", params: { sessionId } });
        yield* client.until((written) => written["id"] === promptId);
        yield* Deferred.succeed(gate, undefined);
        yield* client.until((written) =>
          JSON.stringify(written).includes("Stopped before the agent started"),
        );
      }).pipe(Effect.provide(connection));
      yield* mend.holdHandoffs(null);
      // bb's next process for the same thread and folder.
      yield* Effect.gen(function* () {
        const client = yield* TestClient;
        const agent = yield* AcpAgent;
        yield* agent.run.pipe(Effect.forkScoped);
        yield* client.request("initialize", { protocolVersion: 1 });
        const created = yield* client.request("session/new", { cwd: FOLDER, mcpServers: [] });
        const sessionId = String(resultOf(created.answer)["sessionId"]);
        const prompting = yield* client
          .request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Second" }] })
          .pipe(Effect.forkScoped);
        const turn = yield* mend.nextTurn;
        yield* mend.setTurn(turn.id, "completed");
        yield* Fiber.join(prompting);
      }).pipe(Effect.provide(connection));
      const calls = yield* mend.calls;
      expect(calls.map((call) => call._tag)).toEqual(["handOff", "launch", "sendTurn"]);
      expect(calls.find((call) => call._tag === "sendTurn")).toMatchObject({ input: "Second" });
    }).pipe(Effect.provide(sharedByThread)),
  );
});

describe("mend acp, a thread whose first prompt was stopped after Mend answered", () => {
  /** The row such a prompt leaves: the session Mend made, and the first prompt still open. */
  const stoppedRow = Effect.flatMap(Effect.service(Registry), (registry) =>
    registry.put({
      localId: "mend-acp-stopped",
      sessionId: "session-stopped",
      worktreeId: "worktree-stopped",
      server: "http://mend.test",
      cwd: FOLDER,
      threadId: "bb-thread-1",
      client: "test",
      harness: "codex",
      createdAt: "2026-12-07T10:00:00.000Z",
      updatedAt: "2026-12-07T10:00:05.000Z",
      pending: {
        projectId: "project-1",
        cutAt: "2026-12-07T10:00:00.000Z",
        snapshot: "0".repeat(40),
        bundle: "mend-acp-stopped.kept.bundle",
      },
    }),
  );

  it.effect("never joins it on session/new: the next prompt decides from the folder", () =>
    Effect.gen(function* () {
      yield* stoppedRow;
      const created = yield* opened;
      expect(created).not.toBe("mend-acp-stopped");
    }).pipe(Effect.provide(Threaded)),
  );

  it.effect("loads it with nothing attached, so its next prompt goes through the handoff", () =>
    Effect.gen(function* () {
      const client = yield* TestClient;
      const mend = yield* MendMemory;
      yield* stoppedRow;
      yield* opened;
      const loaded = yield* client.request("session/load", {
        sessionId: "mend-acp-stopped",
        cwd: FOLDER,
        mcpServers: [],
      });
      expect(answerOf(loaded.answer).error).toBeUndefined();
      const prompting = yield* client
        .request("session/prompt", {
          sessionId: "mend-acp-stopped",
          prompt: [{ type: "text", text: "Go" }],
        })
        .pipe(Effect.forkScoped);
      const turn = yield* mend.nextTurn;
      yield* mend.setTurn(turn.id, "completed");
      yield* Fiber.join(prompting);
      expect((yield* mend.calls).filter((call) => call._tag === "handOff")).toHaveLength(1);
    }).pipe(Effect.provide(Threaded)),
  );
});
