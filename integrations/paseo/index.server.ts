import type { PluginServerContext } from "@getpaseo/plugin/server";

import { createHarnessLister } from "./server/harnesses";
import { runMend } from "./server/mend-cli";
import { createMendProvider } from "./server/provider";
import { createStatusHandler } from "./server/status";
import { harnessToRun, mendHarnessesRpc, mendSettings } from "./shared/settings";
import { mendStatusRpc } from "./shared/status";

export default function contribute(server: PluginServerContext) {
  const mend = runMend();
  const settings = server.registerSettings(mendSettings);
  const harnesses = createHarnessLister(mend);
  server.registerProvider(
    createMendProvider(async () => {
      const [current, list] = await Promise.all([settings.read(), harnesses.list()]);
      return harnessToRun(current.status === "ready" ? current.values.harness : list.default, list);
    }),
  );
  server.handle(mendStatusRpc, createStatusHandler(mend));
  server.handle(mendHarnessesRpc, () => harnesses.answer());
  return () => {};
}
