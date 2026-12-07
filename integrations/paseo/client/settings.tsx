import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  ExternalLink,
  Loading,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
} from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { Text } from "react-native";

import { harnessOptions, harnessToRun, mendHarnessesRpc, mendSettings } from "../shared/settings";

/** The plugin's settings: which agent a new Mend session runs. */
export function MendSettings({ theme }: PluginSurfaceProps) {
  const settings = useSettings(mendSettings);
  const listHarnesses = useRpc(mendHarnessesRpc);
  const harnesses = useQuery({
    queryKey: ["mend", "harnesses"],
    queryFn: () => listHarnesses({}),
  });
  if (settings.status === "loading" || harnesses.isPending) return <Loading />;
  const failure =
    settings.status === "error"
      ? settings.error
      : settings.status === "invalid"
        ? "These settings could not be read"
        : harnesses.isError
          ? harnesses.error.message
          : harnesses.data.kind === "failed"
            ? harnesses.data.message
            : null;
  if (failure !== null || settings.status !== "ready" || harnesses.data?.kind !== "listed")
    return <Text style={{ color: theme.colors.statusDanger }}>{failure}</Text>;
  const { values, revision } = settings;
  const { list } = harnesses.data;
  return (
    <SettingsSection title="New sessions">
      <SettingsCard>
        <SettingsSelect
          label="Agent"
          hint="The agent a new Mend session runs in its workspace: the ones Mend runs as a conversation. A session already started keeps its own."
          value={harnessToRun(values.harness, list)}
          options={harnessOptions(list)}
          disabled={settings.saving}
          error={settings.saveError ?? null}
          onValueChange={(harness) => {
            if (list.harnesses.includes(harness))
              void settings.save({ ...values, harness }, revision);
          }}
        />
        <SettingsRow
          label="Sign-in"
          hint="Mend agents and this plugin use the mend CLI's login on the machine Paseo's daemon runs on."
        >
          <ExternalLink href="https://docs.mend.run/integrations/acp/#mend-in-paseo">
            <Text style={{ color: theme.colors.accent }}>Mend in Paseo</Text>
          </ExternalLink>
        </SettingsRow>
      </SettingsCard>
    </SettingsSection>
  );
}
