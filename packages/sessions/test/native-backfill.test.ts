import { describe, expect, it } from "vitest";

import { backfillFromNative, cursorAtEndOf } from "../src/native-backfill.ts";
import { convertNativeSession } from "../src/native-convert.ts";
import { claudePageTranscript, codexPageTranscript, PAGE_HTML } from "./page-transcripts.ts";

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const jsonl = (entries: ReadonlyArray<unknown>): string =>
  entries.map((entry) => JSON.stringify(entry)).join("\n");

const claudeTranscript = jsonl([
  { type: "user", uuid: "u1", message: { role: "user", content: "fix the test" } },
  {
    type: "assistant",
    uuid: "a1",
    message: {
      id: "msg_1",
      content: [
        { type: "thinking", thinking: "hmm" },
        { type: "text", text: "done" },
      ],
    },
  },
  {
    type: "assistant",
    uuid: "a2",
    message: {
      id: "msg_2",
      content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } }],
    },
  },
  {
    type: "user",
    uuid: "u2",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }],
    },
  },
  { type: "user", uuid: "u3", isMeta: true, message: { role: "user", content: "local meta" } },
  { type: "user", uuid: "u4", message: { role: "user", content: "thanks, also update docs" } },
  {
    type: "assistant",
    uuid: "a3",
    message: { id: "msg_3", content: [{ type: "text", text: "updated" }] },
  },
]);

describe("backfillFromNative · claude", () => {
  it("shows a repeated prefix once and keeps replies found only in the later copy", () => {
    const question = { type: "user", uuid: "u", message: { content: "Where?" } };
    const reply = (uuid: string, text: string) => ({
      type: "assistant",
      uuid,
      message: { id: uuid, content: [{ type: "text", text }] },
    });
    const transcript = jsonl([
      question,
      reply("a", "Here"),
      { type: "user", uuid: "other", message: { content: "What?" } },
      reply("b", "There"),
      question,
      reply("a", "Here"),
      reply("c", "And here"),
    ]);
    const result = backfillFromNative("claude", "sess", transcript, null);
    expect(result?.turns.map((turn) => [turn.input, turn.items.map((item) => item.text)])).toEqual([
      ["Where?", ["Here", "And here"]],
      ["What?", ["There"]],
    ]);
    expect(result?.cursor).toMatchObject({ lastEntryUuid: "c", lineCount: 7 });
  });

  it("keeps a person's first message that is an AGENTS.md block, and Claude's reply to it", () => {
    const pasted =
      "# AGENTS.md instructions for /workspace/repo\n\n<INSTRUCTIONS>\nMend's contract\n</INSTRUCTIONS>";
    const transcript = jsonl([
      { type: "user", uuid: "u1", message: { role: "user", content: pasted } },
      {
        type: "assistant",
        uuid: "a1",
        message: { id: "msg_1", content: [{ type: "text", text: "Read them." }] },
      },
    ]);
    const result = backfillFromNative("claude", "sess-2", transcript, null);
    expect(result?.turns.map((turn) => turn.input)).toEqual([pasted]);
    expect(result?.turns[0]?.items.map((item) => item.kind)).toEqual(["assistant-message"]);
  });

  it("lands user turns with the real content blocks under the live adapter's item identity", () => {
    const result = backfillFromNative("claude", "sess-1", claudeTranscript, null);
    expect(result).not.toBeNull();
    if (result === null) return;
    expect(result.turns.map((turn) => turn.providerTurnId)).toEqual(["native:u1", "native:u4"]);
    expect(result.turns[0]?.input).toBe("fix the test");
    // tool_result-only and isMeta user entries never open turns.
    expect(result.turns[0]?.items).toEqual([
      {
        providerItemId: "msg_1:block:0",
        providerTurnId: "native:u1",
        kind: "reasoning",
        status: "completed",
        title: null,
        text: "hmm",
        data: { type: "thinking", thinking: "hmm" },
      },
      {
        providerItemId: "msg_1:block:1",
        providerTurnId: "native:u1",
        kind: "assistant-message",
        status: "completed",
        title: null,
        text: "done",
        data: { type: "text", text: "done" },
      },
      {
        providerItemId: "toolu_1",
        providerTurnId: "native:u1",
        kind: "command-execution",
        status: "completed",
        title: "Bash",
        text: "ok",
        data: { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } },
      },
    ]);
    expect(result.turns[1]?.items.map((item) => item.providerItemId)).toEqual(["msg_3:block:0"]);
    expect(result.cursor).toEqual({
      providerSessionId: "sess-1",
      lastEntryUuid: "a3",
      lineCount: 7,
    });
  });

  it("a repeated backfill past its own cursor is empty", () => {
    const first = backfillFromNative("claude", "sess-1", claudeTranscript, null);
    if (first === null) return expect.fail("first parse failed");
    const again = backfillFromNative("claude", "sess-1", claudeTranscript, first.cursor);
    expect(again?.turns).toEqual([]);
  });

  it("keeps the original command output when the repeated result omits the structured streams", () => {
    const withStreams = claudeTranscript.replace(
      '"uuid":"u2"',
      '"uuid":"u2","toolUseResult":{"stdout":"a\\u0000b"}',
    );
    const result = backfillFromNative(
      "claude",
      "sess",
      withStreams + "\n" + claudeTranscript,
      null,
    );
    expect(result?.turns).toHaveLength(2);
    expect(result?.turns[0]?.items.map((item) => item.text)).toEqual(["hmm", "done", "a\u0000b"]);
  });

  it("resumes from a mid-file boundary — only the tail backfills", () => {
    const result = backfillFromNative("claude", "sess-1", claudeTranscript, {
      providerSessionId: "sess-1",
      lastEntryUuid: "u2",
      lineCount: 4,
    });
    expect(result?.turns.map((turn) => turn.providerTurnId)).toEqual(["native:u4"]);
  });

  it("a boundary missing from the file backfills nothing — duplicates are worse than gaps", () => {
    const result = backfillFromNative("claude", "sess-1", claudeTranscript, {
      providerSessionId: "sess-1",
      lastEntryUuid: "not-in-this-file",
      lineCount: 0,
    });
    expect(result?.turns).toEqual([]);
  });
});

