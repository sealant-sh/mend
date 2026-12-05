import {
  ConversationTurnsRepo,
  ConversationRequestsRepo,
  ScreensRepo,
  ServicesRepo,
  SessionControlEventsRepo,
  SessionProcessesRepo,
  SessionLifecycleRepo,
  SessionListsRepo,
  WorktreesRepo,
} from "@mend/db";
import type { SessionId, SessionProcessId } from "@mend/domain";
import {
  currentAgentProcess,
  DEFAULT_PROTOCOL_IDLE_STOP_MINUTES,
  idleStopSummary,
  isLiveProcess,
  isWakeShell,
  protocolIdleReading,
  protocolIdleStopDue,
  screenHeldByPerson,
  type Session,
  type SessionProcess,
} from "@mend/domain/workbench";
import { type SealantPlatformServices, SealantProcesses } from "@mend/sealant";
import { ChangeActions, LaunchActions } from "@mend/sessions";
import { quietWhenIdle, survivePass } from "@mend/telemetry";
import { Clock, Config, Duration, Effect, Layer, Schedule } from "effect";
import * as Context from "effect/Context";

import { makeTerminalOutput } from "./terminal-output.ts";

/**
 * The idle stop (docs: "When Boat VMs stop"). A protocol agent (a Slack-started session,
 * a conversation on the web or the phone) stays up between turns, waiting for the next one, and
 * keeps its workspace up with it; only the platform's cap on a workspace ever ended one. Every
 * minute this pass stops each protocol agent that has sat idle past
 * MEND_PROTOCOL_IDLE_STOP_MINUTES (`protocolIdleReading`), the way the Stop button does. The
 * session reads `idle · stopped after 15 min · reply to resume`, its control log records an
 * `idle-stop` by its owner, and the next message resumes it. In capture mode an executor still
 * shipping captures holds the stop (`capture`), and the stop itself drains before the workspace
 * goes, as every stop does. A person holding a session's screen holds its stop (`screen`). A
 * screen has no idle stop of its own: it runs while its session does (ADR 0020, D7). On Boat an
 * open shell holds the stop only through its terminal signals (a client on it, typing, new output;
 * `terminalIdleReading`), which count as activity: a quiet shell tab stops with its session. On
 * Docker any open shell holds it.
 */
export class ProtocolIdleStop extends Context.Service<
  ProtocolIdleStop,
  {
    /** One pass over the unsettled sessions; answers the ones this caller stopped. */
    readonly sweep: () => Effect.Effect<ReadonlyArray<SessionId>>;
  }
>()("@mend/jobs/ProtocolIdleStop") {}

/** How often the pass runs. */
export const PROTOCOL_IDLE_SWEEP_INTERVAL = Duration.seconds(60);

/** A claim this old whose session is still unsettled is a stop that never landed: take it again. */
export const IDLE_STOP_CLAIM_RETRY = Duration.minutes(10);

/** Minutes of idleness before the stop; 0 turns it off. */
export const protocolIdleStopMinutes = Config.Int("MEND_PROTOCOL_IDLE_STOP_MINUTES").pipe(
  Config.withDefault(DEFAULT_PROTOCOL_IDLE_STOP_MINUTES),
);

/** The live protocol agent, or a wake shell when no agent runs in the workspace. */
const liveProtocolAgent = (rows: ReadonlyArray<SessionProcess>): SessionProcess | null => {
  const agent = currentAgentProcess(rows);
  if (agent !== null && isLiveProcess(agent)) return agent.kind === "agent-protocol" ? agent : null;
  return rows.find((row) => isWakeShell(row) && isLiveProcess(row)) ?? null;
};

/** The session's open shells, the ones the `shell` hold reads. */
const openShells = (rows: ReadonlyArray<SessionProcess>): ReadonlyArray<SessionProcess> =>
  rows.filter((row) => row.kind === "shell" && !isWakeShell(row) && isLiveProcess(row));

const screenLive = (rows: ReadonlyArray<SessionProcess>): boolean =>
  rows.some((row) => row.kind === "screen" && isLiveProcess(row));

