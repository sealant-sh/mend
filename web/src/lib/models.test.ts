import { describe, expect, it } from "vitest";

import type { AgentModels } from "#/api/generated.ts";

import { choices, defaultModel, effortFor, effortLabel, effortsOf, modelLabel } from "./models.ts";

const codex: AgentModels = {
  agent: "codex",
  version: "0.180.0",
  at: "2027-01-02T10:00:00Z",
  models: [
    { id: "gpt-5.4", name: "GPT-5.4", efforts: ["low", "medium", "high"], default_effort: "medium", default: true },
    { id: "gpt-5.4-mini", name: "GPT-5.4 mini", efforts: ["low"], default_effort: "low", default: false },
  ],
};
const claude: AgentModels = {
  agent: "claude",
  version: "2.1.358",
  at: "",
  models: [
    { id: "default", name: "Opus", efforts: ["low", "medium", "high", "xhigh", "max"], default_effort: "", default: true },
    { id: "sonnet", name: "Sonnet", efforts: ["low", "high"], default_effort: "", default: false },
    { id: "haiku", name: "Haiku", efforts: [], default_effort: "", default: false },
  ],
};

describe("the model pickers", () => {
  it("offer the agent's own list, with one Default that names no model, and only the efforts the chosen model takes", () => {
    expect(choices(codex).map((m) => m.id)).toEqual(["gpt-5.4", "gpt-5.4-mini"]);
    expect(choices(claude).map((m) => m.id)).toEqual(["sonnet", "haiku"]);
    expect(modelLabel(codex, "")).toBe("Default model");
    expect(defaultModel(codex)?.name).toBe("GPT-5.4");
    expect(modelLabel(claude, "")).toBe("Default model");
    expect(modelLabel(codex, "gpt-9-typed")).toBe("gpt-9-typed");
    expect(modelLabel(undefined, "")).toBe("Default model");
    expect(modelLabel(codex, "gpt-5.4-mini")).toBe("GPT-5.4 mini");
    expect(effortsOf(codex, "")).toEqual(["low", "medium", "high"]);
    expect(effortsOf(codex, "gpt-5.4-mini")).toEqual(["low"]);
    expect(effortsOf(undefined, "")).toEqual([]);
    expect(effortLabel("")).toBe("Default effort");
    expect(effortLabel("xhigh")).toBe("Xhigh effort");
  });
  it("keep an effort the new model takes, clear it for one that takes none or not that one, and keep it off-list", () => {
    expect(effortFor(codex, "gpt-5.4-mini", "high")).toBe("");
    expect(effortFor(codex, "gpt-5.4", "high")).toBe("high");
    expect(effortFor(claude, "haiku", "high")).toBe("");
    expect(effortFor(codex, "gpt-9-typed", "high")).toBe("high");
    expect(effortFor(undefined, "x", "high")).toBe("high");
  });
});
