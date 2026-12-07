import * as path from "node:path";
import { fileURLToPath } from "node:url";

import type { PromptBlock } from "./protocol.ts";

/** A file the tool named, as a path relative to its folder when it is inside it. */
const nameOf = (uri: string, folder: string): string => {
  if (!uri.startsWith("file:")) return uri;
  let absolute: string;
  try {
    absolute = fileURLToPath(uri);
  } catch {
    return uri;
  }
  const relative = path.relative(folder, absolute);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
    ? relative
    : absolute;
};

/**
 * A tool's own instructions to its agent, framed as bb frames them: a text block of its own,
 * `<system_instructions>`, a newline, the instructions, a newline, `</system_instructions>`
 * (bb's `buildPromptContentBlocks`, provider-bridge-acp/src/bridge/bridge.ts). They describe the
 * person's machine — the tool's CLI, its skills on disk — and nothing of it is in the workspace.
 */
const isToolInstructions = (text: string): boolean =>
  text.startsWith("<system_instructions>\n") && text.endsWith("\n</system_instructions>");

/**
 * A prompt's blocks as the turn's input: a tool's own instructions left out (they never reach a
 * Mend session), other text as it is, a file the tool linked as its path
 * relative to the folder, and a file the tool embedded as that path with its text. Null when the
 * prompt holds something a Mend session cannot take (an image, audio), with why.
 */
export const promptTextOf = (
  blocks: ReadonlyArray<PromptBlock>,
  folder: string,
): { readonly text: string } | { readonly refused: string } => {
  const parts: Array<string> = [];
  for (const block of blocks) {
    switch (block.type) {
      case "text":
        if (!isToolInstructions(block.text)) parts.push(block.text);
        break;
      case "resource_link":
        parts.push(`\`${nameOf(block.uri, folder)}\``);
        break;
      case "resource": {
        const name = nameOf(block.resource.uri, folder);
        parts.push(
          block.resource.text === undefined
            ? `\`${name}\``
            : `\`${name}\`:\n\`\`\`\n${block.resource.text}\n\`\`\``,
        );
        break;
      }
      case "image":
      case "audio":
        return { refused: "A Mend session takes text and files, not images or audio" };
    }
  }
  const text = parts.join("\n\n");
  return /\S/.test(text) ? { text } : { refused: "The prompt is empty" };
};
