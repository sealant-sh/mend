import { editOutline, type OutlineEdit, type PreviewArea } from "@mend/domain/feature-interview";
import {
  type DiscoveryReading,
  type Outline,
  type OutlineArea,
  type OutlineFeature,
} from "@mend/domain/workbench";
import { Button } from "@mend/ui/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@mend/ui/components/ui/dropdown-menu";
import { Input } from "@mend/ui/components/ui/input";
import { cn } from "@mend/ui/lib/utils";
import { EllipsisIcon, LayersIcon, MinusIcon, PlusIcon, ScanSearchIcon } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";

import { uid } from "./model.ts";

const DRAGGED = "application/x-mend-outline-feature";

/**
 * The map's canvas while Generate feature map asks (Doop A1 to A3): what the agent has found in the
 * code, then the areas the highlighted answer would give, then the outline, which is changed here.
 * It scrolls and zooms where the finished map pans, since nothing on it has a place of its own yet.
 */
export function InterviewCanvas({
  hint,
  bare = false,
  children,
}: {
  readonly hint: string;
  /** Inside the panel's own scroll on a phone: no frame, no zoom. */
  readonly bare?: boolean;
  readonly children: ReactNode;
}) {
  const [zoom, setZoom] = useState(1);
  const frame = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  if (bare) return <div className="grid gap-3">{children}</div>;
  const fit = () => {
    if (frame.current === null || content.current === null) return;
    const natural = content.current.getBoundingClientRect().height / zoom;
    setZoom(Math.max(0.5, Math.min(1, (frame.current.clientHeight - 72) / natural)));
  };
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-muted/30">
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0"
        style={{
          backgroundImage: "radial-gradient(var(--border) 1px, transparent 1px)",
          backgroundSize: "16px 16px",
        }}
      />
      <div ref={frame} className="relative min-h-0 flex-1 overflow-y-auto p-5 pb-16">
        <div ref={content} style={{ zoom }}>
          {children}
        </div>
      </div>
      <div className="pointer-events-none absolute inset-x-4 bottom-3 flex items-center justify-between gap-3">
        <span className="pointer-events-auto min-w-0 truncate rounded-lg border bg-background/90 px-2.5 py-1 text-meta text-muted-foreground">
          {hint}
        </span>
        <div className="pointer-events-auto flex shrink-0 items-center rounded-lg border bg-background shadow-card">
          <Button variant="ghost" size="sm" onClick={fit}>
            Fit map
          </Button>
          <Button
            variant="ghost"
            size="sm"
            aria-label="Zoom out"
            onClick={() => setZoom(Math.max(0.5, zoom - 0.1))}
          >
            <MinusIcon className="size-3.5" />
          </Button>
          <span className="px-1 font-mono text-meta">{Math.round(zoom * 100)}%</span>
          <Button
            variant="ghost"
            size="sm"
            aria-label="Zoom in"
            onClick={() => setZoom(Math.min(1.5, zoom + 0.1))}
          >
            <PlusIcon className="size-3.5" />
          </Button>
        </div>
      </div>
    </div>
  );
}

const areaClass = "mb-4 break-inside-avoid rounded-xl border border-dashed p-2 pt-1";
const cardClass =
  "rounded-lg border border-dashed bg-background/70 px-2.5 py-1.5 text-row text-muted-foreground";
const columns = "gap-4 [column-width:10.5rem] max-lg:[column-width:auto]";

function AreaHead({
  icon,
  name,
  count,
  children,
}: {
  readonly icon: ReactNode;
  readonly name: ReactNode;
  readonly count: number;
  readonly children?: ReactNode;
}) {
  return (
    <div className="flex min-h-9 items-center gap-2 px-1 max-lg:min-h-11 [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-muted-foreground">
      {icon}
      {name}
      <span className="text-meta text-muted-foreground tabular-nums">{count}</span>
      {children}
    </div>
  );
}

const headName = (name: string) => (
  <h3 className="min-w-0 truncate font-semibold" title={name}>
    {name}
  </h3>
);

