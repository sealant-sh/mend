import { spawn } from "node:child_process";

/** What `spawnSync(…, { encoding: "utf8" })` answers, for the fields these callers read. */
export interface CapturedSpawn {
  /** The exit code; null when a signal ended the process or it never started. */
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Set when the process could not be started at all (`ENOENT`, `EACCES`). */
  readonly error: Error | undefined;
}

/**
 * Run a command to its end and keep what it printed, without blocking the event loop: the
 * asynchronous counterpart of `spawnSync(command, args, { encoding: "utf8", cwd })`. Never
 * rejects; a process that could not start answers with `error` set, as `spawnSync` does.
 */
export const spawnCaptured = (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd?: string } = {},
): Promise<CapturedSpawn> =>
  new Promise((resolve) => {
    const stdout: Array<Buffer> = [];
    const stderr: Array<Buffer> = [];
    let error: Error | undefined;
    const child = spawn(command, [...args], {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    let settled = false;
    const settle = (status: number | null) => {
      if (settled) return;
      settled = true;
      resolve({
        status,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        error,
      });
    };
    child.once("error", (cause) => {
      error = cause;
      // A process that never started may close nothing: answer now.
      if (child.pid === undefined) settle(null);
    });
    child.once("close", settle);
  });
