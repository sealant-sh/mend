import { describe, expect, it } from "vitest";

import { itemView, toFolder, updatesFor, type ItemLike } from "../src/updates.ts";

const context = { folder: "/home/a/app", sessionUrl: "http://mend.test/sessions/s1" };

const item = (fields: Partial<ItemLike> & Pick<ItemLike, "kind">): ItemLike => ({
  id: "item-1",
  status: "completed",
  title: null,
  text: null,
  data: null,
  ...fields,
});

describe("toFolder", () => {
  it("moves paths inside the session's working directory, and only those", () => {
    expect(toFolder("/workspace/repo/src/a.ts", "/home/a/app")).toBe("/home/a/app/src/a.ts");
    expect(toFolder("/workspace/repo", "/home/a/app")).toBe("/home/a/app");
    expect(toFolder("src/a.ts", "/home/a/app")).toBe("/home/a/app/src/a.ts");
    expect(toFolder("/workspace/repository/a.ts", "/home/a/app")).toBe(
      "/workspace/repository/a.ts",
    );
    expect(toFolder("/tmp/scratch.txt", "/home/a/app")).toBe("/tmp/scratch.txt");
  });

  it("leaves a path that climbs out of the working directory as written", () => {
    expect(toFolder("/workspace/repo/../../etc/passwd", "/home/a/app")).toBe(
      "/workspace/repo/../../etc/passwd",
    );
    expect(toFolder("../secrets.env", "/home/a/app")).toBe("../secrets.env");
    expect(toFolder("src/../b.ts", "/home/a/app")).toBe("/home/a/app/b.ts");
  });
});