export const ProtocolIdleStopLive: Layer.Layer<
  ProtocolIdleStop,
  Config.ConfigError,
  | ScreensRepo
  | ServicesRepo
  | SealantPlatformServices
  | SessionControlEventsRepo
  | ChangeActions
  | LaunchActions
  | WorktreesRepo
  | SessionLifecycleRepo
  | SessionListsRepo
  | ConversationRequestsRepo
  | ConversationTurnsRepo
  | SessionProcessesRepo
> = Layer.effect(
  ProtocolIdleStop,
  Effect.gen(function* () {
    const minutes = yield* protocolIdleStopMinutes;
    const sessionLifecycle = yield* SessionLifecycleRepo;
    const sessionLists = yield* SessionListsRepo;
    const processes = yield* SessionProcessesRepo;
    const conversationTurns = yield* ConversationTurnsRepo;
    const conversationRequests = yield* ConversationRequestsRepo;
    const services = yield* ServicesRepo;
    const screens = yield* ScreensRepo;
    const controlEvents = yield* SessionControlEventsRepo;
    const changeActions = yield* ChangeActions;
    const launchActions = yield* LaunchActions;
    const worktrees = yield* WorktreesRepo;
    const shellOutput = makeTerminalOutput(yield* SealantProcesses, "protocol idle stop");
    const summary = idleStopSummary(minutes);

    /**
     * On Boat, the open shells' terminal signals; undefined on Docker, or with no open shell,
     * where the `shell` hold reads as before.
     */
    const shellTerminalsOf = Effect.fnUntraced(function* (
      session: Session,
      shells: ReadonlyArray<SessionProcess>,
      terminalActiveAt: Date | null,
      nowMs: number,
    ) {
      if (shells.length === 0) return undefined;
      const runtime = yield* worktrees.byId(session.worktreeId).pipe(
        Effect.map((worktree) => worktree.sessionRuntime),
        Effect.catchTag("WorktreeNotFoundError", () => Effect.succeed(null)),
      );
      if (runtime !== "boat") return undefined;
      const output = yield* shellOutput.outputOf(session, shells, new Date(nowMs));
      const activeAt =
        terminalActiveAt === null ||
        (output.changedAt !== null && output.changedAt > terminalActiveAt)
          ? output.changedAt
          : terminalActiveAt;
      return { activeAt, unread: output.unread };
    });

    /** Stop one session when it is due, once across workers. True when this caller stopped it. */
    const stopIfIdle = Effect.fn("ProtocolIdleStop.stopIfIdle")(function* (
      session: Session,
      rows: ReadonlyArray<SessionProcess>,
      agent: SessionProcess,
      liveServices: number,
      terminalActiveAt: Date | null,
      nowMs: number,
    ) {
      const screen = screenLive(rows) ? yield* screens.ofSession(session.id) : null;
      const shellTerminals = yield* shellTerminalsOf(
        session,
        openShells(rows),
        terminalActiveAt,
        nowMs,
      );
      const facts = {
        session,
        processes: rows,
        turns: yield* conversationTurns.listTurns(session.id),
        requests: yield* conversationRequests.listRequests(session.id, false),
        liveServices,
        tasks: isWakeShell(agent)
          ? { running: 0, lastUpdatedAt: null }
          : yield* conversationTurns.taskActivity(agent.id),
        screenHeld: screen !== null && screenHeldByPerson(screen.input),
        ...(shellTerminals === undefined ? {} : { shellTerminals }),
      };
      if (!protocolIdleStopDue(protocolIdleReading(facts), nowMs, minutes)) return false;
      // Capture mode: an executor with captures still to ship is not idle — a stop now would only
      // sit draining them (docs/adr/0002, "Stop drains, then terminates"). Asked only of a session
      // otherwise due, so an idle pass flushes nobody else.
      const captures = yield* changeActions
        .readCaptures(session.id)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      const reading = protocolIdleReading({
        ...facts,
        capture:
          captures === null
            ? null
            : {
                pending: captures.pending,
                bulkDirty: captures.bulkDirty,
                overdue: (captures.overdue ?? null) !== null,
              },
      });
      if (!protocolIdleStopDue(reading, nowMs, minutes)) {
        if (reading.kind === "held" && reading.by === "capture") {
          yield* Effect.logInfo(
            "protocol idle stop: held · captures still shipping, or a capture step overdue",
          ).pipe(
            Effect.annotateLogs({
              sessionId: session.id,
              pending: captures?.pending ?? null,
              overdue: captures?.overdue?.step ?? null,
            }),
          );
        }
        return false;
      }
      const retryBefore = new Date(nowMs - Duration.toMillis(IDLE_STOP_CLAIM_RETRY));
      if (!(yield* sessionLifecycle.claimIdleStop(session.id, retryBefore))) return false;
      const stopped = yield* launchActions.stop(session.id, summary).pipe(Effect.exit);
      if (stopped._tag === "Failure") {
        yield* sessionLifecycle.releaseIdleStop(session.id);
        yield* Effect.logWarning("protocol idle stop: the stop failed").pipe(
          Effect.annotateLogs({ sessionId: session.id, cause: String(stopped.cause) }),
        );
        return false;
      }
      // The control log's actor is an account: the owner, whose agent it was.
      if (session.ownerUserId !== null) {
        yield* controlEvents.record({
          sessionId: session.id,
          actorUserId: session.ownerUserId,
          kind: "idle-stop",
          refId: agent.id,
        });
      }
      yield* Effect.logInfo("protocol idle stop: stopped an idle agent").pipe(
        Effect.annotateLogs({
          sessionId: session.id,
          processId: agent.id,
          idleSince: reading.kind === "idle" ? reading.since.toISOString() : null,
          minutes,
        }),
      );
      return true;
    });

    const sweep = Effect.fn("ProtocolIdleStop.sweep")(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const candidates: Array<{
        readonly session: Session;
        readonly rows: ReadonlyArray<SessionProcess>;
        readonly agent: SessionProcess;
      }> = [];
      for (const session of yield* sessionLists.listUnsettled()) {
        const rows = yield* processes.listForSession(session.id);
        const agent = liveProtocolAgent(rows);
        if (agent !== null) candidates.push({ session, rows, agent });
      }
      // A shell no longer read keeps no output mark.
      shellOutput.keepOnly(
        new Set<SessionProcessId>(
          candidates.flatMap(({ rows }) => openShells(rows).map(({ id }) => id)),
        ),
      );
      if (minutes <= 0 || candidates.length === 0) return [];
      const ids = candidates.map((candidate) => candidate.session.id);
      const liveCounts = yield* services.liveCountsForSessions(ids);
      const terminalActivity = yield* sessionLifecycle.terminalActivity(ids);
      const stopped: Array<SessionId> = [];
      for (const { session, rows, agent } of candidates) {
        const done = yield* stopIfIdle(
          session,
          rows,
          agent,
          liveCounts.get(session.id) ?? 0,
          terminalActivity.get(session.id) ?? null,
          nowMs,
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("protocol idle stop: a session was not read").pipe(
              Effect.annotateLogs({ sessionId: session.id, cause: String(cause) }),
              Effect.as(false),
            ),
          ),
        );
        if (done) stopped.push(session.id);
      }
      return stopped;
    });

    return { sweep };
  }),
);

/** The minute's pass, in every worker; the claim keeps each stop to one of them. */
export const ProtocolIdleStopScheduleLive: Layer.Layer<never, never, ProtocolIdleStop> =
  Layer.effectDiscard(
    Effect.gen(function* () {
      const idle = yield* ProtocolIdleStop;
      yield* Effect.forkScoped(
        idle.sweep().pipe(
          survivePass("protocol idle stop: pass failed"),
          Effect.repeat(Schedule.spaced(PROTOCOL_IDLE_SWEEP_INTERVAL)),
          // A pass that stopped nothing leaves no trace (SLNT-1404).
          quietWhenIdle,
        ),
      );
    }),
  );
