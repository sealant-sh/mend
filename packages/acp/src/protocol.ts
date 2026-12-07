/**
 * The Agent Client Protocol, version 1, as `mend acp` speaks it: the JSON-RPC 2.0 envelope, the
 * parameters of the methods it answers, and the shapes it sends. Requests are read leniently, the
 * way `@mend/agent-protocol` reads agents: a field this agent does not use is ignored, so a client
 * that sends more (a newer ACP, its own `_meta`) is never refused for it.
 */
import { Effect, Schema } from "effect";

/** The protocol version this agent speaks. */
export const ACP_PROTOCOL_VERSION = 1;

/** A JSON-RPC 2.0 request id: a string or an integer. */
export const RpcId = Schema.Union([Schema.String, Schema.Int]);
export type RpcId = typeof RpcId.Type;

/** JSON-RPC and ACP error codes (ACP's `error.mdx`). */
export const RpcCode = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  authRequired: -32000,
  resourceNotFound: -32002,
} as const;

/** One JSON-RPC error object, as it goes on the wire. */
export interface RpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

/**
 * A request this agent answers with a JSON-RPC error: the code and Mend's words. Every expected
 * failure of a method ends as one of these at the dispatch.
 */
export class RpcFailure extends Schema.TaggedError<RpcFailure>()("RpcFailure", {
  code: Schema.Int,
  message: Schema.String,
  data: Schema.optionalKey(Schema.Unknown),
}) {
  get wire(): RpcErrorObject {
    return this.data === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, data: this.data };
  }
}

/**
 * The words bb looks for: it reads an error as "sign in" only when its code is -32000 and its
 * message starts with "Authentication required".
 */
export const AUTH_REQUIRED_MESSAGE =
  "Authentication required: run `mend login` in a terminal, then try again";

/**
 * The same for a tool that took terminal sign-in: it names the command it runs for it
 * (`mend acp … --login`) beside this, so this names none.
 */
export const AUTH_REQUIRED_TERMINAL_MESSAGE =
  "Authentication required: sign in to Mend, then try again";

export const authRequired = (detail?: string): RpcFailure =>
  new RpcFailure({
    code: RpcCode.authRequired,
    message: detail === undefined ? AUTH_REQUIRED_MESSAGE : `${AUTH_REQUIRED_MESSAGE} · ${detail}`,
  });

export const invalidParams = (message: string): RpcFailure =>
  new RpcFailure({ code: RpcCode.invalidParams, message });

export const unknownSession = (sessionId: string): RpcFailure =>
  new RpcFailure({
    code: RpcCode.resourceNotFound,
    message: `No session ${sessionId} on this connection`,
    data: { sessionId },
  });

/** The envelope of any line a client sends: classified by `incomingOf`. */
const Envelope = Schema.Struct({
  jsonrpc: Schema.optionalKey(Schema.Unknown),
  id: Schema.optionalKey(Schema.Unknown),
  method: Schema.optionalKey(Schema.Unknown),
  params: Schema.optionalKey(Schema.Unknown),
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.Unknown),
});
const decodeEnvelope = Schema.decodeUnknownOption(Schema.fromJsonString(Envelope));
const isRpcId = Schema.is(RpcId);
const isString = Schema.is(Schema.String);

const RpcErrorWire = Schema.Struct({
  code: Schema.Int,
  message: Schema.String,
  data: Schema.optionalKey(Schema.Unknown),
});
const decodeRpcError = Schema.decodeUnknownOption(RpcErrorWire);

/** One message a client sent, classified. */
export type Incoming =
  | {
      readonly _tag: "Request";
      readonly id: RpcId;
      readonly method: string;
      readonly params: unknown;
    }
  | { readonly _tag: "Notification"; readonly method: string; readonly params: unknown }
  | {
      readonly _tag: "Response";
      readonly id: RpcId;
      readonly result: unknown;
      readonly error: RpcErrorObject | null;
    }
  /** A line that is not JSON (-32700), or JSON that is no JSON-RPC message (-32600). */
  | {
      readonly _tag: "Malformed";
      readonly id: RpcId | null;
      readonly code: typeof RpcCode.parseError | typeof RpcCode.invalidRequest;
    };

/** One line of a client's stdin, classified. Never throws: any bytes come back as something. */
export const incomingOf = (line: string): Incoming => {
  const decoded = decodeEnvelope(line);
  if (decoded._tag === "None") {
    // JSON that is not an object (an array, a number) is a request object gone wrong.
    let parses = true;
    try {
      JSON.parse(line);
    } catch {
      parses = false;
    }
    return {
      _tag: "Malformed",
      id: null,
      code: parses ? RpcCode.invalidRequest : RpcCode.parseError,
    };
  }
  const envelope = decoded.value;
  const id = isRpcId(envelope.id) ? envelope.id : null;
  // JSON-RPC 2.0 says so on every message; anything else is not a message of this protocol.
  if (envelope.jsonrpc !== "2.0") return { _tag: "Malformed", id, code: RpcCode.invalidRequest };
  if (isString(envelope.method)) {
    return id === null
      ? envelope.id === undefined
        ? { _tag: "Notification", method: envelope.method, params: envelope.params }
        : { _tag: "Malformed", id: null, code: RpcCode.invalidRequest }
      : { _tag: "Request", id, method: envelope.method, params: envelope.params };
  }
  // A response carries a result or an error, never both, and an error is an error object.
  const hasResult = "result" in envelope;
  const hasError = "error" in envelope;
  if (id !== null && hasResult !== hasError) {
    if (hasResult) return { _tag: "Response", id, result: envelope.result, error: null };
    const error = decodeRpcError(envelope.error);
    if (error._tag === "Some")
      return { _tag: "Response", id, result: undefined, error: error.value };
  }
  return { _tag: "Malformed", id, code: RpcCode.invalidRequest };
};

