import type { PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";

import mendMark from "./mend-mark.svg";

/** The provider id Mend registers under; a copy, since client code cannot import server code. */
const MEND_PROVIDER_ID = "mend";

/** The Mend panel, opened beside the agent's chat where there is room. */
export const openMendPanel = (client: PluginClientContext, workspaceId: string, agentId: string) =>
  client
    .workspaceLayout(workspaceId)
    .open({ panelId: "session", params: { agentId } }, { placement: { type: "beside" } });

interface AgentFacts {
  readonly id: string;
  readonly provider: string;
  readonly workspaceId?: string | null | undefined;
}

/**
 * A "Mend" pill above the composer of every Mend agent, which opens its panel. Paseo 0.19 has
 * pills per agent only, so the plugin follows the agent list and keeps one pill per Mend agent.
 */
export function addMendPills(client: PluginClientContext): () => void {
  const pills = new Map<string, PluginButtonRegistration>();
  const lifetime = new AbortController();

  const drop = (agentId: string) => {
    pills.get(agentId)?.remove();
    pills.delete(agentId);
  };
  const place = (agent: AgentFacts) => {
    drop(agent.id);
    const workspaceId = agent.workspaceId;
    if (lifetime.signal.aborted || agent.provider !== MEND_PROVIDER_ID || !workspaceId) return;
    pills.set(
      agent.id,
      client.addComposerPill({
        id: "mend-session",
        workspaceId,
        agentId: agent.id,
        button: {
          title: "Open the Mend session",
          icon: { svg: mendMark },
          label: "Mend",
          behavior: {
            kind: "action",
            onPress() {
              openMendPanel(client, workspaceId, agent.id);
            },
          },
        },
      }),
    );
  };

  client.paseo.agents
    .list({ subscribe: {}, signal: lifetime.signal })
    .then(({ subscription }) => {
      subscription?.subscribe({
        snapshot: ({ entries }) => {
          for (const pill of pills.values()) pill.remove();
          pills.clear();
          for (const { agent } of entries) place(agent);
        },
        update: (message) => {
          if (message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "remove") drop(update.agentId);
          else place(update.agent);
        },
      });
      return undefined;
    })
    .catch((error: unknown) => {
      if (!lifetime.signal.aborted) console.error("[mend] could not follow the agent list", error);
    });

  return () => {
    lifetime.abort();
    for (const pill of pills.values()) pill.remove();
    pills.clear();
  };
}
