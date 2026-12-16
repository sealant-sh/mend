import {
  FeatureMap,
  featureHref,
  isUnstartedPlan,
  checkContextIssue,
  splitMapFiles,
  type FeatureMapSnapshot,
  type MapChange,
  type MapFeature,
} from "@mend/domain/workbench";
import { Button } from "@mend/ui/components/ui/button";
import { NativeSelect } from "@mend/ui/components/ui/native-select";
import { cn } from "@mend/ui/lib/utils";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Schema } from "effect";
import { ChevronLeftIcon, Maximize2Icon, Minimize2Icon, PlusIcon } from "lucide-react";
import { useRef, useState, useSyncExternalStore } from "react";

import { SidebarToggle } from "#/components/app-sidebar";
import { useProjectSessionRows } from "#/components/project/use-project-session-rows";
import { Overlay } from "#/components/projects/overlay";
import { RichText } from "#/components/session/rich-text";
import { type ProjectDetailDto, startSessionNow, stopSession, readSessionStart } from "#/lib/api";
import { agentLogin } from "#/lib/new-session";
import { usePhone } from "#/lib/phone";
import { sessionLink } from "#/lib/session-sheet";
import { signedInOptions } from "#/lib/sign-in";
import { useTRPC } from "#/lib/trpc";
import { useViewer } from "#/lib/use-viewer";

