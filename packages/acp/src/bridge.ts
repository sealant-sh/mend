import { SendSessionMessageRequest } from "@mend/api-contracts";
import type { ConversationEvent } from "@mend/api-contracts/conversation-events";
import type { AgentTurnId, SessionId } from "@mend/domain";
import { type AgentItem, type HarnessModelCatalog, MessageInput } from "@mend/domain/workbench";
import type { LeftOut } from "@mend/local-git/handoff";
import {
  Cause,
  Deferred,
  Duration,
  Effect,
  FiberSet,
  Option,
  PubSub,
  Schedule,
  type Scope,
  Semaphore,
  Stream,
} from "effect";

import { makeApprovals } from "./approvals.ts";
import {
  type Choice,
  choiceOfSession,
  configOptionsOf,
  withApprovalsPin,
  selectionOf,
  withConfigValue,
} from "./choice.ts";
import { makeConversationView } from "./conversation-view.ts";
import type { FolderHandoff, HandoffAttempt, Superseded } from "./folder.ts";
import type { MendApi, MendError, TurnFacts } from "./mend-api.ts";
import { promptTextOf } from "./prompt-text.ts";
import {
  type ConfigOption,
  invalidParams,
  RpcCode,
  RpcFailure,
  type SessionUpdate,
  type StopReason,
  type PromptBlock,
  authRequired,
  unknownSession,
} from "./protocol.ts";
import type { Registry, RegistryRow } from "./registry.ts";
import type { AcpSettingsShape } from "./settings.ts";
import { makeStartTool, type StartHolder } from "./start-tool.ts";
import type { AcpWire } from "./wire.ts";

/** What a turn that failed answers its prompt with: Mend's words for the failure. */
export const TURN_FAILED = 1000;

/** How a bridge came to its Mend session. */
export type Attachment = "started" | "joined" | "loaded" | "resumed";

/**
 * What happens to a bridge's session that another part of `mend acp` may follow: the live copy
 * of the session's files (ADR 0029, "The live copy") starts on `Attached`, passes on
 * `TurnEnded` and `Resynced`, and ticks while a turn runs, from `TurnStarted` to `TurnEnded`.
 */
export type BridgeSignal =
  | {
      readonly _tag: "Attached";
      readonly localId: string;
      readonly cwd: string;
      readonly sessionId: string;
      readonly worktreeId: string | null;
      readonly how: Attachment;
      /** What the handoff left in the folder (`started` only): ignored files, `.env` files and the rest. */
      readonly leftOut: ReadonlyArray<LeftOut>;
    }
  | { readonly _tag: "TurnStarted"; readonly localId: string; readonly sessionId: string }
  | { readonly _tag: "TurnEnded"; readonly localId: string; readonly sessionId: string }
  | { readonly _tag: "Resynced"; readonly localId: string; readonly sessionId: string };

/** The Mend session a bridge drives. */
export interface Attached {
  readonly sessionId: SessionId;
  readonly worktreeId: string | null;
  readonly harness: string;
}

/** Everything a bridge uses, captured once by `Bridges`. */
export interface BridgeDeps {
  readonly wire: AcpWire["Service"];
  readonly mend: MendApi["Service"];
  readonly folder: FolderHandoff["Service"];
  readonly registry: Registry["Service"];
  readonly settings: AcpSettingsShape;
  readonly server: string;
  readonly catalogOf: (harness: string) => Effect.Effect<HarnessModelCatalog | undefined>;
  readonly signal: (signal: BridgeSignal) => Effect.Effect<void>;
  readonly newId: Effect.Effect<string>;
  readonly now: Effect.Effect<string>;
}

/** The modes a tool that predates config options shows (ACP "Session Modes"). */
export interface ModeState {
  readonly currentModeId: string;
  readonly availableModes: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}

export interface SessionState {
  readonly configOptions: ReadonlyArray<ConfigOption>;
  readonly modes: ModeState;
}

