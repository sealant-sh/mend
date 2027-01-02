/** The agents Mend runs, and their names as a person sees them. */
export type Agent = "codex" | "claude";

export const AGENT_NAMES: Readonly<Record<Agent, string>> = { codex: "Codex", claude: "Claude Code" };
