// Settings — the machine this app steers. Pairing is the path: the machine
// shows a code, this phone claims it and keeps the token it gets back. The
// hand-typed bearer token lives on under Advanced. Plus how the app reads:
// colors on the account and text size on this phone.

import { PALETTES } from "@mend/ui/lib/palettes";
import { useRouter } from "expo-router";
import { type ReactNode, useState } from "react";
import { Pressable, StyleSheet, Switch, TextInput, View } from "react-native";

import { EvButton } from "@/components/button";
import { Panel } from "@/components/panel";
import { Screen, ScreenHeader } from "@/components/screen";
import { StatusWord } from "@/components/status";
import { MonoText, UiText } from "@/components/typography";
import { useAccountAppearance } from "@/data/account-appearance";
import { useMessageSettings, useSetMessageSettings } from "@/data/message-settings";
import {
  type NotificationSettingsDto,
  useNotificationSettings,
  useSetNotificationSettings,
} from "@/data/notification-settings";
import { checkConnection, type ConnectionCheck } from "@/data/pairing-client";
import { clearConfig, registerPush, saveConfig } from "@/data/pairing-config";
import { serverUrlOf } from "@/data/pairing-key";
import { usePairing } from "@/data/pairing-scope";
import type { ThemePreference } from "@/data/preferences";
import { setDisplayPreferences, TEXT_SCALES, useDisplayPreferences } from "@/data/preferences";
import { useSecretFiles } from "@/data/secret-files";
import { paletteColors, radius, useEvidenceTheme } from "@/theme/evidence";

function Segmented<T extends string | number>({
  label,
  value,
  options,
  preview,
  onChange,
}: {
  readonly label: string;
  readonly value: T;
  readonly options: ReadonlyArray<{ readonly value: T; readonly label: string }>;
  readonly preview?: (value: T) => ReactNode;
  readonly onChange: (next: T) => void;
}) {
  const { colors } = useEvidenceTheme();
  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel={label}
      style={{ flexDirection: "row", flexWrap: preview ? "wrap" : "nowrap", gap: 6 }}
    >
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <Pressable
            key={String(option.value)}
            accessibilityRole="radio"
            accessibilityLabel={option.label}
            aria-checked={selected}
            onPress={() => onChange(option.value)}
            style={{
              flexGrow: 1,
              flexBasis: preview ? "30%" : 0,
              alignItems: "center",
              minHeight: 44,
              justifyContent: "center",
              gap: 5,
              paddingVertical: 8,
              borderRadius: radius.lg,
              borderWidth: 1,
              borderColor: selected ? colors.accent : colors.rule,
              backgroundColor: selected ? colors.wash : undefined,
            }}
          >
            {preview?.(option.value)}
            <UiText size={13} weight="medium" tone={selected ? "accent" : "ink2"}>
              {preview && selected ? "✓ " : ""}
              {option.label}
            </UiText>
          </Pressable>
        );
      })}
    </View>
  );
}

/** The switches, in the order a person reads them; each hint says what it covers. */
const NOTIFICATION_SWITCHES: ReadonlyArray<{
  readonly key: keyof NotificationSettingsDto;
  readonly label: string;
  readonly hint: string;
}> = [
  {
    key: "turnFinished",
    label: "Turn finished",
    hint: "the agent answered · the session completed",
  },
  { key: "needsInput", label: "Needs your input", hint: "a question or an approval waits on you" },
  { key: "failed", label: "Failed", hint: "a turn or the session failed" },
  {
    key: "slackSessions",
    label: "Sessions started from Slack",
    hint: "off · the thread already says it; failures still push",
  },
];

