import type {
  FeatureMap,
  FeatureMapSnapshot,
  JiraIssue,
  LinearIssue,
  MapFeature,
  MapRepository,
} from "@mend/domain/workbench";
import { Button } from "@mend/ui/components/ui/button";
import { Input } from "@mend/ui/components/ui/input";
import { Tooltip, TooltipContent, TooltipTrigger } from "@mend/ui/components/ui/tooltip";
import { cn } from "@mend/ui/lib/utils";
import {
  BoxIcon,
  BugIcon,
  GitBranchIcon,
  LayersIcon,
  MinusIcon,
  PlusIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type PointerEvent } from "react";

import type { ProjectDetailDto } from "#/lib/api";
import type { ProjectSessionRow } from "#/lib/project-sessions";

import {
  enrichExternalIssues,
  featureWorkContext,
  isOpen,
  issuesForFeature,
  shortId,
  suggestedLinks,
  type Progress,
} from "./model.ts";
import { QuickPeekCard } from "./quick-peek.tsx";

export interface CanvasView {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
}

export const INITIAL_CANVAS_VIEW: CanvasView = { x: 24, y: 24, scale: 1 };

const CARD_WIDTH = 286;
const COL_GAP = 48;
const ROW_GAP = 24;
const AREA_HEAD_HEIGHT = 40;
const AREA_PAD_BOTTOM = 12;
const CARD_GAP = 8;
const CARD_QUIET_HEIGHT = 44;
const CARD_ACTIVE_HEIGHT = 60;

function zoom(v: CanvasView, factor: number, x: number, y: number): CanvasView {
  const scale = Math.max(0.35, Math.min(2, v.scale * factor));
  return { scale, x: x - ((x - v.x) * scale) / v.scale, y: y - ((y - v.y) * scale) / v.scale };
}

interface Props {
  map: FeatureMap;
  snapshot: FeatureMapSnapshot;
  detail: ProjectDetailDto;
  peeked: MapFeature | undefined;
  defaultBranch: string;
  /** Every project the viewer sees, by id. */
  repoNamesById: ReadonlyMap<string, string>;
  repositories: ReadonlyArray<MapRepository>;
  linearByKey?: ReadonlyMap<string, LinearIssue>;
  jiraByKey?: ReadonlyMap<string, JiraIssue>;
  editable: boolean;
  changes: readonly Progress[];
  sessions: readonly ProjectSessionRow[];
  view: CanvasView;
  onViewChange: (view: CanvasView) => void;
  peek: (id: string | null) => void;
  open: (id: string) => void;
  openChange: (featureId: string, changeId: string) => void;
  openBug: (bugId: string) => void;
  create: (area: string | null, feature?: string) => void;
  settings: () => void;
  links: () => void;
  history: () => void;
  link: (f: MapFeature, target: MapFeature) => void;
  move: (f: MapFeature, area: string | null, before?: string) => void;
}

function archTagsFor(f: MapFeature): readonly string[] {
  const arch = f.architecture;
  if (!arch) return [];
  const tags: string[] = [];
  if (arch.flows?.length) tags.push("Flows");
  if (arch.stateMachines?.length) tags.push("State");
  if (arch.schema) tags.push("DB");
  return tags;
}

