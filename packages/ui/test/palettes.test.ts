import { describe, expect, it } from "vitest";

import { PALETTE_STATUS, PALETTES, parsePalette } from "../src/lib/palettes.ts";

// WCAG relative luminance of an sRGB hex color.
function luminance(hex: string): number {
  function linear(offset: number) {
    const channel = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }
  return 0.2126 * linear(1) + 0.7152 * linear(3) + 0.0722 * linear(5);
}

describe("color palettes", () => {
  it("recognizes each stored choice and falls back to the original colors", () => {
    expect(parsePalette(undefined)).toBe("default");
    expect(parsePalette("dark")).toBe("default");
    for (const { value } of PALETTES) expect(parsePalette(value)).toBe(value);
  });

  for (const palette of PALETTES) {
    if (palette.value === "default") continue;
    for (const mode of ["light", "dark"] as const) {
      it(`${palette.label} keeps normal text readable on ${mode} surfaces`, () => {
        const { canvas, sheet, card, fill, selection, ink, secondary, quiet, accent } =
          palette[mode];
        const text = { ink, secondary, quiet, accent, ...PALETTE_STATUS[mode] };
        for (const [role, color] of Object.entries(text)) {
          for (const [surface, background] of Object.entries({
            canvas,
            sheet,
            card,
            fill,
            selection,
          })) {
            const a = luminance(color);
            const b = luminance(background);
            const contrast = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
            expect(contrast, `${role} on ${surface}`).toBeGreaterThanOrEqual(4.5);
          }
        }
      });
    }
  }
});
