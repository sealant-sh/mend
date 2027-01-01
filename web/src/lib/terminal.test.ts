import { describe, expect, it } from "vitest";

import { ANSI_DARK, ANSI_LIGHT, ansiFor, Backlog, closeWords, contrast, endedWords, KEEP_TAIL, MAX_WAITING, readControl } from "./terminal.ts";

describe("the terminal's colours", () => {
  // The console's backgrounds, and near them: a page a shade off white or black reads the same.
  const light = ["#ffffff", "#fafafa", "#f4f4f5"];
  const dark = ["#09090b", "#18181b", "#1f1f23"];
  it("reads each of the 16 ANSI colours at 4.5:1 or more on its background", () => {
    for (const bg of light) for (const [i, c] of ANSI_LIGHT.entries()) expect(contrast(c, bg), `light ${i} ${c} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    for (const bg of dark) for (const [i, c] of ANSI_DARK.entries()) expect(contrast(c, bg), `dark ${i} ${c} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    expect(ANSI_LIGHT).toHaveLength(16);
    expect(ANSI_DARK).toHaveLength(16);
  });
  it("takes the palette of the background's lightness", () => {
    expect(ansiFor("rgb(255, 255, 255)")).toBe(ANSI_LIGHT);
    expect(ansiFor("rgb(24, 24, 27)")).toBe(ANSI_DARK);
  });
});

describe("how a terminal ended, in words", () => {
  it("says a shell's status when it wasn't 0", () => {
    expect(endedWords("exit", 0).title).toBe("The shell exited.");
    expect(endedWords("exit", 3).title).toBe("The shell exited with status 3.");
    expect(closeWords(4000, "3").words?.title).toBe("The shell exited with status 3.");
    expect(closeWords(4002, "").words?.title).toBe("The workspace stopped, so its terminals closed.");
    expect(closeWords(1000, "").words).toBeNull();
    expect(closeWords(1006, "").words?.title).toBe("The connection to the terminal dropped.");
  });
  it("reads the server's control frames it knows, and leaves a newer one alone", () => {
    expect(readControl('{"t":"ended","why":"exit","status":2}')).toEqual({ t: "ended", why: "exit", status: 2 });
    expect(readControl('{"t":"skipped","bytes":10}')).toEqual({ t: "skipped", bytes: 10 });
    expect(readControl('{"t":"newer"}')).toBeNull();
    expect(readControl("not json")).toBeNull();
  });
});

describe("output the frame hasn't drawn", () => {
  it("is bounded: past the most, what waits is cut to the latest kept", () => {
    const b = new Backlog();
    const piece = new Uint8Array(1 << 20).fill(65);
    let cut = false;
    for (let i = 0; i < 9 && !cut; i++) cut = !b.take(piece);
    expect(cut).toBe(true);
    const tail = b.cut();
    expect(tail.length).toBe(KEEP_TAIL);
    expect(b.pending).toBe(KEEP_TAIL);
    b.drawn(KEEP_TAIL);
    expect(b.pending).toBe(0);
    expect(MAX_WAITING).toBe(8 * 1024 * 1024);
  });
});
