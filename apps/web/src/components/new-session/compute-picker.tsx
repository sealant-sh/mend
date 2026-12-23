import type { ComputeNode, ComputePlacementTarget } from "@mend/domain/workbench";
import { Switch } from "@mend/ui/components/ui/switch";
import { cn } from "@mend/ui/lib/utils";
import { CheckIcon, CloudIcon, LaptopIcon, ServerIcon, UsersIcon } from "lucide-react";

import {
  cloudPoolSummary,
  nodeResourcesLabel,
  nodeRuntimesLabel,
  nodeScopeLabel,
  nodeStatusLabel,
} from "#/lib/compute-placement";

/**
 * Per-session compute placement choices for the New session composer (both desktop Popover and
 * phone bottom Sheet). Plain sentence-case status words in `text-muted-foreground`, zero coloured
 * status dots.
 */
export function ComputeChoices({
  nodes,
  localNodeId,
  defaultLabel,
  selected,
  size,
  onPick,
}: {
  readonly nodes: ReadonlyArray<ComputeNode>;
  readonly localNodeId: string | null;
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
  const localNode =
    localNodeId === null ? undefined : nodes.find((node) => node.id === localNodeId);
  const selectedNode =
    selected !== null && selected.kind === "node"
      ? nodes.find((n) => n.id === selected.nodeId)
      : undefined;
  const localSelected = selected !== null && selected.kind === "local";
  const cloudSelected = selected !== null && selected.kind === "cloud";
  const fallbackChecked =
    selected?.kind === "local"
      ? (selected.fallbackToServer ?? false)
      : selected?.kind === "node"
        ? (selected.fallbackToServer ?? false)
        : false;
  const fallbackHint =
    selected?.kind === "node" && selectedNode !== undefined
      ? `Use the server if ${selectedNode.name} is offline`
      : localNode !== undefined
        ? `Use the server if ${localNode.name} is offline`
        : "Use the server if this computer is offline";
  const cloudSummary = cloudPoolSummary(nodes, localNodeId);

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

      <div className="my-1 border-t border-border" />

      <button
        type="button"
        className={rowClass}
        onClick={() =>
          onPick({
            kind: "local",
            ...(localNodeId === null ? {} : { preferredNodeId: localNodeId }),
            fallbackToServer:
              localSelected && selected.kind === "local"
                ? (selected.fallbackToServer ?? false)
                : false,
          })
        }
      >
        <LaptopIcon aria-hidden className="text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium">
            {localNode !== undefined ? `Local (${localNode.name})` : "Local (this computer)"}
          </p>
          <p className="truncate text-meta text-muted-foreground">
            {localNode !== undefined
              ? `${nodeStatusLabel(localNode.status, localNode.capabilities?.draining)} · ${nodeResourcesLabel(localNode)}`
              : "Strictly on the computer in front of you"}
          </p>
        </div>
        {localSelected ? <CheckIcon aria-hidden className="text-foreground" /> : null}
      </button>

      <button
        type="button"
        className={rowClass}
        onClick={() =>
          onPick({
            kind: "cloud",
            ...(localNodeId === null ? {} : { excludeNodeId: localNodeId }),
          })
        }
      >
        <CloudIcon aria-hidden className="text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium">Mend cloud</p>
          <p className="truncate text-meta text-muted-foreground">{cloudSummary}</p>
        </div>
        {cloudSelected ? <CheckIcon aria-hidden className="text-foreground" /> : null}
      </button>

      {nodes.length > 0 ? (
        <>
          <div className="my-1 border-t border-border" />
          {nodes.map((node) => {
            const active =
              selected !== null && selected.kind === "node" && selected.nodeId === node.id;
            const resources = nodeResourcesLabel(node);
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
                      active && selected.kind === "node"
                        ? (selected.fallbackToServer ?? false)
                        : false,
                  })
                }
              >
                {node.scope === "organization" ? (
                  <UsersIcon aria-hidden className="text-muted-foreground" />
                ) : (
                  <LaptopIcon aria-hidden className="text-muted-foreground" />
                )}
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium">{node.name}</p>
                  <p className="truncate text-meta text-muted-foreground">
                    {nodeScopeLabel(node.scope)} ·{" "}
                    {nodeStatusLabel(node.status, node.capabilities?.draining)}
                    {resources !== "—" ? (
                      <> · {resources}</>
                    ) : (
                      <>
                        {" "}
                        · <span className="font-mono">{nodeRuntimesLabel(node)}</span>
                      </>
                    )}
                  </p>
                </div>
                {active ? <CheckIcon aria-hidden className="text-foreground" /> : null}
              </button>
            );
          })}
        </>
      ) : null}

      <div className="my-1 border-t border-border" />
      <button type="button" className={rowClass} onClick={() => onPick({ kind: "server" })}>
        <ServerIcon aria-hidden className="text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium">Mend server only</p>
          <p className="truncate text-meta text-muted-foreground">Skip paired machines</p>
        </div>
        {selected !== null && selected.kind === "server" ? (
          <CheckIcon aria-hidden className="text-foreground" />
        ) : null}
      </button>

      {selected !== null &&
      (selected.kind === "local" || (selected.kind === "node" && selectedNode !== undefined)) ? (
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
            <p className="text-meta text-muted-foreground">{fallbackHint}</p>
          </div>
          <Switch
            aria-label="Fall back to server if offline"
            checked={fallbackChecked}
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