import { Activity, RecordLine, Report } from "./activity.tsx";
import { Answer } from "./answer.tsx";
import { Attachments } from "./attachments.tsx";
import { Canvas } from "./canvas.tsx";
import { Discovery, SourceFiles } from "./discovery.tsx";
import { Editor, type Destination, type FormRequest } from "./editor.tsx";
import { Evidence } from "./evidence.tsx";
import { FeatureUpdate, useFeatureThreads } from "./feature-update.tsx";
import {
  busyTarget,
  changeLinks,
  bugDate,
  deletePlan,
  createsCycle,
  reconcile,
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

const subscribe = () => () => {};
interface Props {
  detail: ProjectDetailDto;
  snapshot: FeatureMapSnapshot;
  location: Destination;
  navigate: (to: Destination, replace: boolean) => void;
}

export function FeatureMapPage({ detail, snapshot, location, navigate }: Props) {
  const phone = usePhone();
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
  const all = map.changes.map((c) => progress(c, rows)).toSorted(sortChanges);
  const current = all.find((p) => p.change.id === location.change);
  const panel = dialog?.change.id === current?.change.id ? dialog : null;
  const bug = map.bugs.find((b) => b.id === location.bug);
  const remembered = "mend:feature:" + viewer.userId + ":" + project.id;
  const [last, remember] = useState(() => {
    try {
      return typeof window === "undefined" ? null : window.localStorage.getItem(remembered);
    } catch {
      return null;
    }
  });
  const hydrated = useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
  const preferred = hydrated ? map.features.find((f) => f.id === last && !f.archived) : undefined;
  const feature =
    map.features.find((f) => f.id === (location.feature ?? current?.change.features[0])) ??
    (!location.feature && !current && !phone
      ? (preferred ??
        map.features.toSorted(
          (a, b) =>
            Number(!!a.archived) - Number(!!b.archived) ||
            b.updatedAt - a.updatedAt ||
            a.id.localeCompare(b.id),
        )[0])
      : undefined);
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
  const full =
    (!!location.change && !location.feature) ||
    location.full ||
    !!location.bug ||
    !!location.history ||
    (phone && (!!location.feature || !!location.change));
  const [stack, setStack] = useState<Destination[]>([]);
  const [activity, rememberActivity] = useState<Destination | undefined>(
    location.history ? location : undefined,
  );
  const expanded = !!location.full && !!stack.at(-1)?.change && !stack.at(-1)?.full;
  function go(to: Destination, replace = false) {
    if (to.feature) {
      remember(to.feature);
      try {
        window.localStorage.setItem(remembered, to.feature);
      } catch {
        /* Browsing without storage still keeps the selection for this visit. */
      }
    }
    if (to.history) rememberActivity(to);
    if (to.feature && !to.bug && !to.change && !to.history && !phone && replace) {
      setStack([]);
      rememberActivity(undefined);
    }
    if (expanded && replace && to.change && to.feature)
      setStack((s) => s.with(s.length - 1, { ...to, full: false }));
    if (!replace) setStack((s) => [...s, location]);
    show(null);
    navigate(to, replace);
  }
  function back() {
    show(null);
    const previous = stack.at(-1);
    if (previous) {
      if (previous.history) rememberActivity(previous);
      setStack(stack.slice(0, -1));
      navigate(previous, true);
    } else {
      const parent = current?.change.features ?? bug?.features;
      if (parent) {
        const to = parent.length === 1 && parent[0] ? { feature: parent[0] } : { history: true };
        if ("history" in to) rememberActivity(to);
        navigate(to, true);
      } else navigate({}, true);
    }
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
              ". Follow .mend/verify.md, exercise the app and record proof artifacts for the observed results. Report each missing scenario or failure. Do not edit the source or publish changes.",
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
    if (feature) {
      if (phone && stack.at(-1)?.feature === feature.id) back();
      else go({ feature: feature.id }, true);
    }
  };
  const flow = { map, all, go, edit, editable };
  const history = () => go({ history: true, ...(feature ? { feature: feature.id } : {}) });
  const priority = bug || location.history;
  return (
    <div className="flex min-w-0 flex-1 flex-col text-row max-lg:[&_button]:min-h-11 max-lg:[&_select]:min-h-11 max-lg:[&_input]:min-h-11 lg:min-h-0">
      <header className="flex h-header shrink-0 items-center gap-3 border-b px-4 max-lg:min-h-14">
        <span className="max-lg:hidden">
          <SidebarToggle />
        </span>
        <Link
          className="truncate text-muted-foreground"
          to="/projects/$projectId"
          params={{ projectId: project.id }}
        >
          {project.name}
        </Link>
        <span className="text-muted-foreground">/</span>
        <h1 className="min-w-0 flex-1 truncate font-semibold">Feature map</h1>
        {editable && (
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
        {editable && (
          <Button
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
      <div className={cn("shrink-0", full && "hidden")}>
        <Canvas
          map={{
            ...map,
            features: map.features.map((f) => ({
              ...f,
              repositories: f.repositories?.filter((id) => visibleRepos.has(id)) ?? [],
            })),
          }}
          project={project.name}
          selected={feature}
          changes={all}
          editable={editable}
          select={(id) => go({ feature: id }, !phone)}
          settings={() => edit({ mode: "Manage areas" })}
          create={(area, id) => edit({ mode: "New", area, ...(id ? { feature: id } : {}) })}
          links={() => edit({ mode: "Dependencies", ...(feature ? { feature: feature.id } : {}) })}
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
          <div className="mx-auto grid max-w-6xl gap-5 px-5 py-5 lg:px-10">
            <Button variant="ghost" className="justify-self-start" onClick={back}>
              <ChevronLeftIcon />
              Back
            </Button>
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
      <div
        className={cn("min-h-0 flex-1 overflow-y-auto", location.history && "hidden")}
        key={location.bug ?? location.change ?? location.feature ?? "map"}
      >
        <div className="mx-auto grid max-w-6xl gap-5 px-5 py-5 break-words lg:px-10">
          {full && (!expanded || phone) && (
            <Button variant="ghost" className="justify-self-start" onClick={back}>
              <ChevronLeftIcon />
              Back
            </Button>
          )}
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
                              { state: "Reopened", at: Date.now(), by, note: "", duplicate: null },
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
          ) : location.history ? null : location.change && !current ? (
            <p>This change is unavailable.</p>
          ) : current || feature ? (
            <>
              {current ? (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="mb-1 flex flex-wrap items-center gap-2 text-meta text-muted-foreground">
                        {feature && (
                          <Button variant="link" onClick={overview}>
                            <ChevronLeftIcon />
                            {feature.name}
                          </Button>
                        )}
                        {map.features
                          .filter(
                            (f) => f.id !== feature?.id && current.change.features.includes(f.id),
                          )
                          .map((f) => (
                            <Button variant="link" key={f.id} onClick={() => go({ feature: f.id })}>
                              {f.name}
                            </Button>
                          ))}
                        {!current.change.features.length && "No feature · "}
                        Change {shortId(map, current.change)} · {current.state}
                      </div>
                      <h2 className="text-title font-semibold">{current.change.title}</h2>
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
                    {!phone && (!location.full || expanded) && (
                      <Button
                        variant="outline"
                        onClick={() => (location.full ? back() : go({ ...location, full: true }))}
                      >
                        {location.full ? (
                          <>
                            <Minimize2Icon />
                            Exit full screen
                          </>
                        ) : (
                          <>
                            <Maximize2Icon />
                            Full screen
                          </>
                        )}
                      </Button>
                    )}
                  </div>
                  {current.change.goal !== current.change.title && (
                    <p className="whitespace-pre-wrap">
                      {current.change.goal.startsWith(current.change.title + "\n")
                        ? current.change.goal.slice(current.change.title.length).trim()
                        : current.change.goal}
                    </p>
                  )}
                  <Attachments files={current.change.files} project={project.id} />
                  {current.state === "Queued" && (
                    <p role="status">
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
                </>
              ) : (
                feature && (
                  <>
                    <div className="flex flex-wrap items-center gap-3">
                      <h2
                        id="feature-heading"
                        tabIndex={-1}
                        className="text-title font-semibold wrap-anywhere"
                      >
                        {feature.name}
                      </h2>
                      {feature.release && (
                        <span className="text-muted-foreground">Released {feature.release}</span>
                      )}
                      {feature.archived && <span>Archived</span>}
                      <Button variant="outline" className="ml-auto" onClick={history}>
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
                          Edit feature
                        </Button>
                      )}
                    </div>
                    {!!feature.repositories?.length && (
                      <div className="flex flex-wrap gap-2">
                        {repos
                          .filter((r) => feature.repositories?.includes(r.id))
                          .map((r) => (
                            <Link
                              className="text-primary"
                              to="/projects/$projectId"
                              params={{ projectId: r.id }}
                              key={r.id}
                            >
                              {r.name}
                            </Link>
                          ))}
                      </div>
                    )}
                    {feature.description && (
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
                    )}
                    {feature.evidence && (
                      <details className="text-muted-foreground wrap-anywhere">
                        <summary className="cursor-pointer">
                          Code and verification · {feature.evidence.commit.slice(0, 10)}
                        </summary>
                        <SourceFiles
                          origin={project.originUrl}
                          commit={feature.evidence.commit}
                          files={feature.evidence.files}
                        />
                        {feature.evidence.routes.length > 0 && (
                          <p>Routes · {feature.evidence.routes.join(", ")}</p>
                        )}
                        {feature.evidence.services.length > 0 && (
                          <p>Services · {feature.evidence.services.join(", ")}</p>
                        )}
                        <p>Check · {feature.evidence.verify}</p>
                        <Link
                          className="text-primary"
                          target="_blank"
                          {...sessionLink(feature.evidence.session)}
                        >
                          Open discovery session
                        </Link>
                      </details>
                    )}
                    {["Requires", "Required by"].map((label) => {
                      const related = map.features.filter((f) =>
                        label === "Requires"
                          ? feature.requires.includes(f.id)
                          : f.requires.includes(feature.id),
                      );
                      return (
                        related.length > 0 && (
                          <div key={label} className="flex flex-wrap items-center gap-2">
                            <strong>{label}</strong>
                            {related.map((f) => (
                              <Button
                                key={f.id}
                                variant="link"
                                className="h-auto max-w-full text-left whitespace-normal wrap-anywhere"
                                onClick={() => go({ feature: f.id })}
                              >
                                {f.name}
                              </Button>
                            ))}
                          </div>
                        )
                      );
                    })}
                    <FeatureUpdate
                      key={feature.id}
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
                    <section>
                      <h3 className="mb-2 font-semibold">
                        {siblings.some((s) => s.active)
                          ? "Active changes"
                          : siblings.length
                            ? "Changes"
                            : "Active changes"}
                      </h3>
                      {siblings.length ? (
                        siblings.map((p) => (
                          <RecordLine
                            key={p.change.id}
                            kind="change"
                            title={p.change.title}
                            state={p.state}
                            open={() => go({ feature: feature.id, change: p.change.id })}
                          />
                        ))
                      ) : (
                        <p className="text-muted-foreground">No active changes.</p>
                      )}
                    </section>
                  </>
                )
              )}
              {!!known.length && (
                <section>
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <h3 className="font-semibold">{current ? "Linked bugs" : "Open bugs"}</h3>
                    {editable && current && known.some(isOpen) && (
                      <Button
                        variant="outline"
                        onClick={() =>
                          show({ kind: "resolution", base: snapshot, change: current.change })
                        }
                      >
                        Review resolution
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
                        ? { ...a, review: { ...d, step: current?.index ?? 0, at: Date.now(), by } }
                        : a,
                    ),
                  );
                  save({
                    ...change,
                    changes: change.changes.map((c) =>
                      c.id === current?.change.id &&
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
                              { state: "Fixed", at: Date.now(), by, note: d.note, duplicate: null },
                            ],
                          }
                        : b,
                    ),
                  });
                }}
                rows={linked}
                detail={detail}
                check={
                  editable && !busy && !current?.change.run && !(!current && feature?.archived)
                    ? check
                    : undefined
                }
              />
            </>
          ) : null}
        </div>
      </div>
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
                if (!next && expanded) setStack((s) => s.slice(0, -1));
                go(
                  {
                    change: c.id,
                    ...(next ? { feature: next } : {}),
                    full: !!location.full || !next,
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
