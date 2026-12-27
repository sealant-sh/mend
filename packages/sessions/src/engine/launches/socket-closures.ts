import {
  whileAdmitted,
  SessionProcessesRepo,
  ServicesRepo,
  SessionsRepo,
  ProjectRepositories,
  ProjectsRepo,
  RemovalFencesRepo,
  SessionGitOpsRepo,
  type OrganizationsRepo,
  type DopplerRepo,
  type OrganizationSettingsRepo,
  type SessionChannelTokensRepo,
  type UserGitAuthorRepo,
  type HotWorkspacesRepo,
  type HarnessLayoutsRepo,
  type UserAgentLoginsRepo,
  type SessionHistoryRepo,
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
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type PreviewControlsRepo,
  type LinuxIdentitiesRepo,
  type ExecutorRetirementsRepo,
  type SharedConversationsRepo,
  type AgentMemoryHomesRepo,
  type SessionRollbacksRepo,
  type CaptureRetentionRepo,
  type SessionLifecycleRepo,
  type SessionListsRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorsRepo,
  type SessionLaunchRecordsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionCaptureObservationsRepo,
  type SessionRecoveryReadsRepo,
  type SessionControlEventsRepo,
} from "@mend/db";
import { SessionId, SessionGitOpId } from "@mend/domain";
import { isAgentProcessKind, agentPushedBranches } from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import type { PersonLayoutPlatform, SealantPlatformServices } from "@mend/sealant";
import {
  NO_SIGNER_MESSAGE,
  sshTransportArgs,
  SecretCipher,
  MendKeys,
  AgentBridge,
  type DeploymentConfig,
  type DotfilesStore,
  type SourcePolicy,
} from "@mend/store";
import { Effect, Cause, Context, Layer } from "effect";

