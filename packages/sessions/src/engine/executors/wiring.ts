import type { SetupRunsRepo } from "@mend/db";
import { SessionsRepo, SessionLaunchRecordsRepo, DopplerRepo, McpServersRepo } from "@mend/db";
import { SessionId, SealantWorkspaceId, type ProjectId } from "@mend/domain";
import { type WorkspaceRef, type SealantPlatformServices, SealantWorkspaces } from "@mend/sealant";
import { Effect, Config, Clock, Context, Layer } from "effect";

import {
  allProviderHosts,
  providerHostsFor,
  DOPPLER_HOST,
  mcpServerHost,
} from "../../access-policy.ts";
import { LaunchExecutorSockets } from "../../executor-sockets.ts";
import { organizationMcpHosts } from "../../mend-mcp/organization-servers.ts";
import { makeSetupRunner } from "../../setup-run.ts";
import type { SetupRun } from "../../setup-run.ts";
import type { SetupNotRun } from "../../setup-run.ts";

/** What ExecutorWiring offers the rest of the engine. */
export interface ExecutorWiringShape {
  readonly setupRunner: {
    run: (run: SetupRun) => Effect.Effect<void, SetupNotRun>;
    inputsChanged: (
      run: Pick<SetupRun, "person" | "worktreeId" | "workspace" | "setup" | "copy">,
    ) => Effect.Effect<boolean>;
  };
  readonly bindTransportToOrigin: boolean;
  readonly bindExecutorScope: (
    workspace: WorkspaceRef,
    mode: "normal" | "recover" | "reported",
  ) => Effect.Effect<void>;
  readonly unbindExecutorScope: (workspace: WorkspaceRef) => Effect.Effect<void>;
  readonly restrictedAutoHosts: (input: {
    readonly projectId: ProjectId;
    readonly ownerUserId: string | null;
    readonly harness: string | null;
  }) => Effect.Effect<string[]>;
  readonly bridgeContexts: Map<string, () => void>;
  readonly WORKSPACE_TTL_SECONDS: number;
  readonly renewWorkspaceLease: (
    sessionId: SessionId,
    workspaceId: SealantWorkspaceId,
  ) => Effect.Effect<void>;
}

/**
 * What ties a running executor to Mend: its sockets, its git transport, the hosts a Restricted
 * workspace reaches, its workspace lease, and recipe setup runs.
 */
