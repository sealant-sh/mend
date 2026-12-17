import {
  githubFileUrl,
  transitionOverlayKey,
  type ActiveWorkBadge,
  type ArchitectureWorkOverlay,
  type FeatureArchitecture,
  type FeatureDbSchema,
  type FeatureFlow,
  type FeatureStateMachine,
  type MapFeature,
} from "@mend/domain/workbench";
import { cn } from "@mend/ui/lib/utils";
import { ArrowRightIcon, CornerDownRightIcon, DatabaseIcon, KeyRoundIcon } from "lucide-react";
import { useState } from "react";

import { groupStateTransitions } from "./model.ts";

function formatAtMs(ms: number): string {
  const secs = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function FileCite({
  origin,
  commit,
  file,
  line,
}: {
  origin: string | null;
  commit: string;
  file: string;
  line?: number | undefined;
}) {
  const url = githubFileUrl(origin, commit, file);
  const label = line ? `${file}:${line}` : file;
  if (!url) return <span className="font-mono text-2xs text-muted-foreground">{label}</span>;
  const href = line ? `${url}#L${line}` : url;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="font-mono text-2xs text-info hover:underline"
    >
      {label}
    </a>
  );
}

function ActiveWorkPills({
  badges,
  onOpenChange,
}: {
  badges: readonly ActiveWorkBadge[] | undefined;
  onOpenChange: (changeId: string) => void;
}) {
  if (!badges || badges.length === 0) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {badges.map((b) => (
        <button
          key={b.changeId}
          type="button"
          onClick={() => onOpenChange(b.changeId)}
          className="inline-flex items-center gap-1 rounded-md border border-info/40 bg-info/10 px-1.5 py-0.5 text-2xs font-medium text-info hover:bg-info/15"
        >
          Edited in {b.shortId}
          {b.editingNow ? " · now" : ""}
        </button>
      ))}
    </span>
  );
}

