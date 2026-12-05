import {
  SessionProcessesRepo,
  SessionsRepo,
  SessionRunsRepo,
  ProjectsRepo,
  SessionHistoryRepo,
  HarnessLayoutsRepo,
  AgentConversationRepo,
  OrganizationsRepo,
  type SessionNotFoundError,
  type ProjectNotFoundError,
  type OrganizationSettingsRepo,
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
} from "@mend/db";
import { SessionId, type AgentTurnId } from "@mend/domain";
import {
  type SessionProcess,
  canSteerSession,
  sharesControl,
  canSeeProject,
  type Session,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  SealantPlatformError,
  forkSealantBackground,
  SealantClient,
  PersonLayoutPlatform,
  type WorkspaceRef,
} from "@mend/sealant";
import type {
  DeploymentConfig,
  DotfilesStore,
  SourcePolicy,
  SecretCipher,
  MendKeys,
  AgentBridge,
} from "@mend/store";
import { Effect, Cause, Clock, Context, Layer, type Scope } from "effect";

import type { AccessPolicyStore } from "../../access-policy.ts";
import type { CaptureRuntime, CaptureDrainPolicy } from "../../capture-runtime.ts";
import { isConversationHarness, isForeignReasoningRefusal } from "../../conversation-home.ts";
import { handOverFailed } from "../../conversation-steps.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import type { Continuation } from "../../end-ownership.ts";
import type { ForwardAdapter } from "../../forward.ts";
import {
  layoutRefused,
  isAuthenticationFailure,
  type HarnessLayoutConfig,
} from "../../harness-layout-steps.ts";
import type { HarnessStateIOError, HarnessStateCommandError } from "../../harness-state.ts";
import { LAUNCH_UNDER_WAY_WORDS } from "../../launch-gate.ts";
import {
  type ProtocolSharedControl,
  type HandOverCheck,
  type ProtocolHostHooks,
  type RehydrateProtocolProcessInput,
  ProtocolHost,
  type ProtocolPipe,
} from "../../protocol-host.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import type { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import type { SessionSocketHost } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { ConversationWaits } from "../conversation-state/conversation-waits.ts";
import { SessionLiveness } from "../conversation-state/session-liveness.ts";
import { SteeringRefusals } from "../conversation-state/steering-refusals.ts";
import { TurnBoundaries } from "../conversation-state/turn-boundaries.ts";
import { AgentEnds } from "../drains/agent-ends.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import type { SessionNotLiveError } from "../errors.ts";
import { Checkpoints } from "../executors/checkpoints.ts";
import { ExecutorEnds } from "../executors/executor-ends.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { ConversationStarts } from "../provisioning/conversation-start.ts";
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
import { SessionAgentAccess } from "../workspace-services/session-agent-access.ts";
import { TerminalTurns } from "../workspace-services/terminal-turns.ts";
import { LaunchGating } from "./gate.ts";
import { LaunchHooksLink } from "./hooks-link.ts";
import {
  type ConversationStart,
  type RetainedLaunch,
  agentLaunch,
  causeWords,
  conversationStartOf,
} from "./launch-plan.ts";
import { RetainedLaunches } from "./retained-launch.ts";

/** How long a hand-over to a sender that failed after its stop is not tried again (review 2, P3-3). */
const HAND_OVER_BACKOFF_MS = 60_000;

/** A steerer's refusal, in a steerer's words ("Connect Claude to steer this session."). */
const steerWords = (message: string) =>
  message.replace("to start a session here.", "to steer this session.");

/** A conversation handed over to a new process: its input rehydrated, its protocol hooks, and its relaunch. */
export interface HandOversShape {
  readonly rehydrateInputOf: (
    protocolProcess: SessionProcess,
    pipe: ProtocolPipe,
  ) => Effect.Effect<
    {
      process: SessionProcess;
      pipe: ProtocolPipe;
      cwd: string;
      claudePlanFile:
        | ((filePath: string, blockedPath: string) => Effect.Effect<boolean>)
        | undefined;
      model: string | undefined;
      effort: "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | undefined;
      permissionMode: "bypass" | "ask";
      hooks: ProtocolHostHooks;
      launchedWithLoginOf: string | null;
      runsAs: string | null;
    },
    SessionNotFoundError | LaunchRefusedError
  >;
  /** The engine-side observations a protocol adapter reports back; both launch paths and rehydrate share them. */
  readonly protocolHooksFor: (agentProcess: SessionProcess, fresh?: boolean) => ProtocolHostHooks;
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
  >;
}

