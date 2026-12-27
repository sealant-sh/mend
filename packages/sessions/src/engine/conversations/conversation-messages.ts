import {
  type SessionNotFoundError,
  type ProjectNotFoundError,
  SessionsRepo,
  SessionProcessesRepo,
  ConversationAdmissionsRepo,
  ConversationTurnsRepo,
  MessageSettingsRepo,
  type EventPublisher,
  type HotWorkspacesRepo,
  type UserDotfilesRepo,
  type SecretFilesRepo,
  type SessionRunsRepo,
  type ServicesRepo,
  type ServiceForwardsRepo,
  ProjectRepositories,
  type ProjectsRepo,
  type WorktreesRepo,
  type RemovalFencesRepo,
  type SessionHistoryRepo,
  type ImportedConversationsRepo,
  type SessionRepositoriesRepo,
  type OrganizationsRepo,
  type SessionGitOpsRepo,
  type HarnessLayoutsRepo,
  type OrganizationSettingsRepo,
  type SessionChannelTokensRepo,
  type UserAgentLoginsRepo,
  type AgentMemoryRepo,
  type SetupRunsRepo,
  type UserGitAuthorRepo,
  type McpServersRepo,
  type DopplerRepo,
  type SessionPagesRepo,
  type ServiceObservationsRepo,
  type PreviewsRepo,
  type WorktreeChangesRepo,
  type CheckpointsRepo,
  type InstanceRolesRepo,
  type BoatKeysRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type ScreensRepo,
  type ReferencesRepo,
  type ProjectMountsRepo,
  type ProjectLinksRepo,
  type FoldersRepo,
  type ProjectEnvironmentRepo,
  type ProjectSecretsRepo,
  type ProjectClusterBindingsRepo,
  type ProjectServiceRecipesRepo,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type PreviewControlsRepo,
  type ExecutorRetirementsRepo,
  type LinuxIdentitiesRepo,
  type SharedConversationsRepo,
  type AgentMemoryHomesRepo,
  type SessionRollbacksRepo,
  type CaptureRetentionRepo,
  type SessionLaunchRecordsRepo,
  type SessionLifecycleRepo,
  type SessionListsRepo,
  type SessionExecutorsRepo,
  type SessionCaptureDrainsRepo,
  type SessionCaptureObservationsRepo,
  type SessionExecutorEvidenceRepo,
  type ConversationDispatchRepo,
  type ConversationItemsRepo,
  type ConversationProtocolStateRepo,
  type ConversationRequestsRepo,
  type ConversationSteersRepo,
  type ConversationTerminalTurnsRepo,
  type SessionRecoveryReadsRepo,
} from "@mend/db";
import { type SessionId, type SessionMessageId } from "@mend/domain";
import {
  type Session,
  turnSelectionRefusal,
  currentAgentProcess,
  type AgentTurn,
  CONVERSATION_HARNESSES,
  type SendMessageInput,
  canSteerSession,
  isLiveProcess,
  nextTerminalLaunch,
  type AgentTurnSteer,
  type MessageTargetAmbiguousError,
  type HistoryAdmissionRefusedError,
  WAITING_TURN_NOT_STARTED,
  isWaitingTurn,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  type SealantPlatformError,
  type PersonLayoutPlatform,
  type SealantPlatformServices,
} from "@mend/sealant";
import {
  type SecretCipher,
  type MendKeys,
  type AgentBridge,
  type DeploymentConfig,
  type SourcePolicy,
  type DotfilesStore,
} from "@mend/store";
import { Effect, Duration, Context, Layer } from "effect";

