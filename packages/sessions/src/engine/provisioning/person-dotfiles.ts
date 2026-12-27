import type { WorktreesRepo } from "@mend/db";
import {
  SessionLaunchRecordsRepo,
  UserDotfilesRepo,
  InstanceRolesRepo,
  type SessionChannelTokensRepo,
  type UserGitAuthorRepo,
  type OrganizationSettingsRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionExecutorsRepo,
  type SessionListsRepo,
  type SessionsRepo,
  type SessionLifecycleRepo,
} from "@mend/db";
import type { SessionId, WorkspaceImage } from "@mend/domain";
import type {
  Project,
  SessionDotfilesNotApplied,
  Session,
  SessionDotfiles,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  type DotfilesArchive,
  type DotfilesBootstrap,
  PersonLayoutPlatform,
  type WorkspaceRef,
  type SealantPlatformServices,
} from "@mend/sealant";
import { SourcePolicy, DotfilesStore, type DeploymentConfig } from "@mend/store";
import { Effect, Option, Duration, Fiber, Context, Layer, type Scope } from "effect";

import type { CaptureRuntime, CaptureDrainPolicy } from "../../capture-runtime.ts";
import {
  DotfilesResolveError,
  snapshotArchive,
  DotfilesCloner,
  type ResolvedDotfilesArchive,
} from "../../dotfiles.ts";
import { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import {
  DOTFILES_NOT_PER_PERSON,
  DOTFILES_STILL_APPLYING,
  DOTFILES_STILL_APPLYING_WORDS,
  DOTFILES_APPLY_BOUND_MS,
} from "../../person-deliveries.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { PersonExec } from "../executors.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import { SessionWords } from "../session-words.ts";
import {
  DotfilesBootstraps,
  boundedSet,
  dotfilesRecordWith,
  type DotfilesInFlight,
} from "./dotfiles-bootstraps.ts";
import { personKeyOf } from "./person-in-executor.ts";

/** A person's dotfiles: resolved for a launch and applied in their home. */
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

/** A person's dotfiles: resolved for a launch and applied in their home. */
export class PersonDotfiles extends Context.Service<PersonDotfiles, PersonDotfilesShape>()(
  "@mend/sessions/engine/provisioning/PersonDotfiles",
) {
  static readonly make: Effect.Effect<
    PersonDotfilesShape,
    never,
    | Scope.Scope
    | UserDotfilesRepo
    | DotfilesStore
    | DotfilesCloner
    | SourcePolicy
    | InstanceRolesRepo
    | HarnessLayoutConfig
    | PersonLayoutPlatform
    | SessionWords
    | DotfilesBootstraps
    | SessionLaunchRecordsRepo
  > = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const sessions = yield* SessionLaunchRecordsRepo;
    const userDotfilesRepo = yield* UserDotfilesRepo;
    const dotfilesStore = yield* DotfilesStore;
    const dotfilesCloner = yield* DotfilesCloner;
    const sourcePolicy = yield* SourcePolicy;
    const instanceRoles = yield* InstanceRolesRepo;
    const harnessLayoutConfig = yield* HarnessLayoutConfig;
    const personPlatform = yield* PersonLayoutPlatform;
    const { noteLaunchWords } = yield* SessionWords;
    const { dotfilesInFlight, watchDotfilesLanding, seeDotfilesThrough } =
      yield* DotfilesBootstraps;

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

    return PersonDotfiles.of({ dotfilesNotPerPerson, resolveDotfiles, applyPersonDotfiles });
  });
  static readonly layerNoDeps: Layer.Layer<
    PersonDotfiles,
    never,
    | UserDotfilesRepo
    | DotfilesStore
    | DotfilesCloner
    | SourcePolicy
    | InstanceRolesRepo
    | HarnessLayoutConfig
    | PersonLayoutPlatform
    | SessionWords
    | DotfilesBootstraps
    | SessionLaunchRecordsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    PersonDotfiles,
    never,
    | WorktreesRepo
    | UserDotfilesRepo
    | DotfilesStore
    | DotfilesCloner
    | SourcePolicy
    | InstanceRolesRepo
    | HarnessLayoutConfig
    | PersonLayoutPlatform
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
    this.layerNoDeps.pipe(
      Layer.provide(Layer.mergeAll(SessionWords.layer, DotfilesBootstraps.layer)),
    ),
  );
}
