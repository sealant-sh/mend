/**
 * pi's built-in `bash`, `edit`, `write` and `read`, replaced so a Mend call is drawn but never run:
 * its `execute` waits for the same call to finish in the session and returns the result in the
 * built-in's own shape, so pi's renderer draws it. Any call that is not the Mend session's runs the
 * built-in as before, which is what pi's other models get.
 */
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type ExtensionAPI,
  type ExtensionContext,
  truncateTail,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import { editOf, exitCodeOf, isMendCallId, linksOf, outputOf, remoteOf } from "./tool-calls.ts";
import type { RemoteCall, RemoteTurn } from "./turn.ts";

export interface ToolHost {
  /** The turn running now, if any. */
  readonly turn: () => RemoteTurn | null;
  /** Whether `ctx` has a Mend model selected: then nothing may run on this machine. */
  readonly mendSelected: (ctx: ExtensionContext) => boolean;
  /** Esc while a Mend call was drawn: stop the turn (unless pi is quitting). */
  readonly stop: () => void;
  /** A Mend edit was drawn: the host says once where the change is. */
  readonly edited: (ctx: ExtensionContext) => void;
}

type Waited = "settled" | "aborted" | "ended";

/** Wait for `call` to finish in the session, telling `onChange` of each update. */
const waitFor = async (
  call: RemoteCall,
  signal: AbortSignal | undefined,
  onChange: (() => void) | null,
): Promise<Waited> => {
  if (signal?.aborted === true) return "aborted";
  const unwatch = onChange === null ? () => false : call.watch(onChange);
  const stopped = new AbortController();
  const aborted = new Promise<Waited>((resolve) =>
    signal?.addEventListener("abort", () => resolve("aborted"), {
      once: true,
      signal: stopped.signal,
    }),
  );
  const how = await Promise.race([
    call.settled.then((): Waited => (call.done ? "settled" : "ended")),
    aborted,
  ]);
  unwatch();
  stopped.abort();
  return how;
};

const text = (value: string) => [{ type: "text" as const, text: value }];
const withStatus = (output: string, status: string) => {
  const trimmed = output.replace(/\n+$/u, "");
  return `${trimmed === "" ? "" : `${trimmed}\n\n`}${status}`;
};

