import {
  SessionsRepo,
  ProjectsRepo,
  SessionProcessesRepo,
  ServicesRepo,
  type OrganizationSettingsRepo,
  type SessionChannelTokensRepo,
  type UserGitAuthorRepo,
  type AgentMemoryRepo,
  type WorktreesRepo,
  type OrganizationsRepo,
  type HotWorkspacesRepo,
  type UserAgentLoginsRepo,
  type SessionHistoryRepo,
  type HarnessLayoutsRepo,
  type UserDotfilesRepo,
  type InstanceRolesRepo,
  type RemovalFencesRepo,
  type ProjectServiceRecipesRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type McpServersRepo,
  type SecretFilesRepo,
  type DopplerRepo,
} from "@mend/db";
import { type SessionId, type WorktreeId, SealantWorkspaceId } from "@mend/domain";
import { type Session, type SessionDotfiles, AGENT_PROCESS_KINDS } from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  forkSealantBackground,
  SealantPlatformError,
  type ProcessUser,
  type DotfilesArchive,
  type DotfilesBootstrap,
  type PlacedLogins,
  type WorkspaceRef,
  type SealantClient,
  type PersonLayoutPlatform,
} from "@mend/sealant";
import {
  decodeManifest,
  listCaptureFiles,
  BlobStore,
  type DeploymentConfig,
  type DotfilesStore,
  type SourcePolicy,
  type SecretCipher,
} from "@mend/store";
import { Effect, Cause, Duration, Deferred, Context, Layer, type Scope } from "effect";

