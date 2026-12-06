import {
  ConversationTurnsRepo,
  type SessionNotFoundError,
  type BusSignal,
  EventBus,
  ExecutorCallsRepo,
  type MendPointer,
  NotificationSettingsRepo,
  OrganizationMembersRepo,
  ProjectsRepo,
  PushDevicesRepo,
  SessionProcessesRepo,
  SessionsRepo,
  SessionListsRepo,
  SlackInstallsRepo,
  SlackThreadsRepo,
} from "@mend/db";
import { AgentTurnId, SessionId } from "@mend/domain";
import {
  agentProcessOutcome,
  canSteerSession,
  captureStatusLine,
  currentAgentProcess,
  DEFAULT_NOTIFICATION_SETTINGS,
  notificationPushes,
  type AgentTurn,
  type NotificationKind,
  type Project,
  type ProjectTenancy,
  type Session,
  type SessionProcess,
  type SlackThreadReach,
} from "@mend/domain/workbench";
import { mayRunIn } from "@mend/sessions";
import { slackThreadReach } from "@mend/slack";
import { catchUnlessInterrupted, logFailureByName, quietWhenIdle } from "@mend/telemetry";
import { Cause, Clock, Effect, Layer, Redacted, Stream } from "effect";

import { notificationRecipients } from "./notification-recipients.ts";
import { type PushSendError, PushSender } from "./push-sender.ts";

/**
 * Pushes a notification to registered phones when a session needs the user:
 * it settled (completed · failed), is waiting for input, or a protocol turn
 * finished while the agent process stays alive (session status keeps reading
 * `running` between turns, so the settle path never sees it). The suppression
 * discipline is ported from t3code (MIT — pingdotgg/t3code relay), which
 * exists because every guard here is a bug they shipped without:
 *
 * - phase, not status: only `waiting` is the "attention" phase. `idle` rings only the outcome of
 *   an agent that ended (`phaseOf`): a terminal agent's finished turn asks nobody anything (decided
 *   2026-10-19). `starting`/`running`/`stopped` never notify (stopped is the user's own hand).
 * - known baseline only: a session or turn first seen mid-flight records its
 *   state silently — reconnecting or restarting the server must not buzz the
 *   phone. A turn rings only if this process saw it open first.
 * - freshness: a terminal state older than two minutes is history, not news.
 * - re-ring bound: a session rings `attention` at most once a minute (`ATTENTION_RERING_MS`), so
 *   a loop that flips it between `running` and `waiting` cannot buzz a phone on every flip.
 * - stops: the idle stop (`idle · stopped after 15 min`) and a person's stop never ring. Both end
 *   the agent as `stopped` and cancel its open turns; a session whose idle stop is claimed reads
 *   no phase even before the stop lands.
 *
 * Then each recipient's own settings (`NotificationSettings`) decide, and a session started from
 * Slack pushes only what its thread does not already say (`notificationPushes`).
 */

type Phase = "attention" | "completed" | "failed";

const TERMINAL_FRESHNESS_MS = 2 * 60_000;
export const ATTENTION_RERING_MS = 60_000;
const BODY_LIMIT = 140;

/** When each session last rang `attention`, for the re-ring bound. */
export interface AttentionRings {
  /** Whether a ring for `sessionId` at `now` is held back. Forgets every ring past the bound. */
  readonly heldBack: (sessionId: string, now: number) => boolean;
  readonly rang: (sessionId: string, now: number) => void;
  readonly size: () => number;
}

/** Holds only the rings of the last `windowMs`: one older holds nothing back, so it goes. */
export const makeAttentionRings = (windowMs: number = ATTENTION_RERING_MS): AttentionRings => {
  // A ring re-inserts its session, so the map is in ring order and the expired ones lead.
  const rangAt = new Map<string, number>();
  const forgetExpired = (now: number) => {
    for (const [sessionId, at] of rangAt) {
      if (now - at < windowMs) return;
      rangAt.delete(sessionId);
    }
  };
  return {
    heldBack: (sessionId, now) => {
      forgetExpired(now);
      return rangAt.has(sessionId);
    },
    rang: (sessionId, now) => {
      rangAt.delete(sessionId);
      rangAt.set(sessionId, now);
      forgetExpired(now);
    },
    size: () => rangAt.size,
  };
};

/**
 * The phase of a session as the phone should hear it. Session status is a fold over EVERY
 * process (docs/SESSION-SERVICES.md): a session whose agent ended while a shell still holds the
 * workspace reads `idle`, so the agent's own outcome comes from its process row. `waiting` is the
 * only attention phase: an agent asks the person (a protocol agent's request, a terminal agent's
 * permission or question). `idle` by itself is nobody's problem: either no agent runs, or a
 * terminal agent finished its turn and asks nothing (its row has not exited, so no outcome rings).
 */
