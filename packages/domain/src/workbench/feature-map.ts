import { Schema } from "effect";

import type { InferenceLogin } from "../inference.ts";
import { ProofRunLog, ProofVideoChapter } from "./proof-artifact.ts";

export const FEATURE_MAP_SAVE_TOOL = "feature_map_save";
export const FEATURE_MAP_ARCHITECTURE_TOOL = "feature_map_set_architecture";
export const FEATURE_MAP_FINISH_TOOL = "feature_map_finish";
export const FEATURE_MAP_READING_TOOL = "feature_map_reading";
export const FEATURE_MAP_ASK_TOOL = "feature_map_ask";
export const FEATURE_MAP_OUTLINE_TOOL = "feature_map_propose_outline";
export const FEATURE_MAP_API_TOOL = "feature_map_set_api";
export const FEATURE_MAP_QUERIES_TOOL = "feature_map_set_queries";

const name = Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(240));
const text = Schema.String.check(Schema.isMaxLength(24000));
const id = Schema.String.check(Schema.isUUID());
const ids = Schema.Array(id);
const timestamp = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
/**
 * The agents a feature map starts sessions on: each runs as a conversation with Mend's MCP tools
 * (`feature_map_save`, the proof tools). Codex first, the default where one is picked for you.
 */
export const FEATURE_MAP_HARNESSES = ["codex", "claude", "antigravity"] as const;
export const FeatureMapHarness = Schema.Literals(FEATURE_MAP_HARNESSES);

/**
 * The login a feature update runs on: the first ready one, in the feature map's order. Antigravity
 * only where the platform runs inference on it (`SealantIdentity.inferenceAntigravity`).
 */
export const featureUpdateLogin = (
  ready: (login: InferenceLogin) => boolean,
  inferenceAntigravity: boolean,
): InferenceLogin | null =>
  FEATURE_MAP_HARNESSES.find(
    (login) => (login !== "antigravity" || inferenceAntigravity) && ready(login),
  ) ?? null;
export type FeatureMapHarness = typeof FeatureMapHarness.Type;
const FileRef = Schema.Struct({
  id,
  name,
  type: Schema.Literals([
    "image/png",
    "image/jpeg",
    "image/webp",
    "video/mp4",
    "video/webm",
    "text/plain",
  ]),
  data: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9+/]+={0,2}$/), Schema.isMaxLength(16_777_216)),
  ),
});
export type MapFile = typeof FileRef.Type;
const files = Schema.optionalKey(Schema.Array(FileRef).check(Schema.isMaxLength(8)));
const Assignment = Schema.Struct({
  id,
  name,
  harness: FeatureMapHarness,
  model: Schema.String,
  prompt: text,
});
const Stage = Schema.Struct({
  id,
  name,
  gate: Schema.optionalKey(Schema.Literals(["manual", "automatic", "check"])),
  sessions: Schema.Array(Assignment).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
});
const Review = Schema.Struct({
  checkpoint: name,
  step: Schema.Int,
  session: name,
  at: timestamp,
  by: name,
  verdict: Schema.Literals(["Passed", "Failed", "Incomplete"]),
  note: name,
  bugs: ids,
});
export type MapReview = typeof Review.Type;
const Context = Schema.Struct({ environment: name, configuration: name });
export type CheckContext = typeof Context.Type;
const Check = Schema.Struct({
  context: Schema.optionalKey(Context),
  service: Schema.optionalKey(name),
  key: id,
  session: Schema.NullOr(name),
  at: timestamp,
  target: Schema.optionalKey(name),
  step: Schema.optionalKey(Schema.Int),
  reports: Schema.optionalKey(ids),
  review: Schema.optionalKey(Review),
  runLog: Schema.optionalKey(ProofRunLog),
  chapters: Schema.optionalKey(Schema.Array(ProofVideoChapter).check(Schema.isMaxLength(20))),
});
const commit = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));
/**
 * The commit one of the project's repositories was read at. `name` is what files saved beside it
 * call the repository; `repository` still finds it once it is renamed.
 */
export const RepositoryCommit = Schema.Struct({ repository: name, name, commit });
export type RepositoryCommit = typeof RepositoryCommit.Type;
/**
 * What was read, and where: `commit` in the first repository, and `commits` in each, in the
 * project's order. `commits` is absent when the worktree was one repository.
 */
