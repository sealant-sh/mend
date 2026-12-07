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
    // bb's signal ends `mend` at once when the tab stops waiting.
    embedLink: (input, context) => embedLink(mend, input, context.signal),
    sessionPage: (input, context) => sessionPage(mend, input, context.signal),
  },
});
