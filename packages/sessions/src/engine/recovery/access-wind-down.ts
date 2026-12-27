import type {
  OrganizationSettingsRepo,
  SessionChannelTokensRepo,
  HotWorkspacesRepo,
  UserAgentLoginsRepo,
  AgentMemoryRepo,
  SetupRunsRepo,
  UserGitAuthorRepo,
  McpServersRepo,
  DopplerRepo,
  SessionPagesRepo,
  ServiceObservationsRepo,
  PreviewsRepo,
  WorktreeChangesRepo,
  RemovalFencesRepo,
  CheckpointsRepo,
  SessionHistoryRepo,
  InstanceRolesRepo,
  BoatKeysRepo,
  UserDotfilesRepo,
  SkillsRepo,
  PiProfilesRepo,
  SecretFilesRepo,
  ImportedConversationsRepo,
  ReferencesRepo,
  ProjectMountsRepo,
  ProjectLinksRepo,
  SessionRepositoriesRepo,
  FoldersRepo,
  ProjectEnvironmentRepo,
  ProjectSecretsRepo,
  ProjectClusterBindingsRepo,
  ProjectServiceRecipesRepo,
  SessionGitOpsRepo,
  SessionProcessObservationsRepo,
  OrganizationsRepo,
  PreviewControlsRepo,
  LinuxIdentitiesRepo,
  SharedConversationsRepo,
  ExecutorRetirementsRepo,
  AgentMemoryHomesRepo,
  CaptureRetentionRepo,
  SessionLifecycleRepo,
  SessionCaptureDrainsRepo,
  SessionLaunchRecordsRepo,
  SessionCaptureObservationsRepo,
  SessionExecutorEvidenceRepo,
  SessionRecoveryReadsRepo,
  ProjectRepositories,
} from "@mend/db";
import {
  type ExecutorAccess,
  SessionsRepo,
  SessionExecutorsRepo,
  SessionListsRepo,
  SessionProcessesRepo,
  ProjectsRepo,
  OrganizationMembersRepo,
  AuditEventsRepo,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationSteersRepo,
  type ConversationTurnsRepo,
  type ConversationItemsRepo,
  type ConversationRequestsRepo,
  type ConversationTerminalTurnsRepo,
  type ConversationProtocolStateRepo,
  type HarnessLayoutsRepo,
  SessionRunsRepo,
  ServicesRepo,
  ServiceForwardsRepo,
  WorktreesRepo,
  ScreensRepo,
  type EventPublisher,
} from "@mend/db";
import { SessionId, type OrganizationId, SealantWorkspaceId, type ProjectId } from "@mend/domain";
import { type Session, isLiveProcess } from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import type { PersonLayoutPlatform, SealantPlatformServices } from "@mend/sealant";
import type {
  DeploymentConfig,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
} from "@mend/store";
import { Effect, Cause, Context, Layer } from "effect";

