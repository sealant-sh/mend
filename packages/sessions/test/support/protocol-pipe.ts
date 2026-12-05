import type { InteractiveSession } from "@sealant/sdk";
import { type AttachedSession, SessionAttachError, SessionEndedError } from "@sealant/sdk/effect";
import { Deferred, Effect, Option, Stream } from "effect";

import type { ProtocolPipe } from "../../src/protocol-host/shared.ts";
import type { PipeStatus } from "../../src/resumable-attachment.ts";

/** What a test pipe saw of its attachments: how many opened, and how many the host released. */
export interface PipeAttachments {
  opened: number;
  released: number;
  /** The sequence each attachment asked to start at, in order. */
  from?: Array<bigint>;
}

const attachFailure = (sessionId: string, cause: unknown) =>
  cause instanceof SessionEndedError || cause instanceof SessionAttachError
    ? cause
    : new SessionAttachError({
        sessionId,
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      });

/**
 * A test peer's `InteractiveSession` as the host attaches to it: its output replayed from the
 * attachment's sequence, writes sent to it, and `close` hanging it up. The attachment ends with the
 * scope the host holds it in, which `attachments` counts. `replayTarget`, when given, is the journal's
 * next sequence as the platform would report it on attach; without it the pipe acts as a sealant
 * that sends no boundary: `replayTarget` reads none once output arrives, and never settles for an
 * idle session, as the SDK's does. `status` is what sealant says of the session meanwhile.
 */
export const pipeOf = (
  session: InteractiveSession,
  attachments: PipeAttachments = { opened: 0, released: 0 },
  replayTarget?: bigint,
  status: Effect.Effect<PipeStatus> = Effect.succeed("running"),
): ProtocolPipe => ({
  sessionId: session.id,
  attach: (fromSequence) =>
    Effect.gen(function* () {
      const abort = new AbortController();
      attachments.opened += 1;
      attachments.from?.push(fromSequence);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          attachments.released += 1;
          abort.abort();
        }),
      );
      const noBoundary = yield* Deferred.make<Option.Option<bigint>>();
      const attached: AttachedSession = {
        sessionId: session.id,
        replayTarget:
          replayTarget === undefined
            ? Deferred.await(noBoundary)
            : Effect.succeed(Option.some(replayTarget)),
        output: Stream.fromAsyncIterable(
          session.output({ from: fromSequence, signal: abort.signal }),
          (cause) =>
            cause instanceof SessionAttachError
              ? cause
              : new SessionAttachError({ sessionId: session.id, message: String(cause), cause }),
        ).pipe(Stream.tap(() => Deferred.succeed(noBoundary, Option.none()))),
        write: (data) =>
          Effect.tryPromise({
            try: () => session.send(data),
            catch: (cause) => attachFailure(session.id, cause),
          }),
        resize: () => Effect.void,
        signal: () => Effect.void,
        exit: Effect.never,
      };
      return attached;
    }),
  close: Effect.promise(() => session.close()).pipe(Effect.ignore),
  status,
});