/** One ACP session: the tool's thread, and the Mend session it drives once there is one. */
export interface SessionBridge {
  readonly localId: string;
  readonly cwd: string;
  readonly state: Effect.Effect<SessionState>;
  readonly prompt: (blocks: ReadonlyArray<PromptBlock>) => Effect.Effect<StopReason, RpcFailure>;
  readonly cancel: Effect.Effect<void>;
  readonly setConfig: (
    configId: string,
    value: string,
  ) => Effect.Effect<ReadonlyArray<ConfigOption>, RpcFailure>;
  /** Drive a Mend session: replay its conversation first (`emit`), or take it as the tool has it. */
  /** Post an update into the thread: another part of `mend acp` reporting there, as a tool call. */
  readonly post: (update: SessionUpdate) => Effect.Effect<void>;
  readonly attach: (
    sessionId: SessionId,
    how: Attachment,
    replay: boolean,
  ) => Effect.Effect<void, RpcFailure>;
}

/** A prompt in flight. */
interface Active extends StartHolder {
  turnId: AgentTurnId | null;
  cancelRequested: boolean;
  /** Minted once for the prompt: every send of it, retries included, is the same turn to Mend. */
  readonly clientMessageId: string;
  readonly cancelled: Deferred.Deferred<void>;
  readonly done: Deferred.Deferred<StopReason, RpcFailure>;
}

/** How long a cancel waits for Mend to take the interrupt: bb kills the agent 4 s after a stop. */
const INTERRUPT_WITHIN = Duration.millis(2_500);
/** How many times a prompt is sent again when Mend did not answer: the same key each time. */
const SEND_RETRIES = 2;
/** How often a prompt reads its turn when the stream says nothing. */
const TURN_POLL = Duration.seconds(5);
/** How often a first prompt asks again to start its agent while the handoff's hold runs. */
const HOLD_POLL = Duration.seconds(1);
/** Items per page of the change feed (`ITEM_PAGE_SIZE` of `@mend/agent-conversation`). */
const ITEM_PAGE = 500;

const TERMINAL: ReadonlySet<string> = new Set(["completed", "interrupted", "failed", "cancelled"]);

/** A Mend failure as the JSON-RPC error a request answers with. */
export const rpcOf = (
  error: MendError | { readonly _tag: "FolderRefused"; readonly message: string },
): RpcFailure => {
  switch (error._tag) {
    case "MendAuthRequired":
      return authRequired(error.message);
    case "MendRefused":
    case "FolderRefused":
      return new RpcFailure({ code: RpcCode.internalError, message: error.message });
    case "MendUnreachable":
      return new RpcFailure({ code: RpcCode.internalError, message: error.message });
  }
};

/** Every item of a session, a page of the change feed at a time. */
const readItems = (
  mend: MendApi["Service"],
  sessionId: SessionId,
): Effect.Effect<ReadonlyArray<AgentItem>, MendError> =>
  Effect.gen(function* () {
    const items = new Map<string, AgentItem>();
    let after = 0;
    for (;;) {
      const page = yield* mend.items(sessionId, after, ITEM_PAGE);
      for (const item of page) items.set(item.id, item);
      const next = page.reduce((latest, item) => Math.max(latest, item.seq), after);
      if (page.length < ITEM_PAGE || next <= after) return [...items.values()];
      after = next;
    }
  });

/**
 * Record a bridge's session under its local id. A row belongs to the tool thread that made it: a
 * load or resume from another tool (Paseo importing bb's thread) drives the session without
 * rewriting whose it is, or that thread's restart could no longer find it.
 */
const remember = (
  deps: BridgeDeps,
  init: { readonly localId: string; readonly cwd: string; readonly createdAt: string },
  session: Attached,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const { registry, settings } = deps;
    const held = yield* registry.get(init.localId);
    if (
      Option.isSome(held) &&
      (held.value.client !== settings.client || held.value.threadId !== settings.threadId)
    )
      return;
    // A first prompt still open on this session keeps its mark until its first turn.
    const open =
      Option.isSome(held) &&
      (held.value.sessionId === null || held.value.sessionId === session.sessionId);
    const row: RegistryRow = {
      localId: init.localId,
      sessionId: session.sessionId,
      worktreeId: session.worktreeId,
      server: deps.server,
      cwd: init.cwd,
      threadId: settings.threadId,
      client: settings.client,
      harness: session.harness,
      createdAt: init.createdAt,
      updatedAt: yield* deps.now,
      ...(open && held.value.pending !== undefined ? { pending: held.value.pending } : {}),
    };
    yield* registry.put(row);
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("mend acp could not record the session", error.message),
    ),
  );

