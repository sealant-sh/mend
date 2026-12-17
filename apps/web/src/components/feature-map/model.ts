import {
  closingCheckRange as baseClosingCheckRange,
  extractExternalIssues,
  mergeExternalIssues,
  progress as sharedProgress,
  type CheckSnapshot,
} from "@mend/domain/feature-map-model";
import type {
  ExternalIssue,
  FeatureArchitecture,
  FeatureMap,
  FeatureStateMachine,
  MapChange,
  MapFeature,
  MapStep,
  MapAssignment,
} from "@mend/domain/workbench";

import type { ProjectDetailDto } from "#/lib/api";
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
  sources: readonly { name: string; repository: string; contents: string }[],
) {
  const found = new Map<
    string,
    {
      name: string;
      area: string | null;
      description: string;
      repositories: string[];
      sources: string[];
    }
  >();
  for (const source of sources) {
    for (const entry of suggestions(source.contents, map)) {
      const key = entry.name.toLowerCase();
      const candidate = found.get(key) ?? { ...entry, repositories: [], sources: [] };
      if (source.repository && !candidate.repositories.includes(source.repository))
        candidate.repositories.push(source.repository);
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

/** Collect manual + auto-extracted Linear/GitHub issues for a single change. */
export function issuesForChange(
  change: MapChange,
  linked: readonly ProjectSessionRow[],
  detail: ProjectDetailDto,
): readonly ExternalIssue[] {
  const worktreeIds = new Set<string>([
    ...(change.worktree ? [change.worktree] : []),
    ...linked.map((r) => r.worktreeId),
  ]);
  const annotations = detail.worktreeAnnotations.filter((a) => worktreeIds.has(a.worktreeId));
  const prNumbers = new Set<number>(
    annotations.flatMap((a) => (a.pullRequest ? [a.pullRequest.number] : [])),
  );
  const texts: string[] = [
    change.title,
    change.goal,
    ...linked.flatMap((r) => [r.title, r.worktree]),
    ...annotations.flatMap((a) =>
      a.pullRequest ? [a.pullRequest.title, a.pullRequest.url].filter((v): v is string => !!v) : [],
    ),
  ];
  const extracted = extractExternalIssues(texts, {
    originUrl: detail.project.originUrl,
    excludeGithubNumbers: prNumbers,
  });
  return mergeExternalIssues(change.externalIssues, extracted);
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
