import type { EmbedGrant } from "@mend/api-contracts";
import { MendEvent } from "@mend/api-contracts/events";
import { SseRefusedError, subscribeSse } from "@mend/api-contracts/sse";
import { Button, buttonVariants } from "@mend/ui/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@mend/ui/components/ui/tabs";
import { cn } from "@mend/ui/lib/utils";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { TRPCClientError } from "@trpc/client";
import { ArrowUpRightIcon } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState, useSyncExternalStore } from "react";

import { ChangeBody } from "#/components/change/change-view";
import { useChangeFacts } from "#/components/workspace/view-facts";
import type { ViewPlace } from "#/components/workspace/views";
import {
  EMBED_EXPIRED_MESSAGE,
  EMBED_READY_MESSAGE,
  type EmbedMessage,
  EmbedContext,
  embedAuthorization,
  embedEnded,
  embedFetch,
  endEmbedGrant,
  holdEmbedGrant,
  subscribeEmbedEnd,
  takeEmbedLink,
} from "#/lib/embed-grant";
import { ancestorOrigin, type Opened, openEmbed } from "#/lib/embed-open";
import { sessionDetailQuery } from "#/lib/session-queries";
import { signedInOptions } from "#/lib/sign-in";
import { useTRPC } from "#/lib/trpc";

import { EmbedPreview } from "./embed-preview.tsx";

/**
 * A session's page inside another tool's frame (docs/adr/0031): the change and its review, and the
 * session's previews and Services, with Mend's own chrome left out. The link's secret was taken
 * from the address by the head script before anything else ran; this module takes it once, when
 * it loads, and trades it for the grant the page then holds in memory.
 */
const link = typeof window === "undefined" ? null : takeEmbedLink();

/** Tells the tool that frames the page: only that origin, never `*`, and only the type. */
const tellTool = (message: EmbedMessage, frameOrigin: string) => {
  if (window.parent !== window) window.parent.postMessage(message, frameOrigin);
};

/** Requests made with the grant, and never with a cookie; none once the view ended (ADR 0031). */
const grantFetch: typeof fetch = (input, init) => embedFetch(fetch)(input, init);

/** Opening spends the link: it runs once, and only a person's Try again runs it again. */
const openEmbedQuery = (embedId: string) =>
  queryOptions({
    queryKey: ["embed", "open", embedId],
    queryFn: async (): Promise<Opened> => {
      const result = await openEmbed({
        embedId,
        link,
        framed: window.parent !== window,
        ancestor: ancestorOrigin(window.location),
        fetch: grantFetch,
      });
      if (result.kind === "ready") holdEmbedGrant(result.grant.grant);
      return result;
    },
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchOnMount: false,
  });

const refusedByServer = (error: unknown): boolean =>
  error instanceof TRPCClientError && error.data?.code === "UNAUTHORIZED";

export function EmbedPage({ embedId }: { readonly embedId: string }) {
  const opened = useQuery(openEmbedQuery(embedId));
  // The end is terminal: once the view ended, the session's views unmount, so nothing they read
  // refetches on focus or reconnect, and the page never shows the session again.
  const ended = useSyncExternalStore(subscribeEmbedEnd, embedEnded, embedEnded);

  if (ended && opened.data?.kind === "ready") return <Ended grant={opened.data.grant} />;
  if (opened.isPending) return <Notice>Opening the session…</Notice>;
  if (opened.isError)
    return (
      <Notice
        action={
          <Button variant="outline" size="sm" onClick={() => void opened.refetch()}>
            Try again
          </Button>
        }
      >
        Mend couldn't be reached.
      </Notice>
    );
  switch (opened.data.kind) {
    case "not-framed":
      return (
        <Notice open="/">This view opens inside a tool, from a link the tool asks Mend for.</Notice>
      );
    case "unverified":
      return <Unverified />;
    case "no-link":
    case "refused":
      return <Refused frameOrigin={opened.data.frameOrigin} />;
    case "ready":
      return <EmbedSession grant={opened.data.grant} />;
  }
}

