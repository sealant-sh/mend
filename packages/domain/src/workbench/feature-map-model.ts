import {
  isUnstartedPlan,
  type ExternalIssue,
  type FeatureKind,
  type FeatureMap,
  type FeatureSpec,
  type MapBug,
  type MapChange,
  type MapFeature,
} from "./feature-map.ts";

/** Project facts both clients can show, without either client's navigation or presentation types. */
export interface MapSession {
  readonly id: string;
  readonly worktreeId: string;
  readonly worktree: string;
  readonly title: string;
  readonly updatedAt: Date;
  readonly agent: string;
  readonly status: {
    readonly word: string;
    readonly lump: "run" | "wait" | "done" | "fail" | "stop" | "idle";
  };
}

export interface MapWorktree {
  readonly worktreeId: string;
  readonly openComments: number;
  readonly pullRequest: {
    readonly number: number;
    readonly url: string;
    readonly state: string;
    readonly title?: string | null;
  } | null;
  /** One for each repository that has one; absent from a server that knows only the first's. */
  readonly pullRequests?: ReadonlyArray<{
    readonly repository: string | null;
    readonly number: number;
    readonly url: string;
    readonly state: string;
  }>;
}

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
export const rowsFor = <R extends MapSession>(change: MapChange, rows: readonly R[]) =>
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
export function progress<R extends MapSession>(c: MapChange, rows: readonly R[]) {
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
export const bugState = (bug: MapBug, all: readonly Progress[]) =>
  isOpen(bug) && all.some((p) => p.active && bug.fixes.includes(p.change.id))
    ? "In progress"
    : bug.history.at(-1)?.state;
export const sortChanges = (a: Progress, b: Progress) =>
  a.rank - b.rank || b.updatedAt - a.updatedAt || a.change.id.localeCompare(b.change.id);
export function createsCycle(
  map: { readonly features: readonly Pick<MapFeature, "id" | "requires">[] },
  from: string,
  to: string,
) {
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

export function busyTarget(
  change: MapChange,
  all: readonly Progress[],
  rows: readonly MapSession[],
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
  rows: readonly MapSession[],
  worktrees: readonly MapWorktree[],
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
    if (!rows.some((r) => r.worktreeId === w.worktreeId)) return [];
    const landed = w.pullRequests?.length
      ? w.pullRequests
      : w.pullRequest
        ? [{ repository: null, ...w.pullRequest }]
        : [];
    return landed.map((pr) => ({
      label: (pr.repository === null ? "" : pr.repository + " ") + "#" + pr.number,
      target: { kind: "pr", url: pr.url },
      text: JSON.stringify({
        state: pr.state,
        title: pr.url === w.pullRequest?.url ? w.pullRequest.title : undefined,
        openComments: w.openComments,
        changes: linked
          .filter((p) => p.linked.some((s) => s.worktreeId === w.worktreeId))
          .map((p) => shortId(map, p.change)),
      }),
    }));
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

// A change's worktree label follows its latest session, including the check itself.
// Feature checks instead target a release or branch, independent of the check worktree.
export function checkTargetChanged(
  subject: MapChange | MapFeature,
  targetName: string | undefined,
  session: MapSession | undefined,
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

export interface CheckSnapshot {
  readonly id: string;
  readonly worktreeId: string;
  readonly sessionId: string | null;
  readonly trigger: string;
  readonly unconfirmed?: unknown;
}

/** The check turn can close with one more checkpoint after capture. Only that pair can match. */
export function closingCheckRange(
  session: string | null | undefined,
  captured: string | undefined,
  previous: CheckSnapshot | undefined,
  current: CheckSnapshot | undefined,
) {
  return session &&
    captured &&
    previous &&
    current &&
    current.trigger === "turn-boundary" &&
    current.worktreeId === previous.worktreeId &&
    current.sessionId === session &&
    previous.sessionId === session &&
    previous.id === captured &&
    !previous.unconfirmed &&
    !current.unconfirmed
    ? { id: current.worktreeId, from: captured, to: current.id }
    : undefined;
}

export interface FeatureWorkContext<R extends MapSession = MapSession> {
  readonly activeChanges: readonly Progress<R>[];
  readonly upstreamActive: readonly {
    readonly feature: MapFeature;
    readonly progress: Progress<R>;
    readonly changeId: string;
  }[];
  readonly downstreamFeatures: readonly MapFeature[];
  readonly waitingDownstream: readonly MapFeature[];
  readonly blockedBy: readonly { readonly change: MapChange; readonly changeId: string }[];
  readonly blocking: readonly { readonly change: MapChange; readonly changeId: string }[];
}

export type Progress<R extends MapSession = MapSession> = ReturnType<typeof progress<R>>;

const isLiveProgress = <R extends MapSession>(p: Progress<R>) =>
  p.active || p.state === "Waiting on you" || p.state === "Failed";

/**
 * Derive live work context across a feature's dependency neighborhood and queued changes.
 * Pure over the current map snapshot and session progress; makes no network or AI calls.
 */
export function featureWorkContext<R extends MapSession>(
  map: FeatureMap,
  featureId: string,
  all: readonly Progress<R>[],
): FeatureWorkContext<R> {
  const feature = map.features.find((f) => f.id === featureId);
  const byId = new Map(map.features.map((f) => [f.id, f]));
  const featureChanges = all.filter((p) => p.change.features.includes(featureId));
  const activeChanges = featureChanges.filter(isLiveProgress);

  const upstreamActive: {
    feature: MapFeature;
    progress: Progress<R>;
    changeId: string;
  }[] = [];
  if (feature) {
    for (const reqId of feature.requires) {
      const reqFeature = byId.get(reqId);
      if (!reqFeature || reqFeature.archived) continue;
      for (const p of all) {
        if (p.change.features.includes(reqId) && isLiveProgress(p)) {
          upstreamActive.push({
            feature: reqFeature,
            progress: p,
            changeId: shortId(map, p.change),
          });
        }
      }
    }
  }

  const downstreamFeatures = map.features.filter(
    (f) => !f.archived && f.requires.includes(featureId),
  );
  const waitingDownstream = activeChanges.length > 0 ? downstreamFeatures : [];

  const featureChangeIds = new Set(featureChanges.map((p) => p.change.id));
  const blockedBy = featureChanges.flatMap((p) => {
    const waitId = p.change.waitFor;
    if (!waitId || featureChangeIds.has(waitId)) return [];
    const target = map.changes.find((c) => c.id === waitId);
    return target ? [{ change: target, changeId: shortId(map, target) }] : [];
  });
  const blocking = map.changes.flatMap((c) =>
    c.waitFor && featureChangeIds.has(c.waitFor) && !featureChangeIds.has(c.id)
      ? [{ change: c, changeId: shortId(map, c) }]
      : [],
  );

  return {
    activeChanges,
    upstreamActive,
    downstreamFeatures,
    waitingDownstream,
    blockedBy,
    blocking,
  };
}

/** Extract a concise plain-English summary line from a feature's Markdown description. */
export function featureSummary(description: string, maxLength = 220): string {
  const lines = description
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^[-*+]\s+\*\*|^\d+\.\s+\*\*|^#{1,6}\s+|^```/.test(line));
  const first = (lines[0] ?? "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[`*_~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (first.length <= maxLength) return first;
  return first.slice(0, maxLength - 1).trimEnd() + "…";
}

/** Generate up to 3 contextual follow-up prompts grounded in the feature's real state. */
export function contextualFeaturePrompts<R extends MapSession>(
  map: FeatureMap,
  feature: MapFeature,
  linked: readonly Progress<R>[],
  openBugs: readonly MapBug[],
  staleCheck: boolean,
): readonly string[] {
  const prompts: string[] = [];
  const primaryChange = linked.find((p) => p.active || p.state === "Waiting on you") ?? linked[0];
  const primaryBug = openBugs[0];
  if (staleCheck) prompts.push("What changed since the last live check?");
  if (primaryBug && primaryChange) {
    prompts.push(
      `Why does ${shortId(map, primaryBug)} stay open while ${shortId(map, primaryChange.change)} is in ${primaryChange.state.toLowerCase()}?`,
    );
  } else if (primaryBug) {
    prompts.push(`What is blocking ${shortId(map, primaryBug)}?`);
  } else if (primaryChange) {
    prompts.push(`What needs my attention in ${shortId(map, primaryChange.change)}?`);
  }
  if (feature.requires.length > 0 && prompts.length < 3) {
    prompts.push("Are any upstream dependencies affecting this feature?");
  }
  for (const fallback of ["What needs my attention?", "What was last verified?"]) {
    if (prompts.length >= 3) break;
    if (!prompts.includes(fallback)) prompts.push(fallback);
  }
  return prompts.slice(0, 3);
}

const FEATURE_KIND_LABEL: Record<FeatureKind, string> = {
  ui: "UI",
  api: "API",
  worker: "Worker",
  cli: "CLI",
  library: "Library",
};

/** Effective runtime kind for a feature (explicit field wins over discovered evidence). */
export function featureKind(
  feature: Pick<MapFeature, "kind" | "evidence">,
): FeatureKind | undefined {
  return feature.kind ?? feature.evidence?.kind;
}

/** Concise runtime label for metadata lines and Quick-peek cards (omits generic "UI"). */
export function featureRuntimeLabel(
  feature: Pick<MapFeature, "kind" | "runtimeNote" | "evidence">,
): string | null {
  const note = feature.runtimeNote?.trim() || feature.evidence?.runtimeNote?.trim();
  if (note) return note;
  const kind = featureKind(feature);
  if (!kind || kind === "ui") return null;
  return FEATURE_KIND_LABEL[kind];
}

/** Merge manual and discovered specs for a feature, deduplicated by path. */
export function featureSpecs(
  feature: Pick<MapFeature, "specs" | "evidence">,
): readonly FeatureSpec[] {
  const seen = new Set<string>();
  const out: FeatureSpec[] = [];
  for (const spec of [...(feature.specs ?? []), ...(feature.evidence?.specs ?? [])]) {
    const key = spec.path.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ title: spec.title.trim() || spec.path.trim(), path: spec.path.trim() });
  }
  return out;
}

const IGNORED_LINEAR_PREFIXES = new Set([
  "UTF",
  "HTTP",
  "HTTPS",
  "SHA",
  "MD",
  "AES",
  "RSA",
  "ISO",
  "RFC",
  "ES",
  "ECMA",
  "CSS",
  "HTML",
  "TLS",
  "SSL",
  "SSH",
  "JWT",
  "SQL",
  "API",
  "URL",
  "URI",
  "CPU",
  "GPU",
  "RAM",
  "CSV",
  "PDF",
  "PNG",
  "JPG",
  "MP",
  "UTC",
  "GMT",
  "NODE",
  "V",
]);

function githubRepoUrl(originUrl: string | null | undefined): string | null {
  if (!originUrl) return null;
  const m = originUrl.match(/github\.com[:/]([^/\s]+\/[^/\s.]+?)(?:\.git)?$/i);
  return m?.[1] ? `https://github.com/${m[1]}` : null;
}

/**
 * Deterministically extract Linear (`TEAM-123`) and GitHub (`#456` / issue URL) references
 * from linked PR titles, URLs, branch names, or change goals.
 */
export function extractExternalIssues(
  texts: readonly string[],
  options?: {
    readonly originUrl?: string | null | undefined;
    readonly excludeGithubNumbers?: ReadonlySet<number> | undefined;
  },
): readonly ExternalIssue[] {
  const repoBase = githubRepoUrl(options?.originUrl);
  const excludePrs = options?.excludeGithubNumbers;
  const byId = new Map<string, ExternalIssue>();
  const record = (item: ExternalIssue) => {
    const id = `${item.source}:${item.key.toLowerCase()}`;
    const prev = byId.get(id);
    if (!prev) {
      byId.set(id, item);
      return;
    }
    if (!prev.url && item.url) {
      byId.set(id, { ...prev, url: item.url });
    }
  };

  for (const raw of texts) {
    if (!raw) continue;

    for (const match of raw.matchAll(
      /https?:\/\/linear\.app\/[^\s/]+\/issue\/([A-Z][A-Z0-9]{1,9}-\d+)(?:\/[^\s)\]]*)?/gi,
    )) {
      const key = match[1]?.toUpperCase();
      if (key) record({ source: "linear", key, url: match[0] });
    }

    for (const match of raw.matchAll(
      /https?:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/issues\/(\d+)/gi,
    )) {
      const num = Number(match[2]);
      if (Number.isFinite(num)) record({ source: "github", key: `#${num}`, url: match[0] });
    }

    for (const match of raw.matchAll(/\b([A-Z]{2,10})-(\d{1,6})\b/g)) {
      const prefix = match[1];
      const num = match[2];
      if (!prefix || !num || IGNORED_LINEAR_PREFIXES.has(prefix)) continue;
      record({ source: "linear", key: `${prefix}-${num}` });
    }

    for (const match of raw.matchAll(/(?:^|[\s([,:])#(\d{1,6})\b/g)) {
      const num = Number(match[1]);
      if (!Number.isFinite(num) || num <= 0 || excludePrs?.has(num)) continue;
      record({
        source: "github",
        key: `#${num}`,
        ...(repoBase ? { url: `${repoBase}/issues/${num}` } : {}),
      });
    }
  }

  return [...byId.values()];
}

/** Merge manually attached external issues with auto-extracted ones, preserving richer metadata. */
export function mergeExternalIssues(
  manual: readonly ExternalIssue[] | undefined,
  extracted: readonly ExternalIssue[],
): readonly ExternalIssue[] {
  const byId = new Map<string, ExternalIssue>();
  for (const item of extracted) {
    const id = `${item.source}:${item.key.trim().toLowerCase()}`;
    if (!byId.has(id)) byId.set(id, item);
  }
  for (const item of manual ?? []) {
    const key = item.key.trim();
    if (!key) continue;
    const id = `${item.source}:${key.toLowerCase()}`;
    const existing = byId.get(id);
    byId.set(id, {
      source: item.source,
      key,
      ...(item.title ? { title: item.title } : existing?.title ? { title: existing.title } : {}),
      ...(item.url ? { url: item.url } : existing?.url ? { url: existing.url } : {}),
      ...(item.state ? { state: item.state } : existing?.state ? { state: existing.state } : {}),
    });
  }
  return [...byId.values()];
}

export interface TouchedScope {
  readonly matched: readonly string[];
  readonly others: readonly string[];
  readonly summary: string;
}

function fileBasename(path: string): string {
  const parts = path.split("/");
  return parts.at(-1) || path;
}

function matchesEvidencePath(changed: string, evidence: string): boolean {
  const c = changed.replace(/^\.\//, "");
  const e = evidence.replace(/^\.\//, "").replace(/\/+$/, "");
  return c === e || c.startsWith(e + "/");
}

/** Intersect a change worktree's changed files against a feature's evidence files. */
export function touchedFeatureFiles(
  changedFiles: readonly string[],
  evidenceFiles: readonly string[] | undefined,
): TouchedScope | null {
  const uniqueChanged = [...new Set(changedFiles.map((f) => f.trim()).filter(Boolean))];
  if (!uniqueChanged.length) return null;
  const evidence = evidenceFiles ?? [];
  const matched = evidence.length
    ? uniqueChanged.filter((file) => evidence.some((ev) => matchesEvidencePath(file, ev)))
    : [];
  const matchedSet = new Set(matched);
  const others = uniqueChanged.filter((file) => !matchedSet.has(file));

  const primary = matched.length ? matched : uniqueChanged;
  const shown = primary.slice(0, 2).map(fileBasename);
  const rest = primary.length - shown.length;
  let summary = "Touching " + shown.join(", ");
  if (rest > 0) summary += ` and ${rest} more`;
  if (matched.length > 0 && others.length > 0) {
    summary += ` (+${others.length} ${others.length === 1 ? "other file" : "other files"})`;
  }
  return { matched, others, summary };
}
