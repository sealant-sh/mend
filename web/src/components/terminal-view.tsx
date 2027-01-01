import { InlineAlert } from "@mend/ui/components/banner";
import { Button } from "@mend/ui/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@mend/ui/components/ui/dialog";
import { cn } from "@mend/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { PlusIcon, SquareSlashIcon, SquareTerminalIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { closeTerminal, listTerminals } from "#/api/routes.ts";
import { since } from "#/lib/time.ts";
import { ansiFor, askTicket, Backlog, usefulTitle, CLOSE_LEFT, CLOSE_NORMAL, closeWords, drops, ENDED_WHILE_LOST, endedWords, GAVE_UP, type Give, INPUT_MAX, LOST, PER_SESSION, PROTOCOL, readControl, RECONNECT_MS, reconnectWait, socketUrl, STEADY_MS, TICKET_OFFER, type Why } from "#/lib/terminal.ts";
import { useWide } from "#/lib/wide.ts";
import { failureWords, type Words } from "#/lib/words.ts";
import { type Arrow, type Colors, dropWhileQuiet, readFromFrame, safeLink, type ToFrame } from "#/terminal/messages.ts";

/**
 * A session's terminals, in its workspace (docs/blood-terminals.md): the owner's alone. Each is a
 * shell in the repository, drawn in a frame of its own with no origin, which the console feeds; the
 * console holds the socket. Up to four at once, each in a tab; what ends one is said in its place.
 */

/**
 * How soon after this tab left a terminal one still shown attached is taken to be this tab's own
 * old viewer, not yet seen gone (a page loaded again): the new attach wins over it. Later, one shown
 * attached is another window's, and is left to it.
 */
const OWN_MS = 5_000;

const isMac = (): boolean => typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

/**
 * A colour as plain `rgb()`, whatever space the console's tokens are in (oklch, lab): one pixel
 * drawn and read back. The frame takes plain colours alone.
 */
const rgbOf = (color: string): string => {
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (ctx === null) return "rgb(0, 0, 0)";
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, 1, 1);
  const [r = 0, g = 0, b = 0] = ctx.getImageData(0, 0, 1, 1).data;
  return `rgb(${r}, ${g}, ${b})`;
};

/** The terminal's colours, from the console's own, as the frame takes them. */
const colorsOf = (el: HTMLElement): Colors => {
  const s = getComputedStyle(el);
  const fg = rgbOf(s.color);
  const bg = rgbOf(s.backgroundColor);
  return { background: bg, foreground: fg, cursor: fg, selection: "rgba(127, 127, 127, 0.35)", ansi: ansiFor(bg) };
};

/** What became of a terminal: opening, live, ended (with why, when the server said), or refused at its `POST` (with the server's code). */
type Phase =
  | { readonly kind: "opening" }
  | { readonly kind: "live" }
  /** Its line dropped: attached to again, the shell running on; `gaveUp` once a minute of tries failed. */
  | { readonly kind: "lost"; readonly gaveUp: boolean }
  | { readonly kind: "ended"; readonly words: Words; readonly why: Why | null } | { readonly kind: "failed"; readonly words: Words; readonly code: string };

/** Whether a pane's shell is its own to show: opening, live, or its line dropped and being attached to again. */
const runsOn = (p: Phase): boolean => p.kind === "opening" || p.kind === "live" || p.kind === "lost";

interface Pane {
  readonly key: number;
  readonly title: string;
  readonly phase: Phase;
  /** The terminal attached to again, when the pane opened for one left running; else a new shell. */
  readonly attach: string | null;
  /** The server's id for it, once its ticket came. */
  readonly terminal: string | null;
}

/**
 * The terminals this tab left running (the session or the page left), by session, and when it left
 * them (0 while it is here): coming back attaches to them again without being asked. Kept for the
 * tab alone, in its session storage; without it, they are only in the list of those running
 * without a window.
 */
interface Left {
  readonly ids: ReadonlyArray<string>;
  readonly at: number;
}
const LEFT_KEY = (session: string) => `mend.terminals.left.${session}`;
const readLeft = (session: string): Left => {
  try {
    const v: unknown = JSON.parse(sessionStorage.getItem(LEFT_KEY(session)) ?? "{}");
    if (typeof v !== "object" || v === null) return { ids: [], at: 0 };
    const o = v as Record<string, unknown>;
    const ids = Array.isArray(o["ids"]) ? o["ids"].filter((x): x is string => typeof x === "string" && /^[0-9a-f]{16}$/.test(x)).slice(0, PER_SESSION) : [];
    const at = typeof o["at"] === "number" && Number.isFinite(o["at"]) ? o["at"] : 0;
    return { ids, at };
  } catch {
    return { ids: [], at: 0 };
  }
};
const writeLeft = (session: string, left: Left) => {
  try {
    if (left.ids.length === 0) sessionStorage.removeItem(LEFT_KEY(session));
    else sessionStorage.setItem(LEFT_KEY(session), JSON.stringify(left));
  } catch {
    // discard: without storage, a terminal left running is still in the list, to close or open again.
  }
};

