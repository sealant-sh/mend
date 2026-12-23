import {
  SERVER_COMPUTE_PLACEMENT,
  type ComputeNode,
  type ComputeNodeRuntime,
  type ComputeNodeScope,
  type ComputePlacementTarget,
} from "@mend/domain/workbench";

import { selectBestCloudNode } from "./scheduler.ts";

/** A paired compute node chosen for a launch, with the runtime that launch will use. */
export interface ResolvedPairedNode {
  readonly nodeId: string;
  readonly name: string;
  readonly runtime: ComputeNodeRuntime;
  readonly scope?: ComputeNodeScope;
  readonly organizationId?: string | null;
}

/** Where a launch runs: on the Mend server, or on a resolved paired compute node. */
export type ResolvedComputePlacement =
  | {
      readonly kind: "server";
      /** Shown on the session line when a preferred paired node fell back to the server. */
      readonly fallbackNote: string | null;
    }
  | {
      readonly kind: "node";
      readonly node: ResolvedPairedNode;
    };

/** Pure inputs for resolving compute placement without touching IO. */
export interface ResolvePlacementInput {
  /** Session-level placement override recorded on the session row, if any. */
  readonly sessionTarget: ComputePlacementTarget | null;
  /** Stored user or device default preference, if any. */
  readonly preferenceTarget: ComputePlacementTarget | null;
  /** Paired nodes visible to the session owner in this organization (personal + team). */
  readonly nodes: ReadonlyArray<ComputeNode>;
  /** Short-lived in-flight cloud launch reservations per nodeId. */
  readonly pendingReservationsByNodeId?: Readonly<Record<string, number>>;
  /** Whether the session owner is an active member of the project's organization. */
  readonly ownerIsActiveMember: boolean;
  /** Whether this server can reach paired nodes (capture mode + published session endpoint). */
  readonly pairedNodesSupported: boolean;
  /** Explanation returned when `pairedNodesSupported` is false. */
  readonly unsupportedReason?: string;
}

export type ResolvePlacementOutcome =
  | { readonly ok: true; readonly placement: ResolvedComputePlacement }
  | { readonly ok: false; readonly message: string };

