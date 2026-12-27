import {
  type SessionNotFoundError,
  type ProjectNotFoundError,
  type AgentTurnNotFoundError,
  SessionsRepo,
  ConversationTurnsRepo,
  ConversationDispatchRepo,
  ProjectRepositories,
  ProjectsRepo,
  OrganizationMembersRepo,
  type OrganizationSettingsRepo,
  type BoatKeysRepo,
  type UserDotfilesRepo,
  type UserGitAuthorRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type AgentMemoryRepo,
  type SecretFilesRepo,
  type McpServersRepo,
  type DopplerRepo,
  type SessionProcessesRepo,
  type ScreensRepo,
  type ServicesRepo,
  type WorktreesRepo,
  type RemovalFencesRepo,
  type SessionHistoryRepo,
  type ImportedConversationsRepo,
  type ReferencesRepo,
  type ProjectMountsRepo,
  type ProjectLinksRepo,
  type SessionRepositoriesRepo,
  type FoldersRepo,
  type InstanceRolesRepo,
  type ProjectEnvironmentRepo,
  type ProjectSecretsRepo,
  type ProjectClusterBindingsRepo,
  type ProjectServiceRecipesRepo,
  type HarnessLayoutsRepo,
  type SessionChannelTokensRepo,
  type HotWorkspacesRepo,
  type UserAgentLoginsRepo,
  type SetupRunsRepo,
  type ServiceForwardsRepo,
  type SessionRunsRepo,
  type SessionPagesRepo,
  type ServiceObservationsRepo,
  type WorktreeChangesRepo,
  type CheckpointsRepo,
  type SessionProcessObservationsRepo,
  type ExecutorRetirementsRepo,
  type SharedConversationsRepo,
  type LinuxIdentitiesRepo,
  type AgentMemoryHomesRepo,
  type CaptureRetentionRepo,
  type SessionExecutorsRepo,
  type SessionLifecycleRepo,
  type SessionLaunchRecordsRepo,
  type SessionListsRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
} from "@mend/db";
import {
  type SessionProcess,
  type AgentTurn,
  type Session,
  OPENCODE_NOT_STEERABLE,
  ANTIGRAVITY_NOT_STEERABLE,
  personalNodeTurnRefusal,
  unchosenLoginSummary,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  PersonLayoutPlatform,
  type WorkspaceRef,
  type SealantPlatformServices,
  SealantWorkspaces,
} from "@mend/sealant";
import {
  type DeploymentConfig,
  type DotfilesStore,
  type SourcePolicy,
  type SecretCipher,
  type MendKeys,
  type AgentBridge,
} from "@mend/store";
import { catchUnlessInterrupted } from "@mend/telemetry";
import { Effect, Cause, Clock, Context, Layer } from "effect";

