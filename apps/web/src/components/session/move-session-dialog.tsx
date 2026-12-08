import type {
  ComputeNode,
  ComputeNodeRuntime,
  ComputePlacementTarget,
} from "@mend/domain/workbench";
import { InlineAlert } from "@mend/ui/components/banner";
import { Button } from "@mend/ui/components/ui/button";
import { toast } from "@mend/ui/components/ui/toast";
import { cn } from "@mend/ui/lib/utils";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LaptopIcon, ServerIcon } from "lucide-react";
import { useState } from "react";

import { activeComputeNodes, nodeRuntimesLabel, nodeStatusLabel } from "#/lib/compute-placement";
import { usePhone } from "#/lib/phone";
import { failureWords } from "#/lib/refusal";
import { useTRPC, useTRPCClient } from "#/lib/trpc";

import { Overlay } from "../projects/overlay.tsx";

export interface MoveTarget {
  readonly sessionId: string;
  readonly title: string;
  readonly currentNodeId: string | null;
  readonly currentNodeName: string | null;
  readonly currentRuntime: ComputeNodeRuntime | null;
  readonly preferredKind?: "server" | "node";
}

export interface MoveDialogState {
  readonly open: boolean;
  readonly target: MoveTarget | null;
}

type SelectedDestination =
  | { readonly kind: "server" }
  | { readonly kind: "node"; readonly nodeId: string; readonly runtime: ComputeNodeRuntime };

const defaultDestinationFor = (
  target: MoveTarget,
  nodes: ReadonlyArray<ComputeNode>,
): SelectedDestination | null => {
  if (target.preferredKind === "server" && target.currentNodeId !== null) {
    return { kind: "server" };
  }
  if (target.currentNodeId !== null) {
    return { kind: "server" };
  }
  const firstOnline = nodes.find((node) => node.status === "online" && node.connected);
  if (firstOnline === undefined) return null;
  const runtimes = firstOnline.capabilities?.runtimes ?? [];
  const runtime: ComputeNodeRuntime = runtimes.includes("host-vm") ? "host-vm" : "docker";
  return { kind: "node", nodeId: firstOnline.id, runtime };
};

const isTurnInProgressError = (cause: unknown): boolean => {
  const words = failureWords(cause, "").toLowerCase();
  return words.includes("turn is still running") || words.includes("turn-in-progress");
};