export const phaseOf = (status: string, currentAgent: SessionProcess | null): Phase | null => {
  switch (status) {
    case "waiting":
      return "attention";
    // `stopping`: the agent ended and its workspace is saving; it settles to that same outcome.
    case "stopping":
    case "idle": {
      const outcome = currentAgent === null ? null : agentProcessOutcome(currentAgent);
      return outcome === "completed" || outcome === "failed" ? outcome : null;
    }
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    default:
      return null;
  }
};

/**
 * The phase the notifier folds for a session. A session whose idle stop is claimed is Mend's own
 * housekeeping in flight: whatever its processes read on the way down, it is not news.
 */
export const sessionPhase = (
  session: Pick<Session, "status" | "idleStoppedAt">,
  currentAgent: SessionProcess | null,
): Phase | null => (session.idleStoppedAt === null ? phaseOf(session.status, currentAgent) : null);

/** The kind of news a phase is, as a person's settings name it. */
export const phaseKind = (phase: Phase): NotificationKind =>
  phase === "attention" ? "needs-input" : phase === "completed" ? "finished" : "failed";

/** The kind of news an ended turn is; null for an end that is the person's own hand. */
export const turnKind = (status: AgentTurn["status"]): NotificationKind | null =>
  status === "completed" ? "finished" : status === "failed" ? "failed" : null;

const clip = (text: string): string =>
  text.length > BODY_LIMIT ? `${text.slice(0, BODY_LIMIT)}…` : text;

export const notificationBody = (session: Session, phase: Phase): string => {
  const name = session.label ?? session.harness;
  if (phase === "attention") return `${name} is waiting on you`;
  const summary =
    session.summary === null || session.summary === "" ? "" : `: ${clip(session.summary)}`;
  return phase === "completed" ? `${name} completed${summary}` : `${name} failed${summary}`;
};

/**
 * A drain stopped moving (docs/adr/0002, "Stop drains, then terminates"): the workspace is kept
 * and only its owner can let it go. `billing-fix not saved · 3 pending · workspace kept`.
 */
export const notSavedNotificationBody = (session: Session): string => {
  const name = session.label ?? session.harness;
  return `${name} ${captureStatusLine(session) ?? "not saved · workspace kept"}`;
};

/**
 * A running executor's snaps started failing: what it does not capture now is lost if it goes.
 * `billing-fix capture failing since 16:29:51 UTC · EACCES: tree/secrets.pem`.
 */
export const captureFailingNotificationBody = (session: Session): string => {
  const name = session.label ?? session.harness;
  return `${name} ${captureStatusLine({ ...session, captureDrain: null }) ?? "capture failing"}`;
};

/** What the owner is told about a session's captures, as of one event. */
export interface CaptureAlertState {
  /** A drain kept its workspace (`not saved · … · workspace kept`). */
  readonly notSaved: boolean;
  /** The running executor's snaps are failing (`capture failing since …`). */
  readonly failing: boolean;
}

export const captureAlertStateOf = (session: Session): CaptureAlertState => ({
  notSaved: session.captureNotSavedAt !== null,
  failing: session.captureFailingSince !== null,
});

/**
 * Which capture alerts ring for the owner on this event: each once, when it starts. Nothing on
 * the first look at a session (the baseline: it was so before anyone listened).
 */
export const captureAlertsToRing = (
  previous: CaptureAlertState | undefined,
  next: CaptureAlertState,
): ReadonlyArray<"not-saved" | "failing"> => {
  if (previous === undefined) return [];
  const ring: Array<"not-saved" | "failing"> = [];
  if (next.notSaved && !previous.notSaved) ring.push("not-saved");
  if (next.failing && !previous.failing) ring.push("failing");
  return ring;
};

/** A protocol turn ended while the agent stays live: name the prompt it answered. */
export const turnNotificationBody = (session: Session, turn: AgentTurn): string => {
  const name = session.label ?? session.harness;
  const prompt = turn.input.trim() === "" ? "" : ` · ${clip(turn.input.trim())}`;
  return turn.status === "completed"
    ? `${name} answered${prompt}`
    : `${name} hit an error${prompt}`;
};

/**
 * The phones a session's notification goes to (docs/adr/0003): its owner's, plus whoever sent the
 * latest turn while control is shared, and none for a session with no owner. Each recipient's own
 * settings decide whether `kind` reaches them; `slackThread` is the reach of the session's Slack
 * thread, or null for a session without one.
 */
