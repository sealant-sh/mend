import type { ProviderConfigState } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";

import { createMendProvider, DOCS_URL, mendLabels, versionOf, withHarness } from "./provider";

const context = { sessionId: "s" };

describe("the Mend provider", () => {
  it("starts mend acp for Paseo, labelled, with Mend's mark", () => {
    const provider = createMendProvider(async () => "codex");
    expect(provider).toMatchObject({
      id: "mend",
      label: "Mend",
      icon: "icon.svg",
      command: ["mend", "acp", "--client", "paseo"],
      docsUrl: DOCS_URL,
    });
    expect(typeof provider.installation?.inspect).toBe("function");
  });

  it("names each default choice by what it is the default of", () => {
    const state: ProviderConfigState = {
      model: "default",
      thinkingOption: "default",
      mode: "default",
      models: [
        { id: "default", label: "Default" },
        { id: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
      ],
      thinkingOptions: [
        { id: "default", label: "Default" },
        { id: "high", label: "high" },
      ],
      modes: [
        { id: "default", label: "Default" },
        { id: "plan", label: "Plan" },
      ],
    };
    const shown = mendLabels.config?.(state, context);
    expect(shown?.models.map((model) => model.label)).toEqual(["Default model", "GPT-6.2 Sol"]);
    expect(shown?.thinkingOptions.map((option) => option.label)).toEqual([
      "Default thinking",
      "high",
    ]);
    // The ids, and so what reaches mend acp, stay as they are.
    expect(shown?.models.map((model) => model.id)).toEqual(["default", "gpt-6.2-sol"]);
    expect(shown?.modes).toEqual(state.modes);
  });

  it("names them in the catalog too", async () => {
    const catalog = await mendLabels.discover?.(
      { models: [{ id: "default", label: "Default" }], modes: [] },
      {
        sessionId: "s",
        config: { read: async () => ({}), set: async () => undefined },
        request: async () => null,
      },
    );
    expect(catalog?.models).toEqual([{ id: "default", label: "Default model" }]);
  });

  it("starts a new session with the agent the setting names", () => {
    const launch = { command: "/usr/bin/mend", args: ["acp", "--client", "paseo"], env: {} };
    expect(withHarness({ launch }, "codex").launch).toEqual({
      ...launch,
      args: ["acp", "--client", "paseo", "--with", "codex"],
    });
    expect(withHarness({}, "codex")).toEqual({});
  });

  it("keys the model list to the agent, so a change of agent reads the catalog again", async () => {
    const launch = { command: "/usr/bin/mend", args: ["acp", "--client", "paseo"], env: {} };
    const keyOf = (harness: "claude" | "codex") =>
      createMendProvider(async () => harness).getCatalogCacheKey?.({ scope: "global", launch });
    expect(await keyOf("claude")).not.toEqual(await keyOf("codex"));
  });

  it("reads mend's version from its first line", () => {
    expect(versionOf("mend 0.37.0\nserver 0.37.0 · https://mend.example.com\n")).toBe("0.37.0");
    expect(versionOf("something else")).toBeNull();
  });
});
