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
 * bb's own instructions to its agent, exactly as bb sends them: the prompt's first block, a text
 * block of its own, `<system_instructions>`, a newline, the instructions, a newline,
 * `</system_instructions>`, with the person's text in the blocks after it (bb's
 * `buildPromptContentBlocks`, provider-bridge-acp/src/bridge/bridge.ts). They describe the
 * person's machine (bb's CLI, its skills on disk) and nothing of it is in the workspace. Anything
 * short of all of that is the person's own text.
 */
const isBbInstructions = (blocks: ReadonlyArray<PromptBlock>, index: number): boolean => {
  const block = blocks[index];
  return (
    index === 0 &&
    block?.type === "text" &&
    block.text.startsWith("<system_instructions>\n") &&
    block.text.endsWith("\n</system_instructions>") &&
    blocks.slice(1).some((later) => later.type === "text")
  );
};

/**
 * A prompt's blocks as the turn's input: bb's own instructions left out when the tool is bb (they
 * never reach a Mend session), other text as it is, a file the tool linked as its path
 * relative to the folder, and a file the tool embedded as that path with its text. Null when the
 * prompt holds something a Mend session cannot take (an image, audio), with why.
 */
export const promptTextOf = (
  blocks: ReadonlyArray<PromptBlock>,
  folder: string,
  bb: boolean,
): { readonly text: string } | { readonly refused: string } => {
  const parts: Array<string> = [];
  for (const [index, block] of blocks.entries()) {
    switch (block.type) {
      case "text":
        if (!(bb && isBbInstructions(blocks, index))) parts.push(block.text);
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
