import { Schema } from "effect";
import { McpSchema } from "effect/ai";

/** A tool's input schema as MCP carries it. */
export const toolJson = (schema: Schema.Top) => {
  const document = Schema.toJsonSchemaDocument(schema);
  return Schema.decodeUnknownSync(McpSchema.ToolJson)(
    Object.keys(document.definitions).length === 0
      ? document.schema
      : { ...document.schema, $defs: document.definitions },
  );
};

/** What an agent sent, trimmed and without the nulls some harnesses write for an absent key. */
export const normalizePayload = (value: unknown, parentKey?: string): unknown => {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return value.map((item) => normalizePayload(item, parentKey));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      if (v === null && k !== "area") continue;
      out[k] = normalizePayload(v, k);
    }
    return out;
  }
  return value;
};

export const textResult = (text: string, isError = false): McpSchema.CallToolResult =>
  new McpSchema.CallToolResult({
    content: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
  });