const codexRollout = jsonl([
  { type: "session_meta", payload: { id: "thread-1" } },
  {
    type: "response_item",
    payload: {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "<ENVIRONMENT>instructions</ENVIRONMENT>" }],
    },
  },
  {
    type: "response_item",
    payload: { type: "message", role: "user", content: [{ type: "input_text", text: "fix it" }] },
  },
  {
    type: "response_item",
    payload: { type: "reasoning", summary: [{ type: "summary_text", text: "thinking" }] },
  },
  {
    type: "response_item",
    payload: {
      type: "function_call",
      name: "exec_command",
      arguments: '{"cmd":"ls"}',
      call_id: "call_1",
    },
  },
  {
    type: "response_item",
    payload: { type: "function_call_output", call_id: "call_1", output: "ok" },
  },
  {
    type: "response_item",
    payload: {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "done" }],
    },
  },
]);

describe("backfillFromNative · codex", () => {
  it("lands real user turns with rollout payloads verbatim; environment wrappers never open turns", () => {
    const result = backfillFromNative("codex", "thread-1", codexRollout, null);
    expect(result).not.toBeNull();
    if (result === null) return;
    expect(result.turns.map((turn) => turn.providerTurnId)).toEqual(["native:user:2"]);
    expect(result.turns[0]?.input).toBe("fix it");
    expect(result.turns[0]?.items.map((item) => [item.providerItemId, item.kind])).toEqual([
      ["rollout:3", "reasoning"],
      ["call_1", "command-execution"],
      ["rollout:6", "assistant-message"],
    ]);
    expect(result.cursor).toEqual({
      providerSessionId: "thread-1",
      lastEntryUuid: null,
      lineCount: 7,
    });
  });

  it("never makes Codex's AGENTS.md instructions block a message", () => {
    const rollout = jsonl([
      { type: "session_meta", payload: { id: "thread-2" } },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text: "# AGENTS.md instructions for /workspace/repo\n\n<INSTRUCTIONS>\nMend's contract\n</INSTRUCTIONS>",
            },
          ],
        },
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "fix it" }],
        },
      },
    ]);
    const result = backfillFromNative("codex", "thread-2", rollout, null);
    expect(result?.turns.map((turn) => turn.input)).toEqual(["fix it"]);
  });

  it("keeps a person's message that pastes an AGENTS.md block and asks about it", () => {
    const pasted =
      "# AGENTS.md instructions for /workspace/repo\n\n<INSTRUCTIONS>\nMend's contract\n</INSTRUCTIONS>\n\nPlease review these instructions.";
    const rollout = jsonl([
      { type: "session_meta", payload: { id: "thread-3" } },
      {
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: pasted }] },
      },
    ]);
    expect(
      backfillFromNative("codex", "thread-3", rollout, null)?.turns.map((t) => t.input),
    ).toEqual([pasted]);
  });

  it("a repeated backfill past its own cursor is empty", () => {
    const first = backfillFromNative("codex", "thread-1", codexRollout, null);
    if (first === null) return expect.fail("first parse failed");
    const again = backfillFromNative("codex", "thread-1", codexRollout, first.cursor);
    expect(again?.turns).toEqual([]);
  });
});

