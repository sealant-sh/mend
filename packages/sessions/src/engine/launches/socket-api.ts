import {
  whileAdmitted,
  SessionProcessesRepo,
  ServicesRepo,
  SessionsRepo,
  ProjectsRepo,
  RemovalFencesRepo,
  OrganizationsRepo,
  SessionGitOpsRepo,
  type DopplerRepo,
  type OrganizationSettingsRepo,
  type SessionChannelTokensRepo,
  type UserGitAuthorRepo,
  type HotWorkspacesRepo,
  type HarnessLayoutsRepo,
  type UserAgentLoginsRepo,
  type SessionHistoryRepo,
  type AgentConversationRepo,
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
} from "@mend/db";
import { SessionId, SessionGitOpId } from "@mend/domain";
import { canSteerSession, isAgentProcessKind, agentPushedBranches } from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import type { SealantClient, PersonLayoutPlatform } from "@mend/sealant";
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
import {
  containerTokenRefused,
  CHANNEL_TOKEN_NOT_ACCEPTED,
  CHANNEL_NOT_LIVE_HERE,
  CHANNEL_MAY_NOT_ACT,
  pickupOnly,
} from "../../channel-identity.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import type { ForwardAdapter } from "../../forward.ts";
import { decideGitTransport } from "../../git-policy.ts";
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
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import type { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import type { SessionSocketApi, SessionSocketHost } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { CaptureApis } from "../capture/capture-apis.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { LaunchRegistry } from "../capture/launch-registry.ts";
import { ServiceNotFoundError } from "../errors.ts";
import { neverShared } from "../executors.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { ExecutorPickups } from "../executors/pickups.ts";
import { ServiceLifecycles } from "../executors/service-lifecycles.ts";
import { ExecutorWiring } from "../executors/wiring.ts";
import { memoizedLayer } from "../memoized-layer.ts";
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
import { LaunchHooksLink } from "./hooks-link.ts";
import { ModeSwitches } from "./mode-switch.ts";
import { SessionStops } from "./stop.ts";

/** Whether a push's ref commands created or moved a branch (not a tag, not a delete). */
const pushedBranches = (refUpdates: ReadonlyArray<string> | null): boolean =>
  agentPushedBranches(refUpdates ?? []).length > 0;

/** A harvest of MCP sign-ins the channel keeps nothing of, and why (docs/adr/0024). */
const signInsRefused = (why: string): KeepSignInsAnswer => ({ _tag: "Refused", why });

/** What a session's in-workspace socket serves, every closure scoped to that one session. */
export interface SocketApisShape {
  readonly socketApiFor: (sessionId: SessionId) => SessionSocketApi;
}

/** What a session's in-workspace socket serves, every closure scoped to that one session. */
export class SocketApis extends Context.Service<SocketApis, SocketApisShape>()(
  "@mend/sessions/engine/launches/SocketApis",
) {
  static readonly make: Effect.Effect<
    SocketApisShape,
    never,
    | LaunchHooksLink
    | ModeSwitches
    | SessionStops
    | SessionsRepo
    | WorkspaceGitHooks
    | SessionProcessesRepo
    | ServicesRepo
    | ProjectsRepo
    | RemovalFencesRepo
    | OrganizationsRepo
    | AccessPolicies
    | SecretCipher
    | SessionGitOpsRepo
    | MendKeys
    | AgentBridge
    | SessionPrincipals
    | SessionWords
    | ExecutorIdentity
    | CaptureApis
    | LaunchRegistry
    | ExecutorLayouts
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
  > = Effect.gen(function* () {
    const { agentHook } = yield* ModeSwitches;
    const { stopSession } = yield* SessionStops;
    const sessions = yield* SessionsRepo;
    const gitHooks = yield* WorkspaceGitHooks;
    const processes = yield* SessionProcessesRepo;
    const services = yield* ServicesRepo;
    const projects = yield* ProjectsRepo;
    const removalFences = yield* RemovalFencesRepo;
    const organizations = yield* OrganizationsRepo;
    const accessPolicies = yield* AccessPolicies;
    const secretCipher = yield* SecretCipher;
    const gitOps = yield* SessionGitOpsRepo;
    const mendKeys = yield* MendKeys;
    const agentBridge = yield* AgentBridge;
    const { capture, ownedSocketApi } = yield* SessionPrincipals;
    const { launchLoginOfWorkspace } = yield* SessionWords;
    const { executorLaunchIdOf } = yield* ExecutorIdentity;
    const { captureApiFor } = yield* CaptureApis;
    const { screenPasswords } = yield* LaunchRegistry;
    const { layoutSteps } = yield* ExecutorLayouts;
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
          Effect.mapError((error) => new Error(error.message)),
          Effect.orDie,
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
          Effect.mapError((error) => new Error(error.message)),
          Effect.orDie,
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
          Effect.mapError((error) => new Error(error.message)),
          Effect.orDie,
        ),
      addService: (port, name, protocol, browserScheme) =>
        addService(sessionId, port, name, protocol, browserScheme ?? null).pipe(
          Effect.mapError((error) => new Error(error.message)),
          Effect.orDie,
        ),
      stopService: (serviceReference) =>
        Effect.gen(function* () {
          const service = yield* services.byReference(serviceReference);
          if (service === null || service.sessionId !== sessionId) {
            return yield* new ServiceNotFoundError({ processId: serviceReference });
          }
          return yield* stopService(service.id, WORKSPACE_STOP);
        }).pipe(
          Effect.mapError((error) => new Error(error.message)),
          Effect.orDie,
        ),
      restartService: (serviceReference) =>
        Effect.gen(function* () {
          const service = yield* services.byReference(serviceReference);
          if (service === null || service.sessionId !== sessionId) {
            return yield* new ServiceNotFoundError({ processId: serviceReference });
          }
          return yield* restartService(service.id, { kind: "workspace", runsAs: actor });
        }).pipe(
          Effect.mapError((error) => new Error(error.message)),
          Effect.orDie,
        ),
      // The agent's own `mend stop` is a Stop session too. The Services it stops are stopped by
      // the workspace itself (WORKSPACE_STOP), so no person holds their previews stopped.
      stopSession: () =>
        stopSession(sessionId, WORKSPACE_STOP).pipe(
          Effect.asVoid,
          Effect.mapError((error) => new Error(error.message)),
          Effect.orDie,
        ),
      // The landing worker answers (`WorkspaceGitHooks`): it depends on the engine, so it
      // cannot be one of the engine's dependencies.
      land: () => gitHooks.landRequested(sessionId, actor),
      agentHook: (report) => whileAdmitted(removalFences, sessionId, agentHook(sessionId, report)),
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
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("session engine: MCP sign-ins not kept").pipe(
                  Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) }),
                  Effect.as(signInsRefused("Mend could not keep them now")),
                ),
          ),
        ),
      // Repositories in a session (docs/adr/0011): the helper's `mend repo` verbs. A refusal
      // reaches the helper as its message.
      listRepositories: () =>
        listRepositories(sessionId).pipe(
          Effect.mapError((error) => new Error(error.message)),
          Effect.orDie,
        ),
      addableProjects: () =>
        addableProjects(sessionId).pipe(
          Effect.mapError((error) => new Error(error.message)),
          Effect.orDie,
        ),
      addRepository: (input) =>
        addRepository(sessionId, input).pipe(
          Effect.mapError((error) => new Error(error.message)),
          Effect.orDie,
        ),
      // The credential seam (docs/GIT-ACCESS.md): session → project → auth
      // mode, resolved per request so a mode change applies to the next op
      // without touching the workspace. The op is recorded before the
      // connection opens — a transport that dies mid-pump still has a row.
      gitTransport: ({ host, port, command }) =>
        Effect.gen(function* () {
          const session = yield* sessions.byId(sessionId);
          const project = yield* projects.byId(session.projectId);
          const parsed = parseGitRemoteCommand(command);
          if (parsed === null) {
            return yield* Effect.fail(
              new Error(
                "this socket carries git transport only (git-upload-pack, git-receive-pack, git-upload-archive)",
              ),
            );
          }
          if (host.startsWith("-")) {
            return yield* Effect.fail(
              new Error(`refusing ssh target "${host}" — it reads as an option`),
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
            originUrl: project.originUrl,
            repositoryOrigins,
            bindToOrigin: bindTransportToOrigin,
          });
          if (!decision.ok) {
            yield* Effect.logInfo("session git transport refused").pipe(
              Effect.annotateLogs({ sessionId, host, kind: parsed.kind, why: decision.message }),
            );
            return yield* Effect.fail(new Error(decision.message));
          }
          const mode = project.gitAuthMode;
          // The session's owner signs: their Mend key, never another user's. In a person
          // executor the process's person signs (docs/adr/0016, decision 4): the token they
          // presented is theirs, with their key or their own bridge.
          const owner = actor ?? session.ownerUserId;
          const keyPath =
            mode === "mend-key"
              ? (yield* mendKeys
                  .ensure(owner)
                  .pipe(
                    Effect.mapError(
                      (error) => new Error(`could not create the Mend key: ${error.stderr}`),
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
                new Error("this session has no owner, so no signer can be chosen"),
              );
            }
            const bridgeStatus = yield* agentBridge.status(owner);
            if (!bridgeStatus.connected) {
              return yield* Effect.fail(new Error(NO_SIGNER_MESSAGE));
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
        }).pipe(
          Effect.mapError((error) => new Error(error.message)),
          Effect.orDie,
        ),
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
        const lease = capture === null ? null : yield* capture.repo.leaseOf(session.worktreeId);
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
            Effect.catchCause((cause) =>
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

    // The launches reach this through the link (`LaunchHooksLink`), bound once it exists.
    const hooksLink = yield* LaunchHooksLink;
    yield* hooksLink.bindSocketApi(socketApiFor);
    return SocketApis.of({ socketApiFor });
  });
  static readonly layerNoDeps: Layer.Layer<
    SocketApis,
    never,
    | LaunchHooksLink
    | ModeSwitches
    | SessionStops
    | SessionsRepo
    | WorkspaceGitHooks
    | SessionProcessesRepo
    | ServicesRepo
    | ProjectsRepo
    | RemovalFencesRepo
    | OrganizationsRepo
    | AccessPolicies
    | SecretCipher
    | SessionGitOpsRepo
    | MendKeys
    | AgentBridge
    | SessionPrincipals
    | SessionWords
    | ExecutorIdentity
    | CaptureApis
    | LaunchRegistry
    | ExecutorLayouts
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
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    SocketApis,
    never,
    | SessionsRepo
    | WorkspaceGitHooks
    | SessionProcessesRepo
    | ServicesRepo
    | ProjectsRepo
    | RemovalFencesRepo
    | OrganizationsRepo
    | AccessPolicies
    | SecretCipher
    | SessionGitOpsRepo
    | MendKeys
    | AgentBridge
    | DopplerRepo
    | SealantClient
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
    | HarnessLayoutsRepo
    | UserAgentLoginsRepo
    | SessionHistoryRepo
    | PersonLayoutPlatform
    | HarnessLayoutConfig
    | ResourceStatusReads
    | AgentConversationRepo
    | BoatKeysRepo
    | UserDotfilesRepo
    | DotfilesStore
    | DotfilesCloner
    | SkillsRepo
    | PiProfilesRepo
    | AgentMemoryRepo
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
    | PreviewsRepo
    | ServiceHost
    | WorktreeChangesRepo
    | WorktreeReads
    | CheckpointsRepo
    | PreviewUrls
    | ForwardAdapter
    | EventPublisher
    | ProtocolHost
    | WorkspaceCaller
    | SessionSocketHost
    | WorkspaceHostUserNamespaces
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          LaunchHooksLink.layer,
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
          ModeSwitches.layer,
          LaunchRegistry.layer,
          SessionWords.layer,
          PersonalMcpDelivery.layer,
          SessionRepositoryLinks.layer,
          ExecutorWiring.layer,
          ExecutorLayouts.layer,
          ExecutorIdentity.layer,
        ),
      ),
    ),
  );
}
