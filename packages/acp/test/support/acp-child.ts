/**
 * A real `mend acp` process for tests that kill one: the agent, its bridges, the folder's handoff,
 * the registry and the capture as the CLI runs them, over the ACP stdio of this process, with Mend
 * the test's memory Mend reached through its relay (`MEND_RELAY_URL`). The tool's thread id is
 * `BB_THREAD_ID`; the state folder `MEND_ACP_STATE`.
 */
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeStdio from "@effect/platform-node/NodeStdio";
import { Effect, Layer, Logger, Stream } from "effect";

import { AcpAgent } from "../../src/agent.ts";
import { Bridges } from "../../src/bridges.ts";
import { CheckoutCapture } from "../../src/capture.ts";
import { FolderHandoff } from "../../src/folder.ts";
import { MendApi, type MendApiShape, MendUnreachable } from "../../src/mend-api.ts";
import { PendingHandoffs } from "../../src/pending.ts";
import { Registry } from "../../src/registry.ts";
import { AcpLogin, AcpSettings } from "../../src/settings.ts";
import { AcpWire } from "../../src/wire.ts";
import { decodeAnswer, decodeEvent, encodeRelay, errorOfAnswer } from "./relay-codec.ts";

const relay = process.env["MEND_RELAY_URL"] ?? "";
const stateDirectory = process.env["MEND_ACP_STATE"] ?? "";

const call = (method: string, ...args: ReadonlyArray<unknown>) =>
  Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(`${relay}/call/${method}`, {
        method: "POST",
        body: encodeRelay(args),
        signal,
      });
      return decodeAnswer(await response.text());
    },
    catch: (cause) =>
      new MendUnreachable({ operation: method, message: "the relay did not answer", cause }),
  }).pipe(
    Effect.flatMap((answer) =>
      "ok" in answer ? Effect.succeed(answer.ok) : Effect.fail(errorOfAnswer(answer.error)),
    ),
  );

const conversation = (sessionId: string) =>
  Stream.fromEffect(
    Effect.promise((signal) =>
      fetch(`${relay}/stream/${encodeURIComponent(sessionId)}`, { signal }),
    ),
  ).pipe(
    Stream.flatMap((response) => {
      const body = response.body;
      return body === null
        ? Stream.empty
        : Stream.fromReadableStream({
            evaluate: () => body,
            onError: () =>
              new MendUnreachable({ operation: "stream", message: "gone", cause: null }),
          });
    }),
    Stream.decodeText(),
    Stream.splitLines,
    Stream.map((line) => decodeEvent(line)),
    Stream.orDie,
  );

/** Every method of Mend's API, sent to the relay as it is called. */
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test relay: each method answers what the memory Mend behind the relay answered for it
const relayed = new Proxy(
  {},
  {
    get: (_target, method: string) => {
      if (method === "conversation") return conversation;
      if (method === "projects" || method === "models" || method === "reloadLogin")
        return call(method);
      return (...args: ReadonlyArray<unknown>) => call(method, ...args);
    },
  },
) as MendApiShape;

const Services = Layer.mergeAll(
  Layer.succeed(MendApi, MendApi.of(relayed)),
  Layer.succeed(
    AcpSettings,
    AcpSettings.of({
      harness: "codex",
      project: null,
      client: "bb",
      mirror: false,
      threadId: process.env["BB_THREAD_ID"] ?? null,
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
  NodeStdio.layer,
  NodeFileSystem.layer,
  NodePath.layer,
);

const Core = Layer.mergeAll(
  AcpWire.layer,
  FolderHandoff.layerNoDeps.pipe(Layer.provide(PendingHandoffs.layer)),
  Registry.layer,
).pipe(Layer.provideMerge(Services));

const Main = AcpAgent.layerNoDeps.pipe(Layer.provide(Bridges.layerNoDeps), Layer.provide(Core));

NodeRuntime.runMain(
  Effect.gen(function* () {
    const agent = yield* AcpAgent;
    yield* agent.run;
  }).pipe(
    Effect.provide(Main.pipe(Layer.provide(Layer.succeed(Logger.LogToStderr, true)))),
    // As the CLI runs it: nothing but ACP on stdout.
    Effect.provideService(Logger.LogToStderr, true),
  ),
);