export function TerminalView({ session, runs, working, onConversation }: { readonly session: string; readonly runs: boolean; readonly working: boolean; readonly onConversation: () => void }) {
  const [panes, setPanes] = useState<ReadonlyArray<Pane>>([]);
  const [shown, setShown] = useState<number | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [said, setSaid] = useState("");
  const [refused, setRefused] = useState<Words | null>(null);
  const next = useRef(1);
  const root = useRef<HTMLDivElement>(null);
  /** The panes closed by their ×: their shells end. Any other pane that goes leaves its shell running. */
  const ending = useRef(new Set<number>());
  const wide = useWide();
  const others = useQuery({
    queryKey: ["terminals", session],
    queryFn: async () => {
      const r = await listTerminals(session);
      if (!r.ok) throw r.failure;
      return r.data;
    },
    refetchInterval: 15_000,
  });
  useKeyboardRoom(root);

  const open = useCallback((attach: string | null = null) => {
    const key = next.current;
    next.current += 1;
    setRefused(null);
    setPanes((p) => [...p, { key, title: "", phase: { kind: "opening" }, attach, terminal: attach }]);
    setShown(key);
  }, []);
  const update = useCallback((key: number, change: (p: Pane) => Pane) => setPanes((ps) => ps.map((p) => (p.key === key ? change(p) : p))), []);
  const remove = useCallback((key: number) => {
    setPanes((ps) => {
      const left = ps.filter((p) => p.key !== key);
      setShown((s) => (s === key ? (left.at(-1)?.key ?? null) : s));
      return left;
    });
  }, []);
  const end = useCallback(
    (key: number) => {
      ending.current.add(key);
      remove(key);
    },
    [remove],
  );
  const onPhase = useCallback(
    (key: number, phase: Phase) => {
      // Four open already is said by "New terminal", with those to close: never a tab of its own.
      if (phase.kind === "failed" && phase.code === "too_many") {
        setRefused(phase.words);
        remove(key);
        void others.refetch();
        return;
      }
      update(key, (x) => ({ ...x, phase }));
    },
    [others, remove, update],
  );

  // The terminals this tab left when it was last here, read once, before anything writes, and
  // attached to again at once: the list, fetched since now, is read first only so as not to take
  // one another window shows (attached, and not this tab's own old viewer) nor one that ended.
  const [left] = useState(() => readLeft(session));
  const [pendingKey, setPendingKey] = useState(left.ids.join(","));
  const listed = others.data?.terminals;
  const fetchedHere = others.isFetchedAfterMount;
  const decided = useRef(left.ids.length === 0);
  useEffect(() => {
    if (decided.current || !fetchedHere || listed === undefined) return;
    decided.current = true;
    const byId = new Map(listed.map((t) => [t.terminal, t]));
    const mine = left.at > 0 && Date.now() - left.at < OWN_MS;
    for (const id of left.ids) {
      const t = byId.get(id);
      if (t !== undefined && (!t.attached || mine)) open(id);
    }
    setPendingKey("");
  }, [fetchedHere, listed, left, open]);

  // What this tab would leave running, kept as it changes (a page closed runs no cleanup), with
  // those it hasn't attached to again yet; and when it left, once it goes (the session left, or
  // the page).
  const running = panes.filter((p) => p.terminal !== null && runsOn(p.phase)).map((p) => p.terminal ?? "");
  const keptKey = [...new Set([...running, ...(pendingKey === "" ? [] : pendingKey.split(","))])].join(",");
  const kept = useRef<ReadonlyArray<string>>([]);
  kept.current = keptKey === "" ? [] : keptKey.split(",");
  useEffect(() => writeLeft(session, { ids: keptKey === "" ? [] : keptKey.split(","), at: 0 }), [session, keptKey]);
  useEffect(() => {
    const gone = () => writeLeft(session, { ids: kept.current, at: Date.now() });
    window.addEventListener("pagehide", gone);
    return () => {
      window.removeEventListener("pagehide", gone);
      gone();
    };
  }, [session]);

  // A terminal still running without a window, closed from the list: its shell stops, its place is free.
  const refetch = others.refetch;
  const closeDetached = useCallback(
    async (id: string): Promise<Words | null> => {
      const r = await closeTerminal(session, id);
      await refetch();
      if (r.ok) {
        setRefused(null);
        return null;
      }
      return failureWords(r.failure, "Closing the terminal");
    },
    [session, refetch],
  );

  const live = panes.filter((p) => runsOn(p.phase)).length;
  // A pane shows its terminal while it may: an ended one never hides a shell that may run on.
  const mineHere = new Set(panes.filter((p) => runsOn(p.phase)).map((p) => p.terminal));
  const detached = (listed ?? []).filter((t) => !t.attached && !mineHere.has(t.terminal));

  return (
    <div ref={root} className="flex h-full min-h-0 flex-col">
      {panes.length === 0 ? (
        <Intro runs={runs} working={working} refused={refused} onOpen={() => open()} onConversation={onConversation} />
      ) : (
        <>
          <div className="flex shrink-0 items-center border-b">
            <ul aria-label="Terminals" className="flex min-w-0 items-center gap-1 overflow-x-auto px-3 lg:px-4">
              {panes.map((p, i) => (
                <TerminalTab key={p.key} n={i + 1} pane={p} chosen={shown === p.key} onChoose={() => setShown(p.key)} onEnd={() => end(p.key)} />
              ))}
            </ul>
            <Button variant="ghost" size="sm" className="mr-2 ml-1 shrink-0 max-lg:h-11" disabled={live >= PER_SESSION || !runs} onClick={() => open()}>
              <PlusIcon aria-hidden />
              New terminal
            </Button>
          </div>
          {refused === null ? null : (
            <div className="shrink-0 border-b px-4 py-3 lg:px-6">
              <InlineAlert tone="info" title={refused.title}>
                {refused.detail}
              </InlineAlert>
            </div>
          )}
          {working ? <p className="shrink-0 border-b bg-warning/5 px-4 py-2 text-meta text-foreground lg:px-6">The agent is working in this workspace: what you change goes into its checkpoint.</p> : null}
          <div className="relative min-h-0 flex-1">
            {panes.map((p, i) => (
              <TerminalPane
                key={p.key}
                n={i + 1}
                session={session}
                attach={p.attach}
                runs={runs}
                visible={shown === p.key}
                phase={p.phase}
                endsOnPurpose={() => ending.current.has(p.key)}
                onPhase={(phase) => onPhase(p.key, phase)}
                onTerminal={(terminal) => update(p.key, (x) => ({ ...x, terminal }))}
                onTitle={(title) => update(p.key, (x) => ({ ...x, title: usefulTitle(title) }))}
                onLink={setLink}
                onSaid={setSaid}
                onNew={() => open()}
                onConversation={onConversation}
                wide={wide}
              />
            ))}
          </div>
          <p className="shrink-0 px-4 pt-1.5 pb-2 text-meta text-foreground-2 max-lg:hidden lg:px-6">
            Esc then Tab leaves the terminal · {isMac() ? "⌘C copies, ⌘V pastes" : "Ctrl+Shift+C copies, Ctrl+Shift+V pastes"} · Don't type your own passwords or tokens here: the agent can read them.
          </p>
        </>
      )}
      {detached.length === 0 ? null : <Detached terminals={detached} loud={refused !== null} onOpen={(id) => open(id)} onClose={closeDetached} />}
      <p role="status" className="sr-only">
        {said}
      </p>
      <LinkDialog url={link} onClose={() => setLink(null)} />
    </div>
  );
}

