import type { MendEvent } from "@mend/api-contracts/events";
import { describe, expect, it } from "vitest";

import { eventFamilies } from "./workbench-events.ts";

const at = { sessionId: "s1", projectId: "p1" } as const;

describe("what an event stales", () => {
  it("routes pointer events to their families", () => {
    expect(eventFamilies({ type: "project", projectId: "p1" })).toEqual(["workbench"]);
    expect(eventFamilies({ type: "session-process", ...at })).toEqual(["workbench"]);
    // A session's status and its turns also move the detail pane's read-only
    // output preview, which reads the same conversation record.
    expect(eventFamilies({ type: "session", ...at })).toEqual([
      "workbench",
      "review",
      "transcript",
    ]);
    expect(eventFamilies({ type: "agent-conversation", ...at })).toEqual(["workbench", "review"]);
    expect(
      eventFamilies({ type: "session-change", changeId: "c1", worktreeId: "w1", ...at }),
    ).toEqual(["workbench", "review"]);
    expect(eventFamilies({ type: "worktree", worktreeId: "w1", projectId: "p1" })).toEqual([
      "workbench",
    ]);
    expect(
      eventFamilies({
        type: "review-comment",
        commentId: "m1",
        changeId: "c1",
        worktreeId: "w1",
        projectId: "p1",
      }),
    ).toEqual(["workbench", "review"]);
  });

  it("re-reads everything after a resync: the stream came back and may have missed pointers", () => {
    for (const reason of ["subscribed", "listen-resumed", "lagged"] as const)
      expect(eventFamilies({ type: "resync", reason })).toEqual([
        "workbench",
        "review",
        "transcript",
      ]);
  });

  it("ignores per-record-line progress and queue-era types", () => {
    const progress: MendEvent = { type: "session-progress", ...at, sequence: "1", line: "…" };
    // Per-line progress would otherwise refetch the preview on a 250ms loop.
    expect(eventFamilies(progress)).toEqual([]);
    expect(eventFamilies({ type: "brief", changeId: "c1", issueId: "i1" })).toEqual([]);
  });
});
