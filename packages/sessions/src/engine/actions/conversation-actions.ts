import type {
  SessionNotFoundError,
  AgentRequestNotFoundError,
  AgentRequestAlreadyResolvedError,
  ProjectNotFoundError,
  ProjectsRepo,
  WorktreesRepo,
  SessionRunsRepo,
  SessionProcessesRepo,
  PreviewsRepo,
  HarnessLayoutsRepo,
  AgentConversationRepo,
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
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  withInteractiveSealant,
  type SealantPlatformError,
  type SealantClient,
  type PersonLayoutPlatform,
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
import type {
  ProtocolHostNotLiveError,
  MessageSendError,
  TurnSteerError,
  ProtocolHost,
} from "../../protocol-host.ts";
import type { SteerTurnInput } from "../../protocol-steer.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import type { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import type { SessionSocketHost } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { Conversations } from "../conversations.ts";
import { ConversationMessages } from "../conversations/conversation-messages.ts";
import type { SessionTurnRefusedError, SessionNotLiveError } from "../errors.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import type { EngineRefusal } from "../refusals.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import { interactive } from "./owner-calls.ts";

/** A person's turns, messages and answers in a session's conversation, and the images they paste into it, each run as the session's owner. */
export interface ConversationActionsShape {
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
    SessionPrincipals | Conversations | ConversationMessages
  > = Effect.gen(function* () {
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
    SessionPrincipals | Conversations | ConversationMessages
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ConversationActions,
    never,
    | ProjectsRepo
    | WorktreesRepo
    | SealantClient
    | SessionRunsRepo
    | SessionProcessesRepo
    | PreviewsRepo
    | HarnessLayoutsRepo
    | ResourceRuntime
    | CaptureDrainPolicy
    | AgentConversationRepo
    | SessionRepository
    | HotWorkspacesRepo
    | AgentMemoryRepo
    | ServiceForwardsRepo
    | SetupRunsRepo
    | RemovalFencesRepo
    | CheckpointsRepo
    | WorktreeChangesRepo
    | WorktreeReads
    | SourcePolicy
    | InstanceRolesRepo
    | MendKeys
    | AgentBridge
    | ServicesRepo
    | OrganizationsRepo
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | SessionHistoryRepo
    | UserGitAuthorRepo
    | PersonLayoutPlatform
    | HarnessLayoutConfig
    | ResourceStatusReads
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
    | SessionPagesRepo
    | ServiceObservationsRepo
    | ServiceHost
    | SessionSocketHost
    | EventPublisher
    | WorkspaceCaller
    | WorkspaceHostUserNamespaces
    | ProtocolHost
    | WorkspaceGitHooks
    | AccessPolicies
    | SessionGitOpsRepo
    | PreviewUrls
    | ForwardAdapter
    | (
        | SessionsRepo
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | NetworkConfig
      )
    | MessageSettingsRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(Conversations.layer, ConversationMessages.layer, SessionPrincipals.layer),
      ),
    ),
  );
}
