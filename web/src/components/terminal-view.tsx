import { InlineAlert } from "@mend/ui/components/banner";
import { Button } from "@mend/ui/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@mend/ui/components/ui/dialog";
import { cn } from "@mend/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { PlusIcon, SquareTerminalIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { listTerminals } from "#/api/routes.ts";
import { since } from "#/lib/time.ts";
import { askTicket, Backlog, canClose, CLOSE_NORMAL, closeWords, endedWords, INPUT_MAX, PER_SESSION, PROTOCOL, readControl, socketUrl, TICKET_OFFER } from "#/lib/terminal.ts";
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
  return { background: rgbOf(s.backgroundColor), foreground: fg, cursor: fg, selection: "rgba(127, 127, 127, 0.35)" };
};

type Phase = { readonly kind: "opening" } | { readonly kind: "live" } | { readonly kind: "ended"; readonly words: Words } | { readonly kind: "failed"; readonly words: Words };

interface Pane {
  readonly key: number;
  readonly title: string;
  readonly phase: Phase;
}

export function TerminalView({ session, working, onConversation }: { readonly session: string; readonly working: boolean; readonly onConversation: () => void }) {
  const [panes, setPanes] = useState<ReadonlyArray<Pane>>([]);
  const [shown, setShown] = useState<number | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [said, setSaid] = useState("");
  const next = useRef(1);
  const wide = useWide();
  const others = useQuery({ queryKey: ["terminals", session], queryFn: async () => {
    const r = await listTerminals(session);
    if (!r.ok) throw r.failure;
    return r.data;
  }, refetchInterval: 15_000 });

  const open = () => {
    const key = next.current;
    next.current += 1;
    setPanes((p) => [...p, { key, title: "", phase: { kind: "opening" } }]);
    setShown(key);
  };
  const update = useCallback((key: number, change: (p: Pane) => Pane) => setPanes((ps) => ps.map((p) => (p.key === key ? change(p) : p))), []);
  const remove = (key: number) => {
    setPanes((ps) => {
      const left = ps.filter((p) => p.key !== key);
      setShown(left.at(-1)?.key ?? null);
      return left;
    });
  };
  const live = panes.filter((p) => p.phase.kind === "opening" || p.phase.kind === "live").length;
  const detached = (others.data?.terminals ?? []).filter((t) => !t.attached);

  return (
    <div className="flex h-full min-h-0 flex-col">
      {panes.length === 0 ? (
        <Intro working={working} onOpen={open} detached={detached.length} />
      ) : (
        <>
          <div role="tablist" aria-label="Terminals" className="flex shrink-0 items-center gap-1 border-b px-3 lg:px-4">
            {panes.map((p, i) => (
              <div key={p.key} className={cn("-mb-px flex items-center border-b-2", shown === p.key ? "border-foreground" : "border-transparent")}>
                <button type="button" role="tab" aria-selected={shown === p.key} onClick={() => setShown(p.key)} className={cn("flex h-9 items-center gap-1.5 px-2 text-row outline-none focus-visible:ring-3 focus-visible:ring-ring/50 max-lg:h-11", shown === p.key ? "font-medium text-foreground" : "text-foreground-2 hover:text-foreground")}>
                  <SquareTerminalIcon aria-hidden className="size-3.5" />
                  <span className="max-w-40 truncate">
                    Terminal {i + 1}
                    {p.title === "" ? "" : ` · ${p.title}`}
                  </span>
                  {p.phase.kind === "ended" || p.phase.kind === "failed" ? <span className="text-foreground-2">(closed)</span> : null}
                </button>
                <button type="button" aria-label={`Close terminal ${i + 1}`} onClick={() => remove(p.key)} className="grid size-7 place-items-center rounded-md text-foreground-2 outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 max-lg:size-11">
                  <XIcon aria-hidden className="size-3.5" />
                </button>
              </div>
            ))}
            <Button variant="ghost" size="sm" className="ml-1 max-lg:h-11" disabled={live >= PER_SESSION} onClick={open}>
              <PlusIcon aria-hidden />
              New terminal
            </Button>
          </div>
          {working ? (
            <p className="shrink-0 border-b bg-warning/5 px-4 py-2 text-meta text-foreground lg:px-6">The agent is working in this workspace: what you change goes into its checkpoint.</p>
          ) : null}
          <div className="relative min-h-0 flex-1">
            {panes.map((p) => (
              <TerminalPane key={p.key} session={session} visible={shown === p.key} phase={p.phase} onPhase={(phase) => update(p.key, (x) => ({ ...x, phase }))} onTitle={(title) => update(p.key, (x) => ({ ...x, title }))} onLink={setLink} onSaid={setSaid} onNew={open} onConversation={onConversation} wide={wide} />
            ))}
          </div>
          <p className="shrink-0 px-4 pt-1.5 pb-2 text-meta text-foreground-2 max-lg:hidden lg:px-6">
            Esc then Tab leaves the terminal · {isMac() ? "⌘C copies, ⌘V pastes" : "Ctrl+Shift+C copies, Ctrl+Shift+V pastes"} · Type no password of your own here: the agent can read it.
          </p>
        </>
      )}
      {detached.length === 0 || panes.length === 0 ? null : <Detached session={session} terminals={detached} />}
      <p role="status" className="sr-only">
        {said}
      </p>
      <LinkDialog url={link} onClose={() => setLink(null)} />
    </div>
  );
}

