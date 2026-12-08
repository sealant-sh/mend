import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createFencedPreservationManager,
  parseInspectOutput,
  PRESERVATION_TTL_MS,
} from "./fenced-preservation.ts";

describe("fenced-preservation (mend node, SLNT-1589)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mend-fence-pres-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("parses clean and dirty workspace inspection output accurately", () => {
    const clean = parseInspectOutput(
      [
        "MEND_FENCE_STATUS=CLEAN",
        `MEND_FENCE_BASE_SHA=${"a".repeat(40)}`,
        `MEND_FENCE_HEAD_SHA=${"a".repeat(40)}`,
      ].join("\n"),
    );
    expect(clean.status).toBe("CLEAN");
    expect(clean.baseCommitSha).toBe("a".repeat(40));
    expect(clean.changedFiles).toEqual([]);
    expect(clean.patchBytes.byteLength).toBe(0);

    const patch = "diff --git a/tail.txt b/tail.txt\n+unsaved tail\n";
    const dirty = parseInspectOutput(
      [
        "MEND_FENCE_STATUS=DIRTY",
        `MEND_FENCE_BASE_SHA=${"b".repeat(40)}`,
        "MEND_FENCE_FILES_BEGIN",
        "tail.txt",
        "src/app.ts",
        "MEND_FENCE_FILES_END",
        "MEND_FENCE_PATCH_BASE64_BEGIN",
        Buffer.from(patch).toString("base64"),
        "MEND_FENCE_PATCH_BASE64_END",
      ].join("\n"),
    );
    expect(dirty.status).toBe("DIRTY");
    expect(dirty.baseCommitSha).toBe("b".repeat(40));
    expect(dirty.changedFiles).toEqual(["tail.txt", "src/app.ts"]);
    expect(dirty.patchBytes.toString("utf8")).toBe(patch);
  });

  it("auto-cleans stale container silently when no unsaved edits exist", async () => {
    const calls: Array<string> = [];
    const cleanedStates: Array<boolean> = [];
    const manager = createFencedPreservationManager({
      nodeId: "node_1",
      nodeStateRoot: tmpDir,
      runner: async (_cmd, args) => {
        calls.push(args.join(" "));
        if (args[0] === "ps") return { exitCode: 0, stdout: "cid_clean\n", stderr: "" };
        if (args[0] === "inspect") return { exitCode: 0, stdout: "/workspace/repo\n", stderr: "" };
        if (args[0] === "run") {
          return {
            exitCode: 0,
            stdout: `MEND_FENCE_STATUS=CLEAN\nMEND_FENCE_BASE_SHA=${"c".repeat(40)}\n`,
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      verifyOwnedContainer: async (id) => ({
        status: "owned",
        id,
        name: "mend-node-clean",
        running: true,
        controlScope: "scope_1",
      }),
      closeCaptureRelay: async () => {
        calls.push("close-relay");
      },
      cleanupContainerRuntimeState: ({ removeControlAndTls }) => {
        cleanedStates.push(removeControlAndTls);
      },
      createError: (code, message) => Object.assign(new Error(message), { code }),
    });

    const result = await manager.handleFenceNotice({ workspaceId: "ws_clean" });
    expect(result).toEqual({ outcome: "cleaned", hasUnsavedChanges: false });
    expect(calls).toContain("close-relay");
    expect(calls.some((c) => c.startsWith("stop -t 2 cid_clean"))).toBe(true);
    expect(calls.some((c) => c.startsWith("rm -f -v cid_clean"))).toBe(true);
    expect(calls.some((c) => c.startsWith("rmi -f mend-fence-inspect:"))).toBe(true);
    expect(cleanedStates).toEqual([true]);
    expect(manager.listAllMeta()).toEqual([]);
  });

  it("preserves unsaved edits, serves export, is idempotent on retry, and cleans up on discard", async () => {
    const calls: Array<string> = [];
    const patch = "diff --git a/UNSAVED.txt b/UNSAVED.txt\n+from-offline-pc\n";
    let now = 1_700_000_000_000;

    const manager = createFencedPreservationManager({
      nodeId: "node_1",
      nodeStateRoot: tmpDir,
      nowMs: () => now,
      runner: async (_cmd, args) => {
        calls.push(args.join(" "));
        if (args[0] === "ps") return { exitCode: 0, stdout: "cid_dirty\n", stderr: "" };
        if (args[0] === "inspect") return { exitCode: 0, stdout: "/workspace/repo\n", stderr: "" };
        if (args[0] === "run") {
          return {
            exitCode: 0,
            stdout: [
              "MEND_FENCE_STATUS=DIRTY",
              `MEND_FENCE_BASE_SHA=${"d".repeat(40)}`,
              "MEND_FENCE_FILES_BEGIN",
              "UNSAVED.txt",
              "MEND_FENCE_FILES_END",
              "MEND_FENCE_PATCH_BASE64_BEGIN",
              Buffer.from(patch).toString("base64"),
              "MEND_FENCE_PATCH_BASE64_END",
            ].join("\n"),
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      verifyOwnedContainer: async (id) => ({
        status: "owned",
        id,
        name: "mend-node-dirty",
        running: true,
        controlScope: "scope_2",
      }),
      closeCaptureRelay: async () => {},
      cleanupContainerRuntimeState: () => {},
      createError: (code, message) => Object.assign(new Error(message), { code }),
    });

    const first = await manager.handleFenceNotice({
      workspaceId: "ws_dirty",
      runId: "run_dirty",
    });
    expect(first.outcome).toBe("preserved");
    expect(first.hasUnsavedChanges).toBe(true);
    expect(first.changedFiles).toEqual(["UNSAVED.txt"]);
    expect(first.preservationId).toBeDefined();
    // Container layer must NOT be removed while preserved!
    expect(calls.some((c) => c.startsWith("rm -f -v cid_dirty"))).toBe(false);

    // Idempotent retry returns the same preservationId without re-running docker commit/run.
    const callCountBeforeRetry = calls.length;
    const retry = await manager.handleFenceNotice({ workspaceId: "ws_dirty" });
    expect(retry.preservationId).toBe(first.preservationId);
    expect(calls.length).toBe(callCountBeforeRetry);

    // Export returns the exact base64 git patch.
    const exported = await manager.handlePreservationExport({
      preservationId: first.preservationId,
    });
    expect(exported.found).toBe(true);
    if (exported.found) {
      expect(Buffer.from(exported.data, "base64").toString("utf8")).toBe(patch);
      expect(exported.changedFiles).toEqual(["UNSAVED.txt"]);
    }

    // Discard deletes both the saved patch directory and the preserved container.
    const discarded = await manager.handlePreservationDiscard({
      preservationId: first.preservationId,
    });
    expect(discarded).toEqual({ discarded: true, preservationId: first.preservationId });
    expect(calls.some((c) => c.startsWith("rm -f -v cid_dirty"))).toBe(true);
    expect(manager.listAllMeta()).toEqual([]);

    // Re-create & verify 7-day TTL pruning sweeps expired preservations.
    const second = await manager.handleFenceNotice({ workspaceId: "ws_dirty" });
    expect(second.outcome).toBe("preserved");
    now += PRESERVATION_TTL_MS + 1000;
    await manager.pruneExpiredAndOverBudget();
    expect(manager.listAllMeta()).toEqual([]);
  });

  it("keeps the stopped container when inspection is NO_REPO or when server requests capture verification on CLEAN", async () => {
    const calls: Array<string> = [];
    let inspectStatus: "NO_REPO" | "CLEAN" = "NO_REPO";
    const manager = createFencedPreservationManager({
      nodeId: "node_1",
      nodeStateRoot: tmpDir,
      runner: async (_cmd, args) => {
        calls.push(args.join(" "));
        if (args[0] === "ps") return { exitCode: 0, stdout: "cid_keep\n", stderr: "" };
        if (args[0] === "inspect") return { exitCode: 0, stdout: "/workspace/repo\n", stderr: "" };
        if (args[0] === "run") {
          return {
            exitCode: 0,
            stdout:
              inspectStatus === "NO_REPO"
                ? "MEND_FENCE_STATUS=NO_REPO\n"
                : `MEND_FENCE_STATUS=CLEAN\nMEND_FENCE_BASE_SHA=${"e".repeat(40)}\n`,
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      verifyOwnedContainer: async (id) => ({
        status: "owned",
        id,
        name: "mend-node-keep",
        running: true,
        controlScope: "scope_keep",
      }),
      closeCaptureRelay: async () => {},
      cleanupContainerRuntimeState: () => {},
      createError: (code, message) => Object.assign(new Error(message), { code }),
    });

    // 1. NO_REPO must never auto-delete the stopped container.
    const noRepo = await manager.handleFenceNotice({ workspaceId: "ws_norepo", fencedEpoch: 1 });
    expect(noRepo.outcome).toBe("preserved");
    expect(noRepo.hasUnsavedChanges).toBe(true);
    expect(noRepo.baseCommitSha).toBeUndefined();
    expect(calls.some((c) => c.startsWith("rm -f -v cid_keep"))).toBe(false);

    // 2. CLEAN with reason=offline-takeover:verify-capture preserves 0-byte patch + baseCommitSha
    //    so the server can compare against capture N's worktreeTree (catching revert-to-HEAD).
    inspectStatus = "CLEAN";
    const verifyClean = await manager.handleFenceNotice({
      workspaceId: "ws_clean_verify",
      fencedEpoch: 2,
      reason: "offline-takeover:verify-capture",
    });
    expect(verifyClean.outcome).toBe("preserved");
    expect(verifyClean.hasUnsavedChanges).toBe(true);
    expect(verifyClean.baseCommitSha).toBe("e".repeat(40));
    expect(verifyClean.byteSize).toBe(0);
    expect(calls.some((c) => c.startsWith("rm -f -v cid_keep"))).toBe(false);
  });

  it("deduplicates concurrent fence-notice retries while a slow docker commit is in flight", async () => {
    let commitCalls = 0;
    const commitStarted = Promise.withResolvers<void>();
    const commitGate = Promise.withResolvers<void>();
    const patch = "diff --git a/slow.txt b/slow.txt\n+big-repo\n";

    const manager = createFencedPreservationManager({
      nodeId: "node_1",
      nodeStateRoot: tmpDir,
      runner: async (_cmd, args) => {
        if (args[0] === "ps") return { exitCode: 0, stdout: "cid_slow\n", stderr: "" };
        if (args[0] === "inspect") return { exitCode: 0, stdout: "/workspace/repo\n", stderr: "" };
        if (args[0] === "commit") {
          commitCalls += 1;
          commitStarted.resolve();
          await commitGate.promise;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "run") {
          return {
            exitCode: 0,
            stdout: [
              "MEND_FENCE_STATUS=DIRTY",
              `MEND_FENCE_BASE_SHA=${"f".repeat(40)}`,
              "MEND_FENCE_FILES_BEGIN",
              "slow.txt",
              "MEND_FENCE_FILES_END",
              "MEND_FENCE_PATCH_BASE64_BEGIN",
              Buffer.from(patch).toString("base64"),
              "MEND_FENCE_PATCH_BASE64_END",
            ].join("\n"),
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      verifyOwnedContainer: async (id) => ({
        status: "owned",
        id,
        name: "mend-node-slow",
        running: true,
        controlScope: "scope_slow",
      }),
      closeCaptureRelay: async () => {},
      cleanupContainerRuntimeState: () => {},
      createError: (code, message) => Object.assign(new Error(message), { code }),
    });

    const firstPromise = manager.handleFenceNotice({ workspaceId: "ws_slow", fencedEpoch: 4 });
    await commitStarted.promise;
    // Second retry arrives while first docker commit is still running!
    const secondPromise = manager.handleFenceNotice({ workspaceId: "ws_slow", fencedEpoch: 4 });
    commitGate.resolve();

    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(commitCalls).toBe(1);
    expect(second).toEqual(first);
    expect(first.outcome).toBe("preserved");
    expect(first.changedFiles).toEqual(["slow.txt"]);
  });
});
