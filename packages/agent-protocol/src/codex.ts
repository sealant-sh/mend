import { turnSelectionOf, turnSelectionRefusal, type TurnSelection } from "@mend/domain/workbench";
import type {
  AgentApprovalDecision,
  AgentEvent,
  AgentEventItem,
  AgentInputAnswers,
  AgentInputQuestion,
  AgentItemKind,
  AgentItemStatus,
  AgentRequestKind,
  AgentTurnUsage,
  UnreachableCause,
  McpAppModelContext,
} from "@mend/domain/workbench";
import { Effect, Deferred, PubSub, Schema, Stream } from "effect";

import { codexModelsFrom } from "./advertised-models.ts";
import {
  CodexRpcNotSent,
  CodexRpcRejected,
  CodexRpcMaybeSent,
  refused,
  steerFailure,
  undelivered,
  type CodexRpcFailure,
} from "./codex-steer.ts";
import { withoutEndpoint } from "./endpoint-words.ts";
import { inputQuestionsOf } from "./input-questions.ts";
import { capItemText } from "./item-text.ts";
import { makeCodexMcpApps } from "./mcp-apps.ts";
import { compactMendPageCall } from "./mend-page-call.ts";
import { compactMendProofCall } from "./mend-proof-call.ts";
import { compactMendScreenCall } from "./mend-screen-call.ts";
import { createNdjsonDecoder, logDroppedNdjsonLines } from "./ndjson.ts";
import { readOutput } from "./output-reader.ts";
import {
  AgentProtocolError,
  AgentTurnDeliveryError,
  type AgentAdapter,
  type AgentBackgroundWork,
  type AgentQuiescence,
  type AgentSession,
  type AgentStartOptions,
  type AgentSteerAcceptance,
  type AgentSteerInput,
  type AgentOutputGap,
  type AgentTransport,
} from "./types.ts";
import {
  arrayField,
  commandLineOf,
  countField,
  decodeEach,
  integerField,
  isJsonObject,
  isUnknownArray,
  type JsonObject,
  type JsonRpcId,
  objectField,
  objectOf,
  rpcIdOf,
  stringField,
  tolerant,
} from "./wire.ts";

interface PendingRpcRequest {
  readonly method: string;
  readonly deferred: Deferred.Deferred<unknown, CodexRpcRejected | AgentProtocolError>;
}

interface PendingServerRequest {
  readonly id: JsonRpcId;
  readonly kind: "approval" | "input";
}

/** An app-server method this Codex does not offer: what it would have said is not known. */
const REFUSED = Symbol("refused");

/**
 * Why a turn's error says Codex could not connect (docs/adr/0018, decision 11): 0.160.1 ends it
 * with `httpConnectionFailed` and no HTTP status, in words that do not say why the connection
 * failed. Null for every other error.
 */
const connectionFailureOf = (error: JsonObject | null): UnreachableCause | null => {
  const failed = objectField(objectField(error, "codexErrorInfo"), "httpConnectionFailed");
  return failed !== null && (failed["httpStatusCode"] ?? null) === null
    ? "connection-failed"
    : null;
};

const requestKey = (id: JsonRpcId): string => `${typeof id === "number" ? "n" : "s"}:${id}`;

const protocolError = (operation: string, message: string, cause: unknown): AgentProtocolError =>
  new AgentProtocolError({ adapter: "codex", operation, message, cause });

const turnUndelivered = (
  certainty: AgentTurnDeliveryError["certainty"],
  message: string,
  cause: unknown,
) => new AgentTurnDeliveryError({ adapter: "codex", certainty, message, cause });

const turnFailure = (failure: CodexRpcFailure): AgentProtocolError | AgentTurnDeliveryError => {
  switch (failure._tag) {
    case "CodexRpcNotSent":
      return turnUndelivered("not-written", failure.error.message, failure.error);
    case "CodexRpcMaybeSent":
      return turnUndelivered("uncertain", failure.error.message, failure.error);
    case "CodexRpcRejected":
      return protocolError("response", failure.message, failure.error);
  }
};

/**
 * Prefix of a turn Codex opened itself (a goal continuing, a queued prompt, the mailbox): the rest
 * is Codex's own turn id.
 */
export const CODEX_HARNESS_TURN_REASON = "Codex started a turn on its own";

/**
 * Codex counts as settled this long after its last `turn/completed` or `item/completed` with no
 * `turn/started` since: goals, the mailbox and queued prompts start turns on their own after one
 * (docs/adr/0016, decision 6).
 */
export const CODEX_SETTLE_MS = 1_000;

/** What a resume that cannot find its thread says: the turn fails, and nothing was sent. */
export const CODEX_THREAD_NOT_FOUND =
  "Codex could not find this conversation's thread. Nothing was sent.";

/**
 * Codex's own words for a thread it cannot find, and nothing else, so an unrelated failure
 * (an unknown model or config field, an "unknown error") keeps Codex's message. Taken from
 * codex-rs (refs clone 59f18e8, 2026-10-01): `thread/resume` by id answers
 * `no rollout found for thread id <id>` when the rollout is gone (the local thread store's
 * `read_thread`, and `thread_store_resume_read_error` in `app-server`'s thread processor), and
 * the app-server's other thread routes answer `thread not found: <id>`.
 */
const CODEX_THREAD_NOT_FOUND_ERRORS = [
  /^no rollout found for thread id \S+$/,
  /^thread not found: \S+$/,
];

const isCodexThreadNotFound = (message: string): boolean =>
  CODEX_THREAD_NOT_FOUND_ERRORS.some((pattern) => pattern.test(message.trim()));

const encodeLine = (value: unknown): Uint8Array =>
  new TextEncoder().encode(`${JSON.stringify(value)}\n`);

const itemKind = (value: string | null): AgentItemKind => {
  switch (value) {
    case "userMessage":
      return "user-message";
    case "agentMessage":
      return "assistant-message";
    case "reasoning":
      return "reasoning";
    case "plan":
    case "todoList":
      return "plan";
    case "commandExecution":
      return "command-execution";
    case "fileChange":
      return "file-change";
    case "webSearch":
      return "web-search";
    case "mcpToolCall":
    case "dynamicToolCall":
    case "collabAgentToolCall":
      return "tool-call";
    case "error":
      return "error";
    default:
      return "other";
  }
};

