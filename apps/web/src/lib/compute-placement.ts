import type {
  ComputeNode,
  ComputeNodeRuntime,
  ComputeNodeStatus,
  ComputePlacementPreference,
  ComputePlacementTarget,
} from "@mend/domain/workbench";

const BROWSER_DEVICE_ID_KEY = "mend.compute.deviceId";

/** Stable per-browser device identifier used for per-device compute placement overrides. */
export const browserComputeDeviceId = (): string | null => {
  if (typeof window === "undefined") return null;
  try {
    const existing = window.localStorage.getItem(BROWSER_DEVICE_ID_KEY);
    if (existing !== null && existing.trim().length > 0) return existing.trim();
    const created = `web-${crypto.randomUUID()}`;
    window.localStorage.setItem(BROWSER_DEVICE_ID_KEY, created);
    return created;
  } catch {
    return null;
  }
};

/** Plain sentence-case status label for a paired compute node (no dots or spinners). */
export const nodeStatusLabel = (status: ComputeNodeStatus): string => {
  switch (status) {
    case "online":
      return "Online";
    case "offline":
      return "Offline";
    case "revoked":
      return "Revoked";
  }
};

/** Advertised runtimes for display in monospace, or an em dash when not yet observed. */
export const nodeRuntimesLabel = (node: Pick<ComputeNode, "capabilities">): string => {
  const runtimes = node.capabilities?.runtimes ?? [];
  return runtimes.length === 0 ? "—" : runtimes.join(", ");
};

/** Active (non-revoked) paired computers, online ones first, then alphabetically by name. */
export const activeComputeNodes = (nodes: ReadonlyArray<ComputeNode>): ReadonlyArray<ComputeNode> =>
  nodes
    .filter((node) => node.revokedAt === null && node.status !== "revoked")
    .toSorted((a, b) => {
      if (a.status !== b.status) return a.status === "online" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

/** Human-readable name for a compute placement target. */
export const placementTargetLabel = (
  target: ComputePlacementTarget | null | undefined,
  nodes: ReadonlyArray<Pick<ComputeNode, "id" | "name">>,
): string => {
  if (target === null || target === undefined || target.kind === "server") return "Server";
  if (target.kind === "local") {
    if (target.preferredNodeId === undefined) return "My hardware";
    const matched = nodes.find((node) => node.id === target.preferredNodeId);
    return matched?.name ?? target.preferredNodeId;
  }
  const matched = nodes.find((node) => node.id === target.nodeId);
  return matched?.name ?? target.nodeId;
};

/** Summary label for the default option in the composer's compute picker. */
export const defaultPlacementLabel = (
  effective: Pick<ComputePlacementPreference, "target"> | null | undefined,
  nodes: ReadonlyArray<Pick<ComputeNode, "id" | "name">>,
): string => `Default (${placementTargetLabel(effective?.target, nodes)})`;

/** One-line CLI command to pair a computer using a minted single-use pairing code. */
export const pairNodeCommand = (origin: string, code: string): string =>
  `mend node pair --server ${origin.replace(/\/+$/, "")} --code ${code}`;

export interface SessionComputeIndicator {
  readonly kind: "node" | "fallback";
  readonly label: string;
}

const SERVER_FALLBACK_RE = /running on server instead\.?/i;

/**
 * Compute location badge facts for a session header:
 * - Paired node: `<nodeName> · <runtime>` (or `<nodeName>` if runtime is unset).
 * - Fallback to server: `Server · paired computer offline` ONLY when the launch actually recorded
 *   a fallback outcome in `session.summary` (covering both explicit per-session requests and
 *   account/browser defaults without mislabeling failed launches).
 * - Ordinary server session: `null` (no extra clutter).
 */
export const computeIndicatorOf = (session: {
  readonly status: string;
  readonly executorNodeId: string | null;
  readonly executorNodeName: string | null;
  readonly executorNodeRuntime: ComputeNodeRuntime | null;
  readonly requestedPlacement: ComputePlacementTarget | null;
  readonly sealantWorkspaceId?: string | null;
  readonly summary?: string | null;
}): SessionComputeIndicator | null => {
  if (session.executorNodeId !== null) {
    const name = session.executorNodeName ?? session.executorNodeId;
    const label =
      session.executorNodeRuntime === null ? name : `${name} · ${session.executorNodeRuntime}`;
    return { kind: "node", label };
  }
  if (
    session.summary !== undefined &&
    session.summary !== null &&
    SERVER_FALLBACK_RE.test(session.summary)
  ) {
    return { kind: "fallback", label: "Server · paired computer offline" };
  }
  // Once a fallback session finishes or settles, `summary` is overwritten with the exit/turn
  // summary; a non-null `sealantWorkspaceId` with `executorNodeId === null` proves a real server
  // workspace ran despite a node placement request with fallback enabled.
  if (
    ((session.requestedPlacement?.kind === "node" &&
      session.requestedPlacement.fallbackToServer !== false) ||
      (session.requestedPlacement?.kind === "local" &&
        session.requestedPlacement.fallbackToServer === true)) &&
    session.sealantWorkspaceId !== undefined &&
    session.sealantWorkspaceId !== null
  ) {
    return { kind: "fallback", label: "Server · paired computer offline" };
  }
  return null;
};

/** Compare two placement targets structurally (used for dirty checks on settings forms). */
export const samePlacementTarget = (
  a: ComputePlacementTarget | null | undefined,
  b: ComputePlacementTarget | null | undefined,
): boolean => {
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;
  if (a.kind !== b.kind) return false;
  if (a.kind === "server" || b.kind === "server") return true;
  if (a.kind === "local" && b.kind === "local") {
    return (
      (a.preferredNodeId ?? undefined) === (b.preferredNodeId ?? undefined) &&
      (a.runtime ?? undefined) === (b.runtime ?? undefined) &&
      (a.fallbackToServer ?? false) === (b.fallbackToServer ?? false)
    );
  }
  if (a.kind === "node" && b.kind === "node") {
    return (
      a.nodeId === b.nodeId &&
      (a.runtime ?? undefined) === (b.runtime ?? undefined) &&
      (a.fallbackToServer ?? true) === (b.fallbackToServer ?? true)
    );
  }
  return false;
};
