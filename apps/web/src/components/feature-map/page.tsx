import {
  FeatureMap,
  featureHref,
  isUnstartedPlan,
  checkContextIssue,
  overlayActiveWorkOnArchitecture,
  splitMapFiles,
  type FeatureMapSnapshot,
  type FeatureSpec,
  type MapChange,
  type MapFeature,
} from "@mend/domain/workbench";
import { Button } from "@mend/ui/components/ui/button";
import { NativeSelect } from "@mend/ui/components/ui/native-select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@mend/ui/components/ui/tabs";
import { cn } from "@mend/ui/lib/utils";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Schema } from "effect";
import { ChevronLeftIcon, PlusIcon } from "lucide-react";
import { useRef, useState } from "react";

import { SidebarToggle } from "#/components/app-sidebar";
import { useProjectSessionRows } from "#/components/project/use-project-session-rows";
import { Overlay } from "#/components/projects/overlay";
import { RichText } from "#/components/session/rich-text";
import { type ProjectDetailDto, startSessionNow, stopSession, readSessionStart } from "#/lib/api";
import { agentLogin } from "#/lib/new-session";
import { sessionLink } from "#/lib/session-sheet";
import { signedInOptions } from "#/lib/sign-in";
import { useTRPC } from "#/lib/trpc";
import { useViewer } from "#/lib/use-viewer";

import { Activity, RecordLine, Report } from "./activity.tsx";
import { Answer } from "./answer.tsx";
import { ArchitectureScanDialog } from "./architecture-scan.tsx";
import { DatabaseSchemaTab, StateMachineTab, UserFlowsTab } from "./architecture-tabs.tsx";
import { Attachments } from "./attachments.tsx";
import { Canvas, INITIAL_CANVAS_VIEW, type CanvasView } from "./canvas.tsx";
import { Discovery, SourceFiles } from "./discovery.tsx";
import { Editor, type Destination, type FeatureTab, type FormRequest } from "./editor.tsx";
import { Evidence, LiveCheckSection, SessionsSection } from "./evidence.tsx";
import { FeatureUpdate, useFeatureThreads } from "./feature-update.tsx";
import {
  busyTarget,
  changeLinks,
  bugDate,
  deletePlan,
  createsCycle,
  featureRuntimeLabel,
  featureSpecs,
  featureWorkContext,
  issuesForChange,
  issuesForFeature,
  reconcile,
  resolveArchitectureCommit,
  bugState,
  isOpen,
  progress,
  shortId,
  slotsFor,
  sortChanges,
  uid,
  type Progress,
} from "./model.ts";
import { EditLinks, ReviewResolution } from "./relationships.tsx";
import { ExternalIssueLine, SpecStrip, SpecViewerDialog } from "./spec-viewer.tsx";
import { useChangeScopes } from "./use-change-scope.ts";
import type { SeekRequest } from "./walkthrough-player.tsx";

interface Props {
  detail: ProjectDetailDto;
  snapshot: FeatureMapSnapshot;
  location: Destination;
  navigate: (to: Destination, replace: boolean) => void;
}