const readAt = {
  commit,
  commits: Schema.optionalKey(Schema.Array(RepositoryCommit)),
};
export const ReadAt = Schema.Struct(readAt);
export type ReadAt = typeof ReadAt.Type;
const references = Schema.Array(name).check(Schema.isMaxLength(20));
export const FeatureSpec = Schema.Struct({
  title: name,
  path: name,
});
export type FeatureSpec = typeof FeatureSpec.Type;
export const FeatureKind = Schema.Literals(["ui", "api", "worker", "cli", "library"]);
export type FeatureKind = typeof FeatureKind.Type;
export const ExternalIssueSource = Schema.Literals(["linear", "jira", "github", "manual"]);
export type ExternalIssueSource = typeof ExternalIssueSource.Type;
export const ExternalIssue = Schema.Struct({
  source: ExternalIssueSource,
  key: name,
  title: Schema.optionalKey(name),
  url: Schema.optionalKey(name),
  state: Schema.optionalKey(name),
});
export type ExternalIssue = typeof ExternalIssue.Type;
const specsList = Schema.optionalKey(Schema.Array(FeatureSpec).check(Schema.isMaxLength(10)));
const externalIssuesList = Schema.optionalKey(
  Schema.Array(ExternalIssue).check(Schema.isMaxLength(20)),
);
const nonNegInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export const FeatureFlowStep = Schema.Struct({
  id: name,
  order: nonNegInt,
  title: name,
  subtitle: Schema.optionalKey(name),
  file: Schema.optionalKey(name),
  line: Schema.optionalKey(nonNegInt),
  symbol: Schema.optionalKey(name),
  test: Schema.optionalKey(name),
  walkthroughAtMs: Schema.optionalKey(nonNegInt),
});
export type FeatureFlowStep = typeof FeatureFlowStep.Type;
export const FeatureFlowBranch = Schema.Struct({
  fromStepId: name,
  condition: name,
  title: name,
  subtitle: Schema.optionalKey(name),
});
export type FeatureFlowBranch = typeof FeatureFlowBranch.Type;
export const FeatureFlow = Schema.Struct({
  id: name,
  title: name,
  entry: Schema.optionalKey(name),
  steps: Schema.Array(FeatureFlowStep).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
  branches: Schema.optionalKey(Schema.Array(FeatureFlowBranch).check(Schema.isMaxLength(10))),
});
export type FeatureFlow = typeof FeatureFlow.Type;
export const FeatureStateNode = Schema.Struct({
  id: name,
  label: name,
  note: Schema.optionalKey(name),
  terminal: Schema.optionalKey(Schema.Boolean),
});
export type FeatureStateNode = typeof FeatureStateNode.Type;
export const FeatureStateTransition = Schema.Struct({
  from: name,
  to: name,
  trigger: name,
  guard: Schema.optionalKey(name),
  file: Schema.optionalKey(name),
  line: Schema.optionalKey(nonNegInt),
  symbol: Schema.optionalKey(name),
});
export type FeatureStateTransition = typeof FeatureStateTransition.Type;
export const FeatureStateMachine = Schema.Struct({
  id: name,
  title: name,
  resourceField: Schema.optionalKey(name),
  sourceFile: name,
  states: Schema.Array(FeatureStateNode).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  transitions: Schema.Array(FeatureStateTransition).check(Schema.isMaxLength(32)),
});
export type FeatureStateMachine = typeof FeatureStateMachine.Type;
export const FeatureDbColumn = Schema.Struct({
  name,
  type: name,
  pk: Schema.optionalKey(Schema.Boolean),
  fk: Schema.optionalKey(Schema.Boolean),
  fkTarget: Schema.optionalKey(name),
});
export type FeatureDbColumn = typeof FeatureDbColumn.Type;
export const FeatureDbTable = Schema.Struct({
  name,
  columns: Schema.Array(FeatureDbColumn).check(Schema.isMinLength(1), Schema.isMaxLength(30)),
  indexes: Schema.optionalKey(Schema.Array(name).check(Schema.isMaxLength(12))),
});
export type FeatureDbTable = typeof FeatureDbTable.Type;
export const FeatureDbQuery = Schema.Struct({
  name,
  file: name,
  line: Schema.optionalKey(nonNegInt),
  tables: Schema.Array(name).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
  access: name,
  indexUsed: Schema.optionalKey(name),
  ownerFeatureId: Schema.optionalKey(id),
});
export type FeatureDbQuery = typeof FeatureDbQuery.Type;
export const FeatureDbSchema = Schema.Struct({
  engine: Schema.optionalKey(name),
  schemaFile: name,
  tables: Schema.Array(FeatureDbTable).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
  queries: Schema.Array(FeatureDbQuery).check(Schema.isMaxLength(24)),
});
export type FeatureDbSchema = typeof FeatureDbSchema.Type;
export const FeatureArchitecture = Schema.Struct({
  ...readAt,
  session: id,
  updatedAt: timestamp,
  flows: Schema.optionalKey(Schema.Array(FeatureFlow).check(Schema.isMaxLength(6))),
  stateMachines: Schema.optionalKey(Schema.Array(FeatureStateMachine).check(Schema.isMaxLength(4))),
  schema: Schema.optionalKey(FeatureDbSchema),
});
export type FeatureArchitecture = typeof FeatureArchitecture.Type;
export const ArchitectureScan = Schema.Struct({
  key: id,
  owner: name,
  branch: name,
  harness: FeatureMapHarness,
  session: Schema.NullOr(id),
});
export type ArchitectureScan = typeof ArchitectureScan.Type;
export const FeatureEvidence = Schema.Struct({
  files: references.check(Schema.isMinLength(1)),
  routes: references,
  services: references,
  verify: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
  specs: specsList,
  kind: Schema.optionalKey(FeatureKind),
  runtimeNote: Schema.optionalKey(name),
});
const Feature = Schema.Struct({
  evidence: Schema.optionalKey(
    Schema.Struct({ ...FeatureEvidence.fields, ...readAt, session: id }),
  ),
  specs: specsList,
  kind: Schema.optionalKey(FeatureKind),
  runtimeNote: Schema.optionalKey(name),
  externalIssues: externalIssuesList,
  architecture: Schema.optionalKey(FeatureArchitecture),
  architectureScan: Schema.optionalKey(Schema.NullOr(ArchitectureScan)),
  id,
  name,
  description: text,
  area: Schema.NullOr(id),
  requires: ids,
  release: Schema.String,
  checks: Schema.optionalKey(Schema.Array(Check)),
  archived: Schema.optionalKey(Schema.Boolean),
  /** The project's own repositories it is in, by id; absent in a project of one. */
  repositories: Schema.optionalKey(Schema.Array(name)),
  /** Other Mend projects a person linked it to, by id. */
  relatedProjects: Schema.optionalKey(Schema.Array(name)),
  source: Schema.NullOr(name),
  updatedAt: timestamp,
  workflow: Schema.optionalKey(Schema.NullOr(Schema.Array(Stage).check(Schema.isMinLength(1)))),
  preset: Schema.Literals(["Single session", "Build", "Quick fix"]),
});
const Change = Schema.Struct({
  id,
  title: name,
  goal: text.check(Schema.isMinLength(1)),
  files,
  model: Schema.optionalKey(Schema.String),
  waitFor: Schema.optionalKey(Schema.NullOr(id)),
  run: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        id,
        owner: name,
        step: Schema.Int,
        slot: Schema.Int,
        waitForIdle: Schema.optionalKey(Schema.Boolean),
        cancel: Schema.optionalKey(Schema.Boolean),
        retry: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  ),
  launchError: Schema.optionalKey(Schema.NullOr(text)),
  paused: Schema.optionalKey(Schema.Boolean),
  expiryHours: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  features: ids,
  updatedAt: timestamp,
  worktree: Schema.NullOr(name),
  steps: Schema.Array(Stage),
  checks: Schema.optionalKey(Schema.Array(Check)),
  externalIssues: externalIssuesList,
  attempts: Schema.Array(
    Schema.Struct({
      key: id,
      step: Schema.Int,
      slot: Schema.Int,
      session: Schema.NullOr(name),
      verified: Schema.optionalKey(Schema.Boolean),
      accepted: Schema.optionalKey(Schema.Boolean),
      failed: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});
const BugEvent = Schema.Struct({
  state: Schema.Literals(["Reported", "Fixed", "Reopened", "Dismissed", "Won’t fix", "Duplicate"]),
  at: timestamp,
  by: name,
  note: text,
  duplicate: Schema.NullOr(id),
});
const Bug = Schema.Struct({
  editedAt: Schema.optionalKey(timestamp),
  id,
  title: name,
  description: text.check(Schema.isMinLength(1)),
  severity: Schema.Literals(["High", "Normal", "Low"]),
  target: Schema.String,
  reproduction: text,
  files,
  session: Schema.optionalKey(Schema.NullOr(name)),
  autoClose: Schema.optionalKey(Schema.Boolean),
  features: ids,
  cause: Schema.NullOr(id),
  fixes: ids,
  history: Schema.Array(BugEvent).check(Schema.isMinLength(1)),
});

export type MapFeature = typeof Feature.Type;
export type MapChange = typeof Change.Type;
export type MapBug = typeof Bug.Type;
export type MapStep = typeof Stage.Type;
export type MapAssignment = typeof Assignment.Type;

const Area = Schema.Struct({ id, name });

/** An API surface the map catalogues: linked to the repository's own spec, or generated from code. */
export const CharterApi = Schema.Struct({
  kind: Schema.Literals(["openapi", "trpc", "graphql", "grpc", "routes"]),
  source: name,
  mode: Schema.Literals(["link", "generate"]),
});
export type CharterApi = typeof CharterApi.Type;
const charterApis = Schema.Array(CharterApi).check(Schema.isMaxLength(20));
export const CharterSentry = Schema.Struct({ projects: references, environment: name });
/** One question a person settled, in the words it was asked and answered with. */
export const CharterAnswer = Schema.Struct({
  topic: name,
  question: text,
  answer: text,
  /** They took the answer Mend recommended, or skipped the question and left it to Mend. */
  recommended: Schema.Boolean,
});
export type CharterAnswer = typeof CharterAnswer.Type;
/**
 * How the people of this project want its map organised, settled in the interview Generate feature
 * map holds (ADR 0033). An update follows it instead of asking again.
 */
export const Charter = Schema.Struct({
  settledAt: timestamp,
  /** When a person last changed it by hand; absent when nobody has. */
  editedAt: Schema.optionalKey(timestamp),
  session: id,
  /** Absent until the slicing question or the outline is answered. */
  slicing: Schema.optionalKey(
    Schema.Struct({
      kind: name,
      description: text,
      areas: Schema.Array(name).check(Schema.isMaxLength(40)),
    }),
  ),
  scope: Schema.Struct({ include: references, exclude: references }),
  featureSize: text,
  apis: charterApis,
  queries: Schema.Struct({ engines: references, exclude: references }),
  sentry: Schema.optionalKey(CharterSentry),
  answers: Schema.Array(CharterAnswer).check(Schema.isMaxLength(24)),
});
export type Charter = typeof Charter.Type;

/** The parts of a charter a person changes by hand. */
export const CharterEdit = Schema.Struct({
  slicing: Charter.fields.slicing,
  scope: Charter.fields.scope,
  featureSize: Charter.fields.featureSize,
  apis: Charter.fields.apis,
  queries: Charter.fields.queries,
  sentry: Charter.fields.sentry,
  answers: Charter.fields.answers,
});
export type CharterEdit = typeof CharterEdit.Type;

/** The questions one interview may ask. Every one can be skipped. */
export const FEATURE_MAP_QUESTION_LIMIT = 6;

/** The topics the charter has a place of its own for; any other topic is kept as its answer. */
export const CHARTER_TOPICS = [
  "Scope",
  "Slicing",
  "Feature size",
  "APIs",
  "Queries",
  "Sentry",
] as const;
export type CharterTopic = (typeof CHARTER_TOPICS)[number];

/** What the agent proposes to map, and a person edits, before anything deep runs. */
const OutlineFeature = Schema.Struct({ id, name, summary: Schema.optionalKey(name) });
const OutlineArea = Schema.Struct({
  id,
  name,
  features: Schema.Array(OutlineFeature).check(Schema.isMaxLength(80)),
});
export const Outline = Schema.Struct({
  areas: Schema.Array(OutlineArea).check(Schema.isMinLength(1), Schema.isMaxLength(40)),
});
export type Outline = typeof Outline.Type;
export type OutlineArea = typeof OutlineArea.Type;
export type OutlineFeature = typeof OutlineFeature.Type;

/** What the agent reads before it asks anything, as it reports it. */
export const DiscoveryReading = Schema.Struct({
  sources: Schema.Array(
    Schema.Struct({
      name,
      status: Schema.Literals(["next", "reading", "done"]),
      summary: Schema.optionalKey(name),
    }),
  ).check(Schema.isMaxLength(16)),
  /** The apps, packages and services found so far. */
  found: Schema.Array(Schema.Struct({ path: name, kind: Schema.optionalKey(name) })).check(
    Schema.isMaxLength(60),
  ),
});
export type DiscoveryReading = typeof DiscoveryReading.Type;

export const DISCOVERY_PHASES = [
  "reading",
  "questions",
  "outline",
  "mapping",
  "architecture",
] as const;

/**
 * How much the APIs and Queries views hold. The specs and queries themselves are read through
 * their own routes: every viewer of the map polls this document, so it keeps only the counts.
 */
export const FeatureCatalogueCounts = Schema.Struct({
  /** Where the latest of them were read. */
  ...readAt,
  operations: nonNegInt,
  queries: nonNegInt,
  tables: nonNegInt,
});
export type FeatureCatalogueCounts = typeof FeatureCatalogueCounts.Type;

const PreviousFeatureMap = Schema.Struct({
  at: timestamp,
  reviewedCommit: Schema.optionalKey(commit),
  /** The commit the map holds of each repository, when the project has several. */
  reviewedCommits: readAt.commits,
  charter: Schema.optionalKey(Charter),
  areas: Schema.Array(Area),
  features: Schema.Array(Feature),
});
export type PreviousFeatureMap = typeof PreviousFeatureMap.Type;

const unique = (values: readonly string[]) => new Set(values).size === values.length;
const FeatureMapData = Schema.Struct({
  reviewedCommit: Schema.optionalKey(commit),
  /** The commit the map holds of each repository, when the project has several. */
  reviewedCommits: readAt.commits,
  discovery: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        key: id,
        owner: name,
        branch: name,
        harness: FeatureMapHarness,
        session: Schema.NullOr(id),
        mode: Schema.optionalKey(Schema.Literals(["replace", "update"])),
        phase: Schema.optionalKey(Schema.Literals(DISCOVERY_PHASES)),
        reading: Schema.optionalKey(DiscoveryReading),
        /** The proposed areas and features, until the first features are saved. */
        outline: Schema.optionalKey(Outline),
        /** The charter this interview started from, put back when it is cancelled; null for none. */
        previousCharter: Schema.optionalKey(Schema.NullOr(Charter)),
        mappedCount: Schema.optionalKey(nonNegInt),
        archDone: Schema.optionalKey(nonNegInt),
        archTotal: Schema.optionalKey(nonNegInt),
        archCompletedIds: Schema.optionalKey(ids),
        summary: Schema.optionalKey(text),
      }),
    ),
  ),
  previousMap: Schema.optionalKey(Schema.NullOr(PreviousFeatureMap)),
  charter: Schema.optionalKey(Charter),
  catalogue: Schema.optionalKey(FeatureCatalogueCounts),
  areas: Schema.Array(Area),
  features: Schema.Array(Feature),
  // Reserve display numbers for removed plans without keeping the contents of the plan.
  changeOrder: Schema.optionalKey(ids),
  changes: Schema.Array(Change),
  bugs: Schema.Array(Bug),
  dismissed: Schema.Array(name),
  defaultModel: Schema.optionalKey(Schema.String),
});

