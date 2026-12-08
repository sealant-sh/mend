/**
 * Server-side git helpers for M3.2 fenced preservation recovery (ADR 0030 §5.D, SLNT-1589):
 *
 * 1. `verifyTailDiffAgainstCapture`: compares a waking paired PC's patch against the materialized
 *    files of capture `N` so edits already saved in capture `N` never produce a false-positive
 *    recovery notice (zero cross-machine clock skew).
 * 2. `applyAndPushRecoveryBranch`: applies an exported git patch on top of `baseCommitSha` in a
 *    clean server-side temporary clone of the capture cache, commits it onto a recovery branch,
 *    and pushes using Mend's server-side remote environment (GitHub tokens never leave the server).
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const SAFE_BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$/;
const MAX_DISPLAY_TAIL_FILES = 500;

export const sanitizeRecoveryBranchName = (
  raw: string | undefined,
  fallbackId: string,
):
  | { readonly ok: true; readonly branchName: string }
  | { readonly ok: false; readonly error: string } => {
  if (raw === undefined || raw.trim().length === 0) {
    const suffix = fallbackId.replace(/[^A-Za-z0-9]/g, "").slice(-8) || "recovery";
    return { ok: true, branchName: `mend/recovered/${suffix}` };
  }
  const trimmed = raw.trim();
  if (
    !SAFE_BRANCH_RE.test(trimmed) ||
    trimmed.includes("..") ||
    trimmed.includes("@{") ||
    trimmed.includes("//") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".") ||
    trimmed.endsWith(".lock")
  ) {
    return { ok: false, error: `Invalid recovery branch name "${trimmed}".` };
  }
  return { ok: true, branchName: trimmed };
};

const runGit = async (
  args: ReadonlyArray<string>,
  options: { readonly cwd: string; readonly env?: Readonly<Record<string, string>> },
): Promise<{ readonly stdout: string; readonly stderr: string }> => {
  const res = await execFileAsync("git", ["-c", "core.quotepath=false", ...args], {
    cwd: options.cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      ...options.env,
    },
    maxBuffer: 16 * 1024 * 1024,
  });
  return { stdout: res.stdout, stderr: res.stderr };
};

export interface VerifyTailDiffInput {
  readonly cacheRepoPath: string;
  readonly captureWorktreeDir?: string | null;
  readonly captureWorktreeTree?: string | null;
  readonly baseCommitSha: string | null;
  readonly patchBytes: Buffer;
  readonly changedFiles: ReadonlyArray<string>;
}

export interface VerifyTailDiffResult {
  readonly hasRealTailDelta: boolean;
  readonly totalTailFileCount: number;
  readonly tailFiles: ReadonlyArray<string>;
}

/**
 * Applies `patchBytes` onto `baseCommitSha` in a disposable checkout, writes its complete Git tree,
 * and diffs that complete tree (content, file modes, symlinks, non-ASCII paths, and reverts back to
 * `baseCommitSha`) against capture `N` (`captureWorktreeTree` or `captureWorktreeDir`). The 500-file
 * cap is applied strictly to the display list after checking the complete tree.
 */
