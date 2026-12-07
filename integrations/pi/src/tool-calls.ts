/**
 * A tool call of the Mend session as pi's own tools: which of pi's tools draws it, with what
 * arguments, and the result in exactly the shape that tool returns, so pi's renderer draws it as if
 * pi had run it. Nothing here runs anything: the call already ran in the session's workspace.
 */
import * as path from "node:path";

import type { JsonObject } from "@earendil-works/pi-ai";

import { editDisplay, type EditDisplay } from "./diff.ts";
import type { ToolCallContent } from "./protocol.ts";
import type { CallFields } from "./turn.ts";

/**
 * The tools a Mend call is drawn as: this extension's own, never pi's (`bash`, `edit`, …), so no
 * other handler can receive a Mend call. Each is drawn with pi's renderer of the same kind.
 */
export const MEND_TOOLS = {
  bash: "mend_bash",
  edit: "mend_edit",
  write: "mend_write",
  read: "mend_read",
  other: "mend_tool",
} as const;
export type PiToolName = (typeof MEND_TOOLS)[keyof typeof MEND_TOOLS];

/** One of pi's tool calls standing for (part of) a call of the session. */
export interface PiCall {
  readonly id: string;
  readonly name: PiToolName;
  readonly arguments: JsonObject;
}

/**
 * Every pi call id this extension mints starts with this, so a renderer can tell a Mend call from
 * one pi ran itself, in a resumed session too; no model provider's ids look like it.
 */
const PREFIX = "mend-";
/** The separator of a pi call id that stands for one file of a session call that edited several. */
const PART = "~";

/** Whether pi's call `id` is one this extension made for the Mend session. */
export const isMendCallId = (id: string): boolean => id.startsWith(PREFIX);

/** The session call a pi call id stands for, and which of its files; null for any other id. */
export const remoteOf = (
  piCallId: string,
): { readonly id: string; readonly part: number } | null => {
  if (!isMendCallId(piCallId)) return null;
  const bare = piCallId.slice(PREFIX.length);
  const at = bare.lastIndexOf(PART);
  const part = at === -1 ? Number.NaN : Number(bare.slice(at + 1));
  return Number.isInteger(part) && part > 0
    ? { id: bare.slice(0, at), part }
    : { id: bare, part: 0 };
};

const partId = (id: string, part: number): string =>
  part === 0 ? `${PREFIX}${id}` : `${PREFIX}${id}${PART}${part}`;

const fieldOf = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && key in value ? Reflect.get(value, key) : undefined;

const stringAt = (value: unknown, key: string): string | null => {
  const found = fieldOf(value, key);
  return typeof found === "string" ? found : null;
};

/** A path under pi's folder, relative to it, as pi's own tools are called; any other as it is. */
const shown = (written: string, folder: string): string => {
  const relative = path.relative(folder, written);
  return relative === "" || relative.startsWith("..") || path.isAbsolute(relative)
    ? written
    : relative;
};

type Diff = Extract<ToolCallContent, { readonly type: "diff" }>;
const diffsOf = (fields: CallFields): ReadonlyArray<Diff> =>
  fields.content.filter((block): block is Diff => block.type === "diff");

/** The pi calls a session call is drawn as: one, or one per file for an edit of several files. */
export const piCallsOf = (
  id: string,
  fields: CallFields,
  folder: string,
): ReadonlyArray<PiCall> => {
  if (fields.kind === "execute")
    return [
      {
        id: partId(id, 0),
        name: MEND_TOOLS.bash,
        arguments: { command: stringAt(fields.rawInput, "command") ?? fields.title },
      },
    ];
  if (fields.kind === "edit") {
    const diffs = diffsOf(fields);
    if (diffs.length > 0)
      return diffs.map((diff, part): PiCall => {
        const where = shown(diff.path, folder);
        return diff.oldText === null
          ? {
              id: partId(id, part),
              name: MEND_TOOLS.write,
              arguments: { path: where, content: diff.newText },
            }
          : {
              id: partId(id, part),
              name: MEND_TOOLS.edit,
              arguments: { path: where, edits: [{ oldText: diff.oldText, newText: diff.newText }] },
            };
      });
  }
  const location = fields.locations[0]?.path;
  if (fields.kind === "read" && location !== undefined)
    return [
      { id: partId(id, 0), name: MEND_TOOLS.read, arguments: { path: shown(location, folder) } },
    ];
  return [
    {
      id: partId(id, 0),
      name: MEND_TOOLS.other,
      arguments: { title: fields.title, kind: fields.kind },
    },
  ];
};

/** The text a call reported, its links written out. */
export const outputOf = (fields: CallFields): string =>
  fields.content
    .flatMap((block) =>
      block.type !== "content"
        ? []
        : [
            block.content.type === "text"
              ? block.content.text
              : `${block.content.name}: ${block.content.uri}`,
          ],
    )
    .join("\n");

/** The links a call carries, such as "Open in Mend" on a page the tool cannot show. */
export const linksOf = (
  fields: CallFields,
): ReadonlyArray<{ readonly name: string; readonly uri: string }> =>
  fields.content.flatMap((block) =>
    block.type === "content" && block.content.type === "resource_link"
      ? [{ name: block.content.name, uri: block.content.uri }]
      : [],
  );

/** The exit code Mend recorded for a command, when it has one. */
export const exitCodeOf = (fields: CallFields): number | null => {
  const code = fieldOf(fields.rawOutput, "exitCode");
  return typeof code === "number" && Number.isInteger(code) ? code : null;
};

/** What pi's `edit` box draws for one file of a session edit, from what Mend recorded. */
export const editOf = (fields: CallFields, part: number): EditDisplay | null => {
  const diffs = diffsOf(fields);
  const diff = diffs[part];
  if (diff === undefined) return null;
  // Mend joins every file's unified diff into one; it is this file's only when there is one file.
  const unified = diffs.length === 1 ? stringAt(fields.rawInput, "unifiedDiff") : null;
  return editDisplay({ oldText: diff.oldText, newText: diff.newText, unified });
};
