import { createHash } from "node:crypto";

import { ReviewDiffFileView, ReviewDiffHunkView, ReviewRepository } from "@mend/api-contracts";
import {
  ChangeId,
  CheckpointId,
  ProjectId,
  ProjectRepositoryId,
  ReviewCommentId,
  ReviewSliceId,
  Sha,
  WorktreeId,
} from "@mend/domain";
import {
  Change,
  ChangeTour,
  Checkpoint,
  DiffDigest,
  diffTextAcross,
  ReviewSlice,
  TourStop,
} from "@mend/domain/workbench";
import { describe, expect, it } from "vitest";

import type { ReviewCommentDto, ReviewDiffDto } from "./api.ts";
import { changeFileOf, orderedFiles } from "./change-files.ts";
import {
  commentPlace,
  commentsIn,
  repositoriesChangedWords,
  repositoryFiles,
  type RepositoryReview,
  reviewAcross,
  tourAcross,
  tourTextsAcross,
} from "./review-across.ts";
import { anchorFor, assembleInstruction, placeWords } from "./review-comments.ts";
import { stopPlace, stopPlaceWords } from "./tour.ts";

const at = new Date(Date.UTC(2026, 11, 27, 10));
const checkpoint = (name: string, ordinal: number) =>
  Checkpoint.make({
    id: CheckpointId.make(`${name}@${ordinal}`),
    worktreeId: WorktreeId.make(`worktree-${name}`),
    sessionId: null,
    ordinal,
    ref: `refs/mend/checkpoints/${name}/${ordinal}`,
    sha: Sha.make("a".repeat(40)),
    sealantRunId: null,
    seq: 0n,
    trigger: "turn-boundary",
    createdAt: at,
  });
const sliceOf = (name: string) =>
  ReviewSlice.make({
    id: ReviewSliceId.make(`slice-${name}`),
    changeId: ChangeId.make(`change-${name}`),
    checkpointAId: CheckpointId.make(`${name}@0`),
    checkpointBId: CheckpointId.make(`${name}@1`),
    diffDigest: DiffDigest.make("0".repeat(64)),
    createdAt: at,
  });
const repository = (name: string, changed: boolean) =>
  ReviewRepository.make({
    repositoryId: ProjectRepositoryId.make(`repository-${name}`),
    name,
    changeId: ChangeId.make(`change-${name}`),
    branch: "mend/tax-lines",
    baseRef: "main",
    slice: changed ? sliceOf(name) : null,
    checkpointA: checkpoint(name, 0),
    checkpointB: checkpoint(name, 1),
  });
const file = (path: string, additions: number, deletions: number) =>
  ReviewDiffFileView.make({
    oldPath: path,
    newPath: path,
    status: "modified",
    additions,
    deletions,
    binary: false,
    patch: `diff --git a/${path} b/${path}\n`,
    hunks: [
      ReviewDiffHunkView.make({
        header: "@@ -1,9 +1,9 @@",
        oldStart: 1,
        oldLines: 9,
        newStart: 1,
        newLines: 9,
        contextHash: `hash-${path}`,
        patch: "",
      }),
    ],
  });
const reviewOf = (
  name: string,
  files: ReadonlyArray<ReviewDiffDto["files"][number]>,
  over: Partial<ReviewDiffDto> = {},
): ReviewDiffDto => ({
  change: Change.make({
    id: ChangeId.make(`change-${name}`),
    projectId: ProjectId.make("project"),
    worktreeId: WorktreeId.make(`worktree-${name}`),
    sessionId: null,
    branch: "mend/tax-lines",
    baseSha: Sha.make("b".repeat(40)),
    headSha: null,
    createdAt: at,
    updatedAt: at,
  }),
  slice: sliceOf(name),
  checkpointA: checkpoint(name, 0),
  checkpointB: checkpoint(name, 1),
  patch: `patch of ${name}`,
  files,
  anchorFiles: files,
  worktreeChangedSinceSnapshot: false,
  ...over,
});

// Both repositories change a file of the same path: only its repository tells them apart.
const api = reviewOf("api", [file("src/summary.ts", 38, 6), file("src/summary.test.ts", 23, 3)]);
const web = reviewOf("web", [file("src/summary.ts", 54, 7)]);
const parts: ReadonlyArray<RepositoryReview> = [
  { repository: repository("api", true), review: api },
  { repository: repository("web", true), review: web },
  { repository: repository("sdk", false), review: null },
];
const repositories = parts.map((part) => part.repository);
const review = reviewAcross(api, parts);

const comment = (name: string, over: Partial<ReviewCommentDto> = {}): ReviewCommentDto => ({
  id: ReviewCommentId.make(`comment-${name}`),
  changeId: ChangeId.make(`change-${name}`),
  file: "src/summary.ts",
  line: 4,
  endLine: null,
  anchor: null,
  authorKind: "reviewer",
  authorName: "Ada",
  body: "Round per order?",
  kind: "note",
  suggestion: null,
  state: "open",
  evidence: [],
  sentToSessionId: null,
  createdAt: at,
  updatedAt: at,
  ...over,
});

