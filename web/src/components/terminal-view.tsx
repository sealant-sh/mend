import { InlineAlert } from "@mend/ui/components/banner";
import { Button } from "@mend/ui/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@mend/ui/components/ui/dialog";
import { cn } from "@mend/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { PlusIcon, SquareSlashIcon, SquareTerminalIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { listTerminals } from "#/api/routes.ts";
import { since } from "#/lib/time.ts";
import { ansiFor, askTicket, Backlog, canClose, CLOSE_NORMAL, closeWords, endedWords, INPUT_MAX, PER_SESSION, PROTOCOL, readControl, socketUrl, TICKET_OFFER, type Why } from "#/lib/terminal.ts";
import { useWide } from "#/lib/wide.ts";
import type { Words } from "#/lib/words.ts";
import { type Colors, readFromFrame, safeLink, type ToFrame } from "#/terminal/messages.ts";

/**
 * A session's terminals, in its workspace (docs/blood-terminals.md): the owner's alone. Each is a
 * shell in the repository, drawn in a frame of its own with no origin, which the console feeds; the
 * console holds the socket. Up to four at once, each in a tab; what ends one is said in its place.
 */

/** Reattaching to a running shell with its recent screen is the server's piece 3b: until then, not offered. */
const REATTACH = false;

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
type Phase = { readonly kind: "opening" } | { readonly kind: "live" } | { readonly kind: "ended"; readonly words: Words; readonly why: Why | null } | { readonly kind: "failed"; readonly words: Words; readonly code: string };

interface Pane {
  readonly key: number;
  readonly title: string;
  readonly phase: Phase;
}

