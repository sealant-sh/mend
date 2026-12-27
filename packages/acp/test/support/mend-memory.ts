import { HandoffTerms } from "@mend/api-contracts";
import type { ConversationEvent } from "@mend/api-contracts/conversation-events";
import {
  AgentItemId,
  AgentRequestId,
  AgentTurnId,
  ProjectId,
  SessionId,
  SessionProcessId,
} from "@mend/domain";
import {
  AgentItem,
  type AgentItemKind,
  type AgentItemStatus,
  AgentRequest,
  type AgentRequestKind,
  type AgentTurnStatus,
  HarnessModel,
  HarnessModelCatalog,
  type TurnSelection,
} from "@mend/domain/workbench";
import { Context, Deferred, Effect, Layer, PubSub, Ref, type Scope, Stream } from "effect";

import {
  type ConversationLaunch,
  MendApi,
  type MendApiShape,
  MendAuthRequired,
  MendRefused,
  MendUnreachable,
  type SessionFacts,
  type TurnFacts,
} from "../../src/mend-api.ts";

/** One call the memory Mend took, for a test to read back. */
export type MendCall =
  | {
      readonly _tag: "handOff";
      readonly projectId: string;
      readonly harness: string;
      readonly hold: boolean;
      /** The bundle's snapshot commit W, when the bundle is one. */
      readonly snapshot: string | null;
      readonly bundle: Uint8Array;
    }
  | { readonly _tag: "stop"; readonly sessionId: string }
  | { readonly _tag: "launch"; readonly sessionId: string; readonly launch: ConversationLaunch }
  | {
      readonly _tag: "sendTurn";
      readonly sessionId: string;
      readonly input: string;
      readonly clientMessageId: string | undefined;
      readonly queue: boolean;
      readonly interactionMode: string | undefined;
      readonly permissionMode: string | undefined;
    }
  | { readonly _tag: "interrupt"; readonly turnId: string }
  | { readonly _tag: "respond"; readonly requestId: string; readonly answer: unknown };

interface State {
  signedIn: boolean;
  sessions: Map<string, SessionFacts>;
  turns: Map<string, Array<TurnFacts & { readonly sessionId: string }>>;
  items: Map<string, Map<string, AgentItem>>;
  requests: Map<string, Map<string, AgentRequest>>;
  calls: Array<MendCall>;
  seq: number;
  /** How long an interrupt takes to be accepted. */
  interruptDelay: number;
  /** Sends Mend takes but whose answer is lost on the way back. */
  lostAnswers: number;
  /** Held until a test opens it: the handoff in flight. */
  handoffGate: Deferred.Deferred<void> | null;
  /** Mend refuses every read of turns: a load fails after it found the session. */
  turnsRefused: boolean;
  /** The session each snapshot W made, as Mend replays a handoff by it. */
  snapshots: Map<string, string>;
  /** Sessions an agent was launched in. */
  launched: Set<string>;
  /** Sessions stopped, and how many stops are refused before one is taken. */
  stopped: Set<string>;
  refusedStops: number;
  /** What the next handoffs meet, in order: an answer lost after Mend made it, or a refusal. */
  handoffFaults: Array<HandoffFault>;
  /** Handoffs that reached Mend, held or not. */
  handoffsEntered: number;
  /** How many launches are refused before one is taken. */
  refusedLaunches: number;
  /** Sessions a handoff made: Mend refuses their messages until an agent is launched in them. */
  handedOff: Set<string>;
  /** How many launches meet the handoff's hold still under way before one is taken. */
  heldLaunches: number;
}

/** `lost`: Mend makes the session and its answer never arrives. A refusal makes nothing. */
export type HandoffFault = "lost" | MendRefused;

const PROCESS = SessionProcessId.make("process-1");
const AT = new Date("2026-12-07T10:00:00.000Z");