import type { AccessPolicyStore, AccessPolicies } from "../../access-policy.ts";
import type { CaptureRuntime } from "../../capture-runtime.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import { ForwardAdapter } from "../../forward.ts";
import { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import type { WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import { ProtocolHost } from "../../protocol-host.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import { SessionSocketHost } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { ProcessWatch } from "../drains/process-watch.ts";
import { StopRuns } from "../launches/stop-runs.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import {
  WIND_DOWN_ROUNDS,
  WIND_DOWN_RETRY,
  WIND_DOWN_CONCURRENCY,
  STOPPED_NOT_MEMBER,
  EXECUTOR_RETIRED,
  accessStopReason,
} from "../recovery.ts";
import { ServiceStops } from "../service-starts/service-stops.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";

/** What AccessWindDown offers the rest of the engine. */
export interface AccessWindDownShape {
  readonly windDownPerson: (
    userId: string,
    organizationId: OrganizationId,
  ) => Effect.Effect<{ stopped: number; retired: SealantWorkspaceId[]; remaining: number }>;
  readonly reconcileAccess: () => Effect.Effect<{
    stopped: number;
    refused: number;
    retired: SealantWorkspaceId[];
  }>;
}

/**
 * Whoever lost access has nothing left running: a person's wind-down, and the reconciliation that
 * finds them at boot and once a minute.
 */
export class AccessWindDown extends Context.Service<AccessWindDown, AccessWindDownShape>()(
  "@mend/sessions/engine/recovery/AccessWindDown",
) {
  static readonly make: Effect.Effect<
    AccessWindDownShape,
    never,
    | SessionPrincipals
    | ProcessWatch
    | AuditEventsRepo
    | ServiceStops
    | StopRuns
    | OrganizationMembersRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | SessionsRepo
    | ProjectsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    // Mend's own stops for lost access are on the organization's record (`reconcileAccess`).
    const audit = yield* AuditEventsRepo;
    const sessions = yield* SessionsRepo;
    const sessionExecutors = yield* SessionExecutorsRepo;
    const sessionLists = yield* SessionListsRepo;
    const processes = yield* SessionProcessesRepo;
    const projects = yield* ProjectsRepo;
    const organizations = yield* OrganizationMembersRepo;
    const { owned } = yield* SessionPrincipals;
    const { stopServices } = yield* ServiceStops;
    const { stop } = yield* StopRuns;
    const { stopShell } = yield* ProcessWatch;

    /**
     * "Discard unsaved and stop" (the owner's, confirmed and audited by the caller): the one
     * path that ends a workspace while captures are still pending. The agent stops as any stop
     * stops it; a running drain yields; the workspace is terminated and the lease released
     * once that is observed. What the executor had not shipped is gone.
     */
    /**
     * One session's every live process ended, as its owner (the platform calls that end things
     * run as each workspace's creator, whoever that is): Services, then shells, then the agent,
     * with `summary` on the line. What the platform would not close stays live (`notStopped`).
     */
    const endEverythingOf = (sessionId: SessionId, summary: string | null) =>
      owned(sessionId)(
        Effect.gen(function* () {
          yield* stopServices(sessionId, { kind: "system", reason: "session-ended" }).pipe(
            Effect.ignore({
              log: "Warn",
              message: "session engine: stop services failed; skipped",
            }),
          );
          for (const shell of yield* processes.listForSession(sessionId)) {
            if (shell.kind === "shell" && isLiveProcess(shell)) {
              yield* stopShell(shell.id).pipe(
                Effect.ignore({
                  log: "Warn",
                  message: "session engine: stop shell failed; skipped",
                }),
              );
            }
          }
          yield* stop(sessionId, summary).pipe(
            Effect.ignore({ log: "Warn", message: "session engine: stop failed; skipped" }),
          );
        }),
      );

    const windDownPerson = Effect.fnUntraced(function* (
      userId: string,
      organizationId: OrganizationId,
    ) {
      const stopped = new Set<SessionId>();
      const retired = new Set<SealantWorkspaceId>();
      let remaining = 0;
      const organizationOf = new Map<ProjectId, OrganizationId | null>();
      const inOrganization = (session: Session | null) =>
        Effect.gen(function* () {
          if (session === null) return false;
          if (!organizationOf.has(session.projectId)) {
            const project = yield* projects
              .byId(session.projectId)
              .pipe(Effect.catchTag("ProjectNotFoundError", () => Effect.succeed(null)));
            organizationOf.set(session.projectId, project?.organizationId ?? null);
          }
          return organizationOf.get(session.projectId) === organizationId;
        });
      for (let round = 0; round < WIND_DOWN_ROUNDS; round += 1) {
        if (round > 0) yield* Effect.sleep(WIND_DOWN_RETRY);
        // Added back meanwhile: nothing of theirs is ended from here on (review 2, P3-3).
        if ((yield* organizations.membershipIn(organizationId, userId)) !== null) {
          remaining = 0;
          break;
        }
        const live = yield* processes.listLive();
        const owners = new Map<SessionId, string | null>();
        const ownerOf = (sessionId: SessionId) =>
          Effect.gen(function* () {
            if (!owners.has(sessionId)) {
              const row = yield* sessions
                .byId(sessionId)
                .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
              owners.set(
                sessionId,
                (yield* inOrganization(row)) ? (row?.ownerUserId ?? null) : null,
              );
            }
            return owners.get(sessionId) ?? null;
          });
        const theirs = new Set<SealantWorkspaceId>();
        for (const workspaceId of new Set(live.map((process) => process.sealantWorkspaceId))) {
          const creator = yield* sessionExecutors.executorSessionOf(workspaceId).pipe(Effect.orDie);
          if (creator?.ownerUserId === userId && (yield* inOrganization(creator))) {
            theirs.add(workspaceId);
          }
        }
        const own = new Set<SessionId>();
        const others = new Set<SessionId>();
        for (const process of live) {
          if ((yield* ownerOf(process.sessionId)) === userId) own.add(process.sessionId);
          else if (theirs.has(process.sealantWorkspaceId)) others.add(process.sessionId);
        }
        if (round === 0) {
          // Unsettled sessions with nothing live yet (a launch under way) stop too.
          for (const session of yield* sessionLists.listUnsettledForOwner(userId)) {
            if (yield* inOrganization(session)) own.add(session.id);
          }
        }
        remaining = own.size + others.size;
        if (remaining === 0) break;
        // Others first, so the person's own stop finds the executor free and drains it.
        yield* endEach([...others].map((sessionId) => ({ sessionId, summary: EXECUTOR_RETIRED })));
        for (const sessionId of others) stopped.add(sessionId);
        for (const workspaceId of theirs) retired.add(workspaceId);
        yield* endEach([...own].map((sessionId) => ({ sessionId, summary: STOPPED_NOT_MEMBER })));
        for (const sessionId of own) stopped.add(sessionId);
        remaining = 0;
        for (const process of yield* processes.listLive()) {
          const owner = yield* ownerOf(process.sessionId);
          if (owner === userId || theirs.has(process.sealantWorkspaceId)) remaining += 1;
        }
        if (remaining === 0) break;
        yield* Effect.logWarning(
          "session engine: a removed person's processes are still running · trying again",
        ).pipe(Effect.annotateLogs({ userId, remaining, round }));
      }
      let ended = 0;
      for (const sessionId of stopped) if (yield* nothingLive(sessionId)) ended += 1;
      yield* Effect.logInfo("session engine: member wind-down attempted").pipe(
        Effect.annotateLogs({
          userId,
          stopped: ended,
          retired: [...retired].join(", "),
          remaining,
        }),
      );
      return { stopped: ended, retired: [...retired], remaining };
    });

    /**
     * Whether every process of `sessionId` is recorded ended: what a stop is reported by, never
     * the attempt (review 3 of mend#558, P3-1).
     */
    const nothingLive = (sessionId: SessionId) =>
      processes
        .listForSession(sessionId)
        .pipe(Effect.map((rows) => !rows.some((row) => row.exitedAt === null)));

    /**
     * `endEverythingOf` for many sessions, four at once, each on its own: one that dies is logged
     * and the others' stops go on (review 3 of mend#558, P3-4).
     */
    const endEach = (
      targets: ReadonlyArray<{ readonly sessionId: SessionId; readonly summary: string | null }>,
    ) =>
      Effect.forEach(
        targets,
        ({ sessionId, summary }) =>
          endEverythingOf(sessionId, summary).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("session engine: a session could not be wound down").pipe(
                    Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) }),
                  ),
            ),
          ),
        { concurrency: WIND_DOWN_CONCURRENCY, discard: true },
      );

    /**
     * The wind-down as a reconciliation (review 2 of mend#558, P2-1; scoped in review 3, P1): at
     * boot and once a minute, every session with a live process in an executor whose creator Mend
     * recorded is judged by `accessStopReason`, and only lending ends anything: a removed member's
     * sessions, a joiner who can no longer see the project, and the joiners of a creator who is
     * no longer a member (sessions in someone else's executor go first, so the last one's Stop
     * saves and ends it). A session in its owner's own executor never stops for a visibility
     * change. Each stop puts its reason on the session line, is logged with the session, person
     * and reason, and is recorded in the organization's audit log as Mend's.
     */
    const reconcileAccess = Effect.fn("SessionEngine.reconcileAccess")(function* () {
      const live = yield* processes.listLive();
      const inWorkspace = new Map<SealantWorkspaceId, Set<SessionId>>();
      for (const process of live) {
        const set = inWorkspace.get(process.sealantWorkspaceId) ?? new Set<SessionId>();
        set.add(process.sessionId);
        inWorkspace.set(process.sealantWorkspaceId, set);
      }
      const verdicts: Array<{
        readonly sessionId: SessionId;
        readonly owner: string;
        readonly organizationId: ExecutorAccess["project"]["organizationId"];
        readonly workspaceId: SealantWorkspaceId;
        readonly ownExecutor: boolean;
        readonly code: string;
        readonly words: string;
      }> = [];
      for (const [workspaceId, sessionIds] of inWorkspace) {
        for (const sessionId of sessionIds) {
          const row = yield* sessions
            .byId(sessionId)
            .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
          const owner = row?.ownerUserId ?? null;
          if (owner === null) continue;
          const access = yield* sessionExecutors
            .executorAccessOf(workspaceId, owner)
            .pipe(Effect.orDie);
          if (access === null) continue;
          const verdict = accessStopReason(access, owner);
          if (verdict === null) continue;
          verdicts.push({
            sessionId,
            owner,
            organizationId: access.project.organizationId,
            workspaceId,
            ownExecutor: owner === access.creatorUserId,
            ...verdict,
          });
        }
      }
      if (verdicts.length === 0) return { stopped: 0, refused: 0, retired: [] };
      // Sessions in someone else's executor first: the creator's own Stop then finds it free.
      yield* endEach(
        verdicts
          .filter((verdict) => !verdict.ownExecutor)
          .map(({ sessionId, words }) => ({ sessionId, summary: words })),
      );
      yield* endEach(
        verdicts
          .filter((verdict) => verdict.ownExecutor)
          .map(({ sessionId, words }) => ({ sessionId, summary: words })),
      );
      let stopped = 0;
      let refused = 0;
      const retired = new Set<SealantWorkspaceId>();
      for (const verdict of verdicts) {
        const ended = yield* nothingLive(verdict.sessionId);
        if (ended) stopped += 1;
        else refused += 1;
        if (ended && verdict.code === "creator_not_member") retired.add(verdict.workspaceId);
        yield* Effect.logInfo(
          ended
            ? "session engine: access reconciled · session stopped"
            : "session engine: access reconciled · session could not be stopped · retry next minute",
        ).pipe(
          Effect.annotateLogs({
            sessionId: verdict.sessionId,
            owner: verdict.owner,
            reason: verdict.code,
            workspaceId: verdict.workspaceId,
          }),
        );
        if (ended) {
          // Mend's own act: the person whose session it was is its subject's owner, as the row
          // shows them; the reason is Mend's words on the session line.
          yield* audit.record({
            organizationId: verdict.organizationId,
            actorUserId: verdict.owner,
            action: "session.stopped_no_access",
            subjectType: "session",
            subjectId: verdict.sessionId,
            data: { reason: verdict.code, words: verdict.words, by: "mend" },
          });
        }
      }
      return { stopped, refused, retired: [...retired] };
    });

    return AccessWindDown.of({ windDownPerson, reconcileAccess });
  });
  static readonly layerNoDeps: Layer.Layer<
    AccessWindDown,
    never,
    | SessionPrincipals
    | ProcessWatch
    | AuditEventsRepo
    | ServiceStops
    | StopRuns
    | OrganizationMembersRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | SessionsRepo
    | ProjectsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    AccessWindDown,
    never,
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SealantPlatformServices
    | EventPublisher
    | WorkspaceCaller
    | PreviewUrls
    | DopplerRepo
    | ServicesRepo
    | ServiceForwardsRepo
    | ServiceObservationsRepo
    | ServiceHost
    | ForwardAdapter
    | CheckpointsRepo
    | SecretCipher
    | ProjectServiceRecipesRepo
    | SessionRepository
    | ResourceRuntime
    | CaptureDrainPolicy
    | SessionChannelTokensRepo
    | HotWorkspacesRepo
    | UserAgentLoginsRepo
    | SetupRunsRepo
    | WorktreesRepo
    | UserGitAuthorRepo
    | McpServersRepo
    | SessionRunsRepo
    | SessionPagesRepo
    | WorktreeChangesRepo
    | WorktreeReads
    | RemovalFencesRepo
    | SourcePolicy
    | InstanceRolesRepo
    | MendKeys
    | AgentBridge
    | HarnessLayoutConfig
    | PersonLayoutPlatform
    | ResourceStatusReads
    | BoatKeysRepo
    | UserDotfilesRepo
    | DotfilesStore
    | DotfilesCloner
    | SkillsRepo
    | PiProfilesRepo
    | SecretFilesRepo
    | ScreensRepo
    | ImportedConversationsRepo
    | ReferencesRepo
    | ProjectMountsRepo
    | ProjectLinksRepo
    | SessionRepositoriesRepo
    | FoldersRepo
    | AccessPolicyStore
    | ProjectEnvironmentRepo
    | ProjectSecretsRepo
    | ProjectClusterBindingsRepo
    | ProtocolHost
    | WorkspaceGitHooks
    | AuditEventsRepo
    | SessionSocketHost
    | WorkspaceHostUserNamespaces
    | AccessPolicies
    | SessionGitOpsRepo
    | OrganizationsRepo
    | OrganizationMembersRepo
    | PreviewsRepo
    | PreviewControlsRepo
    | HarnessLayoutsRepo
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | ExecutorRetirementsRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | CaptureRetentionRepo
    | SessionLifecycleRepo
    | SessionListsRepo
    | SessionExecutorsRepo
    | SessionCaptureDrainsRepo
    | SessionLaunchRecordsRepo
    | SessionCaptureObservationsRepo
    | SessionExecutorEvidenceRepo
    | SessionsRepo
    | ConversationAdmissionsRepo
    | ConversationDispatchRepo
    | ConversationItemsRepo
    | ConversationProtocolStateRepo
    | ConversationRequestsRepo
    | ConversationSteersRepo
    | ConversationTerminalTurnsRepo
    | ConversationTurnsRepo
    | ProjectsRepo
    | SessionProcessesRepo
    | SessionProcessObservationsRepo
    | SessionRecoveryReadsRepo
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          ProcessWatch.layer,
          ServiceStops.layer,
          StopRuns.layer,
        ),
      ),
    ),
  );
}
