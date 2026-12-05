import {
  ProjectsRepo,
  WorktreesRepo,
  type ProjectNotFoundError,
  type WorktreeNotFoundError,
  type SessionNotFoundError,
  type SessionRunsRepo,
  type SessionProcessesRepo,
  type PreviewsRepo,
  type HarnessLayoutsRepo,
  type AgentConversationRepo,
  type HotWorkspacesRepo,
  type AgentMemoryRepo,
  type ServiceForwardsRepo,
  type SetupRunsRepo,
  type RemovalFencesRepo,
  type CheckpointsRepo,
  type WorktreeChangesRepo,
  type InstanceRolesRepo,
  type ServicesRepo,
  type OrganizationsRepo,
  type SessionChannelTokensRepo,
  type UserAgentLoginsRepo,
  type SessionHistoryRepo,
  type UserGitAuthorRepo,
  type BoatKeysRepo,
  type UserDotfilesRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type SecretFilesRepo,
  type McpServersRepo,
  type DopplerRepo,
  type ScreensRepo,
  type ImportedConversationsRepo,
  type ReferencesRepo,
  type ProjectMountsRepo,
  type ProjectLinksRepo,
  type SessionRepositoriesRepo,
  type FoldersRepo,
  type ProjectEnvironmentRepo,
  type ProjectSecretsRepo,
  type ProjectClusterBindingsRepo,
  type ProjectServiceRecipesRepo,
  type SessionPagesRepo,
  type ServiceObservationsRepo,
  type EventPublisher,
  type SessionGitOpsRepo,
  type SessionsRepo,
  type OrganizationSettingsRepo,
} from "@mend/db";
import type {
  ProjectId,
  WorktreeId,
  SessionId,
  SealantRunId,
  SealantWorkspaceId,
} from "@mend/domain";
import type {
  SessionRepository as SessionRepositoryRow,
  ForkRequest,
  ForkOperation,
  SessionHistoryRefusedError,
  Session,
  Worktree,
  SessionOrigin,
  SessionPurpose,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  withInteractiveSealant,
  asSealantUser,
  type SealantClient,
  type PersonLayoutPlatform,
} from "@mend/sealant";
import type {
  GitError,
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
import type { ProtocolHost } from "../../protocol-host.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import type { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { AddableProject } from "../../session-repositories.ts";
import type {
  WorktreeNameTakenError,
  HandoffReplayedError,
  WorktreeStartUnsupportedError,
  WorktreeStart,
  SessionRepository,
} from "../../session-repository.ts";
import type { SessionSocketHost } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import type {
  WorktreeBaseConflictError,
  HarnessLayoutNotAppliedError,
  RepositoryAddError,
} from "../errors.ts";
import { WorktreeCreation } from "../executors/worktree-creation.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import {
  refuseUnsupportedProject,
  SessionRepositoryLinks,
} from "../provisioning/session-repositories.ts";
import type { ProvisionInput } from "../service.ts";
import { SessionProvisioning } from "../session-provisioning.ts";
import { SessionForks } from "../session-provisioning/session-forks.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import { interactive } from "./owner-calls.ts";

