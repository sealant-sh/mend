/**
 * The plugin's part on the machine where a thread's agent runs (bb's `bb.host` entry). bb's own ACP
 * bridge starts `mend acp` from here, and the tab's questions run the `mend` CLI here, signed in as
 * the person: the plugin holds no Mend login of its own.
 */
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";

import { mendHostContract } from "./contract.ts";
import { embedLink, runMend, sessionPage } from "./mend-cli.ts";

export { experimental_acpProviderBridge as experimental_providerBridge } from "@get-bb/plugin-sdk/provider-bridge/acp";

const mend = runMend();

export default experimental_defineHostEntry({
  contract: mendHostContract,
  handlers: {
    embedLink: (input) => embedLink(mend, input),
    sessionPage: (input) => sessionPage(mend, input),
  },
});
