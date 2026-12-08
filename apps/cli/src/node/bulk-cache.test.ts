import { describe, expect, it } from "vitest";

import {
  BULK_CACHE_CONTAINER_PATH,
  BULK_CACHE_DEFAULT_ENV,
  bulkCacheMountSpec,
  bulkCacheVolumeName,
  removeBulkCacheVolumeArgs,
} from "./bulk-cache.ts";

describe("paired-node Docker named volume bulk cache (ADR 0030 §5.A, SLNT-1588)", () => {
  it("derives a pairing-scoped Docker volume name, mount spec, removal args, and safe download cache env", () => {
    const volA = bulkCacheVolumeName("node_pc_alpha");
    const volB = bulkCacheVolumeName("node_pc_beta");
    expect(volA).toMatch(/^mend-node-bulk-[0-9a-f]{16}$/);
    expect(volA).not.toBe(volB);
    expect(bulkCacheVolumeName("node_pc_alpha")).toBe(volA);

    expect(bulkCacheMountSpec("node_pc_alpha")).toBe(`${volA}:${BULK_CACHE_CONTAINER_PATH}`);
    expect(removeBulkCacheVolumeArgs("node_pc_alpha")).toEqual(["volume", "rm", "-f", volA]);

    expect(BULK_CACHE_DEFAULT_ENV["NPM_CONFIG_CACHE"]).toBe(`${BULK_CACHE_CONTAINER_PATH}/npm`);
    expect(BULK_CACHE_DEFAULT_ENV["PIP_CACHE_DIR"]).toBe(`${BULK_CACHE_CONTAINER_PATH}/pip`);
    expect(BULK_CACHE_DEFAULT_ENV["UV_CACHE_DIR"]).toBe(`${BULK_CACHE_CONTAINER_PATH}/uv`);
    expect(BULK_CACHE_DEFAULT_ENV["GOMODCACHE"]).toBe(`${BULK_CACHE_CONTAINER_PATH}/gomod`);
    expect(BULK_CACHE_DEFAULT_ENV["PNPM_STORE_DIR"]).toBe(`${BULK_CACHE_CONTAINER_PATH}/pnpm`);
    // CARGO_HOME must NOT be overridden on a shared cache volume.
    expect("CARGO_HOME" in BULK_CACHE_DEFAULT_ENV).toBe(false);
  });
});