function MoveSessionDialogBody({
  open,
  target,
  onOpenChange,
}: {
  readonly open: boolean;
  readonly target: MoveTarget;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const queryClient = useQueryClient();
  const phone = usePhone();

  const nodesQuery = useQuery({
    ...trpc.nodes.list.queryOptions(),
    staleTime: 0,
    enabled: open,
  });

  const activeNodes =
    nodesQuery.isPending || nodesQuery.isError ? [] : activeComputeNodes(nodesQuery.data);

  const [explicitSelection, setExplicitSelection] = useState<SelectedDestination | null>(null);
  const [stoppedSavedNotice, setStoppedSavedNotice] = useState<string | null>(null);
  const [turnRunningError, setTurnRunningError] = useState<string | null>(null);

  const selected = explicitSelection ?? defaultDestinationFor(target, activeNodes);

  const currentLabel =
    target.currentNodeId === null ? "the server" : (target.currentNodeName ?? target.currentNodeId);

  const moveMutation = useMutation({
    mutationFn: async (input: {
      readonly targetPlacement: ComputePlacementTarget;
      readonly force?: boolean;
    }) =>
      client.sessions.move.mutate({
        id: target.sessionId,
        targetPlacement: input.targetPlacement,
        ...(input.force === undefined ? {} : { force: input.force }),
      }),
    onMutate: () => {
      setStoppedSavedNotice(null);
      setTurnRunningError(null);
    },
    onSuccess: (response) => {
      void queryClient.invalidateQueries(trpc.sessions.pathFilter());
      if (response.outcome === "stopped-saved") {
        setStoppedSavedNotice(response.message);
        return;
      }
      onOpenChange(false);
      toast.add({
        description: response.message,
        priority: "low",
      });
    },
    onError: (cause: unknown) => {
      if (isTurnInProgressError(cause)) {
        setTurnRunningError(failureWords(cause, "An agent turn is still running."));
      }
    },
  });

  const submitMove = (force = false) => {
    if (selected === null) return;
    const targetPlacement: ComputePlacementTarget =
      selected.kind === "server"
        ? { kind: "server" }
        : {
            kind: "node",
            nodeId: selected.nodeId,
            runtime: selected.runtime,
            fallbackToServer: false,
          };
    moveMutation.mutate({
      targetPlacement,
      ...(force ? { force: true } : {}),
    });
  };

  const canMoveToServer = target.currentNodeId !== null;
  const moveDisabled = selected === null || moveMutation.isPending;

  return (
    <Overlay
      open={open}
      onOpenChange={(next) => {
        if (!moveMutation.isPending) onOpenChange(next);
      }}
      title="Move session?"
      size="md"
      description={
        phone
          ? target.title
          : `Mend saves a final capture, stops the workspace on ${currentLabel}, and resumes the same conversation on the destination you choose.`
      }
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            size={phone ? "touch" : "default"}
            disabled={moveMutation.isPending}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="default"
            size={phone ? "touch" : "default"}
            disabled={moveDisabled}
            onClick={() => submitMove(false)}
          >
            {moveMutation.isPending
              ? "Moving session…"
              : selected?.kind === "server"
                ? "Move to server"
                : "Move session"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        {phone ? (
          <p className="text-sm text-muted-foreground">
            Mend saves a final capture, stops the workspace on {currentLabel}, and resumes the same
            conversation on the destination you choose.
          </p>
        ) : null}

        {nodesQuery.isPending ? (
          <p role="status" className="text-sm text-muted-foreground">
            Loading paired computers…
          </p>
        ) : nodesQuery.isError ? (
          <InlineAlert
            tone="warning"
            size={phone ? "touch" : "default"}
            actions={
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void nodesQuery.refetch()}
              >
                Try again
              </Button>
            }
          >
            Could not load paired computers. You can still move this session to the server.
          </InlineAlert>
        ) : null}

        <div
          role="radiogroup"
          aria-label="Move destination"
          className="divide-y divide-border border-y border-border"
        >
          <button
            type="button"
            role="radio"
            aria-checked={selected?.kind === "server"}
            disabled={!canMoveToServer || moveMutation.isPending}
            onClick={() => setExplicitSelection({ kind: "server" })}
            className={cn(
              "flex w-full items-center justify-between gap-3 py-3 text-left transition-colors",
              phone ? "min-h-11" : "",
              !canMoveToServer
                ? "cursor-default opacity-60"
                : "cursor-pointer hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              selected?.kind === "server" ? "bg-muted/50" : "",
            )}
          >
            <span className="flex min-w-0 items-center gap-2.5">
              <ServerIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="flex min-w-0 flex-col">
                <span className="truncate text-sm font-medium text-foreground">Mend server</span>
                <span className="text-xs text-muted-foreground">
                  Always available for remote steering and shared control
                </span>
              </span>
            </span>
            <span className="shrink-0 text-xs text-muted-foreground">
              {canMoveToServer
                ? selected?.kind === "server"
                  ? "Selected"
                  : "Available"
                : "Current"}
            </span>
          </button>

          {activeNodes.map((node) => {
            const online = node.status === "online" && node.connected;
            const runtimes = node.capabilities?.runtimes ?? [];
            const availableRuntimes: ReadonlyArray<ComputeNodeRuntime> =
              runtimes.length > 0 ? runtimes : ["docker"];
            const isCurrentNode = target.currentNodeId === node.id;
            const isSelected = selected?.kind === "node" && selected.nodeId === node.id;
            const chosenRuntime: ComputeNodeRuntime = isSelected
              ? selected.runtime
              : availableRuntimes.includes("host-vm")
                ? "host-vm"
                : (availableRuntimes[0] ?? "docker");
            const sameNodeAndRuntime =
              isCurrentNode &&
              (target.currentRuntime === null || target.currentRuntime === chosenRuntime);
            const disabled =
              !online || (isCurrentNode && availableRuntimes.length <= 1) || moveMutation.isPending;

            return (
              <div key={node.id} className={cn("flex flex-col", isSelected ? "bg-muted/50" : "")}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  disabled={disabled}
                  onClick={() =>
                    setExplicitSelection({
                      kind: "node",
                      nodeId: node.id,
                      runtime:
                        isCurrentNode &&
                        target.currentRuntime === "docker" &&
                        availableRuntimes.includes("host-vm")
                          ? "host-vm"
                          : isCurrentNode &&
                              target.currentRuntime === "host-vm" &&
                              availableRuntimes.includes("docker")
                            ? "docker"
                            : chosenRuntime,
                    })
                  }
                  className={cn(
                    "flex w-full items-center justify-between gap-3 py-3 text-left transition-colors",
                    phone ? "min-h-11" : "",
                    disabled
                      ? "cursor-default opacity-60"
                      : "cursor-pointer hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <LaptopIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                    <span className="flex min-w-0 flex-col">
                      <span className="truncate text-sm font-medium text-foreground">
                        {node.name}
                      </span>
                      <span className="font-mono text-xs text-muted-foreground">
                        {nodeRuntimesLabel(node)}
                      </span>
                    </span>
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {sameNodeAndRuntime
                      ? "Current"
                      : isSelected
                        ? "Selected"
                        : nodeStatusLabel(node.status)}
                  </span>
                </button>
                {isSelected && availableRuntimes.length > 1 ? (
                  <div className="flex items-center gap-2 pb-3 pl-7">
                    <span className="text-xs text-muted-foreground">Runtime</span>
                    {availableRuntimes.map((rt) => {
                      const rtDisabled = isCurrentNode && target.currentRuntime === rt;
                      return (
                        <Button
                          key={rt}
                          type="button"
                          size="sm"
                          variant={chosenRuntime === rt ? "default" : "outline"}
                          disabled={rtDisabled || moveMutation.isPending}
                          className="font-mono text-xs"
                          onClick={() =>
                            setExplicitSelection({ kind: "node", nodeId: node.id, runtime: rt })
                          }
                        >
                          {rt}
                        </Button>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>

        {!nodesQuery.isPending &&
        !nodesQuery.isError &&
        activeNodes.length === 0 &&
        !canMoveToServer ? (
          <p className="text-sm text-muted-foreground">
            No paired computers are available. Pair a computer under Settings to move sessions off
            the server.
          </p>
        ) : null}

        {turnRunningError !== null ? (
          <InlineAlert
            tone="warning"
            size={phone ? "touch" : "default"}
            actions={
              <Button
                type="button"
                size={phone ? "touch" : "sm"}
                variant="outline"
                disabled={moveMutation.isPending}
                onClick={() => submitMove(true)}
              >
                Interrupt turn and move
              </Button>
            }
          >
            {turnRunningError}
          </InlineAlert>
        ) : moveMutation.isError ? (
          <InlineAlert tone="error" size={phone ? "touch" : "default"}>
            {failureWords(moveMutation.error, "Could not move this session. Nothing was lost.")}
          </InlineAlert>
        ) : null}

        {stoppedSavedNotice !== null ? (
          <InlineAlert tone="warning" size={phone ? "touch" : "default"}>
            {stoppedSavedNotice}
          </InlineAlert>
        ) : null}
      </div>
    </Overlay>
  );
}

/** Confirmation and destination picker for moving a live session between a paired computer and the server. */
export function MoveSessionDialog({
  state,
  onOpenChange,
}: {
  readonly state: MoveDialogState;
  readonly onOpenChange: (open: boolean) => void;
}) {
  if (state.target === null) return null;
  return (
    <MoveSessionDialogBody
      key={`${state.target.sessionId}:${state.target.currentNodeId ?? "server"}:${state.target.preferredKind ?? "any"}:${state.open ? "open" : "closed"}`}
      open={state.open}
      target={state.target}
      onOpenChange={onOpenChange}
    />
  );
}
