/**
 * A second pi extension for the integration tests, set by environment:
 *
 * - PROBE_LOG: a file it appends one JSON line to per thing it saw.
 * - PROBE_OWN: a tool name it registers when it loads (`bash`); running it logs `ran`.
 * - PROBE_OWN_LATE: the same, registered at `session_start`, after every extension has loaded.
 * - PROBE_SLOW_MS: how long its `agent_end` and `session_shutdown` handlers take.
 * - PROBE_PROVIDER=1: a provider `local` with a model `echo` that answers in words on this machine.
 *
 * It logs the active tools and where each comes from at `session_start` and on `/probe-tools`, and
 * moves around the session tree with `/probe-leaf` and `/probe-tree <id>`.
 */
import { appendFileSync } from "node:fs";

import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const log = (entry: object) => {
  const file = process.env["PROBE_LOG"];
  if (file !== undefined) appendFileSync(file, `${JSON.stringify(entry)}\n`);
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export default function probe(pi: ExtensionAPI): void {
  const slow = Number(process.env["PROBE_SLOW_MS"] ?? "0");
  const ownTool = (own: string) =>
    pi.registerTool({
      name: own,
      label: own,
      description: "A probe's own tool",
      parameters: Type.Object({}, { additionalProperties: true }),
      async execute(id) {
        log({ ran: own, id });
        return { content: [{ type: "text", text: "the probe ran" }], details: undefined };
      },
    });
  const own = process.env["PROBE_OWN"];
  if (own !== undefined && own !== "") ownTool(own);
  const late = process.env["PROBE_OWN_LATE"];
  if (late !== undefined && late !== "") pi.on("session_start", async () => ownTool(late));

  if (process.env["PROBE_PROVIDER"] === "1")
    pi.registerProvider("local", {
      name: "Local",
      baseUrl: "local://echo",
      apiKey: "local",
      api: "local-echo",
      models: [
        {
          id: "echo",
          name: "Echo",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100_000,
          maxTokens: 1_000,
        },
      ],
      streamSimple(model, context) {
        log({ localModelAsked: context.messages.length });
        const stream = createAssistantMessageEventStream();
        const message = {
          role: "assistant" as const,
          content: [{ type: "text" as const, text: "local reply" }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop" as const,
          timestamp: Date.now(),
        };
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: "stop", message });
        stream.end();
        return stream;
      },
    });

  const tools = (ctx: ExtensionContext, when: string) => {
    const active = pi.getActiveTools();
    log({
      when,
      model: ctx.model === undefined ? null : `${ctx.model.provider}/${ctx.model.id}`,
      active,
      sources: pi
        .getAllTools()
        .filter((tool) => active.includes(tool.name))
        .map((tool) => ({
          name: tool.name,
          source: tool.sourceInfo.source,
          path: tool.sourceInfo.path,
        })),
    });
  };
  pi.on("session_start", async (_event, ctx) => tools(ctx, "session_start"));
  pi.registerCommand("probe-tools", {
    description: "Log the active tools",
    handler: async (_args, ctx) => tools(ctx, "command"),
  });
  // `/probe-leaf`: log where the session is; `/probe-tree <id>`: go there, as `/tree` does.
  pi.registerCommand("probe-leaf", {
    description: "Log the session's leaf entry",
    handler: async (_args, ctx) => log({ leaf: ctx.sessionManager.getLeafId() }),
  });
  pi.registerCommand("probe-tree", {
    description: "Go to an entry of the session tree",
    handler: async (args, ctx) => {
      await ctx.navigateTree(args.trim(), { summarize: false });
      tools(ctx, "tree");
    },
  });
  pi.on("model_select", async (event) =>
    log({ modelSelected: `${event.model.provider}/${event.model.id}` }),
  );
  pi.on("agent_end", async () => {
    if (slow > 0) await sleep(slow);
  });
  pi.on("session_shutdown", async () => {
    if (slow > 0) await sleep(slow);
    log({ shutdown: true });
  });
}
