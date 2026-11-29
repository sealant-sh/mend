import {
  type AgentEventItem,
  HTML_RENDER_TOOL,
  MEND_MCP_SERVER,
  MEND_PAGE_CALL_FIELD,
  MendPageCall,
  type MendPageCallFailure,
} from "@mend/domain/workbench";
import { Option, Schema } from "effect";

import {
  isJsonObject,
  isString,
  isUnknownArray,
  type JsonObject,
  stringField,
  tolerant,
} from "./wire.ts";

// Codex gives an MCP tool's call a namespace of `mcp__<server>__` (or the bare server name when
// it does not prefix MCP tools) beside the bare tool name (codex-rs `codex-mcp/src/tools.rs`).
const MEND_NAMESPACES = new Set([
  MEND_MCP_SERVER,
  `mcp__${MEND_MCP_SERVER}`,
  `mcp__${MEND_MCP_SERVER}__`,
]);

const IMPORTED = /^(?:imported_)+/;

export const TOOL_INPUT_ENVELOPE = "$mend.toolInput";

/** What Mend wraps a tool's input in, under `TOOL_INPUT_ENVELOPE`: the input as JSON text. */
const ToolInputEnvelope = Schema.Struct({ value: Schema.String });
export const isToolInputEnvelope = Schema.is(ToolInputEnvelope);

export interface ToolIdentity {
  readonly name: string | null;
  readonly namespace: string | null;
}

/**
 * Whether a call names Mend's own MCP tool `tool`, in any form a harness writes it. A bare name
 * is Mend's only beside Mend's namespace: another server, or a harness's own tool, can share it.
 */
export const isMendTool = (tool: string, { name, namespace }: ToolIdentity): boolean => {
  if (name === null) return false;
  const bare = name.replace(IMPORTED, "");
  // Claude names an MCP tool `mcp__<server>__<tool>`, and so does Codex without a namespace.
  return (
    bare === `mcp__${MEND_MCP_SERVER}__${tool}` ||
    (bare === tool && namespace !== null && MEND_NAMESPACES.has(namespace))
  );
};

// Codex shows a namespaced tool as its namespace followed by its name, and a top-level one by its
// name alone (codex-rs `protocol/src/tool_name.rs`).
const CODEX_TOP_LEVEL = new Set(["", "functions"]);

/** A call's tool name with its server kept in it; Mend's own as Claude writes it. */
export const toolNameWithNamespace = (name: string, namespace: string | null): string => {
  if (namespace === null || CODEX_TOP_LEVEL.has(namespace)) return name;
  return MEND_NAMESPACES.has(namespace)
    ? `mcp__${MEND_MCP_SERVER}__${name}`
    : `${namespace}${name}`;
};

export const isMendPageTool = (identity: ToolIdentity): boolean =>
  isMendTool(HTML_RENDER_TOOL, identity);

export const toolIdentityOf = (data: JsonObject): ToolIdentity | null => {
  switch (stringField(data, "type")) {
    case "tool_use":
      return { name: stringField(data, "name"), namespace: null };
    case "mcpToolCall":
      return { name: stringField(data, "tool"), namespace: stringField(data, "server") };
    case "function_call":
      return { name: stringField(data, "name"), namespace: stringField(data, "namespace") };
    default:
      return null;
  }
};

const parsed = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

/** What `html_render` answers with: the attachment holding the page it rendered. */
const HtmlRenderAnswer = Schema.Struct({
  htmlRender: Schema.Struct({ attachmentId: Schema.String }),
});
const decodeHtmlRenderAnswer = Schema.decodeUnknownOption(HtmlRenderAnswer);

const referenceOf = (value: unknown): string | null => {
  const id = Option.getOrNull(decodeHtmlRenderAnswer(value))?.htmlRender.attachmentId ?? null;
  return id === null || id === "" ? null : id;
};

// Codex puts an MCP tool's wall time before its output (codex-rs core/src/tools/context.rs,
// `McpToolOutput::response_payload`): as text before the result, or as a content item of its own.
export const CODEX_TIMING = /^Wall time: [^\n]*\nOutput:\n?/;

export const mendPageReferenceIn = (output: unknown): string | null => {
  if (isString(output)) return mendPageReferenceIn(parsed(output.replace(CODEX_TIMING, "")));
  if (isUnknownArray(output)) {
    for (const part of output) {
      const found = mendPageReferenceIn(part);
      if (found !== null) return found;
    }
    return null;
  }
  if (!isJsonObject(output)) return null;
  return (
    referenceOf(output) ??
    mendPageReferenceIn(output["structuredContent"]) ??
    mendPageReferenceIn(output["content"]) ??
    mendPageReferenceIn(output["text"])
  );
};