/**
 * A terminal's tab: its number and the title its program set; once ended, dimmed with an icon of
 * its own (the word for a screen reader). Its × ends a live shell at once, as its name says.
 */
function TerminalTab({ n, pane, chosen, onChoose, onEnd }: { readonly n: number; readonly pane: Pane; readonly chosen: boolean; readonly onChoose: () => void; readonly onEnd: () => void }) {
  const tab = useRef<HTMLLIElement>(null);
  const over = pane.phase.kind === "ended" || pane.phase.kind === "failed";
  // On a phone the tabs scroll: the one chosen comes whole into view, its × too.
  useEffect(() => {
    if (!chosen || tab.current === null) return;
    const into = () => tab.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    into();
    // And again whenever the row's width changes (a phone turned, a window narrowed).
    const row = tab.current.parentElement;
    if (row === null) return;
    const watch = new ResizeObserver(into);
    watch.observe(row);
    return () => watch.disconnect();
  }, [chosen]);
  const Icon = over ? SquareSlashIcon : SquareTerminalIcon;
  return (
    <li ref={tab} className={cn("-mb-px flex shrink-0 items-center border-b-2", chosen ? "border-foreground" : "border-transparent")}>
      <button type="button" aria-current={chosen ? "true" : undefined} onClick={onChoose} className={cn("flex h-9 items-center gap-1.5 px-2 text-row outline-none focus-visible:ring-3 focus-visible:ring-ring/50 max-lg:h-11", chosen && !over ? "font-medium text-foreground" : "text-foreground-2 hover:text-foreground")}>
        <Icon aria-hidden className={cn("size-3.5", over && "opacity-60")} />
        <span className="max-w-40 truncate">
          Terminal {n}
          {pane.title === "" ? "" : ` · ${pane.title}`}
        </span>
        {over ? <span className="sr-only">, ended</span> : null}
      </button>
      <button type="button" aria-label={over ? `Close Terminal ${n}` : `End Terminal ${n}`} title={over ? `Close Terminal ${n}` : `End Terminal ${n}: its shell stops`} onClick={onEnd} className="grid size-7 place-items-center rounded-md text-foreground-2 outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 max-lg:size-11">
        <XIcon aria-hidden className="size-3.5" />
      </button>
    </li>
  );
}

/**
 * The room the phone's keyboard leaves: when it opens over the page (a browser that doesn't resize
 * the page for it), the terminal's panel gives up that much at its foot, so the key row stays
 * above the keyboard and the terminal, resized, keeps its prompt in view.
 */
