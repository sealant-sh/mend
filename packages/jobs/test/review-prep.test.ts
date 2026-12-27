import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { SealantWorkspaceId, SessionId, SessionProcessId } from "@mend/domain";
import {
  type AutomationChoice,
  SessionProcess,
  type SessionProcessKind,
} from "@mend/domain/workbench";
import { GitError, StoreConfig, StoreServicesLayer } from "@mend/store";
import { testStore } from "@mend/store/test-store";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  diffDigest,
  diffDigestAcross,
  readFailureAnnotations,
  reviewPassesFor,
  reviewReading,
  type ReviewReading,
  settledAfter,
  settledBefore,
  settledForReview,
  shouldPrepareReview,
} from "../src/review-prep.ts";

const processRow = (kind: SessionProcessKind, live: boolean) =>
  new SessionProcess({
    id: SessionProcessId.make(`${kind}-${live ? "live" : "ended"}`),
    sessionId: SessionId.make("session-1"),
    sealantWorkspaceId: SealantWorkspaceId.make("workspace-1"),
    sealantSessionId: "pty-1",
    sealantRunId: null,
    launchCorrelationId: null,
    serviceId: null,
    attemptOrdinal: null,
    kind,
    harness: kind === "agent-pty" ? "claude" : null,
    providerSessionId: null,
    protocolOptions: null,
    label: kind,
    argv: [],
    status: live ? "running" : "stopped",
    exitCode: null,
    workspacePort: null,
    protocol: "tcp",
    hostPort: null,
    createdAt: new Date(0),
    exitedAt: live ? null : new Date(1),
    updatedAt: new Date(0),
  });

/**
 * The review-prep warning must be diagnosable from the log line alone (observed facts, never a
 * verdict): git's command and stderr, the worktree, and the chain head the read was to come
 * from with its verification state. The cluster's first session logged
 * `Cause([Fail(GitError)])` and named nothing.
 */
describe("review prep: read failure annotations", () => {
  it("carries git's words and the capture the read was to come from", () => {
    const error = new GitError({
      args: ["diff", "--numstat", "4780782", "b4c737f7"],
      cwd: "/var/lib/mend/store/_cache/runner/proj/repo.git",
      exitCode: 128,
      stderr: "fatal: unable to read tree (345a070a)\n",
    });
    const annotations = readFailureAnnotations(error, {
      sessionId: "sess-1",
      worktreeId: "wt-1",
      changeId: "change-1",
      head: { n: 5, id: "cap-5", gitFsck: "failed" },
    });
    expect(annotations).toEqual({
      sessionId: "sess-1",
      worktreeId: "wt-1",
      changeId: "change-1",
      captureN: 5,
      captureId: "cap-5",
      gitFsck: "failed",
      git: "git diff --numstat 4780782 b4c737f7",
      exitCode: 128,
      stderr: "fatal: unable to read tree (345a070a)",
    });
    expect(JSON.stringify(annotations)).not.toContain("Cause(");
  });

  it("says when there is no chain head to name (the co-located store)", () => {
    const error = new GitError({ args: ["status"], cwd: "/wt", exitCode: null, stderr: "" });
    const annotations = readFailureAnnotations(error, {
      sessionId: "s",
      worktreeId: "w",
      changeId: "c",
      head: null,
    });
    expect(annotations["captureN"]).toBeNull();
    expect(annotations["captureId"]).toBeNull();
    expect(annotations["gitFsck"]).toBeNull();
    expect(annotations["git"]).toBe("git status");
  });
});

describe("review prep: which passes a settled session queues", () => {
  const off: { readonly autoTour: AutomationChoice; readonly autoSuggest: AutomationChoice } = {
    autoTour: "off",
    autoSuggest: "off",
  };
  const settingsOff = { autoTour: false, autoSuggest: false };

  it("resolves each switch, the project's choice first and Settings under inherit", () => {
    expect(reviewPassesFor({ origin: "mend", project: off, settings: settingsOff })).toEqual({
      tour: false,
      suggest: false,
    });
    expect(
      reviewPassesFor({
        origin: "mend",
        project: { autoTour: "inherit", autoSuggest: "on" },
        settings: { autoTour: true, autoSuggest: false },
      }),
    ).toEqual({ tour: true, suggest: true });
    expect(
      reviewPassesFor({
        origin: "mend",
        project: { autoTour: "off", autoSuggest: "inherit" },
        settings: { autoTour: true, autoSuggest: true },
      }),
    ).toEqual({ tour: false, suggest: true });
  });

  it("queues the tour for a session started from Slack even with the switch off", () => {
    expect(reviewPassesFor({ origin: "slack", project: off, settings: settingsOff })).toEqual({
      tour: true,
      suggest: false,
    });
  });
});

