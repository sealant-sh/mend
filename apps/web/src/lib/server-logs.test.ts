import type { ServerLogLine } from "@mend/api-contracts/server-log-events";
import { describe, expect, it } from "vitest";

import {
  EMPTY_SERVER_LOG,
  elapsedWords,
  failureSentence,
  LINES_KEPT,
  launchWords,
  linesText,
  matchesLine,
  servicesOfChoice,
  shownMessage,
  withServerLogEvents,
} from "./server-logs.ts";

const line = (over: Partial<ServerLogLine> = {}): ServerLogLine => ({
  time: "2026-12-25T10:00:00.000Z",
  service: "sealant-worker",
  stream: "stdout",
  level: "info",
  message: "image build step 3/12",
  ...over,
});

const everything = { level: "all", search: "", launch: null } as const;

describe("matchesLine", () => {
  it("keeps lines at or above the level", () => {
    expect(matchesLine(line({ level: "info" }), { ...everything, level: "warn" })).toBe(false);
    expect(matchesLine(line({ level: "warn" }), { ...everything, level: "warn" })).toBe(true);
    expect(matchesLine(line({ level: "error" }), { ...everything, level: "warn" })).toBe(true);
    expect(matchesLine(line({ level: "warn" }), { ...everything, level: "error" })).toBe(false);
  });

  it("finds words in the message or the process, in any case", () => {
    expect(matchesLine(line(), { ...everything, search: "STEP 3" })).toBe(true);
    expect(matchesLine(line(), { ...everything, search: "worker" })).toBe(true);
    expect(matchesLine(line(), { ...everything, search: "boot" })).toBe(false);
  });

  it("narrows to a launch by its workspace or session, wherever the line names it", () => {
    const launch = { workspaceId: "ws-1", sessionId: "s-1" };
    expect(matchesLine(line({ workspaceId: "ws-1" }), { ...everything, launch })).toBe(true);
    expect(matchesLine(line({ sessionId: "s-1" }), { ...everything, launch })).toBe(true);
    expect(matchesLine(line({ message: "boot ws-1" }), { ...everything, launch })).toBe(true);
    expect(matchesLine(line({ workspaceId: "ws-2" }), { ...everything, launch })).toBe(false);
    expect(
      matchesLine(line({ message: "nothing" }), {
        ...everything,
        launch: { workspaceId: null, sessionId: "s-1" },
      }),
    ).toBe(false);
  });
});

describe("withServerLogEvents", () => {
  it("adds lines, marks the catch-up, and starts again on a fresh stream", () => {
    const first = withServerLogEvents(EMPTY_SERVER_LOG, [
      { t: "line", line: line({ message: "a" }) },
      { t: "caught-up" },
      { t: "line", line: line({ message: "b" }) },
    ]);
    expect(first.caughtUp).toBe(true);
    expect(first.lines.map((each) => each.message)).toEqual(["a", "b"]);
    const again = withServerLogEvents(first, [{ t: "line", line: line({ message: "a" }) }], true);
    expect(again.caughtUp).toBe(false);
    expect(again.lines.map((each) => each.message)).toEqual(["a"]);
  });

  it("keeps the newest lines past the cap, and says when the server keeps none", () => {
    const many = Array.from({ length: LINES_KEPT + 5 }, (_, index) => ({
      t: "line" as const,
      line: line({ message: String(index) }),
    }));
    const state = withServerLogEvents(EMPTY_SERVER_LOG, many);
    expect(state.lines).toHaveLength(LINES_KEPT);
    expect(state.lines.at(-1)?.message).toBe(String(LINES_KEPT + 4));
    expect(
      withServerLogEvents(EMPTY_SERVER_LOG, [{ t: "unavailable", message: "not here" }])
        .unavailable,
    ).toBe("not here");
  });
});

describe("words", () => {
  it("says a launch's phase plainly", () => {
    expect(launchWords("building the workspace image · step 24/24")).toBe(
      "Building the workspace image, step 24 of 24",
    );
    expect(launchWords("queued · waiting for a worker")).toBe("Waiting for a free machine");
    expect(launchWords("waiting · the previous session in this worktree is saving")).toBe(
      "The previous session in this worktree is saving",
    );
    expect(launchWords(null)).toBe("Starting");
  });

  it("says how long since", () => {
    const now = new Date("2026-12-25T12:00:00.000Z");
    expect(elapsedWords("2026-12-25T11:59:20.000Z", now)).toBe("40 s");
    expect(elapsedWords("2026-12-25T11:49:00.000Z", now)).toBe("11 min");
    expect(elapsedWords("2026-12-25T09:55:00.000Z", now)).toBe("2 h 5 min");
  });

  it("copies lines as they were printed, and maps each process choice", () => {
    expect(linesText([line()])).toBe(
      "2026-12-25T10:00:00.000Z sealant-worker info image build step 3/12",
    );
    expect(servicesOfChoice("all")).toBeUndefined();
    expect(servicesOfChoice("worker")).toEqual(["sealant-worker"]);
  });

  it("drops the pretty logger's own time and level from a row, and nothing else", () => {
    expect(shownMessage("[23:16:18.125] INFO (#3806): Sent HTTP response {")).toBe(
      "Sent HTTP response {",
    );
    expect(shownMessage("[09:37:17.579] WARN (#1) label=0ms: hello")).toBe("hello");
    expect(shownMessage("[bundle] ready: Mend web")).toBe("[bundle] ready: Mend web");
  });

  it("says why the stream stopped in plain words", () => {
    expect(failureSentence("the event stream was refused with status 403")).toBe(
      "Mend couldn't read the logs: the server refused (403). Only its operators can read them.",
    );
    expect(failureSentence("the event stream stopped unexpectedly")).toBe(
      "Mend couldn't read the logs. Check your connection.",
    );
  });
});
