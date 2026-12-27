import { FeatureMap as MapSchema } from "@mend/domain/workbench";
import type {
  ExternalIssue,
  FeatureKind,
  FeatureMap,
  FeatureMapSnapshot,
  FeatureSpec,
  JiraIssue,
  LinearIssue,
  MapBug,
  MapChange,
  MapFeature,
  MapFile,
} from "@mend/domain/workbench";
import { Button } from "@mend/ui/components/ui/button";
import { Input } from "@mend/ui/components/ui/input";
import { NativeSelect } from "@mend/ui/components/ui/native-select";
import { Textarea } from "@mend/ui/components/ui/textarea";
import { useQuery, useQueries } from "@tanstack/react-query";
import { Link, useBlocker } from "@tanstack/react-router";
import { Schema } from "effect";
import { BoxIcon, BugIcon, GitBranchIcon, PlusIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { Overlay } from "#/components/projects/overlay";
import { agentLogin } from "#/lib/new-session";
import type { ProjectSessionRow } from "#/lib/project-sessions";
import { useTRPC } from "#/lib/trpc";

import { FilePicker } from "./attachments.tsx";
import {
  createsCycle,
  externalIssueFromJira,
  externalIssueFromLinear,
  jiraChangeGoal,
  linearChangeGoal,
  progress,
  suggestedLinks,
  isOpen,
  makeFeature,
  shortId,
  workflowFor,
  discover,
  uid,
} from "./model.ts";
import { Workflow } from "./workflow.tsx";

export type FeatureTab = "overview" | "flows" | "state" | "schema" | "apis" | "queries" | "code";
export type Destination = {
  feature?: string | undefined;
  tab?: FeatureTab | undefined;
  review?: boolean | undefined;
  change?: string | undefined;
  view?: "sessions" | undefined;
  bug?: string | undefined;
  history?: boolean | undefined;
  full?: boolean | undefined;
};
type Mode =
  | "New"
  | "New feature"
  | "New change"
  | "Edit bug"
  | "Report a bug"
  | "Manage areas"
  | "Dependencies"
  | "Review suggestions"
  | "Edit feature"
  | "Edit plan"
  | "Link existing change"
  | "Resolve bug"
  | "Link worktree";
export interface FormRequest {
  mode: Mode;
  feature?: string;
  features?: readonly string[];
  area?: string | null;
  bug?: string;
  change?: string;
  worktree?: string;
  linearIssue?: LinearIssue;
  jiraIssue?: JiraIssue;
}
export interface EditorProps {
  request: FormRequest;
  snapshot: FeatureMapSnapshot;
  project: string;
  storageKey: string;
  setups: readonly { id: string; name: string }[];
  linearIssues?: readonly LinearIssue[];
  jiraIssues?: readonly JiraIssue[];
  by: string;
  rows: readonly ProjectSessionRow[];
  error: string;
  busy: boolean;
  close: () => void;
  save: (map: FeatureMap, destination?: Destination, launch?: MapChange) => void;
}
function reportFeature(map: FeatureMap, id: string | undefined) {
  const affected = map.bugs.find((b) => b.id === id)?.features;
  return affected?.length === 1 ? affected[0] : undefined;
}
const toggle = (ids: readonly string[], id: string) =>
  ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id];
const titleFor = (goal: string) => goal.trim().split("\n")[0]?.slice(0, 100).trim() ?? "";
const choice = (
  value: string,
  onChange: (s: string) => void,
  items: readonly { id: string; name: string }[],
  empty: string,
  label: string,
) => (
  <NativeSelect
    aria-label={label}
    size="field"
    className="w-full"
    value={value}
    onChange={(e) => onChange(e.target.value)}
  >
    <option value="">{empty}</option>
    {items.map((i) => (
      <option key={i.id} value={i.id}>
        {i.name}
      </option>
    ))}
  </NativeSelect>
);

