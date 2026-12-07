/**
 * What one Mend conversation item looks like to an ACP client, and the updates that bring a
 * client from what it was last sent to what the item is now. Pure: the bridge owns the state and
 * the sending (ADR 0029, "What streams back").
 */
import * as path from "node:path";

import { fileChangesOf } from "@mend/agent-conversation/file-changes";
import { WORKSPACE_REPO } from "@mend/domain/workbench";
import { Predicate } from "effect";

import type {
  ContentBlock,
  PlanEntry,
  SessionUpdate,
  ToolCallContent,
  ToolCallFields,
  ToolKind,
  ToolStatus,
} from "./protocol.ts";
import { type DiffSides, sidesOfUnifiedDiff } from "./unified-diff.ts";

/** The item as the stream and the API carry it, as far as this mapping reads it. */
export interface ItemLike {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly title: string | null;
  readonly text: string | null;
  readonly data: unknown;
}

/** What the mapping needs beside the item. */
export interface ViewContext {
  /** The tool's folder: where a path inside the session's working directory lands. */
  readonly folder: string;
  /** The session's page in Mend, linked from items a tool cannot show. */
  readonly sessionUrl: string;
}

/** A tool call's fields as first sent: the three every call carries, and what else it has. */
export type ToolCallView = Required<Pick<ToolCallFields, "title" | "kind" | "status">> &
  ToolCallFields;

/** An item as an ACP client sees it. */
export type ItemView =
  | {
      readonly _tag: "Message";
      readonly channel: "agent_message_chunk" | "agent_thought_chunk";
      readonly text: string;
    }
  | { readonly _tag: "Plan"; readonly entries: ReadonlyArray<PlanEntry> }
  | { readonly _tag: "ToolCall"; readonly fields: ToolCallView }
  | { readonly _tag: "Nothing" };

/** What a client was last sent of one item. */
export type Sent =
  | { readonly _tag: "Message"; readonly text: string }
  | { readonly _tag: "Plan"; readonly key: string }
  | {
      readonly _tag: "ToolCall";
      readonly fields: ToolCallFields;
      /** False when recorded without sending (a resume): the tool may not have the call at all. */
      readonly announced: boolean;
    };

/** The longest output a tool call carries; a command's end says how it finished, so it is kept. */
const OUTPUT_LIMIT = 32_000;

const bounded = (text: string): string =>
  text.length <= OUTPUT_LIMIT ? text : `[earlier output cut]\n${text.slice(-OUTPUT_LIMIT)}`;

const at = (value: unknown, ...keys: ReadonlyArray<string>): unknown =>
  keys.reduce<unknown>(
    (current, key) =>
      Predicate.isObject(current) && key in current ? Reflect.get(current, key) : undefined,
    value,
  );

const textAt = (value: unknown, ...keys: ReadonlyArray<string>): string | null => {
  const found = at(value, ...keys);
  return Predicate.isString(found) ? found : null;
};

/** `relative` under `root`, or null when it climbs out of it. */
const under = (root: string, relative: string): string | null => {
  const joined = path.join(root, relative);
  const back = path.relative(root, joined);
  return back === ".." || back.startsWith(`..${path.sep}`) || path.isAbsolute(back) ? null : joined;
};

/**
 * A path the session's agent wrote, as the same file in the person's checkout. `root` is the
 * checkout's top, which the session's working directory mirrors, whatever subfolder the tool
 * opened. One inside the working directory, or relative to it, moves; one that climbs out of it,
 * and any other absolute path, stays as written.
 */
export const toFolder = (written: string, root: string): string => {
  if (written === WORKSPACE_REPO) return root;
  if (written.startsWith(`${WORKSPACE_REPO}/`))
    return under(root, written.slice(WORKSPACE_REPO.length + 1)) ?? written;
  return path.isAbsolute(written) ? written : (under(root, written) ?? written);
};

const statusOf = (status: string): ToolStatus => {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
    case "declined":
      return "failed";
    default:
      return "in_progress";
  }
};

/** A command as Codex (a string or its argv) or Claude (`input.command`) recorded it. */
const commandOf = (item: ItemLike): string => {
  const command = at(item.data, "command") ?? at(item.data, "input", "command");
  if (Predicate.isString(command)) return command;
  if (Array.isArray(command) && command.every(Predicate.isString)) return command.join(" ");
  return item.title ?? "command";
};

const READ_TOOLS: ReadonlySet<string> = new Set(["read", "notebookread", "read_file", "view"]);
const SEARCH_TOOLS: ReadonlySet<string> = new Set([
  "grep",
  "glob",
  "ls",
  "search",
  "find",
  "websearch",
  "web_search",
]);
const FETCH_TOOLS: ReadonlySet<string> = new Set(["webfetch", "web_fetch", "fetch"]);

