import {
  CaptureChainsRepo,
  ProjectsRepo,
  ServicesRepo,
  SessionCaptureDrainsRepo,
  SessionLifecycleRepo,
  SessionListsRepo,
  SessionNotFoundError,
  SessionsRepo,
  WorktreesRepo,
  type CaptureRow,
  type ChainHead,
  type RetirementStopRecord,
  type WorktreeLease,
} from "@mend/db";
import {
  defaultWorkspaceImage,
  OrganizationId,
  ProjectId,
  SealantRunId,
  SealantWorkspaceId,
  SequenceNumber,
  ServiceId,
  SessionId,
  SessionProcessId,
  Sha,
  WorktreeId,
} from "@mend/domain";
import {
  Project,
  SERVER_COMPUTE_PLACEMENT,
  Service,
  Session,
  SessionProcess,
  type ComputePlacementTarget,
} from "@mend/domain/workbench";
import { PublicOrigin } from "@mend/network";
import { BlobStore } from "@mend/store";
import { Effect, Layer, Result } from "effect";
import { describe, expect, it } from "vitest";

import { CaptureChannel } from "../src/capture-channel.ts";
import { CaptureSeals } from "../src/capture-seals.ts";
import { DrainRegistry } from "../src/engine/capture/drain-registry.ts";
import { LaunchRegistry } from "../src/engine/capture/launch-registry.ts";
import { SessionReconciles } from "../src/engine/drains/session-reconciles.ts";
import { LaunchGating } from "../src/engine/launches/gate.ts";
import { ProtocolLaunches } from "../src/engine/launches/protocol-launch.ts";
import { SessionMoves } from "../src/engine/moves/index.ts";
import { ComputePlacement } from "../src/engine/placement/service.ts";
import { SessionPrincipals } from "../src/engine/principals.ts";
import { RetirementChecks } from "../src/engine/recovery/retirement-checks.ts";
import { LaunchRefusedError } from "../src/engine/refusals.ts";
import { PreviewPreparations } from "../src/engine/services-and-previews/preview-preparations.ts";
import { LocalAttachTickets } from "../src/local-attach-tickets.ts";

const ORG = OrganizationId.make("org_1");
const PROJECT_ID = ProjectId.make("proj_1");
const WORKTREE_ID = WorktreeId.make("wt_1");
const SESSION_ID = SessionId.make("sess_1");
const WS_ID = SealantWorkspaceId.make("ws_source_1");
const OWNER_ID = "user_owner";
const OTHER_ID = "user_other";
const NOW = new Date("2026-12-08T00:00:00Z");

const makeSession = (overrides: Partial<Session> = {}): Session =>
  new Session({
    id: SESSION_ID,
    projectId: PROJECT_ID,
    worktreeId: WORKTREE_ID,
    harness: "claude",
    mode: "conversation",
    status: "running",
    label: "Test move",
    worktree: "feat-move",
    branch: "mend/feat-move",
    baseSha: Sha.make("a".repeat(40)),
    baseRef: "main",
    contextSnapshotId: null,
    referenceMounts: [],
    extraMounts: [],
    sealantRunId: SealantRunId.make("run_1"),
    sealantWorkspaceId: WS_ID,
    sealantSessionId: "pty_1",
    requestedPlacement: null,
    executorNodeId: "node_pc_1",
    executorNodeName: "yiannis-pc",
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
    ...overrides,
  });

const makeProject = (): Project =>
  new Project({
    id: PROJECT_ID,
    organizationId: ORG,
    name: "demo",
    visibility: "shared",
    createdByUserId: OWNER_ID,
    originUrl: null,
    storePath: "/tmp/store/proj_1/repo.git",
    defaultBranch: "main",
    adoptedSha: Sha.make("a".repeat(40)),
    autoTour: "inherit",
    autoSuggest: "inherit",
    autoName: "inherit",
    autoLand: "inherit",
    backgroundSessions: "inherit",
    gitAuthMode: "mend-key",
    workspaceImage: defaultWorkspaceImage,
    applyDotfiles: false,
    defaultShellProfile: true,
    inheritUserSkills: true,
    hotSessions: 0,
    installCommand: null,
    installEnabled: true,
    createdAt: NOW,
    updatedAt: NOW,
  });