/** Every relationship is local to this project. A worktree has only one reviewable change. */
export const FeatureMap = FeatureMapData.check(
  Schema.makeFilter((map) => {
    const areas = new Set(map.areas.map((a) => a.id));
    const features = new Set(map.features.map((f) => f.id));
    const changes = new Set(map.changes.map((c) => c.id));
    const bugs = new Map(map.bugs.map((b) => [b.id, b]));
    const valid = (values: readonly string[], set: Set<string>) =>
      unique(values) && values.every((v) => set.has(v));
    if (
      !unique(
        [...map.areas, ...map.features, ...map.changes, ...map.bugs].map((item) => item.id),
      ) ||
      !unique(map.changeOrder ?? []) ||
      !unique(map.areas.map((a) => a.name.toLowerCase())) ||
      !unique(map.changes.flatMap((c) => (c.worktree === null ? [] : [c.worktree]))) ||
      !unique(map.changes.flatMap((c) => c.attempts.map((a) => a.key)))
    )
      return false;
    for (const f of map.features)
      if (
        (f.area !== null && !areas.has(f.area)) ||
        f.requires.includes(f.id) ||
        !valid(f.requires, features)
      )
        return false;
    for (const c of map.changes) {
      const queued = new Set([c.id]);
      let dependency = c.waitFor;
      while (dependency) {
        if (!changes.has(dependency) || queued.has(dependency)) return false;
        queued.add(dependency);
        dependency = map.changes.find((ch) => ch.id === dependency)?.waitFor;
      }
      if (c.run && (c.run.step < 0 || c.run.slot < 0 || !c.steps[c.run.step]?.sessions[c.run.slot]))
        return false;
      if (
        !valid(c.features, features) ||
        c.attempts.some(
          (a) =>
            a.step < 0 ||
            a.slot < 0 ||
            a.step >= c.steps.length ||
            a.slot >= (c.steps[a.step]?.sessions.length ?? 0),
        )
      )
        return false;
    }
    for (const b of map.bugs) {
      if (
        !valid(b.features, features) ||
        !valid(b.fixes, changes) ||
        (b.cause !== null && !changes.has(b.cause))
      )
        return false;
      const visited = new Set([b.id]);
      let event = b.history.at(-1);
      while (event?.state === "Duplicate") {
        if (!event.duplicate || visited.has(event.duplicate) || !bugs.has(event.duplicate))
          return false;
        visited.add(event.duplicate);
        event = bugs.get(event.duplicate)?.history.at(-1);
      }
    }
    return true;
  }),
);
export type FeatureMap = typeof FeatureMap.Type;
export const FeatureMapSnapshot = Schema.Struct({
  context: Schema.optionalKey(Context),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  map: FeatureMap,
});
export type FeatureMapSnapshot = typeof FeatureMapSnapshot.Type;
export const emptyFeatureMap: FeatureMap = {
  areas: [],
  features: [],
  bugs: [],
  changes: [],
  dismissed: [],
};

