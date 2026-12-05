import * as http from "node:http";
import type { AddressInfo } from "node:net";

import { it } from "@mend/test-ci/effect-vitest";
import { Deferred, Effect, Fiber, Layer, Option, Redacted, Stream } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";

import { SealantClients } from "./client.ts";
import { SealantEnv } from "./config.ts";
import { SealantIdentityStore } from "./identity.ts";
import { PrincipalSealantProcesses } from "./platform-processes.ts";
import { PrincipalSealantPlatformLayer } from "./principal-platform-layer.ts";
import { asSealantUser } from "./principal.ts";
import { SealantSdkLayer } from "./sdk.ts";

/** One connection the control plane's attach socket accepted. */
interface Connection {
  readonly path: string;
  readonly fromSequence: string | null;
  readonly owner: string | null;
  readonly authorization: string | undefined;
  readonly socket: WebSocket;
}

const connections: Array<Connection> = [];
/** What clients sent: stdin bytes as text, control frames as their JSON. */
const received: Array<string> = [];
let server: http.Server;
let sockets: WebSocketServer;
let baseUrl = "";

/** An output record as the control plane frames it: its sequence, then its bytes. */
const record = (socket: WebSocket, sequence: number, text: string) => {
  socket.send(JSON.stringify({ t: "seq", sequence: String(sequence) }));
  socket.send(Buffer.from(text));
};

beforeAll(async () => {
  server = http.createServer((_request, response) => {
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ _tag: "SessionNotFoundError", message: "not in test" }));
  });
  sockets = new WebSocketServer({ server });
  sockets.on("connection", (socket, request) => {
    const url = new URL(request.url ?? "/", "http://sealant.test");
    connections.push({
      path: url.pathname,
      fromSequence: url.searchParams.get("fromSequence"),
      owner: url.searchParams.get("ownerUserId"),
      authorization: request.headers.authorization,
      socket,
    });
    socket.on("message", (data, isBinary) => {
      const bytes = Array.isArray(data)
        ? Buffer.concat(data)
        : Buffer.isBuffer(data)
          ? data
          : Buffer.from(new Uint8Array(data));
      received.push(isBinary ? `stdin:${bytes.toString("utf8")}` : bytes.toString("utf8"));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address: AddressInfo | string | null = server.address();
  if (address === null || typeof address === "string") throw new Error("no loopback port");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  for (const client of sockets.clients) client.terminate();
  await new Promise<void>((resolve) => sockets.close(() => resolve()));
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  connections.length = 0;
  received.length = 0;
});

const platform = () =>
  PrincipalSealantPlatformLayer.pipe(
    Layer.provide(SealantClients.layer),
    Layer.provide(SealantSdkLayer),
    Layer.provide(
      Layer.succeed(SealantEnv, {
        baseUrl,
        serviceKey: Option.some(Redacted.make("svc-key-attach")),
      }),
    ),
    Layer.provide(
      Layer.succeed(SealantIdentityStore, {
        user: (userId) =>
          Effect.succeed({ id: userId, email: `${userId}@mend.test`, name: userId }),
        sealantUserId: (userId) => Effect.succeed(`su-${userId}`),
        record: () => Effect.void,
      }),
    ),
  );

/** Waits, a millisecond of real time apart, until `ready` holds. */
const until = (ready: () => boolean) =>
  Effect.promise(async () => {
    for (let attempt = 0; attempt < 2000 && !ready(); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    if (!ready()) throw new Error("timed out waiting");
  });

describe("a protocol pipe attached over one socket", () => {
  it.live("carries stdin, stdout, a signal and the end on one connection, as its owner", () =>
    Effect.gen(function* () {
      const sealantProcesses = yield* PrincipalSealantProcesses;
      const attached = yield* sealantProcesses
        .attachSession("ws-1", "ses-1", { fromSequence: 0n })
        .pipe(asSealantUser("maria"));
      expect(connections).toHaveLength(1);
      const [connection] = connections;
      // The session's owner names the socket; the key goes in a header, never the URL.
      expect(connection).toMatchObject({
        path: "/v1/sessions/ses-1/attach",
        fromSequence: "0",
        owner: "su-maria",
        authorization: "Bearer svc-key-attach",
      });

      yield* attached.write('{"id":1,"method":"initialize"}\n');
      yield* attached.signal(2);
      yield* until(() => received.length === 2);
      expect(received).toEqual([
        'stdin:{"id":1,"method":"initialize"}\n',
        JSON.stringify({ t: "signal", signal: 2 }),
      ]);

      const socket = connection?.socket;
      if (socket === undefined) throw new Error("no connection");
      record(socket, 0, '{"id":1,"result":{}}\n');
      record(socket, 1, '{"method":"turn/started"}\n');
      socket.send(JSON.stringify({ t: "end", status: "exited", exitCode: 0 }));

      const chunks = yield* Stream.runCollect(attached.output);
      expect(
        chunks.map((chunk) => `${chunk.sequence}:${new TextDecoder().decode(chunk.data)}`),
      ).toEqual(['0:{"id":1,"result":{}}\n', '1:{"method":"turn/started"}\n']);
      expect(yield* attached.exit).toEqual({ status: "exited", exitCode: 0 });
      // Input after the end is refused as such: nothing of it reached the agent.
      const refused = yield* Effect.flip(attached.write("late\n"));
      expect(refused._tag).toBe("SessionEndedError");
    }).pipe(Effect.scoped, Effect.provide(platform())),
  );

  it.live("reopens a cut socket from the next sequence, delivering each record once", () =>
    Effect.gen(function* () {
      const sealantProcesses = yield* PrincipalSealantProcesses;
      const attached = yield* sealantProcesses
        .attachSession("ws-1", "ses-2")
        .pipe(asSealantUser("joao"));
      const first = connections[0]?.socket;
      if (first === undefined) throw new Error("no connection");
      record(first, 0, "a");
      record(first, 1, "b");
      const seen: Array<string> = [];
      const reading = yield* attached.output.pipe(
        Stream.runForEach((chunk) =>
          Effect.sync(() => seen.push(`${chunk.sequence}:${new TextDecoder().decode(chunk.data)}`)),
        ),
        Effect.forkScoped,
      );
      yield* until(() => seen.length === 2);
      // A deploy cuts the socket without the session's end.
      first.terminate();
      yield* until(() => connections.length === 2);
      expect(connections[1]?.fromSequence).toBe("2");
      const second = connections[1]?.socket;
      if (second === undefined) throw new Error("no reconnection");
      // The control plane replays from where it was asked; a record seen before is dropped.
      record(second, 1, "b");
      record(second, 2, "c");
      second.send(JSON.stringify({ t: "end", status: "exited", exitCode: 0 }));
      yield* Fiber.join(reading);
      expect(seen).toEqual(["0:a", "1:b", "2:c"]);
    }).pipe(Effect.scoped, Effect.provide(platform())),
  );

  it.live("closes the socket when the scope that holds it closes", () =>
    Effect.gen(function* () {
      const sealantProcesses = yield* PrincipalSealantProcesses;
      const closed = yield* Deferred.make<void>();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* sealantProcesses.attachSession("ws-1", "ses-3").pipe(asSealantUser("maria"));
          connections[0]?.socket.on("close", () =>
            Effect.runSync(Deferred.succeed(closed, undefined)),
          );
        }),
      );
      yield* Deferred.await(closed).pipe(Effect.timeout("5 seconds"));
      expect(connections).toHaveLength(1);
    }).pipe(Effect.provide(platform())),
  );
});
