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
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const SAFE_BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$/;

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
  const res = await execFileAsync("git", [...args], {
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

const sha256File = (filePath: string): string | null => {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      return crypto
        .createHash("sha256")
        .update(`symlink:${fs.readlinkSync(filePath)}`)
        .digest("hex");
    }
    if (!stat.isFile()) return null;
    return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  } catch {
    return null;
  }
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
  readonly tailFiles: ReadonlyArray<string>;
}

/**
 * Applies `patchBytes` onto `baseCommitSha` in a disposable checkout and compares each file
 * named in `changedFiles` against capture `N` (either `captureWorktreeTree` inside
 * `cacheRepoPath` or an already-materialized `captureWorktreeDir`). Only files whose bytes
 * differ from capture `N` (including additions/deletions not present in capture `N`) count
 * as unsaved tail.
 */
export const verifyTailDiffAgainstCapture = async (
  input: VerifyTailDiffInput,
): Promise<VerifyTailDiffResult> => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mend-tail-verify-"));
  const workDir = path.join(tmpRoot, "repo");
  const patchPath = path.join(tmpRoot, "changes.patch");
  try {
    let compareDir = input.captureWorktreeDir ?? null;
    if (
      compareDir === null &&
      typeof input.captureWorktreeTree === "string" &&
      input.captureWorktreeTree.trim().length > 0
    ) {
      compareDir = path.join(tmpRoot, "capture-tree");
      fs.mkdirSync(compareDir, { recursive: true });
      const tmpIdx = path.join(tmpRoot, "cap.idx");
      await runGit(
        ["--git-dir", input.cacheRepoPath, "read-tree", input.captureWorktreeTree.trim()],
        { cwd: tmpRoot, env: { GIT_INDEX_FILE: tmpIdx } },
      );
      await runGit(
        ["--git-dir", input.cacheRepoPath, "--work-tree", compareDir, "checkout-index", "-a", "-f"],
        { cwd: tmpRoot, env: { GIT_INDEX_FILE: tmpIdx } },
      );
    }
    if (compareDir === null) {
      return {
        hasRealTailDelta: input.changedFiles.length > 0,
        tailFiles: input.changedFiles,
      };
    }

    fs.writeFileSync(patchPath, input.patchBytes);
    await runGit(["clone", "--no-hardlinks", "--no-checkout", input.cacheRepoPath, workDir], {
      cwd: tmpRoot,
    });
    const checkoutRef = input.baseCommitSha ?? "HEAD";
    await runGit(["checkout", "--force", checkoutRef], { cwd: workDir });
    try {
      await runGit(["apply", "--binary", "--whitespace=nowarn", patchPath], { cwd: workDir });
    } catch {
      // If patch cannot cleanly apply against cache HEAD, preserve conservatively (never lose edits).
      return {
        hasRealTailDelta: input.changedFiles.length > 0,
        tailFiles: input.changedFiles,
      };
    }

    const tailFiles: Array<string> = [];
    for (const relPath of input.changedFiles) {
      // Guard against unsafe relative paths escaping root.
      const resolvedPc = path.resolve(workDir, relPath);
      const resolvedCap = path.resolve(compareDir, relPath);
      if (
        !resolvedPc.startsWith(`${workDir}${path.sep}`) ||
        !resolvedCap.startsWith(`${compareDir}${path.sep}`)
      ) {
        continue;
      }
      const pcHash = sha256File(resolvedPc);
      const capHash = sha256File(resolvedCap);
      if (pcHash !== capHash) {
        tailFiles.push(relPath);
      }
    }

    return {
      hasRealTailDelta: tailFiles.length > 0,
      tailFiles,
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
  readonly baseCommitSha: string | null;
  readonly branchName: string;
  readonly patchBytes: Buffer;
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
    fs.writeFileSync(patchPath, input.patchBytes);
    await runGit(["clone", "--no-hardlinks", "--no-checkout", input.cacheRepoPath, workDir], {
      cwd: tmpRoot,
    });
    const baseRef = input.baseCommitSha ?? "HEAD";
    try {
      await runGit(["checkout", "-b", input.branchName, baseRef], { cwd: workDir });
    } catch {
      await runGit(["checkout", "-b", input.branchName, "HEAD"], { cwd: workDir });
    }

    try {
      await runGit(["apply", "--binary", "--whitespace=nowarn", patchPath], { cwd: workDir });
    } catch {
      await runGit(["apply", "--3way", "--whitespace=nowarn", patchPath], { cwd: workDir });
    }

    await runGit(["add", "-A"], { cwd: workDir });
    const diffStatus = await runGit(["status", "--porcelain"], { cwd: workDir });
    if (diffStatus.stdout.trim().length === 0) {
      throw new Error("The preserved snapshot contains no changes to commit.");
    }

    await runGit(
      ["-c", "user.name=Mend", "-c", "user.email=mend@local", "commit", "-m", input.commitMessage],
      { cwd: workDir },
    );
    const rev = await runGit(["rev-parse", "HEAD"], { cwd: workDir });
    const commitSha = rev.stdout.trim();

    let savedLocally = false;
    if (
      typeof input.localStorePath === "string" &&
      input.localStorePath.trim().length > 0 &&
      fs.existsSync(input.localStorePath)
    ) {
      await runGit(["push", input.localStorePath, `HEAD:refs/heads/${input.branchName}`], {
        cwd: workDir,
      });
      savedLocally = true;
    }

    let pushed = false;
    if (input.remoteUrl !== null && input.remoteUrl.trim().length > 0) {
      try {
        await runGit(["push", input.remoteUrl, `HEAD:refs/heads/${input.branchName}`], {
          cwd: workDir,
          ...(input.remoteEnv === undefined ? {} : { env: input.remoteEnv }),
        });
        pushed = true;
      } catch (pushError) {
        // When the project's remote is read-only or denies push (e.g. public HTTPS fixture or
        // missing write credentials), keep the recovery branch durably in Mend's project store
        // instead of stranding the owner's unsaved edits.
        if (!savedLocally) {
          throw pushError;
        }
      }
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
