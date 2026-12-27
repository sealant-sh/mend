import {
  CaptureChainsRepo,
  CaptureRetentionRepo,
  EventPublisher,
  FencedNodePreservationsRepo,
  type FencedNodePreservationRow,
  InstanceRolesRepo,
  ProjectsRepo,
  ServicesRepo,
  SessionCaptureDrainsRepo,
  SessionChannelTokensRepo,
  SessionExecutorsRepo,
  SessionLifecycleRepo,
  SessionListsRepo,
  SessionNotFoundError,
  SessionProcessesRepo,
  SessionsRepo,
  StoreRefsRepo,
  WorktreeLeasedError,
  type CaptureRow,
  type ChainHead,
  type WorktreeLease,
} from "@mend/db";
import { ProjectRepositoriesTest } from "@mend/db/testing/project-repositories";
import {
  defaultWorkspaceImage,
  OrganizationId,
  ProjectId,
  SealantRunId,
  SealantWorkspaceId,
  SequenceNumber,
  SessionId,
  Sha,
  WorktreeId,
} from "@mend/domain";
import {
  ComputeNode,
  ComputeNodeCapabilities,
  Project,
  SERVER_COMPUTE_PLACEMENT,
  Session,
  type ComputePlacementTarget,
} from "@mend/domain/workbench";
import { PublicOrigin } from "@mend/network";
import { SealantNodes, SealantPlatformError } from "@mend/sealant";
import { AgentBridge, BlobStore, GitOpsRunner, MendKeys, SourcePolicy } from "@mend/store";
import { Effect, Layer, Result } from "effect";
import { describe, expect, it } from "vitest";

import { CaptureChannel } from "../src/capture-channel.ts";
import { CaptureSeals } from "../src/capture-seals.ts";
import { LaunchRegistry } from "../src/engine/capture/launch-registry.ts";
import { ProcessWatch } from "../src/engine/drains/process-watch.ts";
import { LaunchGating } from "../src/engine/launches/gate.ts";
import { ProtocolLaunches } from "../src/engine/launches/protocol-launch.ts";
import { SessionMoves } from "../src/engine/moves/index.ts";
import { SessionPrincipals } from "../src/engine/principals.ts";
import { LaunchRefusedError } from "../src/engine/refusals.ts";
import { PreviewPreparations } from "../src/engine/services-and-previews/preview-preparations.ts";
import { FencedPreservations, SessionTakeover } from "../src/engine/takeover/index.ts";
import { LocalAttachTickets } from "../src/local-attach-tickets.ts";
import { SessionSocketHost } from "../src/session-socket.ts";

const ORG = OrganizationId.make("org_1");
const PROJECT_ID = ProjectId.make("proj_1");
const WORKTREE_ID = WorktreeId.make("wt_1");
const SESSION_ID = SessionId.make("sess_1");
const WS_ID = SealantWorkspaceId.make("ws_pc_1");
const OWNER_ID = "user_owner";
const OTHER_ID = "user_other";
const NOW = new Date("2026-12-08T08:00:00Z");

const makeSession = (overrides: Partial<Session> = {}): Session =>
  new Session({
    id: SESSION_ID,
    projectId: PROJECT_ID,
    worktreeId: WORKTREE_ID,
    harness: "claude",
    mode: "conversation",
    status: "running",
    label: "Laptop session",
    worktree: "feat-takeover",
    branch: "mend/feat-takeover",
    baseSha: Sha.make("a".repeat(40)),
    baseRef: "main",
    contextSnapshotId: null,
    referenceMounts: [],
    extraMounts: [],
    sealantRunId: SealantRunId.make("run_pc_1"),
    sealantWorkspaceId: WS_ID,
    sealantSessionId: "pty_1",
    requestedPlacement: null,
    executorNodeId: "node_laptop",
    executorNodeName: "work-laptop",
    executorNodeRuntime: "docker",
    workspaceExpiresAt: null,
    workspaceTtlRenewedAt: null,
    workspaceTtlRenewalFailedAt: null,
    workspaceTtlRenewalError: null,
    workspaceImage: null,
    dotfiles: null,
    providerSessionId: null,
    model: null,
    effort: null,
    ownerUserId: OWNER_ID,
    origin: "mend",
    autoLand: null,
    purpose: null,
    createdAt: NOW,
    updatedAt: NOW,
    startedAt: NOW,
    settledAt: null,
    summary: null,
    hasTranscript: false,
    lastSeenSequence: SequenceNumber.make(0n),
    recordHistoryComplete: true,
    captureRegisteredAt: new Date(NOW.getTime() - 12_000),
    ...overrides,
  });

