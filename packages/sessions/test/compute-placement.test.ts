import { CaptureChainsRepo, ComputePlacementRepo, OrganizationMembersRepo } from "@mend/db";
import {
  OrganizationId,
  ProjectId,
  SequenceNumber,
  SessionId,
  Sha,
  WorktreeId,
} from "@mend/domain";
import {
  ComputeNode,
  ComputeNodeCapabilities,
  ComputePlacementPreference,
  personalNodeTurnRefusal,
  Session,
  sessionComputeLine,
  STANDARD_ACCESS_POLICY_RULES,
} from "@mend/domain/workbench";
import { SealantNodes, SealantPlatformError } from "@mend/sealant";
import { BlobStore, DeploymentConfig } from "@mend/store";
import { it } from "@mend/test-ci/effect-vitest";
import { Effect, Exit, Layer } from "effect";
import { describe, expect } from "vitest";

import { accessPolicyAdmissionRefusal } from "../src/access-policy.ts";
import { CaptureChannel } from "../src/capture-channel.ts";
import { CaptureRuntime } from "../src/capture-runtime.ts";
import { CaptureSeals } from "../src/capture-seals.ts";
import { ComputePlacement, resolvePlacementFromState } from "../src/engine/placement/index.ts";

const ORG_A = OrganizationId.make("org-a");
const ORG_B = OrganizationId.make("org-b");

const makeNode = (overrides: Partial<ComputeNode> = {}): ComputeNode =>
  new ComputeNode({
    id: overrides.id ?? "node-1",
    ownerUserId: overrides.ownerUserId ?? "alice",
    organizationId: overrides.organizationId === undefined ? ORG_A : overrides.organizationId,
    name: overrides.name ?? "yiannis-pc",
    status: overrides.status ?? "online",
    connected: overrides.connected ?? true,
    capabilities:
      overrides.capabilities === undefined
        ? new ComputeNodeCapabilities({
            os: "linux",
            arch: "x86_64",
            runtimes: ["host-vm", "docker"],
            cpuCount: 8,
            memoryBytes: 16 * 1024 * 1024 * 1024,
            diskFreeBytes: 200 * 1024 * 1024 * 1024,
            cachedImageDigests: [],
            nodeAgentVersion: "0.40.0",
          })
        : overrides.capabilities,
    lastSeenAt: overrides.lastSeenAt ?? new Date("2026-12-07T00:00:00Z"),
    revokedAt: overrides.revokedAt ?? null,
    createdAt: overrides.createdAt ?? new Date("2026-12-01T00:00:00Z"),
    updatedAt: overrides.updatedAt ?? new Date("2026-12-07T00:00:00Z"),
  });

const makeSession = (overrides: Partial<Session> = {}): Session =>
  new Session({
    id: SessionId.make("sess-1"),
    projectId: ProjectId.make("proj-1"),
    worktreeId: WorktreeId.make("wt-1"),
    harness: "claude",
    status: "starting",
    label: null,
    worktree: "wt-1",
    branch: "mend/wt-1",
    baseSha: Sha.make("abc123"),
    baseRef: "main",
    contextSnapshotId: null,
    referenceMounts: [],
    extraMounts: [],
    sealantRunId: null,
    sealantWorkspaceId: null,
    sealantSessionId: null,
    workspaceExpiresAt: null,
    workspaceTtlRenewedAt: null,
    workspaceTtlRenewalFailedAt: null,
    workspaceTtlRenewalError: null,
    workspaceImage: null,
    dotfiles: null,
    providerSessionId: null,
    model: null,
    effort: null,
    ownerUserId: "alice",
    origin: "mend",
    autoLand: null,
    purpose: null,
    createdAt: new Date("2026-12-07T00:00:00Z"),
    updatedAt: new Date("2026-12-07T00:00:00Z"),
    startedAt: null,
    settledAt: null,
    summary: null,
    hasTranscript: false,
    lastSeenSequence: SequenceNumber.make(0n),
    recordHistoryComplete: true,
    ...overrides,
  });

