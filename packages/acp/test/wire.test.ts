import * as fs from "node:fs";

import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Ref, Sink, Stream } from "effect";
import * as Stdio from "effect/Stdio";

import { incomingOf } from "../src/protocol.ts";
import { AcpWire } from "../src/wire.ts";

/** What bb's ACP bridge sends an agent, as its code builds each message. */
const BB = fs.readFileSync(new URL("./fixtures/bb-client.jsonl", import.meta.url));

/** The bytes in frames of `size`, so lines and multi-byte characters split across them. */
const framed = (bytes: Uint8Array, size: number): ReadonlyArray<Uint8Array> =>
  Array.from({ length: Math.ceil(bytes.length / size) }, (_, index) =>
    bytes.subarray(index * size, (index + 1) * size),
  );

const wireOver = (stdin: ReadonlyArray<Uint8Array>, written: Ref.Ref<string>) =>
  AcpWire.layer.pipe(
    Layer.provide(
      Stdio.layerTest({
        stdin: Stream.fromIterable(stdin),
        stdout: () =>
          Sink.forEach((chunk: string | Uint8Array) =>
            Ref.update(
              written,
              (all) => all + (typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)),
            ),
          ),
      }),
    ),
  );

describe("AcpWire", () => {
  it.effect(
    "reads bb's messages whole however stdin splits them, and pairs its answer with the request",
    () =>
      Effect.gen(function* () {
        const written = yield* Ref.make("");
        const inbound = yield* Effect.gen(function* () {
          const wire = yield* AcpWire;
          const asking = yield* wire
            .request("session/request_permission", { sessionId: "mend-acp-1" })
            .pipe(Effect.forkChild);
          // The agent asks before the client answers.
          yield* Effect.yieldNow;
          const messages = yield* Stream.runCollect(wire.inbound);
          return { messages, answer: yield* Fiber.join(asking) };
        }).pipe(Effect.provide(wireOver(framed(BB, 7), written)));

        expect(inbound.messages.map((message) => [message._tag, message.method])).toEqual([
          ["Request", "initialize"],
          ["Request", "session/new"],
          ["Request", "session/prompt"],
          ["Notification", "session/cancel"],
        ]);
        expect(inbound.messages[2]).toMatchObject({
          params: { prompt: [{ type: "text", text: "Rename the café menu ☕" }] },
        });
        expect(inbound.answer).toEqual({ outcome: { outcome: "selected", optionId: "accept" } });
        // The agent's own request went out on stdout, one line of JSON-RPC.
        expect(
          (yield* Ref.get(written))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line)),
        ).toEqual([
          {
            jsonrpc: "2.0",
            id: "mend-1",
            method: "session/request_permission",
            params: { sessionId: "mend-acp-1" },
          },
        ]);
      }),
  );

  it.effect("answers a line that is not JSON-RPC, and reads on", () =>
    Effect.gen(function* () {
      const written = yield* Ref.make("");
      const encoder = new TextEncoder();
      const messages = yield* Effect.gen(function* () {
        const wire = yield* AcpWire;
        return yield* Stream.runCollect(wire.inbound);
      }).pipe(
        Effect.provide(
          wireOver(
            [
              encoder.encode(
                '{oops\n[1,2]\n{"jsonrpc":"2.0","id":7}\n{"jsonrpc":"2.0","id":8,"method":"initialize"}\n',
              ),
            ],
            written,
          ),
        ),
      );
      expect(messages.map((message) => message._tag)).toEqual(["Request"]);
      expect(
        (yield* Ref.get(written))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
      ).toEqual([
        { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
        { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } },
        { jsonrpc: "2.0", id: 7, error: { code: -32600, message: "Invalid request" } },
      ]);
    }),
  );

  it.effect("fails a request still waiting when stdin closes", () =>
    Effect.gen(function* () {
      const written = yield* Ref.make("");
      const failed = yield* Effect.gen(function* () {
        const wire = yield* AcpWire;
        const asking = yield* wire.request("session/request_permission", {}).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* Stream.runDrain(wire.inbound);
        return yield* Fiber.join(asking).pipe(Effect.flip);
      }).pipe(Effect.provide(wireOver([], written)));
      expect(failed).toMatchObject({ _tag: "AcpPeerError", reason: "gone" });
    }),
  );
});

describe("incomingOf", () => {
  it("tells requests, notifications and responses apart", () => {
    expect(incomingOf('{"jsonrpc":"2.0","id":"a","method":"m","params":{}}')).toMatchObject({
      _tag: "Request",
      id: "a",
    });
    expect(incomingOf('{"jsonrpc":"2.0","method":"m"}')).toMatchObject({ _tag: "Notification" });
    expect(incomingOf('{"jsonrpc":"2.0","id":3,"error":{"code":-1,"message":"no"}}')).toMatchObject(
      {
        _tag: "Response",
        error: { code: -1, message: "no" },
      },
    );
    expect(incomingOf('{"jsonrpc":"2.0","id":{"x":1},"method":"m"}')).toMatchObject({
      _tag: "Malformed",
    });
  });
});
