import { NativeSelect, NativeSelectOption } from "@mend/ui/components/ui/native-select";
import { Switch } from "@mend/ui/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@mend/ui/components/ui/toggle-group";
import { PALETTES } from "@mend/ui/lib/palettes";
import { Check } from "lucide-react";

import { useAccountAppearance } from "#/lib/account-appearance";
import {
  paletteStyle,
  TERMINAL_FACES,
  TERMINAL_SIZES,
  terminalFamily,
  terminalFont,
  TEXT_SIZES,
  textSize,
} from "#/lib/appearance";
import { type ThemePreference } from "#/lib/theme";
import { showFeatureMap } from "#/lib/ui-prefs";

import { SettingRow, SettingSection } from "./setting-row.tsx";
import { SettingsPage } from "./settings-page.tsx";

const THEMES: ReadonlyArray<{ readonly value: ThemePreference; readonly label: string }> = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

export function AppearancePage() {
  const {
    theme,
    palette: colors,
    setTheme,
    setPalette,
    saving,
    unavailable,
  } = useAccountAppearance();
  const size = textSize.use();
  const font = terminalFont.use();
  const featureMap = showFeatureMap.use();
  return (
    <SettingsPage
      page="a-appearance"
      intro="Your theme and palette follow you across browsers, the desktop app and paired phones."
      banner={unavailable ? <p role="alert">Couldn’t load your saved appearance.</p> : null}
    >
      <SettingSection
        title="Colors"
        action={
          saving ? (
            <span role="status" className="text-meta text-muted-foreground">
              Saving…
            </span>
          ) : null
        }
      >
        <SettingRow
          layout="stack"
          label="Theme"
          description="System follows each device’s light or dark setting."
          control={<Segmented label="Theme" value={theme} choices={THEMES} onChange={setTheme} />}
        />
        <SettingRow
          layout="stack"
          label="Color palette"
          description="Each palette has a light and a dark version. T3 has a black sidebar and a near-black page in dark mode."
          control={
            <ToggleGroup
              aria-label="Color palette"
              value={[colors]}
              onValueChange={(next) => {
                const picked = PALETTES.find(({ value }) => value === next[0]);
                if (picked) setPalette(picked.value);
              }}
              className="grid w-96 max-w-full grid-cols-3 xl:grid-cols-4"
            >
              {PALETTES.map(({ value, label }) => (
                <ToggleGroupItem
                  key={value}
                  value={value}
                  className="h-auto flex-col gap-1.5 border border-input p-1 text-row aria-pressed:border-ring aria-pressed:bg-transparent aria-pressed:ring-1 aria-pressed:ring-ring"
                >
                  <span
                    aria-hidden
                    data-palette={value}
                    style={paletteStyle(value)}
                    className="flex h-10 w-full items-start gap-1 rounded-md bg-canvas p-1"
                  >
                    <span className="mt-1 h-1 w-1/5 rounded-xs bg-muted-foreground" />
                    <span className="flex h-full flex-1 flex-col gap-1 rounded-sm bg-background p-1.5">
                      <span className="h-1 w-2/3 rounded-xs bg-foreground" />
                      <span className="h-0.5 rounded-xs bg-muted-foreground" />
                      <span className="mt-auto h-1.5 w-1/3 self-end rounded-xs bg-primary" />
                    </span>
                  </span>
                  <span className="flex items-center gap-1">
                    {colors === value && <Check aria-hidden className="size-3.5 text-info" />}
                    {label}
                  </span>
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          }
        />
      </SettingSection>
      <SettingSection
        title="This device"
        description="Text size and terminal font stay on this device."
      >
        <SettingRow
          layout="stack"
          label="Text size"
          description="The size of text across Mend in this browser."
          control={
            <Segmented
              label="Text size"
              value={size}
              choices={TEXT_SIZES}
              onChange={textSize.set}
            />
          }
        />

        <SettingRow
          layout="stack"
          className="max-lg:items-stretch"
          label="Terminal font"
          labelFor="terminal-font"
          description="The font for terminals in your sessions. If this browser doesn't have it, Mend uses Geist Mono."
          note={
            <p
              aria-hidden
              style={{ fontFamily: terminalFamily(font), fontSize: `${font.size}px` }}
              className="mt-2 truncate rounded-lg bg-muted px-3 py-2.5 text-foreground"
            >
              <span className="text-muted-foreground">~/checkout-api $ </span>pnpm vitest run
              payments
            </p>
          }
          control={
            <NativeSelect
              id="terminal-font"
              value={font.face}
              onChange={(event) => terminalFont.set({ ...font, face: event.target.value })}
              size="field"
              className="w-56 max-lg:w-full"
            >
              {TERMINAL_FACES.map((face) => (
                <NativeSelectOption key={face.id} value={face.id}>
                  {face.label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          }
        />
        <SettingRow
          layout="stack"
          label="Terminal font size"
          labelFor="terminal-font-size"
          description="Text size in terminals, separate from the rest of Mend."
          control={
            <NativeSelect
              id="terminal-font-size"
              value={String(font.size)}
              onChange={(event) => terminalFont.set({ ...font, size: Number(event.target.value) })}
              size="field"
              className="w-28 max-lg:w-full"
            >
              {TERMINAL_SIZES.map((option) => (
                <NativeSelectOption key={option} value={String(option)}>
                  {option} px
                </NativeSelectOption>
              ))}
            </NativeSelect>
          }
        />
      </SettingSection>
      <SettingSection
        title="Experimental"
        description="Optional views still in progress, kept on this browser."
      >
        <SettingRow
          label="Feature map"
          labelFor="show-feature-map"
          description="Show Feature map in the sidebar and on projects, and group change sessions in the inbox. Off by default so the session inbox stays the normal mode."
          control={
            <Switch
              id="show-feature-map"
              checked={featureMap}
              onCheckedChange={showFeatureMap.set}
            />
          }
        />
      </SettingSection>
    </SettingsPage>
  );
}

/**
 * A choice of a few, side by side (the frames' segmented control): the kit's ToggleGroup, one
 * value always picked.
 */
function Segmented<T extends string>({
  label,
  value,
  choices,
  onChange,
}: {
  readonly label: string;
  readonly value: T;
  readonly choices: ReadonlyArray<{ readonly value: T; readonly label: string }>;
  readonly onChange: (value: T) => void;
}) {
  return (
    <ToggleGroup
      aria-label={label}
      value={[value]}
      onValueChange={(next: ReadonlyArray<unknown>) => {
        const picked = choices.find((choice) => choice.value === next[0]);
        if (picked !== undefined) onChange(picked.value);
      }}
      spacing={0.5}
      className="rounded-lg bg-muted p-0.5 max-lg:grid max-lg:w-full max-lg:grid-cols-3"
    >
      {choices.map((choice) => (
        <ToggleGroupItem
          key={choice.value}
          value={choice.value}
          className="h-8 rounded-md px-3.5 text-row text-muted-foreground hover:bg-transparent aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:shadow-[0_0_0_1px_var(--color-input)] max-lg:h-10 max-lg:text-lead"
        >
          {choice.label}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}
