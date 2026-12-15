import { randomUUID } from "node:crypto";

import { SessionId } from "@mend/domain";
import { emptyFeatureMap, type MapChange } from "@mend/domain/workbench";
import { describe, expect, it } from "vitest";

import {
  reviewsAreCurrent,
  holdsWorktree,
  releaseQueue,
  authorizedRuns,
  nextAction,
  workflowStatus,
} from "./feature-workflows.ts";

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

describe("workflow queue and links", () => {
  it("allows association edits without handing over another owner's run or its instructions", () => {
    const map = { ...emptyFeatureMap, changes: [started] };
    const linked = { ...started, features: [id()] };
    expect(authorizedRuns(map, { ...map, changes: [linked] }, "sam")).toBe(true);
    expect(authorizedRuns(map, { ...map, changes: [{ ...linked, goal: "Other" }] }, "sam")).toBe(
      false,
    );
    expect(
      authorizedRuns({ ...map, changes: [{ ...started, run: null }] }, emptyFeatureMap, "alex"),
    ).toBe(false);
    expect(
      authorizedRuns({ ...map, changes: [{ ...change, run: null }] }, emptyFeatureMap, "alex"),
    ).toBe(true);
  });
  it("a cancelled wait preserves retry and stop history and starts no session", () => {
    const queued = {
      ...started,
      paused: true,
      launchError: "Previous failure",
      run: { ...run, cancel: true, waitForIdle: true, retry: true },
    };
    expect({ ...queued, ...releaseQueue(queued.run) }).toEqual({
      ...queued,
      run: null,
      waitFor: null,
    });
    expect(releaseQueue({ ...queued.run, cancel: false })).toMatchObject({
      paused: false,
      launchError: null,
      run: { retry: true, waitForIdle: false },
    });
  });
  it("waits for questions and active turns but releases a worktree between turns", () => {
    const entry = finished[0];
    if (!entry) throw new Error("Missing session");
    for (const status of ["starting", "running", "waiting"] as const)
      expect(holdsWorktree({ ...entry, status })).toBe(true);
    expect(holdsWorktree(entry)).toBe(false);
  });
});

it("rejects stale sign-off without discarding a historical pass after environment changes", () => {
  const context = { environment: "0/0", configuration: "original" };
  const request = { key: id(), session: "session", at: 123, context };
  const review = {
    by: "alex",
    checkpoint: "head",
    verdict: "Passed" as const,
    step: 0,
    note: "Confirmed",
    bugs: [],
    at: 128,
    session: "session",
  };
  const map = { ...emptyFeatureMap, changes: [{ ...change, checks: [request] }] };
  const signed = { ...map, changes: [{ ...change, checks: [{ ...request, review }] }] };
  const changed = { ...context, environment: "1/0" };
  expect(reviewsAreCurrent({ map, context, revision: 1 }, signed)).toBe(true);
  expect(reviewsAreCurrent({ map, context: changed, revision: 1 }, signed)).toBe(false);
  expect(reviewsAreCurrent({ map: signed, context: changed, revision: 2 }, signed)).toBe(true);
});
