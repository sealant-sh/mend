import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * The plugin's settings on this host. `harness` is the agent a new Mend session runs; a session
 * already started keeps its own. Which agents there are is Mend's to say (`mend acp harnesses`),
 * so the value is checked against that list when a session starts, not against a copy here.
 */
export const mendSettings = defineSettings({
  id: "mend",
  scope: "host",
  version: 1,
  schema: z.object({ harness: z.string().min(1).default("claude") }),
});

/** What `mend acp harnesses --json` prints in its envelope's `data`. */
export const harnessList = z.object({
  harnesses: z.array(z.string().min(1)).min(1),
  default: z.string().min(1),
});
export type HarnessList = z.infer<typeof harnessList>;

/** The agents a new Mend session can run, as the `mend` on the daemon's machine lists them. */
export const mendHarnessesRpc = defineRpc({
  name: "mend.harnesses",
  input: z.object({}),
  output: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("listed"), list: harnessList }),
    z.object({ kind: z.literal("failed"), message: z.string() }),
  ]),
});

const LABELS: Readonly<Record<string, string>> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
};

/** How the setting names an agent: its product name when known, else its id as Mend gives it. */
export const harnessLabel = (harness: string): string => LABELS[harness] ?? harness;

/** The choices the Agent setting offers: exactly the agents Mend lists, by name. */
export const harnessOptions = (list: HarnessList) =>
  list.harnesses.map((value) => ({ value, label: harnessLabel(value) }));

/** The agent a new session runs: the setting when Mend lists it, else Mend's default. */
export const harnessToRun = (setting: string, list: HarnessList): string =>
  list.harnesses.includes(setting) ? setting : list.default;
