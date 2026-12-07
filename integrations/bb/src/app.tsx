/**
 * The Mend tab: on a thread whose agent is Mend, the session's page in Mend (the change with its
 * review, previews and services), framed with a one-use link the `mend` CLI asks for.
 *
 * The link opens the person's session, so it lives only in this component's state: never logged,
 * stored, put in a tab's params or shown.
 */
import {
  definePluginApp,
  experimental_useTabVisible,
  experimental_useThread,
  type ExperimentalThreadTabProps,
  useBbNavigate,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { mendRpcContract } from "./contract.ts";
import { INSTALL_URL, MEND_PROVIDER_ID } from "./declaration.ts";
import { frameSignalOf, inBbPhoneApp, type OutsideReason } from "./frame.ts";
import { type Trouble, type View, viewOfLink, viewOfSession } from "./views.ts";

/** How long a new frame has to say it is showing before the tab offers to open it outside. */
const READY_TIMEOUT_MS = 20_000;
/** How often the tab looks again while the thread has no session yet. */
const NO_SESSION_POLL_MS = 5_000;
/** A view that ends again this soon after opening is not opened again by itself. */
const QUICK_END_MS = 60_000;

const failedOf = (error: unknown): View => ({
  _tag: "Trouble",
  trouble: {
    _tag: "Failed",
    message: error instanceof Error ? error.message : "The plugin could not reach bb's server",
  },
});

const pageOf = () => ({ pageProtocol: window.location.protocol, phoneApp: inBbPhoneApp() });

function MendTab({ threadId }: ExperimentalThreadTabProps): ReactNode {
  const rpc = useRpc<typeof mendRpcContract>();
  const navigate = useBbNavigate();
  const visible = experimental_useTabVisible();
  const [view, setView] = useState<View>({ _tag: "Looking" });
  const frame = useRef<HTMLIFrameElement | null>(null);

  // Which session the thread has, once the tab is on screen, and again while it has none yet.
  const looking = view._tag === "Looking" || view._tag === "NoSession";
  useEffect(() => {
    if (!visible || !looking) return;
    let current = true;
    const look = () => {
      rpc
        .call("sessionPage", { threadId })
        .then(
          (answer) => (current ? setView(viewOfSession(answer, pageOf())) : undefined),
          (error: unknown) => (current ? setView(failedOf(error)) : undefined),
        )
        .catch(() => undefined);
    };
    if (view._tag === "Looking") look();
    const timer = setInterval(look, NO_SESSION_POLL_MS);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [visible, looking, view._tag, rpc, threadId]);

  // A link, asked for only once the tab is on screen and the page can be framed here.
  const opening = view._tag === "Opening" ? view.target : null;
  useEffect(() => {
    if (!visible || opening === null) return;
    let current = true;
    rpc
      .call("embedLink", { threadId, frameOrigin: window.location.origin })
      .then(
        (answer) =>
          current
            ? setView(viewOfLink(answer, opening, { ...pageOf(), now: Date.now() }))
            : undefined,
        (error: unknown) => (current ? setView(failedOf(error)) : undefined),
      )
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [visible, opening, rpc, threadId]);

  // The page says when it shows and when its view ends; a frame that never says so opens outside.
  const shown = view._tag === "Shown" ? view : null;
  useEffect(() => {
    if (shown === null) return;
    const onMessage = (event: MessageEvent) => {
      const signal = frameSignalOf(event, {
        window: frame.current?.contentWindow ?? null,
        origin: shown.target.mendOrigin,
      });
      if (signal === "ready") setView({ ...shown, ready: true });
      if (signal === "expired")
        setView(
          Date.now() - shown.shownAt < QUICK_END_MS
            ? { _tag: "Ended", target: shown.target }
            : { _tag: "Opening", target: shown.target, again: true },
        );
    };
    window.addEventListener("message", onMessage);
    const timer = shown.ready
      ? undefined
      : setTimeout(
          () => setView({ _tag: "Outside", target: shown.target, reason: "silent" }),
          READY_TIMEOUT_MS,
        );
    return () => {
      window.removeEventListener("message", onMessage);
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [shown]);

  const openOutside = (url: string) => () => {
    navigate.openUrl(url);
  };

  switch (view._tag) {
    case "Looking":
      return <Note>Looking for this thread's Mend session…</Note>;
    case "NoSession":
      return (
        <Note>
          <p>
            Your first prompt starts a session in Mend. Its change, previews and services show here.
          </p>
          <p className="text-muted-foreground">
            bb's permission mode is Mend's Ask before acting: under Accept Edits the agent asks
            before it runs a command (bb accepts edits inside this folder itself); under Full Access
            nothing asks.
          </p>
        </Note>
      );
    case "Trouble":
      return (
        <TroubleNote
          trouble={view.trouble}
          onRetry={() => setView({ _tag: "Looking" })}
          onInstall={openOutside(INSTALL_URL)}
        />
      );
    case "Outside":
      return (
        <Note>
          <p>{OUTSIDE_WORDS[view.reason]}</p>
          {view.reason === "other-server" ? (
            <p className="text-muted-foreground">
              Open in Mend opens it at {view.target.mendOrigin}, the address this machine's mend CLI
              is signed in to.
            </p>
          ) : null}
          <Actions>
            <Button onClick={openOutside(view.target.sessionUrl)}>Open in Mend</Button>
            {view.reason === "silent" ? (
              <Button
                onClick={() => setView({ _tag: "Opening", target: view.target, again: true })}
              >
                Try again here
              </Button>
            ) : null}
          </Actions>
        </Note>
      );
    case "Opening":
      return (
        <Note>{view.again ? "The view ended. Opening it again…" : "Opening the session…"}</Note>
      );
    case "Ended":
      return (
        <Note>
          <p>The session's view ended.</p>
          <Actions>
            <Button onClick={() => setView({ _tag: "Opening", target: view.target, again: true })}>
              Open it again
            </Button>
            <Button onClick={openOutside(view.target.sessionUrl)}>Open in Mend</Button>
          </Actions>
        </Note>
      );
    case "Shown":
      return (
        <div className="flex h-full min-h-0 flex-col">
          <div className="flex items-center justify-end gap-2 border-b border-border px-3 py-1.5">
            <Button onClick={openOutside(view.target.sessionUrl)}>Open in Mend</Button>
          </div>
          <iframe
            ref={frame}
            src={view.url}
            title="Mend session"
            className="min-h-0 w-full flex-1 border-0"
            referrerPolicy="no-referrer"
            // Scripts and its own storage for the page; links may open the browser. It may never
            // navigate bb's page.
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads"
          />
        </div>
      );
  }
}

const OUTSIDE_WORDS: Readonly<Record<OutsideReason, string>> = {
  mobile: "bb's phone app can't show Mend's page inside a tab.",
  "mixed-content":
    "bb is served over https and this Mend server over http, so the browser won't show Mend's page here.",
  silent: "Mend's page did not open here.",
  "other-server":
    "Mend's web app answered from another address than the one this machine's mend CLI is signed in to, so its page is not shown here.",
};

function TroubleNote({
  trouble,
  onRetry,
  onInstall,
}: {
  readonly trouble: Trouble;
  readonly onRetry: () => void;
  readonly onInstall: () => void;
}): ReactNode {
  switch (trouble._tag) {
    case "MendMissing":
      return (
        <Note>
          <p>The machine this thread runs on has no `mend` CLI on its PATH.</p>
          <Actions>
            <Button onClick={onInstall}>How to install it</Button>
            <Button onClick={onRetry}>Check again</Button>
          </Actions>
        </Note>
      );
    case "SignedOut":
      return (
        <Note>
          <p>
            The `mend` CLI on this thread's machine is not signed in. Run `mend login` there, then
            check again.
          </p>
          <Actions>
            <Button onClick={onRetry}>Check again</Button>
          </Actions>
        </Note>
      );
    case "Failed":
      return (
        <Note>
          <p>Mend did not answer: {trouble.message}</p>
          <Actions>
            <Button onClick={onRetry}>Try again</Button>
          </Actions>
        </Note>
      );
  }
}

function Note({ children }: { readonly children: ReactNode }): ReactNode {
  return <div className="flex flex-col gap-3 p-4 text-sm">{children}</div>;
}

function Actions({ children }: { readonly children: ReactNode }): ReactNode {
  return <div className="flex flex-wrap gap-2">{children}</div>;
}

function Button({
  children,
  onClick,
}: {
  readonly children: ReactNode;
  readonly onClick: () => void;
}): ReactNode {
  return (
    <button
      type="button"
      onClick={onClick}
      className="rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium hover:bg-muted"
    >
      {children}
    </button>
  );
}

/** The tab shows on Mend's threads only: bb tells a tab nothing about the thread's agent. */
const useMendThread = ({ threadId }: ExperimentalThreadTabProps): boolean => {
  const state = experimental_useThread(threadId);
  return state.status === "ready" && state.thread.providerId === MEND_PROVIDER_ID;
};

export default definePluginApp((app) => {
  // The tab rests on bb's experimental tab API. If a bb release drops it, Mend stays an agent
  // (that is the server's registration) and only the tab goes.
  try {
    app.slots.experimental_tab({
      context: { kind: "thread" },
      availability: "fixed",
      id: "mend",
      title: "Mend",
      icon: "mend/mend",
      tooltip: "This thread's Mend session: the change, review, previews and services",
      layout: "flush",
      component: MendTab,
      useVisible: useMendThread,
    });
  } catch {
    // Nothing to show: bb has no tab slot of this shape.
  }
});
