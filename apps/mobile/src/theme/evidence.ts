// The phone keeps Evidence Review’s typography, spacing and original colors.
// Custom palettes share Sheet’s colors.

import type { EvidenceColors, EvidenceScheme } from "@mend/ui-old/tokens";
import { evidenceColors, shadows } from "@mend/ui-old/tokens";
import { PALETTE_STATUS, PALETTES, type Palette, type PaletteColors } from "@mend/ui/lib/palettes";
import { useSyncExternalStore } from "react";
import { Appearance } from "react-native";

import { useDisplayColors } from "@/data/preferences";

export { fontFamilies, radius, spacing, typeScale } from "@mend/ui-old/tokens";
export type { EvidenceColors, EvidenceScheme };

export type EvidenceShadows = { readonly [K in keyof (typeof shadows)["light"]]: string };

export interface EvidenceTheme {
  readonly scheme: EvidenceScheme;
  readonly colors: EvidenceColors;
  readonly shadow: EvidenceShadows;
}

/** Adapt the shared palette to the phone's Evidence Review tokens once per variant. */
function phoneColors(scheme: EvidenceScheme, colors: PaletteColors | null): EvidenceColors {
  const base = evidenceColors[scheme];
  if (colors === null) return base;
  const status = PALETTE_STATUS[scheme];
  return {
    ...base,
    canvas: colors.canvas,
    bg: colors.sheet,
    panel: colors.card,
    sunken: colors.fill,
    wash: colors.selection,
    ink: colors.ink,
    ink2: colors.secondary,
    muted: colors.quiet,
    label: colors.quiet,
    faint: colors.quiet,
    rule: colors.input,
    softRule: colors.border,
    faintRule: colors.border,
    accent: colors.accent,
    accentForeground: scheme === "dark" ? colors.canvas : colors.card,
    red: status.destructive,
    redText: status.destructive,
    green: status.success,
    amberText: status.warning,
  };
}

const palettes = new Map(
  PALETTES.map(
    ({ value, light, dark }) =>
      [value, { light: phoneColors("light", light), dark: phoneColors("dark", dark) }] as const,
  ),
);

export function paletteColors(value: Palette, scheme: EvidenceScheme): EvidenceColors {
  return palettes.get(value)?.[scheme] ?? evidenceColors[scheme];
}

function subscribe(onChange: () => void): () => void {
  const subscription = Appearance.addChangeListener(onChange);
  return () => subscription.remove();
}

function getScheme(): EvidenceScheme {
  return Appearance.getColorScheme() === "dark" ? "dark" : "light";
}

// useSyncExternalStore rather than RN's useColorScheme: on the statically
// rendered web build the latter keeps the server's "light" snapshot after
// hydration; this re-reads the real scheme on client mount. The user's
// Settings override wins over the OS scheme when one is set.
export function useEvidenceTheme(): EvidenceTheme {
  const os = useSyncExternalStore<EvidenceScheme>(subscribe, getScheme, () => "light");
  const { theme, palette } = useDisplayColors();
  const scheme = theme === "system" ? os : theme;
  return { scheme, colors: paletteColors(palette, scheme), shadow: shadows[scheme] };
}
