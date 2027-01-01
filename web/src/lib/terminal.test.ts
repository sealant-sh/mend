import { describe, expect, it } from "vitest";

import { ANSI_DARK, ANSI_LIGHT, ansiFor, Backlog, closeWords, contrast, endedWords, type Give, MAX_HELD, PIECE, readControl, WINDOW } from "./terminal.ts";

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
    expect(closeWords(4000, "3").words.title).toBe("The shell exited with status 3.");
    expect(closeWords(4002, "").words.title).toBe("The workspace stopped, so its terminals closed.");
    expect(closeWords(1000, "").words.title).toBe("The terminal was closed.");
    expect(closeWords(1006, "").words.title).toBe("The connection to the terminal dropped.");
  });
  it("reads the server's control frames it knows, and leaves a newer one alone", () => {
    expect(readControl('{"t":"ended","why":"exit","status":2}')).toEqual({ t: "ended", why: "exit", status: 2 });
    expect(readControl('{"t":"skipped","bytes":10}')).toEqual({ t: "skipped", bytes: 10 });
    expect(readControl('{"t":"newer"}')).toBeNull();
    expect(readControl("not json")).toBeNull();
  });
});

/**
 * A frame that draws slowly, as xterm does: what it is given waits in order, and each tick it draws
 * a little, saying `drawn` for each piece done with the epoch it came with. A reset waits its turn.
 */
class SlowFrame {
  readonly queue: Array<Give> = [];
  drawnScreen: number[] = [];
  resets = 0;
  constructor(private readonly b: Backlog) {}
  get notDrawn(): number {
    return this.queue.reduce((n, g) => n + (g.t === "out" ? g.data.length : 0), 0);
  }
  give(gs: ReadonlyArray<Give>): void {
    this.queue.push(...gs);
  }
  private credit = 0;
  tick(budget: number): void {
    this.credit += budget;
    for (let g = this.queue[0]; g !== undefined; g = this.queue[0]) {
      if (g.t === "reset") {
        this.queue.shift();
        this.resets += 1;
        this.drawnScreen = [];
        continue;
      }
      if (g.data.length > this.credit) return;
      this.queue.shift();
      this.credit -= g.data.length;
      this.drawnScreen.push(g.data[0] ?? 0);
      this.give(this.b.drawn(g.data.length, g.epoch));
    }
  }
}

describe("output the frame hasn't drawn", () => {
  it("never gives a frame that draws slowly more than its window, however often too much is held", () => {
    const b = new Backlog();
    const f = new SlowFrame(b);
    let overs = 0;
    let most = 0;
    // 64 MiB of a chatty program in 4 KiB messages, drawn a 20th as fast as it comes. Each time too
    // much is held the pane attaches again: a replay of the screen, then live.
    for (let i = 0; i < 16_384; i++) {
      const line = new Uint8Array(4_096).fill(0x61 + (i % 26));
      line[4_095] = 0x0a;
      const r = b.take(line);
      if (r.over) {
        overs += 1;
        expect(r.give).toEqual([]);
        expect(b.holding).toBe(0);
        f.give(b.replay());
        f.give(b.take(new Uint8Array(65_536).fill(0x52)).give);
        b.live();
      }
      f.give(r.give);
      f.tick(205);
      most = Math.max(most, f.notDrawn, b.waiting);
      expect(b.holding).toBeLessThanOrEqual(MAX_HELD);
    }
    expect(overs).toBeGreaterThan(5);
    expect(most).toBeLessThanOrEqual(WINDOW + PIECE);
    // It catches up, and what it shows last is the latest.
    for (let i = 0; i < 10_000 && (f.queue.length > 0 || b.holding > 0); i++) f.tick(1 << 20);
    expect(f.resets).toBe(overs);
    expect(b.waiting).toBe(0);
    expect(b.holding).toBe(0);
    expect(f.drawnScreen.at(-1)).toBe(0x61 + (16_383 % 26));
  });

  it("is quiet from a replay until the frame drew all of it before live, and never else", () => {
    const b = new Backlog();
    const f = new SlowFrame(b);
    expect(b.quiet).toBe(false);
    f.give(b.take(new TextEncoder().encode("a prompt $ ")).give);
    expect(b.quiet).toBe(false);
    f.give(b.replay());
    expect(b.quiet).toBe(true);
    f.give(b.take(new TextEncoder().encode("old prompt \u001b[6n")).give);
    b.live();
    expect(b.quiet).toBe(true);
    f.tick(1 << 20);
    expect(b.quiet).toBe(false);
    // What comes live after it is never quiet, drawn or not.
    f.give(b.take(new Uint8Array(10)).give);
    expect(b.quiet).toBe(false);
    // Too much held is not quiet by itself: the replay that follows is.
    let over = false;
    for (let i = 0; i < 1_000 && !over; i++) over = b.take(new Uint8Array(PIECE).fill(0x0a)).over;
    expect(over).toBe(true);
    expect(b.quiet).toBe(false);
  });
});
