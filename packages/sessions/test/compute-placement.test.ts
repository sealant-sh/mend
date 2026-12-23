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
  Project,
  Session,
  SessionProcess,
  sessionComputeLine,
  STANDARD_ACCESS_POLICY_RULES,
} from "@mend/domain/workbench";
import { SealantNodes, SealantPlatformError } from "@mend/sealant";
import { BlobStore, DeploymentConfig } from "@mend/store";
import { it } from "@mend/test-ci/effect-vitest";
import type { CreateOptions } from "@sealant/sdk";
import { Effect, Exit, Layer } from "effect";
import { describe, expect } from "vitest";

import { accessPolicyAdmissionRefusal } from "../src/access-policy.ts";
import { CaptureChannel } from "../src/capture-channel.ts";
import { CaptureRuntime } from "../src/capture-runtime.ts";
import { CaptureSeals } from "../src/capture-seals.ts";
import { ComputePlacement, resolvePlacementFromState } from "../src/engine/placement/index.ts";
import { ResourceRuntime } from "../src/resources/runtime.ts";
import { makeMemoryCaptureStore } from "./capture-store-memory.ts";
import { memoryHotPool } from "./engine/capture-fixture.ts";
import { makeStandbyClock } from "./engine/clock-fixture.ts";
import { engineServices } from "./engine/engine-services.ts";
import {
  recordingProtocolHostLayer,
  sealantLaunchLayer,
  servedSocketApis,
  setup,
  withPreparedEngineEffect,
} from "./engine/fixture.ts";

const ORG_A = OrganizationId.make("org-a");
const ORG_B = OrganizationId.make("org-b");