/** The controls a test drives the memory Mend with: the agent's side of a session. */
export interface MendMemoryControl {
  readonly signOut: Effect.Effect<void>;
  readonly calls: Effect.Effect<ReadonlyArray<MendCall>>;
  /** The next turn sent through `sendTurn`, once it is sent. */
  readonly nextTurn: Effect.Effect<TurnFacts & { readonly sessionId: string }>;
  readonly addSession: (session: SessionFacts) => Effect.Effect<void>;
  /** A turn someone else sent (the phone), recorded as Mend would. */
  readonly addTurn: (
    sessionId: string,
    turn: {
      readonly id: string;
      readonly input: string;
      readonly status: AgentTurnStatus;
      readonly selection?: TurnSelection | null;
    },
  ) => Effect.Effect<void>;
  /** The next `count` sends are taken, but their answers never arrive. */
  readonly loseAnswers: (count: number) => Effect.Effect<void>;
  /** Hold every handoff until `gate` opens; null lets them through. */
  readonly holdHandoffs: (gate: Deferred.Deferred<void> | null) => Effect.Effect<void>;
  /** Refuse every read of turns from now on. */
  readonly refuseTurns: Effect.Effect<void>;
  /** The next handoffs meet these, one each, in order. */
  readonly failHandoffs: (faults: ReadonlyArray<HandoffFault>) => Effect.Effect<void>;
  /** How many handoffs have reached Mend, held at the gate or not. */
  readonly handoffsEntered: Effect.Effect<number>;
  /** The next `count` launches are refused: the agent never starts. */
  readonly refuseLaunches: (count: number) => Effect.Effect<void>;
  /**
   * The next `count` launches meet the handoff's hold still bringing the workspace up: refused
   * `SessionAgentLive`, as Mend refuses any launch over one under way, and nothing launches.
   */
  readonly holdLaunches: (count: number) => Effect.Effect<void>;
  /** The sessions stopped so far. */
  readonly stopped: Effect.Effect<ReadonlyArray<string>>;
  /** The next `count` stops are refused, as Mend refuses one while the session is busy. */
  readonly refuseStops: (count: number) => Effect.Effect<void>;
  readonly setTurn: (
    turnId: string,
    status: AgentTurnStatus,
    error?: string,
  ) => Effect.Effect<void>;
  /** Store an item and say so on the stream (`item.upsert`, or `item.completed` once it ends). */
  readonly putItem: (
    sessionId: string,
    item: {
      readonly id: string;
      readonly turnId: string;
      readonly kind: AgentItemKind;
      readonly status: AgentItemStatus;
      readonly title?: string;
      readonly text?: string;
      readonly data?: unknown;
      readonly at?: Date;
      readonly stream?: boolean;
    },
  ) => Effect.Effect<void>;
  readonly delta: (
    sessionId: string,
    itemId: string,
    offset: number,
    delta: string,
  ) => Effect.Effect<void>;
  readonly ask: (
    sessionId: string,
    request: {
      readonly id: string;
      readonly turnId: string;
      readonly kind: AgentRequestKind;
      readonly providerItemId?: string;
      readonly title?: string;
      readonly questions?: AgentRequest["questions"];
    },
  ) => Effect.Effect<void>;
  /** Someone answered the request in Mend. */
  readonly answerElsewhere: (sessionId: string, requestId: string) => Effect.Effect<void>;
  readonly setInterruptDelay: (millis: number) => Effect.Effect<void>;
  /** Push an event on a session's stream as it is. */
  readonly emit: (sessionId: string, event: ConversationEvent) => Effect.Effect<void>;
}

export class MendMemory extends Context.Service<MendMemory, MendMemoryControl>()(
  "@mend/acp/test/MendMemory",
) {}

const catalog = new HarnessModelCatalog({
  harness: "codex",
  models: [
    new HarnessModel({ id: "gpt-6-astra", label: "GPT-6 Astra", isDefault: true, efforts: null }),
    new HarnessModel({ id: "gpt-6.1-sol", label: "GPT-6.1 Sol", isDefault: false, efforts: null }),
  ],
  defaultModel: "gpt-6-astra",
  efforts: ["low", "medium", "high"],
  fastCapable: true,
});

const notFound = (what: string) =>
  new MendRefused({ operation: what, tag: "NotFound", message: `${what} not found` });

