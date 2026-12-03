import type { SealantPlatformError } from "@mend/sealant";
import type {
  AttachedSession,
  SessionAttachError,
  SessionEndedError,
  SessionOutputChunk,
} from "@sealant/sdk/effect";
import { Deferred, Duration, Effect, Exit, Option, Random, Scope, Stream } from "effect";

/**
 * What sealant says of a session while Mend cannot attach to it: still `running` (or starting),
 * `ended` (it exited, or sealant no longer knows it), or `unknown` when sealant did not answer.
 */
export type PipeStatus = "running" | "ended" | "unknown";

/** The close code sealant ends an attach socket with once its credential no longer stands. */
const POLICY_VIOLATION = 1008;

/** The first wait before attaching again, doubled each attempt up to `REATTACH_MAX`. */
export const REATTACH_FIRST = Duration.millis(500);
const REATTACH_MAX = Duration.seconds(10);

/**
 * The agent's stdio over attachments to its `pipe` session, opened again from the next record
 * whenever one fails for a reason that can pass: Mend's reader fell more than the SDK holds behind
 * (a long replay), or sealant was away longer than the SDK's own reconnects last. Each record
 * still reaches the reader once, in order: the next attachment starts at the record after the
 * last one taken. Before, either failure ended the output, and the host cancelled the agent's
 * turns and left the agent running with nothing hosting it (SLNT-1478).
 */
export interface ResumableAttachment {
  /**
   * Output records from sequence 0, across attachments. Ends when the session ends, or when sealant
   * says the session is gone while Mend could not attach. Fails only for what attaching again
   * cannot change: a revoked credential, a refused attach.
   */
  readonly output: Stream.Stream<SessionOutputChunk, SessionAttachError | SealantPlatformError>;
  /** stdin; while an attachment is being opened again it waits for it. */
  readonly write: (
    bytes: Uint8Array,
  ) => Effect.Effect<void, SessionEndedError | SessionAttachError>;
  /** The first attachment's `replayTarget`: where a rehydrate's replay ends. */
  readonly replayTarget: Effect.Effect<Option.Option<bigint>>;
}

/**
 * An attach failure no later attach can change: a revoked credential, or one sealant refused. The
 * SDK names a revoked credential `revoked`; a first socket closed 1008 before it opened is the
 * same refusal, named `initial-connect`.
 */
const permanent = (error: SessionAttachError | SealantPlatformError): boolean =>
  error._tag === "SessionAttachError"
    ? error.reason === "revoked" || error.closeCode === POLICY_VIOLATION
    : error.status === 401 || error.status === 403;

const reattachDelay = (attempt: number): Effect.Effect<Duration.Duration> =>
  Effect.map(Random.nextBetween(0.8, 1.2), (factor) =>
    Duration.times(
      Duration.min(Duration.times(REATTACH_FIRST, 2 ** Math.min(attempt, 16)), REATTACH_MAX),
      factor,
    ),
  );

/**
 * Opens the first attachment at sequence 0 in a scope of its own under `scope`; each later one
 * replaces it there. `stopped` says the process is being stopped: a failure then ends the output
 * instead of attaching again.
 */
export const openResumableAttachment = (options: {
  readonly scope: Scope.Scope;
  readonly open: (
    fromSequence: bigint,
  ) => Effect.Effect<AttachedSession, SessionAttachError | SealantPlatformError, Scope.Scope>;
  readonly status: Effect.Effect<PipeStatus>;
  readonly stopped: () => boolean;
  readonly about: Readonly<Record<string, string>>;
}): Effect.Effect<ResumableAttachment, SessionAttachError | SealantPlatformError> =>
  Effect.gen(function* () {
    interface Attachment {
      readonly session: AttachedSession;
      readonly close: Effect.Effect<void>;
    }
    const attachFrom = (fromSequence: bigint) =>
      Effect.gen(function* () {
        const own = yield* Scope.fork(options.scope, "sequential");
        const close = Scope.close(own, Exit.void);
        const session = yield* options.open(fromSequence).pipe(
          Scope.provide(own),
          Effect.onError(() => close),
        );
        return { session, close } satisfies Attachment;
      });
    const first = yield* attachFrom(0n);
    let current: Attachment = first;
    // The next record not yet taken from sealant: where the next attachment starts.
    let next = 0n;
    // Set while an attachment is being opened again: a write waits for it.
    let reopening: Deferred.Deferred<void> | null = null;

    /** Attaches again from `next` until it can, or until sealant says the session is gone. */
    const reattach = (failure: SessionAttachError) =>
      Effect.gen(function* () {
        const reopened = yield* Deferred.make<void>();
        reopening = reopened;
        yield* Effect.logWarning(
          "protocol host: the agent's output attachment failed · attaching again from the next record",
        ).pipe(
          Effect.annotateLogs({ ...options.about, from: String(next), reason: failure.message }),
        );
        // An attachment whose reader fell behind still holds its socket: one socket at a time.
        yield* current.close;
        return yield* Effect.gen(function* () {
          for (let attempt = 0; ; attempt += 1) {
            if (options.stopped()) return Option.none<Attachment>();
            yield* Effect.sleep(yield* reattachDelay(attempt));
            if (options.stopped()) return Option.none<Attachment>();
            const opened = yield* Effect.result(attachFrom(next));
            if (opened._tag === "Success") {
              current = opened.success;
              yield* Effect.logInfo("protocol host: the agent's output is attached again").pipe(
                Effect.annotateLogs({
                  ...options.about,
                  from: String(next),
                  attempts: attempt + 1,
                }),
              );
              return Option.some(opened.success);
            }
            if (permanent(opened.failure)) return yield* Effect.fail(opened.failure);
            // Sealant answering that the session ended is an end; one that does not answer, or
            // says it still runs, is tried again: the agent may be working all along.
            if ((yield* options.status) === "ended") {
              yield* Effect.logWarning(
                "protocol host: the agent's session ended while its output was detached",
              ).pipe(Effect.annotateLogs(options.about));
              return Option.none<Attachment>();
            }
          }
        }).pipe(
          Effect.ensuring(
            Effect.suspend(() => {
              if (reopening === reopened) reopening = null;
              return Deferred.succeed(reopened, undefined);
            }),
          ),
        );
      });

    const outputOf = (
      attachment: Attachment,
    ): Stream.Stream<SessionOutputChunk, SessionAttachError | SealantPlatformError> =>
      attachment.session.output.pipe(
        Stream.tap((chunk) =>
          Effect.sync(() => {
            if (chunk.sequence >= next) next = chunk.sequence + 1n;
          }),
        ),
        Stream.catch((error) =>
          permanent(error) || options.stopped()
            ? Stream.fail(error)
            : Stream.unwrap(
                reattach(error).pipe(
                  Effect.map(
                    Option.match({
                      onNone: () => Stream.empty,
                      onSome: (again) => outputOf(again),
                    }),
                  ),
                ),
              ),
        ),
      );

    return {
      output: outputOf(first),
      write: (bytes) =>
        Effect.suspend(() => (reopening === null ? Effect.void : Deferred.await(reopening))).pipe(
          Effect.andThen(Effect.suspend(() => current.session.write(bytes))),
        ),
      replayTarget: first.session.replayTarget,
    } satisfies ResumableAttachment;
  });