const itemTitle = (item: JsonObject, kind: AgentItemKind): string | null => {
  const direct = stringField(item, "title") ?? stringField(item, "name");
  if (direct !== null) return direct;
  if (kind === "command-execution") {
    const command = commandLineOf(item["command"]);
    if (command !== null) return command;
  }
  if (kind === "file-change") return stringField(item, "path");
  return null;
};

const itemText = (item: JsonObject): string | null =>
  stringField(item, "text") ?? stringField(item, "message") ?? stringField(item, "output");

const turnIdFrom = (params: JsonObject, currentTurnId: string | null): string | null =>
  stringField(params, "turnId") ?? stringField(objectField(params, "turn"), "id") ?? currentTurnId;

const usageFrom = (value: unknown): AgentTurnUsage | null => {
  if (!isJsonObject(value)) return null;
  const total = objectField(value, "total") ?? value;
  const inputTokens = countField(total, "inputTokens") ?? countField(total, "input_tokens");
  const outputTokens = countField(total, "outputTokens") ?? countField(total, "output_tokens");
  const cachedInputTokens =
    countField(total, "cachedInputTokens") ?? countField(total, "cached_input_tokens");
  const totalTokens = countField(total, "totalTokens") ?? countField(total, "total_tokens");
  const contextWindow =
    countField(value, "modelContextWindow") ?? countField(value, "model_context_window");
  if (
    inputTokens === null &&
    outputTokens === null &&
    cachedInputTokens === null &&
    totalTokens === null &&
    contextWindow === null
  ) {
    return null;
  }
  const contextTokens = countField(objectField(value, "last"), "totalTokens");
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    totalTokens,
    contextWindow,
    ...(contextTokens === null ? {} : { contextTokens }),
  };
};

const approvalDecision = (decision: AgentApprovalDecision): string =>
  decision === "accept-for-session" ? "acceptForSession" : decision;

const completedTurnStatus = (
  status: string | null,
): "completed" | "interrupted" | "failed" | "cancelled" => {
  switch (status) {
    case "interrupted":
      return "interrupted";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    default:
      return "completed";
  }
};

const codexInputAnswers = (
  answers: AgentInputAnswers,
): Readonly<Record<string, { readonly answers: ReadonlyArray<string> }>> =>
  Object.fromEntries(
    Object.entries(answers).map(([questionId, values]) => [questionId, { answers: values }]),
  );

const requestKind = (method: string): AgentRequestKind => {
  switch (method) {
    case "item/commandExecution/requestApproval":
      return "command-approval";
    case "item/fileChange/requestApproval":
      return "file-change-approval";
    case "item/tool/requestUserInput":
      return "user-input";
    default:
      return "unknown";
  }
};

const questionsFrom = (params: JsonObject): ReadonlyArray<AgentInputQuestion> | null =>
  inputQuestionsOf(params["questions"], (id) => id ?? null);

const requestTitle = (params: JsonObject): string | null =>
  commandLineOf(params["command"]) ??
  stringField(params, "reason") ??
  stringField(params, "toolName");

/** One model in `model/list`'s answer, with the defaults a turn that names none would use. */
const CodexModelWire = Schema.Struct({
  id: tolerant(Schema.String),
  model: tolerant(Schema.String),
  isDefault: tolerant(Schema.Boolean),
  defaultReasoningEffort: tolerant(Schema.String),
});
const codexModelsOf = decodeEach(Schema.decodeUnknownOption(CodexModelWire));

/** One terminal in `thread/backgroundTerminals/list`'s answer; one without a process id is skipped. */
const BackgroundTerminalWire = Schema.Struct({
  processId: Schema.String,
  command: tolerant(Schema.String),
});
const backgroundTerminalsOf = decodeEach(Schema.decodeUnknownOption(BackgroundTerminalWire));

