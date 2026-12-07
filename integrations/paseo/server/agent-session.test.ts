import { describe, expect, it } from "vitest";

import { acpSessionIdOf, statusArgumentsOf } from "./agent-session";

const handle = (persistence: object) => ({
  sessionId: `plugin:${JSON.stringify(persistence)}`,
  metadata: { pluginProviderPersistence: persistence },
});

describe("acpSessionIdOf", () => {
  it("reads the ACP session id Paseo's kit saved", () => {
    expect(acpSessionIdOf(handle({ version: 1, data: { sessionId: "mend-acp-1f2e" } }))).toBe(
      "mend-acp-1f2e",
    );
  });

  it("reads an imported session's Mend session id the same way", () => {
    const id = "4f1e2d3c-0000-4000-8000-000000000001";
    expect(acpSessionIdOf(handle({ version: 1, data: { sessionId: id } }))).toBe(id);
  });

  it("falls back to the metadata copy", () => {
    expect(
      acpSessionIdOf({
        sessionId: "something-else",
        metadata: { pluginProviderPersistence: { version: 1, data: { sessionId: "mend-acp-9" } } },
      }),
    ).toBe("mend-acp-9");
  });

  it("has none before Paseo saved one, or for a shape it does not know", () => {
    expect(acpSessionIdOf(null)).toBeNull();
    expect(acpSessionIdOf(undefined)).toBeNull();
    expect(acpSessionIdOf({ sessionId: "plugin:{not json" })).toBeNull();
    expect(acpSessionIdOf(handle({ version: 2, data: { sessionId: "x" } }))).toBeNull();
  });

  it("refuses an id the CLI would read as a flag", () => {
    expect(acpSessionIdOf(handle({ version: 1, data: { sessionId: "--thread" } }))).toBeNull();
  });
});

describe("statusArgumentsOf", () => {
  it("asks by ACP session id when there is one", () => {
    expect(statusArgumentsOf("agent-1", "mend-acp-2")).toEqual([
      "acp",
      "status",
      "mend-acp-2",
      "--json",
    ]);
  });

  it("asks by Paseo's agent id otherwise", () => {
    expect(statusArgumentsOf("agent-1", null)).toEqual([
      "acp",
      "status",
      "--client",
      "paseo",
      "--thread",
      "agent-1",
      "--json",
    ]);
  });
});
