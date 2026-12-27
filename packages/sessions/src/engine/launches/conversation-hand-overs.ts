import {
  SessionProcessesRepo,
  SessionsRepo,
  ConversationDispatchRepo,
  type SessionNotFoundError,
  type ProjectNotFoundError,
  SessionRunsRepo,
  ProjectRepositories,
  type ProjectsRepo,
  type SessionHistoryRepo,
  type OrganizationsRepo,
  type HarnessLayoutsRepo,
  type SessionChannelTokensRepo,
  type UserAgentLoginsRepo,
  type UserGitAuthorRepo,
  type BoatKeysRepo,
  type UserDotfilesRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type AgentMemoryRepo,
  type SecretFilesRepo,
  type McpServersRepo,
  type DopplerRepo,
  type ScreensRepo,
  type ServicesRepo,
  type WorktreesRepo,
  type RemovalFencesRepo,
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
  type HotWorkspacesRepo,
  type SetupRunsRepo,
  type ServiceForwardsRepo,
  type SessionPagesRepo,
  type ServiceObservationsRepo,
  type PreviewsRepo,
  type WorktreeChangesRepo,
  type CheckpointsRepo,
  type EventPublisher,
  type OrganizationSettingsRepo,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type PreviewControlsRepo,
  type LinuxIdentitiesRepo,
  type SharedConversationsRepo,
  type ExecutorRetirementsRepo,
  type AgentMemoryHomesRepo,
  type SessionRollbacksRepo,
  type CaptureRetentionRepo,
  type SessionListsRepo,
  type SessionExecutorsRepo,
  type SessionLaunchRecordsRepo,
  type SessionCaptureDrainsRepo,
  type SessionCaptureObservationsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionLifecycleRepo,
  type ConversationAdmissionsRepo,
  type ConversationItemsRepo,
  type ConversationProtocolStateRepo,
  type ConversationRequestsRepo,
  type ConversationSteersRepo,
  type ConversationTerminalTurnsRepo,
  type ConversationTurnsRepo,
  type SessionRecoveryReadsRepo,
} from "@mend/db";
import { SessionId, type AgentTurnId } from "@mend/domain";
import type { SessionProcess, Session, HistoryAdmissionRefusedError } from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  SealantPlatformError,
  forkSealantBackground,
  type WorkspaceRef,
  PersonLayoutPlatform,
  type SealantPlatformServices,
  SealantWorkspaces,
} from "@mend/sealant";
import type {
  DotfilesStore,
  SourcePolicy,
  SecretCipher,
  MendKeys,
  AgentBridge,
  DeploymentConfig,
} from "@mend/store";
import { catchUnlessInterrupted } from "@mend/telemetry";
import { Effect, Cause, Clock, Context, Layer, type Scope } from "effect";

import type { AccessPolicyStore } from "../../access-policy.ts";
import type { CaptureRuntime, CaptureDrainPolicy } from "../../capture-runtime.ts";
import { handOverFailed } from "../../conversation-steps.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import type { Continuation } from "../../end-ownership.ts";
import type { ForwardAdapter } from "../../forward.ts";
import type { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import type { HarnessStateIOError, HarnessStateCommandError } from "../../harness-state.ts";
import { LAUNCH_UNDER_WAY_WORDS } from "../../launch-gate.ts";
import { ProtocolHost } from "../../protocol-host.ts";
import { type HandOverCheck } from "../../protocol-host/shared.ts";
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
import { ConversationWaits } from "../conversation-state/conversation-waits.ts";
import { SessionLiveness } from "../conversation-state/session-liveness.ts";
import { SteeringRefusals } from "../conversation-state/steering-refusals.ts";
import { AgentEnds } from "../drains/agent-ends.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import type { SessionNotLiveError } from "../errors.ts";
import { ExecutorEnds } from "../executors/executor-ends.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import {
  SessionBusyError,
  LaunchRefusedError,
  HandOverFailedError,
  isEngineRefusal,
  type EngineRefusal,
} from "../refusals.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import { SessionWords } from "../session-words.ts";
import { ProcessExits } from "../workspace-services/process-exits.ts";
import { LaunchGating } from "./gate.ts";
import {
  type ConversationStart,
  type RetainedLaunch,
  agentLaunch,
  causeWords,
  conversationStartOf,
} from "./launch-plan.ts";
import { RetainedLaunches } from "./retained-launch.ts";

