import { describe, expect, it } from "vitest";

import { answerOf } from "../src/approvals.ts";
import { editDisplay } from "../src/diff.ts";
import { openerFor, sessionPageOf, sessionRowOf, statusOf } from "../src/mend-cli.ts";
import { catalogOf, providerModels, thoughtLevelOf } from "../src/models.ts";
import { inboundOf } from "../src/protocol.ts";
import { classifyRequest, type RequestMessage, withoutDelivered } from "../src/requests.ts";
import { editOf, exitCodeOf, piCallsOf, remoteOf } from "../src/tool-calls.ts";
import { foreignOwner, mendOwned, reconciledTools } from "../src/tools.ts";
import { type CallFields, RemoteTurn } from "../src/turn.ts";

const fields = (over: Partial<CallFields>): CallFields => ({
  title: "Tool",
  kind: "other",
  status: "in_progress",
  content: [],
  locations: [],
  rawInput: undefined,
  rawOutput: undefined,
  ...over,
});

describe("an edit in pi's edit box", () => {
  it("numbers Codex's unified diff by its hunks and marks the lines left out between them", () => {
    const unified = ["@@ -1,2 +1,2 @@", " a", "-b", "+B", "@@ -10,1 +10,2 @@", " j", "+k", ""].join(
      "\n",
    );
    expect(editDisplay({ oldText: null, newText: "", unified })).toEqual({
      diff: [" 1 a", "-2 b", "+2 B", " ...", " 10 j", "+11 k"].join("\n"),
      patch: unified,
      firstChangedLine: 2,
    });
  });

  it("shows Claude's replaced text before the new text, unnumbered, indentation kept", () => {
    const shown = editDisplay({
      oldText: 'if (a) {\n  return "hi";\n}',
      newText: 'if (a) {\n  return "hello";\n}',
      unified: null,
    });
    expect(shown.diff.split("\n")).toEqual([
      "  if (a) {",
      '-   return "hi";',
      '+   return "hello";',
      "  }",
    ]);
    expect(shown).not.toHaveProperty("firstChangedLine");
  });
});

describe("a session call as pi's tools", () => {
  const folder = "/home/a/app";

  it("draws a command as bash, and an edit of several files as one edit or write per file", () => {
    expect(
      piCallsOf(
        "c1",
        fields({ kind: "execute", title: "ls", rawInput: { command: "ls -la" } }),
        folder,
      ),
    ).toEqual([{ id: "mend-c1", name: "mend_bash", arguments: { command: "ls -la" } }]);
    const edit = fields({
      kind: "edit",
      content: [
        { type: "diff", path: `${folder}/src/a.ts`, oldText: "x", newText: "y" },
        { type: "diff", path: `${folder}/NOTES.md`, oldText: null, newText: "# Notes\n" },
      ],
    });
    expect(piCallsOf("e1", edit, folder)).toEqual([
      {
        id: "mend-e1",
        name: "mend_edit",
        arguments: { path: "src/a.ts", edits: [{ oldText: "x", newText: "y" }] },
      },
      {
        id: "mend-e1~1",
        name: "mend_write",
        arguments: { path: "NOTES.md", content: "# Notes\n" },
      },
    ]);
    expect(remoteOf("mend-e1~1")).toEqual({ id: "e1", part: 1 });
    expect(remoteOf("mend-e1")).toEqual({ id: "e1", part: 0 });
    // A call pi's own model made is never taken for the session's.
    expect(remoteOf("toolu_01abc")).toBeNull();
  });

  it("draws what pi has no tool for as mend_tool, and a read with a path as read", () => {
    expect(
      piCallsOf("w", fields({ kind: "search", title: "WebSearch: x" }), folder)[0],
    ).toMatchObject({
      name: "mend_tool",
      arguments: { title: "WebSearch: x", kind: "search" },
    });
    expect(
      piCallsOf("r", fields({ kind: "read", locations: [{ path: `${folder}/a.ts` }] }), folder)[0],
    ).toMatchObject({ name: "mend_read", arguments: { path: "a.ts" } });
  });

  it("reads each file's diff and the command's exit code from what Mend recorded", () => {
    const two = fields({
      kind: "edit",
      content: [
        { type: "diff", path: "/x/a", oldText: "a", newText: "b" },
        { type: "diff", path: "/x/b", oldText: "c", newText: "d" },
      ],
      // Mend joins every file's unified diff: it belongs to no one file of two.
      rawInput: { unifiedDiff: "@@ -1 +1 @@\n-a\n+b\n@@ -1 +1 @@\n-c\n+d\n" },
    });
    expect(editOf(two, 1)?.diff).toBe("- c\n+ d");
    expect(exitCodeOf(fields({ rawOutput: { exitCode: 2 } }))).toBe(2);
    expect(exitCodeOf(fields({ rawOutput: { exitCode: null } }))).toBeNull();
  });
});