// ─── What the methods take ────────────────────────────────────────────────────

const loose = <S extends Schema.Top>(schema: S) => Schema.optionalKey(schema);

export const NewSessionParams = Schema.Struct({ cwd: Schema.String });
export type NewSessionParams = typeof NewSessionParams.Type;

export const SessionRefParams = Schema.Struct({ sessionId: Schema.String });

export const AttachParams = Schema.Struct({ sessionId: Schema.String, cwd: Schema.String });
export type AttachParams = typeof AttachParams.Type;

export const ListParams = Schema.Struct({
  cwd: loose(Schema.String),
  cursor: loose(Schema.String),
});

export const AuthenticateParams = Schema.Struct({ methodId: Schema.String });

/** One content block of a prompt: text, a link to a file, or a file with its text. */
export const PromptBlock = Schema.Union([
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("resource_link"),
    uri: Schema.String,
    name: loose(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("resource"),
    resource: Schema.Struct({ uri: Schema.String, text: loose(Schema.String) }),
  }),
  Schema.Struct({ type: Schema.Literals(["image", "audio"]) }),
]);
export type PromptBlock = typeof PromptBlock.Type;

export const PromptParams = Schema.Struct({
  sessionId: Schema.String,
  prompt: Schema.Array(PromptBlock),
});
export type PromptParams = typeof PromptParams.Type;

export const SetConfigOptionParams = Schema.Struct({
  sessionId: Schema.String,
  configId: Schema.String,
  value: Schema.Union([Schema.String, Schema.Boolean]),
});

export const SetModeParams = Schema.Struct({ sessionId: Schema.String, modeId: Schema.String });
export const SetModelParams = Schema.Struct({ sessionId: Schema.String, modelId: Schema.String });

/** What a client answers to `session/request_permission`. */
export const PermissionOutcome = Schema.Struct({
  outcome: Schema.Union([
    Schema.Struct({ outcome: Schema.Literal("selected"), optionId: Schema.String }),
    Schema.Struct({ outcome: Schema.Literal("cancelled") }),
  ]),
});
export type PermissionOutcome = typeof PermissionOutcome.Type;

/** Decode one method's params; a mismatch is `invalid params` with the schema's words. */
export const decodeParams =
  <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
  (params: unknown): Effect.Effect<S["Type"], RpcFailure> =>
    Schema.decodeUnknownEffect(schema)(params ?? {}).pipe(
      Effect.mapError((error) => invalidParams(error.message)),
    );

// ─── What the agent sends ─────────────────────────────────────────────────────

export type ToolKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "fetch"
  | "switch_mode"
  | "other";

export type ToolStatus = "pending" | "in_progress" | "completed" | "failed";

export type ContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "resource_link"; readonly uri: string; readonly name: string };

export type ToolCallContent =
  | { readonly type: "content"; readonly content: ContentBlock }
  | {
      readonly type: "diff";
      readonly path: string;
      readonly oldText: string | null;
      readonly newText: string;
    };

export interface ToolCallLocation {
  readonly path: string;
}

/** The fields a tool call and its updates carry; an update sends only those that changed. */
export interface ToolCallFields {
  readonly title?: string;
  readonly kind?: ToolKind;
  readonly status?: ToolStatus;
  readonly content?: ReadonlyArray<ToolCallContent>;
  readonly locations?: ReadonlyArray<ToolCallLocation>;
  readonly rawInput?: unknown;
  readonly rawOutput?: unknown;
}

export interface PlanEntry {
  readonly content: string;
  readonly priority: "high" | "medium" | "low";
  readonly status: "pending" | "in_progress" | "completed";
}

/** One `session/update`'s `update`. */
export type SessionUpdate =
  | {
      readonly sessionUpdate: "agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk";
      readonly content: ContentBlock;
      readonly messageId?: string;
    }
  | ({ readonly sessionUpdate: "tool_call"; readonly toolCallId: string } & ToolCallFields)
  | ({ readonly sessionUpdate: "tool_call_update"; readonly toolCallId: string } & ToolCallFields)
  | { readonly sessionUpdate: "plan"; readonly entries: ReadonlyArray<PlanEntry> }
  | {
      readonly sessionUpdate: "config_option_update";
      readonly configOptions: ReadonlyArray<ConfigOption>;
    }
  | { readonly sessionUpdate: "current_mode_update"; readonly currentModeId: string };

export interface ConfigOptionValue {
  readonly value: string;
  readonly name: string;
  readonly description?: string;
}

/** A `select` session config option (ACP "Session Config Options"). */
export interface ConfigOption {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly category?: "mode" | "model" | "thought_level" | "_approvals";
  readonly type: "select";
  readonly currentValue: string;
  readonly options: ReadonlyArray<ConfigOptionValue>;
}

export interface PermissionOption {
  readonly optionId: string;
  readonly name: string;
  readonly kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

export type StopReason = "end_turn" | "cancelled";
