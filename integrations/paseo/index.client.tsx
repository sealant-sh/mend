import type { PluginClientContext } from "@getpaseo/plugin/client";

import mendMark from "./client/mend-mark.svg";
import { MendPanel } from "./client/panel";
import { addMendPills, openMendPanel } from "./client/pills";
import { MendSettings } from "./client/settings";

export default function contribute(client: PluginClientContext) {
  client.addAgentPanel({
    id: "session",
    title: "Mend",
    icon: { svg: mendMark },
    locations: ["workspace", "explorer"],
    Component: MendPanel,
  });
  client.addSettingsScreen({
    id: "settings",
    title: "Mend",
    icon: { svg: mendMark },
    Component: MendSettings,
  });
  client.addCommandCenterItem({
    id: "open-session",
    title: "Open the Mend session",
    icon: { svg: mendMark },
    keywords: ["mend", "preview", "services", "review"],
    context: "agent",
    onSelect({ workspace, agent }) {
      openMendPanel(client, workspace.id, agent.id);
    },
  });
  return addMendPills(client);
}
