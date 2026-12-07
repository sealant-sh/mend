import { describe, expect, it } from "vitest";

import { AcpClient, MAX_LINE_BYTES } from "../src/acp-client.ts";

const handlers = {
  update: () => undefined,
  permission: async () => ({ outcome: { outcome: "cancelled" as const } }),
  exited: () => undefined,
};

/** A child that runs `script` with Node, in place of `mend acp`. */
const child = (script: string) =>
  new AcpClient({ command: process.execPath, args: ["-e", script], cwd: process.cwd() }, handlers);

describe("the mend acp child", () => {
  it("is ended, and every request answered, when it sends a line too long to be a message", async () => {
    const client = child(
      `process.stdout.write("x".repeat(${MAX_LINE_BYTES + 1024})); setInterval(() => {}, 1000);`,
    );
    // No request timeout: only the bound can answer it.
    const answer = await client.request("initialize", {});
    expect(answer).toMatchObject({ ok: false, failure: { _tag: "Exited" } });
    await client.exited;
  }, 15_000);

  it("answers every request when it stops reading its input", async () => {
    const client = child(`require("node:fs").closeSync(0); setInterval(() => {}, 1000);`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const answers = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        client.request("initialize", { padding: "y".repeat(256 * 1024), index }),
      ),
    );
    expect(answers.every((answer) => !answer.ok)).toBe(true);
    await client.close();
  }, 15_000);

  it("reads a character split across two pieces of output whole", async () => {
    const client = child(`
      process.stdin.once("data", (line) => {
        const { id } = JSON.parse(String(line).split("\\n")[0]);
        const bytes = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, result: { text: "h\u00e9llo" } }) + "\\n");
        const cut = bytes.indexOf(0xc3) + 1;
        process.stdout.write(bytes.subarray(0, cut));
        setTimeout(() => process.stdout.write(bytes.subarray(cut)), 100);
      });
      setInterval(() => {}, 1000);
    `);
    const answer = await client.request("initialize", {});
    expect(answer).toEqual({ ok: true, value: { text: "h\u00e9llo" } });
    await client.close();
  }, 15_000);

  it("ends a child whose input broke even when it ignores SIGTERM", async () => {
    const client = child(
      `process.on("SIGTERM", () => {}); require("node:fs").closeSync(0); setInterval(() => {}, 1000);`,
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    const answers = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        client.request("initialize", { padding: "y".repeat(256 * 1024), index }),
      ),
    );
    expect(answers.every((answer) => !answer.ok)).toBe(true);
    await client.close();
    const ended = await Promise.race([
      client.exited.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 1_000)),
    ]);
    expect(ended).toBe(true);
  }, 20_000);
});
