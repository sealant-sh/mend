import { offlineNodeStatusLine, takeoverConfirmationWords } from "@mend/domain/workbench";
import { Banner } from "@mend/ui/components/banner";
import { Button } from "@mend/ui/components/ui/button";
import { toast } from "@mend/ui/components/ui/toast";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { usePhone } from "#/lib/phone";
import { failureWords } from "#/lib/refusal";
import { useTRPC, useTRPCClient } from "#/lib/trpc";

import { Overlay } from "../projects/overlay.tsx";
import type { SessionFacts } from "./session-facts.ts";

const isActiveSessionStatus = (status: string): boolean =>
  status === "running" ||
  status === "starting" ||
  status === "waiting" ||
  status === "idle" ||
  status === "stopping";

/**
 * Offline paired-computer notice over the session conversation (ADR 0030 §5.C, SLNT-1589):
 * displays `<computer> offline · last saved capture N · <age>` and offers explicit owner-confirmed
 * **Continue on server…** without waiting out the 10-minute planned drain timeout.
 */
export function OfflineTakeoverBand({ facts }: { readonly facts: SessionFacts }) {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const queryClient = useQueryClient();
  const phone = usePhone();
  const { session, viewerId } = facts;

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const activeOnNode = session.executorNodeId !== null && isActiveSessionStatus(session.status);

  const nodesQuery = useQuery({
    ...trpc.nodes.list.queryOptions(),
    enabled: activeOnNode,
    refetchInterval: activeOnNode ? 10_000 : false,
    retry: false,
  });

  const nodes = nodesQuery.isPending || nodesQuery.isError ? [] : nodesQuery.data;
  const matchingNode =
    session.executorNodeId === null
      ? undefined
      : nodes.find((node) => node.id === session.executorNodeId);

  const isOffline =
    activeOnNode &&
    matchingNode !== undefined &&
    (matchingNode.status !== "online" || !matchingNode.connected);

  const captureHeadQuery = useQuery({
    ...trpc.sessions.preservations.queryOptions({ id: session.id }),
    enabled: isOffline,
    refetchInterval: isOffline ? 10_000 : false,
    retry: false,
  });

  useEffect(() => {
    if (!isOffline) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 5_000);
    return () => window.clearInterval(timer);
  }, [isOffline]);

  const takeover = useMutation({
    mutationFn: () =>
      client.sessions.takeover.mutate({
        id: session.id,
        confirmUnsavedLoss: true,
      }),
    onMutate: () => setFailure(null),
    onSuccess: (result) => {
      setConfirmOpen(false);
      toast.add({
        description: result.message,
        priority: "low",
      });
      void queryClient.invalidateQueries(trpc.sessions.pathFilter());
    },
    onError: (cause) => {
      setFailure(failureWords(cause, "Could not continue this session on the server. Try again."));
    },
  });

  if (!isOffline || session.executorNodeId === null) return null;

  const nodeLabel = session.executorNodeName ?? matchingNode?.name ?? session.executorNodeId;
  const isOwner = session.ownerUserId !== null && session.ownerUserId === viewerId;
  const captureHead =
    captureHeadQuery.isPending || captureHeadQuery.isError ? null : captureHeadQuery.data;
  const lastCaptureN = captureHead?.lastSavedCaptureN ?? null;
  const lastCaptureAt = captureHead?.lastSavedAt ?? session.captureRegisteredAt;

  const title = offlineNodeStatusLine(nodeLabel, lastCaptureN, lastCaptureAt, nowMs);
  const unsavedWindowSentence = takeoverConfirmationWords(
    nodeLabel,
    lastCaptureN,
    lastCaptureAt,
    nowMs,
  );

  const actionButton = (size: "sm" | "touch", className?: string) =>
    isOwner ? (
      <Button
        type="button"
        variant="outline"
        size={size}
        className={className}
        disabled={takeover.isPending}
        onClick={() => {
          setFailure(null);
          setConfirmOpen(true);
        }}
      >
        Continue on server…
      </Button>
    ) : undefined;

  return (
    <>
      <div data-slot="offline-takeover-band">
        <Banner tone="warning" title={title} className="max-lg:hidden" actions={actionButton("sm")}>
          {isOwner
            ? "Your computer is offline. Continue on the server to pick up from the last saved capture."
            : `Only the owner can continue this session while ${nodeLabel} is offline.`}
        </Banner>
        <Banner
          tone="warning"
          title={title}
          layout="stacked"
          className="lg:hidden"
          actions={actionButton("touch", "w-full")}
        >
          {isOwner
            ? "Your computer is offline. Continue on the server to pick up from the last saved capture."
            : `Only the owner can continue this session while ${nodeLabel} is offline.`}
        </Banner>
      </div>

      <Overlay
        open={confirmOpen}
        onOpenChange={(open) => {
          if (!takeover.isPending) setConfirmOpen(open);
        }}
        title="Continue on server?"
        size="sm"
        footer={
          <>
            <Button
              type="button"
              variant="outline"
              size={phone ? "touch" : "default"}
              disabled={takeover.isPending}
              onClick={() => setConfirmOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="default"
              size={phone ? "touch" : "default"}
              disabled={takeover.isPending}
              onClick={() => takeover.mutate()}
            >
              {takeover.isPending ? "Continuing on server…" : "Continue on server"}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <p className="text-sm text-foreground">{unsavedWindowSentence}</p>
          <p className="text-sm text-muted-foreground">
            When {nodeLabel} reconnects, Mend freezes its copy and keeps any unsaved edits separate
            so nothing is overwritten.
          </p>
          {failure === null ? null : (
            <p role="alert" className="text-sm text-destructive">
              {failure}
            </p>
          )}
        </div>
      </Overlay>
    </>
  );
}