import { type AccessPolicies, type AccessPolicyStore } from "../../access-policy.ts";
import { type CaptureDrainPolicy, type CaptureRuntime } from "../../capture-runtime.ts";
import { type DotfilesResolveError, type DotfilesCloner } from "../../dotfiles.ts";
import { type ForwardAdapter } from "../../forward.ts";
import { type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import {
  type HarnessStateIOError,
  type HarnessStateCommandError,
  type HarnessStateNotFoundError,
  type HarnessStateInvalidError,
} from "../../harness-state.ts";
import { type WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import { chooseMessageDelivery } from "../../message-delivery.ts";
import { ProtocolHost } from "../../protocol-host.ts";
import { type MessageSendError } from "../../protocol-host/shared.ts";
import { ProtocolTurns } from "../../protocol-host/turns.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import { type ServiceHost } from "../../service-host.ts";
import { type PreviewUrls } from "../../service-launch.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { type SessionSocketHost } from "../../session-socket.ts";
import { type WorkspaceCaller } from "../../workspace-caller.ts";
import { type WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import { type WorktreeReads } from "../../worktree-reads.ts";
import { SessionGates } from "../capture/session-gates.ts";
import { ConversationWaits } from "../conversation-state/conversation-waits.ts";
import { SessionLiveness } from "../conversation-state/session-liveness.ts";
import { SteeringRefusals } from "../conversation-state/steering-refusals.ts";
import { TurnBoundaries } from "../conversation-state/turn-boundaries.ts";
import { OPENING_WAIT_MS, refusedTurn, Conversations } from "../conversations.ts";
import {
  SessionTurnRefusedError,
  LegacyBenchReadOnlyError,
  type SessionLaunchSetupError,
  type SessionNotLiveError,
} from "../errors.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { FreshLaunches } from "../launches/fresh-launch.ts";
import { LaunchGating } from "../launches/gate.ts";
import { promptArgv, agentLaunch } from "../launches/launch-plan.ts";
import { TERMINAL_TRANSCRIPT_HARNESSES } from "../launches/mode-switch.ts";
import { ProtocolLaunches } from "../launches/protocol-launch.ts";
import { RetainedLaunches } from "../launches/retained-launch.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { SessionPrincipals } from "../principals.ts";
import {
  SessionBusyError,
  WorkspaceRetiringError,
  LaunchRefusedError,
  ProtocolProcessError,
  HarnessUnsupportedError,
  type EngineRefusal,
} from "../refusals.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";
import { isLegacyBench } from "../workspace-services.ts";
import { TerminalTurns } from "../workspace-services/terminal-turns.ts";

/** A person's message to a session's agent, in its conversation or its terminal, and the follow-up launch a message to a stopped session starts. */
export interface ConversationMessagesShape {
  readonly sendMessage: (input: SendMessageInput) => Effect.Effect<
    | {
        readonly _tag: "Steer";
        readonly messageId: SessionMessageId;
        readonly steer: AgentTurnSteer;
        readonly explanation: string;
      }
    | {
        readonly _tag: "Turn";
        readonly messageId: SessionMessageId;
        readonly turn: AgentTurn;
        readonly explanation: string;
      },
    SessionTurnRefusedError | SessionNotFoundError | MessageTargetAmbiguousError | MessageSendError
  >;
  readonly launchFollowUp: (
    sessionId: SessionId,
    instruction: string,
    launchCorrelationId: string,
    author: string | null,
  ) => Effect.Effect<
    Session,
    | SessionNotFoundError
    | ProjectNotFoundError
    | SealantPlatformError
    | SessionNotLiveError
    | LegacyBenchReadOnlyError
    | HarnessStateIOError
    | DotfilesResolveError
    | HarnessStateCommandError
    | HarnessStateNotFoundError
    | HarnessStateInvalidError
    | EngineRefusal
    | SessionLaunchSetupError
    | HistoryAdmissionRefusedError
  >;
}

/** A person's message to a session's agent, in its conversation or its terminal, and the follow-up launch a message to a stopped session starts. */
export class ConversationMessages extends Context.Service<
  ConversationMessages,
  ConversationMessagesShape
>()("@mend/sessions/engine/conversations/ConversationMessages") {
  static readonly make: Effect.Effect<
    ConversationMessagesShape,
    never,
    | SessionScopeRegistry
    | MessageSettingsRepo
    | ProtocolHost
    | ProtocolTurns
    | SessionPrincipals
    | SessionGates
    | ExecutorLayouts
    | SteeringRefusals
    | TurnBoundaries
    | ConversationWaits
    | SessionLiveness
    | TerminalTurns
    | LaunchGating
    | ProtocolLaunches
    | RetainedLaunches
    | FreshLaunches
    | Conversations
    | SessionsRepo
    | ConversationAdmissionsRepo
    | ConversationTurnsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    // Each session's live state, locks and background fibers in this process.
    const sessionScopes = yield* SessionScopeRegistry;
    const conversationAdmissions = yield* ConversationAdmissionsRepo;
    const conversationTurns = yield* ConversationTurnsRepo;
    const messageSettings = yield* MessageSettingsRepo;
    const protocolHost = yield* ProtocolHost;
    const protocolTurns = yield* ProtocolTurns;
    const sessions = yield* SessionsRepo;
    const processes = yield* SessionProcessesRepo;
    const { owned } = yield* SessionPrincipals;
    const { stopUnderWay, stoppedDuringLaunch, conversationStarting, launchGate } =
      yield* SessionGates;
    const { requireReplacementSender, retirementRefusalFor } = yield* ExecutorLayouts;
    const { steeringRefusalOf, refuseSteeringAt } = yield* SteeringRefusals;
    const { forkSelectionFor } = yield* TurnBoundaries;
    const { namesFor } = yield* ConversationWaits;
    const { agentIsLive, retainedWorkspaceAvailable } = yield* SessionLiveness;
    const { deliverTerminalTurns } = yield* TerminalTurns;
    const { detached } = yield* LaunchGating;
    const { launchProtocol } = yield* ProtocolLaunches;
    const { launchInRetainedWorkspace } = yield* RetainedLaunches;
    const { launchInternal } = yield* FreshLaunches;
    const { queueingTurn } = yield* Conversations;

    /**
     * Which launch, if any, a message to `session` waits for on the server, for its conversation's
     * next process. A first start (SLNT-1237): it reads `starting`, on an agent the web starts as a
     * conversation, and either a conversation launch of it is under way or nothing has launched in
     * it yet. In that last case the start's launch is on its way beside this message
     * (`OPENING_WAIT_MS`): the message waits for it to begin, so its opening turn goes first. When
     * none comes, the message waits for whichever launch does; a terminal one ends it (`launch`).
     * A resume (SLNT-1666): it reads settled, as a resumed session does until its agent runs,
     * while a conversation launch of it is under way here.
     */
    const conversationStartsFor = (session: Session) =>
      Effect.gen(function* () {
        // A Stop under way has ended what waited (`stop`): nothing more waits after it.
        const stopped = () => stopUnderWay(session.id) || stoppedDuringLaunch(session.id);
        if (!CONVERSATION_HARNESSES.has(session.harness) || stopped()) return null;
        if (session.settledAt !== null)
          return conversationStarting(session.id) ? ("resume" as const) : null;
        if (session.status !== "starting") return null;
        if (conversationStarting(session.id)) return "start" as const;
        // An agent ran in it, and nothing launches it now: not a start.
        if (
          !launchGate.underWay(session.id) &&
          (yield* processes.listForSession(session.id)).length > 0
        )
          return null;
        // A launch is on its way: the start's, which may not be admitted yet, or one admitted
        // that has not written its opening turn yet. Wait for it to say it is a conversation.
        yield* sessionScopes
          .awaitState(session.id, (state) => state.conversationStarting)
          .pipe(Effect.timeoutOption(Duration.millis(OPENING_WAIT_MS)));
        // None came: the message waits for whichever launch does. One under way that never said
        // it is a conversation (a terminal's, a hold's) takes none.
        return !stopped() && (conversationStarting(session.id) || !launchGate.underWay(session.id))
          ? ("start" as const)
          : null;
      });

    const sendMessage = (input: SendMessageInput) =>
      detached(
        owned(input.sessionId)(
          Effect.gen(function* () {
            const session = yield* sessions.byId(input.sessionId);
            const replay = yield* conversationAdmissions.messageByClientId(input);
            if (replay !== null) return replay;
            yield* requireReplacementSender(session, input.sender).pipe(
              Effect.mapError(
                (error) =>
                  new SessionTurnRefusedError({ sessionId: session.id, message: error.message }),
              ),
            );
            if (input.selection !== undefined) {
              const refusal = turnSelectionRefusal(session.harness, input.selection);
              if (refusal !== null)
                return yield* new SessionTurnRefusedError({
                  sessionId: session.id,
                  message: refusal,
                });
            }
            if (!canSteerSession(session, input.sender))
              return yield* new SessionTurnRefusedError({
                sessionId: session.id,
                message: "Shared control is off, so only the session's owner sends it turns.",
              });
            const attempt = Effect.gen(function* () {
              // The agent runs in a terminal: the words are typed into it (SLNT-1235).
              const terminal = yield* sendTerminalMessage(session, input);
              if (terminal !== null) return terminal;
              const settings = yield* messageSettings.forUser(input.sender);
              const turns = yield* conversationTurns.openTurns(input.sessionId);
              const choice = yield* chooseMessageDelivery(input, settings, turns);
              const retired = yield* retirementRefusalFor(session.sealantWorkspaceId, input.sender);
              if (retired !== null)
                return yield* new SessionTurnRefusedError({
                  sessionId: session.id,
                  message: retired,
                });
              const refusal = yield* steeringRefusalOf(session, input.sender);
              if (refusal !== null) return yield* refusedTurn(session.id, refusal);
              const selection = yield* forkSelectionFor(session.id, input.selection);
              const waitingFor = yield* conversationStartsFor(session);
              const sent = yield* protocolTurns.sendMessage(
                selection === undefined ? input : { ...input, selection },
                choice,
                waitingFor,
              );
              // A resume that ended while this message was admitted, with no process to take it,
              // ended what waited before the message landed: nothing takes it now (SLNT-1666).
              if (
                waitingFor !== "resume" ||
                sent._tag !== "Turn" ||
                !isWaitingTurn(sent.turn) ||
                sent.turn.status !== "queued" ||
                conversationStarting(session.id)
              )
                return sent;
              yield* conversationAdmissions.endWaitingTurns(session.id, {
                status: "failed",
                error: WAITING_TURN_NOT_STARTED,
              });
              return yield* conversationAdmissions.messageById(sent.messageId).pipe(Effect.orDie);
            });
            // A concurrent request with the same key may have committed as this one failed.
            return yield* attempt.pipe(
              Effect.catch((error) =>
                conversationAdmissions
                  .messageByClientId(input)
                  .pipe(
                    Effect.flatMap((committed) =>
                      committed === null ? Effect.fail(error) : Effect.succeed(committed),
                    ),
                  ),
              ),
            );
          }).pipe(queueingTurn(input.sessionId)),
        ),
      );

    const launchFollowUp = Effect.fn("SessionEngine.launchFollowUp")(function* (
      sessionId: SessionId,
      instruction: string,
      launchCorrelationId: string,
      author: string | null,
    ) {
      const session = yield* sessions.byId(sessionId);
      if (isLegacyBench(session)) {
        return yield* new LegacyBenchReadOnlyError({ sessionId });
      }
      // A reviewer's follow-up is their turn: refused, as at submit, when it could not run on
      // their own login (docs/adr/0016, decision 6; review of mend#572, P2-2).
      yield* refuseSteeringAt(session, author);
      // An executor marked to retire takes a follow-up only from its launcher, and none while it
      // is being replaced (decision 14).
      const retired = yield* retirementRefusalFor(session.sealantWorkspaceId, author);
      if (retired !== null) {
        return yield* new WorkspaceRetiringError({ message: retired });
      }
      if (yield* agentIsLive(session)) {
        const liveProtocol = (yield* processes.listForSession(sessionId)).find(
          (process) => process.kind === "agent-protocol" && isLiveProcess(process),
        );
        if (liveProtocol !== undefined && (yield* protocolHost.has(liveProtocol.id))) {
          yield* protocolTurns.submitTurn(sessionId, instruction, author, launchCorrelationId).pipe(
            Effect.mapError(
              (error) =>
                new ProtocolProcessError({
                  reason: "not-live",
                  message: "The protocol process stopped before the follow-up was queued.",
                  cause: error,
                }),
            ),
          );
          return yield* sessions.byId(sessionId);
        }
        return yield* new SessionBusyError({
          reason: "agent-live",
          message: "The session became active before this follow-up could be delivered.",
        });
      }
      const rows = yield* processes.listForSession(sessionId);
      // The session's recorded mode says how it comes back (SLNT-1235).
      if (session.mode === "conversation") {
        return yield* launchProtocol(
          sessionId,
          // No permission mode named: the relaunch keeps the one recorded (`launchProtocol`).
          { mode: "protocol", prompt: instruction },
          author,
          launchCorrelationId,
        ).pipe(
          Effect.catchTag("ProtocolHarnessUnsupportedError", (error) =>
            Effect.fail(
              new HarnessUnsupportedError({
                harness: error.harness,
                message: error.message,
                cause: error,
              }),
            ),
          ),
        );
      }
      // A terminal started with someone's words is them typing there, on whatever login the
      // workspace holds: only the owner's follow-up starts one (docs/adr/0013).
      if (author !== null && author !== session.ownerUserId) {
        return yield* new LaunchRefusedError({
          reason: "terminal-owner-only",
          message:
            "only the session owner starts its agent in a terminal, even while control is shared; the owner can continue it as a conversation",
        });
      }
      const argv = promptArgv(nextTerminalLaunch(rows, session.harness), instruction, {
        model: session.model,
        effort: session.effort,
      });
      if (argv === null) {
        return yield* new HarnessUnsupportedError({
          harness: session.harness,
          message: `Harness "${session.harness}" has no known follow-up command.`,
        });
      }
      const retainCurrentWorkspace = yield* retainedWorkspaceAvailable(session);
      return yield* retainCurrentWorkspace
        ? launchInRetainedWorkspace(sessionId, agentLaunch(argv, { launchCorrelationId }))
        : launchInternal(sessionId, agentLaunch(argv, { launchCorrelationId }));
    });

    /**
     * A message for a session whose agent runs in a terminal (SLNT-1235): only its owner types
     * there (docs/adr/0013), so only they send it; it waits as a turn on the terminal agent and
     * is typed into the TUI at its next turn boundary. Null when the agent is not a terminal one.
     */
    const sendTerminalMessage = Effect.fn("SessionEngine.sendTerminalMessage")(function* (
      session: Session,
      input: SendMessageInput,
    ) {
      const agent = currentAgentProcess(yield* processes.listForSession(session.id));
      if (
        agent === null ||
        agent.kind !== "agent-pty" ||
        !isLiveProcess(agent) ||
        agent.harness === null ||
        !TERMINAL_TRANSCRIPT_HARNESSES.has(agent.harness)
      )
        return null;
      const owner = agent.runsAs ?? session.ownerUserId;
      if (input.sender !== owner) {
        const name = yield* namesFor(session.id).pipe(
          Effect.map((nameOf) => (owner === null ? "its owner" : nameOf(owner))),
          Effect.orElseSucceed(() => "its owner"),
        );
        return yield* new SessionTurnRefusedError({
          sessionId: session.id,
          message: `This session runs in a terminal. Only ${name} types here; they can continue it as a conversation.`,
        });
      }
      const admitted = yield* conversationAdmissions
        .admitTurnMessage(input, agent.id, "no-own-running-turn")
        .pipe(
          Effect.catchTag("SessionStoppingError", () =>
            Effect.fail(
              new SessionTurnRefusedError({
                sessionId: session.id,
                message: "The session is stopping, so it takes no message now.",
              }),
            ),
          ),
        );
      if (admitted._tag === "Replay") return admitted.result;
      yield* deliverTerminalTurns(agent.id);
      return yield* conversationAdmissions
        .messageById(admitted.result.messageId)
        .pipe(Effect.orDie);
    });

    return ConversationMessages.of({ sendMessage, launchFollowUp });
  });
  static readonly layerNoDeps: Layer.Layer<
    ConversationMessages,
    never,
    | SessionScopeRegistry
    | MessageSettingsRepo
    | ProtocolHost
    | ProtocolTurns
    | SessionPrincipals
    | SessionGates
    | ExecutorLayouts
    | SteeringRefusals
    | TurnBoundaries
    | ConversationWaits
    | SessionLiveness
    | TerminalTurns
    | LaunchGating
    | ProtocolLaunches
    | RetainedLaunches
    | FreshLaunches
    | Conversations
    | SessionsRepo
    | ConversationAdmissionsRepo
    | ConversationTurnsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ConversationMessages,
    never,
    | SessionScopeRegistry
    | MessageSettingsRepo
    | ProtocolHost
    | ProtocolTurns
    | EventPublisher
    | SealantPlatformServices
    | ResourceRuntime
    | WorkspaceCaller
    | CaptureDrainPolicy
    | WorkspaceHostUserNamespaces
    | HotWorkspacesRepo
    | UserDotfilesRepo
    | WorkspaceGitHooks
    | SecretFilesRepo
    | SessionRunsRepo
    | ServicesRepo
    | ServiceForwardsRepo
    | SessionSocketHost
    | WorktreesRepo
    | RemovalFencesRepo
    | ImportedConversationsRepo
    | SessionRepositoriesRepo
    | AccessPolicies
    | SecretCipher
    | SessionGitOpsRepo
    | MendKeys
    | AgentBridge
    | PersonLayoutPlatform
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | SetupRunsRepo
    | SessionRepository
    | UserGitAuthorRepo
    | McpServersRepo
    | DopplerRepo
    | SessionPagesRepo
    | ServiceObservationsRepo
    | ServiceHost
    | WorktreeChangesRepo
    | WorktreeReads
    | CheckpointsRepo
    | SourcePolicy
    | InstanceRolesRepo
    | HarnessLayoutConfig
    | ResourceStatusReads
    | BoatKeysRepo
    | DotfilesStore
    | DotfilesCloner
    | SkillsRepo
    | PiProfilesRepo
    | ScreensRepo
    | ReferencesRepo
    | ProjectMountsRepo
    | ProjectLinksRepo
    | FoldersRepo
    | AccessPolicyStore
    | ProjectEnvironmentRepo
    | ProjectSecretsRepo
    | ProjectClusterBindingsRepo
    | ProjectServiceRecipesRepo
    | PreviewUrls
    | ForwardAdapter
    | OrganizationMembersRepo
    | OrganizationsRepo
    | PreviewsRepo
    | PreviewControlsRepo
    | HarnessLayoutsRepo
    | ExecutorRetirementsRepo
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | SessionRollbacksRepo
    | CaptureRetentionRepo
    | SessionLaunchRecordsRepo
    | SessionLifecycleRepo
    | SessionListsRepo
    | SessionExecutorsRepo
    | SessionCaptureDrainsRepo
    | SessionCaptureObservationsRepo
    | SessionExecutorEvidenceRepo
    | SessionsRepo
    | ConversationDispatchRepo
    | ConversationAdmissionsRepo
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
    | ComputePlacement
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionGates.layer,
          LaunchGating.layer,
          ProtocolLaunches.layer,
          RetainedLaunches.layer,
          FreshLaunches.layer,
          SessionPrincipals.layer,
          ExecutorLayouts.layer,
          SteeringRefusals.layer,
          TurnBoundaries.layer,
          SessionLiveness.layer,
          ConversationWaits.layer,
          TerminalTurns.layer,
          Conversations.layer,
        ),
      ),
    ),
  );
}