const makeRecipeService = (serviceId: ServiceId, name: string): Service =>
  new Service({
    id: serviceId,
    sessionId: SESSION_ID,
    name,
    declarationSource: "recipe-file",
    workspacePort: 3000,
    transport: "tcp",
    browserScheme: "http",
    bindAddresses: null,
    preferredHostPort: null,
    currentAttemptId: null,
    currentForwardId: null,
    attemptHistoryComplete: true,
    forwardHistoryComplete: true,
    observationHistoryComplete: true,
    createdAt: NOW,
    updatedAt: NOW,
  });

const makeServiceProcess = (serviceId: ServiceId): SessionProcess =>
  new SessionProcess({
    id: SessionProcessId.make("proc_svc_1"),
    sessionId: SESSION_ID,
    sealantWorkspaceId: WS_ID,
    sealantSessionId: "slnt-svc-1",
    sealantRunId: SealantRunId.make("run_1"),
    launchCorrelationId: null,
    serviceId,
    attemptOrdinal: 1,
    kind: "service",
    harness: null,
    providerSessionId: null,
    protocolOptions: null,
    label: "web",
    argv: ["pnpm", "dev"],
    workspacePort: 3000,
    protocol: "tcp",
    hostPort: null,
    status: "running",
    exitCode: null,
    exitedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
  });

interface HarnessOptions {
  readonly session?: Session;
  readonly siblings?: ReadonlyArray<Session>;
  readonly changeOwner?: string | null;
  readonly captureEnabled?: boolean;
  readonly turnInProgress?: boolean;
  readonly terminalInProgress?: boolean;
  readonly stopDuringDrain?: boolean;
  readonly drainOutcome?: "terminated" | "kept" | "stop-requested" | "gone";
  readonly targetResolveError?: string | null;
  readonly relaunchError?: string | null;
  readonly headCaptureN?: number;
  readonly recipeServiceNames?: ReadonlyArray<string>;
}