const chooseRuntime = (
  node: ComputeNode,
  requested: ComputeNodeRuntime | undefined,
):
  | { readonly ok: true; readonly runtime: ComputeNodeRuntime }
  | { readonly ok: false; readonly message: string } => {
  const supported = node.capabilities?.runtimes ?? [];
  if (requested !== undefined) {
    // Fail closed: never downgrade an explicit `host-vm` request to `docker` (ADR 0030).
    if (!supported.includes(requested)) {
      const available = supported.length === 0 ? "none" : supported.join(", ");
      return {
        ok: false,
        message: `${node.name} does not advertise the ${requested} runtime (available: ${available}). Choose a supported runtime or run this session on the server.`,
      };
    }
    return { ok: true, runtime: requested };
  }
  if (supported.includes("host-vm")) return { ok: true, runtime: "host-vm" };
  if (supported.includes("docker")) return { ok: true, runtime: "docker" };
  return {
    ok: false,
    message: `${node.name} has no available container or VM runtime. Check \`mend node status\` or run this session on the server.`,
  };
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
 * Deterministic selection across the owner's online paired computers for `kind: "local"`:
 * honors `preferredNodeId` when online and capable, otherwise picks the highest-capacity
 * online computer (preferring `host-vm` when runtime is auto, then memory, CPU, name).
 */
export const selectBestOnlineNode = (
  nodes: ReadonlyArray<ComputeNode>,
  options: {
    readonly preferredNodeId?: string | undefined;
    readonly runtime?: ComputeNodeRuntime | undefined;
  } = {},
): ComputeNode | null => {
  const eligible = nodes.filter(
    (entry) =>
      entry.revokedAt === null &&
      entry.status === "online" &&
      nodeHasUsableRuntime(entry, options.runtime),
  );
  if (eligible.length === 0) return null;
  if (options.preferredNodeId !== undefined) {
    const preferred = eligible.find((entry) => entry.id === options.preferredNodeId);
    if (preferred !== undefined) return preferred;
  }
  const ranked = eligible.toSorted((a, b) => {
    if (options.runtime === undefined) {
      const aVm = a.capabilities?.runtimes.includes("host-vm") ? 1 : 0;
      const bVm = b.capabilities?.runtimes.includes("host-vm") ? 1 : 0;
      if (aVm !== bVm) return bVm - aVm;
    }
    const aMem = a.capabilities?.memoryBytes ?? 0;
    const bMem = b.capabilities?.memoryBytes ?? 0;
    if (aMem !== bMem) return bMem - aMem;
    const aCpu = a.capabilities?.cpuCount ?? 0;
    const bCpu = b.capabilities?.cpuCount ?? 0;
    if (aCpu !== bCpu) return bCpu - aCpu;
    const byName = a.name.localeCompare(b.name);
    if (byName !== 0) return byName;
    return a.id.localeCompare(b.id);
  });
  return ranked[0] ?? null;
};

/**
 * Pure placement resolution (`docs/adr/0030-local-compute-mend-node.md`):
 * session override > device/account default > server.
 *
 * When a paired node is requested and `fallbackToServer` is true, an offline or missing node
 * falls back to the server with an explicit note. Runtime capability mismatches and non-member
 * launches always fail closed so a VM requirement never silently downgrades to Docker.
 */
export const resolvePlacementFromState = (
  input: ResolvePlacementInput,
): ResolvePlacementOutcome => {
  const effective = input.sessionTarget ?? input.preferenceTarget ?? SERVER_COMPUTE_PLACEMENT;
  if (effective.kind === "server") {
    return { ok: true, placement: { kind: "server", fallbackNote: null } };
  }
  if (!input.ownerIsActiveMember) {
    return {
      ok: false,
      message:
        "You are not an active member of this organization, so this session cannot run on your paired node.",
    };
  }
  if (!input.pairedNodesSupported) {
    const reason =
      input.unsupportedReason ?? "Paired nodes are not enabled on this Mend deployment.";
    if (effective.kind === "cloud") {
      return { ok: true, placement: { kind: "server", fallbackNote: null } };
    }
    if (effective.fallbackToServer === true) {
      return {
        ok: true,
        placement: { kind: "server", fallbackNote: `${reason} Running on server instead.` },
      };
    }
    return { ok: false, message: reason };
  }
  if (effective.kind === "cloud") {
    const activeCloudNodes = input.nodes.filter(
      (entry) =>
        entry.revokedAt === null &&
        (effective.excludeNodeId === undefined || entry.id !== effective.excludeNodeId),
    );
    const chosen = selectBestCloudNode(activeCloudNodes, input.pendingReservationsByNodeId ?? {}, {
      excludeNodeId: effective.excludeNodeId,
      runtime: effective.runtime,
    });
    if (chosen !== null) {
      const runtime = chooseRuntime(chosen.node, effective.runtime);
      if (runtime.ok) {
        return {
          ok: true,
          placement: {
            kind: "node",
            node: {
              nodeId: chosen.node.id,
              name: chosen.node.name,
              runtime: runtime.runtime,
              scope: chosen.node.scope,
              organizationId: chosen.node.organizationId,
            },
          },
        };
      }
    }
    const onlineCloudNodes = activeCloudNodes.filter((entry) => entry.status === "online");
    const fallbackNote =
      onlineCloudNodes.length > 0
        ? "All Mend cloud machines are busy or draining · running on server instead."
        : null;
    return { ok: true, placement: { kind: "server", fallbackNote } };
  }
  if (effective.kind === "local") {
    // Local sessions strictly run on the user's own hardware — never on a team machine,
    // and never silently spilling onto another extra machine when this computer is known.
    // `input.nodes` comes from Sealant's caller-scoped `list(ownerUserId, { organizationId })`,
    // where every `scope === "personal"` entry belongs to the caller (its `ownerUserId` is the
    // Sealant identity, which lives in a different ID space from Mend's user id).
    const personalNodes = input.nodes.filter(
      (entry) => entry.revokedAt === null && entry.scope === "personal",
    );
    const targetNode =
      effective.preferredNodeId !== undefined
        ? personalNodes.find((entry) => entry.id === effective.preferredNodeId)
        : personalNodes.length === 1
          ? personalNodes[0]
          : undefined;

    if (effective.preferredNodeId !== undefined) {
      if (targetNode === undefined) {
        if (effective.fallbackToServer === true) {
          return {
            ok: true,
            placement: {
              kind: "server",
              fallbackNote: "This computer is no longer paired · running on server instead.",
            },
          };
        }
        return {
          ok: false,
          message:
            "This computer is no longer paired. Pair it again in Settings → Compute, or choose Mend cloud for this session.",
        };
      }
      if (targetNode.status !== "online") {
        if (effective.fallbackToServer === true) {
          return {
            ok: true,
            placement: {
              kind: "server",
              fallbackNote: `${targetNode.name} is offline · running on server instead.`,
            },
          };
        }
        return {
          ok: false,
          message: `${targetNode.name} is offline. Start \`mend node up\` on it, or choose Mend cloud for this session.`,
        };
      }
      const runtime = chooseRuntime(targetNode, effective.runtime);
      if (!runtime.ok) return runtime;
      return {
        ok: true,
        placement: {
          kind: "node",
          node: {
            nodeId: targetNode.id,
            name: targetNode.name,
            runtime: runtime.runtime,
            scope: targetNode.scope,
            organizationId: targetNode.organizationId,
          },
        },
      };
    }

    if (personalNodes.length > 1) {
      if (effective.fallbackToServer === true) {
        return {
          ok: true,
          placement: {
            kind: "server",
            fallbackNote:
              "Multiple personal computers are paired and none is marked as this computer · running on server instead.",
          },
        };
      }
      return {
        ok: false,
        message:
          "You have multiple personal computers paired. Pick which one is this computer in Settings → Compute, or choose Mend cloud to run on your freest machine.",
      };
    }

    if (targetNode !== undefined && targetNode.status === "online") {
      const runtime = chooseRuntime(targetNode, effective.runtime);
      if (!runtime.ok) return runtime;
      return {
        ok: true,
        placement: {
          kind: "node",
          node: {
            nodeId: targetNode.id,
            name: targetNode.name,
            runtime: runtime.runtime,
            scope: targetNode.scope,
            organizationId: targetNode.organizationId,
          },
        },
      };
    }
    if (effective.fallbackToServer === true) {
      return {
        ok: true,
        placement: {
          kind: "server",
          fallbackNote:
            personalNodes.length === 0
              ? "No paired computer is connected · running on server instead."
              : `${targetNode?.name ?? "Your computer"} is offline · running on server instead.`,
        },
      };
    }
    return {
      ok: false,
      message:
        personalNodes.length === 0
          ? "No paired computer is connected. Pair one in Settings → Compute (`mend node pair`), or choose Mend cloud for this session."
          : `${targetNode?.name ?? "Your computer"} is offline. Start \`mend node up\` on it, or choose Mend cloud for this session.`,
    };
  }
  const node = input.nodes.find(
    (entry) => entry.id === effective.nodeId && entry.revokedAt === null,
  );
  if (node === undefined) {
    if (effective.fallbackToServer) {
      return {
        ok: true,
        placement: {
          kind: "server",
          fallbackNote: "Paired node is no longer available · running on server instead.",
        },
      };
    }
    return {
      ok: false,
      message:
        "That paired node is no longer available or has been revoked. Pair it again or run this session on the server.",
    };
  }
  if (node.status !== "online") {
    if (effective.fallbackToServer) {
      return {
        ok: true,
        placement: {
          kind: "server",
          fallbackNote: `${node.name} is offline · running on server instead.`,
        },
      };
    }
    return {
      ok: false,
      message: `${node.name} is offline. Start \`mend node up\` on it, or run this session on the server.`,
    };
  }
  const runtime = chooseRuntime(node, effective.runtime);
  if (!runtime.ok) return runtime;
  return {
    ok: true,
    placement: {
      kind: "node",
      node: {
        nodeId: node.id,
        name: node.name,
        runtime: runtime.runtime,
        scope: node.scope,
        organizationId: node.organizationId,
      },
    },
  };
};
