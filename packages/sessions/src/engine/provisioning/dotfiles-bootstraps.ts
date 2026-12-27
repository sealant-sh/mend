import type { WorktreesRepo } from "@mend/db";
import {
  SessionLaunchRecordsRepo,
  type OrganizationSettingsRepo,
  type SessionChannelTokensRepo,
  type UserGitAuthorRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionExecutorsRepo,
  type SessionListsRepo,
  type SessionsRepo,
  type SessionLifecycleRepo,
} from "@mend/db";
import type { SessionId } from "@mend/domain";
import { makeKeyedLocks } from "@mend/domain/keyed-locks";
import type { SessionDotfiles } from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  forkSealantBackground,
  SealantPlatformError,
  type DotfilesBootstrap,
  type DotfilesApplied,
  type WorkspaceRef,
  type SealantPlatformServices,
} from "@mend/sealant";
import { type DeploymentConfig } from "@mend/store";
import { catchUnlessInterrupted } from "@mend/telemetry";
import { Effect, Cause, Exit, Option, Duration, Fiber, Context, Layer, type Scope } from "effect";

import type { CaptureDrainPolicy, CaptureRuntime } from "../../capture-runtime.ts";
import { HARNESS_HOME_MOUNT_PATH } from "../../harness-state.ts";
import {
  FIRST_PROCESS_DONE,
  personLinksScript,
  parseDisplacedLinks,
  dotfilesRefusalWords,
  DOTFILES_STILL_APPLYING,
  DOTFILES_STILL_APPLYING_WORDS,
  DOTFILES_LANDED_LATE_WORDS,
  dotfilesNotAppliedWords,
  BOOTSTRAP_RUNNING_WORDS,
  BOOTSTRAP_WAIT_BOUND_MS,
  BOOTSTRAP_STILL_RUNNING_WORDS,
  bootstrapFinishedLateWords,
} from "../../person-deliveries.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { PersonExec } from "../executors.ts";
import { ExecutorPickups } from "../executors/pickups.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import { SessionWords } from "../session-words.ts";

/** One more entry in a map kept as a cache: the oldest goes past a bound. */
export const boundedSet = <V>(map: Map<string, V>, key: string, value: V) => {
  map.delete(key);
  if (map.size >= 2_048) {
    const oldest = map.keys().next();
    if (oldest.done !== true) map.delete(oldest.value);
  }
  map.set(key, value);
};

/** A record with every source the apply was asked with said `reason`. */
export const dotfilesRecordWith = (record: SessionDotfiles, reason: string): SessionDotfiles => ({
  ...record,
  notApplied: [
    ...record.notApplied,
    ...(record.repository === null ? [] : [{ source: "repository" as const, reason }]),
    ...(record.snapshotSha === null ? [] : [{ source: "snapshot" as const, reason }]),
  ],
});

/**
 * A person's dotfiles apply that sealant runs in an executor, by workspace and person (review of
 * mend#569, P2-1 and P3-1). sealant's run goes on whatever Mend waits for, so the apply is kept
 * here until a start has seen it through: a start that comes while it runs joins it rather
 * than ask sealant again, and one that lands after every start stopped waiting is seen through
 * then (`seeDotfilesThrough`).
 */
export interface DotfilesInFlight {
  readonly fiber: Fiber.Fiber<DotfilesApplied, SealantPlatformError>;
  /** The record the apply was asked with, for a start that joins it. */
  readonly record: SessionDotfiles;
  /** Seen through: Mend's links put back and every waiting session told. */
  handled: boolean;
  /** Something waits for it to land after its starts stopped waiting. */
  watched: boolean;
  /** The sessions whose start stopped waiting for it, told once it lands. */
  readonly told: Array<{ readonly sessionId: SessionId; record: SessionDotfiles }>;
}

