import { Predicate } from "effect";

import type { MendItem } from "../mend-workbench.ts";

// A Codex command can occur three times in a row (title, command and commandActions).
// Bound the T3 copy before collecting pages. Mend keeps the original for history and resume.
const PREVIEW_LENGTH = 16_384;
const preview = (value: string): string => {
  // A sliced V8 string would keep the full payload alive in the watch.
  const last = value.charCodeAt(PREVIEW_LENGTH - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? PREVIEW_LENGTH - 1 : PREVIEW_LENGTH;
  const prefix = Buffer.from(value.slice(0, end)).toString();
  return `${prefix}… [shortened in T3 Code]`;
};

/** Keep the same display copy for a cold read and the live conversation feed. */
export const toolPreview = (item: MendItem): MendItem => {
  const data = item.data;
  if (!Predicate.isObject(data)) return item;
  if (
    item.kind === "command-execution" &&
    data.type === "commandExecution" &&
    typeof data.command === "string"
  ) {
    if (data.command.length <= PREVIEW_LENGTH) return item;
    const command = preview(data.command);
    const { commandActions: _actions, ...fields } = data;
    return {
      ...item,
      title: item.title === data.command ? command : item.title,
      data: { ...fields, command },
    };
  }
  if (
    item.kind === "tool-call" &&
    data.type === "mcpToolCall" &&
    data.result != null &&
    data.mcpAppUi == null &&
    data.mcpAppResourceUri == null &&
    data.appContext == null
  ) {
    // An MCP app consumes the original result. Ordinary tool rows only display it.
    const result = JSON.stringify(data.result);
    if (result.length > PREVIEW_LENGTH)
      return { ...item, data: { ...data, result: preview(result) } };
  }
  return item;
};