const makeNode = (overrides: Partial<ComputeNode> = {}): ComputeNode =>
  new ComputeNode({
    id: overrides.id ?? "node-1",
    ownerUserId: overrides.ownerUserId ?? "alice",
    scope: overrides.scope ?? "personal",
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
        node: {
          nodeId: "node-1",
          name: "yiannis-pc",
          runtime: "host-vm",
          scope: "personal",
          organizationId: ORG_A,
        },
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

  it("local placement strictly targets this computer (never spills onto extra or team machines) and refuses cloud by default", () => {
    const pc = makeNode({ id: "node-pc", name: "desktop-pc", status: "online" });
    const laptop = makeNode({
      id: "node-mbp",
      ownerUserId: "sealant-alice",
      name: "macbook",
      status: "online",
      capabilities: new ComputeNodeCapabilities({
        os: "darwin",
        arch: "arm64",
        runtimes: ["docker"],
        cpuCount: 10,
        memoryBytes: 32 * 1024 * 1024 * 1024,
        diskFreeBytes: 500 * 1024 * 1024 * 1024,
        cachedImageDigests: [],
        nodeAgentVersion: "0.40.0",
      }),
    });
    const teamMac = makeNode({
      id: "node-team",
      ownerUserId: "bob",
      scope: "organization",
      name: "team-studio",
      status: "online",
    });

    // Honors preferredNodeId when online (even when node.ownerUserId is in Sealant's ID space)
    expect(
      resolvePlacementFromState({
        sessionTarget: null,
        preferenceTarget: { kind: "local", preferredNodeId: "node-mbp" },
        nodes: [pc, laptop, teamMac],
        ownerIsActiveMember: true,
        pairedNodesSupported: true,
      }),
    ).toEqual({
      ok: true,
      placement: {
        kind: "node",
        node: {
          nodeId: "node-mbp",
          name: "macbook",
          runtime: "docker",
          scope: "personal",
          organizationId: ORG_A,
        },
      },
    });

    // When preferredNodeId is offline, strictly refuses (never spills onto other machines)
    const preferredOffline = resolvePlacementFromState({
      sessionTarget: null,
      preferenceTarget: { kind: "local", preferredNodeId: "node-mbp" },
      nodes: [
        pc,
        makeNode({ id: "node-mbp", name: "macbook", status: "offline", connected: false }),
      ],
      ownerIsActiveMember: true,
      pairedNodesSupported: true,
    });
    expect(preferredOffline.ok).toBe(false);
    if (!preferredOffline.ok) expect(preferredOffline.message).toContain("macbook is offline");

    // Multiple personal computers with no preferredNodeId refuses instead of guessing
    const ambiguousLocal = resolvePlacementFromState({
      sessionTarget: null,
      preferenceTarget: { kind: "local" },
      nodes: [pc, laptop],
      ownerIsActiveMember: true,
      pairedNodesSupported: true,
    });
    expect(ambiguousLocal.ok).toBe(false);
    if (!ambiguousLocal.ok) {
      expect(ambiguousLocal.message).toContain("Pick which one is this computer");
    }

    // Team machines alone never satisfy a Local session
    const teamOnlyLocal = resolvePlacementFromState({
      sessionTarget: null,
      preferenceTarget: { kind: "local" },
      nodes: [teamMac],
      ownerIsActiveMember: true,
      pairedNodesSupported: true,
    });
    expect(teamOnlyLocal.ok).toBe(false);

    // Single personal computer offline with fallback off refuses cloud
    const offline = resolvePlacementFromState({
      sessionTarget: null,
      preferenceTarget: { kind: "local" },
      nodes: [makeNode({ id: "node-pc", name: "desktop-pc", status: "offline", connected: false })],
      ownerIsActiveMember: true,
      pairedNodesSupported: true,
    });
    expect(offline.ok).toBe(false);
    if (!offline.ok) expect(offline.message).toContain("desktop-pc is offline");

    // Explicit opt-in to Server (cloud) on a session overrides local-by-default preference
    expect(
      resolvePlacementFromState({
        sessionTarget: { kind: "server" },
        preferenceTarget: { kind: "local" },
        nodes: [pc],
        ownerIsActiveMember: true,
        pairedNodesSupported: true,
      }),
    ).toEqual({ ok: true, placement: { kind: "server", fallbackNote: null } });

    // Explicit fallbackToServer: true falls back to server with a note when this computer is offline
    const fallback = resolvePlacementFromState({
      sessionTarget: null,
      preferenceTarget: { kind: "local", fallbackToServer: true },
      nodes: [makeNode({ id: "node-pc", status: "offline", connected: false })],
      ownerIsActiveMember: true,
      pairedNodesSupported: true,
    });
    expect(fallback.ok).toBe(true);
    if (fallback.ok && fallback.placement.kind === "server") {
      expect(fallback.placement.fallbackNote).toContain("running on server instead");
    }
  });

  it("cloud placement pools personal extra machines + team machines, picks most free resources, honors excludeNodeId/draining/reservations, and falls back to server", () => {
    const localPc = makeNode({
      id: "node-pc",
      name: "yiannis-pc",
      scope: "personal",
      capabilities: new ComputeNodeCapabilities({
        os: "linux",
        arch: "x86_64",
        runtimes: ["docker"],
        cpuCount: 32,
        memoryBytes: 64 * 1024 ** 3,
        memoryAvailableBytes: 56 * 1024 ** 3,
        cpuLoad1m: 0.2,
        activeWorkspaces: 0,
        maxWorkspaces: 8,
        diskFreeBytes: 500 * 1024 ** 3,
        cachedImageDigests: [],
        nodeAgentVersion: "0.40.0",
      }),
    });
    const busyMbp = makeNode({
      id: "node-mbp-1",
      name: "mbp-1",
      scope: "personal",
      capabilities: new ComputeNodeCapabilities({
        os: "darwin",
        arch: "arm64",
        runtimes: ["docker"],
        cpuCount: 10,
        memoryBytes: 32 * 1024 ** 3,
        memoryAvailableBytes: 6 * 1024 ** 3,
        cpuLoad1m: 7.5,
        activeWorkspaces: 3,
        maxWorkspaces: 4,
        diskFreeBytes: 200 * 1024 ** 3,
        cachedImageDigests: [],
        nodeAgentVersion: "0.40.0",
      }),
    });
    const freeTeamMbp = makeNode({
      id: "node-mbp-2",
      ownerUserId: "bob",
      name: "mbp-2",
      scope: "organization",
      capabilities: new ComputeNodeCapabilities({
        os: "darwin",
        arch: "arm64",
        runtimes: ["docker"],
        cpuCount: 10,
        memoryBytes: 32 * 1024 ** 3,
        memoryAvailableBytes: 28 * 1024 ** 3,
        cpuLoad1m: 0.5,
        activeWorkspaces: 0,
        maxWorkspaces: 4,
        diskFreeBytes: 200 * 1024 ** 3,
        cachedImageDigests: [],
        nodeAgentVersion: "0.40.0",
      }),
    });

    // Excludes the user's current local PC and picks the freer team MacBook over the busy MacBook
    const first = resolvePlacementFromState({
      sessionTarget: { kind: "cloud", excludeNodeId: "node-pc" },
      preferenceTarget: null,
      nodes: [localPc, busyMbp, freeTeamMbp],
      ownerIsActiveMember: true,
      pairedNodesSupported: true,
    });
    expect(first).toEqual({
      ok: true,
      placement: {
        kind: "node",
        node: {
          nodeId: "node-mbp-2",
          name: "mbp-2",
          runtime: "docker",
          scope: "organization",
          organizationId: ORG_A,
        },
      },
    });

    // When mbp-2 is saturated by pending reservations, cloud placement spills onto mbp-1
    const second = resolvePlacementFromState({
      sessionTarget: { kind: "cloud", excludeNodeId: "node-pc" },
      preferenceTarget: null,
      nodes: [localPc, busyMbp, freeTeamMbp],
      pendingReservationsByNodeId: { "node-mbp-2": 4 },
      ownerIsActiveMember: true,
      pairedNodesSupported: true,
    });
    expect(second).toEqual({
      ok: true,
      placement: {
        kind: "node",
        node: {
          nodeId: "node-mbp-1",
          name: "mbp-1",
          runtime: "docker",
          scope: "personal",
          organizationId: ORG_A,
        },
      },
    });

    // When every cloud machine is draining, falls back cleanly to Mend server
    const drainingMbp = makeNode({
      ...freeTeamMbp,
      capabilities: new ComputeNodeCapabilities({
        ...freeTeamMbp.capabilities!,
        draining: true,
      }),
    });
    const drained = resolvePlacementFromState({
      sessionTarget: { kind: "cloud", excludeNodeId: "node-pc" },
      preferenceTarget: null,
      nodes: [localPc, drainingMbp],
      ownerIsActiveMember: true,
      pairedNodesSupported: true,
    });
    expect(drained.ok).toBe(true);
    if (drained.ok && drained.placement.kind === "server") {
      expect(drained.placement.fallbackNote).toContain("busy or draining");
    }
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
  readonly devicePreferences?: ReadonlyMap<string, ComputePlacementPreference>;
  readonly role?: "member" | "owner" | null;
}) =>
  ComputePlacement.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ComputePlacementRepo, {
          forUser: (_userId, deviceId) => {
            const account = input.preference ?? null;
            const device =
              deviceId !== undefined && deviceId !== null
                ? (input.devicePreferences?.get(deviceId) ?? null)
                : null;
            return Effect.succeed({
              account,
              device,
              effective: device ?? account,
            });
          },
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
        // Isolated `Layer.fresh` prevents this mock `CaptureRuntime.layer` from colliding with
        // `withPreparedEngineEffect`'s memoized `CaptureRuntime.layer` identity in engine tests (A14).
        Layer.fresh(CaptureRuntime.layer).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(CaptureChannel, {
                apiFor: () => {
                  throw new Error("unused");
                },
                standbyApiFor: () => {
                  throw new Error("unused");
                },
                readOnlyPreviewApiFor: () => {
                  throw new Error("unused");
                },
                subscribeRegister: () => () => {},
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

  it.effect("lets a device preference override a conflicting account-wide default", () =>
    Effect.gen(function* () {
      const nodeA = makeNode({ id: "node-a", name: "office-pc" });
      const nodeB = makeNode({ id: "node-b", name: "laptop-pc" });
      const layer = makePlacementLayer({
        nodes: [nodeA, nodeB],
        preference: new ComputePlacementPreference({
          target: { kind: "node", nodeId: "node-a", fallbackToServer: false },
          updatedAt: new Date("2026-12-07T00:00:00Z"),
        }),
        devicePreferences: new Map([
          [
            "device-laptop",
            new ComputePlacementPreference({
              target: { kind: "node", nodeId: "node-b", fallbackToServer: false },
              updatedAt: new Date("2026-12-07T00:01:00Z"),
            }),
          ],
          [
            "device-phone",
            new ComputePlacementPreference({
              target: { kind: "server" },
              updatedAt: new Date("2026-12-07T00:01:00Z"),
            }),
          ],
        ]),
      });

      const placement = yield* ComputePlacement.pipe(Effect.provide(layer));
      const fromLaptop = yield* placement.resolveForLaunch({
        session: makeSession(),
        organizationId: ORG_A,
        launcherUserId: "alice",
        deviceId: "device-laptop",
      });
      expect(fromLaptop).toEqual({
        kind: "node",
        node: {
          nodeId: "node-b",
          name: "laptop-pc",
          runtime: "host-vm",
          scope: "personal",
          organizationId: ORG_A,
        },
      });

      const fromPhone = yield* placement.resolveForLaunch({
        session: makeSession(),
        organizationId: ORG_A,
        launcherUserId: "alice",
        deviceId: "device-phone",
      });
      expect(fromPhone).toEqual({ kind: "server", fallbackNote: null });

      const withoutDevice = yield* placement.resolveForLaunch({
        session: makeSession(),
        organizationId: ORG_A,
        launcherUserId: "alice",
        deviceId: null,
      });
      expect(withoutDevice).toEqual({
        kind: "node",
        node: {
          nodeId: "node-a",
          name: "office-pc",
          runtime: "host-vm",
          scope: "personal",
          organizationId: ORG_A,
        },
      });
    }),
  );
});

describe("SessionEngine compute placement and personal node boundaries", () => {
  it.effect(
    "threads deviceId into ComputePlacement and refuses another member's fresh protocol launch on a personal node",
    () =>
      Effect.gen(function* () {
        const created: Array<CreateOptions> = [];
        const observed: Array<{
          readonly launcherUserId: string | null;
          readonly deviceId: string | null | undefined;
        }> = [];
        const node = makeNode({
          id: "node-1",
          ownerUserId: "user-fixture",
          organizationId: OrganizationId.make("org-test"),
          name: "owner-pc",
        });
        const placementLayer = makePlacementLayer({
          nodes: [node],
          preference: new ComputePlacementPreference({
            target: { kind: "node", nodeId: "node-1", fallbackToServer: false },
            updatedAt: new Date("2026-12-07T00:00:00Z"),
          }),
          devicePreferences: new Map([
            [
              "device-server-pref",
              new ComputePlacementPreference({
                target: { kind: "server" },
                updatedAt: new Date("2026-12-07T00:01:00Z"),
              }),
            ],
          ]),
        });
        const spyingPlacement = Layer.effect(
          ComputePlacement,
          Effect.gen(function* () {
            const inner = yield* ComputePlacement;
            return ComputePlacement.of({
              resolveForLaunch: (input) => {
                observed.push({
                  launcherUserId: input.launcherUserId,
                  deviceId: input.deviceId,
                });
                return inner.resolveForLaunch(input);
              },
            });
          }),
        ).pipe(Layer.provide(placementLayer));

        yield* withPreparedEngineEffect(
          (world, tmp) => setup(tmp, world),
          (world, _tmp, project) =>
            Effect.gen(function* () {
              const engine = yield* engineServices;
              // 1. Session explicitly pinned to the owner's personal node: teammate's fresh
              //    protocol launch is REFUSED even when fallbackToServer is true.
              const pinned = yield* engine.sessionCreate.provision({
                projectId: project.id,
                harness: "claude",
                label: null,
                name: null,
                ownerUserId: "user-fixture",
                start: { kind: "base", base: null },
                requestedPlacement: { kind: "node", nodeId: "node-1", fallbackToServer: true },
              });
              const teammatePinnedExit = yield* engine.launches
                .launchProtocol(pinned.id, { mode: "protocol" }, "teammate-bob", null, false, {
                  over: { _tag: "Restart" },
                  deviceId: "device-bob",
                })
                .pipe(Effect.exit);
              expect(Exit.isFailure(teammatePinnedExit)).toBe(true);
              expect(observed[0]).toEqual({
                launcherUserId: "teammate-bob",
                deviceId: "device-bob",
              });
              expect(created.length).toBe(0);

              // 2. Session with no explicit placement (owner's account default points to node-1):
              //    teammate's fresh protocol launch NEVER lands on the owner's PC — it runs on
              //    the server instead.
              const unpinned = yield* engine.sessionCreate.provision({
                projectId: project.id,
                harness: "claude",
                label: null,
                name: null,
                ownerUserId: "user-fixture",
                start: { kind: "base", base: null },
              });
              yield* engine.launches.launchProtocol(
                unpinned.id,
                { mode: "protocol" },
                "teammate-bob",
                null,
                false,
                {
                  over: { _tag: "Restart" },
                  deviceId: "device-bob",
                },
              );
              expect(observed[1]).toEqual({
                launcherUserId: "teammate-bob",
                deviceId: "device-bob",
              });
              expect(created.length).toBe(1);
              expect(created[0]?.nodeId).toBeUndefined();
              expect(world.sessions.get(unpinned.id)?.executorNodeId).toBeNull();

              // 3. Owner launching from a device whose preference overrides the account PC default
              //    runs on server cleanly (carrying deviceId all the way through admission).
              const ownerSession = yield* engine.sessionCreate.provision({
                projectId: project.id,
                harness: "claude",
                label: null,
                name: null,
                ownerUserId: "user-fixture",
                start: { kind: "base", base: null },
              });
              yield* engine.launches.launchProtocol(
                ownerSession.id,
                { mode: "protocol" },
                "user-fixture",
                null,
                false,
                {
                  over: { _tag: "Restart" },
                  deviceId: "device-server-pref",
                },
              );
              expect(observed[2]).toEqual({
                launcherUserId: "user-fixture",
                deviceId: "device-server-pref",
              });
              expect(created.length).toBe(2);
              expect(created[1]?.nodeId).toBeUndefined();
              expect(world.sessions.get(ownerSession.id)?.executorNodeId).toBeNull();
            }),
          {
            captured: makeMemoryCaptureStore(),
            protocolHostLayer: recordingProtocolHostLayer([], []),
            sealantLayer: sealantLaunchLayer(
              created,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              {
                replan: () =>
                  Effect.succeed({
                    worktreeId: "",
                    epoch: 1,
                    filesWritten: 0,
                    bytesWritten: 0,
                    filesSkipped: 0,
                    bytesSkipped: 0,
                    removed: 0,
                    unchanged: false,
                  }),
              },
            ),
            computePlacement: spyingPlacement,
          },
        );
      }),
  );

  it.effect(
    "preserves explicit server requestedPlacement on a claimed standby over an account PC default",
    () =>
      Effect.gen(function* () {
        const created: Array<CreateOptions> = [];
        const pool = memoryHotPool();
        const clock = yield* makeStandbyClock(pool);
        let claimedExecutorId: SessionId | null = null;
        const node = makeNode({
          id: "node-1",
          ownerUserId: "user-fixture",
          organizationId: OrganizationId.make("org-test"),
          name: "owner-pc",
        });
        const placementLayer = makePlacementLayer({
          nodes: [node],
          preference: new ComputePlacementPreference({
            target: { kind: "node", nodeId: "node-1", fallbackToServer: false },
            updatedAt: new Date("2026-12-07T00:00:00Z"),
          }),
        });

        yield* withPreparedEngineEffect(
          (world, tmp) => setup(tmp, world),
          (world, _tmp, project) =>
            Effect.gen(function* () {
              world.projects.set(project.id, new Project({ ...project, hotSessions: 1 }));
              world.recentOwners = ["user-fixture"];
              const engine = yield* engineServices;
              yield* engine.maintenance.reconcileHotSessions(project.id);
              yield* clock.untilReady(
                () => pool.entries.some((entry) => entry.status === "ready"),
                "a ready standby",
              );

              // Provision with an explicit server override: claims the standby and persists
              // requestedPlacement so the account PC default does not override it at launch.
              const session = yield* clock.claim(
                engine.sessionCreate.provision({
                  projectId: project.id,
                  harness: "claude",
                  label: null,
                  name: null,
                  ownerUserId: "user-fixture",
                  start: { kind: "base", base: null },
                  requestedPlacement: { kind: "server" },
                }),
              );
              expect(session.requestedPlacement).toEqual({ kind: "server" });
              claimedExecutorId = session.id;

              yield* engine.launches.launchProtocol(
                session.id,
                { mode: "protocol" },
                "user-fixture",
              );
              const persisted = world.sessions.get(session.id);
              expect(persisted?.executorNodeId).toBeNull();
              expect(created.every((c) => c.nodeId === undefined)).toBe(true);
            }),
          {
            captured: makeMemoryCaptureStore(),
            protocolHostLayer: recordingProtocolHostLayer([], []),
            sealantLayer: sealantLaunchLayer(
              created,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              {
                replan: () =>
                  Effect.gen(function* () {
                    if (claimedExecutorId === null) throw new Error("no claimed executor");
                    const api = servedSocketApis.get(claimedExecutorId)?.capture;
                    if (api === undefined) throw new Error("no capture socket api");
                    const plan = yield* api
                      .planGet({ worktree_id: null, epoch: 0 })
                      .pipe(Effect.orDie);
                    return {
                      worktreeId: plan.worktree_id,
                      epoch: plan.epoch,
                      ...(plan.head === null
                        ? {}
                        : { headN: plan.head.n, headCaptureId: plan.head.capture_id }),
                      filesWritten: 0,
                      bytesWritten: 0,
                      filesSkipped: 0,
                      bytesSkipped: 0,
                      removed: 0,
                      unchanged: false,
                    };
                  }),
              },
            ),
            hotWorkspacesLayer: clock.poolLayer,
            wrapCaptureChannel: clock.wrapCaptureChannel,
            computePlacement: placementLayer,
          },
        );
      }),
  );

  it.effect(
    "propagates executorNodeId onto a joined session and refuses another member joining a personal paired node",
    () =>
      Effect.gen(function* () {
        const created: Array<CreateOptions> = [];
        const node = makeNode({
          id: "node-1",
          ownerUserId: "user-fixture",
          organizationId: OrganizationId.make("org-test"),
          name: "owner-pc",
        });
        const placementLayer = makePlacementLayer({
          nodes: [node],
          preference: new ComputePlacementPreference({
            target: { kind: "node", nodeId: "node-1", fallbackToServer: false },
            updatedAt: new Date("2026-12-07T00:00:00Z"),
          }),
        });

        yield* withPreparedEngineEffect(
          (world, tmp) => setup(tmp, world),
          (world, _tmp, project) =>
            Effect.gen(function* () {
              const engine = yield* engineServices;
              const holder = yield* engine.sessionCreate.provision({
                projectId: project.id,
                harness: "claude",
                label: null,
                name: null,
                ownerUserId: "user-fixture",
                start: { kind: "base", base: null },
              });
              yield* engine.launches.launchProtocol(
                holder.id,
                { mode: "protocol" },
                "user-fixture",
              );
              const liveHolder = world.sessions.get(holder.id);
              expect(liveHolder?.executorNodeId).toBe("node-1");
              expect(liveHolder?.executorNodeName).toBe("owner-pc");

              // Teammate tries to join the owner's live paired-node worktree: refused!
              const teammateSession = yield* engine.sessionCreate.provision({
                projectId: project.id,
                harness: "claude",
                label: null,
                name: null,
                ownerUserId: "teammate-bob",
                start: { kind: "local", worktreeId: holder.worktreeId },
              });
              const teammateJoinExit = yield* engine.launches
                .launchProtocol(teammateSession.id, { mode: "protocol" }, "teammate-bob")
                .pipe(Effect.exit);
              expect(Exit.isFailure(teammateJoinExit)).toBe(true);

              // Owner starts a second conversation in the same paired worktree: joins and
              // inherits executorNodeId so a teammate's later turn on it is still refused!
              const secondOwnerSession = yield* engine.sessionCreate.provision({
                projectId: project.id,
                harness: "claude",
                label: null,
                name: null,
                ownerUserId: "user-fixture",
                start: { kind: "local", worktreeId: holder.worktreeId },
              });
              yield* engine.launches.launchProtocol(
                secondOwnerSession.id,
                { mode: "protocol" },
                "user-fixture",
              );
              const joined = world.sessions.get(secondOwnerSession.id);
              expect(joined?.sealantWorkspaceId).toBe(liveHolder?.sealantWorkspaceId);
              expect(joined?.executorNodeId).toBe("node-1");
              expect(joined?.executorNodeName).toBe("owner-pc");
              expect(joined?.executorNodeRuntime).toBe("host-vm");
              expect(
                joined !== undefined && personalNodeTurnRefusal(joined, "teammate-bob"),
              ).toContain("owner-pc");
              expect(
                joined !== undefined && personalNodeTurnRefusal(joined, "user-fixture"),
              ).toBeNull();
            }),
          {
            captured: makeMemoryCaptureStore(),
            protocolHostLayer: recordingProtocolHostLayer([], []),
            sealantLayer: sealantLaunchLayer(
              created,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              {
                replan: () =>
                  Effect.succeed({
                    worktreeId: "",
                    epoch: 1,
                    filesWritten: 0,
                    bytesWritten: 0,
                    filesSkipped: 0,
                    bytesSkipped: 0,
                    removed: 0,
                    unchanged: false,
                  }),
              },
            ),
            computePlacement: placementLayer,
          },
        );
      }),
  );

  it.effect(
    "carries callerUserId through conversation resume and refuses teammate resume on owner's personal paired PC",
    () =>
      Effect.gen(function* () {
        const created: Array<CreateOptions> = [];
        const node = makeNode({
          id: "node-1",
          ownerUserId: "user-fixture",
          organizationId: OrganizationId.make("org-test"),
          name: "owner-pc",
        });
        const placementLayer = makePlacementLayer({
          nodes: [node],
          preference: new ComputePlacementPreference({
            target: { kind: "node", nodeId: "node-1", fallbackToServer: false },
            updatedAt: new Date("2026-12-07T00:00:00Z"),
          }),
        });

        yield* withPreparedEngineEffect(
          (world, tmp) => setup(tmp, world),
          (world, _tmp, project) =>
            Effect.gen(function* () {
              const engine = yield* engineServices;
              const session = yield* engine.sessionCreate.provision({
                projectId: project.id,
                harness: "claude",
                label: null,
                name: null,
                ownerUserId: "user-fixture",
                start: { kind: "base", base: null },
                requestedPlacement: { kind: "node", nodeId: "node-1", fallbackToServer: false },
              });
              // Mark as a settled conversation (fresh resume path).
              const row = world.sessions.get(session.id);
              if (row !== undefined) {
                world.sessions.set(
                  session.id,
                  new Session({
                    ...row,
                    mode: "conversation",
                    status: "stopped",
                    settledAt: new Date("2026-12-07T00:00:00Z"),
                  }),
                );
              }

              // Teammate calling conversation resume is refused (callerUserId is NOT dropped).
              const teammateFreshResume = yield* engine.launches
                .resumeSession(session.id, null, true, "teammate-bob")
                .pipe(Effect.exit);
              expect(Exit.isFailure(teammateFreshResume)).toBe(true);
              expect(created.length).toBe(0);

              // Owner calling resume succeeds on their paired PC.
              yield* engine.launches.resumeSession(session.id, null, true, "user-fixture");
              expect(created.length).toBe(1);
              expect(created[0]?.nodeId).toBe("node-1");

              // Mark agent ended while workspace stays retained, then teammate tries retained resume:
              // refused because retained-executor-prep checks callerUserId against executorNodeId!
              for (const [procId, proc] of world.processes.entries()) {
                if (proc.sessionId === session.id) {
                  world.processes.set(
                    procId,
                    new SessionProcess({
                      ...proc,
                      status: "exited",
                    }),
                  );
                }
              }
              const liveRow = world.sessions.get(session.id);
              if (liveRow !== undefined) {
                world.sessions.set(
                  session.id,
                  new Session({
                    ...liveRow,
                    status: "stopped",
                    settledAt: new Date("2026-12-07T00:01:00Z"),
                  }),
                );
              }
              const teammateRetainedResume = yield* engine.launches
                .resumeSession(session.id, null, false, "teammate-bob")
                .pipe(Effect.exit);
              expect(Exit.isFailure(teammateRetainedResume)).toBe(true);
            }),
          {
            captured: makeMemoryCaptureStore(),
            protocolHostLayer: recordingProtocolHostLayer([], []),
            sealantLayer: sealantLaunchLayer(created),
            computePlacement: placementLayer,
          },
        );
      }),
  );

  it.effect(
    "refuses joining a live worktree when the session's explicit placement is incompatible with the holder",
    () =>
      Effect.gen(function* () {
        const created: Array<CreateOptions> = [];
        const node = makeNode({
          id: "node-1",
          ownerUserId: "user-fixture",
          organizationId: OrganizationId.make("org-test"),
          name: "owner-pc",
        });
        const placementLayer = makePlacementLayer({
          nodes: [node],
        });

        yield* withPreparedEngineEffect(
          (world, tmp) => setup(tmp, world),
          (_world, _tmp, project) =>
            Effect.gen(function* () {
              const engine = yield* engineServices;
              // 1. Holder running on paired PC (host-vm)
              const pcHolder = yield* engine.sessionCreate.provision({
                projectId: project.id,
                harness: "claude",
                label: null,
                name: null,
                ownerUserId: "user-fixture",
                start: { kind: "base", base: null },
                requestedPlacement: {
                  kind: "node",
                  nodeId: "node-1",
                  runtime: "host-vm",
                  fallbackToServer: false,
                },
              });
              yield* engine.launches.launchProtocol(
                pcHolder.id,
                { mode: "protocol" },
                "user-fixture",
              );

              // Explicit `server` session joining a worktree held on a paired PC -> refused!
              const serverJoin = yield* engine.sessionCreate.provision({
                projectId: project.id,
                harness: "claude",
                label: null,
                name: null,
                ownerUserId: "user-fixture",
                start: { kind: "local", worktreeId: pcHolder.worktreeId },
                requestedPlacement: { kind: "server" },
              });
              const serverJoinExit = yield* engine.launches
                .launchProtocol(serverJoin.id, { mode: "protocol" }, "user-fixture")
                .pipe(Effect.exit);
              expect(Exit.isFailure(serverJoinExit)).toBe(true);

              // Explicit `docker` runtime joining a worktree held on `host-vm` -> refused!
              const wrongRuntimeJoin = yield* engine.sessionCreate.provision({
                projectId: project.id,
                harness: "claude",
                label: null,
                name: null,
                ownerUserId: "user-fixture",
                start: { kind: "local", worktreeId: pcHolder.worktreeId },
                requestedPlacement: {
                  kind: "node",
                  nodeId: "node-1",
                  runtime: "docker",
                  fallbackToServer: false,
                },
              });
              const wrongRuntimeExit = yield* engine.launches
                .launchProtocol(wrongRuntimeJoin.id, { mode: "protocol" }, "user-fixture")
                .pipe(Effect.exit);
              expect(Exit.isFailure(wrongRuntimeExit)).toBe(true);

              // 2. Holder running on server
              const serverHolder = yield* engine.sessionCreate.provision({
                projectId: project.id,
                harness: "claude",
                label: null,
                name: null,
                ownerUserId: "user-fixture",
                start: { kind: "base", base: null },
                requestedPlacement: { kind: "server" },
              });
              yield* engine.launches.launchProtocol(
                serverHolder.id,
                { mode: "protocol" },
                "user-fixture",
              );

              // Node-pinned session with fallbackToServer: false joining server holder -> refused!
              const strictNodeJoin = yield* engine.sessionCreate.provision({
                projectId: project.id,
                harness: "claude",
                label: null,
                name: null,
                ownerUserId: "user-fixture",
                start: { kind: "local", worktreeId: serverHolder.worktreeId },
                requestedPlacement: {
                  kind: "node",
                  nodeId: "node-1",
                  fallbackToServer: false,
                },
              });
              const strictNodeExit = yield* engine.launches
                .launchProtocol(strictNodeJoin.id, { mode: "protocol" }, "user-fixture")
                .pipe(Effect.exit);
              expect(Exit.isFailure(strictNodeExit)).toBe(true);
            }),
          {
            captured: makeMemoryCaptureStore(),
            protocolHostLayer: recordingProtocolHostLayer([], []),
            sealantLayer: sealantLaunchLayer(created),
            computePlacement: placementLayer,
          },
        );
      }),
  );

  it.effect(
    "tells sealant a paired-node workspace has no resources only while its worktree binds none",
    () =>
      Effect.gen(function* () {
        const created: Array<CreateOptions> = [];
        const bindings = { present: false };
        const resourceRuntime = Layer.effect(
          ResourceRuntime,
          Effect.gen(function* () {
            const none = yield* ResourceRuntime;
            return { ...none, bindsAny: () => Effect.sync(() => bindings.present) };
          }),
        ).pipe(Layer.provide(ResourceRuntime.layerNone));
        const node = makeNode({
          id: "node-1",
          ownerUserId: "user-fixture",
          organizationId: OrganizationId.make("org-test"),
          name: "owner-pc",
        });
        const placementLayer = makePlacementLayer({
          nodes: [node],
          preference: new ComputePlacementPreference({
            target: { kind: "node", nodeId: "node-1", runtime: "docker", fallbackToServer: false },
            updatedAt: new Date("2026-12-07T00:00:00Z"),
          }),
        });

        yield* withPreparedEngineEffect(
          (world, tmp) => setup(tmp, world),
          (_world, _tmp, project) =>
            Effect.gen(function* () {
              const engine = yield* engineServices;
              const session = yield* engine.sessionCreate.provision({
                projectId: project.id,
                harness: "claude",
                label: null,
                name: null,
                ownerUserId: "user-fixture",
                start: { kind: "base", base: null },
              });
              yield* engine.launches.launchProtocol(
                session.id,
                { mode: "protocol" },
                "user-fixture",
              );
              yield* engine.launches.stop(session.id);
              bindings.present = true;
              yield* engine.launches.resumeSession(session.id, null, true, "user-fixture");
              expect(created.map((options) => options.runtime)).toEqual([
                "paired-node",
                "paired-node",
              ]);
              expect(created.map((options) => options.resources)).toEqual(["none", undefined]);
            }),
          {
            captured: makeMemoryCaptureStore(),
            protocolHostLayer: recordingProtocolHostLayer([], []),
            sealantLayer: sealantLaunchLayer(created),
            computePlacement: placementLayer,
            resourceRuntime,
          },
        );
      }),
  );
});
