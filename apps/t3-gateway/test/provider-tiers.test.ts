import { expect, it } from "vitest";

import { providersFromMend } from "../src/server-config.ts";

it("offers Ultrafast only on the model reporting it", () => {
  const models = [["standard", "fast", "ultrafast"], ["standard"], undefined].map(
    (speeds, index) => ({
      id: "model-" + index,
      label: "Model " + index,
      efforts: null,
      isDefault: index === 0,
      ...(speeds ? { speeds } : {}),
    }),
  );
  const [provider] = providersFromMend(
    [{ harness: "codex", models, defaultModel: "model-0", efforts: ["low", "high"] }],
    "2026-12-13T00:00:00Z",
    null,
    [],
    new Map(),
  );
  expect(
    provider?.models.map((model) => {
      const tier = model.capabilities?.optionDescriptors?.find((item) => item.id === "serviceTier");
      return tier?.type === "select" ? tier.options.map((row) => row.id) : [];
    }),
  ).toEqual([["default", "fast", "ultrafast"], [], ["default", "fast"]]);
});