import { AccessPolicies, type AccessPolicyStore } from "../../access-policy.ts";
import type { CaptureRuntime, CaptureDrainPolicy } from "../../capture-runtime.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import type { ForwardAdapter } from "../../forward.ts";
import { decideGitTransport, transportRepository } from "../../git-policy.ts";
import { parseGitRemoteCommand } from "../../git-transport.ts";
import type { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import type { WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import { agentProcessRefOf } from "../../mend-mcp/caller.ts";
import { mcpPersonOf } from "../../mend-mcp/personal.ts";
import {
  keepHarvestedSignIns,
  signInFenceOf,
  type KeepSignInsAnswer,
} from "../../mend-mcp/sign-ins.ts";
import type { ProtocolHost } from "../../protocol-host.ts";
import type { ProtocolTurns } from "../../protocol-host/turns.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import type { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import type {
  AgentHookOutcome,
  SessionSocketApi,
  SessionSocketHost,
} from "../../session-socket.ts";
import { HelperRequestRefused } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { CaptureApis } from "../capture/capture-apis.ts";
import { LaunchRegistry } from "../capture/launch-registry.ts";
import { ServiceNotFoundError } from "../errors.ts";
import { neverShared } from "../executors.ts";
import { ExecutorPickups } from "../executors/pickups.ts";
import { ServiceLifecycles } from "../executors/service-lifecycles.ts";
import { ExecutorWiring } from "../executors/wiring.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { SessionPrincipals } from "../principals.ts";
import { PersonalMcpDelivery } from "../provisioning/personal-mcp.ts";
import { SessionRepositoryLinks } from "../provisioning/session-repositories.ts";
import { WORKSPACE_STOP } from "../service-starts.ts";
import { ServiceAttempts } from "../service-starts/service-attempts.ts";
import { ServicePlanRuns } from "../service-starts/service-plan-runs.ts";
import { ServiceStops } from "../service-starts/service-stops.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import { SessionWords } from "../session-words.ts";
import { ServiceRecipes } from "../workspace-services/service-recipes.ts";
import { ServiceRecords } from "../workspace-services/service-records.ts";
import { SessionAgentAccess } from "../workspace-services/session-agent-access.ts";
import { AgentHooks } from "./agent-hooks.ts";
import { SessionStops } from "./stop.ts";

/** Whether a push's ref commands created or moved a branch (not a tag, not a delete). */
export const pushedBranches = (refUpdates: ReadonlyArray<string> | null): boolean =>
  agentPushedBranches(refUpdates ?? []).length > 0;

/** A harvest of MCP sign-ins the channel keeps nothing of, and why (docs/adr/0024). */
export const signInsRefused = (why: string): KeepSignInsAnswer => ({ _tag: "Refused", why });

/** The closures a session's socket serves to one actor: secrets, pickups, captures, Services, commands and the agent's hooks. */
export interface SocketClosuresShape {
  readonly socketClosures: (sessionId: SessionId, actor: string | null) => SessionSocketApi;
}

/** The closures a session's socket serves to one actor: secrets, pickups, captures, Services, commands and the agent's hooks. */
export class SocketClosures extends Context.Service<SocketClosures, SocketClosuresShape>()(
  "@mend/sessions/engine/launches/SocketClosures",
) {
  static readonly make: Effect.Effect<
    SocketClosuresShape,
    never,
    | AgentHooks
    | SessionStops
    | WorkspaceGitHooks
    | ServicesRepo
    | RemovalFencesRepo
    | AccessPolicies
    | SecretCipher
    | SessionGitOpsRepo
    | MendKeys
    | AgentBridge
    | SessionPrincipals
    | SessionWords
    | CaptureApis
    | LaunchRegistry
    | ExecutorPickups
    | ServiceLifecycles
    | ExecutorWiring
    | PersonalMcpDelivery
    | SessionRepositoryLinks
    | SessionAgentAccess
    | ServiceRecipes
    | ServiceRecords
    | ServicePlanRuns
    | ServiceAttempts
    | ServiceStops
    | SessionsRepo
    | ProjectsRepo
    | ProjectRepositories
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    const { agentHook } = yield* AgentHooks;
    const { stopSession } = yield* SessionStops;
    const sessions = yield* SessionsRepo;
    const gitHooks = yield* WorkspaceGitHooks;
    const processes = yield* SessionProcessesRepo;
    const services = yield* ServicesRepo;
    const projects = yield* ProjectsRepo;
    const projectRepositories = yield* ProjectRepositories;
    const removalFences = yield* RemovalFencesRepo;
    const accessPolicies = yield* AccessPolicies;
    const secretCipher = yield* SecretCipher;
    const gitOps = yield* SessionGitOpsRepo;
    const mendKeys = yield* MendKeys;
    const agentBridge = yield* AgentBridge;
    const { capture } = yield* SessionPrincipals;
    const { launchLoginOfWorkspace } = yield* SessionWords;
    const { captureApiFor } = yield* CaptureApis;
    const { screenPasswords } = yield* LaunchRegistry;
    const { redeemPickup } = yield* ExecutorPickups;
    const { readServiceView } = yield* ServiceLifecycles;
    const { bindTransportToOrigin, bridgeContexts } = yield* ExecutorWiring;
    const { keepMcpSignIn } = yield* PersonalMcpDelivery;
    const { listRepositories, addableProjects, addRepository, sessionRepositoryOrigins } =
      yield* SessionRepositoryLinks;
    const { sessionDoppler, mayRunCommand } = yield* SessionAgentAccess;
    const { listServiceRecipes } = yield* ServiceRecipes;
    const { addService } = yield* ServiceRecords;
    const { runServiceRecipe } = yield* ServicePlanRuns;
    const { runService } = yield* ServiceAttempts;
    const { stopService, restartService } = yield* ServiceStops;

    const socketClosures = (sessionId: SessionId, actor: string | null): SessionSocketApi => ({
      doppler: (input) => sessionDoppler(sessionId, actor, input),
      // Pickups (`pickup-tickets.ts`): over the socket, the session's own; over the channel, for
      // the launch and the person the token names. A person's grant binds its own person, so
      // their token never redeems anyone else's ticket.
      pickup: (ticket) => redeemPickup({ sessionId, launchId: null, accountId: actor }, ticket),
      pickupAs: (grant) => (ticket) =>
        redeemPickup(
          {
            sessionId,
            launchId: grant.launchId,
            accountId: actor ?? grant.accountId,
            ...(grant.writeOnly === true ? { writeOnly: true } : {}),
          },
          ticket,
        ),
      ...(capture === null || actor !== null
        ? {}
        : {
            capture: captureApiFor(sessionId),
            captureAs: (launchId: string) => captureApiFor(sessionId, launchId),
          }),
      recipes: () =>
        listServiceRecipes(sessionId).pipe(
          Effect.mapError((error) => new HelperRequestRefused({ message: error.message })),
        ),
      listServices: () =>
        services
          .listForSession(sessionId)
          .pipe(Effect.flatMap((rows) => Effect.forEach(rows, (row) => readServiceView(row.id)))),
      runServiceRecipe: (name) =>
        mayRunCommand(sessionId, actor).pipe(
          Effect.andThen(
            runServiceRecipe(sessionId, name, { kind: "workspace", runsAs: actor }, null),
          ),
          Effect.mapError((error) => new HelperRequestRefused({ message: error.message })),
        ),
      runService: (argv, port, name, protocol, browserScheme) =>
        mayRunCommand(sessionId, actor).pipe(
          Effect.andThen(
            runService(
              sessionId,
              argv,
              port,
              name,
              protocol ?? "tcp",
              browserScheme ?? null,
              "explicit-run",
              { kind: "workspace", runsAs: actor },
              null,
            ),
          ),
          Effect.mapError((error) => new HelperRequestRefused({ message: error.message })),
        ),
      addService: (port, name, protocol, browserScheme) =>
        addService(sessionId, port, name, protocol, browserScheme ?? null).pipe(
          Effect.mapError((error) => new HelperRequestRefused({ message: error.message })),
        ),
      stopService: (serviceReference) =>
        Effect.gen(function* () {
          const service = yield* services.byReference(serviceReference);
          if (service === null || service.sessionId !== sessionId) {
            return yield* new ServiceNotFoundError({ processId: serviceReference });
          }
          return yield* stopService(service.id, WORKSPACE_STOP);
        }).pipe(Effect.mapError((error) => new HelperRequestRefused({ message: error.message }))),
      restartService: (serviceReference) =>
        Effect.gen(function* () {
          const service = yield* services.byReference(serviceReference);
          if (service === null || service.sessionId !== sessionId) {
            return yield* new ServiceNotFoundError({ processId: serviceReference });
          }
          return yield* restartService(service.id, { kind: "workspace", runsAs: actor });
        }).pipe(Effect.mapError((error) => new HelperRequestRefused({ message: error.message }))),
      // The agent's own `mend stop` is a Stop session too. The Services it stops are stopped by
      // the workspace itself (WORKSPACE_STOP), so no person holds their previews stopped.
      stopSession: () =>
        stopSession(sessionId, WORKSPACE_STOP).pipe(
          Effect.asVoid,
          Effect.mapError((error) => new HelperRequestRefused({ message: error.message })),
        ),
      // The landing worker answers (`WorkspaceGitHooks`): it depends on the engine, so it
      // cannot be one of the engine's dependencies.
      land: () => gitHooks.landRequested(sessionId, actor),
      agentHook: (report) =>
        whileAdmitted(removalFences, sessionId, agentHook(sessionId, report)).pipe(
          Effect.catchTag("HistoryAdmissionRefusedError", () =>
            Effect.succeed<AgentHookOutcome>("history-blocked"),
          ),
        ),
      // Only a person's grant: a screen runs as its person, never as the workspace itself.
      ...(actor === null
        ? {}
        : { screenSecret: () => Effect.sync(() => screenPasswords.fetch(sessionId, actor)) }),
      resourceSession: () => Effect.succeed(sessionId),
      mcpCaller: (named) =>
        Effect.all({
          accountId:
            actor !== null
              ? Effect.succeed(actor)
              : sessions.byId(sessionId).pipe(Effect.map((session) => session.ownerUserId)),
          agentProcess:
            named === null
              ? Effect.succeed(null)
              : processes
                  .listForSession(sessionId)
                  .pipe(Effect.map((rows) => agentProcessRefOf(rows, named))),
        }).pipe(
          Effect.map((caller) => ({ sessionId, ...caller })),
          Effect.catchTag("SessionNotFoundError", () =>
            Effect.die(new Error("this session is no longer in Mend")),
          ),
        ),
      // A sign-in is the person's whose servers the process carries, by the one rule delivery
      // uses (`mcpPersonOf`): in a person executor the token's person; in a home that is shared,
      // its holder's own session only. A process must name itself: its start decides whether
      // a Forget since then still holds.
      keepMcpSignIns: (named, harvest) =>
        Effect.gen(function* () {
          if (named === null)
            return signInsRefused("the request names no agent process of this session");
          const row = (yield* processes.listForSession(sessionId)).find(
            (process) => process.id === named && isAgentProcessKind(process.kind),
          );
          if (row === undefined)
            return signInsRefused("no agent process of this session has that id");
          const session = yield* sessions.byId(sessionId);
          const holder =
            actor !== null
              ? actor
              : session.sealantWorkspaceId === null
                ? session.ownerUserId
                : yield* launchLoginOfWorkspace(session, session.sealantWorkspaceId);
          return yield* keepHarvestedSignIns({
            ownHome: actor !== null,
            person: mcpPersonOf({
              runsAs: actor,
              holder,
              sessionOwner: session.ownerUserId,
              onceShared: !neverShared(session),
              terminal: row.kind === "agent-pty",
            }),
            processStartedAt: signInFenceOf(row.createdAt, harvest.readAt),
            entries: harvest.entries,
            seal: (document) => secretCipher.encrypt(document),
            keep: keepMcpSignIn,
          });
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("session engine: MCP sign-ins not kept").pipe(
              Effect.annotateLogs({ sessionId, cause: Cause.pretty(Cause.fail(error)) }),
              Effect.as(signInsRefused("Mend could not keep them now")),
            ),
          ),
        ),
      // Repositories in a session (docs/adr/0011): the helper's `mend repo` verbs. A refusal
      // reaches the helper as its message.
      listRepositories: () =>
        listRepositories(sessionId).pipe(
          Effect.mapError((error) => new HelperRequestRefused({ message: error.message })),
        ),
      addableProjects: () =>
        addableProjects(sessionId, actor).pipe(
          Effect.mapError((error) => new HelperRequestRefused({ message: error.message })),
        ),
      addRepository: (input) =>
        addRepository(sessionId, input, actor).pipe(
          Effect.mapError((error) => new HelperRequestRefused({ message: error.message })),
        ),
      // The credential seam (docs/GIT-ACCESS.md): session → project → auth
      // mode, resolved per request so a mode change applies to the next op
      // without touching the workspace. The op is recorded before the
      // connection opens — a transport that dies mid-pump still has a row.
      gitTransport: ({ host, port, command }) =>
        Effect.gen(function* () {
          const session = yield* sessions.byId(sessionId);
          const project = yield* projects.byId(session.projectId);
          const [first, ...others] = yield* projectRepositories.listOf(project.id);
          if (first === undefined)
            return yield* Effect.die(new Error(`project ${project.id} has no repository`));
          const parsed = parseGitRemoteCommand(command);
          if (parsed === null) {
            return yield* Effect.fail(
              new HelperRequestRefused({
                message:
                  "this socket carries git transport only (git-upload-pack, git-receive-pack, git-upload-archive)",
              }),
            );
          }
          if (host.startsWith("-")) {
            return yield* Effect.fail(
              new HelperRequestRefused({
                message: `refusing ssh target "${host}" — it reads as an option`,
              }),
            );
          }
          // The worktree's Access policy caps the signer; a push names the project's own
          // repository, a fetch its host (git-policy.ts).
          const policy = yield* accessPolicies.forSession(sessionId);
          // A push may also reach the origin of a repository the session holds (ADR 0011).
          const repositoryOrigins =
            parsed.kind === "push"
              ? yield* sessionRepositoryOrigins(sessionId)
              : ([] as ReadonlyArray<string>);
          const decision = decideGitTransport({
            ceiling: policy.gitTransport,
            kind: parsed.kind,
            repository: parsed.repository,
            target: { host, port },
            origins: [first, ...others].map(({ originUrl }) => originUrl),
            repositoryOrigins,
            bindToOrigin: bindTransportToOrigin,
          });
          if (!decision.ok) {
            yield* Effect.logInfo("session git transport refused").pipe(
              Effect.annotateLogs({ sessionId, host, kind: parsed.kind, why: decision.message }),
            );
            return yield* Effect.fail(new HelperRequestRefused({ message: decision.message }));
          }
          // Repositories of one project may sign differently, on one host or on several.
          const mode = transportRepository(
            [first, ...others],
            { host, port },
            parsed.repository,
          ).gitAuthMode;
          // The session's owner signs: their Mend key, never another user's. In a person
          // executor the process's person signs (docs/adr/0016, decision 4): the token they
          // presented is theirs, with their key or their own bridge.
          const owner = actor ?? session.ownerUserId;
          const keyPath =
            mode === "mend-key"
              ? (yield* mendKeys.ensure(owner).pipe(
                  Effect.mapError(
                    (error) =>
                      new HelperRequestRefused({
                        message: `could not create the Mend key: ${error.stderr}`,
                      }),
                  ),
                )).privateKeyPath
              : null;
          // Bridge mode signs on another machine: require the signer NOW —
          // an honest fast refusal in the workspace terminal beats an ssh
          // that hangs against an agent socket nobody serves.
          // The owner's own signer, never another account's (docs/adr/0003).
          let env: Record<string, string> | undefined;
          if (mode === "bridge") {
            if (owner === null) {
              return yield* Effect.fail(
                new HelperRequestRefused({
                  message: "this session has no owner, so no signer can be chosen",
                }),
              );
            }
            const bridgeStatus = yield* agentBridge.status(owner);
            if (!bridgeStatus.connected) {
              return yield* Effect.fail(new HelperRequestRefused({ message: NO_SIGNER_MESSAGE }));
            }
            env = { SSH_AUTH_SOCK: agentBridge.socketPath(owner) };
          }
          const op = yield* gitOps.record({
            sessionId,
            projectId: project.id,
            host,
            port,
            kind: parsed.kind,
            command,
            authMode: mode,
          });
          // Attribution for the share CLI: ended in gitTransportDone.
          if (mode === "bridge" && owner !== null) {
            const end = yield* agentBridge.begin(
              owner,
              `project ${project.name} → ${host} (${parsed.kind})`,
            );
            bridgeContexts.set(op.id, end);
          }
          yield* Effect.logInfo("session git transport").pipe(
            Effect.annotateLogs({
              sessionId,
              project: project.name,
              host,
              kind: parsed.kind,
              command,
              authMode: mode,
              opId: op.id,
            }),
          );
          return {
            opId: op.id,
            kind: parsed.kind,
            argv: ["ssh", ...sshTransportArgs(mode, keyPath, port), "--", host, command],
            ...(env === undefined ? {} : { env }),
          };
        }).pipe(Effect.mapError((error) => new HelperRequestRefused({ message: error.message }))),
      gitTransportDone: (opId, exitCode, refUpdates) =>
        Effect.gen(function* () {
          yield* Effect.sync(() => {
            bridgeContexts.get(opId)?.();
            bridgeContexts.delete(opId);
          });
          yield* gitOps.finish(SessionGitOpId.make(opId), exitCode, refUpdates);
          yield* Effect.logInfo("session git transport closed").pipe(
            Effect.annotateLogs({
              sessionId,
              opId,
              exitCode,
              refUpdates: refUpdates === null ? undefined : refUpdates.join(", "),
            }),
          );
          // A push that moved branches on origin: a pull request from one may follow.
          if (exitCode === 0 && pushedBranches(refUpdates)) {
            const session = yield* sessions.byId(sessionId);
            yield* gitHooks.branchesPushed({ sessionId, worktreeId: session.worktreeId });
          }
        }).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: a pushed branch was not reported to the landing worker",
          }),
        ),
    });

    return SocketClosures.of({ socketClosures });
  });
  static readonly layerNoDeps: Layer.Layer<
    SocketClosures,
    never,
    | AgentHooks
    | SessionStops
    | WorkspaceGitHooks
    | ServicesRepo
    | RemovalFencesRepo
    | AccessPolicies
    | SecretCipher
    | SessionGitOpsRepo
    | MendKeys
    | AgentBridge
    | SessionPrincipals
    | SessionWords
    | CaptureApis
    | LaunchRegistry
    | ExecutorPickups
    | ServiceLifecycles
    | ExecutorWiring
    | PersonalMcpDelivery
    | SessionRepositoryLinks
    | SessionAgentAccess
    | ServiceRecipes
    | ServiceRecords
    | ServicePlanRuns
    | ServiceAttempts
    | ServiceStops
    | SessionsRepo
    | ProjectsRepo
    | ProjectRepositories
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    SocketClosures,
    never,
    | SessionControlEventsRepo
    | WorkspaceGitHooks
    | ServicesRepo
    | RemovalFencesRepo
    | AccessPolicies
    | SecretCipher
    | SessionGitOpsRepo
    | MendKeys
    | AgentBridge
    | DopplerRepo
    | SealantPlatformServices
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | CaptureDrainPolicy
    | ResourceRuntime
    | SessionChannelTokensRepo
    | UserGitAuthorRepo
    | HotWorkspacesRepo
    | SessionRepository
    | UserAgentLoginsRepo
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
    | OrganizationsRepo
    | OrganizationMembersRepo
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
    | SessionLifecycleRepo
    | SessionsRepo
    | SessionListsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | SessionExecutorEvidenceRepo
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
    | ProjectRepositories
    | SessionProcessesRepo
    | SessionProcessObservationsRepo
    | SessionRecoveryReadsRepo
    | ComputePlacement
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionAgentAccess.layer,
          ExecutorPickups.layer,
          SessionPrincipals.layer,
          CaptureApis.layer,
          ServiceRecipes.layer,
          ServiceLifecycles.layer,
          ServicePlanRuns.layer,
          ServiceAttempts.layer,
          ServiceRecords.layer,
          ServiceStops.layer,
          SessionStops.layer,
          AgentHooks.layer,
          LaunchRegistry.layer,
          SessionWords.layer,
          PersonalMcpDelivery.layer,
          SessionRepositoryLinks.layer,
          ExecutorWiring.layer,
        ),
      ),
    ),
  );
}
