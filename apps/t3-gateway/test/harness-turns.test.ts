import { CLAUDE_HARNESS_TURN_REASON, CODEX_HARNESS_TURN_REASON } from "@mend/domain/workbench";
import { OrchestrationV2ThreadProjection, RunId, ThreadId } from "@mend/t3-contracts";
import { assert, describe, it } from "@mend/test-ci/effect-vitest";
import * as Schema from "effect/Schema";

import { harnessTurnNotification } from "../src/harness-turn-notice.ts";
import { NO_LIFECYCLE } from "../src/lifecycle.ts";
import type { MendTurn } from "../src/mend-workbench.ts";
import type { ThreadSource } from "../src/shell.ts";
import { threadProjectionOf } from "../src/thread-projection.ts";

/**
 * A turn Claude or Codex opened on its own (a background agent finishing, a wakeup, a goal
 * continuing) shows in T3 as native T3 shows a background wake: a notification row, never a user
 * bubble reading "Claude started a turn on its own".
 */

const at = "2026-12-25T00:00:00.000Z";
const later = "2026-12-25T00:01:00.000Z";

const turnOf = (fields: Partial<MendTurn> & Pick<MendTurn, "id" | "ordinal">): MendTurn => ({
  sessionId: "session",
  author: "alice",
  steerSender: "alice",
  input: "Start two background agents",
  status: "completed",
  providerTurnId: `native-${fields.id}`,
  error: null,
  createdAt: at,
  startedAt: at,
  endedAt: at,
  ...fields,
});

const sourceOf = (turns: ReadonlyArray<MendTurn>): ThreadSource => ({
  threadId: ThreadId.make("session"),
  project: {
    id: "project",
    name: "Mend",
    storePath: "/store/project/repo.git",
    defaultBranch: "main",
    createdAt: at,
    updatedAt: at,
  },
  session: {
    id: "session",
    projectId: "project",
    worktreeId: "worktree",
    harness: "claude",
    model: "test-model",
    label: "Test",
    worktree: "worktree",
    branch: "test",
    baseSha: "a".repeat(40),
    baseRef: "main",
    status: "running",
    ownerUserId: "alice",
    createdAt: at,
    updatedAt: at,
  },
  agent: {
    id: "process",
    kind: "agent-protocol",
    harness: "claude",
    status: "running",
    providerSessionId: "native-session",
    protocolOptions: { model: "test-model", effort: null, permissionMode: "bypass" },
    createdAt: at,
    exitedAt: null,
  },
  changeId: null,
  turns: [...turns],
  requests: [],
  runIds: new Map(),
  messageIds: new Map(),
  pending: [],
  steers: [],
  turnCheckpoints: new Map(),
  sharedWorktree: false,
  nextMode: null,
  archivedAt: null,
  lifecycle: NO_LIFECYCLE,
  lastVisitedAt: null,
  nextModel: null,
  nextEffort: null,
  imagesOf: () => [],
  queueHeld: false,
  notices: { sharedWorkspace: null, waiting: null, retirement: null },
});

describe("harness turn notifications", () => {
  it("never shows Mend's fallback words", () => {
    for (const input of [CLAUDE_HARNESS_TURN_REASON, CODEX_HARNESS_TURN_REASON, "  "]) {
      assert.deepStrictEqual(harnessTurnNotification(input), {
        source: { kind: "background_task" },
        outcome: "updated",
        summary: "Background activity updated",
      });
    }
  });

  it("shows a task notification's summary, with how it ended", () => {
    const outcomes = [
      ['Agent "Explore auth" completed', "completed"],
      ['Dynamic workflow "two tiny agents" completed', "completed"],
      ['Background command "pnpm test" failed (exit code 1)', "failed"],
      ['Agent "Explore auth" was stopped', "cancelled"],
      // A label's own words never decide it.
      ['Agent "fix the failed build" completed', "completed"],
      ['Monitor "deploy" reported new output', "updated"],
    ] as const;
    for (const [summary, outcome] of outcomes) {
      assert.deepStrictEqual(harnessTurnNotification(summary), {
        source: { kind: "background_task" },
        outcome,
        summary,
      });
    }
  });
});

describe("a harness turn in the thread projection", () => {
  const asked = turnOf({ id: "asked", ordinal: 0, origin: "request" });
  const woke = turnOf({
    id: "woke",
    ordinal: 1,
    origin: "harness",
    author: null,
    steerSender: null,
    input: 'Agent "Explore auth" completed',
    createdAt: later,
    startedAt: later,
    endedAt: later,
  });
  const unexplained = turnOf({
    id: "unexplained",
    ordinal: 2,
    origin: "harness",
    author: null,
    steerSender: null,
    input: CLAUDE_HARNESS_TURN_REASON,
    createdAt: later,
    startedAt: later,
    endedAt: later,
  });
  const projection = threadProjectionOf(sourceOf([asked, woke, unexplained]), []);
  const inputOf = (turnId: string) =>
    projection.turnItems.find((item) => item.id === `input:${turnId}`);

  it("is a notification row, not a user message", () => {
    assert.strictEqual(inputOf("asked")?.type, "user_message");
    const woken = inputOf("woke");
    const bare = inputOf("unexplained");
    assert.deepInclude(woken, {
      type: "notification",
      runId: RunId.make("woke"),
      summary: 'Agent "Explore auth" completed',
      outcome: "completed",
    });
    assert.deepInclude(bare, {
      type: "notification",
      runId: RunId.make("unexplained"),
      summary: "Background activity updated",
      outcome: "updated",
    });
    assert.deepStrictEqual(
      projection.turnItems.filter((item) => item.type === "user_message").map((item) => item.runId),
      [RunId.make("asked")],
    );
  });

  it("never says the harness started a turn on its own", () => {
    const shown = [
      ...projection.turnItems.flatMap((item) =>
        item.type === "user_message" || item.type === "notification"
          ? [item.type === "user_message" ? item.text : item.summary]
          : [],
      ),
    ];
    assert.isFalse(shown.some((text) => text.includes("on its own")));
    // The message keeps the turn's record, marked as a notification as native T3 marks a wake.
    const marked = projection.messages.filter((message) => message.notification !== undefined);
    assert.deepStrictEqual(
      marked.map((message) => [message.createdBy, message.notification?.summary]),
      [
        ["agent", 'Agent "Explore auth" completed'],
        ["agent", "Background activity updated"],
      ],
    );
  });

  it("encodes as t3code's projection", () => {
    Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadProjection))(projection);
  });
});
