import {
  ProjectsRepo,
  ServicesRepo,
  SessionLifecycleRepo,
  SessionListsRepo,
  SessionNotFoundError,
  SessionsRepo,
  WorktreesRepo,
  type CaptureChainRow,
  type CaptureRow,
  type WorktreeLease,
} from "@mend/db";
import {
  OrganizationId,
  ProjectId,
  SealantWorkspaceId,
  ServiceId,
  SessionId,
  SessionProcessId,
  WorktreeId,
} from "@mend/domain";
import {
  SERVER_COMPUTE_PLACEMENT,
  type ComputePlacementTarget,
  type Project,
  type Session,
  type SessionProcess,
} from "@mend/domain/workbench";
import { Deferred, Effect, Layer, Result } from "effect";
import { describe, expect, it } from "vitest";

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

const makeSession = (overrides: Partial<Session> = {}): Session =>
  ({
    id: SESSION_ID,
    projectId: PROJECT_ID,
    worktreeId: WORKTREE_ID,
    worktree: "feat-move",
    branch: "mend/feat-move",
    baseRef: "main",
    baseSha: "a".repeat(40),
    harness: "claude",
    mode: "conversation",
    purpose: "work",
    status: "running",
    outcome: null,
    summary: null,
    label: "Test move",
    ownerUserId: OWNER_ID,
    sealantWorkspaceId: WS_ID,
    sealantSessionId: "pty_1",
    requestedPlacement: null,
    executorNodeId: "node_pc_1",
    executorNodeName: "yiannis-pc",
    executorNodeRuntime: "docker",
    ...overrides,
  }) as unknown as Session;

const makeProject = (): Project =>
  ({
    id: PROJECT_ID,
    organizationId: ORG,
    name: "demo",
  }) as unknown as Project;

interface HarnessOptions {
  readonly session?: Session;
  readonly siblings?: ReadonlyArray<Session>;
  readonly changeOwner?: string | null;
  readonly captureEnabled?: boolean;
  readonly turnInProgress?: boolean;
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

  const captureStub =
    opts.captureEnabled === false
      ? null
      : {
          chains: {
            leaseOf: () =>
              Effect.succeed({
                worktreeId: WORKTREE_ID,
                epoch: state.epoch,
                live: state.leaseLive,
                executorId: SESSION_ID,
                launchId: "launch_1",
                expiresAt: new Date(Date.now() + 30_000),
              } as unknown as WorktreeLease),
            headOf: () =>
              Effect.succeed({
                chain: { worktreeId: WORKTREE_ID } as unknown as CaptureChainRow,
                head: {
                  id: "cap_1",
                  worktreeId: WORKTREE_ID,
                  n: state.headN,
                  epoch: state.epoch,
                } as unknown as CaptureRow,
                headN: state.headN,
              }),
          },
        };

  const layer = SessionMoves.layerNoDeps.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(SessionPrincipals, {
          capture: captureStub as unknown as (typeof SessionPrincipals.Service)["capture"],
        }),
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
                state.sessions.set(id, { ...current, requestedPlacement: target });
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
                state.sessions.set(id, {
                  ...current,
                  status: outcome === "stopped" ? "stopped" : "failed",
                  outcome,
                  summary,
                  sealantWorkspaceId: null,
                  executorNodeId: null,
                });
              }
            }),
          restate: (id, outcome, summary) =>
            Effect.sync(() => {
              state.restatedCalls.push({ id, outcome, summary });
              const current = state.sessions.get(id);
              if (current !== undefined) {
                state.sessions.set(id, {
                  ...current,
                  status: outcome === "stopped" ? "stopped" : "failed",
                  outcome,
                  summary,
                });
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
              recipeNames.length === 0
                ? null
                : ({
                    id: serviceId,
                    name: recipeNames[0],
                    declarationSource: "recipe-file",
                  } as never),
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
            return Effect.succeed({
              kind: "node" as const,
              node: {
                nodeId: req.nodeId,
                name: req.nodeId === "node_pc_2" ? "workstation" : "yiannis-pc",
                runtime: req.runtime ?? "docker",
              },
            });
          },
        }),
        Layer.mock(LocalAttachTickets, {
          revokeForSession: (userId, nodeId, sessionId) =>
            Effect.sync(() => {
              state.revokedLocalTickets.push({ userId, nodeId, sessionId });
            }),
        }),
        Layer.succeed(DrainRegistry, {
          drains: new Map<
            SealantWorkspaceId,
            Deferred.Deferred<"terminated" | "kept" | "stop-requested" | "gone">
          >(),
          discards: new Set<SealantWorkspaceId>(),
          savedWhileDiscarding: new Set<SealantWorkspaceId>(),
          queueClosed: new Set<SealantWorkspaceId>(),
          keptDrains: new Set<SessionId>(),
          lastReadings: new Map(),
          lastReadingAsks: new Map(),
          drainSaved: new Map(),
          sealAnswers: new Map(),
        }),
        Layer.succeed(LaunchRegistry, {
          creatingExecutors: new Set<SessionId>(),
          replacing: new Set<SessionId>(),
          stoppedDuringReplacement: new Set<SessionId>(),
          turnsBeingQueued: new Map<SessionId, number>(),
          personBootstraps: new Map(),
        }),
        Layer.mock(SessionReconciles, {
          drainThenTerminate: (_sessionId, workspaceId) =>
            Effect.sync(() => {
              state.drainedWorkspaces.push(workspaceId);
              const out = opts.drainOutcome ?? "terminated";
              if (out === "terminated" || out === "stop-requested" || out === "gone") {
                state.leaseLive = false;
              }
              return out;
            }),
        }),
        Layer.mock(RetirementChecks, {
          retirementStopsFor: () =>
            Effect.succeed({
              live:
                recipeNames.length === 0
                  ? []
                  : ([
                      {
                        id: SessionProcessId.make("proc_svc_1"),
                        sessionId: SESSION_ID,
                        kind: "service",
                        serviceId,
                      },
                    ] as unknown as ReadonlyArray<SessionProcess>),
              stops: opts.turnInProgress
                ? ([{ kind: "turn", sessionId: SESSION_ID }] as never)
                : [],
              checkedAt: new Date(),
            }),
        }),
        Layer.mock(LaunchGating, {
          oneLaunch: () => (eff) => eff,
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
              const current = state.sessions.get(sessionId)!;
              const target = current.requestedPlacement ?? SERVER_COMPUTE_PLACEMENT;
              state.epoch += 1;
              state.leaseLive = true;
              const updated: Session = {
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
              };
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
    if (Result.isFailure(outcome)) {
      expect(outcome.failure._tag).toBe("SessionMoveRefusedError");
      if (outcome.failure._tag === "SessionMoveRefusedError") {
        expect(outcome.failure.reason).toBe("target-unavailable");
      }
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

  it("lands cleanly at stopped-saved with capture K when target launch fails after drain seals", async () => {
    const { layer, state } = makeMovesHarness({
      session: makeSession({
        executorNodeId: null,
        executorNodeName: null,
        executorNodeRuntime: null,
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
    expect(result.message).toContain("Stopped · saved at capture 19");
    expect(state.settledCalls).toEqual([
      { id: SESSION_ID, outcome: "stopped", summary: "Stopped · saved at capture 19" },
    ]);
    expect(state.restatedCalls).toEqual([
      { id: SESSION_ID, outcome: "stopped", summary: "Stopped · saved at capture 19" },
    ]);
  });

  it("reopens a `run` session as a shell on the target placement", async () => {
    const { layer, state } = makeMovesHarness({
      session: makeSession({ harness: "run", mode: "pty" }),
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
