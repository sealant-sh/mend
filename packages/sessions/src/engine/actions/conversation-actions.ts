import type {
  SessionNotFoundError,
  AgentRequestNotFoundError,
  AgentRequestAlreadyResolvedError,
  ProjectNotFoundError,
  ProjectRepositories,
  ProjectsRepo,
  WorktreesRepo,
  SessionRunsRepo,
  SessionProcessesRepo,
  PreviewsRepo,
  HarnessLayoutsRepo,
  ConversationAdmissionsRepo,
  ConversationDispatchRepo,
  ConversationSteersRepo,
  ConversationTurnsRepo,
  ConversationItemsRepo,
  ConversationRequestsRepo,
  ConversationTerminalTurnsRepo,
  ConversationProtocolStateRepo,
  HotWorkspacesRepo,
  AgentMemoryRepo,
  ServiceForwardsRepo,
  SetupRunsRepo,
  RemovalFencesRepo,
  CheckpointsRepo,
  WorktreeChangesRepo,
  InstanceRolesRepo,
  ServicesRepo,
  OrganizationsRepo,
  SessionChannelTokensRepo,
  UserAgentLoginsRepo,
  SessionHistoryRepo,
  UserGitAuthorRepo,
  BoatKeysRepo,
  UserDotfilesRepo,
  SkillsRepo,
  PiProfilesRepo,
  SecretFilesRepo,
  McpServersRepo,
  DopplerRepo,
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
  SessionPagesRepo,
  ServiceObservationsRepo,
  EventPublisher,
  SessionGitOpsRepo,
  SessionsRepo,
  OrganizationSettingsRepo,
  MessageSettingsRepo,
  SessionProcessObservationsRepo,
  OrganizationMembersRepo,
  PreviewControlsRepo,
  LinuxIdentitiesRepo,
  ExecutorRetirementsRepo,
  SharedConversationsRepo,
  AgentMemoryHomesRepo,
  SessionRollbacksRepo,
  CaptureRetentionRepo,
  SessionLaunchRecordsRepo,
  SessionLifecycleRepo,
  SessionListsRepo,
  SessionExecutorsRepo,
  SessionCaptureDrainsRepo,
  SessionExecutorEvidenceRepo,
  SessionCaptureObservationsRepo,
  SessionRecoveryReadsRepo,
} from "@mend/db";
import type { SessionId, AgentTurnId, AgentRequestId } from "@mend/domain";
import type {
  TurnSelection,
  AgentTurn,
  HistoryAdmissionRefusedError,
  SendMessageInput,
  SessionMessageResult,
  MessageKeyConflictError,
  MessageTargetAmbiguousError,
  AgentTurnSteer,
  AgentApprovalDecision,
  AgentInputAnswers,
  AgentRequest,
  ConversationWaitWork,
  ConversationWait,
  Session,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  withInteractiveSealant,
  type SealantPlatformError,
  type PersonLayoutPlatform,
  type SealantPlatformServices,
} from "@mend/sealant";
import type {
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
  DeploymentConfig,
} from "@mend/store";
import { Effect, Layer, Context } from "effect";

