/** `GET /api/me/agent-logins`: which of this account's own logins its agent sessions get. */
export interface AgentLoginsDto {
  /** True: only the session's own agent's login ("Give my sessions only the selected agent's login"). */
  readonly selectedOnly: boolean;
}

/** What `mend agent-logins …` asks for. */
export type AgentLoginsRequest =
  | { readonly kind: "show" }
  | { readonly kind: "set"; readonly selectedOnly: boolean }
  | { readonly kind: "usage" };

/**
 * `mend agent-logins` shows the setting; `mend agent-logins all` gives agent sessions
 * every login you connected (the default), `mend agent-logins selected` only the session's own
 * agent's.
 */
export const parseAgentLoginsArgs = (args: ReadonlyArray<string>): AgentLoginsRequest => {
  if (args.length === 0) return { kind: "show" };
  if (args.length !== 1) return { kind: "usage" };
  switch (args[0]) {
    case "all":
      return { kind: "set", selectedOnly: false };
    case "selected":
      return { kind: "set", selectedOnly: true };
    default:
      return { kind: "usage" };
  }
};

/** One terse line: what an agent session of yours receives. */
export const agentLoginsLine = (setting: AgentLoginsDto): string =>
  setting.selectedOnly
    ? "selected · a Claude, Codex or Antigravity session gets its own agent's login only"
    : "all · sessions get your connected Claude, Codex and Antigravity logins";