export const verifyTailDiffAgainstCapture = async (
  input: VerifyTailDiffInput,
): Promise<VerifyTailDiffResult> => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mend-tail-verify-"));
  const workDir = path.join(tmpRoot, "repo");
  const patchPath = path.join(tmpRoot, "changes.patch");
  try {
    const captureWorktreeTree =
      typeof input.captureWorktreeTree === "string" && input.captureWorktreeTree.trim().length > 0
        ? input.captureWorktreeTree.trim()
        : null;
    const captureWorktreeDir =
      typeof input.captureWorktreeDir === "string" && input.captureWorktreeDir.trim().length > 0
        ? input.captureWorktreeDir
        : null;
    if (captureWorktreeTree === null && captureWorktreeDir === null) {
      return {
        hasRealTailDelta: input.changedFiles.length > 0 || input.patchBytes.byteLength > 0,
        totalTailFileCount: input.changedFiles.length,
        tailFiles: input.changedFiles.slice(0, MAX_DISPLAY_TAIL_FILES),
      };
    }

    // Clone with --shared so workDir can read captureWorktreeTree directly from cacheRepoPath's
    // object store while keeping any newly written trees strictly isolated in workDir.
    await runGit(["clone", "--shared", "--no-checkout", input.cacheRepoPath, workDir], {
      cwd: tmpRoot,
    });
    const checkoutRef = input.baseCommitSha ?? "HEAD";
    await runGit(["checkout", "--force", checkoutRef], { cwd: workDir });

    if (input.patchBytes.byteLength > 0) {
      fs.writeFileSync(patchPath, input.patchBytes);
      try {
        await runGit(["apply", "--binary", "--whitespace=nowarn", patchPath], { cwd: workDir });
      } catch {
        // If patch cannot cleanly apply against cache HEAD, preserve conservatively (never lose edits).
        return {
          hasRealTailDelta: true,
          totalTailFileCount: input.changedFiles.length,
          tailFiles: input.changedFiles.slice(0, MAX_DISPLAY_TAIL_FILES),
        };
      }
    }

    await runGit(["add", "-A"], { cwd: workDir });
    await runGit(["rm", "-rf", "--cached", "--ignore-unmatch", "--", ".sealantd"], {
      cwd: workDir,
    }).catch(() => undefined);
    const pcTreeSha = (await runGit(["write-tree"], { cwd: workDir })).stdout.trim();

    let capTreeSha: string;
    if (captureWorktreeTree !== null) {
      capTreeSha = captureWorktreeTree;
    } else if (captureWorktreeDir !== null) {
      const capIdx = path.join(tmpRoot, "cap.idx");
      const workGitDir = path.join(workDir, ".git");
      await runGit(["--git-dir", workGitDir, "--work-tree", captureWorktreeDir, "add", "-A"], {
        cwd: tmpRoot,
        env: { GIT_INDEX_FILE: capIdx },
      });
      await runGit(
        ["--git-dir", workGitDir, "rm", "-rf", "--cached", "--ignore-unmatch", "--", ".sealantd"],
        { cwd: tmpRoot, env: { GIT_INDEX_FILE: capIdx } },
      ).catch(() => undefined);
      capTreeSha = (
        await runGit(["--git-dir", workGitDir, "write-tree"], {
          cwd: tmpRoot,
          env: { GIT_INDEX_FILE: capIdx },
        })
      ).stdout.trim();
    } else {
      return {
        hasRealTailDelta: input.changedFiles.length > 0 || input.patchBytes.byteLength > 0,
        totalTailFileCount: input.changedFiles.length,
        tailFiles: input.changedFiles.slice(0, MAX_DISPLAY_TAIL_FILES),
      };
    }

    const diff = await runGit(
      ["diff-tree", "-r", "--no-commit-id", "--name-only", "-z", capTreeSha, pcTreeSha],
      { cwd: workDir },
    );
    const allTailFiles = diff.stdout
      .split("\0")
      .filter(
        (relPath) =>
          relPath.length > 0 && relPath !== ".sealantd" && !relPath.startsWith(".sealantd/"),
      );

    return {
      hasRealTailDelta: allTailFiles.length > 0,
      totalTailFileCount: allTailFiles.length,
      tailFiles: allTailFiles.slice(0, MAX_DISPLAY_TAIL_FILES),
    };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
};

export interface ApplyAndPushRecoveryBranchInput {
  readonly cacheRepoPath: string;
  readonly localStorePath?: string | null;
  readonly remoteUrl: string | null;
  readonly remoteEnv?: Readonly<Record<string, string>>;
  /**
   * Resolves the Git push environment against the actual temporary export checkout (`workDir`).
   * Returning `null` or throwing signals policy/signer refusal and skips `git push` completely.
   */
  readonly prepareRemoteEnv?: (workDir: string) => Promise<Readonly<Record<string, string>> | null>;
  readonly baseCommitSha: string | null;
  readonly branchName: string;
  readonly patchBytes: Buffer;
  readonly allowEmptyPatch?: boolean;
  readonly commitMessage: string;
}