/** A person's new sessions and worktrees, forks and runs attached, and the repositories a session holds, each run as the session's owner. */
export interface SessionCreateActionsShape {
  readonly forkSession: (input: {
    readonly actor: string;
    readonly commandId: string;
    readonly request: ForkRequest;
  }) => Effect.Effect<ForkOperation, SessionHistoryRefusedError>;
  readonly provision: (
    input: ProvisionInput,
  ) => Effect.Effect<
    Session,
    | ProjectNotFoundError
    | GitError
    | WorktreeBaseConflictError
    | WorktreeNameTakenError
    | HandoffReplayedError
    | WorktreeStartUnsupportedError
    | HarnessLayoutNotAppliedError
  >;
  /**
   * The container half of provisioning: return the named worktree (join) or
   * create it — git worktree, row, ordinal-0 checkpoint, change row. A
   * worktree with zero sessions is a legal durable place.
   */
  readonly ensureWorktree: (
    projectId: ProjectId,
    input: { readonly name: string | null; readonly start: WorktreeStart },
    /** Whose git credential freshens the base (their Mend key, or their bridge). */
    ownerUserId: string | null,
  ) => Effect.Effect<
    Worktree,
    | ProjectNotFoundError
    | GitError
    | WorktreeBaseConflictError
    | WorktreeNameTakenError
    | HandoffReplayedError
    | WorktreeStartUnsupportedError
  >;
  /** A new conversation inside an existing worktree. */
  readonly provisionSessionIn: (
    worktreeId: WorktreeId,
    input: {
      readonly harness: string;
      readonly label: string | null;
      readonly ownerUserId: string | null;
      readonly origin?: SessionOrigin;
      readonly autoLand?: boolean | null;
      readonly purpose?: SessionPurpose | null;
    },
  ) => Effect.Effect<Session, WorktreeNotFoundError | ProjectNotFoundError | GitError>;
  readonly attachRun: (
    sessionId: SessionId,
    sealantRunId: SealantRunId,
    workspaceId: SealantWorkspaceId,
  ) => Effect.Effect<void, SessionNotFoundError>;
  /** The repositories the session holds beside its own worktree (docs/adr/0011). */
  readonly listRepositories: (
    sessionId: SessionId,
  ) => Effect.Effect<ReadonlyArray<SessionRepositoryRow>, SessionNotFoundError>;
  /**
   * The projects the session may add as repositories: its organization's projects its owner can
   * see, less its own project and the ones it already holds.
   */
  readonly addableProjects: (
    sessionId: SessionId,
  ) => Effect.Effect<ReadonlyArray<AddableProject>, SessionNotFoundError | ProjectNotFoundError>;
  /**
   * Add a project of the store as a repository of the session (docs/adr/0011): a worktree of
   * that project, named after the session's own worktree unless `worktree` says, at
   * `/workspace/repos/<name>`. The row answers at once in state `adding`; the files are brought
   * into the live workspace in the engine's lifetime, and the row reads `ready` or `failed`
   * with the reason once that is done. Refusals name their reason in the person's words.
   */
  readonly addRepository: (
    sessionId: SessionId,
    input: {
      readonly project: string;
      /** The directory name under `/workspace/repos/`; the project's name when null. */
      readonly name: string | null;
      /** The worktree to make in the project; the session's own worktree name when null. */
      readonly worktree: string | null;
    },
  ) => Effect.Effect<
    SessionRepositoryRow,
    | SessionNotFoundError
    | ProjectNotFoundError
    | RepositoryAddError
    | GitError
    | WorktreeBaseConflictError
  >;
}

/** A person's new sessions and worktrees, forks and runs attached, and the repositories a session holds, each run as the session's owner. */
export class SessionCreateActions extends Context.Service<
  SessionCreateActions,
  SessionCreateActionsShape
>()("@mend/sessions/engine/actions/SessionCreateActions") {
  static readonly make: Effect.Effect<
    SessionCreateActionsShape,
    never,
    | ProjectsRepo
    | WorktreesRepo
    | SessionPrincipals
    | WorktreeCreation
    | SessionRepositoryLinks
    | SessionForks
    | SessionProvisioning
  > = Effect.gen(function* () {
    const projects = yield* ProjectsRepo;
    const worktreesRepo = yield* WorktreesRepo;
    const { owned } = yield* SessionPrincipals;
    const { completeWorktreeCreation } = yield* WorktreeCreation;
    const { listRepositories, addableProjects, addRepository } = yield* SessionRepositoryLinks;
    const { forkSession } = yield* SessionForks;
    const { provision, ensureWorktreeIn, provisionInWorktree, attachRun } =
      yield* SessionProvisioning;

    return SessionCreateActions.of({
      forkSession: interactive(forkSession),
      provision: interactive(provision),
      ensureWorktree: (projectId, input, ownerUserId) =>
        projects
          .byId(projectId)
          .pipe(Effect.flatMap((project) => ensureWorktreeIn(project, input, ownerUserId)))
          .pipe(withInteractiveSealant),
      provisionSessionIn: (worktreeId, input) =>
        Effect.gen(function* () {
          const worktree = yield* worktreesRepo.byId(worktreeId);
          const project = yield* projects.byId(worktree.projectId);
          yield* refuseUnsupportedProject(project);
          yield* completeWorktreeCreation(project, worktree);
          return yield* provisionInWorktree(project, worktree, input);
        })
          .pipe(asSealantUser(input.ownerUserId))
          .pipe(withInteractiveSealant),
      attachRun: (sessionId, sealantRunId, workspaceId) =>
        owned(sessionId)(attachRun(sessionId, sealantRunId, workspaceId)),
      listRepositories: (sessionId) => owned(sessionId)(listRepositories(sessionId)),
      addableProjects: (sessionId) => owned(sessionId)(addableProjects(sessionId)),
      addRepository: (sessionId, input) =>
        owned(sessionId)(addRepository(sessionId, input)).pipe(withInteractiveSealant),
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    SessionCreateActions,
    never,
    | ProjectsRepo
    | WorktreesRepo
    | SessionPrincipals
    | WorktreeCreation
    | SessionRepositoryLinks
    | SessionForks
    | SessionProvisioning
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    SessionCreateActions,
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
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionForks.layer,
          SessionProvisioning.layer,
          WorktreeCreation.layer,
          SessionPrincipals.layer,
          SessionRepositoryLinks.layer,
        ),
      ),
    ),
  );
}
