import { randomUUID } from "node:crypto";

import { SessionId } from "@mend/domain";
import { emptyFeatureMap, type MapChange } from "@mend/domain/workbench";
import { describe, expect, it } from "vitest";

import { authorizedRuns, nextAction, workflowStatus } from "./feature-workflows.ts";

const id = randomUUID;
const run = { id: id(), owner: "alex", step: 0, slot: 0 };
const stage = {
  id: id(),
  name: "Plan",
  gate: "automatic" as const,
  sessions: ["Coordinator", "Check UI"].map((name) => ({
    id: id(),
    name,
    harness: "codex" as const,
    model: "",
    prompt: "",
  })),
};
const change: MapChange = {
  id: id(),
  features: [],
  title: "Sync",
  goal: "Support offline use",
  steps: [stage],
  run,
  worktree: null,
  attempts: [],
  updatedAt: 10,
};
const started = {
  ...change,
  attempts: stage.sessions.map((_, slot) => ({
    slot,
    key: id(),
    session: SessionId.make(id()),
    step: 0,
  })),
};
const finished = started.attempts.map((a) => ({
  id: a.session,
  status: "idle" as const,
  ownerUserId: "alex",
}));
describe("feature workflows", () => {
  it("binds the plan and all its prompts to the person who requested the run", () => {
    const saved = { ...emptyFeatureMap, changes: [change] };
    expect(authorizedRuns(emptyFeatureMap, saved, "alex")).toBe(true);
    expect(authorizedRuns(emptyFeatureMap, saved, "sam")).toBe(false);
    expect(
      authorizedRuns(
        saved,
        { ...saved, changes: [{ ...change, goal: "Do something else" }] },
        "sam",
      ),
    ).toBe(false);
    expect(
      authorizedRuns(
        saved,
        { ...saved, changes: [{ ...change, run: { ...run, cancel: true } }] },
        "alex",
      ),
    ).toBe(true);
    expect(authorizedRuns(saved, emptyFeatureMap, "sam")).toBe(false);
  });
  it("reserves each assignment once and replays its start key after interruption", () => {
    expect(nextAction(change, run, [])).toEqual({ kind: "reserve", slot: 0 });
    const pending = { slot: 0, step: 0, session: null, key: id() };
    expect(nextAction({ ...change, attempts: [pending] }, run, [])).toEqual({
      kind: "launch",
      attempt: pending,
    });
    expect(
      nextAction({ ...started, attempts: started.attempts.slice(0, 1) }, run, finished),
    ).toEqual({ kind: "reserve", slot: 1 });
  });
  it("advances once all live turns finish even when their conversations stay running", () => {
    const reply = { status: "completed", imported: false, withdrawnHistoryRevision: null } as const;
    const replies = finished.map((row) => ({ ...row, status: workflowStatus("running", [reply]) }));
    expect(nextAction(started, run, replies).kind).toBe("advance");
    expect(workflowStatus("running", [])).toBe("running");
    expect(workflowStatus("waiting", [reply])).toBe("waiting");
    expect(workflowStatus("running", [{ ...reply, imported: true }])).toBe("running");
    expect(workflowStatus("running", [{ ...reply, withdrawnHistoryRevision: 1 }])).toBe("running");
    for (const status of ["queued", "running", "failed", "cancelled", "interrupted"] as const) {
      const current = workflowStatus("running", [reply, { ...reply, status }]);
      const rows = replies.map((row, i) => (i ? { ...row, status: current } : row));
      expect(nextAction(started, run, rows).kind).toBe(
        status === "queued" || status === "running" ? "wait" : "finish",
      );
    }
  });
  it("holds the next step until every required session is done and the gate allows it", () => {
    expect(nextAction(started, run, finished).kind).toBe("advance");
    for (const status of ["running", "waiting", "starting"] as const)
      expect(
        nextAction(
          started,
          run,
          finished.map((row) => ({ ...row, status })),
        ).kind,
      ).toBe("wait");
    for (const gate of ["manual", "check"] as const)
      expect(nextAction({ ...started, steps: [{ ...stage, gate }] }, run, finished).kind).toBe(
        "finish",
      );
    expect(nextAction(started, { ...run, cancel: true }, finished).kind).toBe("cancel");
    expect(
      nextAction(
        started,
        run,
        finished.map((row) => ({ ...row, status: "failed" })),
      ).kind,
    ).toBe("finish");
    expect(nextAction(started, { ...run, retry: true, slot: 1 }, finished)).toEqual({
      kind: "reserve",
      slot: 1,
    });
  });
});
