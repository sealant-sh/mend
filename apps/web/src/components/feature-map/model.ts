import { progress as sharedProgress } from "@mend/domain/feature-map-model";
import type { FeatureMap, MapFeature, MapStep, MapAssignment } from "@mend/domain/workbench";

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
  closingCheckRange,
  contextualFeaturePrompts,
  createsCycle,
  date,
  deletePlan,
  featureSummary,
  featureWorkContext,
  isOpen,
  reconcile,
  rowsFor,
  shortId,
  slotsFor,
  sortChanges,
  type FeatureWorkContext,
} from "@mend/domain/feature-map-model";

export const progress = sharedProgress<ProjectSessionRow>;
export type Progress = ReturnType<typeof progress>;