/** What this account hears about, per kind. Every phone of the account shares it. */
function NotificationSwitches() {
  const { colors } = useEvidenceTheme();
  const settings = useNotificationSettings(true);
  const save = useSetNotificationSettings();
  if (settings.data === undefined) {
    return settings.isError ? (
      <View style={{ gap: 8 }}>
        <MonoText tone="danger">notification settings · could not be read</MonoText>
        <MonoText size={11} tone="ink2">
          {settings.error.message}
        </MonoText>
        <View style={{ flexDirection: "row" }}>
          <EvButton
            size="sm"
            variant="outline"
            label={settings.isFetching ? "retrying…" : "Retry"}
            disabled={settings.isFetching}
            onPress={() => void settings.refetch()}
          />
        </View>
      </View>
    ) : (
      <MonoText tone="faint">reading notification settings</MonoText>
    );
  }
  const current = settings.data;
  return (
    <View>
      {NOTIFICATION_SWITCHES.map((row, index) => (
        <View
          key={row.key}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 12,
            paddingVertical: 10,
            borderTopWidth: index === 0 ? 0 : StyleSheet.hairlineWidth,
            borderTopColor: colors.faintRule,
          }}
        >
          <View style={{ flex: 1, gap: 2 }}>
            <UiText>{row.label}</UiText>
            <MonoText size={11} tone="faint">
              {row.hint}
            </MonoText>
          </View>
          <Switch
            value={current[row.key]}
            onValueChange={(on) => save.mutate({ ...current, [row.key]: on })}
            trackColor={{ false: colors.rule, true: colors.accent }}
            ios_backgroundColor={colors.rule}
            accessibilityLabel={row.label}
          />
        </View>
      ))}
      {save.isError && (
        <MonoText size={11} tone="danger">
          not saved · {save.error.message}
        </MonoText>
      )}
      <MonoText size={11} tone="faint">
        A push about the session on screen stays silent.
      </MonoText>
    </View>
  );
}