export function TerminalView({ session, runs, working, onConversation }: { readonly session: string; readonly runs: boolean; readonly working: boolean; readonly onConversation: () => void }) {
  const [panes, setPanes] = useState<ReadonlyArray<Pane>>([]);
  const [shown, setShown] = useState<number | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [said, setSaid] = useState("");
  const [refused, setRefused] = useState<Words | null>(null);
  const next = useRef(1);
  const root = useRef<HTMLDivElement>(null);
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

  const open = () => {
    const key = next.current;
    next.current += 1;
    setRefused(null);
    setPanes((p) => [...p, { key, title: "", phase: { kind: "opening" } }]);
    setShown(key);
  };
  const update = useCallback((key: number, change: (p: Pane) => Pane) => setPanes((ps) => ps.map((p) => (p.key === key ? change(p) : p))), []);
  const remove = useCallback((key: number) => {
    setPanes((ps) => {
      const left = ps.filter((p) => p.key !== key);
      setShown((s) => (s === key ? (left.at(-1)?.key ?? null) : s));
      return left;
    });
  }, []);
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
  const live = panes.filter((p) => p.phase.kind === "opening" || p.phase.kind === "live").length;
  const detached = (others.data?.terminals ?? []).filter((t) => !t.attached);

  return (
    <div ref={root} className="flex h-full min-h-0 flex-col">
      {panes.length === 0 ? (
        <Intro runs={runs} working={working} refused={refused} onOpen={open} onConversation={onConversation} />
      ) : (
        <>
          <div className="flex shrink-0 items-center border-b">
            <ul aria-label="Terminals" className="flex min-w-0 items-center gap-1 overflow-x-auto px-3 lg:px-4">
              {panes.map((p, i) => (
                <TerminalTab key={p.key} n={i + 1} pane={p} chosen={shown === p.key} onChoose={() => setShown(p.key)} onEnd={() => remove(p.key)} />
              ))}
            </ul>
            <Button variant="ghost" size="sm" className="mr-2 ml-1 shrink-0 max-lg:h-11" disabled={live >= PER_SESSION || !runs} onClick={open}>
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
              <TerminalPane key={p.key} n={i + 1} session={session} runs={runs} visible={shown === p.key} phase={p.phase} onPhase={(phase) => onPhase(p.key, phase)} onTitle={(title) => update(p.key, (x) => ({ ...x, title }))} onLink={setLink} onSaid={setSaid} onNew={open} onConversation={onConversation} wide={wide} />
            ))}
          </div>
          <p className="shrink-0 px-4 pt-1.5 pb-2 text-meta text-foreground-2 max-lg:hidden lg:px-6">
            Esc then Tab leaves the terminal · {isMac() ? "⌘C copies, ⌘V pastes" : "Ctrl+Shift+C copies, Ctrl+Shift+V pastes"} · Don't type your own passwords or tokens here: the agent can read them.
          </p>
        </>
      )}
      {detached.length === 0 ? null : <Detached terminals={detached} loud={refused !== null} />}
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
function Detached({ terminals, loud }: { readonly terminals: ReadonlyArray<{ readonly terminal: string; readonly opened_at: string; readonly last_key_at?: string }>; readonly loud: boolean }) {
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
            {canClose() ? (
              <Button variant="ghost" size="sm" className="max-lg:h-11">
                Close
              </Button>
            ) : null}
            {REATTACH ? (
              <Button variant="ghost" size="sm" className="max-lg:h-11">
                Open again
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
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
const PHONE_KEYS: ReadonlyArray<{ readonly label: string; readonly name: string; readonly seq: string }> = [
  { label: "Ctrl+C", name: "", seq: "\u0003" },
  { label: "Esc", name: "", seq: "\u001b" },
  { label: "Tab", name: "", seq: "\t" },
  { label: "←", name: "left", seq: "\u001b[D" },
  { label: "↑", name: "up", seq: "\u001b[A" },
  { label: "↓", name: "down", seq: "\u001b[B" },
  { label: "→", name: "right", seq: "\u001b[C" },
  { label: "/", name: "slash", seq: "/" },
  { label: "-", name: "dash", seq: "-" },
  { label: "|", name: "pipe", seq: "|" },
];

/** One terminal: its frame, its socket, and what ends it. */
function TerminalPane({ n, session, runs, visible, phase, onPhase, onTitle, onLink, onSaid, onNew, onConversation, wide }: { readonly n: number; readonly session: string; readonly runs: boolean; readonly visible: boolean; readonly phase: Phase; readonly onPhase: (p: Phase) => void; readonly onTitle: (t: string) => void; readonly onLink: (url: string) => void; readonly onSaid: (s: string) => void; readonly onNew: () => void; readonly onConversation: () => void; readonly wide: boolean }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const socket = useRef<WebSocket | null>(null);
  const backlog = useRef(new Backlog());
  const ctrl = useRef(false);
  const [ctrlOn, setCtrlOn] = useState(false);
  const [themed, setThemed] = useState(false);
  const [skipped, setSkipped] = useState(false);
  const started = useRef(false);
  const handlers = useRef({ onPhase, onTitle, onLink, onSaid });
  handlers.current = { onPhase, onTitle, onLink, onSaid };

  const toFrame = useCallback((m: ToFrame) => frame.current?.contentWindow?.postMessage(m, "*"), []);
  const send = useCallback((text: string) => {
    const ws = socket.current;
    if (ws === null || ws.readyState !== WebSocket.OPEN) return;
    const bytes = enc.encode(text);
    for (let at = 0; at < bytes.length; at += INPUT_MAX) ws.send(bytes.subarray(at, at + INPUT_MAX));
  }, []);
  const theme = useCallback(() => {
    if (box.current !== null) toFrame({ t: "theme", colors: colorsOf(box.current), fontSize: 13 });
  }, [toFrame]);

  // The socket, opened once the frame says its size: a ticket asked first, one more asked once if
  // the socket closes before it opens (a server started again forgets its tickets).
  const connect = useCallback(
    async (rows: number, cols: number, retried: boolean) => {
      const t = await askTicket(session, rows, cols, null);
      if (!t.ok) {
        handlers.current.onPhase({ kind: "failed", words: t.words, code: t.code });
        return;
      }
      const ws = new WebSocket(socketUrl(session), [PROTOCOL, `${TICKET_OFFER}${t.ticket.ticket}`]);
      ws.binaryType = "arraybuffer";
      socket.current = ws;
      let opened = false;
      let ended: { readonly words: Words; readonly why: Why } | null = null;
      // Said by its own status line above the terminal, once.
      const skip = () => setSkipped(true);
      ws.addEventListener("open", () => {
        opened = true;
        handlers.current.onPhase({ kind: "live" });
        toFrame({ t: "focus" });
      });
      ws.addEventListener("message", (e) => {
        if (e.data instanceof ArrayBuffer) {
          const bytes = new Uint8Array(e.data);
          if (backlog.current.take(bytes)) toFrame({ t: "out", data: bytes });
          else {
            toFrame({ t: "reset" });
            toFrame({ t: "out", data: backlog.current.cut() });
            skip();
          }
          return;
        }
        if (typeof e.data !== "string") return;
        const c = readControl(e.data);
        if (c === null) return;
        if (c.t === "ended") ended = { words: endedWords(c.why, c.status), why: c.why };
        else if (c.t === "skipped") {
          toFrame({ t: "reset" });
          skip();
        } else if (c.t === "replay") toFrame({ t: "reset" });
      });
      ws.addEventListener("close", (e) => {
        socket.current = null;
        toFrame({ t: "ended" });
        if (!opened && !retried) {
          void connect(rows, cols, true);
          return;
        }
        const c = closeWords(e.code, e.reason);
        const words = ended?.words ?? c.words;
        if (words === null) return;
        handlers.current.onPhase({ kind: "ended", words, why: ended?.why ?? c.why });
        handlers.current.onSaid(`Terminal ${n}: ${words.title}`);
      });
    },
    [session, toFrame, n],
  );

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.source !== frame.current?.contentWindow || e.origin !== "null") return;
      const m = readFromFrame(e.data);
      if (m === null) return;
      switch (m.t) {
        case "ready":
          theme();
          if (!started.current) {
            started.current = true;
            void connect(m.rows, m.cols, false);
          }
          return;
        case "themed":
          setThemed(true);
          return;
        case "in": {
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
          if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(JSON.stringify({ t: "resize", rows: m.rows, cols: m.cols }));
          return;
        case "title":
          handlers.current.onTitle(m.text);
          return;
        case "link":
          handlers.current.onLink(m.url);
          return;
        case "drawn":
          backlog.current.drawn(m.bytes);
          return;
        case "copy":
          // Only just after the person's own key in the frame, which activates this page too.
          if (m.text !== "" && navigator.userActivation?.isActive === true) void navigator.clipboard.writeText(m.text).then(() => handlers.current.onSaid("Copied."));
          return;
        case "leave":
          if (m.back) box.current?.closest("[role=tabpanel]")?.querySelector<HTMLElement>("ul[aria-label=Terminals] [aria-current=true]")?.focus();
          else box.current?.querySelector<HTMLElement>("[data-after-terminal]")?.focus();
          return;
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [connect, send, theme]);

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

  // Closed on purpose when the pane goes: the shell ends.
  useEffect(() => () => socket.current?.close(CLOSE_NORMAL), []);

  const over = phase.kind === "ended" || phase.kind === "failed";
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
      {skipped ? (
        // The console's words, set apart from anything the shell prints.
        <p role="status" className="mx-4 mb-2 rounded-md border border-warning/60 bg-warning/5 px-3 py-1.5 text-meta text-foreground lg:mx-6">
          Some output was skipped: the terminal shows the latest.
        </p>
      ) : null}
      <iframe ref={frame} title={`Terminal ${n}`} sandbox="allow-scripts" src="/frame/terminal" className={cn("min-h-0 w-full flex-1 border-0 bg-background", themed ? "" : "invisible", phase.kind === "failed" ? "hidden" : "", over ? "opacity-70" : "")} />
      {!wide && !over ? (
        <div className="flex shrink-0 gap-1 overflow-x-auto border-t px-2 py-1.5" role="group" aria-label="Keys">
          {PHONE_KEYS.map((k) => (
            <Button
              key={k.label}
              variant="outline"
              size="sm"
              className="h-11 min-w-11 shrink-0"
              onClick={() => {
                send(k.seq);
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
