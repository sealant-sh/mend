import * as os from "node:os";

import { SessionId } from "@mend/domain";
import { redactUrlCredentials } from "@mend/domain/workbench";
import { checkoutPlaceOf } from "@mend/local-git/checkout-read";
import {
  checkoutOf,
  type LeftOut,
  type LocalCheckout,
  scratchParentIssue,
} from "@mend/local-git/handoff";
import { checkoutProjectOf } from "@mend/local-git/project-match";
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Effect,
  type FileSystem,
  Layer,
  Option,
  type Path,
  Schedule,
  Schema,
  type Scope,
} from "effect";
import type { HttpClient } from "effect/http";

import { CheckoutCapture } from "./capture.ts";
import { type HandoffFacts, MendApi, type MendError, type ProjectFacts } from "./mend-api.ts";
import { PendingHandoffs, type PendingRow } from "./pending.ts";
import type { RegistryError } from "./registry.ts";
import { type AcpLogin, AcpSettings } from "./settings.ts";

/** A folder Mend cannot start a session from, with the command that fixes it. */
export class FolderRefused extends Schema.TaggedError<FolderRefused>()("FolderRefused", {
  message: Schema.String,
}) {}

/** The person stopped the prompt before the folder's copy reached Mend: nothing was created. */
export class HandoffStopped extends Schema.TaggedError<HandoffStopped>()("HandoffStopped", {}) {}

/**
 * The session a stopped first prompt made, which this start did not continue because the folder
 * changed since: `stopped` with the ordinary stop, `in-use` because an agent or a turn ran in it
 * meanwhile and it was left alone, or `not-stopped` because Mend did not take the stop.
 */
export interface Superseded {
  readonly sessionId: SessionId;
  readonly outcome: "stopped" | "in-use" | "not-stopped";
}

/** What a handoff made, and what it left in the folder. */
export interface HandedOff extends HandoffFacts {
  readonly leftOut: ReadonlyArray<LeftOut>;
  /**
   * Run once the session's first turn is sent: the first prompt is over, and nothing is left for
   * a next prompt to decide. Until then a stopped prompt's session can still be superseded. Null
   * when nothing is open: no thread to record it for, or a session something already ran in.
   */
  readonly started: Effect.Effect<void> | null;
}

/** Who a handoff is for: the ACP session whose registry row records it. */
export interface HandoffAttempt {
  readonly localId: string;
  readonly cwd: string;
  /** The server as the registry names it (`registryServerOf`). */
  readonly server: string;
  readonly harness: string;
  readonly createdAt: string;
  /**
   * Record the new session the moment Mend answers, for a tool that names no thread: no next
   * process could find an unanswered attempt, so that upload is not interruptible.
   */
  readonly record: (handed: HandoffFacts) => Effect.Effect<void>;
  /** Say in the thread what became of the stopped prompt's session, before a new one is made. */
  readonly superseded: (superseded: Superseded) => Effect.Effect<void>;
}

/** How many times a stop of a superseded session is sent again when Mend does not take it. */
const STOP_RETRIES = 3;

/** A checkout and the adopted project it hands off into. */
export interface FolderProject {
  readonly checkout: LocalCheckout;
  readonly project: ProjectFacts;
}

/** A refusal reaches the tool and its chat log: a credential in a remote URL never does. */
/** The checkout `cwd` is in: paths in Mend's session are relative to its top, not to `cwd`. */
const rootOf = (cwd: string): Effect.Effect<string> =>
  // Git runs as its own process and is awaited, so finding the top never holds up reading stdin;
  // the live copy finds the checkout the same way.
  Effect.tryPromise((signal) => checkoutPlaceOf(cwd, signal)).pipe(
    Effect.map((found) => (found._tag === "checkout" ? found.top : cwd)),
    Effect.orElseSucceed(() => cwd),
  );

const refuse = (message: string) => new FolderRefused({ message: redactUrlCredentials(message) });

const sizeOf = (bytes: number): string =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;

const unreadable = (what: string) => (error: RegistryError) =>
  Effect.logWarning(`mend acp could not ${what}`, error.message);

/**
 * The refusals of a handoff that say its snapshot was not admitted: Mend refuses those only after
 * finding no handoff of the account recorded for it, so the attempt made nothing. Any other
 * failure, a refused slot, a login, a 5xx or no answer at all, may hide a session Mend made.
 */
const NOT_ADMITTED: ReadonlySet<string> = new Set([
  "not-a-handoff",
  "damaged",
  "base-unknown",
  "base-off-default-branch",
]);

