import { emptyFeatureMap, FeatureMap, type MapBug, type MapChange } from "@mend/domain/workbench";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import type { ProjectSessionRow } from "#/lib/project-sessions";

import {
  assignment,
  bugState,
  createsCycle,
  reconcile,
  suggestedLinks,
  makeFeature,
  progress,
  slotsFor,
  workflowFor,
  stepsFor,
  suggestions,
  uid,
} from "./model.ts";

const fix: MapChange = {
  id: uid(),
  title: "Reconnect",
  goal: "Reconnect after sleep",
  features: [],
  updatedAt: 10,
  worktree: "sync",
  steps: stepsFor("Build"),
  attempts: [{ step: 0, slot: 0, session: "first", key: uid() }],
};
const event = { state: "Reported", at: 12, by: "Ada", note: "", duplicate: null } as const;
const report: MapBug = {
  id: uid(),
  title: "Blank page",
  description: "Blank after sleep",
  severity: "Normal",
  features: [],
  cause: null,
  fixes: [fix.id],
  reproduction: "",
  target: "",
  history: [event],
};
function row(id: string, lump: ProjectSessionRow["status"]["lump"]): ProjectSessionRow {
  return {
    id,
    status: { lump, pr: "none", tone: "idle", word: "" },
    title: "Reconnect",
    open: true,
    worktreeId: "sync",
    worktree: "sync",
    branch: "main",
    agent: "codex",
    model: null,
    ownerUserId: null,
    updatedAt: new Date(100),
    changeId: null,
    fileCount: null,
    handedOffFrom: null,
  };
}
describe("feature map", () => {
  it("a rescan preserves renamed and dismissed features and ignores headings inside code", () => {
    const markdown = [
      "# Project",
      "## Workbench",
      "### Reconnect",
      "One",
      "### Sync",
      "Two",
      "### Old",
      "~~~",
      "## Ignore me",
      "~~~",
      "## Accounts",
      "Landing",
    ].join("\n");
    const map = {
      ...emptyFeatureMap,
      features: [{ ...makeFeature("Recover", null), source: "Reconnect" }],
      dismissed: ["Old"],
    };
    expect(suggestions(markdown, map)).toEqual([
      { name: "Sync", description: "Two", area: "Workbench" },
      { name: "Accounts", description: "Landing", area: null },
    ]);
  });
  it("keeps reports open after a fix completes and never counts a suspected cause as a fix", () => {
    const active = progress(fix, [row("first", "run")]);
    const completed = progress({ ...fix, steps: stepsFor("Single session") }, [
      row("first", "done"),
    ]);
    expect(bugState(report, [active])).toBe("In progress");
    expect(bugState({ ...report, cause: fix.id, fixes: [] }, [active])).toBe("Reported");
    expect(completed.state).toBe("Completed");
    expect(bugState(report, [completed])).toBe("Reported");
    const closed = {
      ...report,
      history: [event, { ...event, state: "Fixed", note: "Verified in Safari" } as const],
    };
    expect(bugState(closed, [active])).toBe("Fixed");
    expect(
      bugState({ ...closed, history: [...closed.history, { ...event, state: "Reopened" }] }, [
        completed,
      ]),
    ).toBe("Reopened");
  });
  it("uses the workflow verdict when the conversation remains open between turns", () => {
    const attempts = fix.attempts.map((a) => ({ ...a, accepted: true }));
    expect(progress({ ...fix, attempts }, [row("first", "run")])).toMatchObject({
      state: "Ready to continue",
      index: 1,
    });
    const failed = fix.attempts.map((a) => ({ ...a, failed: true }));
    expect(progress({ ...fix, attempts: failed }, [row("first", "idle")]).state).toBe("Failed");
  });
  it("waits for supporting sessions and advances on a successful retry without losing the failed attempt", () => {
    const steps = [
      { id: uid(), name: "Check", sessions: [assignment("Coordinator"), assignment("Reviewer")] },
      ...fix.steps,
    ];
    const c = {
      ...fix,
      steps,
      attempts: [...fix.attempts, { step: 0, slot: 1, key: uid(), session: "review" }],
    };
    expect(slotsFor({ ...c, attempts: [] }, 0, 0).map((v) => v.slot)).toEqual([0, 1]);
    expect(slotsFor(c, 0, 1).map((v) => v.slot)).toEqual([1]);
    const rows = [row("review", "fail"), row("first", "done")];
    expect(progress(c, rows)).toMatchObject({ state: "Failed", index: 0, slot: 1 });
    expect(
      progress(
        { ...c, attempts: [...c.attempts, { step: 0, slot: 1, key: uid(), session: "retry" }] },
        [...rows, row("retry", "done")],
      ),
    ).toMatchObject({
      state: "Ready to continue",
      index: 1,
      slot: 0,
      linked: [...rows, row("retry", "done")],
    });
  });
  it("running a separate live check never reactivates a completed imported change", () => {
    const imported = {
      ...fix,
      steps: [],
      attempts: [],
      checks: [{ key: uid(), session: "check", at: 23 }],
    };
    const result = progress(imported, [row("check", "run"), row("first", "done")]);
    expect(result.state).toBe("Completed");
    expect(result.active).toBe(false);
    expect(result.linked).toHaveLength(2);
  });
  it("copies a feature workflow without reusing a previous goal or agent instructions", () => {
    const agent = {
      ...assignment("Reviewer"),
      model: "review-model",
      prompt: "prior instructions",
    };
    const feature = {
      ...makeFeature("Sync", null),
      workflow: [{ id: uid(), name: "Check", sessions: [agent] }],
    };
    const fresh = workflowFor(feature);
    expect(fresh[0]?.sessions[0]).toMatchObject({
      name: "Reviewer",
      model: "review-model",
      prompt: "",
    });
    expect(fresh[0]?.id).not.toBe(feature.workflow[0]?.id);
    expect(agent.prompt).toBe("prior instructions");
  });
  it("rejects orphaned feature links, duplicated worktrees and duplicate-report loops", () => {
    const a = makeFeature("Accounts", null);
    const b = { ...makeFeature("Login", null), requires: [a.id] };
    const valid = { ...emptyFeatureMap, features: [a, b], changes: [fix], bugs: [report] };
    const accepts = Schema.is(FeatureMap);
    expect(accepts(valid)).toBe(true);
    expect(createsCycle(valid, a.id, b.id)).toBe(true);
    expect(accepts({ ...valid, features: [b] })).toBe(false);
    expect(accepts({ ...valid, changes: [fix, { ...fix, id: uid(), attempts: [] }] })).toBe(false);
    const other = uid();
    const duplicate = (id: string) => ({ ...event, state: "Duplicate", duplicate: id }) as const;
    expect(
      accepts({
        ...valid,
        bugs: [
          { ...report, history: [event, duplicate(other)] },
          { ...report, id: other, history: [event, duplicate(report.id)] },
        ],
      }),
    ).toBe(false);
  });
  it("reconciles independent edits without losing new attempts or creating duplicate reports", () => {
    const base = { ...emptyFeatureMap, bugs: [report], changes: [fix] };
    const updated = { ...fix, title: "Wake up" };
    const other = { ...report, title: "Disconnect" };
    const merged = reconcile(base, { ...base, changes: [updated] }, { ...base, bugs: [other] });
    expect(merged.conflicts).toEqual([]);
    expect(merged.map.bugs).toEqual([other]);
    expect(merged.map.changes).toEqual([updated]);
    expect(
      reconcile(
        base,
        { ...base, changes: [updated] },
        { ...base, changes: [{ ...fix, title: "Wake up again" }] },
      ).conflicts,
    ).toEqual(["Wake up"]);
  });
  it("only suggests explicit requirements and respects dismissal and existing links", () => {
    const login = makeFeature("Login", null);
    const sync = {
      ...makeFeature("Sync", null),
      description: "Requires Login. Keep sessions up to date.",
    };
    const map = { ...emptyFeatureMap, features: [login, sync] };
    const links = suggestedLinks(map);
    expect(links.map((l) => l.to)).toEqual([login]);
    expect(suggestedLinks({ ...map, dismissed: links.map((l) => l.key) })).toEqual([]);
    expect(
      suggestedLinks({ ...map, features: [login, { ...sync, requires: [login.id] }] }),
    ).toEqual([]);
  });
  it("does not count a queued start as active or skip a required check", () => {
    const run = { id: uid(), owner: "alex", step: 0, slot: 0 };
    const waiting = progress({ ...fix, attempts: [], waitFor: uid(), run }, []);
    expect(waiting.state).toBe("Queued");
    expect(waiting.active).toBe(false);
    expect(progress({ ...fix, run: { ...run, cancel: true } }, []).state).toBe("Stopping");
    const gated = { ...fix, steps: fix.steps.map((s) => ({ ...s, gate: "check" as const })) };
    expect(progress(gated, [row("first", "done")]).state).toBe("Needs check");
    expect(
      progress({ ...gated, attempts: gated.attempts.map((a) => ({ ...a, verified: true })) }, [
        row("first", "done"),
      ]).state,
    ).toBe("Ready to continue");
  });
});