const makeNode = (status: "online" | "offline" | "revoked") =>
  new ComputeNode({
    id: "node_laptop",
    ownerUserId: OWNER_ID,
    scope: "personal",
    organizationId: ORG,
    name: "work-laptop",
    status,
    connected: status === "online",
    capabilities: new ComputeNodeCapabilities({
      os: "linux",
      arch: "x86_64",
      runtimes: ["docker"],
      cpuCount: 8,
      memoryBytes: 16 * 1024 ** 3,
      diskFreeBytes: 100 * 1024 ** 3,
      cachedImageDigests: [],
      nodeAgentVersion: "0.40.0",
    }),
    lastSeenAt: NOW,
    revokedAt: status === "revoked" ? NOW : null,
    createdAt: NOW,
    updatedAt: NOW,
  });

const makeCaptureRow = (n: number, epoch: number): CaptureRow => ({
  id: `cap_${n}`,
  worktreeId: WORKTREE_ID,
  n,
  parent: n > 0 ? `cap_${n - 1}` : null,
  epoch,
  seq: BigInt(n),
  kind: "turn",
  manifestKey: `captures/${WORKTREE_ID}/${epoch}/${n}/manifest.json`,
  sections: {
    git: { head: "refs/heads/main", refs: {}, packs: [] },
    workspace: { root: "0".repeat(64), packs: [] },
    bulk: "pending",
  },
  gitFsck: "verified",
  createdAt: new Date(NOW.getTime() - 12_000),
});

interface HarnessOpts {
  readonly session?: Session;
  readonly nodeStatus?: "online" | "offline";
  readonly nodeLookupError?: SealantPlatformError;
  readonly launchId?: string | null;
  readonly epoch?: number;
  readonly headN?: number;
  readonly resumeFails?: boolean;
  readonly fenceResult?: {
    readonly online: boolean;
    readonly outcome: "cleaned" | "preserved" | "not-found" | "offline";
    readonly hasUnsavedChanges: boolean;
    readonly preservationId?: string;
    readonly changedFiles?: ReadonlyArray<string>;
    readonly summary?: string;
  };
  readonly exportResult?: {
    readonly online: boolean;
    readonly found: boolean;
    readonly data?: string;
  };
  readonly discardOnline?: boolean;
}

