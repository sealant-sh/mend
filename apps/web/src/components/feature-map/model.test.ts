import {
  applyArchitecture,
  architecturePrompt,
  checkContextIssue,
  emptyFeatureMap,
  FeatureMap,
  overlayActiveWorkOnArchitecture,
  proofKindOf,
  proofLabel,
  reviewArchitecture,
  transitionOverlayKey,
  type MapBug,
  type MapChange,
} from "@mend/domain/workbench";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import type { ProjectSessionRow } from "#/lib/project-sessions";

import {
  pullRequestName,
  pullRequestsOf,
  assignment,
  attachLinearIssueToFeature,
  checkRevisionIssue,
  checkTargetChanged,
  closingCheckRange,
  deriveChangeVerification,
  enrichExternalIssues,
  groupStateTransitions,
  linearChangeGoal,
  partitionFeatureIssues,
  selectPrimaryCheckArtifact,
  shortId,
  summarizeAgentCheckedItems,
  deletePlan,
  changeLinks,
  busyTarget,
  discover,
  bugState,
  createsCycle,
  contextualFeaturePrompts,
  extractExternalIssues,
  featureRuntimeLabel,
  featureSpecs,
  featureSummary,
  featureWorkContext,
  mergeExternalIssues,
  reconcile,
  resolveArchitectureCommit,
  suggestedLinks,
  touchedFeatureFiles,
  makeFeature,
  progress,
  slotsFor,
  workflowFor,
  stepsFor,
  suggestions,
  uid,
} from "./model.ts";
import { featureRecords, recordText, latestCheckSubject, lastReply } from "./update-records.ts";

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
  it("limits the update to this feature and keeps execution instructions and attachment data out", () => {
    const feature = makeFeature("Sync", null);
    const change = {
      ...fix,
      features: [feature.id],
      steps: [
        {
          ...stepsFor("Build")[0],
          id: uid(),
          name: "Align",
          sessions: [{ ...assignment("Lead"), prompt: "private instructions" }],
        },
      ],
    };
    const relevant = {
      ...report,
      features: [feature.id],
      files: [{ id: uid(), name: "private", type: "image/png" as const, data: "private file" }],
    };
    const map = {
      ...emptyFeatureMap,
      features: [feature],
      changes: [change],
      bugs: [relevant, { ...report, title: "unrelated" }],
    };
    const session = row("first", "run");
    const facts = featureRecords(
      map,
      feature,
      [progress(change, [session])],
      [session],
      [],
      undefined,
    );
    expect(facts.map((f) => f.target.kind)).toEqual(["feature", "change", "session", "bug"]);
    expect(facts.map(recordText).join(" ")).not.toMatch(/unrelated|private/);
    const later = { ...session, status: { ...session.status, word: "Done" } };
    expect(
      featureRecords(map, feature, [progress(change, [later])], [later], [], undefined),
    ).not.toEqual(facts);
  });
  it("uses the latest check across the feature and changes, even when it has no review yet", () => {
    const check = { key: uid(), at: 12, session: "test" };
    const feature = { ...makeFeature("Sync", null), checks: [check] };
    const newer = { ...fix, checks: [{ ...check, at: 13 }] };
    expect(latestCheckSubject(feature, [progress(newer, [])])).toBe(newer);
    expect(
      latestCheckSubject({ ...feature, checks: [{ ...check, at: 15 }] }, [progress(newer, [])])?.id,
    ).toBe(feature.id);
  });
  it("only quotes the most recent completed assistant message", () => {
    const item = {
      kind: "assistant-message",
      status: "completed",
      createdAt: new Date(4),
      text: "the update",
    };
    expect(
      lastReply([
        { ...item, createdAt: new Date(2), text: "older" },
        item,
        { ...item, createdAt: new Date(6), status: "in-progress", text: "unfinished" },
        { ...item, createdAt: new Date(7), kind: "reasoning", text: "private" },
        { ...item, createdAt: new Date(8), kind: "user-message", text: "question" },
      ]),
    ).toBe("the update");
  });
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

