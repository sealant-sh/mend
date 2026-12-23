import type {
  ComputeNode,
  ComputeNodeRuntime,
  ComputeNodeScope,
  ComputeNodeStatus,
  ComputePlacementPreference,
  ComputePlacementTarget,
} from "@mend/domain/workbench";

const BROWSER_DEVICE_ID_KEY = "mend.compute.deviceId";
const BROWSER_LOCAL_NODE_ID_KEY = "mend.compute.localNodeId";
const BROWSER_LOCAL_NODE_NONE = "__none__";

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

export type BrowserLocalNodeChoice =
  | { readonly kind: "node"; readonly nodeId: string }
  | { readonly kind: "none" }
  | null;

/**
 * Which paired personal computer this browser is sitting on:
 * - `{ kind: "node", nodeId }`: explicit node id saved in this browser
 * - `{ kind: "none" }`: user explicitly marked this browser as remote (e.g. phone)
 * - `null`: not yet chosen (auto-matches when the user has exactly one personal computer)
 */
export const readBrowserLocalNodeChoice = (): BrowserLocalNodeChoice => {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(BROWSER_LOCAL_NODE_ID_KEY);
    if (raw === null || raw.trim() === "") return null;
    if (raw === BROWSER_LOCAL_NODE_NONE) return { kind: "none" };
    return { kind: "node", nodeId: raw.trim() };
  } catch {
    return null;
  }
};

/** Persist which paired personal computer this browser is sitting on (`{ kind: "none" }` for phone/remote). */
export const writeBrowserLocalNodeChoice = (choice: BrowserLocalNodeChoice): void => {
  if (typeof window === "undefined") return;
  try {
    if (choice === null) {
      window.localStorage.removeItem(BROWSER_LOCAL_NODE_ID_KEY);
    } else if (choice.kind === "none") {
      window.localStorage.setItem(BROWSER_LOCAL_NODE_ID_KEY, BROWSER_LOCAL_NODE_NONE);
    } else {
      window.localStorage.setItem(BROWSER_LOCAL_NODE_ID_KEY, choice.nodeId);
    }
  } catch {
    // Ignore storage errors in restricted browsing modes.
  }
};

/**
 * Resolve which paired personal computer represents "this computer" in this browser.
 * `GET /api/nodes` only returns the signed-in caller's own `scope === "personal"` nodes plus
 * their active organization's `scope === "organization"` nodes, so every non-revoked personal
 * node in `nodes` belongs to the viewer (note: `node.ownerUserId` is the Sealant owner id, not
 * the Mend user id).
 */
export const resolveLocalNodeId = (
  choice: BrowserLocalNodeChoice,
  nodes: ReadonlyArray<Pick<ComputeNode, "id" | "scope" | "status" | "revokedAt">>,
): string | null => {
  if (choice?.kind === "none") return null;
  const personal = nodes.filter(
    (node) => node.revokedAt === null && node.status !== "revoked" && node.scope === "personal",
  );
  if (choice !== null) {
    return personal.some((node) => node.id === choice.nodeId) ? choice.nodeId : null;
  }
  return personal.length === 1 ? (personal[0]?.id ?? null) : null;
};

/** Plain label for a paired machine's scope. */
export const nodeScopeLabel = (scope: ComputeNodeScope): string =>
  scope === "organization" ? "Team" : "Personal";

/** Plain sentence-case status label for a paired compute node (no dots or spinners). */
export const nodeStatusLabel = (status: ComputeNodeStatus, draining?: boolean): string => {
  if (status === "online" && draining === true) return "Draining";
  switch (status) {
    case "online":
      return "Online";
    case "offline":
      return "Offline";
    case "revoked":
      return "Revoked";
  }
};

const formatGiB = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

/** Live free-resource summary shown in Settings -> Compute and the composer picker. */
export const nodeResourcesLabel = (node: Pick<ComputeNode, "status" | "capabilities">): string => {
  if (node.status !== "online" || node.capabilities === null) return "—";
  const parts: Array<string> = [];
  if (node.capabilities.memoryAvailableBytes !== undefined) {
    parts.push(`${formatGiB(node.capabilities.memoryAvailableBytes)} free`);
  } else if (node.capabilities.memoryBytes > 0) {
    parts.push(`${formatGiB(node.capabilities.memoryBytes)} RAM`);
  }
  if (
    node.capabilities.activeWorkspaces !== undefined &&
    node.capabilities.maxWorkspaces !== undefined
  ) {
    parts.push(`${node.capabilities.activeWorkspaces}/${node.capabilities.maxWorkspaces} sessions`);
  }
  return parts.length === 0 ? "—" : parts.join(" · ");
};

/** Live summary of available Mend cloud machines (excluding this local computer if bound). */
export const cloudPoolSummary = (
  nodes: ReadonlyArray<ComputeNode>,
  excludeNodeId: string | null,
): string => {
  const ready = nodes.filter(
    (node) =>
      node.revokedAt === null &&
      node.status === "online" &&
      node.capabilities?.draining !== true &&
      (excludeNodeId === null || node.id !== excludeNodeId),
  );
  if (ready.length === 0) return "Runs on the Mend server";
  const freeBytes = ready.reduce(
    (sum, node) =>
      sum +
      (node.capabilities?.memoryAvailableBytes ??
        Math.floor((node.capabilities?.memoryBytes ?? 0) * 0.5)),
    0,
  );
  const countText = `${ready.length} ${ready.length === 1 ? "machine" : "machines"} online`;
  return freeBytes > 0 ? `${countText} · ${formatGiB(freeBytes)} free` : countText;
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
  localNodeId?: string | null,
): string => {
  if (target === null || target === undefined || target.kind === "server") return "Mend server";
  if (target.kind === "cloud") return "Mend cloud";
  if (target.kind === "local") {
    const id = target.preferredNodeId ?? localNodeId ?? null;
    if (id === null) return "Local (this computer)";
    const matched = nodes.find((node) => node.id === id);
    return matched !== undefined ? `Local (${matched.name})` : `Local (${id})`;
  }
  const matched = nodes.find((node) => node.id === target.nodeId);
  return matched?.name ?? target.nodeId;
};

/** Summary label for the default option in the composer's compute picker. */
export const defaultPlacementLabel = (
  effective: Pick<ComputePlacementPreference, "target"> | null | undefined,
  nodes: ReadonlyArray<Pick<ComputeNode, "id" | "name">>,
  localNodeId?: string | null,
): string => `Default (${placementTargetLabel(effective?.target, nodes, localNodeId)})`;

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
  if (a.kind === "cloud" && b.kind === "cloud") {
    return (
      (a.excludeNodeId ?? undefined) === (b.excludeNodeId ?? undefined) &&
      (a.runtime ?? undefined) === (b.runtime ?? undefined)
    );
  }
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
