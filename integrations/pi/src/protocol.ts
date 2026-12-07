/**
 * The Agent Client Protocol, version 1, as `mend acp` speaks it to this extension: the messages it
 * sends, as schemas. Every line from the child is checked against one of these before anything
 * reads it; a field this extension does not use is allowed and ignored, so a newer `mend acp` that
 * sends more is never refused for it.
 */
import { type Static, type TSchema, Type } from "typebox";
import { Value } from "typebox/value";

const TextBlock = Type.Object({ type: Type.Literal("text"), text: Type.String() });
const LinkBlock = Type.Object({
  type: Type.Literal("resource_link"),
  uri: Type.String(),
  name: Type.String(),
});
const ContentBlock = Type.Union([TextBlock, LinkBlock]);
export type ContentBlock = Static<typeof ContentBlock>;

const ToolCallContent = Type.Union([
  Type.Object({ type: Type.Literal("content"), content: ContentBlock }),
  Type.Object({
    type: Type.Literal("diff"),
    path: Type.String(),
    oldText: Type.Union([Type.String(), Type.Null()]),
    newText: Type.String(),
  }),
]);
export type ToolCallContent = Static<typeof ToolCallContent>;

const ToolKind = Type.Union([
  Type.Literal("read"),
  Type.Literal("edit"),
  Type.Literal("delete"),
  Type.Literal("move"),
  Type.Literal("search"),
  Type.Literal("execute"),
  Type.Literal("think"),
  Type.Literal("fetch"),
  Type.Literal("switch_mode"),
  Type.Literal("other"),
]);
const ToolStatus = Type.Union([
  Type.Literal("pending"),
  Type.Literal("in_progress"),
  Type.Literal("completed"),
  Type.Literal("failed"),
]);

/** The fields a tool call and its updates carry; an update carries only those that changed. */
const ToolCallFields = {
  toolCallId: Type.String(),
  title: Type.Optional(Type.String()),
  kind: Type.Optional(ToolKind),
  status: Type.Optional(ToolStatus),
  content: Type.Optional(Type.Array(ToolCallContent)),
  locations: Type.Optional(Type.Array(Type.Object({ path: Type.String() }))),
  rawInput: Type.Optional(Type.Unknown()),
  rawOutput: Type.Optional(Type.Unknown()),
};

const ConfigOptionValue = Type.Object({
  value: Type.String(),
  name: Type.String(),
  description: Type.Optional(Type.String()),
});
const ConfigOption = Type.Object({
  id: Type.String(),
  name: Type.String(),
  type: Type.Literal("select"),
  currentValue: Type.String(),
  options: Type.Array(ConfigOptionValue),
});
export type ConfigOption = Static<typeof ConfigOption>;

const SessionUpdate = Type.Union([
  Type.Object({
    sessionUpdate: Type.Union([
      Type.Literal("agent_message_chunk"),
      Type.Literal("agent_thought_chunk"),
      Type.Literal("user_message_chunk"),
    ]),
    content: ContentBlock,
    messageId: Type.Optional(Type.String()),
  }),
  Type.Object({ sessionUpdate: Type.Literal("tool_call"), ...ToolCallFields }),
  Type.Object({ sessionUpdate: Type.Literal("tool_call_update"), ...ToolCallFields }),
  Type.Object({
    sessionUpdate: Type.Literal("plan"),
    entries: Type.Array(Type.Object({ content: Type.String(), status: Type.String() })),
  }),
  Type.Object({
    sessionUpdate: Type.Literal("config_option_update"),
    configOptions: Type.Array(ConfigOption),
  }),
]);
export type SessionUpdate = Static<typeof SessionUpdate>;
export type ToolCallUpdate = Extract<
  SessionUpdate,
  { readonly sessionUpdate: "tool_call" | "tool_call_update" }
>;

const RpcId = Type.Union([Type.String(), Type.Number()]);
const RpcError = Type.Object({
  code: Type.Number(),
  message: Type.String(),
  data: Type.Optional(Type.Unknown()),
});
export type RpcError = Static<typeof RpcError>;