/** A git bundle's first ref, the snapshot W a handoff bundle carries; null for anything else. */
const snapshotOf = (bundle: Uint8Array): string | null => {
  const header = new TextDecoder().decode(bundle.subarray(0, 200)).split("\n");
  if (header[0] !== "# v2 git bundle" && header[0] !== "# v3 git bundle") return null;
  const sha = /^([0-9a-f]{40})\s/.exec(header.find((line) => /^[0-9a-f]{40}\s/.test(line)) ?? "");
  return sha?.[1] ?? null;
};

const turnsOf = (current: State, sessionId: string) => {
  const list = current.turns.get(sessionId) ?? [];
  current.turns.set(sessionId, list);
  return list;
};

const makeMemory: Effect.Effect<
  { readonly api: MendApiShape; readonly control: MendMemoryControl },
  never,
  Scope.Scope
> = Effect.gen(function* () {
  const state = yield* Ref.make<State>({
    signedIn: true,
    sessions: new Map(),
    turns: new Map(),
    items: new Map(),
    requests: new Map(),
    calls: [],
    seq: 0,
    interruptDelay: 0,
    lostAnswers: 0,
    handoffGate: null,
    turnsRefused: false,
    snapshots: new Map(),
    launched: new Set(),
    stopped: new Set(),
    refusedStops: 0,
    handoffFaults: [],
    handoffsEntered: 0,
    refusedLaunches: 0,
    handedOff: new Set(),
    heldLaunches: 0,
  });
  const events = yield* PubSub.unbounded<{
    readonly sessionId: string;
    readonly event: ConversationEvent;
  }>();
  const sent = yield* PubSub.unbounded<TurnFacts & { readonly sessionId: string }>();
  const sentQueue = yield* PubSub.subscribe(sent);

  const read = Ref.get(state);
  const update = (f: (current: State) => void) =>
    Ref.update(state, (current) => (f(current), current));
  const record = (call: MendCall) => update((current) => void current.calls.push(call));
  const emit = (sessionId: string, event: ConversationEvent) =>
    PubSub.publish(events, { sessionId, event }).pipe(Effect.asVoid);
  const signedIn = Effect.flatMap(read, (current) =>
    current.signedIn ? Effect.void : Effect.fail(new MendAuthRequired({ message: "Signed out" })),
  );

  const addTurn: MendMemoryControl["addTurn"] = (sessionId, turn) =>
    update((current) => {
      const list = turnsOf(current, sessionId);
      list.push({
        sessionId,
        id: AgentTurnId.make(turn.id),
        ordinal: list.length,
        origin: "request",
        input: turn.input,
        status: turn.status,
        error: null,
        createdAt: new Date(AT.getTime() + list.length * 60_000),
        selection: turn.selection ?? null,
      });
    });

  const setTurn: MendMemoryControl["setTurn"] = (turnId, status, error) =>
    Effect.gen(function* () {
      let sessionId: string | null = null;
      yield* update((current) => {
        for (const [id, list] of current.turns) {
          const at = list.findIndex((turn) => turn.id === turnId);
          const found = list[at];
          if (found === undefined) continue;
          list[at] = { ...found, status, error: error ?? null };
          sessionId = id;
        }
      });
      if (sessionId === null) return;
      const turn = { processId: PROCESS, providerTurnId: `provider-${turnId}` };
      yield* emit(
        sessionId,
        status === "running"
          ? { type: "turn.started", ...turn }
          : status === "completed"
            ? { type: "turn.completed", ...turn }
            : status === "failed"
              ? { type: "turn.failed", ...turn, error: error ?? null }
              : { type: "turn.cancelled", ...turn },
      );
    });

  const putItem: MendMemoryControl["putItem"] = (sessionId, input) =>
    Effect.gen(function* () {
      const current = yield* read;
      const items = current.items.get(sessionId) ?? new Map<string, AgentItem>();
      current.items.set(sessionId, items);
      current.seq += 1;
      const at = input.at ?? new Date(AT.getTime() + current.seq * 1_000);
      const held = items.get(input.id);
      const item = new AgentItem({
        id: AgentItemId.make(input.id),
        sessionId: SessionId.make(sessionId),
        processId: PROCESS,
        turnId: AgentTurnId.make(input.turnId),
        seq: current.seq,
        providerItemId: `provider-${input.id}`,
        kind: input.kind,
        status: input.status,
        title: input.title ?? null,
        text: input.text ?? null,
        data: input.data ?? null,
        createdAt: held?.createdAt ?? at,
        updatedAt: at,
      });
      items.set(input.id, item);
      if (input.stream !== false)
        yield* emit(sessionId, {
          type: input.status === "in-progress" ? "item.upsert" : "item.completed",
          item,
        });
    });

  const control: MendMemoryControl = {
    signOut: update((current) => {
      current.signedIn = false;
    }),
    calls: Effect.map(read, (current) => [...current.calls]),
    nextTurn: PubSub.take(sentQueue),
    addSession: (session) => update((current) => void current.sessions.set(session.id, session)),
    addTurn,
    setTurn,
    putItem,
    delta: (sessionId, itemId, offset, delta) =>
      emit(sessionId, {
        type: "item.delta",
        processId: PROCESS,
        providerTurnId: "turn",
        providerItemId: `provider-${itemId}`,
        offset,
        delta,
      }),
    ask: (sessionId, input) =>
      Effect.gen(function* () {
        const request = new AgentRequest({
          id: AgentRequestId.make(input.id),
          sessionId: SessionId.make(sessionId),
          processId: PROCESS,
          turnId: AgentTurnId.make(input.turnId),
          kind: input.kind,
          providerRequestId: `provider-${input.id}`,
          providerItemId:
            input.providerItemId === undefined ? null : `provider-${input.providerItemId}`,
          title: input.title ?? null,
          detail: { command: "pnpm test" },
          questions: input.questions ?? null,
          status: "pending",
          decision: null,
          decidedBy: null,
          answers: null,
          createdAt: AT,
          decidedAt: null,
        });
        yield* update((current) => {
          const requests = current.requests.get(sessionId) ?? new Map<string, AgentRequest>();
          current.requests.set(sessionId, requests);
          requests.set(input.id, request);
        });
        yield* emit(sessionId, { type: "approval.requested", request });
      }),
    answerElsewhere: (sessionId, requestId) =>
      Effect.gen(function* () {
        yield* update((current) => {
          const request = current.requests.get(sessionId)?.get(requestId);
          if (request !== undefined)
            current.requests
              .get(sessionId)
              ?.set(requestId, new AgentRequest({ ...request, status: "resolved" }));
        });
        yield* emit(sessionId, {
          type: "approval.resolved",
          processId: PROCESS,
          providerRequestId: `provider-${requestId}`,
          disposition: "answered",
        });
      }),
    setInterruptDelay: (millis) => update((current) => void (current.interruptDelay = millis)),
    loseAnswers: (count) => update((current) => void (current.lostAnswers = count)),
    holdHandoffs: (gate) => update((current) => void (current.handoffGate = gate)),
    refuseTurns: update((current) => void (current.turnsRefused = true)),
    stopped: Effect.map(read, (current) => [...current.stopped]),
    refuseStops: (count) => update((current) => void (current.refusedStops = count)),
    failHandoffs: (faults) => update((current) => void current.handoffFaults.push(...faults)),
    handoffsEntered: Effect.map(read, (current) => current.handoffsEntered),
    refuseLaunches: (count) => update((current) => void (current.refusedLaunches = count)),
    holdLaunches: (count) => update((current) => void (current.heldLaunches = count)),
    emit,
  };

  let handoffs = 0;
  /** Mend's answer to a handoff: replayed by its snapshot W, as Mend does, or a new session. */
  const answerHandoff = (harness: string, snapshot: string | null) =>
    Effect.gen(function* () {
      // Replayed by its snapshot W, as Mend does: the session it made the first time.
      const earlier = snapshot === null ? undefined : (yield* read).snapshots.get(snapshot);
      if (earlier !== undefined) {
        const session = (yield* read).sessions.get(earlier);
        if (session === undefined) return yield* Effect.die("a replayed session is gone");
        return {
          sessionId: session.id,
          worktreeId: session.worktreeId,
          worktreeName: `app-${earlier}`,
          replayed: true,
        };
      }
      handoffs += 1;
      const session: SessionFacts = {
        id: SessionId.make(`session-${handoffs}`),
        worktreeId: `worktree-${handoffs}`,
        baseSha: "0".repeat(40),
        harness,
        mode: null,
        label: null,
        updatedAt: AT,
        launchPermission: null,
      };
      yield* control.addSession(session);
      yield* update((current) => void current.handedOff.add(session.id));
      if (snapshot !== null)
        yield* update((current) => void current.snapshots.set(snapshot, session.id));
      return {
        sessionId: session.id,
        worktreeId: session.worktreeId,
        worktreeName: `app-${handoffs}`,
        replayed: false,
      };
    });

  const api: MendApiShape = {
    reloadLogin: signedIn.pipe(
      Effect.orElseSucceed(() => undefined),
      Effect.asVoid,
    ),
    sessionUrl: (sessionId) => Effect.succeed(`http://mend.test/sessions/${sessionId}`),
    projects: signedIn.pipe(
      Effect.as([
        {
          id: ProjectId.make("project-1"),
          name: "app",
          originUrl: "https://github.com/acme/app",
          defaultBranch: "main",
        },
      ]),
    ),
    projectSessions: () => Effect.map(read, (current) => [...current.sessions.values()]),
    handoffTerms: () =>
      Effect.succeed(new HandoffTerms({ bundleBytes: 64 * 1024 * 1024, fileBytes: 1024 * 1024 })),
    handOff: ({ id: projectId, repositoryId }, harness, bundle, hold = true) =>
      Effect.gen(function* () {
        yield* signedIn;
        yield* update((current) => void (current.handoffsEntered += 1));
        const gate = (yield* read).handoffGate;
        if (gate !== null) yield* Deferred.await(gate);
        const snapshot = snapshotOf(bundle);
        yield* record({
          _tag: "handOff",
          projectId,
          ...(repositoryId === undefined ? {} : { repositoryId }),
          harness,
          hold,
          snapshot,
          bundle,
        });
        const fault = (yield* read).handoffFaults.shift();
        if (fault !== undefined && fault !== "lost") return yield* fault;
        const made = yield* answerHandoff(harness, snapshot);
        if (fault === "lost")
          return yield* new MendUnreachable({
            operation: "handoff",
            message: "Mend did not answer",
            cause: null,
          });
        return made;
      }),

    launchConversation: (sessionId, launch) =>
      Effect.gen(function* () {
        yield* record({ _tag: "launch", sessionId, launch });
        const refused = yield* Ref.modify(state, (current) => {
          if (current.refusedLaunches === 0) return [false, current] as const;
          current.refusedLaunches -= 1;
          return [true, current] as const;
        });
        if (refused)
          return yield* new MendRefused({
            operation: "launch",
            tag: "StoreFailure",
            message: "the workspace could not start",
          });
        const held = yield* Ref.modify(state, (current) => {
          if (current.heldLaunches === 0) return [false, current] as const;
          current.heldLaunches -= 1;
          return [true, current] as const;
        });
        if (held)
          return yield* new MendRefused({
            operation: "launch",
            tag: "SessionAgentLive",
            message: "starting · a launch of this session is already under way · nothing restarted",
          });
        yield* update((current) => {
          current.launched.add(sessionId);
          const session = current.sessions.get(sessionId);
          if (session !== undefined)
            current.sessions.set(sessionId, {
              ...session,
              mode: "conversation",
              launchPermission: launch.permissionMode ?? "bypass",
            });
        });
      }),
    session: (sessionId) =>
      Effect.flatMap(read, (current) => {
        const session = current.sessions.get(sessionId);
        return session === undefined ? Effect.fail(notFound("session")) : Effect.succeed(session);
      }),
    agentLaunched: (sessionId) =>
      Effect.flatMap(read, (current) =>
        current.sessions.has(sessionId)
          ? Effect.succeed(current.launched.has(sessionId))
          : Effect.fail(notFound("session")),
      ),
    stopSession: (sessionId) =>
      Effect.gen(function* () {
        yield* record({ _tag: "stop", sessionId });
        const current = yield* read;
        if (current.refusedStops > 0) {
          current.refusedStops -= 1;
          return yield* new MendRefused({
            operation: "stop",
            tag: "RemovalInProgress",
            message: "the session is busy",
          });
        }
        yield* update((latest) => void latest.stopped.add(sessionId));
      }),
    sendTurn: (sessionId, message) =>
      Effect.gen(function* () {
        yield* signedIn;
        yield* record({
          _tag: "sendTurn",
          sessionId,
          input: message.input,
          clientMessageId: message.clientMessageId,
          queue: message.queue === true,
          interactionMode: message.selection?.interactionMode,
          permissionMode: message.selection?.permissionMode,
        });
        // A handed-off session with no agent launched has no conversation to take the message.
        const target = yield* read;
        if (target.handedOff.has(sessionId) && !target.launched.has(sessionId))
          return yield* new MendRefused({
            operation: "message",
            tag: "ProtocolSessionNotLive",
            message: "This session has no live conversation; resume it first.",
          });
        // Keyed as Mend keys it: the same message id is the same turn, sent once.
        const id = `turn-${message.clientMessageId ?? "x"}`;
        const known = turnsOf(yield* read, sessionId).some((candidate) => candidate.id === id);
        if (!known) {
          yield* addTurn(sessionId, {
            id,
            input: message.input,
            status: "queued",
            selection: message.selection ?? null,
          });
        }
        const current = yield* read;
        const turn = turnsOf(current, sessionId).find((candidate) => candidate.id === id);
        if (turn === undefined) return yield* Effect.die("turn not recorded");
        if (!known) yield* PubSub.publish(sent, turn);
        if (current.lostAnswers > 0) {
          current.lostAnswers -= 1;
          return yield* new MendUnreachable({
            operation: "message",
            message: "Mend did not answer",
            cause: null,
          });
        }
        return turn;
      }),
    interruptTurn: (turnId) =>
      Effect.gen(function* () {
        yield* record({ _tag: "interrupt", turnId });
        const current = yield* read;
        yield* Effect.sleep(current.interruptDelay);
        yield* setTurn(turnId, "interrupted");
      }),
    turns: (sessionId) =>
      Effect.flatMap(read, (current) =>
        current.turnsRefused
          ? Effect.fail(
              new MendRefused({ operation: "turns", tag: null, message: "turns are refused" }),
            )
          : Effect.succeed([...turnsOf(current, sessionId)]),
      ),
    items: (sessionId, after, limit) =>
      Effect.map(read, (current) =>
        [...(current.items.get(sessionId)?.values() ?? [])]
          .filter((item) => item.seq > after)
          .toSorted((a, b) => a.seq - b.seq)
          .slice(0, limit),
      ),
    requests: (sessionId) =>
      Effect.map(read, (current) => [...(current.requests.get(sessionId)?.values() ?? [])]),
    respond: (requestId, answer) =>
      Effect.gen(function* () {
        yield* record({ _tag: "respond", requestId, answer });
        const current = yield* read;
        for (const requests of current.requests.values()) {
          const request = requests.get(requestId);
          if (request !== undefined) return request;
        }
        return yield* Effect.fail(notFound("request"));
      }),
    models: Effect.succeed([catalog]),
    // Subscribed before it says `resync`, as Mend's stream is: nothing after the read is lost.
    conversation: (sessionId) =>
      Stream.unwrap(
        Effect.map(PubSub.subscribe(events), (subscription) =>
          Stream.concat(
            Stream.succeed<ConversationEvent>({ type: "resync", reason: "subscribed" }),
            Stream.fromSubscription(subscription).pipe(
              Stream.filter((entry) => entry.sessionId === sessionId),
              Stream.map((entry) => entry.event),
            ),
          ),
        ),
      ),
  };
  return { api, control };
});

/** The memory Mend behind `MendApi`, and its controls behind `MendMemory`. */
export const layerMendMemory: Layer.Layer<MendApi | MendMemory> = Layer.effectContext(
  Effect.map(makeMemory, ({ api, control }) =>
    Context.make(MendApi, MendApi.of(api)).pipe(Context.add(MendMemory, MendMemory.of(control))),
  ),
);
