/**
 * Node-side fenced-executor preservation & recovery (ADR 0030 §5.D, SLNT-1589).
 *
 * When a paired PC wakes up after an offline server takeover and receives a `fence-notice` RPC:
 * 1. Stops the stale container while preserving its writable layer (never `docker rm` first).
 * 2. Inspects the writable layer inside a network-isolated throwaway container (`--network=none`)
 *    to detect any unsaved edits relative to the worktree's git base commit.
 * 3. If clean: removes the stale container silently (`outcome: "cleaned"`).
 * 4. If dirty: saves a bounded binary-safe git patch + metadata under `<nodeStateRoot>/preserved/`
 *    (enforcing 7-day TTL & 64 MiB disk budget, swept on `4001` revocation), removes stale
 *    container secrets while preserving the stopped container layer, and serves
 *    `preservation.export` and `preservation.discard`.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { CommandRunner } from "./docker-runtime.ts";

export const PRESERVATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const PRESERVATION_DISK_BUDGET_BYTES = 64 * 1024 * 1024;
export const PRESERVATION_MAX_COUNT = 20;
export const PRESERVATION_MAX_EXPORT_BYTES = 2 * 1024 * 1024;
export const PRESERVATION_MAX_CHANGED_FILES = 500;
const INSPECT_COMMIT_TIMEOUT_MS = 5 * 60_000;
const INSPECT_RUN_TIMEOUT_MS = 5 * 60_000;
const VERIFY_CAPTURE_REASON = "offline-takeover:verify-capture";
const PRESERVATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const NODE_MANAGED_LABEL = "mend.node.managed";
const NODE_ID_LABEL = "mend.node.node_id";
const NODE_RUN_ID_LABEL = "mend.node.run_id";
const NODE_WORKSPACE_ID_LABEL = "mend.node.workspace_id";

export interface FencedPreservationMeta {
  readonly preservationId: string;
  readonly workspaceId: string;
  readonly runId?: string;
  readonly worktreeId?: string;
  readonly fencedEpoch?: number;
  readonly containerId: string;
  readonly containerName: string;
  readonly controlScope: string | null;
  readonly baseCommitSha?: string;
  readonly changedFiles: ReadonlyArray<string>;
  readonly changedFileCount: number;
  readonly byteSize: number;
  readonly summary: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export interface OwnedContainerSummary {
  readonly id: string;
  readonly name: string;
  readonly running: boolean;
  readonly controlScope: string | null;
  /** A host-vm runner: its work is on the VM's data disk, not in a container layer. */
  readonly hostVm?: boolean;
}

export interface FencedPreservationDeps {
  readonly nodeId: string;
  readonly nodeStateRoot: string;
  readonly runner: CommandRunner;
  readonly nowMs?: () => number;
  readonly verifyOwnedContainer: (
    containerId: string,
  ) => Promise<
    | { readonly status: "missing" }
    | { readonly status: "foreign"; readonly name: string }
    | ({ readonly status: "owned" } & OwnedContainerSummary)
  >;
  readonly closeCaptureRelay: (containerId: string) => Promise<void>;
  readonly cleanupContainerRuntimeState: (container: {
    readonly id: string;
    readonly name: string;
    readonly controlScope: string | null;
    readonly removeControlAndTls: boolean;
  }) => void;
  readonly createError: (code: string, message: string) => Error;
}

export interface FenceNoticeResult {
  readonly outcome: "cleaned" | "preserved" | "not-found";
  readonly hasUnsavedChanges: boolean;
  readonly preservationId?: string;
  readonly changedFileCount?: number;
  readonly changedFiles?: ReadonlyArray<string>;
  readonly byteSize?: number;
  readonly summary?: string;
  readonly baseCommitSha?: string;
}

export type PreservationExportResult =
  | { readonly found: false }
  | {
      readonly found: true;
      readonly preservationId: string;
      readonly format: "git-patch";
      readonly encoding: "base64";
      readonly data: string;
      readonly byteSize: number;
      readonly changedFiles: ReadonlyArray<string>;
      readonly baseCommitSha?: string;
      readonly summary?: string;
    };

