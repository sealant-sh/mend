import {
  Cause,
  Clock,
  Config,
  Context,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Path,
  Queue,
  Ref,
  Schedule,
  Scope,
  Stream,
} from "effect";

import { AcpSettings } from "../settings.ts";
import { type AttachedHow, chooseFolder, type MirrorAttachment } from "./choose.ts";
import { runPass } from "./reconcile.ts";
import { type MirrorReport, MirrorReports, reportKey } from "./report.ts";
import { MirrorSource, type SourceEvent } from "./source.ts";
import type { MirrorState } from "./state.ts";
import { type Folding, foldingOf, type StateDir } from "./store.ts";

/**
 * The live copy of `mend acp` (ADR 0029, "The live copy"): for each session a tool drives from a
 * folder that may take it, the folder is kept equal to the session's files, a few seconds behind,
 * one way. Passes run one at a time per folder; a trigger during a pass runs exactly one more.
 */

/** What happens to the sessions `mend acp` drives, as the copy follows them. */
export type MirrorSignal =
  | ({ readonly _tag: "Attached" } & MirrorAttachment)
  | { readonly _tag: "TurnStarted"; readonly localId: string }
  | { readonly _tag: "TurnEnded"; readonly localId: string }
  | { readonly _tag: "Resynced"; readonly localId: string };

export type { AttachedHow, MirrorAttachment };

/** The largest file the copy writes; `MEND_ACP_FILE_BYTES` changes it. */
export const DEFAULT_FILE_BYTES = 64 * 1024 * 1024;

/** How often a pass runs while a turn runs, beside the capture events. */
const TURN_TICK = "15 seconds";

/** One folder being copied. */
interface Folder {
  readonly localId: string;
  readonly sessionId: string;
  readonly worktreeId: string;
  readonly top: string;
  readonly dir: StateDir;
  readonly folding: Folding;
  readonly scope: Scope.Closeable;
  /** Holds at most one waiting trigger: a trigger during a pass runs exactly one more. */
  readonly wake: Queue.Queue<void>;
  readonly turnRunning: Ref.Ref<boolean>;
  readonly state: Ref.Ref<MirrorState>;
  /** Passes that failed in a row, for the wait before the next. */
  readonly failures: Ref.Ref<number>;
  readonly retryPending: Ref.Ref<boolean>;
  readonly stopped: Ref.Ref<boolean>;
}

const wake = (folder: Folder): Effect.Effect<void> =>
  Queue.offer(folder.wake, undefined).pipe(Effect.asVoid);

const stampOf = (millis: number): string => new Date(millis).toISOString().replace(/:/g, "-");

const logUnlessInterrupted = (message: string) => (cause: Cause.Cause<unknown>) =>
  Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logError(message, cause);

const make: Effect.Effect<
  Mirror["Service"],
  Config.ConfigError,
  AcpSettings | MirrorSource | MirrorReports | FileSystem.FileSystem | Path.Path | Scope.Scope
