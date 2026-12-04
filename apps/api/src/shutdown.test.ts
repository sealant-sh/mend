import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { Cause, Exit } from "effect";
import { describe, expect, it } from "vitest";

import { signalTeardown, type StopSignal } from "./shutdown.ts";

const CHILD = fileURLToPath(new URL("../test/support/shutdown-child.ts", import.meta.url));

/** The child's exit code and what it printed, once `signal` has stopped it after it was ready. */
const stopWith = (signal: StopSignal) =>
  new Promise<{ readonly code: number | null; readonly output: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [CHILD], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const deadline = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`the child did not stop: ${output}`));
    }, 15_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (text: string) => {
      const ready = !output.includes("ready") && `${output}${text}`.includes("ready");
      output += text;
      if (ready) child.kill(signal);
    });
    child.stderr.on("data", (text: Buffer) => {
      output += text.toString();
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      clearTimeout(deadline);
      resolve({ code, output });
    });
  });

describe("stopping the server", () => {
  it("runs every finalizer and exits 143 on SIGTERM", async () => {
    const { code, output } = await stopWith("SIGTERM");
    expect(output).toContain("finalized");
    expect(code).toBe(143);
  });

  it("runs every finalizer and exits 130 on SIGINT", async () => {
    const { code, output } = await stopWith("SIGINT");
    expect(output).toContain("finalized");
    expect(code).toBe(130);
  });
});

/** The code `signalTeardown` exits with for `exit`, after `signal` or none. */
const codeOf = (exit: Exit.Exit<unknown, unknown>, signal: StopSignal | undefined) => {
  let code: number | undefined;
  signalTeardown(() => signal)(exit, (exitCode) => {
    code = exitCode;
  });
  return code;
};

describe("signalTeardown", () => {
  it("leaves a failure's code to Effect, even after a signal", () => {
    expect(codeOf(Exit.fail("boom"), "SIGTERM")).toBe(1);
  });

  it("exits 0 when the program ends by itself", () => {
    expect(codeOf(Exit.void, undefined)).toBe(0);
  });

  it("exits 130 for an interruption no signal asked for", () => {
    expect(codeOf(Exit.failCause(Cause.interrupt()), undefined)).toBe(130);
  });
});
