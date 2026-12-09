import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { describe, expect, it } from "@effect/vitest";
import { countedCheckout, handoffWorlds } from "@mend/local-git/testing";
import { Deferred, Duration, Effect, Fiber, Layer, Schedule, Schema, Stream } from "effect";

import { AcpAgent } from "../src/agent.ts";
import type { BridgeSignal } from "../src/bridge.ts";
import { Bridges } from "../src/bridges.ts";
import { CheckoutCapture } from "../src/capture.ts";
import { FolderHandoff } from "../src/folder.ts";
import { PendingHandoffs } from "../src/pending.ts";
import { Registry } from "../src/registry.ts";
import { AcpLogin, AcpSettings } from "../src/settings.ts";
import { AcpWire } from "../src/wire.ts";
import { layerTestClient, TestClient } from "./support/client.ts";
import { layerMendMemory, MendMemory } from "./support/mend-memory.ts";

const world = handoffWorlds();

/** A checkout of the memory Mend's one project, `app`, with a file the handoff leaves behind. */
const checkoutOfApp = () => {
  const top = countedCheckout(world());
  execFileSync("git", ["-C", top, "remote", "set-url", "origin", "https://github.com/acme/app"]);
  fs.writeFileSync(path.join(top, ".env"), "TOKEN=local\n");
  return top;
};

const stateFolder = Effect.acquireRelease(
  Effect.sync(() => fs.mkdtempSync(path.join(os.tmpdir(), "mend-acp-stopped-"))),
  (directory) => Effect.sync(() => fs.rmSync(directory, { recursive: true, force: true })),
);

/**
 * One `mend acp` process of a bb thread with the real handoff, registry and capture, over the
 * memory Mend the test shares between processes.
 */
const processIn = (stateDirectory: string) =>
  AcpAgent.layerNoDeps.pipe(
    Layer.provideMerge(Bridges.layerNoDeps),
    Layer.provide(Layer.mergeAll(AcpWire.layer, FolderHandoff.layerNoDeps)),
    Layer.provide(PendingHandoffs.layerNoDeps),
    Layer.provideMerge(Registry.layer),
    Layer.provideMerge(layerTestClient),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          AcpSettings,
          AcpSettings.of({
            harness: "codex",
            project: null,
            client: "bb",
            mirror: true,
            threadId: "bb-thread-stopped",
            bb: true,
            stateDirectory,
            version: "0.0.0-test",
          }),
        ),
        Layer.succeed(
          AcpLogin,
          AcpLogin.of({ read: Effect.succeed({ url: "http://mend.test", token: null }) }),
        ),
        CheckoutCapture.layerInProcess,
        NodeFileSystem.layer,
        NodePath.layer,
      ),
    ),
  );

const Created = Schema.Struct({ result: Schema.Struct({ sessionId: Schema.String }) });

/** What the live copy is told when a bridge attaches, in order. */
const attachments = Effect.gen(function* () {
  const bridges = yield* Bridges;
  const seen: Array<Extract<BridgeSignal, { readonly _tag: "Attached" }>> = [];
  yield* bridges.signals.pipe(
    Stream.runForEach((signal) =>
      Effect.sync(() => {
        if (signal._tag === "Attached") seen.push(signal);
      }),
    ),
    Effect.forkScoped({ startImmediately: true }),
  );
  return seen;
});

/** Start the agent, open a session in `cwd`, and send one prompt; its answer once it settles. */
const prompted = (cwd: string, text: string, onTurn: (turnId: string) => Effect.Effect<void>) =>
  Effect.gen(function* () {
    const client = yield* TestClient;
    const agent = yield* AcpAgent;
    const memory = yield* MendMemory;
    yield* agent.run.pipe(Effect.forkScoped);
    yield* client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const created = yield* client.request("session/new", { cwd, mcpServers: [] });
    const { sessionId } = Schema.decodeUnknownSync(Created)(created.answer).result;
    const answering = yield* client
      .request("session/prompt", { sessionId, prompt: [{ type: "text", text }] })
      .pipe(Effect.forkScoped);
    const turn = yield* memory.nextTurn;
    yield* onTurn(turn.id);
    return { sessionId, turn, answer: yield* Fiber.join(answering) };
  });

