import {
  SessionsRepo,
  ProjectRepositories,
  ProjectsRepo,
  OrganizationMembersRepo,
  type SessionChannelTokensRepo,
  type UserAgentLoginsRepo,
  type SessionHistoryRepo,
  type UserGitAuthorRepo,
  type HarnessLayoutsRepo,
  type SessionProcessesRepo,
  type ServicesRepo,
  type RemovalFencesRepo,
  type SessionGitOpsRepo,
  type DopplerRepo,
  type HotWorkspacesRepo,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationSteersRepo,
  type ConversationTurnsRepo,
  type ConversationItemsRepo,
  type ConversationRequestsRepo,
  type ConversationTerminalTurnsRepo,
  type ConversationProtocolStateRepo,
  type BoatKeysRepo,
  type UserDotfilesRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type AgentMemoryRepo,
  type SecretFilesRepo,
  type McpServersRepo,
  type ScreensRepo,
  type WorktreesRepo,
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
  type SetupRunsRepo,
  type ServiceForwardsRepo,
  type SessionRunsRepo,
  type SessionPagesRepo,
  type ServiceObservationsRepo,
  type PreviewsRepo,
  type WorktreeChangesRepo,
  type CheckpointsRepo,
  type EventPublisher,
  type OrganizationSettingsRepo,
  type SessionProcessObservationsRepo,
  type OrganizationsRepo,
  type PreviewControlsRepo,
  type ExecutorRetirementsRepo,
  type SharedConversationsRepo,
  type LinuxIdentitiesRepo,
  type AgentMemoryHomesRepo,
  type SessionRollbacksRepo,
  type CaptureRetentionRepo,
  type SessionLifecycleRepo,
  type SessionListsRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionExecutorsRepo,
  type SessionLaunchRecordsRepo,
  type SessionCaptureObservationsRepo,
  type SessionRecoveryReadsRepo,
  type SessionControlEventsRepo,
} from "@mend/db";
import { SessionId } from "@mend/domain";
import { canSteerSession, sessionRootOf } from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import type { PersonLayoutPlatform, SealantPlatformServices } from "@mend/sealant";
import type {
  SecretCipher,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SourcePolicy,
  DeploymentConfig,
} from "@mend/store";
import { catchUnlessInterrupted } from "@mend/telemetry";
import { Effect, Cause, Context, Layer } from "effect";

