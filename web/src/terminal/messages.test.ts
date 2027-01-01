import { describe, expect, it } from "vitest";

import { answerShaped, arrowKeys, dropWhileQuiet, MAX_KEYS, MAX_OUTPUT, pieces, readFromFrame, readToFrame, safeLink } from "./messages.ts";

/** What the console and the terminal's frame take from each other: these shapes only, each bounded. */

const colors = { background: "rgb(255, 255, 255)", foreground: "rgb(0, 0, 0)", cursor: "rgb(0, 0, 0)", selection: "rgba(127, 127, 127, 0.35)", ansi: Array.from({ length: 16 }, () => "#1f2328") };

describe("what the console takes from the frame", () => {
  it("takes each shape, bounded", () => {
    expect(readFromFrame({ t: "ready", rows: 24, cols: 80 })).toEqual({ t: "ready", rows: 24, cols: 80 });
    expect(readFromFrame({ t: "in", data: "ls\r", typed: true })).toEqual({ t: "in", data: "ls\r", typed: true });
    expect(readFromFrame({ t: "in", data: "ls\r" })).toEqual({ t: "in", data: "ls\r", typed: false });
    expect(readFromFrame({ t: "themed" })).toEqual({ t: "themed" });
    expect(readFromFrame({ t: "leave", back: true })).toEqual({ t: "leave", back: true });
    expect(readFromFrame({ t: "drawn", bytes: 10, epoch: 3 })).toEqual({ t: "drawn", bytes: 10, epoch: 3 });
    expect(readFromFrame({ t: "drawn", bytes: 10 })).toBeNull();
    expect(readFromFrame({ t: "copied" })).toEqual({ t: "copied" });
  });
  it("refuses a shape it doesn't know, one too large, or one out of bounds", () => {
    expect(readFromFrame({ t: "cookie" })).toBeNull();
    expect(readFromFrame({ t: "in", data: "x".repeat(MAX_KEYS + 1) })).toBeNull();
    expect(readFromFrame({ t: "in", data: "" })).toBeNull();
    expect(readFromFrame({ t: "size", rows: 501, cols: 80 })).toBeNull();
    expect(readFromFrame({ t: "size", rows: 2.5, cols: 80 })).toBeNull();
    expect(readFromFrame({ t: "title", text: "x".repeat(201) })).toBeNull();
    expect(readFromFrame({ t: "leave", back: "yes" })).toBeNull();
    expect(readFromFrame(null)).toBeNull();
    expect(readFromFrame("in")).toBeNull();
  });
});

describe("what the frame takes from the console", () => {
  it("takes output as bytes, bounded, and a theme of plain colours with all 16", () => {
    expect(readToFrame({ t: "out", data: new Uint8Array(3), epoch: 2 })).toEqual({ t: "out", data: new Uint8Array(3), epoch: 2 });
    expect(readToFrame({ t: "out", data: new Uint8Array(3) })).toBeNull();
    expect(readToFrame({ t: "out", data: new Uint8Array(MAX_OUTPUT + 1), epoch: 0 })).toBeNull();
    expect(readToFrame({ t: "out", data: "text", epoch: 0 })).toBeNull();
    expect(readToFrame({ t: "key", name: "up" })).toEqual({ t: "key", name: "up" });
    expect(readToFrame({ t: "key", name: "\u001b[A" })).toBeNull();
    expect(readToFrame({ t: "theme", colors, fontSize: 13 })?.t).toBe("theme");
    expect(readToFrame({ t: "theme", colors: { ...colors, ansi: colors.ansi.slice(1) }, fontSize: 13 })).toBeNull();
    expect(readToFrame({ t: "theme", colors: { ...colors, background: "url(x)" }, fontSize: 13 })).toBeNull();
  });
});

describe("a link the shell printed", () => {
  it("opens only as http or https", () => {
    expect(safeLink("https://example.com/a")).toBe("https://example.com/a");
    expect(safeLink("javascript:alert(1)")).toBeNull();
    expect(safeLink("file:///etc/passwd")).toBeNull();
    expect(safeLink("not a url")).toBeNull();
  });
});

describe("keys the frame sends", () => {
  it("sends an arrow as the program asked: ESC O once application cursor keys are on, else ESC [", () => {
    expect(arrowKeys("up", false)).toBe("\u001b[A");
    expect(arrowKeys("up", true)).toBe("\u001bOA");
    expect(arrowKeys("left", true)).toBe("\u001bOD");
    expect(arrowKeys("right", false)).toBe("\u001b[C");
  });
  it("sends a paste of any length whole, in pieces, never splitting a surrogate pair", () => {
    const paste = `\u001b[200~${"a".repeat(MAX_KEYS - 1)}😀${"b".repeat(MAX_KEYS)}\u001b[201~`;
    const ps = pieces(paste);
    expect(ps.join("")).toBe(paste);
    for (const p of ps) {
      expect(p.length).toBeLessThanOrEqual(MAX_KEYS);
      expect(readFromFrame({ t: "in", data: p })).not.toBeNull();
      const last = p.charCodeAt(p.length - 1);
      expect(last >= 0xd800 && last <= 0xdbff, "a piece ends inside a pair").toBe(false);
    }
    expect(pieces("ls\r")).toEqual(["ls\r"]);
  });
});

describe("what is dropped while the terminal draws output again", () => {
  const E = "\u001b";
  it("is each answer xterm gives, untagged", () => {
    for (const a of [`${E}[12;40R`, `${E}[?12;40R`, `${E}[?1;2c`, `${E}[?6c`, `${E}[>0;276;0c`, `${E}[0n`, `${E}[?2004;1$y`, `${E}[20;2$y`, `${E}[8;24;80t`, `${E}[4;480;640t`, `${E}[6;17;8t`, `${E}]11;rgb:1818/1818/1b1b${E}\\`, `${E}]4;1;rgb:ffff/0000/0000\u0007`, `${E}P1$r0;1m${E}\\`]) {
      expect(answerShaped(a), JSON.stringify(a)).toBe(true);
      expect(dropWhileQuiet(a, false), JSON.stringify(a)).toBe(true);
    }
  });
  it("never a person's: text, Enter, arrows, Ctrl+C, a paste, focus; nor Shift+F3 when a key gave it", () => {
    for (const k of ["abc", "\r", `${E}[A`, `${E}OB`, "\u0003", `${E}[200~pasted\r${E}[201~`, `${E}[I`, `${E}[O`, "é", `${E}[1;2R${E}[1;2R`]) {
      expect(dropWhileQuiet(k, false), JSON.stringify(k)).toBe(false);
      expect(dropWhileQuiet(k, true), JSON.stringify(k)).toBe(false);
    }
    // Shift+F3 is shaped like a cursor report: kept because a key gave it.
    expect(answerShaped(`${E}[1;2R`)).toBe(true);
    expect(dropWhileQuiet(`${E}[1;2R`, true)).toBe(false);
    expect(dropWhileQuiet(`${E}[1;2R`, false)).toBe(true);
  });
});
