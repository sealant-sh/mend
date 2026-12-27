import {
  SessionProcessesRepo,
  SessionProcessObservationsRepo,
  type HarnessLayoutsRepo,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationSteersRepo,
  type ConversationTurnsRepo,
  type ConversationItemsRepo,
  type ConversationRequestsRepo,
  type ConversationTerminalTurnsRepo,
  type ConversationProtocolStateRepo,
  ProjectRepositories,
  type ProjectsRepo,
  type SessionPagesRepo,
  type CheckpointsRepo,
  type SessionsRepo,
  type OrganizationSettingsRepo,
  type ServiceForwardsRepo,
  type SetupRunsRepo,
  type SessionChannelTokensRepo,
  type SessionRunsRepo,
  type EventPublisher,
  type DopplerRepo,
  type ServicesRepo,
  type ServiceObservationsRepo,
  type PreviewsRepo,
  type OrganizationsRepo,
  type ProjectServiceRecipesRepo,
  type HotWorkspacesRepo,
  type UserAgentLoginsRepo,
  type AgentMemoryRepo,
  type WorktreesRepo,
  type UserGitAuthorRepo,
  type McpServersRepo,
  type WorktreeChangesRepo,
  type RemovalFencesRepo,
  type SessionHistoryRepo,
  type InstanceRolesRepo,
  type BoatKeysRepo,
  type UserDotfilesRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type SecretFilesRepo,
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
  type OrganizationMembersRepo,
  type PreviewControlsRepo,
  type LinuxIdentitiesRepo,
  type SharedConversationsRepo,
  type ExecutorRetirementsRepo,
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
  type SessionRecoveryReadsRepo,
  type SessionControlEventsRepo,
} from "@mend/db";
import { SessionProcessId, SessionId } from "@mend/domain";
import {
  type AgentHookReport,
  liveTerminalAgentsOf,
  agentHookTarget,
  agentSignalOf,
  nextAgentWait,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import type { PersonLayoutPlatform, SealantPlatformServices } from "@mend/sealant";
import type {
  DeploymentConfig,
  SecretCipher,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
} from "@mend/store";
import { catchUnlessInterrupted } from "@mend/telemetry";
import { Effect, Cause, Clock, Context, Layer } from "effect";

import type { AccessPolicyStore } from "../../access-policy.ts";
import type { CaptureRuntime, CaptureDrainPolicy } from "../../capture-runtime.ts";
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
import type { AgentHookOutcome, SessionSocketHost } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { SessionPrincipals } from "../principals.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import { TerminalTurns } from "../workspace-services/terminal-turns.ts";
import {
  AGENT_WAIT_CHANGES_PER_MINUTE,
  AGENT_WAIT_MOVE_ATTEMPTS,
  TERMINAL_INGEST_SETTLE,
  ModeSwitches,
} from "./mode-switch.ts";

/** An agent's hooks into Mend: its turns as a terminal agent takes them, what it waits on, and its return to the conversation after a terminal turn. */
export interface AgentHooksShape {
  readonly agentHook: (
    sessionId: SessionId,
    report: AgentHookReport,
  ) => Effect.Effect<AgentHookOutcome>;
}

/** An agent's hooks into Mend: its turns as a terminal agent takes them, what it waits on, and its return to the conversation after a terminal turn. */
export class AgentHooks extends Context.Service<AgentHooks, AgentHooksShape>()(
  "@mend/sessions/engine/launches/AgentHooks",
) {
  static readonly make: Effect.Effect<
    AgentHooksShape,
    never,
    | SessionPrincipals
    | TerminalTurns
    | SessionReconciles
    | ModeSwitches
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const processes = yield* SessionProcessesRepo;
    const sessionProcessObservations = yield* SessionProcessObservationsRepo;
    const { detach } = yield* SessionPrincipals;
    const { returnsPending, ingestTerminalTurns, deliverTerminalTurns, noOp, agentWaitChanges } =
      yield* TerminalTurns;
    const { reconcileSession } = yield* SessionReconciles;
    const { returnToConversation } = yield* ModeSwitches;

    /**
     * After a terminal agent's turn ends and lands: a session whose terminal closed goes back
     * to a conversation, which takes any message still waiting; otherwise the next message
     * waiting for the terminal is typed into it.
     */
    const afterTerminalTurn = (processId: SessionProcessId) =>
      Effect.suspend(() =>
        returnsPending.has(processId)
          ? returnToConversation(processId)
          : deliverTerminalTurns(processId),
      ).pipe(
        catchUnlessInterrupted((cause) =>
          Effect.logWarning("session engine: after a terminal turn").pipe(
            Effect.annotateLogs({ processId, cause: Cause.pretty(cause) }),
          ),
        ),
      );

    const agentHook = Effect.fnUntraced(function* (
      sessionId: SessionId,
      report: AgentHookReport,
    ): Effect.fn.Return<AgentHookOutcome> {
      if (report.providerSessionId === null) return noOp(sessionId, "unidentified");
      for (let attempt = 0; attempt < AGENT_WAIT_MOVE_ATTEMPTS; attempt++) {
        const live = liveTerminalAgentsOf(
          yield* processes.listForSession(sessionId),
          report.harness,
        );
        if (live.length === 0) return noOp(sessionId, "no-live-agent");
        const target = agentHookTarget(report, live);
        if (target._tag === "unidentified" || target._tag === "other-process") {
          return noOp(sessionId, target._tag);
        }
        if (
          target._tag === "claim" &&
          !(yield* sessionProcessObservations.claimProviderSessionId(
            target.process.id,
            sessionId,
            target.providerSessionId,
          ))
        ) {
          return noOp(sessionId, "other-process");
        }
        const agent = target.process;
        // A finished turn lands in the conversation (SLNT-1235), off the hook's path. The
        // harness may write its last line just after the hook, so it is read again shortly.
        if (report.event === "Stop" && attempt === 0) {
          const ingest = ingestTerminalTurns(agent.id).pipe(
            catchUnlessInterrupted((cause) =>
              Effect.logWarning("session engine: terminal turns not landed").pipe(
                Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) }),
              ),
            ),
          );
          yield* detach(
            ingest.pipe(
              Effect.andThen(Effect.sleep(TERMINAL_INGEST_SETTLE)),
              Effect.andThen(ingest),
              Effect.andThen(afterTerminalTurn(agent.id)),
            ),
          );
        }
        const signal = agentSignalOf(report);
        if (signal === null) {
          return target._tag === "claim" ? "ignored" : noOp(sessionId, "ignored");
        }
        const now = clock.currentTimeMillisUnsafe();
        const next = nextAgentWait(agent.waiting, signal, new Date(now));
        if (next === agent.waiting) return noOp(sessionId, "unchanged");
        // Spent before the move so concurrent reports cannot all pass the bound, and given
        // back when the move finds the wait moved or the agent gone.
        const retryAfterSeconds = agentWaitChanges.take(
          sessionId,
          AGENT_WAIT_CHANGES_PER_MINUTE,
          now,
        );
        if (retryAfterSeconds !== null) return { _tag: "too-many", retryAfterSeconds };
        if (
          yield* sessionProcessObservations.setWaiting(agent.id, sessionId, agent.waiting, next)
        ) {
          yield* reconcileSession(sessionId, { sweep: false }).pipe(Effect.orDie);
          return "applied";
        }
        agentWaitChanges.release(sessionId, now);
      }
      return "unchanged";
    });

    return AgentHooks.of({ agentHook });
  });
  static readonly layerNoDeps: Layer.Layer<
    AgentHooks,
    never,
    | SessionPrincipals
    | TerminalTurns
    | SessionReconciles
    | ModeSwitches
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    AgentHooks,
    never,
    | SessionControlEventsRepo
    | SealantPlatformServices
    | SessionPagesRepo
    | CheckpointsRepo
    | CaptureDrainPolicy
    | HotWorkspacesRepo
    | SessionRepository
    | ServiceForwardsRepo
    | SetupRunsRepo
    | SessionRunsRepo
    | SessionChannelTokensRepo
    | ResourceRuntime
    | EventPublisher
    | WorkspaceCaller
    | PreviewUrls
    | DopplerRepo
    | ServicesRepo
    | ServiceObservationsRepo
    | ServiceHost
    | ForwardAdapter
    | SecretCipher
    | ProjectServiceRecipesRepo
    | UserAgentLoginsRepo
    | WorktreesRepo
    | UserGitAuthorRepo
    | McpServersRepo
    | WorktreeChangesRepo
    | WorktreeReads
    | RemovalFencesRepo
    | SourcePolicy
    | InstanceRolesRepo
    | MendKeys
    | AgentBridge
    | HarnessLayoutConfig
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
    | ProtocolHost
    | ProtocolTurns
    | WorkspaceGitHooks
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
    | OrganizationMembersRepo
    | OrganizationsRepo
    | PreviewsRepo
    | PreviewControlsRepo
    | HarnessLayoutsRepo
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | ExecutorRetirementsRepo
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
          TerminalTurns.layer,
          ModeSwitches.layer,
          SessionPrincipals.layer,
          SessionReconciles.layer,
        ),
      ),
    ),
  );
}
