/**
 * The tools a Mend turn is drawn with: `mend_bash`, `mend_edit`, `mend_write`, `mend_read` and
 * `mend_tool`. Each takes the parameters and the renderer of pi's own tool of that kind, so a Mend
 * command looks like pi's `bash` box and a Mend edit like pi's `edit` box, but none of them runs
 * anything: `execute` waits for the same call to finish in the Mend session and returns its result
 * in the built-in's shape.
 *
 * pi's own `bash`, `edit`, `write` and `read` are never registered, replaced or wrapped, so a pi
 * session on any other model is exactly what it is without this extension, and no other extension's
 * handler can ever receive a Mend call. These tools are registered inactive and are switched on only
 * while a Mend model is selected.
 */
import { realpathSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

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

import { withoutCredentials } from "./acp-client.ts";
import { editOf, exitCodeOf, linksOf, MEND_TOOLS, outputOf, remoteOf } from "./tool-calls.ts";
import type { RemoteCall, RemoteTurn } from "./turn.ts";

export interface ToolHost {
  /** The turn running now, if any. */
  readonly turn: () => RemoteTurn | null;
  /** pi aborted while a Mend call was drawn: the host decides whether that stops the turn. */
  readonly aborted: () => void;
  /** A Mend edit was drawn: the host says once where the change is. */
  readonly edited: (ctx: ExtensionContext) => void;
}

/** Every tool name this extension draws Mend calls with. */
export const MEND_TOOL_NAMES: ReadonlyArray<string> = Object.values(MEND_TOOLS);

/**
 * This extension's entry file, which pi records as the source of every tool the extension
 * registers (its `index.ts` beside this file, whether loaded with `-e` or `pi install`).
 */
const ENTRY = path.join(path.dirname(fileURLToPath(import.meta.url)), "index.ts");

const realOf = (file: string): string => {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
};

/**
 * The first of Mend's tool names another extension owns, with that extension's path, or null when
 * every one is this extension's. pi gives a tool name to the extension loaded first among those
 * that register it, whenever they do; a Mend call under a name someone else owns would run their
 * code on this machine, so none is ever emitted then. Only this exact entry file counts as Mend.
 */
export const foreignOwner = (
  tools: ReadonlyArray<{ readonly name: string; readonly sourceInfo: { readonly path: string } }>,
  entry: string = ENTRY,
): { readonly name: string; readonly path: string } | null => {
  const ours = realOf(entry);
  for (const name of MEND_TOOL_NAMES) {
    const owner = tools.find((tool) => tool.name === name);
    if (owner === undefined) return { name, path: "no extension (it is not registered)" };
    if (realOf(owner.sourceInfo.path) !== ours) return { name, path: owner.sourceInfo.path };
  }
  return null;
};

/** Which of Mend's tool names this extension owns; one another extension took is not Mend's. */
export const mendOwned = (
  tools: ReadonlyArray<{ readonly name: string; readonly sourceInfo: { readonly path: string } }>,
  entry: string = ENTRY,
): ReadonlyArray<string> => {
  const ours = realOf(entry);
  return MEND_TOOL_NAMES.filter((name) => {
    const owner = tools.find((tool) => tool.name === name);
    return owner !== undefined && realOf(owner.sourceInfo.path) === ours;
  });
};

/**
 * The active tool names with Mend's own on exactly when `onMend`, everything else as it is: pi's
 * tools, other extensions' tools and a Mend name another extension owns are never added or removed.
 */
export const reconciledTools = (
  active: ReadonlyArray<string>,
  owned: ReadonlyArray<string>,
  onMend: boolean,
): ReadonlyArray<string> =>
  onMend
    ? [...active, ...owned.filter((name) => !active.includes(name))]
    : active.filter((name) => !owned.includes(name));

type Waited = "settled" | "aborted" | "ended";

/** Wait for `call` to finish in the session, telling `onChange` of each update. */
const waitFor = async (
  call: RemoteCall,
  signal: AbortSignal | undefined,
  onAbort: () => void,
  onChange: (() => void) | null,
): Promise<Waited> => {
  if (signal?.aborted === true) return "aborted";
  const unwatch = onChange === null ? () => false : call.watch(onChange);
  const stopped = new AbortController();
  // Told synchronously, in the dispatch that aborted: the host reads why from there.
  const aborted = new Promise<Waited>((resolve) =>
    signal?.addEventListener(
      "abort",
      () => {
        onAbort();
        resolve("aborted");
      },
      { once: true, signal: stopped.signal },
    ),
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
/** What a call reported, with any URL's user name and password taken out before pi keeps it. */
const reported = (call: RemoteCall) => withoutCredentials(outputOf(call.fields));

const NOT_FOLLOWED =
  "This step belongs to a Mend turn this pi no longer follows. Nothing ran on this machine.";

export const registerMendTools = (pi: ExtensionAPI, cwd: string, host: ToolHost): void => {
  /** The session call pi's `id` stands for; a call this extension cannot place runs nothing. */
  const remote = (id: string) => {
    const ref = remoteOf(id);
    const call = ref === null ? undefined : host.turn()?.calls.get(ref.id);
    if (ref === null || call === undefined) throw new Error(NOT_FOLLOWED);
    return { call, part: ref.part };
  };
  // Esc on a drawn call is handled where pi's keys are (index.ts): here an abort only stops waiting.
  const settledOrThrow = (how: Waited, aborted: string, output = "") => {
    if (how === "aborted") throw new Error(withStatus(output, aborted));
    if (how === "ended")
      throw new Error(withStatus(output, "The Mend turn ended before this call finished."));
  };
  // Off until a Mend model is selected; no prompt text, since only the Mend provider sees them.
  const shared = { defaultActive: false } as const;

  const bash = createBashToolDefinition(cwd);
  pi.registerTool({
    ...shared,
    name: MEND_TOOLS.bash,
    label: "bash",
    description: "A command the Mend session ran in its workspace. Calling it runs nothing.",
    parameters: bash.parameters,
    ...(bash.renderCall === undefined ? {} : { renderCall: bash.renderCall }),
    ...(bash.renderResult === undefined ? {} : { renderResult: bash.renderResult }),
    ...(bash.renderShell === undefined ? {} : { renderShell: bash.renderShell }),
    async execute(id, _params, signal, onUpdate) {
      const { call } = remote(id);
      const tail = () => truncateTail(reported(call));
      const how = await waitFor(call, signal, host.aborted, () =>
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
    ...shared,
    name: MEND_TOOLS.edit,
    label: "edit",
    description: "An edit the Mend session made in its workspace. Calling it changes nothing.",
    parameters: edit.parameters,
    ...(edit.renderShell === undefined ? {} : { renderShell: edit.renderShell }),
    // pi's edit box previews the diff from the file on this machine, which is not the session's
    // file: a Mend edit is drawn from the session's own diff, once its result arrives.
    renderCall(args, theme, context) {
      return edit.renderCall === undefined
        ? new Text("", 0, 0)
        : edit.renderCall({ ...args, edits: [] }, theme, context);
    },
    ...(edit.renderResult === undefined ? {} : { renderResult: edit.renderResult }),
    async execute(id, params, signal, _onUpdate, ctx) {
      const found = remote(id);
      const how = await waitFor(found.call, signal, host.aborted, null);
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
    ...shared,
    name: MEND_TOOLS.write,
    label: "write",
    description: "A file the Mend session wrote in its workspace. Calling it writes nothing.",
    parameters: write.parameters,
    ...(write.renderCall === undefined ? {} : { renderCall: write.renderCall }),
    ...(write.renderResult === undefined ? {} : { renderResult: write.renderResult }),
    ...(write.renderShell === undefined ? {} : { renderShell: write.renderShell }),
    async execute(id, params, signal, _onUpdate, ctx) {
      const found = remote(id);
      const how = await waitFor(found.call, signal, host.aborted, null);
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
    ...shared,
    name: MEND_TOOLS.read,
    label: "read",
    description: "A file the Mend session read in its workspace. Calling it reads nothing.",
    parameters: read.parameters,
    ...(read.renderCall === undefined ? {} : { renderCall: read.renderCall }),
    ...(read.renderResult === undefined ? {} : { renderResult: read.renderResult }),
    ...(read.renderShell === undefined ? {} : { renderShell: read.renderShell }),
    async execute(id, params, signal) {
      const found = remote(id);
      const how = await waitFor(found.call, signal, host.aborted, null);
      settledOrThrow(how, "Operation aborted");
      const output = reported(found.call);
      if (found.call.fields.status === "failed")
        throw new Error(output === "" ? `The session could not read ${params.path}.` : output);
      return {
        content: text(output === "" ? "(read in the Mend session)" : output),
        details: undefined,
      };
    },
  });

  pi.registerTool({
    ...shared,
    name: MEND_TOOLS.other,
    label: "Mend",
    description:
      "A step a Mend session took that pi has no tool for: a search, a fetch, an MCP tool, a page or a check. It only shows what the session did; calling it does nothing.",
    parameters: Type.Object({ title: Type.String(), kind: Type.Optional(Type.String()) }),
    async execute(id, _params, signal, onUpdate) {
      const { call } = remote(id);
      const how = await waitFor(call, signal, host.aborted, () =>
        onUpdate?.({ content: text(reported(call)), details: { links: linksOf(call.fields) } }),
      );
      settledOrThrow(how, "Operation aborted");
      const output = reported(call);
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