describe("which request pi is making", () => {
  const turn = new RemoteTurn();
  turn.push({
    sessionUpdate: "tool_call",
    toolCallId: "c1",
    kind: "execute",
    status: "in_progress",
  });

  it("finds the person's message by pi's record of it, past what other extensions add", () => {
    const messages: ReadonlyArray<RequestMessage> = [
      { role: "system" },
      { role: "user", timestamp: 10, content: "old" },
      { role: "assistant" },
      { role: "user", timestamp: 20, content: [{ type: "text", text: "make it friendlier" }] },
      // before_agent_start context another extension added: not the person's words.
      { role: "user", timestamp: 21, content: "Project rules: ..." },
    ];
    expect(classifyRequest(messages, [20], null)).toEqual({
      _tag: "Prompt",
      text: "make it friendlier",
      hadImages: false,
      delivered: [20],
    });
  });

  it("delivers every queued message once, in order, across a stop between them", () => {
    // Three queued while a turn ran; pi hands all three to the next request.
    const batch: ReadonlyArray<RequestMessage> = [
      { role: "user", timestamp: 1, content: "start" },
      { role: "assistant" },
      { role: "user", timestamp: 2, content: "first" },
      { role: "user", timestamp: 3, content: "second" },
      { role: "user", timestamp: 4, content: "third" },
    ];
    const once = classifyRequest(batch, [2, 3, 4], null);
    expect(once).toMatchObject({
      _tag: "Prompt",
      text: "first\n\nsecond\n\nthird",
      delivered: [2, 3, 4],
    });
    // Delivered, they are no longer pending: the same request again sends nothing.
    const left = once._tag === "Prompt" ? withoutDelivered([2, 3, 4], once.delivered) : [2, 3, 4];
    expect(classifyRequest(batch, left, null)).toEqual({ _tag: "Stray" });
    // One goes, the turn is stopped, two more go: each once.
    const afterStop: ReadonlyArray<RequestMessage> = [
      { role: "user", timestamp: 2, content: "first" },
      { role: "assistant" },
      { role: "user", timestamp: 3, content: "second" },
      { role: "user", timestamp: 4, content: "third" },
    ];
    expect(classifyRequest(afterStop, [3, 4], null)).toMatchObject({
      text: "second\n\nthird",
      delivered: [3, 4],
    });
  });

  it("continues the running turn on its own calls' results and nothing else", () => {
    const after: ReadonlyArray<RequestMessage> = [
      { role: "user", timestamp: 1 },
      { role: "assistant" },
      { role: "toolResult", toolCallId: "mend-c1" },
    ];
    expect(classifyRequest(after, [], turn)).toEqual({ _tag: "Continuation", turn });
    // pi restarted mid-turn: the results are of a turn nobody follows.
    expect(classifyRequest(after, [], null)).toEqual({ _tag: "StaleContinuation" });
  });

  it("sends nothing for a request that is not the person's message, such as a compaction", () => {
    const compaction = [
      { role: "user", timestamp: 99, content: "Summarize the conversation above." },
    ];
    expect(classifyRequest(compaction, [20], turn)).toEqual({ _tag: "Stray" });
    expect(classifyRequest(compaction, [], null)).toEqual({ _tag: "Stray" });
  });
});