/** A user item as Codex 0.160 writes it: its AGENTS.md envelope and environment as two parts. */
const codexSetupItem = {
  type: "response_item",
  payload: {
    type: "message",
    role: "user",
    content: [
      {
        type: "input_text",
        text: "# AGENTS.md instructions\n\n<INSTRUCTIONS>\nMend's contract\n</INSTRUCTIONS>",
      },
      {
        type: "input_text",
        text: "<environment_context>\n  <cwd>/workspace/repo</cwd>\n</environment_context>",
      },
    ],
  },
};
const codexUser = (text: string) => ({
  type: "response_item",
  payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
});
const codexReply = (text: string) => ({
  type: "response_item",
  payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
});
const codexDone = { type: "event_msg", payload: { type: "task_complete" } };

describe("backfillFromNative · codex 0.160 (SLNT-1235)", () => {
  it("never makes the setup item, envelope and environment in one, a message", () => {
    const rollout = jsonl([
      { type: "session_meta", payload: { id: "t" } },
      codexSetupItem,
      codexUser("Reply with ALPHA"),
      codexReply("ALPHA"),
      codexDone,
    ]);
    expect(backfillFromNative("codex", "t", rollout, null)?.turns.map((t) => t.input)).toEqual([
      "Reply with ALPHA",
    ]);
  });

  it("keeps the words a person sent beside a part Codex added", () => {
    const rollout = jsonl([
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "<environment_context>x</environment_context>" },
            { type: "input_text", text: "fix it" },
          ],
        },
      },
    ]);
    expect(backfillFromNative("codex", "t", rollout, null)?.turns.map((t) => t.input)).toEqual([
      "fix it",
    ]);
  });

  it("past the protocol harvest's stamp, only the terminal's turn lands", () => {
    const protocolEra = [
      { type: "session_meta", payload: { id: "t" } },
      codexSetupItem,
      codexUser("Reply with ALPHA"),
      codexReply("ALPHA"),
      codexDone,
    ];
    const stamp = cursorAtEndOf("codex", "t", jsonl(protocolEra));
    const later = jsonl([
      ...protocolEra,
      codexUser("Reply with BRAVO"),
      codexReply("BRAVO"),
      codexDone,
    ]);
    const landed = backfillFromNative("codex", "t", later, stamp);
    expect(landed?.turns.map((t) => [t.providerTurnId, t.input])).toEqual([
      ["native:user:3", "Reply with BRAVO"],
    ]);
  });
});

const claudeUser = (uuid: string, content: string) => ({
  type: "user",
  uuid,
  message: { role: "user", content },
});
const claudeReply = (uuid: string, id: string, stopReason: string, text: string) => ({
  type: "assistant",
  uuid,
  message: { id, stop_reason: stopReason, content: [{ type: "text", text }] },
});