/** Before any terminal: what one is, and the three things to know where it opens. */
function Intro({ working, onOpen, detached }: { readonly working: boolean; readonly onOpen: () => void; readonly detached: number }) {
  return (
    <div className="mx-auto grid w-full max-w-settings content-start gap-4 px-4 pt-6 pb-8 lg:px-6">
      <div className="grid gap-3 rounded-xl border bg-card px-4 py-4">
        <h2 className="text-row font-semibold text-foreground">A shell in this session's workspace</h2>
        <p className="text-row text-foreground-2">It opens in the repository, as the agent's user, with the project's variables.</p>
        <ul className="grid list-disc gap-1.5 pl-5 text-row text-foreground">
          <li>The agent runs as the same user and can read what you type here: type no password or token of your own.</li>
          <li>What you run isn't kept. The repository's files are.</li>
          <li>Your changes show in Change once the next turn ends, or when you land.</li>
        </ul>
        {working ? <p className="text-meta text-foreground">The agent is working in this workspace now: what you change goes into its checkpoint.</p> : null}
        <div>
          <Button className="max-lg:h-11" onClick={onOpen}>
            <SquareTerminalIcon aria-hidden />
            Open a terminal
          </Button>
        </div>
        {detached > 0 ? <p className="text-meta text-foreground-2">{detached === 1 ? "A terminal of yours is still running without a window." : `${detached} terminals of yours are still running without a window.`}</p> : null}
      </div>
    </div>
  );
}

