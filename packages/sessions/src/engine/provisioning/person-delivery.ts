import {
  SessionsRepo,
  SessionExecutorsRepo,
  ProjectRepositories,
  type ProjectsRepo,
  SessionProcessesRepo,
  ServicesRepo,
  type OrganizationSettingsRepo,
  type SessionChannelTokensRepo,
  type UserGitAuthorRepo,
  type AgentMemoryRepo,
  type WorktreesRepo,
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
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type ExecutorRetirementsRepo,
  type SharedConversationsRepo,
  type LinuxIdentitiesRepo,
  type AgentMemoryHomesRepo,
  type CaptureRetentionRepo,
  type SessionLifecycleRepo,
  type SessionLaunchRecordsRepo,
  type SessionListsRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
} from "@mend/db";
import { type WorktreeId, SealantWorkspaceId } from "@mend/domain";
import { type Session } from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  forkSealantBackground,
  SealantPlatformError,
  type ProcessUser,
  type DotfilesBootstrap,
  type PlacedLogins,
  type WorkspaceRef,
  type PersonLayoutPlatform,
  type SealantPlatformServices,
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
import { Effect, Deferred, Context, Layer, type Scope } from "effect";

import type { CaptureRuntime, CaptureDrainPolicy } from "../../capture-runtime.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import type { PersonHome, HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { makeHeadPeopleCheck } from "../../head-people.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import type { SessionRepository } from "../../session-repository.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { type EngineRefusal } from "../refusals.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import { SessionWords } from "../session-words.ts";
import { PersonHomeDeliveries } from "./person-home-deliveries.ts";

/** What a person's deliveries leave for the start that waits on them. */
export interface PersonDelivered {
  /** The Codex conversations carried in (never this session's own). */
  readonly carried: ReadonlyArray<string>;
  /** Their dotfiles' `install.sh`, running beside whatever starts now; null: none. */
  readonly bootstrap: DotfilesBootstrap | null;
}

/** A process started as a person in a person-layout executor, the people living in a workspace, and the logins released once they leave. */
export interface PersonDeliveriesShape {
  /**
   * The people with a live process in an executor (docs/adr/0016, decision 5): the person a
   * process runs as, recorded on it (a shared conversation's process runs as its sender);
   * for a row from before that was recorded, a Service's whoever started it, anything else
   * its session's owner. Read only where Mend holds a home that an idle person's could be.
   */
  readonly peopleLiveIn: (workspaceId: SealantWorkspaceId) => Effect.Effect<ReadonlySet<string>>;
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
}

/** A process started as a person in a person-layout executor, the people living in a workspace, and the logins released once they leave. */
export class PersonDeliveries extends Context.Service<PersonDeliveries, PersonDeliveriesShape>()(
  "@mend/sessions/engine/provisioning/PersonDeliveries",
) {
  static readonly make: Effect.Effect<
    PersonDeliveriesShape,
    never,
    | Scope.Scope
    | ServicesRepo
    | SessionPrincipals
    | SessionWords
    | ExecutorIdentity
    | ExecutorLayouts
    | PersonHomeDeliveries
    | SessionExecutorsRepo
    | SessionsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const sessions = yield* SessionsRepo;
    const sessionExecutors = yield* SessionExecutorsRepo;
    const processes = yield* SessionProcessesRepo;
    const services = yield* ServicesRepo;
    const { capture } = yield* SessionPrincipals;
    const { remoteSshResetLine } = yield* SessionWords;
    const { executorLaunchIdOf } = yield* ExecutorIdentity;
    const { layoutSteps } = yield* ExecutorLayouts;
    const { deliverToPerson } = yield* PersonHomeDeliveries;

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
          : capture.chains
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
              launcher: sessionExecutors.executorSessionOf(workspaceId).pipe(
                Effect.orDie,
                Effect.map((creator) => creator?.ownerUserId ?? null),
              ),
            })
            .pipe(forkSealantBackground(scope), Effect.asVoid)
        : Effect.void;

    return PersonDeliveries.of({ peopleLiveIn, startAsPerson, headHoldsPeople });
  });
  static readonly layerNoDeps: Layer.Layer<
    PersonDeliveries,
    never,
    | ServicesRepo
    | SessionPrincipals
    | SessionWords
    | ExecutorIdentity
    | ExecutorLayouts
    | PersonHomeDeliveries
    | SessionExecutorsRepo
    | SessionsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    PersonDeliveries,
    never,
    | ServicesRepo
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SealantPlatformServices
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | UserGitAuthorRepo
    | PersonLayoutPlatform
    | HarnessLayoutConfig
    | ResourceRuntime
    | CaptureDrainPolicy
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
    | ExecutorRetirementsRepo
    | HarnessLayoutsRepo
    | SharedConversationsRepo
    | LinuxIdentitiesRepo
    | AgentMemoryHomesRepo
    | AgentMemoryRepo
    | SessionHistoryRepo
    | CaptureRetentionRepo
    | SessionExecutorsRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | SessionLaunchRecordsRepo
    | SessionListsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionProcessesRepo
    | ProjectsRepo
    | SessionProcessObservationsRepo
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          ExecutorLayouts.layer,
          ExecutorIdentity.layer,
          SessionWords.layer,
          PersonHomeDeliveries.layer,
        ),
      ),
    ),
  );
}
