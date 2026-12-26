import {
  type SessionNotFoundError,
  type ProjectNotFoundError,
  EventPublisher,
  SessionsRepo,
  ConversationDispatchRepo,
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
  type PreviewsRepo,
  type WorktreeChangesRepo,
  type CheckpointsRepo,
  type LinuxIdentitiesRepo,
  type SharedConversationsRepo,
  type ExecutorRetirementsRepo,
  type SessionRollbacksRepo,
  type SessionLifecycleRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionExecutorsRepo,
  type SessionListsRepo,
  type ConversationTurnsRepo,
  type SessionLaunchRecordsRepo,
} from "@mend/db";
import { type SessionId } from "@mend/domain";
import {
  type SessionProcess,
  ConversationWait,
  conversationWaitLine,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import { type PersonLayoutPlatform, type SealantPlatformServices } from "@mend/sealant";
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
import { type DotfilesCloner } from "../../dotfiles.ts";
import { type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { ProtocolHost } from "../../protocol-host.ts";
import { type ConversationWait as HostedConversationWait } from "../../protocol-host/shared.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import { type ServiceHost } from "../../service-host.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { type WorktreeReads } from "../../worktree-reads.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { type SwitchStep } from "../conversation-state.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { ConversationStarts } from "../provisioning/conversation-start.ts";
import { SessionBusyError } from "../refusals.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";

/** What a session's conversation waits on (a person's answer, a sign-in), announced as it starts, and given up when its agent switches mode. */
export interface ConversationWaitsShape {
  /**
   * The waiting line changed (decision 6): what holds the next sender's turn, said once per
   * change, or gone once the turn starts.
   */
  readonly recordConversationWait: (
    wait: HostedConversationWait | null,
    sessionId: SessionId,
  ) => Effect.Effect<void>;
  /** People's names in a session's organization, for the lines both of them read. */
  readonly namesFor: (
    sessionId: SessionId,
  ) => Effect.Effect<
    (userId: string | null) => string,
    SessionNotFoundError | ProjectNotFoundError
  >;
  readonly letGoForSwitch: (
    args_0: SwitchStep,
    agent: SessionProcess,
    to: "protocol" | "pty",
    shared: boolean,
  ) => Effect.Effect<void, SessionBusyError>;
  /**
   * The waiting line of each conversation whose next sender's turn waits (docs/adr/0016,
   * decision 6), as both people see it. Memory only: after a restart, dispatch decides again
   * and the line comes back with its first look.
   */
  readonly conversationWaits: Map<SessionId, ConversationWait>;
}

/** What a session's conversation waits on (a person's answer, a sign-in), announced as it starts, and given up when its agent switches mode. */
export class ConversationWaits extends Context.Service<ConversationWaits, ConversationWaitsShape>()(
  "@mend/sessions/engine/conversation-state/ConversationWaits",
) {
  static readonly make: Effect.Effect<
    ConversationWaitsShape,
    never,
    | ProtocolHost
    | ExecutorIdentity
    | ConversationStarts
    | EventPublisher
    | OrganizationMembersRepo
    | SessionsRepo
    | ConversationDispatchRepo
    | ProjectsRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const conversations = yield* ConversationDispatchRepo;
    const protocolHost = yield* ProtocolHost;
    const sessions = yield* SessionsRepo;
    const projects = yield* ProjectsRepo;
    const organizations = yield* OrganizationMembersRepo;
    const { executorLaunchIdOf } = yield* ExecutorIdentity;
    const { takeConversation } = yield* ConversationStarts;
    const publisher = yield* EventPublisher;

    /**
     * The waiting line of each conversation whose next sender's turn waits (docs/adr/0016,
     * decision 6), as both people see it. Memory only: after a restart, dispatch decides again
     * and the line comes back with its first look.
     */
    const conversationWaits = new Map<SessionId, ConversationWait>();

    /** Both people's pages read the line again: it changed, or the turn stopped waiting. */
    const announceWait = Effect.fnUntraced(function* (sessionId: SessionId) {
      const session = yield* sessions.byId(sessionId);
      yield* publisher.publish({
        type: "conversation-wait",
        sessionId,
        projectId: session.projectId,
      });
    });

    /** People's names in a session's organization, for the lines both of them read. */
    const namesFor = Effect.fnUntraced(function* (sessionId: SessionId) {
      const session = yield* sessions.byId(sessionId);
      const project = yield* projects.byId(session.projectId);
      const members = yield* organizations.members(project.organizationId);
      return (userId: string | null) =>
        userId === null
          ? "the agent"
          : (members.find((member) => member.userId === userId)?.name ?? "another person");
    });

    /**
     * The waiting line changed (decision 6): what holds the next sender's turn, said once per
     * change, or gone once the turn starts.
     */
    const recordConversationWait = (wait: HostedConversationWait | null, sessionId: SessionId) =>
      Effect.gen(function* () {
        if (wait === null) {
          if (conversationWaits.delete(sessionId)) yield* announceWait(sessionId);
          return;
        }
        const before = conversationWaits.get(sessionId);
        const same =
          before !== undefined &&
          before.turnId === wait.turnId &&
          before.openTurn === wait.openTurn &&
          JSON.stringify(before.work) === JSON.stringify(wait.work);
        if (same) return;
        const nameOf = yield* namesFor(sessionId);
        conversationWaits.set(
          sessionId,
          new ConversationWait({
            sessionId,
            turnId: wait.turnId,
            runsAs: wait.runsAs,
            sender: wait.sender,
            openTurn: wait.openTurn,
            work: wait.work.map((work) => ({
              kind: work.kind,
              id: work.id,
              description: work.description,
              endable: work.endable,
            })),
            line: conversationWaitLine({
              runsAs: nameOf(wait.runsAs),
              sender: nameOf(wait.sender),
              openTurn: wait.openTurn,
              work: wait.work,
            }),
            since:
              before?.turnId === wait.turnId
                ? before.since
                : new Date(clock.currentTimeMillisUnsafe()),
          }),
        );
        yield* announceWait(sessionId);
      }).pipe(
        catchUnlessInterrupted((cause) =>
          Effect.logWarning("session engine: the waiting line was not said").pipe(
            Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) }),
          ),
        ),
      );

    const letGoForSwitch = Effect.fnUntraced(function* (
      { session, ahead }: SwitchStep,
      agent: SessionProcess,
      to: "protocol" | "pty",
      shared: boolean,
    ) {
      if (agent.kind === "agent-protocol" && agent.runsAs !== null) {
        // A person's conversation follows the waiting rule (docs/adr/0016, decision 6): its
        // process finishes its own work first, nothing is killed, and its open turns are not
        // cancelled; queued ones wait for the conversation's next process.
        yield* protocolHost.awaitQuiescent(agent.id);
        // A once-shared conversation is taken from the agent this ends once that agent has
        // finished its work and before it is detached: the next process, in either mode, starts
        // in the conversation home on this take, and no other start lands in the gap (review of
        // mend#572, P2-3).
        if (shared && ahead.fence === null) {
          const launchId = yield* executorLaunchIdOf(session, agent.sealantWorkspaceId);
          if (launchId !== null) {
            ahead.fence = yield* takeConversation(session.id, launchId, agent.id).pipe(
              // A waiting turn's hand-over took it first: said, in words (review 2, P3-1).
              Effect.catch((error) =>
                Effect.gen(function* () {
                  const waiting = conversationWaits.get(session.id) ?? null;
                  if (
                    !(error instanceof SessionBusyError && error.reason === "conversation-held") ||
                    waiting === null
                  ) {
                    return yield* Effect.fail(error);
                  }
                  const nameOf = yield* namesFor(session.id).pipe(
                    Effect.orElseSucceed(() => (id: string) => id),
                  );
                  return yield* new SessionBusyError({
                    reason: "conversation-held",
                    message: `${nameOf(waiting.sender)}'s waiting turn took the conversation first, so it was not taken over. Try again once that turn has run.`,
                    cause: error,
                  });
                }),
              ),
            );
          }
        }
        yield* protocolHost.detachForHandOver(agent.id, to === "protocol");
      } else if (agent.kind === "agent-protocol") {
        yield* protocolHost.detach(agent.id);
        yield* conversations.cancelOpenForProcess(agent.id).pipe(Effect.orDie);
      }
    });

    return ConversationWaits.of({
      recordConversationWait,
      namesFor,
      letGoForSwitch,
      conversationWaits,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    ConversationWaits,
    never,
    | ProtocolHost
    | ExecutorIdentity
    | ConversationStarts
    | EventPublisher
    | OrganizationMembersRepo
    | SessionsRepo
    | ConversationDispatchRepo
    | ProjectsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ConversationWaits,
    never,
    | SessionLaunchRecordsRepo
    | ProtocolHost
    | EventPublisher
    | (
        | ConversationDispatchRepo
        | SessionsRepo
        | ProjectsRepo
        | OrganizationMembersRepo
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
        | AgentMemoryRepo
        | SecretFilesRepo
        | McpServersRepo
        | DopplerRepo
        | SessionProcessesRepo
        | ScreensRepo
        | ServicesRepo
        | WorktreesRepo
        | RemovalFencesRepo
        | SessionHistoryRepo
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
        | HarnessLayoutsRepo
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
        | PreviewsRepo
        | ServiceHost
        | WorktreeChangesRepo
        | WorktreeReads
        | CheckpointsRepo
        | MendKeys
        | AgentBridge
      )
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | ExecutorRetirementsRepo
    | SessionRollbacksRepo
    | SessionLifecycleRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | ConversationTurnsRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(Layer.mergeAll(ExecutorIdentity.layer, ConversationStarts.layer)),
    ),
  );
}