describe("backfillFromNative · finished turns only, for a live terminal agent", () => {
  it("codex: a turn without its task_complete waits, and lands whole once it has one", () => {
    const head = [codexUser("first"), codexReply("one"), codexDone, codexUser("second")];
    const reading = backfillFromNative("codex", "t", jsonl(head), null, { finishedOnly: true });
    expect(reading?.turns.map((t) => t.input)).toEqual(["first"]);
    expect(reading?.cursor.lineCount).toBe(3);
    const done = jsonl([...head, codexReply("two"), codexDone]);
    const next = backfillFromNative("codex", "t", done, reading?.cursor ?? null, {
      finishedOnly: true,
    });
    expect(next?.turns.map((t) => [t.input, t.items.map((item) => item.text)])).toEqual([
      ["second", ["two"]],
    ]);
    expect(next?.cursor.lineCount).toBe(6);
  });

  it("codex: a turn the person stopped is finished", () => {
    const rollout = jsonl([
      codexUser("go"),
      { type: "event_msg", payload: { type: "turn_aborted" } },
    ]);
    expect(
      backfillFromNative("codex", "t", rollout, null, { finishedOnly: true })?.turns.map(
        (t) => t.input,
      ),
    ).toEqual(["go"]);
  });

  it("claude: a turn whose reply still calls a tool waits; its end_turn lands it", () => {
    const head = [
      claudeUser("u1", "first"),
      claudeReply("a1", "m1", "end_turn", "one"),
      claudeUser("u2", "second"),
      claudeReply("a2", "m2", "tool_use", "looking"),
    ];
    const reading = backfillFromNative("claude", "s", jsonl(head), null, { finishedOnly: true });
    expect(reading?.turns.map((t) => t.input)).toEqual(["first"]);
    expect(reading?.cursor.lastEntryUuid).toBe("a1");
    const done = jsonl([...head, claudeReply("a3", "m3", "end_turn", "two")]);
    const next = backfillFromNative("claude", "s", done, reading?.cursor ?? null, {
      finishedOnly: true,
    });
    expect(next?.turns.map((t) => [t.providerTurnId, t.input])).toEqual([["native:u2", "second"]]);
    expect(next?.cursor.lastEntryUuid).toBe("a3");
  });

  it("claude: a stopped turn is finished, and its stop line opens no turn", () => {
    const transcript = jsonl([
      claudeUser("u1", "go"),
      claudeReply("a1", "m1", "tool_use", "working"),
      claudeUser("u2", "[Request interrupted by user]"),
    ]);
    const reading = backfillFromNative("claude", "s", transcript, null, { finishedOnly: true });
    expect(reading?.turns.map((t) => t.input)).toEqual(["go"]);
    expect(reading?.cursor.lastEntryUuid).toBe("u2");
  });
});

describe("cursorAtEndOf", () => {
  it("marks the whole transcript ingested, for the protocol-harvest stamp", () => {
    expect(cursorAtEndOf("claude", "sess-1", claudeTranscript)).toEqual({
      providerSessionId: "sess-1",
      lastEntryUuid: "a3",
      lineCount: 7,
    });
    expect(cursorAtEndOf("opencode", "x", "")).toBeNull();
  });
});

describe("backfillFromNative · a call to Mend's html_render", () => {
  const PAGE = "5f2c9a7e-1d3b-4e8a-9c0f-7b6a5d4c3e2f";

  it.each([
    ["claude", claudePageTranscript([PAGE]), "toolu_page_0"],
    ["codex", codexPageTranscript([PAGE]), "call_page_0"],
  ])(
    "%s: keeps the call and the page it published, never the page's HTML",
    (harness, native, id) => {
      const result = backfillFromNative(harness, "sess-pages", native, null);
      const items = result?.turns.flatMap((turn) => turn.items) ?? [];
      const call = items.find((item) => item.providerItemId === id);
      expect(call).toMatchObject({ kind: "tool-call", status: "completed" });
      expect(call?.data).toMatchObject({ mendPageCall: { attachmentId: PAGE, failure: null } });
      expect(JSON.stringify(items)).not.toContain("p99");
      expect(JSON.stringify(items)).not.toContain(PAGE_HTML.slice(0, 20));
    },
  );
});

describe("backfillFromNative · a page call after Mend's own conversion to the other harness", () => {
  const PAGE = "5f2c9a7e-1d3b-4e8a-9c0f-7b6a5d4c3e2f";

  it.each([
    ["claude", "codex", claudePageTranscript([PAGE])],
    ["codex", "claude", codexPageTranscript([PAGE])],
  ])("%s to %s: keeps the call and its page, never the page's HTML", (source, target, native) => {
    const converted = convertNativeSession(source, target, native, {
      cwd: "/workspace/repo",
      now: "2026-10-29T10:00:00.000Z",
    });
    const file = converted?.files.find((entry) => entry.path.endsWith(".jsonl"));
    expect(file?.content).toContain("p99");
    const result = backfillFromNative(
      target,
      converted?.providerSessionId ?? "",
      file?.content ?? "",
      null,
    );
    const items = result?.turns.flatMap((turn) => turn.items) ?? [];
    const calls = items.filter((item) => isObject(item.data) && "mendPageCall" in item.data);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.data).toMatchObject({ mendPageCall: { attachmentId: PAGE, failure: null } });
    expect(JSON.stringify(items)).not.toContain("p99");
  });
});