export interface PreservationDiscardResult {
  readonly discarded: boolean;
  readonly preservationId: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asNonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;

const asInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) ? value : undefined;

const isNoSuchContainer = (message: string): boolean =>
  /no such container|is already in progress|not found/i.test(message);

const INSPECT_WORKSPACE_SCRIPT = [
  "set -e",
  'REPO=""',
  'for d in "$MEND_INSPECT_WORKDIR" /workspace/repo /workspace; do',
  '  if [ -n "$d" ] && [ -e "$d/.git" ]; then',
  '    REPO="$d"',
  "    break",
  "  fi",
  "done",
  'if [ -z "$REPO" ]; then',
  '  echo "MEND_FENCE_STATUS=NO_REPO"',
  "  exit 0",
  "fi",
  'git config --global --add safe.directory "$REPO" 2>/dev/null || true',
  'HEAD_SHA=$(git -C "$REPO" rev-parse HEAD 2>/dev/null || true)',
  'BASE_SHA="$HEAD_SHA"',
  'if [ -n "$MEND_BASE_COMMIT_SHA" ] && git -C "$REPO" cat-file -e "${MEND_BASE_COMMIT_SHA}^{commit}" 2>/dev/null; then',
  '  BASE_SHA="$MEND_BASE_COMMIT_SHA"',
  "fi",
  'if [ -z "$BASE_SHA" ]; then',
  '  echo "MEND_FENCE_STATUS=NO_REPO"',
  "  exit 0",
  "fi",
  "TMP_IDX=$(mktemp /tmp/mend-fence-idx.XXXXXX)",
  'trap "rm -f $TMP_IDX" EXIT',
  'GIT_INDEX_FILE="$TMP_IDX" git -C "$REPO" read-tree "$BASE_SHA"',
  'GIT_INDEX_FILE="$TMP_IDX" git -C "$REPO" add -A',
  'GIT_INDEX_FILE="$TMP_IDX" git -C "$REPO" rm -rf --cached --ignore-unmatch -- .sealantd >/dev/null 2>&1 || true',
  'FILES=$(GIT_INDEX_FILE="$TMP_IDX" git -c core.quotepath=false -C "$REPO" diff --cached --name-only "$BASE_SHA")',
  'if [ -z "$FILES" ]; then',
  '  echo "MEND_FENCE_STATUS=CLEAN"',
  '  echo "MEND_FENCE_BASE_SHA=$BASE_SHA"',
  '  echo "MEND_FENCE_HEAD_SHA=$HEAD_SHA"',
  "  exit 0",
  "fi",
  'echo "MEND_FENCE_STATUS=DIRTY"',
  'echo "MEND_FENCE_BASE_SHA=$BASE_SHA"',
  'echo "MEND_FENCE_HEAD_SHA=$HEAD_SHA"',
  'echo "MEND_FENCE_FILES_BEGIN"',
  'printf "%s\\n" "$FILES"',
  'echo "MEND_FENCE_FILES_END"',
  'echo "MEND_FENCE_PATCH_BASE64_BEGIN"',
  'GIT_INDEX_FILE="$TMP_IDX" git -c core.quotepath=false -C "$REPO" diff --cached --binary "$BASE_SHA" | base64 | tr -d "\\r\\n"',
  'echo ""',
  'echo "MEND_FENCE_PATCH_BASE64_END"',
].join("\n");

interface ParsedInspection {
  readonly status: "CLEAN" | "DIRTY" | "NO_REPO";
  readonly baseCommitSha?: string;
  readonly changedFiles: ReadonlyArray<string>;
  readonly patchBytes: Buffer;
}