const useKeyboardRoom = (root: React.RefObject<HTMLDivElement | null>) => {
  useEffect(() => {
    const vv = window.visualViewport;
    if (vv === null) return;
    const fit = () => {
      const covered = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      if (root.current !== null) root.current.style.paddingBottom = covered > 0 ? `${covered}px` : "";
    };
    vv.addEventListener("resize", fit);
    vv.addEventListener("scroll", fit);
    return () => {
      vv.removeEventListener("resize", fit);
      vv.removeEventListener("scroll", fit);
    };
  }, [root]);
};

/** Before any terminal: what one is, the three things to know where it opens, and whether one can open now. */
function Intro({ runs, working, refused, onOpen, onConversation }: { readonly runs: boolean; readonly working: boolean; readonly refused: Words | null; readonly onOpen: () => void; readonly onConversation: () => void }) {
  return (
    <div className="mx-auto grid w-full max-w-settings content-start gap-4 px-4 pt-6 pb-8 lg:px-6">
      <div className="grid gap-3 rounded-xl border bg-card px-4 py-4">
        <h2 className="text-row font-semibold text-foreground">A shell in this session's workspace</h2>
        <p className="text-row text-foreground-2">It opens in the repository, as the agent's user, with the project's variables.</p>
        <ul className="grid list-disc gap-1.5 pl-5 text-row text-foreground">
          <li>The agent runs as the same user and can read what you type here: don't type your own passwords or tokens.</li>
          <li>Programs you start end when the workspace stops. Files you change in the repository are saved with it.</li>
          <li>Your changes show in Change once the next turn ends, or when you land.</li>
        </ul>
        {working ? <p className="text-meta text-foreground">The agent is working in this workspace now: what you change goes into its checkpoint.</p> : null}
        {refused === null ? null : (
          <InlineAlert tone="info" title={refused.title}>
            {refused.detail}
          </InlineAlert>
        )}
        {runs ? (
          <div>
            <Button className="max-lg:h-11" onClick={onOpen}>
              <SquareTerminalIcon aria-hidden />
              Open a terminal
            </Button>
          </div>
        ) : (
          <p className="text-row text-foreground">
            The workspace isn't running. Sending a message starts it, and a terminal can open once it runs.{" "}
            <button type="button" onClick={onConversation} className="rounded-sm underline underline-offset-2 outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
              Go to the conversation
            </button>
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * Terminals of the session still running with no window here (docs/blood-terminals.md, 3a): they
 * count toward the session's four, so when a fifth is refused they are the ones to close.
 */
function Detached({ terminals, loud, onOpen, onClose }: { readonly terminals: ReadonlyArray<{ readonly terminal: string; readonly opened_at: string; readonly last_key_at?: string }>; readonly loud: boolean; readonly onOpen: (terminal: string) => void; readonly onClose: (terminal: string) => Promise<Words | null> }) {
  const [closing, setClosing] = useState<string | null>(null);
  const [failed, setFailed] = useState<Words | null>(null);
  const close = async (id: string) => {
    setClosing(id);
    setFailed(await onClose(id));
    setClosing(null);
  };
  return (
    <section aria-label="Terminals running without a window" className={cn("shrink-0 border-t px-4 py-2 lg:px-6", loud && "bg-warning/5")}>
      <p className={cn("text-meta font-medium", loud ? "text-foreground" : "text-foreground-2")}>{loud ? "These count toward the four: close one to open another." : "Still running without a window"}</p>
      <ul className="grid gap-1">
        {terminals.map((t) => (
          <li key={t.terminal} className="flex flex-wrap items-center gap-x-3 text-meta text-foreground-2">
            <span>
              A terminal opened {since(t.opened_at)}
              {t.last_key_at === undefined || t.last_key_at === "" ? ", nothing typed yet" : `, last typed ${since(t.last_key_at)}`}
            </span>
            <Button variant="ghost" size="sm" className="max-lg:h-11" aria-label={closing === t.terminal ? "Closing…" : "Close, its shell stops"} disabled={closing === t.terminal} onClick={() => void close(t.terminal)}>
              {closing === t.terminal ? "Closing…" : "Close"}
            </Button>
            <Button variant="ghost" size="sm" className="max-lg:h-11" onClick={() => onOpen(t.terminal)}>
              Open again
            </Button>
          </li>
        ))}
      </ul>
      {failed === null ? null : (
        <InlineAlert tone="info" title={failed.title}>
          {failed.detail}
        </InlineAlert>
      )}
    </section>
  );
}

/** A link the shell printed, clicked: its address shown before anything opens. */
function LinkDialog({ url, onClose }: { readonly url: string | null; readonly onClose: () => void }) {
  const safe = url === null ? null : safeLink(url);
  return (
    <Dialog open={url !== null} onOpenChange={(o) => (o ? null : onClose())}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Open this link?</DialogTitle>
          <DialogDescription>The terminal printed it. It opens in a new tab.</DialogDescription>
        </DialogHeader>
        <p className="font-mono text-meta break-all text-foreground">{url ?? ""}</p>
        {safe === null ? <p className="text-row text-foreground-2">Only http and https addresses open from here.</p> : null}
        <DialogFooter>
          <DialogClose render={<Button variant="outline" className="max-lg:h-11" />}>Cancel</DialogClose>
          {safe === null ? null : (
            <Button
              className="max-lg:h-11"
              onClick={() => {
                window.open(safe, "_blank", "noopener,noreferrer");
                onClose();
              }}
            >
              Open
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const enc = new TextEncoder();

/** The keys a phone's keyboard lacks, as the shell reads them: Ctrl+C first, which people need most. */
/** An arrow goes to the frame by name: it sends the key as the program asked (application cursor keys, or not). */
const PHONE_KEYS: ReadonlyArray<{ readonly label: string; readonly name: string; readonly seq: string | Arrow }> = [
  { label: "Ctrl+C", name: "", seq: "\u0003" },
  { label: "Esc", name: "", seq: "\u001b" },
  { label: "Tab", name: "", seq: "\t" },
  { label: "←", name: "left", seq: "left" },
  { label: "↑", name: "up", seq: "up" },
  { label: "↓", name: "down", seq: "down" },
  { label: "→", name: "right", seq: "right" },
  { label: "/", name: "slash", seq: "/" },
  { label: "-", name: "dash", seq: "-" },
  { label: "|", name: "pipe", seq: "|" },
];

/** One terminal: its frame, its socket, and what ends it. */
function TerminalPane({ n, session, attach, runs, visible, phase, endsOnPurpose, onPhase, onTerminal, onTitle, onLink, onSaid, onNew, onConversation, wide }: { readonly n: number; readonly session: string; readonly attach: string | null; readonly runs: boolean; readonly visible: boolean; readonly phase: Phase; readonly endsOnPurpose: () => boolean; readonly onPhase: (p: Phase) => void; readonly onTerminal: (id: string) => void; readonly onTitle: (t: string) => void; readonly onLink: (url: string) => void; readonly onSaid: (s: string) => void; readonly onNew: () => void; readonly onConversation: () => void; readonly wide: boolean }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const socket = useRef<WebSocket | null>(null);
  const backlog = useRef(new Backlog());
  const ctrl = useRef(false);
  const [ctrlOn, setCtrlOn] = useState(false);
  const [themed, setThemed] = useState(false);
  const [skipped, setSkipped] = useState(false);
  const [note, setNote] = useState<Words | null>(null);
  const started = useRef(false);
  /** The close the pane went with, once it went (× closes, anything else leaves): nothing of its socket is heeded after. */
  const gone = useRef<number | null>(null);
  const handlers = useRef({ onPhase, onTerminal, onTitle, onLink, onSaid, endsOnPurpose });
  handlers.current = { onPhase, onTerminal, onTitle, onLink, onSaid, endsOnPurpose };

  const toFrame = useCallback((m: ToFrame) => frame.current?.contentWindow?.postMessage(m, "*"), []);
  const give = useCallback(
    (gs: ReadonlyArray<Give>) => {
      for (const g of gs) toFrame(g);
    },
    [toFrame],
  );
  const send = useCallback((text: string) => {
    const ws = socket.current;
    if (ws === null || ws.readyState !== WebSocket.OPEN) return;
    const bytes = enc.encode(text);
    for (let at = 0; at < bytes.length; at += INPUT_MAX) ws.send(bytes.subarray(at, at + INPUT_MAX));
  }, []);
  const theme = useCallback(() => {
    if (box.current !== null) toFrame({ t: "theme", colors: colorsOf(box.current), fontSize: 13 });
  }, [toFrame]);
  // A copy the frame couldn't make itself: the console's, where the browser lets it; else said.
  const copy = useCallback((text: string) => {
    if (text === "") return;
    const said = (w: Words) => {
      setNote(w);
      handlers.current.onSaid(w.title);
    };
    const clip = navigator.clipboard as Clipboard | undefined;
    if (clip === undefined) {
      said({ title: "Copying needs https or localhost.", detail: "This console is reached over plain http, where the browser doesn't let it copy." });
      return;
    }
    // Only just after the person's own key in the frame, which activates this page too.
    if (navigator.userActivation?.isActive !== true) {
      said({ title: "The copy didn't reach the clipboard.", detail: "Press the copy keys again." });
      return;
    }
    clip.writeText(text).then(
      () => {
        setNote(null);
        handlers.current.onSaid("Copied.");
      },
      () => said({ title: "The browser refused to copy.", detail: "" }),
    );
  }, []);

  /** The terminal this pane shows, once a socket opened on it (or the one it opened to attach to). */
  const terminal = useRef<string | null>(attach);
  /** Its size as the frame last said it. */
  const size = useRef({ rows: 24, cols: 80 });

  // The socket: a ticket asked first, then the WebSocket. One more ticket is asked once if the
  // socket closes before it opens (a server started again forgets its tickets), for the same
  // terminal. Past too much held, the pane leaves (4100) and attaches again, once the page is
  // shown: the node replays the screen as it is, with its modes. A line that drops (`drops`) is
  // attached to again the same way, at once and then after growing waits, for a minute, never
  // while the page is hidden; keys typed meanwhile go nowhere. Each socket heeds nothing once it
  // is no longer the pane's.
  const link = useRef<(how: "first" | "retry" | "again") => Promise<void>>(async () => {});
  /**
   * The line dropped: since when, how many tries so far, the next try's timer, and once a try
   * opened, the timer that forgets all this when the line has stayed up `STEADY_MS`. A line that
   * opens and drops again before then is one more failed try, never a new first drop: a server
   * that takes each socket and closes it at once is asked no faster than the waits, and the
   * minute's end still comes.
   */
  const lost = useRef<{ since: number; tries: number; timer: ReturnType<typeof setTimeout> | null; steady: ReturnType<typeof setTimeout> | null; busy: boolean } | null>(null);
  const forget = () => {
    const l = lost.current;
    if (l?.timer !== undefined && l.timer !== null) clearTimeout(l.timer);
    if (l?.steady !== undefined && l.steady !== null) clearTimeout(l.steady);
    lost.current = null;
  };
  const end = (p: Phase, said: string) => {
    forget();
    toFrame({ t: "ended" });
    handlers.current.onPhase(p);
    handlers.current.onSaid(`Terminal ${n}: ${said}`);
  };
  link.current = async (how) => {
    const { rows, cols } = size.current;
    const t = await askTicket(session, rows, cols, terminal.current);
    // Gone while it asked: nothing opens. Closed by its ×, the terminal the ticket names is closed
    // too, so its place among the four is free at once; left, it waits, detached, to be attached
    // to again.
    if (gone.current !== null) {
      const id = t.ok ? t.ticket.terminal : terminal.current;
      if (gone.current === CLOSE_NORMAL && id !== null) void closeTerminal(session, id);
      return;
    }
    if (!t.ok) {
      if (how !== "again") handlers.current.onPhase({ kind: "failed", words: t.words, code: t.code });
      // Attaching again: the server not there yet, or there before its machine is (a server
      // started again hears its nodes' hellos first), is another try; a terminal gone, access gone
      // are said, in their words, over the last screen.
      else if (t.code === "" || t.code === "not_running") tried();
      else if (t.code === "no_terminal") end({ kind: "ended", words: ENDED_WHILE_LOST, why: null }, ENDED_WHILE_LOST.title);
      else end({ kind: "ended", words: t.words, why: t.code === "not_owner" ? "access" : null }, t.words.title);
      return;
    }
    const ws = new WebSocket(socketUrl(session), [PROTOCOL, `${TICKET_OFFER}${t.ticket.ticket}`]);
    ws.binaryType = "arraybuffer";
    socket.current = ws;
    const mine = () => socket.current === ws;
    let opened = false;
    let ended: { readonly words: Words; readonly why: Why } | null = null;
    ws.addEventListener("open", () => {
      // Gone while it connected: closed now, as the pane went (× ends it, leaving detaches it).
      if (gone.current !== null) {
        ws.close(gone.current);
        return;
      }
      opened = true;
      // Its terminal from now on: attached to again after too much held, or by a retry. One whose
      // socket never opened the server frees, so until then a retry asks as the first ask did.
      terminal.current = t.ticket.terminal;
      handlers.current.onTerminal(t.ticket.terminal);
      const l = lost.current;
      if (l !== null) {
        l.busy = false;
        if (l.steady !== null) clearTimeout(l.steady);
        l.steady = setTimeout(() => {
          if (lost.current === l) lost.current = null;
        }, STEADY_MS);
        handlers.current.onSaid(`Terminal ${n}: reconnected.`);
      }
      handlers.current.onPhase({ kind: "live" });
      toFrame({ t: "focus" });
    });
    ws.addEventListener("message", (e) => {
      if (gone.current !== null || !mine()) return;
      if (e.data instanceof ArrayBuffer) {
        const r = backlog.current.take(new Uint8Array(e.data));
        if (r.over) {
          attachAgain();
          return;
        }
        give(r.give);
        return;
      }
      if (typeof e.data !== "string") return;
      const c = readControl(e.data);
      if (c === null) return;
      if (c.t === "ended") ended = { words: endedWords(c.why, c.status), why: c.why };
      else if (c.t === "skipped") {
        give(backlog.current.skipped());
        setSkipped(true);
      } else if (c.t === "replay") give(backlog.current.replay());
      else backlog.current.live();
    });
    ws.addEventListener("close", (e) => {
      if (!mine()) return;
      socket.current = null;
      if (gone.current !== null) return;
      if (!opened) {
        if (how === "again") tried();
        else if (how === "first") void link.current("retry");
        else handlers.current.onPhase({ kind: "ended", words: closeWords(e.code, e.reason).words, why: null });
        return;
      }
      // The line dropped, not an ending the server said: the same terminal, attached to again.
      if (ended === null && drops(e.code)) {
        dropped();
        return;
      }
      const c = closeWords(e.code, e.reason);
      const words = ended?.words ?? c.words;
      end({ kind: "ended", words, why: ended?.why ?? c.why }, words.title);
    });
  };
  /**
   * The line dropped: the last screen kept, dimmed, and the same terminal tried at once; or, if it
   * dropped again before it stood `STEADY_MS`, the try that opened it counted as failed.
   */
  const dropped = () => {
    handlers.current.onPhase({ kind: "lost", gaveUp: false });
    const l = lost.current;
    if (l !== null) {
      if (l.steady !== null) clearTimeout(l.steady);
      l.steady = null;
      l.busy = true;
      tried();
      return;
    }
    lost.current = { since: Date.now(), tries: 0, timer: null, steady: null, busy: false };
    handlers.current.onSaid(`Terminal ${n}: ${LOST.title}`);
    tryNow();
  };
  /** A try now, unless one is under way or the page is hidden (it tries when shown). */
  const tryNow = () => {
    const l = lost.current;
    // A socket of its own already (a try that opened, standing its few seconds): nothing to try.
    if (l === null || l.busy || gone.current !== null || socket.current !== null) return;
    if (l.timer !== null) clearTimeout(l.timer);
    l.timer = null;
    if (document.visibilityState === "hidden") return;
    l.busy = true;
    void link.current("again");
  };
  /** A try that didn't open: the next after its wait, until a minute since the line dropped. */
  const tried = () => {
    const l = lost.current;
    if (l === null || gone.current !== null) return;
    l.busy = false;
    if (Date.now() - l.since >= RECONNECT_MS) {
      forget();
      handlers.current.onPhase({ kind: "lost", gaveUp: true });
      handlers.current.onSaid(`Terminal ${n}: ${GAVE_UP.title}`);
      return;
    }
    l.timer = setTimeout(tryNow, reconnectWait(l.tries));
    l.tries += 1;
  };
  /** Too much held: this socket left, said as output skipped, and the same terminal attached to again once the page is shown. */
  const attachAgain = () => {
    const ws = socket.current;
    socket.current = null;
    ws?.close(CLOSE_LEFT);
    setSkipped(true);
    const go = () => {
      if (gone.current === null) void link.current("first");
    };
    if (document.visibilityState !== "hidden") {
      go();
      return;
    }
    const shown = () => {
      if (document.visibilityState === "hidden") return;
      document.removeEventListener("visibilitychange", shown);
      go();
    };
    document.addEventListener("visibilitychange", shown);
  };
  // A line being tried again is tried at once when the page is shown, or the browser is online again.
  const tryRef = useRef(tryNow);
  tryRef.current = tryNow;
  const forgetRef = useRef(forget);
  forgetRef.current = forget;
  useEffect(() => {
    const now = () => {
      if (document.visibilityState !== "hidden") tryRef.current();
    };
    document.addEventListener("visibilitychange", now);
    window.addEventListener("online", now);
    return () => {
      document.removeEventListener("visibilitychange", now);
      window.removeEventListener("online", now);
      forgetRef.current();
    };
  }, []);

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.source !== frame.current?.contentWindow || e.origin !== "null") return;
      const m = readFromFrame(e.data);
      if (m === null) return;
      switch (m.t) {
        case "ready":
          theme();
          size.current = { rows: m.rows, cols: m.cols };
          if (!started.current) {
            started.current = true;
            void link.current("first");
          }
          return;
        case "themed":
          setThemed(true);
          return;
        case "in": {
          // The terminal answering questions in output drawn again (a replay): not the person's.
          // Only those: a person's keys, pasted or from a phone's keyboard, go in order.
          if (backlog.current.quiet && dropWhileQuiet(m.data, m.typed)) return;
          let data = m.data;
          // Ctrl from the phone's row: the next key typed, as its control character, then off.
          if (ctrl.current && data.length === 1) {
            const code = data.toUpperCase().charCodeAt(0);
            if (code >= 64 && code <= 95) data = String.fromCharCode(code - 64);
            ctrl.current = false;
            setCtrlOn(false);
          }
          setSkipped(false);
          send(data);
          return;
        }
        case "size":
          size.current = { rows: m.rows, cols: m.cols };
          if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(JSON.stringify({ t: "resize", rows: m.rows, cols: m.cols }));
          return;
        case "title":
          handlers.current.onTitle(m.text);
          return;
        case "link":
          handlers.current.onLink(m.url);
          return;
        case "drawn":
          give(backlog.current.drawn(m.bytes, m.epoch));
          return;
        case "copied":
          setNote(null);
          handlers.current.onSaid("Copied.");
          return;
        case "copy":
          copy(m.text);
          return;
        case "leave":
          if (m.back) box.current?.closest("[role=tabpanel]")?.querySelector<HTMLElement>("ul[aria-label=Terminals] [aria-current=true]")?.focus();
          else box.current?.querySelector<HTMLElement>("[data-after-terminal]")?.focus();
          return;
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [send, theme, give, copy]);

  // Light or dark changed (the person's setting, or the system's): the terminal follows.
  useEffect(() => {
    const classes = new MutationObserver(theme);
    classes.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    const scheme = window.matchMedia("(prefers-color-scheme: dark)");
    scheme.addEventListener("change", theme);
    return () => {
      classes.disconnect();
      scheme.removeEventListener("change", theme);
    };
  }, [theme]);

  // The pane goes: closed on purpose by its ×, and its shell ends; any other way (the session or
  // the page left) it detaches, and its shell runs on. A socket still connecting is closed by its
  // `open`, as it can't carry a code before.
  useEffect(() => {
    gone.current = null;
    return () => {
      const code = handlers.current.endsOnPurpose() ? CLOSE_NORMAL : CLOSE_LEFT;
      gone.current = code;
      const ws = socket.current;
      if (ws !== null && ws.readyState === WebSocket.OPEN) ws.close(code);
    };
  }, []);

  const over = phase.kind === "ended" || phase.kind === "failed";
  const dim = over || phase.kind === "lost";
  // A new terminal only where one can open: the workspace runs, and the person may.
  const again = runs && !(phase.kind === "ended" && phase.why === "access") && !(phase.kind === "failed" && phase.code === "not_owner");
  return (
    <div ref={box} className={cn("absolute inset-0 flex flex-col bg-background text-foreground", visible ? "" : "invisible")} aria-hidden={!visible}>
      {phase.kind === "opening" ? <p className="px-4 py-3 text-row text-foreground-2 lg:px-6">Opening the terminal…</p> : null}
      {over ? (
        <div className="px-4 py-3 lg:px-6">
          <InlineAlert tone="info" title={phase.words.title}>
            {phase.words.detail}
            <span className="mt-2 flex flex-wrap gap-2">
              {again ? (
                <Button variant="outline" size="sm" className="max-lg:h-11" onClick={onNew}>
                  Open a new terminal
                </Button>
              ) : null}
              {!runs ? (
                <Button variant="outline" size="sm" className="max-lg:h-11" onClick={onConversation}>
                  Go to the conversation
                </Button>
              ) : null}
            </span>
          </InlineAlert>
        </div>
      ) : null}
      {phase.kind === "lost" && !phase.gaveUp ? (
        <p role="status" className="mx-4 mb-2 rounded-md border border-warning/60 bg-warning/5 px-3 py-1.5 text-meta text-foreground lg:mx-6">
          {LOST.title}
        </p>
      ) : null}
      {phase.kind === "lost" && phase.gaveUp ? (
        <div className="px-4 py-3 lg:px-6">
          <InlineAlert tone="info" title={GAVE_UP.title}>
            <span className="mt-2 flex flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                className="max-lg:h-11"
                onClick={() => {
                  forget();
                  lost.current = { since: Date.now(), tries: 0, timer: null, steady: null, busy: false };
                  handlers.current.onPhase({ kind: "lost", gaveUp: false });
                  tryNow();
                }}
              >
                Try again
              </Button>
            </span>
          </InlineAlert>
        </div>
      ) : null}
      {skipped ? (
        // The console's words, set apart from anything the shell prints.
        <p role="status" className="mx-4 mb-2 rounded-md border border-warning/60 bg-warning/5 px-3 py-1.5 text-meta text-foreground lg:mx-6">
          Some output was skipped: the terminal shows the latest.
        </p>
      ) : null}
      {note === null ? null : (
        <div className="mx-4 mb-2 lg:mx-6">
          <InlineAlert tone="info" title={note.title}>
            {note.detail}
          </InlineAlert>
        </div>
      )}
      <iframe ref={frame} title={`Terminal ${n}`} sandbox="allow-scripts" src="/frame/terminal" className={cn("min-h-0 w-full flex-1 border-0 bg-background", themed ? "" : "invisible", phase.kind === "failed" ? "hidden" : "", dim ? "opacity-70" : "")} />
      {!wide && !over ? (
        <div className="flex shrink-0 gap-1 overflow-x-auto border-t px-2 py-1.5" role="group" aria-label="Keys">
          {PHONE_KEYS.map((k) => (
            <Button
              key={k.label}
              variant="outline"
              size="sm"
              className="h-11 min-w-11 shrink-0"
              onClick={() => {
                if (k.seq === "up" || k.seq === "down" || k.seq === "left" || k.seq === "right") toFrame({ t: "key", name: k.seq });
                else send(k.seq);
                toFrame({ t: "focus" });
              }}
            >
              {k.label}
              {k.name === "" ? null : <span className="sr-only"> {k.name}</span>}
            </Button>
          ))}
          <Button
            variant={ctrlOn ? "default" : "outline"}
            size="sm"
            className={cn("h-11 min-w-11 shrink-0", ctrlOn && "ring-3 ring-ring/50")}
            aria-pressed={ctrlOn}
            onClick={() => {
              ctrl.current = !ctrl.current;
              setCtrlOn(ctrl.current);
              toFrame({ t: "focus" });
            }}
          >
            {ctrlOn ? "Ctrl on" : "Ctrl"}
            <span className="sr-only">, for the next key</span>
          </Button>
        </div>
      ) : null}
      <span data-after-terminal tabIndex={-1} className="sr-only">
        After the terminal
      </span>
    </div>
  );
}