/** Where Send puts a message while the person's own turn runs. Every client of the account follows it. */
function MessageSwitch() {
  const settings = useMessageSettings(true);
  const save = useSetMessageSettings();
  const { colors } = useEvidenceTheme();
  if (settings.data === undefined) {
    return settings.isError ? (
      <View style={{ gap: 8 }}>
        <MonoText tone="danger">message settings · could not be read</MonoText>
        <MonoText size={11} tone="ink2">
          {settings.error.message}
        </MonoText>
        <View style={{ flexDirection: "row" }}>
          <EvButton
            size="sm"
            variant="outline"
            label={settings.isFetching ? "retrying…" : "Retry"}
            disabled={settings.isFetching}
            onPress={() => void settings.refetch()}
          />
        </View>
      </View>
    ) : (
      <MonoText tone="faint">reading message settings</MonoText>
    );
  }
  return (
    <View style={{ gap: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <View style={{ flex: 1, gap: 2 }}>
          <UiText>Send steers the running turn</UiText>
          <MonoText size={11} tone="faint">
            on · Send adds your message to your own running turn · off · Send starts your next turn
          </MonoText>
        </View>
        <Switch
          value={settings.data.sendSteersRunningTurn}
          onValueChange={(on) => save.mutate({ sendSteersRunningTurn: on })}
          trackColor={{ false: colors.rule, true: colors.accent }}
          ios_backgroundColor={colors.rule}
          accessibilityLabel="Send steers the running turn"
        />
      </View>
      {save.isError && (
        <MonoText size={11} tone="danger">
          not saved · {save.error.message}
        </MonoText>
      )}
      <MonoText size={11} tone="faint">
        Another person&apos;s turn is never steered.
      </MonoText>
    </View>
  );
}

const sizeOf = (bytes: number) => (bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`);

/**
 * The account's secret files (docs/adr/0010), by path and size. A list only: the content never
 * comes back from the server, and adding one takes a file, which the CLI or the web app reads.
 */
function SecretFilesList() {
  const { colors } = useEvidenceTheme();
  const files = useSecretFiles(true);
  if (files.data === undefined) {
    return files.isError ? (
      <MonoText tone="danger">secret files · could not be read</MonoText>
    ) : (
      <MonoText tone="faint">reading secret files</MonoText>
    );
  }
  if (files.data.files.length === 0) {
    return <MonoText tone="faint">none kept · mend secrets add {"<path>"} keeps one</MonoText>;
  }
  return (
    <View>
      {files.data.files.map((file, index) => (
        <View
          key={file.id}
          style={{
            paddingVertical: 8,
            gap: 2,
            borderTopWidth: index === 0 ? 0 : StyleSheet.hairlineWidth,
            borderTopColor: colors.faintRule,
          }}
        >
          <MonoText>~/{file.path}</MonoText>
          <MonoText size={11} tone="faint">
            {sizeOf(file.bytes)} · {file.updatedAt.slice(0, 10)}
          </MonoText>
        </View>
      ))}
    </View>
  );
}

export default function SettingsScreen() {
  const { colors, scheme } = useEvidenceTheme();
  const router = useRouter();
  const display = useDisplayPreferences();
  const appearance = useAccountAppearance();
  const { config } = usePairing();
  // The stored config is the truth; a draft only exists once something is
  // typed under Advanced. No effect, no copy that goes stale on save.
  const [draft, setDraft] = useState<{ readonly url: string; readonly token: string } | null>(null);
  const handTyped = config.deviceName === null && config.pairedAt === null;
  const [advanced, setAdvanced] = useState(handTyped && config.url !== "");
  const [push, setPush] = useState<
    | { readonly state: "idle" }
    | { readonly state: "registering" }
    | { readonly state: "registered" }
    | { readonly state: "unavailable"; readonly reason: string }
  >({ state: "idle" });
  const [check, setCheck] = useState<
    { readonly state: "idle" } | { readonly state: "testing" } | ConnectionCheck
  >({ state: "idle" });

  const url = draft?.url ?? config.url;
  const token = draft?.token ?? config.token;
  const typed = { url: serverUrlOf(url), token: token.trim() };
  const saved = typed.url === config.url && typed.token === config.token;
  const paired = config.url !== "" && config.token !== "";

  const testConnection = async () => {
    setCheck({ state: "testing" });
    setCheck(await checkConnection({ url, token }));
  };

  const inputStyle = {
    borderWidth: 1,
    borderColor: colors.rule,
    borderRadius: radius.lg,
    paddingHorizontal: 12,
    paddingVertical: 10,
    color: colors.ink,
    fontSize: 14,
  };

  const pairedLine = handTyped
    ? "token entered by hand"
    : `${config.deviceName ?? "this device"}${
        config.pairedAt === null ? "" : ` · paired ${config.pairedAt.slice(0, 10)}`
      }`;

  return (
    <Screen topInset>
      <ScreenHeader
        eyebrow="mend"
        title="Settings"
        meta={paired ? "paired · one connection" : "not paired"}
      />
      {paired ? (
        <Panel>
          <View style={{ padding: 16, gap: 12 }}>
            <UiText weight="medium">This phone is paired</UiText>
            <MonoText>{config.url}</MonoText>
            <MonoText tone="faint">{pairedLine}</MonoText>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
              <EvButton
                variant="outline"
                label={check.state === "testing" ? "Testing…" : "Test connection"}
                onPress={() => void testConnection()}
                style={{ flex: 1 }}
              />
              {check.state === "ok" && <StatusWord tone="observed" word="connected" />}
              {check.state === "bad" && <StatusWord tone="breakage" word="failed" />}
            </View>
            {(check.state === "ok" || check.state === "bad") && <MonoText>{check.detail}</MonoText>}
            <View style={{ flexDirection: "row", gap: 12 }}>
              <EvButton
                variant="outline"
                label="Pair another machine"
                onPress={() => router.push("/pair")}
                style={{ flex: 1 }}
              />
              <EvButton variant="ghost" label="Unpair" onPress={() => void clearConfig()} />
            </View>
            <MonoText tone="faint">
              Unpair clears the URL and token on this phone and asks the machine to stop notifying
              it. The machine keeps the device until you revoke it there — Settings → Devices.
            </MonoText>
          </View>
        </Panel>
      ) : (
        <Panel>
          <View style={{ padding: 16, gap: 12 }}>
            <UiText weight="medium">Not paired</UiText>
            <UiText>
              On the machine running Mend, open Settings → Devices and show the pairing code. Scan
              it here and this phone gets its own token.
            </UiText>
            <MonoText tone="faint">no server · no token</MonoText>
            <EvButton label="Pair with your machine" onPress={() => router.push("/pair")} />
          </View>
        </Panel>
      )}
      <Panel>
        <Pressable
          onPress={() => setAdvanced(!advanced)}
          style={{
            padding: 16,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <UiText weight="medium">Advanced</UiText>
          <MonoText tone="faint">{advanced ? "hide" : "server url · bearer token"}</MonoText>
        </Pressable>
        {advanced && (
          <View
            style={{
              paddingHorizontal: 16,
              paddingBottom: 16,
              paddingTop: 12,
              gap: 12,
              borderTopWidth: StyleSheet.hairlineWidth,
              borderTopColor: colors.faintRule,
            }}
          >
            <MonoText tone="faint">
              legacy path — the CLI bearer token (MEND_TOKEN), typed by hand. Pairing replaces it.
            </MonoText>
            <UiText>Server URL (one this phone can reach)</UiText>
            <TextInput
              value={url}
              onChangeText={(next) => setDraft({ url: next, token })}
              placeholder="https://mend.example.com"
              autoCapitalize="none"
              autoCorrect={false}
              style={inputStyle}
            />
            <UiText>Bearer token</UiText>
            <TextInput
              value={token}
              onChangeText={(next) => setDraft({ url, token: next })}
              placeholder="token"
              autoCapitalize="none"
              autoCorrect={false}
              secureTextEntry
              style={inputStyle}
            />
            <EvButton
              variant="outline"
              label={saved ? "Saved" : "Save"}
              disabled={saved}
              onPress={() => {
                setDraft(null);
                void saveConfig({ ...typed, deviceName: null, pairedAt: null });
              }}
            />
            <MonoText tone="faint">
              Sessions, terminal, and review all ride this one connection.
            </MonoText>
          </View>
        )}
      </Panel>
      <Panel>
        <View style={{ padding: 16, gap: 12 }}>
          <UiText>Theme</UiText>
          <Segmented<ThemePreference>
            label="Theme"
            value={appearance.theme}
            options={[
              { value: "system", label: "System" },
              { value: "light", label: "Light" },
              { value: "dark", label: "Dark" },
            ]}
            onChange={appearance.setTheme}
          />
          <UiText>Color palette</UiText>
          <Segmented
            label="Color palette"
            value={appearance.palette}
            options={PALETTES}
            onChange={appearance.setPalette}
            preview={(value) => {
              const sample = paletteColors(value, scheme);
              return (
                <View
                  style={{
                    width: "85%",
                    padding: 4,
                    paddingLeft: 18,
                    backgroundColor: sample.canvas,
                    borderRadius: radius.md,
                  }}
                >
                  <View
                    style={{
                      backgroundColor: sample.panel,
                      padding: 5,
                      gap: 3,
                      borderRadius: radius.sm,
                    }}
                  >
                    <View style={{ height: 4, width: "65%", backgroundColor: sample.ink }} />
                    <View style={{ height: 2, backgroundColor: sample.muted }} />
                    <View
                      style={{
                        height: 5,
                        width: "35%",
                        alignSelf: "flex-end",
                        backgroundColor: sample.accent,
                      }}
                    />
                  </View>
                </View>
              );
            }}
          />
          <UiText size={13} tone="muted">
            {appearance.status}
          </UiText>
          <UiText>Text size on this phone</UiText>
          <Segmented<number>
            label="Text size"
            value={display.textScale}
            options={TEXT_SCALES.map(({ label, value }) => ({ label, value }))}
            onChange={(textScale) => setDisplayPreferences({ textScale })}
          />
          <MonoText>
            Everything scales with this — conversation, terminal, review. This line previews it.
          </MonoText>
        </View>
      </Panel>
      <Panel>
        <View style={{ padding: 16, gap: 12 }}>
          <UiText>
            Notifications — a push when a turn finishes, a session waits on you, or fails
          </UiText>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
            <EvButton
              variant="outline"
              label={
                push.state === "registering"
                  ? "Registering…"
                  : push.state === "registered"
                    ? "Registered"
                    : "Enable notifications"
              }
              onPress={() => {
                setPush({ state: "registering" });
                void registerPush(config).then((result) =>
                  setPush(
                    result.state === "registered"
                      ? { state: "registered" }
                      : { state: "unavailable", reason: result.reason },
                  ),
                );
              }}
              style={{ flex: 1 }}
            />
            {push.state === "registered" && <StatusWord tone="observed" word="registered" />}
            {push.state === "unavailable" && <StatusWord tone="breakage" word="unavailable" />}
          </View>
          {push.state === "unavailable" && <MonoText>{push.reason}</MonoText>}
          {paired && <NotificationSwitches />}
        </View>
      </Panel>
      {paired && (
        <Panel>
          <View style={{ padding: 16, gap: 12 }}>
            <UiText>Messages</UiText>
            <MessageSwitch />
          </View>
        </Panel>
      )}
      {paired && (
        <Panel>
          <View style={{ padding: 16, gap: 12 }}>
            <UiText>Secret files · written into every session you launch, never captured</UiText>
            <SecretFilesList />
          </View>
        </Panel>
      )}
    </Screen>
  );
}
