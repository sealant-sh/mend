import { isUnstartedPlan } from "@mend/domain/workbench";
import type {
  FeatureMap,
  MapBug,
  MapChange,
  MapFeature,
  MapStep,
  MapAssignment,
} from "@mend/domain/workbench";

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

/** A retry starts just the failed slot and any support not yet started in that step. */
export function slotsFor(change: MapChange, index: number, slot: number) {
  return (
    change.steps[index]?.sessions.flatMap((agent, i) =>
      i === slot || !change.attempts.some((a) => a.step === index && a.slot === i && a.session)
        ? [{ agent, slot: i }]
        : [],
    ) ?? []
  );
}

export const isOpen = (bug: MapBug) =>
  ["Reported", "Reopened"].includes(bug.history.at(-1)?.state ?? "");
export const bugDate = (bug: MapBug) => bug.history.at(-1)?.at ?? 0;
export const date = (at: number) =>
  new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
function changeOrder(map: FeatureMap) {
  return [...new Set([...(map.changeOrder ?? []), ...map.changes.map((c) => c.id)])];
}

export function deletePlan(map: FeatureMap, id: string): FeatureMap {
  const change = map.changes.find((c) => c.id === id);
  if (!change || !isUnstartedPlan(change))
    throw new Error("This plan has already started or was removed.");
  return {
    ...map,
    changeOrder: changeOrder(map),
    changes: map.changes
      .filter((c) => c.id !== id)
      .map((c) => (c.waitFor === id ? { ...c, waitFor: null } : c)),
    bugs: map.bugs.map((b) => ({
      ...b,
      fixes: b.fixes.filter((f) => f !== id),
      cause: b.cause === id ? null : b.cause,
    })),
  };
}

export function changeLinks(
  map: FeatureMap,
  id: string,
  features: readonly string[],
  fixes: readonly string[],
): FeatureMap {
  return {
    ...map,
    changes: map.changes.map((c) => (c.id === id ? { ...c, features } : c)),
    bugs: map.bugs.map((b) => {
      const linked = b.fixes.includes(id);
      if (linked === fixes.includes(b.id)) return b;
      if (!linked && !isOpen(b)) throw new Error("Reopen " + b.title + " before linking a fix.");
      return { ...b, fixes: linked ? b.fixes.filter((f) => f !== id) : [...b.fixes, id] };
    }),
  };
}

export const shortId = (map: FeatureMap, item: MapChange | MapBug) =>
  "fixes" in item
    ? "B" + (map.bugs.findIndex((b) => b.id === item.id) + 1)
    : "C" + (changeOrder(map).indexOf(item.id) + 1);
export const rowsFor = (change: MapChange, rows: readonly ProjectSessionRow[]) =>
  rows.filter(
    (r) => r.worktreeId === change.worktree || change.attempts.some((a) => a.session === r.id),
  );
const rank = {
  "Waiting on you": 0,
  Failed: 1,
  Running: 2,
  Starting: 2,
  Stopping: 2,
  Queued: 4,
  "Needs check": 1,
  "Ready to continue": 3,
  Planned: 4,
  Stopped: 5,
  Completed: 6,
  Unavailable: 7,
};
type State = keyof typeof rank;
const states = {
  wait: "Waiting on you",
  fail: "Failed",
  run: "Running",
  idle: "Waiting on you",
  done: "Completed",
  stop: "Stopped",
} as const;

/** Only the last attempt at a slot controls progress. Earlier attempts stay in history. */
export function progress(c: MapChange, rows: readonly ProjectSessionRow[]) {
  const linked = rowsFor(c, rows);
  const updatedAt = Math.max(c.updatedAt, linked[0]?.updatedAt.getTime() ?? 0);
  function result(state: State, index: number, slot = 0) {
    return {
      state,
      index,
      slot,
      rank: rank[state],
      updatedAt,
      linked,
      change: c,
      active:
        state === "Starting" ||
        state === "Stopping" ||
        state === "Running" ||
        state === "Waiting on you" ||
        c.attempts.some((a) =>
          linked.some((r) => r.id === a.session && ["run", "wait"].includes(r.status.lump)),
        ),
    };
  }
  if (c.run?.cancel) return result("Stopping", c.run.step);
  if (c.run && (c.waitFor || c.run.waitForIdle)) return result("Queued", c.run.step, c.run.slot);
  if (c.paused) {
    const stopped =
      c.attempts.findLast((a) =>
        linked.some((r) => r.id === a.session && r.status.lump === "stop"),
      ) ?? c.attempts.at(-1);
    return result("Stopped", stopped?.step ?? 0, stopped?.slot ?? 0);
  }
  if (!c.steps.length) {
    const work = linked.filter((r) => !c.checks?.some((a) => a.session === r.id));
    const first =
      work.find((r) => r.status.lump === "wait") ??
      work.find((r) => r.status.lump === "run") ??
      work[0];
    return result(first ? states[first.status.lump] : "Unavailable", 0);
  }
  for (const [index, s] of c.steps.entries()) {
    const current = s.sessions.map((_, slot) => {
      const a = c.attempts.findLast((x) => x.step === index && x.slot === slot);
      const row = linked.find((r) => r.id === a?.session);
      if (!a) return "Planned";
      if (!a.session) return "Ready to continue";
      if (a.failed) return "Failed";
      if (a.accepted) return "Completed";
      return row ? states[row.status.lump] : "Unavailable";
    });
    if (
      c.run?.step === index &&
      (c.run.retry || current.some((state) => state === "Planned" || state === "Ready to continue"))
    )
      return result("Starting", index);
    const next = current.findIndex((state) => state === "Planned" || state === "Ready to continue");
    for (const state of ["Waiting on you", "Failed", "Stopped", "Unavailable"] as const) {
      const slot = current.indexOf(state);
      if (slot >= 0) return result(state, index, slot);
    }
    if (next >= 0 && c.launchError) return result("Failed", index, next);
    if (next >= 0) return result(c.attempts.length ? "Ready to continue" : "Planned", index, next);
    if (current.includes("Running") || c.run?.step === index) return result("Running", index);
    if (s.gate === "check" && !c.attempts.some((a) => a.step === index && a.verified))
      return result("Needs check", index);
  }
  return result("Completed", c.steps.length - 1);
}
export type Progress = ReturnType<typeof progress>;
export const bugState = (bug: MapBug, all: readonly Progress[]) =>
  isOpen(bug) && all.some((p) => p.active && bug.fixes.includes(p.change.id))
    ? "In progress"
    : bug.history.at(-1)?.state;