/** Tab 2 — User flows (matches Doop V2-2): step flow diagram + branches + Steps & handlers table. */
export function UserFlowsTab({
  architecture,
  overlay,
  originUrl,
  onOpenChange,
  onSeekWalkthrough,
}: {
  architecture: FeatureArchitecture;
  overlay: ArchitectureWorkOverlay;
  originUrl: string | null;
  onOpenChange: (changeId: string) => void;
  onSeekWalkthrough?: ((atMs: number) => void) | undefined;
}) {
  const flows = architecture.flows ?? [];
  const [selectedId, setSelectedId] = useState<string>(flows[0]?.id ?? "");
  const flow: FeatureFlow | undefined = flows.find((f) => f.id === selectedId) ?? flows[0];
  if (!flow) return null;

  const sortedSteps = [...flow.steps].toSorted((a, b) => a.order - b.order);
  const branches = flow.branches ?? [];

  return (
    <div className="grid min-w-0 gap-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <h3 className="font-semibold">{flow.title}</h3>
          {flow.entry && (
            <span className="font-mono text-2xs text-muted-foreground">{flow.entry}</span>
          )}
          <span className="text-meta text-muted-foreground">
            {sortedSteps.length} {sortedSteps.length === 1 ? "step" : "steps"}
          </span>
        </div>
        {flows.length > 1 && (
          <div className="flex flex-wrap items-center gap-1.5">
            {flows.map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setSelectedId(f.id)}
                className={cn(
                  "rounded-md border px-2.5 py-1 text-meta transition-colors",
                  f.id === flow.id
                    ? "border-primary bg-selection-inset font-medium text-foreground"
                    : "border-border text-muted-foreground hover:bg-muted",
                )}
              >
                {f.title}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Horizontal / wrapping flow strip matching V2-2 */}
      <div className="grid gap-4 rounded-xl border bg-muted/20 p-4">
        <div className="flex flex-wrap items-stretch gap-3">
          {sortedSteps.map((step, index) => {
            const badges = overlay.stepBadges.get(`${flow.id}:${step.id}`);
            const touched = Boolean(badges && badges.length > 0);
            const stepBranches = branches.filter((b) => b.fromStepId === step.id);
            return (
              <div key={step.id} className="flex min-w-44 flex-1 items-start gap-2.5">
                <div className="grid min-w-0 flex-1 gap-2">
                  <div
                    className={cn(
                      "grid gap-1.5 rounded-lg border bg-background p-3",
                      touched && "border-info ring-1 ring-info/40",
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-2xs text-muted-foreground">{step.order}</span>
                      {touched && <ActiveWorkPills badges={badges} onOpenChange={onOpenChange} />}
                    </div>
                    <p className="font-medium wrap-anywhere">{step.title}</p>
                    {step.subtitle && (
                      <p className="text-meta text-muted-foreground wrap-anywhere">
                        {step.subtitle}
                      </p>
                    )}
                  </div>
                  {stepBranches.map((br) => (
                    <div
                      key={`${br.fromStepId}:${br.condition}:${br.title}`}
                      className="ml-2 flex items-start gap-1.5 rounded-lg border border-dashed bg-background/80 px-2.5 py-2 text-meta"
                    >
                      <CornerDownRightIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                      <div className="min-w-0">
                        <span className="font-medium text-foreground">{br.condition}</span>{" "}
                        <span className="text-muted-foreground">
                          {br.title}
                          {br.subtitle ? ` · ${br.subtitle}` : ""}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
                {index < sortedSteps.length - 1 && (
                  <ArrowRightIcon className="mt-5 hidden size-4 shrink-0 text-muted-foreground sm:block" />
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Hairline Steps and handlers reference table */}
      <section className="grid min-w-0 gap-2">
        <h4 className="font-semibold">Steps and handlers</h4>
        <div className="overflow-x-auto border-y">
          <table className="w-full min-w-[600px] border-collapse text-left text-meta">
            <thead>
              <tr className="border-b text-2xs text-muted-foreground">
                <th className="py-2 pr-3 font-medium">Step</th>
                <th className="py-2 pr-3 font-medium">Handler and source</th>
                <th className="py-2 pr-3 font-medium">Verified by</th>
                <th className="py-2 font-medium">Active work</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {sortedSteps.map((step) => {
                const badges = overlay.stepBadges.get(`${flow.id}:${step.id}`);
                return (
                  <tr key={step.id}>
                    <td className="py-2.5 pr-3 align-top font-medium text-foreground">
                      <span className="mr-1.5 font-mono text-2xs text-muted-foreground">
                        {step.order}.
                      </span>
                      {step.title}
                    </td>
                    <td className="py-2.5 pr-3 align-top">
                      <div className="grid gap-0.5">
                        {step.symbol && (
                          <span className="font-mono text-2xs text-foreground-2">
                            {step.symbol}
                          </span>
                        )}
                        {step.file ? (
                          <FileCite
                            origin={originUrl}
                            commit={architecture.commit}
                            file={step.file}
                            line={step.line}
                          />
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </div>
                    </td>
                    <td className="py-2.5 pr-3 align-top">
                      <div className="grid gap-0.5">
                        {step.walkthroughAtMs !== undefined && onSeekWalkthrough && (
                          <button
                            type="button"
                            onClick={() => onSeekWalkthrough(step.walkthroughAtMs ?? 0)}
                            className="w-fit text-info hover:underline"
                          >
                            Walkthrough at {formatAtMs(step.walkthroughAtMs)}
                          </button>
                        )}
                        {step.test ? (
                          <span className="font-mono text-2xs text-muted-foreground">
                            {step.test}
                          </span>
                        ) : step.walkthroughAtMs === undefined ? (
                          <span className="text-muted-foreground">—</span>
                        ) : null}
                      </div>
                    </td>
                    <td className="py-2.5 align-top">
                      {badges && badges.length > 0 ? (
                        <ActiveWorkPills badges={badges} onOpenChange={onOpenChange} />
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

function truncateSvg(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

/** Tab 3 — State machine (matches Doop V2-3): SVG directed state graph + Transitions table. */
export function StateMachineTab({
  architecture,
  overlay,
  originUrl,
  onOpenChange,
}: {
  architecture: FeatureArchitecture;
  overlay: ArchitectureWorkOverlay;
  originUrl: string | null;
  onOpenChange: (changeId: string) => void;
}) {
  const machines = architecture.stateMachines ?? [];
  const [selectedId, setSelectedId] = useState<string>(machines[0]?.id ?? "");
  const machine: FeatureStateMachine | undefined =
    machines.find((m) => m.id === selectedId) ?? machines[0];
  if (!machine) return null;

  // Deterministic multi-row SVG state layout at natural 1x scale supporting forward chains,
  // bidirectional edges, grouped parallel transitions, self-loops & skip-node arcs.
  const NODE_W = 204;
  const NODE_H = 62;
  const GAP_X = 184;
  const GAP_Y = 104;
  const PAD_X = 32;
  const PAD_TOP = 84;
  const PAD_BOTTOM = 76;
  const cols = Math.min(4, Math.max(1, machine.states.length));
  const positions = new Map<string, { x: number; y: number }>();
  for (const [index, st] of machine.states.entries()) {
    const row = Math.floor(index / cols);
    const col = index % cols;
    positions.set(st.id, {
      x: PAD_X + col * (NODE_W + GAP_X),
      y: PAD_TOP + row * (NODE_H + GAP_Y),
    });
  }
  const rowsCount = Math.max(1, Math.ceil(machine.states.length / cols));
  const svgWidth = PAD_X * 2 + cols * NODE_W + (cols - 1) * GAP_X;
  const svgHeight = PAD_TOP + PAD_BOTTOM + rowsCount * NODE_H + (rowsCount - 1) * GAP_Y;
  const edges = groupStateTransitions(machine.transitions);

  return (
    <div className="grid min-w-0 gap-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <h3 className="font-semibold">{machine.title}</h3>
          <span className="text-meta text-muted-foreground">
            {machine.states.length} states · {machine.transitions.length} transitions
          </span>
          {machine.resourceField && (
            <span className="font-mono text-2xs text-muted-foreground">
              {machine.resourceField}
            </span>
          )}
          <FileCite origin={originUrl} commit={architecture.commit} file={machine.sourceFile} />
        </div>
        {machines.length > 1 && (
          <div className="flex flex-wrap items-center gap-1.5">
            {machines.map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => setSelectedId(m.id)}
                className={cn(
                  "rounded-md border px-2.5 py-1 text-meta transition-colors",
                  m.id === machine.id
                    ? "border-primary bg-selection-inset font-medium text-foreground"
                    : "border-border text-muted-foreground hover:bg-muted",
                )}
              >
                {m.title}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Directed SVG state graph */}
      <div className="overflow-x-auto rounded-xl border bg-muted/20 p-4">
        <svg
          role="img"
          aria-label={`${machine.title} state diagram`}
          width={svgWidth}
          height={svgHeight}
          viewBox={`0 0 ${svgWidth} ${svgHeight}`}
          className="mx-auto block h-auto max-w-full"
        >
          <defs>
            <marker
              id="state-arrow"
              viewBox="0 0 8 8"
              refX="7"
              refY="4"
              markerWidth="6"
              markerHeight="6"
              orient="auto"
            >
              <path d="M0 1 L7 4 L0 7 z" className="fill-muted-foreground" />
            </marker>
            <marker
              id="state-arrow-active"
              viewBox="0 0 8 8"
              refX="7"
              refY="4"
              markerWidth="6"
              markerHeight="6"
              orient="auto"
            >
              <path d="M0 1 L7 4 L0 7 z" className="fill-info" />
            </marker>
          </defs>

          {machine.states.map((st) => {
            const pos = positions.get(st.id);
            if (!pos) return null;
            const touched = overlay.touchedStateIds.has(`${machine.id}:${st.id}`);
            return (
              <g key={st.id} transform={`translate(${pos.x},${pos.y})`}>
                <title>{st.note ? `${st.label} — ${st.note}` : st.label}</title>
                <rect
                  width={NODE_W}
                  height={NODE_H}
                  rx={8}
                  className={cn("fill-background", touched ? "stroke-info" : "stroke-border")}
                  strokeWidth={touched ? 1.8 : 1}
                  strokeDasharray={st.terminal ? "4 3" : undefined}
                />
                <text
                  x={NODE_W / 2}
                  y={st.note ? 26 : 36}
                  textAnchor="middle"
                  className="fill-foreground text-meta font-semibold"
                >
                  {truncateSvg(st.label, 24)}
                </text>
                {st.note && (
                  <text
                    x={NODE_W / 2}
                    y={45}
                    textAnchor="middle"
                    className="fill-muted-foreground text-2xs"
                  >
                    {truncateSvg(st.note, 28)}
                  </text>
                )}
              </g>
            );
          })}

          {edges.map((edge) => {
            const a = positions.get(edge.from);
            const b = positions.get(edge.to);
            if (!a || !b) return null;
            const touched = edge.transitions.some(
              (tr) =>
                (overlay.transitionBadges.get(
                  transitionOverlayKey(machine.id, tr.from, tr.to, tr.trigger),
                )?.length ?? 0) > 0,
            );
            const sameRow = Math.abs(a.y - b.y) < 4;
            const forward = b.x > a.x;
            const hasReverse = edges.some(
              (other) => other.from === edge.to && other.to === edge.from,
            );
            const pillH = edge.lines.length * 14 + 8;
            const maxChars = Math.max(...edge.lines.map((line) => line.length));
            const pillW = Math.min(GAP_X + 24, Math.max(64, Math.round(maxChars * 6.3 + 16)));
            let d: string;
            let lx: number;
            let ly: number;
            if (edge.from === edge.to) {
              const cx = a.x + NODE_W / 2;
              const ty = a.y;
              d = `M${cx - 18},${ty} C${cx - 32},${ty - 38} ${cx + 32},${ty - 38} ${cx + 18},${ty}`;
              lx = cx;
              ly = ty - 34 - pillH / 2;
            } else if (sameRow && forward && b.x - (a.x + NODE_W) > GAP_X + 10) {
              // Skip-node forward arc cleanly over the top of intermediate states.
              const sx = a.x + NODE_W / 2;
              const sy = a.y;
              const ex = b.x + NODE_W / 2;
              const ey = b.y;
              const lift = 58;
              d = `M${sx},${sy} Q${(sx + ex) / 2},${sy - lift} ${ex},${ey}`;
              lx = (sx + ex) / 2;
              ly = sy - lift / 2 - pillH / 2 - 4;
            } else if (sameRow && !forward && a.x - (b.x + NODE_W) > GAP_X + 10) {
              // Skip-node reverse arc cleanly under intermediate states.
              const sx = a.x + NODE_W / 2;
              const sy = a.y + NODE_H;
              const ex = b.x + NODE_W / 2;
              const ey = b.y + NODE_H;
              const drop = 58;
              d = `M${sx},${sy} Q${(sx + ex) / 2},${sy + drop} ${ex},${ey}`;
              lx = (sx + ex) / 2;
              ly = sy + drop / 2 + pillH / 2 + 4;
            } else if (sameRow && forward) {
              const sx = a.x + NODE_W;
              const sy = a.y + NODE_H / 2 + (hasReverse ? -14 : 0);
              const ex = b.x;
              const ey = b.y + NODE_H / 2 + (hasReverse ? -14 : 0);
              d = `M${sx},${sy} L${ex},${ey}`;
              lx = (sx + ex) / 2;
              ly = sy - pillH / 2 - 8;
            } else if (sameRow && !forward) {
              const sx = a.x;
              const sy = a.y + NODE_H / 2 + 14;
              const ex = b.x + NODE_W;
              const ey = b.y + NODE_H / 2 + 14;
              d = `M${sx},${sy} Q${(sx + ex) / 2},${sy + 18} ${ex},${ey}`;
              lx = (sx + ex) / 2;
              ly = sy + 14 + pillH / 2;
            } else {
              const sx = a.x + NODE_W / 2;
              const sy = b.y > a.y ? a.y + NODE_H : a.y;
              const ex = b.x + NODE_W / 2;
              const ey = b.y > a.y ? b.y : b.y + NODE_H;
              const my = (sy + ey) / 2;
              d = `M${sx},${sy} C${sx},${my} ${ex},${my} ${ex},${ey}`;
              lx = (sx + ex) / 2;
              ly = my;
            }
            const clampedY = Math.max(pillH / 2 + 4, Math.min(svgHeight - pillH / 2 - 4, ly));
            return (
              <g key={`${edge.from}->${edge.to}`}>
                <title>{edge.transitions.map((t) => t.trigger).join(" / ")}</title>
                <path
                  d={d}
                  fill="none"
                  className={touched ? "stroke-info" : "stroke-muted-foreground/70"}
                  strokeWidth={touched ? 2 : 1.5}
                  markerEnd={touched ? "url(#state-arrow-active)" : "url(#state-arrow)"}
                />
                <rect
                  x={lx - pillW / 2}
                  y={clampedY - pillH / 2}
                  width={pillW}
                  height={pillH}
                  rx={4}
                  className={cn("fill-background", touched ? "stroke-info/50" : "stroke-border/70")}
                  strokeWidth={1}
                />
                {edge.lines.map((line, idx) => (
                  <text
                    key={`${edge.from}->${edge.to}:${line}`}
                    x={lx}
                    y={clampedY - pillH / 2 + 14 + idx * 14}
                    textAnchor="middle"
                    className={cn(
                      "text-2xs",
                      touched ? "fill-info font-medium" : "fill-muted-foreground",
                    )}
                  >
                    {line}
                  </text>
                ))}
              </g>
            );
          })}
        </svg>
      </div>

      {/* Hairline Transitions reference table */}
      <section className="grid min-w-0 gap-2">
        <h4 className="font-semibold">Transitions</h4>
        <div className="overflow-x-auto border-y">
          <table className="w-full min-w-[600px] border-collapse text-left text-meta">
            <thead>
              <tr className="border-b text-2xs text-muted-foreground">
                <th className="py-2 pr-3 font-medium">From → To</th>
                <th className="py-2 pr-3 font-medium">Trigger and guard</th>
                <th className="py-2 pr-3 font-medium">Source</th>
                <th className="py-2 font-medium">Active work</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {machine.transitions.map((tr) => {
                const key = transitionOverlayKey(machine.id, tr.from, tr.to, tr.trigger);
                const badges = overlay.transitionBadges.get(key);
                const fromLabel = machine.states.find((s) => s.id === tr.from)?.label ?? tr.from;
                const toLabel = machine.states.find((s) => s.id === tr.to)?.label ?? tr.to;
                return (
                  <tr key={key}>
                    <td className="py-2.5 pr-3 align-top font-medium whitespace-nowrap">
                      {fromLabel} → {toLabel}
                    </td>
                    <td className="py-2.5 pr-3 align-top">
                      <div className="grid gap-0.5">
                        <span className="text-foreground">{tr.trigger}</span>
                        {tr.guard && (
                          <span className="font-mono text-2xs text-muted-foreground">
                            Guard: {tr.guard}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="py-2.5 pr-3 align-top">
                      <div className="grid gap-0.5">
                        {tr.symbol && (
                          <span className="font-mono text-2xs text-foreground-2">{tr.symbol}</span>
                        )}
                        <FileCite
                          origin={originUrl}
                          commit={architecture.commit}
                          file={tr.file ?? machine.sourceFile}
                          line={tr.line}
                        />
                      </div>
                    </td>
                    <td className="py-2.5 align-top">
                      {badges && badges.length > 0 ? (
                        <ActiveWorkPills badges={badges} onOpenChange={onOpenChange} />
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

/** Tab 4 — Database schema (matches Doop V2-4): ER table cards + Queries & tables reference table. */
export function DatabaseSchemaTab({
  architecture,
  schema,
  overlay,
  features,
  originUrl,
  onOpenChange,
  onOpenFeature,
}: {
  architecture: FeatureArchitecture;
  schema: FeatureDbSchema;
  overlay: ArchitectureWorkOverlay;
  features: readonly MapFeature[];
  originUrl: string | null;
  onOpenChange: (changeId: string) => void;
  onOpenFeature: (featureId: string) => void;
}) {
  return (
    <div className="grid min-w-0 gap-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <h3 className="font-semibold">
            {schema.tables.length} {schema.tables.length === 1 ? "table" : "tables"} this feature
            uses
          </h3>
          {schema.engine && (
            <span className="text-meta text-muted-foreground">{schema.engine}</span>
          )}
          <FileCite origin={originUrl} commit={architecture.commit} file={schema.schemaFile} />
        </div>
        <div className="flex flex-wrap items-center gap-3 text-2xs text-muted-foreground">
          <span className="inline-flex items-center gap-1">
            <KeyRoundIcon className="size-3" /> Primary key
          </span>
          <span>FK · Foreign key</span>
        </div>
      </div>

      {/* ER table cards grid */}
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {schema.tables.map((table) => {
          const badges = overlay.tableBadges.get(table.name);
          const touched = Boolean(badges && badges.length > 0);
          return (
            <section
              key={table.name}
              className={cn(
                "flex min-w-0 flex-col overflow-hidden rounded-xl border bg-background",
                touched && "border-info ring-1 ring-info/40",
              )}
            >
              <header className="flex items-center justify-between gap-2 border-b bg-muted/30 px-3.5 py-2.5">
                <span className="flex min-w-0 items-center gap-2 font-mono text-meta font-semibold">
                  <DatabaseIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">{table.name}</span>
                </span>
                {touched && <ActiveWorkPills badges={badges} onOpenChange={onOpenChange} />}
              </header>
              <dl className="divide-y px-3.5 text-meta">
                {table.columns.map((col) => (
                  <div key={col.name} className="flex items-baseline justify-between gap-2 py-1.5">
                    <dt className="flex min-w-0 items-center gap-1.5 font-mono text-2xs text-foreground">
                      {col.pk && <KeyRoundIcon className="size-3 shrink-0 text-info" />}
                      {col.fk && !col.pk && (
                        <span className="shrink-0 text-2xs text-muted-foreground">FK</span>
                      )}
                      <span className="truncate">{col.name}</span>
                    </dt>
                    <dd
                      title={`${col.type}${col.fkTarget ? ` → ${col.fkTarget}` : ""}`}
                      className="max-w-[55%] min-w-0 truncate font-mono text-2xs text-muted-foreground"
                    >
                      {col.type}
                      {col.fkTarget ? ` → ${col.fkTarget}` : ""}
                    </dd>
                  </div>
                ))}
              </dl>
              {table.indexes && table.indexes.length > 0 && (
                <footer className="mt-auto border-t bg-muted/20 px-3.5 py-2 font-mono text-2xs text-muted-foreground">
                  Indexes: {table.indexes.join(", ")}
                </footer>
              )}
            </section>
          );
        })}
      </div>

      {/* Hairline Queries and tables reference table */}
      {schema.queries.length > 0 && (
        <section className="grid min-w-0 gap-2">
          <h4 className="font-semibold">Queries and tables</h4>
          <div className="overflow-x-auto border-y">
            <table className="w-full min-w-[600px] border-collapse text-left text-meta">
              <thead>
                <tr className="border-b text-2xs text-muted-foreground">
                  <th className="py-2 pr-3 font-medium">Query</th>
                  <th className="py-2 pr-3 font-medium">Tables</th>
                  <th className="py-2 pr-3 font-medium">Access</th>
                  <th className="py-2 pr-3 font-medium">Index used</th>
                  <th className="py-2 font-medium">Owner / Active work</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {schema.queries.map((q) => {
                  const badges = overlay.queryBadges.get(q.name);
                  const owner = q.ownerFeatureId
                    ? features.find((f) => f.id === q.ownerFeatureId)
                    : undefined;
                  return (
                    <tr key={`${q.file}:${q.name}`}>
                      <td className="py-2.5 pr-3 align-top">
                        <div className="grid gap-0.5">
                          <span className="font-mono font-medium text-foreground">{q.name}</span>
                          <FileCite
                            origin={originUrl}
                            commit={architecture.commit}
                            file={q.file}
                            line={q.line}
                          />
                        </div>
                      </td>
                      <td className="py-2.5 pr-3 align-top font-mono text-2xs text-foreground-2">
                        {q.tables.join(", ")}
                      </td>
                      <td className="py-2.5 pr-3 align-top text-foreground-2">{q.access}</td>
                      <td className="py-2.5 pr-3 align-top font-mono text-2xs text-muted-foreground">
                        {q.indexUsed ?? "—"}
                      </td>
                      <td className="py-2.5 align-top">
                        <div className="flex flex-wrap items-center gap-2">
                          {owner && (
                            <button
                              type="button"
                              onClick={() => onOpenFeature(owner.id)}
                              className="text-info hover:underline"
                            >
                              Owned by {owner.name}
                            </button>
                          )}
                          {badges && badges.length > 0 ? (
                            <ActiveWorkPills badges={badges} onOpenChange={onOpenChange} />
                          ) : !owner ? (
                            <span className="text-muted-foreground">—</span>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