/** Terminals of the session still running with no window on them (docs/blood-terminals.md, 3a). */
function Detached({ terminals }: { readonly session: string; readonly terminals: ReadonlyArray<{ readonly terminal: string; readonly opened_at: string; readonly last_key_at?: string }> }) {
  return (
    <section aria-label="Terminals running without a window" className="shrink-0 border-t px-4 py-2 lg:px-6">
      <p className="text-meta font-medium text-foreground-2">Still running without a window</p>
      <ul className="grid gap-1">
        {terminals.map((t) => (
          <li key={t.terminal} className="flex flex-wrap items-center gap-x-3 text-meta text-foreground-2">
            <span>
              Opened {since(t.opened_at)}
              {t.last_key_at === undefined || t.last_key_at === "" ? ", nothing typed yet" : `, last typed in ${since(t.last_key_at)}`}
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

/** The keys a phone's keyboard lacks, as the shell reads them. */
const PHONE_KEYS: ReadonlyArray<{ readonly label: string; readonly name: string; readonly seq: string }> = [
  { label: "Esc", name: "Escape", seq: "\u001b" },
  { label: "Tab", name: "Tab", seq: "\t" },
  { label: "←", name: "Left", seq: "\u001b[D" },
  { label: "↑", name: "Up", seq: "\u001b[A" },
  { label: "↓", name: "Down", seq: "\u001b[B" },
  { label: "→", name: "Right", seq: "\u001b[C" },
];

/** One terminal: its frame, its socket, and what ends it. */
function TerminalPane({ session, visible, phase, onPhase, onTitle, onLink, onSaid, onNew, onConversation, wide }: { readonly session: string; readonly visible: boolean; readonly phase: Phase; readonly onPhase: (p: Phase) => void; readonly onTitle: (t: string) => void; readonly onLink: (url: string) => void; readonly onSaid: (s: string) => void; readonly onNew: () => void; readonly onConversation: () => void; readonly wide: boolean }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const socket = useRef<WebSocket | null>(null);
  const backlog = useRef(new Backlog());
  const ctrl = useRef(false);
  const [ctrlOn, setCtrlOn] = useState(false);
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

  // The socket, opened once the frame says its size: a ticket asked first, one more asked once if
  // the socket closes before it opens (a server started again forgets its tickets).
  const connect = useCallback(
    async (rows: number, cols: number, retried: boolean) => {
      const t = await askTicket(session, rows, cols, null);
      if (!t.ok) {
        handlers.current.onPhase({ kind: "failed", words: t.words });
        return;
      }
      const ws = new WebSocket(socketUrl(session), [PROTOCOL, `${TICKET_OFFER}${t.ticket.ticket}`]);
      ws.binaryType = "arraybuffer";
      socket.current = ws;
      let opened = false;
      let ended: Words | null = null;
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
            handlers.current.onSaid("Some output was skipped: the terminal shows the latest.");
          }
          return;
        }
        if (typeof e.data !== "string") return;
        const c = readControl(e.data);
        if (c === null) return;
        if (c.t === "ended") ended = endedWords(c.why, c.status);
        else if (c.t === "skipped") {
          toFrame({ t: "reset" });
          handlers.current.onSaid("Some output was skipped: the terminal shows the latest.");
        } else if (c.t === "replay") toFrame({ t: "reset" });
      });
      ws.addEventListener("close", (e) => {
        socket.current = null;
        toFrame({ t: "ended" });
        if (!opened && !retried) {
          void connect(rows, cols, true);
          return;
        }
        const w = ended ?? closeWords(e.code, e.reason).words;
        if (w === null) return;
        handlers.current.onPhase({ kind: "ended", words: w });
        handlers.current.onSaid(w.title);
      });
    },
    [session, toFrame],
  );

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.source !== frame.current?.contentWindow || e.origin !== "null") return;
      const m = readFromFrame(e.data);
      if (m === null) return;
      switch (m.t) {
        case "ready":
          if (box.current !== null) toFrame({ t: "theme", colors: colorsOf(box.current), fontSize: 13 });
          if (!started.current) {
            started.current = true;
            void connect(m.rows, m.cols, false);
          }
          return;
        case "in": {
          let data = m.data;
          // Ctrl from the phone's row: the next key typed, as its control character.
          if (ctrl.current && data.length === 1) {
            const code = data.toUpperCase().charCodeAt(0);
            if (code >= 64 && code <= 95) data = String.fromCharCode(code - 64);
            ctrl.current = false;
            setCtrlOn(false);
          }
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
          if (m.back) box.current?.closest("[role=tabpanel]")?.querySelector<HTMLElement>("[role=tab][aria-selected=true]")?.focus();
          else (box.current?.parentElement?.parentElement?.querySelector<HTMLElement>("[data-after-terminal]") ?? null)?.focus();
          return;
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [connect, send, toFrame]);

  // Light or dark changed (the person's setting, or the system's): the terminal follows.
  useEffect(() => {
    const again = () => {
      if (box.current !== null) toFrame({ t: "theme", colors: colorsOf(box.current), fontSize: 13 });
    };
    const classes = new MutationObserver(again);
    classes.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    const scheme = window.matchMedia("(prefers-color-scheme: dark)");
    scheme.addEventListener("change", again);
    return () => {
      classes.disconnect();
      scheme.removeEventListener("change", again);
    };
  }, [toFrame]);

  // Closed on purpose when the pane goes: the shell ends.
  useEffect(() => () => socket.current?.close(CLOSE_NORMAL), []);

  const over = phase.kind === "ended" || phase.kind === "failed";
  return (
    <div ref={box} className={cn("absolute inset-0 flex flex-col bg-background text-foreground", visible ? "" : "invisible")} aria-hidden={!visible}>
      {phase.kind === "opening" ? <p className="px-4 pt-3 text-row text-foreground-2 lg:px-6">Opening the terminal…</p> : null}
      {over ? (
        <div className="px-4 pt-3 lg:px-6">
          <InlineAlert tone="info" title={phase.words.title}>
            {phase.words.detail}
            <span className="mt-2 flex flex-wrap gap-2">
              <Button variant="outline" size="sm" className="max-lg:h-11" onClick={onNew}>
                Open a new terminal
              </Button>
              {phase.kind === "failed" && phase.words.title.startsWith("The workspace isn't running") ? (
                <Button variant="ghost" size="sm" className="max-lg:h-11" onClick={onConversation}>
                  Go to the conversation
                </Button>
              ) : null}
            </span>
          </InlineAlert>
        </div>
      ) : null}
      <iframe ref={frame} title="Terminal" sandbox="allow-scripts" src="/frame/terminal" className={cn("min-h-0 w-full flex-1 border-0", phase.kind === "failed" ? "hidden" : "", over ? "opacity-70" : "")} />
      {!wide && !over ? (
        <div className="flex shrink-0 gap-1 overflow-x-auto border-t px-2 py-1.5" role="group" aria-label="Keys">
          {PHONE_KEYS.map((k) => (
            <Button
              key={k.name}
              variant="outline"
              size="sm"
              className="h-11 min-w-11"
              aria-label={k.name}
              onClick={() => {
                send(k.seq);
                toFrame({ t: "focus" });
              }}
            >
              {k.label}
            </Button>
          ))}
          <Button
            variant={ctrlOn ? "default" : "outline"}
            size="sm"
            className="h-11 min-w-11"
            aria-pressed={ctrlOn}
            onClick={() => {
              ctrl.current = !ctrl.current;
              setCtrlOn(ctrl.current);
              toFrame({ t: "focus" });
            }}
          >
            Ctrl
          </Button>
        </div>
      ) : null}
      <span data-after-terminal tabIndex={-1} className="sr-only">
        After the terminal
      </span>
    </div>
  );
}