export const parseInspectOutput = (stdout: string): ParsedInspection => {
  const lines = stdout.split(/\r?\n/);
  let status: "CLEAN" | "DIRTY" | "NO_REPO" = "NO_REPO";
  let baseCommitSha: string | undefined;
  const changedFiles: Array<string> = [];
  const base64Chunks: Array<string> = [];
  let mode: "header" | "files" | "patch" = "header";

  for (const line of lines) {
    if (line === "MEND_FENCE_FILES_BEGIN") {
      mode = "files";
      continue;
    }
    if (line === "MEND_FENCE_FILES_END") {
      mode = "header";
      continue;
    }
    if (line === "MEND_FENCE_PATCH_BASE64_BEGIN") {
      mode = "patch";
      continue;
    }
    if (line === "MEND_FENCE_PATCH_BASE64_END") {
      mode = "header";
      continue;
    }
    if (mode === "files") {
      const trimmed = line.trim();
      if (trimmed.length > 0) changedFiles.push(trimmed);
      continue;
    }
    if (mode === "patch") {
      const trimmed = line.trim();
      if (trimmed.length > 0) base64Chunks.push(trimmed);
      continue;
    }
    if (line.startsWith("MEND_FENCE_STATUS=")) {
      const value = line.slice("MEND_FENCE_STATUS=".length).trim();
      if (value === "CLEAN" || value === "DIRTY" || value === "NO_REPO") {
        status = value;
      }
    } else if (line.startsWith("MEND_FENCE_BASE_SHA=")) {
      const value = line.slice("MEND_FENCE_BASE_SHA=".length).trim();
      if (/^[0-9a-f]{40}$/i.test(value)) {
        baseCommitSha = value;
      }
    }
  }

  const patchBytes =
    base64Chunks.length > 0 ? Buffer.from(base64Chunks.join(""), "base64") : Buffer.alloc(0);
  return {
    status,
    ...(baseCommitSha === undefined ? {} : { baseCommitSha }),
    changedFiles,
    patchBytes,
  };
};

const summarizeChanges = (files: ReadonlyArray<string>): string => {
  if (files.length === 0) return "Unsaved edits";
  if (files.length === 1) return `1 file changed (${files[0]})`;
  const preview = files.slice(0, 3).join(", ");
  return files.length <= 3
    ? `${files.length} files changed (${preview})`
    : `${files.length} files changed (${preview}, and ${files.length - 3} more)`;
};

