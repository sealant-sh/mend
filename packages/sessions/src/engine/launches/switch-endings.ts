import {
  SessionProcessesRepo,
  SharedConversationsRepo,
  type SessionNotFoundError,
  ProjectRepositories,
  type ProjectsRepo,
  type HotWorkspacesRepo,
  type AgentMemoryRepo,
  type ServiceForwardsRepo,
  type SetupRunsRepo,
  type SessionRunsRepo,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationSteersRepo,
  type ConversationTurnsRepo,
  type ConversationItemsRepo,
  type ConversationRequestsRepo,
  type ConversationTerminalTurnsRepo,
  type ConversationProtocolStateRepo,
  type SessionChannelTokensRepo,
  type EventPublisher,
  type DopplerRepo,
  type ServicesRepo,
  type ServiceObservationsRepo,
  type PreviewsRepo,
  type CheckpointsRepo,
  type OrganizationsRepo,
  type ProjectServiceRecipesRepo,
  type UserAgentLoginsRepo,
  type WorktreesRepo,
  type UserGitAuthorRepo,
  type McpServersRepo,
  type SessionPagesRepo,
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
  type SessionsRepo,
  type OrganizationSettingsRepo,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type PreviewControlsRepo,
  type HarnessLayoutsRepo,
  type LinuxIdentitiesRepo,
  type ExecutorRetirementsRepo,
  type AgentMemoryHomesRepo,
  type SessionRollbacksRepo,
  type CaptureRetentionRepo,
  type SessionExecutorsRepo,
  type SessionLaunchRecordsRepo,
  type SessionListsRepo,
  type SessionCaptureObservationsRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionLifecycleRepo,
  type SessionRecoveryReadsRepo,
} from "@mend/db";
import { type SessionProcess, isLiveAgentProcess } from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  type WorkspaceRef,
  type PersonLayoutPlatform,
  type SealantPlatformServices,
  SealantProcesses,
} from "@mend/sealant";
import type {
  SecretCipher,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  DeploymentConfig,
} from "@mend/store";
import { exitUnlessInterrupted } from "@mend/telemetry";
import { Effect, Cause, Exit, Context, Layer } from "effect";

import type { AccessPolicyStore } from "../../access-policy.ts";
import type { CaptureRuntime, CaptureDrainPolicy } from "../../capture-runtime.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import type { ForwardAdapter } from "../../forward.ts";
import type { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { ProtocolHost } from "../../protocol-host.ts";
import { protocolPipeOf } from "../../protocol-host/shared.ts";
import type { ProtocolTurns } from "../../protocol-host/turns.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import type { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import type { SessionSocketHost } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { SessionGates } from "../capture/session-gates.ts";
import type { SwitchStep } from "../conversation-state.ts";
import { ConversationWaits } from "../conversation-state/conversation-waits.ts";
import { AgentEnds } from "../drains/agent-ends.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import { ExecutorEnds } from "../executors/executor-ends.ts";
import { Harvests } from "../executors/harvests.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import {
  ModeSwitchFailedError,
  type SessionBusyError,
  type LaunchCancelledError,
} from "../refusals.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import { SessionWords } from "../session-words.ts";
import { ProcessExits } from "../workspace-services/process-exits.ts";
import { ConversationHandOvers } from "./conversation-hand-overs.ts";
import { HandOvers } from "./hand-over.ts";
import { causeWords, conversationStartOf } from "./launch-plan.ts";

export const conversationEndedMeanwhile = () =>
  Effect.fail(
    new ModeSwitchFailedError({
      reason: "conversation-not-stopped",
      message:
        "The conversation ended while the terminal was being opened · resume the session to continue",
    }),
  );

/** The agent a mode switch leaves: ended or reattached to its conversation, and the conversation started again when no terminal came. */
export interface SwitchEndingsShape {
  readonly endForSwitch: (
    step: SwitchStep,
    agent: SessionProcess,
    to: "protocol" | "pty",
    shared: boolean,
  ) => Effect.Effect<
    SessionProcess | null,
    ModeSwitchFailedError | SessionBusyError | SessionNotFoundError
  >;
  readonly conversationNotClosed: (
    args_0: SwitchStep,
    conversation: SessionProcess,
  ) => Effect.Effect<never, ModeSwitchFailedError | LaunchCancelledError>;
  readonly conversationAfterNoTerminal: <E>(
    { session, continuation }: SwitchStep,
    conversation: SessionProcess,
    providerSessionId: string,
    cause: Cause.Cause<E>,
  ) => Effect.Effect<never, ModeSwitchFailedError | E>;
}