/** A person's dotfiles install script followed after it starts, and the lock every delivery to one person in one executor takes. */
export interface DotfilesBootstrapsShape {
  readonly personDeliveryLock: (
    workspaceId: string,
    accountId: string,
  ) => { withPermit: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> };
  /**
   * What a start does about its person's `install.sh` (docs/adr/0016, decision 11): waits for
   * it (the launcher's agent, as when it ran at boot, and a joiner who turned on "Start my
   * agents after install.sh"), bounded; else the agent starts beside it. Answers the words to
   * say once the process has started, and what to watch afterwards.
   */
  readonly awaitBootstrap: (
    bootstrap: DotfilesBootstrap | null,
    waits: Effect.Effect<boolean>,
  ) => Effect.Effect<{ words: null; watch: null } | { words: string; watch: DotfilesBootstrap }>;
  /**
   * Said once a start that did not wait for `install.sh` has started: "install.sh running",
   * then, when it ends, "install.sh finished after the agent started" in its place. Off the
   * start's path.
   */
  readonly watchBootstrap: (
    sessionId: SessionId,
    waited: { readonly words: string | null; readonly watch: DotfilesBootstrap | null },
  ) => Effect.Effect<void>;
  /**
   * Each person's `install.sh` still running in an executor (review of mend#569, P3-2): every
   * start of theirs waits for it, or says it runs, not only their first.
   */
  readonly personBootstraps: Map<string, DotfilesBootstrap>;
  readonly dotfilesInFlight: Map<string, DotfilesInFlight>;
  /**
   * An apply a start stopped waiting for (its bound passed, or the start was refused or went
   * away): seen through once it lands, under the person's lock, unless a later start of theirs
   * joined it and saw it through first. Their first-process marker is written only then, so a
   * restart in between applies again rather than skip.
   */
  readonly watchDotfilesLanding: (
    key: string,
    entry: DotfilesInFlight,
    workspace: WorkspaceRef,
    as: PersonExec,
  ) => Effect.Effect<void>;
  /**
   * What an apply that landed leaves: Mend's links put back over what the dotfiles placed, as
   * the person (which marks their first-process deliveries done), their `install.sh` kept for
   * every start of theirs, and each session whose start stopped waiting told what happened.
   * Run under the person's delivery lock, once per apply.
   */
  readonly seeDotfilesThrough: (
    key: string,
    entry: DotfilesInFlight,
    exit: Exit.Exit<DotfilesApplied, SealantPlatformError>,
    workspace: WorkspaceRef,
    as: PersonExec,
  ) => Effect.Effect<{
    marked: boolean;
    bootstrap: DotfilesBootstrap | null;
    reason: string | null;
  }>;
}

/** A person's dotfiles install script followed after it starts, and the lock every delivery to one person in one executor takes. */
export class DotfilesBootstraps extends Context.Service<
  DotfilesBootstraps,
  DotfilesBootstrapsShape
