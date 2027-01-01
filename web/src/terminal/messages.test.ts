import { describe, expect, it } from "vitest";

import { MAX_KEYS, MAX_OUTPUT, readFromFrame, readToFrame, safeLink } from "./messages.ts";

/** What the console and the terminal's frame take from each other: these shapes only, each bounded. */

const colors = { background: "rgb(255, 255, 255)", foreground: "rgb(0, 0, 0)", cursor: "rgb(0, 0, 0)", selection: "rgba(127, 127, 127, 0.35)", ansi: Array.from({ length: 16 }, () => "#1f2328") };

describe("what the console takes from the frame", () => {
  it("takes each shape, bounded", () => {
    expect(readFromFrame({ t: "ready", rows: 24, cols: 80 })).toEqual({ t: "ready", rows: 24, cols: 80 });
    expect(readFromFrame({ t: "in", data: "ls\r" })).toEqual({ t: "in", data: "ls\r" });
    expect(readFromFrame({ t: "themed" })).toEqual({ t: "themed" });
    expect(readFromFrame({ t: "leave", back: true })).toEqual({ t: "leave", back: true });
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
    expect(readToFrame({ t: "out", data: new Uint8Array(3) })?.t).toBe("out");
    expect(readToFrame({ t: "out", data: new Uint8Array(MAX_OUTPUT + 1) })).toBeNull();
    expect(readToFrame({ t: "out", data: "text" })).toBeNull();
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
