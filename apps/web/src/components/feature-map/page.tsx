import {
  FEATURE_MAP_HARNESSES,
  FeatureMap,
  featureHref,
  isUnstartedPlan,
  checkContextIssue,
  codePlace,
  currentFile,
  overlayActiveWorkOnArchitecture,
  readingWords,
  splitMapFiles,
  type FeatureMapSnapshot,
  type FeatureSpec,
  type MapChange,
  type MapFeature,
  withArchitectureFiles,
} from "@mend/domain/workbench";
import { Button } from "@mend/ui/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@mend/ui/components/ui/dropdown-menu";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@mend/ui/components/ui/tabs";
import { cn } from "@mend/ui/lib/utils";
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Schema } from "effect";
import {
  ArrowRightIcon,
  ChevronLeftIcon,
  EllipsisIcon,
  FileTextIcon,
  GitBranchIcon,
  LayersIcon,
  PlusIcon,
} from "lucide-react";
import { useRef, useState } from "react";

import { useProjectSessionRows } from "#/components/project/use-project-session-rows";
import { Overlay } from "#/components/projects/overlay";
import { RichText } from "#/components/session/rich-text";
import { type ProjectDetailDto, startSessionNow, stopSession, readSessionStart } from "#/lib/api";
import { agentLogin, agentOf } from "#/lib/new-session";
import { sessionLink } from "#/lib/session-sheet";
import { signedInOptions } from "#/lib/sign-in";
import { useTRPC } from "#/lib/trpc";
import { useViewer } from "#/lib/use-viewer";

import { Activity, RecordLine, Report } from "./activity.tsx";
import { ArchitectureScanDialog } from "./architecture-scan.tsx";
import { DatabaseSchemaTab, StateMachineTab, UserFlowsTab } from "./architecture-tabs.tsx";
import { Canvas, INITIAL_CANVAS_VIEW, type CanvasView } from "./canvas.tsx";
import { FeatureCatalogueTab, useFeatureCatalogue } from "./catalogue/feature-tabs.tsx";
import { MapSwitch } from "./catalogue/map-switch.tsx";
import { ChangeCheckIn, ChangePrimaryAction } from "./change-checkin.tsx";
import { ChangeMachinery } from "./change-machinery.tsx";
import { WalkthroughSideSheet } from "./change-sheets.tsx";
import { CharterSheet } from "./charter-sheet.tsx";
import { useMapRepositories } from "./code-link.tsx";
import { Discovery, GenerationStatusBar, SourceFiles } from "./discovery.tsx";
import { Editor, type Destination, type FeatureTab, type FormRequest } from "./editor.tsx";
import { GenerateStage } from "./generate-panel.tsx";
import { JiraIssuesDialog } from "./jira-issues.tsx";
import { LinearIssuesDialog } from "./linear-issues.tsx";
import {
  attachJiraIssueToFeature,
  attachLinearIssueToFeature,
  busyTarget,
  changeLinks,
  changePullRequests,
  bugDate,
  deletePlan,
  createsCycle,
  enrichExternalIssues,
  featureKind,
  featureRuntimeLabel,
  featureSpecs,
  featureWorkContext,
  issuesForChange,
  issuesForFeature,
  partitionFeatureIssues,
  reconcile,
  resolveArchitectureCommit,
  bugState,
  isOpen,
  progress,
  pullRequestName,
  shortId,
  slotsFor,
  sortChanges,
  uid,
  type Progress,
} from "./model.ts";
import { EditLinks, ReviewResolution } from "./relationships.tsx";
import { ExternalIssueLine, SpecViewerDialog } from "./spec-viewer.tsx";
import { useChangeScopes } from "./use-change-scope.ts";
import { useGeneration } from "./use-generation.ts";
import type { SeekRequest } from "./walkthrough-player.tsx";

interface Props {
  detail: ProjectDetailDto;
  snapshot: FeatureMapSnapshot;
  location: Destination;
  navigate: (to: Destination, replace: boolean) => void;
}

