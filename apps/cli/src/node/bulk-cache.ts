import * as crypto from "node:crypto";

/** Mount path inside paired-node workspace containers (outside `/workspace/repo`). */
export const BULK_CACHE_CONTAINER_PATH = "/var/cache/mend-bulk";

/**
 * Default package-manager download cache env vars backed by the pairing-scoped Docker named volume.
 *
 * Intentionally excludes `CARGO_HOME` so Cargo credentials and `cargo install` binaries stay in
 * each user's workspace home rather than a shared cache volume.
 */
export const BULK_CACHE_DEFAULT_ENV: Readonly<Record<string, string>> = {
  PNPM_STORE_DIR: `${BULK_CACHE_CONTAINER_PATH}/pnpm`,
  NPM_CONFIG_CACHE: `${BULK_CACHE_CONTAINER_PATH}/npm`,
  PIP_CACHE_DIR: `${BULK_CACHE_CONTAINER_PATH}/pip`,
  UV_CACHE_DIR: `${BULK_CACHE_CONTAINER_PATH}/uv`,
  GOMODCACHE: `${BULK_CACHE_CONTAINER_PATH}/gomod`,
};

/**
 * Resolve the pairing-scoped Docker named volume for a paired node's local bulk cache
 * (ADR 0030 §5.A, SLNT-1588). Using a Docker named volume instead of a host bind mount avoids
 * host `chmod`/symlink trust boundaries and container-UID permission issues on revocation.
 */
export const bulkCacheVolumeName = (nodeId: string): string => {
  const hash = crypto.createHash("sha256").update(nodeId).digest("hex").slice(0, 16);
  return `mend-node-bulk-${hash}`;
};

/** Docker `-v` mount argument mounting the pairing's bulk cache volume at `/var/cache/mend-bulk`. */
export const bulkCacheMountSpec = (nodeId: string): string =>
  `${bulkCacheVolumeName(nodeId)}:${BULK_CACHE_CONTAINER_PATH}`;

/** Docker CLI arguments to remove the pairing's bulk cache named volume on revocation (`4001`). */
export const removeBulkCacheVolumeArgs = (nodeId: string): ReadonlyArray<string> => [
  "volume",
  "rm",
  "-f",
  bulkCacheVolumeName(nodeId),
];
