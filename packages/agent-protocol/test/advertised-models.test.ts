import { describe, expect, it } from "vitest";

import { acpModelsFrom, codexModelsFrom } from "../src/advertised-models.ts";

describe("models advertised by a signed-in workspace", () => {
  it("only grants known options for each model and ignores malformed or duplicate rows", () => {
    const models = codexModelsFrom([
      {
        id: "wire-id",
        model: "gpt-future",
        displayName: "Future",
        supportedReasoningEfforts: [
          { reasoningEffort: "persistent" },
          { reasoningEffort: "unknown" },
          { reasoningEffort: "low" },
        ],
        serviceTiers: [{ id: "ultrafast" }, { id: "priority" }],
      },
      { id: "gpt-future" },
      null,
      { model: "--help" },
      { id: "x\ny" },
      { id: "another", displayName: "\u001b[0m", serviceTiers: [] },
    ]);
    expect(models).toEqual([
      {
        id: "gpt-future",
        label: "Future",
        isDefault: false,
        efforts: ["low", "persistent"],
        speeds: ["standard", "fast", "ultrafast"],
      },
      { id: "another", label: "another", isDefault: false, efforts: null, speeds: ["standard"] },
    ]);
  });
  it("accepts grouped and flat Antigravity options", () => {
    expect(
      acpModelsFrom([
        { name: "Gemini", options: [{ value: "carbon", name: "Carbon" }] },
        { value: "neon" },
        { value: "carbon" },
        {},
      ]).map((model) => model.id),
    ).toEqual(["carbon", "neon"]);
  });
});