export const sortChanges = (a: Progress, b: Progress) =>
  a.rank - b.rank || b.updatedAt - a.updatedAt || a.change.id.localeCompare(b.change.id);
export function createsCycle(map: FeatureMap, from: string, to: string) {
  const seen = new Set<string>();
  const stack = [to];
  while (stack.length) {
    const id = stack.pop();
    if (id === from) return true;
    if (id && !seen.has(id)) {
      seen.add(id);
      stack.push(...(map.features.find((f) => f.id === id)?.requires ?? []));
    }
  }
  return false;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Merge by record ID. The editor must ask before overwriting a record that changed on both sides. */
export function reconcile(base: FeatureMap, draft: FeatureMap, latest: FeatureMap) {
  const conflicts: string[] = [];

  function records<T extends { id: string }>(
    original: readonly T[],
    edited: readonly T[],
    saved: readonly T[],
  ) {
    const local = new Map(edited.map((i) => [i.id, i]));
    const before = new Map(original.map((i) => [i.id, i]));
    const remote = new Map(saved.map((i) => [i.id, i]));
    const localOrder = edited.map((i) => i.id);
    const ids = new Set(
      same(
        original.map((i) => i.id),
        localOrder,
      )
        ? [...remote.keys(), ...localOrder]
        : [...localOrder, ...remote.keys()],
    );
    return [...ids].flatMap((key) => {
      const prior = before.get(key),
        mine = local.get(key),
        theirs = remote.get(key);
      if (same(prior, mine)) return theirs ? [theirs] : [];
      if (!same(prior, theirs) && !same(mine, theirs)) {
        const record = mine ?? prior;
        if (record)
          conflicts.push(
            "name" in record && typeof record.name === "string"
              ? record.name
              : "title" in record && typeof record.title === "string"
                ? record.title
                : "a saved record",
          );
      }
      return mine ? [mine] : [];
    });
  }
  for (const change of draft.changes) {
    const original = base.changes.find((c) => c.id === change.id);
    if (!original || same(change, original)) continue;
    const remote = latest.changes.find((c) => c.id === change.id);
    if (!remote || (!isUnstartedPlan(remote) && isUnstartedPlan(change)))
      throw new Error(
        "This plan was started or removed. Close the editor to see the latest change.",
      );
  }
  const map = {
    ...latest,
    ...(draft.defaultModel !== undefined && draft.defaultModel !== base.defaultModel
      ? { defaultModel: draft.defaultModel }
      : {}),
    features: records(base.features, draft.features, latest.features),
    areas: records(base.areas, draft.areas, latest.areas),
    changes: records(base.changes, draft.changes, latest.changes),
    bugs: records(base.bugs, draft.bugs, latest.bugs),
    dismissed: [...new Set([...latest.dismissed, ...draft.dismissed])],
  };
  return { map, conflicts };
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

export function busyTarget(
  change: MapChange,
  all: readonly Progress[],
  rows: readonly ProjectSessionRow[],
) {
  if (change.waitFor) return;
  if (change.worktree) {
    const row = rows.find(
      (r) => r.worktreeId === change.worktree && ["run", "wait"].includes(r.status.lump),
    );
    if (row) return { title: row.title, target: row.worktree, after: null };
    return;
  }
  const other = all.find(
    (p) =>
      p.change.id !== change.id &&
      p.active &&
      p.change.worktree &&
      p.change.features.some((f) => change.features.includes(f)) &&
      p.linked.some(
        (r) => r.worktreeId === p.change.worktree && ["run", "wait"].includes(r.status.lump),
      ),
  );
  if (other)
    return {
      title: other.change.title,
      target: other.linked.find((r) => r.worktreeId === other.change.worktree)?.worktree,
      after: other.change.id,
    };
}

// A change's worktree label follows its latest session, including the check itself.
// Feature checks instead target a release or branch, independent of the check worktree.
export function checkTargetChanged(
  subject: MapChange | MapFeature,
  targetName: string | undefined,
  session: ProjectSessionRow | undefined,
) {
  const request = subject.checks?.at(-1);
  if (!request) return false;
  if ("worktree" in subject && request.session)
    return !session || session.id !== request.session || session.worktreeId !== subject.worktree;
  return !!request.target && request.target !== targetName;
}

export function checkRevisionIssue(
  current: boolean,
  files: { count: number; more: boolean } | undefined,
) {
  if (current) return null;
  if (!files || files.more) return "The current files cannot be confirmed.";
  return files.count === 0 ? null : "The worktree files changed.";
}