export const pushTargets = (
  devices: PushDevicesRepo["Service"],
  settings: Pick<NotificationSettingsRepo["Service"], "forUsers">,
  session: Pick<Session, "ownerUserId" | "sharedControlEnabledAt" | "sharedControlUserIds">,
  latestTurnSenderUserId: string | null,
  notice: { readonly kind: NotificationKind; readonly slackThread: SlackThreadReach | null },
) =>
  Effect.gen(function* () {
    const recipients = notificationRecipients({
      ownerUserId: session.ownerUserId,
      // The latest sender still steers it: shared with everyone, or with them (docs/adr/0026).
      sharedControl:
        latestTurnSenderUserId !== null && canSteerSession(session, latestTurnSenderUserId),
      latestTurnSenderUserId,
    });
    if (recipients.size === 0) return [];
    const saved = yield* settings.forUsers([...recipients]);
    const listening = [...recipients].filter((userId) =>
      notificationPushes({
        kind: notice.kind,
        settings: saved.get(userId) ?? DEFAULT_NOTIFICATION_SETTINGS,
        slackThread: notice.slackThread,
      }),
    );
    if (listening.length === 0) return [];
    return yield* devices.listForUsers(listening);
  });

/**
 * How far the session's Slack thread reaches the person who asked, or null for a session that
 * reports to no thread. A session whose project is gone reaches nobody there.
 */
export const slackReachOf = (
  threads: Pick<SlackThreadsRepo["Service"], "forSession">,
  installs: Pick<SlackInstallsRepo["Service"], "byTeam">,
  session: Pick<Session, "id">,
  project: Pick<Project, "organizationId" | "visibility"> | null,
) =>
  Effect.gen(function* () {
    const thread = yield* threads.forSession(session.id);
    if (thread === null) return null;
    if (project === null) return "none" as const;
    const install = yield* installs.byTeam(thread.teamId);
    return slackThreadReach({
      installOrganizationId: install?.organizationId ?? null,
      projectOrganizationId: project.organizationId,
      channelId: thread.channelId,
      visibility: project.visibility,
    });
  });

/**
 * The account that sent the latest turn, while it can still see the project; null otherwise. A
 * teammate who lost access hears nothing more about the session.
 */
export const latestSenderWhoSees = (
  organizations: OrganizationMembersRepo["Service"],
  project: ProjectTenancy,
  turns: ReadonlyArray<Pick<AgentTurn, "author">>,
) =>
  Effect.gen(function* () {
    const author = turns.findLast((turn) => turn.author !== null)?.author ?? null;
    if (author === null) return null;
    return (yield* mayRunIn(organizations, project, author)) ? author : null;
  });

/** One event's failure is logged and ends nothing: the next event is read as ever. */
const logged = <E>(effect: Effect.Effect<void, E>) =>
  effect.pipe(
    catchUnlessInterrupted((cause) =>
      Effect.logWarning("session notifier: event handling failed").pipe(
        Effect.annotateLogs({ cause: Cause.pretty(cause) }),
      ),
    ),
  );

