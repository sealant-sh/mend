import { describe, expect, it } from "vitest";

import { attachedStatus } from "../server/fixtures";
import type { PanelAnswer } from "../shared/status";
import { type LastRead, lastReadAfter, panelViewOf, refreshEveryOf } from "./view";

const status = (value: Parameters<typeof attachedStatus>[0] = {}): PanelAnswer => ({
  kind: "status",
  status: attachedStatus(value),
});

const waiting = attachedStatus({ status: "waiting", ask: { kind: "question", subject: "Which?" } });
const lastRead: LastRead = { status: waiting, at: "13:02" };

const viewOf = (answer: PanelAnswer | undefined, last: LastRead | null = lastRead) =>
  panelViewOf({ answer, error: null, last: answer?.kind === "failed" ? last : null });

describe("panelViewOf", () => {
  it("shows loading before the first read", () => {
    expect(viewOf(undefined).view).toEqual({ kind: "loading" });
  });

  it("words a running session with what its agent does", () => {
    const { view } = viewOf(status());
    expect(view).toMatchObject({
      kind: "session",
      title: "Fix the flaky login test",
      server: "mend.example.com",
      status: { label: "Running", tone: "accent" },
      detail: "Running a command: pnpm test",
      change: "3 files · +120 −14",
      comments: "2 open review comments",
    });
  });

  it("reads a conversation between turns as a completed turn, not as running", () => {
    const { view } = viewOf(status({ status: "running", turnOpen: false, activity: null }));
    expect(view).toMatchObject({ status: { label: "Turn completed · observed" } });
  });

  it("says what a waiting session waits for", () => {
    const { view } = viewOf(
      status({ status: "waiting", ask: { kind: "command", subject: "rm -rf dist" } }),
    );
    expect(view).toMatchObject({
      status: { label: "Waiting for you", tone: "warning" },
      ask: "The agent wants to run a command: rm -rf dist",
    });
  });

  it("shows why a failed session failed, in Mend's words", () => {
    const { view } = viewOf(
      status({ status: "failed", failure: "harness exited with code 1", activity: null }),
    );
    expect(view).toMatchObject({
      status: { label: "Failed" },
      detail: "harness exited with code 1",
    });
  });

  it("words a finished session as observed", () => {
    expect(viewOf(status({ status: "completed", turnOpen: false })).view).toMatchObject({
      status: { label: "Completed · observed", tone: "success" },
    });
  });

  it("has a notice for no session yet and for a session that is gone", () => {
    expect(
      viewOf({ kind: "status", status: { state: "no-session", acpSessionId: "mend-acp-1" } }).view,
    ).toMatchObject({ kind: "notice", title: "No session yet" });
    expect(
      viewOf({
        kind: "status",
        status: { state: "gone", acpSessionId: "a", sessionId: "b" },
      }).view,
    ).toMatchObject({ kind: "notice", title: "The session is gone" });
  });

  it("tells a signed-out person to sign in, without the stale session", () => {
    const result = viewOf({ kind: "failed", code: "signed_out", message: "no login" });
    expect(result.view).toMatchObject({ kind: "notice", command: "mend login" });
    expect(result.stale).toBeNull();
  });

  it("keeps the last session when Mend stops answering, marked stale and with no approval link", () => {
    const result = viewOf({ kind: "failed", code: "unreachable", message: "Mend did not answer" });
    expect(result.view).toMatchObject({
      kind: "session",
      title: "Fix the flaky login test",
      asOf: "13:02",
      // The request may have been answered or closed since: no "Answer in Mend" for it.
      ask: null,
    });
    expect(result.stale).toMatchObject({
      title: "Mend is not answering",
      body: expect.stringContaining("Showing what Mend said at 13:02"),
    });
  });

  it("shows a failed plugin RPC beside the read it keeps, not only before the first read", () => {
    const result = panelViewOf({
      answer: status({ status: "waiting", ask: { kind: "question", subject: "Which?" } }),
      error: new Error("Plugin RPC timed out"),
      last: lastRead,
    });
    expect(result.view).toMatchObject({ kind: "session", asOf: "13:02", ask: null });
    expect(result.stale).toMatchObject({
      title: "Mend could not be read",
      body: expect.stringContaining("Plugin RPC timed out"),
    });
  });

  it("drops the kept session for good when access is lost, so a later failure cannot bring it back", () => {
    for (const lost of [
      { kind: "status", status: { state: "gone", acpSessionId: "a", sessionId: "b" } },
      { kind: "failed", code: "signed_out", message: "no login" },
      { kind: "failed", code: "other_server", message: "recorded against another server" },
      { kind: "no-cli" },
    ] satisfies PanelAnswer[]) {
      const kept = lastReadAfter(lost, lastRead, "13:05");
      expect(kept, lost.kind).toBeNull();
      // The next read fails for a moment: nothing of the old session or its approval comes back.
      const later = panelViewOf({
        answer: { kind: "failed", code: "unreachable", message: "Mend did not answer" },
        error: null,
        last: kept,
      });
      expect(later.view).toMatchObject({ kind: "notice", title: "Mend is not answering" });
    }
  });

  it("keeps the newest session read through a missed read, and replaces it with the next", () => {
    const missed = lastReadAfter(
      { kind: "failed", code: "unreachable", message: "x" },
      lastRead,
      "13:05",
    );
    expect(missed).toBe(lastRead);
    expect(lastReadAfter(status(), lastRead, "13:06")).toMatchObject({ at: "13:06" });
  });

  it("offers a Service only the Mend host reaches by its tunnel, never as a link", () => {
    const { view } = viewOf({
      kind: "status",
      status: attachedStatus(
        {},
        {
          services: [
            {
              name: "vite",
              state: "reachable",
              url: null,
              reach: "tunnel",
              connect: "mend service connect vite",
            },
          ],
          linksReach: "this-machine",
        },
      ),
    });
    expect(view).toMatchObject({
      services: [{ name: "vite", url: null, connect: "mend service connect vite" }],
      linksNote: expect.stringContaining("machine Paseo's daemon runs on"),
    });
  });

  it("links to installing mend when it is missing", () => {
    expect(viewOf({ kind: "no-cli" }).view).toMatchObject({
      kind: "notice",
      link: { label: "Install mend" },
    });
  });

  it("shows what Mend has counted: the files alone before the line counts are read", () => {
    const counted = (change: {
      files: number | null;
      additions: number | null;
      deletions: number | null;
    }) =>
      viewOf({
        kind: "status",
        status: attachedStatus({}, { change: { ...change, openComments: 0 } }),
      }).view;
    expect(counted({ files: 2, additions: null, deletions: null })).toMatchObject({
      change: "2 files",
      comments: null,
    });
    expect(counted({ files: null, additions: null, deletions: null })).toMatchObject({
      change: null,
    });
  });

  it("says when the worktree has no change and no preview yet", () => {
    const { view } = viewOf({
      kind: "status",
      status: attachedStatus(
        {},
        { change: null, previews: [], previewsUnprepared: "preview not prepared" },
      ),
    });
    expect(view).toMatchObject({
      change: null,
      comments: null,
      previewsNote: "preview not prepared",
    });
  });
});

describe("refreshEveryOf", () => {
  it("reads a session at work every 5 s and a quiet one every 30 s", () => {
    expect(refreshEveryOf({ appActive: true, agentBusy: false, answer: status() })).toBe(5_000);
    expect(
      refreshEveryOf({
        appActive: true,
        agentBusy: false,
        answer: status({ status: "running", turnOpen: false }),
      }),
    ).toBe(30_000);
    expect(refreshEveryOf({ appActive: true, agentBusy: false, answer: undefined })).toBe(30_000);
  });

  it("reads every 5 s from the moment Paseo says the agent works, before Mend's session says so", () => {
    expect(
      refreshEveryOf({
        appActive: true,
        agentBusy: true,
        answer: { kind: "status", status: { state: "no-session", acpSessionId: "mend-acp-1" } },
      }),
    ).toBe(5_000);
  });

  it("reads nothing in the background or for an agent that is not Mend's", () => {
    expect(refreshEveryOf({ appActive: false, agentBusy: false, answer: status() })).toBe(false);
    expect(
      refreshEveryOf({ appActive: true, agentBusy: false, answer: { kind: "not-mend" } }),
    ).toBe(false);
  });
});
