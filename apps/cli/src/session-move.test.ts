import { describe, expect, it } from "vitest";

import type { ApiCall } from "./pair.ts";
import { moveCommand, parseMoveArgs } from "./session-move.ts";

const answerMoveRoute = (route: string): unknown => {
  if (route === "/sessions?retained=1") {
    return [{ id: "11111111-2222-3333-4444-555555555555", harness: "claude" }];
  }
  if (route === "/nodes") {
    return [{ id: "node_pc_1", name: "yiannis-pc", status: "online", connected: true }];
  }
  return {
    session: { id: "11111111-2222-3333-4444-555555555555", harness: "claude" },
    outcome: "moved",
    fromPlacement: { kind: "server" },
    toPlacement: {
      kind: "node",
      nodeId: "node_pc_1",
      nodeName: "yiannis-pc",
      runtime: "docker",
    },
    savedCaptureN: 7,
    epoch: 4,
    message: "Moved session to yiannis-pc at capture 7.",
  };
};

describe("mend move (SLNT-1588)", () => {
  it("parses --to, --runtime, --force, and --json flags cleanly", () => {
    const ok = parseMoveArgs([
      "abc12345",
      "--to",
      "yiannis-pc",
      "--runtime",
      "host-vm",
      "--force",
      "--json",
    ]);
    expect(ok).toEqual({
      ok: true,
      parsed: {
        sessionPrefix: "abc12345",
        to: "yiannis-pc",
        runtime: "host-vm",
        force: true,
        json: true,
      },
    });

    const badRuntime = parseMoveArgs(["abc12345", "--to", "server", "--runtime", "docker"]);
    expect(badRuntime.ok).toBe(false);

    const missingTo = parseMoveArgs(["abc12345"]);
    expect(missingTo.ok).toBe(false);
  });

  it("resolves a paired computer by name and posts POST /sessions/:id/move", async () => {
    const calls: Array<{ method: string; route: string; body: unknown }> = [];
    const output: Array<string> = [];

    // Through JSON, as the wire carries it: the fake answers any T the caller reads.
    const api: ApiCall = async (method, route, body) => {
      calls.push({ method, route, body });
      return JSON.parse(JSON.stringify(answerMoveRoute(route)));
    };

    await moveCommand(api, ["11111111", "--to", "yiannis-pc", "--json"], {
      stdout: (line) => output.push(line),
      fail: (msg) => {
        throw new Error(msg);
      },
    });

    expect(calls[2]).toEqual({
      method: "POST",
      route: "/sessions/11111111-2222-3333-4444-555555555555/move",
      body: {
        targetPlacement: { kind: "node", nodeId: "node_pc_1", fallbackToServer: false },
      },
    });
    expect(JSON.parse(output.join("\n"))).toMatchObject({
      outcome: "moved",
      savedCaptureN: 7,
      epoch: 4,
    });
  });
});
