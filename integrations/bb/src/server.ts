/**
 * The plugin's server part: registers Mend as one of bb's agents, and answers the Mend tab by
 * asking the plugin's host entry on the machine where the thread's agent runs.
 *
 * Neither answer is logged or kept: an embed link opens the person's session once, and lives only
 * in the tab that asked for it.
 */
import type { BbPluginApi, PluginProviderDeclaration } from "@get-bb/plugin-sdk";

import {
  type EmbedAnswer,
  mendHostContract,
  mendRpcContract,
  type SessionAnswer,
} from "./contract.ts";
import {
  HARNESS_LABELS,
  HARNESSES,
  type Harness,
  isHarness,
  mendProviderDeclaration,
} from "./declaration.ts";
import type { EmbedOutcome, SessionOutcome } from "./mend-cli.ts";

/** How long the tab waits for the CLI on the agent's machine. */
const HOST_CALL_TIMEOUT_MS = 30_000;

/** The thread runs on no machine yet: it has no environment. */
const NO_MACHINE = { _tag: "NoMachine" } as const;

/**
 * Keeps one Mend registration, launching the harness the person picked: a new pick replaces the
 * declaration bb launches from. Returns the way to pick, and to let go.
 */
export const mendRegistration = (
  register: (declaration: PluginProviderDeclaration) => { dispose(): void },
  onError: (message: string) => void,
) => {
  let current: { readonly harness: Harness; dispose(): void } | null = null;
  const pick = (value: string): void => {
    const harness = isHarness(value) ? value : "default";
    if (current?.harness === harness) return;
    current?.dispose();
    current = null;
    try {
      current = { harness, ...register(mendProviderDeclaration(harness)) };
    } catch (error) {
      onError(`Could not register Mend as an agent: ${String(error)}`);
    }
  };
  const release = (): void => {
    current?.dispose();
    current = null;
  };
  return { pick, release };
};

/** What the tab's answers need from bb. */
export interface TabDeps {
  /** The machine the thread's agent runs on; null before the thread has an environment. */
  readonly machineOf: (threadId: string) => Promise<string | null>;
  readonly embedLink: (
    input: { readonly threadId: string; readonly frameOrigin: string },
    hostId: string,
    signal: AbortSignal,
  ) => Promise<EmbedOutcome>;
  readonly sessionPage: (
    input: { readonly threadId: string },
    hostId: string,
    signal: AbortSignal,
  ) => Promise<SessionOutcome>;
}

/** The tab's two questions, each asked of the CLI on the thread's own machine. */
export const tabAnswers = (deps: TabDeps) => ({
  embedLink: async (
    input: { readonly threadId: string; readonly frameOrigin: string },
    signal: AbortSignal,
  ): Promise<EmbedAnswer> => {
    const hostId = await deps.machineOf(input.threadId);
    return hostId === null ? NO_MACHINE : deps.embedLink(input, hostId, signal);
  },
  sessionPage: async (
    input: { readonly threadId: string },
    signal: AbortSignal,
  ): Promise<SessionAnswer> => {
    const hostId = await deps.machineOf(input.threadId);
    return hostId === null ? NO_MACHINE : deps.sessionPage(input, hostId, signal);
  },
});

export default async function mendPlugin(bb: BbPluginApi): Promise<void> {
  const settings = bb.settings.define({
    harness: {
      type: "select",
      label: "Agent",
      description:
        "The coding agent a new Mend session runs. Mend's default is the one `mend acp` picks.",
      options: [...HARNESSES],
      experimental_optionLabels: { ...HARNESS_LABELS },
      default: "default",
    },
  });

  const registration = mendRegistration(
    (declaration) => bb.providers.register(declaration),
    (message) => bb.log.error(message),
  );
  registration.pick((await settings.get()).harness);
  settings.onChange((next) => registration.pick(next.harness));
  bb.onDispose(registration.release);

  const host = bb.hosts.experimental_client({ contract: mendHostContract });
  const answers = tabAnswers({
    machineOf: async (threadId) => {
      const thread = await bb.sdk.threads.get({ threadId, include: "environment" });
      if (!("environment" in thread)) return null;
      const hostId = thread.environment?.hostId;
      return typeof hostId === "string" && hostId !== "" ? hostId : null;
    },
    embedLink: (input, hostId, signal) =>
      host.call("embedLink", input, { hostId, signal, timeoutMs: HOST_CALL_TIMEOUT_MS }),
    sessionPage: (input, hostId, signal) =>
      host.call("sessionPage", input, { hostId, signal, timeoutMs: HOST_CALL_TIMEOUT_MS }),
  });

  bb.rpc.register(mendRpcContract, {
    embedLink: (input, context) => answers.embedLink(input, context.experimental_signal),
    sessionPage: (input, context) => answers.sessionPage(input, context.experimental_signal),
  });
}
