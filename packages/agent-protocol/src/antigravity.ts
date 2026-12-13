import { turnSelectionOf, turnSelectionRefusal, type TurnSelection } from "@mend/domain/workbench";
import type {
  AgentApprovalDecision,
  AgentEvent,
  AgentEventItem,
  AgentInputAnswers,
  AgentItemKind,
  AgentItemStatus,
  AgentRequestKind,
  AgentTurnUsage,
} from "@mend/domain/workbench";
import { Deferred, Effect, PubSub, Schema, Semaphore, Stream } from "effect";

import { acpModelsFrom } from "./advertised-models.ts";
import { withoutEndpoint } from "./endpoint-words.ts";
import { capItemText } from "./item-text.ts";
import { createNdjsonDecoder, logDroppedNdjsonLines } from "./ndjson.ts";
import { readOutput } from "./output-reader.ts";
import { combinedTurnUsage } from "./turn-usage.ts";
import {
  AgentProtocolError,
  AgentSteerDeliveryError,
  AgentSteerRefusedError,
  AgentTurnDeliveryError,
  type AgentAdapter,
  type AgentQuiescence,
  type AgentSession,
  type AgentStartOptions,
  type AgentSteerAcceptance,
  type AgentSteerInput,
  type AgentOutputGap,
  type AgentTransport,
} from "./types.ts";
import {
  countField,
  decodeEach,
  isJsonObject,
  isString,
  JsonObject,
  type JsonRpcId,
  objectField,
  objectOf,
  rpcIdOf,
  stringField,
  tolerant,
} from "./wire.ts";

/**
 * Antigravity (`agy acp --stdio`) over the Agent Client Protocol: JSON-RPC 2.0, one message per
 * line. Checked against agy 1.5.13 (2026-11-22): `initialize`, `authenticate` with
 * `oauth-personal`, `session/new` or `session/resume`, `session/set_config_option` (`model`,
 * `thought_level`, `mode`), `session/prompt`, whose answer arrives when the turn ends, and the
 * `session/cancel` notification. The agent streams `session/update` notifications that carry no
 * turn id. A second prompt steers the same turn and takes over its remaining output.
 */

const requestKey = (id: JsonRpcId): string => `${typeof id === "number" ? "n" : "s"}:${id}`;

/**
 * A prompt's JSON-RPC id names its turn, so the answer finds the turn it ends even when it is read
 * again after a Mend restart, from the output the previous Mend process saw.
 */
const PROMPT_ID_PREFIX = "p:";
const promptIdOf = (turnId: string): string => `${PROMPT_ID_PREFIX}${turnId}`;
const steerPromptId = (turnId: string, steerId: string) => `${promptIdOf(turnId)}:${steerId}`;
const turnOfPromptId = (id: JsonRpcId): string | null =>
  typeof id === "string" && id.startsWith(PROMPT_ID_PREFIX)
    ? (id.slice(PROMPT_ID_PREFIX.length).split(":")[0] ?? null)
    : null;

/**
 * The id of a `session/new` or `session/resume` starts with this, so a rehydrate that reads its
 * answer again knows the config in it is what the session started with: the defaults a turn
 * with no choice goes back to.
 */
const SETUP_ID_PREFIX = "setup:";
const SETUP_METHODS: ReadonlySet<string> = new Set(["session/new", "session/resume"]);
const isSetupId = (id: JsonRpcId): boolean =>
  typeof id === "string" && id.startsWith(SETUP_ID_PREFIX);

/** Long tool output is kept from its end, where a command reports how it finished. */
const TEXT_LIMIT = 32_000;
const bounded = (text: string): string =>
  text.length <= TEXT_LIMIT ? text : `[earlier output cut]\n${text.slice(-TEXT_LIMIT)}`;

const encodeLine = (value: unknown): Uint8Array =>
  new TextEncoder().encode(`${JSON.stringify(value)}\n`);

const protocolError = (operation: string, message: string, cause: unknown): AgentProtocolError =>
  new AgentProtocolError({ adapter: "antigravity", operation, message, cause });

const turnUndelivered = (
  certainty: AgentTurnDeliveryError["certainty"],
  message: string,
  cause: unknown,
) => new AgentTurnDeliveryError({ adapter: "antigravity", certainty, message, cause });

const steerUndelivered = (certainty: AgentSteerDeliveryError["certainty"], cause: unknown) =>
  new AgentSteerDeliveryError({
    adapter: "antigravity",
    certainty,
    cause,
    message: "Antigravity did not confirm the steer.",
  });

class AcpRejected extends Schema.TaggedError<AcpRejected>()("AcpRejected", {
  message: Schema.String,
  error: JsonObject,
}) {}

class AcpNotSent extends Schema.TaggedError<AcpNotSent>()("AcpNotSent", {
  error: AgentProtocolError,
}) {}

class AcpMaybeSent extends Schema.TaggedError<AcpMaybeSent>()("AcpMaybeSent", {
  error: AgentProtocolError,
}) {}

type AcpFailure = AcpRejected | AcpNotSent | AcpMaybeSent;

/** What a resume of a conversation agy cannot read says: nothing was sent. */
export const ANTIGRAVITY_CONVERSATION_NOT_FOUND =
  "Antigravity could not find this conversation. Nothing was sent.";

/** agy 1.5.13's words for `session/resume` of a conversation it has no file for. */
const CONVERSATION_NOT_FOUND = /^Failed to read session \S+/;

/**
 * agy 1.5.29 reports mid-turn OAuth failures as a `⚠ …` assistant message chunk and still answers
 * `session/prompt` with `stopReason: "end_turn"`. Matching only agy's own `⚠` warning line keeps
 * ordinary assistant prose discussing auth errors from failing a turn.
 */
const ANTIGRAVITY_AUTH_WARNING =
  /^\s*⚠\s*(.*(?:oauth2:\s*token expired and refresh token is not set|UNAUTHENTICATED\s*\(code 401\)).*)$/m;

const antigravityAuthFailureOf = (text: string): string | null => {
  const match = ANTIGRAVITY_AUTH_WARNING.exec(text);
  return match?.[1]?.trim() || null;
};

