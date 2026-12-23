import type { ComputeNode, ComputeNodeRuntime } from "@mend/domain/workbench";

const GIB = 1024 ** 3;
/** Minimum free disk space required before routing a cloud launch to a machine (5 GiB). */
export const MIN_CLOUD_DISK_FREE_BYTES = 5 * GIB;
/** Minimum available RAM required before routing a cloud launch to a machine (2 GiB). */
export const MIN_CLOUD_MEMORY_FREE_BYTES = 2 * GIB;
/** Assumed RAM headroom reserved by each in-flight launch reservation (2 GiB). */
export const RESERVATION_MEMORY_BYTES = 2 * GIB;
/** Default lifetime of an in-flight placement reservation before it auto-expires (45 s). */
export const PLACEMENT_RESERVATION_TTL_MS = 45_000;

export interface CloudSelectionOptions {
  /** Exclude the computer the user is sitting at right now when picking an extra cloud machine. */
  readonly excludeNodeId?: string | undefined;
  /** Required runtime (`docker` or `host-vm`), or undefined for auto. */
  readonly runtime?: ComputeNodeRuntime | undefined;
  /** Optional target image digest to reward machines with a warm cache hit. */
  readonly preferredImageDigest?: string | undefined;
}

export interface ScoredCloudNode {
  readonly node: ComputeNode;
  readonly score: number;
  readonly effectiveFreeMemoryBytes: number;
  readonly effectiveActiveWorkspaces: number;
  readonly maxWorkspaces: number;
}

/** Default concurrent session cap when an older daemon did not report `maxWorkspaces`. */
export const defaultMaxWorkspacesForMemory = (memoryBytes: number): number => {
  const gib = memoryBytes / GIB;
  if (gib <= 8) return 1;
  return Math.max(1, Math.min(32, Math.floor((gib - 4) / 4)));
};

const nodeHasUsableRuntime = (
  node: ComputeNode,
  requested: ComputeNodeRuntime | undefined,
): boolean => {
  const supported = node.capabilities?.runtimes ?? [];
  if (requested !== undefined) return supported.includes(requested);
  return supported.includes("host-vm") || supported.includes("docker");
};

/**
 * Pure free-resource score for one candidate machine in Mend Cloud (0–100, higher is freer):
 * - Free RAM headroom: up to 45 pts
 * - Free session slot ratio: up to 30 pts
 * - Free CPU headroom: up to 20 pts
 * - Warm image cache hit: up to 5 pts
 *
 * Returns `null` when a hard filter disqualifies the machine (offline, revoked, draining,
 * excluded, incompatible runtime, at max capacity, or below disk/RAM safety floors).
 */
export const scoreCloudNode = (
  node: ComputeNode,
  pendingReservations: number,
  options: CloudSelectionOptions = {},
): ScoredCloudNode | null => {
  if (node.revokedAt !== null || node.status !== "online") return null;
  if (options.excludeNodeId !== undefined && node.id === options.excludeNodeId) return null;
  const caps = node.capabilities;
  if (caps === null) return null;
  if (caps.draining === true) return null;
  if (!nodeHasUsableRuntime(node, options.runtime)) return null;

  const pending = Math.max(0, Math.floor(pendingReservations));
  const maxWorkspaces = caps.maxWorkspaces ?? defaultMaxWorkspacesForMemory(caps.memoryBytes);
  const effectiveActiveWorkspaces = (caps.activeWorkspaces ?? 0) + pending;
  if (effectiveActiveWorkspaces >= maxWorkspaces) return null;

  if (caps.diskFreeBytes > 0 && caps.diskFreeBytes < MIN_CLOUD_DISK_FREE_BYTES) {
    return null;
  }

  const observedFreeMem =
    caps.memoryAvailableBytes !== undefined
      ? caps.memoryAvailableBytes
      : Math.floor(caps.memoryBytes * 0.5);
  const effectiveFreeMemoryBytes = Math.max(
    0,
    observedFreeMem - pending * RESERVATION_MEMORY_BYTES,
  );
  if (caps.memoryBytes > 0 && effectiveFreeMemoryBytes < MIN_CLOUD_MEMORY_FREE_BYTES) {
    return null;
  }

  const freeRamScore = Math.min(1, effectiveFreeMemoryBytes / (32 * GIB)) * 45;
  const freeSlotScore = ((maxWorkspaces - effectiveActiveWorkspaces) / maxWorkspaces) * 30;
  const cpuRatio =
    caps.cpuLoad1m !== undefined && caps.cpuCount > 0
      ? Math.max(0, Math.min(1, 1 - caps.cpuLoad1m / caps.cpuCount))
      : 0.75;
  const freeCpuScore = cpuRatio * 20;
  const warmCacheScore =
    options.preferredImageDigest !== undefined &&
    caps.cachedImageDigests.includes(options.preferredImageDigest)
      ? 5
      : 0;

  return {
    node,
    score: Math.round((freeRamScore + freeSlotScore + freeCpuScore + warmCacheScore) * 100) / 100,
    effectiveFreeMemoryBytes,
    effectiveActiveWorkspaces,
    maxWorkspaces,
  };
};

