import { EnvironmentId, WsRpcGroup } from "@mend/t3-contracts";
import { assert, describe, it } from "@mend/test-ci/effect-vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSchema from "effect/rpc/RpcSchema";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";

import { GRANTED_SCOPES } from "../src/auth.ts";
import { makeGatewayEnvironment } from "../src/environment.ts";
import { RPC_REQUIRED_SCOPES } from "../src/rpc-scopes.ts";
import { makeGatewayRpcHandlers, SERVED_METHODS, SILENT_STREAMS } from "../src/rpc.ts";
import { startFakeMend, type FakeMend } from "./support/fake-mend.ts";
import { bearer, gatewayTestLayer, PERSON, t3Client, tokenRequest } from "./support/gateway.ts";
import { socketUrl } from "./support/rpc.ts";
import { emptyHub, testBearerSession } from "./support/stubs.ts";

/**
 * The whole of t3code's RPC group is registered (ADR 0012, "The surface"): a method the server
 * lacks answers with a defect, and a client's durable subscription dies on a defect.
 */

const groupMethods = () => Array.from(WsRpcGroup.requests.keys()).toSorted();

/** A method of the group, with t3code's scope middleware on it. */
type WsRpc = RpcGroup.Rpcs<typeof WsRpcGroup>;

const isStream = (rpc: WsRpc) => RpcSchema.isStreamSchema(rpc.successSchema);

describe("the RPC surface", () => {
  it("registers a handler for every method in the vendored group, and nothing else", () => {
    const handlers = Effect.runSync(
      makeGatewayRpcHandlers({
        environment: makeGatewayEnvironment({
          environmentId: EnvironmentId.make("environment-1"),
          label: "Mend",
          host: "127.0.0.1",
          statePath: ":memory:",
        }),
        attachmentUploads: {
          issue: () => Effect.die("No uploads in this fixture"),
          receive: () => Effect.die("No uploads in this fixture"),
          remove: () => Effect.die("No uploads in this fixture"),
        },
        assetUrls: {
          issue: () => Effect.succeed({ relativeUrl: "/api/assets/x/y", expiresAt: 0 }),
          open: () => Effect.die("No asset requests in this fixture"),
        },
        session: testBearerSession,
        hub: emptyHub,
        clientAppVersion: undefined,
        vcsNudges: Effect.runSync(PubSub.unbounded<string>()),
      }),
    );
    assert.deepStrictEqual(Object.keys(handlers).toSorted(), groupMethods());
  });

  it("serves and silences only methods of the group, and silences only streams", () => {
    const methods = new Set(groupMethods());
    for (const method of [...SERVED_METHODS, ...SILENT_STREAMS]) {
      assert.isTrue(methods.has(method), method);
    }
    for (const method of SILENT_STREAMS) {
      const rpc = WsRpcGroup.requests.get(method);
      assert.isTrue(rpc !== undefined && isStream(rpc), method);
      assert.isFalse(SERVED_METHODS.has(method), method);
    }
  });
});

// ─── Over the wire ───────────────────────────────────────────────────────────

/**
 * A bare socket speaking Effect RPC's JSON frames, so every method can be called with a payload
 * generated from its own schema: no typed client is needed per method, and what comes back is
 * exactly what a t3code client would read.
 */
const rawRpcSocket = (url: string) =>
  Effect.gen(function* () {
    const socket = yield* Socket.makeWebSocket(url, { openTimeout: "5 seconds" }).pipe(
      Effect.provide(Socket.layerWebSocketConstructorGlobal),
    );
    const reader = yield* socket.reader;
    const writer = yield* socket.writer;
    const inbox = yield* Queue.unbounded<unknown>();
    const decoder = new TextDecoder();
    yield* Effect.forever(
      reader.pull.pipe(
        Effect.flatMap((frames) =>
          Queue.offerAll(
            inbox,
            frames.map((frame): unknown =>
              JSON.parse(typeof frame === "string" ? frame : decoder.decode(frame)),
            ),
          ),
        ),
      ),
    ).pipe(Effect.ignore, Effect.forkScoped);
    return {
      send: (message: object) => writer.write(JSON.stringify(message)),
      inbox,
    };
  });

const Frame = Schema.Struct({ _tag: Schema.String, requestId: Schema.optional(Schema.String) });
const decodeFrame = Schema.decodeUnknownOption(Frame);

const HAND_PAYLOADS: ReadonlyMap<string, unknown> = new Map([
  ["server.checkOtlpEndpoint", { signal: "traces", url: "https://otel.example.com/v1/traces" }],
]);

