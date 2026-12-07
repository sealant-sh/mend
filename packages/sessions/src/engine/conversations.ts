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
  SessionNotFoundError,
  ProjectNotFoundError,
  AgentRequestAlreadyResolvedError,
  SessionProcessObservationsRepo,
  OrganizationMembersRepo,
  ExecutorRetirementsRepo,
  SharedConversationsRepo,
  LinuxIdentitiesRepo,
  AgentMemoryHomesRepo,
  SessionRollbacksRepo,
  CaptureRetentionRepo,
  SessionLaunchRecordsRepo,
  SessionExecutorsRepo,
  SessionLifecycleRepo,
  SessionCaptureDrainsRepo,
  SessionExecutorEvidenceRepo,
  SessionListsRepo,
  ConversationTerminalTurnsRepo,
} from "@mend/db";
import {
  AgentTurnNotFoundError,
  AgentRequestNotFoundError,
  SessionsRepo,
  ProjectsRepo,
  SessionProcessesRepo,
  ConversationTurnsRepo,
  ConversationDispatchRepo,
  ConversationRequestsRepo,
  type EventPublisher,
} from "@mend/db";
import {
  type SessionId,
  SealantWorkspaceId,
  type AgentTurnId,
  type AgentRequestId,
} from "@mend/domain";
import {
  type Session,
  type TurnSelection,
  turnSelectionRefusal,
  personalNodeTurnRefusal,
  type ConversationWaitWork,
  currentAgentProcess,
  type AgentTurn,
  canSteerSession,
  type AgentApprovalDecision,
  type AgentInputAnswers,
  type HistoryAdmissionRefusedError,
  type AgentTurnSteer,
  type AgentRequest,
  type ConversationWait,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import type {
  PersonLayoutPlatform,
  SealantPlatformError,
  SealantPlatformServices,
} from "@mend/sealant";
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
import { Effect, Context, Layer, type Scope } from "effect";

import type { AccessPolicyStore } from "../access-policy.ts";
import type { CaptureRuntime, CaptureDrainPolicy } from "../capture-runtime.ts";
import type { DotfilesCloner } from "../dotfiles.ts";
import { HarnessLayoutConfig } from "../harness-layout-steps.ts";
import { HARNESS_HOME_MOUNT_PATH } from "../harness-state.ts";
import {
  storePastedImage as storePastedImageOnHost,
  checkPastedImage,
  workspacePasteNonce,
  pastedImagePlacement,
  PastedImageError,
} from "../pasted-images.ts";
import { personPlacesOf } from "../person-deliveries.ts";
import { ProtocolHost } from "../protocol-host.ts";
import { ProtocolHostNotLiveError, type TurnSteerError } from "../protocol-host/shared.ts";
import { ProtocolTurns } from "../protocol-host/turns.ts";
import { type SteerTurnInput } from "../protocol-steer.ts";
import type { ResourceRuntime } from "../resources/runtime.ts";
import type { ResourceStatusReads } from "../resources/status-reads.ts";
import type { ServiceHost } from "../service-host.ts";
import type { SessionRepository } from "../session-repository.ts";
import type { WorktreeReads } from "../worktree-reads.ts";
import { ExecutorIdentity } from "./capture/executor-identity.ts";
import { ConversationWaits } from "./conversation-state/conversation-waits.ts";
import { SteeringRefusals } from "./conversation-state/steering-refusals.ts";
import { TurnBoundaries } from "./conversation-state/turn-boundaries.ts";
import { SteererLogin, SessionTurnRefusedError, type SessionNotLiveError } from "./errors.ts";
import { type PersonExec } from "./executors.ts";
import { ExecutorLayouts } from "./executors/layouts.ts";
import { agentLaunch, type LaunchPlan } from "./launches/launch-plan.ts";
import { memoizedLayer } from "./memoized-layer.ts";
import { SessionPrincipals } from "./principals.ts";
import { WorkspaceFiles } from "./provisioning/workspace-files.ts";
import { LaunchRefusedError, type LaunchStepFailedError } from "./refusals.ts";
import { SessionScopeRegistry } from "./session-scope-registry.ts";

/**
 * The hold: the owner's login shell holds the workspace. No harness state is read or restored, no
 * run of the harness is recorded (on the row or anywhere else, so a later launch of its agent
 * starts as the session's first), nothing is supervised, and the session reads what the fold
 * says of a shell (`idle`).
 */
export const HOLD_LAUNCH: LaunchPlan = { ...agentLaunch(["bash"], { state: null }), role: "hold" };

/**
 * How long a message to a session nothing has launched in yet waits for its launch to begin
 * (SLNT-1237): a start sends its launch and the messages written meanwhile together, and the
 * server may read them in either order. Waiting lets the launch record its opening turn first.
 */
export const OPENING_WAIT_MS = 10_000;

/** A steerer's refusal as the error a send fails with, their login named when it refused. */
export const refusedTurn = (
  sessionId: SessionId,
  refused: { readonly words: string; readonly login?: SteererLogin },
) =>
  new SessionTurnRefusedError({
    sessionId,
    message: refused.words,
    ...(refused.login === undefined ? {} : { login: refused.login }),
  });

/** A conversation's turns: submitted, queued, steered, interrupted and cancelled, the requests its agent asks a person, and the images a person pastes into it. */
export interface ConversationsShape {
  readonly submitTurn: (
    sessionId: SessionId,
    input: string,
    author: string | null,
    selection?: TurnSelection,
  ) => Effect.Effect<
    AgentTurn,
    SessionTurnRefusedError | ProtocolHostNotLiveError | HistoryAdmissionRefusedError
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
    | SessionTurnRefusedError
    | ProtocolHostNotLiveError
    | AgentRequestNotFoundError
    | AgentRequestAlreadyResolvedError
  >;
  /** The waiting line of a conversation (decision 6), as both people see it. */
  readonly conversationWait: (sessionId: SessionId) => Effect.Effect<ConversationWait | null>;
  /**
   * End one piece of the previous sender's background work from the waiting line (decision 6):
   * the person the conversation's process runs as, or the session's owner. Anything else is
   * theirs to end, or ends on its own.
   */
  readonly endBackgroundWork: (
    sessionId: SessionId,
    actor: string,
    work: { readonly kind: ConversationWaitWork["kind"]; readonly id: string },
  ) => Effect.Effect<
    undefined,
    SessionTurnRefusedError | ProtocolHostNotLiveError | SessionNotFoundError
  >;
  /** Shared control was turned off: every queued turn of anyone but the owner goes (decision 6). */
  readonly cancelSteeredTurns: (sessionId: SessionId) => Effect.Effect<number>;
  /** A person removed from the organization: their queued turns go (decision 6). */
  readonly cancelQueuedTurnsBy: (
    userId: string,
    sessionIds: ReadonlyArray<SessionId>,
  ) => Effect.Effect<number>;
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
    | ProjectNotFoundError
    | PastedImageError
    | SealantPlatformError
    | SessionNotLiveError
    | LaunchRefusedError
    | LaunchStepFailedError
  >;
  /**
   * A turn, counted as being queued from before its refusal is read until it is queued, so a
   * replacement's check that starts meanwhile sees it (review of mend#575, P2-B). With the flag
   * off, nothing is counted.
   */
  readonly queueingTurn: (
    sessionId: SessionId,
  ) => <A, E>(queue: Effect.Effect<A, E>) => Effect.Effect<A, E>;
}

/** A conversation's turns: submitted, queued, steered, interrupted and cancelled, the requests its agent asks a person, and the images a person pastes into it. */
export class Conversations extends Context.Service<Conversations, ConversationsShape>()(
  "@mend/sessions/engine/Conversations",
) {
  static readonly make: Effect.Effect<
    ConversationsShape,
    never,
    | ProtocolHost
    | ProtocolTurns
    | HarnessLayoutConfig
    | SessionPrincipals
    | ExecutorIdentity
    | ExecutorLayouts
    | WorkspaceFiles
    | SteeringRefusals
    | TurnBoundaries
    | ConversationWaits
    | Scope.Scope
    | SessionsRepo
    | ConversationDispatchRepo
    | ConversationRequestsRepo
    | ConversationTurnsRepo
    | ProjectsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    const conversationTurns = yield* ConversationTurnsRepo;
    const conversationDispatch = yield* ConversationDispatchRepo;
    const conversationRequests = yield* ConversationRequestsRepo;
    const protocolHost = yield* ProtocolHost;
    const protocolTurns = yield* ProtocolTurns;
    const sessions = yield* SessionsRepo;
    const processes = yield* SessionProcessesRepo;
    const projects = yield* ProjectsRepo;
    const harnessLayoutConfig = yield* HarnessLayoutConfig;
    const { capture, owned } = yield* SessionPrincipals;
    const { executorLaunchIdOf } = yield* ExecutorIdentity;
    const { layoutSteps, requireReplacementSender, retirementRefusalFor, turnsBeingQueued } =
      yield* ExecutorLayouts;
    const { workspaceForSupportingProcess, writeWorkspaceFiles } = yield* WorkspaceFiles;
    const { steeringRefusalOf } = yield* SteeringRefusals;
    const { forkSelectionFor } = yield* TurnBoundaries;
    const { conversationWaits, namesFor } = yield* ConversationWaits;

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
      const personalNodeRefusal = personalNodeTurnRefusal(session, author);
      if (personalNodeRefusal !== null) {
        return yield* new SessionTurnRefusedError({ sessionId, message: personalNodeRefusal });
      }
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
      return yield* protocolTurns.submitTurn(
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
        for (const turn of yield* conversationTurns.openTurns(sessionId)) {
          if (turn.status !== "queued" || !which(turn)) continue;
          yield* conversationDispatch.cancelOpenForTurn(turn.id);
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

    const steerTurn = Effect.fn("SessionEngine.steerTurn")(function* (input: SteerTurnInput) {
      const turn = yield* conversationTurns.byTurnId(input.turnId).pipe(Effect.orDie);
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
          const personalNodeRefusal = personalNodeTurnRefusal(session, input.sender);
          if (personalNodeRefusal !== null) {
            return yield* new SessionTurnRefusedError({
              sessionId: session.id,
              message: personalNodeRefusal,
            });
          }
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
          return yield* protocolTurns.steerTurn(input);
        }).pipe(queueingTurn(turn.sessionId)),
      );
    });

    const interruptTurn = (turnId: AgentTurnId) => protocolTurns.interruptTurn(turnId);

    const respondRequest = Effect.fn("SessionEngine.respondRequest")(function* (
      requestId: AgentRequestId,
      response:
        | { readonly decision: AgentApprovalDecision; readonly answers?: never }
        | { readonly answers: AgentInputAnswers; readonly decision?: never },
      decidedBy: string,
    ) {
      const request = yield* conversationRequests.byRequestId(requestId);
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
      return yield* protocolTurns.respondRequest(request, response, decidedBy);
    });

    return Conversations.of({
      submitTurn,
      steerTurn,
      interruptTurn,
      respondRequest,
      conversationWait,
      endBackgroundWork,
      cancelSteeredTurns,
      cancelQueuedTurnsBy,
      storePastedImage,
      queueingTurn,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    Conversations,
    never,
    | ProtocolHost
    | ProtocolTurns
    | HarnessLayoutConfig
    | SessionPrincipals
    | ExecutorIdentity
    | ExecutorLayouts
    | WorkspaceFiles
    | SteeringRefusals
    | TurnBoundaries
    | ConversationWaits
    | SessionsRepo
    | ConversationDispatchRepo
    | ConversationRequestsRepo
    | ConversationTurnsRepo
    | ProjectsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    Conversations,
    never,
    | ProtocolHost
    | ProtocolTurns
    | HarnessLayoutConfig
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
    | EventPublisher
    | OrganizationMembersRepo
    | PreviewsRepo
    | HarnessLayoutsRepo
    | ExecutorRetirementsRepo
    | SharedConversationsRepo
    | LinuxIdentitiesRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | SessionRollbacksRepo
    | CaptureRetentionRepo
    | SessionLaunchRecordsRepo
    | SessionExecutorsRepo
    | SessionLifecycleRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionListsRepo
    | SessionsRepo
    | ConversationDispatchRepo
    | ConversationRequestsRepo
    | ConversationTurnsRepo
    | ConversationTerminalTurnsRepo
    | ProjectsRepo
    | SessionProcessesRepo
    | SessionProcessObservationsRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          WorkspaceFiles.layer,
          ExecutorLayouts.layer,
          ExecutorIdentity.layer,
          SteeringRefusals.layer,
          TurnBoundaries.layer,
          ConversationWaits.layer,
        ),
      ),
    ),
  );
}
