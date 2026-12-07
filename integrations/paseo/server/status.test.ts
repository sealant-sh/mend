import { describe, expect, it } from "vitest";

import type { StatusAttached } from "../shared/status";
import { attachedStatus } from "./fixtures";
import type { MendRun } from "./mend-cli";
import { createStatusReader, LINE_COUNTS_EVERY_MS } from "./status";

const printed = (status: StatusAttached): MendRun => ({
  kind: "exited",
  code: 0,
  stdout: `${JSON.stringify({ v: 1, status: "done", data: status })}\n`,
});

/** One Mend agent, with the ACP session id Paseo's kit saved for it. */
const agent = {
  provider: "mend",
  persistence: {
    sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: "mend-acp-1" } })}`,
  },
};

/** A `mend` that answers light reads with the cheap counts and full reads with the git ones. */
const world = () => {
  const calls: string[][] = [];
  let session: Partial<StatusAttached["session"]> = { turnOpen: true };
  let clock = 0;
  const run = async (args: readonly string[]): Promise<MendRun> => {
    calls.push([...args]);
    const light = args.includes("--no-line-counts");
    return printed(
      attachedStatus(session, {
        change: light
          ? { files: 2, additions: null, deletions: null, openComments: 1 }
          : { files: 3, additions: 40, deletions: 5, openComments: 1 },
      }),
    );
  };
  const readStatus = createStatusReader(run, () => clock);
  return {
    calls,
    read: () => readStatus("agent-1", agent),
    turn: (open: boolean) => (session = { turnOpen: open }),
    wait: (ms: number) => (clock += ms),
  };
};

const fullReads = (calls: string[][]) => calls.filter((args) => !args.includes("--no-line-counts"));

describe("the panel's status reads", () => {
  it("reads nothing for an agent that is not Mend's", async () => {
    const mend = world();
    const readStatus = createStatusReader(async () => ({ kind: "missing" }));
    expect(await readStatus("agent-2", { provider: "codex", persistence: null })).toEqual({
      kind: "not-mend",
    });
    expect(mend.calls).toEqual([]);
  });

  it("reads the line counts once, then only the cheap status while a turn runs", async () => {
    const mend = world();
    expect(await mend.read()).toMatchObject({
      status: { change: { files: 3, additions: 40, deletions: 5 } },
    });
    mend.wait(5_000);
    // Between full reads: the last full read's size, files and lines together.
    expect(await mend.read()).toMatchObject({
      status: { change: { files: 3, additions: 40, deletions: 5 } },
    });
    expect(fullReads(mend.calls)).toHaveLength(1);
    expect(mend.calls.every((args) => args.slice(0, 3).join(" ") === "acp status mend-acp-1")).toBe(
      true,
    );
  });

  it("waits 30 s after a full read that fails, as after one that works", async () => {
    const calls: string[][] = [];
    let clock = 0;
    const readStatus = createStatusReader(
      async (args) => {
        calls.push([...args]);
        // The light read works; the full read's git run fails on the server.
        return args.includes("--no-line-counts")
          ? printed(
              attachedStatus(
                { turnOpen: true },
                { change: { files: 2, additions: null, deletions: null, openComments: 0 } },
              ),
            )
          : {
              kind: "exited",
              code: 1,
              stdout: `${JSON.stringify({ v: 1, status: "failed", error: { code: "refused", message: "git failed" } })}\n`,
            };
      },
      () => clock,
    );
    expect(await readStatus("agent-1", agent)).toMatchObject({
      status: { change: { files: 2, additions: null } },
    });
    for (const step of [5_000, 5_000, 5_000]) {
      clock += step;
      await readStatus("agent-1", agent);
    }
    expect(fullReads(calls)).toHaveLength(1);
    clock += LINE_COUNTS_EVERY_MS;
    await readStatus("agent-1", agent);
    expect(fullReads(calls)).toHaveLength(2);
  });

  it("reads them again after 30 s", async () => {
    const mend = world();
    await mend.read();
    mend.wait(LINE_COUNTS_EVERY_MS);
    await mend.read();
    expect(fullReads(mend.calls)).toHaveLength(2);
  });

  it("reads them straight away when the turn ends", async () => {
    const mend = world();
    await mend.read();
    mend.wait(5_000);
    mend.turn(false);
    expect(await mend.read()).toMatchObject({
      status: { session: { turnOpen: false }, change: { additions: 40 } },
    });
    expect(fullReads(mend.calls)).toHaveLength(2);
  });
});