/**
 * Ranks all eligible Mend Cloud machines by most free resources first, with deterministic
 * tie-breakers (free memory -> fewer active sessions -> name -> id).
 */
export const rankCloudNodes = (
  nodes: ReadonlyArray<ComputeNode>,
  pendingByNodeId: Readonly<Record<string, number>> = {},
  options: CloudSelectionOptions = {},
): ReadonlyArray<ScoredCloudNode> => {
  const scored: Array<ScoredCloudNode> = [];
  for (const node of nodes) {
    const entry = scoreCloudNode(node, pendingByNodeId[node.id] ?? 0, options);
    if (entry !== null) scored.push(entry);
  }
  return scored.toSorted((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    if (a.effectiveFreeMemoryBytes !== b.effectiveFreeMemoryBytes) {
      return b.effectiveFreeMemoryBytes - a.effectiveFreeMemoryBytes;
    }
    if (a.effectiveActiveWorkspaces !== b.effectiveActiveWorkspaces) {
      return a.effectiveActiveWorkspaces - b.effectiveActiveWorkspaces;
    }
    const byName = a.node.name.localeCompare(b.node.name);
    if (byName !== 0) return byName;
    return a.node.id.localeCompare(b.node.id);
  });
};

/** Picks the single cloud machine with the most free resources, or null if none qualify. */
export const selectBestCloudNode = (
  nodes: ReadonlyArray<ComputeNode>,
  pendingByNodeId: Readonly<Record<string, number>> = {},
  options: CloudSelectionOptions = {},
): ScoredCloudNode | null => rankCloudNodes(nodes, pendingByNodeId, options)[0] ?? null;

/**
 * Short-lived in-memory placement reservation tracker so concurrent cloud launches spread
 * across machines before the next 20 s heartbeat updates `activeWorkspaces`.
 */
export interface PlacementReservationTracker {
  readonly reserve: (nodeId: string, nowMs: number) => () => void;
  readonly snapshot: (nowMs: number) => Readonly<Record<string, number>>;
}

export const createPlacementReservationTracker = (
  ttlMs = PLACEMENT_RESERVATION_TTL_MS,
): PlacementReservationTracker => {
  const entries = new Map<number, { readonly nodeId: string; readonly expiresAt: number }>();
  let nextId = 1;

  const prune = (nowMs: number): void => {
    for (const [id, entry] of entries) {
      if (entry.expiresAt <= nowMs) entries.delete(id);
    }
  };

  return {
    reserve: (nodeId, nowMs) => {
      prune(nowMs);
      const id = nextId;
      nextId += 1;
      entries.set(id, { nodeId, expiresAt: nowMs + ttlMs });
      return () => {
        entries.delete(id);
      };
    },
    snapshot: (nowMs) => {
      prune(nowMs);
      const counts: Record<string, number> = {};
      for (const entry of entries.values()) {
        counts[entry.nodeId] = (counts[entry.nodeId] ?? 0) + 1;
      }
      return counts;
    },
  };
};
