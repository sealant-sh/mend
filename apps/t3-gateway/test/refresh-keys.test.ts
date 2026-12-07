import { MendEvent } from "@mend/api-contracts/events";
import { assert, describe, it } from "@mend/test-ci/effect-vitest";

import { refreshKeyOf } from "../src/hub/refresh-keys.ts";

/**
 * Every pointer Mend's `/api/events` carries, and what it moves in the gateway. A type added to
 * the contract fails here until the gateway decides what it reads, or names it as moving nothing
 * a t3code client shows.
 */
const MOVES_NOTHING_SHOWN = new Set([
  "session-progress",
  "review-comment",
  "issue",
  "run",
  "run-progress",
  "brief",
  "brief-comment",
  "sign-in-organization",
  "screen",
  "executor-call",
  "hot-workspaces",
  "adoption",
  "queued-session",
  "boat-key",
  "worktree-capture",
  // The stream's own frame, which `onPointer` handles before any refresh key.
  "opened",
]);

describe("what each of Mend's pointers reads in the gateway", () => {
  it("decides every type the contract carries", () => {
    for (const type of Object.keys(MendEvent.cases)) {
      const key = refreshKeyOf({ type, projectId: "p1", sessionId: "s1", facet: "access" });
      if (MOVES_NOTHING_SHOWN.has(type)) assert.isNull(key, `${type} reads nothing`);
      else assert.isNotNull(key, `${type} must read something, or be named as reading nothing`);
    }
  });

  it("reads the conversation, with its waiting line, when what holds the next turn moved", () => {
    assert.strictEqual(
      refreshKeyOf({ type: "conversation-wait", projectId: "p1", sessionId: "s1" }),
      "conversation:s1",
    );
  });
});
