import "@xterm/xterm/css/xterm.css";
import "./frame.css";

import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";

import { arrowKeys, type FromFrame, MAX_COPY, MAX_TITLE, MAX_URL, pieces, readToFrame } from "./messages.ts";

/**
 * The terminal's frame (docs/blood-terminals.md, "The console"): xterm.js in a document of its own,
 * sandboxed with no origin, under a policy of its own. It draws what the console sends it and says
 * what the person did: keys, its size, a title, a link clicked, what it drew, a copy, leaving. It
 * never holds the socket, the ticket or anything of the person's: a hole in the emulator reaches
 * no cookie, no storage and no API.
 */

const parent = window.parent;
// An opaque frame can't name its own origin, but its address is the console's.
const consoleOrigin = new URL(window.location.href).origin;
const post = (m: FromFrame) => parent.postMessage(m, consoleOrigin);

const element = document.getElementById("terminal");
if (element === null) throw new Error("the terminal's frame has no #terminal");

const term = new Terminal({
  screenReaderMode: true,
  cursorBlink: true,
  scrollback: 5_000,
  fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
  // A link the shell prints (OSC 8) is only reported: the console shows its address and opens it.
  linkHandler: { activate: (_event, uri) => post({ t: "link", url: uri.slice(0, MAX_URL) }), allowNonHttpProtocols: false },
});
const fit = new FitAddon();
term.loadAddon(fit);
term.open(element);

/** Fitted to the frame, unless it has no size: a terminal the console hides keeps its own. */
const fitted = () => {
  if (element.clientWidth > 0 && element.clientHeight > 0) fit.fit();
};
fitted();

// Whether a person's key, paste, input or composition event is under way: xterm gives what it
// reads from one inside the event's own handlers, as answers to questions in the output it gives
// while it parses. Cleared on the next turn (a microtask would clear it before xterm's listener).
let under = false;
let clear: ReturnType<typeof setTimeout> | undefined;
for (const type of ["keydown", "keypress", "paste", "beforeinput", "input", "compositionstart", "compositionupdate", "compositionend"]) {
  window.addEventListener(
    type,
    () => {
      under = true;
      clearTimeout(clear);
      clear = setTimeout(() => {
        under = false;
      }, 0);
    },
    true,
  );
}

// Keys, and a paste of any length, in pieces the console takes whole.
const typed = (d: string) => {
  for (const data of pieces(d)) post({ t: "in", data, typed: under });
};
term.onData(typed);
term.onBinary(typed);
term.onTitleChange((s) => post({ t: "title", text: s.slice(0, MAX_TITLE) }));
term.onResize(({ rows, cols }) => post({ t: "size", rows, cols }));
new ResizeObserver(fitted).observe(element);

// Esc, then Tab with nothing typed between them within a second, leaves the terminal (Tab alone is
// the shell's), as Esc then Shift+Tab goes back: no keyboard is trapped here. Copy goes through
// the browser's own copy, on the person's key: Ctrl+Shift+C, or ⌘C.
let escapeAt = 0;
term.attachCustomKeyEventHandler((e) => {
  if (e.type !== "keydown") return true;
  if (isCopy(e)) return false;
  if (e.key === "Tab" && escapeAt !== 0 && Date.now() - escapeAt < 1_000) {
    escapeAt = 0;
    post({ t: "leave", back: e.shiftKey });
    e.preventDefault();
    return false;
  }
  escapeAt = e.key === "Escape" ? Date.now() : 0;
  return true;
});

/** Ctrl+Shift+C, or ⌘C: the terminal's copy, which Ctrl+C alone isn't (that's the shell's interrupt). */
function isCopy(e: KeyboardEvent): boolean {
  return (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "c") || (e.metaKey && !e.ctrlKey && e.key.toLowerCase() === "c");
}

// Copy is taken at the document, wherever focus is in the frame: a selection made with the mouse
// may leave focus on the screen reader's rows rather than the emulator's input. The frame copies
// itself, on the person's key, with the browser's own copy, which needs no https; where that is
// refused, the console tries with the selection, and says so if it can't.
let copying: string | null = null;
document.addEventListener(
  "copy",
  (e) => {
    if (copying === null || e.clipboardData === null) return;
    e.clipboardData.setData("text/plain", copying);
    e.preventDefault();
    e.stopImmediatePropagation();
  },
  true,
);
document.addEventListener(
  "keydown",
  (e) => {
    if (!isCopy(e) || !term.hasSelection()) return;
    e.preventDefault();
    e.stopPropagation();
    const text = term.getSelection().slice(0, MAX_COPY);
    copying = text;
    let done = false;
    try {
      done = document.execCommand("copy");
    } catch {
      done = false;
    } finally {
      copying = null;
    }
    post(done ? { t: "copied" } : { t: "copy", text });
  },
  true,
);

window.addEventListener("message", (e) => {
  if (e.source !== parent || e.origin !== consoleOrigin) return;
  const m = readToFrame(e.data);
  if (m === null) return;
  switch (m.t) {
    case "out": {
      const { length } = m.data;
      const { epoch } = m;
      term.write(m.data, () => post({ t: "drawn", bytes: length, epoch }));
      return;
    }
    case "reset":
      // In its turn, after what came before it: a reset() now would leave that to be drawn after.
      term.write("\u001bc");
      return;
    case "key":
      // A press on the console's row of keys: a person's.
      for (const data of pieces(arrowKeys(m.name, term.modes.applicationCursorKeysMode))) post({ t: "in", data, typed: true });
      return;
    case "ended":
      term.options.disableStdin = true;
      term.options.cursorBlink = false;
      return;
    case "theme": {
      // The 16 ANSI colours by their names, black to bright white (the message holds exactly 16).
      const names = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white", "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite"] as const;
      const ansi = Object.fromEntries(names.map((name, i) => [name, m.colors.ansi[i] ?? m.colors.foreground]));
      term.options.theme = { ...ansi, background: m.colors.background, foreground: m.colors.foreground, cursor: m.colors.cursor, cursorAccent: m.colors.background, selectionBackground: m.colors.selection };
      term.options.fontSize = m.fontSize;
      // The page behind the terminal too, so no edge of another colour shows around it.
      document.documentElement.style.background = m.colors.background;
      document.body.style.background = m.colors.background;
      fitted();
      post({ t: "themed" });
      return;
    }
    case "focus":
      term.focus();
      return;
  }
});

post({ t: "ready", rows: term.rows, cols: term.cols });