export function FeatureMapPage({ detail, snapshot, location, navigate }: Props) {
  const threads = useFeatureThreads();
  const trpc = useTRPC();
  const client = useQueryClient();
  const { account } = useViewer();
  const viewer = useSuspenseQuery(signedInOptions(trpc)).data;
  const by = account.name || "Project member";
  const rows = useProjectSessionRows(detail);
  const project = detail.project;
  const editable = detail.capabilities.manage;
  const { map } = snapshot;
  const [discovering, discover] = useState(false);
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
  const [walkthroughSeek, setWalkthroughSeek] = useState<SeekRequest | null>(null);
  const [canvasView, setCanvasView] = useState<CanvasView>(INITIAL_CANVAS_VIEW);
  const feature = map.features.find(
    (f) => f.id === (location.feature ?? current?.change.features[0]),
  );
  const peeked = peekId ? map.features.find((f) => f.id === peekId) : undefined;
  const rawArch = feature?.architecture;
  const archCommit = resolveArchitectureCommit(rawArch, detail.sessions);
  const arch = rawArch && archCommit ? { ...rawArch, commit: archCommit } : rawArch;
  const hasFlows = Boolean(arch?.flows?.length);
  const hasStateMachines = Boolean(arch?.stateMachines?.length);
  const hasSchema = Boolean(arch?.schema);
  const rawTab: FeatureTab = location.tab ?? "overview";
  const activeTab: FeatureTab =
    (rawTab === "flows" && !hasFlows) ||
    (rawTab === "state" && !hasStateMachines) ||
    (rawTab === "schema" && !hasSchema)
      ? "overview"
      : rawTab;
  const source = feature?.repositories?.length
    ? repos.find((r) => r.id === feature.repositories?.[0])
    : project;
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
  const externalIssues = current
    ? issuesForChange(current.change, current.linked, detail)
    : feature
      ? issuesForFeature(feature, relevant, detail)
      : [];
  const changeScopes = useChangeScopes(current ? [current] : siblings, feature?.evidence?.files);
  const currentScope = current ? changeScopes.get(current.change.id) : undefined;
  const archOverlay = overlayActiveWorkOnArchitecture(
    arch,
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
    if (
      !subject ||
      !target ||
      !window.confirm("Run a live check on " + target + " using your Codex login?")
    )
      return;
    void run(async () => {
      const identity = await loadAgentIdentity();
      if (agentLogin(identity.accounts, "codex") !== "ready")
        throw new Error("Connect Codex in Settings → Agent logins before running a live check.");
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
        "codex",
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
  return (
    <div className="flex min-w-0 flex-1 flex-col text-row max-lg:[&_button]:min-h-11 max-lg:[&_select]:min-h-11 max-lg:[&_input]:min-h-11 lg:min-h-0">
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b px-4 max-lg:py-2 lg:h-header lg:flex-nowrap">
        <span className="max-lg:hidden">
          <SidebarToggle />
        </span>
        {inDetail ? (
          <div className="flex min-w-0 flex-1 items-center gap-1.5 max-lg:w-full max-lg:basis-full">
            <Button
              variant="ghost"
              size="sm"
              className="-ml-2 shrink-0 text-muted-foreground"
              onClick={backToMap}
            >
              <ChevronLeftIcon className="size-4" />
              Feature map
            </Button>
            {feature && (current || location.feature) && (
              <>
                <span className="text-faint">/</span>
                {current ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="min-w-0 truncate text-muted-foreground"
                    onClick={overview}
                  >
                    <span className="truncate">{feature.name}</span>
                  </Button>
                ) : (
                  <span className="min-w-0 truncate font-semibold">{feature.name}</span>
                )}
              </>
            )}
            {current && (
              <>
                <span className="text-faint">/</span>
                <span className="shrink-0 font-semibold">
                  Change {shortId(map, current.change)}
                </span>
              </>
            )}
            {location.bug && bug && (
              <>
                <span className="text-faint">/</span>
                <span className="shrink-0 font-semibold">{shortId(map, bug)}</span>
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
          </div>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <Link
              className="truncate text-muted-foreground hover:text-foreground"
              to="/projects/$projectId"
              params={{ projectId: project.id }}
            >
              {project.name}
            </Link>
            <span className="text-faint">/</span>
            <h1 className="min-w-0 flex-1 truncate font-semibold">Feature map</h1>
          </div>
        )}
        <div className="flex shrink-0 flex-wrap items-center gap-2 max-lg:w-full max-lg:justify-end">
          {!inDetail && editable && (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => {
                setError("");
                discover(true);
              }}
            >
              {map.discovery
                ? "Review discovery"
                : map.features.length
                  ? "Refresh features"
                  : "Discover features"}
            </Button>
          )}
          {inDetail && feature && !current && !priority && (
            <>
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
            </>
          )}
          {editable && !current && (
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
      {editable && discovering && (
        <Discovery
          detail={detail}
          viewer={viewer.userId}
          snapshot={snapshot}
          busy={busy}
          error={error}
          run={run}
          persist={persist}
          close={() => {
            discover(false);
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
        <Canvas
          map={{
            ...map,
            features: map.features.map((f) => ({
              ...f,
              repositories: f.repositories?.filter((id) => visibleRepos.has(id)) ?? [],
            })),
          }}
          snapshot={snapshot}
          detail={detail}
          defaultBranch={project.defaultBranch}
          repoNamesById={repoNamesById}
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
          discover={() => edit({ mode: "Review suggestions" })}
          history={() => go({ history: true })}
          move={(f, area, before) => {
            if (!f.archived) move(map.features.find((v) => v.id === f.id) ?? f, area, before);
          }}
          link={(f, dependency) => {
            if (f.requires.includes(dependency.id)) return;
            const warning = createsCycle(map, f.id, dependency.id)
              ? " This creates a dependency cycle."
              : "";
            if (
              window.confirm(f.name + " requires " + dependency.name + ". Add this link?" + warning)
            )
              save({
                ...map,
                features: map.features.map((v) =>
                  v.id === f.id ? { ...v, requires: [...v.requires, dependency.id] } : v,
                ),
              });
          }}
        />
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
          className="min-h-0 flex-1 overflow-y-auto"
          key={location.bug ?? location.change ?? location.feature ?? "detail"}
        >
          <div className="mx-auto grid max-w-6xl gap-6 px-5 py-6 break-words lg:px-10">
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
            ) : current ? (
              <>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <h2 className="text-page font-semibold">{current.change.title}</h2>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-meta text-muted-foreground">
                      <span>Change {shortId(map, current.change)}</span>
                      {feature && (
                        <>
                          <span>·</span>
                          <button
                            type="button"
                            className="text-info hover:underline"
                            onClick={overview}
                          >
                            {feature.name}
                          </button>
                        </>
                      )}
                      {map.features
                        .filter(
                          (f) => f.id !== feature?.id && current.change.features.includes(f.id),
                        )
                        .map((f) => (
                          <button
                            type="button"
                            className="text-info hover:underline"
                            key={f.id}
                            onClick={() => go({ feature: f.id })}
                          >
                            {f.name}
                          </button>
                        ))}
                      {!current.change.features.length && <span>· No feature</span>}
                      <span>·</span>
                      <span
                        className={cn(
                          current.state === "Waiting on you" && "text-warning",
                          current.state === "Failed" && "text-destructive",
                        )}
                      >
                        {current.state}
                      </span>
                    </div>
                  </div>
                  {siblings.length > 1 && siblings.includes(current) && (
                    <NativeSelect
                      aria-label="Switch change"
                      className="max-lg:w-full lg:max-w-56"
                      value={current.change.id}
                      onChange={(e) => go({ ...location, change: e.target.value }, true)}
                    >
                      {siblings.map((p) => (
                        <option key={p.change.id} value={p.change.id}>
                          {p.change.title}
                        </option>
                      ))}
                    </NativeSelect>
                  )}
                </div>
                {current.change.goal !== current.change.title && (
                  <p className="whitespace-pre-wrap text-prose text-foreground-2">
                    {current.change.goal.startsWith(current.change.title + "\n")
                      ? current.change.goal.slice(current.change.title.length).trim()
                      : current.change.goal}
                  </p>
                )}
                <Attachments files={current.change.files} project={project.id} />
                {current.state === "Queued" && (
                  <p role="status" className="border-y py-2.5 text-meta text-muted-foreground">
                    Queued{" "}
                    {current.change.run?.retry
                      ? current.change.paused
                        ? "to resume"
                        : "to retry"
                      : "to start"}{" "}
                    · Waiting for{" "}
                    {map.changes.find((ch) => ch.id === current.change.waitFor)?.title ??
                      target ??
                      "the worktree"}
                    .
                  </p>
                )}
                {((currentScope && currentScope.paths.length > 0) ||
                  archOverlay.touchedParts.length > 0 ||
                  (workContext && workContext.upstreamActive.length > 0)) && (
                  <div className="grid gap-1.5 border-y py-2.5 text-meta text-muted-foreground">
                    {archOverlay.touchedParts.length > 0 && feature && (
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span>Touching:</span>
                        {archOverlay.touchedParts.map((part) => (
                          <button
                            type="button"
                            key={`${part.tab}:${part.label}`}
                            className="text-info hover:underline"
                            onClick={() => go({ feature: feature.id, tab: part.tab })}
                          >
                            {part.label}
                          </button>
                        ))}
                      </div>
                    )}
                    {currentScope && currentScope.paths.length > 0 && (
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span>Scope:</span>
                        <span className="font-mono text-2xs text-foreground-2">
                          {(currentScope.scope?.matched.length
                            ? currentScope.scope.matched
                            : currentScope.paths
                          )
                            .slice(0, 4)
                            .join(", ")}
                          {currentScope.count > 4 ? ` (+${currentScope.count - 4} more)` : ""}
                        </span>
                      </div>
                    )}
                    {workContext && workContext.upstreamActive.length > 0 && (
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span>Upstream active:</span>
                        {workContext.upstreamActive.map((u) => (
                          <button
                            type="button"
                            key={u.progress.change.id}
                            className="text-info hover:underline"
                            onClick={() =>
                              go({ feature: u.feature.id, change: u.progress.change.id })
                            }
                          >
                            {u.changeId} on {u.feature.name}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
                <Execution
                  actions={
                    <>
                      {" "}
                      {editable && (
                        <Button
                          variant="outline"
                          disabled={busy}
                          onClick={() =>
                            show({ kind: "links", base: snapshot, change: current.change })
                          }
                        >
                          Edit change links
                        </Button>
                      )}
                      {editable && isUnstartedPlan(current.change) && (
                        <Button
                          variant="ghost"
                          disabled={busy}
                          onClick={() =>
                            show({ kind: "delete", base: snapshot, change: current.change })
                          }
                        >
                          Delete plan
                        </Button>
                      )}
                    </>
                  }
                  viewer={viewer.userId}
                  p={current}
                  accept={() =>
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
                  editable={editable}
                  busy={busy}
                  edit={edit}
                  start={() => void run(() => launch(snapshot, current))}
                  stop={() =>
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
                                c.id === current.change.id && c.run
                                  ? { ...c, run: { ...c.run, cancel: true } }
                                  : c,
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
                    })
                  }
                />
                {(known.length > 0 || externalIssues.length > 0) && (
                  <section>
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <h3 className="font-semibold">
                        {externalIssues.length > 0 ? "Linked bugs and issues" : "Linked bugs"}
                      </h3>
                      {editable && known.some(isOpen) && (
                        <Button
                          variant="outline"
                          onClick={() =>
                            show({ kind: "resolution", base: snapshot, change: current.change })
                          }
                        >
                          Review resolution…
                        </Button>
                      )}
                    </div>
                    {known.map((b) => (
                      <RecordLine
                        key={b.id}
                        kind="bug"
                        title={shortId(map, b) + " · " + b.title}
                        state={bugState(b, all) ?? ""}
                        open={() => go({ bug: b.id })}
                      />
                    ))}
                    {externalIssues.map((item) => (
                      <ExternalIssueLine key={`${item.source}:${item.key}`} issue={item} />
                    ))}
                  </section>
                )}
                <Evidence
                  contextIssue={
                    lastCheck ? checkContextIssue(lastCheck, snapshot.context, map.bugs) : null
                  }
                  subject={subject}
                  targetName={target}
                  bugs={known.filter((b) => isOpen(b) && !!b.target && !!b.reproduction)}
                  sessions={rows}
                  review={(d) => {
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
                  rows={linked}
                  detail={detail}
                  check={editable && !busy && !current.change.run ? check : undefined}
                />
              </>
            ) : feature ? (
              <>
                {/* Compact Identity Block */}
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
                    {runtimeLabel && (
                      <>
                        <span>·</span>
                        <span>{runtimeLabel}</span>
                      </>
                    )}
                    {feature.release && (
                      <>
                        <span>·</span>
                        <span>Released {feature.release}</span>
                      </>
                    )}
                    {featureRequires.length > 0 && (
                      <>
                        <span>·</span>
                        <span>
                          Requires{" "}
                          {featureRequires.map((f, idx) => (
                            <span key={f.id}>
                              {idx > 0 ? ", " : ""}
                              <button
                                type="button"
                                className="text-info hover:underline"
                                onClick={() => go({ feature: f.id })}
                              >
                                {f.name}
                              </button>
                            </span>
                          ))}
                        </span>
                      </>
                    )}
                    {featureRequiredBy.length > 0 && (
                      <>
                        <span>·</span>
                        <span>
                          Used by{" "}
                          {featureRequiredBy.map((f, idx) => (
                            <span key={f.id}>
                              {idx > 0 ? ", " : ""}
                              <button
                                type="button"
                                className="text-info hover:underline"
                                onClick={() => go({ feature: f.id })}
                              >
                                {f.name}
                              </button>
                            </span>
                          ))}
                        </span>
                      </>
                    )}
                  </div>
                  {feature.description && (
                    <div className="pt-1">
                      <RichText
                        text={feature.description}
                        urlTransform={(href, key) =>
                          key === "href"
                            ? featureHref(
                                source?.originUrl ?? null,
                                source?.defaultBranch ?? project.defaultBranch,
                                href,
                              )
                            : null
                        }
                      />
                    </div>
                  )}
                  <SpecStrip specs={specs} onViewSpec={setViewingSpec} />
                </div>

                {/* Full-Width Tab Strip — Overview first, conditional architecture tabs, no pinned right sidebar */}
                <Tabs
                  value={activeTab}
                  onValueChange={(next) => {
                    if (
                      next === "overview" ||
                      next === "flows" ||
                      next === "state" ||
                      next === "schema" ||
                      next === "code"
                    )
                      go({ feature: feature.id, tab: next }, true);
                  }}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-0.5">
                    <TabsList
                      variant="line"
                      className="h-auto min-h-tab-strip flex-wrap justify-start gap-x-4 gap-y-1 p-0"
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
                      <TabsTrigger value="code" className="px-0 pb-2 text-row">
                        Code and checks
                      </TabsTrigger>
                    </TabsList>
                    {(arch?.commit || feature.evidence?.commit) && (
                      <span className="font-mono text-2xs text-muted-foreground">
                        From commit {(arch?.commit ?? feature.evidence?.commit ?? "").slice(0, 10)}
                      </span>
                    )}
                  </div>

                  <TabsContent value="overview" className="grid gap-6 pt-5">
                    {/* Top 50/50 band: Feature update + Ask | Walkthrough & live check */}
                    <div className="grid min-w-0 gap-8 lg:grid-cols-2 lg:gap-10">
                      <FeatureUpdate
                        key={feature.id}
                        bare
                        viewer={viewer.userId}
                        feature={feature}
                        snapshot={snapshot}
                        detail={detail}
                        linked={relevant}
                        rows={linked}
                        sessions={rows}
                        threads={threads}
                        go={go}
                      />
                      <LiveCheckSection
                        title={
                          lastCheck?.runLog ||
                          (feature.kind && feature.kind !== "ui") ||
                          (feature.evidence?.kind && feature.evidence.kind !== "ui")
                            ? "Last live check"
                            : "Walkthrough and live check"
                        }
                        seekRequest={walkthroughSeek}
                        contextIssue={
                          lastCheck
                            ? checkContextIssue(lastCheck, snapshot.context, map.bugs)
                            : null
                        }
                        subject={subject}
                        targetName={target}
                        bugs={known.filter((b) => isOpen(b) && !!b.target && !!b.reproduction)}
                        sessions={rows}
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
                              d.verdict === "Passed" &&
                              b.autoClose &&
                              d.bugs.includes(b.id) &&
                              isOpen(b)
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
                        rows={linked}
                        detail={detail}
                        check={editable && !busy && !feature.archived ? check : undefined}
                      />
                    </div>

                    {/* Full-width Being worked on + Upstream/Downstream impact */}
                    <section className="grid gap-2 border-t pt-5">
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="font-semibold">Being worked on</h3>
                        {siblings.length > 0 && (
                          <span className="text-meta text-muted-foreground">
                            {siblings.length} {siblings.length === 1 ? "change" : "changes"}
                          </span>
                        )}
                      </div>
                      {siblings.length ? (
                        siblings.map((p) => (
                          <RecordLine
                            key={p.change.id}
                            kind="change"
                            title={shortId(map, p.change) + " · " + p.change.title}
                            subtitle={changeScopes.get(p.change.id)?.scope?.summary}
                            state={p.state}
                            open={() => go({ feature: feature.id, change: p.change.id })}
                          />
                        ))
                      ) : (
                        <p className="border-t py-3 text-muted-foreground">No active changes.</p>
                      )}
                      {workContext &&
                        (workContext.upstreamActive.length > 0 ||
                          workContext.waitingDownstream.length > 0 ||
                          workContext.blockedBy.length > 0) && (
                          <div className="grid gap-1 border-t pt-2.5 text-meta text-muted-foreground">
                            {workContext.upstreamActive.length > 0 && (
                              <p>
                                Upstream active:{" "}
                                {workContext.upstreamActive.map((u, idx) => (
                                  <span key={u.progress.change.id}>
                                    {idx > 0 ? ", " : ""}
                                    <button
                                      type="button"
                                      className="text-info hover:underline"
                                      onClick={() =>
                                        go({ feature: u.feature.id, change: u.progress.change.id })
                                      }
                                    >
                                      {u.changeId} on {u.feature.name}
                                    </button>
                                  </span>
                                ))}
                              </p>
                            )}
                            {workContext.waitingDownstream.length > 0 && (
                              <p>
                                Downstream features depending on this:{" "}
                                {workContext.waitingDownstream.map((f, idx) => (
                                  <span key={f.id}>
                                    {idx > 0 ? ", " : ""}
                                    <button
                                      type="button"
                                      className="text-info hover:underline"
                                      onClick={() => go({ feature: f.id })}
                                    >
                                      {f.name}
                                    </button>
                                  </span>
                                ))}
                              </p>
                            )}
                            {workContext.blockedBy.length > 0 && (
                              <p>
                                Queued behind:{" "}
                                {workContext.blockedBy.map((b, idx) => (
                                  <span key={b.change.id}>
                                    {idx > 0 ? ", " : ""}
                                    {b.changeId} · {b.change.title}
                                  </span>
                                ))}
                              </p>
                            )}
                          </div>
                        )}
                    </section>

                    {/* Bottom 50/50 band: Issues & bugs | Sessions & pull requests */}
                    <div className="grid min-w-0 gap-8 border-t pt-5 lg:grid-cols-2 lg:gap-10">
                      <section className="min-w-0">
                        <div className="mb-2 flex items-center justify-between gap-2">
                          <h3 className="font-semibold">Issues and bugs</h3>
                          {known.length + externalIssues.length > 0 && (
                            <span className="text-meta text-muted-foreground">
                              {known.length + externalIssues.length}
                            </span>
                          )}
                        </div>
                        {known.length > 0 || externalIssues.length > 0 ? (
                          <>
                            {known.map((b) => (
                              <RecordLine
                                key={b.id}
                                kind="bug"
                                title={shortId(map, b) + " · " + b.title}
                                state={bugState(b, all) ?? ""}
                                open={() => go({ bug: b.id })}
                              />
                            ))}
                            {externalIssues.map((item) => (
                              <ExternalIssueLine key={`${item.source}:${item.key}`} issue={item} />
                            ))}
                          </>
                        ) : (
                          <p className="border-t py-3 text-muted-foreground">No open bugs.</p>
                        )}
                      </section>
                      <SessionsSection
                        title="Sessions and pull requests"
                        subject={subject}
                        rows={linked}
                        detail={detail}
                      />
                    </div>
                  </TabsContent>

                  {hasFlows && arch && (
                    <TabsContent value="flows" className="grid gap-5 pt-5">
                      <UserFlowsTab
                        architecture={arch}
                        overlay={archOverlay}
                        originUrl={source?.originUrl ?? project.originUrl}
                        onOpenChange={(changeId) => go({ feature: feature.id, change: changeId })}
                        onSeekWalkthrough={(atMs) => {
                          setWalkthroughSeek({ atMs, nonce: Date.now() });
                          go({ feature: feature.id, tab: "overview" }, true);
                        }}
                      />
                    </TabsContent>
                  )}

                  {hasStateMachines && arch && (
                    <TabsContent value="state" className="grid gap-5 pt-5">
                      <StateMachineTab
                        architecture={arch}
                        overlay={archOverlay}
                        originUrl={source?.originUrl ?? project.originUrl}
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
                        originUrl={source?.originUrl ?? project.originUrl}
                        onOpenChange={(changeId) => go({ feature: feature.id, change: changeId })}
                        onOpenFeature={(featureId) => go({ feature: featureId })}
                      />
                    </TabsContent>
                  )}

                  <TabsContent value="code" className="grid gap-5 pt-5">
                    <dl className="grid divide-y border-y">
                      <div className="grid gap-1 py-3 lg:grid-cols-[160px_1fr]">
                        <dt className="text-meta text-muted-foreground">Files</dt>
                        <dd className="min-w-0">
                          {feature.evidence ? (
                            <SourceFiles
                              bare
                              origin={project.originUrl}
                              commit={feature.evidence.commit}
                              files={feature.evidence.files}
                            />
                          ) : (
                            <span className="text-muted-foreground">
                              Run Refresh features to map source files.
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
                      {!!feature.repositories?.length && (
                        <div className="grid gap-1 py-3 lg:grid-cols-[160px_1fr]">
                          <dt className="text-meta text-muted-foreground">Repositories</dt>
                          <dd className="flex flex-wrap gap-3">
                            {repos
                              .filter((r) => feature.repositories?.includes(r.id))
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
                                ? `Mapped at ${arch.commit.slice(0, 10)}`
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
          projectId={source?.id ?? project.id}
          originUrl={source?.originUrl ?? null}
          defaultBranch={source?.defaultBranch ?? project.defaultBranch}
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
      {editor && (
        <Editor
          {...editor}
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

function Execution({
  actions,
  viewer,
  accept,
  p,
  editable,
  busy,
  edit,
  start,
  stop,
}: {
  actions: React.ReactNode;
  viewer: string;
  accept: () => void;
  p: Progress;
  editable: boolean;
  busy: boolean;
  edit: (r: FormRequest) => void;
  start: () => void;
  stop: () => void;
}) {
  const c = p.change;
  const next = c.steps[p.index]?.sessions[p.slot];
  const waiting =
    p.state === "Waiting on you"
      ? p.linked.find(
          (r) =>
            ["wait", "idle"].includes(r.status.lump) &&
            (!c.steps.length ||
              c.attempts.some(
                (a) => a.session === r.id && a.step === p.index && a.slot === p.slot,
              )),
        )
      : undefined;
  return (
    <>
      {c.steps.length > 1 && (
        <ol className="flex flex-wrap items-center gap-3">
          {c.steps.map((s, i) => (
            <li
              className={cn(
                "flex items-center gap-2",
                i !== c.steps.length - 1 && "grow after:h-px after:grow after:bg-border",
                i === p.index && "font-semibold text-primary",
              )}
              key={s.id}
            >
              <span className="grid size-6 place-items-center rounded-full border text-meta">
                {i < p.index || p.state === "Completed" ? "✓" : i + 1}
              </span>
              {s.name}
            </li>
          ))}
        </ol>
      )}
      <div className="flex flex-wrap gap-2">
        {c.launchError && (
          <p role="alert" className="w-full text-destructive">
            {c.launchError}
          </p>
        )}
        {waiting && (
          <Answer
            key={waiting.id}
            row={waiting}
            canAnswer={viewer === waiting.ownerUserId && !c.run?.cancel}
          />
        )}
        {editable &&
          next &&
          !c.run &&
          ["Planned", "Ready to continue", "Failed", "Stopped"].includes(p.state) && (
            <Button disabled={busy} onClick={start}>
              {p.state === "Failed"
                ? "Retry"
                : p.state === "Stopped"
                  ? "Resume"
                  : p.state === "Planned"
                    ? c.steps.length > 1
                      ? "Start workflow"
                      : "Start session"
                    : "Start " + next.name}
            </Button>
          )}
        {editable && !c.run && next && waiting?.status.lump === "idle" && (
          <Button disabled={busy} onClick={accept}>
            Accept result
          </Button>
        )}
        {editable && p.state === "Planned" && (
          <Button variant="outline" onClick={() => edit({ mode: "Edit plan", change: c.id })}>
            Edit plan
          </Button>
        )}
        {actions}
        {editable && (c.run ? c.run.owner === viewer : p.active && c.attempts.length > 0) && (
          <Button variant="outline" disabled={busy || c.run?.cancel} onClick={stop}>
            {c.run?.cancel ? "Stopping…" : p.state === "Queued" ? "Remove from queue" : "Stop"}
          </Button>
        )}
      </div>
    </>
  );
}
