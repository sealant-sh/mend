import type { PluginProviderDeclaration } from "@get-bb/plugin-sdk";
import { experimental_acpLaunchSpecSchema } from "@get-bb/plugin-sdk/provider-bridge/acp";
import { describe, expect, it } from "vitest";

import { mendRegistration, tabAnswers } from "../src/server.ts";

/** bb's registry as far as the plugin sees it: what is registered now. */
const registry = () => {
  const live = new Set<PluginProviderDeclaration>();
  return {
    live,
    register: (declaration: PluginProviderDeclaration) => {
      live.add(declaration);
      return { dispose: () => live.delete(declaration) };
    },
  };
};

const launchOf = (declaration: PluginProviderDeclaration | undefined) =>
  experimental_acpLaunchSpecSchema.parse(
    declaration?.experimental_bridgeOptions?.["acpLaunchSpec"],
  );

describe("mendRegistration", () => {
  it("registers one agent whose launch bb's ACP bridge accepts", () => {
    const bb = registry();
    mendRegistration(bb.register, () => undefined).pick("default");
    expect([...bb.live]).toHaveLength(1);
    expect(launchOf([...bb.live][0])).toMatchObject({
      command: "mend",
      args: ["acp", "--approvals", "bypass", "--client", "bb"],
    });
  });

  it("launches the harness the person picks, in place of the last one", () => {
    const bb = registry();
    const registration = mendRegistration(bb.register, () => undefined);
    registration.pick("default");
    registration.pick("codex");
    expect([...bb.live]).toHaveLength(1);
    expect(launchOf([...bb.live][0]).args).toEqual([
      "acp",
      "--approvals",
      "bypass",
      "--client",
      "bb",
      "--with",
      "codex",
    ]);
    registration.release();
    expect(bb.live.size).toBe(0);
  });

  it("says why when bb refuses the registration, and keeps nothing", () => {
    const said: string[] = [];
    const registration = mendRegistration(
      () => {
        throw new Error("provider id taken");
      },
      (message) => said.push(message),
    );
    registration.pick("default");
    expect(said).toEqual(["Could not register Mend as an agent: Error: provider id taken"]);
  });
});

describe("tabAnswers", () => {
  const signal = new AbortController().signal;
  const input = { threadId: "thr_1", frameOrigin: "http://127.0.0.1:38886" };

  it("asks the CLI on the machine where the thread's agent runs", async () => {
    const asked: string[] = [];
    const answers = tabAnswers({
      machineOf: async () => "host_7",
      embedLink: async (_input, hostId) => {
        asked.push(hostId);
        return { _tag: "NoSession" };
      },
      sessionPage: async () => ({ _tag: "NoSession" }),
    });
    expect(await answers.embedLink(input, signal)).toEqual({ _tag: "NoSession" });
    expect(asked).toEqual(["host_7"]);
  });

  it("answers no machine, and asks nothing, for a thread with no environment", async () => {
    const asked: string[] = [];
    const answers = tabAnswers({
      machineOf: async () => null,
      embedLink: async (_input, hostId) => {
        asked.push(hostId);
        return { _tag: "NoSession" };
      },
      sessionPage: async (_input, hostId) => {
        asked.push(hostId);
        return { _tag: "NoSession" };
      },
    });
    expect(await answers.embedLink(input, signal)).toEqual({ _tag: "NoMachine" });
    expect(await answers.sessionPage({ threadId: "thr_1" }, signal)).toEqual({ _tag: "NoMachine" });
    expect(asked).toEqual([]);
  });
});
