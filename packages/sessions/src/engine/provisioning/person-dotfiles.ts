import {
  SessionsRepo,
  UserDotfilesRepo,
  InstanceRolesRepo,
  type SessionChannelTokensRepo,
  type UserGitAuthorRepo,
  type OrganizationSettingsRepo,
} from "@mend/db";
import { type SessionId, type WorkspaceImage } from "@mend/domain";
import { makeKeyedLocks } from "@mend/domain/keyed-locks";
import {
  type Project,
  type SessionDotfilesNotApplied,
  type Session,
  type SessionDotfiles,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  forkSealantBackground,
  SealantPlatformError,
  type DotfilesArchive,
  type DotfilesBootstrap,
  type DotfilesApplied,
  PersonLayoutPlatform,
  type WorkspaceRef,
  type SealantClient,
} from "@mend/sealant";
import { SourcePolicy, DotfilesStore, type DeploymentConfig } from "@mend/store";
import { Effect, Cause, Exit, Option, Duration, Fiber, Context, Layer, type Scope } from "effect";

import { type CaptureRuntime, type CaptureDrainPolicy } from "../../capture-runtime.ts";
import {
  DotfilesResolveError,
  snapshotArchive,
  DotfilesCloner,
  type ResolvedDotfilesArchive,
} from "../../dotfiles.ts";
import { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { HARNESS_HOME_MOUNT_PATH } from "../../harness-state.ts";
import {
  DOTFILES_NOT_PER_PERSON,
  FIRST_PROCESS_DONE,
  personLinksScript,
  parseDisplacedLinks,
  dotfilesRefusalWords,
  DOTFILES_STILL_APPLYING,
  DOTFILES_STILL_APPLYING_WORDS,
  DOTFILES_LANDED_LATE_WORDS,
  dotfilesNotAppliedWords,
  BOOTSTRAP_RUNNING_WORDS,
  DOTFILES_APPLY_BOUND_MS,
  BOOTSTRAP_WAIT_BOUND_MS,
  BOOTSTRAP_STILL_RUNNING_WORDS,
  bootstrapFinishedLateWords,
} from "../../person-deliveries.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type PersonExec } from "../executors.ts";
import { ExecutorPickups } from "../executors/pickups.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { SessionWords } from "../session-words.ts";
import { personKeyOf } from "./person-in-executor.ts";

/** One more entry in a map kept as a cache: the oldest goes past a bound. */
const boundedSet = <V>(map: Map<string, V>, key: string, value: V) => {
  map.delete(key);
  if (map.size >= 2_048) {
    const oldest = map.keys().next();
    if (oldest.done !== true) map.delete(oldest.value);
  }
  map.set(key, value);
};

/** A record with every source the apply was asked with said `reason`. */
const dotfilesRecordWith = (record: SessionDotfiles, reason: string): SessionDotfiles => ({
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
interface DotfilesInFlight {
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

/** A person's dotfiles: resolved for a launch, applied in their home and their install script followed; and the lock every delivery to one person in one executor takes. */
export interface PersonDotfilesShape {
  /**
   * A person's dotfiles where the platform cannot apply them as that person yet
   * (`PersonLayoutPlatform.dotfilesUser`, docs/adr/0016), or where Boat cannot apply them at
   * all: nothing is resolved or applied, and every source the person keeps is named as not
   * applied, with the reason. Two reads, no clone.
   */
  readonly dotfilesNotPerPerson: (
    project: Project,
    workspaceImage:
      | {
          readonly mode: "family";
          readonly os: "fedora" | "arch" | "nix" | "ubuntu";
          readonly packages: readonly string[];
          readonly shell: "bash" | "zsh" | "fish";
          readonly services: { readonly docker: boolean };
          readonly screen: boolean;
        }
      | {
          readonly mode: "custom";
          readonly baseImage: string;
          readonly packages: readonly string[];
          readonly setupCommands: readonly string[];
          readonly services: { readonly docker: boolean };
        },
    accountId: string | null,
    reason?: string,
  ) => Effect.Effect<{
    repository: {
      readonly url: string;
      readonly ref: string | null;
      readonly subdirectory: string | null;
      readonly manager: "auto" | "chezmoi" | "stow" | "copy";
      readonly bootstrap: boolean;
    } | null;
    snapshot: null;
    snapshotSha: null;
    archives: never[];
    notApplied: { readonly source: "repository" | "snapshot"; readonly reason: string }[];
  }>;
  /**
   * A person's dotfiles for a launch (docs/guides/dotfiles): the repository cloned as them and
   * the store's snapshot, both resolved server-side, so the workspace only ever sees file
   * trees. Custom images skip dotfiles entirely: the platform rejects them there
   * (POSIX-shell-only contract), and a project that brings its own base brings its own
   * environment. A source that cannot be resolved never costs the launch: it is left out, the
   * other source still applies, and what was left out is said.
   */
  readonly resolveDotfiles: (
    sessionId: SessionId,
    project: Project,
    workspaceImage:
      | {
          readonly mode: "family";
          readonly os: "fedora" | "arch" | "nix" | "ubuntu";
          readonly packages: readonly string[];
          readonly shell: "bash" | "zsh" | "fish";
          readonly services: { readonly docker: boolean };
          readonly screen: boolean;
        }
      | {
          readonly mode: "custom";
          readonly baseImage: string;
          readonly packages: readonly string[];
          readonly setupCommands: readonly string[];
          readonly services: { readonly docker: boolean };
        },
    ownerUserId: string | null,
  ) => Effect.Effect<{
    repository: {
      readonly url: string;
      readonly ref: string | null;
      readonly subdirectory: string | null;
      readonly manager: "auto" | "chezmoi" | "stow" | "copy";
      readonly bootstrap: boolean;
    } | null;
    snapshot: { readonly sha: string; readonly data: string } | null;
    snapshotSha: string | null;
    archives: ResolvedDotfilesArchive[];
    notApplied: { readonly source: "repository" | "snapshot"; readonly reason: string }[];
  }>;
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
  /**
   * A person's dotfiles at their first process in an executor (docs/adr/0016, decision 11):
   * applied as them into their home through the platform's `dotfiles.apply`, and Mend's links
   * put back over whatever they placed there. The start waits for it, bounded; sealant's run goes
   * on past that bound, and is seen through when it lands (`watchDotfilesLanding`), never
   * asked for twice. Recorded on the session as every launch records its dotfiles. Where the
   * platform cannot apply them as the person, none is applied and the record says why. Never
   * fails the start. `pending`: the apply still runs, so the caller writes no first-process
   * marker.
   */
  readonly applyPersonDotfiles: (
    session: Session,
    project: Project,
    workspace: WorkspaceRef,
    image:
      | {
          readonly mode: "family";
          readonly os: "fedora" | "arch" | "nix" | "ubuntu";
          readonly packages: readonly string[];
          readonly shell: "bash" | "zsh" | "fish";
          readonly services: { readonly docker: boolean };
          readonly screen: boolean;
        }
      | {
          readonly mode: "custom";
          readonly baseImage: string;
          readonly packages: readonly string[];
          readonly setupCommands: readonly string[];
          readonly services: { readonly docker: boolean };
        },
    as: PersonExec,
    resolved:
      | { readonly archives: ReadonlyArray<DotfilesArchive>; readonly record: SessionDotfiles }
      | undefined,
  ) => Effect.Effect<{ bootstrap: DotfilesBootstrap | null; marked: boolean; pending: boolean }>;
}

/** A person's dotfiles: resolved for a launch, applied in their home and their install script followed; and the lock every delivery to one person in one executor takes. */
export class PersonDotfiles extends Context.Service<PersonDotfiles, PersonDotfilesShape>()(
  "@mend/sessions/engine/provisioning/PersonDotfiles",
) {
  static readonly make: Effect.Effect<
    PersonDotfilesShape,
    never,
    | Scope.Scope
    | SessionsRepo
    | UserDotfilesRepo
    | DotfilesStore
    | DotfilesCloner
    | SourcePolicy
    | InstanceRolesRepo
    | HarnessLayoutConfig
    | PersonLayoutPlatform
    | SessionWords
    | ExecutorPickups
  > = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const sessions = yield* SessionsRepo;
    const userDotfilesRepo = yield* UserDotfilesRepo;
    const dotfilesStore = yield* DotfilesStore;
    const dotfilesCloner = yield* DotfilesCloner;
    const sourcePolicy = yield* SourcePolicy;
    const instanceRoles = yield* InstanceRolesRepo;
    const harnessLayoutConfig = yield* HarnessLayoutConfig;
    const personPlatform = yield* PersonLayoutPlatform;
    const { noteLaunchWords, replaceLaunchWords } = yield* SessionWords;
    const { execAsPerson } = yield* ExecutorPickups;

    /**
     * A person's dotfiles for a launch (docs/guides/dotfiles): the repository cloned as them and
     * the store's snapshot, both resolved server-side, so the workspace only ever sees file
     * trees. Custom images skip dotfiles entirely: the platform rejects them there
     * (POSIX-shell-only contract), and a project that brings its own base brings its own
     * environment. A source that cannot be resolved never costs the launch: it is left out, the
     * other source still applies, and what was left out is said.
     */
    const resolveDotfiles = Effect.fnUntraced(function* (
      sessionId: SessionId,
      project: Project,
      workspaceImage: WorkspaceImage,
      ownerUserId: string | null,
    ) {
      // Dotfiles are the person's. Both sources resolve server-side — the repo clone at
      // provision, the store snapshot as the exact commit the owner last synced — and the
      // workspace only ever sees file trees, never a URL or credential. Custom images skip
      // dotfiles entirely: the platform rejects them there (POSIX-shell-only contract), and a
      // project that brings its own base brings its own environment.
      const dotfilesEnabled =
        project.applyDotfiles && workspaceImage.mode !== "custom" && ownerUserId !== null;
      const dotfilesRepository =
        dotfilesEnabled && ownerUserId !== null
          ? yield* userDotfilesRepo.repository(ownerUserId)
          : null;
      // A dotfiles source that cannot be resolved never costs the launch (it costs every
      // launch of every project otherwise): the workspace launches without that archive, the
      // other source still applies, and the session records what was left out and why.
      const leftOut = (
        source: SessionDotfilesNotApplied["source"],
        error: { readonly message: string },
      ): Effect.Effect<SessionDotfilesNotApplied> =>
        Effect.logWarning("session engine: dotfiles source not applied").pipe(
          Effect.annotateLogs({ sessionId, source, reason: error.message }),
          Effect.as({ source, reason: error.message }),
        );
      // The repository was checked when it was saved; checked again here, and the clone dials the
      // address just checked, because a name can answer differently at every launch. The owner's
      // current role is checked again: a saved operator-only source cannot retain that authority
      // after the owner loses the role. Preparation checks its effective target with the same actor.
      // The pin composes over the clone's own defaults, so a pinned ssh keeps BatchMode.
      // The clone runs as the owner, with their own git access (DotfilesCloner).
      const repositoryOutcome =
        dotfilesRepository === null || ownerUserId === null
          ? null
          : yield* Effect.gen(function* () {
              const ownerIsOperator = yield* instanceRoles.isOperator(ownerUserId);
              return yield* sourcePolicy
                .check(dotfilesRepository.url, { isOperator: ownerIsOperator })
                .pipe(
                  Effect.mapError(
                    (refused) =>
                      new DotfilesResolveError({
                        message: `dotfiles repository refused: ${refused.message}`,
                      }),
                  ),
                  Effect.flatMap(() =>
                    dotfilesCloner.archive(ownerUserId, dotfilesRepository, {
                      prepareCloneEnv: (operation) =>
                        sourcePolicy
                          .prepare(
                            dotfilesRepository.url,
                            { isOperator: ownerIsOperator },
                            operation,
                          )
                          .pipe(
                            Effect.map((cleared) => cleared.pinnedEnv(operation.env)),
                            Effect.mapError(
                              (refused) =>
                                new DotfilesResolveError({
                                  message: `dotfiles repository refused: ${refused.message}`,
                                }),
                            ),
                          ),
                    }),
                  ),
                  Effect.map((archive) => ({ archive, notApplied: null })),
                  Effect.catchTag("DotfilesResolveError", (error) =>
                    leftOut("repository", error).pipe(
                      Effect.map((notApplied) => ({ archive: null, notApplied })),
                    ),
                  ),
                );
            });
      const snapshotOutcome =
        dotfilesEnabled && ownerUserId !== null
          ? yield* dotfilesStore.archive(ownerUserId).pipe(
              Effect.map((snapshot) => ({ snapshot, notApplied: null })),
              Effect.catchTag("DotfilesStoreError", (error) =>
                leftOut("snapshot", error).pipe(
                  Effect.map((notApplied) => ({ snapshot: null, notApplied })),
                ),
              ),
            )
          : null;
      const dotfilesSnapshot = snapshotOutcome?.snapshot ?? null;
      // Apply order: the repository first, the snapshot after (the synced selection wins).
      const dotfilesArchives = [
        repositoryOutcome?.archive ?? null,
        dotfilesSnapshot === null ? null : snapshotArchive(dotfilesSnapshot),
      ].filter((archive) => archive !== null);
      const dotfilesNotApplied = [
        repositoryOutcome?.notApplied ?? null,
        snapshotOutcome?.notApplied ?? null,
      ].filter((entry) => entry !== null);
      return {
        repository: dotfilesRepository,
        snapshot: dotfilesSnapshot,
        snapshotSha: dotfilesSnapshot?.sha ?? null,
        archives: dotfilesArchives,
        notApplied: dotfilesNotApplied,
      };
    });

    /**
     * A person's dotfiles where the platform cannot apply them as that person yet
     * (`PersonLayoutPlatform.dotfilesUser`, docs/adr/0016), or where Boat cannot apply them at
     * all: nothing is resolved or applied, and every source the person keeps is named as not
     * applied, with the reason. Two reads, no clone.
     */
    const dotfilesNotPerPerson = Effect.fnUntraced(function* (
      project: Project,
      workspaceImage: WorkspaceImage,
      accountId: string | null,
      reason: string = DOTFILES_NOT_PER_PERSON,
    ) {
      const enabled =
        project.applyDotfiles && workspaceImage.mode !== "custom" && accountId !== null;
      const repository =
        enabled && accountId !== null ? yield* userDotfilesRepo.repository(accountId) : null;
      const snapshot =
        enabled && accountId !== null
          ? yield* dotfilesStore.current(accountId).pipe(Effect.orElseSucceed(() => null))
          : null;
      const notApplied: Array<SessionDotfilesNotApplied> = [
        ...(repository === null ? [] : [{ source: "repository" as const, reason }]),
        ...(snapshot === null ? [] : [{ source: "snapshot" as const, reason }]),
      ];
      return {
        repository,
        snapshot: null,
        snapshotSha: null,
        archives: [],
        notApplied,
      };
    });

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
            Effect.catchCause((cause) =>
              Effect.logWarning("session engine: a late dotfiles apply was not seen through").pipe(
                Effect.annotateLogs({ person: as.person.name, cause: Cause.pretty(cause) }),
              ),
            ),
          ),
          scope,
        );
      });

    /**
     * A person's dotfiles at their first process in an executor (docs/adr/0016, decision 11):
     * applied as them into their home through the platform's `dotfiles.apply`, and Mend's links
     * put back over whatever they placed there. The start waits for it, bounded; sealant's run goes
     * on past that bound, and is seen through when it lands (`watchDotfilesLanding`), never
     * asked for twice. Recorded on the session as every launch records its dotfiles. Where the
     * platform cannot apply them as the person, none is applied and the record says why. Never
     * fails the start. `pending`: the apply still runs, so the caller writes no first-process
     * marker.
     */
    const applyPersonDotfiles = Effect.fn("SessionEngine.applyPersonDotfiles")(function* (
      session: Session,
      project: Project,
      workspace: WorkspaceRef,
      image: WorkspaceImage,
      as: PersonExec,
      resolved:
        | {
            readonly archives: ReadonlyArray<DotfilesArchive>;
            readonly record: SessionDotfiles;
          }
        | undefined,
    ) {
      const key = personKeyOf(workspace.id, as.person.accountId);
      const known = dotfilesInFlight.get(key);
      // An apply of theirs sealant still runs here (a start that went on without it, or one that
      // was refused): joined, never asked for again, nor its sources resolved again.
      const dotfiles =
        known !== undefined
          ? { archives: [], record: known.record }
          : (resolved ??
            (personPlatform.dotfilesUser
              ? yield* resolveDotfiles(session.id, project, image, as.person.accountId).pipe(
                  Effect.map((found) => ({
                    archives: found.archives,
                    record: {
                      repository:
                        found.repository === null
                          ? null
                          : { url: found.repository.url, ref: found.repository.ref },
                      snapshotSha: found.snapshotSha,
                      notApplied: found.notApplied,
                    },
                  })),
                )
              : yield* dotfilesNotPerPerson(project, image, as.person.accountId).pipe(
                  Effect.map((found) => ({
                    archives: found.archives,
                    record: {
                      repository:
                        found.repository === null
                          ? null
                          : { url: found.repository.url, ref: found.repository.ref },
                      snapshotSha: null,
                      notApplied: found.notApplied,
                    },
                  })),
                )));
      let record = dotfiles.record;
      let bootstrap: DotfilesBootstrap | null = null;
      // The links script marks the person's first-process deliveries done.
      let marked = false;
      let pending = false;
      const entry: DotfilesInFlight | null =
        known ??
        (dotfiles.archives.length > 0 && personPlatform.dotfilesUser
          ? {
              fiber: yield* Effect.forkIn(
                personPlatform.applyDotfiles(workspace, {
                  onBehalfOf: as.person.accountId,
                  user: as.user,
                  home: as.places.home,
                  archives: dotfiles.archives,
                }),
                scope,
              ),
              record: dotfiles.record,
              handled: false,
              watched: false,
              told: [],
            }
          : null);
      if (entry !== null && known === undefined) boundedSet(dotfilesInFlight, key, entry);
      if (entry !== null) {
        // The start waits, bounded; sealant's run does not stop with it.
        const landed = yield* Fiber.await(entry.fiber).pipe(
          Effect.timeoutOption(
            harnessLayoutConfig.dotfilesApplyBound ?? Duration.millis(DOTFILES_APPLY_BOUND_MS),
          ),
          Effect.onInterrupt(() => watchDotfilesLanding(key, entry, workspace, as)),
        );
        if (Option.isSome(landed)) {
          const seen = yield* seeDotfilesThrough(key, entry, landed.value, workspace, as);
          bootstrap = seen.bootstrap;
          marked = seen.marked;
          if (seen.reason !== null) record = dotfilesRecordWith(record, seen.reason);
        } else {
          pending = true;
          record = dotfilesRecordWith(record, DOTFILES_STILL_APPLYING);
          entry.told.push({ sessionId: session.id, record });
          yield* noteLaunchWords(session.id, DOTFILES_STILL_APPLYING_WORDS).pipe(
            Effect.ignore({
              log: "Warn",
              message: "session engine: note launch words failed; skipped",
            }),
          );
          yield* watchDotfilesLanding(key, entry, workspace, as);
        }
      }
      if (
        record.repository !== null ||
        record.snapshotSha !== null ||
        record.notApplied.length > 0
      ) {
        yield* sessions
          .setDotfiles(session.id, record)
          .pipe(
            Effect.ignore({ log: "Warn", message: "session engine: set dotfiles failed; skipped" }),
          );
      }
      return { bootstrap, marked, pending };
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

    return PersonDotfiles.of({
      dotfilesNotPerPerson,
      resolveDotfiles,
      personDeliveryLock,
      awaitBootstrap,
      watchBootstrap,
      personBootstraps,
      applyPersonDotfiles,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    PersonDotfiles,
    never,
    | SessionsRepo
    | UserDotfilesRepo
    | DotfilesStore
    | DotfilesCloner
    | SourcePolicy
    | InstanceRolesRepo
    | HarnessLayoutConfig
    | PersonLayoutPlatform
    | SessionWords
    | ExecutorPickups
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    PersonDotfiles,
    never,
    | UserGitAuthorRepo
    | SessionChannelTokensRepo
    | SourcePolicy
    | InstanceRolesRepo
    | (
        | SealantClient
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | SessionsRepo
        | NetworkConfig
        | CaptureDrainPolicy
        | ResourceRuntime
      )
    | PersonLayoutPlatform
    | HarnessLayoutConfig
    | UserDotfilesRepo
    | DotfilesStore
    | DotfilesCloner
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(Layer.provide(Layer.mergeAll(ExecutorPickups.layer, SessionWords.layer))),
  );
}