export interface ApplyAndPushRecoveryBranchResult {
  readonly branchName: string;
  readonly commitSha: string;
  readonly pushed: boolean;
}

export const applyAndPushRecoveryBranch = async (
  input: ApplyAndPushRecoveryBranchInput,
): Promise<ApplyAndPushRecoveryBranchResult> => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mend-recovery-export-"));
  const workDir = path.join(tmpRoot, "repo");
  const patchPath = path.join(tmpRoot, "changes.patch");
  try {
    await runGit(["clone", "--no-hardlinks", "--no-checkout", input.cacheRepoPath, workDir], {
      cwd: tmpRoot,
    });
    const baseRef = input.baseCommitSha ?? "HEAD";
    try {
      await runGit(["checkout", "-b", input.branchName, baseRef], { cwd: workDir });
    } catch {
      await runGit(["checkout", "-b", input.branchName, "HEAD"], { cwd: workDir });
    }

    if (input.patchBytes.byteLength > 0) {
      fs.writeFileSync(patchPath, input.patchBytes);
      try {
        await runGit(["apply", "--binary", "--whitespace=nowarn", patchPath], { cwd: workDir });
      } catch {
        await runGit(["apply", "--3way", "--whitespace=nowarn", patchPath], { cwd: workDir });
      }
    }

    await runGit(["add", "-A"], { cwd: workDir });
    const diffStatus = await runGit(["status", "--porcelain"], { cwd: workDir });
    const isEmpty = diffStatus.stdout.trim().length === 0;
    if (isEmpty && !(input.patchBytes.byteLength === 0 && input.allowEmptyPatch === true)) {
      throw new Error("The preserved edits contain no changes to commit.");
    }

    await runGit(
      [
        "-c",
        "user.name=Mend",
        "-c",
        "user.email=mend@local",
        "commit",
        ...(isEmpty ? ["--allow-empty"] : []),
        "-m",
        input.commitMessage,
      ],
      { cwd: workDir },
    );
    const rev = await runGit(["rev-parse", "HEAD"], { cwd: workDir });
    const commitSha = rev.stdout.trim();

    let savedLocally = false;
    let localStoreError: unknown = null;
    if (
      typeof input.localStorePath === "string" &&
      input.localStorePath.trim().length > 0 &&
      fs.existsSync(input.localStorePath)
    ) {
      try {
        await runGit(["push", input.localStorePath, `HEAD:refs/heads/${input.branchName}`], {
          cwd: workDir,
        });
        savedLocally = true;
      } catch (err) {
        localStoreError = err;
      }
    }

    let pushed = false;
    let remoteError: unknown = null;
    if (input.remoteUrl !== null && input.remoteUrl.trim().length > 0) {
      let resolvedEnv: Readonly<Record<string, string>> | null = input.remoteEnv ?? null;
      let policyOrSignerRefused = false;
      if (input.prepareRemoteEnv !== undefined) {
        try {
          resolvedEnv = await input.prepareRemoteEnv(workDir);
          if (resolvedEnv === null) {
            policyOrSignerRefused = true;
          }
        } catch (err) {
          policyOrSignerRefused = true;
          remoteError = err;
        }
      }
      if (!policyOrSignerRefused) {
        try {
          await runGit(["push", input.remoteUrl, `HEAD:refs/heads/${input.branchName}`], {
            cwd: workDir,
            ...(resolvedEnv === null ? {} : { env: resolvedEnv }),
          });
          pushed = true;
        } catch (pushError) {
          remoteError = pushError;
        }
      }
    }

    if (!savedLocally && !pushed) {
      if (remoteError !== null) {
        throw remoteError;
      }
      if (localStoreError !== null) {
        throw localStoreError;
      }
      throw new Error("Could not save the recovery branch to the project store or remote.");
    }

    return {
      branchName: input.branchName,
      commitSha,
      pushed,
    };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
};
