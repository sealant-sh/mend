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
      totalTailFileCount: 1,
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
      totalTailFileCount: 0,
      tailFiles: [],
    });
  });

  it("detects revert-to-HEAD after capture N, non-ASCII filenames (café.md), and file-mode changes", async () => {
    // 1. Revert-to-HEAD: capture N had an uncommitted edit to README.md; PC reverted it to HEAD
    //    (empty 0-byte patch relative to baseSha). Complete tree diff MUST detect README.md!
    const captureRevertDir = path.join(tmpRoot, "capture-revert");
    fs.mkdirSync(captureRevertDir);
    fs.writeFileSync(path.join(captureRevertDir, "README.md"), "uncommitted-in-capture-N\n");
    const revertResult = await verifyTailDiffAgainstCapture({
      cacheRepoPath: bareOrigin,
      captureWorktreeDir: captureRevertDir,
      baseCommitSha: baseSha,
      patchBytes: Buffer.alloc(0),
      changedFiles: [],
    });
    expect(revertResult).toEqual({
      hasRealTailDelta: true,
      totalTailFileCount: 1,
      tailFiles: ["README.md"],
    });

    // 2. Non-ASCII filename (café.md) added after capture N.
    fs.writeFileSync(path.join(seedRepo, "café.md"), "bonjour\n");
    git(seedRepo, ["add", "-A"]);
    const unicodePatch = Buffer.from(
      git(seedRepo, ["-c", "core.quotepath=false", "diff", "--cached", "--binary", baseSha]) + "\n",
    );
    const captureAsciiDir = path.join(tmpRoot, "capture-ascii");
    fs.mkdirSync(captureAsciiDir);
    fs.writeFileSync(path.join(captureAsciiDir, "README.md"), "hello\n");
    const unicodeResult = await verifyTailDiffAgainstCapture({
      cacheRepoPath: bareOrigin,
      captureWorktreeDir: captureAsciiDir,
      baseCommitSha: baseSha,
      patchBytes: unicodePatch,
      changedFiles: ["café.md"],
    });
    expect(unicodeResult).toEqual({
      hasRealTailDelta: true,
      totalTailFileCount: 1,
      tailFiles: ["café.md"],
    });

    // 3. File-mode change (chmod +x) on a file whose bytes already match capture N.
    fs.unlinkSync(path.join(seedRepo, "café.md"));
    fs.writeFileSync(path.join(seedRepo, "script.sh"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
    git(seedRepo, ["add", "-A"]);
    const modePatch = Buffer.from(
      git(seedRepo, ["-c", "core.quotepath=false", "diff", "--cached", "--binary", baseSha]) + "\n",
    );
    const captureModeDir = path.join(tmpRoot, "capture-mode");
    fs.mkdirSync(captureModeDir);
    fs.writeFileSync(path.join(captureModeDir, "README.md"), "hello\n");
    fs.writeFileSync(path.join(captureModeDir, "script.sh"), "#!/bin/sh\necho hi\n", {
      mode: 0o644,
    });
    const modeResult = await verifyTailDiffAgainstCapture({
      cacheRepoPath: bareOrigin,
      captureWorktreeDir: captureModeDir,
      baseCommitSha: baseSha,
      patchBytes: modePatch,
      changedFiles: ["script.sh"],
    });
    expect(modeResult).toEqual({
      hasRealTailDelta: true,
      totalTailFileCount: 1,
      tailFiles: ["script.sh"],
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

  it("skips git push on policy/signer refusal and fails cleanly when neither local store nor remote succeeds", async () => {
    fs.writeFileSync(path.join(seedRepo, "POLICY_GUARD.txt"), "guarded\n");
    git(seedRepo, ["add", "-A"]);
    const patch = Buffer.from(git(seedRepo, ["diff", "--cached", "--binary", baseSha]) + "\n");

    // 1. Policy/signer refusal + local store available: MUST NOT push to writable bareOrigin,
    //    and MUST save locally with pushed: false.
    const localStore = path.join(tmpRoot, "local-store.git");
    fs.mkdirSync(localStore);
    git(localStore, ["init", "--bare"]);
    const seenWorkDirs: Array<string> = [];
    const localOnly = await applyAndPushRecoveryBranch({
      cacheRepoPath: bareOrigin,
      localStorePath: localStore,
      remoteUrl: bareOrigin,
      prepareRemoteEnv: async (workDir) => {
        seenWorkDirs.push(workDir);
        throw new Error("Source policy refused remote destination");
      },
      baseCommitSha: baseSha,
      branchName: "mend/recovered/policy01",
      patchBytes: patch,
      commitMessage: "Recover guarded edits",
    });
    expect(localOnly.pushed).toBe(false);
    expect(seenWorkDirs).toHaveLength(1);
    expect(seenWorkDirs[0]).toContain("mend-recovery-export-");
    // Branch exists in localStore, NOT in bareOrigin (remote push was strictly skipped!).
    expect(git(localStore, ["show", "refs/heads/mend/recovered/policy01:POLICY_GUARD.txt"])).toBe(
      "guarded",
    );
    expect(() =>
      git(bareOrigin, ["rev-parse", "--verify", "refs/heads/mend/recovered/policy01"]),
    ).toThrow();

    // 2. Zero destinations (no local store + policy refusal): MUST reject so snapshot stays intact!
    await expect(
      applyAndPushRecoveryBranch({
        cacheRepoPath: bareOrigin,
        localStorePath: null,
        remoteUrl: bareOrigin,
        prepareRemoteEnv: async () => {
          throw new Error("Source policy refused remote destination");
        },
        baseCommitSha: baseSha,
        branchName: "mend/recovered/zero01",
        patchBytes: patch,
        commitMessage: "Should fail cleanly",
      }),
    ).rejects.toThrow("Source policy refused remote destination");

    // 3. Zero destinations (no local store + null remoteUrl): MUST also reject!
    await expect(
      applyAndPushRecoveryBranch({
        cacheRepoPath: bareOrigin,
        localStorePath: null,
        remoteUrl: null,
        baseCommitSha: baseSha,
        branchName: "mend/recovered/zero02",
        patchBytes: patch,
        commitMessage: "Should fail cleanly",
      }),
    ).rejects.toThrow(/Could not save the recovery branch/);
  });
});