export function Editor({
  request,
  snapshot,
  project,
  storageKey,
  setups,
  linearIssues,
  jiraIssues,
  by,
  rows,
  error,
  busy,
  close,
  save,
}: EditorProps) {
  const trpc = useTRPC();
  const [mode, setMode] = useState(request.mode);

  const [dirty, touch] = useState(false);
  useBlocker({
    shouldBlockFn: () => dirty && !busy && !window.confirm("Discard your edits?"),
    enableBeforeUnload: () => dirty && !busy,
  });
  const [issue, warn] = useState("");
  const [id] = useState(uid);
  const map = snapshot.map;
  const selectedId =
    request.feature ?? (request.mode === "New change" && reportFeature(map, request.bug));
  const feature = map.features.find((f) => f.id === selectedId);
  const report = map.bugs.find((b) => b.id === request.bug);
  const editing = request.mode === "Edit bug" ? report : undefined;
  const plan = map.changes.find((c) => c.id === request.change);
  const [files, attach] = useState<readonly MapFile[]>(plan?.files ?? report?.files ?? []);
  const [filePending, block] = useState(false);
  const [session, chooseSession] = useState(editing?.session ?? "");
  const [autoClose, automatic] = useState(editing?.autoClose ?? false);
  const [waitFor, queue] = useState(plan?.waitFor ?? "");
  const [model, chooseModel] = useState(plan?.model ?? "");
  const [expiry, expire] = useState(String(plan?.expiryHours ?? 0));
  const [lookup, findChange] = useState("");
  const [relatedProjects, include] = useState<readonly string[]>(
    request.mode === "Edit feature" ? (feature?.relatedProjects ?? []) : [],
  );
  const projects = useQuery(trpc.projects.list.queryOptions());
  const available =
    projects.isPending || projects.isError
      ? []
      : projects.data.filter((item) => item.id !== project);
  const [addingArea, addArea] = useState(false);
  const [areaName, renameArea] = useState("");
  const linkedRow = rows.find((r) => r.worktreeId === request.worktree);
  const seedLinear = request.mode === "New change" ? request.linearIssue : undefined;
  const seedJira = request.mode === "New change" ? request.jiraIssue : undefined;
  const [name, setName] = useState(
    request.mode === "Edit feature"
      ? (feature?.name ?? "")
      : (editing?.title ??
          plan?.title ??
          (seedLinear ? `${seedLinear.identifier}: ${seedLinear.title}` : undefined) ??
          (seedJira ? `${seedJira.key}: ${seedJira.title}` : undefined) ??
          linkedRow?.title ??
          ""),
  );
  const [body, describe] = useState(
    request.mode === "Edit feature"
      ? (feature?.description ?? "")
      : (editing?.description ??
          plan?.goal ??
          (seedLinear ? linearChangeGoal(seedLinear) : undefined) ??
          (seedJira ? jiraChangeGoal(seedJira) : undefined) ??
          (report && request.mode === "New change"
            ? "Fix " +
              report.title +
              "\n\n" +
              [report.description, report.target, report.reproduction].filter(Boolean).join("\n")
            : (linkedRow?.title ?? ""))),
  );
  const [area, move] = useState(request.area ?? feature?.area ?? "");
  const [release, setRelease] = useState(
    request.mode === "Edit feature" ? (feature?.release ?? "") : "",
  );
  const [kind, setKind] = useState<FeatureKind | "">(
    request.mode === "Edit feature" ? (feature?.kind ?? feature?.evidence?.kind ?? "") : "",
  );
  const [runtimeNote, setRuntimeNote] = useState(
    request.mode === "Edit feature"
      ? (feature?.runtimeNote ?? feature?.evidence?.runtimeNote ?? "")
      : "",
  );
  const [specs, setSpecs] = useState<readonly FeatureSpec[]>(
    request.mode === "Edit feature" ? (feature?.specs ?? []) : [],
  );
  const [specTitle, setSpecTitle] = useState("");
  const [specPath, setSpecPath] = useState("");
  const [extIssues, setExtIssues] = useState<readonly ExternalIssue[]>(
    request.mode === "Edit feature"
      ? (feature?.externalIssues ?? [])
      : request.mode === "Edit plan"
        ? (plan?.externalIssues ?? [])
        : seedLinear
          ? [externalIssueFromLinear(seedLinear)]
          : seedJira
            ? [externalIssueFromJira(seedJira)]
            : [],
  );
  const [issueKey, setIssueKey] = useState("");
  const [issueTitle, setIssueTitle] = useState("");
  const [issueUrl, setIssueUrl] = useState("");
  const [preset, setPreset] = useState<MapFeature["preset"]>(feature?.preset ?? "Single session");
  const [useCustom, custom] = useState(request.mode === "Edit feature" && !!feature?.workflow);
  const [editedSteps, customized] = useState(false);
  const [features, link] = useState<readonly string[]>(
    plan?.features ??
      report?.features ??
      (request.features && request.features.length > 0
        ? request.features
        : feature
          ? [feature.id]
          : []),
  );
  const [steps, setSteps] = useState(() => plan?.steps ?? workflowFor(feature));
  const [remember, rememberWorkflow] = useState(false);
  const [severity, setSeverity] = useState<MapBug["severity"]>(editing?.severity ?? "Normal");
  const [target, setTarget] = useState(editing?.target ?? "");
  const [reproduction, reproduce] = useState(editing?.reproduction ?? "");
  const [related, relate] = useState(editing?.cause ?? "");
  const [from, setFrom] = useState(feature?.id ?? map.features[0]?.id ?? "");
  const [resolution, resolve] = useState<MapBug["history"][number]["state"]>("Fixed");
  const [held] = useState(() => {
    if (request.mode !== "Review suggestions") return null;
    try {
      const data: unknown = JSON.parse(window.localStorage.getItem(storageKey) ?? "null");
      const draftSchema = Schema.Struct({
        worktree: Schema.String,
        relatedProjects: Schema.optionalKey(Schema.Array(Schema.String)),
        additions: Schema.optionalKey(MapSchema.fields.features),
        ignored: Schema.Array(Schema.String),
        matches: Schema.Record(Schema.String, Schema.String),
        areas: Schema.Record(Schema.String, Schema.String),
      });
      return Schema.is(draftSchema)(data) ? data : null;
    } catch {
      return null;
    }
  });
  const [draft, setDraft] = useState<FeatureMap>(() => ({
    ...map,
    features: [
      ...map.features,
      ...(held?.additions ?? []).filter(
        (a) =>
          !map.features.some((f) => f.id === a.id || f.name.toLowerCase() === a.name.toLowerCase()),
      ),
    ],
  }));
  const [ignored, ignore] = useState<readonly string[]>(held?.ignored ?? []);
  const [matches, match] = useState<Readonly<Record<string, string>>>(held?.matches ?? {});
  const [areas, group] = useState<Readonly<Record<string, string>>>(held?.areas ?? {});
  const unmatched = rows.filter(
    (row, i) =>
      rows.findIndex((o) => o.worktreeId === row.worktreeId) === i &&
      !map.changes.some((c) => c.worktree === row.worktreeId) &&
      !setups.some((setup) => setup.id === row.worktreeId),
  );
  const [removed, remove] = useState<string | null>(null);
  const [destination, setDestination] = useState("");
  const [worktree, chooseSource] = useState(held?.worktree ?? setups[0]?.id ?? "");
  const [selected, select] = useState<readonly string[]>(held?.relatedProjects ?? []);
  const [reviewPartial, allowPartial] = useState(false);
  const sources = [
    {
      name: setups.find((s) => s.id === worktree)?.name ?? "Default branch",
      project: "",
      id: project,
      ...(worktree ? { worktree } : {}),
    },
    ...available
      .filter((r) => selected.includes(r.id))
      .map((r) => ({ name: r.name, project: r.id, id: r.id })),
  ];
  const scans = useQueries({
    queries: sources.map((source) =>
      trpc.projects.featureSource.queryOptions(
        { id: source.id, ...(!source.project && worktree ? { worktree } : {}) },
        { enabled: mode === "Review suggestions", retry: false, refetchOnWindowFocus: false },
      ),
    ),
  });
  const failed = scans.filter((scan) => scan.isError);
  const scanning = scans.some((scan) => scan.isPending || scan.isFetching);
  const ready = !scanning && (!failed.length || (reviewPartial && failed.length < scans.length));
  const candidates = discover(
    draft,
    sources.flatMap((source, index) => {
      const scan = scans[index];
      return scan?.isSuccess ? [{ ...source, contents: scan.data.file?.contents ?? "" }] : [];
    }),
  );
  const previews = [
    ...draft.features,
    ...candidates
      .filter((c) => !ignored.includes(c.name))
      .map((c) => ({ name: c.name, id: "new:" + c.name })),
  ];
  const [extra, rename] = useState<Record<string, string>>({});
  const identity = useQuery(
    trpc.platform.sealantIdentity.queryOptions(undefined, {
      enabled: mode === "New change" || mode === "Edit plan",
      retry: false,
    }),
  );
  const connected =
    identity.isSuccess &&
    steps.every((s) =>
      s.sessions.every((a) => agentLogin(identity.data.accounts, a.harness) === "ready"),
    );
  function cancel() {
    if (busy || (dirty && !window.confirm("Discard your edits?"))) return;
    if (request.mode === "New" && mode !== "New") {
      attach([]);
      block(false);
      chooseSession("");
      automatic(false);
      queue("");
      chooseModel("");
      expire("0");
      include([]);
      setMode("New");
      touch(false);
      warn("");
      setDraft(map);
      setRelease("");
      setKind("");
      setRuntimeNote("");
      setSpecs([]);
      setSpecTitle("");
      setSpecPath("");
      setExtIssues([]);
      setIssueKey("");
      setIssueTitle("");
      setIssueUrl("");
      setTarget("");
      reproduce("");
      relate("");
      rememberWorkflow(false);
      customized(false);
      setSeverity("Normal");
      move(request.area ?? feature?.area ?? "");
      link(feature ? [feature.id] : []);
      setPreset(feature?.preset ?? "Single session");
      setSteps(workflowFor(feature));
      renameArea("");
      addArea(false);
      setName("");
      describe("");
      return;
    }
    close();
  }
  function edit(next: FeatureMap) {
    setDraft(next);
    touch(true);
    warn("");
  }
  const externalIssuesField = (
    <details className="min-w-0" open={extIssues.length > 0}>
      <summary className="cursor-pointer py-1 font-medium">
        External issues ·{" "}
        <span className="font-normal text-muted-foreground">
          {extIssues.length ? `${extIssues.length} linked` : "Optional"}
        </span>
      </summary>
      <div className="mt-2 grid gap-2">
        {extIssues.map((item) => (
          <div
            key={`${item.source}:${item.key}`}
            className="flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-meta"
          >
            <span className="min-w-0 truncate">
              <span className="font-mono font-medium">{item.key}</span>
              {item.title ? ` · ${item.title}` : ""}
            </span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() =>
                setExtIssues(
                  extIssues.filter((x) => !(x.source === item.source && x.key === item.key)),
                )
              }
            >
              Remove
            </Button>
          </div>
        ))}
        {linearIssues && linearIssues.length > 0 ? (
          <NativeSelect
            aria-label="Pick a Linear issue"
            size="field"
            className="w-full"
            value=""
            onChange={(event) => {
              const picked = linearIssues.find((item) => item.id === event.target.value);
              if (!picked) return;
              if (extIssues.length >= 20) return warn("Attach at most 20 external issues.");
              const ref = externalIssueFromLinear(picked);
              if (
                extIssues.some(
                  (x) => x.source === "linear" && x.key.toUpperCase() === ref.key.toUpperCase(),
                )
              ) {
                return warn("That issue is already linked.");
              }
              setExtIssues([...extIssues, ref]);
              touch(true);
              warn("");
            }}
          >
            <option value="">Link an issue from Linear…</option>
            {linearIssues.map((item) => (
              <option key={item.id} value={item.id}>
                {item.identifier} · {item.title}
                {item.stateName ? ` (${item.stateName})` : ""}
              </option>
            ))}
          </NativeSelect>
        ) : null}
        {jiraIssues && jiraIssues.length > 0 ? (
          <NativeSelect
            aria-label="Pick a Jira issue"
            size="field"
            className="w-full"
            value=""
            onChange={(event) => {
              const picked = jiraIssues.find((item) => item.id === event.target.value);
              if (!picked) return;
              if (extIssues.length >= 20) return warn("Attach at most 20 external issues.");
              const ref = externalIssueFromJira(picked);
              if (
                extIssues.some(
                  (x) => x.source === "jira" && x.key.toUpperCase() === ref.key.toUpperCase(),
                )
              ) {
                return warn("That issue is already linked.");
              }
              setExtIssues([...extIssues, ref]);
              touch(true);
              warn("");
            }}
          >
            <option value="">Link an issue from Jira…</option>
            {jiraIssues.map((item) => (
              <option key={item.id} value={item.id}>
                {item.key} · {item.title}
                {item.statusName ? ` (${item.statusName})` : ""}
              </option>
            ))}
          </NativeSelect>
        ) : null}
        <div className="grid gap-2 sm:grid-cols-[120px_1fr]">
          <Input
            aria-label="Issue key"
            placeholder="SLNT-412 or #42"
            value={issueKey}
            onChange={(e) => setIssueKey(e.target.value)}
          />
          <Input
            aria-label="Issue title"
            placeholder="Optional title"
            value={issueTitle}
            onChange={(e) => setIssueTitle(e.target.value)}
          />
        </div>
        <div className="grid gap-2 sm:grid-cols-[1fr_auto]">
          <Input
            aria-label="Issue URL"
            placeholder="Optional https://... URL"
            value={issueUrl}
            onChange={(e) => setIssueUrl(e.target.value)}
          />
          <Button
            variant="outline"
            onClick={() => {
              const k = issueKey.trim();
              if (!k) return warn("Enter an issue key such as SLNT-412 or #42.");
              if (extIssues.length >= 20) return warn("Attach at most 20 external issues.");
              const src: ExternalIssue["source"] = /^[A-Z]{2,10}-\d+$/i.test(k)
                ? "linear"
                : /^#\d+$/.test(k)
                  ? "github"
                  : "manual";
              const normalizedKey = src === "linear" ? k.toUpperCase() : k;
              if (
                extIssues.some(
                  (x) => x.source === src && x.key.toLowerCase() === normalizedKey.toLowerCase(),
                )
              )
                return warn("That issue is already linked.");
              setExtIssues([
                ...extIssues,
                {
                  source: src,
                  key: normalizedKey,
                  ...(issueTitle.trim() ? { title: issueTitle.trim() } : {}),
                  ...(issueUrl.trim() ? { url: issueUrl.trim() } : {}),
                },
              ]);
              setIssueKey("");
              setIssueTitle("");
              setIssueUrl("");
              warn("");
            }}
          >
            Add issue
          </Button>
        </div>
      </div>
    </details>
  );
  const scopes = (
    <details className="min-w-0">
      <summary className="cursor-pointer break-words py-1 font-medium">
        Features ·{" "}
        <span className="font-normal text-muted-foreground">
          {features.length === 0
            ? "No feature"
            : map.features
                .filter((f) => features.includes(f.id))
                .map((f) => f.name)
                .join(", ")}
        </span>
      </summary>
      <div className="max-h-36 overflow-auto">
        {map.features
          .filter((f) => !f.archived || features.includes(f.id))
          .map((f) => (
            <label key={f.id} className="flex items-center gap-2 py-1 max-lg:min-h-11">
              <input
                type="checkbox"
                checked={features.includes(f.id)}
                onChange={() => {
                  const next = toggle(features, f.id);
                  link(next);
                  if (!plan && !editedSteps)
                    setSteps(
                      workflowFor(
                        next.length === 1 ? map.features.find((v) => v.id === next[0]) : undefined,
                      ),
                    );
                }}
              />
              {f.name}
            </label>
          ))}
      </div>
    </details>
  );
  const title = (
    <label htmlFor="map-title">
      Title
      <Input
        id="map-title"
        maxLength={240}
        placeholder={titleFor(body) || "Optional"}
        value={name}
        onChange={(e) => setName(e.target.value)}
      />
    </label>
  );
  const description = (label: string) => (
    <label>
      {label}
      <Textarea
        maxLength={24000}
        rows={4}
        value={body}
        onChange={(e) => describe(e.target.value)}
      />
    </label>
  );
  const options = map.changes.map((c) => ({ id: c.id, name: shortId(map, c) + " · " + c.title }));
  const owner = draft.features.find((f) => f.id === from);
  let content: ReactNode;
  let action = "";
  let submit: (() => void) | undefined;
  let launch: (() => void) | undefined;
  switch (mode) {
    case "New":
      content = (
        <div className="grid divide-y">
          {(
            [
              ["New feature", "Describe a capability on the map.", BoxIcon],
              ["New change", "Plan or start work toward a goal.", GitBranchIcon],
              ["Report a bug", "File a problem without starting a session.", BugIcon],
            ] as const
          ).map(([label, detail, Icon]) => (
            <button
              type="button"
              key={label}
              className="flex items-center gap-4 px-2 py-4 text-left hover:bg-muted"
              onClick={() => setMode(label)}
            >
              <Icon className="size-5" />
              <span>
                <strong className="block">{label}</strong>
                <span className="text-muted-foreground">{detail}</span>
              </span>
            </button>
          ))}
        </div>
      );
      break;
    case "New feature":
    case "Edit feature": {
      const current = mode === "Edit feature" ? feature : undefined;
      content = (
        <>
          <label htmlFor="map-feature-name">
            Feature name
            <Input
              id="map-feature-name"
              required
              maxLength={240}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          {description("Description")}
          <label>Area{choice(area, move, draft.areas, "Unassigned", "Area")}</label>
          {addingArea ? (
            <div className="flex items-center gap-2">
              <Input
                aria-label="New area name"
                placeholder="Area name"
                maxLength={240}
                value={areaName}
                onChange={(e) => renameArea(e.target.value)}
              />
              <Button
                variant="outline"
                disabled={!areaName.trim()}
                onClick={() => {
                  const next = { id: uid(), name: areaName.trim() };
                  if (draft.areas.some((a) => a.name.toLowerCase() === next.name.toLowerCase()))
                    return warn("This area already exists.");
                  edit({ ...draft, areas: [...draft.areas, next] });
                  move(next.id);
                  addArea(false);
                  renameArea("");
                }}
              >
                Add area
              </Button>
            </div>
          ) : (
            <Button variant="outline" className="justify-self-start" onClick={() => addArea(true)}>
              <PlusIcon />
              New area
            </Button>
          )}
          {!!available.length && (
            <details>
              <summary>Related projects · {relatedProjects.length}</summary>
              {available.map((repo) => (
                <label key={repo.id} className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={relatedProjects.includes(repo.id)}
                    onChange={() => include(toggle(relatedProjects, repo.id))}
                  />
                  {repo.name}
                </label>
              ))}
            </details>
          )}
          <label htmlFor="map-release">
            Released version
            <Input
              id="map-release"
              value={release}
              placeholder="Optional"
              onChange={(e) => setRelease(e.target.value)}
            />
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            <label htmlFor="map-kind">
              Feature kind
              <NativeSelect
                id="map-kind"
                className="w-full"
                value={kind}
                onChange={(e) => {
                  const next = (["", "ui", "api", "worker", "cli", "library"] as const).find(
                    (v) => v === e.target.value,
                  );
                  if (next !== undefined) setKind(next);
                }}
              >
                <option value="">Unspecified</option>
                <option value="ui">UI</option>
                <option value="api">API</option>
                <option value="worker">Worker</option>
                <option value="cli">CLI</option>
                <option value="library">Library</option>
              </NativeSelect>
            </label>
            <label htmlFor="map-runtime-note">
              Runtime or schedule
              <Input
                id="map-runtime-note"
                value={runtimeNote}
                placeholder="e.g. Hourly worker"
                onChange={(e) => setRuntimeNote(e.target.value)}
              />
            </label>
          </div>
          <details className="min-w-0" open={specs.length > 0}>
            <summary className="cursor-pointer py-1 font-medium">
              Specs and guides ·{" "}
              <span className="font-normal text-muted-foreground">
                {specs.length ? `${specs.length} linked` : "Optional"}
              </span>
            </summary>
            <div className="mt-2 grid gap-2">
              {specs.map((spec) => (
                <div
                  key={spec.path}
                  className="flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-meta"
                >
                  <span className="min-w-0 truncate">
                    <span className="font-medium">{spec.title}</span>{" "}
                    <span className="font-mono text-2xs text-muted-foreground">{spec.path}</span>
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setSpecs(specs.filter((s) => s.path !== spec.path))}
                  >
                    Remove
                  </Button>
                </div>
              ))}
              <div className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
                <Input
                  aria-label="Spec title"
                  placeholder="Spec title"
                  value={specTitle}
                  onChange={(e) => setSpecTitle(e.target.value)}
                />
                <Input
                  aria-label="Spec path or URL"
                  placeholder="docs/specs/export.md"
                  value={specPath}
                  onChange={(e) => setSpecPath(e.target.value)}
                />
                <Button
                  variant="outline"
                  onClick={() => {
                    const p = specPath.trim();
                    if (!p) return warn("Enter a spec path or URL.");
                    if (specs.length >= 10) return warn("Attach at most 10 specs.");
                    if (specs.some((s) => s.path.toLowerCase() === p.toLowerCase()))
                      return warn("That spec is already linked.");
                    setSpecs([...specs, { title: specTitle.trim() || p, path: p }]);
                    setSpecTitle("");
                    setSpecPath("");
                    warn("");
                  }}
                >
                  Add spec
                </Button>
              </div>
            </div>
          </details>
          {externalIssuesField}
          {current && (
            <Button
              variant="outline"
              className="justify-self-start"
              onClick={() => {
                if (window.confirm("Archive " + current.name + "? History will stay available."))
                  save(
                    {
                      ...map,
                      features: map.features.map((v) =>
                        v.id === current.id ? { ...v, archived: true } : v,
                      ),
                    },
                    { feature: current.id },
                  );
              }}
            >
              Archive feature
            </Button>
          )}
          {useCustom && current?.workflow && (
            <p>
              Custom workflow · {current.workflow.map((s) => s.name).join(" → ")}. Choose another
              preset to replace it.
            </p>
          )}
          <label htmlFor="map-preset">
            Preferred workflow
            <NativeSelect
              id="map-preset"
              className="w-full"
              value={useCustom ? "Custom" : preset}
              onChange={(e) => {
                custom(e.target.value === "Custom");
                if (e.target.value !== "Custom")
                  setPreset(
                    e.target.value === "Build"
                      ? "Build"
                      : e.target.value === "Quick fix"
                        ? "Quick fix"
                        : "Single session",
                  );
              }}
            >
              {current?.workflow && <option>Custom</option>}
              <option>Single session</option>
              <option>Build</option>
              <option>Quick fix</option>
            </NativeSelect>
          </label>
        </>
      );
      action = "Save feature";
      submit = () => {
        if (addingArea && areaName.trim()) return warn("Add the area first or clear its name.");
        if (!name.trim()) return warn("Enter a feature name.");
        const baseFeature = current ?? makeFeature(name.trim(), area || null);
        const {
          kind: _prevKind,
          runtimeNote: _prevRuntimeNote,
          specs: _prevSpecs,
          externalIssues: _prevExternalIssues,
          ...restFeature
        } = baseFeature;
        const f: MapFeature = {
          ...restFeature,
          id: current?.id ?? id,
          updatedAt: Date.now(),
          name: name.trim(),
          area: area || null,
          description: body,
          release,
          relatedProjects,
          preset,
          workflow: useCustom ? (current?.workflow ?? null) : null,
          ...(kind ? { kind } : {}),
          ...(runtimeNote.trim() ? { runtimeNote: runtimeNote.trim() } : {}),
          ...(specs.length ? { specs } : {}),
          ...(extIssues.length ? { externalIssues: extIssues } : {}),
        };
        save(
          {
            ...draft,
            features: current
              ? draft.features.map((item) => (item.id === f.id ? f : item))
              : [...draft.features, f],
          },
          { feature: f.id },
        );
      };
      break;
    }
    case "Edit bug":
    case "Report a bug":
      content = (
        <>
          {description("What happened?")}
          <FilePicker files={files} set={attach} blocked={block} />
          {title}
          {scopes}
          <label htmlFor="map-severity">
            Severity
            <NativeSelect
              id="map-severity"
              value={severity}
              onChange={(e) =>
                setSeverity(
                  e.target.value === "High" ? "High" : e.target.value === "Low" ? "Low" : "Normal",
                )
              }
            >
              <option>Normal</option>
              <option>High</option>
              <option>Low</option>
            </NativeSelect>
          </label>
          <label htmlFor="map-target">
            Affected version or environment
            <Input id="map-target" value={target} onChange={(e) => setTarget(e.target.value)} />
          </label>
          <label htmlFor="map-reproduction">
            Steps to reproduce and expected result
            <Textarea
              id="map-reproduction"
              value={reproduction}
              onChange={(e) => reproduce(e.target.value)}
            />
          </label>
          <label>
            Existing session
            {choice(
              session,
              chooseSession,
              rows.map((r) => ({ id: r.id, name: r.title })),
              "None",
              "Existing session",
            )}
          </label>
          <label className="flex gap-2">
            <input
              type="checkbox"
              checked={autoClose}
              onChange={(e) => automatic(e.target.checked)}
            />
            Close when a reviewer confirms this reproduction passed on the affected target
          </label>
          <label>
            Suspected cause{choice(related, relate, options, "Unknown", "Suspected cause")}
          </label>
        </>
      );
      action = editing ? "Save bug" : "File bug";
      submit = () => {
        if (!body.trim()) return warn("Describe the problem.");
        if (autoClose && (!target.trim() || !reproduction.trim()))
          return warn("Add the target and reproduction for automatic resolution.");
        const b: MapBug = {
          files,
          session: session || null,
          autoClose,
          id: editing?.id ?? id,
          ...(editing ? { editedAt: Date.now() } : {}),
          title: name.trim() || titleFor(body),
          description: body,
          features,
          severity,
          target,
          reproduction,
          cause: related || null,
          fixes: editing?.fixes ?? [],
          history: editing?.history ?? [
            { state: "Reported", at: Date.now(), by, note: "", duplicate: null },
          ],
        };
        if (editing)
          save({ ...map, bugs: map.bugs.map((old) => (old.id === editing.id ? b : old)) });
        else save({ ...map, bugs: [...map.bugs, b] }, { bug: id });
      };
      break;
    case "Edit plan":
    case "New change":
    case "Link worktree": {
      const work = mode === "Link worktree";
      content = (
        <>
          {description(work ? "What changed?" : "Goal")}
          {title}
          {scopes}
          {externalIssuesField}
          {report && (
            <p>
              Fixes {shortId(map, report)} · {report.title}
            </p>
          )}
          {!work && (
            <>
              <details>
                <summary className="cursor-pointer">Context and defaults</summary>
                <div className="grid gap-3 py-2">
                  <FilePicker files={files} set={attach} blocked={block} />
                  <label htmlFor="map-model">
                    Default model
                    <Input
                      id="map-model"
                      placeholder={map.defaultModel || "Use the agent default"}
                      value={model}
                      onChange={(e) => chooseModel(e.target.value)}
                    />
                  </label>
                  <label htmlFor="map-expiry">
                    Live check expires after (hours, 0 for no expiry)
                    <Input
                      id="map-expiry"
                      type="number"
                      min={0}
                      value={expiry}
                      onChange={(e) => expire(e.target.value)}
                    />
                  </label>
                  <label>
                    Start
                    {choice(
                      waitFor,
                      queue,
                      options
                        .filter(
                          (o) =>
                            o.id !== plan?.id && map.changes.find((ch) => ch.id === o.id)?.worktree,
                        )
                        .map((o) => ({ ...o, name: "After " + o.name })),
                      "In a separate worktree",
                      "Queue after change",
                    )}
                  </label>
                  <p className="text-meta text-muted-foreground">
                    Attachments stay with this change. Only the text in each prompt goes to the
                    agent.
                  </p>
                </div>
              </details>
              <Workflow
                steps={steps}
                set={(s) => {
                  touch(true);
                  customized(true);
                  setSteps(s);
                }}
                goal={body}
              />
              {features.length === 1 && (
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={remember}
                    onChange={(e) => rememberWorkflow(e.target.checked)}
                  />
                  Use these steps and models for future changes to this feature. Prompts reset for
                  each goal.
                </label>
              )}
              {!connected && (
                <p className="text-muted-foreground">
                  {identity.isError
                    ? "Couldn’t load agent logins. You can still save this plan. "
                    : identity.isPending
                      ? "Checking agent logins…"
                      : "Save a plan now or connect the selected agents to start. "}
                  <Link to="/settings/agent-logins" target="_blank" className="text-primary">
                    Agent logins
                  </Link>
                </p>
              )}
            </>
          )}
        </>
      );
      const commit = (run: boolean) => {
        if (!body.trim()) return warn("Describe the goal.");
        if (!work && steps.some((s) => !s.name.trim() || s.sessions.some((a) => !a.name.trim())))
          return warn("Name each step and session.");
        if (!Number.isSafeInteger(Number(expiry)) || Number(expiry) < 0)
          return warn("Set expiry in whole hours.");
        const change: MapChange = {
          files,
          waitFor: waitFor || null,
          model: model.trim(),
          expiryHours: Number(expiry),
          id: plan?.id ?? id,
          title: name.trim() || titleFor(body),
          goal: body.trim(),
          features,
          worktree: request.worktree ?? null,
          steps: work ? [] : steps,
          attempts: [],
          updatedAt: Date.now(),
          ...(extIssues.length ? { externalIssues: extIssues } : {}),
        };
        const next = {
          ...map,
          features:
            remember && features.length === 1
              ? map.features.map((f) =>
                  f.id === features[0]
                    ? {
                        ...f,
                        workflow: steps.map((s) => ({
                          ...s,
                          sessions: s.sessions.map((a) => ({ ...a, prompt: "" })),
                        })),
                      }
                    : f,
                )
              : map.features,
          changes: plan
            ? map.changes.map((c) => (c.id === plan.id ? change : c))
            : [...map.changes, change],
          bugs: map.bugs.map((b) =>
            b.id === report?.id ? { ...b, fixes: [...b.fixes, change.id] } : b,
          ),
        };
        save(
          next,
          {
            change: change.id,
            ...(features[0] ? { feature: features[0] } : {}),
            full: !features[0] || !!report || work,
          },
          run ? change : undefined,
        );
      };
      action = work ? "Link change" : "Save plan";
      submit = () => commit(false);
      if (!work && connected) launch = () => commit(true);
      break;
    }
    case "Resolve bug":
    case "Link existing change": {
      const linking = mode === "Link existing change";
      content = linking ? (
        <>
          <Input
            value={lookup}
            onChange={(e) => findChange(e.target.value)}
            placeholder="Search changes"
          />
          {choice(
            related,
            relate,
            options
              .filter(
                (o) =>
                  !report?.fixes.includes(o.id) &&
                  o.name.toLowerCase().includes(lookup.toLowerCase()),
              )
              .map((o) => {
                const c = map.changes.find((ch) => ch.id === o.id);
                return c
                  ? {
                      ...o,
                      name: [
                        o.name,
                        progress(c, rows).state,
                        map.features
                          .filter((f) => c.features.includes(f.id))
                          .map((f) => f.name)
                          .join(", ") || "No feature",
                      ].join(" · "),
                    }
                  : o;
              }),
            "Choose a change",
            "Fixing change",
          )}
        </>
      ) : (
        <>
          <NativeSelect
            aria-label="Resolution"
            value={resolution}
            onChange={(e) => {
              const state = (["Fixed", "Dismissed", "Won’t fix", "Duplicate"] as const).find(
                (v) => v === e.target.value,
              );
              if (state) resolve(state);
            }}
          >
            <option>Fixed</option>
            <option>Dismissed</option>
            <option>Won’t fix</option>
            <option>Duplicate</option>
          </NativeSelect>
          {resolution === "Duplicate" &&
            choice(
              related,
              relate,
              map.bugs
                .filter((b) => b.id !== report?.id && isOpen(b))
                .map((b) => ({ id: b.id, name: b.title })),
              "Original report",
              "Original report",
            )}
          {description("Resolution note")}
        </>
      );
      action = linking ? "Link change" : "Resolve bug";
      submit = () => {
        if ((linking || resolution === "Duplicate") && !related)
          return warn("Choose a record to link.");
        if (!linking && !body.trim()) return warn("Add a resolution note.");
        save({
          ...map,
          bugs: map.bugs.map((b) =>
            b.id !== report?.id
              ? b
              : linking
                ? { ...b, fixes: [...b.fixes, related] }
                : {
                    ...b,
                    history: [
                      ...b.history,
                      {
                        state: resolution,
                        note: body,
                        at: Date.now(),
                        by,
                        duplicate: resolution === "Duplicate" ? related : null,
                      },
                    ],
                  },
          ),
        });
      };
      break;
    }
    case "Manage areas":
      content = (
        <>
          <label htmlFor="map-default-model">
            Project default model
            <Input
              id="map-default-model"
              value={draft.defaultModel ?? ""}
              onChange={(e) => edit({ ...draft, defaultModel: e.target.value.trim() })}
              placeholder="Agent default"
            />
          </label>
          {draft.areas.map((a) => (
            <div key={a.id} className="grid gap-2">
              <div className="flex gap-2">
                <Input
                  aria-label="Area name"
                  maxLength={240}
                  value={a.name}
                  onChange={(e) =>
                    edit({
                      ...draft,
                      areas: draft.areas.map((v) =>
                        v.id === a.id ? { ...v, name: e.target.value } : v,
                      ),
                    })
                  }
                />
                <Button
                  variant="ghost"
                  onClick={() => {
                    remove(a.id);
                    setDestination("");
                  }}
                >
                  Remove
                </Button>
              </div>
              {removed === a.id && (
                <>
                  <p>Move {draft.features.filter((f) => f.area === a.id).length} features to</p>
                  {choice(
                    destination,
                    setDestination,
                    draft.areas.filter((v) => v.id !== a.id),
                    "Unassigned",
                    "Move to",
                  )}
                  <Button
                    variant="destructive"
                    onClick={() => {
                      edit({
                        ...draft,
                        areas: draft.areas.filter((v) => v.id !== a.id),
                        features: draft.features.map((f) =>
                          f.area === a.id ? { ...f, area: destination || null } : f,
                        ),
                      });
                      remove(null);
                    }}
                  >
                    Remove area
                  </Button>
                </>
              )}
            </div>
          ))}
          <Button
            variant="outline"
            onClick={() => edit({ ...draft, areas: [...draft.areas, { id: uid(), name: "" }] })}
          >
            <PlusIcon />
            Add area
          </Button>
          {draft.features.map((f) => (
            <label key={f.id}>
              {f.name}
              {choice(
                f.area ?? "",
                (value) =>
                  edit({
                    ...draft,
                    features: draft.features.map((v) =>
                      v.id === f.id ? { ...v, area: value || null } : v,
                    ),
                  }),
                draft.areas,
                "Unassigned",
                "Area for " + f.name,
              )}
            </label>
          ))}
        </>
      );
      action = "Save areas";
      submit = () => save(draft);
      break;
    case "Dependencies":
      content = (
        <>
          {choice(from, setFrom, draft.features, "Select a feature", "Feature")}
          {suggestedLinks(draft)
            .filter((l) => l.from.id === owner?.id)
            .map((l) => (
              <div
                key={l.key}
                className="flex flex-wrap items-center gap-2 rounded-md border border-dashed p-3"
              >
                <span className="flex-1">Suggested · {l.reason}</span>
                <Button
                  variant="outline"
                  onClick={() => edit({ ...draft, dismissed: [...draft.dismissed, l.key] })}
                >
                  Dismiss
                </Button>
                <Button
                  onClick={() => {
                    if (
                      createsCycle(draft, l.from.id, l.to.id) &&
                      !window.confirm("Allow this dependency cycle?")
                    )
                      return;
                    edit({
                      ...draft,
                      features: draft.features.map((f) =>
                        f.id === l.from.id ? { ...f, requires: [...f.requires, l.to.id] } : f,
                      ),
                    });
                  }}
                >
                  Confirm
                </Button>
              </div>
            ))}
          <p>Requires</p>
          {owner &&
            draft.features
              .filter((f) => f.id !== owner.id)
              .map((f) => (
                <div key={f.id}>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={owner.requires.includes(f.id)}
                      onChange={(e) => {
                        if (
                          e.target.checked &&
                          createsCycle(draft, owner.id, f.id) &&
                          !window.confirm("This creates a dependency cycle. Add it anyway?")
                        )
                          return;
                        if (!e.target.checked) {
                          remove(f.id);
                          return;
                        }
                        edit({
                          ...draft,

                          features: draft.features.map((v) =>
                            v.id === owner.id ? { ...v, requires: toggle(v.requires, f.id) } : v,
                          ),
                        });
                      }}
                    />
                    {f.name}
                  </label>
                  {removed === f.id && (
                    <div className="flex flex-wrap items-center gap-2 py-2">
                      <p className="w-full">
                        Remove the dependency from {owner.name} to {f.name}? Both features will
                        remain.
                      </p>
                      <Button variant="outline" onClick={() => remove(null)}>
                        Cancel removal
                      </Button>
                      <Button
                        variant="destructive"
                        onClick={() => {
                          edit({
                            ...draft,
                            dismissed: [...draft.dismissed, "link:" + owner.id + ":" + f.id],
                            features: draft.features.map((v) =>
                              v.id === owner.id
                                ? { ...v, requires: v.requires.filter((key) => key !== f.id) }
                                : v,
                            ),
                          });
                          remove(null);
                        }}
                      >
                        Remove link
                      </Button>
                    </div>
                  )}
                </div>
              ))}
          {draft.features.length < 2 && <p>Add a second feature to link them.</p>}
        </>
      );
      action = "Save links";
      submit = () => save(draft);
      break;
    case "Review suggestions":
      content = (
        <>
          <p>
            Review <code>.mend/features.md</code> before sharing features with this project.
            Unchecked suggestions will be dismissed.
          </p>
          {!!setups.length &&
            choice(
              worktree,
              (value) => {
                chooseSource(value);
                allowPartial(false);
              },
              setups,
              "Default branch",
              "Feature source",
            )}
          {!!available.length && (
            <details>
              <summary className="cursor-pointer py-2">
                Related projects · {selected.length}
              </summary>
              <div className="max-h-44 overflow-auto">
                {available.map((r) => (
                  <label key={r.id} className="flex items-center gap-2 py-1 max-lg:min-h-11">
                    <input
                      type="checkbox"
                      checked={selected.includes(r.id)}
                      onChange={() => {
                        select(toggle(selected, r.id));
                        allowPartial(false);
                      }}
                    />
                    {r.name}
                  </label>
                ))}
              </div>
            </details>
          )}
          <div aria-live="polite">
            {sources.map((source, index) => {
              const scan = scans[index];
              return (
                <div key={source.id} className="flex justify-between gap-3 border-b py-2">
                  <span>{source.name}</span>
                  <span className="text-right text-muted-foreground">
                    {scan?.isFetching
                      ? "Reading…"
                      : scan?.isError
                        ? "Couldn’t read"
                        : scan?.data?.file?.truncated
                          ? "Partial file"
                          : scan?.data?.file
                            ? "Read"
                            : "No feature file"}
                  </span>
                </div>
              );
            })}
          </div>
          {!!failed.length && !scanning && (
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                onClick={() => {
                  allowPartial(false);
                  for (const scan of failed) void scan.refetch();
                }}
              >
                Retry failed sources
              </Button>
              {!reviewPartial && failed.length < scans.length && (
                <Button onClick={() => allowPartial(true)}>Review available results</Button>
              )}
            </div>
          )}
          {!ready ? null : candidates.length ? (
            candidates.map((c) => (
              <div key={c.name} className="grid gap-1">
                <label
                  htmlFor={"suggestion-" + c.name}
                  aria-label={c.name}
                  key={c.name}
                  className="flex items-start gap-3"
                >
                  <input
                    id={"suggestion-" + c.name}
                    type="checkbox"
                    checked={!ignored.includes(c.name)}
                    onChange={() => ignore(toggle(ignored, c.name))}
                  />
                  <span>
                    <strong>
                      {c.area && c.area + " / "}
                      {c.name}
                    </strong>
                    <span className="block text-meta text-muted-foreground">
                      {c.sources.join(" · ")}
                    </span>
                    <span className="line-clamp-3 text-muted-foreground">{c.description}</span>
                  </span>
                </label>
                <Input
                  aria-label={"Suggested area for " + c.name}
                  maxLength={240}
                  placeholder="Unassigned"
                  disabled={ignored.includes(c.name)}
                  value={areas[c.name] ?? c.area ?? ""}
                  onChange={(e) => group({ ...areas, [c.name]: e.target.value })}
                />
              </div>
            ))
          ) : (
            <p>
              No new features found.{" "}
              <Link
                className="text-primary"
                to="/projects/$projectId"
                params={{ projectId: project }}
                search={{ setup: true }}
              >
                Set up this project
              </Link>
            </p>
          )}
          {ready && !!unmatched.length && (
            <details>
              <summary className="cursor-pointer">Unmatched sources · {unmatched.length}</summary>
              <p>
                Match a worktree to a feature. Each match adds one change with all its sessions.
              </p>
              {unmatched.map((r) => (
                <div key={r.id} className="grid gap-2 border-t py-2">
                  <strong>{r.title}</strong>
                  {choice(
                    matches[r.worktreeId] ?? "",
                    (v) => match({ ...matches, [r.worktreeId]: v }),
                    previews,
                    "Leave unmatched",
                    "Match " + r.title,
                  )}
                  <div className="flex items-center gap-2">
                    <Input
                      aria-label={"Create feature for " + r.title}
                      maxLength={240}
                      placeholder="New feature name"
                      value={extra[r.worktreeId] ?? ""}
                      onChange={(e) => rename({ ...extra, [r.worktreeId]: e.target.value })}
                    />
                    <Button
                      variant="outline"
                      onClick={() => {
                        const label = extra[r.worktreeId]?.trim();
                        if (!label || previews.some((f) => f.name === label))
                          return warn("Enter a new feature name.");
                        const value = makeFeature(label, null);
                        edit({ ...draft, features: [...draft.features, value] });
                        match({ ...matches, [r.worktreeId]: value.id });
                        rename({ ...extra, [r.worktreeId]: "" });
                      }}
                    >
                      New feature
                    </Button>
                  </div>
                </div>
              ))}
            </details>
          )}
        </>
      );
      if (
        ready &&
        (candidates.length || unmatched.length || draft.features.length > map.features.length)
      )
        action = "Save map";
      submit = () => {
        const nextAreas = [...draft.areas],
          accepted = [...draft.features];
        for (const c of candidates) {
          if (ignored.includes(c.name)) continue;
          const areaNameHere = (areas[c.name] ?? c.area ?? "").trim();
          let a = nextAreas.find((v) => v.name.toLowerCase() === areaNameHere.toLowerCase());
          if (!a && areaNameHere) {
            a = { id: uid(), name: areaNameHere };
            nextAreas.push(a);
          }
          accepted.push({
            ...makeFeature(c.name, a?.id ?? null),
            description: c.description,
            source: c.name,
            relatedProjects: c.relatedProjects,
          });
        }
        const changes = [...map.changes];
        for (const row of unmatched) {
          const key = matches[row.worktreeId];
          const found = accepted.find((f) => key === f.id || key === "new:" + f.name);
          if (found)
            changes.push({
              id: uid(),
              title: row.title.trim().slice(0, 240).trim() || row.worktree,
              goal: row.title.trim() || row.worktree,
              updatedAt: row.updatedAt.getTime(),
              worktree: row.worktreeId,
              steps: [],
              attempts: [],
              features: [found.id],
            });
        }
        save({
          ...map,
          changes,
          features: accepted,
          areas: nextAreas,
          dismissed: [
            ...map.dismissed,
            ...ignored.filter((n) => candidates.some((c) => c.name === n)),
          ],
        });
      };
      break;
  }
  return (
    <Overlay
      fullHeightOnPhone
      showCloseButton={false}
      open
      title={mode === "New" ? "What would you like to do?" : mode}
      size={mode === "New change" || mode === "Edit plan" ? "lg" : "md"}
      onOpenChange={(v) => {
        if (!v) cancel();
      }}
      footer={
        <div className="flex w-full flex-wrap items-center justify-end gap-2">
          {(error || issue) && (
            <p role="alert" className="w-full text-destructive">
              {error || issue}
            </p>
          )}
          {mode === "Review suggestions" && (
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => {
                try {
                  window.localStorage.setItem(
                    storageKey,
                    JSON.stringify({
                      worktree,
                      relatedProjects: selected,
                      additions: draft.features.filter(
                        (f) => !map.features.some((old) => old.id === f.id),
                      ),
                      ignored,
                      matches,
                      areas,
                    }),
                  );
                  touch(false);
                  close();
                } catch {
                  warn("Couldn’t save this draft in your browser. Keep editing or cancel.");
                }
              }}
            >
              Skip for now
            </Button>
          )}
          <Button variant="outline" disabled={busy} onClick={cancel}>
            Cancel
          </Button>
          {action && (
            <Button
              variant={launch ? "outline" : "default"}
              disabled={busy || filePending}
              onClick={submit}
            >
              {action}
            </Button>
          )}
          {launch && (
            <Button disabled={busy || filePending} onClick={launch}>
              {steps.length === 1 ? "Start session" : "Start workflow"}
            </Button>
          )}
        </div>
      }
    >
      <div
        className="grid min-w-0 gap-4 [&_label:not(.flex)]:grid [&_label]:gap-1"
        onChange={() => {
          touch(true);
          warn("");
        }}
      >
        {content}
      </div>
    </Overlay>
  );
}