export const createFencedPreservationManager = (deps: FencedPreservationDeps) => {
  const preservedRoot = path.join(deps.nodeStateRoot, "preserved");
  const nowMs = deps.nowMs ?? (() => Date.now());
  const inFlightFenceNotices = new Map<string, Promise<FenceNoticeResult>>();

  const safeEntryDir = (preservationId: string): string => {
    if (!PRESERVATION_ID_RE.test(preservationId)) {
      throw deps.createError("invalid-params", `Invalid preservationId '${preservationId}'.`);
    }
    return path.join(preservedRoot, preservationId);
  };

  const readMeta = (preservationId: string): FencedPreservationMeta | null => {
    const dir = safeEntryDir(preservationId);
    const metaPath = path.join(dir, "meta.json");
    if (!fs.existsSync(metaPath)) return null;
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      if (!isRecord(parsed)) return null;
      const id = asNonEmptyString(parsed["preservationId"]);
      const workspaceId = asNonEmptyString(parsed["workspaceId"]);
      const containerId = asNonEmptyString(parsed["containerId"]);
      const containerName = asNonEmptyString(parsed["containerName"]);
      const createdAt = asNonEmptyString(parsed["createdAt"]);
      const expiresAt = asNonEmptyString(parsed["expiresAt"]);
      const summary = typeof parsed["summary"] === "string" ? parsed["summary"] : "Unsaved edits";
      const byteSize = asInt(parsed["byteSize"]) ?? 0;
      const changedFileCount = asInt(parsed["changedFileCount"]) ?? 0;
      const rawFiles = parsed["changedFiles"];
      const changedFiles = Array.isArray(rawFiles)
        ? rawFiles.filter((f): f is string => typeof f === "string" && f.length > 0)
        : [];
      if (
        id !== preservationId ||
        workspaceId === undefined ||
        containerId === undefined ||
        containerName === undefined ||
        createdAt === undefined ||
        expiresAt === undefined
      ) {
        return null;
      }
      const runId = asNonEmptyString(parsed["runId"]);
      const worktreeId = asNonEmptyString(parsed["worktreeId"]);
      const fencedEpoch = asInt(parsed["fencedEpoch"]);
      const baseCommitSha = asNonEmptyString(parsed["baseCommitSha"]);
      const controlScope = asNonEmptyString(parsed["controlScope"]) ?? null;
      return {
        preservationId: id,
        workspaceId,
        ...(runId === undefined ? {} : { runId }),
        ...(worktreeId === undefined ? {} : { worktreeId }),
        ...(fencedEpoch === undefined ? {} : { fencedEpoch }),
        containerId,
        containerName,
        controlScope,
        ...(baseCommitSha === undefined ? {} : { baseCommitSha }),
        changedFiles,
        changedFileCount,
        byteSize,
        summary,
        createdAt,
        expiresAt,
      };
    } catch {
      return null;
    }
  };

  const listAllMeta = (): Array<FencedPreservationMeta> => {
    if (!fs.existsSync(preservedRoot)) return [];
    const results: Array<FencedPreservationMeta> = [];
    for (const entry of fs.readdirSync(preservedRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !PRESERVATION_ID_RE.test(entry.name)) continue;
      const meta = readMeta(entry.name);
      if (meta !== null) results.push(meta);
    }
    return results;
  };

  const removeContainerBestEffort = async (containerId: string) => {
    try {
      await deps.runner("docker", ["rm", "-f", "-v", containerId], { timeoutMs: 15_000 });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!isNoSuchContainer(msg)) throw error;
    }
  };

  const deletePreservationEntry = async (meta: FencedPreservationMeta): Promise<void> => {
    try {
      await removeContainerBestEffort(meta.containerId);
    } catch {
      // Best-effort container cleanup during eviction/discard.
    }
    deps.cleanupContainerRuntimeState({
      id: meta.containerId,
      name: meta.containerName,
      controlScope: meta.controlScope,
      removeControlAndTls: true,
    });
    fs.rmSync(safeEntryDir(meta.preservationId), { recursive: true, force: true });
  };

  const pruneExpiredAndOverBudget = async (incomingBytes = 0): Promise<void> => {
    const entries = listAllMeta();
    const currentMs = nowMs();
    const surviving: Array<FencedPreservationMeta> = [];

    for (const entry of entries) {
      const expMs = Date.parse(entry.expiresAt);
      if (Number.isNaN(expMs) || expMs <= currentMs) {
        await deletePreservationEntry(entry);
      } else {
        surviving.push(entry);
      }
    }

    // Evict oldest first when over count or disk budget.
    surviving.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    let totalBytes = surviving.reduce((sum, item) => sum + item.byteSize, 0) + incomingBytes;
    const maxAllowed = incomingBytes > 0 ? PRESERVATION_MAX_COUNT - 1 : PRESERVATION_MAX_COUNT;
    while (
      surviving.length > 0 &&
      (surviving.length > maxAllowed || totalBytes > PRESERVATION_DISK_BUDGET_BYTES)
    ) {
      const oldest = surviving.shift();
      if (oldest === undefined) break;
      totalBytes -= oldest.byteSize;
      await deletePreservationEntry(oldest);
    }
  };

  const findContainerForFence = async (
    workspaceId: string,
    runId?: string,
  ): Promise<OwnedContainerSummary | null> => {
    const queries: Array<ReadonlyArray<string>> = [
      [
        "ps",
        "-aq",
        "--no-trunc",
        "--filter",
        `label=${NODE_MANAGED_LABEL}=true`,
        "--filter",
        `label=${NODE_ID_LABEL}=${deps.nodeId}`,
        "--filter",
        `label=${NODE_WORKSPACE_ID_LABEL}=${workspaceId}`,
      ],
    ];
    if (runId !== undefined) {
      queries.push([
        "ps",
        "-aq",
        "--no-trunc",
        "--filter",
        `label=${NODE_MANAGED_LABEL}=true`,
        "--filter",
        `label=${NODE_ID_LABEL}=${deps.nodeId}`,
        "--filter",
        `label=${NODE_RUN_ID_LABEL}=${runId}`,
      ]);
    }

    for (const args of queries) {
      const listed = await deps.runner("docker", args, { timeoutMs: 10_000 });
      const ids = listed.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      for (const id of ids) {
        const checked = await deps.verifyOwnedContainer(id);
        if (checked.status === "owned") {
          return {
            id: checked.id,
            name: checked.name,
            running: checked.running,
            controlScope: checked.controlScope,
            ...(checked.hostVm === true ? { hostVm: true } : {}),
          };
        }
      }
    }
    return null;
  };

  const stopPreservingLayer = async (container: OwnedContainerSummary): Promise<void> => {
    await deps.closeCaptureRelay(container.id);
    if (!container.running) return;
    try {
      await deps.runner("docker", ["stop", "-t", "2", container.id], { timeoutMs: 10_000 });
    } catch {
      try {
        await deps.runner("docker", ["kill", "--signal=SIGKILL", container.id], {
          timeoutMs: 10_000,
        });
      } catch (killError) {
        const msg = killError instanceof Error ? killError.message : String(killError);
        if (!isNoSuchContainer(msg) && !/is not running/i.test(msg)) {
          throw killError;
        }
      }
    }
  };

  const inspectStoppedContainer = async (
    containerId: string,
    baseCommitSha?: string,
  ): Promise<ParsedInspection> => {
    const workdirRes = await deps.runner(
      "docker",
      ["inspect", "--format", "{{.Config.WorkingDir}}", containerId],
      { timeoutMs: 10_000 },
    );
    const workdir = workdirRes.stdout.trim() || "/workspace";
    const tempImage = `mend-fence-inspect:${crypto.randomBytes(8).toString("hex")}`;
    await deps.runner("docker", ["commit", "--pause=false", containerId, tempImage], {
      timeoutMs: INSPECT_COMMIT_TIMEOUT_MS,
    });
    try {
      const runArgs = [
        "run",
        "--rm",
        "--network=none",
        "--user",
        "0:0",
        "--entrypoint",
        "/bin/sh",
        "-e",
        `MEND_INSPECT_WORKDIR=${workdir}`,
        ...(baseCommitSha === undefined ? [] : ["-e", `MEND_BASE_COMMIT_SHA=${baseCommitSha}`]),
        tempImage,
        "-c",
        INSPECT_WORKSPACE_SCRIPT,
      ];
      const runRes = await deps.runner("docker", runArgs, { timeoutMs: INSPECT_RUN_TIMEOUT_MS });
      return parseInspectOutput(runRes.stdout);
    } finally {
      try {
        await deps.runner("docker", ["rmi", "-f", tempImage], { timeoutMs: 15_000 });
      } catch {
        // Best-effort temp image cleanup.
      }
    }
  };

  const executeFenceNotice = async (input: {
    readonly workspaceId: string;
    readonly runId?: string;
    readonly worktreeId?: string;
    readonly fencedEpoch?: number;
    readonly baseCommitSha?: string;
    readonly reason?: string;
  }): Promise<FenceNoticeResult> => {
    const { workspaceId, runId, worktreeId, fencedEpoch, baseCommitSha, reason } = input;
    const requireServerCaptureCheck = reason === VERIFY_CAPTURE_REASON;

    await pruneExpiredAndOverBudget();

    // Idempotent retry: return existing preserved metadata for this (workspaceId, fencedEpoch)
    // or runId without reporting not-found after the first fence already stopped the container.
    const existing = listAllMeta().find(
      (item) =>
        (item.workspaceId === workspaceId &&
          (fencedEpoch === undefined ||
            item.fencedEpoch === undefined ||
            item.fencedEpoch === fencedEpoch)) ||
        (runId !== undefined && item.runId === runId),
    );
    if (existing !== undefined) {
      return {
        outcome: "preserved",
        hasUnsavedChanges: true,
        preservationId: existing.preservationId,
        changedFileCount: existing.changedFileCount,
        changedFiles: existing.changedFiles,
        byteSize: existing.byteSize,
        summary: existing.summary,
        ...(existing.baseCommitSha === undefined ? {} : { baseCommitSha: existing.baseCommitSha }),
      };
    }

    const container = await findContainerForFence(workspaceId, runId);
    if (container === null) {
      return { outcome: "not-found", hasUnsavedChanges: false };
    }

    await stopPreservingLayer(container);

    if (container.hostVm === true) {
      // A stale VM is stopped, and its data disk kept for the server's next stop or recovery.
      // Its edits are on that disk, which a container-layer inspection cannot read, so nothing is
      // preserved here.
      return { outcome: "not-found", hasUnsavedChanges: false };
    }

    const inspected = await inspectStoppedContainer(container.id, baseCommitSha);
    // Only auto-delete when inspection conclusively proved CLEAN and the server does not need
    // to diff against a dirty capture N (which could differ if the PC reverted files to HEAD).
    // Never delete the stopped layer when inspection is inconclusive (NO_REPO).
    if (inspected.status === "CLEAN" && !requireServerCaptureCheck) {
      await removeContainerBestEffort(container.id);
      deps.cleanupContainerRuntimeState({
        id: container.id,
        name: container.name,
        controlScope: container.controlScope,
        removeControlAndTls: true,
      });
      return { outcome: "cleaned", hasUnsavedChanges: false };
    }

    // Clear container secrets immediately while preserving the stopped container layer & patch.
    deps.cleanupContainerRuntimeState({
      id: container.id,
      name: container.name,
      controlScope: container.controlScope,
      removeControlAndTls: false,
    });

    await pruneExpiredAndOverBudget(inspected.patchBytes.byteLength);

    const preservationId = `pres_${crypto.randomBytes(8).toString("hex")}`;
    const entryDir = safeEntryDir(preservationId);
    fs.mkdirSync(entryDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(entryDir, 0o700);

    const cappedFiles = inspected.changedFiles.slice(0, PRESERVATION_MAX_CHANGED_FILES);
    const createdMs = nowMs();
    const summary =
      inspected.status === "NO_REPO"
        ? "Could not inspect workspace changes"
        : inspected.status === "CLEAN"
          ? "Reverted to base commit"
          : summarizeChanges(inspected.changedFiles);
    const meta: FencedPreservationMeta = {
      preservationId,
      workspaceId,
      ...(runId === undefined ? {} : { runId }),
      ...(worktreeId === undefined ? {} : { worktreeId }),
      ...(fencedEpoch === undefined ? {} : { fencedEpoch }),
      containerId: container.id,
      containerName: container.name,
      controlScope: container.controlScope,
      ...(inspected.baseCommitSha === undefined ? {} : { baseCommitSha: inspected.baseCommitSha }),
      changedFiles: cappedFiles,
      changedFileCount: inspected.changedFiles.length,
      byteSize: inspected.patchBytes.byteLength,
      summary,
      createdAt: new Date(createdMs).toISOString(),
      expiresAt: new Date(createdMs + PRESERVATION_TTL_MS).toISOString(),
    };

    const patchPath = path.join(entryDir, "changes.patch");
    const metaPath = path.join(entryDir, "meta.json");
    fs.writeFileSync(patchPath, inspected.patchBytes, { mode: 0o600 });
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), { mode: 0o600 });

    return {
      outcome: "preserved",
      hasUnsavedChanges: true,
      preservationId: meta.preservationId,
      changedFileCount: meta.changedFileCount,
      changedFiles: meta.changedFiles,
      byteSize: meta.byteSize,
      summary: meta.summary,
      ...(meta.baseCommitSha === undefined ? {} : { baseCommitSha: meta.baseCommitSha }),
    };
  };

  const handleFenceNotice = async (
    params: Record<string, unknown> | undefined,
  ): Promise<FenceNoticeResult> => {
    if (!isRecord(params)) {
      throw deps.createError("invalid-params", "fence-notice requires params object.");
    }
    const workspaceId = asNonEmptyString(params["workspaceId"]);
    if (workspaceId === undefined) {
      throw deps.createError("invalid-params", "fence-notice requires workspaceId.");
    }
    const runId = asNonEmptyString(params["runId"]);
    const worktreeId = asNonEmptyString(params["worktreeId"]);
    const fencedEpoch = asInt(params["fencedEpoch"]);
    const baseCommitSha = asNonEmptyString(params["baseCommitSha"]);
    const reason = asNonEmptyString(params["reason"]);

    const dedupeKey = `${workspaceId}:${fencedEpoch ?? ""}`;
    const running = inFlightFenceNotices.get(dedupeKey);
    if (running !== undefined) {
      return running;
    }

    const promise = executeFenceNotice({
      workspaceId,
      ...(runId === undefined ? {} : { runId }),
      ...(worktreeId === undefined ? {} : { worktreeId }),
      ...(fencedEpoch === undefined ? {} : { fencedEpoch }),
      ...(baseCommitSha === undefined ? {} : { baseCommitSha }),
      ...(reason === undefined ? {} : { reason }),
    }).finally(() => {
      if (inFlightFenceNotices.get(dedupeKey) === promise) {
        inFlightFenceNotices.delete(dedupeKey);
      }
    });
    inFlightFenceNotices.set(dedupeKey, promise);
    return promise;
  };

  const handlePreservationExport = async (
    params: Record<string, unknown> | undefined,
  ): Promise<PreservationExportResult> => {
    if (!isRecord(params)) {
      throw deps.createError("invalid-params", "preservation.export requires params object.");
    }
    const preservationId = asNonEmptyString(params["preservationId"]);
    if (preservationId === undefined || !PRESERVATION_ID_RE.test(preservationId)) {
      throw deps.createError(
        "invalid-params",
        "preservation.export requires a valid preservationId.",
      );
    }
    const requestedMax = asInt(params["maxBytes"]);
    const effectiveMaxBytes =
      requestedMax !== undefined && requestedMax >= 1024
        ? Math.min(requestedMax, PRESERVATION_MAX_EXPORT_BYTES)
        : PRESERVATION_MAX_EXPORT_BYTES;

    await pruneExpiredAndOverBudget();

    const meta = readMeta(preservationId);
    if (meta === null) {
      return { found: false };
    }
    const patchPath = path.join(safeEntryDir(preservationId), "changes.patch");
    if (!fs.existsSync(patchPath)) {
      return { found: false };
    }
    const patchBytes = fs.readFileSync(patchPath);
    if (patchBytes.byteLength > effectiveMaxBytes) {
      throw deps.createError(
        "payload-too-large",
        `Preserved patch (${patchBytes.byteLength} bytes) exceeds export limit (${effectiveMaxBytes} bytes).`,
      );
    }
    return {
      found: true,
      preservationId: meta.preservationId,
      format: "git-patch",
      encoding: "base64",
      data: patchBytes.toString("base64"),
      byteSize: patchBytes.byteLength,
      changedFiles: meta.changedFiles,
      ...(meta.baseCommitSha === undefined ? {} : { baseCommitSha: meta.baseCommitSha }),
      summary: meta.summary,
    };
  };

  const handlePreservationDiscard = async (
    params: Record<string, unknown> | undefined,
  ): Promise<PreservationDiscardResult> => {
    if (!isRecord(params)) {
      throw deps.createError("invalid-params", "preservation.discard requires params object.");
    }
    const preservationId = asNonEmptyString(params["preservationId"]);
    if (preservationId === undefined || !PRESERVATION_ID_RE.test(preservationId)) {
      throw deps.createError(
        "invalid-params",
        "preservation.discard requires a valid preservationId.",
      );
    }

    const meta = readMeta(preservationId);
    if (meta === null) {
      const dir = safeEntryDir(preservationId);
      const existed = fs.existsSync(dir);
      if (existed) fs.rmSync(dir, { recursive: true, force: true });
      return { discarded: existed, preservationId };
    }
    await deletePreservationEntry(meta);
    return { discarded: true, preservationId };
  };

  return {
    handleFenceNotice,
    handlePreservationExport,
    handlePreservationDiscard,
    pruneExpiredAndOverBudget,
    listAllMeta,
  };
};