it("backfills sub-agent parent links and results as the live adapter does", () => {
  const result = backfillFromNative(
    "claude",
    "sess-agents",
    jsonl([
      { type: "user", uuid: "u1", message: { content: "Inspect" } },
      {
        type: "assistant",
        uuid: "a1",
        message: {
          content: [
            {
              type: "tool_use",
              id: "parent",
              name: "Task",
              input: {
                subagent_type: "Explore",
                description: "Inspect",
                prompt: "Find the entrypoint",
              },
            },
          ],
        },
      },
      {
        type: "assistant",
        uuid: "a2",
        parent_tool_use_id: "parent",
        message: {
          content: [
            { type: "tool_use", id: "child", name: "Read", input: { file_path: "index.ts" } },
          ],
        },
      },
      {
        type: "user",
        uuid: "u2",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "parent",
              content: "**Found** index.ts",
              is_error: true,
            },
          ],
        },
      },
    ]),
    null,
  );
  expect(result?.turns).toHaveLength(1);
  expect(result?.turns[0]?.items[0]).toMatchObject({
    kind: "tool-call",
    status: "failed",
    data: { result: "**Found** index.ts" },
  });
  expect(result?.turns[0]?.items[1]?.data).toMatchObject({
    id: "child",
    parentToolUseId: "parent",
  });
});

it("replays Claude root ExitPlanMode as a typed proposal with the live tool identity", () => {
  const result = backfillFromNative(
    "claude",
    "native",
    jsonl([
      { type: "user", uuid: "request", message: { role: "user", content: "Plan the change" } },
      {
        type: "assistant",
        uuid: "answer",
        message: {
          id: "message",
          content: [
            {
              type: "tool_use",
              id: "plan-tool",
              name: "ExitPlanMode",
              input: { plan: "# Exact plan\n\nMarkdown" },
            },
            { type: "tool_use", id: "blank", name: "ExitPlanMode", input: { plan: " " } },
            { type: "tool_use", id: "todo", name: "TodoWrite", input: { todos: [] } },
          ],
        },
      },
      {
        type: "assistant",
        uuid: "child",
        parent_tool_use_id: "agent",
        message: {
          content: [
            {
              type: "tool_use",
              id: "child-plan",
              name: "ExitPlanMode",
              input: { plan: "# Child" },
            },
          ],
        },
      },
    ]),
    null,
  );
  const proposals = result?.turns.flatMap((turn) =>
    turn.items.filter(
      (item) =>
        typeof item.data === "object" &&
        item.data !== null &&
        "_tag" in item.data &&
        item.data._tag === "ProposedPlan",
    ),
  );
  expect(proposals).toEqual([
    {
      providerItemId: "proposed-plan:plan-tool",
      providerTurnId: "native:request",
      kind: "plan",
      status: "completed",
      title: "Proposed plan",
      text: "# Exact plan\n\nMarkdown",
      data: { _tag: "ProposedPlan" },
    },
  ]);
});

it("backfills Claude task tool results with the same structured and child text forms as live", () => {
  const transcript = jsonl([
    { type: "user", uuid: "u1", message: { content: "Build with tasks" } },
    {
      type: "assistant",
      uuid: "a1",
      parent_tool_use_id: "parent",
      message: {
        content: [
          { type: "tool_use", id: "first", name: "TaskCreate", input: { subject: "First" } },
          { type: "tool_use", id: "second", name: "TaskCreate", input: { subject: "Second" } },
        ],
      },
    },
    {
      type: "user",
      uuid: "r1",
      toolUseResult: { task: { id: "1", subject: "First" } },
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "first",
            content: "Task #1 created successfully: First",
          },
        ],
      },
    },
    {
      type: "user",
      uuid: "r2",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "second",
            content: [{ type: "text", text: "Task #2 created successfully: Second" }],
          },
        ],
      },
    },
  ]);
  const result = backfillFromNative("claude", "native", transcript, null);
  expect(result?.turns[0]?.items).toMatchObject([
    {
      providerItemId: "first",
      data: { parentToolUseId: "parent", result: { task: { id: "1", subject: "First" } } },
    },
    {
      providerItemId: "second",
      data: { parentToolUseId: "parent", result: "Task #2 created successfully: Second" },
    },
  ]);
});
