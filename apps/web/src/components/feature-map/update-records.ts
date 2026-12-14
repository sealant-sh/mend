import type { FeatureMap, MapFeature } from "@mend/domain/workbench";

import type { ProjectDetailDto } from "#/lib/api";
import type { ProjectSessionRow } from "#/lib/project-sessions";

import { bugState, isOpen, shortId, type Progress } from "./model.ts";

export type Source = {
  label: string;
  target:
    | { kind: "feature" | "check" }
    | { kind: "change" | "bug" | "session"; id: string }
    | { kind: "pr"; url: string };
};

export type RecordFact = Source & { text: string };

export function latestCheckSubject(feature: MapFeature, linked: readonly Progress[]) {
  return [feature, ...linked.map((p) => p.change)]
    .filter((s) => s.checks?.length)
    .toSorted((a, b) => (b.checks?.at(-1)?.at ?? 0) - (a.checks?.at(-1)?.at ?? 0))[0];
}

/** Build only from the selected feature's visible records. Keep destinations out of the prompt. */
export function featureRecords(
  map: FeatureMap,
  feature: MapFeature,
  linked: readonly Progress[],
  rows: readonly ProjectSessionRow[],
  worktrees: ProjectDetailDto["worktreeAnnotations"],
  check: RecordFact | undefined,
): RecordFact[] {
  const overview: RecordFact = {
    label: feature.name,
    target: { kind: "feature" },
    text: JSON.stringify({
      name: feature.name,
      archived: !!feature.archived,
      release: feature.release.slice(0, 120),
      description: feature.description.slice(0, 460),
    }),
  };
  const changes = linked.map(
    ({ change, state, index }): RecordFact => ({
      label: shortId(map, change) + " · " + change.title,
      target: { kind: "change", id: change.id },
      text: JSON.stringify({
        state,
        step: change.steps[index]?.name,
        goal: change.goal.slice(0, 380),
        updated: change.updatedAt,
      }),
    }),
  );
  const bugs = map.bugs
    .filter((b) => b.features.includes(feature.id))
    .toSorted((a, b) => Number(isOpen(b)) - Number(isOpen(a)))
    .map(
      (b): RecordFact => ({
        label: shortId(map, b) + " · " + b.title,
        target: { kind: "bug", id: b.id },
        text: JSON.stringify({
          state: bugState(b, linked),
          severity: b.severity,
          fixes: linked
            .filter((p) => b.fixes.includes(p.change.id))
            .map((p) => shortId(map, p.change)),
          description: b.description.slice(0, 280),
          note: b.history.at(-1)?.note.slice(0, 160),
        }),
      }),
    );
  const sessions = rows.map(
    (r): RecordFact => ({
      label: r.title,
      target: { kind: "session", id: r.id },
      text: JSON.stringify({
        agent: r.agent,
        status: r.status.word,
        updated: r.updatedAt,
        changes: linked
          .filter((p) => p.linked.some((s) => s.id === r.id))
          .map((p) => shortId(map, p.change)),
      }),
    }),
  );
  const pulls = worktrees.flatMap((w): RecordFact[] => {
    const pr = w.pullRequest;
    if (!pr || !rows.some((r) => r.worktreeId === w.worktreeId)) return [];
    return [
      {
        label: "#" + pr.number,
        target: { kind: "pr", url: pr.url },
        text: JSON.stringify({
          state: pr.state,
          title: pr.title,
          openComments: w.openComments,
          changes: linked
            .filter((p) => p.linked.some((s) => s.worktreeId === w.worktreeId))
            .map((p) => shortId(map, p.change)),
        }),
      },
    ];
  });
  const result = [overview, ...(check ? [check] : [])];
  // Interleave to leave room for every kind of evidence on a long-running feature.
  for (let i = 0; result.length < 48; i++) {
    const batch = [changes[i], sessions[i], bugs[i], pulls[i]].filter((v) => v !== undefined);
    if (!batch.length) break;
    result.push(...batch);
  }
  if (
    result.length <
      changes.length + sessions.length + bugs.length + pulls.length + 1 + Number(!!check) ||
    result.length > 48
  )
    overview.text += " Only a selection of linked records is shown.";
  return result.slice(0, 48);
}

export function recordText(record: RecordFact) {
  return (record.target.kind + " · " + record.label.slice(0, 240) + " · " + record.text).slice(
    0,
    900,
  );
}

export function lastReply(
  items: readonly { kind: string; status: string; text: string | null; createdAt: Date }[],
) {
  return items
    .filter((i) => i.kind === "assistant-message" && i.status === "completed" && i.text?.trim())
    .toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0]
    ?.text?.slice(0, 520);
}