export const sessionNotifier = (signals: Stream.Stream<BusSignal>) =>
  Effect.gen(function* () {
    const sessions = yield* SessionsRepo;
    const sessionLists = yield* SessionListsRepo;
    const processes = yield* SessionProcessesRepo;
    const projects = yield* ProjectsRepo;
    const devices = yield* PushDevicesRepo;
    const pushSender = yield* PushSender;
    const conversations = yield* ConversationTurnsRepo;
    const executor = yield* ExecutorCallsRepo;
    const executorSeen = new Map<string, ReadonlySet<string>>();
    const organizations = yield* OrganizationMembersRepo;
    const notificationSettings = yield* NotificationSettingsRepo;
    const slackThreads = yield* SlackThreadsRepo;
    const slackInstalls = yield* SlackInstallsRepo;

    const lastPhase = new Map<string, Phase | null>();
    const attentionRings = makeAttentionRings();
    /** Per session: the open (queued/running) turn ids seen on the last event. */
    const watchedTurns = new Map<string, ReadonlySet<string>>();

    /** Per session: what its captures read on the last event (`captureAlertsToRing`). */
    const lastCaptureAlerts = new Map<string, CaptureAlertState>();

    const send = Effect.fnUntraced(function* (
      session: Session,
      kind: NotificationKind,
      body: string,
      ownerOnly = false,
    ) {
      const turns = yield* conversations.listTurns(session.id).pipe(Effect.orDie);
      const project = yield* projects
        .byId(session.projectId)
        .pipe(Effect.catchTag("ProjectNotFoundError", () => Effect.succeed(null)));
      if (project === null) return;
      const latestSender = ownerOnly
        ? null
        : yield* latestSenderWhoSees(organizations, project, turns);
      const slackThread = yield* slackReachOf(slackThreads, slackInstalls, session, project);
      const targets = yield* pushTargets(devices, notificationSettings, session, latestSender, {
        kind,
        slackThread,
      });
      if (targets.length === 0) return;
      const title = project?.name ?? session.harness;
      const messages = targets.map((device) => ({
        token: Redacted.make(device.token),
        title,
        body,
        data: { sessionId: session.id, projectId: session.projectId },
      }));
      const unavailable = yield* pushSender.send(messages);
      // The transport pairs provider receipts to request tokens; unavailable devices are not retried.
      yield* Effect.forEach(unavailable, (token) => devices.remove(Redacted.value(token)));
    });

    const observeExecutor = (sessionId: string) =>
      Effect.gen(function* () {
        const session = yield* sessions.byId(SessionId.make(sessionId));
        const calls = (yield* executor.calls(session.id)).calls;
        const previous = executorSeen.get(sessionId);
        const held = calls.filter((call) => call.outcome === "held");
        executorSeen.set(sessionId, new Set(held.map((call) => call.id)));
        if (previous === undefined) return;
        const project = yield* projects
          .byId(session.projectId)
          .pipe(Effect.catchTag("ProjectNotFoundError", () => Effect.succeed(null)));
        if (project === null) return;
        const now = yield* Clock.currentTimeMillis;
        for (const call of held) {
          if (
            previous.has(call.id) ||
            call.approverId === null ||
            now - call.createdAt.getTime() > TERMINAL_FRESHNESS_MS ||
            !(yield* mayRunIn(organizations, project, call.approverId))
          )
            continue;
          const targets = yield* pushTargets(
            devices,
            notificationSettings,
            {
              ownerUserId: call.approverId,
              sharedControlEnabledAt: null,
              sharedControlUserIds: [],
            },
            null,
            {
              kind: "needs-input",
              slackThread: yield* slackReachOf(slackThreads, slackInstalls, session, project),
            },
          );
          const unavailable = yield* pushSender.send(
            targets.map((device) => ({
              token: Redacted.make(device.token),
              title: project.name,
              body: `${call.service} · ${call.tool} is waiting for your answer in Mend`,
              data: { sessionId: session.id, projectId: session.projectId },
            })),
          );
          yield* Effect.forEach(unavailable, (token) => devices.remove(Redacted.value(token)));
        }
      });

    const observe = Effect.fn("SessionNotifier.observe")(function* (sessionId: string) {
      const session = yield* sessions.byId(SessionId.make(sessionId));
      // A drain that stopped moving rings the owner once: only they can discard what is unsaved.
      // A snap that started failing is loss in progress: the owner hears once, when it starts.
      const alerts = captureAlertStateOf(session);
      const ring = captureAlertsToRing(lastCaptureAlerts.get(session.id), alerts);
      lastCaptureAlerts.set(session.id, alerts);
      for (const alert of ring) {
        yield* send(
          session,
          "failed",
          alert === "not-saved"
            ? notSavedNotificationBody(session)
            : captureFailingNotificationBody(session),
          true,
        );
      }
      const currentAgent = currentAgentProcess(yield* processes.listForSession(session.id));
      const phase = sessionPhase(session, currentAgent);
      const previous = lastPhase.get(session.id);
      lastPhase.set(session.id, phase);
      if (previous === undefined) return; // unknown baseline — record, never ring
      if (previous === phase || phase === null) return;
      const now = yield* Clock.currentTimeMillis;
      if (phase === "attention") {
        if (attentionRings.heldBack(session.id, now)) return;
      } else {
        const endedAt = session.settledAt?.getTime() ?? currentAgent?.exitedAt?.getTime() ?? now;
        if (now - endedAt > TERMINAL_FRESHNESS_MS) return;
      }
      yield* send(session, phaseKind(phase), notificationBody(session, phase));
      if (phase === "attention") attentionRings.rang(session.id, now);
    });

    const ringForTurn = Effect.fnUntraced(function* (sessionId: string, turn: AgentTurn) {
      // Interrupted/cancelled is the user's own hand (or the idle stop's); stale ends are history.
      const kind = turnKind(turn.status);
      if (kind === null) return;
      const now = yield* Clock.currentTimeMillis;
      const endedAt = turn.endedAt?.getTime() ?? now;
      if (now - endedAt > TERMINAL_FRESHNESS_MS) return;
      const session = yield* sessions.byId(SessionId.make(sessionId));
      // A settling or waiting session rings through the phase path above.
      if (session.status !== "running" && session.status !== "idle") return;
      if (session.idleStoppedAt !== null) return;
      yield* send(session, kind, turnNotificationBody(session, turn));
    });

    // Diff the open-turn set: whatever left it since the last event ended, and
    // rings if its final status warrants. Ring only for turns this process
    // watched open — a turn first seen finished is replay, not news.
    const observeTurn = Effect.fnUntraced(function* (sessionId: string) {
      const open = yield* conversations.openTurns(SessionId.make(sessionId));
      const openIds = new Set<string>(open.map((turn) => turn.id));
      const previous = watchedTurns.get(sessionId);
      watchedTurns.set(sessionId, openIds);
      if (previous === undefined) return; // unknown baseline — record, never ring
      for (const turnId of previous) {
        if (openIds.has(turnId)) continue;
        const ended = yield* conversations.byTurnId(AgentTurnId.make(turnId)).pipe(Effect.orDie);
        if (ended !== null) yield* ringForTurn(sessionId, ended);
      }
    });

    // Baseline: whatever is live right now was live before we were listening.
    const active = yield* sessionLists.listActive();
    for (const session of active) {
      const currentAgent = currentAgentProcess(yield* processes.listForSession(session.id));
      lastPhase.set(session.id, sessionPhase(session, currentAgent));
      yield* observeExecutor(session.id);
      lastCaptureAlerts.set(session.id, captureAlertStateOf(session));
    }

    /** What one session's event asks: its phase, its open turns and its held Executor calls. */
    // The phase reads the agent's process row as well as the session's status: an agent that
    // exits while a shell keeps the session `idle` changes only its row.
    const handle = (event: MendPointer) =>
      event.type === "session" || event.type === "session-process"
        ? observe(event.sessionId).pipe(Effect.andThen(observeExecutor(event.sessionId)))
        : event.type === "agent-conversation"
          ? observeTurn(event.sessionId).pipe(Effect.andThen(observeExecutor(event.sessionId)))
          : Effect.void;

    /** A session nobody will hear of again: what this worker remembers of it goes. */
    const forget = (sessionId: string) => {
      lastPhase.delete(sessionId);
      watchedTurns.delete(sessionId);
      lastCaptureAlerts.delete(sessionId);
      executorSeen.delete(sessionId);
    };

    /**
     * Events notified while the bus was not listening are gone: read every session this worker
     * follows, and every active one, again, as their own events would have. A change that ended
     * meanwhile rings as it would have; one older than the freshness window stays history.
     */
    const resync = Effect.gen(function* () {
      const followed = new Set<string>([...lastPhase.keys(), ...watchedTurns.keys()]);
      for (const session of yield* sessionLists.listActive()) followed.add(session.id);
      for (const sessionId of followed) {
        yield* logged(
          observe(sessionId).pipe(
            Effect.andThen(observeTurn(sessionId)),
            Effect.andThen(observeExecutor(sessionId)),
            // A session removed meanwhile is forgotten: no event of its will come again.
            Effect.catchTag("SessionNotFoundError", () => Effect.sync(() => forget(sessionId))),
            Effect.annotateLogs({ sessionId }),
          ),
        );
      }
    });

    yield* signals.pipe(
      Stream.runForEach((signal) =>
        signal.kind === "resync" ? logged(resync) : logged(handle(signal.event)),
      ),
      // An event that notifies nobody leaves no trace (SLNT-1404).
      quietWhenIdle,
      logFailureByName("session notifier: stopped reading events"),
      Effect.forkScoped,
    );
  });

/** On the process's events bus: it reconnects after the database drops, and says `resync`. */
export const SessionNotifierLayer: Layer.Layer<
  never,
  PushSendError | SessionNotFoundError,
  | EventBus
  | SessionsRepo
  | SessionListsRepo
  | SessionProcessesRepo
  | ProjectsRepo
  | PushDevicesRepo
  | PushSender
  | ConversationTurnsRepo
  | ExecutorCallsRepo
  | OrganizationMembersRepo
  | NotificationSettingsRepo
  | SlackThreadsRepo
  | SlackInstallsRepo
> = Layer.effectDiscard(
  Effect.gen(function* () {
    const subscription = yield* (yield* EventBus).subscribe;
    yield* sessionNotifier(Stream.fromSubscription(subscription));
  }),
);
