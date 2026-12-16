import type { FeatureMap, MapFeature } from "@mend/domain/workbench";
import { Button } from "@mend/ui/components/ui/button";
import { Input } from "@mend/ui/components/ui/input";
import { Tooltip, TooltipContent, TooltipTrigger } from "@mend/ui/components/ui/tooltip";
import { cn } from "@mend/ui/lib/utils";
import {
  BoxIcon,
  BugIcon,
  LayersIcon,
  MinusIcon,
  PlusIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import { useRef, useState, type PointerEvent } from "react";

import { suggestedLinks, isOpen, type Progress } from "./model.ts";

const width = 302;
const gap = 40;
const pitch = 68;
const initial = { x: 22, y: 56, scale: 1 };
type View = typeof initial;
function zoom(v: View, factor: number, x: number, y: number) {
  const scale = Math.max(0.35, Math.min(2, v.scale * factor));
  return { scale, x: x - ((x - v.x) * scale) / v.scale, y: y - ((y - v.y) * scale) / v.scale };
}

interface Props {
  map: FeatureMap;
  selected: MapFeature | undefined;
  project: string;
  editable: boolean;
  changes: readonly Progress[];
  select: (id: string) => void;
  create: (area: string | null, feature?: string) => void;
  settings: () => void;
  links: () => void;
  discover: () => void;
  history: () => void;
  link: (f: MapFeature, target: MapFeature) => void;
  move: (f: MapFeature, area: string | null, before?: string) => void;
}

export function Canvas({
  map,
  selected,
  project,
  changes,
  editable,
  select,
  create,
  settings,
  links,
  discover,
  history,
  link,
  move,
}: Props) {
  const [linking, setLinking] = useState(false);
  const [query, search] = useState("");
  const [view, setView] = useState(initial);
  const previousView = useRef(initial);
  const canvas = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; view: View } | null>(null);
  const columns = [...map.areas, { id: null, name: "Unassigned" }]
    .map((a) => ({
      ...a,
      items: map.features.filter(
        (f) => f.area === a.id && f.name.toLowerCase().includes(query.trim().toLowerCase()),
      ),
    }))
    .filter((a) => a.items.length || (a.id && !query));
  const suggested = suggestedLinks(map);
  const points = new Map(
    columns.flatMap((a, i) =>
      a.items.map((f, j) => [f.id, { x: i * (width + gap), y: 71 + j * pitch }] as const),
    ),
  );
  const totalWidth = columns.length * (width + gap) - gap;
  const totalHeight = 52 + Math.max(1, ...columns.map((a) => a.items.length)) * pitch;
  function fit() {
    const el = canvas.current;
    if (!el || !columns.length) return;
    const scale = Math.max(
      0.35,
      Math.min(1, (el.clientWidth - 48) / totalWidth, (el.clientHeight - 108) / totalHeight),
    );
    setView({ x: (el.clientWidth - totalWidth * scale) / 2, y: 54, scale });
  }
  function pan(e: PointerEvent<HTMLDivElement>) {
    if (e.target instanceof Element && e.target.closest("button,input,[draggable=true]")) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, y: e.clientY, view };
  }
  const controls = (
    <div className="relative z-10 flex flex-wrap items-center gap-2 p-3 lg:absolute lg:inset-x-0 lg:top-0 lg:px-5">
      <Input
        type="search"
        aria-label="Find a feature"
        className="min-w-0 flex-1 bg-background lg:max-w-60"
        placeholder="Find a feature"
        value={query}
        onChange={(e) => {
          if (!query) previousView.current = view;
          search(e.target.value);
          setView(e.target.value ? initial : previousView.current);
        }}
      />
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
          <>
            <Button variant="outline" onClick={discover}>
              Review suggestions
            </Button>
            <Button
              variant="outline"
              aria-label="Manage areas"
              title="Manage areas"
              onClick={settings}
            >
              <SlidersHorizontalIcon />
            </Button>
          </>
        )}
      </div>
    </div>
  );
  return (
    <div
      ref={canvas}
      className="relative isolate shrink-0 overflow-hidden border-b bg-muted/30 lg:h-[43dvh] lg:min-h-72 lg:touch-none lg:select-none"
      onPointerDown={pan}
      onPointerMove={(e) => {
        const d = drag.current;
        if (d) setView({ ...d.view, x: d.view.x + e.clientX - d.x, y: d.view.y + e.clientY - d.y });
      }}
      onLostPointerCapture={() => {
        drag.current = null;
      }}
      onDoubleClick={(e) => {
        if (
          editable &&
          e.target instanceof Element &&
          !e.target.closest("input,button,[draggable=true]")
        )
          create(e.target.closest("[data-area]")?.getAttribute("data-area") || null);
      }}
      onWheel={(e) => {
        if (window.matchMedia("(min-width:1024px)").matches) {
          const r = e.currentTarget.getBoundingClientRect();
          setView(zoom(view, Math.exp(-e.deltaY * 0.0015), e.clientX - r.left, e.clientY - r.top));
        }
      }}
    >
      {controls}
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
                ? "Discover features from code, review setup suggestions or add a feature with New."
                : "This project has no features yet."}
          </p>
        </div>
      ) : (
        <div
          className="flex origin-top-left gap-10 max-lg:transform-none! max-lg:flex-col max-lg:gap-2 max-lg:p-3 lg:w-max"
          style={{ transform: `translate(${view.x}px,${view.y}px) scale(${view.scale})` }}
        >
          {columns.map((a) => (
            <section
              key={a.id ?? "none"}
              data-area={a.id ?? ""}
              className={cn(
                "rounded-xl border border-dashed bg-background/70 p-3 pt-1 lg:w-[302px]",
                selected?.area === a.id && "border-primary/40 bg-primary/5",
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
                } else move(f, a.id, before ?? undefined);
              }}
            >
              <div className="flex min-h-9 items-center gap-2 lg:h-9">
                <LayersIcon className="size-4 text-muted-foreground" />
                <Tooltip>
                  <TooltipTrigger
                    render={<h3>{a.name}</h3>}
                    tabIndex={0}
                    className="min-w-0 font-semibold wrap-anywhere lg:truncate"
                  />
                  <TooltipContent className="wrap-anywhere">{a.name}</TooltipContent>
                </Tooltip>
                <span className="text-muted-foreground">{a.items.length}</span>
                {editable && (
                  <Button
                    variant="ghost"
                    className="ml-auto"
                    aria-label={"New in " + a.name}
                    onClick={() => create(a.id)}
                  >
                    <PlusIcon />
                  </Button>
                )}
              </div>
              <div className="grid gap-2">
                {a.items.map((f) => {
                  const count = map.bugs.filter(
                    (b) => b.features.includes(f.id) && isOpen(b),
                  ).length;
                  const status = changes.find((p) => p.change.features.includes(f.id))?.state;
                  return (
                    <div
                      key={f.id}
                      data-feature={f.id}
                      draggable={editable}
                      onDragStart={(e) =>
                        e.dataTransfer.setData("application/x-mend-feature", f.id)
                      }
                      className={cn(
                        "relative flex min-h-[60px] min-w-0 lg:h-[60px] items-center rounded-lg border bg-background hover:bg-muted",
                        selected?.id === f.id && "border-primary bg-accent ring-1 ring-primary",
                      )}
                    >
                      <Tooltip>
                        <TooltipTrigger
                          type="button"
                          className="flex min-w-0 flex-1 items-center gap-3 self-stretch px-3 text-left max-lg:py-2"
                          aria-pressed={selected?.id === f.id}
                          onClick={() => select(f.id)}
                        >
                          <BoxIcon className="size-4 shrink-0 text-muted-foreground" />
                          <span className="grid min-w-0 flex-1 gap-1">
                            <strong className="font-semibold wrap-anywhere lg:truncate">
                              {f.name}
                            </strong>
                            <span className="truncate text-meta text-muted-foreground">
                              {f.archived ? "Archived" : project}
                              {!!f.repositories?.length && " + " + f.repositories.length}
                              {status && " · " + status}
                            </span>
                          </span>
                          {count > 0 && (
                            <span className="flex items-center gap-1 text-meta text-muted-foreground">
                              <BugIcon className="size-3.5" />
                              {count}
                            </span>
                          )}
                        </TooltipTrigger>
                        <TooltipContent className="wrap-anywhere">{f.name}</TooltipContent>
                      </Tooltip>
                      {editable && (
                        <Button
                          variant="ghost"
                          className="mr-1"
                          aria-label={"New for " + f.name}
                          onClick={() => create(f.area, f.id)}
                        >
                          <PlusIcon />
                        </Button>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          ))}
          <svg
            aria-hidden
            className="pointer-events-none absolute inset-0 overflow-visible text-primary max-lg:hidden"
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
                <path d="M0 0 L6 3 L0 6" fill="none" stroke="currentColor" />
              </marker>
            </defs>
            {map.features.flatMap((f) =>
              [
                ...f.requires,
                ...suggested.filter((l) => l.from.id === f.id).map((l) => l.to.id),
              ].map((id) => {
                const a = points.get(f.id),
                  b = points.get(id);
                if (!a || !b || (!linking && f.id !== selected?.id && id !== selected?.id))
                  return null;
                const x = a.x + (a.x <= b.x ? width - 12 : 12),
                  end = b.x + (a.x >= b.x ? width - 12 : 12);
                const mid = a.x === b.x ? x + 36 : (x + end) / 2;
                return (
                  <path
                    key={f.id + id}
                    d={`M${x},${a.y} C${mid},${a.y} ${mid},${b.y} ${end},${b.y}`}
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
      <div className="absolute inset-x-5 bottom-3 flex items-center justify-between max-lg:hidden">
        <span className="text-meta text-muted-foreground">
          {linking ? (
            "Drag a feature onto one it requires."
          ) : (
            <>Drag to pan · {editable && "Double-click to create · "}Scroll to zoom</>
          )}
        </span>
        <div className="flex items-center rounded-lg border bg-background">
          <Button variant="ghost" onClick={fit}>
            Fit map
          </Button>
          <Button
            variant="ghost"
            aria-label="Zoom out"
            onClick={() => setView(zoom(view, 0.8, 150, 100))}
          >
            <MinusIcon />
          </Button>
          <span className="font-mono text-meta">{Math.round(view.scale * 100)}%</span>
          <Button
            variant="ghost"
            aria-label="Zoom in"
            onClick={() => setView(zoom(view, 1.25, 150, 100))}
          >
            <PlusIcon />
          </Button>
        </div>
      </div>
    </div>
  );
}
