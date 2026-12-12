import { ProcessLogEvent } from "@mend/api-contracts/process-log-events";
import { Auth } from "@mend/auth";
import { SessionProcessesRepo } from "@mend/db";
import { SessionProcessId } from "@mend/domain";
import { SealantPrincipal, type SealantPlatformError, SealantProcesses } from "@mend/sealant";
import { currentOrigin, inOwnTrace, untraced } from "@mend/telemetry";
import { Deferred, Effect, Option, Schedule, Schema, Stream, Layer } from "effect";
import { Sse } from "effect/encoding";
import { HttpRouter, HttpServerResponse } from "effect/http";

import { ProjectAccess, signInOf } from "../access.ts";
import { Budgets } from "../budgets.ts";
import { ConnectionRegistry } from "../connections.ts";
import { connectionRefusal } from "../socket-budgets.ts";
import { sseComment, sseResponse } from "./sse.ts";

/**
 * How often an idle log stream says it is still there, and checks the caller may still see the
 * process: a project made private, or a member removed from it, ends the stream by then.
 */
const KEEPALIVE = "20 seconds";

const encodeEvent = Schema.encodeSync(Schema.fromJsonString(ProcessLogEvent));

/** One frame: `id:` when the frame moves the cursor, and its event as JSON. */
const logFrame = (id: string | undefined, event: ProcessLogEvent): string =>
  Sse.encoder.write({ _tag: "Event", event: "message", id, data: encodeEvent(event) });

const DECIMAL = /^(0|[1-9]\d*)$/;

/**
 * Where the client carries on from: `Last-Event-ID` (what a reconnect sends), else `?after=`, each
 * the journal sequence to read next (an `output` frame's `id:`); 0 with neither. Null when one is
 * not a decimal sequence.
 */
export const logResumeFrom = (
  lastEventId: string | undefined,
  after: string | null,
): bigint | null => {
  const text = lastEventId ?? after;
  if (text === null || text === "") return 0n;
  return DECIMAL.test(text) ? BigInt(text) : null;
};

const bytesToBase64 = (data: Uint8Array): string =>
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64");

/** A refusal asking again will not change: the platform answered with a 4xx. */
const refused = (error: SealantPlatformError): boolean =>
  error.status !== null && error.status >= 400 && error.status < 500;

type Outgoing = { readonly _tag: "Frame"; readonly frame: string } | { readonly _tag: "Tick" };

/**
 * One process's terminal output as it is written, over SSE (`ProcessLogEvent` in the API
 * contract): `mend logs --follow` and the web app's Service log read it instead of asking
 * `GET /api/processes/:id/logs` again every few hundred milliseconds. It is the platform's own
 * journal-tailed stream (sealant's `Sessions.output`), which replays from the cursor, follows, and
 * ends with the process; a settled process's output is replayed from its record and then ends,
 * so one stream serves a running Service and a log nothing writes to any more.
 *
 * Whoever may read the process's log may watch it, by the same rule as the page read: the
 * process's session through `ProjectAccess`, and a process the caller cannot see answers 404,
 * exactly like a missing one. Each account holds a bounded number (`accountLogStreams`).
 */
