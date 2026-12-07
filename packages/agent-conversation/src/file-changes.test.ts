import { describe, expect, it } from "vitest";

import { fileChangesOf } from "./file-changes.ts";

const edit = (data: unknown) => ({ kind: "file-change", data });

describe("fileChangesOf", () => {
  it("reads each of a Codex item's changes with its kind and unified diff", () => {
    const changes = fileChangesOf(
      edit({
        type: "fileChange",
        changes: [
          { path: "src/a.ts", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-a\n+b\n" },
          { path: "src/new.ts", kind: "add", diff: "@@ -0,0 +1 @@\n+c\n" },
          { kind: "delete" },
        ],
      }),
    );
    expect(changes).toEqual([
      {
        path: "src/a.ts",
        operation: "update",
        oldText: null,
        newText: null,
        unifiedDiff: "@@ -1 +1 @@\n-a\n+b\n",
      },
      {
        path: "src/new.ts",
        operation: "add",
        oldText: null,
        newText: null,
        unifiedDiff: "@@ -0,0 +1 @@\n+c\n",
      },
    ]);
  });

  it("reads a Claude Edit as its old and new strings", () => {
    expect(
      fileChangesOf(
        edit({
          type: "tool_use",
          name: "Edit",
          input: { file_path: "/workspace/repo/a.ts", old_string: "a", new_string: "b" },
        }),
      ),
    ).toEqual([
      {
        path: "/workspace/repo/a.ts",
        operation: "update",
        oldText: "a",
        newText: "b",
        unifiedDiff: null,
      },
    ]);
  });

  it("reads a Claude Write as a whole new text with nothing before it", () => {
    expect(
      fileChangesOf(
        edit({ name: "Write", input: { file_path: "/workspace/repo/b.md", content: "# B\n" } }),
      ),
    ).toEqual([
      {
        path: "/workspace/repo/b.md",
        operation: "add",
        oldText: null,
        newText: "# B\n",
        unifiedDiff: null,
      },
    ]);
  });

  it("reads each edit of a Claude MultiEdit", () => {
    expect(
      fileChangesOf(
        edit({
          name: "MultiEdit",
          input: {
            file_path: "c.ts",
            edits: [
              { old_string: "x", new_string: "y" },
              { old_string: "p", new_string: "q" },
            ],
          },
        }),
      ).map(({ oldText, newText }) => [oldText, newText]),
    ).toEqual([
      ["x", "y"],
      ["p", "q"],
    ]);
  });

  it("reads nothing from an item that is not a file change", () => {
    expect(
      fileChangesOf({ kind: "command-execution", data: { input: { file_path: "a.ts" } } }),
    ).toEqual([]);
  });
});
