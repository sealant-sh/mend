import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { attachedStatus } from "./fixtures";
import { answerOf, runMend } from "./mend-cli";

const printed = (envelope: object) => `${JSON.stringify({ v: 1, ...envelope })}\n`;

describe("answerOf", () => {
  it("reads an attached status", () => {
    const status = attachedStatus();
    expect(
      answerOf({ kind: "exited", code: 0, stdout: printed({ status: "done", data: status }) }),
    ).toEqual({ kind: "status", status });
  });

  it("reads a session the first prompt has not made yet", () => {
    const data = { state: "no-session", acpSessionId: "mend-acp-1" };
    expect(
      answerOf({ kind: "exited", code: 0, stdout: printed({ status: "done", data }) }),
    ).toEqual({ kind: "status", status: data });
  });

  it("passes the CLI's error code and words on", () => {
    const stdout = printed({
      status: "failed",
      error: { code: "signed_out", message: "this machine has no Mend login", fix: "mend login" },
    });
    expect(answerOf({ kind: "exited", code: 1, stdout })).toEqual({
      kind: "failed",
      code: "signed_out",
      message: "this machine has no Mend login",
    });
  });

  it("says no-cli when there is no mend on PATH", () => {
    expect(answerOf({ kind: "missing" })).toEqual({ kind: "no-cli" });
  });

  it("calls a timed-out read unreachable", () => {
    expect(answerOf({ kind: "timed-out" })).toMatchObject({ kind: "failed", code: "unreachable" });
  });

  it("refuses output that is not a status, and asks for an update", () => {
    const old = answerOf({ kind: "exited", code: 2, stdout: "mend: unknown command\n" });
    expect(old).toMatchObject({ kind: "failed", code: null });
    const wrong = answerOf({
      kind: "exited",
      code: 0,
      stdout: printed({ status: "done", data: { state: "attached" } }),
    });
    expect(wrong).toMatchObject({ kind: "failed", code: null });
    expect(wrong.kind === "failed" && wrong.message).toContain("Update");
  });

  it("reads the last JSON line when a log line comes before it", () => {
    const stdout = `note: something\n${printed({ status: "done", data: { state: "no-session", acpSessionId: null } })}`;
    expect(answerOf({ kind: "exited", code: 0, stdout })).toEqual({
      kind: "status",
      status: { state: "no-session", acpSessionId: null },
    });
  });
});

describe("runMend", () => {
  const directories: string[] = [];
  afterEach(async () => {
    await Promise.all(
      directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  const fakeMend = async (script: string) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "paseo-mend-"));
    directories.push(dir);
    const file = path.join(dir, "mend");
    await writeFile(file, `#!${process.execPath}\n${script}\n`);
    await chmod(file, 0o755);
    return file;
  };

  it("passes the arguments and returns stdout and the exit code", async () => {
    const mend = await fakeMend(
      `process.stdout.write(JSON.stringify(process.argv.slice(2))); process.exit(4);`,
    );
    await expect(runMend(mend)(["acp", "status", "x", "--json"])).resolves.toEqual({
      kind: "exited",
      code: 4,
      stdout: '["acp","status","x","--json"]',
    });
  });

  it("reports a missing executable", async () => {
    const missing = path.join(os.tmpdir(), "no-such-mend-for-paseo-test");
    await expect(runMend(missing)(["--version"])).resolves.toEqual({ kind: "missing" });
  });

  it("stops the child when the read is cancelled", async () => {
    const mend = await fakeMend(`setTimeout(() => {}, 60_000);`);
    const controller = new AbortController();
    const run = runMend(mend)(["acp", "status"], controller.signal);
    controller.abort();
    await expect(run).resolves.toEqual({ kind: "failed", message: "The read was cancelled" });
  });
});