describe("the live copy and a stopped first prompt", () => {
  it.live(
    "attaches only to the session the next prompt runs in, with that copy's left-out files",
    () =>
      Effect.gen(function* () {
        const state = yield* stateFolder;
        const top = checkoutOfApp();
        const memory = yield* MendMemory;
        // The first process: Mend takes the upload and does not answer, and the person stops it.
        const gate = yield* Deferred.make<void>();
        yield* memory.holdHandoffs(gate);
        yield* Effect.gen(function* () {
          const client = yield* TestClient;
          const agent = yield* AcpAgent;
          yield* agent.run.pipe(Effect.forkScoped);
          yield* client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
          const created = yield* client.request("session/new", { cwd: top, mcpServers: [] });
          const { sessionId } = Schema.decodeUnknownSync(Created)(created.answer).result;
          yield* client
            .request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Go" }] })
            .pipe(Effect.forkScoped);
          yield* memory.handoffsEntered.pipe(
            Effect.repeat({
              until: (entered) => entered === 1,
              schedule: Schedule.spaced(Duration.millis(5)),
            }),
          );
          yield* client.send({ method: "session/cancel", params: { sessionId } });
        }).pipe(Effect.scoped, Effect.provide(processIn(state)));
        // Mend makes the session after all; the person edits the folder; the thread prompts again.
        yield* memory.holdHandoffs(null);
        yield* Deferred.succeed(gate, undefined);
        fs.writeFileSync(path.join(top, "notes.txt"), "fixed\n");
        const { seen, ran } = yield* Effect.gen(function* () {
          const attached = yield* attachments;
          const next = yield* prompted(top, "Go on", (turnId) =>
            memory.setTurn(turnId, "completed"),
          );
          return { seen: attached, ran: next };
        }).pipe(Effect.scoped, Effect.provide(processIn(state)));
        expect(ran.turn.sessionId).toBe("session-2");
        expect(
          seen.map((signal) => ({
            sessionId: signal.sessionId,
            how: signal.how,
            leftOut: signal.leftOut.map((left) => left.path),
          })),
        ).toEqual([{ sessionId: "session-2", how: "started", leftOut: [".env"] }]);
        expect(yield* memory.stopped).toEqual(["session-1"]);
      }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
    30_000,
  );

  it.live(
    "checks the folder again for a prompt after a first one that never reached its turn",
    () =>
      Effect.gen(function* () {
        const state = yield* stateFolder;
        const top = checkoutOfApp();
        const memory = yield* MendMemory;
        // The session is made, but its agent does not start: no turn reaches it.
        yield* memory.refuseLaunches(1);
        const { seen, ran } = yield* Effect.gen(function* () {
          const client = yield* TestClient;
          const attached = yield* attachments;
          const first = yield* Effect.gen(function* () {
            const agent = yield* AcpAgent;
            yield* agent.run.pipe(Effect.forkScoped);
            yield* client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
            const created = yield* client.request("session/new", { cwd: top, mcpServers: [] });
            const { sessionId } = Schema.decodeUnknownSync(Created)(created.answer).result;
            yield* client.request("session/prompt", {
              sessionId,
              prompt: [{ type: "text", text: "Go" }],
            });
            return sessionId;
          });
          // The person edits the folder and prompts again in the same thread and process.
          fs.writeFileSync(path.join(top, "notes.txt"), "fixed\n");
          const answering = yield* client
            .request("session/prompt", {
              sessionId: first,
              prompt: [{ type: "text", text: "Go on" }],
            })
            .pipe(Effect.forkScoped);
          const turn = yield* memory.nextTurn;
          yield* memory.setTurn(turn.id, "completed");
          yield* Fiber.join(answering);
          return { seen: attached, ran: turn };
        }).pipe(Effect.scoped, Effect.provide(processIn(state)));
        expect(ran.sessionId).toBe("session-2");
        expect(yield* memory.stopped).toEqual(["session-1"]);
        // The copy hears of the session the turn runs in, and of none before it.
        expect(
          seen.map((signal) => ({
            sessionId: signal.sessionId,
            how: signal.how,
            leftOut: signal.leftOut.map((left) => left.path),
          })),
        ).toEqual([{ sessionId: "session-2", how: "started", leftOut: [".env"] }]);
      }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
    30_000,
  );

  it.live(
    "copies the session of a stopped first prompt the tool resumes, with its left-out files",
    () =>
      Effect.gen(function* () {
        const state = yield* stateFolder;
        const top = checkoutOfApp();
        const memory = yield* MendMemory;
        // The first process: the person stops the prompt while Mend makes the session.
        const gate = yield* Deferred.make<void>();
        yield* memory.holdHandoffs(gate);
        const stopped = yield* Effect.gen(function* () {
          const client = yield* TestClient;
          const agent = yield* AcpAgent;
          yield* agent.run.pipe(Effect.forkScoped);
          yield* client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
          const created = yield* client.request("session/new", { cwd: top, mcpServers: [] });
          const { sessionId } = Schema.decodeUnknownSync(Created)(created.answer).result;
          yield* client
            .request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Go" }] })
            .pipe(Effect.forkScoped);
          yield* memory.handoffsEntered.pipe(
            Effect.repeat({
              until: (entered) => entered === 1,
              schedule: Schedule.spaced(Duration.millis(5)),
            }),
          );
          yield* client.send({ method: "session/cancel", params: { sessionId } });
          return sessionId;
        }).pipe(Effect.scoped, Effect.provide(processIn(state)));
        yield* memory.holdHandoffs(null);
        yield* Deferred.succeed(gate, undefined);
        // bb's next process resumes the thread's local session and prompts again.
        const { seen, turn } = yield* Effect.gen(function* () {
          const client = yield* TestClient;
          const agent = yield* AcpAgent;
          const attached = yield* attachments;
          yield* agent.run.pipe(Effect.forkScoped);
          yield* client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
          yield* client.request("session/resume", { sessionId: stopped, cwd: top, mcpServers: [] });
          const answering = yield* client
            .request("session/prompt", {
              sessionId: stopped,
              prompt: [{ type: "text", text: "Go on" }],
            })
            .pipe(Effect.forkScoped);
          const next = yield* memory.nextTurn;
          yield* memory.setTurn(next.id, "completed");
          yield* Fiber.join(answering);
          return { seen: attached, turn: next };
        }).pipe(Effect.scoped, Effect.provide(processIn(state)));
        expect(turn.sessionId).toBe("session-1");
        expect(
          seen.map((signal) => ({
            localId: signal.localId,
            sessionId: signal.sessionId,
            leftOut: signal.leftOut.map((left) => left.path),
          })),
        ).toEqual([{ localId: stopped, sessionId: "session-1", leftOut: [".env"] }]);
      }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
    30_000,
  );
});

// SLNT-1676: on Boat the handoff's hold took 46 s, longer than the 30 s the handoff answers
// within. The launch that followed was refused `SessionAgentLive` while the hold ran, `mend acp`
// read that as an agent already running, and the prompt went to a session with none: "This
// session has no live conversation; resume it first."
describe("a first prompt while the handoff's hold still brings the workspace up (SLNT-1676)", () => {
  it.live(
    "waits for the hold, starts the agent, and its turn ends end_turn",
    () =>
      Effect.gen(function* () {
        const state = yield* stateFolder;
        const top = checkoutOfApp();
        const memory = yield* MendMemory;
        yield* memory.holdLaunches(2);
        // The prompt's answer, completing its turn once one is sent: a refused prompt answers
        // with the refusal, and no turn ever comes.
        const answer = yield* Effect.gen(function* () {
          const client = yield* TestClient;
          const agent = yield* AcpAgent;
          yield* agent.run.pipe(Effect.forkScoped);
          yield* client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
          const created = yield* client.request("session/new", { cwd: top, mcpServers: [] });
          const { sessionId } = Schema.decodeUnknownSync(Created)(created.answer).result;
          const answering = yield* client
            .request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Go" }] })
            .pipe(Effect.forkScoped);
          yield* memory.nextTurn.pipe(
            Effect.flatMap((turn) => memory.setTurn(turn.id, "completed")),
            Effect.forkScoped,
          );
          return yield* Fiber.join(answering);
        }).pipe(Effect.scoped, Effect.provide(processIn(state)));
        expect(answer.answer).not.toHaveProperty("error");
        expect(answer.answer.result).toEqual({ stopReason: "end_turn" });
        // Asked again while the hold ran, and the prompt sent only once the agent was launched.
        expect((yield* memory.calls).map((call) => call._tag)).toEqual([
          "handOff",
          "launch",
          "launch",
          "launch",
          "sendTurn",
        ]);
        const steps = JSON.stringify(answer.before);
        expect(steps).toContain("Waiting for the session's workspace to come up");
        expect(steps).toContain("Starting codex in the session's workspace");
      }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
    30_000,
  );

  it.live(
    "stops short when the person stops it while the hold runs, sending nothing",
    () =>
      Effect.gen(function* () {
        const state = yield* stateFolder;
        const top = checkoutOfApp();
        const memory = yield* MendMemory;
        yield* memory.holdLaunches(1_000);
        const answer = yield* Effect.gen(function* () {
          const client = yield* TestClient;
          const agent = yield* AcpAgent;
          yield* agent.run.pipe(Effect.forkScoped);
          yield* client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
          const created = yield* client.request("session/new", { cwd: top, mcpServers: [] });
          const { sessionId } = Schema.decodeUnknownSync(Created)(created.answer).result;
          const answering = yield* client
            .request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Go" }] })
            .pipe(Effect.forkScoped);
          yield* memory.calls.pipe(
            Effect.repeat({
              until: (calls) => calls.filter((call) => call._tag === "launch").length >= 2,
              schedule: Schedule.spaced(Duration.millis(5)),
            }),
          );
          yield* client.send({ method: "session/cancel", params: { sessionId } });
          return (yield* Fiber.join(answering)).answer;
        }).pipe(Effect.scoped, Effect.provide(processIn(state)));
        expect(answer.result).toEqual({ stopReason: "cancelled" });
        const calls = (yield* memory.calls).map((call) => call._tag);
        expect(calls).not.toContain("sendTurn");
        expect(calls.filter((call) => call === "launch").length).toBeLessThanOrEqual(3);
      }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
    30_000,
  );
});
