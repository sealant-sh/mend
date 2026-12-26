import { useState, type ReactNode } from "react";
import { Pressable, TextInput, View } from "react-native";

import { Panel, PanelRow } from "@/components/panel";
import { UiText, useTextScale } from "@/components/typography";
import { fontFamilies, radius, useEvidenceTheme } from "@/theme/evidence";

export function Actions({ children }: { children: ReactNode }) {
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
      {children}
    </View>
  );
}

export function Row({ title, meta, open }: { title: string; meta?: string; open: () => void }) {
  return (
    <Pressable accessibilityRole="button" onPress={open}>
      <PanelRow style={{ gap: 4, minHeight: 48, justifyContent: "center" }}>
        <UiText weight="semibold" size={15} tone="accent">
          {title}
        </UiText>
        {meta ? <UiText tone="muted">{meta}</UiText> : null}
      </PanelRow>
    </Pressable>
  );
}

export function Field({
  label,
  value,
  change,
  multiline = false,
  limit = 240,
}: {
  label: string;
  value: string;
  change: (s: string) => void;
  multiline?: boolean;
  limit?: number;
}) {
  const { colors } = useEvidenceTheme();
  const scale = useTextScale();
  return (
    <View style={{ gap: 6 }}>
      <UiText weight="medium">{label}</UiText>
      <TextInput
        accessibilityLabel={label}
        value={value}
        onChangeText={change}
        maxLength={limit}
        multiline={multiline}
        style={{
          color: colors.ink,
          fontFamily: fontFamilies.sans.regular,
          fontSize: 15 * scale,
          backgroundColor: colors.panel,
          borderColor: colors.rule,
          borderWidth: 1,
          borderRadius: radius.xl,
          padding: 12,
          minHeight: multiline ? 96 : 46,
          textAlignVertical: multiline ? "top" : "center",
        }}
      />
    </View>
  );
}

export function Choice({
  label,
  selected,
  toggle,
}: {
  label: string;
  selected: boolean;
  toggle: () => void;
}) {
  const { colors } = useEvidenceTheme();
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked: selected }}
      onPress={toggle}
      style={{
        minHeight: 44,
        justifyContent: "center",
        paddingHorizontal: 12,
        borderRadius: radius.xl,
        backgroundColor: selected ? colors.wash : colors.panel,
      }}
    >
      <UiText weight="medium" tone={selected ? "accent" : "ink2"}>
        {selected ? "✓ " : ""}
        {label}
      </UiText>
    </Pressable>
  );
}

export function Options<T extends string>({
  label,
  values,
  value,
  change,
  labelOf = (v) => v,
}: {
  label: string;
  values: readonly T[];
  value: T;
  change: (s: T) => void;
  /** What a value says; the value itself unless given. */
  labelOf?: (v: T) => string;
}) {
  return (
    <View style={{ gap: 6 }}>
      <UiText weight="medium">{label}</UiText>
      <Actions>
        {values.map((v) => (
          <Choice key={v} label={labelOf(v)} selected={value === v} toggle={() => change(v)} />
        ))}
      </Actions>
    </View>
  );
}

export function Links({
  label,
  items,
  selected,
  change,
  single = false,
}: {
  label: string;
  items: readonly { id: string; name: string }[];
  selected: readonly string[];
  change: (ids: string[]) => void;
  single?: boolean;
}) {
  const [search, find] = useState("");
  if (!items.length) return null;
  const filtered = items.filter((i) => i.name.toLowerCase().includes(search.trim().toLowerCase()));
  const visible = filtered.slice(0, 10);
  const extra = filtered.length - visible.length;
  return (
    <View style={{ gap: 6 }}>
      <UiText weight="medium">{label}</UiText>
      {items.length > 10 || search ? (
        <Field label={"Search " + label.toLowerCase()} value={search} change={find} />
      ) : null}
      {selected.some((id) => !visible.some((i) => i.id === id)) ? (
        <UiText tone="muted">
          Selected ·{" "}
          {items
            .filter((i) => selected.includes(i.id))
            .map((i) => i.name)
            .join(", ")}
        </UiText>
      ) : null}
      {extra > 0 ? <UiText tone="muted">{extra} more. Search to narrow the list.</UiText> : null}
      <Panel>
        {visible.map((i) => (
          <Choice
            key={i.id}
            label={i.name}
            selected={selected.includes(i.id)}
            toggle={() =>
              change(
                selected.includes(i.id)
                  ? selected.filter((v) => v !== i.id)
                  : single
                    ? [i.id]
                    : [...selected, i.id],
              )
            }
          />
        ))}
      </Panel>
    </View>
  );
}