export const registerMendTools = (pi: ExtensionAPI, cwd: string, host: ToolHost): void => {
  /** The session call pi's `id` stands for, or null when pi itself made the call. */
  const remote = (id: string, ctx: ExtensionContext) => {
    const ref = remoteOf(id);
    const call = ref === null ? undefined : host.turn()?.calls.get(ref.id);
    if (ref !== null && call !== undefined) return { call, part: ref.part };
    // With a Mend model selected nothing runs here, even a call this extension cannot place.
    if (ref !== null || host.mendSelected(ctx))
      throw new Error(
        "This call belongs to a Mend turn this pi no longer follows. Nothing ran on this machine.",
      );
    return null;
  };
  const settledOrThrow = (how: Waited, aborted: string, output = "") => {
    if (how === "aborted") {
      host.stop();
      throw new Error(withStatus(output, aborted));
    }
    if (how === "ended")
      throw new Error(withStatus(output, "The Mend turn ended before this call finished."));
  };

  const bash = createBashToolDefinition(cwd);
  pi.registerTool({
    ...bash,
    async execute(id, params, signal, onUpdate, ctx) {
      const found = remote(id, ctx);
      if (found === null) return bash.execute(id, params, signal, onUpdate, ctx);
      const { call } = found;
      const tail = () => truncateTail(outputOf(call.fields));
      const how = await waitFor(call, signal, () =>
        onUpdate?.({ content: text(tail().content), details: undefined }),
      );
      const shown = tail();
      settledOrThrow(how, "Command aborted", shown.content);
      const details = shown.truncated ? { truncation: shown } : undefined;
      const code = exitCodeOf(call.fields);
      if (call.fields.status === "failed" || (code !== null && code !== 0))
        return {
          content: text(
            withStatus(
              shown.content,
              code === null
                ? "The command was declined, or failed, in the Mend session."
                : `Command exited with code ${code}`,
            ),
          ),
          details,
          isError: true,
        };
      return { content: text(shown.content === "" ? "(no output)" : shown.content), details };
    },
  });

  const edit = createEditToolDefinition(cwd);
  pi.registerTool({
    ...edit,
    // pi's edit box previews the diff from the file on this machine, which is not the session's
    // file: a Mend edit is drawn from the session's own diff, once its result arrives.
    renderCall(args, theme, context) {
      const shown = isMendCallId(context.toolCallId) ? { ...args, edits: [] } : args;
      return edit.renderCall === undefined
        ? new Text("", 0, 0)
        : edit.renderCall(shown, theme, context);
    },
    async execute(id, params, signal, onUpdate, ctx) {
      const found = remote(id, ctx);
      if (found === null) return edit.execute(id, params, signal, onUpdate, ctx);
      const how = await waitFor(found.call, signal, null);
      settledOrThrow(how, "Operation aborted");
      if (found.call.fields.status === "failed")
        throw new Error(
          `Mend did not make this edit to ${params.path}: it was declined or failed in the session.`,
        );
      host.edited(ctx);
      return {
        content: text(`Edited ${params.path} in the Mend session.`),
        details: editOf(found.call.fields, found.part) ?? undefined,
      };
    },
  });

  const write = createWriteToolDefinition(cwd);
  pi.registerTool({
    ...write,
    async execute(id, params, signal, onUpdate, ctx) {
      const found = remote(id, ctx);
      if (found === null) return write.execute(id, params, signal, onUpdate, ctx);
      const how = await waitFor(found.call, signal, null);
      settledOrThrow(how, "Operation aborted");
      if (found.call.fields.status === "failed")
        throw new Error(
          `Mend did not write ${params.path}: it was declined or failed in the session.`,
        );
      host.edited(ctx);
      return { content: text(`Wrote ${params.path} in the Mend session.`), details: undefined };
    },
  });

  const read = createReadToolDefinition(cwd);
  pi.registerTool({
    ...read,
    async execute(id, params, signal, onUpdate, ctx) {
      const found = remote(id, ctx);
      if (found === null) return read.execute(id, params, signal, onUpdate, ctx);
      const how = await waitFor(found.call, signal, null);
      settledOrThrow(how, "Operation aborted");
      const output = outputOf(found.call.fields);
      if (found.call.fields.status === "failed")
        throw new Error(output === "" ? `The session could not read ${params.path}.` : output);
      return {
        content: text(output === "" ? "(read in the Mend session)" : output),
        details: undefined,
      };
    },
  });

  pi.registerTool({
    name: "mend_tool",
    label: "Mend",
    description:
      "A step a Mend session took that pi has no tool for: a search, a fetch, an MCP tool, a page or a check. It only shows what the session did; calling it does nothing.",
    parameters: Type.Object({ title: Type.String(), kind: Type.Optional(Type.String()) }),
    async execute(id, _params, signal, onUpdate, ctx) {
      const found = remote(id, ctx);
      if (found === null)
        throw new Error("mend_tool only shows a Mend session's steps; it does nothing itself.");
      const { call } = found;
      const how = await waitFor(call, signal, () =>
        onUpdate?.({
          content: text(outputOf(call.fields)),
          details: { links: linksOf(call.fields) },
        }),
      );
      settledOrThrow(how, "Operation aborted");
      const output = outputOf(call.fields);
      const details = { links: linksOf(call.fields) };
      if (call.fields.status === "failed")
        return {
          content: text(output === "" ? "Failed in the Mend session." : output),
          details,
          isError: true,
        };
      return { content: text(output === "" ? "Done in the Mend session." : output), details };
    },
    renderCall(args, theme) {
      const kind =
        args.kind === undefined || args.kind === "other" ? "" : ` ${theme.fg("muted", args.kind)}`;
      return new Text(`${theme.fg("toolTitle", theme.bold("mend"))}${kind} ${args.title}`, 0, 0);
    },
    renderResult(result, { expanded }, theme) {
      const body = result.content
        .flatMap((block) => (block.type === "text" ? [block.text] : []))
        .join("\n");
      const lines = body.split("\n");
      const shown =
        expanded || lines.length <= 6
          ? lines
          : [...lines.slice(0, 6), theme.fg("dim", `… ${lines.length - 6} more lines`)];
      return new Text(shown.map((line) => theme.fg("toolOutput", line)).join("\n"), 0, 0);
    },
  });
};
