import * as fs from "node:fs";
import * as path from "node:path";

/** Mount path inside paired-node workspace containers (outside `/workspace/repo`). */
export const BULK_CACHE_CONTAINER_PATH = "/var/cache/mend-bulk";

const BULK_CACHE_SUBDIRS = ["pnpm", "npm", "pip", "uv", "gomod", "cargo"] as const;

/** Default package-manager cache env vars backed by the local paired-node bulk cache. */
export const BULK_CACHE_DEFAULT_ENV: Readonly<Record<string, string>> = {
  PNPM_STORE_DIR: `${BULK_CACHE_CONTAINER_PATH}/pnpm`,
  NPM_CONFIG_CACHE: `${BULK_CACHE_CONTAINER_PATH}/npm`,
  PIP_CACHE_DIR: `${BULK_CACHE_CONTAINER_PATH}/pip`,
  UV_CACHE_DIR: `${BULK_CACHE_CONTAINER_PATH}/uv`,
  GOMODCACHE: `${BULK_CACHE_CONTAINER_PATH}/gomod`,
  CARGO_HOME: `${BULK_CACHE_CONTAINER_PATH}/cargo`,
};

/** Resolve the per-node local bulk cache path inside the mode-0700 scoped node state root. */
export const resolveBulkCacheDir = (nodeStateRoot: string): string =>
  path.join(nodeStateRoot, "bulk-cache");

/**
 * Ensure the local per-node bulk cache exists on disk (ADR 0030 §5.A, SLNT-1588).
 *
 * The parent `nodeStateRoot` stays mode `0700` (private to the local OS user), while the
 * cache subdirectories use `0o1777` so per-person container UIDs inside workspaces can read
 * and write shared package caches without permission errors.
 */
export const ensureBulkCacheDir = (nodeStateRoot: string): string => {
  fs.mkdirSync(nodeStateRoot, { recursive: true, mode: 0o700 });
  const cacheDir = resolveBulkCacheDir(nodeStateRoot);
  fs.mkdirSync(cacheDir, { recursive: true, mode: 0o755 });
  try {
    fs.chmodSync(cacheDir, 0o755);
  } catch {
    // Best-effort on filesystems without POSIX chmod semantics.
  }
  for (const sub of BULK_CACHE_SUBDIRS) {
    const subPath = path.join(cacheDir, sub);
    fs.mkdirSync(subPath, { recursive: true, mode: 0o1777 });
    try {
      fs.chmodSync(subPath, 0o1777);
    } catch {
      // Best-effort on filesystems without POSIX chmod semantics.
    }
  }
  return cacheDir;
};

/** Best-effort removal of the per-node local bulk cache (called on node revocation). */
export const removeBulkCacheDir = (nodeStateRoot: string): void => {
  try {
    fs.rmSync(resolveBulkCacheDir(nodeStateRoot), { recursive: true, force: true });
  } catch {
    // Best-effort cleanup.
  }
};
