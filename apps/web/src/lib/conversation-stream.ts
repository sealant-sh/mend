import { ConversationEvent } from "@mend/api-contracts/conversation-events";
import { subscribeSse } from "@mend/api-contracts/sse";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

import { conversationPatcherOf } from "./conversation-live.ts";
import { liveUpdate } from "./telemetry.ts";
import { useTRPC, useTRPCClient } from "./trpc.ts";

/** A conversation stream silent past two of its 20-second keepalives is dead, and opened again. */
const STREAM_IDLE = "50 seconds";

export const conversationStreamUrl = (sessionId: string): string =>
  `/api/sessions/${encodeURIComponent(sessionId)}/stream`;

/**
 * Follows one session's conversation as it happens (`GET /api/sessions/:id/stream`) while its
 * agent runs: the words land in the held pages as they are said, and whole items as they are
 * stored, with no read. A turn or a request that moved reads on from the newest page's feed, and
 * so does a `resync` that says events were missed (`expired`, `lagged`), once; the one every
 * stream opens with (`subscribed`) reads nothing, since the pages beside it are current. The
 * workbench stream's `agent-conversation` pointers still read on beside it, so an item nothing
 * streams (a page, a proof, a server whose agent runs in another process) arrives as before.
 *
 * Only while `live`: a settled session has no feed, and an open stream holds the session's scope.
 */
export const useConversationStream = (sessionId: string, live: boolean): void => {
  const queryClient = useQueryClient();
  const trpc = useTRPC();
  const client = useTRPCClient();
  useEffect(() => {
    if (!live) return;
    const patcher = conversationPatcherOf(queryClient, trpc, client);
    const controller = new AbortController();
    subscribeSse({
      url: conversationStreamUrl(sessionId),
      schema: ConversationEvent,
      idleTimeout: STREAM_IDLE,
      signal: controller.signal,
      onMessage: (message) => liveUpdate(() => patcher.streamed(sessionId, message.data)),
    });
    return () => controller.abort();
  }, [sessionId, live, queryClient, trpc, client]);
};