import { AGENT_MEMORY_DELIVERED } from "../../agent-memory.ts";
import { type CaptureRuntime, type CaptureDrainPolicy } from "../../capture-runtime.ts";
import { type DotfilesCloner } from "../../dotfiles.ts";
import { type PersonHome, type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { HARNESS_HOME_MOUNT_PATH } from "../../harness-state.ts";
import { makeHeadPeopleCheck } from "../../head-people.ts";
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
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { type PersonExec, neverShared } from "../executors.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { ExecutorPickups } from "../executors/pickups.ts";
import { PreReleaseMigration } from "../executors/pre-release-migration.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { type EngineRefusal, LaunchRefusedError, LaunchStepFailedError } from "../refusals.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { SECRET_FILES_SUMMARY_PREFIX, SessionWords } from "../session-words.ts";
import { AgentMemoryDelivery } from "./agent-memory-delivery.ts";
import { ConversationCarries } from "./conversation-carry.ts";
import { PersonDotfiles } from "./person-dotfiles.ts";
import { type PersonDelivery, personKeyOf } from "./person-in-executor.ts";
import { SecretFilesDelivery } from "./secret-files-delivery.ts";
import { SkillsDelivery } from "./skills-delivery.ts";
import { WorkspaceFiles } from "./workspace-files.ts";

/** What a person's deliveries leave for the start that waits on them. */
export interface PersonDelivered {
  /** The Codex conversations carried in (never this session's own). */
  readonly carried: ReadonlyArray<string>;
  /** Their dotfiles' `install.sh`, running beside whatever starts now; null: none. */
  readonly bootstrap: DotfilesBootstrap | null;
}

/** Everything Mend delivers into one person's home in a person-layout executor, and a process started as that person. */
export interface PersonDeliveriesShape {
  /**
   * The people with a live process in an executor (docs/adr/0016, decision 5): the person a
   * process runs as, recorded on it (a shared conversation's process runs as its sender);
   * for a row from before that was recorded, a Service's whoever started it, anything else
   * its session's owner. Read only where Mend holds a home that an idle person's could be.
   */
  readonly peopleLiveIn: (workspaceId: SealantWorkspaceId) => Effect.Effect<ReadonlySet<string>>;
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
   * The user a session's process starts as in its executor (docs/adr/0016): its owner's own
   * user in a person-layout executor (made there at their first process), null elsewhere,
   * where it runs as root as before. Shells and Services run as the session's owner until the
   * caller is known here (Delivery 13); in a person executor only the owner opens them today.
   */
  /**
   * The user a process of `session` starts as in a person-layout executor (docs/adr/0016,
   * decision 1): `person`'s, read only once the worktree can run the person layout, so a
   * shared executor asks nothing more than before. Null: it runs as root, as before.
   */
  readonly startAsPerson: (
    session: Session,
    workspace: WorkspaceRef,
    person: Effect.Effect<string | null>,
    harness: string,
    options?: {
      readonly agent: boolean;
      readonly resumeId?: string | null;
      readonly conversation?: boolean;
    },
  ) => Effect.Effect<
    {
      readonly user: ProcessUser;
      readonly env: Readonly<Record<string, string>>;
      /** The line's words for an optional login sealant left out of the person's put. */
      readonly loginsLeftOut: ReadonlyArray<string>;
      /** What each login in the person's home spends (`processAs`). */
      readonly logins: PlacedLogins;
      /** What the person's deliveries left for the start (Delivery 15); null: none ran. */
      readonly delivered: PersonDelivered | null;
    } | null,
    SealantPlatformError | EngineRefusal
  >;
  /**
   * Whether a worktree's head capture holds a person's saved directory (`harness/people/`):
   * person, record or not (docs/adr/0016, decision 14). Capture 0 is Mend's own and never
   * holds one, so only a worktree that has run is read. Unreadable reads as holding none: the
   * record, written before any person process runs, is what decides.
   */
  readonly headHoldsPeople: (worktreeId: WorktreeId) => Effect.Effect<boolean>;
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

/** Everything Mend delivers into one person's home in a person-layout executor, and a process started as that person. */
export class PersonDeliveries extends Context.Service<PersonDeliveries, PersonDeliveriesShape>()(
  "@mend/sessions/engine/provisioning/PersonDeliveries",
) {
  static readonly make: Effect.Effect<
    PersonDeliveriesShape,
    never,
    | WorkspaceFiles
    | PersonDotfiles
    | ConversationCarries
    | AgentMemoryDelivery
    | SkillsDelivery
    | SecretFilesDelivery
    | Scope.Scope
    | SessionsRepo
    | SessionProcessesRepo
    | ServicesRepo
    | ProjectsRepo
    | SessionPrincipals
    | SessionWords
    | ExecutorIdentity
    | ExecutorLayouts
    | ExecutorPickups
    | PreReleaseMigration
  > = Effect.gen(function* () {
    const { applyDefaultShellProfile } = yield* WorkspaceFiles;
    const { applyPersonDotfiles, personBootstraps, personDeliveryLock } = yield* PersonDotfiles;
    const { carryCodexConversations, copyPreReleaseConversation } = yield* ConversationCarries;
    const { deliverAgentMemory } = yield* AgentMemoryDelivery;
    const { deliverPiProfile, deliverSkillsToWorkspace } = yield* SkillsDelivery;
    const { deliverSecretFiles } = yield* SecretFilesDelivery;
    const scope = yield* Effect.scope;
    const sessions = yield* SessionsRepo;
    const processes = yield* SessionProcessesRepo;
    const services = yield* ServicesRepo;
    const projects = yield* ProjectsRepo;
    const { capture } = yield* SessionPrincipals;
    const { remoteSshResetLine, noteLaunchWords } = yield* SessionWords;
    const { executorLaunchIdOf } = yield* ExecutorIdentity;
    const { layoutSteps } = yield* ExecutorLayouts;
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
              (yield* sessions.executorSessionOf(SealantWorkspaceId.make(workspace.id)))
                ?.workspaceImage ??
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
                    Effect.catchCause((cause) =>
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

    /**
     * Whether a worktree's head capture holds a person's saved directory (`harness/people/`):
     * person, record or not (docs/adr/0016, decision 14). Capture 0 is Mend's own and never
     * holds one, so only a worktree that has run is read. Unreadable reads as holding none: the
     * record, written before any person process runs, is what decides.
     */
    const headHoldsPeople = makeHeadPeopleCheck({
      head: (worktreeId: WorktreeId) =>
        capture === null
          ? Effect.succeed(null)
          : capture.repo
              .headOf(worktreeId)
              .pipe(
                Effect.map((chain) =>
                  chain === null || chain.head === null
                    ? null
                    : { key: chain.head.manifestKey, n: chain.headN },
                ),
              ),
      holdsPeople: (manifestKey) =>
        capture === null
          ? Effect.succeed(false)
          : capture.blobs.get(manifestKey).pipe(
              Effect.flatMap((bytes) => decodeManifest(manifestKey, bytes)),
              // One file is enough to say yes.
              Effect.flatMap((manifest) =>
                listCaptureFiles(manifest, "workspace", "harness/people", { limit: 1 }),
              ),
              Effect.provideService(BlobStore, capture.blobs),
              Effect.map((listed) => listed.length > 0),
            ),
    });

    /**
     * The user a session's process starts as in its executor (docs/adr/0016): its owner's own
     * user in a person-layout executor (made there at their first process), null elsewhere,
     * where it runs as root as before. Shells and Services run as the session's owner until the
     * caller is known here (Delivery 13); in a person executor only the owner opens them today.
     */
    /**
     * The user a process of `session` starts as in a person-layout executor (docs/adr/0016,
     * decision 1): `person`'s, read only once the worktree can run the person layout, so a
     * shared executor asks nothing more than before. Null: it runs as root, as before.
     */
    const startAsPerson = (
      session: Session,
      workspace: WorkspaceRef,
      person: Effect.Effect<string | null>,
      /** What the process runs: the session's harness for its agent, `shell` for anything else. */
      harness: string,
      /**
       * An agent of the session starts: everything it needs is delivered (`deliverToPerson`).
       * `conversation`: it runs in a conversation home, where nothing personal is read, so only
       * what its tools need (secret files, a first process's dotfiles) is delivered.
       */
      options: {
        readonly agent: boolean;
        readonly resumeId?: string | null;
        readonly conversation?: boolean;
      } = { agent: false },
    ): Effect.Effect<
      {
        readonly user: ProcessUser;
        readonly env: Readonly<Record<string, string>>;
        /** The line's words for an optional login sealant left out of the person's put. */
        readonly loginsLeftOut: ReadonlyArray<string>;
        /** What each login in the person's home spends (`processAs`). */
        readonly logins: PlacedLogins;
        /** What the person's deliveries left for the start (Delivery 15); null: none ran. */
        readonly delivered: PersonDelivered | null;
      } | null,
      SealantPlatformError | EngineRefusal
    > =>
      Effect.gen(function* () {
        if (capture === null || session.ownerUserId === null) return null;
        if (!(yield* layoutSteps.mayRunPerson(session.worktreeId))) return null;
        const accountId = (yield* person) ?? session.ownerUserId;
        // The person's deliveries start once their user and home exist, beside the write of
        // their logins; the process starts once both are done (docs/adr/0016, Performance).
        const homeReady = yield* Deferred.make<PersonHome | null>();
        const started = layoutSteps
          .processAs({
            workspace,
            launchId: yield* executorLaunchIdOf(session, SealantWorkspaceId.make(workspace.id)),
            accountId,
            sessionId: session.id,
            worktreeId: session.worktreeId,
            harness,
            live: peopleLiveIn(SealantWorkspaceId.make(workspace.id)),
            homeReady,
            onSshReset: remoteSshResetLine(session.id),
          })
          .pipe(Effect.ensuring(Deferred.succeed(homeReady, null)));
        // Only an agent's start, or a person's first process here, delivers anything.
        const delivered = Deferred.await(homeReady).pipe(
          Effect.flatMap((home) =>
            home === null || (!options.agent && !home.made)
              ? Effect.succeed(null)
              : deliverToPerson({
                  session,
                  workspace,
                  home,
                  agent: options.agent,
                  harness,
                  resumeId: options.resumeId ?? null,
                  conversation: options.conversation === true,
                }),
          ),
        );
        const [as, deliveries] = yield* Effect.all([started, delivered], {
          concurrency: 2,
        }).pipe(
          // A start that failed, whenever it failed (a delivery may fail while the person's login
          // write is still in flight, and sealant finishes a write its caller abandoned): the idle
          // check releases the logins and Mend token of anyone with nothing live here, after
          // their start's grace (review of mend#566, P3-3 and round 2 P3-1). The launcher's
          // create-time home is never released.
          Effect.onError(() => releaseIdleLogins(SealantWorkspaceId.make(workspace.id), workspace)),
        );
        return as === null ? null : { ...as, delivered: deliveries };
      });

    /**
     * The people with a live process in an executor (docs/adr/0016, decision 5): the person a
     * process runs as, recorded on it (a shared conversation's process runs as its sender);
     * for a row from before that was recorded, a Service's whoever started it, anything else
     * its session's owner. Read only where Mend holds a home that an idle person's could be.
     */
    const peopleLiveIn = (workspaceId: SealantWorkspaceId): Effect.Effect<ReadonlySet<string>> =>
      Effect.gen(function* () {
        const live = yield* processes.listLiveForWorkspace(workspaceId);
        const owners = new Map<string, string | null>();
        const people = new Set<string>();
        for (const process of live) {
          if (process.runsAs !== null) {
            people.add(process.runsAs);
            continue;
          }
          if (process.kind === "service" && process.serviceId !== null) {
            const startedBy = yield* services.startedByOf(process.serviceId);
            if (startedBy !== null) {
              people.add(startedBy);
              continue;
            }
          }
          if (!owners.has(process.sessionId)) {
            const owner = yield* sessions.byId(process.sessionId).pipe(
              Effect.map((session) => session.ownerUserId),
              Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)),
            );
            owners.set(process.sessionId, owner);
          }
          const owner = owners.get(process.sessionId) ?? null;
          if (owner !== null) people.add(owner);
        }
        return people;
      });

    /**
     * The idle check of `releaseLoginsAfterExit`, for an executor whose handle is in hand: a
     * person with a home and nothing live has it released, after the grace. Off the caller's
     * path.
     */
    const releaseIdleLogins = (
      workspaceId: SealantWorkspaceId,
      workspace: WorkspaceRef,
    ): Effect.Effect<void> =>
      layoutSteps.holdsReleasable(workspaceId)
        ? layoutSteps
            .releaseIdle({
              workspaceId,
              workspace: Effect.succeed(workspace),
              live: peopleLiveIn(workspaceId),
              launcher: sessions
                .executorSessionOf(workspaceId)
                .pipe(Effect.map((creator) => creator?.ownerUserId ?? null)),
            })
            .pipe(forkSealantBackground(scope), Effect.asVoid)
        : Effect.void;

    return PersonDeliveries.of({
      peopleLiveIn,
      scrubOpencodeAs,
      startAsPerson,
      headHoldsPeople,
      deliverToPerson,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    PersonDeliveries,
    never,
    | WorkspaceFiles
    | PersonDotfiles
    | ConversationCarries
    | AgentMemoryDelivery
    | SkillsDelivery
    | SecretFilesDelivery
    | SessionsRepo
    | SessionProcessesRepo
    | ServicesRepo
    | ProjectsRepo
    | SessionPrincipals
    | SessionWords
    | ExecutorIdentity
    | ExecutorLayouts
    | ExecutorPickups
    | PreReleaseMigration
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    PersonDeliveries,
    never,
    | SessionsRepo
    | SessionProcessesRepo
    | ServicesRepo
    | ProjectsRepo
    | SealantClient
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SessionChannelTokensRepo
    | UserGitAuthorRepo
    | ResourceRuntime
    | CaptureDrainPolicy
    | AgentMemoryRepo
    | WorktreesRepo
    | OrganizationsRepo
    | HotWorkspacesRepo
    | SessionRepository
    | UserAgentLoginsRepo
    | SessionHistoryRepo
    | PersonLayoutPlatform
    | HarnessLayoutConfig
    | HarnessLayoutsRepo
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
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          ExecutorPickups.layer,
          SessionWords.layer,
          PreReleaseMigration.layer,
          PersonDotfiles.layer,
          WorkspaceFiles.layer,
          SkillsDelivery.layer,
          AgentMemoryDelivery.layer,
          SecretFilesDelivery.layer,
          ConversationCarries.layer,
          SessionPrincipals.layer,
          ExecutorLayouts.layer,
          ExecutorIdentity.layer,
        ),
      ),
    ),
  );
}