/** A conversation handed over to a new process: its input rehydrated, its protocol hooks, and its relaunch. */
export class HandOvers extends Context.Service<HandOvers, HandOversShape>()(
  "@mend/sessions/engine/launches/HandOvers",
) {
  static readonly make: Effect.Effect<
    HandOversShape,
    never,
    | LaunchHooksLink
    | LaunchGating
    | RetainedLaunches
    | Scope.Scope
    | SealantClient
    | AgentConversationRepo
    | ProtocolHost
    | SessionsRepo
    | SessionRunsRepo
    | SessionProcessesRepo
    | ProjectsRepo
    | SessionHistoryRepo
    | OrganizationsRepo
    | HarnessLayoutsRepo
    | PersonLayoutPlatform
    | SessionPrincipals
    | SessionWords
    | ExecutorIdentity
    | Checkpoints
    | ExecutorLayouts
    | ExecutorEnds
    | ConversationStarts
    | SteeringRefusals
    | ConversationWaits
    | SessionLiveness
    | TurnBoundaries
    | ProcessExits
    | TerminalTurns
    | SessionAgentAccess
    | SessionReconciles
    | AgentEnds
  > = Effect.gen(function* () {
    const { gatedLaunch } = yield* LaunchGating;
    const { launchInRetainedWorkspace } = yield* RetainedLaunches;
    const scope = yield* Effect.scope;
    const sealant = yield* SealantClient;
    const conversations = yield* AgentConversationRepo;
    const protocolHost = yield* ProtocolHost;
    const sessions = yield* SessionsRepo;
    const sessionRuns = yield* SessionRunsRepo;
    const processes = yield* SessionProcessesRepo;
    const projects = yield* ProjectsRepo;
    const history = yield* SessionHistoryRepo;
    const organizations = yield* OrganizationsRepo;

    // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
    // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
    // reads one row here and runs as before.
    const harnessLayouts = yield* HarnessLayoutsRepo;
    const personPlatform = yield* PersonLayoutPlatform;
    const { capture } = yield* SessionPrincipals;
    const { noteLaunchWords } = yield* SessionWords;
    const { executorLaunchIdOf } = yield* ExecutorIdentity;
    const { refreshChangeHead } = yield* Checkpoints;
    const { requireReplacementSender, layoutSteps } = yield* ExecutorLayouts;
    const { endOwnership, memoryLimitHitOf } = yield* ExecutorEnds;
    const { claudePlanFileFor } = yield* ConversationStarts;
    const {
      OWNERS_PROCESS_ONLY,
      STEERED_AFTER_SHARING_OFF,
      activeLogins,
      steeringRefusal,
      reloginAfterFailure,
      sayForeignReasoning,
    } = yield* SteeringRefusals;
    const { recordConversationWait, namesFor } = yield* ConversationWaits;
    const { failedHandOvers } = yield* SessionLiveness;
    const { sealSessionOrigin, sealTurnBoundary } = yield* TurnBoundaries;
    const { closeProcessPty } = yield* ProcessExits;
    const { restoreNotesOf } = yield* TerminalTurns;
    const { launchLoginOfProcess } = yield* SessionAgentAccess;
    const { reconcileSession } = yield* SessionReconciles;
    const { endAgentProcess, finishAgentProcess } = yield* AgentEnds;

    /**
     * Shared steering for an agent process that runs as a person (docs/adr/0016, decision 6):
     * every queued turn runs as its sender, Mend's own as the owner. A turn of the person the
     * process runs as is sent to it; another sender's turn, or any turn once shared control
     * asks for the neutral context of a conversation not moved yet, hands the conversation to a
     * new process once this one's own work has finished. Same-person turns pay nothing more.
     */
    const sharedControlFor = (agentProcess: SessionProcess): ProtocolSharedControl | undefined => {
      const runsAs = agentProcess.runsAs;
      if (!isConversationHarness(agentProcess.harness)) return undefined;
      if (runsAs === null) {
        // A process whose person is not recorded: in a person-layout executor it can only be
        // its owner's, started before steering, and only its owner sends turns to it until it
        // restarts; never someone else's turn on the owner's login (review of mend#572, P1-1).
        // Elsewhere (a shared executor, the flag off) nothing changes.
        return layoutSteps.personPossible()
          ? {
              decide: (turn) =>
                Effect.gen(function* () {
                  const session = yield* sessions.byId(turn.sessionId);
                  if (turn.author === null || turn.author === session.ownerUserId) {
                    return { kind: "send" } as const;
                  }
                  const launchId = yield* executorLaunchIdOf(
                    session,
                    agentProcess.sealantWorkspaceId,
                  );
                  return (launchId === null && capture !== null) ||
                    (yield* layoutSteps.layoutOfLaunch(launchId)) === "person"
                    ? ({ kind: "refuse", words: OWNERS_PROCESS_ONLY } as const)
                    : ({ kind: "send" } as const);
                }).pipe(
                  Effect.catchTag("SessionNotFoundError", () =>
                    Effect.succeed({ kind: "send" } as const),
                  ),
                ),
              waiting: () => Effect.void,
              handOver: () => Effect.void,
            }
          : undefined;
      }
      return {
        decide: (turn) =>
          Effect.gen(function* () {
            const session = yield* sessions.byId(turn.sessionId);
            const owner = session.ownerUserId;
            if (owner === null) return { kind: "send" } as const;
            const sender = turn.author ?? owner;
            // Shared control turned off, or taken back from this sender, while the turn
            // waited (docs/adr/0026, decision 7).
            if (!canSteerSession(session, sender)) {
              return { kind: "refuse", words: STEERED_AFTER_SHARING_OFF } as const;
            }
            const moved = (yield* harnessLayouts.sharedConversationOf(session.id)) !== null;
            if (sender === runsAs && (moved || !sharesControl(session))) {
              return { kind: "send" } as const;
            }
            return { kind: "hand-over", sender } as const;
          }).pipe(
            Effect.catchTag("SessionNotFoundError", () =>
              Effect.succeed({ kind: "send" } as const),
            ),
          ),
        waiting: (wait) => recordConversationWait(wait, agentProcess.sessionId),
        handOver: (sender, turnId, check) =>
          handOverConversation(agentProcess, sender, turnId, check),
      };
    };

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
            Effect.catchCause((cause) =>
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
          yield* sealant.workspaceStatus(agentProcess.sealantWorkspaceId);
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
          if (sender !== agentProcess.runsAs) {
            activeLogins.delete(
              `${sender}\u0000${session.harness === "claude" ? "claude" : "codex"}`,
            );
            const refused = yield* steeringRefusal(session, sender);
            if (refused !== null) {
              return yield* new LaunchRefusedError({ reason: "person-login", message: refused });
            }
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
                    const dropQueue = conversations.cancelOpenForProcess(agentProcess.id);
                    if (previous === null) {
                      yield* dropQueue;
                    } else {
                      yield* launchConversation(session.id, next, workspace, {
                        sender: previous,
                        stop: Effect.void,
                        replacing: null,
                      }).pipe(
                        Effect.catchCause((cause) =>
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
                Effect.catchCause((cause) =>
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

    /** The engine-side observations a protocol adapter reports back; both launch paths and rehydrate share them. */
    const protocolHooksFor = (agentProcess: SessionProcess, fresh = false): ProtocolHostHooks => {
      const ordinaryControl = sharedControlFor(agentProcess);
      const sharedControl: ProtocolSharedControl = {
        decide: (turn) =>
          Effect.gen(function* () {
            const fork = yield* history.fork(turn.sessionId);
            const binding = yield* history.nativeBinding?.(turn.sessionId) ?? Effect.succeed(null);
            if (fork !== null && binding === null) {
              const session = yield* sessions.byId(turn.sessionId).pipe(Effect.orDie);
              const sender = turn.author ?? session.ownerUserId;
              if (sender === null || !isConversationHarness(session.harness))
                return { kind: "refuse", words: "This fork has no supported provider identity." };
              if (fork.operation.progress.kind !== "complete")
                return {
                  kind: "refuse",
                  words:
                    "This fork has not bound its native conversation. Retry its preparation before sending.",
                };
              if (
                sender !== session.ownerUserId &&
                (!canSteerSession(session, sender) ||
                  capture === null ||
                  agentProcess.runsAs === null)
              )
                return {
                  kind: "refuse",
                  words: "This fork can only use its owner's login in this environment.",
                };
              const project = yield* projects.byId(session.projectId).pipe(Effect.orDie);
              const member = yield* organizations.membershipIn(project.organizationId, sender);
              if (
                member === null ||
                !canSeeProject(project, {
                  userId: sender,
                  organizationId: member.organization.id,
                  role: member.role,
                })
              )
                return {
                  kind: "refuse",
                  words: "This account can no longer access the fork's project.",
                };
              if ((yield* personPlatform.loginOf(sender, session.harness))._tag !== "active")
                return {
                  kind: "refuse",
                  words: "Connect and select your own provider login before sending to this fork.",
                };
            }
            return ordinaryControl === undefined
              ? { kind: "send" }
              : yield* ordinaryControl.decide(turn);
          }),
        waiting: (wait) => ordinaryControl?.waiting(wait) ?? Effect.void,
        handOver: (sender, turnId, check) =>
          ordinaryControl?.handOver(sender, turnId, check) ?? Effect.void,
      };
      return {
        ...(sharedControl === undefined ? {} : { sharedControl }),
        beforeDispatch: () => sealSessionOrigin(agentProcess, fresh),
        onSessionReady: (providerSessionId) =>
          Effect.gen(function* () {
            const fork = yield* history.fork(agentProcess.sessionId);
            const binding = yield* (
              history.nativeBinding?.(agentProcess.sessionId) ?? Effect.succeed(null)
            );
            if (
              fork !== null &&
              binding === null &&
              !(yield* history.bindNative(agentProcess.sessionId, providerSessionId))
            )
              yield* Effect.die(
                new Error(
                  "The native fork identity conflicts with its durable receipt. Recovery is required.",
                ),
              );
          }),
        restoreNotes: (turn) => restoreNotesOf(turn),
        replaceSelection: (sender, turn, check) =>
          handOverConversation(agentProcess, sender, turn.id, check),
        onRequestChanged: (changedSessionId) =>
          reconcileSession(changedSessionId, { sweep: false }).pipe(
            Effect.catchTag("SessionNotFoundError", () => Effect.void),
            Effect.asVoid,
          ),
        onTurnCompleted: (turn, native) =>
          Effect.gen(function* () {
            // A turn refused for its login, in a person executor: its person's logins are
            // written into their home once more (docs/adr/0016, decision 5), off the turn's path.
            if (
              layoutSteps.personPossible() &&
              turn.status === "failed" &&
              isAuthenticationFailure(turn.error)
            ) {
              yield* reloginAfterFailure(agentProcess).pipe(forkSealantBackground(scope));
            }
            // A provider that refused reasoning another account made (decision 6): the turn
            // fails with the reason and who can continue; nothing is retried.
            if (
              layoutSteps.personPossible() &&
              turn.status === "failed" &&
              isForeignReasoningRefusal(turn.error)
            ) {
              yield* sayForeignReasoning(turn, agentProcess).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("session engine: a refused turn's words were not set").pipe(
                    Effect.annotateLogs({ turnId: turn.id, cause: Cause.pretty(cause) }),
                  ),
                ),
              );
            }
            // A command the agent ran may have been stopped at the workspace's memory limit:
            // said under this turn, off the turn's path.
            yield* memoryLimitHitOf(agentProcess, "process").pipe(
              Effect.flatMap((hit) =>
                hit === null
                  ? Effect.void
                  : conversations.setTurnMemoryLimit(turn.id, hit).pipe(
                      Effect.ignore({
                        log: "Warn",
                        message: "session engine: set turn memory limit failed; skipped",
                      }),
                    ),
              ),
              forkSealantBackground(scope),
            );
            const currentSession = yield* sessions.byId(turn.sessionId);
            const run =
              agentProcess.sealantRunId === null
                ? null
                : yield* sessionRuns.bySealantRunId(agentProcess.sealantRunId);
            yield* sealTurnBoundary(currentSession, agentProcess, turn, native, {
              sealantRunId: agentProcess.sealantRunId,
              sequence: run?.lastSeenSequence ?? 0n,
            });
            yield* refreshChangeHead(currentSession).pipe(
              Effect.ignore({
                log: "Warn",
                message: "session engine: refresh change head failed; skipped",
              }),
            );
          }).pipe(Effect.catchTag("SessionNotFoundError", () => Effect.void)),
      };
    };

    const rehydrateInputOf = Effect.fnUntraced(function* (
      protocolProcess: SessionProcess,
      pipe: RehydrateProtocolProcessInput["pipe"],
    ) {
      yield* requireReplacementSender(
        yield* sessions.byId(protocolProcess.sessionId),
        protocolProcess.runsAs ?? (yield* launchLoginOfProcess(protocolProcess)),
      ).pipe(Effect.mapError((error) => layoutRefused(error.message)));
      const options = protocolProcess.protocolOptions;
      return {
        process: protocolProcess,
        pipe,
        cwd: "/workspace/repo",
        claudePlanFile: yield* claudePlanFileFor(protocolProcess),
        model: options?.model ?? undefined,
        effort: options?.effort ?? undefined,
        permissionMode: options?.permissionMode ?? "bypass",
        hooks: protocolHooksFor(protocolProcess),
        launchedWithLoginOf: yield* launchLoginOfProcess(protocolProcess),
        runsAs: protocolProcess.runsAs,
      } satisfies RehydrateProtocolProcessInput;
    });

    // The launches reach this through the link (`LaunchHooksLink`), bound once it exists.
    const hooksLink = yield* LaunchHooksLink;
    yield* hooksLink.bindProtocolHooks(protocolHooksFor);
    return HandOvers.of({ rehydrateInputOf, protocolHooksFor, launchConversation });
  });
  static readonly layerNoDeps: Layer.Layer<
    HandOvers,
    never,
    | LaunchHooksLink
    | LaunchGating
    | RetainedLaunches
    | SealantClient
    | AgentConversationRepo
    | ProtocolHost
    | SessionsRepo
    | SessionRunsRepo
    | SessionProcessesRepo
    | ProjectsRepo
    | SessionHistoryRepo
    | OrganizationsRepo
    | HarnessLayoutsRepo
    | PersonLayoutPlatform
    | SessionPrincipals
    | SessionWords
    | ExecutorIdentity
    | Checkpoints
    | ExecutorLayouts
    | ExecutorEnds
    | ConversationStarts
    | SteeringRefusals
    | ConversationWaits
    | SessionLiveness
    | TurnBoundaries
    | ProcessExits
    | TerminalTurns
    | SessionAgentAccess
    | SessionReconciles
    | AgentEnds
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    HandOvers,
    never,
    | SealantClient
    | AgentConversationRepo
    | ProtocolHost
    | SessionsRepo
    | SessionRunsRepo
    | SessionProcessesRepo
    | ProjectsRepo
    | SessionHistoryRepo
    | OrganizationsRepo
    | HarnessLayoutsRepo
    | PersonLayoutPlatform
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | UserGitAuthorRepo
    | HarnessLayoutConfig
    | ResourceStatusReads
    | CaptureDrainPolicy
    | BoatKeysRepo
    | UserDotfilesRepo
    | DotfilesStore
    | DotfilesCloner
    | SkillsRepo
    | PiProfilesRepo
    | AgentMemoryRepo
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
    | ResourceRuntime
    | HotWorkspacesRepo
    | SetupRunsRepo
    | ServiceForwardsRepo
    | SessionRepository
    | SessionPagesRepo
    | ServiceObservationsRepo
    | PreviewsRepo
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
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          LaunchHooksLink.layer,
          ExecutorLayouts.layer,
          ExecutorIdentity.layer,
          SessionPrincipals.layer,
          SteeringRefusals.layer,
          ConversationWaits.layer,
          ProcessExits.layer,
          AgentEnds.layer,
          RetainedLaunches.layer,
          LaunchGating.layer,
          SessionLiveness.layer,
          ExecutorEnds.layer,
          SessionReconciles.layer,
          SessionWords.layer,
          TurnBoundaries.layer,
          TerminalTurns.layer,
          Checkpoints.layer,
          SessionAgentAccess.layer,
          ConversationStarts.layer,
        ),
      ),
    ),
  );
}