describe("the file list of several repositories", () => {
  const listed = repositoryFiles(repositories, review.files);

  it("lists each repository's files under it, in the project's order", () => {
    expect(listed.map(({ name, additions, deletions }) => [name, additions, deletions])).toEqual([
      ["api", 61, 9],
      ["web", 54, 7],
      ["sdk", 0, 0],
    ]);
    const files = listed.flatMap(({ groups }) => orderedFiles(groups));
    expect(files.map((each) => [each.path, each.repository, `${each.dir}${each.name}`])).toEqual([
      ["api/src/summary.test.ts", "api", "src/summary.test.ts"],
      ["api/src/summary.ts", "api", "src/summary.ts"],
      ["web/src/summary.ts", "web", "src/summary.ts"],
    ]);
  });

  it("counts the ones that changed", () => {
    expect(repositoriesChangedWords(listed)).toBe("2 of 3 repositories changed");
  });
});

describe("a comment in a review of several repositories", () => {
  const own = { changeId: "change-api", sliceId: "slice-api" };

  it("is saved on its file's repository, by the path it has there", () => {
    const anchor = anchorFor(review.files, "web/src/summary.ts", 4, null);
    if (anchor === null) throw new Error("the line is in the diff");
    const target = {
      oldPath: anchor.oldPath,
      newPath: anchor.newPath,
      side: "new" as const,
      startLine: 4,
      endLine: 4,
      hunkContextHash: anchor.hunkContextHash,
    };
    expect(commentPlace(own, repositories, target)).toEqual({
      changeId: "change-web",
      sliceId: "slice-web",
      target: { ...target, oldPath: "src/summary.ts", newPath: "src/summary.ts" },
    });
    // One repository: the paths and the change are as they were.
    expect(commentPlace(own, [], target)).toEqual({ ...own, target });
  });

  it("on the whole change is the worktree's own", () => {
    const target = {
      oldPath: null,
      newPath: null,
      side: null,
      startLine: null,
      endLine: null,
      hunkContextHash: null,
    };
    expect(commentPlace(own, repositories, target)).toEqual({ ...own, target });
  });

  it("says its repository in the list, and its whole path to the agent", () => {
    const [onWeb] = commentsIn("web", false, [comment("web")]);
    const [whole] = commentsIn("api", true, [comment("api", { file: null, line: null })]);
    const [onSdk] = commentsIn("sdk", false, [comment("sdk", { file: null, line: null })]);
    if (onWeb === undefined || whole === undefined || onSdk === undefined)
      throw new Error("a comment went missing");
    expect(onWeb.file).toBe("web/src/summary.ts");
    expect([onWeb, whole, onSdk].map(placeWords)).toEqual([
      "web · summary.ts:4",
      "Whole change",
      "sdk",
    ]);
    const text = assembleInstruction("mend/tax-lines", [onWeb, whole, onSdk]);
    expect(text).toContain("1. /workspace/repo/web/src/summary.ts:4 — ");
    expect(text).toContain("2. the change as a whole — ");
    expect(text).toContain("3. the change in /workspace/repo/sdk as a whole — ");
  });
});

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const stop = (repositoryName: string | undefined, path: string | null) =>
  TourStop.make({
    title: "The total",
    ...(repositoryName === undefined ? {} : { repository: repositoryName }),
    file: path,
    line: path === null ? null : 4,
    endLine: null,
    narration: "Rounds per line.",
    evidence: [],
    grounded: false,
  });

describe("the tour of several repositories", () => {
  it("goes to the file in the stop's own repository", () => {
    const tour = tourAcross(
      ChangeTour.make({
        id: "tour",
        changeId: ChangeId.make("change-api"),
        sessionId: null,
        summary: "",
        approach: null,
        stops: [stop("web", "src/summary.ts"), stop("sdk", null), stop(undefined, null)],
        diffDigest: "digest",
        createdAt: at,
      }),
    );
    const files = review.files.map((each) => changeFileOf(each));
    expect(tour.stops.map((each) => stopPlace(each, files))).toEqual([
      expect.objectContaining({ kind: "line", path: "web/src/summary.ts" }),
      { kind: "change" },
      { kind: "change" },
    ]);
    expect(tour.stops.map(stopPlaceWords)).toEqual(["web · summary.ts:4", "sdk", "Whole change"]);
  });

  it("knows a tour written from exactly these diffs", () => {
    const written = diffTextAcross([
      { name: "api", diff: "patch of api" },
      { name: "web", diff: "patch of web" },
      { name: "sdk", diff: "" },
    ]);
    expect(tourTextsAcross(parts).map(digest)).toContain(digest(written));
  });
});

describe("a review of several repositories", () => {
  it("is behind when any of them is", () => {
    const moved = parts.map((part) =>
      part.repository.name === "web" && part.review !== null
        ? { ...part, review: { ...part.review, worktreeChangedSinceSnapshot: true } }
        : part,
    );
    expect(review.worktreeChangedSinceSnapshot).toBe(false);
    expect(reviewAcross(api, moved).worktreeChangedSinceSnapshot).toBe(true);
  });
});