const makeHarness = (opts: HarnessOpts = {}) => {
  let currentSession = opts.session ?? makeSession();
  let currentEpoch = opts.epoch ?? 4;
  const headN = opts.headN ?? 14;
  let lease: WorktreeLease | null = {
    worktreeId: WORKTREE_ID,
    executorId: currentSession.id,
    launchId: WS_ID,
    epoch: currentEpoch,
    expiresAt: new Date(NOW.getTime() - 60_000),
    live: false,
  };
  let requestedPlacement: ComputePlacementTarget | null = currentSession.requestedPlacement;
  const pendingRows = new Map<string, FencedNodePreservationRow>();
  const events: Array<string> = [];
  const revokedLaunches: Array<string> = [];
  const discardedPreservationIds: Array<string> = [];
  const configuredLaunchId = opts.launchId === undefined ? "launch_pc_1" : opts.launchId;

  const chains = CaptureChainsRepo.of({
    init: () => Effect.void,
    claim: () => Effect.succeed({ epoch: ++currentEpoch }),
    heartbeat: () => Effect.succeed(false),
    register: () => Effect.succeed({ lostAck: false }),
    release: () => Effect.succeed(true),
    fence: (wtId, expectedEpoch) =>
      Effect.gen(function* () {
        if (expectedEpoch !== currentEpoch) {
          return yield* new WorktreeLeasedError({ worktreeId: wtId });
        }
        currentEpoch += 1;
        lease = {
          worktreeId: wtId,
          executorId: null,
          launchId: null,
          epoch: currentEpoch,
          expiresAt: new Date(0),
          live: false,
        };
        events.push(`fence:${expectedEpoch}->${currentEpoch}`);
        return { epoch: currentEpoch };
      }),
    leaseOf: () => Effect.sync(() => lease),
    withCurrentLease: () => Effect.die("unused"),
    headOf: () =>
      Effect.succeed<ChainHead | null>({
        worktreeId: WORKTREE_ID,
        headN,
        headEpoch: currentEpoch,
        head: makeCaptureRow(headN, currentEpoch),
      }),
    listChain: () => Effect.succeed([]),
    captureById: () => Effect.succeed(null),
    firstCapture: () => Effect.succeed(null),
    listChains: () => Effect.succeed([]),
  });

  const fencedRepo = FencedNodePreservationsRepo.of({
    createPending: (input) =>
      Effect.sync(() => {
        const row: FencedNodePreservationRow = {
          id: `fnp_${pendingRows.size + 1}`,
          organizationId: input.organizationId,
          sessionId: input.sessionId,
          worktreeId: input.worktreeId,
          ownerUserId: input.ownerUserId,
          nodeId: input.nodeId,
          nodeName: input.nodeName,
          fencedWorkspaceId: input.fencedWorkspaceId,
          fencedLaunchId: input.fencedLaunchId ?? null,
          fencedRunId: input.fencedRunId,
          fencedEpoch: input.fencedEpoch,
          baseCaptureN: input.baseCaptureN,
          baseCaptureId: input.baseCaptureId,
          status: "pending_fence",
          preservationId: null,
          changedFileCount: null,
          changedFiles: null,
          byteSize: null,
          summary: null,
          baseCommitSha: null,
          exportedBranch: null,
          createdAt: NOW,
          updatedAt: NOW,
          resolvedAt: null,
        };
        pendingRows.set(row.id, row);
        events.push(`pending:${row.id}`);
        return row;
      }),
    findById: (id) => Effect.sync(() => pendingRows.get(id) ?? null),
    listForSession: (sid) =>
      Effect.sync(() => Array.from(pendingRows.values()).filter((r) => r.sessionId === sid)),
    listPendingForNode: (nid) =>
      Effect.sync(() =>
        Array.from(pendingRows.values()).filter(
          (r) => r.nodeId === nid && r.status === "pending_fence",
        ),
      ),
    listAllPending: () =>
      Effect.sync(() =>
        Array.from(pendingRows.values()).filter((r) => r.status === "pending_fence"),
      ),
    markCleaned: (id) =>
      Effect.sync(() => {
        const row = pendingRows.get(id);
        if (!row) return null;
        const next: FencedNodePreservationRow = { ...row, status: "cleaned", resolvedAt: NOW };
        pendingRows.set(id, next);
        return next;
      }),
    markPreserved: (id, meta) =>
      Effect.sync(() => {
        const row = pendingRows.get(id);
        if (!row) return null;
        const next: FencedNodePreservationRow = {
          ...row,
          status: "preserved",
          preservationId: meta.preservationId,
          changedFileCount: meta.changedFileCount,
          changedFiles: meta.changedFiles,
          byteSize: meta.byteSize,
          summary: meta.summary,
          baseCommitSha: meta.baseCommitSha,
        };
        pendingRows.set(id, next);
        return next;
      }),
    markExported: (id, branch) =>
      Effect.sync(() => {
        const row = pendingRows.get(id);
        if (!row) return null;
        const next: FencedNodePreservationRow = {
          ...row,
          status: "exported",
          exportedBranch: branch,
          resolvedAt: NOW,
        };
        pendingRows.set(id, next);
        return next;
      }),
    markDiscarded: (id) =>
      Effect.sync(() => {
        const row = pendingRows.get(id);
        if (!row) return null;
        const next: FencedNodePreservationRow = { ...row, status: "discarded", resolvedAt: NOW };
        pendingRows.set(id, next);
        return next;
      }),
    markNodeRevoked: () => Effect.succeed([]),
  });

  const captureDepsLayer = Layer.mergeAll(
    Layer.succeed(CaptureChainsRepo, chains),
    Layer.mock(CaptureChannel, {
      apiFor: () => {
        throw new Error("CaptureChannel.apiFor not used in SessionTakeover test");
      },
      standbyApiFor: () => {
        throw new Error("CaptureChannel.standbyApiFor not used in SessionTakeover test");
      },
      readOnlyPreviewApiFor: () => {
        throw new Error("CaptureChannel.readOnlyPreviewApiFor not used in SessionTakeover test");
      },
      subscribeRegister: () => () => undefined,
      publish: () => undefined,
    }),
    Layer.mock(CaptureSeals, {}),
    Layer.mock(BlobStore, { identity: "test-blob-store", get: () => Effect.die("unused") }),
  );
  const principalsMock = Layer.unwrap(
    Effect.gen(function* () {
      const channel = yield* CaptureChannel;
      const seals = yield* CaptureSeals;
      const blobs = yield* BlobStore;
      return Layer.mock(SessionPrincipals, {
        capture: { enabled: true as const, channel, chains, blobs, seals },
        mendOrigin: PublicOrigin.make("http://127.0.0.1:4100"),
        helperStagedIn: new Set<string>(),
        captureStoreOn: true,
        detach: (eff) => Effect.forkDetach(eff),
        owned: () => (eff) => eff,
        ownedSocketApi: (_sessionId, api) => api,
      });
    }),
  ).pipe(Layer.provide(captureDepsLayer));

  const baseLayer = Layer.mergeAll(
    principalsMock,
    Layer.mock(SessionsRepo, {
      byId: (id) =>
        id === currentSession.id
          ? Effect.succeed(currentSession)
          : Effect.fail(new SessionNotFoundError({ sessionId: id })),
      setRequestedPlacement: (_id, target) =>
        Effect.sync(() => {
          requestedPlacement = target;
          currentSession = new Session({ ...currentSession, requestedPlacement: target });
          events.push(`placement:${target?.kind ?? "null"}`);
        }),
    }),
    Layer.mock(SessionListsRepo, {
      listForWorktree: () => Effect.sync(() => [currentSession]),
    }),
    Layer.mock(SessionLifecycleRepo, {
      settle: (_id, status, summary) =>
        Effect.sync(() => {
          currentSession = new Session({
            ...currentSession,
            status,
            summary: summary ?? null,
            settledAt: NOW,
          });
          events.push(`settle:${status}`);
        }),
      restate: (_id, status, summary) =>
        Effect.sync(() => {
          currentSession = new Session({ ...currentSession, status, summary: summary ?? null });
        }),
    }),
    Layer.mock(SessionCaptureDrainsRepo, {
      endCaptureDrain: () => Effect.void,
    }),
    Layer.mock(SessionProcessesRepo, {
      listLiveForWorkspace: () => Effect.succeed([]),
    }),
    Layer.mock(ProjectsRepo, {
      byId: () =>
        Effect.succeed(
          new Project({
            id: PROJECT_ID,
            organizationId: ORG,
            name: "demo",
            visibility: "shared",
            createdByUserId: OWNER_ID,
            originUrl: null,
            storePath: "/tmp/demo",
            defaultBranch: "main",
            adoptedSha: Sha.make("a".repeat(40)),
            autoTour: "inherit",
            autoName: "inherit",
            autoLand: "inherit",
            autoSuggest: "inherit",
            backgroundSessions: "inherit",
            gitAuthMode: "mend-key",
            workspaceImage: defaultWorkspaceImage,
            applyDotfiles: true,
            defaultShellProfile: true,
            inheritUserSkills: true,
            hotSessions: 0,
            installCommand: null,
            installEnabled: true,
            createdAt: NOW,
            updatedAt: NOW,
          }),
        ),
    }),
    Layer.mock(ServicesRepo, {
      byId: () => Effect.succeed(null),
    }),
    Layer.succeed(FencedNodePreservationsRepo, fencedRepo),
    Layer.mock(SessionChannelTokensRepo, {
      revokeLaunch: (launchId) =>
        Effect.sync(() => {
          revokedLaunches.push(launchId);
        }),
    }),
    Layer.mock(InstanceRolesRepo, {
      isOperator: () => Effect.succeed(false),
    }),
    Layer.mock(CaptureRetentionRepo, {}),
    Layer.mock(StoreRefsRepo, {}),
    Layer.mock(BlobStore, {
      identity: "test-blob-store",
      get: () => Effect.die("unused"),
    }),
    Layer.mock(GitOpsRunner, {}),
    Layer.mock(SourcePolicy, {
      profile: "operator",
      pinnedEnv: (_clearance, env) => ({ ...env }),
    }),
    Layer.mock(MendKeys, {}),
    Layer.mock(AgentBridge, {
      socketPath: () => "/tmp/test-agent-bridge.sock",
    }),
    Layer.mock(EventPublisher, {
      publish: () => Effect.void,
    }),
    Layer.mock(SealantNodes, {
      get: () =>
        opts.nodeLookupError !== undefined
          ? Effect.fail(opts.nodeLookupError)
          : Effect.succeed(makeNode(opts.nodeStatus ?? "offline")),
      sendFenceNotice: (_userId, nodeId) => {
        const res = opts.fenceResult ?? {
          online: true,
          outcome: "cleaned" as const,
          hasUnsavedChanges: false,
        };
        return Effect.succeed({
          nodeId,
          ...res,
        });
      },
      exportPreservation: (_userId, nodeId, preservationId) => {
        const res = opts.exportResult ?? { online: false, found: false };
        return Effect.succeed({
          nodeId,
          preservationId,
          ...res,
        });
      },
      discardPreservation: (_userId, nodeId, preservationId) =>
        Effect.sync(() => {
          discardedPreservationIds.push(preservationId);
          return {
            nodeId,
            preservationId,
            online: opts.discardOnline ?? true,
            discarded: opts.discardOnline ?? true,
          };
        }),
    }),
    Layer.mock(LocalAttachTickets, {
      revokeForSession: () => Effect.succeed(0),
    }),
    Layer.effect(
      LaunchRegistry,
      Effect.map(LaunchRegistry.make, (reg) => reg),
    ),
    Layer.mock(ProcessWatch, {
      screenProcess: {
        start: () => Effect.die("unused"),
        startWhile: () => Effect.die("unused"),
        stop: () => Effect.void,
        rekey: () => Effect.succeed(false),
        release: () => Effect.void,
        ended: () => Effect.void,
      },
      reapWorkspaceProcesses: () =>
        Effect.sync(() => {
          events.push("reap");
        }),
    }),
    Layer.mock(SessionSocketHost, {
      stop: () => Effect.void,
    }),
    Layer.mock(LaunchGating, {
      oneLaunch: () => (eff) => eff,
      queuedLaunch: () => (eff) => eff,
      admittedLaunch: () => (eff) => eff,
      gatedLaunch: () => (eff) => eff,
    }),
    Layer.mock(ProtocolLaunches, {
      resumeSession: () =>
        opts.resumeFails
          ? Effect.fail(
              new LaunchRefusedError({
                reason: "compute-placement",
                message: "server image pull failed",
              }),
            )
          : Effect.sync(() => {
              currentEpoch += 1;
              lease = {
                worktreeId: WORKTREE_ID,
                executorId: currentSession.id,
                launchId: "ws_server_2",
                epoch: currentEpoch,
                expiresAt: new Date(NOW.getTime() + 30_000),
                live: true,
              };
              currentSession = new Session({
                ...currentSession,
                status: "running",
                settledAt: null,
                sealantWorkspaceId: SealantWorkspaceId.make("ws_server_2"),
                executorNodeId: null,
                executorNodeName: null,
                executorNodeRuntime: null,
              });
              events.push(`resume:epoch-${currentEpoch}`);
              return currentSession;
            }),
    }),
    Layer.mock(PreviewPreparations, {
      restartReplacedServices: () => Effect.void,
    }),
    Layer.mock(SessionMoves, {
      isMoving: () => Effect.succeed(false),
    }),
  );

  const layer = Layer.mergeAll(SessionTakeover.layerNoDeps, FencedPreservations.layerNoDeps).pipe(
    Layer.provide(ProjectRepositoriesTest),
    Layer.provide(baseLayer),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(SessionCaptureDrainsRepo, {
          endCaptureDrain: () => Effect.void,
        }),
        Layer.mock(SessionExecutorsRepo, {
          executorLaunchOf: () =>
            Effect.sync(() =>
              currentSession.sealantWorkspaceId !== null && configuredLaunchId !== null
                ? {
                    workspaceId: currentSession.sealantWorkspaceId,
                    launchId: configuredLaunchId,
                  }
                : null,
            ),
          clearFencedExecutor: (_id, workspaceId) =>
            Effect.sync(() => {
              if (currentSession.sealantWorkspaceId === workspaceId) {
                currentSession = new Session({
                  ...currentSession,
                  sealantWorkspaceId: null,
                  sealantRunId: null,
                  sealantSessionId: null,
                  executorNodeId: null,
                  executorNodeName: null,
                  executorNodeRuntime: null,
                });
              }
              events.push(`clearFenced:${workspaceId}`);
            }),
        }),
      ),
    ),
  );

  return {
    layer,
    events,
    revokedLaunches,
    discardedPreservationIds,
    getRequestedPlacement: () => requestedPlacement,
    getSession: () => currentSession,
    getPendingRows: () => pendingRows,
  };
};