const Response = Type.Union([
  Type.Object({ jsonrpc: Type.Literal("2.0"), id: RpcId, result: Type.Unknown() }),
  Type.Object({ jsonrpc: Type.Literal("2.0"), id: RpcId, error: RpcError }),
]);

const UpdateNotification = Type.Object({
  jsonrpc: Type.Literal("2.0"),
  method: Type.Literal("session/update"),
  params: Type.Object({ sessionId: Type.String(), update: Type.Unknown() }),
});

const PermissionOption = Type.Object({
  optionId: Type.String(),
  name: Type.String(),
  kind: Type.Union([
    Type.Literal("allow_once"),
    Type.Literal("allow_always"),
    Type.Literal("reject_once"),
    Type.Literal("reject_always"),
  ]),
});
export type PermissionOption = Static<typeof PermissionOption>;

const PermissionParams = Type.Object({
  sessionId: Type.String(),
  toolCall: Type.Object({ toolCallId: Type.String(), title: Type.Optional(Type.String()) }),
  options: Type.Array(PermissionOption),
});
export type PermissionRequest = Static<typeof PermissionParams>;

const AgentRequest = Type.Object({
  jsonrpc: Type.Literal("2.0"),
  id: RpcId,
  method: Type.String(),
  params: Type.Optional(Type.Unknown()),
});

/** One line `mend acp` wrote, classified. */
export type Inbound =
  | { readonly _tag: "Response"; readonly id: string | number; readonly result: unknown }
  | { readonly _tag: "ErrorResponse"; readonly id: string | number; readonly error: RpcError }
  | { readonly _tag: "Update"; readonly sessionId: string; readonly update: SessionUpdate }
  | {
      readonly _tag: "Permission";
      readonly id: string | number;
      readonly params: PermissionRequest;
    }
  /** A request this extension does not answer (`fs/*`, `terminal/*`: `mend acp` never sends them). */
  | { readonly _tag: "UnknownRequest"; readonly id: string | number; readonly method: string }
  /** Not JSON, not JSON-RPC, or an update of a kind this extension does not read. */
  | { readonly _tag: "Ignored" };

const parseJson = (line: string): unknown => {
  try {
    return JSON.parse(line) as unknown;
  } catch {
    return undefined;
  }
};

/** One line of the child's stdout as a message. Never throws. */
export const inboundOf = (line: string): Inbound => {
  const message = parseJson(line);
  if (Value.Check(UpdateNotification, message)) {
    const update = message.params.update;
    return Value.Check(SessionUpdate, update)
      ? { _tag: "Update", sessionId: message.params.sessionId, update }
      : { _tag: "Ignored" };
  }
  if (Value.Check(AgentRequest, message)) {
    if (
      message.method === "session/request_permission" &&
      Value.Check(PermissionParams, message.params)
    )
      return { _tag: "Permission", id: message.id, params: message.params };
    return { _tag: "UnknownRequest", id: message.id, method: message.method };
  }
  if (Value.Check(Response, message))
    return "error" in message
      ? { _tag: "ErrorResponse", id: message.id, error: message.error }
      : { _tag: "Response", id: message.id, result: message.result };
  return { _tag: "Ignored" };
};

// ─── What the methods answer ──────────────────────────────────────────────────

export const NewSessionResult = Type.Object({
  sessionId: Type.String(),
  configOptions: Type.Optional(Type.Array(ConfigOption)),
});
export const AttachResult = Type.Object({ configOptions: Type.Optional(Type.Array(ConfigOption)) });
export const ConfigResult = Type.Object({ configOptions: Type.Array(ConfigOption) });
export const PromptResult = Type.Object({ stopReason: Type.String() });

/** `result` as `schema` describes it, or null when it is not. */
export const resultAs = <S extends TSchema>(schema: S, result: unknown): Static<S> | null =>
  Value.Check(schema, result) ? result : null;

/** JSON-RPC and ACP error codes this extension tells apart. */
export const RpcCode = {
  methodNotFound: -32601,
  authRequired: -32000,
  resourceNotFound: -32002,
} as const;
