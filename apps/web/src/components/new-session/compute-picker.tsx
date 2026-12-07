import type { ComputeNode, ComputePlacementTarget } from "@mend/domain/workbench";
import { Switch } from "@mend/ui/components/ui/switch";
import { cn } from "@mend/ui/lib/utils";
import { CheckIcon, LaptopIcon, ServerIcon } from "lucide-react";

import { nodeRuntimesLabel, nodeStatusLabel } from "#/lib/compute-placement";

/**
 * Per-session compute placement choices for the New session composer (both desktop Popover and
 * phone bottom Sheet). Plain sentence-case status words in `text-muted-foreground`, zero coloured
 * status dots.
 */
export function ComputeChoices({
  nodes,
  defaultLabel,
  selected,
  size,
  onPick,
}: {
  readonly nodes: ReadonlyArray<ComputeNode>;
  readonly defaultLabel: string;
  readonly selected: ComputePlacementTarget | null;
  readonly size: "default" | "touch";
  readonly onPick: (target: ComputePlacementTarget | null) => void;
}) {
  const touch = size === "touch";
  const rowClass = cn(
    "flex w-full items-center gap-2.5 text-left outline-none hover:bg-muted focus-visible:bg-muted [&_svg]:size-4 [&_svg]:shrink-0",
    touch ? "min-h-12 px-5 py-2.5 text-lead" : "px-3 py-2 text-row",
  );
  const selectedNode =
    selected !== null && selected.kind === "node"
      ? nodes.find((n) => n.id === selected.nodeId)
      : undefined;

  return (
    <div className="flex flex-col">
      <button type="button" className={rowClass} onClick={() => onPick(null)}>
        <LaptopIcon aria-hidden className="text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium">{defaultLabel}</p>
          <p className="truncate text-meta text-muted-foreground">Use your Compute settings</p>
        </div>
        {selected === null ? <CheckIcon aria-hidden className="text-foreground" /> : null}
      </button>
      <button type="button" className={rowClass} onClick={() => onPick({ kind: "server" })}>
        <ServerIcon aria-hidden className="text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium">Server</p>
          <p className="truncate text-meta text-muted-foreground">Mend server compute</p>
        </div>
        {selected !== null && selected.kind === "server" ? (
          <CheckIcon aria-hidden className="text-foreground" />
        ) : null}
      </button>
      {nodes.length > 0 ? <div className="my-1 border-t border-border" /> : null}
      {nodes.map((node) => {
        const active = selected !== null && selected.kind === "node" && selected.nodeId === node.id;
        return (
          <button
            key={node.id}
            type="button"
            className={rowClass}
            onClick={() =>
              onPick({
                kind: "node",
                nodeId: node.id,
                fallbackToServer:
                  active && selected.kind === "node" ? (selected.fallbackToServer ?? true) : true,
              })
            }
          >
            <LaptopIcon aria-hidden className="text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium">{node.name}</p>
              <p className="truncate text-meta text-muted-foreground">
                {nodeStatusLabel(node.status)} ·{" "}
                <span className="font-mono">{nodeRuntimesLabel(node)}</span>
              </p>
            </div>
            {active ? <CheckIcon aria-hidden className="text-foreground" /> : null}
          </button>
        );
      })}
      {selected !== null && selected.kind === "node" && selectedNode !== undefined ? (
        <div
          className={cn(
            "mt-1 flex items-center justify-between gap-3 border-t border-border",
            touch ? "px-5 py-3" : "px-3 py-2",
          )}
        >
          <div className="min-w-0">
            <p className={cn("font-medium", touch ? "text-lead" : "text-meta")}>
              Fall back to server
            </p>
            <p className="text-meta text-muted-foreground">
              Use the server if {selectedNode.name} is offline
            </p>
          </div>
          <Switch
            aria-label="Fall back to server if offline"
            checked={selected.fallbackToServer ?? true}
            onCheckedChange={(checked) =>
              onPick({
                ...selected,
                fallbackToServer: checked,
              })
            }
          />
        </div>
      ) : null}
    </div>
  );
}