/** Who a first prompt's handoff is for: this bridge's row, written the moment Mend answers. */
const attemptOf = (
  deps: BridgeDeps,
  init: {
    readonly localId: string;
    readonly cwd: string;
    readonly harness: string;
    readonly createdAt: string;
  },
): HandoffAttempt => ({
  localId: init.localId,
  cwd: init.cwd,
  server: deps.server,
  harness: init.harness,
  createdAt: init.createdAt,
  record: (received) =>
    remember(deps, init, {
      sessionId: received.sessionId,
      worktreeId: received.worktreeId,
      harness: init.harness,
    }),
  superseded: (superseded) => reportSuperseded(deps, init.localId, superseded),
});

const SUPERSEDED_WORDS: Record<Superseded["outcome"], string> = {
  stopped: "the session that prompt started was stopped",
  "in-use": "the session that prompt started was in use, so it was left as it is",
  "not-stopped": "the session that prompt started could not be stopped · stop it in Mend",
};

/**
 * Say once, in the thread, that this session started from the folder as it is now, not from the
 * copy a stopped prompt sent before the folder changed, and what became of that prompt's session.
 */
const reportSuperseded = (
  deps: BridgeDeps,
  localId: string,
  superseded: Superseded | null,
): Effect.Effect<void> =>
  superseded === null
    ? Effect.void
    : deps.mend.sessionUrl(superseded.sessionId).pipe(
        Effect.orElseSucceed(() => ""),
        Effect.flatMap((url) =>
          deps.wire.notify("session/update", {
            sessionId: localId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: `mend-superseded:${superseded.sessionId}`,
              title: "Started from your folder as it is now",
              kind: "other",
              status: "completed",
              content: [
                {
                  type: "content",
                  content: {
                    type: "text",
                    text: `Your folder changed after the stopped prompt, so this session starts from it as it is now · ${SUPERSEDED_WORDS[superseded.outcome]}${url === "" ? "" : `: ${url}`}`,
                  },
                },
              ],
            },
          }),
        ),
      );

/**
 * An effect held until it is released, then run once: the copy is told of a handed-off session
 * only when the session is the thread's, so one a later prompt supersedes is never copied.
 */
const heldOnce = () => {
  let held: Effect.Effect<void> = Effect.void;
  return {
    hold: (effect: Effect.Effect<void>) => {
      held = effect;
    },
    release: Effect.suspend(() => {
      const now = held;
      held = Effect.void;
      return now;
    }),
  };
};

