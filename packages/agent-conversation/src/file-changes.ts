import type { AgentItemDto } from "./feed.ts";

/**
 * One file a `file-change` item changed, as far as Mend recorded it. `path` is as the harness
 * wrote it, which may be absolute inside the session's workspace or relative to its worktree.
 */
export interface FileChange {
  readonly path: string;
  /** `add`, `delete` or `update` when the harness said; another word when it said something else. */
  readonly operation: string;
  /** The text before the edit, when the harness recorded it. Null for a new file too. */
  readonly oldText: string | null;
  /** The text after the edit, when the harness recorded it. */
  readonly newText: string | null;
  /** A unified diff of the change, when that is what the harness recorded. */
  readonly unifiedDiff: string | null;
}

type Row = Readonly<Record<string, unknown>>;

const isRow = (value: unknown): value is Row =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const objectOf = (value: unknown): Row | null => (isRow(value) ? value : null);

const textAt = (value: unknown, key: string): string | null => {
  const at = objectOf(value)?.[key];
  return typeof at === "string" ? at : null;
};

/**
 * The files a `file-change` item changed. Codex records its app-server item, whose `changes` each
 * carry a `path`, a `kind` (a word, or `{ type }`) and a unified `diff`. Claude records the tool
 * call's input: `file_path` with `old_string` and `new_string` for an Edit, `content` for a Write,
 * and `edits` of old and new strings for a MultiEdit. Anything else that names a `path` is one
 * update with no text. Empty for an item that is not a file change or names no file.
 */
export const fileChangesOf = (
  item: Pick<AgentItemDto, "kind" | "data">,
): ReadonlyArray<FileChange> => {
  if (item.kind !== "file-change") return [];
  const data = objectOf(item.data);
  const changes = data?.["changes"];
  if (Array.isArray(changes)) {
    return changes.flatMap((change): ReadonlyArray<FileChange> => {
      const path = textAt(change, "path");
      if (path === null) return [];
      const kind = objectOf(change)?.["kind"];
      const operation = (typeof kind === "string" ? kind : textAt(kind, "type")) ?? "update";
      return [
        { path, operation, oldText: null, newText: null, unifiedDiff: textAt(change, "diff") },
      ];
    });
  }
  const input = objectOf(data?.["input"]);
  const path = textAt(input, "file_path") ?? textAt(input, "path") ?? textAt(data, "path");
  if (path === null) return [];
  const content = textAt(input, "content");
  if (content !== null)
    return [{ path, operation: "add", oldText: null, newText: content, unifiedDiff: null }];
  const edits = input?.["edits"];
  if (Array.isArray(edits)) {
    return edits.flatMap((edit): ReadonlyArray<FileChange> => {
      const oldText = textAt(edit, "old_string");
      const newText = textAt(edit, "new_string");
      return newText === null
        ? []
        : [{ path, operation: "update", oldText, newText, unifiedDiff: null }];
    });
  }
  return [
    {
      path,
      operation: "update",
      oldText: textAt(input, "old_string"),
      newText: textAt(input, "new_string"),
      unifiedDiff: null,
    },
  ];
};
