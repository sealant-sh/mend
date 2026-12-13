import { EFFORT_LEVELS, HarnessModel, type SpeedMode } from "@mend/domain/workbench";

import { arrayField, stringField, objectOf } from "./wire.ts";

// These names can come from a workspace. Never offer an option that looks like a CLI
// flag, terminal control sequence, or unbounded provider text to another picker.
const modelId = (id: string | null) =>
  id !== null && /^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]{0,199}$/.test(id) ? id : null;

const labelOf = (name: string | null, id: string) =>
  name !== null && name.trim() !== "" && name.length <= 120 && !/\p{C}/u.test(name)
    ? name.trim()
    : id;

export const codexModelsFrom = (rows: ReadonlyArray<unknown>): ReadonlyArray<HarnessModel> => {
  const seen = new Map<string, HarnessModel>();
  for (const row of rows) {
    const id = modelId(stringField(row, "model") ?? stringField(row, "id"));
    if (id === null || seen.has(id)) continue;
    const offered = (arrayField(row, "supportedReasoningEfforts") ?? []).map((entry) =>
      stringField(entry, "reasoningEffort"),
    );
    const efforts = EFFORT_LEVELS.filter((level) => offered.includes(level));
    const tiers = (arrayField(row, "serviceTiers") ?? []).map((tier) => stringField(tier, "id"));
    const speeds: Array<SpeedMode> = ["standard"];
    if (tiers.includes("priority") || tiers.includes("fast")) speeds.push("fast");
    if (tiers.includes("ultrafast")) speeds.push("ultrafast");
    seen.set(
      id,
      new HarnessModel({
        id,
        label: labelOf(stringField(row, "displayName"), id),
        isDefault: false,
        efforts: efforts.length === 0 ? null : efforts,
        ...(Array.isArray(objectOf(row)?.["serviceTiers"]) ? { speeds } : {}),
      }),
    );
  }
  return [...seen.values()];
};

// ACP can group its select options. A group's label isn't a model.
export const acpModelsFrom = (options: ReadonlyArray<unknown>): ReadonlyArray<HarnessModel> => {
  const seen = new Map<string, HarnessModel>();
  for (const item of options) {
    const nested = arrayField(item, "options") ?? [];
    for (const row of nested.length > 0 ? nested : [item]) {
      const id = modelId(stringField(row, "value"));
      if (id === null || seen.has(id)) continue;
      seen.set(
        id,
        new HarnessModel({
          id,
          label: labelOf(stringField(row, "name"), id),
          isDefault: false,
          efforts: null,
        }),
      );
    }
  }
  return [...seen.values()];
};