export function instructions(goal: string, s: MapStep, index: number) {
  const a = s.sessions[index];
  const role =
    s.sessions.length === 1
      ? ""
      : index === 0
        ? "Coordinate these sessions in this worktree: " +
          s.sessions
            .slice(1)
            .map((r) => r.name)
            .join(", ") +
          "."
        : "Work with " + s.sessions[0]?.name + " in the same worktree.";
  return (
    a?.prompt.trim() ||
    [goal, s.name === "Session" ? "" : "Step: " + s.name + ". Your task: " + a?.name + ".", role]
      .filter(Boolean)
      .join("\n\n")
  );
}

/** File bytes travel only with a new submission, never in the map polled by viewers. */
export function splitMapFiles(map: FeatureMap) {
  const uploads: Record<string, string> = {};
  function clean<T extends MapChange | MapBug>(entry: T) {
    if (!entry.files?.some((f) => f.data)) return entry;
    return {
      ...entry,
      files: entry.files.map(({ id: key, name: title, type, data }) => {
        if (data) uploads[key] = data;
        return { id: key, name: title, type };
      }),
    };
  }
  return {
    document: { ...map, bugs: map.bugs.map(clean), changes: map.changes.map(clean) },
    uploads,
  };
}

export function isUnstartedPlan(change: MapChange) {
  return (
    !change.run &&
    !change.worktree &&
    !change.attempts.length &&
    !change.checks?.length &&
    change.steps.length > 0
  );
}

/** A previous check stays in history when its inputs can no longer be proved current. */
export function checkContextIssue(
  check: typeof Check.Type,
  context: CheckContext | undefined,
  bugs: readonly MapBug[],
) {
  if (!check.context || !context) return "The original environment cannot be confirmed.";
  if (check.context.environment !== context.environment) return "The project environment changed.";
  if (check.context.configuration !== context.configuration)
    return "The project configuration changed.";
  if (bugs.some((b) => check.reports?.includes(b.id) && (b.editedAt ?? 0) > check.at))
    return "A bug reproduction changed.";
  return null;
}
