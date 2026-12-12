import {
  type ConversationCursor,
  ConversationEvent,
  formatConversationCursor,
  parseConversationCursor,
} from "@mend/api-contracts/conversation-events";
import { Auth } from "@mend/auth";
import { isTransientStorageFailure } from "@mend/db";
import { SessionId } from "@mend/domain";
import { type ConversationFrame, SessionScopeRegistry } from "@mend/sessions";
import { currentOrigin, inOwnTrace, untraced } from "@mend/telemetry";
import { Cause, Deferred, Effect, Option, Schedule, Schema, Stream, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";

import { ProjectAccess, signInOf } from "../access.ts";
import { Budgets } from "../budgets.ts";
import { ConnectionRegistry } from "../connections.ts";
import { connectionRefusal } from "../socket-budgets.ts";
import { sseComment, sseFrame, sseResponse } from "./sse.ts";

/**
 * How often an idle conversation stream says it is still there, and checks the caller may still
 * see the session: a project made private, or a member removed from it, ends the stream by then.
 */
const KEEPALIVE = "20 seconds";

const encodeEvent = Schema.encodeEffect(Schema.fromJsonString(ConversationEvent));

/**
 * Where the client asks to carry on from: `Last-Event-ID` (what a reconnect sends), else
 * `?after=`. A value that is no cursor stands for one the feed no longer keeps, so it reads as
 * `expired`, never as a first connection.
 */
const resumeFrom = (lastEventId: string | undefined, after: string | null) => {
  const text = lastEventId ?? after;
  if (text === null || text === "") return null;
  const cursor: ConversationCursor = parseConversationCursor(text) ?? { epoch: "", seq: 0 };
  return cursor;
};

type Outgoing =
  | { readonly _tag: "Frame"; readonly frame: ConversationFrame }
  | { readonly _tag: "Tick" };

/**
 * One session's conversation as it happens, over SSE (`ConversationEvent` in the API contract):
 * the words an agent streams, each once, from this process's memory, and items as they are
 * stored. A client opens it beside the conversation it read through the API and reconnects with
 * `Last-Event-ID`; when the server no longer has what it missed, the stream says `resync` and the
 * client reads the conversation again.
 *
 * Whoever may read the conversation may watch it (`ProjectAccess`); a session the caller cannot
 * see answers 404, exactly like a missing one. Storage that does not answer that check is no
 * refusal: opening answers 500, which a client retries, and the keepalive's check asks again on
 * the next tick rather than ending a stream the caller may still watch. The stream holds the
 * session's scope while it is open, so the feed it watches stays the one the session's process
 * publishes to.
 *
 * A server split into an API and a worker process (`MEND_MODE`) streams words only from the
 * process that runs the agent. Every stored item still reaches clients through
 * `agent-conversation` on `GET /api/events`.
 */
export const ConversationStreamRoutes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const auth = yield* Auth;
    const access = yield* ProjectAccess;
    const scopes = yield* SessionScopeRegistry;
    const connections = yield* ConnectionRegistry;
    const budgets = yield* Budgets;

    yield* router.add("GET", "/api/sessions/:id/stream", (request) =>
      Effect.gen(function* () {
        const headers = new Headers(Object.entries(request.headers));
        const signedIn = yield* auth.getSession(headers);
        if (Option.isNone(signedIn)) return HttpServerResponse.empty({ status: 401 });
        const signIn = signInOf(signedIn.value);
        const id = (yield* HttpRouter.params).id;
        if (id === undefined) return HttpServerResponse.empty({ status: 404 });
        const sessionId = SessionId.make(id);
        // Only a refusal reads as not seeing it: storage that fails is a defect, never `None`.
        const read = access.sessionAs(signIn, sessionId).pipe(Effect.option);
        const session = yield* read;
        if (Option.isNone(session)) return HttpServerResponse.empty({ status: 404 });
        const stillSees = untraced(read).pipe(
          Effect.map(Option.isSome),
          Effect.catchCause((cause) =>
            !Cause.hasInterruptsOnly(cause) && isTransientStorageFailure(cause)
              ? Effect.logWarning(
                  "conversation stream: storage did not answer the keepalive's access check · checking again next tick",
                ).pipe(Effect.annotateLogs({ sessionId }), Effect.as(true))
              : Effect.failCause(cause),
          ),
        );
        const overBudget = yield* connectionRefusal(
          budgets,
          connections,
          signIn.userId,
          "conversation-stream",
        );
        if (overBudget !== null) return overBudget;

        const url = new URL(request.url, "http://mend.local");
        const after = resumeFrom(request.headers["last-event-id"], url.searchParams.get("after"));
        const viewer = yield* access.viewerOf(signIn, session.value.projectId);
        // Removing the account ends the stream; the client's reconnect is then refused.
        const revoked = yield* Deferred.make<void>();
        const origin = yield* currentOrigin;

        const frames = Stream.unwrap(
          Effect.gen(function* () {
            yield* connections.register(
              { ...signIn, organizationId: viewer?.organizationId ?? null },
              Deferred.succeed(revoked, undefined).pipe(Effect.asVoid),
              sessionId,
              "conversation-stream",
            );
            return scopes.conversation(sessionId, after);
          }).pipe(inOwnTrace("mend.session.open_conversation_stream", { origin })),
        ).pipe(Stream.map((frame): Outgoing => ({ _tag: "Frame", frame })));
        const ticks = Stream.fromSchedule(Schedule.spaced(KEEPALIVE)).pipe(
          Stream.map((): Outgoing => ({ _tag: "Tick" })),
        );

        return sseResponse(
          Stream.merge(frames, ticks).pipe(
            Stream.interruptWhen(Deferred.await(revoked)),
            Stream.takeUntilEffect((outgoing) =>
              outgoing._tag === "Tick"
                ? Effect.map(stillSees, (still) => !still)
                : Effect.succeed(false),
            ),
            Stream.mapEffect((outgoing) =>
              outgoing._tag === "Tick"
                ? Effect.succeed(sseComment("keepalive"))
                : encodeEvent(outgoing.frame.event).pipe(
                    Effect.orDie,
                    Effect.map((data) =>
                      sseFrame(formatConversationCursor(outgoing.frame.cursor), data),
                    ),
                  ),
            ),
          ),
        );
      }),
    );
  }),
).pipe(Layer.satisfiesSuccessType<never>(), Layer.satisfiesErrorType<never>());