/** The ACP tool kinds, as Mend's item kinds. */
const toolItemKind = (kind: string | null): AgentItemKind => {
  switch (kind) {
    case "execute":
      return "command-execution";
    case "edit":
    case "delete":
    case "move":
      return "file-change";
    default:
      return "tool-call";
  }
};

const toolItemStatus = (status: string | null): AgentItemStatus => {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    default:
      return "in-progress";
  }
};

const requestKindOf = (toolKind: string | null): AgentRequestKind => {
  switch (toolItemKind(toolKind)) {
    case "command-execution":
      return "command-approval";
    case "file-change":
      return "file-change-approval";
    default:
      return "tool-permission";
  }
};

/** The command a native shell tool ran: agy names it `CommandLine`. */
const commandOf = (input: unknown): string | null =>
  stringField(input, "CommandLine") ??
  stringField(input, "command_line") ??
  stringField(input, "commandLine") ??
  stringField(input, "command");

const cwdOf = (input: unknown): string | null =>
  stringField(input, "Cwd") ??
  stringField(input, "cwd") ??
  stringField(input, "WorkingDirectory") ??
  stringField(input, "working_dir");

const linesOf = (text: string): ReadonlyArray<string> =>
  text === "" ? [] : text.replace(/\n$/, "").split("\n");

/** A diff of an ACP `diff` content block, in the unified shape the web shows. */
const diffOf = (path: string, oldText: string | null, newText: string): string =>
  [
    `--- ${oldText === null ? "/dev/null" : path}`,
    `+++ ${path}`,
    ...linesOf(oldText ?? "").map((line) => `-${line}`),
    ...linesOf(newText).map((line) => `+${line}`),
  ].join("\n");

/** An ACP `diff` content block of a tool call: one file's text before and after. */
const DiffBlockWire = Schema.Struct({
  type: Schema.Literal("diff"),
  path: Schema.String,
  oldText: tolerant(Schema.String),
  newText: Schema.String,
});
const diffBlocksOf = decodeEach(Schema.decodeUnknownOption(DiffBlockWire));

/** A file an ACP tool call says it touches. */
const LocationWire = Schema.Struct({ path: Schema.String });
const locationsOf = decodeEach(Schema.decodeUnknownOption(LocationWire));

/** The data of a tool call item: what the web reads for a command or an edit, and the rest. */
const toolData = (call: JsonObject, kind: AgentItemKind): JsonObject => {
  const input = call["rawInput"] ?? call["args"] ?? null;
  const output = call["rawOutput"] ?? null;
  const base = {
    toolName: stringField(call, "name"),
    toolKind: stringField(call, "kind"),
    input,
  };
  if (kind === "command-execution") {
    const text = stringField(output, "output") ?? stringField(output, "combinedOutput");
    return {
      ...base,
      command: commandOf(input),
      cwd: cwdOf(input),
      aggregatedOutput: text === null ? null : bounded(text),
      exitCode: countField(output, "exit_code") ?? countField(output, "exitCode"),
    };
  }
  if (kind === "file-change") {
    const changes = diffBlocksOf(call["content"]).map(({ path, oldText, newText }) => ({
      path,
      diff: bounded(diffOf(path, oldText ?? null, newText)),
    }));
    const locations = locationsOf(call["locations"]).map(({ path }) => ({ path, diff: null }));
    return { ...base, changes: changes.length > 0 ? changes : locations };
  }
  return {
    ...base,
    output: isString(output) ? bounded(output) : output,
    locations: call["locations"] ?? null,
  };
};

const usageOf = (
  result: unknown,
  context: { readonly used: number; readonly size: number } | null,
): AgentTurnUsage | null => {
  const usage = objectField(result, "usage");
  if (usage === null && context === null) return null;
  return {
    inputTokens: countField(usage, "inputTokens"),
    outputTokens: countField(usage, "outputTokens"),
    cachedInputTokens: countField(usage, "cachedReadTokens"),
    totalTokens: countField(usage, "totalTokens"),
    contextWindow: context?.size ?? null,
    ...(context === null ? {} : { contextTokens: context.used }),
  };
};

/** How a turn ended, by its `stopReason`. */
const completionOf = (
  stopReason: string | null,
): { readonly status: "completed" | "interrupted" | "failed"; readonly error: string | null } => {
  switch (stopReason) {
    case "cancelled":
      return { status: "interrupted", error: null };
    case "refusal":
      return { status: "failed", error: "Antigravity refused to continue this turn." };
    case "max_tokens":
      return { status: "failed", error: "Antigravity stopped: the reply reached its token limit." };
    case "max_turn_requests":
      return {
        status: "failed",
        error: "Antigravity stopped: the turn reached its request limit.",
      };
    default:
      return { status: "completed", error: null };
  }
};

/**
 * agy asks its own questions through `session/request_permission` too: their tool call ids start
 * `interaction_` and their options are the answers, not approvals.
 */
const isQuestion = (toolCall: JsonObject | null): boolean =>
  stringField(toolCall, "toolCallId")?.startsWith("interaction_") === true;

interface PermissionOption {
  readonly optionId: string;
  readonly name: string;
  readonly kind: string | null;
}

/** An option of `session/request_permission`; one without an id is not offered. */
const PermissionOptionWire = Schema.Struct({
  optionId: Schema.String,
  name: tolerant(Schema.String),
  kind: tolerant(Schema.String),
});
const permissionOptionsOf = decodeEach(Schema.decodeUnknownOption(PermissionOptionWire));

const optionsOf = (params: JsonObject): ReadonlyArray<PermissionOption> =>
  permissionOptionsOf(params["options"]).flatMap(({ optionId, name, kind }) =>
    optionId.trim() === "" ? [] : [{ optionId, name: name ?? optionId, kind: kind ?? null }],
  );

/** A session config option and the value agy applied to it. */
const ConfigOptionWire = Schema.Struct({
  options: tolerant(Schema.Array(Schema.Unknown)),
  id: Schema.String,
  currentValue: tolerant(Schema.String),
});
const configOptionsOf = decodeEach(Schema.decodeUnknownOption(ConfigOptionWire));