describe("resolvePlacementFromState", () => {
  it("defaults to server when neither session override nor preference is set", () => {
    expect(
      resolvePlacementFromState({
        sessionTarget: null,
        preferenceTarget: null,
        nodes: [makeNode()],
        ownerIsActiveMember: true,
        pairedNodesSupported: true,
      }),
    ).toEqual({ ok: true, placement: { kind: "server", fallbackNote: null } });
  });

  it("prefers host-vm when runtime is omitted and both host-vm and docker are advertised", () => {
    expect(
      resolvePlacementFromState({
        sessionTarget: null,
        preferenceTarget: { kind: "node", nodeId: "node-1", fallbackToServer: true },
        nodes: [makeNode()],
        ownerIsActiveMember: true,
        pairedNodesSupported: true,
      }),
    ).toEqual({
      ok: true,
      placement: {
        kind: "node",
        node: { nodeId: "node-1", name: "yiannis-pc", runtime: "host-vm" },
      },
    });
  });

  it("lets session override win over account/device preference", () => {
    expect(
      resolvePlacementFromState({
        sessionTarget: { kind: "server" },
        preferenceTarget: { kind: "node", nodeId: "node-1", fallbackToServer: true },
        nodes: [makeNode()],
        ownerIsActiveMember: true,
        pairedNodesSupported: true,
      }),
    ).toEqual({ ok: true, placement: { kind: "server", fallbackNote: null } });
  });

  it("falls back to server with an explicit note when the preferred node is offline and fallbackToServer is true", () => {
    const out = resolvePlacementFromState({
      sessionTarget: { kind: "node", nodeId: "node-1", fallbackToServer: true },
      preferenceTarget: null,
      nodes: [makeNode({ status: "offline", connected: false })],
      ownerIsActiveMember: true,
      pairedNodesSupported: true,
    });
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.placement.kind).toBe("server");
      if (out.placement.kind === "server") {
        expect(out.placement.fallbackNote).toContain("yiannis-pc is offline");
      }
    }
  });

  it("refuses offline node when fallbackToServer is false", () => {
    const out = resolvePlacementFromState({
      sessionTarget: { kind: "node", nodeId: "node-1", fallbackToServer: false },
      preferenceTarget: null,
      nodes: [makeNode({ status: "offline", connected: false })],
      ownerIsActiveMember: true,
      pairedNodesSupported: true,
    });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.message).toContain("yiannis-pc is offline");
  });

  it("fails closed when host-vm is requested on a docker-only node (never downgrades)", () => {
    const dockerOnly = makeNode({
      capabilities: new ComputeNodeCapabilities({
        os: "linux",
        arch: "x86_64",
        runtimes: ["docker"],
        cpuCount: 4,
        memoryBytes: 8 * 1024 * 1024 * 1024,
        diskFreeBytes: 100 * 1024 * 1024 * 1024,
        cachedImageDigests: [],
        nodeAgentVersion: "0.40.0",
      }),
    });
    const out = resolvePlacementFromState({
      sessionTarget: {
        kind: "node",
        nodeId: "node-1",
        runtime: "host-vm",
        fallbackToServer: true,
      },
      preferenceTarget: null,
      nodes: [dockerOnly],
      ownerIsActiveMember: true,
      pairedNodesSupported: true,
    });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.message).toContain("does not advertise the host-vm runtime");
  });

  it("refuses non-members even when fallbackToServer is true", () => {
    const out = resolvePlacementFromState({
      sessionTarget: { kind: "node", nodeId: "node-1", fallbackToServer: true },
      preferenceTarget: null,
      nodes: [makeNode()],
      ownerIsActiveMember: false,
      pairedNodesSupported: true,
    });
    expect(out.ok).toBe(false);
  });
});

describe("single-owner personal node rules and access policy admission", () => {
  it("refuses another org member's turn on a personal paired node with Move to server guidance", () => {
    const onNode = makeSession({
      ownerUserId: "alice",
      executorNodeId: "node-1",
      executorNodeName: "yiannis-pc",
      executorNodeRuntime: "host-vm",
    });
    expect(personalNodeTurnRefusal(onNode, "alice")).toBeNull();
    const refused = personalNodeTurnRefusal(onNode, "bob");
    expect(refused).toContain("yiannis-pc");
    expect(refused).toContain("Move to server");
    expect(sessionComputeLine(onNode, Date.now())).toBe("starting on yiannis-pc · host-vm");

    const onServer = makeSession({ ownerUserId: "alice", executorNodeId: null });
    expect(personalNodeTurnRefusal(onServer, "bob")).toBeNull();
    expect(sessionComputeLine(onServer, Date.now())).toBeNull();
  });

  it("fails closed on proxy-only Access policy features and VM-isolation mismatches on paired nodes", () => {
    const dockerNode = { name: "yiannis-pc", runtime: "docker" as const };
    const vmNode = { name: "yiannis-pc", runtime: "host-vm" as const };

    expect(
      accessPolicyAdmissionRefusal({
        rules: STANDARD_ACCESS_POLICY_RULES,
        runtime: "docker",
        dockerInside: false,
        brokeredCount: 0,
        brokeredNames: [],
        pairedNode: dockerNode,
      }),
    ).toBeNull();

    expect(
      accessPolicyAdmissionRefusal({
        rules: { ...STANDARD_ACCESS_POLICY_RULES, requireVmIsolation: true },
        runtime: "docker",
        dockerInside: false,
        brokeredCount: 0,
        brokeredNames: [],
        pairedNode: dockerNode,
      }),
    ).toContain("Host VM");

    expect(
      accessPolicyAdmissionRefusal({
        rules: { ...STANDARD_ACCESS_POLICY_RULES, requireVmIsolation: true },
        runtime: "docker",
        dockerInside: false,
        brokeredCount: 0,
        brokeredNames: [],
        pairedNode: vmNode,
      }),
    ).toBeNull();

    expect(
      accessPolicyAdmissionRefusal({
        rules: { ...STANDARD_ACCESS_POLICY_RULES, mode: "restricted" },
        runtime: "host-vm",
        dockerInside: false,
        brokeredCount: 0,
        brokeredNames: [],
        pairedNode: vmNode,
      }),
    ).toContain("egress proxy");
  });
});