export function FeatureMapPage({ detail, snapshot, location, navigate }: Props) {
  const trpc = useTRPC();
  const client = useQueryClient();
  const { account } = useViewer();
  const viewer = useSuspenseQuery(signedInOptions(trpc)).data;
  const by = account.name || "Project member";
  const rows = useProjectSessionRows(detail);
  const project = detail.project;
  const editable = detail.capabilities.manage;
  const { map } = snapshot;
  const [discovering, discover] = useState<"generate" | "regrill" | null>(null);
  const [charterOpen, setCharterOpen] = useState(false);
  const [scanningArch, setScanningArch] = useState(false);
  const [editor, setEditor] = useState<{
    request: FormRequest;
    snapshot: FeatureMapSnapshot;
  } | null>(
    editable && location.review ? { request: { mode: "Review suggestions" }, snapshot } : null,
  );
  const [dialog, show] = useState<{
    kind: "delete" | "links" | "resolution";
    base: FeatureMapSnapshot;
    change: MapChange;
  } | null>(null);
  function closeDialog() {
    show(null);
    setError("");
  }
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const lock = useRef(false);
  const write = useMutation(
    trpc.projects.saveFeatureMap.mutationOptions({ onError: (err) => setError(err.message) }),
  );
  const busy = pending || write.isPending;
  const repos = useSuspenseQuery(trpc.projects.list.queryOptions()).data;
  const visibleRepos = new Set<string>(repos.map((r) => r.id));
  const repoNamesById = new Map(repos.map((r) => [r.id, r.name] as const));
  const all = map.changes.map((c) => progress(c, rows)).toSorted(sortChanges);
  const current = all.find((p) => p.change.id === location.change);
  const panel = dialog?.change.id === current?.change.id ? dialog : null;
  const bug = map.bugs.find((b) => b.id === location.bug);
  const [peekId, setPeekId] = useState<string | null>(null);
  const [viewingSpec, setViewingSpec] = useState<FeatureSpec | null>(null);
  const [walkthroughOpen, setWalkthroughOpen] = useState(false);
  const [walkthroughSeek, setWalkthroughSeek] = useState<SeekRequest | null>(null);
  const [showLinkedIssues, setShowLinkedIssues] = useState(false);
  const [linearOpen, setLinearOpen] = useState(false);
  const [jiraOpen, setJiraOpen] = useState(false);
  const [canvasView, setCanvasView] = useState<CanvasView>(INITIAL_CANVAS_VIEW);
  const linearQuery = useQuery({
    ...trpc.linear.projectIssues.queryOptions({ projectId: project.id }),
    staleTime: 60_000,
  });
  const linearData = linearQuery.isPending || linearQuery.isError ? null : linearQuery.data;
  const linearIssues = linearData?.issues ?? [];
  const linearByKey = new Map(
    linearIssues.map((item) => [item.identifier.toUpperCase(), item] as const),
  );
  const hasLinearMapping = Boolean(linearData?.connected && linearData.mapping);
  const jiraQuery = useQuery({
    ...trpc.jira.projectIssues.queryOptions({ projectId: project.id }),
    staleTime: 60_000,
  });
  const jiraData = jiraQuery.isPending || jiraQuery.isError ? null : jiraQuery.data;
  const jiraIssues = jiraData?.issues ?? [];
  const jiraByKey = new Map(jiraIssues.map((item) => [item.key.toUpperCase(), item] as const));
  const hasJiraMapping = Boolean(jiraData?.connected && jiraData.mapping);
  const feature = map.features.find(
    (f) => f.id === (location.feature ?? current?.change.features[0]),
  );
  const peeked = peekId ? map.features.find((f) => f.id === peekId) : undefined;
  const rawArch = feature?.architecture;
  const archCommit = resolveArchitectureCommit(rawArch, detail.sessions);
  const arch = rawArch && archCommit ? { ...rawArch, commit: archCommit } : rawArch;
  // With a commit for each repository there is no room beside the tabs: Overview and Code say them.
  const reading = arch ?? feature?.evidence;
  const indexedAt = reading?.commits === undefined ? reading?.commit.slice(0, 7) : undefined;
  const hasFlows = Boolean(arch?.flows?.length);
  const hasStateMachines = Boolean(arch?.stateMachines?.length);
  const hasSchema = Boolean(arch?.schema);
  const catalogued = useFeatureCatalogue(project.id, map.catalogue ? feature?.id : undefined);
  const ownCatalogue =
    catalogued.isPending || catalogued.isError ? { operations: [], queries: [] } : catalogued.data;
  const hasApis = ownCatalogue.operations.length > 0;
  const hasQueries = ownCatalogue.queries.length > 0;
  const rawTab: FeatureTab = location.tab ?? "overview";
  const activeTab: FeatureTab =
    (rawTab === "flows" && !hasFlows) ||
    (rawTab === "state" && !hasStateMachines) ||
    (rawTab === "schema" && !hasSchema) ||
    // While they load, the tab an address names stays: it says so itself.
    (rawTab === "apis" && !hasApis && !catalogued.isLoading) ||
    (rawTab === "queries" && !hasQueries && !catalogued.isLoading)
      ? "overview"
      : rawTab;
  const repositories = useMapRepositories(project);
  // A feature read from another project's .mend/features.md has its words and guides there.
  const [relatedId] = feature?.relatedProjects ?? [];
  const importedFrom =
    feature?.evidence === undefined && relatedId !== undefined
      ? (repos.find((r) => r.id === relatedId) ?? null)
      : undefined;
  /** Where a path in a feature's words or guides is, on its repository's default branch. */
  const placeOf = (path: string) => {
    if (importedFrom !== undefined)
      return {
        projectId: importedFrom?.id ?? project.id,
        repositoryId: undefined,
        originUrl: importedFrom?.originUrl ?? null,
        defaultBranch: importedFrom?.defaultBranch ?? project.defaultBranch,
        path,
      };
    const place = codePlace(
      repositories,
      feature?.evidence ?? { commit: project.defaultBranch },
      path,
    );
    return {
      projectId: project.id,
      repositoryId: repositories.length > 1 ? place.repository?.id : undefined,
      originUrl: place.repository?.originUrl ?? null,
      defaultBranch: place.repository?.defaultBranch ?? project.defaultBranch,
      // A repository that left the project has no file here: never another one's under its path.
      path: place.repository === null ? path : place.path,
    };
  };
  const hrefOf = (href: string) => {
    if (/^https?:/i.test(href)) return href;
    const { originUrl, defaultBranch, path } = placeOf(href);
    return featureHref(originUrl, defaultBranch, path);
  };
  const ownRepositories =
    repositories.length > 1
      ? repositories.filter(({ id }) => feature?.repositories?.includes(id))
      : [];
  const relevant = all.filter((p) => feature && p.change.features.includes(feature.id));
  const siblings = relevant.filter((p) => p.state !== "Completed" && p.state !== "Stopped");
  const known = map.bugs
    .filter((b) =>
      current
        ? b.fixes.includes(current.change.id)
        : feature && b.features.includes(feature.id) && isOpen(b),
    )
    .toSorted(
      (a, b) =>
        ["High", "Normal", "Low"].indexOf(a.severity) -
          ["High", "Normal", "Low"].indexOf(b.severity) || bugDate(b) - bugDate(a),
    );
  const linked = current?.linked ?? rows.filter((r) => relevant.some((p) => p.linked.includes(r)));
  const workContext = feature ? featureWorkContext(map, feature.id, all) : undefined;
  const specs = feature ? featureSpecs(feature) : [];
  const runtimeLabel = feature ? featureRuntimeLabel(feature) : null;
  const externalIssues = enrichExternalIssues(
    current
      ? issuesForChange(current.change, current.linked, detail)
      : feature
        ? issuesForFeature(feature, relevant, detail)
        : [],
    linearByKey,
    jiraByKey,
  );
  const changeScopes = useChangeScopes(
    current ? [current] : siblings,
    feature?.evidence?.files.map((file) =>
      feature.evidence ? currentFile(repositories, feature.evidence, file) : file,
    ),
  );
  const archOverlay = overlayActiveWorkOnArchitecture(
    arch && {
      ...arch,
      ...withArchitectureFiles(arch, (file) => currentFile(repositories, arch, file)),
    },
    (current ? [current] : siblings).map((p) => ({
      changeId: p.change.id,
      shortId: shortId(map, p.change),
      title: p.change.title,
      paths: changeScopes.get(p.change.id)?.paths ?? [],
      editingNow: p.state === "Running",
    })),
  );
  const inDetail = !!location.feature || !!location.change || !!location.bug || !!location.history;
  const [stack, setStack] = useState<Destination[]>([]);
  const [activity, rememberActivity] = useState<Destination | undefined>(
    location.history ? location : undefined,
  );
  function go(to: Destination, replace = false) {
    if (to.feature) setPeekId(to.feature);
    if (to.history) rememberActivity(to);
    if (!to.feature && !to.change && !to.bug && !to.history && replace) {
      setStack([]);
      rememberActivity(undefined);
    }
    if (!replace) setStack((s) => [...s, location]);
    show(null);
    navigate(to, replace);
  }
  function edit(request: FormRequest) {
    if (editable && !busy) {
      if (request.feature && map.features.find((f) => f.id === request.feature)?.archived) {
        setError("Restore this feature to make changes.");
        return;
      }
      setError("");
      setEditor({ request, snapshot });
    }
  }
  async function run(task: () => Promise<void>) {
    if (lock.current) return false;
    lock.current = true;
    setPending(true);
    setError("");
    try {
      await task();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t save. Try again.");
      return false;
    } finally {
      setPending(false);
      lock.current = false;
    }
  }
  async function persist(
    data: FeatureMap,
    base: FeatureMapSnapshot,
    retried = false,
  ): Promise<FeatureMapSnapshot> {
    const normalized = { ...data, areas: data.areas.map((a) => ({ ...a, name: a.name.trim() })) };
    if (!Schema.is(FeatureMap)(normalized))
      throw new Error(
        "Check the names and links. Area names must be unique and each worktree can only be linked once.",
      );
    const answer = await write.mutateAsync({
      id: project.id,
      snapshot: { revision: base.revision, map: normalized },
    });
    const key = trpc.projects.featureMap.queryKey({ id: project.id });
    if (answer.revision === null) {
      const latest = await client.fetchQuery(
        trpc.projects.featureMap.queryOptions({ id: project.id }, { staleTime: 0 }),
      );
      if (
        panel?.kind === "delete" &&
        latest.map.changes.some((c) => c.id === panel.change.id && !isUnstartedPlan(c))
      ) {
        show(null);
        throw new Error("Someone started this change. The latest status is shown.");
      }
      if (
        latest.context?.environment !== base.context?.environment ||
        latest.context?.configuration !== base.context?.configuration
      )
        throw new Error("Project settings changed. Check the latest settings and retry.");
      if (retried || !editor || latest.revision === base.revision)
        throw new Error("The map has changed. Check for running sessions and retry.");
      const merged = reconcile(base.map, normalized, latest.map);
      if (
        merged.conflicts.length &&
        !window.confirm(
          "Someone else edited " +
            merged.conflicts.join(", ") +
            ". Replace their edits to these records with your draft? Cancel keeps your draft open.",
        )
      )
        throw new Error("The other version is saved. Your draft is still open.");
      return persist(merged.map, latest, true);
    }
    const next = { ...base, revision: answer.revision, map: splitMapFiles(normalized).document };
    await client.cancelQueries({ queryKey: key });
    client.setQueryData(key, next);
    void client.invalidateQueries({ queryKey: trpc.projects.featureMapSummary.queryKey() });
    return next;
  }
  async function refresh() {
    await client.invalidateQueries({ queryKey: trpc.projects.detail.queryKey({ id: project.id }) });
  }
  async function loadAgentIdentity() {
    try {
      return await client.fetchQuery(
        trpc.platform.sealantIdentity.queryOptions(undefined, { retry: false }),
      );
    } catch (cause) {
      throw new Error(
        "Mend couldn’t check your agent logins. Nothing started. Check your connection and try again.",
        { cause },
      );
    }
  }
  const [conflict, setConflict] = useState<{
    base: FeatureMapSnapshot;
    progress: Progress;
    target: NonNullable<ReturnType<typeof busyTarget>>;
  } | null>(null);
  async function launch(base: FeatureMapSnapshot, p: Progress, choice?: "queue" | "separate") {
    const c = p.change;
    if (c.worktree && !detail.worktrees.some((w) => w.id === c.worktree))
      throw new Error("This worktree is no longer available.");
    const blocked = busyTarget(c, all, rows);
    if (blocked && !choice) {
      setConflict({ base, progress: p, target: blocked });
      return;
    }
    const queue = choice === "queue" ? conflict?.target : undefined;
    const slots = slotsFor(c, p.index, p.slot);
    const identity = await loadAgentIdentity();
    for (const agent of c.steps.slice(p.index).flatMap((s) => s.sessions)) {
      if (agentLogin(identity.accounts, agent.harness) !== "ready")
        throw new Error(
          "Connect " + agent.harness + " in Settings → Agent logins before starting.",
        );
    }
    if (
      slots.length > 1 &&
      !window.confirm(
        "Start " +
          slots.length +
          " sessions in one worktree? " +
          slots.map(({ agent }) => agent.name + " (" + agent.harness + ")").join(", "),
      )
    )
      return;
    const catalog = await client.fetchQuery(trpc.harnesses.models.queryOptions());
    const model = c.model || map.defaultModel || "";
    for (const step of c.steps.slice(p.index))
      for (const agent of step.sessions) {
        const chosenModel = agent.model || model;
        if (
          chosenModel &&
          !catalog
            .find((h) => h.harness === agent.harness)
            ?.models.some((m) => m.id === chosenModel)
        )
          throw new Error(
            "The selected model is unavailable for " + agent.name + ". Choose another model.",
          );
      }
    const job = {
      id: uid(),
      owner: viewer.userId,
      step: p.index,
      slot: p.slot,
      waitForIdle: !!queue && !queue.after,
      retry: c.attempts.some((a) => a.step === p.index && a.slot === p.slot),
    };
    await persist(
      {
        ...base.map,
        changes: base.map.changes.map((ch) =>
          ch.id === c.id
            ? {
                ...ch,
                model,
                run: job,
                waitFor: queue?.after ?? c.waitFor ?? null,
                ...(choice === "separate" && c.worktree ? { worktree: null } : {}),
                ...(queue || c.waitFor ? {} : { paused: false, launchError: null }),
              }
            : ch,
        ),
      },
      base,
    );
    setConflict(null);
  }
  const generation = useGeneration({
    detail,
    snapshot,
    editable,
    run,
    persist,
    onRetry: () => {
      setError("");
      discover("generate");
    },
  });
  // A rebuild is an interview from its first minute; an update shows only what it has to ask.
  const interviewing =
    generation.scan !== null &&
    (generation.scan.mode !== "update" || generation.session?.status === "waiting");
  function save(data: FeatureMap, destination?: Destination, start?: MapChange) {
    void run(async () => {
      const saved = await persist(data, editor?.snapshot ?? snapshot);
      setEditor(null);
      if (editor?.request.mode === "Review suggestions") {
        try {
          window.localStorage.removeItem("mend:discovery:" + viewer.userId + ":" + project.id);
        } catch {
          /* Storage is optional. */
        }
        if (location.review) go({}, true);
      }
      if (destination && editor?.request.mode !== "Edit plan") go(destination);
      if (start) await launch(saved, progress(start, rows));
    });
  }
  function move(f: MapFeature, area: string | null, before?: string) {
    const features = map.features.filter((v) => v.id !== f.id);
    const index = features.findIndex((v) => v.id === before);
    features.splice(index < 0 ? features.length : index, 0, { ...f, area, updatedAt: Date.now() });
    save({ ...map, features });
  }
  const subject = current?.change ?? feature;
  const lastCheck = subject?.checks?.at(-1);
  const target = current
    ? current.linked.find((r) => r.worktreeId === current.change.worktree)?.worktree
    : feature?.release.trim() || project.defaultBranch;
  const updateChecks = (
    data: FeatureMap,
    apply: (checks: NonNullable<MapChange["checks"]>) => MapChange["checks"],
  ) => {
    const changeChecks = <T extends MapChange | MapFeature>(item: T) =>
      item.id === subject?.id ? { ...item, checks: apply(item.checks ?? []) ?? [] } : item;
    return {
      ...data,
      features: data.features.map(changeChecks),
      changes: data.changes.map(changeChecks),
    };
  };
  function check(service?: string) {
    if (!subject || !target) return;
    void run(async () => {
      const identity = await loadAgentIdentity();
      // The first agent whose login is ready runs it, in the feature map's own order.
      const harness = FEATURE_MAP_HARNESSES.find(
        (each) => agentLogin(identity.accounts, each) === "ready",
      );
      if (harness === undefined)
        throw new Error(
          "Connect Codex, Claude Code or Antigravity in Settings → Agent logins before running a live check.",
        );
      if (
        !window.confirm(
          "Run a live check on " + target + " using your " + agentOf(harness).label + " login?",
        )
      )
        return;
      const prior = subject.checks?.at(-1);
      const resume =
        prior &&
        prior.target === target &&
        !prior.session &&
        (await readSessionStart(prior.key)).state !== "failed";
      const request = resume
        ? prior
        : {
            key: uid(),
            session: null,
            target,
            ...(snapshot.context ? { context: snapshot.context } : {}),
            ...(service ? { service } : {}),
            at: Date.now(),
            reports: known.filter(isOpen).map((b) => b.id),
            ...(current?.state === "Needs check" ? { step: current.index } : {}),
          };
      if (!resume)
        await persist(
          updateChecks(map, (list) => [...list, request]),
          snapshot,
        );
      const session = await startSessionNow(
        request.key,
        current?.change.worktree
          ? { _tag: "worktree", worktreeId: current.change.worktree, autoLand: false }
          : { _tag: "project", projectId: project.id, base: target, autoLand: false },
        harness,
        {
          prompt: [
            "Run a live check for " +
              ("goal" in subject ? subject.title : subject.name) +
              " on " +
              target +
              ". Follow .mend/verify.md, exercise the app and record proof artifacts for the observed results. For UI flows, pass timestamped chapters to proof_video_stop matching the flow steps; for non-UI checks (workers, CLIs, APIs, daemons), record timed assertion steps with proof_run_log. Report each missing scenario or failure. Do not edit the source or publish changes.",
            ...(request.service ? ["Check the " + request.service + " service."] : []),
            ...known.filter(isOpen).map((b) => [b.title, b.target, b.reproduction].join("\n")),
          ].join("\n\n"),
        },
      );
      const fresh = await client.fetchQuery(
        trpc.projects.featureMap.queryOptions({ id: project.id }, { staleTime: 0 }),
      );
      await persist(
        updateChecks(fresh.map, (list) =>
          list.map((a) => (a.key === request.key ? { ...a, session: session.id } : a)),
        ),
        fresh,
      );
      await refresh();
    });
  }
  const overview = () => {
    if (feature) go({ feature: feature.id }, true);
  };
  const backToMap = () => go({}, true);
  const flow = { map, all, go, edit, editable };
  const history = () => go({ history: true, ...(feature ? { feature: feature.id } : {}) });
  const priority = bug || location.history;
  const featureArea = feature ? map.areas.find((a) => a.id === feature.area)?.name : undefined;
  const featureRequires = feature
    ? map.features.filter((f) => !f.archived && feature.requires.includes(f.id))
    : [];
  const featureRequiredBy = feature
    ? map.features.filter((f) => !f.archived && f.requires.includes(feature.id))
    : [];
  const partitionedIssues = feature
    ? partitionFeatureIssues(known, externalIssues, siblings, detail)
    : undefined;
  const inSessionsView = Boolean(current && location.view === "sessions");
  // A map with nothing on it yet has no other views to switch to.
  const showViews = !interviewing && (map.features.length > 0 || map.catalogue !== undefined);
  const canStopCurrent = Boolean(
    editable &&
    current &&
    (current.change.run
      ? current.change.run.owner === viewer.userId
      : current.active && current.change.attempts.length > 0),
  );
  function stopCurrentChange() {
    if (!current) return;
    void run(async () => {
      if (
        window.confirm(
          current.state === "Queued"
            ? "Remove this change from the queue?"
            : "Stop the running sessions for this change?",
        )
      ) {
        if (current.change.run) {
          await persist(
            {
              ...map,
              changes: map.changes.map((c) =>
                c.id === current.change.id && c.run ? { ...c, run: { ...c.run, cancel: true } } : c,
              ),
            },
            snapshot,
          );
          return;
        }
        for (const r of current.linked)
          if (
            ["run", "wait", "idle"].includes(r.status.lump) &&
            current.change.attempts.some((a) => a.session === r.id)
          )
            await stopSession(r.id);
        await refresh();
      }
    });
  }
  const canvas = (
    <Canvas
      map={{
        ...map,
        features: map.features.map((f) => ({
          ...f,
          relatedProjects: f.relatedProjects?.filter((id) => visibleRepos.has(id)) ?? [],
        })),
      }}
      snapshot={snapshot}
      detail={detail}
      defaultBranch={project.defaultBranch}
      repoNamesById={repoNamesById}
      repositories={repositories}
      linearByKey={linearByKey}
      jiraByKey={jiraByKey}
      peeked={peeked}
      changes={all}
      sessions={rows}
      editable={editable}
      view={canvasView}
      onViewChange={setCanvasView}
      peek={setPeekId}
      open={(id) => go({ feature: id })}
      openChange={(featureId, changeId) => go({ feature: featureId, change: changeId })}
      openBug={(bugId) => go({ bug: bugId })}
      settings={() => edit({ mode: "Manage areas" })}
      create={(area, id) => edit({ mode: "New", area, ...(id ? { feature: id } : {}) })}
      links={() => edit({ mode: "Dependencies", ...(peeked ? { feature: peeked.id } : {}) })}
      history={() => go({ history: true })}
      move={(f, area, before) => {
        if (!f.archived) move(map.features.find((v) => v.id === f.id) ?? f, area, before);
      }}
      link={(f, dependency) => {
        if (f.requires.includes(dependency.id)) return;
        const warning = createsCycle(map, f.id, dependency.id)
          ? " This creates a dependency cycle."
          : "";
        if (window.confirm(f.name + " requires " + dependency.name + ". Add this link?" + warning))
          save({
            ...map,
            features: map.features.map((v) =>
              v.id === f.id ? { ...v, requires: [...v.requires, dependency.id] } : v,
            ),
          });
      }}
    />
  );
  return (
    <div className="flex min-w-0 flex-1 flex-col text-row max-lg:[&_button]:min-h-11 max-lg:[&_select]:min-h-11 max-lg:[&_input]:min-h-11 lg:min-h-0">
      <header
        className={cn(
          "flex shrink-0 flex-wrap items-center gap-2 border-b px-4 max-lg:py-2 lg:h-header lg:flex-nowrap",
          // The project's frame names the project and the tab; with nothing to do here, no row.
          !inDetail &&
            !showViews &&
            !hasLinearMapping &&
            !hasJiraMapping &&
            (interviewing || (!editable && !map.charter)) &&
            "hidden",
        )}
      >
        {inDetail ? (
          <div className="flex min-w-0 flex-1 items-center gap-1.5 max-lg:w-full max-lg:basis-full">
            {current ? (
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  className="-ml-2 shrink-0 text-muted-foreground"
                  onClick={() =>
                    inSessionsView
                      ? go({ feature: feature?.id, change: current.change.id }, true)
                      : feature
                        ? overview()
                        : backToMap()
                  }
                >
                  <ChevronLeftIcon className="size-4" />
                  {inSessionsView ? shortId(map, current.change) : "Changes"}
                </Button>
                <span className="text-faint">/</span>
                {inSessionsView ? (
                  <>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="shrink-0 font-mono text-muted-foreground"
                      onClick={() => go({ feature: feature?.id, change: current.change.id }, true)}
                    >
                      {shortId(map, current.change)}
                    </Button>
                    <span className="text-faint">/</span>
                    <span className="min-w-0 truncate font-semibold">Sessions and diff</span>
                  </>
                ) : (
                  <span className="shrink-0 font-mono font-semibold">
                    {shortId(map, current.change)}
                  </span>
                )}
              </>
            ) : (
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  className="-ml-2 shrink-0 text-muted-foreground"
                  onClick={backToMap}
                >
                  <ChevronLeftIcon className="size-4" />
                  Feature map
                </Button>
                {feature && location.feature && (
                  <>
                    <span className="text-faint">/</span>
                    <span className="min-w-0 truncate font-semibold">{feature.name}</span>
                  </>
                )}
                {location.bug && bug && (
                  <>
                    <span className="text-faint">/</span>
                    <span className="shrink-0 font-mono font-semibold">{shortId(map, bug)}</span>
                  </>
                )}
                {location.history && (
                  <>
                    <span className="text-faint">/</span>
                    <span className="shrink-0 font-semibold">
                      {feature ? "History" : "Project activity"}
                    </span>
                  </>
                )}
              </>
            )}
          </div>
        ) : (
          <div className="min-w-0 flex-1 max-lg:w-full max-lg:basis-full">
            {showViews && <MapSwitch projectId={project.id} current="map" counts={map.catalogue} />}
          </div>
        )}
        <div className="flex shrink-0 flex-wrap items-center gap-2 max-lg:w-full max-lg:justify-end">
          {!inDetail && hasLinearMapping && (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => {
                setError("");
                setLinearOpen(true);
              }}
            >
              Linear ({linearIssues.length})
            </Button>
          )}
          {!inDetail && hasJiraMapping && (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => {
                setError("");
                setJiraOpen(true);
              }}
            >
              Jira ({jiraIssues.length})
            </Button>
          )}
          {!inDetail && map.charter && !interviewing && (
            <Button variant="outline" onClick={() => setCharterOpen(true)}>
              Map charter
            </Button>
          )}
          {!inDetail && editable && !interviewing && (
            <Button
              variant="outline"
              disabled={busy || Boolean(map.discovery)}
              onClick={() => {
                setError("");
                discover("generate");
              }}
            >
              {map.discovery ? "Generating…" : "Generate feature map"}
            </Button>
          )}
          {inDetail && current && !inSessionsView && (
            <>
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="outline"
                      size="icon"
                      aria-label="Change actions"
                      disabled={busy}
                    >
                      <EllipsisIcon className="size-4" />
                    </Button>
                  }
                />
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    onClick={() =>
                      go({ feature: feature?.id, change: current.change.id, view: "sessions" })
                    }
                  >
                    Inspect sessions and diff
                  </DropdownMenuItem>
                  {editable && (
                    <DropdownMenuItem
                      onClick={() =>
                        show({ kind: "links", base: snapshot, change: current.change })
                      }
                    >
                      Edit change links…
                    </DropdownMenuItem>
                  )}
                  {editable && known.some(isOpen) && (
                    <DropdownMenuItem
                      onClick={() =>
                        show({ kind: "resolution", base: snapshot, change: current.change })
                      }
                    >
                      Review bug resolution…
                    </DropdownMenuItem>
                  )}
                  {editable && current.state === "Planned" && (
                    <DropdownMenuItem
                      onClick={() => edit({ mode: "Edit plan", change: current.change.id })}
                    >
                      Edit plan…
                    </DropdownMenuItem>
                  )}
                  {editable && isUnstartedPlan(current.change) && (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        variant="destructive"
                        onClick={() =>
                          show({ kind: "delete", base: snapshot, change: current.change })
                        }
                      >
                        Delete plan…
                      </DropdownMenuItem>
                    </>
                  )}
                  {canStopCurrent && (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        variant="destructive"
                        disabled={busy || current.change.run?.cancel}
                        onClick={stopCurrentChange}
                      >
                        {current.change.run?.cancel
                          ? "Stopping…"
                          : current.state === "Queued"
                            ? "Remove from queue…"
                            : "Stop change…"}
                      </DropdownMenuItem>
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
              <ChangePrimaryAction
                progress={current}
                detail={detail}
                editable={editable}
                busy={busy}
                hasStaleCheck={Boolean(
                  lastCheck && checkContextIssue(lastCheck, snapshot.context, map.bugs),
                )}
                onLaunch={() => void run(() => launch(snapshot, current))}
                onCheck={editable && !busy && !current.change.run ? check : undefined}
              />
            </>
          )}
          {inDetail && feature && !current && !priority && (
            <>
              {hasLinearMapping && (
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() => {
                    setError("");
                    setLinearOpen(true);
                  }}
                >
                  Linear ({linearIssues.length})
                </Button>
              )}
              {hasJiraMapping && (
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() => {
                    setError("");
                    setJiraOpen(true);
                  }}
                >
                  Jira ({jiraIssues.length})
                </Button>
              )}
              <Button variant="outline" onClick={history}>
                History
              </Button>
              {editable && feature.archived && (
                <Button
                  onClick={() =>
                    save({
                      ...map,
                      features: map.features.map((f) =>
                        f.id === feature.id ? { ...f, archived: false } : f,
                      ),
                    })
                  }
                >
                  Restore feature
                </Button>
              )}
              {editable && !feature.archived && (
                <Button
                  variant="outline"
                  onClick={() => edit({ mode: "Edit feature", feature: feature.id })}
                >
                  Edit feature…
                </Button>
              )}
              {editable && !feature.archived && (
                <Button
                  disabled={busy}
                  onClick={() => edit({ mode: "New change", feature: feature.id })}
                >
                  New change
                </Button>
              )}
            </>
          )}
          {editable && !current && (!inDetail || priority) && (inDetail || !interviewing) && (
            <Button
              variant={!inDetail && peeked ? "outline" : "default"}
              disabled={busy}
              onClick={() =>
                edit({
                  mode: "New",
                  ...(feature && !priority ? { feature: feature.id } : {}),
                })
              }
            >
              <PlusIcon />
              New…
            </Button>
          )}
        </div>
      </header>
      {charterOpen && map.charter && !inDetail && (
        <CharterSheet
          projectId={project.id}
          charter={map.charter}
          editable={editable}
          generating={busy || Boolean(map.discovery)}
          onClose={() => setCharterOpen(false)}
          onRegrill={() => {
            setCharterOpen(false);
            setError("");
            discover("regrill");
          }}
        />
      )}
      {editable && discovering && !map.discovery && (
        <Discovery
          regrill={discovering === "regrill"}
          detail={detail}
          viewer={viewer.userId}
          snapshot={snapshot}
          busy={busy}
          error={error}
          linearMapping={linearData?.connected ? linearData.mapping : null}
          jiraMapping={jiraData?.connected ? jiraData.mapping : null}
          jiraSite={jiraData?.connected ? { name: jiraData.siteName, url: jiraData.siteUrl } : null}
          run={run}
          persist={persist}
          close={() => {
            discover(null);
            setError("");
          }}
        />
      )}
      {!discovering && !editor && !panel && !conflict && error && (
        <p role="alert" className="px-5 py-2 text-destructive">
          {error}
        </p>
      )}
      <div className={cn("flex min-h-0 flex-1 flex-col", inDetail && "hidden")}>
        {interviewing ? (
          <GenerateStage
            projectId={project.id}
            snapshot={snapshot}
            generation={generation}
            editable={editable}
            busy={busy}
          >
            {canvas}
          </GenerateStage>
        ) : (
          <>
            <GenerationStatusBar
              detail={detail}
              snapshot={snapshot}
              generation={generation}
              linearMapping={linearData?.connected ? linearData.mapping : null}
              jiraMapping={jiraData?.connected ? jiraData.mapping : null}
              editable={editable}
              busy={busy}
              run={run}
              persist={persist}
            />
            {canvas}
          </>
        )}
      </div>
      {activity && (
        <div className={cn("min-h-0 flex-1 overflow-y-auto", !location.history && "hidden")}>
          <div className="mx-auto grid max-w-6xl gap-5 px-5 py-6 lg:px-10">
            <Activity
              key={activity.feature ?? "all"}
              {...flow}
              scope={activity.feature ?? ""}
              rows={rows}
              detail={detail}
            />
          </div>
        </div>
      )}
      {inDetail && !location.history && (
        <div
          className="flex min-h-0 flex-1 flex-col overflow-y-auto"
          key={
            location.bug ??
            (location.change ? `${location.change}:${location.view ?? "overview"}` : undefined) ??
            location.feature ??
            "detail"
          }
        >
          <div
            className={cn(
              "mx-auto flex w-full flex-1 flex-col gap-6 px-5 py-7 break-words lg:px-10",
              current && !inSessionsView ? "max-w-conversation" : "max-w-settings",
            )}
          >
            {location.bug ? (
              bug ? (
                <Report
                  {...flow}
                  bug={bug}
                  project={project.id}
                  unlink={(id) =>
                    save({
                      ...map,
                      bugs: map.bugs.map((b) =>
                        b.id === bug.id ? { ...b, fixes: b.fixes.filter((c) => c !== id) } : b,
                      ),
                    })
                  }
                  reopen={() =>
                    save({
                      ...map,
                      bugs: map.bugs.map((b) =>
                        b.id === bug.id
                          ? {
                              ...b,
                              history: [
                                ...b.history,
                                {
                                  state: "Reopened",
                                  at: Date.now(),
                                  by,
                                  note: "",
                                  duplicate: null,
                                },
                              ],
                            }
                          : b,
                      ),
                    })
                  }
                />
              ) : (
                <p>This report is unavailable.</p>
              )
            ) : location.change && !current ? (
              <p>This change is unavailable.</p>
            ) : current && inSessionsView ? (
              <ChangeMachinery
                progress={current}
                detail={detail}
                projectId={project.id}
                shortChangeId={shortId(map, current.change)}
                canStop={canStopCurrent}
                stopping={Boolean(busy || current.change.run?.cancel)}
                onStop={stopCurrentChange}
              />
            ) : current ? (
              <ChangeCheckIn
                progress={current}
                feature={feature}
                snapshot={snapshot}
                detail={detail}
                rows={rows}
                knownBugs={known}
                externalIssues={externalIssues}
                workContext={workContext}
                targetName={target}
                viewerId={viewer.userId}
                editable={editable}
                busy={busy}
                walkthroughOpen={walkthroughOpen}
                setWalkthroughOpen={setWalkthroughOpen}
                walkthroughSeek={walkthroughSeek}
                onGo={go}
                onEdit={edit}
                onAccept={() =>
                  save({
                    ...map,
                    changes: map.changes.map((c) =>
                      c.id !== current.change.id
                        ? c
                        : {
                            ...c,
                            updatedAt: Date.now(),
                            attempts: c.attempts.map((a) =>
                              a.step === current.index && a.slot === current.slot
                                ? { ...a, accepted: true }
                                : a,
                            ),
                          },
                    ),
                  })
                }
                onCheck={editable && !busy && !current.change.run ? check : undefined}
                onReview={(d) => {
                  if (!subject) return;
                  const change = updateChecks(map, (list) =>
                    list.map((a) =>
                      a.session === d.session
                        ? { ...a, review: { ...d, step: current.index, at: Date.now(), by } }
                        : a,
                    ),
                  );
                  save({
                    ...change,
                    changes: change.changes.map((c) =>
                      c.id === current.change.id &&
                      current.state === "Needs check" &&
                      c.checks?.at(-1)?.step === current.index &&
                      d.verdict === "Passed"
                        ? {
                            ...c,
                            launchError: null,
                            attempts: c.attempts.map((a) =>
                              a.step === current.index ? { ...a, verified: true } : a,
                            ),
                          }
                        : c,
                    ),
                    bugs: change.bugs.map((b) =>
                      d.verdict === "Passed" && b.autoClose && d.bugs.includes(b.id) && isOpen(b)
                        ? {
                            ...b,
                            history: [
                              ...b.history,
                              {
                                state: "Fixed",
                                at: Date.now(),
                                by,
                                note: d.note,
                                duplicate: null,
                              },
                            ],
                          }
                        : b,
                    ),
                  });
                }}
              />
            ) : feature ? (
              <>
                {/* Compact Feature Identity Block (Doop Frame 8: Context & Backlog) */}
                <div className="grid gap-2">
                  <div className="flex flex-wrap items-baseline gap-3">
                    <h2
                      id="feature-heading"
                      tabIndex={-1}
                      className="text-page font-semibold wrap-anywhere"
                    >
                      {feature.name}
                    </h2>
                    {feature.archived && (
                      <span className="text-meta text-muted-foreground">Archived</span>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-meta text-muted-foreground">
                    <span>{featureArea ?? "Unassigned"}</span>
                    {specs[0] && (
                      <>
                        <span className="text-faint">·</span>
                        {/^https?:\/\//i.test(specs[0].path) ? (
                          <a
                            href={specs[0].path}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 font-mono text-2xs text-info hover:underline"
                          >
                            <FileTextIcon className="size-3" />
                            {specs[0].title}
                          </a>
                        ) : (
                          <button
                            type="button"
                            className="inline-flex items-center gap-1 font-mono text-2xs text-info hover:underline"
                            onClick={() => specs[0] && setViewingSpec(specs[0])}
                          >
                            <FileTextIcon className="size-3" />
                            {specs[0].path}
                          </button>
                        )}
                      </>
                    )}
                    {featureRequires.length > 0 && (
                      <>
                        <span className="text-faint">·</span>
                        <button
                          type="button"
                          className="text-info hover:underline"
                          onClick={() => edit({ mode: "Dependencies", feature: feature.id })}
                        >
                          Requires {featureRequires.length}{" "}
                          {featureRequires.length === 1 ? "feature" : "features"}
                        </button>
                      </>
                    )}
                    {featureRequiredBy.length > 0 && (
                      <>
                        <span className="text-faint">·</span>
                        <button
                          type="button"
                          className="text-info hover:underline"
                          onClick={() => edit({ mode: "Dependencies", feature: feature.id })}
                        >
                          Used by {featureRequiredBy.length}{" "}
                          {featureRequiredBy.length === 1 ? "feature" : "features"}
                        </button>
                      </>
                    )}
                  </div>
                  {feature.description && (
                    <div className="pt-1 text-prose text-foreground-2">
                      <RichText
                        text={feature.description}
                        urlTransform={(href, key) => (key === "href" ? hrefOf(href) : null)}
                      />
                    </div>
                  )}
                </div>

                {/* Clean Tab Strip */}
                <Tabs
                  value={activeTab}
                  onValueChange={(next) => {
                    if (
                      next === "overview" ||
                      next === "flows" ||
                      next === "state" ||
                      next === "schema" ||
                      next === "apis" ||
                      next === "queries" ||
                      next === "code"
                    )
                      go({ feature: feature.id, tab: next }, true);
                  }}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-0.5">
                    <TabsList
                      variant="line"
                      className="h-auto min-h-tab-strip flex-wrap justify-start gap-x-5 gap-y-1 p-0"
                    >
                      <TabsTrigger value="overview" className="px-0 pb-2 text-row">
                        Overview
                      </TabsTrigger>
                      {hasFlows && (
                        <TabsTrigger value="flows" className="px-0 pb-2 text-row">
                          User flows
                        </TabsTrigger>
                      )}
                      {hasStateMachines && (
                        <TabsTrigger value="state" className="px-0 pb-2 text-row">
                          State machine
                        </TabsTrigger>
                      )}
                      {hasSchema && (
                        <TabsTrigger value="schema" className="px-0 pb-2 text-row">
                          Database schema
                        </TabsTrigger>
                      )}
                      {(hasApis || activeTab === "apis") && (
                        <TabsTrigger value="apis" className="px-0 pb-2 text-row">
                          APIs{" "}
                          <span className="text-meta font-normal text-muted-foreground tabular-nums">
                            {ownCatalogue.operations.length || null}
                          </span>
                        </TabsTrigger>
                      )}
                      {(hasQueries || activeTab === "queries") && (
                        <TabsTrigger value="queries" className="px-0 pb-2 text-row">
                          Queries{" "}
                          <span className="text-meta font-normal text-muted-foreground tabular-nums">
                            {ownCatalogue.queries.length || null}
                          </span>
                        </TabsTrigger>
                      )}
                      <TabsTrigger value="code" className="px-0 pb-2 text-row">
                        Code &amp; checks
                      </TabsTrigger>
                    </TabsList>
                    {indexedAt && (
                      <span className="text-meta text-muted-foreground">
                        Indexed at <span className="font-mono text-2xs">{indexedAt}</span>
                      </span>
                    )}
                  </div>

                  {/* Clean Feature Overview: Active changes · Unassigned issues · Agent context */}
                  <TabsContent value="overview" className="grid gap-7 pt-6">
                    <section>
                      <div className="flex items-baseline justify-between gap-2 border-b pb-2.5">
                        <h3 className="text-row font-semibold">Active changes</h3>
                        <span className="text-meta text-muted-foreground">
                          {siblings.length} {siblings.length === 1 ? "change" : "changes"}
                        </span>
                      </div>
                      {siblings.length > 0 ? (
                        <div className="divide-y border-b">
                          {siblings.map((p) => {
                            const changeBugs = map.bugs.filter(
                              (b) => b.fixes.includes(p.change.id) && isOpen(b),
                            );
                            const changeExt = issuesForChange(p.change, p.linked, detail);
                            const changePulls = changePullRequests(detail, p.change.worktree);
                            const resolves = [
                              ...changeBugs.map((b) => shortId(map, b)),
                              ...changeExt.map((i) => i.key),
                            ];
                            return (
                              <div
                                key={p.change.id}
                                className="flex flex-wrap items-center justify-between gap-3 py-3.5"
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="font-medium text-foreground">
                                    <span className="mr-2 font-mono text-meta text-muted-foreground">
                                      {shortId(map, p.change)}
                                    </span>
                                    {p.change.title}
                                  </div>
                                  <div className="mt-0.5 text-meta text-muted-foreground">
                                    <span
                                      className={cn(
                                        p.state === "Waiting on you" && "font-medium text-warning",
                                        p.state === "Failed" && "font-medium text-destructive",
                                      )}
                                    >
                                      {p.state}
                                    </span>
                                    {resolves.length > 0 ? (
                                      <>
                                        {" · Resolves "}
                                        <span className="font-mono text-2xs">
                                          {resolves.join(", ")}
                                        </span>
                                      </>
                                    ) : null}
                                    {changePulls.length > 0 ? (
                                      <>
                                        {" · "}
                                        <span className="font-mono text-2xs">
                                          {changePulls.map(pullRequestName).join(", ")}
                                        </span>
                                      </>
                                    ) : null}
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  className="inline-flex shrink-0 items-center gap-1 font-medium text-info hover:underline"
                                  onClick={() => go({ feature: feature.id, change: p.change.id })}
                                >
                                  Open change
                                  <ArrowRightIcon className="size-3.5" />
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="flex flex-wrap items-center justify-between gap-2 border-b py-3.5 text-meta text-muted-foreground">
                          <span>No active changes on this feature.</span>
                          {editable && !feature.archived ? (
                            <button
                              type="button"
                              className="font-medium text-info hover:underline"
                              onClick={() => edit({ mode: "New change", feature: feature.id })}
                            >
                              Start a change
                            </button>
                          ) : null}
                        </div>
                      )}
                    </section>

                    <section>
                      <div className="flex flex-wrap items-baseline justify-between gap-2 border-b pb-2.5">
                        <h3 className="text-row font-semibold">Unassigned issues</h3>
                        <div className="flex flex-wrap items-center gap-3 text-meta text-muted-foreground">
                          {partitionedIssues ? (
                            <span>
                              {partitionedIssues.unassignedBugs.length +
                                partitionedIssues.unassignedExternal.length}{" "}
                              unassigned
                              {partitionedIssues.linkedBugs.length +
                                partitionedIssues.linkedExternal.length >
                              0
                                ? ` · ${
                                    partitionedIssues.linkedBugs.length +
                                    partitionedIssues.linkedExternal.length
                                  } linked`
                                : ""}
                            </span>
                          ) : null}
                          {partitionedIssues &&
                          partitionedIssues.linkedBugs.length +
                            partitionedIssues.linkedExternal.length >
                            0 ? (
                            <button
                              type="button"
                              className="font-medium text-info hover:underline"
                              onClick={() => setShowLinkedIssues((v) => !v)}
                            >
                              {showLinkedIssues
                                ? "Hide linked issues"
                                : `Show linked issues (${
                                    partitionedIssues.linkedBugs.length +
                                    partitionedIssues.linkedExternal.length
                                  })`}
                            </button>
                          ) : null}
                          {editable && !feature.archived ? (
                            <button
                              type="button"
                              className="font-medium text-info hover:underline"
                              onClick={() => edit({ mode: "Report a bug", feature: feature.id })}
                            >
                              Report a bug
                            </button>
                          ) : null}
                        </div>
                      </div>
                      {partitionedIssues &&
                      (partitionedIssues.unassignedBugs.length > 0 ||
                        partitionedIssues.unassignedExternal.length > 0) ? (
                        <div>
                          {partitionedIssues.unassignedBugs.map((b) => (
                            <RecordLine
                              key={b.id}
                              kind="bug"
                              title={shortId(map, b) + " · " + b.title}
                              state={bugState(b, all) ?? ""}
                              open={() => go({ bug: b.id })}
                            />
                          ))}
                          {partitionedIssues.unassignedExternal.map((item) => (
                            <ExternalIssueLine key={`${item.source}:${item.key}`} issue={item} />
                          ))}
                        </div>
                      ) : (
                        <div className="flex flex-wrap items-center justify-between gap-2 border-b py-3.5 text-meta text-muted-foreground">
                          <span>No unassigned bugs or tickets on this feature.</span>
                        </div>
                      )}
                      {showLinkedIssues &&
                      partitionedIssues &&
                      (partitionedIssues.linkedBugs.length > 0 ||
                        partitionedIssues.linkedExternal.length > 0) ? (
                        <div className="pt-1">
                          {partitionedIssues.linkedBugs.map((b) => (
                            <RecordLine
                              key={b.id}
                              kind="bug"
                              title={shortId(map, b) + " · " + b.title}
                              state={bugState(b, all) ?? ""}
                              open={() => go({ bug: b.id })}
                            />
                          ))}
                          {partitionedIssues.linkedExternal.map((item) => (
                            <ExternalIssueLine key={`${item.source}:${item.key}`} issue={item} />
                          ))}
                        </div>
                      ) : null}
                    </section>

                    <section>
                      <div className="flex items-baseline justify-between gap-2 border-b pb-2.5">
                        <h3 className="text-row font-semibold">Agent context</h3>
                        <span className="text-meta text-muted-foreground">
                          Loaded automatically into every new change here
                        </span>
                      </div>
                      <div className="divide-y border-b">
                        <div className="grid gap-2 py-3.5 sm:grid-cols-[160px_1fr_auto] sm:items-center sm:gap-4">
                          <div className="flex items-center gap-2.5 font-medium text-foreground">
                            <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
                            <span>Specification</span>
                          </div>
                          <div className="min-w-0">
                            {specs[0] ? (
                              <>
                                <div className="truncate font-mono text-meta text-foreground">
                                  {specs[0].path}
                                </div>
                                <div className="mt-0.5 text-meta text-muted-foreground">
                                  {specs[0].title}
                                  {specs.length > 1 ? ` · +${specs.length - 1} more` : ""}
                                </div>
                              </>
                            ) : (
                              <span className="text-meta text-muted-foreground">
                                No specification attached yet
                              </span>
                            )}
                          </div>
                          <div className="text-row">
                            {specs[0] ? (
                              /^https?:\/\//i.test(specs[0].path) ? (
                                <a
                                  href={specs[0].path}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="font-medium text-info hover:underline"
                                >
                                  Open spec
                                </a>
                              ) : (
                                <button
                                  type="button"
                                  className="font-medium text-info hover:underline"
                                  onClick={() => specs[0] && setViewingSpec(specs[0])}
                                >
                                  View spec
                                </button>
                              )
                            ) : editable && !feature.archived ? (
                              <button
                                type="button"
                                className="font-medium text-info hover:underline"
                                onClick={() => edit({ mode: "Edit feature", feature: feature.id })}
                              >
                                Attach spec
                              </button>
                            ) : null}
                          </div>
                        </div>

                        <div className="grid gap-2 py-3.5 sm:grid-cols-[160px_1fr_auto] sm:items-center sm:gap-4">
                          <div className="flex items-center gap-2.5 font-medium text-foreground">
                            <LayersIcon className="size-3.5 shrink-0 text-muted-foreground" />
                            <span>Structure</span>
                          </div>
                          <div className="min-w-0">
                            <div className="text-row text-foreground">
                              {[
                                arch?.flows?.length
                                  ? `${arch.flows.length} ${arch.flows.length === 1 ? "user flow" : "user flows"}`
                                  : null,
                                arch?.stateMachines?.length
                                  ? `${arch.stateMachines.length} ${arch.stateMachines.length === 1 ? "state machine" : "state machines"}`
                                  : null,
                                arch?.schema?.tables.length
                                  ? `${arch.schema.tables.length} ${arch.schema.tables.length === 1 ? "table" : "tables"}`
                                  : null,
                                feature.evidence?.files.length
                                  ? `${feature.evidence.files.length} source ${feature.evidence.files.length === 1 ? "file" : "files"}`
                                  : null,
                              ]
                                .filter(Boolean)
                                .join(" · ") || "Not mapped yet"}
                            </div>
                            <div className="mt-0.5 text-meta text-muted-foreground">
                              {arch?.commit
                                ? arch.commits === undefined
                                  ? `Kept in sync with ${project.defaultBranch} at ${arch.commit.slice(0, 7)}`
                                  : `Read at ${readingWords(arch, feature.repositories)}`
                                : "Map architecture to derive flows, states, and schema from code"}
                            </div>
                          </div>
                          <div className="flex items-center gap-3 text-row">
                            {feature.checks?.length ? (
                              <button
                                type="button"
                                className="font-medium text-info hover:underline"
                                onClick={() => setWalkthroughOpen(true)}
                              >
                                Last check
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="font-medium text-info hover:underline"
                              onClick={() =>
                                go({ feature: feature.id, tab: hasFlows ? "flows" : "code" }, true)
                              }
                            >
                              Browse tabs
                            </button>
                          </div>
                        </div>

                        <div className="grid gap-2 py-3.5 sm:grid-cols-[160px_1fr_auto] sm:items-center sm:gap-4">
                          <div className="flex items-center gap-2.5 font-medium text-foreground">
                            <GitBranchIcon className="size-3.5 shrink-0 text-muted-foreground" />
                            <span>Dependencies</span>
                          </div>
                          <div className="min-w-0">
                            <div className="text-row text-foreground">
                              {featureRequires.length > 0
                                ? featureRequires.map((f) => f.name).join(" · ")
                                : "No upstream dependencies"}
                            </div>
                            <div className="mt-0.5 text-meta text-muted-foreground">
                              {workContext && workContext.upstreamActive.length > 0
                                ? `Upstream ${workContext.upstreamActive.map((u) => `${u.changeId} on ${u.feature.name}`).join(", ")} currently active`
                                : featureRequiredBy.length > 0
                                  ? `Used by ${featureRequiredBy.map((f) => f.name).join(", ")}`
                                  : "No downstream features linked"}
                            </div>
                          </div>
                          <div className="text-row">
                            <button
                              type="button"
                              className="font-medium text-info hover:underline"
                              onClick={backToMap}
                            >
                              View on map
                            </button>
                          </div>
                        </div>
                      </div>
                    </section>
                  </TabsContent>

                  {hasFlows && arch && (
                    <TabsContent value="flows" className="grid gap-5 pt-5">
                      <UserFlowsTab
                        architecture={arch}
                        overlay={archOverlay}
                        repositories={repositories}
                        onOpenChange={(changeId) => go({ feature: feature.id, change: changeId })}
                        onSeekWalkthrough={(atMs) => {
                          setWalkthroughSeek({ atMs, nonce: Date.now() });
                          setWalkthroughOpen(true);
                        }}
                      />
                    </TabsContent>
                  )}

                  {hasStateMachines && arch && (
                    <TabsContent value="state" className="grid gap-5 pt-5">
                      <StateMachineTab
                        architecture={arch}
                        overlay={archOverlay}
                        repositories={repositories}
                        onOpenChange={(changeId) => go({ feature: feature.id, change: changeId })}
                      />
                    </TabsContent>
                  )}

                  {hasSchema && arch?.schema && (
                    <TabsContent value="schema" className="grid gap-5 pt-5">
                      <DatabaseSchemaTab
                        architecture={arch}
                        schema={arch.schema}
                        overlay={archOverlay}
                        features={map.features}
                        repositories={repositories}
                        onOpenChange={(changeId) => go({ feature: feature.id, change: changeId })}
                        onOpenFeature={(featureId) => go({ feature: featureId })}
                      />
                    </TabsContent>
                  )}

                  {(["apis", "queries"] as const).map((kind) => (
                    <TabsContent key={kind} value={kind} className="pt-5">
                      <FeatureCatalogueTab
                        projectId={project.id}
                        featureId={feature.id}
                        show={kind}
                      />
                    </TabsContent>
                  ))}

                  <TabsContent value="code" className="grid gap-5 pt-5">
                    <dl className="grid divide-y border-y">
                      <div className="grid gap-1 py-3 lg:grid-cols-[160px_1fr]">
                        <dt className="text-meta text-muted-foreground">Files</dt>
                        <dd className="min-w-0">
                          {feature.evidence ? (
                            <SourceFiles
                              repositories={repositories}
                              at={feature.evidence}
                              files={feature.evidence.files}
                            />
                          ) : (
                            <span className="text-muted-foreground">
                              Run Generate feature map to map source files.
                            </span>
                          )}
                        </dd>
                      </div>
                      {runtimeLabel && (
                        <div className="grid gap-1 py-3 lg:grid-cols-[160px_1fr]">
                          <dt className="text-meta text-muted-foreground">Runtime</dt>
                          <dd className="text-foreground-2">{runtimeLabel}</dd>
                        </div>
                      )}
                      {feature.evidence && feature.evidence.services.length > 0 && (
                        <div className="grid gap-1 py-3 lg:grid-cols-[160px_1fr]">
                          <dt className="text-meta text-muted-foreground">Services</dt>
                          <dd className="font-mono text-meta">
                            {feature.evidence.services.join(", ")}
                          </dd>
                        </div>
                      )}
                      {feature.evidence && feature.evidence.routes.length > 0 && (
                        <div className="grid gap-1 py-3 lg:grid-cols-[160px_1fr]">
                          <dt className="text-meta text-muted-foreground">Routes</dt>
                          <dd className="font-mono text-meta">
                            {feature.evidence.routes.join(", ")}
                          </dd>
                        </div>
                      )}
                      {feature.evidence && (
                        <div className="grid gap-1 py-3 lg:grid-cols-[160px_1fr]">
                          <dt className="text-meta text-muted-foreground">Verification check</dt>
                          <dd className="whitespace-pre-wrap">{feature.evidence.verify}</dd>
                        </div>
                      )}
                      {ownRepositories.length > 0 && (
                        <div className="grid gap-1 py-3 lg:grid-cols-[160px_1fr]">
                          <dt className="text-meta text-muted-foreground">
                            {ownRepositories.length === 1 ? "Repository" : "Repositories"}
                          </dt>
                          <dd className="font-mono text-meta">
                            {ownRepositories.map(({ name }) => name).join(", ")}
                          </dd>
                        </div>
                      )}
                      {!!feature.relatedProjects?.length && (
                        <div className="grid gap-1 py-3 lg:grid-cols-[160px_1fr]">
                          <dt className="text-meta text-muted-foreground">Related projects</dt>
                          <dd className="flex flex-wrap gap-3">
                            {repos
                              .filter((r) => feature.relatedProjects?.includes(r.id))
                              .map((r) => (
                                <Link
                                  className="text-info hover:underline"
                                  to="/projects/$projectId"
                                  params={{ projectId: r.id }}
                                  key={r.id}
                                >
                                  {r.name}
                                </Link>
                              ))}
                          </dd>
                        </div>
                      )}
                      {specs.length > 0 && (
                        <div className="grid gap-1 py-3 lg:grid-cols-[160px_1fr]">
                          <dt className="text-meta text-muted-foreground">Specs and guides</dt>
                          <dd className="grid gap-1.5">
                            {specs.map((spec) =>
                              /^https?:\/\//i.test(spec.path) ? (
                                <a
                                  key={spec.path}
                                  href={spec.path}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="text-info hover:underline"
                                >
                                  {spec.title}
                                </a>
                              ) : (
                                <button
                                  key={spec.path}
                                  type="button"
                                  className="w-fit text-left text-info hover:underline"
                                  onClick={() => setViewingSpec(spec)}
                                >
                                  {spec.title}{" "}
                                  <span className="font-mono text-2xs text-muted-foreground">
                                    {spec.path}
                                  </span>
                                </button>
                              ),
                            )}
                          </dd>
                        </div>
                      )}
                      {feature.evidence && (
                        <div className="grid gap-1 py-3 lg:grid-cols-[160px_1fr]">
                          <dt className="text-meta text-muted-foreground">Discovery session</dt>
                          <dd>
                            <Link
                              className="text-info hover:underline"
                              target="_blank"
                              {...sessionLink(feature.evidence.session)}
                            >
                              Open discovery session
                            </Link>
                          </dd>
                        </div>
                      )}
                      {editable && !feature.archived && (
                        <div className="grid gap-1 py-3 lg:grid-cols-[160px_1fr]">
                          <dt className="text-meta text-muted-foreground">Architecture</dt>
                          <dd className="flex flex-wrap items-center gap-3">
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={busy}
                              onClick={() => {
                                setError("");
                                setScanningArch(true);
                              }}
                            >
                              {feature.architectureScan
                                ? "Review architecture scan"
                                : feature.architecture
                                  ? "Refresh architecture"
                                  : "Map architecture"}
                            </Button>
                            <span className="text-meta text-muted-foreground">
                              {arch
                                ? `Mapped at ${readingWords(arch, feature.repositories)}`
                                : "Derive User flows, State machine, and Database schema from code."}
                            </span>
                          </dd>
                        </div>
                      )}
                    </dl>
                  </TabsContent>
                </Tabs>
              </>
            ) : (
              <p>This feature is unavailable.</p>
            )}
          </div>
        </div>
      )}
      {feature && !current && (
        <WalkthroughSideSheet
          open={walkthroughOpen}
          onOpenChange={setWalkthroughOpen}
          title={
            lastCheck?.runLog ||
            ["worker", "cli", "api", "library"].includes(featureKind(feature) ?? "")
              ? "Last runtime check"
              : "Live check"
          }
          targetName={target}
          subject={feature}
          contextIssue={lastCheck ? checkContextIssue(lastCheck, snapshot.context, map.bugs) : null}
          bugs={known.filter((b) => isOpen(b) && !!b.target && !!b.reproduction)}
          sessions={rows}
          rows={linked}
          detail={detail}
          seekRequest={walkthroughSeek}
          check={editable && !busy && !feature.archived ? check : undefined}
          review={(d) => {
            if (!subject) return;
            const change = updateChecks(map, (list) =>
              list.map((a) =>
                a.session === d.session
                  ? { ...a, review: { ...d, step: 0, at: Date.now(), by } }
                  : a,
              ),
            );
            save({
              ...change,
              bugs: change.bugs.map((b) =>
                d.verdict === "Passed" && b.autoClose && d.bugs.includes(b.id) && isOpen(b)
                  ? {
                      ...b,
                      history: [
                        ...b.history,
                        {
                          state: "Fixed",
                          at: Date.now(),
                          by,
                          note: d.note,
                          duplicate: null,
                        },
                      ],
                    }
                  : b,
              ),
            });
          }}
        />
      )}
      {editable && scanningArch && feature && (
        <ArchitectureScanDialog
          detail={detail}
          viewer={viewer.userId}
          snapshot={snapshot}
          feature={feature}
          busy={busy}
          error={error}
          run={run}
          persist={persist}
          close={() => {
            setScanningArch(false);
            setError("");
          }}
        />
      )}
      {viewingSpec && (
        <SpecViewerDialog
          {...placeOf(viewingSpec.path)}
          spec={viewingSpec}
          onClose={() => setViewingSpec(null)}
        />
      )}
      {conflict && (
        <Overlay
          open
          showCloseButton={false}
          title="Worktree busy"
          size="md"
          onOpenChange={() => {
            if (!busy) setConflict(null);
          }}
          footer={
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" disabled={busy} onClick={() => setConflict(null)}>
                Cancel
              </Button>
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => void run(() => launch(conflict.base, conflict.progress, "queue"))}
              >
                Queue
              </Button>
              <Button
                disabled={busy}
                onClick={() => void run(() => launch(conflict.base, conflict.progress, "separate"))}
              >
                Start in separate worktree
              </Button>
            </div>
          }
        >
          <p>
            “{conflict.target.title}” is using {conflict.target.target}. Queue “
            {conflict.progress.change.title}” until it is free or start separately from the project
            default branch. A separate worktree won't include local edits.
          </p>
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
        </Overlay>
      )}
      {panel?.kind === "links" && (
        <EditLinks
          map={panel.base.map}
          change={panel.change}
          close={closeDialog}
          busy={busy}
          error={error}
          openBug={(id) => {
            closeDialog();
            go({ bug: id });
          }}
          save={(features, bugs) =>
            void run(async () => {
              const c = panel.change;
              const selectedBugs = (m: FeatureMap) =>
                m.bugs.filter((b) => b.fixes.includes(c.id)).map((b) => b.id);
              const active = map.changes.find((ch) => ch.id === c.id);
              if (
                !active ||
                active.features.join() !== panel.change.features.join() ||
                selectedBugs(map).join() !== selectedBugs(panel.base.map).join()
              )
                throw new Error(
                  "Someone edited the links. Close and reopen to review their changes.",
                );
              // A workflow may advance while this sheet is open. Apply only the links.
              await persist(changeLinks(map, c.id, features, bugs), snapshot);
              closeDialog();
              if (location.feature && !features.includes(location.feature)) {
                const next = features[0];
                go(
                  {
                    change: c.id,
                    ...(next ? { feature: next } : {}),
                  },
                  true,
                );
              }
            })
          }
        />
      )}
      {panel?.kind === "resolution" && (
        <ReviewResolution
          map={map}
          change={panel.change}
          close={closeDialog}
          busy={busy}
          error={error}
          by={by}
          save={(data) =>
            run(async () => {
              await persist(data, snapshot);
            })
          }
        />
      )}
      {panel?.kind === "delete" && current && (
        <Overlay
          open
          showCloseButton={false}
          title="Delete plan"
          size="sm"
          onOpenChange={() => {
            if (!busy) closeDialog();
          }}
          footer={
            <>
              <Button variant="outline" disabled={busy} onClick={closeDialog}>
                Cancel
              </Button>
              <Button
                variant="destructive"
                disabled={busy || !isUnstartedPlan(current.change)}
                onClick={() =>
                  void run(async () => {
                    await persist(deletePlan(panel.base.map, panel.change.id), panel.base);
                    closeDialog();
                    const callers = stack.filter((s) => s.change !== panel.change.id);
                    setStack(callers.slice(0, -1));
                    navigate(
                      callers.at(-1) ?? (feature ? { feature: feature.id } : { history: true }),
                      true,
                    );
                    if (!callers.length && !feature) rememberActivity({ history: true });
                  })
                }
              >
                Delete plan
              </Button>
            </>
          }
        >
          {isUnstartedPlan(current.change) ? (
            <p>Delete “{panel.change.title}”? Linked bugs and their history will remain.</p>
          ) : (
            <p>This change has started and can no longer be deleted.</p>
          )}
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
        </Overlay>
      )}
      {linearOpen && (
        <LinearIssuesDialog
          open
          projectId={project.id}
          map={map}
          changes={all}
          editable={editable}
          busy={busy}
          error={error}
          onClose={() => {
            setLinearOpen(false);
            setError("");
          }}
          onAttachFeature={(featureId, linearIssue) =>
            void run(async () => {
              await persist(attachLinearIssueToFeature(map, featureId, linearIssue), snapshot);
            })
          }
          onStartChange={(linearIssue, linkedFeatureIds) => {
            const targetFeatures =
              linkedFeatureIds.length > 0 ? linkedFeatureIds : feature ? [feature.id] : [];
            edit({
              mode: "New change",
              linearIssue,
              ...(targetFeatures.length > 0 ? { features: targetFeatures } : {}),
            });
          }}
          onOpenFeature={(featureId) => go({ feature: featureId })}
          onOpenChange={(changeId, featureId) =>
            go({ change: changeId, ...(featureId ? { feature: featureId } : {}) })
          }
        />
      )}
      {jiraOpen && (
        <JiraIssuesDialog
          open
          projectId={project.id}
          map={map}
          changes={all}
          editable={editable}
          busy={busy}
          error={error}
          onClose={() => {
            setJiraOpen(false);
            setError("");
          }}
          onAttachFeature={(featureId, jiraIssue) =>
            void run(async () => {
              await persist(attachJiraIssueToFeature(map, featureId, jiraIssue), snapshot);
            })
          }
          onStartChange={(jiraIssue, linkedFeatureIds) => {
            const targetFeatures =
              linkedFeatureIds.length > 0 ? linkedFeatureIds : feature ? [feature.id] : [];
            edit({
              mode: "New change",
              jiraIssue,
              ...(targetFeatures.length > 0 ? { features: targetFeatures } : {}),
            });
          }}
          onOpenFeature={(featureId) => go({ feature: featureId })}
          onOpenChange={(changeId, featureId) =>
            go({ change: changeId, ...(featureId ? { feature: featureId } : {}) })
          }
        />
      )}
      {editor && (
        <Editor
          {...editor}
          linearIssues={linearIssues}
          jiraIssues={jiraIssues}
          setups={detail.sessions
            .filter((s) => s.purpose === "setup")
            .toSorted((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
            .map((s) => ({ id: s.worktreeId, name: "Setup session · " + s.branch }))}
          rows={rows}
          project={project.id}
          storageKey={"mend:discovery:" + viewer.userId + ":" + project.id}
          by={by}
          error={error}
          busy={busy}
          close={() => {
            setEditor(null);
            if (location.review) go({}, true);
            setError("");
          }}
          save={save}
        />
      )}
    </div>
  );
}
