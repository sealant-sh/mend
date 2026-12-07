import {
  SERVER_COMPUTE_PLACEMENT,
  type ComputeNode,
  type ComputeNodeRuntime,
  type ComputePlacementTarget,
} from "@mend/domain/workbench";

/** A paired compute node chosen for a launch, with the runtime that launch will use. */
export interface ResolvedPairedNode {
  readonly nodeId: string;
  readonly name: string;
  readonly runtime: ComputeNodeRuntime;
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
  /** Paired nodes owned by the session owner in this organization. */
  readonly nodes: ReadonlyArray<ComputeNode>;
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
    if (effective.fallbackToServer) {
      return {
        ok: true,
        placement: { kind: "server", fallbackNote: `${reason} Running on server instead.` },
      };
    }
    return { ok: false, message: reason };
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
      },
    },
  };
};
