import { accessKeyIdOf } from "@mend/api-contracts";
import {
  SERVER_LOG_BACKLOG,
  SERVER_LOG_BACKLOG_MAX,
  ServerLogEvent,
} from "@mend/api-contracts/server-log-events";
import { Auth, bearsEmbedGrant } from "@mend/auth";
import { InstanceRolesRepo } from "@mend/db";
import { Config, Effect, Layer, Option, Ref, Schedule, Schema, Stream } from "effect";
import { Sse } from "effect/encoding";
import { HttpRouter, HttpServerResponse } from "effect/http";

import { ServerLogReader, servicesOf } from "../server-logs.ts";
import { sseComment, sseResponse } from "./sse.ts";

/** How often the stream looks for new records: a line reaches the page within this. */
const POLL = "750 millis";
/** How often an idle stream says it is still there, and checks the caller still operates. */
const KEEPALIVE = "20 seconds";
/** Streams open at once, across every operator: each one reads files on its own. */
const MAX_STREAMS = 16;

const encodeEvent = Schema.encodeSync(Schema.fromJsonString(ServerLogEvent));

const frame = (event: ServerLogEvent): string =>
  Sse.encoder.write({ _tag: "Event", event: "message", id: undefined, data: encodeEvent(event) });

/** `?limit=`: the default when absent or not a whole number, capped at the most it sends. */
export const backlogLimitOf = (text: string | null): number => {
  if (text === null || !/^\d+$/.test(text)) return SERVER_LOG_BACKLOG;
  return Math.min(Math.max(Number(text), 0), SERVER_LOG_BACKLOG_MAX);
};

type Outgoing = { readonly _tag: "Frames"; readonly frames: string } | { readonly _tag: "Tick" };

/**
 * What the bundle's processes print, for the server's operators (`ServerLogEvent` in the API
 * contract; Settings → Server → Logs). The supervisor keeps each process's output, secrets removed,
 * in `MEND_BUNDLE_LOG_DIR`; this sends the latest records kept, then each new one as it is written.
 * A server that keeps none (no `MEND_BUNDLE_LOG_DIR`: development, or a deployment that does not
 * run the bundle) says `unavailable` and closes.
 *
 * Operators only, by the operator routes' rule: anyone else answers 404, exactly like a missing
 * route; an access key, which never acts as the operator (docs/adr/0023, decision 10), 403; an
 * embed grant 401. A caller who stops operating the server loses the stream by the next keepalive.
 */
export const ServerLogStreamRoutes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const auth = yield* Auth;
    const roles = yield* InstanceRolesRepo;
    const dir = yield* Config.option(Config.String("MEND_BUNDLE_LOG_DIR")).pipe(
      Effect.map(Option.filter((value) => value.trim() !== "")),
      Effect.orElseSucceed(() => Option.none<string>()),
    );
    const open = yield* Ref.make(0);

    yield* router.add("GET", "/api/operator/logs/stream", (request) =>
      Effect.gen(function* () {
        const headers = new Headers(Object.entries(request.headers));
        if (bearsEmbedGrant(headers)) return HttpServerResponse.empty({ status: 401 });
        const signedIn = yield* auth.getSession(headers);
        if (Option.isNone(signedIn)) return HttpServerResponse.empty({ status: 401 });
        if (accessKeyIdOf(signedIn.value.credential) !== undefined) {
          return HttpServerResponse.text("an access key never acts as the operator", {
            status: 403,
          });
        }
        const userId = signedIn.value.user.id;
        if (!(yield* roles.isOperator(userId))) return HttpServerResponse.empty({ status: 404 });

        if (Option.isNone(dir)) {
          return sseResponse(
            Stream.succeed(
              frame({
                t: "unavailable",
                message:
                  "This server keeps no process output here: it does not run as the Mend bundle.",
              }),
            ),
          );
        }

        const admitted = yield* Ref.modify(open, (count) =>
          count >= MAX_STREAMS ? [false, count] : [true, count + 1],
        );
        if (!admitted) {
          return HttpServerResponse.text(
            `${MAX_STREAMS} log streams are open on this server already; close one and try again`,
            { status: 429 },
          );
        }

        const url = new URL(request.url, "http://mend.local");
        const reader = new ServerLogReader(dir.value, servicesOf(url.searchParams.get("service")));
        const limit = backlogLimitOf(url.searchParams.get("limit"));
        const asFrames = (events: ReadonlyArray<ServerLogEvent>): string =>
          events.map(frame).join("");

        const backlog = Stream.fromEffect(
          Effect.promise(() => reader.backlog(limit)).pipe(
            Effect.map((lines) =>
              asFrames([
                ...lines.map((line): ServerLogEvent => ({ t: "line", line })),
                { t: "caught-up" },
              ]),
            ),
          ),
        );
        const follow = Stream.fromSchedule(Schedule.spaced(POLL)).pipe(
          Stream.mapEffect(() => Effect.promise(() => reader.poll())),
          Stream.filter((lines) => lines.length > 0),
          Stream.map((lines) =>
            asFrames(lines.map((line): ServerLogEvent => ({ t: "line", line }))),
          ),
        );
        const output = Stream.concat(backlog, follow).pipe(
          Stream.map((frames): Outgoing => ({ _tag: "Frames", frames })),
        );
        const ticks = Stream.fromSchedule(Schedule.spaced(KEEPALIVE)).pipe(
          Stream.map((): Outgoing => ({ _tag: "Tick" })),
        );

        return sseResponse(
          Stream.merge(output, ticks).pipe(
            Stream.takeUntilEffect((outgoing) =>
              outgoing._tag === "Tick"
                ? Effect.map(roles.isOperator(userId), (still) => !still)
                : Effect.succeed(false),
            ),
            Stream.map((outgoing) =>
              outgoing._tag === "Tick" ? sseComment("keepalive") : outgoing.frames,
            ),
            Stream.ensuring(Ref.update(open, (count) => count - 1)),
          ),
        );
      }),
    );
  }),
).pipe(Layer.satisfiesSuccessType<never>(), Layer.satisfiesErrorType<never>());
