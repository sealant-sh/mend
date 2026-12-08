import { describe, expect, it } from "vitest";

import type { ApiCall } from "./pair.ts";
import { MendRequestError } from "./server-request.ts";
import { parseTakeoverArgs, takeoverCommand } from "./session-takeover.ts";

class FailSignal extends Error {}

const makeTakeoverApi =
  (opts: {
    readonly harness: string;
    readonly prompt: string;
    readonly refusalReason?: string;
    readonly fencedEpoch: number;
    readonly newEpoch: number;
    readonly baseCaptureN: number;
    readonly preservationRecordId: string;
  }): ApiCall =>
  async (_method, path, body) => {
    if (path.startsWith("/sessions?retained=1")) {
      return JSON.parse(
        JSON.stringify([{ id: "12345678-aaaa-bbbb-cccc-1234567890ab", harness: opts.harness }]),
      );
    }
    const confirm =
      typeof body === "object" &&
      body !== null &&
      "confirmUnsavedLoss" in body &&
      body.confirmUnsavedLoss === true;
    if (!confirm) {
      throw new MendRequestError("http", opts.prompt, 409, {
        call: `POST ${path}`,
        tag: "SessionTakeoverRefused",
        body: {
          _tag: "SessionTakeoverRefused",
          reason: opts.refusalReason ?? "confirmation-required",
          message: opts.prompt,
        },
      });
    }
    return JSON.parse(
      JSON.stringify({
        session: { id: "12345678-aaaa-bbbb-cccc-1234567890ab", harness: opts.harness },
        outcome: "taken-over",
        fencedNodeId: "node_1",
        fencedNodeName: "work-laptop",
        fencedEpoch: opts.fencedEpoch,
        newEpoch: opts.newEpoch,
        baseCaptureN: opts.baseCaptureN,
        preservationRecordId: opts.preservationRecordId,
        message: `Continued session on the server from capture ${opts.baseCaptureN}.`,
      }),
    );
  };

describe("mend takeover CLI (SLNT-1589)", () => {
  it("parses takeover arguments cleanly and rejects non-server --to", () => {
    expect(parseTakeoverArgs(["ses_123"])).toEqual({
      ok: true,
      parsed: { sessionPrefix: "ses_123", yes: false, json: false },
    });
    expect(
      parseTakeoverArgs(["ses_123", "--takeover", "--to", "server", "--yes", "--json"]),
    ).toEqual({
      ok: true,
      parsed: { sessionPrefix: "ses_123", yes: true, json: true },
    });
    expect(parseTakeoverArgs(["ses_123", "--to", "work-laptop"])).toMatchObject({ ok: false });
    expect(parseTakeoverArgs(["--unknown"])).toMatchObject({ ok: false });
    expect(parseTakeoverArgs([])).toMatchObject({ ok: false });
  });

  it("requires confirmation in non-interactive mode and succeeds with --yes", async () => {
    const out: Array<string> = [];
    const api = makeTakeoverApi({
      harness: "claude",
      prompt: "Work written on work-laptop after capture 14 (12 s ago) is not on the server yet.",
      fencedEpoch: 4,
      newEpoch: 5,
      baseCaptureN: 14,
      preservationRecordId: "fnp_1",
    });

    await expect(
      takeoverCommand(api, ["12345678"], {
        isInteractive: false,
        stdout: (line) => out.push(line),
        fail: (msg) => {
          throw new FailSignal(msg);
        },
      }),
    ).rejects.toThrow(/after capture 14 \(12 s ago\).*--yes/);

    await takeoverCommand(api, ["12345678", "--yes", "--json"], {
      isInteractive: false,
      stdout: (line) => out.push(line),
      fail: (msg) => {
        throw new FailSignal(msg);
      },
    });
    expect(JSON.parse(out[0] ?? "{}")).toMatchObject({
      outcome: "taken-over",
      fencedEpoch: 4,
      newEpoch: 5,
      baseCaptureN: 14,
    });
  });

  it("prompts interactively and proceeds when the owner confirms", async () => {
    const out: Array<string> = [];
    const err: Array<string> = [];
    const api = makeTakeoverApi({
      harness: "codex",
      prompt: "Work written on work-laptop after capture 7 is not on the server yet.",
      fencedEpoch: 2,
      newEpoch: 3,
      baseCaptureN: 7,
      preservationRecordId: "fnp_2",
    });

    await takeoverCommand(api, ["12345678"], {
      isInteractive: true,
      promptConfirm: async () => true,
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      fail: (msg) => {
        throw new FailSignal(msg);
      },
    });
    expect(err.join("\n")).toContain("after capture 7");
    expect(out.join("\n")).toContain("Continued session on the server from capture 7.");
    expect(out.join("\n")).not.toContain("epoch");
  });

  it("does not prompt when 409 carries a non-confirmation refusal reason", async () => {
    let prompted = false;
    const api = makeTakeoverApi({
      harness: "codex",
      prompt: "work-laptop is online even if something is not on the server yet.",
      refusalReason: "node-online",
      fencedEpoch: 2,
      newEpoch: 3,
      baseCaptureN: 7,
      preservationRecordId: "fnp_3",
    });

    await expect(
      takeoverCommand(api, ["12345678"], {
        isInteractive: true,
        promptConfirm: async () => {
          prompted = true;
          return true;
        },
        fail: (msg) => {
          throw new FailSignal(msg);
        },
      }),
    ).rejects.toThrow("work-laptop is online");
    expect(prompted).toBe(false);
  });
});