const madeNothing = (error: MendError | HandoffStopped): boolean =>
  error._tag === "MendRefused" &&
  error.tag === "HandoffRefused" &&
  error.reason !== undefined &&
  NOT_ADMITTED.has(error.reason);

const make: Effect.Effect<
  FolderHandoff["Service"],
  never,
  AcpSettings | MendApi | CheckoutCapture | PendingHandoffs | Scope.Scope
> = Effect.gen(function* () {
  const settings = yield* AcpSettings;
  const mend = yield* MendApi;
  const capture = yield* CheckoutCapture;
  const pending = yield* PendingHandoffs;

  // At start-up: the attempts no thread came back for, past their time or with their bundle gone.
  yield* pending.sweep.pipe(
    Effect.catch(unreadable("sweep unanswered handoffs")),
    Effect.tapCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.logWarning("mend acp: the sweep of unanswered handoffs stopped", cause),
    ),
    Effect.forkScoped,
  );

  const projectOf = Effect.fn("FolderHandoff.projectOf")(function* (cwd: string) {
    const found = yield* Effect.sync(() => checkoutOf(cwd));
    if (found._tag !== "checkout")
      return yield* refuse(
        found._tag === "refused"
          ? `${found.message.replace(/ · run mend handoff in one · nothing was created$/, "")} · open a folder that is a git checkout of a project adopted into Mend`
          : "Reading the folder was interrupted",
      );
    const { checkout } = found;
    const projects = yield* mend.projects;
    const matched = checkoutProjectOf(projects, settings.project, checkout);
    switch (matched.kind) {
      case "project":
        return { checkout, project: matched.project };
      case "refused":
        return yield* refuse(matched.words);
      case "none":
        return yield* refuse(
          checkout.originUrl === null
            ? `No project adopted into Mend matches ${checkout.top}, and it has no origin to adopt · add an origin, then run \`mend adopt <its url>\``
            : `No project adopted into Mend matches ${checkout.top} · run \`mend adopt ${checkout.originUrl}\` in a terminal, then send this again`,
        );
    }
  });

  /** The thread's unanswered handoff into this project from this folder, if it left one. */
  const earlierOf = (folder: FolderProject, attempt: HandoffAttempt) =>
    settings.threadId === null
      ? Effect.succeed(Option.none<PendingRow>())
      : pending
          .pendingOf({ server: attempt.server, cwd: attempt.cwd, threadId: settings.threadId })
          .pipe(
            Effect.map(Option.filter((row) => row.pending.projectId === folder.project.id)),
            Effect.catch((error) =>
              unreadable("read unanswered handoffs")(error).pipe(Effect.as(Option.none())),
            ),
          );

  /** Whether an agent was ever launched in the session, or a turn sent to it: read from Mend. */
  const used = (sessionId: SessionId) =>
    Effect.all([mend.agentLaunched(sessionId), mend.turns(sessionId)], {
      concurrency: "unbounded",
    }).pipe(Effect.map(([agent, turns]) => agent || turns.length > 0));

  /**
   * Stop a superseded session the way a person would, unless something ran in it: read again
   * before each try, never assumed. A stop Mend does not take is sent again a few times, then
   * left with a warning.
   */
  const stopUnused = (sessionId: SessionId) =>
    Effect.gen(function* () {
      if (yield* used(sessionId)) return "in-use" as const;
      yield* mend.stopSession(sessionId);
      return "stopped" as const;
    }).pipe(
      Effect.retry({
        times: STOP_RETRIES,
        schedule: Schedule.spaced("1 second"),
        while: (error) => error._tag !== "MendAuthRequired",
      }),
      Effect.catch((error) =>
        Effect.logWarning(
          "mend acp could not stop the stopped prompt's session",
          error.message,
        ).pipe(Effect.annotateLogs({ sessionId }), Effect.as("not-stopped" as const)),
      ),
    );

  const handOff = Effect.fn("FolderHandoff.handOff")(function* (
    folder: FolderProject,
    attempt: HandoffAttempt,
    stop: Deferred.Deferred<void>,
  ) {
    const stopped = Effect.flatMap(Deferred.isDone(stop), (done) =>
      done ? Effect.fail(new HandoffStopped()) : Effect.void,
    );
    const stopping = Deferred.await(stop).pipe(Effect.andThen(Effect.fail(new HandoffStopped())));
    yield* stopped;
    const scratch = scratchParentIssue(os.tmpdir(), folder.checkout);
    if (scratch !== null) return yield* refuse(scratch);

    /**
     * The upload of a recorded attempt: a stop or a signal ends the wait for Mend's answer, and
     * the row, still pending, lets the next prompt finish what Mend may have made. Only writing
     * down an answer already received is never cut. An answer that says the snapshot was not
     * admitted ends the attempt; any other failure keeps it.
     */
    const journaled = (row: PendingRow, bytes: Uint8Array, hold: boolean) =>
      Effect.uninterruptibleMask((restore) =>
        restore(
          mend
            .handOff(folder.project.id, row.harness, bytes, hold)
            .pipe(Effect.raceFirst(stopping)),
        ).pipe(
          Effect.tap((handed) =>
            pending.answered(row, handed).pipe(Effect.catch(unreadable("record the session"))),
          ),
        ),
      ).pipe(Effect.tapError((error) => (madeNothing(error) ? pending.drop(row) : Effect.void)));

    const found = yield* earlierOf(folder, attempt);
    const earlier = Option.isSome(found)
      ? Option.some(
          yield* pending
            .adopt(found.value, attempt.localId)
            .pipe(
              Effect.catch((error) =>
                unreadable("carry the handoff on")(error).pipe(Effect.as(found.value)),
              ),
            ),
        )
      : Option.none<PendingRow>();
    /** The kept copy; none when it is gone. Unreadable, the prompt fails and the copy is kept. */
    const keptOf = (row: PendingRow) =>
      pending
        .bundleOf(row)
        .pipe(
          Effect.mapError(() =>
            refuse(
              "The copy of this folder kept from the stopped prompt could not be read · send the prompt again",
            ),
          ),
        );
    const started = pending.settle(attempt.localId);

    // Mend answered the stopped prompt, and something ran in its session since: it is the
    // thread's session, as it is.
    if (
      Option.isSome(earlier) &&
      earlier.value.sessionId !== null &&
      (yield* used(SessionId.make(earlier.value.sessionId)))
    ) {
      const kept = yield* keptOf(earlier.value);
      if (Option.isSome(kept)) {
        const handed = yield* journaled(earlier.value, kept.value, false);
        yield* started;
        return {
          ...handed,
          leftOut: earlier.value.pending.leftOut ?? [],
          started: null,
        } satisfies HandedOff;
      }
    }

    const terms = yield* mend.handoffTerms(folder.project.id);
    // Cut at the earlier attempt's time: a folder unchanged since is the same snapshot again.
    const cutAt = Option.isSome(earlier)
      ? earlier.value.pending.cutAt
      : new Date(yield* Clock.currentTimeMillis).toISOString();
    const { bundle, snapshot, leftOut } = yield* capture
      .capture({
        checkout: folder.checkout.top,
        defaultBranch: folder.project.defaultBranch,
        maxFileBytes: terms.fileBytes,
        cutAt,
      })
      .pipe(
        Effect.mapError((refused) => refuse(refused.message)),
        // A stop ends the copy where it is: its child and git are killed, its folder removed.
        Effect.raceFirst(stopping),
      );
    if (bundle.byteLength > terms.bundleBytes)
      return yield* refuse(
        `The folder's handoff is ${sizeOf(bundle.byteLength)}, over this server's ${sizeOf(terms.bundleBytes)} limit (MEND_BUDGET_BUNDLE_BYTES) · nothing was created`,
      );
    yield* stopped;

    if (Option.isSome(earlier)) {
      // The same snapshot: Mend answers with the session the stopped prompt made, or makes it.
      if (earlier.value.pending.snapshot === snapshot) {
        const handed = yield* journaled(earlier.value, bundle, true);
        return { ...handed, leftOut, started } satisfies HandedOff;
      }
      yield* supersede(folder, earlier.value, attempt, stopping, keptOf);
      yield* stopped;
    }

    if (settings.threadId === null)
      return yield* mend.handOff(folder.project.id, attempt.harness, bundle).pipe(
        Effect.tap(attempt.record),
        // With no row to finish it, a process stopped while Mend makes the session still records it.
        Effect.uninterruptible,
        Effect.map((handed): HandedOff => ({ ...handed, leftOut, started: null })),
      );
    // Recorded before the upload, so a process killed while Mend makes the session, or stopped
    // before its first turn, leaves its thread's next prompt the attempt to finish.
    const begun = yield* pending
      .begin(
        {
          localId: attempt.localId,
          sessionId: null,
          worktreeId: null,
          server: attempt.server,
          cwd: attempt.cwd,
          threadId: settings.threadId,
          client: settings.client,
          harness: attempt.harness,
          createdAt: attempt.createdAt,
          updatedAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
        },
        { projectId: folder.project.id, cutAt, snapshot, leftOut },
        bundle,
      )
      .pipe(Effect.catch((error) => unreadable("record the handoff")(error).pipe(Effect.as(null))));
    if (begun === null)
      // Without the record, the start goes on as it did before there was one.
      return yield* mend.handOff(folder.project.id, attempt.harness, bundle).pipe(
        Effect.tap(attempt.record),
        Effect.uninterruptible,
        Effect.map((handed): HandedOff => ({ ...handed, leftOut, started: null })),
      );
    // The last moment a stop leaves nothing behind.
    yield* stopped.pipe(Effect.onError(() => pending.drop(begun)));
    const handed = yield* journaled(begun, bundle, true);
    return { ...handed, leftOut, started } satisfies HandedOff;
  });

  /**
   * The folder changed since the stopped prompt's copy. Its session, learned from the row or by
   * sending the kept bundle again unheld (the one session Mend made, or none), is stopped if
   * nothing ran in it, and the thread is told, all before a new session is made. A bundle that is
   * gone, or a snapshot Mend did not admit, made nothing.
   */
  const supersede = (
    folder: FolderProject,
    earlier: PendingRow,
    attempt: HandoffAttempt,
    stopping: Effect.Effect<never, HandoffStopped>,
    keptOf: (row: PendingRow) => Effect.Effect<Option.Option<Uint8Array>, FolderRefused>,
  ) =>
    Effect.gen(function* () {
      let sessionId = earlier.sessionId === null ? null : SessionId.make(earlier.sessionId);
      if (sessionId === null) {
        const kept = yield* keptOf(earlier);
        const resolved = Option.isNone(kept)
          ? null
          : yield* Effect.uninterruptibleMask((restore) =>
              restore(
                mend
                  .handOff(folder.project.id, earlier.harness, kept.value, false)
                  .pipe(Effect.raceFirst(stopping)),
              ).pipe(
                Effect.tap((handed) =>
                  pending
                    .answered(earlier, handed)
                    .pipe(Effect.catch(unreadable("record the session"))),
                ),
              ),
            ).pipe(Effect.catchIf(madeNothing, () => Effect.succeed(null)));
        sessionId = resolved === null ? null : resolved.sessionId;
      }
      if (sessionId !== null) {
        const outcome = yield* stopUnused(sessionId);
        yield* attempt.superseded({ sessionId, outcome });
      }
      yield* pending.drop(earlier);
    });

  return FolderHandoff.of({ projectOf, handOff, rootOf });
});