/**
 * No link, or one that will not open. When the row's tool is known (a reload of a frame whose
 * link was already traded), that tool hears the view ended, so it can ask Mend for a new link.
 */
function Refused({ frameOrigin }: { readonly frameOrigin: string | null }) {
  useEffect(() => {
    // A refusal is final: the document sends nothing more, as an ended view does.
    endEmbedGrant();
    if (frameOrigin !== null) tellTool(EMBED_EXPIRED_MESSAGE, frameOrigin);
  }, [frameOrigin]);
  return (
    <Notice open="/">
      This link was already used or has expired. Your tool can ask Mend for another.
    </Notice>
  );
}

/**
 * A link for a plain-http tool, in a browser that does not say which page holds the frame: the
 * link is not traded, the tool is told nothing (its page is the one not confirmed), and the
 * session opens in Mend instead.
 */
function Unverified() {
  useEffect(() => {
    endEmbedGrant();
  }, []);
  return (
    <Notice open="/">
      This browser does not say which page holds this view, so Mend can't show it here. Open it in
      Mend instead.
    </Notice>
  );
}

/** The view ended: the tool hears it once, and every grant-bound read was cancelled. */
function Ended({ grant }: { readonly grant: EmbedGrant }) {
  const queryClient = useQueryClient();
  useEffect(() => {
    void queryClient.cancelQueries();
    tellTool(EMBED_EXPIRED_MESSAGE, grant.frameOrigin);
  }, [queryClient, grant.frameOrigin]);
  return (
    <Notice open={`/sessions/${grant.sessionId}`}>
      This view ended. Your tool can open it again.
    </Notice>
  );
}

/** The page once the link was traded: the session, for as long as the grant stands. */
function EmbedSession({ grant }: { readonly grant: EmbedGrant }) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  // Who the page acts for, as the trade answered it: the views read it where the app reads the
  // signed-in account, and it is never asked for again with the grant. Setting it twice is the same.
  useState(() => {
    const signedIn = signedInOptions(trpc);
    queryClient.setQueryDefaults(signedIn.queryKey, {
      staleTime: Number.POSITIVE_INFINITY,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchOnMount: false,
    });
    queryClient.setQueryData(signedIn.queryKey, grant.viewer);
    return null;
  });
  const detail = useQuery(sessionDetailQuery(trpc, grant.sessionId));
  const streamEnded = useEmbedStream();
  // A refused read or a closed stream ends the view, for good (`Ended` then replaces this).
  const ended = streamEnded || (detail.isError && refusedByServer(detail.error));
  const appOrigin = window.location.origin;
  const embed = useMemo(
    () => ({ appOrigin, sessionId: grant.sessionId }),
    [appOrigin, grant.sessionId],
  );

  // The tool hears that the frame shows the session, once, and that its view ended, once.
  const shown = detail.isSuccess && !ended;
  useEffect(() => {
    if (shown) tellTool(EMBED_READY_MESSAGE, grant.frameOrigin);
  }, [shown, grant.frameOrigin]);
  useEffect(() => {
    if (ended) endEmbedGrant();
  }, [ended]);

  if (ended) return <Notice>This view ended. Your tool can open it again.</Notice>;
  if (detail.isPending) return <Notice>Opening the session…</Notice>;
  if (detail.isError)
    return (
      <Notice
        action={
          <Button variant="outline" size="sm" onClick={() => void detail.refetch()}>
            Try again
          </Button>
        }
      >
        Mend couldn't read this session.
      </Notice>
    );

  const session = detail.data.session;
  const place: ViewPlace = {
    sessionId: session.id,
    worktreeId: session.worktreeId,
    projectId: session.projectId,
  };
  return (
    <EmbedContext.Provider value={embed}>
      <div className="flex h-dvh flex-col bg-background text-foreground">
        <header className="flex h-header shrink-0 items-center gap-2 border-b px-3">
          <span className="min-w-0 shrink truncate text-row font-semibold">
            {grant.projectName}
          </span>
          <span aria-hidden className="text-faint">
            /
          </span>
          <span className="min-w-0 flex-1 truncate font-mono text-meta text-muted-foreground">
            {session.branch}
          </span>
          <a
            href={`${appOrigin}/sessions/${session.id}`}
            target="_blank"
            rel="noopener noreferrer"
            className={cn(buttonVariants({ variant: "ghost", size: "sm" }), "shrink-0")}
          >
            Open in Mend
            <ArrowUpRightIcon aria-hidden data-icon="inline-end" />
          </a>
        </header>
        <EmbedTabs place={place} />
      </div>
    </EmbedContext.Provider>
  );
}