/** How long a hand-over to a sender that failed after its stop is not tried again (review 2, P3-3). */
export const HAND_OVER_BACKOFF_MS = 60_000;

/** A steerer's refusal, in a steerer's words ("Connect Claude to steer this session."). */
export const steerWords = (message: string) =>
  message.replace("to start a session here.", "to steer this session.");

/** A conversation handed over to another process: the old one stopped and the conversation launched again. */
export interface ConversationHandOversShape {
  readonly launchConversation: (
    sessionId: SessionId,
    next: ConversationStart,
    workspace: WorkspaceRef,
    handOver: NonNullable<RetainedLaunch["handOver"]>,
  ) => Effect.Effect<
    Session,
    | SessionNotFoundError
    | SessionNotLiveError
    | SealantPlatformError
    | EngineRefusal
    | ProjectNotFoundError
    | HarnessStateIOError
    | HarnessStateCommandError
    | HistoryAdmissionRefusedError
  >;
  /**
   * In the launch gate, start to end, its fallback included (SLNT-167): between its stop and
   * its start no agent of the session runs, and a launch admitted then would tear down the
   * next sender's. One under way makes it not now, and the host tries again.
   */
  readonly handOverConversation: (
    agentProcess: SessionProcess,
    sender: string,
    turnId: AgentTurnId,
    check: HandOverCheck,
  ) => Effect.Effect<void, SealantPlatformError | EngineRefusal>;
}

/** A conversation handed over to another process: the old one stopped and the conversation launched again. */
export class ConversationHandOvers extends Context.Service<
  ConversationHandOvers,
  ConversationHandOversShape