describe("Mend's models in pi", () => {
  const options = [
    {
      id: "model",
      name: "Model",
      type: "select" as const,
      currentValue: "default",
      options: [
        { value: "default", name: "Default" },
        { value: "gpt-5.5", name: "GPT-5.5" },
      ],
    },
    {
      id: "thought_level",
      name: "Thinking",
      type: "select" as const,
      currentValue: "default",
      options: ["default", "low", "high", "ultra"].map((value) => ({ value, name: value })),
    },
  ];

  it("lists one model per value of Mend's Model option, and offers only the thinking Mend has", () => {
    const catalog = catalogOf(options);
    const models = providerModels(catalog);
    expect(models.map((model) => model.id)).toEqual(["default", "gpt-5.5"]);
    expect(models[0]?.thinkingLevelMap).toMatchObject({
      low: "low",
      high: "high",
      medium: null,
      minimal: null,
    });
    expect(thoughtLevelOf("high", catalog)).toBe("high");
    expect(thoughtLevelOf("medium", catalog)).toBe("default");
    expect(thoughtLevelOf(undefined, catalog)).toBe("default");
  });

  it("lists one default model before Mend has said which it has", () => {
    expect(providerModels(null).map((model) => model.id)).toEqual(["default"]);
  });
});

describe("a line from mend acp", () => {
  it("is read only when it is the message it says it is", () => {
    expect(inboundOf("not json")._tag).toBe("Ignored");
    expect(
      inboundOf(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "s", update: { sessionUpdate: "tool_call" } },
        }),
      )._tag,
    ).toBe("Ignored");
    expect(
      inboundOf(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "s",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "hi" },
              extra: 1,
            },
          },
        }),
      ),
    ).toMatchObject({ _tag: "Update", sessionId: "s" });
    expect(
      inboundOf(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "fs/read_text_file", params: {} })),
    ).toEqual({
      _tag: "UnknownRequest",
      id: 3,
      method: "fs/read_text_file",
    });
  });
});

describe("an approval answered from pi", () => {
  const approval = [
    { optionId: "accept", name: "Allow", kind: "allow_once" as const },
    {
      optionId: "accept-for-session",
      name: "Allow for this session",
      kind: "allow_always" as const,
    },
    { optionId: "decline", name: "Decline", kind: "reject_once" as const },
  ];

  it("sends the option picked, and declines the one step on Esc rather than cancelling the turn", () => {
    expect(answerOf(approval, "Allow for this session")).toEqual({
      outcome: { outcome: "selected", optionId: "accept-for-session" },
    });
    expect(answerOf(approval, undefined)).toEqual({
      outcome: { outcome: "selected", optionId: "decline" },
    });
  });

  it("leaves a dismissed question open in Mend: it has no option to decline with", () => {
    const question = [
      { optionId: "a", name: "Postgres", kind: "allow_once" as const },
      { optionId: "b", name: "SQLite", kind: "allow_once" as const },
    ];
    expect(answerOf(question, undefined)).toEqual({ outcome: { outcome: "cancelled" } });
  });
});

describe("/mend status on a mend without `mend acp status`", () => {
  it("falls back to the session's page when the CLI refuses the command, as main's does", async () => {
    const refused = await statusOf(
      async () => ({
        missing: false,
        code: 2,
        stdout: "",
        stderr:
          "mend: unknown flag --json · usage: mend acp [--with <harness>] [--project <p>] [--client <name>] [--no-mirror]\n",
      }),
      "mend-acp-1",
    );
    expect(refused).toEqual({ _tag: "Unsupported" });
    const down = await statusOf(
      async () => ({
        missing: false,
        code: 1,
        stdout: "",
        stderr: "mend: the server did not answer\n",
      }),
      "mend-acp-1",
    );
    expect(down).toEqual({ _tag: "Trouble", message: "mend: the server did not answer" });
  });
});

