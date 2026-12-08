import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  BULK_CACHE_CONTAINER_PATH,
  BULK_CACHE_DEFAULT_ENV,
  ensureBulkCacheDir,
  removeBulkCacheDir,
  resolveBulkCacheDir,
} from "./bulk-cache.ts";

const tempRoots: Array<string> = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("paired-node local bulk cache (ADR 0030 §5.A, SLNT-1588)", () => {
  it("creates mode-0700 parent state root and writable package cache subdirectories, then removes cleanly", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mend-bulk-cache-test-"));
    tempRoots.push(tmp);
    const nodeStateRoot = path.join(tmp, "n-abc123");

    const cacheDir = ensureBulkCacheDir(nodeStateRoot);
    expect(cacheDir).toBe(resolveBulkCacheDir(nodeStateRoot));
    expect(fs.statSync(nodeStateRoot).mode & 0o777).toBe(0o700);
    expect(fs.existsSync(path.join(cacheDir, "pnpm"))).toBe(true);
    expect(fs.existsSync(path.join(cacheDir, "npm"))).toBe(true);
    expect(fs.existsSync(path.join(cacheDir, "pip"))).toBe(true);
    expect(fs.existsSync(path.join(cacheDir, "uv"))).toBe(true);
    expect(fs.existsSync(path.join(cacheDir, "gomod"))).toBe(true);
    expect(fs.existsSync(path.join(cacheDir, "cargo"))).toBe(true);
    expect(BULK_CACHE_DEFAULT_ENV["PNPM_STORE_DIR"]).toBe(`${BULK_CACHE_CONTAINER_PATH}/pnpm`);

    removeBulkCacheDir(nodeStateRoot);
    expect(fs.existsSync(cacheDir)).toBe(false);
    expect(fs.existsSync(nodeStateRoot)).toBe(true);
  });
});