>()("@mend/sessions/engine/launches/ConversationHandOvers") {
  static readonly make: Effect.Effect<
    ConversationHandOversShape,
    never,
    | LaunchGating
    | RetainedLaunches
    | Scope.Scope
    | SealantPlatformServices
    | ProtocolHost
    | SessionWords
    | ExecutorEnds
    | SteeringRefusals
    | ConversationWaits
    | SessionLiveness
    | ProcessExits
    | SessionReconciles
    | AgentEnds
    | SessionsRepo
    | ConversationDispatchRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    const { gatedLaunch } = yield* LaunchGating;
    const { launchInRetainedWorkspace } = yield* RetainedLaunches;
    const scope = yield* Effect.scope;
    const sealantWorkspaces = yield* SealantWorkspaces;
    const conversations = yield* ConversationDispatchRepo;
    const protocolHost = yield* ProtocolHost;
    const sessions = yield* SessionsRepo;
    const processes = yield* SessionProcessesRepo;
    const { noteLaunchWords } = yield* SessionWords;
    const { endOwnership } = yield* ExecutorEnds;
    const { activeLogins, reloginAfterFailure, steeringRefusal } = yield* SteeringRefusals;
    const { namesFor } = yield* ConversationWaits;
    const { failedHandOvers } = yield* SessionLiveness;
    const { closeProcessPty } = yield* ProcessExits;
    const { reconcileSession } = yield* SessionReconciles;
    const { endAgentProcess, finishAgentProcess } = yield* AgentEnds;

    /**
     * The stop of decision 6, once the process is quiescent: a turn its harness starts on its
     * own from now is recorded as interrupted by the hand-over, under its person; its input is
     * closed (the session hung up: the SDK has no end of input for a pipe, PLATFORM-FEEDBACK.md)
     * and the process recorded as ended, which frees the conversation for its next process. Its
     * capture and harvest run off the hand-over's path.
     */
    const stopForHandOver = (
      agentProcess: SessionProcess,
      toWhom: string,
      continuation: Continuation,
    ) =>
      Effect.gen(function* () {
        yield* protocolHost.detachForHandOver(agentProcess.id);
        if (agentProcess.sealantSessionId !== null) {
          const closed = yield* closeProcessPty(
            agentProcess.sealantWorkspaceId,
            agentProcess.sealantSessionId,
          );
          if (!closed) {
            return yield* new HandOverFailedError({
              reason: "process-not-stopped",
              message:
                "This conversation's process could not be stopped, so nothing was started. Try again.",
            });
          }
        }
        const recorded = yield* endAgentProcess(
          agentProcess,
          {
            how: "stopped",
            exitCode: null,
            outcome: "stopped",
            summary: `handed over to ${toWhom}`,
          },
          continuation,
        ).pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed("already-ended")));
        if (recorded === "recorded") {
          yield* finishAgentProcess(agentProcess, "turn-boundary", false).pipe(
            catchUnlessInterrupted((cause) =>
              Effect.logWarning("session engine: a handed-over process was not finished").pipe(
                Effect.annotateLogs({ processId: agentProcess.id, cause: Cause.pretty(cause) }),
              ),
            ),
            forkSealantBackground(scope),
          );
        }
      });

    const launchConversation = (
      sessionId: SessionId,
      next: ConversationStart,
      workspace: WorkspaceRef,
      handOver: NonNullable<RetainedLaunch["handOver"]>,
    ) =>
      launchInRetainedWorkspace(
        sessionId,
        agentLaunch(next.argv, { resumeId: next.providerSessionId, protocolStart: next.start }),
        { workspace, handOver },
      );

    /**
     * In the launch gate, start to end, its fallback included (SLNT-167): between its stop and
     * its start no agent of the session runs, and a launch admitted then would tear down the
     * next sender's. One under way makes it not now, and the host tries again.
     */
    const handOverConversation = (
      agentProcess: SessionProcess,
      sender: string,
      turnId: AgentTurnId,
      check: HandOverCheck,
    ): Effect.Effect<void, SealantPlatformError | EngineRefusal> =>
      gatedLaunch(
        agentProcess.sessionId,
        Effect.fail(handOverFailed("not-now", LAUNCH_UNDER_WAY_WORDS)),
      )(
        Effect.gen(function* () {
          // A hand-over to this sender that failed after its stop a moment ago is not tried again
          // at once: each try stops the conversation's process and starts it again (review 2 of
          // mend#572, P3-3).
          const backoffKey = `${agentProcess.sessionId}\u0000${sender}`;
          const failedBefore = failedHandOvers.get(backoffKey);
          const now = yield* Clock.currentTimeMillis;
          if (failedBefore !== undefined && now - failedBefore.at < HAND_OVER_BACKOFF_MS) {
            return yield* handOverFailed(
              "backing-off",
              `The last hand-over of this conversation failed less than a minute ago (${failedBefore.words}), so this turn was not started and nothing was stopped. Send it again in a minute.`,
            );
          }
          const session = yield* sessions.byId(agentProcess.sessionId);
          // Read first: a workspace sealant no longer knows refuses the hand-over before anything
          // stops.
          yield* sealantWorkspaces.workspaceStatus(agentProcess.sealantWorkspaceId);
          const workspace: WorkspaceRef = { id: agentProcess.sealantWorkspaceId };
          const next = yield* conversationStartOf(
            session,
            agentProcess,
            (yield* processes.byId(agentProcess.id))?.providerSessionId ??
              agentProcess.providerSessionId ??
              session.providerSessionId,
            check.selection,
          );
          // The sender's login, asked once more before anything stops: a login that went missing
          // or invalid while the turn waited refuses here, with the old process still running
          // (review of mend#572, P2-2).
          const currentPerson = agentProcess.runsAs ?? session.ownerUserId;
          if (sender !== currentPerson) {
            activeLogins.delete(
              `${sender}\u0000${session.harness === "claude" ? "claude" : session.harness === "antigravity" ? "antigravity" : "codex"}`,
            );
            const refused = yield* steeringRefusal(session, sender);
            if (refused !== null) {
              return yield* new LaunchRefusedError({ reason: "person-login", message: refused });
            }
          } else if (session.harness === "antigravity") {
            // Ensure the refreshed Antigravity token copy is on disk before the replacement
            // `agy acp` starts, in case Sealant's background push raced or missed this workspace.
            yield* reloginAfterFailure(agentProcess);
          }
          const nameOf = yield* namesFor(session.id);
          const handedOver = yield* endOwnership.continueFrom([agentProcess], [], (continuation) =>
            Effect.gen(function* () {
              let stopped = false;
              const stop = check.stillQuiescent.pipe(
                Effect.flatMap((quiet) =>
                  quiet
                    ? stopForHandOver(agentProcess, nameOf(sender), continuation)
                    : Effect.fail(
                        handOverFailed("not-now", "The conversation has work in progress."),
                      ),
                ),
                Effect.tap(() =>
                  Effect.sync(() => {
                    stopped = true;
                  }),
                ),
              );
              const launch = (
                as: string,
                stopping: Effect.Effect<void, SealantPlatformError | EngineRefusal>,
              ) =>
                launchConversation(
                  session.id,
                  next,
                  workspace,
                  stopped
                    ? { sender: as, stop: stopping, replacing: null }
                    : {
                        sender: as,
                        stop: stopping,
                        replacing: agentProcess.id,
                        beforeStop: check.stillQuiescent,
                      },
                );
              yield* launch(sender, stop).pipe(
                Effect.catch((error) =>
                  Effect.gen(function* () {
                    if (!stopped) {
                      // Another start took the conversation first (a takeover into a terminal, a
                      // resume): nothing was stopped, and the turn keeps waiting for the
                      // conversation's next process (review 2 of mend#572, P3-1).
                      if (
                        error instanceof SessionBusyError &&
                        error.reason === "conversation-held"
                      ) {
                        return yield* handOverFailed("not-now", error.message);
                      }
                      return yield* Effect.fail(error);
                    }
                    // The old process stopped and the new one could not start: the waiting turn fails
                    // with the words, and the conversation goes on in a process of the person who ran
                    // it before, on their own login, taking the turns queued behind (P2-2).
                    const words = steerWords(error.message);
                    if (!(error instanceof LaunchRefusedError && error.reason === "person-login")) {
                      failedHandOvers.set(backoffKey, {
                        at: yield* Clock.currentTimeMillis,
                        words,
                      });
                    }
                    yield* conversations.failTurn(turnId, words).pipe(
                      Effect.ignore({
                        log: "Warn",
                        message: "session engine: fail turn failed; skipped",
                      }),
                    );
                    const previous = agentProcess.runsAs ?? session.ownerUserId;
                    // No process takes the conversation's queue: the turns behind the waiting one,
                    // never sent, end with the stopped process, as at any stop.
                    const dropQueue = conversations
                      .cancelOpenForProcess(agentProcess.id)
                      .pipe(Effect.orDie);
                    if (previous === null) {
                      yield* dropQueue;
                    } else {
                      yield* launchConversation(session.id, next, workspace, {
                        sender: previous,
                        stop: Effect.void,
                        replacing: null,
                      }).pipe(
                        catchUnlessInterrupted((cause) =>
                          Effect.gen(function* () {
                            yield* dropQueue;
                            // Nothing runs the conversation now: the hand-over's hold ends here, so the
                            // session settles before its line says why, and the words stay on it.
                            yield* endOwnership.release(continuation);
                            yield* reconcileSession(session.id, { sweep: false }).pipe(
                              Effect.ignore({
                                log: "Warn",
                                message: "session engine: reconcile session failed; skipped",
                              }),
                            );
                            // Said on the session line, not only in a log (review 2, P3-2).
                            yield* noteLaunchWords(
                              session.id,
                              `stopped · ${nameOf(sender)}'s turn could not start (${words}), and ${nameOf(previous)}'s agent could not be started again: ${causeWords(cause).replace(/\.+$/, "")}. Resume the session to continue.`,
                            ).pipe(
                              Effect.ignore({
                                log: "Warn",
                                message: "session engine: note launch words failed; skipped",
                              }),
                            );
                            yield* Effect.logWarning(
                              "session engine: the conversation could not be started again after a failed hand-over",
                            ).pipe(
                              Effect.annotateLogs({
                                sessionId: session.id,
                                cause: Cause.pretty(cause),
                              }),
                            );
                          }),
                        ),
                      );
                    }
                    return yield* Effect.fail(error);
                  }),
                ),
              );
            }),
          );
          if (handedOver.kind === "ending") {
            return yield* handOverFailed(
              "not-now",
              "The conversation's process is ending, so nothing was stopped.",
            );
          }
          if (handedOver.kind === "held") {
            return yield* handOverFailed(
              "not-now",
              "Another start is replacing the conversation's process, so nothing was stopped.",
            );
          }
          failedHandOvers.delete(backoffKey);
          // The session crons the waiting turn stopped waiting for ended with the process: said.
          if (check.endedCrons > 0) {
            yield* noteLaunchWords(
              session.id,
              `${check.endedCrons} scheduled prompt${check.endedCrons === 1 ? "" : "s"} of ${nameOf(agentProcess.runsAs ?? sender)}'s ended with their agent after ${nameOf(sender)}'s turn waited 10 minutes`,
            ).pipe(
              Effect.ignore({
                log: "Warn",
                message: "session engine: note launch words failed; skipped",
              }),
            );
          }
        }).pipe(
          Effect.mapError((error) =>
            error._tag === "SealantPlatformError" || isEngineRefusal(error)
              ? error
              : handOverFailed(
                  "failed",
                  `The conversation could not be handed over: ${error.message}`,
                  error,
                ),
          ),
          Effect.ensuring(
            Effect.suspend(() => {
              // The fold held while the hand-over ran: now it reads the processes as they are, so a
              // hand-over that left no process running settles here, once.
              return reconcileSession(agentProcess.sessionId, { sweep: false }).pipe(
                catchUnlessInterrupted((cause) =>
                  Effect.logWarning(
                    "session engine: the session was not reconciled after a hand-over",
                  ).pipe(
                    Effect.annotateLogs({
                      sessionId: agentProcess.sessionId,
                      cause: Cause.pretty(cause),
                    }),
                  ),
                ),
              );
            }),
          ),
        ),
      );

    return ConversationHandOvers.of({ launchConversation, handOverConversation });
  });
  static readonly layerNoDeps: Layer.Layer<
    ConversationHandOvers,
    never,
    | LaunchGating
    | RetainedLaunches
    | SealantPlatformServices
    | ProtocolHost
    | SessionWords
    | ExecutorEnds
    | SteeringRefusals
    | ConversationWaits
    | SessionLiveness
    | ProcessExits
    | SessionReconciles
    | AgentEnds
    | SessionsRepo
    | ConversationDispatchRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ConversationHandOvers,
    never,
    | ProtocolHost
    | ProtocolTurns
    | WorkspaceCaller
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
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
    | SessionRunsRepo
    | SessionPagesRepo
    | ServiceObservationsRepo
    | ServiceHost
    | WorktreeChangesRepo
    | WorktreeReads
    | CheckpointsRepo
    | MendKeys
    | AgentBridge
    | WorkspaceGitHooks
    | EventPublisher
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
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | ExecutorRetirementsRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | SessionRollbacksRepo
    | CaptureRetentionRepo
    | SessionListsRepo
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | SessionCaptureDrainsRepo
    | SessionCaptureObservationsRepo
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
          ProcessExits.layer,
          AgentEnds.layer,
          RetainedLaunches.layer,
          LaunchGating.layer,
          SessionLiveness.layer,
          SteeringRefusals.layer,
          ConversationWaits.layer,
          ExecutorEnds.layer,
          SessionReconciles.layer,
          SessionWords.layer,
        ),
      ),
    ),
  );
}