> = Effect.gen(function* () {
  const source = yield* MirrorSource;
  const reports = yield* MirrorReports;
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const lifetime = yield* Effect.scope;
  // False under `--no-mirror`: every folder gets chat only, and nothing is said about it.
  const enabled = (yield* AcpSettings).mirror;
  const fileBytes = yield* Config.Int("MEND_ACP_FILE_BYTES").pipe(
    Config.withDefault(DEFAULT_FILE_BYTES),
  );
  const services = Context.make(FileSystem.FileSystem, fs).pipe(
    Context.add(Path.Path, paths),
    Context.add(MirrorSource, source),
  );

  const folders = new Map<string, Folder>();
  /** What each local session was told already, by report key. */
  const said = new Map<string, Set<string>>();
  const events = yield* Ref.make(false);

  const say = (localId: string, list: ReadonlyArray<MirrorReport>) =>
    Effect.suspend(() => {
      const keys = said.get(localId) ?? new Set<string>();
      said.set(localId, keys);
      const fresh = list.filter((report) => {
        const key = reportKey(report);
        if (keys.has(key)) return false;
        keys.add(key);
        return true;
      });
      return fresh.length === 0 ? Effect.void : reports.report(localId, fresh);
    });

  /** Runs another pass after a wait that grows with failures in a row: 1 s, doubling, up to a minute. */
  const wakeLater = (folder: Folder) =>
    Effect.gen(function* () {
      if (yield* Ref.getAndSet(folder.retryPending, true)) return;
      const failures = yield* Ref.get(folder.failures);
      const seconds = Math.min(60, 2 ** Math.min(Math.max(failures - 1, 0), 6));
      yield* Effect.sleep(`${seconds} seconds`).pipe(
        Effect.andThen(Ref.set(folder.retryPending, false)),
        Effect.andThen(wake(folder)),
        Effect.tapCause(logUnlessInterrupted("mirror: a delayed pass could not be scheduled")),
        Effect.forkIn(folder.scope),
      );
    });

  const onEvent = (event: SourceEvent) =>
    Effect.forEach(
      [...folders.values()].filter(
        (folder) => event._tag === "Resync" || folder.worktreeId === event.worktreeId,
      ),
      wake,
      { discard: true },
    );

  /** One `GET /api/events` for every folder, opened when the first folder starts copying. */
  const followEvents = Effect.gen(function* () {
    if (yield* Ref.getAndSet(events, true)) return;
    yield* source.events.pipe(
      Stream.runForEach(onEvent),
      // It reconnects by itself; it ends only when Mend refuses it. Open it again after a while.
      Effect.tapError((error) => Effect.logWarning("mirror: the event stream stopped", error)),
      Effect.retry(Schedule.spaced("30 seconds")),
      Effect.tapCause(logUnlessInterrupted("mirror: the event stream ended")),
      Effect.forkIn(lifetime),
    );
  });

  /** One pass for one folder. Never fails: what went wrong is logged, said once, and retried. */
  const passOnce = Effect.fn("Mirror.pass")(function* (folder: Folder) {
    if (yield* Ref.get(folder.stopped)) return;
    const state = yield* Ref.get(folder.state);
    const listing = yield* source.changedFiles(folder.worktreeId, state.from).pipe(
      Effect.map((value) => ({ _tag: "Listing", value }) as const),
      Effect.catchTags({
        NoCaptureYet: () => Effect.succeed({ _tag: "Wait" } as const),
        WorktreeGone: () => Effect.succeed({ _tag: "Gone" } as const),
        SourceUnavailable: (error) => Effect.succeed({ _tag: "Unavailable", error } as const),
      }),
    );
    switch (listing._tag) {
      case "Wait":
        return;
      case "Gone":
        yield* Ref.set(folder.stopped, true);
        yield* say(folder.localId, [{ _tag: "ChatOnly", reason: { _tag: "WorktreeGone" } }]);
        // The copy of this folder ends: its scope closes, which lets go of the lock and stops
        // its loop and ticker. That is this very fiber's scope, so it closes from outside it.
        return yield* Effect.suspend(() =>
          folders.get(folder.localId) === folder ? stop(folder.localId) : Effect.void,
        ).pipe(
          Effect.tapCause(logUnlessInterrupted("mirror: a gone worktree's copy could not stop")),
          Effect.forkIn(lifetime),
          Effect.asVoid,
        );
      case "Unavailable":
        yield* Effect.logWarning("mirror: the listing could not be read", listing.error);
        yield* Ref.update(folder.failures, (n) => n + 1);
        return yield* wakeLater(folder);
    }
    const stamp = stampOf(yield* Clock.currentTimeMillis);
    const outcome = yield* runPass(
      {
        top: folder.top,
        dir: folder.dir,
        worktreeId: folder.worktreeId,
        fileBytes,
        folding: folder.folding,
        stamp,
      },
      state,
      listing.value,
    ).pipe(
      Effect.map((value) => ({ _tag: "Done", value }) as const),
      Effect.catchTags({
        SourceUnavailable: (error) => Effect.succeed({ _tag: "Unavailable", error } as const),
        PlatformError: (error) => Effect.succeed({ _tag: "Failed", error } as const),
        CheckoutUnreadable: (error) => Effect.succeed({ _tag: "Failed", error } as const),
      }),
    );
    switch (outcome._tag) {
      case "Done":
        yield* Ref.set(folder.state, outcome.value.state);
        yield* Ref.set(folder.failures, 0);
        yield* say(folder.localId, outcome.value.reports);
        if (outcome.value.incomplete) yield* wakeLater(folder);
        return;
      case "Unavailable":
        yield* Effect.logWarning("mirror: a pass could not reach Mend", outcome.error);
        break;
      case "Failed":
        yield* Effect.logWarning("mirror: a pass could not write", outcome.error);
        yield* say(folder.localId, [{ _tag: "Failing", cause: outcome.error.message }]);
        break;
    }
    // The pass saved what it did; the state on disk is the one to go on from.
    yield* Ref.update(folder.failures, (n) => n + 1);
    yield* wakeLater(folder);
  });

  const stop = (localId: string) =>
    Effect.suspend(() => {
      const folder = folders.get(localId);
      if (folder === undefined) return Effect.void;
      folders.delete(localId);
      return Scope.close(folder.scope, Exit.void);
    });

  const attach = Effect.fn("Mirror.attach")(function* (attachment: MirrorAttachment) {
    const held = folders.get(attachment.localId);
    if (held !== undefined && held.sessionId === attachment.sessionId) return yield* wake(held);
    yield* stop(attachment.localId);

    const scope = yield* Scope.fork(lifetime);
    const stamp = stampOf(yield* Clock.currentTimeMillis);
    const choice = yield* chooseFolder(attachment, { enabled, stamp }).pipe(
      Effect.provideService(Scope.Scope, scope),
      Effect.provideContext(services),
    );
    if (choice._tag === "ChatOnly") {
      yield* Scope.close(scope, Exit.void);
      if (choice.reason !== null)
        yield* say(attachment.localId, [{ _tag: "ChatOnly", reason: choice.reason }]);
      return;
    }
    // A probe that cannot run takes the cautious answer: names that may be one file are kept apart.
    const folding = yield* foldingOf(choice.dir).pipe(
      Effect.provideContext(services),
      Effect.orElseSucceed((): Folding => ({ case: true, unicode: true })),
    );
    const folder: Folder = {
      localId: attachment.localId,
      sessionId: attachment.sessionId,
      worktreeId: choice.worktreeId,
      top: choice.top,
      dir: choice.dir,
      folding,
      scope,
      wake: yield* Queue.dropping<void>(1),
      turnRunning: yield* Ref.make(false),
      state: yield* Ref.make(choice.state),
      failures: yield* Ref.make(0),
      retryPending: yield* Ref.make(false),
      stopped: yield* Ref.make(false),
    };
    folders.set(attachment.localId, folder);

    yield* Queue.take(folder.wake).pipe(
      Effect.andThen(passOnce(folder).pipe(Effect.provideContext(services))),
      Effect.forever,
      Effect.tapCause(logUnlessInterrupted("mirror: a folder's copy stopped")),
      Effect.forkIn(scope),
    );
    yield* Ref.get(folder.turnRunning).pipe(
      Effect.flatMap((running) => (running ? wake(folder) : Effect.void)),
      Effect.repeat(Schedule.spaced(TURN_TICK)),
      Effect.tapCause(logUnlessInterrupted("mirror: a folder's turn ticker stopped")),
      Effect.forkIn(scope),
    );
    yield* followEvents;
    yield* wake(folder);
  });

  const onFolder = (localId: string, f: (folder: Folder) => Effect.Effect<void>) =>
    Effect.suspend(() => {
      const folder = folders.get(localId);
      return folder === undefined ? Effect.void : f(folder);
    });

  const handle = (signal: MirrorSignal): Effect.Effect<void> => {
    switch (signal._tag) {
      case "Attached":
        return attach(signal);
      case "TurnStarted":
        return onFolder(signal.localId, (folder) => Ref.set(folder.turnRunning, true));
      case "TurnEnded":
        return onFolder(signal.localId, (folder) =>
          Ref.set(folder.turnRunning, false).pipe(Effect.andThen(wake(folder))),
        );
      case "Resynced":
        return onFolder(signal.localId, wake);
    }
  };

  return Mirror.of({ handle, stop });
});

/**
 * Follows the sessions `mend acp` drives and keeps each one's folder equal to its files. When the
 * layer's scope closes, every pass stops where it is, saves what it did, and lets go of its
 * folder's lock; the files stay.
 */
export class Mirror extends Context.Service<
  Mirror,
  {
    /** Acts on one signal of the session bridge. */
    readonly handle: (signal: MirrorSignal) => Effect.Effect<void>;
    /** Stops copying for one local session; its files stay. */
    readonly stop: (localId: string) => Effect.Effect<void>;
  }
>()("@mend/acp/mirror/Mirror") {
  static readonly layer: Layer.Layer<
    Mirror,
    Config.ConfigError,
    AcpSettings | MirrorSource | MirrorReports | FileSystem.FileSystem | Path.Path
  > = Layer.effect(Mirror, make);
}