export const makeBridge = (
  deps: BridgeDeps,
  init: {
    readonly localId: string;
    readonly cwd: string;
    readonly harness: string;
    readonly choice: Choice;
    readonly createdAt: string;
  },
): Effect.Effect<SessionBridge, never, Scope.Scope> =>
  Effect.gen(function* () {
    const { wire, mend, folder } = deps;
    const { localId, cwd } = init;
    const lock = yield* Semaphore.make(1);
    const fibers = yield* FiberSet.make();
    const nudges = yield* PubSub.unbounded<void>();
    let attached: Attached | null = null;
    // `--approvals` decides Ask before acting for every turn: the tool's own setting is the one.
    const pin = deps.settings.approvals ?? null;
    let choice = withApprovalsPin(init.choice, pin);
    let active: Active | null = null;
    // False once a start stopped between the handoff and the agent: the next prompt launches it.
    let launched = true;
    // Set while the first prompt is open (`HandedOff.started`): the next prompt checks the folder
    // again, and the first turn sent closes it.
    let firstTurn: Effect.Effect<void> | null = null;
    // The copy hears of a handed-off session when its first turn is accepted or starts.
    const announce = heldOnce();
    // The latest prompt's way to Mend: settled once its turn is sent, or it stopped short.
    let dispatching: Deferred.Deferred<void> | null = null;
    let following = false;
    // Turns the person stopped: the tool's `cancelled` answers to their questions are the stop.
    const stoppedTurns = new Set<string>();
    let sessionUrl = "";
    // The checkout's top: the session's working directory mirrors it, whatever subfolder `cwd` is.
    let root: string | null = null;
    let view = makeConversationView({ folder: cwd, sessionUrl });

    const rootOfCwd = Effect.suspend(() =>
      root !== null
        ? Effect.succeed(root)
        : folder.rootOf(cwd).pipe(
            Effect.tap((top) =>
              Effect.sync(() => {
                root = top;
              }),
            ),
          ),
    );

    const send = (update: SessionUpdate) =>
      wire.notify("session/update", { sessionId: localId, update });
    const sendAll = (updates: ReadonlyArray<SessionUpdate>) =>
      Effect.forEach(updates, send, { discard: true });

    /** Run in the bridge's scope; a failure is logged, never lost. */
    const background = (name: string, effect: Effect.Effect<void, unknown>) =>
      effect.pipe(
        Effect.tapCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logWarning(`mend acp: ${name} stopped`, cause).pipe(
                Effect.annotateLogs({ localId }),
              ),
        ),
        Effect.ignore,
        FiberSet.run(fibers),
        Effect.asVoid,
      );

    const { askFor, answeredElsewhere } = makeApprovals({
      localId,
      wire,
      mend,
      send,
      background,
      toolCallIdOf: (providerItemId) => view.toolCallIdOf(providerItemId),
      sessionUrl: () => sessionUrl,
      bb: deps.settings.bb,
      stopped: (turnId) => stoppedTurns.has(turnId),
    });

    // ─── Following the conversation ───────────────────────────────────────────

    /** Bring the tool level with everything Mend holds; `ask` asks the pending approvals too. */
    const reconcile = (
      session: Attached,
      emit: boolean,
      ask: boolean,
    ): Effect.Effect<ReadonlyArray<TurnFacts>, MendError> =>
      Effect.gen(function* () {
        const [turns, items] = yield* Effect.all(
          [mend.turns(session.sessionId), readItems(mend, session.sessionId)],
          {
            concurrency: "unbounded",
          },
        );
        yield* sendAll(view.replay({ turns, items }, emit));
        if (ask) {
          const requests = yield* mend.requests(session.sessionId);
          yield* Effect.forEach(requests, askFor, { discard: true });
        }
        return turns;
      });

    const onEvent = (session: Attached, event: ConversationEvent) =>
      lock
        .withPermit(
          Effect.gen(function* () {
            switch (event.type) {
              case "resync":
                yield* reconcile(session, true, true);
                yield* deps.signal({ _tag: "Resynced", localId, sessionId: session.sessionId });
                break;
              case "turn.started":
                yield* announce.release;
                yield* deps.signal({ _tag: "TurnStarted", localId, sessionId: session.sessionId });
                yield* sendAll(view.turns(yield* mend.turns(session.sessionId), true));
                break;
              case "turn.completed":
              case "turn.failed":
              case "turn.cancelled":
                yield* sendAll(view.turns(yield* mend.turns(session.sessionId), true));
                break;
              case "item.delta":
                yield* sendAll(view.delta(event));
                break;
              case "item.upsert":
              case "item.completed":
                if (!view.knowsTurn(event.item.turnId))
                  yield* sendAll(view.turns(yield* mend.turns(session.sessionId), true));
                yield* sendAll(view.item(event.item, true));
                break;
              case "approval.requested":
                yield* askFor(event.request);
                break;
              case "approval.resolved":
                yield* answeredElsewhere(event.providerRequestId);
                break;
            }
          }),
        )
        .pipe(
          // A prompt waiting on its turn reads it again when a turn moved, or after a gap.
          Effect.andThen(
            event.type === "resync" || event.type.startsWith("turn.")
              ? PubSub.publish(nudges, undefined)
              : Effect.void,
          ),
        );

    const follow = (session: Attached) =>
      Effect.suspend(() =>
        mend
          .conversation(session.sessionId)
          .pipe(
            Stream.runForEach((event) =>
              onEvent(session, event).pipe(
                Effect.catch((error) =>
                  Effect.logWarning("mend acp could not read the conversation", error.message),
                ),
              ),
            ),
          ),
      ).pipe(
        Effect.tapError((error) =>
          Effect.logWarning(
            "mend acp: the conversation stream stopped · following again",
            error.message,
          ),
        ),
        // The stream ends only when Mend refuses it (signed out, a restart); the session goes on.
        Effect.retry(Schedule.spaced("5 seconds")),
        Effect.repeat(Schedule.spaced("5 seconds")),
      );

    const ensureFollowing = (session: Attached) =>
      Effect.suspend(() => {
        if (following) return Effect.void;
        following = true;
        return background("following the conversation", follow(session));
      });

    // ─── A prompt ──────────────────────────────────────────────────────────────

    const startTool = makeStartTool(localId, send);

    const attachTo = (session: Attached, how: Attachment, leftOut: ReadonlyArray<LeftOut> = []) =>
      Effect.gen(function* () {
        attached = session;
        sessionUrl = yield* mend.sessionUrl(session.sessionId).pipe(Effect.orElseSucceed(() => ""));
        view = makeConversationView({ folder: yield* rootOfCwd, sessionUrl });
        yield* remember(deps, init, session);
        // What the copy is told, for the caller to send when the session is the thread's.
        return deps.signal({
          _tag: "Attached",
          localId,
          cwd,
          sessionId: session.sessionId,
          worktreeId: session.worktreeId,
          how,
          leftOut,
        });
      });

    /**
     * Send the prompt as its own turn, never a steer. Its key is the prompt's own, so a send Mend
     * took but never answered, sent again, is the same turn.
     */
    const sendTurn = (session: Attached, prompt: Active, text: string) =>
      Effect.gen(function* () {
        const selection = selectionOf(session.harness, choice);
        const turn = yield* mend
          .sendTurn(
            session.sessionId,
            new SendSessionMessageRequest({
              input: MessageInput.make(text),
              clientMessageId: prompt.clientMessageId,
              queue: true,
              resume: true,
              ...(selection === null ? {} : { selection }),
            }),
          )
          .pipe(
            Effect.retry({
              times: SEND_RETRIES,
              schedule: Schedule.spaced("1 second"),
              while: (error) => error._tag === "MendUnreachable",
            }),
          );
        prompt.turnId = turn.id;
        view.ownTurn(turn.id);
        return turn.id;
      });

    /** A start the person stopped: what it made stays, and the next prompt carries on from it. */
    const stoppedShort = (prompt: Active) =>
      startTool
        .close(
          prompt,
          "completed",
          attached === null
            ? "Stopped before the session started · your next prompt starts it"
            : "Stopped before the agent started · your next prompt starts it, from your folder as it is then",
        )
        .pipe(Effect.as(null));

    /** The folder handed off and held with no agent: the first prompt's session. */
    const handOff = (prompt: Active) =>
      Effect.gen(function* () {
        yield* startTool.open(prompt);
        yield* startTool.step("Copying this folder's branch, with its uncommitted files, to Mend");
        const where = yield* folder.projectOf(cwd);
        const handed = yield* folder.handOff(where, attemptOf(deps, init), prompt.cancelled);
        const session: Attached = {
          sessionId: handed.sessionId,
          worktreeId: handed.worktreeId,
          harness: init.harness,
        };
        launched = false;
        announce.hold(yield* attachTo(session, "started", handed.leftOut));
        firstTurn = handed.started;
        yield* startTool.step(
          `${handed.replayed ? "Already handed off" : "Handed off"} as ${handed.worktreeName} into ${where.project.name} · your checkout is unchanged`,
        );
      });

    /**
     * One ask to start the session's agent: `held` while the handoff's hold is still bringing its
     * workspace up. Mend refuses a launch over any launch under way as `SessionAgentLive`, the
     * hold's included, and the handoff answers before a slow hold ends (46 s on Boat, SLNT-1676).
     * Only a session an agent was launched in takes the turn as it is: a replayed handoff.
     */
    const askLaunch = (session: Attached) =>
      mend
        .launchConversation(session.sessionId, {
          model: choice.model,
          effort: choice.effort,
          permissionMode: choice.approvals,
        })
        .pipe(
          Effect.as("launched" as const),
          Effect.catchTag("MendRefused", (refused) =>
            refused.tag === "SessionAgentLive"
              ? mend
                  .agentLaunched(session.sessionId)
                  .pipe(Effect.map((agent) => (agent ? ("launched" as const) : ("held" as const))))
              : Effect.fail(refused),
          ),
        );

    /**
     * The session's agent started, with the choice the person made, once the handoff's hold has
     * brought its workspace up. False when the person stopped the prompt while it waited.
     */
    const launch = (prompt: Active, session: Attached) =>
      Effect.gen(function* () {
        yield* startTool.open(prompt);
        let waiting = false;
        while ((yield* askLaunch(session)) === "held") {
          if (!waiting) {
            waiting = true;
            yield* startTool.step("Waiting for the session's workspace to come up");
          }
          const stopped = yield* Effect.raceFirst(
            Deferred.await(prompt.cancelled).pipe(Effect.as(true)),
            Effect.sleep(HOLD_POLL).pipe(Effect.as(false)),
          );
          if (stopped || prompt.cancelRequested) return false;
        }
        launched = true;
        yield* startTool.step(
          `Starting ${session.harness} in the session's workspace · ${sessionUrl}`,
        );
        return true;
      });

    /**
     * The prompt's way to a turn in Mend: the handoff and the agent's start first when the session
     * needs them. A cancel stops it at the next step, never after a step that changes Mend began:
     * before the handoff, before the launch, and before the turn is sent. Null when it stopped.
     */
    const dispatch = (prompt: Active, text: string) =>
      Effect.gen(function* () {
        if (prompt.cancelRequested) return null;
        if (attached === null || firstTurn !== null) {
          const handedOff = yield* handOff(prompt).pipe(
            Effect.as(true),
            Effect.catchTag("HandoffStopped", () => Effect.succeed(false)),
          );
          if (!handedOff) return yield* stoppedShort(prompt);
        }
        const session = attached;
        if (session === null)
          return yield* new RpcFailure({ code: RpcCode.internalError, message: "No session" });
        if (prompt.cancelRequested) return yield* stoppedShort(prompt);
        if (!launched && !(yield* launch(prompt, session))) return yield* stoppedShort(prompt);
        yield* ensureFollowing(session);
        if (prompt.cancelRequested) return yield* stoppedShort(prompt);
        const turnId = yield* sendTurn(session, prompt, text);
        yield* Effect.all([announce.release, firstTurn ?? Effect.void], { discard: true });
        firstTurn = null;
        return turnId;
      }).pipe(Effect.tapError((error) => startTool.close(prompt, "failed", error.message)));

    /** Read the turn until it ends; the stream's word reads it at once, a quiet one every 5 s. */
    const waitTurn = (session: Attached, prompt: Active, turnId: AgentTurnId) =>
      Effect.scoped(
        Effect.gen(function* () {
          const heard = yield* PubSub.subscribe(nudges);
          for (;;) {
            const turns = yield* mend.turns(session.sessionId);
            const turn = turns.find((candidate) => candidate.id === turnId);
            if (turn !== undefined && turn.status !== "queued")
              yield* startTool.close(prompt, "completed", "The agent is working on your prompt");
            if (turn !== undefined && TERMINAL.has(turn.status)) return turn;
            yield* Effect.race(PubSub.take(heard), Effect.sleep(TURN_POLL));
          }
        }),
      );

    const runTurn = (
      prompt: Active,
      text: string,
      previous: Deferred.Deferred<void> | null,
      dispatched: Deferred.Deferred<void>,
    ) =>
      Effect.gen(function* () {
        // A prompt sent after a cancelled one waits for that one to reach Mend or stop short:
        // two prompts never hand off, launch or send at once.
        if (previous !== null) yield* Deferred.await(previous);
        const turnId = yield* dispatch(prompt, text).pipe(
          Effect.ensuring(Deferred.succeed(dispatched, undefined)),
        );
        if (turnId === null) return "cancelled" as const;
        const current = attached;
        if (current === null)
          return yield* new RpcFailure({ code: RpcCode.internalError, message: "No session" });
        // A cancel that came while the turn was being sent interrupts it now.
        if (prompt.cancelRequested) {
          yield* mend.interruptTurn(turnId).pipe(Effect.ignore);
          return "cancelled" as const;
        }
        const turn = yield* waitTurn(current, prompt, turnId);
        // Every update of the turn reaches the tool before its prompt is answered.
        yield* lock.withPermit(reconcile(current, true, false)).pipe(Effect.ignore);
        yield* deps.signal({ _tag: "TurnEnded", localId, sessionId: current.sessionId });
        if (turn.status === "completed") return "end_turn" as const;
        if (turn.status === "failed")
          return yield* new RpcFailure({
            code: TURN_FAILED,
            message: turn.error ?? "The turn failed in Mend",
          });
        return "cancelled" as const;
      }).pipe(
        Effect.mapError((error) => (error instanceof RpcFailure ? error : rpcOf(error))),
        Effect.exit,
        Effect.flatMap((exit) => Deferred.done(prompt.done, exit)),
      );

    const cancelFlow = (prompt: Active) =>
      Effect.gen(function* () {
        prompt.cancelRequested = true;
        if (prompt.turnId !== null)
          yield* mend.interruptTurn(prompt.turnId).pipe(
            Effect.timeout(INTERRUPT_WITHIN),
            Effect.catch((error) =>
              Effect.logWarning("mend acp: the interrupt was not confirmed", error),
            ),
          );
        return "cancelled" as const;
      });

    const prompt = Effect.fn("SessionBridge.prompt")(function* (
      blocks: ReadonlyArray<PromptBlock>,
    ) {
      if (active !== null)
        return yield* new RpcFailure({
          code: RpcCode.invalidRequest,
          message: "A prompt is already running in this session",
        });
      const text = promptTextOf(blocks, yield* rootOfCwd, deps.settings.bb);
      if ("refused" in text) return yield* invalidParams(text.refused);
      const current: Active = {
        turnId: null,
        cancelRequested: false,
        startToolOpen: false,
        clientMessageId: yield* deps.newId,
        cancelled: yield* Deferred.make<void>(),
        done: yield* Deferred.make<StopReason, RpcFailure>(),
      };
      active = current;
      const previous = dispatching;
      const dispatched = yield* Deferred.make<void>();
      dispatching = dispatched;
      // The turn runs in the bridge's scope: a cancel answers at once and never waits on it.
      yield* background("running a turn", runTurn(current, text.text, previous, dispatched));
      return yield* Effect.raceFirst(
        Deferred.await(current.done),
        Deferred.await(current.cancelled).pipe(Effect.andThen(cancelFlow(current))),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (active === current) active = null;
          }),
        ),
      );
    });

    const cancel = Effect.suspend(() => {
      if (active === null) return Effect.void;
      if (active.turnId !== null) stoppedTurns.add(active.turnId);
      return Deferred.succeed(active.cancelled, undefined).pipe(Effect.asVoid);
    });

    // ─── Options and attaching ─────────────────────────────────────────────────

    const harness = () => attached?.harness ?? init.harness;

    const state = Effect.gen(function* () {
      const catalog = yield* deps.catalogOf(harness());
      return {
        configOptions: configOptionsOf(catalog, choice, pin !== null),
        modes: {
          currentModeId: choice.mode,
          availableModes: [
            { id: "default", name: "Default" },
            { id: "plan", name: "Plan" },
          ],
        },
      };
    });

    const setConfig = Effect.fn("SessionBridge.setConfig")(function* (
      configId: string,
      value: string,
    ) {
      const catalog = yield* deps.catalogOf(harness());
      if (configId === "approvals" && pin !== null)
        return yield* invalidParams("Ask before acting follows the tool's permission setting");
      const next = withConfigValue(choice, configId, value, catalog);
      if (typeof next === "string") return yield* invalidParams(next);
      choice = next;
      return configOptionsOf(catalog, choice, pin !== null);
    });

    const attach = Effect.fn("SessionBridge.attach")(function* (
      sessionId: SessionId,
      how: Attachment,
      replay: boolean,
    ) {
      const session = yield* mend
        .session(sessionId)
        .pipe(
          Effect.mapError((error) =>
            error._tag === "MendRefused" && error.tag === "NotFound"
              ? unknownSession(sessionId)
              : rpcOf(error),
          ),
        );
      const target: Attached = {
        sessionId: session.id,
        worktreeId: session.worktreeId,
        harness: session.harness,
      };
      const fresh = attached === null || attached.sessionId !== target.sessionId;
      if (fresh) {
        yield* Effect.flatten(attachTo(target, how));
        // A session handed off and held with no agent (a start stopped before its launch) is
        // launched by the next prompt.
        launched = session.mode !== null;
      }
      // Replayed, or taken as the tool has it, before the answer: the stream follows from here.
      yield* lock
        .withPermit(
          Effect.gen(function* () {
            // Each load replays the whole conversation: a view of its own, never one that has
            // already sent it.
            if (replay) view = makeConversationView({ folder: yield* rootOfCwd, sessionUrl });
            const turns = yield* reconcile(target, replay, false);
            // A session reopened keeps what its turns ran with, "Ask before acting" above all.
            if (fresh)
              choice = withApprovalsPin(choiceOfSession(turns, session.launchPermission), pin);
          }),
        )
        .pipe(Effect.mapError(rpcOf));
      yield* ensureFollowing(target);
    });

    return { localId, cwd, state, prompt, cancel, setConfig, attach, post: send };
  });
