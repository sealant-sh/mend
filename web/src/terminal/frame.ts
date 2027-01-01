import "@xterm/xterm/css/xterm.css";
import "./frame.css";

import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";

import { type FromFrame, MAX_COPY, MAX_KEYS, MAX_TITLE, MAX_URL, readToFrame } from "./messages.ts";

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
fit.fit();

term.onData((d) => post({ t: "in", data: d.slice(0, MAX_KEYS) }));
term.onBinary((d) => post({ t: "in", data: d.slice(0, MAX_KEYS) }));
term.onTitleChange((s) => post({ t: "title", text: s.slice(0, MAX_TITLE) }));
term.onResize(({ rows, cols }) => post({ t: "size", rows, cols }));
new ResizeObserver(() => fit.fit()).observe(element);

// Esc, then Tab with nothing typed between them within a second, leaves the terminal (Tab alone is
// the shell's), as Esc then Shift+Tab goes back: no keyboard is trapped here. Copy goes through
// the console, which may write the clipboard and this frame may not: Ctrl+Shift+C, or ⌘C.
let escapeAt = 0;
term.attachCustomKeyEventHandler((e) => {
  if (e.type !== "keydown") return true;
  const copy = (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "c") || (e.metaKey && !e.ctrlKey && e.key.toLowerCase() === "c");
  if (copy) {
    post({ t: "copy", text: term.getSelection().slice(0, MAX_COPY) });
    e.preventDefault();
    return false;
  }
  if (e.key === "Tab" && escapeAt !== 0 && Date.now() - escapeAt < 1_000) {
    escapeAt = 0;
    post({ t: "leave", back: e.shiftKey });
    e.preventDefault();
    return false;
  }
  escapeAt = e.key === "Escape" ? Date.now() : 0;
  return true;
});

window.addEventListener("message", (e) => {
  if (e.source !== parent || e.origin !== consoleOrigin) return;
  const m = readToFrame(e.data);
  if (m === null) return;
  switch (m.t) {
    case "out": {
      const n = m.data.length;
      term.write(m.data, () => post({ t: "drawn", bytes: n }));
      return;
    }
    case "reset":
      term.reset();
      return;
    case "ended":
      term.options.disableStdin = true;
      term.options.cursorBlink = false;
      return;
    case "theme":
      term.options.theme = { background: m.colors.background, foreground: m.colors.foreground, cursor: m.colors.cursor, selectionBackground: m.colors.selection };
      term.options.fontSize = m.fontSize;
      fit.fit();
      return;
    case "focus":
      term.focus();
      return;
  }
});

post({ t: "ready", rows: term.rows, cols: term.cols });
