import { ComputeNode, ComputeNodeCapabilities } from "@mend/domain/workbench";
import { describe, expect, it } from "vitest";

import {
  activeComputeNodes,
  cloudPoolSummary,
  computeIndicatorOf,
  defaultPlacementLabel,
  nodeResourcesLabel,
  nodeRuntimesLabel,
  nodeScopeLabel,
  nodeStatusLabel,
  pairNodeCommand,
  placementTargetLabel,
  resolveLocalNodeId,
  samePlacementTarget,
} from "./compute-placement.ts";

const now = new Date("2026-12-07T10:00:00.000Z");

const makeNode = (
  overrides: Partial<{
    readonly id: string;
    readonly ownerUserId: string;
    readonly scope: "personal" | "organization";
    readonly name: string;
    readonly status: "online" | "offline" | "revoked";
    readonly revokedAt: Date | null;
    readonly runtimes: ReadonlyArray<"docker" | "host-vm">;
    readonly memoryAvailableBytes: number;
    readonly activeWorkspaces: number;
    readonly maxWorkspaces: number;
    readonly draining: boolean;
  }> = {},
): ComputeNode =>
  new ComputeNode({
    id: overrides.id ?? "node_1",
    ownerUserId: overrides.ownerUserId ?? "user_1",
    scope: overrides.scope ?? "personal",
    organizationId: "org_1",
    name: overrides.name ?? "workstation",
    status: overrides.status ?? "online",
    connected: (overrides.status ?? "online") === "online",
    capabilities: new ComputeNodeCapabilities({
      runtimes: [...(overrides.runtimes ?? ["docker"])],
      os: "linux",
      arch: "amd64",
      cpuCount: 8,
      memoryBytes: 16_000_000_000,
      diskFreeBytes: 50_000_000_000,
      cachedImageDigests: [],
      nodeAgentVersion: "0.36.0",
      ...(overrides.memoryAvailableBytes === undefined
        ? {}
        : { memoryAvailableBytes: overrides.memoryAvailableBytes }),
      ...(overrides.activeWorkspaces === undefined
        ? {}
        : { activeWorkspaces: overrides.activeWorkspaces }),
      ...(overrides.maxWorkspaces === undefined ? {} : { maxWorkspaces: overrides.maxWorkspaces }),
      ...(overrides.draining === undefined ? {} : { draining: overrides.draining }),
    }),
    lastSeenAt: now,
    revokedAt: overrides.revokedAt ?? null,
    createdAt: now,
    updatedAt: now,
  });

