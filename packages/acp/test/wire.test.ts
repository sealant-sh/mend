import * as fs from "node:fs";

import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Ref, Sink, Stream } from "effect";
import * as PlatformError from "effect/PlatformError";
import * as Stdio from "effect/Stdio";

import { incomingOf } from "../src/protocol.ts";
import { ACP_MAX_LINE_BYTES, AcpWire } from "../src/wire.ts";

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

  it.effect(
    "answers a line without jsonrpc 2.0, and an answer carrying both result and error",
    () =>
      Effect.gen(function* () {
        const written = yield* Ref.make("");
        const encoder = new TextEncoder();
        const outcome = yield* Effect.gen(function* () {
          const wire = yield* AcpWire;
          const asking = yield* wire
            .request("session/request_permission", {})
            .pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          const messages = yield* Stream.runCollect(wire.inbound);
          return { messages, answer: yield* Fiber.join(asking) };
        }).pipe(
          Effect.provide(
            wireOver(
              [
                encoder.encode(
                  [
                    '{"id":9,"method":"initialize"}',
                    '{"jsonrpc":"1.0","id":10,"method":"initialize"}',
                    '{"jsonrpc":"2.0","id":"mend-1","result":"first","error":{"code":-1,"message":"no"}}',
                    '{"jsonrpc":"2.0","id":"mend-1","result":"second"}',
                    "",
                  ].join("\n"),
                ),
              ],
              written,
            ),
          ),
        );
        // Neither request reached the agent, and the ambiguous answer settled nothing.
        expect(outcome.messages).toEqual([]);
        expect(outcome.answer).toBe("second");
        expect(
          (yield* Ref.get(written))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
            .filter((message) => "error" in message),
        ).toEqual([
          { jsonrpc: "2.0", id: 9, error: { code: -32600, message: "Invalid request" } },
          { jsonrpc: "2.0", id: 10, error: { code: -32600, message: "Invalid request" } },
          { jsonrpc: "2.0", id: "mend-1", error: { code: -32600, message: "Invalid request" } },
        ]);
      }),
  );

  it.effect("answers a line over the size cap, and reads the request after it", () =>
    Effect.gen(function* () {
      const written = yield* Ref.make("");
      const encoder = new TextEncoder();
      const huge = `{"jsonrpc":"2.0","id":1,"method":"session/prompt","params":{"text":"${"x".repeat(ACP_MAX_LINE_BYTES)}"}}\n`;
      const messages = yield* Effect.gen(function* () {
        const wire = yield* AcpWire;
        return yield* Stream.runCollect(wire.inbound);
      }).pipe(
        Effect.provide(
          wireOver(
            [
              ...framed(encoder.encode(huge), 1024 * 1024),
              encoder.encode('{"jsonrpc":"2.0","id":2,"method":"initialize"}\n'),
            ],
            written,
          ),
        ),
      );
      expect(messages.map((message) => [message._tag, message.method])).toEqual([
        ["Request", "initialize"],
      ]);
      expect(JSON.parse((yield* Ref.get(written)).trim())).toEqual({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid request" },
      });
    }),
  );

  it.live("ends the connection when stdout breaks, though stdin stays open", () =>
    Effect.gen(function* () {
      const ended = yield* Effect.gen(function* () {
        const wire = yield* AcpWire;
        const reading = yield* Stream.runDrain(wire.inbound).pipe(Effect.forkChild);
        yield* wire.notify("session/update", { sessionId: "mend-acp-1" });
        yield* Fiber.join(reading);
        // A send after the break returns rather than waiting on a writer that is gone.
        yield* wire.notify("session/update", { sessionId: "mend-acp-1" });
        return "ended";
      }).pipe(
        Effect.provide(
          AcpWire.layer.pipe(
            Layer.provide(
              Stdio.layerTest({
                stdin: Stream.never,
                stdout: () =>
                  Sink.fail(
                    PlatformError.systemError({
                      _tag: "BadResource",
                      module: "Stdio",
                      method: "stdout",
                      description: "EPIPE",
                    }),
                  ),
              }),
            ),
          ),
        ),
        Effect.timeoutOrElse({
          duration: "2 seconds",
          orElse: () => Effect.succeed("still open"),
        }),
      );
      expect(ended).toBe("ended");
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