/** The apps, packages and services found so far, before any question (Doop A1). */
export function FoundInCode({ found }: { readonly found: DiscoveryReading["found"] }) {
  if (found.length === 0) return null;
  return (
    <section className={cn(areaClass, "max-w-80")}>
      <AreaHead
        icon={<ScanSearchIcon aria-hidden />}
        name={headName("Found in the code so far")}
        count={found.length}
      />
      <ul className="grid gap-1.5">
        {found.map((each) => (
          <li key={each.path} className={cn(cardClass, "flex items-baseline gap-3")}>
            <span className="min-w-0 flex-1 truncate font-mono text-meta" title={each.path}>
              {each.path}
            </span>
            {each.kind === undefined ? null : <span className="shrink-0">{each.kind}</span>}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The areas an answer would give, as the map would show them (Doop A2). */
export function AnswerPreview({ areas }: { readonly areas: readonly PreviewArea[] }) {
  return (
    <div className={columns}>
      {areas.map((area) => (
        <section key={area.name} className={cn(areaClass, "border-primary/50")}>
          <AreaHead
            icon={<LayersIcon aria-hidden />}
            name={headName(area.name)}
            count={area.features.length}
          />
          <ul className="grid gap-1.5">
            {area.features.map((feature) => (
              <li key={feature} className={cardClass}>
                {feature}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

/** A name being changed in place: Enter or leaving keeps it, Escape puts it back. */
function RenameField({
  label,
  name,
  onDone,
}: {
  readonly label: string;
  readonly name: string;
  readonly onDone: (name: string | null) => void;
}) {
  const done = useRef(false);
  const finish = (value: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(value);
  };
  return (
    <Input
      ref={(field) => {
        if (field !== null && document.activeElement !== field) {
          field.focus();
          field.select();
        }
      }}
      aria-label={label}
      defaultValue={name}
      maxLength={240}
      className="h-8 min-w-0 flex-1 bg-background"
      onKeyDown={(event) => {
        if (event.key === "Enter") finish(event.currentTarget.value);
        if (event.key === "Escape") finish(null);
      }}
      onBlur={(event) => finish(event.currentTarget.value)}
    />
  );
}

/** What can be done with a feature or an area, for a keyboard or a finger as for a mouse. */
function OutlineMenu({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            className="ml-auto shrink-0 text-muted-foreground max-lg:size-11"
            aria-label={label}
          >
            <EllipsisIcon className="size-4" />
          </Button>
        }
      />
      <DropdownMenuContent align="end">{children}</DropdownMenuContent>
    </DropdownMenu>
  );
}

function PickMenu({
  label,
  items,
  onPick,
  children,
}: {
  readonly label: string;
  readonly items: readonly { readonly id: string; readonly name: string }[];
  readonly onPick: (id: string) => void;
  readonly children?: ReactNode;
}) {
  if (items.length === 0 && children === undefined) return null;
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>{label}</DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="max-h-80 max-w-72 overflow-y-auto">
        {items.map((item) => (
          <DropdownMenuItem key={item.id} onClick={() => onPick(item.id)}>
            <span className="truncate">{item.name}</span>
          </DropdownMenuItem>
        ))}
        {children}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

function FeatureCard({
  feature,
  area,
  outline,
  editable,
  renaming,
  rename,
  edit,
}: {
  readonly feature: OutlineFeature;
  readonly area: OutlineArea;
  readonly outline: Outline;
  readonly editable: boolean;
  readonly renaming: boolean;
  readonly rename: (id: string | null) => void;
  readonly edit: (change: OutlineEdit) => void;
}) {
  if (renaming)
    return (
      <li className={cn(cardClass, "flex p-1")}>
        <RenameField
          label={`Name of ${feature.name}`}
          name={feature.name}
          onDone={(name) => {
            rename(null);
            if (name !== null) edit({ kind: "rename-feature", feature: feature.id, name });
          }}
        />
      </li>
    );
  return (
    <li>
      <div
        data-outline-feature={feature.id}
        title={feature.summary}
        draggable={editable}
        onDragStart={(event) => event.dataTransfer.setData(DRAGGED, feature.id)}
        onDoubleClick={() => {
          if (editable) rename(feature.id);
        }}
        className={cn(
          cardClass,
          "flex items-center gap-2",
          editable && "cursor-grab py-0 pr-0 text-foreground hover:bg-background",
        )}
      >
        <span className="min-w-0 flex-1 py-1.5 wrap-anywhere">{feature.name}</span>
        {editable ? (
          <OutlineMenu label={`Change ${feature.name}`}>
            <DropdownMenuItem onClick={() => rename(feature.id)}>Rename…</DropdownMenuItem>
            <PickMenu
              label="Move to"
              items={outline.areas.filter((each) => each.id !== area.id)}
              onPick={(to) => edit({ kind: "move-feature", feature: feature.id, area: to })}
            >
              <DropdownMenuItem
                onClick={() => edit({ kind: "move-to-new-area", feature: feature.id })}
              >
                New area
              </DropdownMenuItem>
            </PickMenu>
            <PickMenu
              label="Merge into"
              items={area.features.filter((each) => each.id !== feature.id)}
              onPick={(into) => edit({ kind: "merge-features", feature: feature.id, into })}
            />
            <DropdownMenuItem onClick={() => edit({ kind: "split-feature", feature: feature.id })}>
              Split in two
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              onClick={() => edit({ kind: "remove-feature", feature: feature.id })}
            >
              Remove from the outline
            </DropdownMenuItem>
          </OutlineMenu>
        ) : null}
      </div>
    </li>
  );
}

/**
 * The outline the agent proposes (Doop A3), changed in place: drag a feature onto another area,
 * double-click a name, or use a row's menu for the same and for merging and splitting.
 */
export function OutlineEditor({
  outline,
  editable,
  onChange,
}: {
  readonly outline: Outline;
  readonly editable: boolean;
  readonly onChange: (next: Outline) => void;
}) {
  const [renaming, rename] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const edit = (change: OutlineEdit) => {
    const next = editOutline(outline, change, uid);
    if (next !== outline) onChange(next);
  };
  return (
    <div className={columns}>
      {outline.areas.map((area) => (
        <section
          key={area.id}
          className={cn(areaClass, "border-primary/50", over === area.id && "bg-selection-inset")}
          onDragOver={(event) => {
            if (!editable || !event.dataTransfer.types.includes(DRAGGED)) return;
            event.preventDefault();
            setOver(area.id);
          }}
          onDragLeave={() => setOver(null)}
          onDrop={(event) => {
            event.preventDefault();
            setOver(null);
            const feature = event.dataTransfer.getData(DRAGGED);
            if (editable && feature !== "") edit({ kind: "move-feature", feature, area: area.id });
          }}
        >
          <AreaHead
            icon={<LayersIcon aria-hidden />}
            count={area.features.length}
            name={
              renaming === area.id ? (
                <RenameField
                  label={`Name of ${area.name}`}
                  name={area.name}
                  onDone={(name) => {
                    rename(null);
                    if (name !== null) edit({ kind: "rename-area", area: area.id, name });
                  }}
                />
              ) : (
                <div
                  className="min-w-0"
                  onDoubleClick={() => {
                    if (editable) rename(area.id);
                  }}
                >
                  {headName(area.name)}
                </div>
              )
            }
          >
            {editable ? (
              <OutlineMenu label={`Change ${area.name}`}>
                <DropdownMenuItem onClick={() => rename(area.id)}>Rename…</DropdownMenuItem>
                <PickMenu
                  label="Merge into"
                  items={outline.areas.filter((each) => each.id !== area.id)}
                  onPick={(into) => edit({ kind: "merge-areas", area: area.id, into })}
                />
                {outline.areas.length > 1 ? (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      variant="destructive"
                      onClick={() => edit({ kind: "remove-area", area: area.id })}
                    >
                      Remove from the outline
                    </DropdownMenuItem>
                  </>
                ) : null}
              </OutlineMenu>
            ) : null}
          </AreaHead>
          <ul className="grid gap-1.5">
            {area.features.map((feature) => (
              <FeatureCard
                key={feature.id}
                feature={feature}
                area={area}
                outline={outline}
                editable={editable}
                renaming={renaming === feature.id}
                rename={rename}
                edit={edit}
              />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
