import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { OptimizedBuffer, RGBA, TextAttributes } from "@opentui/core";
import { describe, expect, it } from "vitest";

import * as theme from "./tui-theme.ts";

/**
 * The TUI inherits the person's terminal theme: its colors are the terminal's own default
 * foreground and background and its sixteen ANSI slots, never a fixed RGB value, so it reads the
 * same way on a light, dark or transparent terminal as the rest of their shell does.
 */

/** A color the terminal resolves from its own theme: a default, or one of the sixteen slots. */
const fromTheTerminal = (color: RGBA): boolean =>
  color.intent === "default" || (color.intent === "indexed" && color.slot < 16);

const isTone = (value: unknown): value is theme.Tone =>
  typeof value === "object" &&
  value !== null &&
  "fg" in value &&
  value.fg instanceof RGBA &&
  "attributes" in value;

describe("tui-theme", () => {
  it("takes every color from the terminal: its defaults and its sixteen ANSI slots", () => {
    let seen = 0;
    for (const [name, value] of Object.entries(theme)) {
      const color = value instanceof RGBA ? value : isTone(value) ? value.fg : null;
      if (color === null) continue;
      seen += 1;
      expect(fromTheTerminal(color), `${name} is ${color.intent} ${color.toString()}`).toBe(true);
    }
    expect(seen).toBeGreaterThan(15);
    for (const slot of Object.values(theme.ANSI)) expect(slot).toBeLessThan(16);
    expect(theme.SELECTION.fg.slot).toBe(theme.ANSI.black);
    expect(theme.SELECTION.bg.slot).toBe(theme.ANSI.white);
    const thumb = theme.SCROLL_STYLE.scrollbarOptions.trackOptions.foregroundColor;
    expect(fromTheTerminal(thumb)).toBe(true);
  });

  it("stands the screen, the panes and the dialogs on the terminal's own background, opaque", () => {
    for (const ground of [theme.CANVAS, theme.PANEL, theme.SURFACE]) {
      expect(ground.equals(theme.BG)).toBe(true);
      expect(ground.intent).toBe("default");
      // Opaque in opentui's buffer: a dialog painted with it hides the pane under it.
      expect(ground.a).toBe(1);
    }
  });

  it("writes text in the terminal's foreground, and quiet text dim rather than grey", () => {
    for (const ink of [theme.INK, theme.INK_2, theme.MUTED]) {
      expect(ink.fg.equals(theme.FG)).toBe(true);
      expect(ink.attributes).toBe(TextAttributes.NONE);
    }
    expect(theme.FAINT.fg.equals(theme.FG)).toBe(true);
    expect(theme.FAINT.attributes).toBe(TextAttributes.DIM);
    expect(theme.SELECTED.fg.equals(theme.FG)).toBe(true);
    expect(theme.SELECTED.attributes).toBe(TextAttributes.BOLD);
    expect(theme.RULE.equals(theme.FG)).toBe(true);
  });

  it("names its hues by palette slot, and sets errors apart from routine deletions", () => {
    expect(theme.ACCENT.fg.slot).toBe(theme.ANSI.blue);
    expect(theme.GREEN.fg.slot).toBe(theme.ANSI.green);
    expect(theme.RED.fg.slot).toBe(theme.ANSI.red);
    expect(theme.ERROR.fg.slot).toBe(theme.ANSI.red);
    expect(theme.ERROR.attributes).toBe(TextAttributes.BOLD);
    expect(theme.RED.attributes).toBe(TextAttributes.NONE);
  });

  it("gives a blank cell the terminal's foreground, and leaves glyphs and lined spaces as drawn", () => {
    const buffer = OptimizedBuffer.create(5, 1, "unicode");
    try {
      const white = RGBA.fromInts(255, 255, 255);
      buffer.setCell(0, 0, " ", white, theme.BG);
      buffer.setCell(1, 0, "x", white, theme.BG);
      buffer.setCell(2, 0, " ", white, theme.BG, TextAttributes.UNDERLINE);
      buffer.setCell(3, 0, " ", theme.GREEN.fg, theme.BG);
      theme.nativeFrame(buffer);
      const { fg } = buffer.buffers;
      const at = (cell: number): RGBA => RGBA.fromArray(fg.subarray(cell * 4, cell * 4 + 4));
      expect(at(0).equals(theme.FG)).toBe(true);
      expect(at(1).equals(white)).toBe(true);
      expect(at(2).equals(white)).toBe(true);
      expect(at(3).equals(theme.GREEN.fg)).toBe(true);
    } finally {
      buffer.destroy();
    }
  });

  it("draws the last column of every row without attributes, so none carries into the next row", () => {
    const buffer = OptimizedBuffer.create(3, 2, "unicode");
    try {
      for (const row of [0, 1]) {
        buffer.setCell(1, row, "a", theme.FG, theme.BG, TextAttributes.DIM);
        buffer.setCell(2, row, "b", theme.FG, theme.BG, TextAttributes.BOLD);
      }
      theme.nativeFrame(buffer);
      const { attributes } = buffer.buffers;
      expect([...attributes]).toEqual([0, TextAttributes.DIM, 0, 0, TextAttributes.DIM, 0]);
    } finally {
      buffer.destroy();
    }
  });
});

describe("the CLI's own source", () => {
  const sources = readdirSync(import.meta.dirname)
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$|test-fixtures\.ts$/.test(file))
    .map((file) => ({ file, text: readFileSync(join(import.meta.dirname, file), "utf8") }));

  it("names no fixed color: no hex literal, no RGB constructor, no 24-bit or 256-color escape", () => {
    const fixed = [
      /["'`]#[0-9a-fA-F]{3,8}["'`]/,
      /RGBA\.(?:fromHex|fromInts|fromValues)\(/,
      // An escape in a string literal; prose may name the codes it avoids.
      /(?:\\x1b|\\u001b|\\033)\[(?:[0-9;]*;)?[34]8;[25];/,
    ];
    for (const { file, text } of sources) {
      for (const pattern of fixed) expect(text, `${file} ${pattern.source}`).not.toMatch(pattern);
    }
  });

  it("colors plain output with standard SGR codes only: attributes, the eight colors and their bright forms", () => {
    const standard = /^(?:[0-9]|2[1-9]|3[0-79]|4[0-79]|9[0-7]|10[0-7])$/;
    let seen = 0;
    for (const { file, text } of sources) {
      for (const [, codes] of text.matchAll(/\bpaint\("([^"]*)"\)/g)) {
        seen += 1;
        for (const code of (codes ?? "").split(";")) expect(code, file).toMatch(standard);
      }
    }
    expect(seen).toBeGreaterThan(0);
  });
});