/**
 * The tool's folder as Mend takes it: the adopted project it is a checkout of, and a copy of its
 * branch, with its uncommitted and untracked files, handed off into a new session held with no
 * agent (`mend handoff`, ADR 0005). The checkout's index and refs are never touched.
 */
export class FolderHandoff extends Context.Service<
  FolderHandoff,
  {
    readonly projectOf: (cwd: string) => Effect.Effect<FolderProject, FolderRefused | MendError>;
    /** The top of the checkout `cwd` is in; `cwd` itself when it is in none. */
    readonly rootOf: (cwd: string) => Effect.Effect<string>;
    /**
     * `stop` done before the upload starts: `HandoffStopped`, and nothing reaches Mend. A thread
     * whose earlier first prompt was killed mid-upload finishes that attempt: the same snapshot
     * when the folder is unchanged, or a new one when it changed, with the earlier session
     * stopped (`superseded`).
     */
    readonly handOff: (
      folder: FolderProject,
      attempt: HandoffAttempt,
      stop: Deferred.Deferred<void>,
    ) => Effect.Effect<HandedOff, FolderRefused | HandoffStopped | MendError>;
  }
>()("@mend/acp/FolderHandoff") {
  static readonly layerNoDeps: Layer.Layer<
    FolderHandoff,
    never,
    AcpSettings | MendApi | CheckoutCapture | PendingHandoffs
  > = Layer.effect(FolderHandoff, make);

  /** The capture is the CLI's to choose: it knows how to start `mend acp capture-checkout`. */
  static readonly layer: Layer.Layer<
    FolderHandoff,
    never,
    | AcpSettings
    | AcpLogin
    | HttpClient.HttpClient
    | CheckoutCapture
    | FileSystem.FileSystem
    | Path.Path
  > = FolderHandoff.layerNoDeps.pipe(
    Layer.provide(Layer.mergeAll(MendApi.layer, PendingHandoffs.layer)),
  );
}
