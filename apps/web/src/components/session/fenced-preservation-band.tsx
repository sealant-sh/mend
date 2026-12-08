import type { FencedPreservationView } from "@mend/api-contracts";
import { Banner } from "@mend/ui/components/banner";
import { Button } from "@mend/ui/components/ui/button";
import { toast } from "@mend/ui/components/ui/toast";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { usePhone } from "#/lib/phone";
import { failureWords } from "#/lib/refusal";
import { useTRPC, useTRPCClient } from "#/lib/trpc";

import { Overlay } from "../projects/overlay.tsx";
import type { SessionFacts } from "./session-facts.ts";

/**
 * Non-destructive recovery notice for unsaved paired-computer edits preserved when a fenced PC
 * woke up after an offline server takeover (ADR 0030 §5.D, SLNT-1589).
 */
export function FencedPreservationBand({ facts }: { readonly facts: SessionFacts }) {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const queryClient = useQueryClient();
  const phone = usePhone();
  const { session, viewerId } = facts;

  const isOwner = session.ownerUserId !== null && session.ownerUserId === viewerId;

  const [discardTarget, setDiscardTarget] = useState<FencedPreservationView | null>(null);
  const [exportingId, setExportingId] = useState<string | null>(null);
  const [failureById, setFailureById] = useState<Record<string, string | null>>({});

  const preservationsQuery = useQuery({
    ...trpc.sessions.preservations.queryOptions({ id: session.id }),
    enabled: isOwner,
    retry: false,
  });

  const preservationsList =
    preservationsQuery.isPending || preservationsQuery.isError
      ? []
      : preservationsQuery.data.preservations;

  const nodesQuery = useQuery({
    ...trpc.nodes.list.queryOptions(),
    enabled: isOwner && preservationsList.length > 0,
    retry: false,
  });
  const nodes = nodesQuery.isPending || nodesQuery.isError ? [] : nodesQuery.data;

  const exportMutation = useMutation({
    mutationFn: (recordId: string) =>
      client.sessions.exportPreservation.mutate({
        id: session.id,
        preservationRecordId: recordId,
      }),
    onMutate: (recordId) => {
      setExportingId(recordId);
      setFailureById((prev) => ({ ...prev, [recordId]: null }));
    },
    onSuccess: (result) => {
      toast.add({
        description: result.message,
        priority: "low",
      });
      void queryClient.invalidateQueries(
        trpc.sessions.preservations.queryFilter({ id: session.id }),
      );
    },
    onError: (cause, recordId) => {
      setFailureById((prev) => ({
        ...prev,
        [recordId]: failureWords(cause, "Could not export those edits as a branch. Try again."),
      }));
    },
    onSettled: () => setExportingId(null),
  });

  const discardMutation = useMutation({
    mutationFn: (recordId: string) =>
      client.sessions.discardPreservation.mutate({
        id: session.id,
        preservationRecordId: recordId,
      }),
    onSuccess: (result) => {
      setDiscardTarget(null);
      toast.add({
        description: result.message,
        priority: "low",
      });
      void queryClient.invalidateQueries(
        trpc.sessions.preservations.queryFilter({ id: session.id }),
      );
    },
    onError: (cause, recordId) => {
      setFailureById((prev) => ({
        ...prev,
        [recordId]: failureWords(cause, "Could not discard the preserved edits. Try again."),
      }));
    },
  });

  if (!isOwner) return null;

  const activePreservations = preservationsList.filter((item) => item.status === "preserved");
  if (activePreservations.length === 0) return null;

  return (
    <>
      <div data-slot="fenced-preservation-band" className="flex flex-col gap-2">
        {activePreservations.map((item) => {
          const node = nodes.find((n) => n.id === item.nodeId);
          const nodeLabel = item.nodeName ?? node?.name ?? item.nodeId;
          const nodeOnline = node === undefined ? true : node.status === "online" && node.connected;
          const busy = exportingId === item.id || discardMutation.isPending;
          const errorWords = failureById[item.id] ?? null;

          const title = `${nodeLabel} had unsaved edits from before takeover`;
          const detailLine =
            item.summary !== null && item.summary.length > 0
              ? `${item.summary}. Export them to a new branch or discard the snapshot.`
              : "Export them to a new branch or discard the snapshot.";

          const actions = (size: "sm" | "touch", stacked: boolean) => (
            <div className={stacked ? "flex flex-col gap-2 w-full" : "flex items-center gap-2"}>
              <Button
                type="button"
                variant="outline"
                size={size}
                className={stacked ? "w-full" : undefined}
                disabled={busy || !nodeOnline}
                onClick={() => exportMutation.mutate(item.id)}
              >
                {exportingId === item.id ? "Exporting branch…" : "Export as branch"}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size={size}
                className={stacked ? "w-full" : undefined}
                disabled={busy}
                onClick={() => setDiscardTarget(item)}
              >
                Discard…
              </Button>
            </div>
          );

          return (
            <div key={item.id}>
              <Banner
                tone="info"
                title={title}
                className="max-lg:hidden"
                actions={actions("sm", false)}
              >
                <span>{detailLine}</span>
                {nodeOnline ? null : (
                  <span className="mt-1 block text-muted-foreground">
                    Bring {nodeLabel} online to export these edits as a branch.
                  </span>
                )}
                {errorWords === null ? null : (
                  <span role="alert" className="mt-1 block text-destructive">
                    {errorWords}
                  </span>
                )}
              </Banner>
              <Banner
                tone="info"
                title={title}
                layout="stacked"
                className="lg:hidden"
                actions={actions("touch", true)}
              >
                <span>{detailLine}</span>
                {nodeOnline ? null : (
                  <span className="mt-1 block text-muted-foreground">
                    Bring {nodeLabel} online to export these edits as a branch.
                  </span>
                )}
                {errorWords === null ? null : (
                  <span role="alert" className="mt-1 block text-destructive">
                    {errorWords}
                  </span>
                )}
              </Banner>
            </div>
          );
        })}
      </div>

      <Overlay
        open={discardTarget !== null}
        onOpenChange={(open) => {
          if (!open && !discardMutation.isPending) setDiscardTarget(null);
        }}
        title="Discard unsaved edits?"
        size="sm"
        footer={
          discardTarget === null ? undefined : (
            <>
              <Button
                type="button"
                variant="outline"
                size={phone ? "touch" : "default"}
                disabled={discardMutation.isPending}
                onClick={() => setDiscardTarget(null)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant="destructive"
                size={phone ? "touch" : "default"}
                disabled={discardMutation.isPending}
                onClick={() => discardMutation.mutate(discardTarget.id)}
              >
                {discardMutation.isPending ? "Discarding…" : "Discard"}
              </Button>
            </>
          )
        }
      >
        {discardTarget === null ? null : (
          <div className="flex flex-col gap-3">
            <p className="text-sm text-foreground">
              This deletes the unsaved snapshot from{" "}
              {discardTarget.nodeName ?? discardTarget.nodeId} permanently.
            </p>
            {discardTarget.changedFiles !== null && discardTarget.changedFiles.length > 0 ? (
              <ul className="max-h-40 overflow-y-auto rounded-md border border-border bg-muted/40 px-3 py-2 font-mono text-xs text-muted-foreground">
                {discardTarget.changedFiles.slice(0, 12).map((file) => (
                  <li key={file} className="truncate">
                    {file}
                  </li>
                ))}
                {discardTarget.changedFiles.length > 12 ? (
                  <li>and {discardTarget.changedFiles.length - 12} more</li>
                ) : null}
              </ul>
            ) : null}
          </div>
        )}
      </Overlay>
    </>
  );
}