describe("feature map follow-up", () => {
  const plan = { ...fix, id: uid(), worktree: null, attempts: [] };
  const held = {
    ...emptyFeatureMap,
    changes: [plan, fix],
    bugs: [{ ...report, cause: plan.id, fixes: [plan.id, fix.id] }],
  };
  it("deletes only an unstarted plan and never reuses or shifts the remaining numbers", () => {
    const removed = deletePlan(held, plan.id);
    expect(removed.bugs[0]).toEqual(report);
    expect(shortId(removed, fix)).toBe("C2");
    const another = { ...plan, id: uid() };
    expect(shortId({ ...removed, changes: [...removed.changes, another] }, another)).toBe("C3");
    expect(() => deletePlan(removed, fix.id)).toThrow();
    expect(() =>
      reconcile(held, { ...held, changes: [{ ...plan, title: "Edited" }, fix] }, removed),
    ).toThrow();
    expect(Schema.is(FeatureMap)(removed)).toBe(true);
  });
  it("shows a bug in progress until its last active fix is unlinked", () => {
    const other = {
      ...fix,
      id: uid(),
      worktree: "other",
      attempts: [{ step: 0, slot: 0, key: uid(), session: "second" }],
    };
    const map = {
      ...emptyFeatureMap,
      changes: [fix, other],
      bugs: [{ ...report, fixes: [fix.id, other.id] }],
    };
    const rows = [row("first", "run"), { ...row("second", "run"), worktreeId: "other" }];
    const all = map.changes.map((c) => progress(c, rows));
    const one = changeLinks(map, fix.id, [], []);
    const none = changeLinks(one, other.id, [], []);
    expect(one.bugs.map((b) => bugState(b, all))).toEqual(["In progress"]);
    expect(none.bugs.map((b) => bugState(b, all))).toEqual(["Reported"]);
    expect(none.bugs[0]?.history).toEqual(report.history);
    const closed = {
      ...report,
      fixes: [],
      history: [event, { ...event, state: "Fixed" as const }],
    };
    expect(() => changeLinks({ ...map, bugs: [closed] }, fix.id, [], [closed.id])).toThrow(
      "Reopen",
    );
  });
  it("merges shared headings across readable sources and keeps every project", () => {
    const sources = ["client", "server"].map((project) => ({
      name: project,
      project,
      contents: "## Area\n### Sync\n### Retired",
    }));
    expect(discover({ ...emptyFeatureMap, dismissed: ["Retired"] }, sources)).toEqual([
      {
        name: "Sync",
        area: "Area",
        description: "",
        relatedProjects: ["client", "server"],
        sources: ["client", "server"],
      },
    ]);
  });
  it("names every repository's pull request, and the one of a worktree of one by its number", () => {
    const one = { number: 7, url: "https://github.com/acme/web/pull/7", state: "open" as const };
    const second = { number: 9, url: "https://github.com/acme/api/pull/9", state: "open" as const };
    const pullRequest = { ...one, title: "Refunds", adopted: false, observedAt: new Date(0) };
    const several = [
      { ...one, repository: "web" },
      { ...second, repository: "api" },
    ];
    expect(pullRequestsOf({ pullRequest, pullRequests: several }).map(pullRequestName)).toEqual([
      "web #7",
      "api #9",
    ]);
    expect(pullRequestsOf({ pullRequest, pullRequests: [] }).map(pullRequestName)).toEqual(["#7"]);
    expect(pullRequestsOf(undefined)).toEqual([]);
  });
  it("offers a queue only for the affected worktree or overlapping active feature", () => {
    const rows = [row("first", "run")];
    const active = progress({ ...fix, features: ["one"] }, rows);
    expect(busyTarget({ ...plan, features: ["other"] }, [active], rows)).toBeUndefined();
    expect(busyTarget({ ...plan, features: ["one"] }, [active], rows)?.after).toBe(fix.id);
    expect(busyTarget(fix, [], rows)?.after).toBeNull();
    expect(busyTarget(fix, [], [row("first", "idle")])).toBeUndefined();
  });
  it("distinguishes an active queue from work and restores earlier attempts without duplicating them", () => {
    const run = { id: uid(), owner: "alex", step: 0, slot: 0, waitForIdle: true, retry: true };
    for (const paused of [true, false]) {
      const rows = [row("first", "fail")];
      const queued = progress({ ...fix, paused, run }, rows);
      expect(queued.state).toBe("Queued");
      expect(queued.active).toBe(false);
      expect(progress({ ...queued.change, run: null }, rows).state).toBe(
        paused ? "Stopped" : "Failed",
      );
    }
  });
  it("keeps a check on the same worktree when the check session changes its title", () => {
    const checks = [{ key: uid(), session: "check", at: 12, target: "Implementation" }];
    const session = { ...row("check", "idle"), worktree: "Wake verification" };
    const change = { ...fix, checks };
    expect(checkTargetChanged(change, session.worktree, session)).toBe(false);
    expect(checkTargetChanged({ ...change, worktree: "other" }, session.worktree, session)).toBe(
      true,
    );
    expect(checkTargetChanged(change, session.worktree, undefined)).toBe(true);
    expect(checkTargetChanged({ ...makeFeature("Sync", null), checks }, "other", session)).toBe(
      true,
    );
  });
  it("requires a complete empty diff to keep proof current across the closing checkpoint", () => {
    expect(checkRevisionIssue(true, undefined)).toBeNull();
    expect(checkRevisionIssue(false, { count: 0, more: false })).toBeNull();
    expect(checkRevisionIssue(false, { count: 1, more: false })).toMatch(/changed/);
    expect(checkRevisionIssue(false, { count: 0, more: true })).toMatch(/confirmed/);
    expect(checkRevisionIssue(false, undefined)).toMatch(/confirmed/);
  });
  it("fails closed for missing evidence of matching environment, configuration and reproduction", () => {
    const context = { environment: "2/1", configuration: "build" };
    const request = { key: uid(), session: "s", at: 12, reports: [report.id], context };
    expect(checkContextIssue(request, context, [report])).toBeNull();
    expect(checkContextIssue(request, undefined, [])).toMatch(/confirmed/);
    expect(checkContextIssue(request, { ...context, environment: "2/2" }, [])).toMatch(
      /environment/,
    );
    expect(checkContextIssue(request, { ...context, configuration: "changed" }, [])).toMatch(
      /configuration/,
    );
    expect(checkContextIssue(request, context, [{ ...report, editedAt: 13 }])).toMatch(
      /reproduction/,
    );
  });
  it("derives upstream active work, downstream waiting features, and queued blockers", () => {
    const auth = makeFeature("Sign in", null);
    const worker = makeFeature("Collect metrics", null);
    const campaigns = { ...makeFeature("Campaigns", null), requires: [auth.id, worker.id] };
    const pdf = { ...makeFeature("PDF reports", null), requires: [campaigns.id] };
    const workerChange: MapChange = {
      ...fix,
      id: uid(),
      title: "Retry quota errors",
      features: [worker.id],
    };
    const campaignChange: MapChange = {
      ...fix,
      id: uid(),
      title: "Fix date filter",
      features: [campaigns.id],
      waitFor: workerChange.id,
      attempts: [{ step: 0, slot: 0, session: "second", key: uid() }],
    };
    const map = {
      ...emptyFeatureMap,
      features: [auth, worker, campaigns, pdf],
      changes: [workerChange, campaignChange],
    };
    const all = [
      progress(workerChange, [row("first", "run")]),
      progress(campaignChange, [row("second", "run")]),
    ];
    const campaignWork = featureWorkContext(map, campaigns.id, all);
    expect(campaignWork.upstreamActive.map((u) => u.feature.id)).toEqual([worker.id]);
    expect(campaignWork.waitingDownstream.map((f) => f.id)).toEqual([pdf.id]);
    expect(campaignWork.blockedBy.map((b) => b.change.id)).toEqual([workerChange.id]);
    const workerWork = featureWorkContext(map, worker.id, all);
    expect(workerWork.waitingDownstream.map((f) => f.id)).toEqual([campaigns.id]);
    expect(workerWork.blocking.map((b) => b.change.id)).toEqual([campaignChange.id]);
  });
  it("extracts a plain summary from Markdown descriptions and generates contextual prompts", () => {
    const md =
      "Review [campaigns](/campaigns) and export **CSV** rows.\n\n- **Routes** `/campaigns`\n- **Services** `web`";
    expect(featureSummary(md)).toBe("Review campaigns and export CSV rows.");
    const feature = makeFeature("Campaigns", null);
    const map = { ...emptyFeatureMap, features: [feature], changes: [fix], bugs: [report] };
    const prompts = contextualFeaturePrompts(
      map,
      feature,
      [progress(fix, [row("first", "run")])],
      [report],
      true,
    );
    expect(prompts).toHaveLength(3);
    expect(prompts[0]).toMatch(/live check/i);
    expect(prompts[1]).toMatch(/B1/);
  });
  it("extracts and merges Linear/GitHub issues while skipping technical prefixes and linked PR numbers", () => {
    const extracted = extractExternalIssues(
      [
        "Align end dates with client timezone (SLNT-412, fixes #88, see #1492, UTF-8 SHA-256)",
        "https://linear.app/sealant/issue/SLNT-412/align-dates",
        "https://github.com/sealant-sh/mend/issues/91",
      ],
      {
        originUrl: "git@github.com:sealant-sh/mend.git",
        excludeGithubNumbers: new Set([1492]),
      },
    );
    expect(extracted).toEqual([
      {
        source: "linear",
        key: "SLNT-412",
        url: "https://linear.app/sealant/issue/SLNT-412/align-dates",
      },
      {
        source: "github",
        key: "#88",
        url: "https://github.com/sealant-sh/mend/issues/88",
      },
      {
        source: "github",
        key: "#91",
        url: "https://github.com/sealant-sh/mend/issues/91",
      },
    ]);
    const merged = mergeExternalIssues(
      [{ source: "linear", key: "SLNT-412", title: "Align campaign dates", state: "In Review" }],
      extracted,
    );
    expect(merged[0]).toEqual({
      source: "linear",
      key: "SLNT-412",
      title: "Align campaign dates",
      url: "https://linear.app/sealant/issue/SLNT-412/align-dates",
      state: "In Review",
    });
  });
  it("merges specs, resolves runtime labels, and computes touched-file scope", () => {
    const feat = {
      ...makeFeature("Collect Google Ads metrics", null),
      specs: [{ title: "Manual spec", path: "docs/specs/ads.md" }],
      evidence: {
        files: ["services/ads-metrics/worker.ts", "services/ads-metrics/client/"],
        routes: [],
        services: ["ads-metrics"],
        verify: "Run fixture replay.",
        specs: [
          { title: "Duplicate spec", path: "docs/specs/ads.md" },
          { title: "Quota ADR", path: "docs/adr/0012-quota.md" },
        ],
        kind: "worker" as const,
        runtimeNote: "Hourly worker",
        commit: "a".repeat(40),
        session: uid(),
      },
    };
    expect(featureSpecs(feat)).toEqual([
      { title: "Manual spec", path: "docs/specs/ads.md" },
      { title: "Quota ADR", path: "docs/adr/0012-quota.md" },
    ]);
    expect(featureRuntimeLabel(feat)).toBe("Hourly worker");
    expect(featureRuntimeLabel({ ...makeFeature("CLI", null), kind: "cli" })).toBe("CLI");
    expect(featureRuntimeLabel({ ...makeFeature("Web", null), kind: "ui" })).toBeNull();
    const scope = touchedFeatureFiles(
      [
        "services/ads-metrics/worker.ts",
        "services/ads-metrics/client/retry.ts",
        "packages/shared/util.ts",
      ],
      feat.evidence.files,
    );
    expect(scope).toEqual({
      matched: ["services/ads-metrics/worker.ts", "services/ads-metrics/client/retry.ts"],
      others: ["packages/shared/util.ts"],
      summary: "Touching worker.ts, retry.ts (+1 other file)",
    });
  });
  it("validates, applies and overlays active work onto code-derived architecture", () => {
    const scanSession = uid();
    const feat = {
      ...makeFeature("Browse and export campaigns", null),
      architectureScan: {
        key: uid(),
        owner: "u1",
        branch: "main",
        harness: "codex" as const,
        session: scanSession,
      },
    };
    const reply = JSON.stringify({
      flows: [
        {
          id: "main",
          title: "Filter and export campaigns",
          entry: "/campaigns",
          steps: [
            {
              id: "filter",
              order: 1,
              title: "Filter status and dates",
              file: "apps/web/src/routes/campaigns.tsx",
              line: 42,
              symbol: "filterCampaigns",
              walkthroughAtMs: 9000,
            },
          ],
          branches: [
            { fromStepId: "filter", condition: "No matches", title: "Empty state with Clear" },
          ],
        },
      ],
      stateMachines: [
        {
          id: "lifecycle",
          title: "Campaign lifecycle",
          resourceField: "campaigns.status",
          sourceFile: "apps/api/src/campaigns/status.ts",
          states: [
            { id: "active", label: "Active" },
            { id: "completed", label: "Completed", terminal: true },
          ],
          transitions: [
            {
              from: "active",
              to: "completed",
              trigger: "End date passes",
              file: "apps/api/src/campaigns/status.ts",
              line: 28,
            },
          ],
        },
      ],
      schema: {
        engine: "Postgres",
        schemaFile: "prisma/schema.prisma",
        tables: [
          {
            name: "campaigns",
            columns: [
              { name: "id", type: "uuid", pk: true },
              { name: "status", type: "text" },
            ],
            indexes: ["idx_campaigns_status"],
          },
        ],
        queries: [
          {
            name: "getAllOpps",
            file: "apps/api/src/campaigns/queries.ts",
            line: 14,
            tables: ["campaigns"],
            access: "Reads",
            indexUsed: "idx_campaigns_status",
          },
        ],
      },
    });
    const reviewed = reviewArchitecture(reply);
    expect(reviewed.report?.flows).toHaveLength(1);
    const commit = "b".repeat(40);
    const updated = applyArchitecture({ ...emptyFeatureMap, features: [feat] }, feat.id, reply, {
      commit,
    });
    const arch = updated.features[0]?.architecture;
    expect(arch?.commit).toBe(commit);
    expect(updated.features[0]?.architectureScan).toBeNull();
    const overlay = overlayActiveWorkOnArchitecture(arch, [
      {
        changeId: fix.id,
        shortId: "C15",
        title: "Fix date filter",
        paths: [
          "apps/web/src/routes/campaigns.tsx",
          "apps/api/src/campaigns/status.ts",
          "apps/api/src/campaigns/queries.ts",
        ],
        editingNow: true,
      },
    ]);
    expect(overlay.stepBadges.get("main:filter")?.[0]?.shortId).toBe("C15");
    expect(
      overlay.transitionBadges.get(
        transitionOverlayKey("lifecycle", "active", "completed", "End date passes"),
      )?.[0]?.editingNow,
    ).toBe(true);
    expect(overlay.tableBadges.get("campaigns")?.[0]?.shortId).toBe("C15");
    expect(overlay.touchedParts.map((p) => p.tab)).toEqual(["flows", "state", "schema"]);
    // Refresh prompt includes the previously mapped commit and reviewArchitecture strips null keys.
    const refreshPrompt = architecturePrompt(updated, updated.features[0]!);
    expect(refreshPrompt).toContain(commit);
    const nullableReply = JSON.stringify({
      flows: [
        {
          id: "main",
          title: "Flow",
          entry: null,
          steps: [{ id: "s1", order: 1, title: "Open", line: null, symbol: null }],
        },
      ],
      stateMachines: null,
      schema: null,
    });
    expect(reviewArchitecture(nullableReply).report?.flows).toHaveLength(1);
    expect(reviewArchitecture(nullableReply).report?.schema).toBeUndefined();
  });
  it("supports RunLog and chaptered Video proof captures in domain labels and FeatureMap checks", () => {
    const runLog = {
      command: "pnpm --filter ads-metrics verify --fixture quota-429",
      environment: "dev",
      exitCode: 0,
      durationMs: 4200,
      steps: [
        { label: "Seed 12 fixture campaigns", status: "ok" as const, durationMs: 420 },
        {
          label: "Handle 429 quota with backoff",
          status: "ok" as const,
          durationMs: 2100,
          output: "Retry succeeded on attempt 2",
        },
        { label: "Verify spend totals match", status: "ok" as const, durationMs: 1680 },
      ],
    };
    const capture = { _tag: "RunLog" as const, ...runLog };
    expect(proofKindOf(capture)).toBe("run-log");
    expect(
      proofLabel(
        {
          title: "Quota backoff replay",
          source: { _tag: "Unknown", reason: "local" },
          capture,
          observedFrom: new Date("2026-12-16T14:02:00Z"),
        },
        () => "14:02 UTC",
      ),
    ).toBe("Quota backoff replay · source unknown · 3/3 passed · observed 14:02 UTC");

    const feat = {
      ...makeFeature("Collect Google Ads metrics", null),
      checks: [
        {
          key: uid(),
          session: null,
          at: Date.now(),
          runLog,
          chapters: [{ atMs: 1000, label: "Filter Active", stepId: "filter" }],
        },
      ],
    };
    expect(Schema.is(FeatureMap)({ ...emptyFeatureMap, features: [feat] })).toBe(true);
  });

  it("resolves architecture file-link commit from the scan session's origin baseSha", () => {
    const scanSession = uid();
    const baseSha = "d0dd1f61b33d64e29d8bc1372a94ef6a2fee76a9";
    const checkpointSha = "83e2bcce7660d68a06a438e42dc5cfc9efd470da";
    const arch = {
      commit: checkpointSha,
      session: scanSession,
      updatedAt: Date.now(),
      flows: [],
    };
    expect(resolveArchitectureCommit(arch, [{ id: scanSession, baseSha }])).toBe(baseSha);
    expect(resolveArchitectureCommit(arch, [])).toBe(checkpointSha);
    expect(resolveArchitectureCommit(undefined, [{ id: scanSession, baseSha }])).toBeUndefined();
  });

  it("prefers chaptered walkthrough videos on UI features and run logs on non-UI features", () => {
    const runLog = {
      id: "runlog",
      mediaPath: null,
      artifact: { capture: { _tag: "RunLog" as const } },
    };
    const plainVideo = {
      id: "plain-video",
      mediaPath: "/media/plain.mp4",
      artifact: { capture: { _tag: "Video" as const } },
    };
    const chapteredVideo = {
      id: "chaptered-video",
      mediaPath: "/media/walkthrough.mp4",
      artifact: {
        capture: {
          _tag: "Video" as const,
          chapters: [{ atMs: 1000, label: "Filter active" }],
        },
      },
    };
    const shot = {
      id: "shot",
      mediaPath: "/media/shot.png",
      artifact: { capture: { _tag: "Screenshot" as const } },
    };
    // Newest-first list where RunLog was captured after the chaptered walkthrough video.
    const matching = [runLog, plainVideo, chapteredVideo, shot];
    expect(selectPrimaryCheckArtifact(matching, false)?.id).toBe("chaptered-video");
    expect(selectPrimaryCheckArtifact([runLog, plainVideo, shot], false)?.id).toBe("plain-video");
    expect(selectPrimaryCheckArtifact([runLog], false)?.id).toBe("runlog");
    expect(selectPrimaryCheckArtifact(matching, true)?.id).toBe("runlog");
  });

  it("groups parallel state machine transitions on the same directed pair into stacked lines", () => {
    const grouped = groupStateTransitions([
      { from: "in_force", to: "undone", trigger: "Admin undoes verdict" },
      { from: "in_force", to: "undone", trigger: "New verdict replaces it" },
      { from: "pending", to: "done", trigger: "Approve" },
      { from: "pending", to: "done", trigger: "Auto-approve" },
      { from: "pending", to: "done", trigger: "Import verdict" },
    ]);
    expect(grouped).toHaveLength(2);
    expect(grouped[0]?.lines).toEqual(["Admin undoes verdict", "New verdict replaces it"]);
    expect(grouped[1]?.lines).toEqual(["Approve", "+2 more"]);
  });

  it("spans multi-artifact proof-capture checkpoints up to the closing turn-boundary", () => {
    const session = uid();
    const wt = "wt-1";
    const cp14 = { id: "cp-14", worktreeId: wt, sessionId: session, trigger: "proof-capture" };
    const cp15 = { id: "cp-15", worktreeId: wt, sessionId: session, trigger: "proof-capture" };
    const cp16 = { id: "cp-16", worktreeId: wt, sessionId: session, trigger: "proof-capture" };
    const cp17 = { id: "cp-17", worktreeId: wt, sessionId: session, trigger: "turn-boundary" };
    expect(closingCheckRange(session, "cp-14", cp16, cp17, [cp14, cp15, cp16, cp17])).toEqual({
      id: wt,
      from: "cp-14",
      to: "cp-17",
    });
    // Foreign session checkpoint inside the span prevents confirmation.
    const foreign = { ...cp15, sessionId: uid() };
    expect(
      closingCheckRange(session, "cp-14", cp16, cp17, [cp14, foreign, cp16, cp17]),
    ).toBeUndefined();
    // Unconfirmed intermediate checkpoint prevents confirmation.
    const unconfirmed = { ...cp15, unconfirmed: "dirty" };
    expect(
      closingCheckRange(session, "cp-14", cp16, cp17, [cp14, unconfirmed, cp16, cp17]),
    ).toBeUndefined();
  });

  it("partitions feature bugs and external issues into unassigned vs linked to active changes", () => {
    const feature = makeFeature("Campaign export", null);
    const activeChange: MapChange = {
      ...fix,
      id: uid(),
      title: "Fix CSV dates (SLNT-412)",
      features: [feature.id],
    };
    const completedChange: MapChange = {
      ...fix,
      id: uid(),
      features: [feature.id],
      steps: stepsFor("Single session"),
      attempts: [{ step: 0, slot: 0, session: "done-session", key: uid() }],
    };
    const activeBug: MapBug = {
      ...report,
      id: uid(),
      features: [feature.id],
      fixes: [activeChange.id],
    };
    const unassignedBug: MapBug = {
      ...report,
      id: uid(),
      features: [feature.id],
      fixes: [completedChange.id],
    };
    const activeExternal = {
      source: "linear" as const,
      key: "SLNT-412",
      title: "Align campaign end dates",
      url: "https://linear.app/sealant/issue/SLNT-412",
      state: "In Review",
    };
    const unassignedExternal = {
      source: "linear" as const,
      key: "SLNT-418",
      title: "Export empty state",
      url: "https://linear.app/sealant/issue/SLNT-418",
      state: "Todo",
    };
    const activeRuns = [progress(activeChange, [row("first", "run")])];
    const result = partitionFeatureIssues(
      [activeBug, unassignedBug],
      [activeExternal, unassignedExternal],
      activeRuns,
      { worktreeAnnotations: [], project: { originUrl: null } },
    );
    expect(result.unassignedBugs.map((b) => b.id)).toEqual([unassignedBug.id]);
    expect(result.linkedBugs.map((b) => b.id)).toEqual([activeBug.id]);
    expect(result.unassignedExternal.map((e) => e.key)).toEqual(["SLNT-418"]);
    expect(result.linkedExternal.map((e) => e.key)).toEqual(["SLNT-412"]);
  });

  it("derives factual Change verification rows for tests, independent review, and live/runtime checks", () => {
    const reviewerSession = { ...row("rev-1", "done"), agent: "claude" };
    const change: MapChange = {
      ...fix,
      steps: [
        {
          id: uid(),
          name: "Implementation",
          sessions: [assignment("Lead")],
        },
        {
          id: uid(),
          name: "Review",
          sessions: [{ ...assignment("Reviewer"), harness: "claude", model: "claude-opus-5-5" }],
        },
      ],
      attempts: [
        { step: 0, slot: 0, session: "first", key: uid(), accepted: true },
        { step: 1, slot: 0, session: "rev-1", key: uid(), accepted: true },
      ],
    };
    const run = progress(change, [row("first", "done"), reviewerSession]);
    const staleUi = deriveChangeVerification(run, {
      isNonUi: false,
      staleReason: "1 commit landed after this check.",
      running: false,
      hasCapture: true,
      captureKind: "Video",
      durationMs: 24_000,
      chapterCount: 3,
      checkpointOrdinal: 3,
      runLogPassed: 0,
      runLogTotal: 0,
      runLogFailed: false,
      lastCheckAt: 1_700_000_000_000,
      targetName: "dev",
      verdict: null,
      verdictBy: null,
      verdictNote: null,
    });
    expect(staleUi.map((r) => [r.kind, r.label, r.status, r.tone])).toEqual([
      ["tests", "Tests", "Completed", "default"],
      ["review", "Independent review", "Completed", "default"],
      ["live", "Live check", "Stale", "bold"],
    ]);

    const nonUiPending = deriveChangeVerification(
      progress({ ...fix, attempts: [{ step: 0, slot: 0, session: "first", key: uid() }] }, [
        row("first", "wait"),
      ]),
      {
        isNonUi: true,
        staleReason: null,
        running: false,
        hasCapture: false,
        captureKind: null,
        durationMs: null,
        chapterCount: 0,
        checkpointOrdinal: null,
        runLogPassed: 0,
        runLogTotal: 0,
        runLogFailed: false,
        lastCheckAt: null,
        targetName: undefined,
        verdict: null,
        verdictBy: null,
        verdictNote: null,
      },
    );
    expect(nonUiPending.map((r) => [r.kind, r.label, r.status, r.tone])).toEqual([
      ["tests", "Tests", "Not run", "muted"],
      ["review", "Independent review", "Not run", "muted"],
      ["live", "Runtime check", "Not run", "muted"],
    ]);
  });

  it("summarizes what an agent checked into deduplicated files, commands, and tools", () => {
    const items = [
      {
        id: "1",
        kind: "file-change" as const,
        title: "packages/api/src/routes.ts",
        text: "updated",
        status: "completed" as const,
      },
      {
        id: "2",
        kind: "file-change" as const,
        title: "packages/api/src/routes.ts",
        text: "updated again",
        status: "completed" as const,
      },
      {
        id: "3",
        kind: "command-execution" as const,
        title: "pnpm test",
        text: "",
        status: "completed" as const,
      },
      {
        id: "4",
        kind: "tool-call" as const,
        title: "search_code",
        text: "campaigns.ends_at",
        status: "completed" as const,
      },
      {
        id: "5",
        kind: "assistant-message" as const,
        title: null,
        text: "Should we clamp?",
        status: "completed" as const,
      },
    ];
    expect(summarizeAgentCheckedItems(items)).toEqual([
      {
        id: "2",
        kind: "file",
        label: "packages/api/src/routes.ts",
        detail: "updated again",
      },
      { id: "3", kind: "command", label: "pnpm test", detail: "completed" },
      { id: "4", kind: "tool", label: "search_code", detail: "campaigns.ends_at" },
    ]);
  });

  it("enriches linked Linear issues, builds a change goal, and attaches without duplicating", () => {
    const live = {
      id: "lin-1",
      identifier: "UP-42",
      title: "Fix billing sync",
      description: "Reconcile daily invoices against Stripe.",
      url: "https://linear.app/up/issue/UP-42",
      stateName: "In Progress",
      stateType: "started",
      priority: 2,
      priorityLabel: "High",
      assigneeName: "Yiannis",
      labels: ["billing"],
      updatedAt: "2026-12-24T12:00:00.000Z",
    };
    const byKey = new Map([["UP-42", live]]);
    expect(
      enrichExternalIssues(
        [
          { source: "linear", key: "up-42" },
          { source: "github", key: "#88", title: "GH issue" },
        ],
        byKey,
      ),
    ).toEqual([
      {
        source: "linear",
        key: "up-42",
        title: "Fix billing sync",
        url: "https://linear.app/up/issue/UP-42",
        state: "In Progress",
      },
      { source: "github", key: "#88", title: "GH issue" },
    ]);

    const goal = linearChangeGoal(live);
    expect(goal).toContain("Linear issue UP-42: Fix billing sync");
    expect(goal).toContain("https://linear.app/up/issue/UP-42");
    expect(goal).toContain("Priority: High · Assignee: Yiannis · Labels: billing");
    expect(goal).toContain("Reconcile daily invoices against Stripe.");

    const base: FeatureMap = {
      ...emptyFeatureMap,
      features: [
        {
          id: "f-billing",
          name: "Billing",
          description: "Invoices",
          area: null,
          requires: [],
          preset: "Single session",
          archived: false,
          release: "",
          source: null,
          updatedAt: 0,
        },
      ],
    };
    const once = attachLinearIssueToFeature(base, "f-billing", live);
    expect(once.features[0]?.externalIssues).toEqual([
      {
        source: "linear",
        key: "UP-42",
        title: "Fix billing sync",
        url: "https://linear.app/up/issue/UP-42",
        state: "In Progress",
      },
    ]);
    const twice = attachLinearIssueToFeature(once, "f-billing", {
      ...live,
      stateName: "In Review",
    });
    expect(twice.features[0]?.externalIssues).toHaveLength(1);
    expect(twice.features[0]?.externalIssues?.[0]?.state).toBe("In Review");
  });
});