export class ExecutorWiring extends Context.Service<ExecutorWiring, ExecutorWiringShape>()(
  "@mend/sessions/engine/executors/ExecutorWiring",
) {
  static readonly make: Effect.Effect<
    ExecutorWiringShape,
    never,
    | SealantPlatformServices
    | SetupRunsRepo
    | McpServersRepo
    | DopplerRepo
    | SessionLaunchRecordsRepo
    | SessionsRepo
  > = Effect.gen(function* () {
    const sealantWorkspaces = yield* SealantWorkspaces;
    const sessions = yield* SessionsRepo;
    const sessionLaunchRecords = yield* SessionLaunchRecordsRepo;
    const mcpServers = yield* McpServersRepo;
    const doppler = yield* DopplerRepo;
    const launchSockets = yield* LaunchExecutorSockets;

    const setupRunner = yield* makeSetupRunner;

    // A workspace's git transport signs with its owner's key, so by default it only reaches the
    // project's own remote (docs/adr/0003, "Multi mode gate"). An operator may turn that off on
    // a machine they alone use, for mirrors and forks.
    const bindTransportToOrigin = yield* Config.Boolean("MEND_GIT_TRANSPORT_BIND_ORIGIN").pipe(
      Config.withDefault(true),
      Effect.orElseSucceed(() => true),
    );

    /**
     * Serve the sockets of the scope a running executor mounts, as sealant reports it: `normal`
     * binds `capture.sock` and `session.sock`, `recover` `capture.sock` alone (a recovery boot
     * dials nothing else). Only a scope Mend named (`mend-…`); one it cannot read is left as it
     * is, and the executor keeps whatever it had.
     */
    const bindExecutorScope = (
      workspace: WorkspaceRef,
      /** `reported`: `recover` for an executor sealant keeps for recovery, else `normal`. */
      mode: "normal" | "recover" | "reported",
    ) =>
      launchSockets === null
        ? Effect.void
        : sealantWorkspaces.executorScope(workspace.id).pipe(
            Effect.flatMap((reported) =>
              reported === null || !reported.controlScope.startsWith("mend-")
                ? Effect.void
                : launchSockets
                    .bind({
                      scope: reported.controlScope,
                      launchId: reported.launchId,
                      mode: mode === "reported" ? (reported.retained ? "recover" : "normal") : mode,
                    })
                    .pipe(Effect.asVoid),
            ),
            Effect.catch((error) =>
              Effect.logWarning(
                `session engine: the executor's sockets could not be served · ${error.message}`,
              ).pipe(Effect.annotateLogs({ workspaceId: workspace.id, mode })),
            ),
          );

    /** Close a Mend-named scope's sockets once its executor is gone. */
    const unbindExecutorScope = (workspace: WorkspaceRef) =>
      launchSockets === null
        ? Effect.void
        : sealantWorkspaces.executorScope(workspace.id).pipe(
            Effect.flatMap((reported) =>
              reported === null || !reported.controlScope.startsWith("mend-")
                ? Effect.void
                : launchSockets.unbind(reported.controlScope),
            ),
            Effect.ignore({
              log: "Debug",
              message: "session engine: the executor's launch socket was not unbound",
            }),
          );

    /**
     * The hosts a Restricted workspace reaches without its policy listing them, shown beside
     * the policy (§7.1): the session's model provider (every provider for a standby, which any
     * harness may claim), Doppler when its person uses it for the project, and the hosts of the
     * person's MCP servers and of the organization's own (Linear, Jira, Sentry).
     */
    const restrictedAutoHosts = (input: {
      readonly projectId: ProjectId;
      readonly ownerUserId: string | null;
      readonly harness: string | null;
    }) =>
      Effect.gen(function* () {
        const hosts = new Set<string>(
          input.harness === null ? allProviderHosts() : providerHostsFor(input.harness),
        );
        if (input.ownerUserId !== null) {
          const mappings = yield* doppler
            .mappings(input.ownerUserId)
            .pipe(Effect.orElseSucceed(() => []));
          if (mappings.some((mapping) => mapping.projectId === input.projectId)) {
            hosts.add(DOPPLER_HOST);
          }
          const servers = yield* mcpServers
            .list(input.ownerUserId)
            .pipe(Effect.orElseSucceed(() => []));
          for (const server of servers) {
            if (!server.enabled || server.transport._tag === "stdio") continue;
            const host = mcpServerHost(server.transport.url);
            if (host !== null) hosts.add(host);
          }
        }
        for (const host of yield* organizationMcpHosts(mcpServers, input.projectId))
          hosts.add(host);
        return [...hosts].toSorted();
      });

    /** Open bridge-op attributions, ended when the transport closes. */
    const bridgeContexts = new Map<string, () => void>();

    const WORKSPACE_TTL_SECONDS = 12 * 60 * 60;

    /**
     * Renew one ordinary session workspace without confusing it with the hot pool. The
     * workspace-id guard in SessionsRepo prevents a late result from contaminating a fresh
     * resume. A platform failure is a durable fact, not a reason to end the lease.
     */
    const renewWorkspaceLease = Effect.fnUntraced(function* (
      sessionId: SessionId,
      workspaceId: SealantWorkspaceId,
    ) {
      const session = yield* sessions
        .byId(sessionId)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      if (session === null || session.sealantWorkspaceId !== workspaceId) return;

      yield* sealantWorkspaces.expireWorkspace(workspaceId, WORKSPACE_TTL_SECONDS).pipe(
        Effect.matchEffect({
          onFailure: (error) =>
            Effect.gen(function* () {
              const failedAt = new Date(yield* Clock.currentTimeMillis);
              yield* sessionLaunchRecords.recordWorkspaceTtlRenewalFailure(
                sessionId,
                workspaceId,
                error.message,
                failedAt,
              );
              yield* Effect.logWarning("session engine: workspace TTL renewal failed").pipe(
                Effect.annotateLogs({ sessionId, workspaceId, error: error.message }),
              );
            }),
          onSuccess: (expiresAt) =>
            Effect.gen(function* () {
              const renewedAt = new Date(yield* Clock.currentTimeMillis);
              yield* sessionLaunchRecords.recordWorkspaceTtlRenewal(
                sessionId,
                workspaceId,
                expiresAt,
                renewedAt,
              );
            }),
        }),
      );
    });

    return ExecutorWiring.of({
      setupRunner,
      bindTransportToOrigin,
      bindExecutorScope,
      unbindExecutorScope,
      restrictedAutoHosts,
      bridgeContexts,
      WORKSPACE_TTL_SECONDS,
      renewWorkspaceLease,
    });
  });
  static readonly layer: Layer.Layer<
    ExecutorWiring,
    never,
    | SealantPlatformServices
    | SetupRunsRepo
    | McpServersRepo
    | DopplerRepo
    | SessionLaunchRecordsRepo
    | SessionsRepo
  > = Layer.effect(this, this.make);
}
