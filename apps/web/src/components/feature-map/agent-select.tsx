import { FEATURE_MAP_HARNESSES, type FeatureMapHarness } from "@mend/domain/workbench";
import { NativeSelect } from "@mend/ui/components/ui/native-select";
import type { ComponentProps } from "react";

import { agentOf } from "#/lib/new-session";

const isFeatureMapHarness = (value: string): value is FeatureMapHarness =>
  FEATURE_MAP_HARNESSES.some((harness) => harness === value);

/**
 * The agent a feature map session runs on (Generate, the architecture scan, a workflow's
 * sessions): every agent that runs as a conversation with Mend's MCP tools, by the composer's
 * names.
 */
export function FeatureMapAgentSelect({
  value,
  choose,
  ...props
}: Omit<ComponentProps<typeof NativeSelect>, "value" | "onChange" | "children"> & {
  readonly value: FeatureMapHarness;
  readonly choose: (harness: FeatureMapHarness) => void;
}) {
  return (
    <NativeSelect
      {...props}
      value={value}
      onChange={(event) => {
        if (isFeatureMapHarness(event.target.value)) choose(event.target.value);
      }}
    >
      {FEATURE_MAP_HARNESSES.map((harness) => (
        <option key={harness} value={harness}>
          {agentOf(harness).label}
        </option>
      ))}
    </NativeSelect>
  );
}