export function Canvas({
  map,
  snapshot,
  detail,
  peeked,
  defaultBranch,
  repoNamesById,
  repositories,
  linearByKey,
  jiraByKey,
  changes,
  sessions,
  editable,
  view,
  onViewChange,
  peek,
  open,
  openChange,
  openBug,
  create,
  settings,
  links,
  history,
  link,
  move,
}: Props) {
  const [linking, setLinking] = useState(false);
  const [query, search] = useState("");
  const previousView = useRef<CanvasView>(view);
  const canvas = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; view: CanvasView; moved: boolean } | null>(null);
  const peekedId = peeked?.id ?? null;

  useEffect(() => {
    if (!peekedId) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") peek(null);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [peekedId, peek]);

  const columns = [...map.areas, { id: null, name: "Unassigned" }]
    .map((a) => ({
      ...a,
      items: map.features.filter(
        (f) => f.area === a.id && f.name.toLowerCase().includes(query.trim().toLowerCase()),
      ),
    }))
    .filter((a) => a.items.length || (a.id && !query));

  const workByFeature = new Map(
    map.features.map((f) => [f.id, featureWorkContext(map, f.id, changes)] as const),
  );
  const openBugsByFeature = new Map(
    map.features.map(
      (f) => [f.id, map.bugs.filter((b) => b.features.includes(f.id) && isOpen(b)).length] as const,
    ),
  );
  const externalIssuesByFeature = new Map(
    map.features.map(
      (f) =>
        [
          f.id,
          enrichExternalIssues(
            issuesForFeature(
              f,
              changes.filter((p) => p.change.features.includes(f.id)),
              detail,
            ),
            linearByKey ?? new Map(),
            jiraByKey ?? new Map(),
          ),
        ] as const,
    ),
  );

  /** The project's repositories a feature is in, by name; none in a project of one. */
  const repositoryNames = (f: MapFeature): ReadonlyArray<string> =>
    repositories.length > 1
      ? repositories.filter(({ id }) => f.repositories?.includes(id)).map(({ name }) => name)
      : [];
  const relatedNames = (f: MapFeature): ReadonlyArray<string> =>
    (f.relatedProjects ?? []).flatMap((id) => repoNamesById.get(id) ?? []);

  function hasMetaLine(f: MapFeature): boolean {
    const work = workByFeature.get(f.id);
    const bugs = openBugsByFeature.get(f.id) ?? 0;
    const ext = externalIssuesByFeature.get(f.id)?.length ?? 0;
    return !!(
      f.archived ||
      repositoryNames(f).length > 0 ||
      relatedNames(f).length > 0 ||
      archTagsFor(f).length > 0 ||
      bugs > 0 ||
      ext > 0 ||
      work?.activeChanges.length ||
      work?.upstreamActive.length ||
      work?.waitingDownstream.length ||
      changes.some((p) => p.change.features.includes(f.id) && p.state !== "Completed")
    );
  }

  // Pack areas into a balanced 2D multi-row masonry grid (up to 4 columns) so large repos fit at readable zoom.
  const gridCols = Math.min(
    4,
    Math.max(1, columns.length <= 3 ? columns.length : Math.ceil(Math.sqrt(columns.length))),
  );
  const colHeights = Array.from({ length: gridCols }, () => 0);
  const placedAreas = columns.map((area) => {
    let targetCol = 0;
    for (let c = 1; c < gridCols; c++) {
      if ((colHeights[c] ?? 0) < (colHeights[targetCol] ?? 0)) targetCol = c;
    }
    const x = targetCol * (CARD_WIDTH + COL_GAP);
    const y = colHeights[targetCol] ?? 0;
    const itemMeta: { feature: MapFeature; yOffset: number; height: number }[] = [];
    let cursor = AREA_HEAD_HEIGHT;
    for (const f of area.items) {
      const h = hasMetaLine(f) ? CARD_ACTIVE_HEIGHT : CARD_QUIET_HEIGHT;
      itemMeta.push({ feature: f, yOffset: cursor, height: h });
      cursor += h + CARD_GAP;
    }
    const areaHeight = Math.max(AREA_HEAD_HEIGHT + 24, cursor - CARD_GAP + AREA_PAD_BOTTOM);
    colHeights[targetCol] = y + areaHeight + ROW_GAP;
    return { area, col: targetCol, x, y, height: areaHeight, items: itemMeta };
  });

  const points = new Map<string, { x: number; y: number; col: number; height: number }>();
  for (const placed of placedAreas) {
    for (const item of placed.items) {
      points.set(item.feature.id, {
        x: placed.x,
        y: placed.y + item.yOffset + item.height / 2,
        col: placed.col,
        height: item.height,
      });
    }
  }

  const totalWidth = Math.max(CARD_WIDTH, gridCols * CARD_WIDTH + (gridCols - 1) * COL_GAP);
  const totalHeight = Math.max(240, ...colHeights.map((h) => Math.max(0, h - ROW_GAP)));

  const suggested = suggestedLinks(map);
  const relatedIds = peeked
    ? new Set([
        peeked.id,
        ...peeked.requires,
        ...map.features.filter((f) => f.requires.includes(peeked.id)).map((f) => f.id),
      ])
    : null;

  const activeChangeCount = changes.filter((p) => p.active || p.state === "Waiting on you").length;
  const openBugCount = map.bugs.filter(isOpen).length;

  function fit() {
    const el = canvas.current;
    if (!el || !columns.length) return;
    const padX = 48;
    const padY = 64;
    const scale = Math.max(
      0.35,
      Math.min(1, (el.clientWidth - padX) / totalWidth, (el.clientHeight - padY) / totalHeight),
    );
    onViewChange({
      x: Math.max(20, (el.clientWidth - totalWidth * scale) / 2),
      y: 24,
      scale,
    });
  }

  function pan(e: PointerEvent<HTMLDivElement>) {
    if (e.target instanceof Element && e.target.closest("button,input,aside,[draggable=true]"))
      return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, y: e.clientY, view, moved: false };
  }

  // Position the floating Quick-peek card cleanly beside the peeked node, clamped inside the canvas.
  let peekStyle: React.CSSProperties | undefined;
  if (peeked) {
    const pt = points.get(peeked.id);
    const el = canvas.current;
    if (pt && el) {
      const cardW = 384;
      const cardH = 420;
      const pad = 16;
      const nodeRight = view.x + (pt.x + CARD_WIDTH) * view.scale;
      const nodeLeft = view.x + pt.x * view.scale;
      const nodeTop = view.y + (pt.y - pt.height / 2) * view.scale;
      let left = nodeRight + 16;
      if (left + cardW > el.clientWidth - pad) left = nodeLeft - cardW - 16;
      if (left < pad) left = Math.max(pad, el.clientWidth - cardW - pad);
      const top = Math.max(pad, Math.min(el.clientHeight - cardH - 52, nodeTop - 12));
      peekStyle = { left: Math.round(left), top: Math.round(top) };
    } else {
      peekStyle = { right: 20, top: 20 };
    }
  }

  const subbar = (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-background px-4 py-2">
      <Input
        type="search"
        aria-label="Find a feature"
        className="min-w-0 flex-1 lg:max-w-60"
        placeholder="Find a feature"
        value={query}
        onChange={(e) => {
          if (!query) previousView.current = view;
          search(e.target.value);
          onViewChange(e.target.value ? INITIAL_CANVAS_VIEW : previousView.current);
        }}
      />
      <span className="hidden text-meta text-muted-foreground xl:inline">
        {columns.length} {columns.length === 1 ? "area" : "areas"} · {map.features.length}{" "}
        {map.features.length === 1 ? "feature" : "features"}
        {activeChangeCount > 0 &&
          ` · ${activeChangeCount} active ${activeChangeCount === 1 ? "change" : "changes"}`}
        {openBugCount > 0 && ` · ${openBugCount} open ${openBugCount === 1 ? "bug" : "bugs"}`}
      </span>
      <Button variant="ghost" onClick={history}>
        Project activity
      </Button>
      <div className="ml-auto flex flex-wrap items-center gap-2">
        <Button variant="outline" disabled={!editable} onClick={links}>
          Dependencies
        </Button>
        {editable && map.features.length > 1 && (
          <Button
            className="max-lg:hidden"
            variant={linking ? "secondary" : "outline"}
            aria-pressed={linking}
            onClick={() => setLinking(!linking)}
          >
            {linking ? "Done" : "Edit links"}
          </Button>
        )}
        {editable && (
          <Button
            variant="outline"
            aria-label="Manage areas"
            title="Manage areas"
            onClick={settings}
          >
            <SlidersHorizontalIcon />
          </Button>
        )}
      </div>
    </div>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {subbar}
      <div
        ref={canvas}
        className="relative isolate flex-1 overflow-y-auto bg-muted/30 lg:overflow-hidden lg:touch-none lg:select-none"
        onPointerDown={pan}
        onPointerMove={(e) => {
          const d = drag.current;
          if (d) {
            const dx = e.clientX - d.x;
            const dy = e.clientY - d.y;
            if (Math.abs(dx) > 3 || Math.abs(dy) > 3) d.moved = true;
            onViewChange({ ...d.view, x: d.view.x + dx, y: d.view.y + dy });
          }
        }}
        onPointerUp={() => {
          if (drag.current && !drag.current.moved && peeked) peek(null);
          drag.current = null;
        }}
        onLostPointerCapture={() => {
          drag.current = null;
        }}
        onDoubleClick={(e) => {
          if (
            editable &&
            e.target instanceof Element &&
            !e.target.closest("input,button,aside,[draggable=true]")
          )
            create(e.target.closest("[data-area]")?.getAttribute("data-area") || null);
        }}
        onWheel={(e) => {
          if (
            window.matchMedia("(min-width:1024px)").matches &&
            !(e.target instanceof Element && e.target.closest("aside"))
          ) {
            const r = e.currentTarget.getBoundingClientRect();
            onViewChange(
              zoom(view, Math.exp(-e.deltaY * 0.0015), e.clientX - r.left, e.clientY - r.top),
            );
          }
        }}
      >
        <div
          className="pointer-events-none absolute inset-0 -z-10 max-lg:hidden"
          style={{
            backgroundImage: "radial-gradient(var(--border) 1px, transparent 1px)",
            backgroundSize: `${16 * view.scale}px ${16 * view.scale}px`,
            backgroundPosition: view.x + "px " + view.y + "px",
          }}
        />
        {map.features.length === 0 || !columns.length ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 px-5 py-10 text-center">
            <LayersIcon className="text-muted-foreground" />
            <h2 className="font-semibold">
              {map.features.length ? "No matching features" : "Map your first feature"}
            </h2>
            <p className="text-muted-foreground">
              {map.features.length
                ? "Try another name."
                : editable
                  ? "Click Generate feature map to map this codebase, or add a feature with New."
                  : "This project has no features yet."}
            </p>
          </div>
        ) : (
          <div
            className="origin-top-left max-lg:grid max-lg:h-auto! max-lg:w-full! max-lg:transform-none! max-lg:gap-3 max-lg:p-3 lg:relative"
            style={{
              width: totalWidth,
              height: totalHeight,
              transform: `translate(${view.x}px,${view.y}px) scale(${view.scale})`,
            }}
          >
            {placedAreas.map(({ area, x, y, items }) => {
              const areaContainsPeeked = peeked?.area === area.id;
              const areaContainsRelated =
                relatedIds !== null && items.some(({ feature }) => relatedIds.has(feature.id));
              const dimArea = relatedIds !== null && !areaContainsRelated;
              return (
                <section
                  key={area.id ?? "none"}
                  data-area={area.id ?? ""}
                  style={{ left: x, top: y, width: CARD_WIDTH }}
                  className={cn(
                    "rounded-xl border border-dashed bg-background/80 p-3 pt-1 transition-opacity max-lg:static! max-lg:w-full! lg:absolute",
                    areaContainsPeeked && "border-primary/50 bg-primary/5",
                    dimArea && "lg:opacity-40",
                  )}
                  onDragOver={(e) => {
                    if (editable) e.preventDefault();
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    const f = map.features.find(
                      (item) => item.id === e.dataTransfer.getData("application/x-mend-feature"),
                    );
                    const before =
                      e.target instanceof Element
                        ? e.target.closest("[data-feature]")?.getAttribute("data-feature")
                        : null;
                    if (!f || !editable || before === f.id) return;
                    if (linking) {
                      const target = map.features.find((v) => v.id === before);
                      if (target) link(f, target);
                    } else move(f, area.id, before ?? undefined);
                  }}
                >
                  <div className="flex min-h-9 items-center gap-2 lg:h-9">
                    <LayersIcon className="size-4 shrink-0 text-muted-foreground" />
                    <Tooltip>
                      <TooltipTrigger
                        render={<h3>{area.name}</h3>}
                        tabIndex={0}
                        className="min-w-0 font-semibold wrap-anywhere lg:truncate"
                      />
                      <TooltipContent className="wrap-anywhere">{area.name}</TooltipContent>
                    </Tooltip>
                    <span className="text-meta text-muted-foreground">{items.length}</span>
                    {editable && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="ml-auto size-7 p-0"
                        aria-label={"New in " + area.name}
                        onClick={() => create(area.id)}
                      >
                        <PlusIcon className="size-3.5" />
                      </Button>
                    )}
                  </div>
                  <div className="grid gap-2">
                    {items.map(({ feature: f }) => {
                      const count = openBugsByFeature.get(f.id) ?? 0;
                      const extIssues = externalIssuesByFeature.get(f.id) ?? [];
                      const work = workByFeature.get(f.id);
                      const primaryChange =
                        work?.activeChanges[0] ??
                        changes.find(
                          (p) => p.change.features.includes(f.id) && p.state !== "Completed",
                        );
                      const inRepositories = repositoryNames(f);
                      const related = relatedNames(f);
                      const isPeeked = peeked?.id === f.id;
                      const isLinked = relatedIds !== null && relatedIds.has(f.id) && !isPeeked;
                      const dimNode = relatedIds !== null && !relatedIds.has(f.id);
                      const showMeta = hasMetaLine(f);
                      return (
                        <div
                          key={f.id}
                          data-feature={f.id}
                          draggable={editable}
                          onDragStart={(e) =>
                            e.dataTransfer.setData("application/x-mend-feature", f.id)
                          }
                          className={cn(
                            "relative flex min-w-0 items-center rounded-lg border bg-background transition-colors hover:bg-muted",
                            showMeta ? "min-h-[60px] lg:h-[60px]" : "min-h-11 lg:h-11",
                            isPeeked && "border-primary bg-selection-inset ring-1 ring-primary",
                            isLinked && "border-primary/60",
                            dimNode && "lg:opacity-45",
                          )}
                        >
                          <Tooltip>
                            <TooltipTrigger
                              type="button"
                              className="flex min-w-0 flex-1 items-center gap-2.5 self-stretch px-3 py-2 text-left"
                              aria-pressed={isPeeked}
                              onClick={() => {
                                if (window.matchMedia("(max-width:1023px)").matches) open(f.id);
                                else peek(f.id);
                              }}
                              onDoubleClick={(e) => {
                                e.stopPropagation();
                                open(f.id);
                              }}
                            >
                              <BoxIcon className="size-4 shrink-0 text-muted-foreground" />
                              <span className="grid min-w-0 flex-1 gap-0.5">
                                <strong className="font-medium wrap-anywhere lg:truncate">
                                  {f.name}
                                </strong>
                                {showMeta && (
                                  <span className="flex flex-wrap items-center gap-x-2 truncate text-2xs text-muted-foreground">
                                    {f.archived && <span>Archived</span>}
                                    {primaryChange && (
                                      <span
                                        className={cn(
                                          "inline-flex items-center gap-1",
                                          primaryChange.state === "Waiting on you" &&
                                            "text-warning",
                                          primaryChange.state === "Failed" && "text-destructive",
                                        )}
                                      >
                                        <GitBranchIcon className="size-3" />
                                        {shortId(map, primaryChange.change)} · {primaryChange.state}
                                      </span>
                                    )}
                                    {count > 0 && (
                                      <span className="inline-flex items-center gap-0.5">
                                        <BugIcon className="size-3" />
                                        {count}
                                      </span>
                                    )}
                                    {extIssues.length > 0 && (
                                      <span className="font-mono">{extIssues[0]?.key}</span>
                                    )}
                                    {archTagsFor(f).length > 0 && (
                                      <span>{archTagsFor(f).join(" · ")}</span>
                                    )}
                                    {work && work.waitingDownstream.length > 0 && (
                                      <span>Blocks {work.waitingDownstream.length}</span>
                                    )}
                                    {!work?.waitingDownstream.length &&
                                      work &&
                                      work.upstreamActive.length > 0 && (
                                        <span>Upstream {work.upstreamActive[0]?.changeId}</span>
                                      )}
                                    {inRepositories.length > 0 && (
                                      <span>
                                        {inRepositories.length === 1
                                          ? inRepositories[0]
                                          : `${inRepositories.length} repositories`}
                                      </span>
                                    )}
                                    {related.length > 0 && (
                                      <span className="font-mono">{related.join(" · ")}</span>
                                    )}
                                  </span>
                                )}
                              </span>
                            </TooltipTrigger>
                            <TooltipContent className="wrap-anywhere">{f.name}</TooltipContent>
                          </Tooltip>
                          {editable && (
                            <Button
                              variant="ghost"
                              size="sm"
                              className="mr-1 size-7 shrink-0 p-0"
                              aria-label={"New for " + f.name}
                              onClick={() => create(f.area, f.id)}
                            >
                              <PlusIcon className="size-3.5" />
                            </Button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </section>
              );
            })}
            <svg
              aria-hidden
              className="pointer-events-none absolute inset-0 overflow-visible text-info max-lg:hidden"
              width={totalWidth}
              height={totalHeight}
            >
              <defs>
                <marker
                  id="requires"
                  markerWidth="7"
                  markerHeight="7"
                  refX="6"
                  refY="3"
                  orient="auto"
                >
                  <path d="M0 0 L6 3 L0 6" fill="none" stroke="currentColor" strokeWidth="1.2" />
                </marker>
              </defs>
              {map.features.flatMap((f) =>
                [
                  ...f.requires,
                  ...suggested.filter((l) => l.from.id === f.id).map((l) => l.to.id),
                ].map((id) => {
                  const a = points.get(f.id);
                  const b = points.get(id);
                  if (!a || !b || (!linking && f.id !== peeked?.id && id !== peeked?.id))
                    return null;
                  // Route curves cleanly through column gutters so lines avoid cutting through cards.
                  let startX: number;
                  let endX: number;
                  let c1x: number;
                  let c2x: number;
                  if (a.col === b.col) {
                    startX = a.x + CARD_WIDTH;
                    endX = b.x + CARD_WIDTH;
                    c1x = startX + COL_GAP * 0.65;
                    c2x = endX + COL_GAP * 0.65;
                  } else if (a.col < b.col) {
                    startX = a.x + CARD_WIDTH;
                    endX = b.x;
                    const gutterX = startX + COL_GAP / 2;
                    c1x = gutterX;
                    c2x = endX - COL_GAP / 2;
                  } else {
                    startX = a.x;
                    endX = b.x + CARD_WIDTH;
                    const gutterX = startX - COL_GAP / 2;
                    c1x = gutterX;
                    c2x = endX + COL_GAP / 2;
                  }
                  return (
                    <path
                      key={f.id + ":" + id}
                      d={`M${startX},${a.y} C${c1x},${a.y} ${c2x},${b.y} ${endX},${b.y}`}
                      fill="none"
                      stroke="currentColor"
                      strokeDasharray={f.requires.includes(id) ? undefined : "5 4"}
                      strokeWidth="1.5"
                      markerEnd="url(#requires)"
                    />
                  );
                }),
              )}
            </svg>
          </div>
        )}

        {peeked && (
          <QuickPeekCard
            projectId={detail.project.id}
            map={map}
            snapshot={snapshot}
            feature={peeked}
            changes={changes}
            externalIssues={externalIssuesByFeature.get(peeked.id)}
            sessions={sessions}
            defaultBranch={defaultBranch}
            repositories={repositoryNames(peeked)}
            relatedProjects={relatedNames(peeked)}
            style={peekStyle}
            onClose={() => peek(null)}
            onOpen={open}
            onOpenChange={openChange}
            onOpenBug={openBug}
            onPeek={(id) => peek(id)}
          />
        )}

        <div className="pointer-events-none absolute inset-x-4 bottom-3 flex items-center justify-between max-lg:hidden">
          <span className="pointer-events-auto rounded-lg border bg-background/90 px-2.5 py-1 text-meta text-muted-foreground">
            {linking ? (
              "Drag a feature onto one it requires."
            ) : peeked ? (
              "Double-click a feature to open it · Esc to dismiss"
            ) : (
              <>Click to preview · Double-click to open · Drag to pan · Scroll to zoom</>
            )}
          </span>
          <div className="pointer-events-auto flex items-center rounded-lg border bg-background shadow-card">
            <Button variant="ghost" size="sm" onClick={fit}>
              Fit map
            </Button>
            <Button
              variant="ghost"
              size="sm"
              aria-label="Zoom out"
              onClick={() => onViewChange(zoom(view, 0.8, 150, 100))}
            >
              <MinusIcon className="size-3.5" />
            </Button>
            <span className="px-1 font-mono text-meta">{Math.round(view.scale * 100)}%</span>
            <Button
              variant="ghost"
              size="sm"
              aria-label="Zoom in"
              onClick={() => onViewChange(zoom(view, 1.25, 150, 100))}
            >
              <PlusIcon className="size-3.5" />
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
