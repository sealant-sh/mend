import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import { z } from "zod";

import { acpStatus, type PanelAnswer } from "../shared/status";

/** How one run of the `mend` CLI ended. `missing`: no `mend` on the daemon machine's PATH. */
export type MendRun =
  | { readonly kind: "exited"; readonly code: number | null; readonly stdout: string }
  | { readonly kind: "missing" }
  | { readonly kind: "timed-out" }
  | { readonly kind: "failed"; readonly message: string };

/** Runs `mend` with `args` and reports how it ended; never throws. */
export type MendRunner = (args: readonly string[], signal?: AbortSignal) => Promise<MendRun>;

/** A status read makes about five requests to Mend; past this, Mend is not answering. */
const RUN_TIMEOUT_MS = 15_000;
/** `mend acp status --json` prints one small object; anything far past that is not it. */
const MAX_STDOUT_BYTES = 1024 * 1024;

const isMissingExecutable = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

/**
 * The `mend` on the daemon machine's PATH, the one Paseo starts `mend acp` with. It runs in the
 * daemon's environment, so it reads the same login as every other `mend` command there.
 */
export const runMend =
  (command = "mend"): MendRunner =>
  async (args, signal) => {
    const child = spawnProcess(command, [...args], {
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    // stderr carries logs only; drain it so the child never blocks on a full pipe.
    child.stderr?.resume();
    const chunks: Buffer[] = [];
    let size = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const lifetime = new AbortController();

    const ended = new Promise<MendRun>((resolve) => {
      child.once("error", (error) =>
        resolve(
          isMissingExecutable(error)
            ? { kind: "missing" }
            : { kind: "failed", message: error.message },
        ),
      );
      child.once("close", (code) =>
        resolve({ kind: "exited", code, stdout: Buffer.concat(chunks).toString("utf8") }),
      );
    });
    const overflowed = new Promise<MendRun>((resolve) => {
      child.stdout?.on("data", (chunk: Buffer) => {
        size += chunk.byteLength;
        if (size > MAX_STDOUT_BYTES)
          resolve({ kind: "failed", message: "mend printed more than a status" });
        else chunks.push(chunk);
      });
    });
    const timedOut = new Promise<MendRun>((resolve) => {
      timer = setTimeout(() => resolve({ kind: "timed-out" }), RUN_TIMEOUT_MS);
    });
    const cancelled = new Promise<MendRun>((resolve) => {
      if (signal === undefined) return;
      const onAbort = () => resolve({ kind: "failed", message: "The read was cancelled" });
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true, signal: lifetime.signal });
    });

    const run = await Promise.race([ended, overflowed, timedOut, cancelled]);
    clearTimeout(timer);
    lifetime.abort();
    if (child.exitCode === null && child.signalCode === null)
      await terminateProcess(child).catch(() => undefined);
    return run;
  };

/** The CLI's v1 envelope, as far as the panel reads it. */
const envelope = z.object({
  v: z.literal(1),
  status: z.string(),
  data: z.unknown().optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
});

export const lastJsonLine = (stdout: string): unknown => {
  const line = stdout
    .split("\n")
    .map((text) => text.trim())
    .findLast((text) => text.startsWith("{"));
  if (line === undefined) return undefined;
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
};

/** What one `mend acp status --json` run tells the panel. */
export const answerOf = (run: MendRun): PanelAnswer => {
  switch (run.kind) {
    case "missing":
      return { kind: "no-cli" };
    case "timed-out":
      return { kind: "failed", code: "unreachable", message: "Mend did not answer in time" };
    case "failed":
      return { kind: "failed", code: null, message: run.message };
    case "exited": {
      const parsed = envelope.safeParse(lastJsonLine(run.stdout));
      if (!parsed.success)
        return {
          kind: "failed",
          code: null,
          message:
            run.code === 0
              ? "This mend printed no status the plugin can read. Update mend."
              : "mend acp status failed. Update mend, then try again.",
        };
      const { status, data, error } = parsed.data;
      if (status !== "done")
        return {
          kind: "failed",
          code: error?.code ?? null,
          message: error?.message ?? `mend acp status ended ${status}`,
        };
      const read = acpStatus.safeParse(data);
      return read.success
        ? { kind: "status", status: read.data }
        : {
            kind: "failed",
            code: null,
            message:
              "This mend printed a status the plugin cannot read. Update the plugin or mend.",
          };
    }
  }
};
