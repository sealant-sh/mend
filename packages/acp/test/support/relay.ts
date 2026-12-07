/**
 * The memory Mend of a test, served to `mend acp` children over loopback (`acp-child.ts`), so
 * several real processes, each killed or not, share one Mend. Each method can be held the way a
 * kill finds a real upload: never reaching Mend, or taken by Mend with its answer never sent.
 */
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";

import { SessionId } from "@mend/domain";
import { Cause, Duration, Effect, Exit, Fiber, Option, Schedule, Stream } from "effect";

import type { MendApiShape, MendError } from "../../src/mend-api.ts";
import {
  answerOfError,
  decodeRelay,
  encodeEvent,
  encodeRelay,
  type RelayAnswer,
} from "./relay-codec.ts";

/** `drop`: the call never reaches Mend. `unanswered`: Mend takes it; its answer is never sent. */
export type RelayMode = "forward" | "drop" | "unanswered";

const bodyOf = async (request: IncomingMessage): Promise<string> => {
  const chunks: Array<Buffer> = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString();
};

const isEffect = (value: unknown): value is Effect.Effect<unknown, MendError> =>
  Effect.isEffect(value);

const bump = (counts: Map<string, number>, method: string) =>
  counts.set(method, (counts.get(method) ?? 0) + 1);

const countOf = (counts: Map<string, number>, method: string) => counts.get(method) ?? 0;

export const relayOver = (api: MendApiShape) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const modes = new Map<string, RelayMode>();
      /** Calls that arrived, and calls Mend finished, by method. */
      const arrived = new Map<string, number>();
      const taken = new Map<string, number>();

      const server = createServer((request, response) => {
        void (async () => {
          const url = new URL(request.url ?? "/", "http://relay");
          const [, kind, name] = url.pathname.split("/");
          if (kind === "stream" && name !== undefined) {
            response.writeHead(200, { "content-type": "application/x-ndjson" });
            const fiber = Effect.runFork(
              api
                .conversation(SessionId.make(decodeURIComponent(name)))
                .pipe(
                  Stream.runForEach((event) =>
                    Effect.sync(() => response.write(`${encodeEvent(event)}\n`)),
                  ),
                ),
            );
            response.once("close", () => Effect.runFork(Fiber.interrupt(fiber)));
            return;
          }
          const method = name ?? "";
          const args = decodeRelay(await bodyOf(request));
          bump(arrived, method);
          const mode = modes.get(method) ?? "forward";
          if (mode === "drop") return;
          const member: unknown = Reflect.get(api, method);
          const effect =
            typeof member === "function"
              ? Reflect.apply(member, api, Array.isArray(args) ? args : [])
              : member;
          if (!isEffect(effect)) {
            response.writeHead(404).end();
            return;
          }
          const exit = await Effect.runPromiseExit(effect);
          bump(taken, method);
          if (mode === "unanswered") return;
          let answer: RelayAnswer;
          // `undefined` would leave the key out of the JSON: a void answer goes as null.
          if (Exit.isSuccess(exit)) answer = { ok: exit.value ?? null };
          else {
            const failure = Cause.findErrorOption(exit.cause);
            if (Option.isNone(failure)) {
              response.writeHead(500).end();
              return;
            }
            answer = answerOfError(failure.value);
          }
          response.writeHead(200, { "content-type": "application/json" });
          response.end(encodeRelay(answer));
        })();
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("no relay port");
      const until = (counts: Map<string, number>, method: string, count: number) =>
        Effect.sync(() => countOf(counts, method)).pipe(
          Effect.repeat({
            until: (seen) => seen >= count,
            schedule: Schedule.spaced(Duration.millis(10)),
          }),
          Effect.timeout(Duration.seconds(30)),
          Effect.orDie,
          Effect.asVoid,
        );
      return {
        url: `http://127.0.0.1:${address.port}`,
        server,
        mode: (method: keyof MendApiShape, mode: RelayMode) =>
          Effect.sync(() => void modes.set(method, mode)),
        /** Wait until `count` calls of `method` reached the relay. */
        arrived: (method: keyof MendApiShape, count = 1) => until(arrived, method, count),
        /** Wait until Mend finished `count` calls of `method`. */
        taken: (method: keyof MendApiShape, count = 1) => until(taken, method, count),
      };
    }),
    (relay) =>
      Effect.promise(async () => {
        relay.server.closeAllConnections();
        relay.server.close();
        await once(relay.server, "close");
      }),
  );
