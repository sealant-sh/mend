import type {
  OrganizationSettingsRepo,
  SessionChannelTokensRepo,
  HotWorkspacesRepo,
  UserAgentLoginsRepo,
  AgentMemoryRepo,
  SetupRunsRepo,
  ServiceForwardsRepo,
  WorktreesRepo,
  UserGitAuthorRepo,
  McpServersRepo,
  DopplerRepo,
  SessionRunsRepo,
  SessionPagesRepo,
  ServicesRepo,
  ServiceObservationsRepo,
  PreviewsRepo,
  WorktreeChangesRepo,
  RemovalFencesRepo,
  CheckpointsRepo,
  SessionHistoryRepo,
  OrganizationsRepo,
  InstanceRolesRepo,
  HarnessLayoutsRepo,
  BoatKeysRepo,
  UserDotfilesRepo,
  SkillsRepo,
  PiProfilesRepo,
  SecretFilesRepo,
  ScreensRepo,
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
  SessionNotFoundError,
  ProjectNotFoundError,
  AgentRequestAlreadyResolvedError,
} from "@mend/db";
import {
  AgentTurnNotFoundError,
  AgentRequestNotFoundError,
  SessionsRepo,
  ProjectsRepo,
  SessionProcessesRepo,
  AgentConversationRepo,
  MessageSettingsRepo,
  type EventPublisher,
} from "@mend/db";
import {
  type SessionId,
  SealantWorkspaceId,
  type AgentTurnId,
  type AgentRequestId,
  type SessionMessageId,
} from "@mend/domain";
import {
  type Session,
  type TurnSelection,
  turnSelectionRefusal,
  type ConversationWaitWork,
  currentAgentProcess,
  type AgentTurn,
  CONVERSATION_HARNESSES,
  type SendMessageInput,
  canSteerSession,
  type AgentApprovalDecision,
  type AgentInputAnswers,
  isLiveProcess,
  nextTerminalLaunch,
  workspaceWakeLaunchId,
  type HistoryAdmissionRefusedError,
  type AgentTurnSteer,
  type MessageTargetAmbiguousError,
  type AgentRequest,
  type ConversationWait,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import type { SealantClient, PersonLayoutPlatform, SealantPlatformError } from "@mend/sealant";
import { asSealantUser } from "@mend/sealant";
import type {
  DeploymentConfig,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
} from "@mend/store";
import { harnessHomePathOf } from "@mend/store";
import { Effect, Duration, Cause, Context, Layer } from "effect";

import type { AccessPolicyStore, AccessPolicies } from "../access-policy.ts";
import type { CaptureRuntime, CaptureDrainPolicy } from "../capture-runtime.ts";
import type { DotfilesCloner, DotfilesResolveError } from "../dotfiles.ts";
import type { ForwardAdapter } from "../forward.ts";
import { HarnessLayoutConfig } from "../harness-layout-steps.ts";
import {
  HARNESS_HOME_MOUNT_PATH,
  type HarnessStateIOError,
  type HarnessStateCommandError,
  type HarnessStateNotFoundError,
  type HarnessStateInvalidError,
} from "../harness-state.ts";
import type { WorkspaceHostUserNamespaces } from "../host-user-namespaces.ts";
import { type LaunchSlot } from "../launch-admission.ts";
import { chooseMessageDelivery } from "../message-delivery.ts";
import {
  storePastedImage as storePastedImageOnHost,
  checkPastedImage,
  workspacePasteNonce,
  pastedImagePlacement,
  PastedImageError,
} from "../pasted-images.ts";
import { personPlacesOf } from "../person-deliveries.ts";
import {
  ProtocolHostNotLiveError,
  ProtocolHost,
  type MessageSendError,
  type TurnSteerError,
} from "../protocol-host.ts";
import { type SteerTurnInput } from "../protocol-steer.ts";
import type { ResourceRuntime } from "../resources/runtime.ts";
import type { ResourceStatusReads } from "../resources/status-reads.ts";
import type { ServiceHost } from "../service-host.ts";
import type { PreviewUrls } from "../service-launch.ts";
import type { SessionRepository } from "../session-repository.ts";
import type { SessionSocketHost } from "../session-socket.ts";
import type { WorkspaceCaller } from "../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../workspace-git-hooks.ts";
import type { WorktreeReads } from "../worktree-reads.ts";
import { workspaceMissing } from "./capture.ts";
import { ExecutorIdentity } from "./capture/executor-identity.ts";
import { SessionGates } from "./capture/session-gates.ts";
import { ConversationWaits } from "./conversation-state/conversation-waits.ts";
import { SessionLiveness } from "./conversation-state/session-liveness.ts";
import { SteeringRefusals } from "./conversation-state/steering-refusals.ts";
import { TurnBoundaries } from "./conversation-state/turn-boundaries.ts";
import { ProcessWatch } from "./drains/process-watch.ts";
import { SessionReconciles } from "./drains/session-reconciles.ts";
import {
  SteererLogin,
  SessionTurnRefusedError,
  LegacyBenchReadOnlyError,
  type SessionLaunchSetupError,
  type SessionNotLiveError,
} from "./errors.ts";
import { type PersonExec } from "./executors.ts";
import { ExecutorLayouts } from "./executors/layouts.ts";
import { SessionLaunches } from "./launches.ts";
import { launchEndWords } from "./launches/fresh-launch.ts";
import { promptArgv, agentLaunch, type LaunchPlan } from "./launches/launch-plan.ts";
import { TERMINAL_TRANSCRIPT_HARNESSES } from "./launches/mode-switch.ts";
import { SessionPrincipals } from "./principals.ts";
import { WorkspaceProvisioning } from "./provisioning.ts";
import {
  SessionBusyError,
  WorkspaceRetiringError,
  LaunchRefusedError,
  ProtocolProcessError,
  HarnessUnsupportedError,
  type EngineRefusal,
  type LaunchStepFailedError,
} from "./refusals.ts";
import { SessionScopeRegistry } from "./session-scope-registry.ts";
import { isLegacyBench } from "./workspace-services.ts";
import { TerminalTurns } from "./workspace-services/terminal-turns.ts";

/**
 * The hold: the owner's login shell holds the workspace. No harness state is read or restored, no
 * run of the harness is recorded (on the row or anywhere else, so a later launch of its agent
 * starts as the session's first), nothing is supervised, and the session reads what the fold
 * says of a shell (`idle`).
 */
const HOLD_LAUNCH: LaunchPlan = { ...agentLaunch(["bash"], { state: null }), role: "hold" };

/**
 * How long a message to a session nothing has launched in yet waits for its launch to begin
 * (SLNT-1237): a start sends its launch and the messages written meanwhile together, and the
 * server may read them in either order. Waiting lets the launch record its opening turn first.
 */
const OPENING_WAIT_MS = 10_000;

/** A steerer's refusal as the error a send fails with, their login named when it refused. */
const refusedTurn = (
  sessionId: SessionId,
  refused: { readonly words: string; readonly login?: SteererLogin },
) =>
  new SessionTurnRefusedError({
    sessionId,
    message: refused.words,
    ...(refused.login === undefined ? {} : { login: refused.login }),
  });

/** What the service yields itself, its sibling services included. */
type ConversationsRequirementsNoDeps =
  | SessionScopeRegistry
  | AgentConversationRepo
  | MessageSettingsRepo
  | ProtocolHost
  | SessionsRepo
  | SessionProcessesRepo
  | ProjectsRepo
  | HarnessLayoutConfig
  | SessionPrincipals
  | ExecutorIdentity
  | SessionGates
  | ExecutorLayouts
  | WorkspaceProvisioning
  | SteeringRefusals
  | TurnBoundaries
  | ConversationWaits
  | SessionLiveness
  | TerminalTurns
  | ProcessWatch
  | SessionLaunches;
/** The infrastructure the composition root provides. */
type ConversationsRequirements =
  | EventPublisher
  | SessionScopeRegistry
  | AgentConversationRepo
  | MessageSettingsRepo
  | ProtocolHost
  | SessionsRepo
  | SessionProcessesRepo
  | ProjectsRepo
  | HarnessLayoutConfig
  | DeploymentConfig
  | OrganizationSettingsRepo
  | CaptureRuntime
  | NetworkConfig
  | SealantClient
  | SessionChannelTokensRepo
  | CaptureDrainPolicy
  | HotWorkspacesRepo
  | UserAgentLoginsRepo
  | AgentMemoryRepo
  | SetupRunsRepo
  | ServiceForwardsRepo
  | WorktreesRepo
  | SessionRepository
  | ResourceRuntime
  | UserGitAuthorRepo
  | McpServersRepo
  | DopplerRepo
  | SessionRunsRepo
  | SessionPagesRepo
  | ServicesRepo
  | ServiceObservationsRepo
  | PreviewsRepo
  | ServiceHost
  | WorktreeChangesRepo
  | WorktreeReads
  | RemovalFencesRepo
  | CheckpointsRepo
  | SessionHistoryRepo
  | OrganizationsRepo
  | SourcePolicy
  | InstanceRolesRepo
  | MendKeys
  | AgentBridge
  | HarnessLayoutsRepo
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
  | SecretCipher
  | ProjectServiceRecipesRepo
  | WorkspaceCaller
  | PreviewUrls
  | ForwardAdapter
  | WorkspaceGitHooks
  | SessionSocketHost
  | WorkspaceHostUserNamespaces
  | AccessPolicies
  | SessionGitOpsRepo;
const build = Effect.gen(function* () {
  // Each session's live state, locks and background fibers in this process.
  const sessionScopes = yield* SessionScopeRegistry;

  const conversations = yield* AgentConversationRepo;

  const messageSettings = yield* MessageSettingsRepo;

  const protocolHost = yield* ProtocolHost;

  const sessions = yield* SessionsRepo;

  const processes = yield* SessionProcessesRepo;

  const projects = yield* ProjectsRepo;

  const harnessLayoutConfig = yield* HarnessLayoutConfig;
  const { capture, owned } = yield* SessionPrincipals;
  const { executorLaunchIdOf } = yield* ExecutorIdentity;
  const { stopUnderWay, stoppedDuringLaunch, conversationStarting, launchGate } =
    yield* SessionGates;
  const { layoutSteps, requireReplacementSender, retirementRefusalFor, turnsBeingQueued } =
    yield* ExecutorLayouts;
  const { workspaceForSupportingProcess, writeWorkspaceFiles } = yield* WorkspaceProvisioning;
  const { steeringRefusalOf, refuseSteeringAt } = yield* SteeringRefusals;
  const { forkSelectionFor } = yield* TurnBoundaries;
  const { conversationWaits, namesFor } = yield* ConversationWaits;
  const { agentIsLive, retainedWorkspaceAvailable } = yield* SessionLiveness;
  const { deliverTerminalTurns } = yield* TerminalTurns;
  const { settleSession } = yield* ProcessWatch;
  const { detached, launchProtocol, launchInRetainedWorkspace, launchInternal } =
    yield* SessionLaunches;

  const storePastedImage = Effect.fnUntraced(function* (
    sessionId: SessionId,
    bytes: Uint8Array,
    sender: string,
  ) {
    const session = yield* sessions.byId(sessionId);
    if (capture === null) {
      const project = yield* projects.byId(session.projectId);
      const stored = yield* storePastedImageOnHost(
        harnessHomePathOf(project.storePath, session.id),
        bytes,
      );
      return { path: stored.path, mediaType: stored.mediaType, bytes: stored.bytes };
    }
    const checked = yield* checkPastedImage(bytes, { nonce: workspacePasteNonce() });
    const workspace = yield* workspaceForSupportingProcess(session);
    // A person executor (docs/adr/0016): the write runs as the sender, their user and home
    // ensured first, with a Mend token of this write's own that redeems its pickup and nothing
    // else, revoked when the write ends on any path and lapsing on its own soon after (mend#615
    // reviews 2 and 3). Root writes nothing of theirs. Null: a shared executor, where it runs as
    // root, as before.
    const placement = yield* Effect.scoped(
      Effect.gen(function* () {
        const home = yield* layoutSteps.homeForWrite({
          workspace,
          launchId: yield* executorLaunchIdOf(session, SealantWorkspaceId.make(workspace.id)),
          accountId: sender,
          sessionId: session.id,
          worktreeId: session.worktreeId,
        });
        const as: PersonExec | undefined =
          home === null
            ? undefined
            : {
                person: home.identity,
                user: home.user,
                sessionId: session.id,
                places: personPlacesOf(HARNESS_HOME_MOUNT_PATH, home.identity),
                tokenFile: home.tokenFile,
              };
        const placed = pastedImagePlacement(checked.name, as === undefined ? null : sender);
        yield* writeWorkspaceFiles(
          session,
          workspace,
          [{ path: placed.path, bytes, within: placed.within }],
          "workspace-files",
          as,
        ).pipe(
          Effect.mapError(
            (error) =>
              new PastedImageError({
                reason: "write-failed",
                message: `Could not place the image in the workspace: ${error.message}`,
              }),
          ),
        );
        return placed;
      }),
    );
    return { path: placement.path, mediaType: checked.mediaType, bytes: bytes.byteLength };
  });

  const submitTurnChecked = Effect.fn("SessionEngine.submitTurnChecked")(function* (
    session: Session,
    input: string,
    author: string | null,
    selection?: TurnSelection,
  ) {
    const sessionId = session.id;
    yield* requireReplacementSender(session, author).pipe(
      Effect.mapError(
        (error) => new SessionTurnRefusedError({ sessionId, message: error.message }),
      ),
    );
    // With the flag off and nothing recorded, a turn reads nothing here.
    const retiringPossible = capture !== null && harnessLayoutConfig.flag === "person";
    const steeringPossible = capture !== null && layoutSteps.personPossible();
    if (author !== null && (retiringPossible || steeringPossible)) {
      // A turn in an executor marked to retire: only its launcher's, and nobody's while it
      // is being replaced (decision 14).
      const retired = retiringPossible
        ? yield* retirementRefusalFor(session.sealantWorkspaceId, author)
        : null;
      if (retired !== null) {
        return yield* new SessionTurnRefusedError({ sessionId, message: retired });
      }
      // The owner's own turns ask nothing more; another person's turn is refused before it
      // is queued when it could not run on their own login (decision 6).
      if (steeringPossible && author !== session.ownerUserId) {
        const refusal = yield* steeringRefusalOf(session, author);
        if (refusal !== null) return yield* refusedTurn(sessionId, refusal);
      }
    }
    if (selection !== undefined) {
      const refusal = turnSelectionRefusal(session.harness, selection);
      if (refusal !== null)
        return yield* new SessionTurnRefusedError({ sessionId, message: refusal });
    }
    return yield* protocolHost.submitTurn(
      sessionId,
      input,
      author,
      null,
      yield* forkSelectionFor(sessionId, selection),
    );
  });

  /**
   * A turn, counted as being queued from before its refusal is read until it is queued, so a
   * replacement's check that starts meanwhile sees it (review of mend#575, P2-B). With the flag
   * off, nothing is counted.
   */
  const queueingTurn =
    (sessionId: SessionId) =>
    <A, E>(queue: Effect.Effect<A, E>): Effect.Effect<A, E> =>
      capture === null || harnessLayoutConfig.flag !== "person"
        ? queue
        : Effect.acquireUseRelease(
            Effect.sync(() =>
              turnsBeingQueued.set(sessionId, (turnsBeingQueued.get(sessionId) ?? 0) + 1),
            ),
            () => queue,
            () =>
              Effect.sync(() => {
                const left = (turnsBeingQueued.get(sessionId) ?? 1) - 1;
                if (left <= 0) turnsBeingQueued.delete(sessionId);
                else turnsBeingQueued.set(sessionId, left);
              }),
          );

  const submitTurn = (
    sessionId: SessionId,
    input: string,
    author: string | null,
    selection?: TurnSelection,
  ) =>
    Effect.gen(function* () {
      const session = yield* sessions.byId(sessionId).pipe(Effect.orDie);
      return yield* queueingTurn(sessionId)(
        submitTurnChecked(session, input, author, selection),
      ).pipe(asSealantUser(session.ownerUserId));
    });

  /** The waiting line of a conversation (decision 6), as both people see it. */
  const conversationWait = (sessionId: SessionId) =>
    Effect.sync(() => conversationWaits.get(sessionId) ?? null);

  /**
   * End one piece of the previous sender's background work from the waiting line (decision 6):
   * the person the conversation's process runs as, or the session's owner. Anything else is
   * theirs to end, or ends on its own.
   */
  const endBackgroundWork = Effect.fnUntraced(function* (
    sessionId: SessionId,
    actor: string,
    work: { readonly kind: ConversationWaitWork["kind"]; readonly id: string },
  ) {
    const session = yield* sessions.byId(sessionId);
    const process = currentAgentProcess(yield* processes.listForSession(sessionId));
    if (process === null || process.kind !== "agent-protocol" || process.exitedAt !== null) {
      return yield* new ProtocolHostNotLiveError({ processId: sessionId });
    }
    if (actor !== session.ownerUserId && actor !== process.runsAs) {
      return yield* new SessionTurnRefusedError({
        sessionId,
        message:
          "Only the person whose agent runs it, or the session's owner, ends its background work.",
      });
    }
    yield* protocolHost.endWork(process.id, work);
  });

  /** Cancel the queued turns of a session that `which` picks; how many were cancelled. */
  const cancelQueued = (sessionId: SessionId, which: (turn: AgentTurn) => boolean) =>
    Effect.gen(function* () {
      let cancelled = 0;
      for (const turn of yield* conversations.openTurns(sessionId)) {
        if (turn.status !== "queued" || !which(turn)) continue;
        yield* conversations.cancelOpenForTurn(turn.id);
        cancelled++;
      }
      return cancelled;
    });

  /** Shared control was turned off: every queued turn of anyone but the owner goes (decision 6). */
  const cancelSteeredTurns = (sessionId: SessionId) =>
    Effect.gen(function* () {
      const session = yield* sessions.byId(sessionId);
      return yield* cancelQueued(
        sessionId,
        (turn) => turn.author !== null && turn.author !== session.ownerUserId,
      );
    }).pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(0)));

  /** A person removed from the organization: their queued turns go (decision 6). */
  const cancelQueuedTurnsBy = (userId: string, sessionIds: ReadonlyArray<SessionId>) =>
    Effect.forEach(sessionIds, (sessionId) =>
      cancelQueued(sessionId, (turn) => turn.author === userId),
    ).pipe(Effect.map((counts) => counts.reduce((sum, count) => sum + count, 0)));

  /**
   * Whether a message to `session` waits on the server for its conversation's first process
   * (SLNT-1237): it reads `starting`, on an agent the web starts as a conversation, and either a
   * conversation launch of it is under way or nothing has launched in it yet. In that last case
   * the start's launch is on its way beside this message (`OPENING_WAIT_MS`): the message waits
   * for it to begin, so its opening turn goes first. When none comes, the message waits for
   * whichever launch does; a terminal one ends it (`launch`).
   */
  const conversationStartsFor = (session: Session) =>
    Effect.gen(function* () {
      // A Stop under way has ended what waited (`stop`): nothing more waits after it.
      const stopped = () => stopUnderWay(session.id) || stoppedDuringLaunch(session.id);
      if (
        session.status !== "starting" ||
        session.settledAt !== null ||
        !CONVERSATION_HARNESSES.has(session.harness) ||
        stopped()
      )
        return false;
      if (conversationStarting(session.id)) return true;
      // An agent ran in it, and nothing launches it now: not a start.
      if (
        !launchGate.underWay(session.id) &&
        (yield* processes.listForSession(session.id)).length > 0
      )
        return false;
      // A launch is on its way: the start's, which may not be admitted yet, or one admitted
      // that has not written its opening turn yet. Wait for it to say it is a conversation.
      yield* sessionScopes
        .awaitState(session.id, (state) => state.conversationStarting)
        .pipe(Effect.timeoutOption(Duration.millis(OPENING_WAIT_MS)));
      // None came: the message waits for whichever launch does. One under way that never said
      // it is a conversation (a terminal's, a hold's) takes none.
      return !stopped() && (conversationStarting(session.id) || !launchGate.underWay(session.id));
    });

  const sendMessage = (input: SendMessageInput) =>
    detached(
      owned(input.sessionId)(
        Effect.gen(function* () {
          const session = yield* sessions.byId(input.sessionId);
          const replay = yield* conversations.messageByClientId(input);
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
            const turns = yield* conversations.openTurns(input.sessionId);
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
            return yield* protocolHost.sendMessage(
              selection === undefined ? input : { ...input, selection },
              choice,
              yield* conversationStartsFor(session),
            );
          });
          // A concurrent request with the same key may have committed as this one failed.
          return yield* attempt.pipe(
            Effect.catch((error) =>
              conversations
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

  const steerTurn = Effect.fn("SessionEngine.steerTurn")(function* (input: SteerTurnInput) {
    const turn = yield* conversations.byTurnId(input.turnId);
    if (turn === null) return yield* new AgentTurnNotFoundError({ turnId: input.turnId });
    return yield* owned(turn.sessionId)(
      Effect.gen(function* () {
        const session = yield* sessions
          .byId(turn.sessionId)
          .pipe(Effect.mapError(() => new AgentTurnNotFoundError({ turnId: turn.id })));
        yield* requireReplacementSender(session, input.sender).pipe(
          Effect.mapError(
            (error) =>
              new SessionTurnRefusedError({ sessionId: session.id, message: error.message }),
          ),
        );
        if (!canSteerSession(session, input.sender))
          return yield* new SessionTurnRefusedError({
            sessionId: session.id,
            message: "Shared control is off, so only the session's owner sends it turns.",
          });
        const retired = yield* retirementRefusalFor(session.sealantWorkspaceId, input.sender);
        if (retired !== null)
          return yield* new SessionTurnRefusedError({
            sessionId: session.id,
            message: retired,
          });
        const refusal = yield* steeringRefusalOf(session, input.sender);
        if (refusal !== null) return yield* refusedTurn(session.id, refusal);
        if (input.selection !== undefined) {
          const selectionRefusal = turnSelectionRefusal(session.harness, input.selection);
          if (selectionRefusal !== null)
            return yield* new SessionTurnRefusedError({
              sessionId: session.id,
              message: selectionRefusal,
            });
        }
        return yield* protocolHost.steerTurn(input);
      }).pipe(queueingTurn(turn.sessionId)),
    );
  });

  const interruptTurn = (turnId: AgentTurnId) => protocolHost.interruptTurn(turnId);

  const respondRequest = Effect.fn("SessionEngine.respondRequest")(function* (
    requestId: AgentRequestId,
    response:
      | { readonly decision: AgentApprovalDecision; readonly answers?: never }
      | { readonly answers: AgentInputAnswers; readonly decision?: never },
    decidedBy: string,
  ) {
    const request = yield* conversations.byRequestId(requestId);
    if (request === null) return yield* new AgentRequestNotFoundError({ requestId });
    // A person's process asks its own person (docs/adr/0016, decision 6; the owner's rule "no
    // person ever uses anyone else's login"): an answer continues a turn on that person's
    // login, so anyone else sends a turn instead. A process with no recorded person is
    // answered as before.
    const asking = yield* processes.byId(request.processId);
    if (asking !== null && asking.runsAs !== null && asking.runsAs !== decidedBy) {
      const runsAs = asking.runsAs;
      const name = yield* namesFor(request.sessionId).pipe(
        Effect.map((nameOf) => nameOf(runsAs)),
        Effect.orElseSucceed(() => "the person whose agent it is"),
      );
      return yield* new SessionTurnRefusedError({
        sessionId: request.sessionId,
        message: `Only ${name} can answer this; send a turn instead.`,
      });
    }
    return yield* protocolHost.respondRequest(request, response, decidedBy);
  });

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
        yield* protocolHost.submitTurn(sessionId, instruction, author, launchCorrelationId).pipe(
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
   * Whether nothing was ever launched for the session: it never settled, nothing opened a
   * workspace, a run or a PTY for it or asked for an executor, and it has no process.
   */
  const neverLaunched = Effect.fnUntraced(function* (session: Session) {
    if (
      session.status !== "starting" ||
      session.settledAt !== null ||
      session.sealantWorkspaceId !== null ||
      session.sealantRunId !== null ||
      session.sealantSessionId !== null ||
      (yield* sessions.executorCreateOf(session.id)) !== null
    ) {
      return false;
    }
    return (yield* processes.listForSession(session.id)).length === 0;
  });

  /**
   * A workspace held for its owner with no agent (`HOLD_LAUNCH`), run under the session's
   * launch gate (`holdWorkspace` below). Only a session nothing was ever launched for is held,
   * under the account's slot; any other is answered as it stands, its agent untouched. A hold
   * that fails, or is refused a slot, settles the session `failed`: the gate rules out
   * anything else launching it meanwhile.
   */
  const holdWorkspace = Effect.fnUntraced(function* (sessionId: SessionId, slot: LaunchSlot) {
    const session = yield* sessions.byId(sessionId);
    if (!(yield* neverLaunched(session))) return session;
    const held = yield* slot.take(launchInternal(sessionId, HOLD_LAUNCH)).pipe(
      Effect.tapCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : settleSession(sessionId, "failed", launchEndWords(Cause.squash(cause))).pipe(
              Effect.ignore({
                log: "Warn",
                message: "session engine: settle session failed; skipped",
              }),
            ),
      ),
    );
    if (held !== null) return held;
    yield* settleSession(sessionId, "failed", `hold failed: ${slot.refused}`).pipe(
      Effect.ignore({ log: "Warn", message: "session engine: settle session failed; skipped" }),
    );
    return yield* sessions.byId(sessionId);
  });

  /** Bring back only the workspace and an attachable, non-holding wake shell. */
  const wakeWorkspace = Effect.fn("SessionEngine.wakeWorkspace")(function* (
    sessionId: SessionId,
    options: {
      readonly reason: "screen" | "preview" | "rollback" | "files" | "git";
      readonly runsAs?: string;
    },
  ) {
    const session = yield* sessions.byId(sessionId);
    const starter = options.runsAs ?? session.ownerUserId;
    const launch = () =>
      launchInternal(sessionId, {
        ...HOLD_LAUNCH,
        launchCorrelationId: workspaceWakeLaunchId(options.reason, crypto.randomUUID()),
        protocolAuthor: starter,
      });
    yield* workspaceForSupportingProcess(session).pipe(
      Effect.catchTags({
        SessionNotLiveError: launch,
        SealantPlatformError: (error) => (workspaceMissing(error) ? launch() : Effect.fail(error)),
      }),
      asSealantUser(starter),
    );
    return yield* sessions.byId(sessionId);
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
    const admitted = yield* conversations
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
    return yield* conversations.messageById(admitted.result.messageId);
  });
  return {
    wakeWorkspace,
    submitTurn,
    sendMessage,
    steerTurn,
    interruptTurn,
    respondRequest,
    conversationWait,
    endBackgroundWork,
    cancelSteeredTurns,
    cancelQueuedTurnsBy,
    launchFollowUp,
    storePastedImage,
    holdWorkspace,
  };
});

/** What Conversations offers the rest of the engine. */
export interface ConversationsShape {
  readonly wakeWorkspace: (
    sessionId: SessionId,
    options: {
      readonly reason: "screen" | "preview" | "rollback" | "files" | "git";
      readonly runsAs?: string;
    },
  ) => Effect.Effect<
    Session,
    | SessionNotFoundError
    | DotfilesResolveError
    | SealantPlatformError
    | HarnessStateIOError
    | HarnessStateCommandError
    | ProjectNotFoundError
    | HarnessStateNotFoundError
    | HarnessStateInvalidError
    | EngineRefusal
    | SessionLaunchSetupError
    | LegacyBenchReadOnlyError
  >;
  readonly submitTurn: (
    sessionId: SessionId,
    input: string,
    author: string | null,
    selection?: TurnSelection,
  ) => Effect.Effect<
    AgentTurn,
    HistoryAdmissionRefusedError | ProtocolHostNotLiveError | SessionTurnRefusedError
  >;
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
    SessionNotFoundError | SessionTurnRefusedError | MessageTargetAmbiguousError | MessageSendError
  >;
  readonly steerTurn: (
    input: SteerTurnInput,
  ) => Effect.Effect<AgentTurnSteer, SessionTurnRefusedError | TurnSteerError>;
  readonly interruptTurn: (turnId: AgentTurnId) => Effect.Effect<void, ProtocolHostNotLiveError>;
  readonly respondRequest: (
    requestId: AgentRequestId,
    response:
      | { readonly decision: AgentApprovalDecision; readonly answers?: never }
      | { readonly answers: AgentInputAnswers; readonly decision?: never },
    decidedBy: string,
  ) => Effect.Effect<
    AgentRequest,
    | AgentRequestNotFoundError
    | AgentRequestAlreadyResolvedError
    | ProtocolHostNotLiveError
    | SessionTurnRefusedError
  >;
  readonly conversationWait: (sessionId: SessionId) => Effect.Effect<ConversationWait | null>;
  readonly endBackgroundWork: (
    sessionId: SessionId,
    actor: string,
    work: { readonly kind: ConversationWaitWork["kind"]; readonly id: string },
  ) => Effect.Effect<
    undefined,
    SessionNotFoundError | ProtocolHostNotLiveError | SessionTurnRefusedError
  >;
  readonly cancelSteeredTurns: (sessionId: SessionId) => Effect.Effect<number>;
  readonly cancelQueuedTurnsBy: (
    userId: string,
    sessionIds: ReadonlyArray<SessionId>,
  ) => Effect.Effect<number>;
  readonly launchFollowUp: (
    sessionId: SessionId,
    instruction: string,
    launchCorrelationId: string,
    author: string | null,
  ) => Effect.Effect<
    Session,
    | SessionNotFoundError
    | DotfilesResolveError
    | SealantPlatformError
    | SessionNotLiveError
    | HarnessStateIOError
    | HarnessStateCommandError
    | ProjectNotFoundError
    | HarnessStateNotFoundError
    | HarnessStateInvalidError
    | EngineRefusal
    | SessionLaunchSetupError
    | LegacyBenchReadOnlyError
  >;
  readonly storePastedImage: (
    sessionId: SessionId,
    bytes: Uint8Array,
    sender: string,
  ) => Effect.Effect<
    {
      path: string;
      mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
      bytes: number;
    },
    | SessionNotFoundError
    | SealantPlatformError
    | SessionNotLiveError
    | LaunchStepFailedError
    | ProjectNotFoundError
    | LaunchRefusedError
    | PastedImageError
  >;
  readonly holdWorkspace: (
    sessionId: SessionId,
    slot: LaunchSlot,
  ) => Effect.Effect<
    Session,
    | SessionNotFoundError
    | DotfilesResolveError
    | SealantPlatformError
    | HarnessStateIOError
    | HarnessStateCommandError
    | ProjectNotFoundError
    | HarnessStateNotFoundError
    | HarnessStateInvalidError
    | EngineRefusal
    | SessionLaunchSetupError
    | LegacyBenchReadOnlyError
  >;
}

/**
 * A session's conversation: turns, messages, steering and interrupts, and the launches a message or
 * a follow-up asks for (a wake, a hold, a follow-up).
 */
export class Conversations extends Context.Service<Conversations, ConversationsShape>()(
  "@mend/sessions/engine/Conversations",
) {
  static readonly make: Effect.Effect<ConversationsShape, never, ConversationsRequirementsNoDeps> =
    build;
  static readonly layerNoDeps: Layer.Layer<Conversations, never, ConversationsRequirementsNoDeps> =
    Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<Conversations, never, ConversationsRequirements> =
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          ExecutorIdentity.layer,
          SessionGates.layer,
          ExecutorLayouts.layer,
          WorkspaceProvisioning.layer,
          SteeringRefusals.layer,
          TurnBoundaries.layer,
          ConversationWaits.layer,
          SessionLiveness.layer,
          TerminalTurns.layer,
          ProcessWatch.layer,
          SessionReconciles.layer,
          SessionLaunches.layer,
        ),
      ),
    );
}