const makeMovesHarness = (opts: HarnessOptions = {}) => {
  const initialSession = opts.session ?? makeSession();
  const state = {
    sessions: new Map<SessionId, Session>([
      [initialSession.id, initialSession],
      ...(opts.siblings ?? []).map((s) => [s.id, s] as const),
    ]),
    leaseLive: true,
    epoch: 3,
    headN: opts.headCaptureN ?? 14,
    revokedLocalTickets: [] as Array<{ userId: string; nodeId: string; sessionId: SessionId }>,
    drainedWorkspaces: [] as Array<SealantWorkspaceId>,
    requestedPlacements: [] as Array<{
      sessionId: SessionId;
      target: ComputePlacementTarget | null;
    }>,
    resumedCalls: [] as Array<{ sessionId: SessionId; harness: string | null; fresh: boolean }>,
    restartedServices: [] as Array<string>,
    settledCalls: [] as Array<{ id: SessionId; outcome: string; summary: string | null }>,
    restatedCalls: [] as Array<{ id: SessionId; outcome: string; summary: string | null }>,
  };

  const serviceId = ServiceId.make("svc_1");
  const recipeNames = opts.recipeServiceNames ?? [];

  const captureDepsLayer = Layer.mergeAll(
    Layer.mock(CaptureChainsRepo, {
      leaseOf: (): Effect.Effect<WorktreeLease | null> =>
        Effect.succeed({
          worktreeId: WORKTREE_ID,
          epoch: state.epoch,
          live: state.leaseLive,
          executorId: SESSION_ID,
          launchId: "launch_1",
          expiresAt: new Date(Date.now() + 30_000),
        }),
      headOf: (): Effect.Effect<ChainHead | null> => {
        const head: CaptureRow = {
          id: "cap_1",
          worktreeId: WORKTREE_ID,
          n: state.headN,
          epoch: state.epoch,
          parent: null,
          kind: "final",
          manifestKey: `captures/${WORKTREE_ID}/${state.epoch}/manifests/${"a".repeat(64)}`,
          sections: {},
          seq: 1n,
          gitFsck: "verified",
          createdAt: NOW,
        };
        return Effect.succeed({
          worktreeId: WORKTREE_ID,
          headN: state.headN,
          headEpoch: state.epoch,
          head,
        });
      },
    }),
    Layer.mock(CaptureChannel, {
      apiFor: () => {
        throw new Error("CaptureChannel.apiFor not used in SessionMoves test");
      },
      standbyApiFor: () => {
        throw new Error("CaptureChannel.standbyApiFor not used in SessionMoves test");
      },
      readOnlyPreviewApiFor: () => {
        throw new Error("CaptureChannel.readOnlyPreviewApiFor not used in SessionMoves test");
      },
      subscribeRegister: () => () => undefined,
      publish: () => undefined,
    }),
    Layer.mock(BlobStore, { identity: "test-blob" }),
    Layer.mock(CaptureSeals, {}),
  );

  const principalsMock = Layer.unwrap(
    Effect.gen(function* () {
      const chains = yield* CaptureChainsRepo;
      const channel = yield* CaptureChannel;
      const blobs = yield* BlobStore;
      const seals = yield* CaptureSeals;
      const capture =
        opts.captureEnabled === false
          ? null
          : { enabled: true as const, channel, chains, blobs, seals };
      return Layer.mock(SessionPrincipals, {
        capture,
        mendOrigin: PublicOrigin.make("http://127.0.0.1:3000"),
        helperStagedIn: new Set<string>(),
        captureStoreOn: opts.captureEnabled !== false,
        detach: (eff) => Effect.forkDetach(eff),
        owned: () => (eff) => eff,
        ownedSocketApi: (_sessionId, api) => api,
      });
    }),
  ).pipe(Layer.provide(captureDepsLayer));

  const stoppedDuringReplacement = new Set<SessionId>();
  const launchRegistryLayer = Layer.effect(
    LaunchRegistry,
    Effect.map(LaunchRegistry.make, (reg) => ({
      ...reg,
      stoppedDuringReplacement,
    })),
  ).pipe(Layer.provide(Layer.mock(SessionCaptureDrainsRepo, {})));

  const layer = SessionMoves.layerNoDeps.pipe(
    Layer.provide(
      Layer.mergeAll(
        principalsMock,
        Layer.mock(DrainRegistry, {
          nextAsk: () => 1,
          stopUnderWayOn: () => false,
          drains: new Map(),
          savedWhileDiscarding: new Set<SealantWorkspaceId>(),
          workspaceHolds: new Map(),
          adjustHold: () => undefined,
          lastReadings: new Map(),
          drainSaved: new Map(),
          lastReadingAsks: new Map(),
          terminating: new Map(),
          discards: new Set<SealantWorkspaceId>(),
          discardSealed: new Map(),
          keptDrains: new Map(),
        }),
        launchRegistryLayer,
        Layer.mock(SessionsRepo, {
          byId: (id) => {
            const found = state.sessions.get(id);
            return found === undefined
              ? Effect.fail(new SessionNotFoundError({ sessionId: id }))
              : Effect.succeed(found);
          },
          setRequestedPlacement: (id, target) =>
            Effect.sync(() => {
              state.requestedPlacements.push({ sessionId: id, target });
              const current = state.sessions.get(id);
              if (current !== undefined) {
                state.sessions.set(id, new Session({ ...current, requestedPlacement: target }));
              }
            }),
        }),
        Layer.mock(SessionListsRepo, {
          listForWorktree: () => Effect.succeed([...state.sessions.values()]),
        }),
        Layer.mock(SessionLifecycleRepo, {
          settle: (id, outcome, summary) =>
            Effect.sync(() => {
              state.settledCalls.push({ id, outcome, summary });
              const current = state.sessions.get(id);
              if (current !== undefined) {
                state.sessions.set(
                  id,
                  new Session({
                    ...current,
                    status: outcome === "stopped" ? "stopped" : "failed",
                    summary,
                    sealantWorkspaceId: null,
                    executorNodeId: null,
                  }),
                );
              }
            }),
          restate: (id, outcome, summary) =>
            Effect.sync(() => {
              state.restatedCalls.push({ id, outcome, summary });
              const current = state.sessions.get(id);
              if (current !== undefined) {
                state.sessions.set(
                  id,
                  new Session({
                    ...current,
                    status: outcome === "stopped" ? "stopped" : "failed",
                    summary,
                  }),
                );
              }
            }),
        }),
        Layer.mock(ProjectsRepo, {
          byId: () => Effect.succeed(makeProject()),
        }),
        Layer.mock(WorktreesRepo, {
          changeOwnerOf: () =>
            Effect.succeed(opts.changeOwner === undefined ? OWNER_ID : opts.changeOwner),
        }),
        Layer.mock(ServicesRepo, {
          byId: () =>
            Effect.succeed(
              recipeNames.length === 0 ? null : makeRecipeService(serviceId, recipeNames[0]!),
            ),
        }),
        Layer.mock(ComputePlacement, {
          resolveForLaunch: ({ session }) => {
            if (opts.targetResolveError) {
              return Effect.fail(
                new LaunchRefusedError({
                  reason: "compute-placement",
                  message: opts.targetResolveError,
                }),
              );
            }
            const req = session.requestedPlacement ?? SERVER_COMPUTE_PLACEMENT;
            if (req.kind === "server") {
              return Effect.succeed({ kind: "server" as const, fallbackNote: null });
            }
            const nodeId =
              req.kind === "node"
                ? req.nodeId
                : req.kind === "local"
                  ? (req.preferredNodeId ?? "node_pc_1")
                  : "node_pc_1";
            return Effect.succeed({
              kind: "node" as const,
              node: {
                nodeId,
                name: nodeId === "node_pc_2" ? "workstation" : "yiannis-pc",
                runtime: req.runtime ?? "docker",
              },
            });
          },
        }),
        Layer.mock(LocalAttachTickets, {
          revokeForSession: (userId, nodeId, sessionId) =>
            Effect.sync(() => {
              state.revokedLocalTickets.push({
                userId,
                nodeId,
                sessionId: SessionId.make(sessionId),
              });
            }),
        }),
        Layer.mock(SessionReconciles, {
          drainThenTerminate: (sessionId, workspaceId) =>
            Effect.sync(() => {
              state.drainedWorkspaces.push(workspaceId);
              if (opts.stopDuringDrain) {
                stoppedDuringReplacement.add(sessionId);
              }
              const out = opts.drainOutcome ?? "terminated";
              if (out === "terminated" || out === "stop-requested" || out === "gone") {
                state.leaseLive = false;
              }
              return out;
            }),
        }),
        Layer.mock(RetirementChecks, {
          retirementStopsFor: () => {
            const stops: Array<RetirementStopRecord> = [];
            if (opts.turnInProgress) stops.push({ kind: "turn", label: "active agent turn" });
            if (opts.terminalInProgress) {
              stops.push({ kind: "terminal", label: "running terminal agent" });
            }
            return Effect.succeed({
              live: recipeNames.length === 0 ? [] : [makeServiceProcess(serviceId)],
              stops,
              checkedAt: NOW,
            });
          },
        }),
        Layer.mock(LaunchGating, {
          oneLaunch: () => (eff) => eff,
          queuedLaunch: () => (eff) => eff,
          admittedLaunch: () => (eff) => eff,
          gatedLaunch: () => (eff) => eff,
        }),
        Layer.mock(ProtocolLaunches, {
          resumeSession: (sessionId, harness, fresh = false) =>
            Effect.gen(function* () {
              state.resumedCalls.push({ sessionId, harness, fresh });
              if (opts.relaunchError) {
                return yield* Effect.fail(
                  new LaunchRefusedError({
                    reason: "compute-placement",
                    message: opts.relaunchError,
                  }),
                );
              }
              const current = state.sessions.get(sessionId);
              if (current === undefined) {
                return yield* Effect.fail(new SessionNotFoundError({ sessionId }));
              }
              const target = current.requestedPlacement ?? SERVER_COMPUTE_PLACEMENT;
              state.epoch += 1;
              state.leaseLive = true;
              const updated = new Session({
                ...current,
                status: "running",
                sealantWorkspaceId: SealantWorkspaceId.make(`ws_target_${state.epoch}`),
                executorNodeId: target.kind === "node" ? target.nodeId : null,
                executorNodeName:
                  target.kind === "node"
                    ? target.nodeId === "node_pc_2"
                      ? "workstation"
                      : "yiannis-pc"
                    : null,
                executorNodeRuntime: target.kind === "node" ? (target.runtime ?? "docker") : null,
              });
              state.sessions.set(sessionId, updated);
              return updated;
            }),
        }),
        Layer.mock(PreviewPreparations, {
          restartReplacedServices: (_holder, names) =>
            Effect.sync(() => {
              state.restartedServices.push(...names);
            }),
        }),
      ),
    ),
  );

  return { layer, state };
};