const withoutHtml = (args: unknown): unknown => {
  if (isString(args)) {
    const value = parsed(args);
    return isJsonObject(value) ? JSON.stringify(withoutHtml(value)) : null;
  }
  if (!isJsonObject(args)) return args;
  const envelope = args[TOOL_INPUT_ENVELOPE];
  if (isToolInputEnvelope(envelope)) {
    return {
      ...args,
      [TOOL_INPUT_ENVELOPE]: { ...envelope, value: withoutHtml(envelope["value"]) ?? "{}" },
    };
  }
  const { html: _html, ...rest } = args;
  return rest;
};

const FAILURE_MESSAGE_CHARS = 500;

const failureMessage = (message: string): string =>
  message.length > FAILURE_MESSAGE_CHARS ? `${message.slice(0, FAILURE_MESSAGE_CHARS)}…` : message;

/** How Mend's MCP server words a call it refused. */
const MendMcpFailureWire = Schema.Struct({
  _tag: Schema.Literal("MendMcpFailure"),
  message: Schema.String,
  code: tolerant(Schema.String),
});
const decodeMendMcpFailure = Schema.decodeUnknownOption(MendMcpFailureWire);

const mendFailureIn = (output: unknown): MendPageCallFailure | null => {
  if (isString(output)) return mendFailureIn(parsed(output.replace(CODEX_TIMING, "")));
  if (isUnknownArray(output)) {
    for (const part of output) {
      const found = mendFailureIn(part);
      if (found !== null) return found;
    }
    return null;
  }
  if (!isJsonObject(output)) return null;
  const failure = Option.getOrNull(decodeMendMcpFailure(output));
  if (failure !== null) {
    return { code: failure.code ?? null, message: failureMessage(failure.message) };
  }
  return (
    mendFailureIn(output["structuredContent"]) ??
    mendFailureIn(output["content"]) ??
    mendFailureIn(output["text"])
  );
};

const firstTextIn = (output: unknown): string | null => {
  if (isString(output)) return output.replace(CODEX_TIMING, "").trim() || null;
  if (isUnknownArray(output)) {
    for (const part of output) {
      const found = firstTextIn(part);
      if (found !== null) return found;
    }
    return null;
  }
  if (!isJsonObject(output)) return null;
  return firstTextIn(output["text"]) ?? firstTextIn(output["content"]);
};

const failureOf = (output: unknown, error: unknown): MendPageCallFailure =>
  mendFailureIn(output) ?? {
    code: null,
    message: failureMessage(
      stringField(error, "message") ?? firstTextIn(output) ?? "The call failed.",
    ),
  };

const isMarker = Schema.is(MendPageCall);

// Codex reports a tool's failure as the call's `status`: `failed` with an `error` when the call
// never reached the server, or with the result when the server answered with `isError`, which
// the app-server's result does not keep (codex-rs `core/src/mcp_tool_call.rs`).
const isErrorResult = Schema.is(Schema.Struct({ isError: Schema.Literal(true) }));
const callFailed = (data: JsonObject): boolean =>
  stringField(data, "status") === "failed" ||
  isJsonObject(data["error"]) ||
  isErrorResult(data["result"]);

const compacted = (
  item: AgentEventItem,
): { readonly data: JsonObject; readonly marker: MendPageCall } | null => {
  const data = item.data;
  if (item.kind !== "tool-call" || !isJsonObject(data)) return null;
  const identity = toolIdentityOf(data);
  if (identity === null || !isMendPageTool(identity)) return null;
  const { result, error, input, arguments: args, [MEND_PAGE_CALL_FIELD]: kept, ...rest } = data;
  const marker: MendPageCall = isMarker(kept)
    ? kept
    : callFailed(data)
      ? { attachmentId: null, failure: failureOf(result, error) }
      : { attachmentId: mendPageReferenceIn(result), failure: null };
  return {
    marker,
    data: {
      ...rest,
      ...(input === undefined ? {} : { input: withoutHtml(input) }),
      ...(args === undefined ? {} : { arguments: withoutHtml(args) }),
      [MEND_PAGE_CALL_FIELD]: marker,
    },
  };
};

const withMarker = (
  item: AgentEventItem,
  data: JsonObject,
  marker: MendPageCall,
): AgentEventItem => ({
  ...item,
  status: marker.failure === null ? item.status : "failed",
  text: null,
  data: { ...data, [MEND_PAGE_CALL_FIELD]: marker },
});

export const compactMendPageCall = (item: AgentEventItem): AgentEventItem => {
  const call = compacted(item);
  return call === null ? item : withMarker(item, call.data, call.marker);
};

export const withMendPageResult = (
  item: AgentEventItem,
  output: unknown,
  failed: boolean,
): AgentEventItem | null => {
  const call = compacted(item);
  if (call === null) return null;
  return withMarker(
    item,
    call.data,
    failed
      ? { attachmentId: null, failure: failureOf(output, null) }
      : { attachmentId: mendPageReferenceIn(output), failure: null },
  );
};

export const requestInputWithoutPageHtml = (toolName: string, input: JsonObject): unknown =>
  isMendPageTool({ name: toolName, namespace: null }) ? withoutHtml(input) : input;