/** The agent a mode switch leaves: ended or reattached to its conversation, and the conversation started again when no terminal came. */
export class SwitchEndings extends Context.Service<SwitchEndings, SwitchEndingsShape>()(
  "@mend/sessions/engine/launches/SwitchEndings",
) {
  static readonly make: Effect.Effect<
    SwitchEndingsShape,
    never,
    | ConversationHandOvers
    | HandOvers
    | SealantPlatformServices
    | ProtocolHost
    | SessionWords
    | SessionGates
    | ExecutorEnds
    | Harvests
    | ConversationWaits
    | ProcessExits
    | SessionReconciles
    | AgentEnds
    | SharedConversationsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    const { launchConversation } = yield* ConversationHandOvers;
    const { rehydrateInputOf } = yield* HandOvers;
    const sealantProcesses = yield* SealantProcesses;
    const protocolHost = yield* ProtocolHost;
    const processes = yield* SessionProcessesRepo;

    // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
    // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
    // reads one row here and runs as before.
    const harnessLayouts = yield* SharedConversationsRepo;
    const { noteLaunchWords } = yield* SessionWords;
    const { stoppedDuringLaunch, refuseIfStoppedDuringLaunch } = yield* SessionGates;
    const { endOwnership } = yield* ExecutorEnds;
    const { flushBeforeHarvest, tryHarvest } = yield* Harvests;
    const { letGoForSwitch } = yield* ConversationWaits;
    const { closeProcessPty, notStopped } = yield* ProcessExits;
    const { reconcileSession } = yield* SessionReconciles;
    const { endAgentProcess } = yield* AgentEnds;

    const reattachConversation = Effect.fnUntraced(function* (conversation: SessionProcess) {
      if (conversation.sealantSessionId === null) return;
      // The session must still answer; its replay's end comes from the attachment (SLNT-1469).
      yield* sealantProcesses.sessionStatus(
        conversation.sealantWorkspaceId,
        conversation.sealantSessionId,
      );
      yield* protocolHost.rehydrate(
        yield* rehydrateInputOf(
          conversation,
          protocolPipeOf(
            sealantProcesses,
            conversation.sealantWorkspaceId,
            conversation.sealantSessionId,
          ),
        ),
      );
    });

    const endForSwitch = Effect.fnUntraced(function* (
      step: SwitchStep,
      agent: SessionProcess,
      to: "protocol" | "pty",
      shared: boolean,
    ) {
      yield* letGoForSwitch(step, agent, to, shared);
      if (
        agent.sealantSessionId !== null &&
        !(yield* closeProcessPty(agent.sealantWorkspaceId, agent.sealantSessionId))
      ) {
        yield* notStopped(agent);
        return null;
      }
      const recorded = yield* endAgentProcess(
        agent,
        { how: "stopped", exitCode: null, outcome: "stopped", summary: `switched to ${to}` },
        step.continuation,
      );
      if (recorded !== "recorded") return null;
      // Synchronous, not the forked finish tail: the relaunch needs the harvested provider id
      // and transcript now. Capture mode must register the final write first; there is no sleep
      // or cadence guess between process close and harvest.
      const captureReady = yield* flushBeforeHarvest(
        step.session,
        agent.sealantWorkspaceId,
        "mode switch harvest",
      );
      if (!captureReady) {
        return yield* new ModeSwitchFailedError({
          reason: "capture-incomplete",
          message: "The final agent state was not captured; the mode switch was stopped.",
        });
      }
      yield* tryHarvest(agent);
      return agent;
    });

    const conversationNotClosed = Effect.fnUntraced(function* (
      { session, ahead }: SwitchStep,
      conversation: SessionProcess,
    ) {
      const row = yield* processes.byId(conversation.id);
      if (stoppedDuringLaunch(session.id) || row === null || row.exitedAt !== null) {
        yield* refuseIfStoppedDuringLaunch(session.id);
        return yield* conversationEndedMeanwhile();
      }
      if (
        ahead.fence !== null &&
        (yield* harnessLayouts.bindConversation(session.id, ahead.fence, conversation.id))
      ) {
        ahead.fence = null;
      }
      // Undoing what the switch did runs whatever stopped the reattach; only an interrupt, the
      // switch being stopped, passes through.
      const reattached = yield* reattachConversation(conversation).pipe(exitUnlessInterrupted);
      if (Exit.isFailure(reattached)) yield* notStopped(conversation);
      return yield* new ModeSwitchFailedError({
        reason: "conversation-not-stopped",
        message: Exit.isFailure(reattached)
          ? "The conversation's process could not be stopped, so no terminal was opened · stop the session and resume it"
          : conversation.runsAs === null
            ? "The conversation's process could not be stopped, so no terminal was opened · its open turns were cancelled · the conversation goes on"
            : "The conversation's process could not be stopped, so no terminal was opened · the conversation goes on",
      });
    });

    const conversationAfterNoTerminal = <E>(
      { session, continuation }: SwitchStep,
      conversation: SessionProcess,
      providerSessionId: string,
      cause: Cause.Cause<E>,
    ) =>
      Effect.gen(function* () {
        const as = conversation.runsAs ?? session.ownerUserId;
        const live = (yield* processes.listForSession(session.id)).some(isLiveAgentProcess);
        if (stoppedDuringLaunch(session.id) || live || as === null) {
          return yield* Effect.failCause(cause);
        }
        // The conversation was already stopped: starting it again undoes the switch whatever
        // stopped the terminal, a bug included, which is said as an error.
        if (Cause.hasDies(cause)) {
          yield* Effect.logError(
            "session engine: the terminal did not open after a mode switch",
          ).pipe(Effect.annotateLogs({ sessionId: session.id, cause: Cause.pretty(cause) }));
        }
        const words = causeWords(cause).replace(/\.+$/, "");
        const restarted = yield* Effect.gen(function* () {
          const workspace: WorkspaceRef = { id: conversation.sealantWorkspaceId };
          const next = yield* conversationStartOf(session, conversation, providerSessionId);
          return yield* launchConversation(session.id, next, workspace, {
            sender: as,
            stop: Effect.void,
            replacing: null,
          });
        }).pipe(exitUnlessInterrupted);
        if (Exit.isSuccess(restarted)) {
          return yield* new ModeSwitchFailedError({
            reason: "terminal-not-opened",
            message: `The terminal did not open (${words}) · the conversation goes on`,
            cause: Cause.squash(cause),
          });
        }
        yield* endOwnership.release(continuation);
        yield* reconcileSession(session.id, { sweep: false }).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: reconcile session failed; skipped",
          }),
        );
        const again = causeWords(restarted.cause).replace(/\.+$/, "");
        yield* noteLaunchWords(
          session.id,
          `stopped · the terminal did not open (${words}), and the conversation could not be started again: ${again}. Resume the session to continue.`,
        ).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: note launch words failed; skipped",
          }),
        );
        yield* (Cause.hasDies(restarted.cause) ? Effect.logError : Effect.logWarning)(
          "session engine: the conversation could not be started again after a mode switch",
        ).pipe(
          Effect.annotateLogs({ sessionId: session.id, cause: Cause.pretty(restarted.cause) }),
        );
        return yield* new ModeSwitchFailedError({
          reason: "terminal-not-opened",
          message: `The terminal did not open (${words}), and the conversation could not be started again (${again}) · resume the session to continue`,
          cause: Cause.squash(cause),
        });
      });

    return SwitchEndings.of({ endForSwitch, conversationNotClosed, conversationAfterNoTerminal });
  });
  static readonly layerNoDeps: Layer.Layer<
    SwitchEndings,
    never,
    | ConversationHandOvers
    | HandOvers
    | SealantPlatformServices
    | ProtocolHost
    | SessionWords
    | SessionGates
    | ExecutorEnds
    | Harvests
    | ConversationWaits
    | ProcessExits
    | SessionReconciles
    | AgentEnds
    | SharedConversationsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    SwitchEndings,
    never,
    | ProtocolHost
    | ProtocolTurns
    | SessionRunsRepo
    | PersonLayoutPlatform
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | UserGitAuthorRepo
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
    | HotWorkspacesRepo
    | SetupRunsRepo
    | ServiceForwardsRepo
    | SessionRepository
    | SessionPagesRepo
    | ServiceObservationsRepo
    | ServiceHost
    | WorktreeChangesRepo
    | WorktreeReads
    | CheckpointsRepo
    | MendKeys
    | AgentBridge
    | EventPublisher
    | WorkspaceCaller
    | WorkspaceGitHooks
    | PreviewUrls
    | ForwardAdapter
    | SessionSocketHost
    | (
        | SealantPlatformServices
        | SessionsRepo
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | NetworkConfig
        | CaptureDrainPolicy
        | ResourceRuntime
      )
    | OrganizationMembersRepo
    | OrganizationsRepo
    | PreviewsRepo
    | PreviewControlsRepo
    | HarnessLayoutsRepo
    | SharedConversationsRepo
    | LinuxIdentitiesRepo
    | ExecutorRetirementsRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | SessionRollbacksRepo
    | CaptureRetentionRepo
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | SessionListsRepo
    | SessionCaptureObservationsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionLifecycleRepo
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
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          HandOvers.layer,
          ConversationWaits.layer,
          ProcessExits.layer,
          AgentEnds.layer,
          Harvests.layer,
          SessionGates.layer,
          ConversationHandOvers.layer,
          ExecutorEnds.layer,
          SessionReconciles.layer,
          SessionWords.layer,
        ),
      ),
    ),
  );
}