/** The ACP kind of a tool the agent named. */
const toolKindOf = (name: string): ToolKind => {
  const lower = name.toLowerCase();
  if (READ_TOOLS.has(lower)) return "read";
  if (SEARCH_TOOLS.has(lower)) return "search";
  if (FETCH_TOOLS.has(lower)) return "fetch";
  return "other";
};

const textContent = (value: string): ToolCallContent => ({
  type: "content",
  content: { type: "text", text: value },
});

const linkContent = (uri: string, name: string): ToolCallContent => ({
  type: "content",
  content: { type: "resource_link", uri, name },
});

const entryStatus = (status: string | null): PlanEntry["status"] =>
  status === "completed"
    ? "completed"
    : status === "in_progress" || status === "inProgress"
      ? "in_progress"
      : "pending";

/** Claude's TodoWrite and Codex's `turn/plan/updated` as plan entries; null for anything else. */
const planEntriesOf = (item: ItemLike): ReadonlyArray<PlanEntry> | null => {
  const todos = at(item.data, "input", "todos");
  const steps = at(item.data, "plan");
  const rows: ReadonlyArray<unknown> | null = Array.isArray(todos)
    ? todos
    : Array.isArray(steps)
      ? steps
      : null;
  if (rows === null) return null;
  const key = Array.isArray(todos) ? "content" : "step";
  return rows.flatMap((row): ReadonlyArray<PlanEntry> => {
    const content = textAt(row, key);
    return content === null
      ? []
      : [{ content, priority: "medium", status: entryStatus(textAt(row, "status")) }];
  });
};

const editView = (item: ItemLike, context: ViewContext): ItemView => {
  const changes = fileChangesOf(item);
  const paths = changes.map((change) => toFolder(change.path, context.folder));
  // Codex records a unified diff; bb and Paseo draw only `diff` content, one entry per file.
  const sides = changes.map((change): DiffSides | null =>
    change.newText !== null
      ? { oldText: change.oldText, newText: change.newText }
      : change.unifiedDiff === null
        ? null
        : sidesOfUnifiedDiff(change.unifiedDiff, change.operation),
  );
  const content = changes.flatMap((change, index): ReadonlyArray<ToolCallContent> => {
    const where = paths[index] ?? change.path;
    const side = sides[index];
    if (side !== null && side !== undefined)
      return [{ type: "diff", path: where, oldText: side.oldText, newText: side.newText }];
    return change.unifiedDiff === null ? [] : [textContent(change.unifiedDiff)];
  });
  const firstSides = sides[0] ?? null;
  const unifiedDiff = changes
    .flatMap((change) => (change.unifiedDiff === null ? [] : [change.unifiedDiff]))
    .join("\n");
  const names = paths.map((where) => path.relative(context.folder, where) || where);
  return {
    _tag: "ToolCall",
    fields: {
      title: names.length === 0 ? (item.title ?? "Edit") : `Edit ${names.join(", ")}`,
      kind: "edit",
      status: statusOf(item.status),
      content,
      locations: paths.map((where) => ({ path: where })),
      // Paseo's plugin kit draws an edit from these and ignores `content`.
      rawInput: {
        ...(paths[0] === undefined ? {} : { filePath: paths[0] }),
        ...(firstSides?.oldText == null ? {} : { oldString: firstSides.oldText }),
        ...(firstSides === null ? {} : { newString: firstSides.newText }),
        ...(unifiedDiff === "" ? {} : { unifiedDiff }),
      },
    },
  };
};

