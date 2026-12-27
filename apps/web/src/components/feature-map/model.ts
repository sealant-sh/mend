import {
  closingCheckRange as baseClosingCheckRange,
  extractExternalIssues,
  mergeExternalIssues,
  progress as sharedProgress,
  type CheckSnapshot,
} from "@mend/domain/feature-map-model";
import type {
  AgentItem,
  ExternalIssue,
  FeatureArchitecture,
  FeatureMap,
  FeatureStateMachine,
  JiraIssue,
  LinearIssue,
  MapBug,
  MapChange,
  MapFeature,
  MapStep,
  MapAssignment,
} from "@mend/domain/workbench";

import type { ProjectDetailDto, WorktreePullRequestDto } from "#/lib/api";
import type { ProjectSessionRow } from "#/lib/project-sessions";

export const uid = () => crypto.randomUUID();

export function suggestions(markdown: string, map: FeatureMap) {
  const known = new Set(
    [...map.dismissed, ...map.features.flatMap((f) => [f.source, f.name])].map((s) =>
      s?.toLowerCase(),
    ),
  );
  const sections: { level: number; name: string; lines: string[] }[] = [];
  let fence = "";
  for (const line of markdown.split(/\r?\n/)) {
    const marker = /^\s*(```|~~~)/.exec(line)?.[1];
    if (marker) {
      fence = fence === marker ? "" : fence || marker;
      continue;
    }
    if (fence) continue;
    const heading = /^(#{1,3})\s+(.+)/.exec(line);
    if (heading?.[1] && heading[2])
      sections.push({
        level: heading[1].length,
        name: heading[2].trim().slice(0, 240).trim(),
        lines: [],
      });
    else sections.at(-1)?.lines.push(line);
  }
  let area: string | null = null;
  return sections.flatMap(({ level, name, lines }, index) => {
    if (level === 1) {
      area = null;
      return [];
    }
    if (level === 2) {
      area = sections[index + 1]?.level === 3 ? name : null;
      if (area) return [];
    }
    if (!name || known.has(name.toLowerCase())) return [];
    known.add(name.toLowerCase());
    return [{ area, name, description: lines.join("\n").trim().slice(0, 24000) }];
  });
}
export function makeFeature(name: string, area: string | null): MapFeature {
  return {
    id: uid(),
    name,
    area,
    description: "",
    release: "",
    source: null,
    requires: [],
    updatedAt: Date.now(),
    preset: "Single session",
  };
}
export const assignment = (name: string): MapAssignment => ({
  id: uid(),
  name,
  harness: "codex",
  model: "",
  prompt: "",
});
export const step = (name: string): MapStep => ({ id: uid(), name, sessions: [assignment(name)] });
export const stepsFor = (preset: MapFeature["preset"]) =>
  (preset === "Build"
    ? ["Alignment", "Implementation", "Review"]
    : preset === "Quick fix"
      ? ["Reproduce", "Fix", "Verify"]
      : ["Session"]
  ).map(step);
/** New goals get the saved structure, never the previous change's instructions. */
export function workflowFor(feature: MapFeature | undefined) {
  return (
    feature?.workflow?.map((s) => ({
      ...s,
      id: uid(),
      sessions: s.sessions.map((a) => ({ ...a, id: uid(), prompt: "" })),
    })) ?? stepsFor(feature?.preset ?? "Single session")
  );
}

/** Only an explicit dependency in the setup text merits a suggestion. Never infer one from a shared worktree. */
export function suggestedLinks(map: FeatureMap) {
  return map.features
    .filter((f) => !f.archived)
    .flatMap((f) => {
      const requirements = f.description
        .split(/[.\n]/)
        .map((s) => s.trim())
        .filter((s) => /^(?:requires|depends on)\s+/i.test(s));
      return requirements.flatMap((reason) => {
        const names = reason
          .replace(/^(?:requires|depends on)\s+/i, "")
          .split(/,| and /i)
          .map((s) => s.trim().toLowerCase());
        return map.features.flatMap((other) => {
          const key = "link:" + f.id + ":" + other.id;
          return !other.archived &&
            other.id !== f.id &&
            !f.requires.includes(other.id) &&
            !map.dismissed.includes(key) &&
            names.includes(other.name.toLowerCase())
            ? [{ key, from: f, to: other, reason }]
            : [];
        });
      });
    });
}

export function discover(
  map: FeatureMap,
  sources: readonly { name: string; project: string; contents: string }[],
) {
  const found = new Map<
    string,
    {
      name: string;
      area: string | null;
      description: string;
      relatedProjects: string[];
      sources: string[];
    }
  >();
  for (const source of sources) {
    for (const entry of suggestions(source.contents, map)) {
      const key = entry.name.toLowerCase();
      const candidate = found.get(key) ?? { ...entry, relatedProjects: [], sources: [] };
      if (source.project && !candidate.relatedProjects.includes(source.project))
        candidate.relatedProjects.push(source.project);
      candidate.sources.push(source.name);
      found.set(key, candidate);
    }
  }
  return [...found.values()];
}

export {
  bugDate,
  bugState,
  busyTarget,
  changeLinks,
  checkRevisionIssue,
  checkTargetChanged,
  contextualFeaturePrompts,
  createsCycle,
  date,
  deletePlan,
  extractExternalIssues,
  featureKind,
  featureRuntimeLabel,
  featureSpecs,
  featureSummary,
  featureWorkContext,
  isOpen,
  mergeExternalIssues,
  reconcile,
  rowsFor,
  shortId,
  slotsFor,
  sortChanges,
  touchedFeatureFiles,
  type FeatureWorkContext,
  type TouchedScope,
} from "@mend/domain/feature-map-model";

export const progress = sharedProgress<ProjectSessionRow>;
export type Progress = ReturnType<typeof progress>;

type PullRequestFacts = Pick<
  ProjectDetailDto["worktreeAnnotations"][number],
  "pullRequest" | "pullRequests"
>;

/** A worktree's pull requests, one for each repository that has one, in the project's order. */
export const pullRequestsOf = (
  annotation: PullRequestFacts | undefined,
): ReadonlyArray<WorktreePullRequestDto> => {
  if (annotation?.pullRequests?.length) return annotation.pullRequests;
  const single = annotation?.pullRequest ?? null;
  return single === null
    ? []
    : [{ repository: null, number: single.number, url: single.url, state: single.state }];
};

/** The pull requests of a change, by the worktree it is in. */
export const changePullRequests = (
  detail: Pick<ProjectDetailDto, "worktreeAnnotations">,
  worktree: string | null,
): ReadonlyArray<WorktreePullRequestDto> =>
  pullRequestsOf(detail.worktreeAnnotations.find((a) => a.worktreeId === worktree));

/** `#41`, or `api #41` in a worktree of several repositories. */
export const pullRequestName = ({
  repository,
  number,
}: Pick<WorktreePullRequestDto, "repository" | "number">) =>
  repository === null ? `#${number}` : `${repository} #${number}`;

/** Collect manual + auto-extracted Linear/GitHub issues for a single change. */
export function issuesForChange(
  change: MapChange,
  linked: readonly ProjectSessionRow[],
  detail: Pick<ProjectDetailDto, "worktreeAnnotations"> & {
    readonly project: Pick<ProjectDetailDto["project"], "originUrl">;
  },
): readonly ExternalIssue[] {
  const worktreeIds = new Set<string>([
    ...(change.worktree ? [change.worktree] : []),
    ...linked.map((r) => r.worktreeId),
  ]);
  const annotations = detail.worktreeAnnotations.filter((a) => worktreeIds.has(a.worktreeId));
  const prNumbers = new Set<number>(
    annotations.flatMap((a) => pullRequestsOf(a).map(({ number }) => number)),
  );
  const texts: string[] = [
    change.title,
    change.goal,
    ...linked.flatMap((r) => [r.title, r.worktree]),
    ...annotations.flatMap((a) => [
      ...(a.pullRequest?.title ? [a.pullRequest.title] : []),
      ...pullRequestsOf(a).map(({ url }) => url),
    ]),
  ];
  const extracted = extractExternalIssues(texts, {
    originUrl: detail.project.originUrl,
    excludeGithubNumbers: prNumbers,
  });
  return mergeExternalIssues(change.externalIssues, extracted);
}

/** Convert a live Linear issue into a Feature Map external issue reference. */
export function externalIssueFromLinear(issue: LinearIssue): ExternalIssue {
  return {
    source: "linear",
    key: issue.identifier.toUpperCase(),
    title: issue.title,
    url: issue.url,
    ...(issue.stateName ? { state: issue.stateName } : {}),
  };
}

/** Convert a live Jira issue into a Feature Map external issue reference. */
export function externalIssueFromJira(issue: JiraIssue): ExternalIssue {
  return {
    source: "jira",
    key: issue.key.toUpperCase(),
    title: issue.title,
    url: issue.url,
    ...(issue.statusName ? { state: issue.statusName } : {}),
  };
}

/** Enrich linked or extracted Linear/Jira issues with live title, URL, and state. */
export function enrichExternalIssues(
  issues: readonly ExternalIssue[],
  linearByKey: ReadonlyMap<string, LinearIssue>,
  jiraByKey: ReadonlyMap<string, JiraIssue> = new Map(),
): readonly ExternalIssue[] {
  if (linearByKey.size === 0 && jiraByKey.size === 0) return issues;
  return issues.map((issue) => {
    if (issue.source === "linear") {
      const live = linearByKey.get(issue.key.toUpperCase());
      if (!live) return issue;
      return {
        ...issue,
        title: live.title,
        url: live.url,
        ...(live.stateName ? { state: live.stateName } : {}),
      };
    }
    if (issue.source === "jira") {
      const live = jiraByKey.get(issue.key.toUpperCase());
      if (!live) return issue;
      return {
        ...issue,
        title: live.title,
        url: live.url,
        ...(live.statusName ? { state: live.statusName } : {}),
      };
    }
    return issue;
  });
}

/** Build an initial change goal from a live Linear issue. */
export function linearChangeGoal(issue: LinearIssue): string {
  const header = [`Linear issue ${issue.identifier}: ${issue.title}`, issue.url];
  const meta = [
    issue.stateName ? `State: ${issue.stateName}` : null,
    issue.priorityLabel && issue.priorityLabel !== "No priority"
      ? `Priority: ${issue.priorityLabel}`
      : null,
    issue.assigneeName ? `Assignee: ${issue.assigneeName}` : null,
    issue.labels.length > 0 ? `Labels: ${issue.labels.join(", ")}` : null,
  ].filter((part): part is string => part !== null);
  const parts = [header.join("\n")];
  if (meta.length > 0) parts.push(meta.join(" · "));
  const body = issue.description?.trim();
  if (body) parts.push(body);
  return parts.join("\n\n");
}

/** Build an initial change goal from a live Jira issue. */
export function jiraChangeGoal(issue: JiraIssue): string {
  const header = [`Jira issue ${issue.key}: ${issue.title}`, issue.url];
  const meta = [
    issue.issueType ? `Type: ${issue.issueType}` : null,
    issue.statusName ? `Status: ${issue.statusName}` : null,
    issue.priorityName ? `Priority: ${issue.priorityName}` : null,
    issue.epicKey
      ? `Epic: ${issue.epicKey}${issue.epicSummary ? ` (${issue.epicSummary})` : ""}`
      : null,
    issue.assigneeName ? `Assignee: ${issue.assigneeName}` : null,
    issue.components.length > 0 ? `Components: ${issue.components.join(", ")}` : null,
    issue.labels.length > 0 ? `Labels: ${issue.labels.join(", ")}` : null,
  ].filter((part): part is string => part !== null);
  const parts = [header.join("\n")];
  if (meta.length > 0) parts.push(meta.join(" · "));
  const body = issue.description?.trim();
  if (body) parts.push(body);
  return parts.join("\n\n");
}

/** Attach a live Linear issue to a feature on the map without duplicating existing links. */
export function attachLinearIssueToFeature(
  map: FeatureMap,
  featureId: string,
  issue: LinearIssue,
): FeatureMap {
  const nextRef = externalIssueFromLinear(issue);
  return {
    ...map,
    features: map.features.map((feature) => {
      if (feature.id !== featureId) return feature;
      const existing = feature.externalIssues ?? [];
      const idx = existing.findIndex(
        (item) => item.source === "linear" && item.key.toUpperCase() === nextRef.key,
      );
      if (idx >= 0) {
        const updated = existing.map((item, i) => (i === idx ? { ...item, ...nextRef } : item));
        return { ...feature, externalIssues: updated };
      }
      if (existing.length >= 20) return feature;
      return { ...feature, externalIssues: [...existing, nextRef] };
    }),
  };
}

/** Attach a live Jira issue to a feature on the map without duplicating existing links. */
export function attachJiraIssueToFeature(
  map: FeatureMap,
  featureId: string,
  issue: JiraIssue,
): FeatureMap {
  const nextRef = externalIssueFromJira(issue);
  return {
    ...map,
    features: map.features.map((feature) => {
      if (feature.id !== featureId) return feature;
      const existing = feature.externalIssues ?? [];
      const idx = existing.findIndex(
        (item) => item.source === "jira" && item.key.toUpperCase() === nextRef.key,
      );
      if (idx >= 0) {
        const updated = existing.map((item, i) => (i === idx ? { ...item, ...nextRef } : item));
        return { ...feature, externalIssues: updated };
      }
      if (existing.length >= 20) return feature;
      return { ...feature, externalIssues: [...existing, nextRef] };
    }),
  };
}

/** Collect manual + auto-extracted Linear/GitHub issues across a feature and its linked changes. */
export function issuesForFeature(
  feature: MapFeature,
  changes: readonly Progress[],
  detail: ProjectDetailDto,
): readonly ExternalIssue[] {
  const changeIssues = changes.flatMap((p) => issuesForChange(p.change, p.linked, detail));
  const descIssues = extractExternalIssues([feature.description], {
    originUrl: detail.project.originUrl,
  });
  return mergeExternalIssues(feature.externalIssues, [...changeIssues, ...descIssues]);
}

/**
 * Resolve the origin-visible commit SHA for a mapped architecture.
 *
 * Older scans recorded the scan worktree's local Mend checkpoint SHA (which origin never holds).
 * When the scan session is still listed on the project, prefer its `baseSha` — the origin commit
 * checked out for the read-only scan.
 */
export function resolveArchitectureCommit(
  arch: FeatureArchitecture | null | undefined,
  sessions: ReadonlyArray<{ readonly id: string; readonly baseSha: string }>,
): string | undefined {
  if (!arch) return undefined;
  return sessions.find((s) => s.id === arch.session)?.baseSha ?? arch.commit;
}

/**
 * A check session can capture several artifacts before closing its turn. When the captured
 * checkpoint and every checkpoint through the closing turn-boundary belong to the same check
 * session and are confirmed, compare that whole span so unchanged files confirm the check.
 */
export function closingCheckRange(
  session: string | null | undefined,
  captured: string | undefined,
  previous: CheckSnapshot | undefined,
  current: CheckSnapshot | undefined,
  checkpoints?: readonly CheckSnapshot[],
) {
  if (
    session &&
    captured &&
    current &&
    current.trigger === "turn-boundary" &&
    current.sessionId === session &&
    !current.unconfirmed &&
    checkpoints &&
    checkpoints.length >= 2
  ) {
    const startIdx = checkpoints.findIndex((c) => c.id === captured);
    const endIdx = checkpoints.lastIndexOf(current);
    if (startIdx >= 0 && endIdx > startIdx) {
      const span = checkpoints.slice(startIdx, endIdx + 1);
      const valid = span.every(
        (c, i) =>
          c.worktreeId === current.worktreeId &&
          c.sessionId === session &&
          !c.unconfirmed &&
          (i === 0 ||
            c.trigger === "proof-capture" ||
            (i === span.length - 1 && c.trigger === "turn-boundary")),
      );
      if (valid) return { id: current.worktreeId, from: captured, to: current.id };
    }
  }
  return baseClosingCheckRange(session, captured, previous, current);
}

interface CheckArtifactLike {
  readonly mediaPath: string | null;
  readonly artifact: {
    readonly capture:
      | { readonly _tag: "Video"; readonly chapters?: readonly unknown[] | undefined }
      | { readonly _tag: "RunLog" }
      | { readonly _tag: "Screenshot" }
      | { readonly _tag: "Recording" }
      | { readonly _tag: "NotCaptured" };
  };
}

const isChapteredVideo = (item: CheckArtifactLike) =>
  item.artifact.capture._tag === "Video" &&
  Boolean(item.mediaPath) &&
  (item.artifact.capture.chapters?.length ?? 0) > 0;
const isVideoCapture = (item: CheckArtifactLike) =>
  item.artifact.capture._tag === "Video" && Boolean(item.mediaPath);
const isScreenshotCapture = (item: CheckArtifactLike) =>
  item.artifact.capture._tag === "Screenshot" && Boolean(item.mediaPath);
const isRunLogCapture = (item: CheckArtifactLike) => item.artifact.capture._tag === "RunLog";
const isCapturedArtifact = (item: CheckArtifactLike) =>
  item.artifact.capture._tag !== "NotCaptured";

/**
 * Pick the hero capture for a live check. UI features and changes prefer a recorded walkthrough
 * video (chaptered first) over a secondary run log or screenshot; non-UI features (worker, CLI,
 * API, library) prefer a run log first.
 */
export function selectPrimaryCheckArtifact<T extends CheckArtifactLike>(
  matching: readonly T[],
  preferRunLog: boolean,
): T | undefined {
  if (preferRunLog) {
    return (
      matching.find(isRunLogCapture) ??
      matching.find(isChapteredVideo) ??
      matching.find(isVideoCapture) ??
      matching.find(isScreenshotCapture) ??
      matching.find(isCapturedArtifact) ??
      matching[0]
    );
  }
  return (
    matching.find(isChapteredVideo) ??
    matching.find(isVideoCapture) ??
    matching.find(isScreenshotCapture) ??
    matching.find(isRunLogCapture) ??
    matching.find(isCapturedArtifact) ??
    matching[0]
  );
}

export interface GroupedStateEdge {
  readonly from: string;
  readonly to: string;
  readonly transitions: readonly FeatureStateMachine["transitions"][number][];
  readonly lines: readonly string[];
}

function truncateEdgeLabel(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

/** Group parallel transitions sharing a directed (from, to) pair so SVG edges and labels never collide. */
export function groupStateTransitions(
  transitions: FeatureStateMachine["transitions"],
): readonly GroupedStateEdge[] {
  const byPair = new Map<string, FeatureStateMachine["transitions"][number][]>();
  for (const tr of transitions) {
    const pairKey = `${tr.from}->${tr.to}`;
    const bucket = byPair.get(pairKey) ?? [];
    bucket.push(tr);
    byPair.set(pairKey, bucket);
  }
  return [...byPair.values()].flatMap((bucket) => {
    const [first, second] = bucket;
    if (!first) return [];
    const lines =
      bucket.length === 1
        ? [truncateEdgeLabel(first.trigger, 28)]
        : bucket.length === 2 && second
          ? [truncateEdgeLabel(first.trigger, 28), truncateEdgeLabel(second.trigger, 28)]
          : [truncateEdgeLabel(first.trigger, 28), `+${bucket.length - 1} more`];
    return [{ from: first.from, to: first.to, transitions: bucket, lines }];
  });
}

export interface PartitionedFeatureIssues {
  readonly unassignedBugs: readonly MapBug[];
  readonly linkedBugs: readonly MapBug[];
  readonly unassignedExternal: readonly ExternalIssue[];
  readonly linkedExternal: readonly ExternalIssue[];
}

/**
 * Split a feature's open bugs and external issues into those not yet covered by an active change
 * versus those already linked to in-flight changes, so Feature Overview separates backlog from
 * active work without duplicating rows.
 */
export function partitionFeatureIssues(
  openBugs: readonly MapBug[],
  allExternal: readonly ExternalIssue[],
  activeChanges: readonly Progress[],
  detail: Pick<ProjectDetailDto, "worktreeAnnotations"> & {
    readonly project: Pick<ProjectDetailDto["project"], "originUrl">;
  },
): PartitionedFeatureIssues {
  const activeIds = new Set(activeChanges.map((p) => p.change.id));
  const unassignedBugs: MapBug[] = [];
  const linkedBugs: MapBug[] = [];
  for (const bug of openBugs) {
    if (bug.fixes.some((changeId) => activeIds.has(changeId))) linkedBugs.push(bug);
    else unassignedBugs.push(bug);
  }
  const activeIssueKeys = new Set(
    activeChanges.flatMap((p) =>
      issuesForChange(p.change, p.linked, detail).map((i) => `${i.source}:${i.key.toLowerCase()}`),
    ),
  );
  const unassignedExternal: ExternalIssue[] = [];
  const linkedExternal: ExternalIssue[] = [];
  for (const issue of allExternal) {
    if (activeIssueKeys.has(`${issue.source}:${issue.key.toLowerCase()}`))
      linkedExternal.push(issue);
    else unassignedExternal.push(issue);
  }
  return { unassignedBugs, linkedBugs, unassignedExternal, linkedExternal };
}

export interface ChangeVerificationRow {
  readonly kind: "tests" | "review" | "live";
  readonly label: string;
  readonly status: string;
  readonly tone: "default" | "muted" | "destructive" | "bold";
  readonly detail: string;
  readonly sub: string;
  readonly sessionId?: string;
}

export interface ChangeCheckSummary {
  readonly isNonUi: boolean;
  readonly staleReason: string | null;
  readonly running: boolean;
  readonly hasCapture: boolean;
  readonly captureKind: "Video" | "RunLog" | "Screenshot" | "Recording" | "NotCaptured" | null;
  readonly durationMs: number | null;
  readonly chapterCount: number;
  readonly checkpointOrdinal: number | null;
  readonly runLogPassed: number;
  readonly runLogTotal: number;
  readonly runLogFailed: boolean;
  readonly lastCheckAt: number | null;
  readonly targetName: string | undefined;
  readonly verdict: "Passed" | "Failed" | "Incomplete" | null;
  readonly verdictBy: string | null;
  readonly verdictNote: string | null;
}

function shortDate(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function formatAgent(row: ProjectSessionRow | undefined): string | null {
  if (!row) return null;
  return row.model ? `${row.agent} (${row.model})` : row.agent;
}

const isReviewStepName = (name: string) => /review|verify|audit|interrogat/i.test(name);
const isTestStepName = (name: string) => /test|check|repro|build/i.test(name);

/**
 * Derive the three factual Verification rows (Tests, Independent review, Live/Runtime check) for a
 * Change Check-in sheet from workflow steps, linked sessions, and live check evidence.
 */
export function deriveChangeVerification(
  p: Progress,
  check: ChangeCheckSummary,
): readonly ChangeVerificationRow[] {
  const c = p.change;
  const sessionOf = (id: string | null | undefined) =>
    id ? p.linked.find((r) => r.id === id) : undefined;

  // Locate builder, test, and independent review sessions from workflow steps or linked sessions.
  let buildSession: ProjectSessionRow | undefined;
  let testSession: ProjectSessionRow | undefined;
  let reviewSession: ProjectSessionRow | undefined;

  for (let i = 0; i < c.steps.length; i++) {
    const currentStep = c.steps[i];
    if (!currentStep) continue;
    const attempt = c.attempts.findLast((a) => a.step === i && a.session);
    const row = sessionOf(attempt?.session);
    if (isReviewStepName(currentStep.name)) {
      if (row) reviewSession = row;
    } else if (isTestStepName(currentStep.name) && i > 0) {
      if (row) testSession = row;
    } else if (!buildSession && row) {
      buildSession = row;
    }
  }
  if (!buildSession) buildSession = p.linked[0];
  if (!reviewSession) {
    reviewSession = p.linked.find(
      (r) =>
        r.id !== buildSession?.id &&
        (isReviewStepName(r.title) || (buildSession && r.agent !== buildSession.agent)),
    );
  }
  if (!testSession) {
    testSession = p.linked.find((r) => isTestStepName(r.title));
  }

  const builderLabel = formatAgent(buildSession);
  const testerLabel = formatAgent(testSession ?? buildSession);
  const reviewerLabel = formatAgent(reviewSession);

  // 1. Tests row
  let testsRow: ChangeVerificationRow;
  if (testSession?.status.lump === "fail" || (p.state === "Failed" && !reviewSession)) {
    testsRow = {
      kind: "tests",
      label: "Tests",
      status: "Failed",
      tone: "destructive",
      detail: testSession ? testSession.title : "Check session failed",
      sub: [testerLabel, testSession ? shortDate(testSession.updatedAt.getTime()) : null]
        .filter(Boolean)
        .join(" · "),
      ...(testSession ? { sessionId: testSession.id } : {}),
    };
  } else if (check.captureKind === "RunLog" && check.runLogTotal > 0) {
    testsRow = {
      kind: "tests",
      label: "Tests",
      status: check.runLogFailed
        ? "Failed"
        : `${check.runLogPassed} of ${check.runLogTotal} passed`,
      tone: check.runLogFailed ? "destructive" : "default",
      detail: "",
      sub: [
        testerLabel ? `Written by ${testerLabel}` : null,
        check.lastCheckAt ? shortDate(check.lastCheckAt) : null,
      ]
        .filter(Boolean)
        .join(" · "),
      ...(testSession ? { sessionId: testSession.id } : {}),
    };
  } else if (testSession && ["run", "wait"].includes(testSession.status.lump)) {
    testsRow = {
      kind: "tests",
      label: "Tests",
      status: testSession.status.word,
      tone: "default",
      detail: testSession.title,
      sub: testerLabel ?? "Test session running",
      sessionId: testSession.id,
    };
  } else if (testSession && ["done", "idle"].includes(testSession.status.lump)) {
    testsRow = {
      kind: "tests",
      label: "Tests",
      status: "Completed",
      tone: "default",
      detail: testSession.title,
      sub: [testerLabel, shortDate(testSession.updatedAt.getTime())].filter(Boolean).join(" · "),
      sessionId: testSession.id,
    };
  } else if (buildSession && ["run", "wait"].includes(buildSession.status.lump)) {
    testsRow = {
      kind: "tests",
      label: "Tests",
      status: p.state === "Waiting on you" ? "Not run" : "Running",
      tone: p.state === "Waiting on you" ? "muted" : "default",
      detail: p.state === "Waiting on you" ? "" : buildSession.title,
      sub:
        p.state === "Waiting on you"
          ? "Runs after alignment completes"
          : (builderLabel ?? "Build session in progress"),
      sessionId: buildSession.id,
    };
  } else if (buildSession && ["done", "idle"].includes(buildSession.status.lump)) {
    testsRow = {
      kind: "tests",
      label: "Tests",
      status: "Completed",
      tone: "default",
      detail: buildSession.title,
      sub: [builderLabel, shortDate(buildSession.updatedAt.getTime())].filter(Boolean).join(" · "),
      sessionId: buildSession.id,
    };
  } else {
    testsRow = {
      kind: "tests",
      label: "Tests",
      status: "Not run",
      tone: "muted",
      detail: "",
      sub: p.state === "Planned" ? "Starts when workflow begins" : "No test session recorded yet",
    };
  }

  // 2. Independent review row
  const reviewStep = c.steps.find((s) => isReviewStepName(s.name));
  const plannedReviewer = reviewStep?.sessions[0]
    ? `${reviewStep.sessions[0].harness}${reviewStep.sessions[0].model ? ` (${reviewStep.sessions[0].model})` : ""}`
    : null;
  let reviewRow: ChangeVerificationRow;
  if (check.verdict) {
    reviewRow = {
      kind: "review",
      label: "Independent review",
      status: check.verdict,
      tone: check.verdict === "Failed" ? "destructive" : "default",
      detail: check.verdictNote ?? "",
      sub: [
        check.verdictBy ? `Reviewed by ${check.verdictBy}` : null,
        builderLabel ? `on ${builderLabel}'s build` : null,
      ]
        .filter(Boolean)
        .join(" "),
      ...(reviewSession ? { sessionId: reviewSession.id } : {}),
    };
  } else if (reviewSession) {
    const failed = reviewSession.status.lump === "fail";
    const running = ["run", "wait"].includes(reviewSession.status.lump);
    reviewRow = {
      kind: "review",
      label: "Independent review",
      status: failed ? "Failed" : running ? reviewSession.status.word : "Completed",
      tone: failed ? "destructive" : "default",
      detail: reviewSession.title,
      sub: [
        reviewerLabel,
        builderLabel && reviewerLabel !== builderLabel ? `on ${builderLabel}'s build` : null,
      ]
        .filter(Boolean)
        .join(" "),
      sessionId: reviewSession.id,
    };
  } else if (p.state === "Failed") {
    reviewRow = {
      kind: "review",
      label: "Independent review",
      status: "Not run",
      tone: "muted",
      detail: "",
      sub: "Waiting for build and tests to pass",
    };
  } else {
    reviewRow = {
      kind: "review",
      label: "Independent review",
      status: "Not run",
      tone: "muted",
      detail: "",
      sub: plannedReviewer
        ? `Assigned to ${plannedReviewer}${builderLabel ? ` on ${builderLabel}'s build` : ""}`
        : "No independent review recorded yet",
    };
  }

  // 3. Live check / Runtime check row
  const liveLabel = check.isNonUi ? "Runtime check" : "Live check";
  let liveRow: ChangeVerificationRow;
  if (check.running) {
    liveRow = {
      kind: "live",
      label: liveLabel,
      status: "Running",
      tone: "default",
      detail: check.targetName ? `on ${check.targetName}` : "",
      sub: check.lastCheckAt
        ? `Started ${shortDate(check.lastCheckAt)}`
        : "Check session in progress",
    };
  } else if (check.hasCapture || check.lastCheckAt !== null) {
    const isStale = Boolean(check.staleReason);
    const isFailed = check.verdict === "Failed" || check.runLogFailed;
    const status = isFailed
      ? "Failed"
      : isStale
        ? "Stale"
        : check.verdict
          ? check.verdict
          : check.captureKind === "RunLog" && check.runLogTotal > 0
            ? `${check.runLogPassed} of ${check.runLogTotal} assertions passed`
            : "Observed";
    const subParts = [
      check.lastCheckAt ? `Ran ${shortDate(check.lastCheckAt)}` : null,
      check.targetName ? `on ${check.targetName}` : null,
      check.chapterCount > 0
        ? `${check.chapterCount} ${check.chapterCount === 1 ? "checkpoint" : "checkpoints"}`
        : check.checkpointOrdinal !== null
          ? `Checkpoint ${check.checkpointOrdinal}`
          : null,
    ].filter(Boolean);
    liveRow = {
      kind: "live",
      label: liveLabel,
      status,
      tone: isFailed ? "destructive" : isStale ? "bold" : "default",
      detail: isStale && check.staleReason ? check.staleReason : "",
      sub: subParts.join(" · "),
    };
  } else {
    liveRow = {
      kind: "live",
      label: liveLabel,
      status: "Not run",
      tone: "muted",
      detail: "",
      sub: check.targetName ? `Target: ${check.targetName}` : "No target worktree yet",
    };
  }

  return [testsRow, reviewRow, liveRow];
}

export interface AgentCheckedEntry {
  readonly id: string;
  readonly label: string;
  readonly detail: string;
  readonly kind: "file" | "command" | "tool";
}

/** Extract concise file/command/tool checks from a session's items for the Peek Evidence side sheet. */
export function summarizeAgentCheckedItems(
  items: readonly (Pick<AgentItem, "kind" | "status" | "title" | "text"> & {
    readonly id: string;
  })[],
  limit = 12,
): readonly AgentCheckedEntry[] {
  const entries: AgentCheckedEntry[] = [];
  const seen = new Set<string>();
  for (const item of items.toReversed()) {
    if (entries.length >= limit) break;
    if (item.kind === "file-change") {
      const label = (item.title ?? "").trim() || "File edit";
      if (seen.has(`file:${label}`)) continue;
      seen.add(`file:${label}`);
      entries.push({
        id: item.id,
        label,
        detail: (item.text ?? "").trim().slice(0, 140) || item.status,
        kind: "file",
      });
    } else if (item.kind === "command-execution") {
      const label = (item.title ?? item.text ?? "").trim().slice(0, 120);
      if (!label || seen.has(`cmd:${label}`)) continue;
      seen.add(`cmd:${label}`);
      entries.push({
        id: item.id,
        label,
        detail: item.status,
        kind: "command",
      });
    } else if (item.kind === "tool-call") {
      const label = (item.title ?? "").trim() || "Tool call";
      const detail = (item.text ?? "").trim().slice(0, 140);
      const key = `tool:${label}:${detail}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({ id: item.id, label, detail: detail || item.status, kind: "tool" });
    }
  }
  return entries.toReversed();
}