/** One step of a `plan` update. */
const PlanEntryWire = Schema.Struct({
  content: tolerant(Schema.String),
  status: tolerant(Schema.String),
});
const planEntriesOf = decodeEach(Schema.decodeUnknownOption(PlanEntryWire));

/** An authentication method `initialize` offers. */
const AuthMethodWire = Schema.Struct({ id: Schema.String });
const authMethodsOf = decodeEach(Schema.decodeUnknownOption(AuthMethodWire));

const selected = (optionId: string) => ({ outcome: { outcome: "selected", optionId } });
const CANCELLED = { outcome: { outcome: "cancelled" } } as const;

/** The option a decision picks: the exact kind, else its nearest one, else none. */
const optionFor = (
  options: ReadonlyArray<PermissionOption>,
  decision: AgentApprovalDecision,
): PermissionOption | null => {
  const preference: ReadonlyArray<string> =
    decision === "accept"
      ? ["allow_once", "allow_always"]
      : decision === "accept-for-session"
        ? ["allow_always", "allow_once"]
        : decision === "decline"
          ? ["reject_once", "reject_always"]
          : [];
  for (const kind of preference) {
    const option = options.find((entry) => entry.kind === kind);
    if (option !== undefined) return option;
  }
  return null;
};

interface PendingRpc {
  readonly method: string;
  readonly deferred: Deferred.Deferred<unknown, AcpRejected | AgentProtocolError>;
}

interface PendingServerRequest {
  readonly id: JsonRpcId;
  readonly turnId: string;
  readonly kind: "approval" | "input";
  readonly questionId: string | null;
  readonly options: ReadonlyArray<PermissionOption>;
}

/** One stretch of streamed words: the agent's message or its thinking, until something else. */
interface Segment {
  readonly kind: "assistant-message" | "reasoning";
  readonly itemId: string;
}

/** The ACP config option ids agy takes for a turn's choices. */
const MODEL_OPTION = "model";
const EFFORT_OPTION = "thought_level";
const MODE_OPTION = "mode";
/**
 * agy's mode for a turn that is not Plan. Never the mode a resumed conversation reports, which can
 * be a Plan turn's.
 */
const DEFAULT_MODE = "default";

interface ConfigState {
  model: string | null;
  effort: string | null;
  mode: string | null;
}