/** Codex app-server JSON-RPC adapter over NDJSON stdio. */
export const CodexAdapter: AgentAdapter = {
  // Every notification names its turn.
  turnsByOrder: false,
  start: (transport: AgentTransport, options: AgentStartOptions) =>
    Effect.gen(function* () {
      const events = yield* PubSub.unbounded<AgentEvent>({ replay: 32 });
      const pendingRpc = new Map<string, PendingRpcRequest>();
      const pendingServer = new Map<string, PendingServerRequest>();
      const items = new Map<string, AgentEventItem>();
      const decoder = createNdjsonDecoder();
      const rehydrate = options.rehydrate;
      // Replay includes responses to the PREVIOUS Mend process's requests, and
      // its ids also started at 0 — epoch-prefixed string ids keep a stale
      // response from ever resolving a new call (requestKey namespaces by type).
      const rpcIdPrefix = rehydrate === undefined ? null : `m${crypto.randomUUID().slice(0, 8)}`;
      let nextId = 0;
      const mintRpcId = (): JsonRpcId =>
        rpcIdPrefix === null ? nextId++ : `${rpcIdPrefix}:${nextId++}`;
      // Known before the output reader starts on a rehydrate, so a replayed sub-agent's message is
      // told from this conversation's own from the first line.
      let threadId: string | null =
        rehydrate === undefined ? null : (options.providerSessionId ?? null);
      let nativeFormat: {
        readonly historyMode: "legacy" | "paginated";
        readonly version: string;
      } | null = null;
      let currentTurnId: string | null = null;
      // Turns Mend already recorded for this process, before a restart: a replayed start of one is
      // not news. Any other turn that starts with no send out is one Codex started on its own.
      const recordedTurns = new Set(rehydrate?.replayProviderTurnIds ?? []);
      // What a new sender's turn waits for (docs/adr/0016, decision 6): turns on the threads this
      // one spawned (sub-agents, reported as `turn/*` for their own thread ids), and when Codex
      // last finished something, for the settle.
      const childTurns = new Map<string, string>();
      let sendInFlight = false;
      let compactionStart: Deferred.Deferred<string, AgentProtocolError> | null = null;
      let lastFinishedAt: number | null = null;
      let lastStartedAt: number | null = null;
      let latestUsage: { readonly turnId: string; readonly usage: AgentTurnUsage | null } | null =
        null;
      let transportFailure: AgentProtocolError | null = null;
      const readTransportFailure = (): AgentProtocolError | null => transportFailure;
      let closed = false;

      const publish = (harnessEvent: AgentEvent): Effect.Effect<void> => {
        const event = withoutEndpoint(harnessEvent, options.endpoint);
        return (options.onEvent === undefined ? Effect.void : options.onEvent(event)).pipe(
          Effect.andThen(PubSub.publish(events, event)),
          Effect.asVoid,
        );
      };

      const send = (value: unknown): Effect.Effect<void, AgentProtocolError> =>
        transport.send(encodeLine(value));

      /**
       * Codex answers accepted requests immediately (a turn/start response is the turn object,
       * not the finished turn), so a quiet minute means the process is wedged, not thinking.
       * The timeout keeps launchInternal and the dispatch permit from hanging forever on a
       * binary that starts but never speaks.
       */
      const REQUEST_TIMEOUT = "60 seconds";

      const call = Effect.fn("CodexAdapter.call")(function* (method: string, params: JsonObject) {
        if (transportFailure !== null) {
          return yield* new CodexRpcNotSent({ error: transportFailure });
        }
        const id = mintRpcId();
        const deferred = yield* Deferred.make<unknown, CodexRpcRejected | AgentProtocolError>();
        pendingRpc.set(requestKey(id), { method, deferred });
        // Re-check after registering: a transport failure that swept pendingRpc between the
        // first check and the set would otherwise leave this deferred waiting forever. Read
        // through a call so control-flow narrowing does not reduce the check to `never`.
        const sweptFailure = readTransportFailure();
        if (sweptFailure !== null) {
          pendingRpc.delete(requestKey(id));
          return yield* new CodexRpcNotSent({ error: sweptFailure });
        }
        yield* send({ method, id, params }).pipe(
          // However the send ended, nothing awaits this answer now: an entry left would wait
          // for good.
          Effect.onError(() => Effect.sync(() => pendingRpc.delete(requestKey(id)))),
          Effect.mapError((error) => new CodexRpcMaybeSent({ error })),
        );
        return yield* Deferred.await(deferred).pipe(
          Effect.onInterrupt(() => Effect.sync(() => pendingRpc.delete(requestKey(id)))),
          Effect.timeoutOrElse({
            duration: REQUEST_TIMEOUT,
            orElse: () =>
              Effect.sync(() => pendingRpc.delete(requestKey(id))).pipe(
                Effect.andThen(
                  Effect.fail(
                    protocolError(
                      method,
                      `Codex did not answer ${method} within ${REQUEST_TIMEOUT}.`,
                      null,
                    ),
                  ),
                ),
              ),
          }),
          Effect.mapError((error) =>
            error instanceof CodexRpcRejected ? error : new CodexRpcMaybeSent({ error }),
          ),
        );
      });

      const request = (method: string, params: JsonObject) =>
        call(method, params).pipe(
          Effect.mapError((failure: CodexRpcFailure) =>
            failure._tag === "CodexRpcRejected"
              ? protocolError("response", failure.message, failure.error)
              : failure.error,
          ),
        );

      const sendResponse = (
        id: JsonRpcId,
        result: unknown,
      ): Effect.Effect<void, AgentProtocolError> => send({ id, result });

      const updateItem = (update: AgentEventItem): Effect.Effect<void> => {
        const item = compactMendProofCall(compactMendScreenCall(compactMendPageCall(update)));
        items.set(item.providerItemId, item);
        return publish({ _tag: "item.updated", item });
      };

      /**
       * Codex samples a model response again when it loses one mid-stream, and starts the retry's
       * message under a new id without completing or withdrawing the lost one: no `error` between
       * them, and `turn/completed` lists only the retry (Codex 0.160.1, check VM, 3 Dec 2026). A
       * turn's messages stream one at a time, so a message that starts while an earlier one of its
       * turn is still being written is that one's retry. It carries on under the lost message's
       * item and starts its text again: the reply reads the retry once, never the lost words
       * followed by the retry's, cut mid-sentence and stored that way for good (SLNT-1496).
       */
      const writingMessage = new Map<string, string>(); // providerTurnId → providerItemId
      const retryOf = new Map<string, string>(); // the retry's id → the lost message's id
      const messageItemId = (
        reported: string,
        providerTurnId: string,
        status: AgentItemStatus,
      ): string => {
        const writing = writingMessage.get(providerTurnId);
        const known = retryOf.get(reported);
        const providerItemId =
          known ??
          (status === "in-progress" && writing !== undefined && writing !== reported
            ? writing
            : reported);
        if (providerItemId !== reported) retryOf.set(reported, providerItemId);
        if (status === "in-progress") writingMessage.set(providerTurnId, providerItemId);
        else if (writing === providerItemId) writingMessage.delete(providerTurnId);
        return providerItemId;
      };

      const lifecycleItem = (params: JsonObject, status: AgentItemStatus): Effect.Effect<void> => {
        const raw = objectField(params, "item");
        const reported = stringField(raw, "id") ?? stringField(params, "itemId");
        const providerTurnId = turnIdFrom(params, currentTurnId);
        if (raw === null || reported === null || providerTurnId === null) return Effect.void;
        const providerItemId =
          stringField(raw, "type") === "agentMessage"
            ? messageItemId(reported, providerTurnId, status)
            : reported;
        const kind = itemKind(stringField(raw, "type"));
        return updateItem({
          providerItemId,
          providerTurnId,
          kind,
          status,
          title: itemTitle(raw, kind),
          text: itemText(raw),
          data: stringField(raw, "type") === "plan" ? { _tag: "ProposedPlan" } : raw,
        });
      };

      /**
       * Codex records a steer's words as a user message once it takes them into the turn's
       * history, under the id `turn/steer` sent as `clientUserMessageId` (Codex 0.146 and later).
       * The model reads them in its next request: Codex 0.160.1 recorded them 0.3 s after the
       * steer, while a command the model had started still ran. Mend sends no such id with
       * `turn/start`, so a user message that carries one is a steer Codex has taken. A sub-agent's
       * messages never get here (`handleMessage`).
       */
      const steerTaken = (params: JsonObject): Effect.Effect<void> => {
        const item = objectField(params, "item");
        if (stringField(item, "type") !== "userMessage") return Effect.void;
        const steerId = stringField(item, "clientId");
        return steerId === null ? Effect.void : publish({ _tag: "steer.taken", steerId });
      };

      const contentDelta = (params: JsonObject): Effect.Effect<void> => {
        const reported = stringField(params, "itemId");
        const providerTurnId = turnIdFrom(params, currentTurnId);
        const delta = stringField(params, "delta");
        if (reported === null || providerTurnId === null || delta === null || delta === "") {
          return Effect.void;
        }
        const providerItemId = retryOf.get(reported) ?? reported;
        const previous = items.get(providerItemId);
        const next: AgentEventItem =
          previous === undefined
            ? {
                providerItemId,
                providerTurnId,
                kind: "other",
                status: "in-progress",
                title: null,
                text: delta,
                data: null,
              }
            : { ...previous, text: capItemText(`${previous.text ?? ""}${delta}`) };
        return publish({
          _tag: "content.delta",
          providerItemId,
          providerTurnId,
          delta,
        }).pipe(Effect.andThen(updateItem(next)));
      };

      const handleServerRequest = (message: JsonObject, method: string, id: JsonRpcId) => {
        const params = objectField(message, "params") ?? {};
        const kind = requestKind(method);
        if (kind === "unknown") {
          return send({
            id,
            error: { code: -32601, message: `Method not found: ${method}` },
          }).pipe(Effect.catch(() => Effect.void));
        }
        const providerRequestId = requestKey(id);
        // Replay of a request answered before the restart: the harness got its
        // response long ago — re-opening (or re-answering it at close) is wrong.
        if (
          rehydrate !== undefined &&
          rehydrate.resolvedProviderRequestIds.has(providerRequestId)
        ) {
          return Effect.void;
        }
        pendingServer.set(providerRequestId, {
          id,
          kind: kind === "user-input" ? "input" : "approval",
        });
        const providerTurnId = turnIdFrom(params, currentTurnId);
        if (providerTurnId === null) {
          pendingServer.delete(providerRequestId);
          return sendResponse(
            id,
            kind === "user-input" ? { answers: {} } : { decision: "cancel" },
          ).pipe(Effect.catch(() => Effect.void));
        }
        return publish({
          _tag: "request.opened",
          request: {
            providerRequestId,
            providerTurnId,
            providerItemId: stringField(params, "itemId"),
            kind,
            title: requestTitle(params),
            detail: params,
            questions: kind === "user-input" ? questionsFrom(params) : null,
          },
        });
      };

      /** A message about a thread other than this conversation's own: one it spawned. */
      const childThreadOf = (params: JsonObject): string | null => {
        const about = stringField(params, "threadId");
        return about !== null && threadId !== null && about !== threadId ? about : null;
      };

      /**
       * A sub-agent's notification. Codex reports its turns, items and text under its own thread
       * id; the conversation is the parent's, so only when the sub-agent's turns start and end is
       * kept, for what a new sender's turn waits for (`quiescence`). Its items and text are not
       * this conversation's, and the parent's items show the sub-agent's spawn and result.
       */
      const handleChildNotification = (
        method: string,
        params: JsonObject,
        child: string,
      ): Effect.Effect<void> => {
        switch (method) {
          case "turn/started": {
            lastStartedAt = Date.now();
            const childTurn = turnIdFrom(params, null);
            if (childTurn !== null) childTurns.set(child, childTurn);
            return Effect.void;
          }
          case "turn/completed":
            lastFinishedAt = Date.now();
            childTurns.delete(child);
            return Effect.void;
          case "error": {
            // Logged, never the process's own failure: a sub-agent's error ends no parent turn.
            const message =
              stringField(params["error"], "message") ?? stringField(params, "message");
            return message === null
              ? Effect.void
              : publish({ _tag: "runtime.warning", message: `A Codex sub-agent: ${message}` });
          }
          default:
            return Effect.void;
        }
      };

      /**
       * A sub-agent's approval or question. Mend shows a person only the conversation's own, and a
       * sub-agent's would wait for an answer nobody can give, so it is answered at once: declined,
       * or with no answers. Declined, not cancelled: a cancel interrupts the sub-agent's turn with
       * no final answer, and the parent's `wait` for it never returned (check VM, 2 Dec 2026);
       * declined, the sub-agent carries on knowing the command did not run and reports back.
       */
      const answerChildRequest = (
        method: string,
        id: JsonRpcId,
        child: string,
      ): Effect.Effect<void> => {
        const kind = requestKind(method);
        const answer =
          kind === "unknown"
            ? send({ id, error: { code: -32601, message: `Method not found: ${method}` } })
            : sendResponse(id, kind === "user-input" ? { answers: {} } : { decision: "decline" });
        return answer.pipe(
          Effect.catch(() => Effect.void),
          Effect.andThen(
            kind === "unknown"
              ? Effect.void
              : publish({
                  _tag: "runtime.warning",
                  message: `Codex sub-agent ${child} asked for ${method}; Mend declined it, as only the conversation's own requests reach a person.`,
                }),
          ),
        );
      };

      const handleNotification = (method: string, params: JsonObject): Effect.Effect<void> => {
        switch (method) {
          case "turn/started": {
            lastStartedAt = Date.now();
            const providerTurnId = turnIdFrom(params, currentTurnId);
            if (providerTurnId === null) return Effect.void;
            // A turn Mend did not send: a goal continuing, a queued prompt, the mailbox. After a
            // restart too: one Mend recorded before it replays as before, and one Codex started
            // since (while Mend was away, or once it is back) is Codex's own, never dropped.
            const codexsOwn =
              !sendInFlight && currentTurnId === null && !recordedTurns.has(providerTurnId);
            currentTurnId = providerTurnId;
            const started = codexsOwn
              ? publish({
                  _tag: "harness-turn.started",
                  providerTurnId,
                  reason: CODEX_HARNESS_TURN_REASON,
                })
              : publish({ _tag: "turn.started", providerTurnId });
            const compacting = compactionStart;
            return compacting === null
              ? started
              : started.pipe(
                  Effect.andThen(Deferred.succeed(compacting, providerTurnId)),
                  Effect.asVoid,
                );
          }
          case "turn/completed": {
            lastFinishedAt = Date.now();
            const turn = objectField(params, "turn");
            const providerTurnId = stringField(turn, "id") ?? currentTurnId;
            if (providerTurnId === null) return Effect.void;
            const status = completedTurnStatus(stringField(turn, "status"));
            const error = stringField(objectField(turn, "error"), "message");
            const unreachable =
              status === "failed" ? connectionFailureOf(objectField(turn, "error")) : null;
            currentTurnId = null;
            writingMessage.delete(providerTurnId);
            return publish({
              _tag: "turn.completed",
              providerTurnId,
              status,
              usage: latestUsage?.turnId === providerTurnId ? latestUsage.usage : null,
              error,
              ...(unreachable === null ? {} : { unreachable }),
              ...(threadId === null || nativeFormat === null
                ? {}
                : {
                    nativeHistory: {
                      providerVersion: nativeFormat.version,
                      cutoff: {
                        provider: "codex",
                        threadId,
                        throughTurnId: providerTurnId,
                        historyMode: nativeFormat.historyMode,
                      },
                    },
                  }),
            });
          }
          case "item/started":
            return steerTaken(params).pipe(Effect.andThen(lifecycleItem(params, "in-progress")));
          case "item/completed":
            lastFinishedAt = Date.now();
            return lifecycleItem(params, "completed");
          case "item/agentMessage/delta":
          case "item/plan/delta":
          case "item/reasoning/textDelta":
          case "item/commandExecution/outputDelta":
            return contentDelta(params);
          case "turn/plan/updated": {
            const providerTurnId = turnIdFrom(params, currentTurnId);
            if (providerTurnId === null || !isUnknownArray(params["plan"])) return Effect.void;
            // This notification has no item id. Reuse one per native turn so each update
            // replaces the recorded checklist instead of adding another tool row.
            return updateItem({
              providerItemId: `plan:${providerTurnId}`,
              providerTurnId,
              kind: "plan",
              status: "completed",
              title: "Plan",
              text: null,
              data: {
                type: "todoList",
                plan: params["plan"],
                explanation: stringField(params, "explanation"),
              },
            });
          }
          case "thread/tokenUsage/updated": {
            const providerTurnId = turnIdFrom(params, currentTurnId);
            if (providerTurnId !== null) {
              latestUsage = { turnId: providerTurnId, usage: usageFrom(params["tokenUsage"]) };
            }
            return Effect.void;
          }
          case "error": {
            const message =
              stringField(params["error"], "message") ??
              stringField(params, "message") ??
              "Codex app-server reported an error.";
            // An error inside a turn is followed by that turn's `turn/completed`, which retries
            // or fails it; only an error outside any turn means the app-server itself failed.
            const insideTurn =
              params["willRetry"] === true || stringField(params, "turnId") !== null;
            return publish({ _tag: insideTurn ? "runtime.warning" : "runtime.error", message });
          }
          default:
            return Effect.void;
        }
      };

      const handleMessage = (value: unknown): Effect.Effect<void> => {
        if (!isJsonObject(value)) {
          return publish({ _tag: "runtime.warning", message: "Codex emitted a non-object line." });
        }
        const id = rpcIdOf(value["id"]);
        const method = stringField(value, "method");
        if (id !== null && method === null) {
          const pending = pendingRpc.get(requestKey(id));
          if (pending === undefined) return Effect.void;
          pendingRpc.delete(requestKey(id));
          const error = objectField(value, "error");
          if (error !== null) {
            return Deferred.fail(
              pending.deferred,
              new CodexRpcRejected({
                code: integerField(error, "code"),
                message: stringField(error, "message") ?? "Codex request failed.",
                error,
              }),
            ).pipe(Effect.asVoid);
          }
          const result = value["result"];
          const readyThreadId =
            pending.method === "thread/start" || pending.method === "thread/resume"
              ? stringField(objectField(result, "thread"), "id")
              : null;
          return Effect.gen(function* () {
            if (readyThreadId !== null) {
              threadId = readyThreadId;
              yield* publish({ _tag: "session.ready", providerSessionId: readyThreadId });
            }
            yield* Deferred.succeed(pending.deferred, result);
          });
        }
        if (method === null) return Effect.void;
        // Sorted once, here: a sub-agent's messages carry its own thread id, and none of them
        // reaches what the conversation's turns are made of.
        const params = objectField(value, "params") ?? {};
        const child = childThreadOf(params);
        if (id !== null) {
          return child === null
            ? handleServerRequest(value, method, id)
            : answerChildRequest(method, id, child);
        }
        return child === null
          ? handleNotification(method, params)
          : handleChildNotification(method, params, child);
      };

      const handleLine = (line: string): Effect.Effect<void> => {
        try {
          const value: unknown = JSON.parse(line);
          return handleMessage(value);
        } catch (cause) {
          const error = protocolError("decode", "Codex emitted malformed NDJSON.", cause);
          return publish({ _tag: "runtime.warning", message: error.message });
        }
      };

      const handleBytes = (bytes: Uint8Array): Effect.Effect<void, AgentProtocolError> =>
        Effect.forEach(decoder.push(bytes), handleLine, { discard: true }).pipe(
          Effect.andThen(logDroppedNdjsonLines(decoder, "Codex")),
          Effect.andThen(
            decoder.atLineBoundary() && transport.acknowledgeOutput !== undefined
              ? transport.acknowledgeOutput()
              : Effect.void,
          ),
        );

      // Codex names the turn of every notification: a gap needs no more than a clean line start.
      const handleChunk = (chunk: Uint8Array | AgentOutputGap) =>
        "_tag" in chunk ? Effect.sync(() => decoder.gap()) : handleBytes(chunk);

      const failPendingRpc = (message: string, cause: unknown): Effect.Effect<void> =>
        Effect.gen(function* () {
          const error = protocolError("transport.output", message, cause);
          transportFailure = error;
          for (const pending of pendingRpc.values()) {
            yield* Deferred.fail(pending.deferred, error);
          }
          pendingRpc.clear();
          if (compactionStart !== null) yield* Deferred.fail(compactionStart, error);
        });

      yield* readOutput(
        "Codex",
        transport.output.pipe(
          Stream.runForEach(handleChunk),
          Effect.andThen(
            Effect.suspend(() => Effect.forEach(decoder.finish(), handleLine, { discard: true })),
          ),
        ),
        {
          ended: () =>
            failPendingRpc("Codex process output ended.", null).pipe(
              Effect.andThen(
                publish({ _tag: "runtime.error", message: "Codex process output ended." }),
              ),
            ),
          failed: (message, cause) =>
            failPendingRpc(message, cause).pipe(
              Effect.andThen(publish({ _tag: "runtime.error", message })),
            ),
        },
      ).pipe(Effect.forkScoped);

      if (rehydrate === undefined) {
        // Every turn/start sends collaborationMode, including Default and resets after Plan.
        // It requires experimentalApi, also used by resume with a path, native forks and shared control.
        yield* request("initialize", {
          clientInfo: { name: "mend", version: "0.0.0" },
          capabilities: {
            experimentalApi: true,
            extensions: {
              "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
            },
          },
        });
        yield* send({ method: "initialized" });

        // The workspace is the sandbox: Codex's own (bubblewrap) cannot start in one, as root or as
        // a person holding `CAP_FOWNER` (box, next.786, 2026-10-11), so `ask` restores approval
        // prompts only, as the terminal's `--sandbox danger-full-access --ask-for-approval
        // on-request` does. `workspace-write` failed every command an ask session ran.
        const threadParams = {
          cwd: options.cwd,
          config: { "tools.update_plan.enabled": true },
          approvalPolicy: options.permissionMode === "ask" ? "on-request" : "never",
          sandbox: "danger-full-access",
        };
        // A resume never forks (docs/adr/0016, decision 6): a thread Codex cannot find fails the
        // start, and nothing starts a new thread in its place. Starting a new conversation is
        // the person's explicit choice, never a silent one: a fresh thread under the same session
        // would carry its next turn into an empty conversation, and later turns would continue
        // that one.
        if (
          options.nativeBootstrap?.kind === "seed" &&
          options.nativeBootstrap.cutoff.provider !== "codex"
        )
          return yield* protocolError(
            "thread/fork",
            "The retained history is not Codex history.",
            null,
          );
        const fork = options.nativeBootstrap?.kind === "seed" ? options.nativeBootstrap : undefined;
        if (
          options.nativeBootstrap?.kind === "emptyOrigin" &&
          options.providerSessionId !== undefined
        )
          return yield* protocolError(
            "thread/start",
            "An empty origin cannot resume an existing native identity.",
            null,
          );
        const threadResult =
          fork !== undefined && fork.cutoff.provider === "codex"
            ? yield* request("thread/fork", {
                ...threadParams,
                threadId: fork.cutoff.threadId,
                path: fork.sourcePath,
                lastTurnId: fork.cutoff.throughTurnId,
              })
            : options.providerSessionId === undefined
              ? yield* request("thread/start", threadParams)
              : yield* request("thread/resume", {
                  ...threadParams,
                  threadId: options.providerSessionId,
                  // Codex keeps the history. Echoing every turn in this one reply can exceed
                  // the decoder's line limit. Only a fork needs turns to verify its cutoff.
                  excludeTurns: true,
                  ...(options.providerSessionPath === undefined
                    ? {}
                    : { path: options.providerSessionPath }),
                }).pipe(
                  Effect.mapError((error) =>
                    isCodexThreadNotFound(error.message)
                      ? protocolError("thread/resume", CODEX_THREAD_NOT_FOUND, error)
                      : error,
                  ),
                );
        threadId = stringField(objectField(threadResult, "thread"), "id");
        const thread = objectField(threadResult, "thread");
        const historyMode = stringField(thread, "historyMode");
        const version = stringField(thread, "cliVersion");
        if ((historyMode === "legacy" || historyMode === "paginated") && version !== null)
          nativeFormat = { historyMode, version };
        if (threadId === null) {
          return yield* protocolError(
            "thread/start",
            "Codex did not return a thread id.",
            threadResult,
          );
        }
        if (fork !== undefined && fork.cutoff.provider === "codex") {
          const turns = arrayField(thread, "turns");
          if (
            nativeFormat === null ||
            threadId === fork.cutoff.threadId ||
            stringField(thread, "forkedFromId") !== fork.cutoff.threadId ||
            turns === null ||
            stringField(turns.at(-1), "id") !== fork.cutoff.throughTurnId
          )
            return yield* protocolError(
              "thread/fork",
              "Codex did not prove a distinct native fork through the selected response.",
              null,
            );
        }
        yield* publish({ _tag: "session.ready", providerSessionId: threadId });
      } else {
        // The app-server never observed a disconnect — it is initialized and its
        // thread is open. Re-handshaking would double-initialize; seed instead.
        if (options.providerSessionId === undefined) {
          return yield* protocolError(
            "rehydrate",
            "Codex rehydrate needs the durable thread id.",
            null,
          );
        }
        yield* publish({ _tag: "session.ready", providerSessionId: options.providerSessionId });
      }

      const listModels = Effect.fnUntraced(function* (includeHidden: boolean) {
        const rows: Array<unknown> = [];
        let cursor: string | null = null;
        // Keep the read bounded even when a workspace repeats its cursor.
        for (let page = 0; page < 5; page++) {
          const result: unknown = yield* request("model/list", {
            includeHidden,
            cursor,
            limit: 100,
          });
          rows.push(
            ...(arrayField(result, "data") ?? [])
              .filter((row) => includeHidden || objectOf(row)?.["hidden"] !== true)
              .slice(0, 100),
          );
          cursor = stringField(result, "nextCursor");
          if (!cursor) return rows;
        }
        return [];
      });

      const advertisedModels = listModels(false).pipe(Effect.map(codexModelsFrom));

      const sendTurn = Effect.fn("CodexAdapter.sendTurn")(function* (
        input: string,
        selection?: TurnSelection | null,
        context?: { readonly appContext: ReadonlyArray<McpAppModelContext> },
      ) {
        if (threadId === null) {
          return yield* turnUndelivered("not-written", "Codex thread is not ready.", null);
        }
        if (closed) {
          return yield* turnUndelivered("not-written", "The Codex session is closed.", null);
        }
        const requested =
          selection ??
          (options.model === undefined && options.effort === undefined
            ? null
            : turnSelectionOf("codex", options.model, options.effort));
        if (requested !== null) {
          const refusal = turnSelectionRefusal("codex", requested);
          if (refusal !== null) return yield* protocolError("turn/start", refusal, null);
        }
        if (input.trim() === "/compact") {
          const started = yield* Deferred.make<string, AgentProtocolError>();
          compactionStart = started;
          sendInFlight = true;
          // Unlike turn/start, this RPC returns {}. The root turn/started notification owns
          // its native id; a fast completion must not be resurrected after the RPC replies.
          return yield* call("thread/compact/start", { threadId }).pipe(
            Effect.mapError(turnFailure),
            Effect.andThen(
              Deferred.await(started).pipe(
                Effect.timeoutOrElse({
                  duration: REQUEST_TIMEOUT,
                  orElse: () =>
                    Effect.fail(
                      protocolError(
                        "thread/compact/start",
                        "Codex accepted compaction but did not report its turn id.",
                        null,
                      ),
                    ),
                }),
                Effect.mapError((error) => turnUndelivered("uncertain", error.message, error)),
              ),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                compactionStart = null;
                sendInFlight = false;
              }),
            ),
          );
        }
        let model = requested?.model ?? null;
        let effort: string | null = requested?.effort ?? null;
        if (model === null || effort === null) {
          // Public null preserves Codex's sticky settings. Compile explicit defaults from its
          // own catalog instead, so a previous turn's override cannot leak into this one.
          const models = codexModelsOf(yield* listModels(true));
          const selected =
            model === null
              ? models.find((entry) => entry.isDefault === true)
              : models.find((entry) => entry.model === model || entry.id === model);
          if (model === null) model = selected?.model ?? null;
          if (effort === null) effort = selected?.defaultReasoningEffort ?? null;
          if (model === null || effort === null)
            return yield* protocolError(
              "selection",
              "Codex did not report this model's defaults. Select a named model and reasoning effort before sending again. No prompt was sent.",
              null,
            );
        }
        // A queued choice can outlive a login change. Check the actual sender's
        // entitlement before asking Codex for the more expensive tier.
        if (requested?.speed === "ultrafast") {
          const advertised = yield* advertisedModels;
          if (!advertised.some((row) => row.id === model && row.speeds?.includes("ultrafast"))) {
            return yield* protocolError(
              "selection",
              "Codex didn’t offer Ultrafast for this model and login. Choose another speed. No prompt was sent.",
              null,
            );
          }
        }
        sendInFlight = true;
        const result = yield* call("turn/start", {
          threadId,
          input: [{ type: "text", text: input }],
          model,
          effort,
          // Codex keeps the last tier when omitted. A complete Standard selection clears Fast.
          serviceTier:
            requested?.speed === "fast" || requested?.speed === "ultrafast"
              ? requested.speed
              : "default",
          approvalPolicy:
            (requested?.permissionMode ?? options.permissionMode) === "ask"
              ? "on-request"
              : "never",
          collaborationMode: {
            mode: requested?.interactionMode ?? "default",
            settings: { model, reasoning_effort: effort, developer_instructions: null },
          },
          ...(context === undefined || context.appContext.length === 0
            ? {}
            : {
                additionalContext: Object.fromEntries(
                  context.appContext.map((entry) => [
                    `mcp_app_${entry.itemId.replace(/[^\w.-]/g, "_")}`,
                    { kind: "untrusted", value: entry.text },
                  ]),
                ),
              }),
        }).pipe(
          Effect.mapError(turnFailure),
          Effect.ensuring(Effect.sync(() => (sendInFlight = false))),
        );
        const providerTurnId = stringField(objectField(result, "turn"), "id");
        if (providerTurnId === null) {
          return yield* turnUndelivered("uncertain", "Codex did not return a turn id.", result);
        }
        currentTurnId = providerTurnId;
        return providerTurnId;
      });

      const interrupt = Effect.fn("CodexAdapter.interrupt")(function* () {
        if (threadId === null || currentTurnId === null) return;
        yield* request("turn/interrupt", { threadId, turnId: currentTurnId });
      });

      const steer = Effect.fn("CodexAdapter.steer")(function* (input: AgentSteerInput) {
        if (currentTurnId === null) {
          return yield* refused(input, "no-active-turn", null, "Codex has no running turn.");
        }
        if (currentTurnId !== input.expectedTurnId) {
          return yield* refused(
            input,
            "target-changed",
            currentTurnId,
            "Codex is running another turn.",
          );
        }
        if (threadId === null || closed) {
          return yield* undelivered("not-written", "The Codex session is closed.", null);
        }
        const reply = yield* call("turn/steer", {
          threadId,
          // Codex puts it on the user message it records when it takes the words into the turn.
          clientUserMessageId: input.id,
          input: [{ type: "text", text: input.input }],
          expectedTurnId: input.expectedTurnId,
        }).pipe(Effect.mapError((failure) => steerFailure(input, failure)));
        const acknowledged = stringField(reply, "turnId");
        if (acknowledged !== input.expectedTurnId) {
          return yield* undelivered(
            "uncertain",
            acknowledged === null
              ? "Codex answered turn/steer without a turn id."
              : `Codex answered turn/steer for turn ${acknowledged}.`,
            reply,
          );
        }
        const acceptance: AgentSteerAcceptance = {
          _tag: "ProviderAcknowledged",
          providerTurnId: acknowledged,
        };
        return acceptance;
      });

      const respond = Effect.fn("CodexAdapter.respond")(function* (
        providerRequestId: string,
        decision: AgentApprovalDecision,
      ) {
        // Only requests this adapter instance is holding open can be answered. Reconstructing a
        // JSON-RPC id from the opaque string would risk answering an id twice after close().
        const pending = pendingServer.get(providerRequestId);
        if (pending === undefined || pending.kind !== "approval") {
          return yield* protocolError(
            "respond",
            `Unknown Codex approval request ${providerRequestId}.`,
            null,
          );
        }
        yield* sendResponse(pending.id, { decision: approvalDecision(decision) });
        pendingServer.delete(providerRequestId);
      });

      const respondInput = Effect.fn("CodexAdapter.respondInput")(function* (
        providerRequestId: string,
        answers: AgentInputAnswers,
      ) {
        const pending = pendingServer.get(providerRequestId);
        if (pending === undefined || pending.kind !== "input") {
          return yield* protocolError(
            "respondInput",
            `Unknown Codex user-input request ${providerRequestId}.`,
            null,
          );
        }
        yield* sendResponse(pending.id, { answers: codexInputAnswers(answers) });
        pendingServer.delete(providerRequestId);
      });

      /**
       * An app-server request that an older Codex may not offer (the experimental API): what it
       * answers, or `refused` when it refuses the method. A refusal is "cannot tell", never "no
       * work" (review of mend#572, P3-3).
       */
      const optional = (method: string, params: JsonObject) =>
        request(method, params).pipe(
          Effect.map((result): unknown => result),
          Effect.catch((error) =>
            /method not found|unknown (?:variant|method)|experimental/i.test(error.message)
              ? Effect.succeed(REFUSED)
              : Effect.fail(error),
          ),
        );

      /**
       * Codex is quiescent (docs/adr/0016, decision 6) with no running turn on its thread or on
       * any thread it spawned, no background terminal (`thread/backgroundTerminals/list`), no
       * active goal (`thread/goal/get`), and 1 s since it last finished something.
       */
      const quiescence = Effect.fn("CodexAdapter.quiescence")(function* () {
        const work: Array<AgentBackgroundWork> = [];
        for (const child of childTurns.keys()) {
          work.push({ kind: "sub-agent", id: child, description: null, endable: false });
        }
        if (threadId !== null) {
          const terminals = yield* optional("thread/backgroundTerminals/list", { threadId });
          if (terminals === REFUSED) {
            work.push({
              kind: "unknown",
              id: "thread/backgroundTerminals/list",
              description: "Codex did not say whether background terminals run",
              endable: false,
            });
          }
          for (const terminal of backgroundTerminalsOf(objectOf(terminals)?.["data"])) {
            work.push({
              kind: "terminal",
              id: terminal.processId,
              description: terminal.command ?? null,
              endable: true,
            });
          }
          const goalAnswer = yield* optional("thread/goal/get", { threadId });
          if (goalAnswer === REFUSED) {
            work.push({
              kind: "unknown",
              id: "thread/goal/get",
              description: "Codex did not say whether a goal is active",
              endable: false,
            });
          }
          const goal = objectField(goalAnswer, "goal");
          if (goal !== null && stringField(goal, "status") === "active") {
            work.push({
              kind: "goal",
              id: threadId,
              description: stringField(goal, "objective"),
              endable: true,
            });
          }
        }
        const openTurn = currentTurnId !== null;
        const settleMs =
          lastFinishedAt === null || (lastStartedAt !== null && lastStartedAt > lastFinishedAt)
            ? 0
            : Math.max(0, CODEX_SETTLE_MS - (Date.now() - lastFinishedAt));
        return {
          quiescent: !openTurn && work.length === 0 && settleMs === 0,
          openTurn,
          work,
          settleMs,
        } satisfies AgentQuiescence;
      });

      /**
       * Whether this app-server reports its background terminals and goals: known when this
       * adapter initialized it (with `experimentalApi` or without); asked once, by listing the
       * terminals, when it took over one another Mend process initialized (a rehydrate). A Codex
       * that refuses, or cannot be asked, does not (review 2 of mend#572, P2-1).
       */
      let reports: boolean | null = rehydrate === undefined ? true : null;
      const reportsBackgroundWork = (): Effect.Effect<boolean> =>
        Effect.suspend(() => {
          if (reports !== null) return Effect.succeed(reports);
          if (threadId === null) return Effect.succeed(false);
          return optional("thread/backgroundTerminals/list", { threadId }).pipe(
            Effect.map((answer) => {
              reports = answer !== REFUSED;
              return reports;
            }),
            // Not answered this time: not known, so not trusted; asked again next time.
            Effect.catch(() => Effect.succeed(false)),
          );
        });

      /** Background work ended from the waiting line: a terminal terminated, a goal cleared. */
      const endWork = Effect.fn("CodexAdapter.endWork")(function* (
        work: Pick<AgentBackgroundWork, "kind" | "id">,
      ) {
        if (threadId === null) {
          return yield* protocolError("endWork", "Codex thread is not ready.", null);
        }
        if (work.kind === "terminal") {
          yield* request("thread/backgroundTerminals/terminate", {
            threadId,
            processId: work.id,
          });
          return;
        }
        if (work.kind === "goal") {
          yield* request("thread/goal/clear", { threadId, origin: "user" });
          return;
        }
        return yield* protocolError(
          "endWork",
          `Codex ends a ${work.kind} on its own; Mend cannot stop it.`,
          null,
        );
      });

      const close = Effect.fn("CodexAdapter.close")(function* () {
        if (closed) return;
        closed = true;
        for (const pending of pendingServer.values()) {
          yield* sendResponse(
            pending.id,
            pending.kind === "input" ? { answers: {} } : { decision: "cancel" },
          ).pipe(Effect.ignore({ log: "Warn", message: "codex: send response failed; skipped" }));
        }
        pendingServer.clear();
        const closingError = protocolError("close", "Codex adapter closed.", null);
        for (const pending of pendingRpc.values()) {
          yield* Deferred.fail(pending.deferred, closingError);
        }
        pendingRpc.clear();
        yield* transport.close();
        yield* PubSub.shutdown(events);
      });

      return {
        models: advertisedModels,
        mcpApps: makeCodexMcpApps(request, () => (closed ? null : threadId)),
        sendTurn,
        interrupt,
        activeSteering: { supported: true, interruptsTools: false },
        steer,
        respond,
        respondInput,
        events: Stream.fromPubSub(events),
        quiescence,
        reportsBackgroundWork,
        endWork,
        close,
      } satisfies AgentSession;
    }),
};