describe("review prep: when a session has settled for review", () => {
  it("counts a stopped agent whose Services keep the workspace up", () => {
    const stoppedAgentWithServices = [processRow("agent-pty", false), processRow("service", true)];
    expect(settledForReview("idle", stoppedAgentWithServices)).toBe(true);
    expect(settledForReview("stopped", [])).toBe(true);
    expect(settledForReview("completed", [])).toBe(true);
  });

  it("does not count live work, or a workspace no agent ever ran in", () => {
    expect(settledForReview("running", [processRow("agent-pty", true)])).toBe(false);
    expect(
      settledForReview("idle", [processRow("agent-pty", true), processRow("shell", true)]),
    ).toBe(false);
    expect(settledForReview("idle", [processRow("shell", true)])).toBe(false);
    expect(settledForReview("starting", [])).toBe(false);
  });

  it("prepares a protocol session Mend stopped for idleness, as it does a Stop", () => {
    // Between turns the protocol agent is live and the session reads running: nothing to prepare.
    const before = settledForReview("running", [processRow("agent-protocol", true)]);
    expect(before).toBe(false);
    // The idle stop ends the agent the way Stop does, and the session settles `stopped`.
    const after = settledForReview("stopped", [processRow("agent-protocol", false)]);
    expect(after).toBe(true);
    expect(shouldPrepareReview(before, after)).toBe(true);
  });

  it("prepares once, on the move from live work to settled", () => {
    expect(shouldPrepareReview(false, true)).toBe(true);
    // Unknown baseline, still live, or already settled (idle → stopped as the last Service ends).
    expect(shouldPrepareReview(undefined, true)).toBe(false);
    expect(shouldPrepareReview(false, false)).toBe(false);
    expect(shouldPrepareReview(true, true)).toBe(false);
  });
});

/** The readings at which prep runs, folding them as the worker does from `baseline`. */
const prepsAlong = (
  baseline: boolean | undefined,
  readings: ReadonlyArray<ReviewReading>,
): ReadonlyArray<number> => {
  let previous = baseline;
  const preps: Array<number> = [];
  readings.forEach((reading, at) => {
    const settled = settledAfter(previous, reading);
    if (shouldPrepareReview(previous, settled)) preps.push(at);
    previous = settled;
  });
  return preps;
};

describe("review prep: a stop is one settle", () => {
  it("reads stopping apart from live work and settled", () => {
    expect(reviewReading("stopping", [processRow("agent-pty", false)])).toBe("stopping");
    expect(reviewReading("idle", [processRow("agent-pty", false), processRow("shell", true)])).toBe(
      "settled",
    );
    expect(reviewReading("running", [processRow("agent-pty", true)])).toBe("live");
  });

  it("prepares once when an idle session whose agent ended settles through stopping", () => {
    expect(prepsAlong(false, ["settled", "stopping", "settled"])).toEqual([0]);
    expect(prepsAlong(true, ["stopping", "settled"])).toEqual([]);
  });

  it("prepares at the settle when live work stops", () => {
    expect(prepsAlong(false, ["live", "stopping", "settled"])).toEqual([2]);
  });

  it("holds a settle still ahead for a session first seen stopping", () => {
    expect(prepsAlong(undefined, ["stopping", "settled"])).toEqual([1]);
  });
});

describe("review prep: a turn read only after it ended", () => {
  const since = 10;

  it("reads a session settled again as live in between when its live mark moved", () => {
    const previous = settledBefore({ settled: true, liveMark: 12 }, 14, since);
    expect(previous).toBe(false);
    expect(shouldPrepareReview(previous, true)).toBe(true);
  });

  it("keeps the reading while the live mark stays where it was read", () => {
    expect(settledBefore({ settled: true, liveMark: 12 }, 12, since)).toBe(true);
    expect(settledBefore({ settled: false, liveMark: 12 }, 12, since)).toBe(false);
  });

  it("prepares a session never read when it was live after the worker began", () => {
    const previous = settledBefore(undefined, since + 1, since);
    expect(previous).toBe(false);
    expect(shouldPrepareReview(previous, true)).toBe(true);
  });

  it("records a session never read silently when it was last live before the worker began", () => {
    expect(settledBefore(undefined, since, since)).toBeUndefined();
    expect(settledBefore(undefined, 0, since)).toBeUndefined();
  });
});

describe("diffDigestAcross", () => {
  const api = { name: "api", diff: "diff --git a/x b/x\n+one" };

  it("keeps one repository's own digest, so nothing prepared before is prepared again", () => {
    expect(diffDigestAcross([{ name: null, diff: api.diff }])).toBe(diffDigest(api.diff));
  });

  it("moves when any repository's diff does, and not for one that changed nothing", () => {
    const digest = diffDigestAcross([api, { name: "web", diff: "" }]);
    expect(digest).toBe(diffDigestAcross([api]));
    expect(digest).not.toBe(diffDigestAcross([api, { name: "web", diff: api.diff }]));
  });
});

describe("diffDigest", () => {
  it("reads the same content the same, staged or not, and new content as new", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mend-review-digest-"));
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      });
    const write = (file: string, content: string) =>
      fs.writeFileSync(path.join(root, file), content);
    const read = () =>
      Effect.runPromise(
        Effect.flatMap(testStore, (store) => store.diffWorktree(root, "HEAD")).pipe(
          Effect.provide(StoreServicesLayer),
          Effect.provide(StoreConfig.layerFor(root)),
        ),
      );
    try {
      git("init", "-q");
      git("config", "user.email", "review@mend.test");
      git("config", "user.name", "review");
      write("z.txt", "one\ntwo\n");
      git("add", ".");
      git("commit", "-qm", "base");
      write("z.txt", "one\nTWO\n");
      write("a.txt", "new\n");

      const unstaged = await read();
      git("add", "a.txt");
      const staged = await read();
      expect(staged, "staging moved a.txt ahead of z.txt in the read").not.toBe(unstaged);
      expect(diffDigest(staged)).toBe(diffDigest(unstaged));

      write("a.txt", "newer\n");
      expect(diffDigest(await read())).not.toBe(diffDigest(staged));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
