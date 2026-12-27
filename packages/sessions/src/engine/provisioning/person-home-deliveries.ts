import {
  SessionExecutorsRepo,
  SessionsRepo,
  ProjectRepositories,
  ProjectsRepo,
  SessionProcessesRepo,
  type SessionChannelTokensRepo,
  type UserAgentLoginsRepo,
  type SessionHistoryRepo,
  type UserGitAuthorRepo,
  type HarnessLayoutsRepo,
  type OrganizationSettingsRepo,
  type AgentMemoryRepo,
  type WorktreesRepo,
  type HotWorkspacesRepo,
  type InstanceRolesRepo,
  type UserDotfilesRepo,
  type RemovalFencesRepo,
  type ProjectServiceRecipesRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type McpServersRepo,
  type SecretFilesRepo,
  type DopplerRepo,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type LinuxIdentitiesRepo,
  type ExecutorRetirementsRepo,
  type SharedConversationsRepo,
  type AgentMemoryHomesRepo,
  type CaptureRetentionRepo,
  type SessionLaunchRecordsRepo,
  type SessionListsRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionLifecycleRepo,
} from "@mend/db";
import { type SessionId, SealantWorkspaceId } from "@mend/domain";
import { type Session, type SessionDotfiles, AGENT_PROCESS_KINDS } from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import type {
  DotfilesArchive,
  DotfilesBootstrap,
  WorkspaceRef,
  PersonLayoutPlatform,
  SealantPlatformServices,
} from "@mend/sealant";
import {
  type DeploymentConfig,
  type SourcePolicy,
  type DotfilesStore,
  type SecretCipher,
} from "@mend/store";
import { catchUnlessInterrupted } from "@mend/telemetry";
import { Effect, Cause, Duration, Context, Layer } from "effect";