/** One item as an ACP client sees it (ADR 0029's table). */
export const itemView = (item: ItemLike, context: ViewContext): ItemView => {
  switch (item.kind) {
    case "assistant-message":
      return { _tag: "Message", channel: "agent_message_chunk", text: item.text ?? "" };
    case "reasoning":
      return { _tag: "Message", channel: "agent_thought_chunk", text: item.text ?? "" };
    case "error":
      return {
        _tag: "Message",
        channel: "agent_message_chunk",
        text: item.text ?? item.title ?? "The agent reported an error.",
      };
    // A turn's input is its user message; a client reads it from the turn.
    case "user-message":
      return { _tag: "Nothing" };
    case "plan": {
      const entries = planEntriesOf(item);
      if (entries !== null) return { _tag: "Plan", entries };
      // A proposed plan is prose, not steps.
      const prose = item.text;
      return prose === null || prose.trim() === ""
        ? { _tag: "Nothing" }
        : { _tag: "Message", channel: "agent_message_chunk", text: prose };
    }
    case "command-execution": {
      const command = commandOf(item);
      const output =
        item.text ?? textAt(item.data, "aggregatedOutput") ?? textAt(item.data, "output");
      const cwd = textAt(item.data, "cwd") ?? textAt(item.data, "input", "cwd");
      // Codex records how the command exited; pi shows it as its own shell does.
      const exitCode = at(item.data, "exitCode");
      return {
        _tag: "ToolCall",
        fields: {
          title: command,
          kind: "execute",
          status: statusOf(item.status),
          content: output === null || output === "" ? [] : [textContent(bounded(output))],
          rawInput: { command, ...(cwd === null ? {} : { cwd: toFolder(cwd, context.folder) }) },
          ...(Number.isInteger(exitCode) ? { rawOutput: { exitCode } } : {}),
        },
      };
    }
    case "file-change":
      return editView(item, context);
    case "tool-call":
    case "web-search":
    case "task": {
      const name = item.title ?? textAt(item.data, "name") ?? item.kind;
      const kind: ToolKind =
        item.kind === "web-search" ? (name === "WebFetch" ? "fetch" : "search") : toolKindOf(name);
      const input = at(item.data, "input") ?? at(item.data, "arguments");
      const where = textAt(input, "file_path") ?? textAt(input, "path");
      const query = textAt(input, "query") ?? textAt(input, "url") ?? textAt(item.data, "query");
      return {
        _tag: "ToolCall",
        fields: {
          title: query === null ? name : `${name}: ${query}`,
          kind,
          status: statusOf(item.status),
          content: item.text === null || item.text === "" ? [] : [textContent(bounded(item.text))],
          ...(where === null ? {} : { locations: [{ path: toFolder(where, context.folder) }] }),
          ...(input === undefined ? {} : { rawInput: input }),
        },
      };
    }
    default:
      // A page, a proof, a screen: Mend shows them, a tool cannot.
      return {
        _tag: "ToolCall",
        fields: {
          title: item.title ?? item.kind,
          kind: "other",
          status: statusOf(item.status),
          content: [
            ...(item.text === null || item.text === "" ? [] : [textContent(bounded(item.text))]),
            linkContent(context.sessionUrl, "Open in Mend"),
          ],
        },
      };
  }
};

const same = (left: unknown, right: unknown): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

/** The fields of `next` that differ from `previous`; a field `next` lacks is left as it was. */
const changedFields = (previous: ToolCallFields, next: ToolCallView): ToolCallFields => ({
  ...(same(previous.title, next.title) ? {} : { title: next.title }),
  ...(same(previous.kind, next.kind) ? {} : { kind: next.kind }),
  ...(same(previous.status, next.status) ? {} : { status: next.status }),
  ...(next.content === undefined || same(previous.content, next.content)
    ? {}
    : { content: next.content }),
  ...(next.locations === undefined || same(previous.locations, next.locations)
    ? {}
    : { locations: next.locations }),
  ...(next.rawInput === undefined || same(previous.rawInput, next.rawInput)
    ? {}
    : { rawInput: next.rawInput }),
  ...(next.rawOutput === undefined || same(previous.rawOutput, next.rawOutput)
    ? {}
    : { rawOutput: next.rawOutput }),
});

/**
 * The updates that bring a client from `sent` (undefined: never sent) to `view`, and what it was
 * sent after them. A message grows by the words it was not sent; words already sent are never
 * sent again, and text that no longer starts with them sends nothing. A tool call is sent whole
 * the first time, then only the fields that changed.
 */
export const updatesFor = (
  itemId: string,
  view: ItemView,
  sent: Sent | undefined,
): { readonly updates: ReadonlyArray<SessionUpdate>; readonly sent: Sent | undefined } => {
  switch (view._tag) {
    case "Nothing":
      return { updates: [], sent };
    case "Message": {
      const before = sent?._tag === "Message" ? sent.text : "";
      if (!view.text.startsWith(before) || view.text.length === before.length)
        return { updates: [], sent: sent ?? { _tag: "Message", text: before } };
      const content: ContentBlock = { type: "text", text: view.text.slice(before.length) };
      return {
        updates: [{ sessionUpdate: view.channel, content, messageId: itemId }],
        sent: { _tag: "Message", text: view.text },
      };
    }
    case "Plan": {
      const key = JSON.stringify(view.entries);
      if (sent?._tag === "Plan" && sent.key === key) return { updates: [], sent };
      return {
        updates: [{ sessionUpdate: "plan", entries: view.entries }],
        sent: { _tag: "Plan", key },
      };
    }
    case "ToolCall": {
      if (sent?._tag !== "ToolCall")
        return {
          updates: [{ sessionUpdate: "tool_call", toolCallId: itemId, ...view.fields }],
          sent: { _tag: "ToolCall", fields: view.fields, announced: true },
        };
      const changed = changedFields(sent.fields, view.fields);
      if (Object.keys(changed).length === 0) return { updates: [], sent };
      // The first word this process sends of a call is the whole call: an update of one the tool
      // never heard of from it draws as a nameless tool.
      return !sent.announced
        ? {
            updates: [{ sessionUpdate: "tool_call", toolCallId: itemId, ...view.fields }],
            sent: { _tag: "ToolCall", fields: view.fields, announced: true },
          }
        : {
            updates: [{ sessionUpdate: "tool_call_update", toolCallId: itemId, ...changed }],
            sent: { _tag: "ToolCall", fields: view.fields, announced: true },
          };
    }
  }
};
