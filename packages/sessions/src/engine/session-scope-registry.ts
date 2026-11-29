import type { ConversationCursor } from "@mend/api-contracts/conversation-events";
import type { SessionId } from "@mend/domain";
import {
  Context,
  Duration,
  Effect,
  Fiber,
  FiberMap,
  Layer,
  Option,
  RcMap,
  Scope,
  Semaphore,
  Stream,
  SubscriptionRef,
} from "effect";

import {
  type ConversationFeed,
  type ConversationFrame,
  makeConversationFeed,
} from "./conversation-feed.ts";

/**
 * Who holds a session's launch gate in this process (`launch-gate.ts`). A launch verb holds it as
 * `launch`; work between launches (a display going back, ADR 0020) holds it as `between`. Each
 * hold has a turn of its own, so whoever waits for one knows when that hold, and not a later one,
 * has ended.
 */
export type SessionGate =
  | { readonly _tag: "Free" }
  | {
      readonly _tag: "Held";
      readonly holder: "launch" | "between";
      readonly turn: number;
      /** Waiting for this holder alone (`awaitCurrent`): a new Stop cancels them. */
      readonly waiters: number;
      /** Bumped by every cancellation of this holder's waiters. */
      readonly cancels: number;
    };

/** A launch waiting on its worktree's previous executor (`awaitWorktreeHolder`). */
export type WorktreeWait = "none" | "waiting" | "stopped";

/**
 * What of a session is under way in this process, in memory. The session's row says what it is;
 * this says what this process is doing about it right now, and is gone once nothing is.
 *
 * Every field is held by whoever set it: a launch holds its session's scope from admission to its
 * end, a Stop from its entry to its tail's end. So a scope nobody holds is at `idle`, and dropping
 * it after its idle time loses nothing.
 */
export interface SessionLiveState {
  readonly gate: SessionGate;
  /** Holds of the gate so far: the next hold's turn. */
  readonly turns: number;
  /** The last turn one of whose waiters retried admission after it ended: the others give way. */
  readonly admittedTurn: number;
  /** Launches waiting for work between launches to end: under way already, so a Stop finds them. */
  readonly queued: number;
  /**
   * A conversation launch is under way (`launchProtocol`), from its admission to its end: a message
   * sent meanwhile waits for its process (SLNT-1237).
   */
  readonly conversationStarting: boolean;
  /**
   * Its owner stopped it while a launch was under way (alpha 2026-10-01, 3c4e991b): the launch
   * stands down before its agent starts, or is stopped again as it ends.
   */
  readonly stoppedDuringLaunch: boolean;
  readonly worktreeWait: WorktreeWait;
  /** Stops asked and not yet answered: a planned relaunch picked up meanwhile launches nothing. */
  readonly stopsAsked: number;
  /** Stops in flight, from entry to their tail's end: a discard waits for all of them. */
  readonly stopsInFlight: number;
  /** A forked stop tail (harvest, then the sweep) is still running. */
  readonly stopTail: boolean;
  /**
   * When its executor's capture status was last read (epoch ms): at most one read per interval.
   * A cadence, not work: it does not keep the scope open, and is forgotten with it.
   */
  readonly statusReadAt: number | null;
}

export const idleState: SessionLiveState = {
  gate: { _tag: "Free" },
  turns: 0,
  admittedTurn: -1,
  queued: 0,
  conversationStarting: false,
  stoppedDuringLaunch: false,
  worktreeWait: "none",
  stopsAsked: 0,
  stopsInFlight: 0,
  stopTail: false,
  statusReadAt: null,
};

/** A launch of the session is under way, or waits for work between launches to end. */
export const launchUnderWay = (state: SessionLiveState): boolean =>
  (state.gate._tag === "Held" && state.gate.holder === "launch") || state.queued > 0;

/** A Stop of the session has been asked and not yet answered. */
export const stopUnderWay = (state: SessionLiveState): boolean => state.stopsAsked > 0;

/**
 * Nothing of the session is under way here. The turn counters and the status-read cadence are
 * bookkeeping, not work.
 */
export const isIdle = (state: SessionLiveState): boolean =>
  state.gate._tag === "Free" &&
  state.queued === 0 &&
  !state.conversationStarting &&
  !state.stoppedDuringLaunch &&
  state.worktreeWait === "none" &&
  state.stopsAsked === 0 &&
  state.stopsInFlight === 0 &&
  !state.stopTail;

/**
 * One session's live runtime in this process, closed as a whole: its background fibers are
 * interrupted, its locks dropped, its state and its conversation feed forgotten. Further
 * per-session resources belong here too, acquired in `lookup` into `scope`.
 */