import { AGENT_MEMORY_DELIVERED } from "../../agent-memory.ts";
import { type CaptureRuntime, type CaptureDrainPolicy } from "../../capture-runtime.ts";
import { type DotfilesCloner } from "../../dotfiles.ts";
import type { PersonHome, HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { HARNESS_HOME_MOUNT_PATH } from "../../harness-state.ts";
import {
  FIRST_PROCESS_DONE,
  personSavedPathOf,
  personPlacesOf,
  opencodeDatabaseOf,
  opencodeScrubArgv,
  parseOpencodeScrub,
  opencodeScrubFailedWords,
  parsePersonRecords,
  personRecordsExec,
} from "../../person-deliveries.ts";
import { OPENCODE_PRE_RELEASE_REFUSAL } from "../../pre-release.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { type PersonExec, neverShared } from "../executors.ts";
import { ExecutorPickups } from "../executors/pickups.ts";
import { PreReleaseMigration } from "../executors/pre-release-migration.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { LaunchRefusedError, LaunchStepFailedError } from "../refusals.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { SECRET_FILES_SUMMARY_PREFIX, SessionWords } from "../session-words.ts";
import { AgentMemoryDelivery } from "./agent-memory-delivery.ts";
import { ConversationCarries } from "./conversation-carry.ts";
import { DotfilesBootstraps } from "./dotfiles-bootstraps.ts";
import type { PersonDelivered } from "./person-delivery.ts";
import { PersonDotfiles } from "./person-dotfiles.ts";
import { type PersonDelivery, personKeyOf } from "./person-in-executor.ts";
import { SecretFilesDelivery } from "./secret-files-delivery.ts";
import { SkillsDelivery } from "./skills-delivery.ts";
import { WorkspaceFiles } from "./workspace-files.ts";

/** Everything Mend delivers into one person's home in a person-layout executor, and the opencode state scrubbed from it. */
export interface PersonHomeDeliveriesShape {
  /**
   * Decision 8a: the in-app logins a person made inside opencode, deleted from their own
   * opencode database as them (`OPENCODE_SCRUB_PROGRAM`). Skipped while another opencode of
   * theirs runs in the executor (it may be using one; its own exit scrubs). A scrub that does
   * not finish (something reads the database, so its log cannot be emptied) is tried twice
   * more, a second apart, then answers `failed`: the caller refuses the opencode it was about
   * to start, or says so on that session's own line. Never anyone else's line.
   */
  readonly scrubOpencodeAs: (
    sessionId: SessionId,
    workspace: WorkspaceRef,
    as: PersonExec,
    when: "before" | "after" | "prepare",
  ) => Effect.Effect<
    | { outcome: "skipped"; reason: null }
    | { outcome: "failed"; reason: string }
    | { outcome: "scrubbed"; reason: null }
  >;
  /**
   * A person's own deliveries in a person-layout executor (docs/adr/0016, Delivery 15), into
   * their own home, as them, never anyone else's:
   * - at their first process there (`made`): their dotfiles through the platform's
   *   `dotfiles.apply`, then Mend's links put back over them and Mend's default shell profile
   *   where the dotfiles left none;
   * - then, beside each other: their skills and secret files (first process, and every agent
   *   start), their memory (agents of sessions never shared), their pi profile (a pi, unless
   *   one of theirs runs here already), their Codex conversations (a Codex), and the opencode
   *   scrub (an opencode, before it starts).
   * One exec reads what Mend last delivered there (`personRecordsExec`). Best-effort but for
   * the pi profile, which stops the start as it stops a shared launch. Serialised per person
   * and executor.
   */
  readonly deliverToPerson: (input: {
    readonly session: Session;
    readonly workspace: WorkspaceRef;
    readonly home: PersonHome;
    /** An agent of the session starts (everything it needs); else a shell or a Service. */
    readonly agent: boolean;
    /** What the agent runs. */
    readonly harness: string;
    /**
     * The launcher's dotfiles as the cold launch resolved them; absent: resolved here for this
     * person, when this is their first process.
     */
    readonly dotfiles?: {
      readonly archives: ReadonlyArray<DotfilesArchive>;
      readonly record: SessionDotfiles;
    };
    /** The conversation the agent resumes, by provider session id (decision 14's copy). */
    readonly resumeId?: string | null;
    /**
     * The agent runs in a conversation home (decision 6): no skills, memory, pi profile or
     * carried conversations of the person's own are read there, so none is delivered.
     */
    readonly conversation?: boolean;
  }) => Effect.Effect<
    { carried: readonly string[]; bootstrap: DotfilesBootstrap | null },
    LaunchRefusedError | LaunchStepFailedError
  >;
}

/** Everything Mend delivers into one person's home in a person-layout executor, and the opencode state scrubbed from it. */
export class PersonHomeDeliveries extends Context.Service<
  PersonHomeDeliveries,
  PersonHomeDeliveriesShape
>()("@mend/sessions/engine/provisioning/PersonHomeDeliveries") {
  static readonly make: Effect.Effect<
    PersonHomeDeliveriesShape,
    never,
    | WorkspaceFiles
    | PersonDotfiles
    | DotfilesBootstraps
    | ConversationCarries
    | AgentMemoryDelivery
    | SkillsDelivery
    | SecretFilesDelivery
    | SessionWords
    | ExecutorPickups
    | PreReleaseMigration
    | SessionExecutorsRepo
    | SessionsRepo
    | ProjectsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    const { applyDefaultShellProfile } = yield* WorkspaceFiles;
    const { applyPersonDotfiles } = yield* PersonDotfiles;
    const { personBootstraps, personDeliveryLock } = yield* DotfilesBootstraps;
    const { carryCodexConversations, copyPreReleaseConversation } = yield* ConversationCarries;
    const { deliverAgentMemory } = yield* AgentMemoryDelivery;
    const { deliverPiProfile, deliverSkillsToWorkspace } = yield* SkillsDelivery;
    const { deliverSecretFiles } = yield* SecretFilesDelivery;
    const sessionExecutors = yield* SessionExecutorsRepo;
    const sessions = yield* SessionsRepo;
    const processes = yield* SessionProcessesRepo;
    const projects = yield* ProjectsRepo;
    const { noteLaunchWords } = yield* SessionWords;
    const { execAsPerson } = yield* ExecutorPickups;
    const { opencodeFromSharedHome } = yield* PreReleaseMigration;

    /**
     * Decision 8a: the in-app logins a person made inside opencode, deleted from their own
     * opencode database as them (`OPENCODE_SCRUB_PROGRAM`). Skipped while another opencode of
     * theirs runs in the executor (it may be using one; its own exit scrubs). A scrub that does
     * not finish (something reads the database, so its log cannot be emptied) is tried twice
     * more, a second apart, then answers `failed`: the caller refuses the opencode it was about
     * to start, or says so on that session's own line. Never anyone else's line.
     */
    const scrubOpencodeAs = Effect.fnUntraced(function* (
      sessionId: SessionId,
      workspace: WorkspaceRef,
      as: PersonExec,
      when: "before" | "after" | "prepare",
    ) {
      if (
        yield* harnessLiveFor(
          SealantWorkspaceId.make(workspace.id),
          as.person.accountId,
          "opencode",
        )
      ) {
        yield* Effect.logInfo(
          "session engine: opencode in-app logins left for now · another opencode of theirs runs here",
        ).pipe(Effect.annotateLogs({ sessionId, person: as.person.name, when }));
        return { outcome: "skipped" as const, reason: null };
      }
      const database = opencodeDatabaseOf(as.places.home);
      let reason = "the scrub did not run";
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) yield* Effect.sleep(Duration.seconds(1));
        const ran = yield* execAsPerson(workspace, as, opencodeScrubArgv([database])).pipe(
          Effect.result,
        );
        // An executor that is going (a Stop) runs nothing more: its next one's prepare scrubs.
        if (ran._tag === "Failure") {
          yield* Effect.logWarning("session engine: opencode in-app logins not removed").pipe(
            Effect.annotateLogs({
              sessionId,
              person: as.person.name,
              when,
              reason: ran.failure.message,
            }),
          );
          return { outcome: "failed" as const, reason: ran.failure.message };
        }
        const result = ran.success;
        const outcomes = parseOpencodeScrub(result.stdout);
        const failed = outcomes.find((outcome) => outcome.outcome === "failed");
        if (failed === undefined && result.exitCode === 0) {
          const rows = outcomes.reduce((sum, outcome) => sum + outcome.rows, 0);
          if (rows > 0) {
            yield* Effect.logInfo("session engine: opencode in-app logins removed · observed").pipe(
              Effect.annotateLogs({ sessionId, person: as.person.name, when, rows }),
            );
          }
          return { outcome: "scrubbed" as const, reason: null };
        }
        reason =
          failed?.reason ??
          (result.stderr.trim() || `the scrub ended with exit ${result.exitCode}`);
      }
      yield* Effect.logWarning("session engine: opencode in-app logins not removed").pipe(
        Effect.annotateLogs({ sessionId, person: as.person.name, when, reason }),
      );
      // Said on the line of the session whose opencode ended, and only there.
      if (when === "after") {
        yield* noteLaunchWords(sessionId, opencodeScrubFailedWords(reason)).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: note launch words failed; skipped",
          }),
        );
      }
      return { outcome: "failed" as const, reason };
    });

    /**
     * A person's own deliveries in a person-layout executor (docs/adr/0016, Delivery 15), into
     * their own home, as them, never anyone else's:
     * - at their first process there (`made`): their dotfiles through the platform's
     *   `dotfiles.apply`, then Mend's links put back over them and Mend's default shell profile
     *   where the dotfiles left none;
     * - then, beside each other: their skills and secret files (first process, and every agent
     *   start), their memory (agents of sessions never shared), their pi profile (a pi, unless
     *   one of theirs runs here already), their Codex conversations (a Codex), and the opencode
     *   scrub (an opencode, before it starts).
     * One exec reads what Mend last delivered there (`personRecordsExec`). Best-effort but for
     * the pi profile, which stops the start as it stops a shared launch. Serialised per person
     * and executor.
     */
    const deliverToPerson = Effect.fn("SessionEngine.deliverToPerson")(function* (input: {
      readonly session: Session;
      readonly workspace: WorkspaceRef;
      readonly home: PersonHome;
      /** An agent of the session starts (everything it needs); else a shell or a Service. */
      readonly agent: boolean;
      /** What the agent runs. */
      readonly harness: string;
      /**
       * The launcher's dotfiles as the cold launch resolved them; absent: resolved here for this
       * person, when this is their first process.
       */
      readonly dotfiles?: {
        readonly archives: ReadonlyArray<DotfilesArchive>;
        readonly record: SessionDotfiles;
      };
      /** The conversation the agent resumes, by provider session id (decision 14's copy). */
      readonly resumeId?: string | null;
      /**
       * The agent runs in a conversation home (decision 6): no skills, memory, pi profile or
       * carried conversations of the person's own are read there, so none is delivered.
       */
      readonly conversation?: boolean;
    }) {
      const { session, workspace, home } = input;
      const personal = input.conversation !== true;
      // An opencode conversation from a prerelease's shared home is never opened per person
      // (decision 14): its database was the shared home's.
      if (
        input.agent &&
        input.harness === "opencode" &&
        input.resumeId !== undefined &&
        input.resumeId !== null &&
        (yield* opencodeFromSharedHome(session, workspace.id, input.resumeId))
      ) {
        return yield* new LaunchRefusedError({
          reason: "opencode-pre-release",
          message: OPENCODE_PRE_RELEASE_REFUSAL,
        });
      }
      const project = yield* projects.byId(session.projectId).pipe(
        Effect.mapError(
          (error) =>
            new LaunchStepFailedError({
              reason: "project-unread",
              message: error.message,
              cause: error,
            }),
        ),
      );
      const as: PersonExec = {
        person: home.identity,
        user: home.user,
        sessionId: session.id,
        places: personPlacesOf(HARNESS_HOME_MOUNT_PATH, home.identity),
      };
      return yield* personDeliveryLock(workspace.id, home.identity.accountId).withPermit(
        Effect.gen(function* () {
          const records = parsePersonRecords(
            yield* execAsPerson(
              workspace,
              as,
              personRecordsExec(as.places, {
                memoryDelivered: personSavedPathOf(AGENT_MEMORY_DELIVERED),
              }),
            ).pipe(
              Effect.map((result) => result.stdout),
              Effect.orElseSucceed(() => ""),
            ),
          );
          // Their first process in this executor: once, whatever was released or restarted
          // since, as the executor itself records it (`FIRST_PROCESS_DONE` in their home).
          // Their `install.sh` if it still runs from an earlier start (review of mend#569, P3-2):
          // this start waits for it, or says it runs, as their first did.
          let bootstrap: DotfilesBootstrap | null =
            personBootstraps.get(personKeyOf(workspace.id, home.identity.accountId)) ?? null;
          if ((records.get("first-done") ?? null) === null) {
            const image =
              session.workspaceImage ??
              (yield* sessionExecutors
                .executorSessionOf(SealantWorkspaceId.make(workspace.id))
                .pipe(Effect.orDie))?.workspaceImage ??
              project.workspaceImage;
            const dotfiles = yield* applyPersonDotfiles(
              session,
              project,
              workspace,
              image,
              as,
              input.dotfiles,
            );
            bootstrap = dotfiles.bootstrap ?? bootstrap;
            // While their apply still runs nothing marks them done: it does once it lands.
            const profiled = yield* applyDefaultShellProfile(
              session.id,
              workspace,
              project,
              image,
              as,
              { mark: !dotfiles.pending },
            );
            // Marked done whatever ran: with no dotfiles and no profile, one small exec.
            if (!dotfiles.pending && !dotfiles.marked && !profiled) {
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
          }
          const delivery: PersonDelivery = { ...as, records };
          const firstOrAgent = home.made || input.agent;
          const said =
            (what: string) =>
            <E extends { readonly message: string }, R>(
              effect: Effect.Effect<void, E, R>,
            ): Effect.Effect<void, never, R> =>
              effect.pipe(
                Effect.catch((error) =>
                  Effect.logWarning(`session engine: ${what} not delivered to a person`).pipe(
                    Effect.annotateLogs({
                      sessionId: session.id,
                      person: home.identity.name,
                      message: error.message,
                    }),
                  ),
                ),
              );
          const samePersonPiLive =
            input.agent && input.harness === "pi"
              ? yield* harnessLiveFor(
                  SealantWorkspaceId.make(workspace.id),
                  home.identity.accountId,
                  "pi",
                )
              : false;
          const [, , , , carried] = yield* Effect.all(
            [
              firstOrAgent && personal
                ? deliverSkillsToWorkspace(session, project, workspace, delivery).pipe(
                    said("skills"),
                  )
                : Effect.void,
              input.agent && personal && neverShared(session)
                ? deliverAgentMemory(session, project, workspace, delivery).pipe(
                    said("agent memory"),
                  )
                : Effect.void,
              firstOrAgent
                ? deliverSecretFiles(session, workspace, delivery).pipe(
                    Effect.catch((error) =>
                      Effect.logWarning("session engine: secret files were not written").pipe(
                        Effect.annotateLogs({ sessionId: session.id, message: error.message }),
                        Effect.andThen(
                          noteLaunchWords(
                            session.id,
                            `${SECRET_FILES_SUMMARY_PREFIX} · not written · ${error.message}`,
                          ).pipe(
                            Effect.ignore({
                              log: "Warn",
                              message: "session engine: note launch words failed; skipped",
                            }),
                          ),
                        ),
                      ),
                    ),
                  )
                : Effect.void,
              // Each person's pi runs on their own profile in their own home: another person's
              // live pi changes nothing here (decision 7, Delivery 11).
              input.agent && personal && input.harness === "pi" && !samePersonPiLive
                ? deliverPiProfile(session, project, workspace, as.person.accountId, as)
                : Effect.void,
              input.agent && personal && input.harness === "codex"
                ? carryCodexConversations(session, project, workspace, as).pipe(
                    catchUnlessInterrupted((cause) =>
                      Effect.logWarning(
                        "session engine: codex conversations were not carried",
                      ).pipe(
                        Effect.annotateLogs({
                          sessionId: session.id,
                          cause: Cause.pretty(cause),
                        }),
                        Effect.as<ReadonlyArray<string>>([]),
                      ),
                    ),
                  )
                : Effect.succeed<ReadonlyArray<string>>([]),
              // Decision 8a: before this person's opencode starts, what an exit Mend did not see
              // left behind goes.
              input.agent && input.harness === "opencode"
                ? scrubOpencodeAs(session.id, workspace, as, "before").pipe(
                    Effect.flatMap((scrub) =>
                      scrub.outcome === "failed"
                        ? Effect.fail(
                            new LaunchStepFailedError({
                              reason: "opencode-login-not-removed",
                              message: `opencode's data still holds an in-app login Mend could not remove (${scrub.reason ?? "unknown"}), so opencode was not started; start it again`,
                            }),
                          )
                        : Effect.void,
                    ),
                  )
                : Effect.void,
              // A conversation from before the worktree ran per person, into its owner's `P`.
              input.agent && personal && input.resumeId !== undefined && input.resumeId !== null
                ? copyPreReleaseConversation(session, workspace, as, input.harness, input.resumeId)
                : Effect.void,
            ],
            { concurrency: "unbounded" },
          );
          return { carried, bootstrap } satisfies PersonDelivered;
        }),
      );
    });

    /** Whether `accountId` has an agent of `harness` live in the executor already. */
    const harnessLiveFor = Effect.fnUntraced(function* (
      workspaceId: SealantWorkspaceId,
      accountId: string,
      harness: string,
    ) {
      for (const process of yield* processes.listLiveForWorkspace(workspaceId)) {
        if (process.harness !== harness || !AGENT_PROCESS_KINDS.has(process.kind)) continue;
        const owner = yield* sessions.byId(process.sessionId).pipe(
          Effect.map((row) => row.ownerUserId),
          Effect.orElseSucceed(() => null),
        );
        if (owner === accountId) return true;
      }
      return false;
    });

    return PersonHomeDeliveries.of({ scrubOpencodeAs, deliverToPerson });
  });
  static readonly layerNoDeps: Layer.Layer<
    PersonHomeDeliveries,
    never,
    | WorkspaceFiles
    | PersonDotfiles
    | DotfilesBootstraps
    | ConversationCarries
    | AgentMemoryDelivery
    | SkillsDelivery
    | SecretFilesDelivery
    | SessionWords
    | ExecutorPickups
    | PreReleaseMigration
    | SessionExecutorsRepo
    | SessionsRepo
    | ProjectsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    PersonHomeDeliveries,
    never,
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | UserGitAuthorRepo
    | PersonLayoutPlatform
    | HarnessLayoutConfig
    | (
        | SessionExecutorsRepo
        | SessionsRepo
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | NetworkConfig
        | SealantPlatformServices
        | ResourceRuntime
        | CaptureDrainPolicy
      )
    | WorktreesRepo
    | HotWorkspacesRepo
    | SessionRepository
    | SourcePolicy
    | InstanceRolesRepo
    | UserDotfilesRepo
    | DotfilesStore
    | DotfilesCloner
    | ResourceStatusReads
    | RemovalFencesRepo
    | ProjectServiceRecipesRepo
    | SkillsRepo
    | PiProfilesRepo
    | SecretCipher
    | McpServersRepo
    | SecretFilesRepo
    | DopplerRepo
    | OrganizationMembersRepo
    | HarnessLayoutsRepo
    | LinuxIdentitiesRepo
    | ExecutorRetirementsRepo
    | SharedConversationsRepo
    | AgentMemoryHomesRepo
    | AgentMemoryRepo
    | SessionHistoryRepo
    | CaptureRetentionRepo
    | SessionLaunchRecordsRepo
    | SessionListsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionLifecycleRepo
    | ProjectsRepo
    | SessionProcessesRepo
    | SessionProcessObservationsRepo
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          ExecutorPickups.layer,
          SessionWords.layer,
          PreReleaseMigration.layer,
          Layer.mergeAll(PersonDotfiles.layer, DotfilesBootstraps.layer),
          DotfilesBootstraps.layer,
          WorkspaceFiles.layer,
          SkillsDelivery.layer,
          AgentMemoryDelivery.layer,
          SecretFilesDelivery.layer,
          ConversationCarries.layer,
        ),
      ),
    ),
  );
}
