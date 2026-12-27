import {
  SessionProcessesRepo,
  SessionProcessObservationsRepo,
  SessionsRepo,
  ProjectRepositories,
  ProjectsRepo,
  SharedConversationsRepo,
  type SessionNotFoundError,
  type ProjectNotFoundError,
  type OrganizationSettingsRepo,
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
  type OrganizationMembersRepo,
  type PreviewControlsRepo,
  type HarnessLayoutsRepo,
  type LinuxIdentitiesRepo,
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
  SessionControlEventsRepo,
} from "@mend/db";
import { SessionProcessId, SessionId } from "@mend/domain";
import {
  isLiveProcess,
  type Session,
  type SessionProcess,
  type LaunchStart,
  isLiveAgentProcess,
  currentAgentProcess,
  MODE_SWITCH_HARNESSES,
  AgentWait,
  terminalHoldOf,
  TERMINAL_HOOK_HARNESSES,
  agentProcessesOf,
  type ProtocolHarnessUnsupportedError,
  type HistoryAdmissionRefusedError,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  type SealantPlatformError,
  type PersonLayoutPlatform,
  type SealantPlatformServices,
} from "@mend/sealant";
import {
  processStatePathOf,
  type DeploymentConfig,
  type SecretCipher,
  type SourcePolicy,
  type MendKeys,
  type AgentBridge,
  type DotfilesStore,
} from "@mend/store";
import { catchUnlessInterrupted } from "@mend/telemetry";
import { Effect, Duration, Cause, Clock, Context, Layer } from "effect";