describe("itemView", () => {
  it("shows a Claude edit as a diff of its old and new text, with the same in rawInput", () => {
    const view = itemView(
      item({
        kind: "file-change",
        data: {
          name: "Edit",
          input: { file_path: "/workspace/repo/a.ts", old_string: "a", new_string: "b" },
        },
      }),
      context,
    );
    expect(view).toMatchObject({
      _tag: "ToolCall",
      fields: {
        kind: "edit",
        content: [{ type: "diff", path: "/home/a/app/a.ts", oldText: "a", newText: "b" }],
        locations: [{ path: "/home/a/app/a.ts" }],
        rawInput: { filePath: "/home/a/app/a.ts", oldString: "a", newString: "b" },
      },
    });
  });

  it("shows a Claude write as a new file: no old text", () => {
    const view = itemView(
      item({
        kind: "file-change",
        data: { name: "Write", input: { file_path: "b.md", content: "# B\n" } },
      }),
      context,
    );
    expect(view).toMatchObject({
      fields: {
        content: [{ type: "diff", path: "/home/a/app/b.md", oldText: null, newText: "# B\n" }],
      },
    });
  });

  it("shows a Codex edit's unified diff as diff content bb and Paseo draw, keeping the diff", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,3 +1,3 @@",
      " one",
      "-two",
      "+deux",
      " three",
      "@@ -10,2 +10,3 @@",
      " ten",
      "+ten and a half",
      " eleven",
      "\\ No newline at end of file",
      "",
    ].join("\n");
    const view = itemView(
      item({
        kind: "file-change",
        data: { type: "fileChange", changes: [{ path: "src/a.ts", kind: "update", diff }] },
      }),
      context,
    );
    expect(view).toMatchObject({
      fields: {
        title: "Edit src/a.ts",
        content: [
          {
            type: "diff",
            path: "/home/a/app/src/a.ts",
            oldText: "one\ntwo\nthree\nten\neleven",
            newText: "one\ndeux\nthree\nten\nten and a half\neleven",
          },
        ],
        rawInput: { filePath: "/home/a/app/src/a.ts", unifiedDiff: diff },
      },
    });
  });

  it("shows a file Codex added or deleted with no text on the side it lacks", () => {
    const changes = [
      { path: "new.ts", kind: { type: "add" }, diff: "export const a = 1;\n" },
      { path: "made.ts", kind: { type: "add" }, diff: "@@ -0,0 +1,2 @@\n+x\n+y\n" },
      { path: "gone.ts", kind: { type: "delete" }, diff: "old body\n" },
    ];
    const view = itemView(
      item({ kind: "file-change", data: { type: "fileChange", changes } }),
      context,
    );
    expect(view).toMatchObject({
      fields: {
        content: [
          {
            type: "diff",
            path: "/home/a/app/new.ts",
            oldText: null,
            newText: "export const a = 1;\n",
          },
          { type: "diff", path: "/home/a/app/made.ts", oldText: null, newText: "x\ny" },
          { type: "diff", path: "/home/a/app/gone.ts", oldText: "old body\n", newText: "" },
        ],
      },
    });
  });

  it("falls back to the diff as text when it does not parse", () => {
    const broken = "@@ -1,2 +1,2 @@\n-a\n+b\n";
    const view = itemView(
      item({
        kind: "file-change",
        data: { type: "fileChange", changes: [{ path: "a.ts", kind: "update", diff: broken }] },
      }),
      context,
    );
    expect(view).toMatchObject({
      fields: { content: [{ type: "content", content: { type: "text", text: broken } }] },
    });
  });

  it("shows a command with its output and its working directory in the tool's folder", () => {
    expect(
      itemView(
        item({
          kind: "command-execution",
          status: "failed",
          text: "boom",
          data: { command: ["pnpm", "test"], cwd: "/workspace/repo/web" },
        }),
        context,
      ),
    ).toEqual({
      _tag: "ToolCall",
      fields: {
        title: "pnpm test",
        kind: "execute",
        status: "failed",
        content: [{ type: "content", content: { type: "text", text: "boom" } }],
        rawInput: { command: "pnpm test", cwd: "/home/a/app/web" },
      },
    });
  });

  it("carries the exit code Codex recorded for a command", () => {
    expect(
      itemView(
        item({
          kind: "command-execution",
          status: "failed",
          text: "lint failed",
          data: { type: "commandExecution", command: "pnpm lint", exitCode: 2 },
        }),
        context,
      ),
    ).toMatchObject({ fields: { status: "failed", rawOutput: { exitCode: 2 } } });
    expect(
      itemView(
        item({
          kind: "command-execution",
          status: "in-progress",
          data: { command: "ls", exitCode: null },
        }),
        context,
      ),
    ).not.toHaveProperty("fields.rawOutput");
  });

  it("names a tool's kind by the tool, and links what a tool cannot show to Mend", () => {
    expect(
      itemView(
        item({ kind: "tool-call", title: "Grep", data: { input: { pattern: "x" } } }),
        context,
      ),
    ).toMatchObject({
      fields: { kind: "search" },
    });
    expect(itemView(item({ kind: "page", title: "Preview" }), context)).toMatchObject({
      fields: {
        kind: "other",
        content: [{ type: "content", content: { type: "resource_link", uri: context.sessionUrl } }],
      },
    });
  });

  it("reads a plan's steps from Claude's todos and Codex's plan, and a proposed plan as words", () => {
    expect(
      itemView(
        item({
          kind: "plan",
          data: { input: { todos: [{ content: "Write it", status: "in_progress" }] } },
        }),
        context,
      ),
    ).toEqual({
      _tag: "Plan",
      entries: [{ content: "Write it", priority: "medium", status: "in_progress" }],
    });
    expect(
      itemView(
        item({
          kind: "plan",
          data: { type: "todoList", plan: [{ step: "Test it", status: "completed" }] },
        }),
        context,
      ),
    ).toEqual({
      _tag: "Plan",
      entries: [{ content: "Test it", priority: "medium", status: "completed" }],
    });
    expect(
      itemView(
        item({ kind: "plan", text: "## Plan\n1. Do", data: { _tag: "ProposedPlan" } }),
        context,
      ),
    ).toEqual({
      _tag: "Message",
      channel: "agent_message_chunk",
      text: "## Plan\n1. Do",
    });
  });
});

describe("updatesFor", () => {
  it("sends a message's words once each, as they grow", () => {
    const first = updatesFor(
      "m",
      { _tag: "Message", channel: "agent_message_chunk", text: "Hel" },
      undefined,
    );
    const second = updatesFor(
      "m",
      { _tag: "Message", channel: "agent_message_chunk", text: "Hello" },
      first.sent,
    );
    const again = updatesFor(
      "m",
      { _tag: "Message", channel: "agent_message_chunk", text: "Hello" },
      second.sent,
    );
    expect(
      [...first.updates, ...second.updates, ...again.updates].map(
        (update) => "content" in update && update.content,
      ),
    ).toEqual([
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
    ]);
  });

  it("sends a tool call whole, then only the fields that changed", () => {
    const running = itemView(
      item({ kind: "command-execution", status: "in-progress", data: { command: "ls" } }),
      context,
    );
    const done = itemView(
      item({
        kind: "command-execution",
        status: "completed",
        text: "a.ts",
        data: { command: "ls" },
      }),
      context,
    );
    const first = updatesFor("c", running, undefined);
    const second = updatesFor("c", done, first.sent);
    const third = updatesFor("c", done, second.sent);
    expect(first.updates[0]).toMatchObject({
      sessionUpdate: "tool_call",
      toolCallId: "c",
      title: "ls",
    });
    expect(second.updates).toEqual([
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "c",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "a.ts" } }],
      },
    ]);
    expect(third.updates).toEqual([]);
  });
});
