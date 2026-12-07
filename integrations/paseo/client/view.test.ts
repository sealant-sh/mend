import { describe, expect, it } from "vitest";

import { attachedStatus } from "../server/fixtures";
import type { PanelAnswer } from "../shared/status";
import { panelViewOf, refreshEveryOf } from "./view";

const status = (value: Parameters<typeof attachedStatus>[0] = {}): PanelAnswer => ({
  kind: "status",
  status: attachedStatus(value),
});

const viewOf = (answer: PanelAnswer | undefined, last = attachedStatus()) =>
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

  it("keeps the last session when Mend stops answering, with the failure beside it", () => {
    const result = viewOf({ kind: "failed", code: "unreachable", message: "Mend did not answer" });
    expect(result.view).toMatchObject({ kind: "session", title: "Fix the flaky login test" });
    expect(result.stale).toMatchObject({ title: "Mend is not answering" });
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
