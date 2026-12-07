import { captureChildMain } from "@mend/acp/capture";

/**
 * `mend acp capture-checkout`: the child `mend acp` copies the folder in, so its own thread keeps
 * answering the tool while git runs. One job as JSON on stdin; its result as JSON on stdout.
 */
export const acpCaptureCommand = async (): Promise<number> => {
  const chunks: Array<Buffer> = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  process.stdout.write(`${captureChildMain(Buffer.concat(chunks).toString("utf8"))}\n`);
  return 0;
};
