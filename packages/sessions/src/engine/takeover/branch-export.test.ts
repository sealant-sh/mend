import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  applyAndPushRecoveryBranch,
  sanitizeRecoveryBranchName,
  verifyTailDiffAgainstCapture,
} from "./branch-export.ts";

const git = (cwd: string, args: ReadonlyArray<string>): string =>
  execFileSync("git", [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  })
    .toString("utf8")
    .trim();

describe("branch-export (M3.2 fenced preservation recovery)", () => {
  let tmpRoot: string;
  let bareOrigin: string;
  let seedRepo: string;
  let baseSha: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mend-branch-export-"));
    bareOrigin = path.join(tmpRoot, "origin.git");
    seedRepo = path.join(tmpRoot, "seed");
    fs.mkdirSync(bareOrigin);
    fs.mkdirSync(seedRepo);
    git(bareOrigin, ["init", "--bare"]);
    git(seedRepo, ["init"]);
    fs.writeFileSync(path.join(seedRepo, "README.md"), "hello\n");
    git(seedRepo, ["add", "."]);
    git(seedRepo, ["commit", "-m", "initial"]);
    baseSha = git(seedRepo, ["rev-parse", "HEAD"]);
    git(seedRepo, ["remote", "add", "origin", bareOrigin]);
    git(seedRepo, ["push", "origin", "HEAD:refs/heads/main"]);
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("sanitizes recovery branch names and rejects unsafe refs", () => {
    expect(sanitizeRecoveryBranchName(undefined, "fnp_1234abcd")).toEqual({
      ok: true,
      branchName: "mend/recovered/1234abcd",
    });
    expect(sanitizeRecoveryBranchName("recover/my-edits", "x")).toEqual({
      ok: true,
      branchName: "recover/my-edits",
    });
    for (const bad of ["../escape", "a..b", "foo@{1}", "-leading", "a//b", "bad.lock"]) {
      expect(sanitizeRecoveryBranchName(bad, "x").ok).toBe(false);
    }
  });

  it("distinguishes files already saved in capture N from genuine unsaved tail edits", async () => {
    // PC wrote saved.txt (already in capture N) AND unsaved_tail.txt (after capture N).
    fs.writeFileSync(path.join(seedRepo, "saved.txt"), "in-capture-N\n");
    fs.writeFileSync(path.join(seedRepo, "unsaved_tail.txt"), "after-capture-N\n");
    git(seedRepo, ["add", "-A"]);
    const patch = Buffer.from(git(seedRepo, ["diff", "--cached", "--binary", baseSha]) + "\n");

    const captureDir = path.join(tmpRoot, "capture-n");
    fs.mkdirSync(captureDir);
    fs.writeFileSync(path.join(captureDir, "README.md"), "hello\n");
    fs.writeFileSync(path.join(captureDir, "saved.txt"), "in-capture-N\n");

    const dirtyResult = await verifyTailDiffAgainstCapture({
      cacheRepoPath: bareOrigin,
      captureWorktreeDir: captureDir,
      baseCommitSha: baseSha,
      patchBytes: patch,
      changedFiles: ["saved.txt", "unsaved_tail.txt"],
    });
    expect(dirtyResult).toEqual({
      hasRealTailDelta: true,
      tailFiles: ["unsaved_tail.txt"],
    });

    // When capture N already contains EVERY file in the patch, tail delta is empty -> clean!
    fs.writeFileSync(path.join(captureDir, "unsaved_tail.txt"), "after-capture-N\n");
    const cleanResult = await verifyTailDiffAgainstCapture({
      cacheRepoPath: bareOrigin,
      captureWorktreeDir: captureDir,
      baseCommitSha: baseSha,
      patchBytes: patch,
      changedFiles: ["saved.txt", "unsaved_tail.txt"],
    });
    expect(cleanResult).toEqual({
      hasRealTailDelta: false,
      tailFiles: [],
    });
  });

  it("applies a preserved patch and pushes a real recovery branch to origin", async () => {
    fs.writeFileSync(path.join(seedRepo, "UNSAVED_TAIL.txt"), "precious work\n");
    git(seedRepo, ["add", "-A"]);
    const patch = Buffer.from(git(seedRepo, ["diff", "--cached", "--binary", baseSha]) + "\n");

    const result = await applyAndPushRecoveryBranch({
      cacheRepoPath: bareOrigin,
      remoteUrl: bareOrigin,
      baseCommitSha: baseSha,
      branchName: "mend/recovered/test01",
      patchBytes: patch,
      commitMessage: "Recover unsaved edits from work-laptop",
    });

    expect(result.branchName).toBe("mend/recovered/test01");
    expect(result.pushed).toBe(true);
    expect(result.commitSha).toMatch(/^[0-9a-f]{40}$/);

    const pushedContent = git(bareOrigin, [
      "show",
      "refs/heads/mend/recovered/test01:UNSAVED_TAIL.txt",
    ]);
    expect(pushedContent).toBe("precious work");
  });
});