describe("compute placement UI helpers", () => {
  it("formats status and runtimes cleanly without extra punctuation", () => {
    expect(nodeStatusLabel("online")).toBe("Online");
    expect(nodeStatusLabel("offline")).toBe("Offline");
    expect(nodeStatusLabel("revoked")).toBe("Revoked");
    expect(nodeRuntimesLabel(makeNode({ runtimes: ["docker", "host-vm"] }))).toBe(
      "docker, host-vm",
    );
    expect(nodeRuntimesLabel({ capabilities: null })).toBe("—");
  });

  it("filters revoked computers and sorts online before offline alphabetically", () => {
    const nodes = [
      makeNode({ id: "n3", name: "beta", status: "offline" }),
      makeNode({ id: "n4", name: "gone", status: "revoked", revokedAt: now }),
      makeNode({ id: "n2", name: "zeta", status: "online" }),
      makeNode({ id: "n1", name: "alpha", status: "online" }),
    ];
    expect(activeComputeNodes(nodes).map((n) => n.id)).toEqual(["n1", "n2", "n3"]);
  });

  it("builds session compute indicators for paired nodes, server fallback, and ordinary server runs", () => {
    expect(
      computeIndicatorOf({
        status: "running",
        executorNodeId: "node_1",
        executorNodeName: "yiannis-pc",
        executorNodeRuntime: "docker",
        requestedPlacement: { kind: "node", nodeId: "node_1" },
      }),
    ).toEqual({ kind: "node", label: "yiannis-pc · docker" });

    expect(
      computeIndicatorOf({
        status: "running",
        executorNodeId: null,
        executorNodeName: null,
        executorNodeRuntime: null,
        requestedPlacement: { kind: "node", nodeId: "node_1", fallbackToServer: true },
        summary: "yiannis-pc is offline · running on server instead.",
      }),
    ).toEqual({ kind: "fallback", label: "Server · paired computer offline" });

    // Account-default fallback (requestedPlacement is null) also renders the fallback badge.
    expect(
      computeIndicatorOf({
        status: "running",
        executorNodeId: null,
        executorNodeName: null,
        executorNodeRuntime: null,
        requestedPlacement: null,
        summary: "yiannis-pc is offline · running on server instead.",
      }),
    ).toEqual({ kind: "fallback", label: "Server · paired computer offline" });

    // Completed fallback session (summary overwritten by exit status) keeps badge via sealantWorkspaceId.
    expect(
      computeIndicatorOf({
        status: "completed",
        executorNodeId: null,
        executorNodeName: null,
        executorNodeRuntime: null,
        requestedPlacement: { kind: "node", nodeId: "node_1", fallbackToServer: true },
        sealantWorkspaceId: "ws_123",
        summary: "exited with code 0",
      }),
    ).toEqual({ kind: "fallback", label: "Server · paired computer offline" });

    // A failed launch without fallback (no server workspace created) must NOT be mislabeled.
    expect(
      computeIndicatorOf({
        status: "failed",
        executorNodeId: null,
        executorNodeName: null,
        executorNodeRuntime: null,
        requestedPlacement: { kind: "node", nodeId: "node_1", fallbackToServer: false },
        sealantWorkspaceId: null,
        summary: "launch failed: Paired computer is offline.",
      }),
    ).toBeNull();

    expect(
      computeIndicatorOf({
        status: "running",
        executorNodeId: null,
        executorNodeName: null,
        executorNodeRuntime: null,
        requestedPlacement: null,
        summary: null,
      }),
    ).toBeNull();
  });

  it("formats default placement labels, pool summaries, pair commands, and target equality", () => {
    const nodes = [
      makeNode({
        id: "node_1",
        name: "yiannis-pc",
        memoryAvailableBytes: 24 * 1024 ** 3,
        activeWorkspaces: 1,
        maxWorkspaces: 4,
      }),
      makeNode({
        id: "node_2",
        name: "mbp-1",
        scope: "organization",
        memoryAvailableBytes: 16 * 1024 ** 3,
        activeWorkspaces: 0,
        maxWorkspaces: 4,
      }),
    ];
    expect(nodeScopeLabel("personal")).toBe("Personal");
    expect(nodeScopeLabel("organization")).toBe("Team");
    expect(nodeStatusLabel("online", true)).toBe("Draining");
    expect(nodeResourcesLabel(nodes[0]!)).toBe("24.0 GB free · 1/4 sessions");
    expect(cloudPoolSummary(nodes, "node_1")).toBe("1 machine online · 16.0 GB free");
    expect(resolveLocalNodeId(null, [nodes[0]!])).toBe("node_1");
    expect(resolveLocalNodeId({ kind: "none" }, [nodes[0]!])).toBeNull();
    expect(
      resolveLocalNodeId(null, [
        makeNode({ id: "node_sealant", ownerUserId: "sealant_usr_99", scope: "personal" }),
        nodes[1]!,
      ]),
    ).toBe("node_sealant");
    expect(placementTargetLabel({ kind: "server" }, nodes)).toBe("Mend server");
    expect(placementTargetLabel({ kind: "cloud" }, nodes)).toBe("Mend cloud");
    expect(placementTargetLabel({ kind: "local" }, nodes)).toBe("Local (this computer)");
    expect(placementTargetLabel({ kind: "local", preferredNodeId: "node_1" }, nodes)).toBe(
      "Local (yiannis-pc)",
    );
    expect(defaultPlacementLabel({ target: { kind: "local" } }, nodes, "node_1")).toBe(
      "Default (Local (yiannis-pc))",
    );
    expect(placementTargetLabel({ kind: "node", nodeId: "node_1" }, nodes)).toBe("yiannis-pc");
    expect(defaultPlacementLabel({ target: { kind: "node", nodeId: "node_1" } }, nodes)).toBe(
      "Default (yiannis-pc)",
    );
    expect(defaultPlacementLabel(null, nodes)).toBe("Default (Mend server)");
    expect(pairNodeCommand("https://mend.example.com/", "code-123")).toBe(
      "mend node pair --server https://mend.example.com --code code-123",
    );
    expect(samePlacementTarget({ kind: "cloud" }, { kind: "cloud" })).toBe(true);
    expect(samePlacementTarget({ kind: "cloud" }, { kind: "server" })).toBe(false);
    expect(samePlacementTarget({ kind: "local", fallbackToServer: false }, { kind: "local" })).toBe(
      true,
    );
    expect(
      samePlacementTarget(
        { kind: "local", fallbackToServer: false },
        { kind: "local", fallbackToServer: true },
      ),
    ).toBe(false);
    expect(
      samePlacementTarget(
        { kind: "local", preferredNodeId: "node_1" },
        { kind: "local", preferredNodeId: "node_2" },
      ),
    ).toBe(false);
    expect(
      samePlacementTarget(
        { kind: "node", nodeId: "node_1", fallbackToServer: true },
        { kind: "node", nodeId: "node_1" },
      ),
    ).toBe(true);
    expect(
      samePlacementTarget(
        { kind: "node", nodeId: "node_1", fallbackToServer: false },
        { kind: "node", nodeId: "node_1", fallbackToServer: true },
      ),
    ).toBe(false);
  });
});
