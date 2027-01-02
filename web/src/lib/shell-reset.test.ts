import { readFileSync } from "node:fs";
import { join } from "node:path";

import { Terminal } from "@xterm/xterm";
import { describe, expect, it } from "vitest";

// `mend shell`'s resets (apps/mend/src/shell.blood), read from the Blood source so they cannot
// drift, written through the real xterm.js the console uses (VS Code's terminal is xterm.js too):
// the last words after them land below what the person's screen held, never over it.

// Vitest runs in web/, beside the Blood sources.
const source = readFileSync(join(process.cwd(), "..", "apps", "mend", "src", "shell.blood"), "utf8");

/** A Blood string constant's value: `\u{..}` escapes, and `$NAME` of another constant. */
const constant = (name: string): string => {
  const m = source.match(new RegExp(`pub const ${name}: str = "((?:[^"\\\\]|\\\\.)*)"`));
  if (m === null) throw new Error(`${name} is not in shell.blood`);
  const raw = m[1] ?? "";
  return raw
    .replace(/\$([A-Z_]+)/g, (_, other: string) => constant(other))
    .replace(/\\u\{([0-9a-fA-F]+)\}/g, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)));
};

const E = "\u001b";
const RESET = constant("TERM_RESET");
const CLEAR = constant("REPLAY_CLEAR");

/** What the screen shows after `bytes`, line by line, and where the cursor is. */
const screen = (bytes: string): Promise<{ lines: string[]; row: number; type: string }> =>
  new Promise((done) => {
    const t = new Terminal({ rows: 10, cols: 60, allowProposedApi: true });
    t.write(bytes, () => {
      const b = t.buffer.active;
      const lines: string[] = [];
      for (let i = 0; i < 10; i += 1) lines.push(b.getLine(i)?.translateToString(true) ?? "");
      done({ lines, row: b.cursorY, type: b.type });
      t.dispose();
    });
  });

const before = "line1\r\nline2\r\nline3\r\nagent@mend$ exit\r\n";
const after = "\r\nmend: detached from 0123\r\n$ ";
const fullScreen = `${E}[?1049h${E}[?25l${E}[HFULL SCREEN`;

describe("mend shell's reset in xterm.js", () => {
  it("is read from shell.blood, and saves the cursor before anything else", () => {
    expect(RESET.startsWith(`${E}7`)).toBe(true);
    expect(RESET).toContain(`${E}[?1049l`);
    expect(CLEAR).toBe(`${RESET}${E}[H${E}[2J`);
  });

  it("after a plain shell, writes the last words below what was on the screen", async () => {
    const s = await screen(before + RESET + after);
    expect(s.lines.slice(0, 4)).toEqual(["line1", "line2", "line3", "agent@mend$ exit"]);
    expect(s.lines.indexOf("mend: detached from 0123")).toBeGreaterThan(3);
    expect(s.type).toBe("normal");
  });

  it("without the cursor saved first, the same reset writes over the top of the screen", async () => {
    const s = await screen(before + RESET.slice(2) + after);
    expect(s.lines[1]).toBe("mend: detached from 0123");
  });

  it("after a full-screen program, leaves its screen and gives the person's back as it was", async () => {
    const s = await screen(before + fullScreen + RESET + after);
    expect(s.type).toBe("normal");
    expect(s.lines.slice(0, 4)).toEqual(["line1", "line2", "line3", "agent@mend$ exit"]);
    expect(s.lines.join("\n")).not.toContain("FULL SCREEN");
    expect(s.lines.indexOf("mend: detached from 0123")).toBeGreaterThan(3);
  });

  it("before a replay, clears the screen and puts the cursor home, out of a full-screen program's screen", async () => {
    const s = await screen(before + fullScreen + CLEAR + "replayed");
    expect(s.type).toBe("normal");
    expect(s.row).toBe(0);
    expect(s.lines[0]).toBe("replayed");
    expect(s.lines.slice(1).every((l) => l === "")).toBe(true);
  });
});