describe("SessionMoves (SLNT-1588)", () => {
  it("moves a live session from a paired PC to the server, revoking local tickets, bumping epoch, and restarting recipe Services", async () => {
    const { layer, state } = makeMovesHarness({
      recipeServiceNames: ["web"],
      headCaptureN: 22,
    });
    const result = await Effect.runPromise(
      Effect.flatMap(SessionMoves, (moves) =>
        moves.move({
          sessionId: SESSION_ID,
          actorUserId: OWNER_ID,
          targetPlacement: { kind: "server" },
        }),
      ).pipe(Effect.provide(layer)),
    );

    expect(result.outcome).toBe("moved");
    expect(result.fromPlacement).toEqual({
      kind: "node",
      nodeId: "node_pc_1",
      nodeName: "yiannis-pc",
      runtime: "docker",
    });
    expect(result.toPlacement).toEqual({ kind: "server" });
    expect(result.savedCaptureN).toBe(22);
    expect(result.epoch).toBe(4);
    expect(state.drainedWorkspaces).toEqual([WS_ID]);
    expect(state.revokedLocalTickets.length).toBeGreaterThanOrEqual(1);
    expect(state.revokedLocalTickets[0]).toEqual({
      userId: OWNER_ID,
      nodeId: "node_pc_1",
      sessionId: SESSION_ID,
    });
    expect(state.requestedPlacements).toEqual([
      { sessionId: SESSION_ID, target: SERVER_COMPUTE_PLACEMENT },
    ]);
    expect(state.resumedCalls).toEqual([{ sessionId: SESSION_ID, harness: null, fresh: true }]);
    expect(state.restartedServices).toEqual(["web"]);
  });

  it("moves a live session from the server to an online paired PC with strict fallbackToServer=false", async () => {
    const { layer, state } = makeMovesHarness({
      session: makeSession({
        executorNodeId: null,
        executorNodeName: null,
        executorNodeRuntime: null,
      }),
    });
    const result = await Effect.runPromise(
      Effect.flatMap(SessionMoves, (moves) =>
        moves.move({
          sessionId: SESSION_ID,
          actorUserId: OWNER_ID,
          targetPlacement: {
            kind: "node",
            nodeId: "node_pc_2",
            runtime: "host-vm",
            fallbackToServer: true,
          },
        }),
      ).pipe(Effect.provide(layer)),
    );

    expect(result.outcome).toBe("moved");
    expect(result.fromPlacement).toEqual({ kind: "server" });
    expect(result.toPlacement).toEqual({
      kind: "node",
      nodeId: "node_pc_2",
      nodeName: "workstation",
      runtime: "host-vm",
    });
    expect(state.requestedPlacements).toEqual([
      {
        sessionId: SESSION_ID,
        target: { kind: "node", nodeId: "node_pc_2", runtime: "host-vm", fallbackToServer: false },
      },
    ]);
    expect(result.epoch).toBe(4);
  });

  it("refuses move to an offline or incompatible target BEFORE draining the source workspace", async () => {
    const { layer, state } = makeMovesHarness({
      session: makeSession({
        executorNodeId: null,
        executorNodeName: null,
        executorNodeRuntime: null,
      }),
      targetResolveError: "Paired node 'yiannis-pc' is offline.",
    });
    const outcome = await Effect.runPromise(
      Effect.result(
        Effect.flatMap(SessionMoves, (moves) =>
          moves.move({
            sessionId: SESSION_ID,
            actorUserId: OWNER_ID,
            targetPlacement: { kind: "node", nodeId: "node_pc_1", fallbackToServer: false },
          }),
        ).pipe(Effect.provide(layer)),
      ),
    );

    expect(Result.isFailure(outcome)).toBe(true);
    if (Result.isFailure(outcome) && outcome.failure._tag === "SessionMoveRefusedError") {
      expect(outcome.failure.reason).toBe("target-unavailable");
    }
    expect(state.drainedWorkspaces).toEqual([]);
    expect(state.resumedCalls).toEqual([]);
  });

  it("refuses move mid-turn unless force=true is passed", async () => {
    const blocked = makeMovesHarness({ turnInProgress: true });
    const refusal = await Effect.runPromise(
      Effect.result(
        Effect.flatMap(SessionMoves, (moves) =>
          moves.move({
            sessionId: SESSION_ID,
            actorUserId: OWNER_ID,
            targetPlacement: { kind: "server" },
          }),
        ).pipe(Effect.provide(blocked.layer)),
      ),
    );
    expect(Result.isFailure(refusal)).toBe(true);
    if (Result.isFailure(refusal) && refusal.failure._tag === "SessionMoveRefusedError") {
      expect(refusal.failure.reason).toBe("turn-in-progress");
    }
    expect(blocked.state.drainedWorkspaces).toEqual([]);

    const forced = makeMovesHarness({ turnInProgress: true });
    const moved = await Effect.runPromise(
      Effect.flatMap(SessionMoves, (moves) =>
        moves.move({
          sessionId: SESSION_ID,
          actorUserId: OWNER_ID,
          targetPlacement: { kind: "server" },
          force: true,
        }),
      ).pipe(Effect.provide(forced.layer)),
    );
    expect(moved.outcome).toBe("moved");
  });

  it("refuses non-owners and refuses moving a shared-owner worktree onto a personal paired node", async () => {
    const nonOwner = makeMovesHarness({ changeOwner: OWNER_ID });
    const nonOwnerRes = await Effect.runPromise(
      Effect.result(
        Effect.flatMap(SessionMoves, (moves) =>
          moves.move({
            sessionId: SESSION_ID,
            actorUserId: OTHER_ID,
            targetPlacement: { kind: "server" },
          }),
        ).pipe(Effect.provide(nonOwner.layer)),
      ),
    );
    expect(Result.isFailure(nonOwnerRes)).toBe(true);
    if (Result.isFailure(nonOwnerRes) && nonOwnerRes.failure._tag === "SessionMoveRefusedError") {
      expect(nonOwnerRes.failure.reason).toBe("not-owner");
    }

    const sharedWorktree = makeMovesHarness({
      session: makeSession({
        executorNodeId: null,
        executorNodeName: null,
        executorNodeRuntime: null,
      }),
      siblings: [
        makeSession({
          id: SessionId.make("sess_2"),
          ownerUserId: OTHER_ID,
          executorNodeId: null,
          executorNodeName: null,
          executorNodeRuntime: null,
        }),
      ],
    });
    const sharedRes = await Effect.runPromise(
      Effect.result(
        Effect.flatMap(SessionMoves, (moves) =>
          moves.move({
            sessionId: SESSION_ID,
            actorUserId: OWNER_ID,
            targetPlacement: { kind: "node", nodeId: "node_pc_1", fallbackToServer: false },
          }),
        ).pipe(Effect.provide(sharedWorktree.layer)),
      ),
    );
    expect(Result.isFailure(sharedRes)).toBe(true);
    if (Result.isFailure(sharedRes) && sharedRes.failure._tag === "SessionMoveRefusedError") {
      expect(sharedRes.failure.reason).toBe("shared-worktree-personal-node");
    }
  });

  it("lands cleanly at stopped-saved with capture K, restores previous requestedPlacement, and lets server resume succeed while PC stays offline", async () => {
    const { layer, state } = makeMovesHarness({
      session: makeSession({
        executorNodeId: null,
        executorNodeName: null,
        executorNodeRuntime: null,
        requestedPlacement: SERVER_COMPUTE_PLACEMENT,
      }),
      headCaptureN: 19,
      relaunchError: "Paired node disconnected during launch.",
    });
    const result = await Effect.runPromise(
      Effect.flatMap(SessionMoves, (moves) =>
        moves.move({
          sessionId: SESSION_ID,
          actorUserId: OWNER_ID,
          targetPlacement: { kind: "node", nodeId: "node_pc_1", fallbackToServer: false },
        }),
      ).pipe(Effect.provide(layer)),
    );

    expect(result.outcome).toBe("stopped-saved");
    expect(result.savedCaptureN).toBe(19);
    expect(result.session.status).toBe("stopped");
    expect(result.session.summary).toBe("Stopped · saved at capture 19");
    expect(result.session.requestedPlacement).toEqual(SERVER_COMPUTE_PLACEMENT);
    expect(result.message).toContain("Session stopped at capture 19.");
    expect(state.requestedPlacements).toEqual([
      {
        sessionId: SESSION_ID,
        target: { kind: "node", nodeId: "node_pc_1", fallbackToServer: false },
      },
      {
        sessionId: SESSION_ID,
        target: SERVER_COMPUTE_PLACEMENT,
      },
    ]);
    expect(state.settledCalls).toEqual([
      { id: SESSION_ID, outcome: "stopped", summary: "Stopped · saved at capture 19" },
    ]);
    expect(state.restatedCalls).toEqual([
      { id: SESSION_ID, outcome: "stopped", summary: "Stopped · saved at capture 19" },
    ]);
  });

  it("refuses moving when a sibling session is actively sharing the workspace without draining", async () => {
    const { layer, state } = makeMovesHarness({
      siblings: [
        makeSession({
          id: SessionId.make("sess_sibling_2"),
          ownerUserId: OWNER_ID,
          status: "running",
        }),
      ],
    });
    const outcome = await Effect.runPromise(
      Effect.result(
        Effect.flatMap(SessionMoves, (moves) =>
          moves.move({
            sessionId: SESSION_ID,
            actorUserId: OWNER_ID,
            targetPlacement: { kind: "server" },
          }),
        ).pipe(Effect.provide(layer)),
      ),
    );
    expect(Result.isFailure(outcome)).toBe(true);
    if (Result.isFailure(outcome) && outcome.failure._tag === "SessionMoveRefusedError") {
      expect(outcome.failure.reason).toBe("sibling-sessions-active");
    }
    expect(state.drainedWorkspaces).toEqual([]);
    expect(state.requestedPlacements).toEqual([]);
  });

  it("requires force=true when a terminal agent is actively running", async () => {
    const blocked = makeMovesHarness({ terminalInProgress: true });
    const refusal = await Effect.runPromise(
      Effect.result(
        Effect.flatMap(SessionMoves, (moves) =>
          moves.move({
            sessionId: SESSION_ID,
            actorUserId: OWNER_ID,
            targetPlacement: { kind: "server" },
          }),
        ).pipe(Effect.provide(blocked.layer)),
      ),
    );
    expect(Result.isFailure(refusal)).toBe(true);
    if (Result.isFailure(refusal) && refusal.failure._tag === "SessionMoveRefusedError") {
      expect(refusal.failure.reason).toBe("turn-in-progress");
    }
    expect(blocked.state.drainedWorkspaces).toEqual([]);
  });

  it("honors stoppedDuringReplacement by settling stopped-saved without relaunching on target", async () => {
    const { layer, state } = makeMovesHarness({ stopDuringDrain: true, headCaptureN: 27 });
    const result = await Effect.runPromise(
      Effect.flatMap(SessionMoves, (moves) =>
        moves.move({
          sessionId: SESSION_ID,
          actorUserId: OWNER_ID,
          targetPlacement: { kind: "server" },
        }),
      ).pipe(Effect.provide(layer)),
    );
    expect(result.outcome).toBe("stopped-saved");
    expect(result.savedCaptureN).toBe(27);
    expect(state.resumedCalls).toEqual([]);
    expect(state.requestedPlacements).toEqual([]);
  });

  it("refuses with drain-failed when the outgoing workspace is gone before final capture is confirmed", async () => {
    const { layer, state } = makeMovesHarness({ drainOutcome: "gone" });
    const outcome = await Effect.runPromise(
      Effect.result(
        Effect.flatMap(SessionMoves, (moves) =>
          moves.move({
            sessionId: SESSION_ID,
            actorUserId: OWNER_ID,
            targetPlacement: { kind: "server" },
          }),
        ).pipe(Effect.provide(layer)),
      ),
    );
    expect(Result.isFailure(outcome)).toBe(true);
    if (Result.isFailure(outcome) && outcome.failure._tag === "SessionMoveRefusedError") {
      expect(outcome.failure.reason).toBe("drain-failed");
    }
    expect(state.resumedCalls).toEqual([]);
    expect(state.settledCalls).toEqual([]);
  });

  it("reopens a `run` session as a shell on the target placement", async () => {
    const { layer, state } = makeMovesHarness({
      session: makeSession({ harness: "run", mode: "terminal" }),
    });
    const result = await Effect.runPromise(
      Effect.flatMap(SessionMoves, (moves) =>
        moves.move({
          sessionId: SESSION_ID,
          actorUserId: OWNER_ID,
          targetPlacement: { kind: "server" },
        }),
      ).pipe(Effect.provide(layer)),
    );

    expect(result.outcome).toBe("moved");
    expect(state.resumedCalls).toEqual([{ sessionId: SESSION_ID, harness: "shell", fresh: true }]);
  });
});