/**
 * A payload generated from the method's own schema that the server will decode: generated values
 * are encoded and decoded back, and one that does not survive (a string the schema trims to
 * nothing) is skipped, as a real client would never send it.
 */
const validPayload = (rpc: WsRpc) =>
  Effect.gen(function* () {
    const hand = HAND_PAYLOADS.get(rpc._tag);
    if (hand !== undefined) return hand;
    const schema = Schema.make<Schema.Codec<unknown, unknown>>(rpc.payloadSchema.ast);
    const codec = Schema.toCodecJson(schema);
    const samples = yield* Arbitrary.sampleEffect(Arbitrary.schema(schema), {
      count: 25,
      seed: rpc._tag,
    });
    for (const sample of samples) {
      const encoded = Schema.encodeUnknownExit(codec)(sample);
      if (
        Exit.isSuccess(encoded) &&
        Exit.isSuccess(Schema.decodeUnknownExit(codec)(encoded.value))
      ) {
        return encoded.value;
      }
    }
    return yield* Effect.die(new Error(`No payload for ${rpc._tag} survived its own schema.`));
  });

const withGateway = <A, E, R>(test: (mend: FakeMend) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const mend = yield* startFakeMend;
    return yield* test(mend).pipe(Effect.scoped, Effect.provide(gatewayTestLayer(mend.url)));
  });

describe("every method not served", () => {
  it.live(
    "answers a typed failure from its own contract, or stays silent if it is a feed",
    () =>
      withGateway((mend) =>
        Effect.gen(function* () {
          mend.addPairingCode("EVERYMETHOD", PERSON);
          const client = yield* t3Client;
          const access = yield* client.auth.token(tokenRequest("EVERYMETHOD"));
          const ticket = yield* client.auth.webSocketTicket({
            headers: bearer(access.access_token),
          });
          const socket = yield* rawRpcSocket(yield* socketUrl(ticket.ticket));

          const pending = new Map<string, WsRpc>();
          let id = 0;
          for (const rpc of WsRpcGroup.requests.values()) {
            if (SERVED_METHODS.has(rpc._tag)) continue;
            const encoded = yield* validPayload(rpc);
            const requestId = String(++id);
            pending.set(requestId, rpc);
            yield* socket.send({
              _tag: "Request",
              id: requestId,
              tag: rpc._tag,
              payload: encoded,
              headers: [],
            });
          }

          // Every refusal arrives as an exit; silent feeds send nothing at all. Read until the
          // socket has been quiet for a while: long enough for a loaded CI runner to answer the
          // first of 168 requests at all (500 ms read every one as silent there, 2026-10-03).
          const answered = new Map<string, unknown>();
          const others: Array<unknown> = [];
          // Real time: the quiet window waits on the real socket; no gateway timer runs under it
          while (true) {
            const next = yield* Queue.take(socket.inbox).pipe(Effect.timeoutOption("4 seconds"));
            if (Option.isNone(next)) break;
            const frame = decodeFrame(next.value);
            if (
              Option.isSome(frame) &&
              frame.value._tag === "Exit" &&
              frame.value.requestId !== undefined &&
              !answered.has(frame.value.requestId)
            ) {
              answered.set(frame.value.requestId, next.value);
            } else {
              others.push(next.value);
            }
          }
          assert.deepStrictEqual(others, []);

          const silent: Array<string> = [];
          for (const [requestId, rpc] of pending) {
            const frame = answered.get(requestId);
            if (frame === undefined) {
              silent.push(rpc._tag);
              continue;
            }
            const ExitFrame = Schema.Struct({
              exit: Schema.toCodecJson(
                Schema.make<Schema.Codec<Exit.Exit<unknown, unknown>, unknown>>(
                  Rpc.exitSchema(rpc).ast,
                ),
              ),
            });
            const { exit } = yield* Schema.decodeUnknownEffect(ExitFrame)(frame);
            assert.isTrue(
              exit._tag === "Failure" &&
                exit.cause.reasons.length > 0 &&
                exit.cause.reasons.every((reason) => reason._tag === "Fail"),
              `${rpc._tag} answered ${JSON.stringify(frame)}`,
            );
          }
          // A feed whose scope the grant leaves out is refused before it is opened.
          const reachable = Array.from(SILENT_STREAMS).filter((method) =>
            GRANTED_SCOPES.includes(RPC_REQUIRED_SCOPES[method]),
          );
          assert.deepStrictEqual(silent.toSorted(), reachable.toSorted());
        }),
      ),
    30_000,
  );
});