export const ProcessLogStreamRoutes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const auth = yield* Auth;
    const access = yield* ProjectAccess;
    const processes = yield* SessionProcessesRepo;
    const sealantProcesses = yield* SealantProcesses;
    const connections = yield* ConnectionRegistry;
    const budgets = yield* Budgets;

    yield* router.add("GET", "/api/processes/:id/logs/stream", (request) =>
      Effect.gen(function* () {
        const headers = new Headers(Object.entries(request.headers));
        const signedIn = yield* auth.getSession(headers);
        if (Option.isNone(signedIn)) return HttpServerResponse.empty({ status: 401 });
        const signIn = signInOf(signedIn.value);
        const id = (yield* HttpRouter.params).id;
        if (id === undefined) return HttpServerResponse.empty({ status: 404 });
        const row = yield* processes.byId(SessionProcessId.make(id));
        if (row === null) return HttpServerResponse.empty({ status: 404 });
        const sees = access
          .sessionAs(signIn, row.sessionId)
          .pipe(Effect.option, Effect.map(Option.getOrNull));
        const session = yield* sees;
        if (session === null) return HttpServerResponse.empty({ status: 404 });
        const sealantSessionId = row.sealantSessionId;
        if (sealantSessionId === null) {
          // An adopted port forwards a Service Mend runs no process for: nothing is recorded.
          return HttpServerResponse.text("this process has no recorded terminal", { status: 409 });
        }
        const url = new URL(request.url, "http://mend.local");
        const from = logResumeFrom(request.headers["last-event-id"], url.searchParams.get("after"));
        if (from === null) {
          return HttpServerResponse.text("Last-Event-ID and after must be decimal sequences", {
            status: 400,
          });
        }
        const overBudget = yield* connectionRefusal(
          budgets,
          connections,
          signIn.userId,
          "log-stream",
        );
        if (overBudget !== null) return overBudget;

        const viewer = yield* access.viewerOf(signIn, session.projectId);
        // Removing the account ends the stream; the client's reconnect is then refused.
        const revoked = yield* Deferred.make<void>();
        const origin = yield* currentOrigin;
        // Read as the session's owner, and the output as its workspace's creator: a joined
        // session's processes run in another person's executor (`WorkspaceCaller`).
        const owner =
          session.ownerUserId === null
            ? ({ kind: "none" } as const)
            : ({ kind: "user", userId: session.ownerUserId } as const);
        const workspaceId = row.sealantWorkspaceId;

        // How the process ended, once its output has: the platform's session says, in one read.
        const ended = sealantProcesses.sessionStatus(workspaceId, sealantSessionId).pipe(
          Effect.map(
            (platform): ProcessLogEvent => ({
              t: "end",
              status: platform.status === "failed" ? "failed" : "exited",
              exitCode: platform.exitCode ?? null,
            }),
          ),
          // Unread, the output's end still stands: the exit code Mend recorded, if any.
          Effect.orElseSucceed(
            (): ProcessLogEvent => ({ t: "end", status: "exited", exitCode: row.exitCode }),
          ),
          Effect.provideService(SealantPrincipal, owner),
        );

        const output = Stream.unwrap(
          Effect.gen(function* () {
            yield* connections.register(
              { ...signIn, organizationId: viewer?.organizationId ?? null },
              Deferred.succeed(revoked, undefined).pipe(Effect.asVoid),
              session.id,
              "log-stream",
            );
            return sealantProcesses.sessionOutputStream(workspaceId, sealantSessionId, {
              fromSequence: from,
            });
          }).pipe(inOwnTrace("mend.process.open_log_stream", { origin })),
        ).pipe(
          Stream.map((chunk) =>
            logFrame((chunk.sequence + 1n).toString(), {
              t: "output",
              sequence: chunk.sequence.toString(),
              dataBase64: bytesToBase64(chunk.data),
            }),
          ),
          // The process ended: say how, once, and close.
          Stream.concat(Stream.fromEffect(Effect.map(ended, (end) => logFrame(undefined, end)))),
          // The platform refused the log: say so, and close; anything else ends the body without
          // `end`, so the client reconnects from its last `id:`.
          Stream.catch((error) =>
            refused(error)
              ? Stream.succeed(logFrame(undefined, { t: "unavailable", message: error.message }))
              : Stream.empty,
          ),
          Stream.provideService(SealantPrincipal, owner),
          Stream.map((frame): Outgoing => ({ _tag: "Frame", frame })),
        );
        const ticks = Stream.fromSchedule(Schedule.spaced(KEEPALIVE)).pipe(
          Stream.map((): Outgoing => ({ _tag: "Tick" })),
        );

        return sseResponse(
          Stream.merge(output, ticks, { haltStrategy: "left" }).pipe(
            Stream.interruptWhen(Deferred.await(revoked)),
            Stream.takeUntilEffect((outgoing) =>
              outgoing._tag === "Tick"
                ? Effect.map(untraced(sees), (still) => still === null)
                : Effect.succeed(false),
            ),
            Stream.map((outgoing) =>
              outgoing._tag === "Tick" ? sseComment("keepalive") : outgoing.frame,
            ),
          ),
        );
      }),
    );
  }),
).pipe(Layer.satisfiesSuccessType<never>(), Layer.satisfiesErrorType<never>());
