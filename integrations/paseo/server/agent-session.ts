import { z } from "zod";

/** The provider id Mend registers under, and so the `provider` of every Mend agent. */
export const MEND_PROVIDER_ID = "mend";

/** What Paseo's ACP kit saves for a session: the ACP session id the agent knows it by. */
const acpPersistence = z.object({
  version: z.literal(1),
  // The ids `mend acp` hands out; anything else (a leading dash read as a flag) is not one.
  data: z.object({ sessionId: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,199}$/) }),
});

const PLUGIN_PREFIX = "plugin:";

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** The persistence part of an agent snapshot, as far as this plugin reads it. */
export interface AgentPersistence {
  readonly sessionId: string;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
}

/**
 * The ACP session id behind a Mend agent, from the persistence Paseo saved for it. A plugin
 * provider's handle is `plugin:{"version":1,"data":{"sessionId":"…"}}`, with the same value under
 * `metadata.pluginProviderPersistence`. That id is `mend acp`'s own: a local id it recorded, or,
 * for a session imported from the list, the Mend session id. It is the same after the daemon
 * restarts and after an import, which is why the panel keys on it rather than on the agent id.
 */
export const acpSessionIdOf = (persistence: AgentPersistence | null | undefined): string | null => {
  if (persistence === null || persistence === undefined) return null;
  const encoded = persistence.sessionId.startsWith(PLUGIN_PREFIX)
    ? parseJson(persistence.sessionId.slice(PLUGIN_PREFIX.length))
    : undefined;
  const read =
    acpPersistence.safeParse(encoded).data ??
    acpPersistence.safeParse(persistence.metadata?.["pluginProviderPersistence"]).data;
  return read?.data.sessionId ?? null;
};

/**
 * The `mend acp status` arguments that find an agent's Mend session: by its ACP session id when
 * Paseo saved one, else by the agent id, which Paseo gives `mend acp` as `PASEO_AGENT_ID`.
 */
export const statusArgumentsOf = (agentId: string, acpSessionId: string | null): string[] =>
  acpSessionId === null
    ? ["acp", "status", "--client", "paseo", "--thread", agentId, "--json"]
    : ["acp", "status", acpSessionId, "--json"];