import type { AccessPolicyStore } from "../../access-policy.ts";
import type { CaptureRuntime, CaptureDrainPolicy } from "../../capture-runtime.ts";
import type { DotfilesResolveError, DotfilesCloner } from "../../dotfiles.ts";
import type { ForwardAdapter } from "../../forward.ts";
import type { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import {
  readHarnessStateManifest,
  type HarnessStateIOError,
  type HarnessStateCommandError,
  type HarnessStateNotFoundError,
  type HarnessStateInvalidError,
} from "../../harness-state.ts";
import type { WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import { ProtocolHost } from "../../protocol-host.ts";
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
import { SessionLiveness } from "../conversation-state/session-liveness.ts";
import { TurnBoundaries } from "../conversation-state/turn-boundaries.ts";
import { AgentEnds } from "../drains/agent-ends.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import {
  LegacyBenchReadOnlyError,
  ModeSwitchUnsupportedError,
  type SessionLaunchSetupError,
  type SessionNotLiveError,
} from "../errors.ts";
import { ExecutorEnds } from "../executors/executor-ends.ts";
import { Harvests } from "../executors/harvests.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { SessionPrincipals } from "../principals.ts";
import { type TakenAhead, TakenAheadRef } from "../provisioning/conversation-start.ts";
import { ModeSwitchFailedError, launchUnderWayError, type EngineRefusal } from "../refusals.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import { isLegacyBench } from "../workspace-services.ts";
import { ProcessExits } from "../workspace-services/process-exits.ts";
import { TerminalTurns } from "../workspace-services/terminal-turns.ts";
import { ProtocolLaunches } from "./protocol-launch.ts";
import { SwitchEndings, conversationEndedMeanwhile } from "./switch-endings.ts";

/**
 * Only a report that changes the agent's wait spends from this bound: a burst of no-op reports
 * (one `PostToolUse` per tool call, subagents included) never starves the `PermissionRequest` or
 * `Stop` after it. Every write, event, push and Slack edit comes from a counted report.
 */
export const AGENT_WAIT_CHANGES_PER_MINUTE = 60;

/**
 * A report reads the wait, then moves it only while the row still holds what it read. Each lost
 * move is another writer's change landing in between, so a report is read again a few times and
 * then counts as overtaken by those changes.
 */
export const AGENT_WAIT_MOVE_ATTEMPTS = 3;

/**
 * How long after a terminal agent's `Stop` its transcript is read again (SLNT-1235): the harness
 * may write the turn's last line just after the hook runs, and a turn is landed only once whole.
 */
export const TERMINAL_INGEST_SETTLE = Duration.seconds(3);

/**
 * The harnesses whose terminal turns Mend reads into the conversation, types messages into and
 * returns to a conversation on its own: the ones whose hooks report their waits. Antigravity
 * switches modes but has none.
 */
export const TERMINAL_TRANSCRIPT_HARNESSES: ReadonlySet<string> = TERMINAL_HOOK_HARNESSES;

/**
 * How long a session taken over in a terminal waits, once no terminal is open on it, before it
 * goes back to being a conversation (SLNT-1235). Long enough that a dropped connection the CLI
 * opens again, or a detach and a quick `mend attach`, never restarts the agent; short enough that
 * a person who closed the terminal and opened the web finds the composer back within a minute.
 */
export const TERMINAL_RETURN_GRACE = Duration.seconds(45);

/**
 * Whether the session was a conversation before this terminal agent took it over (SLNT-1235): the
 * agent before it ran as one. A session started in a terminal is never moved behind anyone's back.
 */
const tookOverConversation = (rows: ReadonlyArray<SessionProcess>, agent: SessionProcess) => {
  const agents = agentProcessesOf(rows);
  const at = agents.findIndex((row) => row.id === agent.id);
  return at > 0 && agents[at - 1]?.kind === "agent-protocol";
};

/** A session switched between its terminal and its conversation, and back to its conversation once its terminal closes. */
export interface ModeSwitchesShape {
  readonly returnLater: (processId: SessionProcessId) => Effect.Effect<void>;
  /**
   * A session taken over in a terminal goes back to being a conversation once no terminal is
   * open on it (SLNT-1235): only past the grace, only at a turn boundary, never while the
   * agent asks something in the terminal, and only for a session that was a conversation
   * before the takeover. A turn still running is waited for (`returnsPending`), never ended.
   * Words typed there and not sent are lost with the TUI; the conversation says so.
   */
  readonly returnToConversation: (
    processId: SessionProcessId,
  ) => Effect.Effect<
    void,
    | SessionNotFoundError
    | SealantPlatformError
    | LegacyBenchReadOnlyError
    | ModeSwitchUnsupportedError
    | ProtocolHarnessUnsupportedError
    | EngineRefusal
    | ProjectNotFoundError
    | HarnessStateIOError
    | HarnessStateCommandError
    | HarnessStateNotFoundError
    | HarnessStateInvalidError
    | DotfilesResolveError
    | SessionLaunchSetupError
    | SessionNotLiveError
    | HistoryAdmissionRefusedError
  >;
  /**
   * Cross-mode pickup: one live agent process at a time, the provider
   * session id the durable identity. Ends the other-mode agent gracefully
   * (harvesting synchronously — the relaunch needs the provider id and
   * transcript now), backfills PTY-era history for protocol pickups, and
   * continues the same conversation in the requested mode.
   */
  readonly switchMode: (
    sessionId: SessionId,
    to: "protocol" | "pty",
    start: LaunchStart,
    author: string | null,
  ) => Effect.Effect<
    Session,
    | SessionNotFoundError
    | SealantPlatformError
    | LegacyBenchReadOnlyError
    | ModeSwitchUnsupportedError
    | ProtocolHarnessUnsupportedError
    | EngineRefusal
    | ProjectNotFoundError
    | HarnessStateIOError
    | HarnessStateCommandError
    | HarnessStateNotFoundError
    | HarnessStateInvalidError
    | DotfilesResolveError
    | SessionLaunchSetupError
    | SessionNotLiveError
    | HistoryAdmissionRefusedError
  >;
}

/** A session switched between its terminal and its conversation, and back to its conversation once its terminal closes. */
export class ModeSwitches extends Context.Service<ModeSwitches, ModeSwitchesShape>()(
  "@mend/sessions/engine/launches/ModeSwitches",
) {
  static readonly make: Effect.Effect<
    ModeSwitchesShape,
    never,
    | SessionControlEventsRepo
    | ProtocolLaunches
    | SessionPrincipals
    | SessionGates
    | ExecutorEnds
    | Harvests
    | ConversationWaits
    | SessionLiveness
    | TurnBoundaries
    | ProcessExits
    | TerminalTurns
    | SessionReconciles
    | AgentEnds
    | SwitchEndings
    | SharedConversationsRepo
    | SessionsRepo
    | ProjectRepositories
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    const { launchProtocol, resumeSession } = yield* ProtocolLaunches;

    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const sessions = yield* SessionsRepo;
    const processes = yield* SessionProcessesRepo;
    const sessionProcessObservations = yield* SessionProcessObservationsRepo;
    const projectRepositories = yield* ProjectRepositories;

    // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
    // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
    // reads one row here and runs as before.
    const harnessLayouts = yield* SharedConversationsRepo;
    const { owned, detach } = yield* SessionPrincipals;
    const { refuseIfStoppedDuringLaunch } = yield* SessionGates;
    const { endOwnership } = yield* ExecutorEnds;
    const { flushBeforeHarvest, harvestOrFail } = yield* Harvests;
    const { letGoForSwitch } = yield* ConversationWaits;
    const { probeConversation, sharedConversationIn } = yield* SessionLiveness;
    const { backfillNativeHistory } = yield* TurnBoundaries;
    const { closeProcessPty } = yield* ProcessExits;
    const {
      terminalClients,
      returnsPending,
      terminalClosedAt,
      terminalTypedAt,
      ingestTerminalTurns,
    } = yield* TerminalTurns;
    const controlEvents = yield* SessionControlEventsRepo;
    const { reconcileSession } = yield* SessionReconciles;
    const { endAgentProcess } = yield* AgentEnds;
    const { endForSwitch, conversationNotClosed, conversationAfterNoTerminal } =
      yield* SwitchEndings;

    /**
     * Cross-mode pickup: one live agent process at a time, the provider
     * session id the durable identity. Ends the other-mode agent gracefully
     * (harvesting synchronously — the relaunch needs the provider id and
     * transcript now), backfills PTY-era history for protocol pickups, and
     * continues the same conversation in the requested mode.
     */
    const switchMode = Effect.fn("SessionEngine.switchMode")(function* (
      sessionId: SessionId,
      to: "protocol" | "pty",
      start: LaunchStart,
      author: string | null,
    ) {
      for (;;) {
        const session = yield* sessions.byId(sessionId);
        if (isLegacyBench(session)) {
          return yield* new LegacyBenchReadOnlyError({ sessionId });
        }
        if (!MODE_SWITCH_HARNESSES.has(session.harness)) {
          return yield* new ModeSwitchUnsupportedError({
            sessionId,
            harness: session.harness,
            to,
          });
        }
        const rows = yield* processes.listForSession(sessionId);
        const liveAgents = rows.filter(isLiveAgentProcess);
        const wantedKind = to === "protocol" ? "agent-protocol" : "agent-pty";
        if (liveAgents.some((agent) => agent.kind === wantedKind)) {
          return session;
        }
        const conversation =
          to === "pty"
            ? (liveAgents.find((agent) => agent.kind === "agent-protocol") ?? null)
            : null;
        const ahead: TakenAhead = { sessionId, fence: null };
        const switched = yield* endOwnership
          .continueFrom(
            liveAgents,
            rows.map((row) => row.id),
            (continuation) => {
              const step: SwitchStep = { session, start, ahead, continuation };
              return (
                conversation === null
                  ? switchModeEnding(step, to, author, liveAgents, rows)
                  : switchConversationToTerminal(
                      step,
                      conversation,
                      liveAgents.filter((agent) => agent.id !== conversation.id),
                    )
              ).pipe(
                Effect.provideService(TakenAheadRef, ahead),
                Effect.ensuring(
                  Effect.suspend(() => {
                    const fence = ahead.fence;
                    if (fence === null) return Effect.void;
                    ahead.fence = null;
                    return harnessLayouts.releaseConversation(sessionId, { fence });
                  }),
                ),
              );
            },
          )
          .pipe(
            Effect.ensuring(
              reconcileSession(sessionId, { sweep: false }).pipe(
                catchUnlessInterrupted((cause) =>
                  Effect.logWarning(
                    "session engine: the session was not reconciled after a mode switch",
                  ).pipe(Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) })),
                ),
              ),
            ),
          );
        if (switched.kind === "ending") {
          yield* switched.ended;
          continue;
        }
        if (switched.kind === "held") {
          return yield* launchUnderWayError();
        }
        return switched.value;
      }
    });

    const switchConversationToTerminal = Effect.fn("SessionEngine.switchConversationToTerminal")(
      function* (
        step: SwitchStep,
        conversation: SessionProcess,
        others: ReadonlyArray<SessionProcess>,
      ) {
        const { session, start, continuation } = step;
        const probe = yield* probeConversation(session, conversation);
        yield* refuseIfStoppedDuringLaunch(session.id);
        const shared = yield* sharedConversationIn(session.id, [conversation, ...others]);
        // The conversation ends last: from its recorded end on, whatever fails starts it again.
        for (const agent of others) yield* endForSwitch(step, agent, "pty", shared);
        yield* letGoForSwitch(step, conversation, "pty", shared);
        if (
          conversation.sealantSessionId !== null &&
          !(yield* closeProcessPty(conversation.sealantWorkspaceId, conversation.sealantSessionId))
        ) {
          return yield* conversationNotClosed(step, conversation);
        }
        return yield* Effect.gen(function* () {
          const recorded = yield* endAgentProcess(
            conversation,
            { how: "stopped", exitCode: null, outcome: "stopped", summary: "switched to pty" },
            continuation,
          );
          if (recorded !== "recorded") {
            yield* refuseIfStoppedDuringLaunch(session.id);
            return yield* conversationEndedMeanwhile();
          }
          return yield* terminalFromSaved(
            session,
            conversation,
            probe.providerSessionId,
            start,
            conversation.sealantWorkspaceId === session.sealantWorkspaceId,
          );
        }).pipe(
          // The conversation was stopped above, so it starts again whatever stopped the terminal;
          // an interrupt, the switch being stopped, passes through.
          catchUnlessInterrupted((cause) =>
            conversationAfterNoTerminal(step, conversation, probe.providerSessionId, cause),
          ),
        );
      },
    );

    const terminalFromSaved = Effect.fnUntraced(function* (
      session: Session,
      conversation: SessionProcess,
      providerSessionId: string,
      start: LaunchStart,
      retainedWorkspace: boolean,
    ) {
      yield* refuseIfStoppedDuringLaunch(session.id);
      const captureReady = yield* flushBeforeHarvest(
        session,
        conversation.sealantWorkspaceId,
        "mode switch harvest",
      );
      if (!captureReady) {
        return yield* new ModeSwitchFailedError({
          reason: "capture-incomplete",
          message: "the conversation's last state was not captured",
        });
      }
      yield* harvestOrFail(conversation, providerSessionId);
      const repository = yield* projectRepositories.firstOf(session.projectId);
      const stateDir = processStatePathOf(repository.storePath, session.id, conversation.id);
      const manifest = yield* readHarnessStateManifest(stateDir, session.id);
      if (
        manifest.harness !== (conversation.harness ?? session.harness) ||
        manifest.providerSessionId !== providerSessionId
      ) {
        return yield* new ModeSwitchFailedError({
          reason: "state-changed",
          message: `the saved conversation is ${manifest.providerSessionId ?? "none"}, not ${providerSessionId}`,
        });
      }
      yield* refuseIfStoppedDuringLaunch(session.id);
      const resumed = yield* resumeSession(session.id, null, false, {
        saved: { kind: "harvested", state: { stateDir, manifest } },
        retainedWorkspace,
        permissionOverride: start.permissionMode,
      });
      yield* awaitTerminalAt(session.id);
      return resumed;
    });

    const switchModeEnding = Effect.fn("SessionEngine.switchModeEnding")(function* (
      step: SwitchStep,
      to: "protocol" | "pty",
      author: string | null,
      liveAgents: ReadonlyArray<SessionProcess>,
      rows: ReadonlyArray<SessionProcess>,
    ) {
      const { session, start } = step;
      const sessionId = session.id;
      const shared = yield* sharedConversationIn(sessionId, liveAgents);
      // Graceful takeover: end the other-mode agents. endAgentProcess records
      // without the sweep tail, so the workspace stays leased across the gap.
      let handedOver: SessionProcess | null = null;
      for (const agent of liveAgents) {
        handedOver = (yield* endForSwitch(step, agent, to, shared)) ?? handedOver;
      }
      const sourceAgent = handedOver ?? currentAgentProcess(rows);
      const retainedWorkspace =
        handedOver !== null && handedOver.sealantWorkspaceId === session.sealantWorkspaceId;
      if (to === "protocol") {
        // History lands before the opening protocol turn, so the phone's
        // first render is already the full conversation.
        yield* backfillNativeHistory(session, sourceAgent).pipe(
          catchUnlessInterrupted((cause) =>
            Effect.logWarning("session engine: native backfill failed").pipe(
              Effect.annotateLogs({ sessionId, cause: String(cause) }),
            ),
          ),
        );
        // The agent it ended held the session's workspace: its successor starts in it, never in
        // a fresh one. A fresh workspace cost the 2026-10-02 pickup 2 min 14 s: the old one's
        // save and stop, then a boot and a restore, for a process swap.
        return yield* launchProtocol(
          sessionId,
          { ...start, mode: "protocol" },
          author,
          null,
          false,
          retainedWorkspace,
        );
      }
      const resumed = yield* resumeSession(sessionId, null, false, {
        saved: { kind: "latest" },
        retainedWorkspace,
        permissionOverride: start.permissionMode,
      }).pipe(
        Effect.catchTag("HarnessStateNotFoundError", () =>
          Effect.fail(
            new ModeSwitchFailedError({
              reason: "nothing-saved",
              message:
                "No saved harness state to reopen as a terminal — resume the session instead.",
            }),
          ),
        ),
      );
      yield* awaitTerminalAt(sessionId);
      return resumed;
    });

    /**
     * A conversation reopened as a terminal (SLNT-1235) resumes with no prompt, so its agent
     * waits at its prompt, though no turn's end said so: the composer's words can go at once.
     * If no terminal is ever open on it, it goes back to a conversation after the grace. Only
     * for an agent whose hooks report its waits: no hook would ever clear an Antigravity
     * terminal's prompt, so it would read idle while it works, and it stays a terminal until
     * the person switches it back.
     */
    const awaitTerminalAt = Effect.fnUntraced(function* (sessionId: SessionId) {
      const agent = currentAgentProcess(yield* processes.listForSession(sessionId));
      if (
        agent === null ||
        agent.kind !== "agent-pty" ||
        !isLiveProcess(agent) ||
        agent.harness === null ||
        !TERMINAL_TRANSCRIPT_HARNESSES.has(agent.harness)
      )
        return;
      const now = new Date(clock.currentTimeMillisUnsafe());
      if (agent.waiting === null) {
        const prompt = new AgentWait({ kind: "prompt", tool: null, since: now });
        if (yield* sessionProcessObservations.setWaiting(agent.id, sessionId, null, prompt))
          yield* reconcileSession(sessionId, { sweep: false }).pipe(
            Effect.ignore({
              log: "Warn",
              message: "session engine: reconcile session failed; skipped",
            }),
          );
      }
      yield* returnLater(agent.id);
    });

    /**
     * A session taken over in a terminal goes back to being a conversation once no terminal is
     * open on it (SLNT-1235): only past the grace, only at a turn boundary, never while the
     * agent asks something in the terminal, and only for a session that was a conversation
     * before the takeover. A turn still running is waited for (`returnsPending`), never ended.
     * Words typed there and not sent are lost with the TUI; the conversation says so.
     */
    const returnToConversation = Effect.fnUntraced(function* (processId: SessionProcessId) {
      if ((terminalClients.get(processId) ?? 0) > 0) {
        returnsPending.delete(processId);
        return;
      }
      // A terminal closed within the grace: its own timer comes back for it once the grace is
      // over, so a timer armed earlier (at the takeover, or after a restart) never cuts it short.
      const closedAt = terminalClosedAt.get(processId);
      if (
        closedAt !== undefined &&
        clock.currentTimeMillisUnsafe() - closedAt < Duration.toMillis(TERMINAL_RETURN_GRACE)
      )
        return;
      const agent = yield* processes.byId(processId);
      if (
        agent === null ||
        agent.kind !== "agent-pty" ||
        !isLiveProcess(agent) ||
        agent.harness === null ||
        !TERMINAL_TRANSCRIPT_HARNESSES.has(agent.harness)
      ) {
        returnsPending.delete(processId);
        return;
      }
      const rows = yield* processes.listForSession(agent.sessionId);
      if (!tookOverConversation(rows, agent)) {
        returnsPending.delete(processId);
        return;
      }
      if (agent.waiting === null || agent.waiting.kind !== "prompt") {
        returnsPending.add(processId);
        return;
      }
      returnsPending.delete(processId);
      const unsent = terminalHoldOf(agent.waiting, terminalTypedAt.get(agent.id) ?? null);
      const session = yield* sessions.byId(agent.sessionId);
      yield* owned(session.id)(
        Effect.gen(function* () {
          // Every finished turn is in the conversation before the terminal agent ends.
          yield* ingestTerminalTurns(agent.id).pipe(
            Effect.ignore({
              log: "Warn",
              message: "session engine: ingest terminal turns failed; skipped",
            }),
          );
          yield* switchMode(
            session.id,
            "protocol",
            {
              mode: "protocol",
              ...(session.model === null ? {} : { model: session.model }),
              ...(session.effort === null ? {} : { effort: session.effort }),
            },
            null,
          );
        }),
      );
      const owner = agent.runsAs ?? session.ownerUserId;
      if (owner !== null) {
        yield* controlEvents.record({
          sessionId: session.id,
          actorUserId: owner,
          kind: "continued-after-terminal",
          refId: agent.id,
        });
        if (unsent === "typed")
          yield* controlEvents.record({
            sessionId: session.id,
            actorUserId: owner,
            kind: "terminal-unsent-left",
            refId: agent.id,
          });
      }
      yield* Effect.logInfo(
        "session engine: continued as a conversation after the terminal closed",
      ).pipe(Effect.annotateLogs({ sessionId: session.id, processId, unsent: unsent === "typed" }));
    });

    const returnLater = (processId: SessionProcessId): Effect.Effect<void> =>
      Effect.asVoid(
        detach(
          Effect.sleep(TERMINAL_RETURN_GRACE).pipe(
            Effect.andThen(returnToConversation(processId)),
            catchUnlessInterrupted((cause) =>
              Effect.logWarning(
                "session engine: the session did not go back to a conversation",
              ).pipe(Effect.annotateLogs({ processId, cause: Cause.pretty(cause) })),
            ),
          ),
        ),
      );

    return ModeSwitches.of({ returnLater, returnToConversation, switchMode });
  });
  static readonly layerNoDeps: Layer.Layer<
    ModeSwitches,
    never,
    | SessionControlEventsRepo
    | ProtocolLaunches
    | SessionPrincipals
    | SessionGates
    | ExecutorEnds
    | Harvests
    | ConversationWaits
    | SessionLiveness
    | TurnBoundaries
    | ProcessExits
    | TerminalTurns
    | SessionReconciles
    | AgentEnds
    | SwitchEndings
    | SharedConversationsRepo
    | SessionsRepo
    | ProjectRepositories
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ModeSwitches,
    never,
    | SessionControlEventsRepo
    | SealantPlatformServices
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
    | CheckpointsRepo
    | SecretCipher
    | ProjectServiceRecipesRepo
    | UserAgentLoginsRepo
    | WorktreesRepo
    | UserGitAuthorRepo
    | McpServersRepo
    | SessionPagesRepo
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
    | SharedConversationsRepo
    | LinuxIdentitiesRepo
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
    | ProjectRepositories
    | SessionProcessesRepo
    | SessionProcessObservationsRepo
    | SessionRecoveryReadsRepo
    | ComputePlacement
    | ProjectsRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          ExecutorEnds.layer,
          SessionReconciles.layer,
          SessionLiveness.layer,
          SessionGates.layer,
          SwitchEndings.layer,
          ConversationWaits.layer,
          ProcessExits.layer,
          AgentEnds.layer,
          Harvests.layer,
          ProtocolLaunches.layer,
          TurnBoundaries.layer,
          TerminalTurns.layer,
          SessionPrincipals.layer,
        ),
      ),
    ),
  );
}