const makePlacementLayer = (input: {
  readonly nodes: ReadonlyArray<ComputeNode> | "fail";
  readonly preference?: ComputePlacementPreference | null;
  readonly role?: "member" | "owner" | null;
}) =>
  ComputePlacement.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ComputePlacementRepo, {
          forUser: () =>
            Effect.succeed({
              account: input.preference ?? null,
              device: null,
              effective: input.preference ?? null,
            }),
        }),
        Layer.mock(SealantNodes, {
          list: () =>
            input.nodes === "fail"
              ? Effect.fail(
                  new SealantPlatformError({
                    code: "unavailable",
                    status: 503,
                    message: "sealant offline",
                    cause: undefined,
                  }),
                )
              : Effect.succeed(input.nodes),
        }),
        Layer.mock(OrganizationMembersRepo, {
          roleOf: () => Effect.succeed(input.role === undefined ? "member" : input.role),
        }),
        Layer.succeed(DeploymentConfig, {
          mode: "local",
          sessionStore: "captured",
          sessionRuntimes: null,
          sessionEndpoint: { listen: "127.0.0.1:3106", url: "https://session.mend.example.com" },
        }),
        CaptureRuntime.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(CaptureChannel, {
                apiFor: () => {
                  throw new Error("unused");
                },
                standbyApiFor: () => {
                  throw new Error("unused");
                },
                publish: () => {},
              }),
              Layer.mock(CaptureChainsRepo, {}),
              Layer.mock(BlobStore, { identity: "test" }),
              Layer.mock(CaptureSeals, {}),
            ),
          ),
        ),
      ),
    ),
  );

describe("ComputePlacement service layer", () => {
  it.effect("enforces org scope and strict single-owner launches", () =>
    Effect.gen(function* () {
      const nodeInOtherOrg = makeNode({ id: "node-b", organizationId: ORG_B });
      const layer = makePlacementLayer({ nodes: [nodeInOtherOrg] });
      const placement = yield* ComputePlacement.pipe(Effect.provide(layer));

      // Requesting a node scoped to another org fails closed when fallbackToServer is false
      const wrongOrgExit = yield* placement
        .resolveForLaunch({
          session: makeSession({
            requestedPlacement: { kind: "node", nodeId: "node-b", fallbackToServer: false },
          }),
          organizationId: ORG_A,
          launcherUserId: "alice",
        })
        .pipe(Effect.exit);
      expect(Exit.isFailure(wrongOrgExit)).toBe(true);

      // Another member launching a session pinned to alice's personal node is refused
      const otherMemberExit = yield* placement
        .resolveForLaunch({
          session: makeSession({
            ownerUserId: "alice",
            requestedPlacement: { kind: "node", nodeId: "node-b", fallbackToServer: true },
          }),
          organizationId: ORG_B,
          launcherUserId: "bob",
        })
        .pipe(Effect.exit);
      expect(Exit.isFailure(otherMemberExit)).toBe(true);
    }),
  );

  it.effect(
    "falls back to server when Sealant node lookup fails and fallbackToServer is true",
    () =>
      Effect.gen(function* () {
        const layer = makePlacementLayer({
          nodes: "fail",
          preference: new ComputePlacementPreference({
            target: { kind: "node", nodeId: "node-1", fallbackToServer: true },
            updatedAt: new Date("2026-12-07T00:00:00Z"),
          }),
        });
        const resolved = yield* Effect.flatMap(ComputePlacement, (svc) =>
          svc.resolveForLaunch({
            session: makeSession(),
            organizationId: ORG_A,
            launcherUserId: "alice",
          }),
        ).pipe(Effect.provide(layer));
        expect(resolved.kind).toBe("server");
        if (resolved.kind === "server") {
          expect(resolved.fallbackNote).toContain("running on server instead");
        }
      }),
  );
});