import { type AccessPolicyStore } from "../../access-policy.ts";
import { type CaptureRuntime, type CaptureDrainPolicy } from "../../capture-runtime.ts";
import { isConversationHarness, foreignReasoningLine } from "../../conversation-home.ts";
import { type DotfilesCloner } from "../../dotfiles.ts";
import { connectWay, type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import { type ServiceHost } from "../../service-host.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { type WorktreeReads } from "../../worktree-reads.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { SteererLogin } from "../errors.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { PersonDeliveries } from "../provisioning/person-delivery.ts";
import { LaunchRefusedError } from "../refusals.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";

/** Who may steer a session's agent and why one is refused, the sign-ins steering keeps, and what a person is told after a failed turn. */
export interface SteeringRefusalsShape {
  /** Why another person's turn is not sent to a process whose person is not recorded. */
  readonly OWNERS_PROCESS_ONLY: "This conversation's agent started before each turn ran on its sender's login, so only its owner sends turns to it. Its next start takes everyone's turns.";
  /** Why a turn queued before shared control was turned off is not sent (decision 6). */
  readonly STEERED_AFTER_SHARING_OFF: "Shared control was turned off, so this turn was not sent.";
  /** A person's own login, as sealant said it stood within the last minute: active only. */
  readonly activeLogins: Map<string, number>;
  readonly steeringRefusal: (session: Session, sender: string) => Effect.Effect<string | null>;
  /** One re-POST of the logins of the person an agent process runs as (`relogin`). */
  readonly reloginAfterFailure: (agentProcess: SessionProcess) => Effect.Effect<void>;
  /**
   * A turn a provider failed because the conversation carries opaque reasoning made on another
   * account (docs/adr/0016, decision 6): its words become the sender's, the provider's and the
   * person who can continue, from the turns' payers. Only where the process ran as a person
   * and an earlier turn of the conversation ran on someone else's account.
   */
  readonly sayForeignReasoning: (
    turn: AgentTurn,
    agentProcess: SessionProcess,
  ) => Effect.Effect<void, SessionNotFoundError | ProjectNotFoundError | AgentTurnNotFoundError>;
  /** `steeringRefusal` on a path that fails with the platform's error (a launch, a follow-up). */
  readonly refuseSteeringAt: (
    session: Session,
    author: string | null,
  ) => Effect.Effect<void, LaunchRefusedError>;
  /**
   * Why `sender` may not send a turn to `session`'s conversation now (docs/adr/0016, decision
   * 6; ADR 0013), or null. opencode is one person's: shared control is not available for it.
   * In a worktree that runs per person, another person's turn runs on their own login, so one
   * who has not connected the harness's provider, or whose login needs reconnecting, is
   * refused before anything is queued; Mend never falls back to the owner's. The owner's own
   * turns ask nothing more, and with the flag off and nothing recorded nothing is read.
   */
  readonly steeringRefusalOf: (
    session: Session,
    sender: string,
  ) => Effect.Effect<{ readonly words: string; readonly login?: SteererLogin } | null>;
}

/** Who may steer a session's agent and why one is refused, the sign-ins steering keeps, and what a person is told after a failed turn. */
export class SteeringRefusals extends Context.Service<SteeringRefusals, SteeringRefusalsShape>()(
  "@mend/sessions/engine/conversation-state/SteeringRefusals",
) {
  static readonly make: Effect.Effect<
    SteeringRefusalsShape,
    never,
    | SealantPlatformServices
    | PersonLayoutPlatform
    | SessionPrincipals
    | ExecutorIdentity
    | ExecutorLayouts
    | PersonDeliveries
    | OrganizationMembersRepo
    | SessionsRepo
    | ConversationDispatchRepo
    | ConversationTurnsRepo
    | ProjectsRepo
  > = Effect.gen(function* () {
    const sealantWorkspaces = yield* SealantWorkspaces;
    const conversationTurns = yield* ConversationTurnsRepo;
    const conversationDispatch = yield* ConversationDispatchRepo;
    const sessions = yield* SessionsRepo;
    const projects = yield* ProjectsRepo;
    const organizations = yield* OrganizationMembersRepo;
    const personPlatform = yield* PersonLayoutPlatform;
    const { owned, capture } = yield* SessionPrincipals;
    const { executorLaunchIdOf } = yield* ExecutorIdentity;
    const { layoutSteps } = yield* ExecutorLayouts;
    const { peopleLiveIn } = yield* PersonDeliveries;

    /** One re-POST of the logins of the person an agent process runs as (`relogin`). */
    const reloginAfterFailure = (agentProcess: SessionProcess): Effect.Effect<void> =>
      Effect.gen(function* () {
        const session = yield* sessions.byId(agentProcess.sessionId);
        // The person the process runs as: a steered turn's sender, not the session's owner
        // (review of mend#684, round 1). Their own logins, into their own home.
        const person = agentProcess.runsAs ?? session.ownerUserId;
        if (person === null) return;
        const launchId = yield* executorLaunchIdOf(session, agentProcess.sealantWorkspaceId);
        if ((yield* layoutSteps.layoutOfLaunch(launchId)) !== "person") return;
        const workspace = yield* owned(agentProcess.sessionId)(
          sealantWorkspaces
            .workspaceStatus(agentProcess.sealantWorkspaceId)
            .pipe(Effect.as<WorkspaceRef>({ id: agentProcess.sealantWorkspaceId })),
        );
        yield* layoutSteps.relogin({
          workspace,
          launchId,
          accountId: person,
          harness: agentProcess.harness ?? session.harness,
          live: peopleLiveIn(agentProcess.sealantWorkspaceId),
        });
      }).pipe(
        catchUnlessInterrupted((cause) =>
          Effect.logWarning("session engine: a person's logins were not written again").pipe(
            Effect.annotateLogs({ processId: agentProcess.id, cause: Cause.pretty(cause) }),
          ),
        ),
      );

    /**
     * A turn a provider failed because the conversation carries opaque reasoning made on another
     * account (docs/adr/0016, decision 6): its words become the sender's, the provider's and the
     * person who can continue, from the turns' payers. Only where the process ran as a person
     * and an earlier turn of the conversation ran on someone else's account.
     */
    const sayForeignReasoning = Effect.fnUntraced(function* (
      turn: AgentTurn,
      agentProcess: SessionProcess,
    ) {
      const sender = agentProcess.runsAs;
      const harness = agentProcess.harness;
      if (sender === null || !isConversationHarness(harness)) return;
      const previous = (yield* conversationTurns.listTurns(turn.sessionId).pipe(Effect.orDie))
        .filter(
          (earlier) =>
            earlier.ordinal < turn.ordinal &&
            earlier.billedUserId !== null &&
            earlier.billedUserId !== sender,
        )
        .at(-1);
      if (previous === undefined || previous.billedUserId === null) return;
      const session = yield* sessions.byId(turn.sessionId);
      const project = yield* projects.byId(session.projectId);
      const members = yield* organizations.members(project.organizationId);
      const nameOf = (userId: string) =>
        members.find((member) => member.userId === userId)?.name ?? "another person";
      yield* conversationDispatch.failTurn(
        turn.id,
        foreignReasoningLine({
          harness,
          sender: nameOf(sender),
          previous: nameOf(previous.billedUserId),
        }),
      );
    });

    /** Why another person's turn is not sent to a process whose person is not recorded. */
    const OWNERS_PROCESS_ONLY =
      "This conversation's agent started before each turn ran on its sender's login, so only its owner sends turns to it. Its next start takes everyone's turns.";

    /** Why a turn queued before shared control was turned off is not sent (decision 6). */
    const STEERED_AFTER_SHARING_OFF = "Shared control was turned off, so this turn was not sent.";

    /** A person's own login, as sealant said it stood within the last minute: active only. */
    const activeLogins = new Map<string, number>();

    const ACTIVE_LOGIN_TTL_MS = 60_000;

    /**
     * Why `sender` may not send a turn to `session`'s conversation now (docs/adr/0016, decision
     * 6; ADR 0013), or null. opencode is one person's: shared control is not available for it.
     * In a worktree that runs per person, another person's turn runs on their own login, so one
     * who has not connected the harness's provider, or whose login needs reconnecting, is
     * refused before anything is queued; Mend never falls back to the owner's. The owner's own
     * turns ask nothing more, and with the flag off and nothing recorded nothing is read.
     */
    const steeringRefusalOf = Effect.fnUntraced(function* (
      session: Session,
      sender: string,
    ): Effect.fn.Return<{ readonly words: string; readonly login?: SteererLogin } | null> {
      if (session.ownerUserId === null || sender === session.ownerUserId) return null;
      const personalNodeRefusal = personalNodeTurnRefusal(session, sender);
      if (personalNodeRefusal !== null) return { words: personalNodeRefusal };
      if (session.harness === "opencode") return { words: OPENCODE_NOT_STEERABLE };
      if (capture === null || !layoutSteps.personPossible()) return null;
      // No hand-over to a process on the sender's own login exists for Antigravity yet: their
      // turn would run on the owner's.
      if (
        session.harness === "antigravity" &&
        (yield* layoutSteps.mayRunPerson(session.worktreeId))
      )
        return { words: ANTIGRAVITY_NOT_STEERABLE };
      if (!isConversationHarness(session.harness)) return null;
      if (!(yield* layoutSteps.mayRunPerson(session.worktreeId))) return null;
      const provider = session.harness === "claude" ? "claude" : "codex";
      const key = `${sender}\u0000${provider}`;
      const now = yield* Clock.currentTimeMillis;
      if ((activeLogins.get(key) ?? 0) > now) return null;
      const login = yield* personPlatform.loginOf(sender, provider);
      const name = provider === "claude" ? "Claude" : "Codex";
      switch (login._tag) {
        case "active":
          activeLogins.set(key, now + ACTIVE_LOGIN_TTL_MS);
          return null;
        case "unchosen": {
          const summary = unchosenLoginSummary(provider, login.count);
          return {
            words: `${summary.wordsAndSessionUse} ${summary.remedy}`,
            login: { provider, state: "unchosen" },
          };
        }
        case "missing":
          return {
            words: `Connect ${name} to steer this session. ${connectWay(provider)}`,
            login: { provider, state: "missing" },
          };
        case "invalid":
          return {
            words: `Your ${name} login needs reconnecting. Reconnect ${name} to steer this session. ${connectWay(provider)}`,
            login: { provider, state: "invalid" },
          };
        case "unreachable":
          // The hand-over's own write refuses a login that is not there.
          return null;
      }
    });

    const steeringRefusal = (session: Session, sender: string) =>
      steeringRefusalOf(session, sender).pipe(Effect.map((refused) => refused?.words ?? null));

    /** `steeringRefusal` on a path that fails with the platform's error (a launch, a follow-up). */
    const refuseSteeringAt = (session: Session, author: string | null) =>
      author === null || author === session.ownerUserId
        ? Effect.void
        : steeringRefusal(session, author).pipe(
            Effect.flatMap((refused) =>
              refused === null
                ? Effect.void
                : Effect.fail(new LaunchRefusedError({ reason: "person-login", message: refused })),
            ),
          );

    return SteeringRefusals.of({
      OWNERS_PROCESS_ONLY,
      STEERED_AFTER_SHARING_OFF,
      activeLogins,
      steeringRefusal,
      reloginAfterFailure,
      sayForeignReasoning,
      refuseSteeringAt,
      steeringRefusalOf,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    SteeringRefusals,
    never,
    | SealantPlatformServices
    | PersonLayoutPlatform
    | SessionPrincipals
    | ExecutorIdentity
    | ExecutorLayouts
    | PersonDeliveries
    | OrganizationMembersRepo
    | SessionsRepo
    | ConversationDispatchRepo
    | ConversationTurnsRepo
    | ProjectsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    SteeringRefusals,
    never,
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SealantPlatformServices
    | ResourceStatusReads
    | CaptureDrainPolicy
    | BoatKeysRepo
    | UserDotfilesRepo
    | UserGitAuthorRepo
    | DotfilesStore
    | DotfilesCloner
    | SkillsRepo
    | PiProfilesRepo
    | SecretFilesRepo
    | McpServersRepo
    | DopplerRepo
    | ScreensRepo
    | ServicesRepo
    | WorktreesRepo
    | RemovalFencesRepo
    | ImportedConversationsRepo
    | ReferencesRepo
    | ProjectMountsRepo
    | ProjectLinksRepo
    | SessionRepositoriesRepo
    | FoldersRepo
    | SourcePolicy
    | InstanceRolesRepo
    | AccessPolicyStore
    | ProjectEnvironmentRepo
    | ProjectSecretsRepo
    | ProjectClusterBindingsRepo
    | SecretCipher
    | ProjectServiceRecipesRepo
    | HarnessLayoutConfig
    | PersonLayoutPlatform
    | ResourceRuntime
    | SessionChannelTokensRepo
    | HotWorkspacesRepo
    | UserAgentLoginsRepo
    | SetupRunsRepo
    | ServiceForwardsRepo
    | SessionRepository
    | SessionRunsRepo
    | SessionPagesRepo
    | ServiceObservationsRepo
    | ServiceHost
    | WorktreeChangesRepo
    | WorktreeReads
    | CheckpointsRepo
    | MendKeys
    | AgentBridge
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
    | SessionLaunchRecordsRepo
    | SessionListsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionsRepo
    | ConversationDispatchRepo
    | ConversationTurnsRepo
    | ProjectsRepo
    | SessionProcessesRepo
    | SessionProcessObservationsRepo
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          ExecutorIdentity.layer,
          ExecutorLayouts.layer,
          SessionPrincipals.layer,
          PersonDeliveries.layer,
        ),
      ),
    ),
  );
}