describe("the session row /mend open and /mend pull read", () => {
  it("is found in the indented JSON `mend acp sessions --json` prints", async () => {
    const sessions = {
      sessions: [
        {
          localId: "mend-acp-1",
          sessionId: "s-1",
          server: "http://mend.example",
          harness: "codex",
          tags: ["a", "b"],
        },
      ],
    };
    const found = await sessionRowOf(
      async () => ({
        missing: false,
        code: 0,
        stdout: `${JSON.stringify(sessions, null, 2)}\n`,
        stderr: "",
      }),
      "mend-acp-1",
    );
    expect(found).toMatchObject({ _tag: "Row", row: { sessionId: "s-1" } });
  });
});

describe("whose tools Mend's calls go to", () => {
  const entry = "/opt/pi-mend/src/index.ts";
  const ours = ["mend_bash", "mend_edit", "mend_write", "mend_read", "mend_tool"].map((name) => ({
    name,
    sourceInfo: { path: entry },
  }));

  it("is Mend's own entry file, or no call goes out", () => {
    expect(foreignOwner(ours, entry)).toBeNull();
    const taken = ours.map((tool) =>
      tool.name === "mend_edit"
        ? { ...tool, sourceInfo: { path: "/opt/pi-mend/test/other.ts" } }
        : tool,
    );
    expect(foreignOwner(taken, entry)).toEqual({
      name: "mend_edit",
      path: "/opt/pi-mend/test/other.ts",
    });
    expect(foreignOwner(ours.slice(1), entry)?.name).toBe("mend_bash");
  });

  it("switches only Mend's own tools, keeping the branch's others and a name another owns", () => {
    const tools = ours.map((tool) =>
      tool.name === "mend_read" ? { ...tool, sourceInfo: { path: "/other/ext.ts" } } : tool,
    );
    const owned = mendOwned(tools, entry);
    expect(owned).toEqual(["mend_bash", "mend_edit", "mend_write", "mend_tool"]);
    // A branch's own set, restored by /tree: pi's tools, another extension's, its mend_read.
    const branch = ["read", "grep", "probe_tool", "mend_read"];
    expect(reconciledTools(branch, owned, true)).toEqual([
      "read",
      "grep",
      "probe_tool",
      "mend_read",
      "mend_bash",
      "mend_edit",
      "mend_write",
      "mend_tool",
    ]);
    expect(reconciledTools([...branch, "mend_bash", "mend_tool"], owned, false)).toEqual(branch);
    expect(reconciledTools(["read"], owned, false)).toEqual(["read"]);
  });
});

const row = (server: string) => ({ localId: "l", sessionId: "s 1", server, harness: "codex" });

describe("/mend open", () => {
  it("opens only a plain web address of the session's page", () => {
    expect(sessionPageOf(row("https://mend.example/base/"))).toBe(
      "https://mend.example/base/sessions/s%201",
    );
    expect(sessionPageOf(row("https://ops:hunter2@mend.example"))).toBeNull();
    expect(sessionPageOf(row("file:///etc/passwd"))).toBeNull();
    expect(sessionPageOf(row("https://mend.example/&calc"))).toBe(
      "https://mend.example/&calc/sessions/s%201",
    );
    expect(sessionPageOf(row("not a url && calc"))).toBeNull();
  });

  it("keeps the server's own host when its path starts with two slashes", () => {
    for (const server of [
      "https://mend.example//evil.example/",
      "https://mend.example//ops:hunter2@evil.example/",
      "http://mend.example///evil.example",
    ]) {
      const page = sessionPageOf(row(server));
      const parsed = page === null ? null : new URL(page);
      expect(parsed?.host).toBe("mend.example");
      expect([parsed?.username, parsed?.password]).toEqual(["", ""]);
    }
  });

  it("hands the address to the platform's opener as one argument, never to cmd", () => {
    expect(openerFor("win32", "https://mend.example/x")).toEqual({
      command: "rundll32",
      args: ["url.dll,FileProtocolHandler", "https://mend.example/x"],
    });
    expect(openerFor("linux", "https://mend.example/x")).toEqual({
      command: "xdg-open",
      args: ["https://mend.example/x"],
    });
    expect(openerFor("darwin", "https://mend.example/x")).toEqual({
      command: "open",
      args: ["https://mend.example/x"],
    });
  });
});