describe("SessionTakeover & FencedPreservations (M3.2, SLNT-1589)", () => {
  it("refuses non-owners, online nodes, and unconfirmed takeovers without fencing", async () => {
    // Non-owner refused
    const h1 = makeHarness();
    const nonOwner = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* SessionTakeover;
        return yield* svc
          .takeover({ sessionId: SESSION_ID, actorUserId: OTHER_ID, confirmUnsavedLoss: true })
          .pipe(Effect.result);
      }).pipe(Effect.provide(h1.layer)),
    );
    expect(Result.isFailure(nonOwner)).toBe(true);
    if (Result.isFailure(nonOwner)) {
      expect(nonOwner.failure._tag).toBe("SessionTakeoverRefusedError");
      if (nonOwner.failure._tag === "SessionTakeoverRefusedError") {
        expect(nonOwner.failure.reason).toBe("not-owner");
      }
    }
    expect(h1.events).toEqual([]);

    // Online node refused (must use Move to server)
    const h2 = makeHarness({ nodeStatus: "online" });
    const online = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* SessionTakeover;
        return yield* svc
          .takeover({ sessionId: SESSION_ID, actorUserId: OWNER_ID, confirmUnsavedLoss: true })
          .pipe(Effect.result);
      }).pipe(Effect.provide(h2.layer)),
    );
    expect(Result.isFailure(online)).toBe(true);
    if (Result.isFailure(online) && online.failure._tag === "SessionTakeoverRefusedError") {
      expect(online.failure.reason).toBe("node-online");
    }

    // Missing confirmation refused naming capture N
    const h3 = makeHarness({ nodeStatus: "offline", headN: 14 });
    const unconfirmed = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* SessionTakeover;
        return yield* svc
          .takeover({ sessionId: SESSION_ID, actorUserId: OWNER_ID, confirmUnsavedLoss: false })
          .pipe(Effect.result);
      }).pipe(Effect.provide(h3.layer)),
    );
    expect(Result.isFailure(unconfirmed)).toBe(true);
    if (
      Result.isFailure(unconfirmed) &&
      unconfirmed.failure._tag === "SessionTakeoverRefusedError"
    ) {
      expect(unconfirmed.failure.reason).toBe("confirmation-required");
      expect(unconfirmed.failure.lastSavedCaptureN).toBe(14);
      expect(unconfirmed.failure.message).toContain("after capture 14");
    }
    expect(h3.events).toEqual([]);
  });

  it("atomically fences epoch E->E+1, records pending fence, keeps stale token for 409, and boots server", async () => {
    const h = makeHarness({ nodeStatus: "offline", epoch: 4, headN: 14 });
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* SessionTakeover;
        return yield* svc.takeover({
          sessionId: SESSION_ID,
          actorUserId: OWNER_ID,
          confirmUnsavedLoss: true,
        });
      }).pipe(Effect.provide(h.layer)),
    );
    expect(res.outcome).toBe("taken-over");
    expect(res.fencedEpoch).toBe(4);
    expect(res.newEpoch).toBe(6);
    expect(res.baseCaptureN).toBe(14);
    expect(h.getRequestedPlacement()).toEqual(SERVER_COMPUTE_PLACEMENT);
    // Stale capture-channel token is NOT revoked yet so waking sealantd gets 409 -> SIGSTOP.
    expect(h.revokedLaunches).toEqual([]);
    expect(h.events).toContain("fence:4->5");
    expect(h.events).toContain("resume:epoch-6");
    expect(h.getPendingRows().size).toBe(1);
  });

  it("lands stopped-saved with epoch still fenced if server launch fails after CAS fence", async () => {
    const h = makeHarness({ nodeStatus: "offline", epoch: 4, headN: 14, resumeFails: true });
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* SessionTakeover;
        return yield* svc.takeover({
          sessionId: SESSION_ID,
          actorUserId: OWNER_ID,
          confirmUnsavedLoss: true,
        });
      }).pipe(Effect.provide(h.layer)),
    );
    expect(res.outcome).toBe("stopped-saved");
    expect(res.fencedEpoch).toBe(4);
    expect(res.newEpoch).toBe(5);
    expect(h.getSession().status).toBe("stopped");
    expect(h.getRequestedPlacement()).toEqual(SERVER_COMPUTE_PLACEMENT);
  });

  it("delivers pending fence on wake-up, revokes old token, checks !online before !found on export, and discards cleanly", async () => {
    const h = makeHarness({
      nodeStatus: "offline",
      epoch: 4,
      headN: 14,
      fenceResult: {
        online: true,
        outcome: "preserved",
        hasUnsavedChanges: true,
        preservationId: "pres_abc",
        changedFiles: ["UNSAVED_TAIL.txt"],
        summary: "1 file changed (UNSAVED_TAIL.txt)",
      },
      exportResult: { online: false, found: false },
      discardOnline: true,
    });

    const taken = await Effect.runPromise(
      Effect.gen(function* () {
        const takeover = yield* SessionTakeover;
        const pres = yield* FencedPreservations;
        const t = yield* takeover.takeover({
          sessionId: SESSION_ID,
          actorUserId: OWNER_ID,
          confirmUnsavedLoss: true,
        });
        const delivered = yield* pres.deliverPendingForNode("node_laptop");
        const list = yield* pres.listForSession(SESSION_ID, OWNER_ID);
        // Export while node is offline must return `node-offline`, NOT `snapshot-missing`!
        const offlineExport = yield* pres
          .exportAsBranch({
            sessionId: SESSION_ID,
            preservationRecordId: t.preservationRecordId,
            actorUserId: OWNER_ID,
          })
          .pipe(Effect.result);
        const discarded = yield* pres.discard({
          sessionId: SESSION_ID,
          preservationRecordId: t.preservationRecordId,
          actorUserId: OWNER_ID,
        });
        return { t, delivered, list, offlineExport, discarded };
      }).pipe(Effect.provide(h.layer)),
    );

    expect(taken.delivered).toBe(1);
    // Must revoke the outgoing launchId (NOT fencedWorkspaceId!).
    expect(h.revokedLaunches).toEqual(["launch_pc_1"]);
    expect(h.revokedLaunches).not.toContain(WS_ID);
    expect(taken.list.preservations[0]?.status).toBe("preserved");
    expect(Result.isFailure(taken.offlineExport)).toBe(true);
    if (
      Result.isFailure(taken.offlineExport) &&
      taken.offlineExport.failure._tag === "FencedPreservationRefusedError"
    ) {
      expect(taken.offlineExport.failure.reason).toBe("node-offline");
    }
    expect(taken.discarded.nodeCleaned).toBe(true);
    expect(taken.discarded.preservation.status).toBe("discarded");
  });

  it("refuses takeover with retryable node-status-unavailable when node lookup errors, without fencing", async () => {
    const h = makeHarness({
      nodeLookupError: new SealantPlatformError({
        code: "unavailable",
        status: 503,
        message: "sealant control plane timed out",
        cause: undefined,
      }),
    });
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* SessionTakeover;
        return yield* svc
          .takeover({ sessionId: SESSION_ID, actorUserId: OWNER_ID, confirmUnsavedLoss: true })
          .pipe(Effect.result);
      }).pipe(Effect.provide(h.layer)),
    );
    expect(Result.isFailure(res)).toBe(true);
    if (Result.isFailure(res) && res.failure._tag === "SessionTakeoverRefusedError") {
      expect(res.failure.reason).toBe("node-status-unavailable");
    }
    expect(h.events).toEqual([]);
    expect(h.getPendingRows().size).toBe(0);
  });

  it("keeps preserved status and does not discard PC snapshot when export fails", async () => {
    const h = makeHarness({
      nodeStatus: "offline",
      epoch: 4,
      headN: 14,
      fenceResult: {
        online: true,
        outcome: "preserved",
        hasUnsavedChanges: true,
        preservationId: "pres_keep",
        changedFiles: ["UNSAVED.txt"],
        summary: "1 file changed (UNSAVED.txt)",
      },
      exportResult: {
        online: true,
        found: true,
        data: Buffer.from("diff --git a/UNSAVED.txt b/UNSAVED.txt\n+x\n").toString("base64"),
      },
    });

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const takeover = yield* SessionTakeover;
        const pres = yield* FencedPreservations;
        const t = yield* takeover.takeover({
          sessionId: SESSION_ID,
          actorUserId: OWNER_ID,
          confirmUnsavedLoss: true,
        });
        yield* pres.deliverPendingForNode("node_laptop");
        const exp = yield* pres
          .exportAsBranch({
            sessionId: SESSION_ID,
            preservationRecordId: t.preservationRecordId,
            actorUserId: OWNER_ID,
          })
          .pipe(Effect.result);
        const list = yield* pres.listForSession(SESSION_ID, OWNER_ID);
        return { exp, list };
      }).pipe(Effect.provide(h.layer)),
    );

    expect(Result.isFailure(outcome.exp)).toBe(true);
    if (
      Result.isFailure(outcome.exp) &&
      outcome.exp.failure._tag === "FencedPreservationRefusedError"
    ) {
      expect(outcome.exp.failure.reason).toBe("export-failed");
    }
    expect(outcome.list.preservations[0]?.status).toBe("preserved");
    expect(h.discardedPreservationIds).toEqual([]);
  });
});