export interface SessionScope {
  readonly sessionId: SessionId;
  readonly scope: Scope.Scope;
  readonly state: SubscriptionRef.SubscriptionRef<SessionLiveState>;
  /** The session's background work, by name: one fiber per name, all ended with the scope. */
  readonly fibers: FiberMap.FiberMap<string>;
  /** One permit per name, for work on the session that must not overlap itself. */
  readonly permit: (name: string) => Semaphore.Semaphore;
  /** The conversation as it happens: what a live process streams, for whoever watches. */
  readonly conversation: ConversationFeed;
}

export interface SessionScopeRegistryShape {
  /** Runs `effect` with the session's scope held, made on first use. */
  readonly hold: (
    sessionId: SessionId,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** `hold`, handing `f` the session's scope. */
  readonly use: <A, E, R>(
    sessionId: SessionId,
    f: (scope: SessionScope) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  /**
   * The session's state, read synchronously: for a predicate between two yields, where an effect
   * would let another fiber in. `idle` when nothing holds the session.
   */
  readonly peek: (sessionId: SessionId) => SessionLiveState;
  readonly state: (sessionId: SessionId) => Effect.Effect<SessionLiveState>;
  /** Changes the state in one step and answers what `f` says. */
  readonly modify: <B>(
    sessionId: SessionId,
    f: (state: SessionLiveState) => readonly [B, SessionLiveState],
  ) => Effect.Effect<B>;
  readonly update: (
    sessionId: SessionId,
    f: (state: SessionLiveState) => SessionLiveState,
  ) => Effect.Effect<void>;
  /** The state now and every change after it, holding the session while the stream runs. */
  readonly changes: (sessionId: SessionId) => Stream.Stream<SessionLiveState>;
  /** Waits until the state satisfies `predicate`, and answers that state. */
  readonly awaitState: (
    sessionId: SessionId,
    predicate: (state: SessionLiveState) => boolean,
  ) => Effect.Effect<SessionLiveState>;
  /**
   * Forks `effect` as the session's background work named `name`, interrupting one of that name
   * already running. The fiber holds the session's scope until it ends, and ends with it.
   */
  readonly fork: <A, E, R>(
    sessionId: SessionId,
    name: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<Fiber.Fiber<A, E>, never, R>;
  /** `fork`, unless work of that name already runs: then nothing is forked (`None`). */
  readonly forkIfMissing: <A, E, R>(
    sessionId: SessionId,
    name: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<Option.Option<Fiber.Fiber<A, E>>, never, R>;
  /** Runs `effect` under the session's permit `name`. */
  readonly withPermit: (
    sessionId: SessionId,
    name: string,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /**
   * The session is gone (its row removed): its background work is interrupted, except the fiber
   * asking, which ends on its own, and its scope closes once nothing holds it.
   */
  readonly evict: (sessionId: SessionId) => Effect.Effect<void>;
  /** How many sessions have a scope open in this process. */
  readonly live: Effect.Effect<number>;
  /**
   * The session's conversation feed, kept open as `name`'s background work until `until` ends: a
   * live process publishes to it for as long as it runs, and whoever watches meanwhile hears it.
   */
  readonly holdConversation: (
    sessionId: SessionId,
    name: string,
    until: Effect.Effect<void>,
  ) => Effect.Effect<ConversationFeed>;
  /**
   * The session's conversation after `after`, as `ConversationFeed.subscribe` says, holding the
   * session while the stream runs.
   */
  readonly conversation: (
    sessionId: SessionId,
    after: ConversationCursor | null,
  ) => Stream.Stream<ConversationFrame>;
}

/**
 * How long a session's scope outlives the last thing that held it: longer than the slowest
 * cadence kept in its state (capture status reads, 45 s by default), so a running session's
 * cadence holds; short enough that a server's settled sessions keep nothing for long.
 */
export const SESSION_SCOPE_IDLE = Duration.minutes(5);

/**
 * Each session's live runtime in this process, one `Scope` per session (`SessionScope`). A scope
 * is made when something first holds the session and closed `SESSION_SCOPE_IDLE` after the last
 * holder lets go, so a session that has settled keeps nothing here: no lock, no fiber, no state.
 */
export class SessionScopeRegistry extends Context.Service<
  SessionScopeRegistry,
  SessionScopeRegistryShape
>()("@mend/sessions/engine/SessionScopeRegistry") {
  static readonly make: Effect.Effect<SessionScopeRegistryShape, never, Scope.Scope> = Effect.gen(
    function* () {
      // Read synchronously by `peek`; each entry is added and removed by its scope's own
      // lifecycle, so it holds exactly the scopes that are open.
      const open = new Map<SessionId, SubscriptionRef.SubscriptionRef<SessionLiveState>>();

      const scopes = yield* RcMap.make({
        lookup: (sessionId: SessionId) =>
          Effect.gen(function* () {
            const scope = yield* Effect.scope;
            const state = yield* SubscriptionRef.make(idleState);
            const fibers = yield* FiberMap.make<string>();
            const permits = new Map<string, Semaphore.Semaphore>();
            yield* Effect.acquireRelease(
              Effect.sync(() => open.set(sessionId, state)),
              () =>
                Effect.sync(() => {
                  if (open.get(sessionId) === state) open.delete(sessionId);
                }),
            );
            const permit = (name: string) => {
              const known = permits.get(name);
              if (known !== undefined) return known;
              const made = Semaphore.makeUnsafe(1);
              permits.set(name, made);
              return made;
            };
            const conversation = yield* makeConversationFeed;
            return { sessionId, scope, state, fibers, permit, conversation } satisfies SessionScope;
          }),
        idleTimeToLive: SESSION_SCOPE_IDLE,
      });

      // The hold has a scope of its own, given only to the `RcMap`: `f` keeps whatever `Scope` its
      // caller provides, so a held effect's resources stay its caller's.
      const use = <A, E, R>(
        sessionId: SessionId,
        f: (scope: SessionScope) => Effect.Effect<A, E, R>,
      ): Effect.Effect<A, E, R> =>
        Effect.scopedWith((holding) =>
          RcMap.get(scopes, sessionId).pipe(
            Effect.provideService(Scope.Scope, holding),
            Effect.flatMap(f),
          ),
        );

      const hold =
        (sessionId: SessionId) =>
        <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          use(sessionId, () => effect);

      const peek = (sessionId: SessionId): SessionLiveState => {
        const state = open.get(sessionId);
        return state === undefined ? idleState : SubscriptionRef.getUnsafe(state);
      };

      const modify = <B>(
        sessionId: SessionId,
        f: (state: SessionLiveState) => readonly [B, SessionLiveState],
      ) => use(sessionId, (session) => SubscriptionRef.modify(session.state, f));

      const changes = (sessionId: SessionId): Stream.Stream<SessionLiveState> =>
        Stream.unwrap(
          Effect.map(RcMap.get(scopes, sessionId), (session) =>
            SubscriptionRef.changes(session.state),
          ),
        );

      // The fiber starts at once, so it holds the scope before the caller lets go of it.
      const fork = <A, E, R>(sessionId: SessionId, name: string, effect: Effect.Effect<A, E, R>) =>
        use(sessionId, (session) => FiberMap.run(session.fibers, name, hold(sessionId)(effect)));

      const forkIfMissing = <A, E, R>(
        sessionId: SessionId,
        name: string,
        effect: Effect.Effect<A, E, R>,
      ): Effect.Effect<Option.Option<Fiber.Fiber<A, E>>, never, R> =>
        use(sessionId, (session) =>
          FiberMap.hasUnsafe(session.fibers, name)
            ? Effect.succeedNone
            : Effect.asSome(FiberMap.run(session.fibers, name, hold(sessionId)(effect))),
        );

      const evict = (sessionId: SessionId) =>
        Effect.gen(function* () {
          const session = yield* Effect.scoped(RcMap.getOption(scopes, sessionId));
          if (Option.isSome(session)) {
            const self = Fiber.getCurrent();
            const others = [...session.value.fibers].flatMap(([name, fiber]) =>
              fiber === self ? [] : [name],
            );
            yield* Effect.forEach(others, (name) => FiberMap.remove(session.value.fibers, name), {
              discard: true,
            });
          }
          yield* RcMap.invalidate(scopes, sessionId);
        });

      return SessionScopeRegistry.of({
        hold,
        use,
        peek,
        state: (sessionId) => Effect.sync(() => peek(sessionId)),
        modify,
        update: (sessionId, f) => modify(sessionId, (state) => [undefined, f(state)] as const),
        changes,
        awaitState: (sessionId, predicate) =>
          changes(sessionId).pipe(
            Stream.filter(predicate),
            Stream.runHead,
            Effect.map(Option.getOrElse(() => peek(sessionId))),
          ),
        fork,
        forkIfMissing,
        withPermit: (sessionId, name) => (effect) =>
          use(sessionId, (session) => session.permit(name).withPermit(effect)),
        evict,
        live: Effect.sync(() => open.size),
        holdConversation: (sessionId, name, until) =>
          use(sessionId, (session) =>
            FiberMap.run(session.fibers, name, hold(sessionId)(until)).pipe(
              Effect.as(session.conversation),
            ),
          ),
        conversation: (sessionId, after) =>
          Stream.unwrap(
            Effect.flatMap(RcMap.get(scopes, sessionId), (session) =>
              session.conversation.subscribe(after),
            ),
          ),
      });
    },
  );

  static readonly layer: Layer.Layer<SessionScopeRegistry> = Layer.effect(this, this.make);
}