/** Change and Preview, as the app's narrow strip draws them, the active one underlined. */
function EmbedTabs({ place }: { readonly place: ViewPlace }) {
  const [tab, setTab] = useState<"change" | "preview">("change");
  const facts = useChangeFacts(place);
  return (
    <Tabs
      value={tab}
      onValueChange={(value: string) => setTab(value === "preview" ? "preview" : "change")}
      className="flex min-h-0 flex-1 flex-col gap-0"
    >
      <TabsList
        variant="line"
        aria-label="Views"
        className="h-tab-strip w-full shrink-0 justify-start gap-1 overflow-x-auto border-b px-2"
      >
        <TabsTrigger value="change" className="flex-none px-2.5 after:bg-primary">
          Change
          {facts.added === undefined ? null : (
            <span className="font-mono text-2xs text-added">+{facts.added}</span>
          )}
          {facts.removed === undefined ? null : (
            <span className="font-mono text-2xs text-removed">−{facts.removed}</span>
          )}
        </TabsTrigger>
        <TabsTrigger value="preview" className="flex-none px-2.5 after:bg-primary">
          Preview
        </TabsTrigger>
      </TabsList>
      <TabsContent value="change" className="flex min-h-0 flex-1 flex-col">
        <ChangeBody place={place} />
      </TabsContent>
      <TabsContent value="preview" className="flex min-h-0 flex-1 flex-col">
        <EmbedPreview place={place} />
      </TabsContent>
    </Tabs>
  );
}

/**
 * The grant's event stream: only this session's pointers reach it, so each one reads the page's
 * views again. It ends when the grant does (its deadline, a sign-out, a revoked device or key,
 * the person losing sight of the project), and then the page says its view ended.
 */
const useEmbedStream = (): boolean => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [ended, setEnded] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    subscribeSse({
      url: "/api/events",
      schema: MendEvent,
      headers: embedAuthorization(),
      fetch: grantFetch,
      signal: controller.signal,
      onMessage: () => {
        for (const filter of [
          trpc.sessions.pathFilter(),
          trpc.changes.pathFilter(),
          trpc.services.pathFilter(),
          trpc.worktrees.pathFilter(),
          trpc.landings.pathFilter(),
        ])
          void queryClient.invalidateQueries(filter, { cancelRefetch: false });
      },
      onError: (error) => {
        if (error instanceof SseRefusedError) setEnded(true);
      },
    });
    return () => controller.abort();
  }, [queryClient, trpc]);
  return ended;
};

/** One sentence in Mend's words, and what to do next. */
function Notice({
  children,
  open,
  action,
}: {
  readonly children: ReactNode;
  /** A path on Mend's own origin to open in the browser, when that is the way on. */
  readonly open?: string;
  readonly action?: ReactNode;
}) {
  return (
    <div className="flex min-h-dvh items-center justify-center bg-background p-4 text-foreground">
      <div role="status" className="grid max-w-sm gap-3 text-row">
        <p>{children}</p>
        {action}
        {open === undefined ? null : (
          <a
            href={`${window.location.origin}${open}`}
            target="_blank"
            rel="noopener noreferrer"
            className="text-info hover:underline"
          >
            Open Mend
          </a>
        )}
      </div>
    </div>
  );
}