import type { AccessPolicyStore, AccessPolicies } from "../../access-policy.ts";
import type { CaptureDrainPolicy, CaptureRuntime } from "../../capture-runtime.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import type { ForwardAdapter } from "../../forward.ts";
import type { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import type { WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import type { PlacedPastedImage, PastedImageError } from "../../pasted-images.ts";
import type { ProtocolHost } from "../../protocol-host.ts";
import type {
  ProtocolHostNotLiveError,
  MessageSendError,
  TurnSteerError,
} from "../../protocol-host/shared.ts";
import type { ProtocolTurns } from "../../protocol-host/turns.ts";
import type { SteerTurnInput } from "../../protocol-steer.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import type { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import type { SessionSocketHost } from "../../session-socket.ts";
import type { TranscriptEntry } from "../../transcript-pages.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { SteeringRefusals } from "../conversation-state/steering-refusals.ts";
import { Conversations } from "../conversations.ts";
import { ConversationMessages } from "../conversations/conversation-messages.ts";
import type { SessionTurnRefusedError, SessionNotLiveError } from "../errors.ts";
import { Transcripts } from "../executors/transcripts.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { SessionPrincipals } from "../principals.ts";
import type { EngineRefusal } from "../refusals.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import { interactive } from "./owner-calls.ts";

/** A person's turns, messages and answers in a session's conversation, and the images they paste into it, each run as the session's owner. */
export interface ConversationActionsShape {
  /**
   * What holds the next sender's turn in a shared conversation, as both people see it
   * (decision 6, the waiting line); null when nothing waits.
   */
  readonly conversationWait: (sessionId: SessionId) => Effect.Effect<ConversationWait | null>;
  /**
   * Shared control was turned off (decision 6, "Refusals and cancellations"): every queued turn
   * of anyone but the owner is cancelled. Answers how many.
   */
  readonly cancelSteeredTurns: (sessionId: SessionId) => Effect.Effect<number>;
  /** A person left the organization: their queued turns in these sessions are cancelled. */
  readonly cancelQueuedTurnsBy: (
    userId: string,
    sessionIds: ReadonlyArray<SessionId>,
  ) => Effect.Effect<number>;
  /**
   * Whether a person may send a turn to a session's conversation now (decision 6): the words of
   * the refusal, or null. Read where a turn would resume the session (Slack).
   */
  readonly steeringRefusal: (session: Session, sender: string) => Effect.Effect<string | null>;
  /**
   * The session's conversation as the canonical record — read LIVE from the
   * running workspace's harness state (or from the store once settled).
   * The chat surfaces render this; the terminal stays the raw view.
   */
  readonly transcript: (sessionId: SessionId) => Effect.Effect<
    {
      readonly sourceHarness: string;
      readonly events: ReadonlyArray<TranscriptEntry>;
    },
    SessionNotFoundError
  >;
  /**
   * Queue one authored turn on the conversation (docs/adr/0016, decision 6): in a person-layout
   * executor it runs on its sender's own login, in a process of their own user. Refused, before
   * anything is queued, for another person's turn to an opencode session, and for a sender who
   * has not connected the harness's provider or whose login needs reconnecting.
   */
  readonly submitTurn: (
    sessionId: SessionId,
    input: string,
    author: string | null,
    selection?: TurnSelection,
  ) => Effect.Effect<
    AgentTurn,
    ProtocolHostNotLiveError | SessionTurnRefusedError | HistoryAdmissionRefusedError
  >;
  /** The send rule: the caller's words steer their own running turn, or become their next turn. */
  readonly sendMessage: (
    input: SendMessageInput,
  ) => Effect.Effect<
    SessionMessageResult,
    | SessionNotFoundError
    | SessionTurnRefusedError
    | MessageSendError
    | MessageKeyConflictError
    | MessageTargetAmbiguousError
  >;
  readonly steerTurn: (
    input: SteerTurnInput,
  ) => Effect.Effect<AgentTurnSteer, TurnSteerError | SessionTurnRefusedError>;
  /** Interrupt the running protocol turn. */
  readonly interruptTurn: (turnId: AgentTurnId) => Effect.Effect<void, ProtocolHostNotLiveError>;
  /** Route and record one human response to a live provider request. */
  readonly respondRequest: (
    requestId: AgentRequestId,
    response:
      | { readonly decision: AgentApprovalDecision; readonly answers?: never }
      | { readonly answers: AgentInputAnswers; readonly decision?: never },
    decidedBy: string,
  ) => Effect.Effect<
    AgentRequest,
    | ProtocolHostNotLiveError
    | AgentRequestNotFoundError
    | AgentRequestAlreadyResolvedError
    | SessionTurnRefusedError
  >;
  /**
   * End one piece of the previous sender's background work from the waiting line: the person
   * the conversation's process runs as, or the session's owner (decision 6).
   */
  readonly endBackgroundWork: (
    sessionId: SessionId,
    actor: string,
    work: { readonly kind: ConversationWaitWork["kind"]; readonly id: string },
  ) => Effect.Effect<
    void,
    SessionNotFoundError | ProtocolHostNotLiveError | SessionTurnRefusedError
  >;
  /** Put a pasted image in the harness home, through the live executor in capture mode. */
  readonly storePastedImage: (
    sessionId: SessionId,
    bytes: Uint8Array,
    /**
     * Who pasted it: in a person-layout executor the file is written as them, into their own
     * saved directory (docs/adr/0016); a shared executor writes it as root, as before.
     */
    sender: string,
  ) => Effect.Effect<
    PlacedPastedImage,
    | SessionNotFoundError
    | SessionNotLiveError
    | ProjectNotFoundError
    | PastedImageError
    | SealantPlatformError
    | EngineRefusal
  >;
}

/** A person's turns, messages and answers in a session's conversation, and the images they paste into it, each run as the session's owner. */
export class ConversationActions extends Context.Service<
  ConversationActions,
  ConversationActionsShape
>()("@mend/sessions/engine/actions/ConversationActions") {
  static readonly make: Effect.Effect<
    ConversationActionsShape,
    never,
    Conversations | SteeringRefusals | Transcripts | SessionPrincipals | ConversationMessages
  > = Effect.gen(function* () {
    const { conversationWait, cancelSteeredTurns, cancelQueuedTurnsBy } = yield* Conversations;
    const { steeringRefusal } = yield* SteeringRefusals;
    const { transcript } = yield* Transcripts;
    const { owned } = yield* SessionPrincipals;
    const {
      submitTurn,
      steerTurn,
      interruptTurn,
      respondRequest,
      endBackgroundWork,
      storePastedImage,
    } = yield* Conversations;
    const { sendMessage } = yield* ConversationMessages;

    return ConversationActions.of({
      conversationWait,
      cancelSteeredTurns,
      cancelQueuedTurnsBy,
      steeringRefusal,
      transcript,

      submitTurn: (sessionId, input, author, selection) =>
        submitTurn(sessionId, input, author, selection).pipe(withInteractiveSealant),
      sendMessage: interactive(sendMessage),
      steerTurn: interactive(steerTurn),
      interruptTurn: interactive(interruptTurn),
      respondRequest: interactive(respondRequest),
      endBackgroundWork: interactive(endBackgroundWork),
      storePastedImage: (sessionId, bytes, sender) =>
        owned(sessionId)(storePastedImage(sessionId, bytes, sender)).pipe(withInteractiveSealant),
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    ConversationActions,
    never,
    Conversations | SteeringRefusals | Transcripts | SessionPrincipals | ConversationMessages
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ConversationActions,
    never,
    | SealantPlatformServices
    | ServicesRepo
    | ServiceForwardsRepo
    | ServiceHost
    | WorkspaceCaller
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | UserGitAuthorRepo
    | PersonLayoutPlatform
    | HarnessLayoutConfig
    | ResourceStatusReads
    | CaptureDrainPolicy
    | BoatKeysRepo
    | UserDotfilesRepo
    | DotfilesStore
    | DotfilesCloner
    | SkillsRepo
    | PiProfilesRepo
    | SecretFilesRepo
    | McpServersRepo
    | DopplerRepo
    | ScreensRepo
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
    | ResourceRuntime
    | HotWorkspacesRepo
    | SetupRunsRepo
    | SessionRepository
    | SessionRunsRepo
    | SessionPagesRepo
    | ServiceObservationsRepo
    | WorktreeChangesRepo
    | WorktreeReads
    | CheckpointsRepo
    | MendKeys
    | AgentBridge
    | PreviewUrls
    | EventPublisher
    | ForwardAdapter
    | ProtocolHost
    | ProtocolTurns
    | WorkspaceGitHooks
    | SessionSocketHost
    | MessageSettingsRepo
    | WorkspaceHostUserNamespaces
    | AccessPolicies
    | SessionGitOpsRepo
    | (
        | SessionsRepo
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | NetworkConfig
      )
    | OrganizationMembersRepo
    | OrganizationsRepo
    | PreviewsRepo
    | PreviewControlsRepo
    | HarnessLayoutsRepo
    | LinuxIdentitiesRepo
    | ExecutorRetirementsRepo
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
    | SessionExecutorEvidenceRepo
    | SessionCaptureObservationsRepo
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
          Conversations.layer,
          SteeringRefusals.layer,
          Transcripts.layer,
          Conversations.layer,
          ConversationMessages.layer,
          SessionPrincipals.layer,
        ),
      ),
    ),
  );
}
