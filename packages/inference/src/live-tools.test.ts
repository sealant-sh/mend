import { sealantPlatformMock } from "@mend/sealant/test-client";
import { ChangesRepo, RunsRepo } from "@mend/db";
import { Change, ChangeId, IssueId, Run, RunId, SealantRunId } from "@mend/domain";
import { type PlatformRun, type PlatformRunChanges, runChangesOf } from "@mend/sealant";
import { Effect, Layer, Stream } from "effect";
import { describe, expect, it } from "vitest";

import { exitedEvent } from "./change-pass.test-fixtures.ts";
import { readChangeLayer, readRecordingLayer } from "./live-tools.ts";
import { ReadChange, ReadRecording } from "./tools.ts";

const NOW = new Date("2026-10-05T10:00:00.000Z");
const CHANGE = ChangeId.make("change-1");
const ISSUE = IssueId.make("issue-1");

/** Uncommitted work: no committed range, so read_change falls back to the run's changes. */
const change = new Change({
  id: CHANGE,
  issueId: ISSUE,
  branch: "mend/fix-login",
  baseSha: null,
  headSha: null,
  prNumber: null,
  prUrl: null,
  freshness: "current",
  movedBaseSha: null,
  createdAt: NOW,
  updatedAt: NOW,
});

const run = new Run({
  id: RunId.make("run-1"),
  issueId: ISSUE,
  changeId: CHANGE,
  kind: "initial",
  sealantRunId: SealantRunId.make("sealant-run-1"),
  sealantWorkspaceId: null,
  status: "completed",
  outcome: "completed",
  summary: null,
  failureBrief: null,
  lastSeenSequence: 0n,
  startedAt: NOW,
  settledAt: NOW,
  createdAt: NOW,
  updatedAt: NOW,
});

/** The run, as sealant reports it once it ended. */
const platformRun: PlatformRun = {
  id: "sealant-run",
  status: "completed",
  exitCode: 0,
  errorMessage: null,
};

const readChange = (changes: PlatformRunChanges) =>
  Effect.gen(function* () {
    const tool = yield* ReadChange;
    return yield* tool.read(CHANGE);
  }).pipe(
    Effect.provide(
      readChangeLayer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ChangesRepo, { byId: () => Effect.succeed(change) }),
            Layer.mock(RunsRepo, { listForIssue: () => Effect.succeed([run]) }),
            sealantPlatformMock({
              readRun: () => Effect.succeed(platformRun),
              runChanges: () => Effect.succeed(runChangesOf(changes)),
            }),
          ),
        ),
      ),
    ),
  );

describe("read_change from a run's changes (sealant#313)", () => {
  it("says the changes were not read, and why, in place of an empty diff", async () => {
    const error = await Effect.runPromise(
      Effect.flip(
        readChange({
          files: [],
          diff: "",
          available: false,
          unavailableReason: "no reading of the run's changes was recorded",
        }),
      ),
    );
    expect(error.tool).toBe("read_change");
    expect(error.message).toBe("changes not read · no reading of the run's changes was recorded");
  });

  it("says the changes were not read when sealant gave no reason", async () => {
    const error = await Effect.runPromise(
      Effect.flip(readChange({ files: [], diff: "", available: false })),
    );
    expect(error.message).toBe("changes not read · sealant gave no reason");
  });

  it("shows a reading sealant made, empty or not", async () => {
    const diff = "--- a/src/login.ts\n+++ b/src/login.ts\n+retry once\n";
    const view = await Effect.runPromise(
      readChange({
        files: [{ path: "src/login.ts", change: "modified" }],
        diff: diff,
        available: true,
      }),
    );
    expect(view.diff).toBe(diff);
    expect(view.files.map((file) => ({ ...file }))).toEqual([
      { path: "src/login.ts", additions: 1, deletions: 0 },
    ]);

    const empty = await Effect.runPromise(readChange({ files: [], diff: "", available: true }));
    expect(empty.diff).toBe("");
    expect(empty.files).toEqual([]);
  });
});

describe("live recording tool", () => {
  it("keeps sealant's monotonic counter verbatim instead of making an invalid Date", async () => {
    const layer = readRecordingLayer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(RunsRepo, { byId: () => Effect.succeed(run) }),
          sealantPlatformMock({
            readRun: () => Effect.succeed(platformRun),
            recordTimeline: () => Stream.make({ ...exitedEvent(), occurredAt: "27010301602537" }),
          }),
        ),
      ),
    );
    const events = await Effect.runPromise(
      Effect.flatMap(ReadRecording, (tool) => tool.read(run.id)).pipe(Effect.provide(layer)),
    );
    expect(events).toMatchObject([
      { sequence: 3n, occurredAt: null, monotonicTimestamp: "27010301602537" },
    ]);
  });
});
