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
  PubSub,
  Schedule,
  type Scope,
  Semaphore,
  Stream,
} from "effect";

import { makeApprovals } from "./approvals.ts";
import { type Choice, configOptionsOf, selectionOf, withConfigValue } from "./choice.ts";
import { makeConversationView } from "./conversation-view.ts";
import type { FolderHandoff } from "./folder.ts";
import type { MendApi, MendError } from "./mend-api.ts";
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
interface Active {
  turnId: AgentTurnId | null;
  cancelRequested: boolean;
  startToolOpen: boolean;
  readonly cancelled: Deferred.Deferred<void>;
  readonly done: Deferred.Deferred<StopReason, RpcFailure>;
}

/** How long a cancel waits for Mend to take the interrupt: bb kills the agent 4 s after a stop. */
const INTERRUPT_WITHIN = Duration.millis(2_500);
/** How often a prompt reads its turn when the stream says nothing. */
const TURN_POLL = Duration.seconds(5);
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
    const { wire, mend, folder, registry, settings } = deps;
    const { localId, cwd } = init;
    const lock = yield* Semaphore.make(1);
    const fibers = yield* FiberSet.make();
    const nudges = yield* PubSub.unbounded<void>();
    let attached: Attached | null = null;
    let choice = init.choice;
    let active: Active | null = null;
    let following = false;
    let sessionUrl = "";
    let view = makeConversationView({ folder: cwd, sessionUrl });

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
    });

    const rowOf = (session: Attached): RegistryRow => ({
      localId,
      sessionId: session.sessionId,
      worktreeId: session.worktreeId,
      server: deps.server,
      cwd,
      threadId: settings.threadId,
      client: settings.client,
      harness: session.harness,
      createdAt: init.createdAt,
      updatedAt: "",
    });

    const remember = (session: Attached) =>
      Effect.flatMap(deps.now, (now) => registry.put({ ...rowOf(session), updatedAt: now })).pipe(
        Effect.catch((error) =>
          Effect.logWarning("mend acp could not record the session", error.message),
        ),
      );

    const readItems = (sessionId: SessionId): Effect.Effect<ReadonlyArray<AgentItem>, MendError> =>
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

    // ─── Following the conversation ───────────────────────────────────────────

    /** Bring the tool level with everything Mend holds; `ask` asks the pending approvals too. */
    const reconcile = (session: Attached, emit: boolean, ask: boolean) =>
      Effect.gen(function* () {
        const [turns, items] = yield* Effect.all(
          [mend.turns(session.sessionId), readItems(session.sessionId)],
          {
            concurrency: "unbounded",
          },
        );
        yield* sendAll(view.replay({ turns, items }, emit));
        if (ask) {
          const requests = yield* mend.requests(session.sessionId);
          yield* Effect.forEach(requests, askFor, { discard: true });
        }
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

    const startTool = `mend-start:${localId}`;
    const startLines: Array<string> = [];
    const startStep = (line: string) =>
      Effect.suspend(() => {
        startLines.push(line);
        return send({
          sessionUpdate: "tool_call_update",
          toolCallId: startTool,
          content: [{ type: "content", content: { type: "text", text: startLines.join("\n") } }],
        });
      });

    const closeStartTool = (prompt: Active, status: "completed" | "failed", line: string) =>
      Effect.suspend(() => {
        if (!prompt.startToolOpen) return Effect.void;
        prompt.startToolOpen = false;
        startLines.push(line);
        return send({
          sessionUpdate: "tool_call_update",
          toolCallId: startTool,
          status,
          content: [{ type: "content", content: { type: "text", text: startLines.join("\n") } }],
        });
      });

    const attachTo = (session: Attached, how: Attachment, leftOut: ReadonlyArray<LeftOut> = []) =>
      Effect.gen(function* () {
        attached = session;
        sessionUrl = yield* mend.sessionUrl(session.sessionId).pipe(Effect.orElseSucceed(() => ""));
        view = makeConversationView({ folder: cwd, sessionUrl });
        yield* remember(session);
        yield* deps.signal({
          _tag: "Attached",
          localId,
          cwd,
          sessionId: session.sessionId,
          worktreeId: session.worktreeId,
          how,
          leftOut,
        });
      });

    /** Send the prompt as its own turn, never a steer, keyed so a retry cannot send it twice. */
    const sendTurn = (session: Attached, prompt: Active, text: string) =>
      Effect.gen(function* () {
        const selection = selectionOf(session.harness, choice);
        const turn = yield* mend.sendTurn(
          session.sessionId,
          new SendSessionMessageRequest({
            input: MessageInput.make(text),
            clientMessageId: yield* deps.newId,
            queue: true,
            resume: true,
            ...(selection === null ? {} : { selection }),
          }),
        );
        prompt.turnId = turn.id;
        view.ownTurn(turn.id);
        return turn.id;
      });

    /** The first prompt: the folder handed off, held, the agent started, then the turn. */
    const startSession = (prompt: Active, text: string) =>
      Effect.gen(function* () {
        prompt.startToolOpen = true;
        yield* send({
          sessionUpdate: "tool_call",
          toolCallId: startTool,
          title: "Starting the Mend session",
          kind: "other",
          status: "in_progress",
        });
        yield* startStep("Copying this folder's branch, with its uncommitted files, to Mend");
        const where = yield* folder.projectOf(cwd);
        const handed = yield* folder.handOff(where, init.harness).pipe(Effect.uninterruptible);
        const session: Attached = {
          sessionId: handed.sessionId,
          worktreeId: handed.worktreeId,
          harness: init.harness,
        };
        yield* attachTo(session, "started", handed.leftOut);
        yield* startStep(
          `${handed.replayed ? "Already handed off" : "Handed off"} as ${handed.worktreeName} into ${where.project.name} · your checkout is unchanged`,
        );
        yield* mend
          .launchConversation(session.sessionId, {
            model: choice.model,
            effort: choice.effort,
            permissionMode: choice.approvals,
          })
          .pipe(
            Effect.catchTag("MendRefused", (refused) =>
              // A replayed handoff whose agent already runs takes the turn as it is.
              refused.tag === "SessionAgentLive" ? Effect.void : Effect.fail(refused),
            ),
          );
        yield* startStep(`Starting ${session.harness} in the session's workspace · ${sessionUrl}`);
        yield* ensureFollowing(session);
        return yield* sendTurn(session, prompt, text);
      }).pipe(Effect.tapError((error) => closeStartTool(prompt, "failed", error.message)));

    /** Read the turn until it ends; the stream's word reads it at once, a quiet one every 5 s. */
    const waitTurn = (session: Attached, prompt: Active, turnId: AgentTurnId) =>
      Effect.scoped(
        Effect.gen(function* () {
          const heard = yield* PubSub.subscribe(nudges);
          for (;;) {
            const turns = yield* mend.turns(session.sessionId);
            const turn = turns.find((candidate) => candidate.id === turnId);
            if (turn !== undefined && turn.status !== "queued")
              yield* closeStartTool(prompt, "completed", "The agent is working on your prompt");
            if (turn !== undefined && TERMINAL.has(turn.status)) return turn;
            yield* Effect.race(PubSub.take(heard), Effect.sleep(TURN_POLL));
          }
        }),
      );

    const runTurn = (prompt: Active, text: string) =>
      Effect.gen(function* () {
        const session = attached;
        const turnId =
          session === null
            ? yield* startSession(prompt, text)
            : yield* sendTurn(session, prompt, text);
        const current = attached;
        if (current === null)
          return yield* new RpcFailure({ code: RpcCode.internalError, message: "No session" });
        yield* ensureFollowing(current);
        // A cancel that came before the turn had an id interrupts it now.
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
      const text = promptTextOf(blocks, cwd);
      if ("refused" in text) return yield* invalidParams(text.refused);
      const current: Active = {
        turnId: null,
        cancelRequested: false,
        startToolOpen: false,
        cancelled: yield* Deferred.make<void>(),
        done: yield* Deferred.make<StopReason, RpcFailure>(),
      };
      active = current;
      // The turn runs in the bridge's scope: a cancel answers at once and never waits on it.
      yield* background("running a turn", runTurn(current, text.text));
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

    const cancel = Effect.suspend(() =>
      active === null
        ? Effect.void
        : Deferred.succeed(active.cancelled, undefined).pipe(Effect.asVoid),
    );

    // ─── Options and attaching ─────────────────────────────────────────────────

    const harness = () => attached?.harness ?? init.harness;

    const state = Effect.gen(function* () {
      const catalog = yield* deps.catalogOf(harness());
      return {
        configOptions: configOptionsOf(catalog, choice),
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
      const next = withConfigValue(choice, configId, value, catalog);
      if (typeof next === "string") return yield* invalidParams(next);
      choice = next;
      return configOptionsOf(catalog, choice);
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
      if (attached === null || attached.sessionId !== target.sessionId)
        yield* attachTo(target, how);
      // Replayed, or taken as the tool has it, before the answer: the stream follows from here.
      yield* lock.withPermit(reconcile(target, replay, false)).pipe(Effect.mapError(rpcOf));
      yield* ensureFollowing(target);
    });

    return { localId, cwd, state, prompt, cancel, setConfig, attach, post: send };
  });