/** Antigravity's ACP stdio server, as a Mend protocol adapter. */
export const AntigravityAdapter: AgentAdapter = {
  // `session/update` names no turn: it belongs to the prompt whose answer comes next.
  turnsByOrder: true,
  start: (transport: AgentTransport, options: AgentStartOptions) =>
    Effect.gen(function* () {
      const events = yield* PubSub.unbounded<AgentEvent>({ replay: 32 });
      const pendingRpc = new Map<string, PendingRpc>();
      const pendingServer = new Map<string, PendingServerRequest>();
      const items = new Map<string, AgentEventItem>();
      /** Each tool call as its updates built it up, by tool call id. */
      const calls = new Map<string, JsonObject>();
      const decoder = createNdjsonDecoder();
      const rehydrate = options.rehydrate;
      // Ids of this Mend process's own requests never match an answer to a previous one's.
      const rpcIdPrefix = `m${crypto.randomUUID().slice(0, 8)}`;
      let nextId = 0;
      let sessionId: string | null = null;
      /**
       * Turns started and not yet answered, oldest first. agy runs one prompt at a time, so the
       * first is the one every `session/update` is about.
       */
      const openTurns: Array<string> = [];
      // agy 1.5.30 answers the previous prompt immediately with end_turn and partial usage
      // when it takes a steer. Only the last prompt's answer ends the Mend turn. A rejection
      // answers the new id instead and leaves the previous prompt running.
      const journal = options.controlJournal;
      const promptLane = yield* Semaphore.make(1);
      const prompts = new Map<string, string[]>();
      const partialUsage = new Map<string, AgentTurnUsage[]>();
      let stopping: string | null = null;
      let lines = 0;
      let ordinal = 0;
      const appendPrompt = (turnId: string, steerId: string) => {
        const ids = prompts.get(turnId) ?? [promptIdOf(turnId)];
        ids.push(steerPromptId(turnId, steerId));
        prompts.set(turnId, ids);
      };
      // The reply ids order the handovers, even when several steers share an output line.
      for (const control of (journal?.recorded ?? []).toSorted((a, b) => a.ordinal - b.ordinal)) {
        ordinal = control.ordinal + 1;
        if (control.action === "steer-now") appendPrompt(control.providerTurnId, control.controlId);
      }
      const permissionOfTurn = new Map<string, "bypass" | "ask">();
      const authFailureOfTurn = new Map<string, string>();
      const segments = new Map<string, { open: Segment | null; count: number }>();
      /**
       * What the session runs with now, and what it started with (a null choice restores it). A
       * rehydrate reads both again from the answers the previous Mend process was sent.
       */
      const applied: ConfigState = { model: null, effort: null, mode: null };
      const defaults: Omit<ConfigState, "mode"> = { model: null, effort: null };
      let context: { used: number; size: number } | null = null;
      let transportFailure: AgentProtocolError | null = null;
      const readTransportFailure = (): AgentProtocolError | null => transportFailure;
      let closed = false;

      if (rehydrate !== undefined) {
        openTurns.push(...rehydrate.replayProviderTurnIds);
        for (const turnId of rehydrate.replayProviderTurnIds) {
          const mode = rehydrate.turnSelections?.get(turnId)?.permissionMode;
          if (mode !== undefined) permissionOfTurn.set(turnId, mode);
        }
      }

      const publish = (harnessEvent: AgentEvent): Effect.Effect<void> => {
        const event = withoutEndpoint(harnessEvent, options.endpoint);
        return (options.onEvent === undefined ? Effect.void : options.onEvent(event)).pipe(
          Effect.andThen(PubSub.publish(events, event)),
          Effect.asVoid,
        );
      };

      const send = (value: JsonObject): Effect.Effect<void, AgentProtocolError> =>
        transport.send(encodeLine({ jsonrpc: "2.0", ...value }));

      /** agy answers every request but a prompt at once; a quiet minute means it is stuck. */
      const REQUEST_TIMEOUT = "60 seconds";

      const call = Effect.fn("AntigravityAdapter.call")(function* (
        method: string,
        params: JsonObject,
      ) {
        if (transportFailure !== null) return yield* new AcpNotSent({ error: transportFailure });
        const id = `${SETUP_METHODS.has(method) ? SETUP_ID_PREFIX : ""}${rpcIdPrefix}:${nextId++}`;
        const deferred = yield* Deferred.make<unknown, AcpRejected | AgentProtocolError>();
        pendingRpc.set(requestKey(id), { method, deferred });
        const swept = readTransportFailure();
        if (swept !== null) {
          pendingRpc.delete(requestKey(id));
          return yield* new AcpNotSent({ error: swept });
        }
        yield* send({ id, method, params }).pipe(
          // However the send ended, nothing awaits this answer now: an entry left would wait
          // for good.
          Effect.onError(() => Effect.sync(() => pendingRpc.delete(requestKey(id)))),
          Effect.mapError((error) => new AcpMaybeSent({ error })),
        );
        return yield* Deferred.await(deferred).pipe(
          Effect.timeoutOrElse({
            duration: REQUEST_TIMEOUT,
            orElse: () =>
              Effect.sync(() => pendingRpc.delete(requestKey(id))).pipe(
                Effect.andThen(
                  Effect.fail(
                    protocolError(
                      method,
                      `Antigravity did not answer ${method} within ${REQUEST_TIMEOUT}.`,
                      null,
                    ),
                  ),
                ),
              ),
          }),
          Effect.mapError((error) =>
            error instanceof AcpRejected ? error : new AcpMaybeSent({ error }),
          ),
        );
      });

      const request = (method: string, params: JsonObject) =>
        call(method, params).pipe(
          Effect.mapError((failure: AcpFailure) =>
            failure._tag === "AcpRejected"
              ? protocolError(method, failure.message, failure.error)
              : failure.error,
          ),
        );

      let models: ReturnType<typeof acpModelsFrom> = [];
      const readConfig = (result: unknown): void => {
        for (const option of configOptionsOf(objectOf(result)?.["configOptions"])) {
          const value = option.currentValue ?? null;
          switch (option.id) {
            case MODEL_OPTION:
              if (option.options !== undefined) models = acpModelsFrom(option.options);
              applied.model = value;
              break;
            case EFFORT_OPTION:
              applied.effort = value;
              break;
            case MODE_OPTION:
              applied.mode = value;
              break;
          }
        }
      };

      /**
       * An answer nobody here waits for: one the previous Mend process was sent, read again by a
       * rehydrate, or one that came after its request gave up. agy applied the config it reports.
       */
      const answeredBefore = (id: JsonRpcId, message: JsonObject): void => {
        if (objectField(message, "error") !== null) return;
        readConfig(message["result"]);
        if (!isSetupId(id)) return;
        defaults.model = applied.model;
        defaults.effort = applied.effort;
      };

      const updateItem = (item: AgentEventItem): Effect.Effect<void> => {
        items.set(item.providerItemId, item);
        return publish({ _tag: "item.updated", item });
      };

      /** The streamed words of a turn end where anything else happens in it. */
      const closeSegment = (turnId: string): Effect.Effect<void> => {
        const state = segments.get(turnId);
        const open = state?.open ?? null;
        if (state === undefined || open === null) return Effect.void;
        state.open = null;
        const item = items.get(open.itemId);
        return item === undefined ? Effect.void : updateItem({ ...item, status: "completed" });
      };

      const streamText = (
        turnId: string,
        kind: Segment["kind"],
        delta: string,
      ): Effect.Effect<void> =>
        Effect.gen(function* () {
          if (delta === "") return;
          const state = segments.get(turnId) ?? { open: null, count: 0 };
          segments.set(turnId, state);
          if (state.open !== null && state.open.kind !== kind) yield* closeSegment(turnId);
          if (state.open === null) {
            state.open = {
              kind,
              itemId: `${turnId}:${kind === "assistant-message" ? "message" : "thought"}:${state.count}`,
            };
            state.count += 1;
          }
          const itemId = state.open.itemId;
          const previous = items.get(itemId);
          yield* publish({
            _tag: "content.delta",
            providerItemId: itemId,
            providerTurnId: turnId,
            delta,
          });
          yield* updateItem({
            providerItemId: itemId,
            providerTurnId: turnId,
            kind,
            status: "in-progress",
            title: null,
            text: capItemText(`${previous?.text ?? ""}${delta}`),
            data: null,
          });
        });

      /** A `tool_call` or `tool_call_update`. */
      const toolCall = (turnId: string, update: JsonObject): Effect.Effect<void> =>
        Effect.gen(function* () {
          const toolCallId = stringField(update, "toolCallId");
          if (toolCallId === null) return;
          yield* closeSegment(turnId);
          // An update carries only what changed: merge it over the call as known so far.
          const merged: JsonObject = {
            ...calls.get(toolCallId),
            ...Object.fromEntries(Object.entries(update).filter(([, value]) => value != null)),
          };
          calls.set(toolCallId, merged);
          const kind = toolItemKind(stringField(merged, "kind"));
          const data = toolData(merged, kind);
          const command = kind === "command-execution" ? stringField(data, "command") : null;
          yield* updateItem({
            providerItemId: toolCallId,
            providerTurnId: turnId,
            kind,
            status: toolItemStatus(stringField(merged, "status")),
            title: command ?? stringField(merged, "title") ?? stringField(merged, "name"),
            text: stringField(data, "aggregatedOutput"),
            data,
          });
        });

      const plan = (turnId: string, update: JsonObject): Effect.Effect<void> => {
        const steps = planEntriesOf(update["entries"]).map((entry) => ({
          step: entry.content ?? "",
          status: entry.status ?? "pending",
        }));
        return closeSegment(turnId).pipe(
          Effect.andThen(
            updateItem({
              // One plan per turn: each update replaces the checklist rather than adding a row.
              providerItemId: `plan:${turnId}`,
              providerTurnId: turnId,
              kind: "plan",
              status: "completed",
              title: "Plan",
              text: steps
                .map(({ step, status }) => `- [${status === "completed" ? "x" : " "}] ${step}`)
                .join("\n"),
              data: { type: "todoList", plan: steps },
            }),
          ),
        );
      };

      const handleUpdate = (params: JsonObject): Effect.Effect<void> => {
        const about = stringField(params, "sessionId");
        if (about !== null && sessionId !== null && about !== sessionId) return Effect.void;
        const update = objectField(params, "update");
        if (update === null) return Effect.void;
        const turnId = openTurns[0] ?? null;
        switch (stringField(update, "sessionUpdate")) {
          case "agent_message_chunk":
          case "agent_thought_chunk": {
            const text = stringField(objectField(update, "content"), "text");
            if (turnId === null || text === null) return Effect.void;
            if (stringField(update, "sessionUpdate") === "agent_message_chunk") {
              const authFailure = antigravityAuthFailureOf(text);
              if (authFailure !== null) authFailureOfTurn.set(turnId, authFailure);
              else if (text.trim().length > 0) authFailureOfTurn.delete(turnId);
            }
            return streamText(
              turnId,
              stringField(update, "sessionUpdate") === "agent_message_chunk"
                ? "assistant-message"
                : "reasoning",
              text,
            );
          }
          case "tool_call":
          case "tool_call_update":
            if (turnId !== null) authFailureOfTurn.delete(turnId);
            return turnId === null ? Effect.void : toolCall(turnId, update);
          case "plan":
            return turnId === null ? Effect.void : plan(turnId, update);
          case "usage_update": {
            const used = countField(update, "used");
            const size = countField(update, "size");
            if (used !== null && size !== null) context = { used, size };
            return Effect.void;
          }
          case "config_option_update":
            readConfig(update);
            return Effect.void;
          case "current_mode_update":
            applied.mode = stringField(update, "currentModeId") ?? applied.mode;
            return Effect.void;
          default:
            return Effect.void;
        }
      };

      const completeTurn = (turnId: string, message: JsonObject): Effect.Effect<void> =>
        Effect.gen(function* () {
          const index = openTurns.indexOf(turnId);
          if (index < 0) return;
          openTurns.splice(index, 1);
          if (stopping === turnId) stopping = null;
          prompts.delete(turnId);
          const partial = partialUsage.get(turnId);
          partialUsage.delete(turnId);
          yield* closeSegment(turnId);
          segments.delete(turnId);
          permissionOfTurn.delete(turnId);
          const authFailure = authFailureOfTurn.get(turnId) ?? null;
          authFailureOfTurn.delete(turnId);
          // A request the agent never had answered ends with its turn.
          for (const [providerRequestId, pending] of pendingServer) {
            if (pending.turnId !== turnId) continue;
            pendingServer.delete(providerRequestId);
            yield* publish({
              _tag: "request.resolved",
              providerRequestId,
              disposition: "cancelled",
            });
          }
          const error = objectField(message, "error");
          const result = message["result"];
          const ended =
            error !== null
              ? {
                  status: "failed" as const,
                  error: stringField(error, "message") ?? "Antigravity failed the turn.",
                }
              : authFailure !== null && stringField(result, "stopReason") === "end_turn"
                ? { status: "failed" as const, error: authFailure }
                : completionOf(stringField(result, "stopReason"));
          const usage = error === null ? usageOf(result, context) : null;
          yield* publish({
            _tag: "turn.completed",
            providerTurnId: turnId,
            status: ended.status,
            usage:
              partial === undefined || usage === null
                ? usage
                : combinedTurnUsage([...partial, usage]),
            error: ended.error,
          });
        });

      const permissionOf = (turnId: string): "bypass" | "ask" =>
        permissionOfTurn.get(turnId) ?? options.permissionMode;

      const handlePermission = (id: JsonRpcId, params: JsonObject): Effect.Effect<void> =>
        Effect.gen(function* () {
          const providerRequestId = requestKey(id);
          // Replay of a request answered before the restart: agy has its answer already.
          if (rehydrate?.resolvedProviderRequestIds.has(providerRequestId) === true) return;
          const turnId = openTurns[0] ?? null;
          if (turnId === null) {
            yield* send({ id, result: CANCELLED }).pipe(
              Effect.ignore({ log: "Warn", message: "antigravity: send failed; skipped" }),
            );
            return;
          }
          const asked = objectField(params, "toolCall");
          const permissionOptions = optionsOf(params);
          const title = stringField(asked, "title");
          if (isQuestion(asked)) {
            const questionId = stringField(asked, "toolCallId") ?? providerRequestId;
            pendingServer.set(providerRequestId, {
              id,
              turnId,
              kind: "input",
              questionId,
              options: permissionOptions,
            });
            yield* publish({
              _tag: "request.opened",
              request: {
                providerRequestId,
                providerTurnId: turnId,
                providerItemId: null,
                kind: "user-input",
                title,
                detail: params,
                questions: [
                  {
                    id: questionId,
                    header: null,
                    question: title ?? "Choose an option.",
                    options: permissionOptions.map((option) => ({
                      label: option.name,
                      description: null,
                    })),
                    multiSelect: false,
                  },
                ],
              },
            });
            return;
          }
          // A bypass turn asks nobody: Mend answers as the agent's own skip-permissions would. A
          // finished turn's request read again after a restart was answered then.
          if (permissionOf(turnId) === "bypass") {
            if (rehydrate?.completedProviderTurnIds?.has(turnId) === true) return;
            const option = optionFor(permissionOptions, "accept");
            yield* send({
              id,
              result: option === null ? CANCELLED : selected(option.optionId),
            }).pipe(
              Effect.catch((error) => publish({ _tag: "runtime.warning", message: error.message })),
            );
            return;
          }
          pendingServer.set(providerRequestId, {
            id,
            turnId,
            kind: "approval",
            questionId: null,
            options: permissionOptions,
          });
          yield* publish({
            _tag: "request.opened",
            request: {
              providerRequestId,
              providerTurnId: turnId,
              providerItemId: stringField(asked, "toolCallId"),
              kind: requestKindOf(stringField(asked, "kind")),
              title: commandOf(asked?.["rawInput"]) ?? title,
              detail: params,
              questions: null,
            },
          });
        });

      const answerPrompt = (turnId: string, id: JsonRpcId, message: JsonObject) =>
        promptLane.withPermits(1)(
          Effect.gen(function* () {
            const ids = prompts.get(turnId);
            if (ids === undefined) {
              if (id === promptIdOf(turnId)) yield* completeTurn(turnId, message);
              return;
            }
            if (id !== ids[0]) {
              // agy refuses a steer while it needs an approval or a user answer.
              if (id !== ids[1] || objectField(message, "error") === null) return;
              ids.splice(1, 1);
              const pending = pendingRpc.get(requestKey(id));
              if (pending !== undefined) {
                pendingRpc.delete(requestKey(id));
                yield* Deferred.fail(
                  pending.deferred,
                  new AcpRejected({
                    message: "Antigravity refused the steer.",
                    error: message,
                  }),
                );
              }
              return;
            }
            const next = ids[1];
            if (next === undefined) return yield* completeTurn(turnId, message);
            if (stringField(message["result"], "stopReason") !== "end_turn") {
              const pending = pendingRpc.get(requestKey(next));
              if (pending !== undefined) {
                pendingRpc.delete(requestKey(next));
                yield* Deferred.fail(
                  pending.deferred,
                  protocolError(
                    "steer",
                    "The prompt ended before Antigravity confirmed the steer.",
                    null,
                  ),
                );
              }
              return yield* completeTurn(turnId, message);
            }
            ids.shift();
            const usage = usageOf(message["result"], null);
            if (usage !== null) {
              const previous = partialUsage.get(turnId) ?? [];
              previous.push(usage);
              partialUsage.set(turnId, previous);
            }
            yield* closeSegment(turnId);
            yield* publish({
              _tag: "steer.taken",
              steerId: next.slice(promptIdOf(turnId).length + 1),
            });
            const pending = pendingRpc.get(requestKey(next));
            if (pending !== undefined) {
              pendingRpc.delete(requestKey(next));
              yield* Deferred.succeed(pending.deferred, null);
            }
          }),
        );

      const handleMessage = (value: unknown): Effect.Effect<void> => {
        if (!isJsonObject(value)) {
          return publish({
            _tag: "runtime.warning",
            message: "Antigravity emitted a non-object line.",
          });
        }
        const id = rpcIdOf(value["id"]);
        const method = stringField(value, "method");
        if (id !== null && method === null) {
          const promptTurn = turnOfPromptId(id);
          if (promptTurn !== null) return answerPrompt(promptTurn, id, value);
          const pending = pendingRpc.get(requestKey(id));
          if (pending === undefined) return Effect.sync(() => answeredBefore(id, value));
          pendingRpc.delete(requestKey(id));
          const error = objectField(value, "error");
          return error === null
            ? Deferred.succeed(pending.deferred, value["result"]).pipe(Effect.asVoid)
            : Deferred.fail(
                pending.deferred,
                new AcpRejected({
                  message:
                    stringField(error, "message") ?? `Antigravity refused ${pending.method}.`,
                  error,
                }),
              ).pipe(Effect.asVoid);
        }
        const params = objectField(value, "params") ?? {};
        if (id !== null && method === "session/request_permission") {
          return handlePermission(id, params);
        }
        if (id !== null && method !== null) {
          // Mend offers agy no file system or terminal of its own (`initialize`).
          return send({ id, error: { code: -32601, message: `Method not found: ${method}` } }).pipe(
            Effect.ignore({ log: "Warn", message: "antigravity: send failed; skipped" }),
          );
        }
        if (method === "session/update") return handleUpdate(params);
        return Effect.void;
      };

      const handleLine = (line: string): Effect.Effect<void> => {
        try {
          const value: unknown = JSON.parse(line);
          return handleMessage(value).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                lines += 1;
              }),
            ),
          );
        } catch {
          return publish({
            _tag: "runtime.warning",
            message: "Antigravity emitted a line that is not JSON.",
          });
        }
      };

      const handleBytes = (bytes: Uint8Array): Effect.Effect<void, AgentProtocolError> =>
        Effect.forEach(decoder.push(bytes), handleLine, { discard: true }).pipe(
          Effect.andThen(logDroppedNdjsonLines(decoder, "Antigravity")),
          Effect.andThen(
            decoder.atLineBoundary() && transport.acknowledgeOutput !== undefined
              ? transport.acknowledgeOutput()
              : Effect.void,
          ),
        );

      /**
       * Output was lost. A completed turn's answer may have been in it, and would leave that turn
       * first in line for good: every update after it read as that turn's, every send refused.
       * A turn the host says completed is done with; the host relaunches a process whose lost
       * output could have held an open turn's updates behind a completed one's.
       */
      const handleGap = Effect.sync(() => {
        decoder.gap();
        const completed = rehydrate?.completedProviderTurnIds;
        if (completed === undefined) return;
        for (const turnId of openTurns.filter((id) => completed.has(id))) {
          openTurns.splice(openTurns.indexOf(turnId), 1);
          prompts.delete(turnId);
          partialUsage.delete(turnId);
          segments.delete(turnId);
          permissionOfTurn.delete(turnId);
        }
      });
      const handleChunk = (chunk: Uint8Array | AgentOutputGap) =>
        "_tag" in chunk ? handleGap : handleBytes(chunk);

      const failPendingRpc = (message: string, cause: unknown): Effect.Effect<void> =>
        Effect.gen(function* () {
          const error = protocolError("transport.output", message, cause);
          transportFailure = error;
          for (const pending of pendingRpc.values()) yield* Deferred.fail(pending.deferred, error);
          pendingRpc.clear();
        });

      yield* readOutput(
        "Antigravity",
        transport.output.pipe(
          Stream.runForEach(handleChunk),
          Effect.andThen(
            Effect.suspend(() => Effect.forEach(decoder.finish(), handleLine, { discard: true })),
          ),
        ),
        {
          ended: () =>
            failPendingRpc("Antigravity process output ended.", null).pipe(
              Effect.andThen(
                publish({ _tag: "runtime.error", message: "Antigravity process output ended." }),
              ),
            ),
          failed: (message, cause) =>
            failPendingRpc(message, cause).pipe(
              Effect.andThen(publish({ _tag: "runtime.error", message })),
            ),
        },
      ).pipe(Effect.forkScoped);

      if (rehydrate === undefined) {
        if (options.nativeBootstrap !== undefined) {
          return yield* protocolError(
            "session/new",
            "Antigravity conversations cannot be forked or rolled back in Mend.",
            null,
          );
        }
        const initialized = yield* request("initialize", {
          protocolVersion: 1,
          // Mend offers no client file system or terminal: agy uses its own tools in the workspace.
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: "mend", version: "0.0.0" },
        });
        // A personal Google login is the only one Mend places (`~/.gemini`).
        if (
          authMethodsOf(objectOf(initialized)?.["authMethods"]).some(
            (method) => method.id === "oauth-personal",
          )
        ) {
          yield* request("authenticate", { methodId: "oauth-personal" });
        }
        // A resume never forks (docs/adr/0016, decision 6): a conversation agy cannot read fails
        // the start, and nothing starts a new one in its place.
        const setup =
          options.providerSessionId === undefined
            ? yield* request("session/new", { cwd: options.cwd, mcpServers: [] })
            : yield* request("session/resume", {
                sessionId: options.providerSessionId,
                cwd: options.cwd,
                mcpServers: [],
              }).pipe(
                Effect.mapError((error) =>
                  CONVERSATION_NOT_FOUND.test(error.message)
                    ? protocolError("session/resume", ANTIGRAVITY_CONVERSATION_NOT_FOUND, error)
                    : error,
                ),
              );
        sessionId = options.providerSessionId ?? stringField(setup, "sessionId");
        if (sessionId === null) {
          return yield* protocolError(
            "session/new",
            "Antigravity did not return a session id.",
            setup,
          );
        }
        readConfig(setup);
        defaults.model = applied.model;
        defaults.effort = applied.effort;
      } else {
        // agy never saw Mend go: its session is open. Replay rebuilds the turns from its output.
        if (options.providerSessionId === undefined) {
          return yield* protocolError(
            "rehydrate",
            "Antigravity rehydrate needs the durable session id.",
            null,
          );
        }
        sessionId = options.providerSessionId;
      }
      yield* publish({ _tag: "session.ready", providerSessionId: sessionId });

      /** Set one config option when it differs; nothing is sent for a choice already in place. */
      const configure = (configId: string, value: string | null, current: string | null) =>
        value === null || value === current || sessionId === null
          ? Effect.void
          : call("session/set_config_option", { sessionId, configId, value }).pipe(
              Effect.tap((result) => Effect.sync(() => readConfig(result))),
              Effect.mapError((failure) =>
                failure._tag === "AcpRejected"
                  ? protocolError(
                      "selection",
                      `Antigravity refused ${configId} ${value}: ${failure.message}. No prompt was sent.`,
                      failure.error,
                    )
                  : turnUndelivered("not-written", failure.error.message, failure.error),
              ),
            );

      const sendTurn = Effect.fn("AntigravityAdapter.sendTurn")(function* (
        input: string,
        selection?: TurnSelection | null,
      ) {
        if (sessionId === null || closed) {
          return yield* turnUndelivered("not-written", "The Antigravity session is closed.", null);
        }
        if (openTurns.length > 0) {
          return yield* turnUndelivered(
            "not-written",
            "Antigravity already has a turn in progress.",
            openTurns[0],
          );
        }
        const requested =
          selection ??
          (options.model === undefined && options.effort === undefined
            ? null
            : turnSelectionOf("antigravity", options.model, options.effort));
        if (requested !== null) {
          const refusal = turnSelectionRefusal("antigravity", requested);
          if (refusal !== null) return yield* protocolError("selection", refusal, null);
        }
        // A null choice restores what the session started with, so an earlier turn's choice never
        // carries into this one.
        yield* configure(MODEL_OPTION, requested?.model ?? defaults.model, applied.model);
        yield* configure(EFFORT_OPTION, requested?.effort ?? defaults.effort, applied.effort);
        yield* configure(
          MODE_OPTION,
          requested?.interactionMode === "plan" ? "plan" : DEFAULT_MODE,
          applied.mode,
        );
        const turnId = crypto.randomUUID();
        openTurns.push(turnId);
        permissionOfTurn.set(turnId, requested?.permissionMode ?? options.permissionMode);
        yield* send({
          id: promptIdOf(turnId),
          method: "session/prompt",
          params: { sessionId, prompt: [{ type: "text", text: input }] },
        }).pipe(
          // A send that died or was interrupted opened no turn either.
          Effect.onError(() =>
            Effect.sync(() => {
              openTurns.splice(openTurns.indexOf(turnId), 1);
              permissionOfTurn.delete(turnId);
            }),
          ),
          Effect.mapError((error) => turnUndelivered("uncertain", error.message, error)),
        );
        yield* publish({ _tag: "turn.started", providerTurnId: turnId });
        return turnId;
      });

      /** `session/cancel` ends the running prompt; its answer then says `cancelled`. */
      const interrupt = Effect.fn("AntigravityAdapter.interrupt")(function* () {
        const turnId = openTurns[0];
        if (sessionId === null || turnId === undefined) return;
        yield* promptLane.withPermits(1)(
          Effect.suspend(() => {
            if (openTurns[0] !== turnId) return Effect.void;
            stopping = turnId;
            return send({ method: "session/cancel", params: { sessionId } });
          }),
        );
        // The protocol asks the client to answer what the cancelled turn still asks as cancelled.
        for (const [providerRequestId, pending] of pendingServer) {
          if (pending.turnId !== turnId) continue;
          pendingServer.delete(providerRequestId);
          yield* send({ id: pending.id, result: CANCELLED }).pipe(
            Effect.ignore({ log: "Warn", message: "antigravity: send failed; skipped" }),
          );
          yield* publish({ _tag: "request.resolved", providerRequestId, disposition: "cancelled" });
        }
      });

      const steer = Effect.fn("AntigravityAdapter.steer")(function* (input: AgentSteerInput) {
        const refused = (reason: AgentSteerRefusedError["reason"]) =>
          new AgentSteerRefusedError({
            adapter: "antigravity",
            reason,
            expectedTurnId: input.expectedTurnId,
            actualTurnId: openTurns[0] ?? null,
            message: "Antigravity cannot take this steer now.",
          });
        const turnId = input.expectedTurnId;
        const id = steerPromptId(turnId, input.id);
        const deferred = yield* Deferred.make<unknown, AcpRejected | AgentProtocolError>();
        yield* promptLane.withPermits(1)(
          Effect.uninterruptible(
            Effect.gen(function* () {
              if (journal === undefined) return yield* refused("unsupported");
              if (
                closed ||
                transportFailure !== null ||
                sessionId === null ||
                openTurns.length === 0 ||
                stopping === turnId
              )
                return yield* refused("no-active-turn");
              if (openTurns[0] !== turnId) return yield* refused("target-changed");
              if (pendingServer.size > 0) return yield* refused("invalid-input");
              if ((prompts.get(turnId)?.length ?? 0) > 1) return yield* refused("in-continuation");
              yield* journal
                .record({
                  ordinal: ordinal++,
                  controlId: input.id,
                  providerTurnId: turnId,
                  afterOutputLine: lines,
                  action: "steer-now",
                })
                .pipe(Effect.mapError((cause) => steerUndelivered("not-written", cause)));
              appendPrompt(turnId, input.id);
              pendingRpc.set(requestKey(id), { method: "session/prompt", deferred });
              yield* send({
                id,
                method: "session/prompt",
                params: { sessionId, prompt: [{ type: "text", text: input.input }] },
              }).pipe(
                // A failed pipe write could still have reached agy. Its next end_turn is now
                // ambiguous. Retire this pipe rather than release the queue or replay the words.
                Effect.onError(() => {
                  pendingRpc.delete(requestKey(id));
                  return publish({
                    _tag: "runtime.error",
                    message: "The Antigravity connection failed during steering.",
                  });
                }),
                Effect.mapError((cause) => steerUndelivered("uncertain", cause)),
              );
            }),
          ),
        );
        yield* Deferred.await(deferred).pipe(
          Effect.timeout(REQUEST_TIMEOUT),
          Effect.ensuring(Effect.sync(() => pendingRpc.delete(requestKey(id)))),
          Effect.mapError((cause) =>
            cause._tag === "AcpRejected"
              ? refused("invalid-input")
              : steerUndelivered("uncertain", cause),
          ),
        );
        const accepted: AgentSteerAcceptance = {
          _tag: "ProviderAcknowledged",
          providerTurnId: turnId,
        };
        return accepted;
      });

      const respond = Effect.fn("AntigravityAdapter.respond")(function* (
        providerRequestId: string,
        decision: AgentApprovalDecision,
      ) {
        const pending = pendingServer.get(providerRequestId);
        if (pending === undefined || pending.kind !== "approval") {
          return yield* protocolError(
            "respond",
            `Unknown Antigravity approval request ${providerRequestId}.`,
            null,
          );
        }
        const option = optionFor(pending.options, decision);
        yield* send({
          id: pending.id,
          result: option === null ? CANCELLED : selected(option.optionId),
        });
        pendingServer.delete(providerRequestId);
      });

      const respondInput = Effect.fn("AntigravityAdapter.respondInput")(function* (
        providerRequestId: string,
        answers: AgentInputAnswers,
      ) {
        const pending = pendingServer.get(providerRequestId);
        if (pending === undefined || pending.kind !== "input") {
          return yield* protocolError(
            "respondInput",
            `Unknown Antigravity question ${providerRequestId}.`,
            null,
          );
        }
        const answer = answers[pending.questionId ?? ""]?.[0];
        const option =
          pending.options.find((entry) => entry.optionId === answer) ??
          pending.options.find((entry) => entry.name === answer);
        yield* send({
          id: pending.id,
          result: option === undefined ? CANCELLED : selected(option.optionId),
        });
        pendingServer.delete(providerRequestId);
      });

      const quiescence = () =>
        Effect.sync(
          (): AgentQuiescence => ({
            quiescent: openTurns.length === 0,
            openTurn: openTurns.length > 0,
            work: [],
            settleMs: 0,
          }),
        );

      const close = Effect.fn("AntigravityAdapter.close")(function* () {
        if (closed) return;
        closed = true;
        for (const pending of pendingServer.values()) {
          yield* send({ id: pending.id, result: CANCELLED }).pipe(
            Effect.ignore({ log: "Warn", message: "antigravity: send failed; skipped" }),
          );
        }
        pendingServer.clear();
        const closing = protocolError("close", "Antigravity adapter closed.", null);
        for (const pending of pendingRpc.values()) yield* Deferred.fail(pending.deferred, closing);
        pendingRpc.clear();
        yield* transport.close();
        yield* PubSub.shutdown(events);
      });

      return {
        models: Effect.sync(() => models),
        sendTurn,
        interrupt,
        activeSteering: { supported: journal !== undefined, interruptsTools: false },
        steer,
        respond,
        respondInput,
        events: Stream.fromPubSub(events),
        quiescence,
        // ACP reports nothing the agent runs outside a prompt (agy's `/schedule`): unknown, so
        // never trusted for a hand-over.
        reportsBackgroundWork: () => Effect.succeed(false),
        endWork: () =>
          Effect.fail(
            protocolError("endWork", "Antigravity reports no background work Mend can end.", null),
          ),
        close,
      } satisfies AgentSession;
    }),
};