>()("@mend/sessions/engine/provisioning/DotfilesBootstraps") {
  static readonly make: Effect.Effect<
    DotfilesBootstrapsShape,
    never,
    Scope.Scope | SessionWords | ExecutorPickups | SessionLaunchRecordsRepo
  > = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const sessions = yield* SessionLaunchRecordsRepo;
    const { noteLaunchWords, replaceLaunchWords } = yield* SessionWords;
    const { execAsPerson } = yield* ExecutorPickups;

    /** One person's deliveries at a time in an executor (docs/adr/0016, decision 11). */
    const personDeliveryLocks = yield* makeKeyedLocks<string>();

    const personDeliveryLock = (workspaceId: string, accountId: string) => ({
      withPermit: personDeliveryLocks.withLock(`${workspaceId}\u0000${accountId}`),
    });

    const dotfilesInFlight = new Map<string, DotfilesInFlight>();

    /**
     * Each person's `install.sh` still running in an executor (review of mend#569, P3-2): every
     * start of theirs waits for it, or says it runs, not only their first.
     */
    const personBootstraps = new Map<string, DotfilesBootstrap>();

    /** A person's `install.sh`, kept until it ends, so each start of theirs sees it. */
    const trackBootstrap = (key: string, bootstrap: DotfilesBootstrap) =>
      Effect.gen(function* () {
        boundedSet(personBootstraps, key, bootstrap);
        yield* forkSealantBackground(
          bootstrap.ended.pipe(
            Effect.ignore({
              log: "Debug",
              message: "session engine: a dotfiles install ended with an error",
            }),
            Effect.ensuring(
              Effect.sync(() => {
                if (personBootstraps.get(key) === bootstrap) personBootstraps.delete(key);
              }),
            ),
          ),
          scope,
        );
      });

    /**
     * What an apply that landed leaves: Mend's links put back over what the dotfiles placed, as
     * the person (which marks their first-process deliveries done), their `install.sh` kept for
     * every start of theirs, and each session whose start stopped waiting told what happened.
     * Run under the person's delivery lock, once per apply.
     */
    const seeDotfilesThrough = Effect.fnUntraced(function* (
      key: string,
      entry: DotfilesInFlight,
      exit: Exit.Exit<DotfilesApplied, SealantPlatformError>,
      workspace: WorkspaceRef,
      as: PersonExec,
    ) {
      entry.handled = true;
      if (dotfilesInFlight.get(key) === entry) dotfilesInFlight.delete(key);
      let marked = false;
      let bootstrap: DotfilesBootstrap | null = null;
      let reason: string | null = null;
      if (Exit.isSuccess(exit)) {
        bootstrap = exit.value.bootstrap;
        if (bootstrap !== null) yield* trackBootstrap(key, bootstrap);
        // Mend's links win over anything the dotfiles put in their place.
        const relinked = yield* execAsPerson(workspace, as, [
          "sh",
          "-c",
          personLinksScript(as.person, { harnessHome: HARNESS_HOME_MOUNT_PATH }),
        ]).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              marked = result.exitCode === 0;
            }),
          ),
          Effect.map((result) => parseDisplacedLinks(result.stdout)),
          Effect.orElseSucceed((): ReadonlyArray<string> => []),
        );
        if (relinked.length > 0) {
          yield* Effect.logInfo(
            "session engine: dotfiles had replaced Mend's links · moved to ~/.mend/displaced",
          ).pipe(Effect.annotateLogs({ sessionId: as.sessionId, entries: relinked.join(", ") }));
        }
      } else {
        const failure = Cause.findErrorOption(exit.cause);
        // sealant's refusal as the session line says it (decision 13), by its stable code.
        reason = Option.isSome(failure)
          ? dotfilesRefusalWords(failure.value)
          : "the dotfiles apply was interrupted";
        yield* Effect.logWarning("session engine: a person's dotfiles were not applied").pipe(
          Effect.annotateLogs({
            sessionId: as.sessionId,
            person: as.person.name,
            code: Option.isSome(failure) ? failure.value.code : null,
            reason,
          }),
        );
      }
      // The sessions whose start went on without it: the record and the line made true.
      for (const told of entry.told.splice(0)) {
        const kept = told.record.notApplied.filter(
          (item) => item.reason !== DOTFILES_STILL_APPLYING,
        );
        const corrected = { ...told.record, notApplied: kept };
        yield* sessions
          .setDotfiles(
            told.sessionId,
            reason === null ? corrected : dotfilesRecordWith(corrected, reason),
          )
          .pipe(
            Effect.ignore({ log: "Warn", message: "session engine: set dotfiles failed; skipped" }),
          );
        yield* replaceLaunchWords(
          told.sessionId,
          DOTFILES_STILL_APPLYING_WORDS,
          reason === null ? DOTFILES_LANDED_LATE_WORDS : dotfilesNotAppliedWords(reason),
        ).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: replace launch words failed; skipped",
          }),
        );
        if (bootstrap !== null) {
          yield* watchBootstrap(told.sessionId, {
            words: BOOTSTRAP_RUNNING_WORDS,
            watch: bootstrap,
          });
        }
      }
      return { marked, bootstrap, reason };
    });

    /**
     * An apply a start stopped waiting for (its bound passed, or the start was refused or went
     * away): seen through once it lands, under the person's lock, unless a later start of theirs
     * joined it and saw it through first. Their first-process marker is written only then, so a
     * restart in between applies again rather than skip.
     */
    const watchDotfilesLanding = (
      key: string,
      entry: DotfilesInFlight,
      workspace: WorkspaceRef,
      as: PersonExec,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (entry.watched) return;
        entry.watched = true;
        yield* forkSealantBackground(
          Fiber.await(entry.fiber).pipe(
            Effect.flatMap((exit) =>
              personDeliveryLock(workspace.id, as.person.accountId).withPermit(
                Effect.gen(function* () {
                  if (entry.handled) return;
                  const seen = yield* seeDotfilesThrough(key, entry, exit, workspace, as);
                  if (!seen.marked) {
                    yield* execAsPerson(workspace, as, [
                      "sh",
                      "-c",
                      `mkdir -p "$HOME/.mend" && [ ! -L "$HOME/.mend" ] && printf done > "$HOME/${FIRST_PROCESS_DONE}"`,
                    ]).pipe(
                      Effect.ignore({
                        log: "Warn",
                        message: "session engine: exec as person failed; skipped",
                      }),
                    );
                  }
                }),
              ),
            ),
            catchUnlessInterrupted((cause) =>
              Effect.logWarning("session engine: a late dotfiles apply was not seen through").pipe(
                Effect.annotateLogs({ person: as.person.name, cause: Cause.pretty(cause) }),
              ),
            ),
          ),
          scope,
        );
      });

    /**
     * What a start does about its person's `install.sh` (docs/adr/0016, decision 11): waits for
     * it (the launcher's agent, as when it ran at boot, and a joiner who turned on "Start my
     * agents after install.sh"), bounded; else the agent starts beside it. Answers the words to
     * say once the process has started, and what to watch afterwards.
     */
    const awaitBootstrap = Effect.fn("SessionEngine.awaitBootstrap")(function* (
      bootstrap: DotfilesBootstrap | null,
      waits: Effect.Effect<boolean>,
    ) {
      if (bootstrap === null) return { words: null, watch: null };
      if (yield* waits) {
        const ended = yield* bootstrap.ended.pipe(
          Effect.timeoutOption(Duration.millis(BOOTSTRAP_WAIT_BOUND_MS)),
          Effect.orElseSucceed(() => Option.some({ exitCode: null })),
        );
        if (Option.isSome(ended)) return { words: null, watch: null };
        return { words: BOOTSTRAP_STILL_RUNNING_WORDS, watch: bootstrap };
      }
      return { words: BOOTSTRAP_RUNNING_WORDS, watch: bootstrap };
    });

    /**
     * Said once a start that did not wait for `install.sh` has started: "install.sh running",
     * then, when it ends, "install.sh finished after the agent started" in its place. Off the
     * start's path.
     */
    const watchBootstrap = (
      sessionId: SessionId,
      waited: { readonly words: string | null; readonly watch: DotfilesBootstrap | null },
    ): Effect.Effect<void> =>
      waited.words === null || waited.watch === null
        ? Effect.void
        : Effect.gen(function* () {
            const words = waited.words;
            const watch = waited.watch;
            if (words === null || watch === null) return;
            yield* noteLaunchWords(sessionId, words).pipe(
              Effect.ignore({
                log: "Warn",
                message: "session engine: note launch words failed; skipped",
              }),
            );
            yield* forkSealantBackground(
              watch.ended.pipe(
                Effect.map((ended) => ended.exitCode),
                Effect.orElseSucceed(() => null),
                Effect.flatMap((exitCode) =>
                  replaceLaunchWords(sessionId, words, bootstrapFinishedLateWords(exitCode)),
                ),
                Effect.ignore({
                  log: "Debug",
                  message: "session engine: a dotfiles install ended with an error",
                }),
              ),
              scope,
            );
          });

    return DotfilesBootstraps.of({
      personDeliveryLock,
      awaitBootstrap,
      watchBootstrap,
      personBootstraps,
      dotfilesInFlight,
      watchDotfilesLanding,
      seeDotfilesThrough,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    DotfilesBootstraps,
    never,
    SessionWords | ExecutorPickups | SessionLaunchRecordsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    DotfilesBootstraps,
    never,
    | WorktreesRepo
    | (
        | SessionLaunchRecordsRepo
        | SealantPlatformServices
        | ResourceRuntime
        | CaptureDrainPolicy
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | NetworkConfig
      )
    | SessionChannelTokensRepo
    | UserGitAuthorRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | SessionsRepo
    | SessionLifecycleRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(Layer.provide(Layer.mergeAll(ExecutorPickups.layer, SessionWords.layer))),
  );
}