import type { AccessPolicies, AccessPolicyStore } from "../../access-policy.ts";
import type { CaptureDrainPolicy, CaptureRuntime } from "../../capture-runtime.ts";
import {
  containerTokenRefused,
  CHANNEL_TOKEN_NOT_ACCEPTED,
  CHANNEL_NOT_LIVE_HERE,
  CHANNEL_MAY_NOT_ACT,
  pickupOnly,
} from "../../channel-identity.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import type { ForwardAdapter } from "../../forward.ts";
import type { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import type { WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import type { ProtocolHost } from "../../protocol-host.ts";
import type { ProtocolTurns } from "../../protocol-host/turns.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import type { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import type { SessionSocketApi, SessionSocketHost } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { SessionPrincipals } from "../principals.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import { LaunchHooksLink } from "./hooks-link.ts";
import { SocketClosures } from "./socket-closures.ts";

/** What a session's in-workspace socket serves, as the workspace asks or as a person's token does, every closure scoped to that one session. */
export interface SocketApisShape {
  readonly socketApiFor: (sessionId: SessionId) => SessionSocketApi;
}

/** What a session's in-workspace socket serves, as the workspace asks or as a person's token does, every closure scoped to that one session. */
export class SocketApis extends Context.Service<SocketApis, SocketApisShape>()(
  "@mend/sessions/engine/launches/SocketApis",
) {
  static readonly make: Effect.Effect<
    SocketApisShape,
    never,
    | SessionPrincipals
    | ExecutorIdentity
    | ExecutorLayouts
    | LaunchHooksLink
    | SocketClosures
    | OrganizationMembersRepo
    | SessionsRepo
    | ProjectsRepo
  > = Effect.gen(function* () {
    const sessions = yield* SessionsRepo;
    const projects = yield* ProjectsRepo;
    const organizations = yield* OrganizationMembersRepo;
    const { capture, ownedSocketApi } = yield* SessionPrincipals;
    const { executorLaunchIdOf } = yield* ExecutorIdentity;
    const { layoutSteps } = yield* ExecutorLayouts;

    // The launches reach this through the link (`LaunchHooksLink`), bound once it exists.
    const hooksLink = yield* LaunchHooksLink;
    const { socketClosures } = yield* SocketClosures;

    /**
     * What the network channel serves a token of a launch (docs/adr/0016, decision 4), keyed on
     * that launch's recorded layout, so an executor started before this release keeps working:
     * - the launch's own token: in a shared executor, everything, as before; in a person
     *   executor, the capture routes only (sealantd's), and git and every helper route refused;
     * - a person's token: this session's routes as that person, if the session is live in that
     *   launch's executor and they may act on it; never the capture routes.
     */
    const channelGrant = Effect.fnUntraced(function* (
      sessionId: SessionId,
      base: SessionSocketApi,
      grant: {
        readonly launchId: string;
        readonly accountId: string | null;
        readonly writeOnly?: boolean;
      },
    ) {
      const layout = yield* layoutSteps.layoutOfLaunch(grant.launchId);
      const launchCapture = base.captureAs?.(grant.launchId);
      if (grant.accountId === null) {
        // The launch's own token names nobody: a pickup through it is held to the launch.
        const launchPickup = base.pickupAs?.({ launchId: grant.launchId, accountId: null });
        return {
          ok: true as const,
          api:
            layout === "person"
              ? containerTokenRefused(launchCapture, launchPickup)
              : { ...base, capture: launchCapture, pickup: launchPickup, channelFor: undefined },
        };
      }
      if (layout !== "person") {
        return { ok: false as const, status: 401, message: CHANNEL_TOKEN_NOT_ACCEPTED };
      }
      const session = yield* sessions
        .byId(sessionId)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      const live =
        session !== null &&
        session.sealantWorkspaceId !== null &&
        (yield* executorLaunchIdOf(session, session.sealantWorkspaceId)) === grant.launchId;
      if (session === null) {
        return { ok: false as const, status: 409, message: CHANNEL_NOT_LIVE_HERE };
      }
      if (!canSteerSession(session, grant.accountId)) {
        return { ok: false as const, status: 403, message: CHANNEL_MAY_NOT_ACT };
      }
      // Still a member who can see the project (review of mend#553, P3-4): a person removed
      // from the organization, or kept out of a private project, loses their token's reach at
      // once, not when the launch ends.
      const project = yield* projects
        .byId(session.projectId)
        .pipe(Effect.catchTag("ProjectNotFoundError", () => Effect.succeed(null)));
      const role =
        project === null
          ? null
          : yield* organizations.roleOf(project.organizationId, grant.accountId);
      if (
        project === null ||
        role === null ||
        (project.visibility === "private" && project.createdByUserId !== grant.accountId)
      ) {
        return { ok: false as const, status: 403, message: CHANNEL_MAY_NOT_ACT };
      }
      const closures = socketClosures(sessionId, grant.accountId);
      // A person's token redeems only that person's tickets, of this launch.
      const pickup = closures.pickupAs?.({
        launchId: grant.launchId,
        accountId: grant.accountId,
        ...(grant.writeOnly === true ? { writeOnly: true } : {}),
      });
      // Their session's process has not started in this launch's executor yet (a join, whose row
      // names the executor once its process opens), and the executor holds the session's
      // worktree: only their own deliveries are answered, which arrive before that process
      // starts (docs/adr/0016, Delivery 15). A session anywhere else reaches nothing.
      if (!live) {
        const lease =
          capture === null ? null : yield* capture.chains.leaseOf(sessionRootOf(session));
        return pickup === undefined || lease?.launchId !== grant.launchId
          ? { ok: false as const, status: 409, message: CHANNEL_NOT_LIVE_HERE }
          : { ok: true as const, api: pickupOnly(pickup) };
      }
      // A one-off write's token: its own files' pickups, and nothing else of the session.
      if (grant.writeOnly === true) {
        return pickup === undefined
          ? { ok: false as const, status: 403, message: CHANNEL_MAY_NOT_ACT }
          : { ok: true as const, api: pickupOnly(pickup) };
      }
      return {
        ok: true as const,
        api: {
          ...ownedSocketApi(sessionId, closures),
          pickup,
          channelFor: undefined,
        },
      };
    });

    const socketApiFor = (sessionId: SessionId): SessionSocketApi => {
      const base = ownedSocketApi(sessionId, socketClosures(sessionId, null));
      return {
        ...base,
        channelFor: (grant) =>
          channelGrant(sessionId, base, grant).pipe(
            catchUnlessInterrupted((cause) =>
              Effect.logWarning("session channel: a token could not be checked").pipe(
                Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) }),
                Effect.as({
                  ok: false as const,
                  status: 503,
                  message: "session channel: this request could not be answered now",
                }),
              ),
            ),
          ),
      };
    };

    yield* hooksLink.bindSocketApi(socketApiFor);

    return SocketApis.of({ socketApiFor });
  });
  static readonly layerNoDeps: Layer.Layer<
    SocketApis,
    never,
    | SessionPrincipals
    | ExecutorIdentity
    | ExecutorLayouts
    | LaunchHooksLink
    | SocketClosures
    | OrganizationMembersRepo
    | SessionsRepo
    | ProjectsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    SocketApis,
    never,
    | SessionControlEventsRepo
    | SealantPlatformServices
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | UserGitAuthorRepo
    | PersonLayoutPlatform
    | HarnessLayoutConfig
    | WorkspaceGitHooks
    | ServicesRepo
    | RemovalFencesRepo
    | AccessPolicies
    | SecretCipher
    | SessionGitOpsRepo
    | MendKeys
    | AgentBridge
    | DopplerRepo
    | CaptureDrainPolicy
    | ResourceRuntime
    | HotWorkspacesRepo
    | SessionRepository
    | ResourceStatusReads
    | BoatKeysRepo
    | UserDotfilesRepo
    | DotfilesStore
    | DotfilesCloner
    | SkillsRepo
    | PiProfilesRepo
    | SecretFilesRepo
    | McpServersRepo
    | ScreensRepo
    | WorktreesRepo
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
    | ProjectServiceRecipesRepo
    | SetupRunsRepo
    | ServiceForwardsRepo
    | SessionRunsRepo
    | SessionPagesRepo
    | ServiceObservationsRepo
    | ServiceHost
    | WorktreeChangesRepo
    | WorktreeReads
    | CheckpointsRepo
    | PreviewUrls
    | ForwardAdapter
    | EventPublisher
    | ProtocolHost
    | ProtocolTurns
    | WorkspaceCaller
    | SessionSocketHost
    | WorkspaceHostUserNamespaces
    | (
        | SessionsRepo
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | NetworkConfig
      )
    | OrganizationsRepo
    | OrganizationMembersRepo
    | PreviewsRepo
    | PreviewControlsRepo
    | HarnessLayoutsRepo
    | ExecutorRetirementsRepo
    | SharedConversationsRepo
    | LinuxIdentitiesRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | SessionRollbacksRepo
    | CaptureRetentionRepo
    | SessionLifecycleRepo
    | SessionListsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | SessionCaptureObservationsRepo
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
    | ComputePlacement
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          ExecutorLayouts.layer,
          ExecutorIdentity.layer,
          SocketClosures.layer,
          SessionPrincipals.layer,
          LaunchHooksLink.layer,
        ),
      ),
    ),
  );
}
