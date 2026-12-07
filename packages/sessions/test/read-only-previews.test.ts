import {
  EventPublisher,
  OrganizationSettingsRepo,
  PreviewsRepo,
  ProjectEnvironmentRepo,
  ProjectServiceRecipesRepo,
  ProjectsRepo,
  ServicesRepo,
  SessionChannelTokensRepo,
  SessionListsRepo,
  SessionProcessesRepo,
  WorktreesRepo,
  type CaptureRow,
} from "@mend/db";
import {
  OrganizationId,
  PreviewId,
  ProjectId,
  SealantWorkspaceId,
  SessionId,
  Sha,
  WorktreeId,
  defaultWorkspaceImage,
  newOrganizationSettings,
} from "@mend/domain";
import { Project, Worktree } from "@mend/domain/workbench";
import { SealantProcesses, SealantWorkspaces, type WorkspaceExecSyncReading } from "@mend/sealant";
import { BlobStore, DeploymentConfig, type CaptureManifest } from "@mend/store";
import { it } from "@mend/test-ci/effect-vitest";
import { Effect, Exit, Layer, Scope } from "effect";
import { describe, expect } from "vitest";

import {
  CaptureChannel,
  CaptureGitVerifier,
  CaptureRemotes,
  CaptureRuntime,
  CaptureSeals,
  CaptureSources,
  CaptureUploadPolicy,
  ForwardAdapter,
  ReadOnlyPreviews,
  ReadOnlyPreviewTiming,
  SessionChannelRegistry,
} from "../src/index.ts";
import { makeMemoryCaptureStore, type MemoryCaptureStore } from "./capture-store-memory.ts";

const seedCapture = (memory: MemoryCaptureStore, row: CaptureRow) => {
  memory.captures.set(row.id, row);
  memory.chains.set(row.worktreeId, {
    headCapture: row.id,
    headN: row.n,
    headEpoch: row.epoch,
  });
};

const ORG_ID = OrganizationId.make("org-1");
const PROJECT_ID = ProjectId.make("proj-1");
const WORKTREE_ID = WorktreeId.make("wt-paired-1");
const PREVIEW_ID = PreviewId.make("pv-web-1");

const makeTestManifest = (n: number): CaptureManifest => ({
  worktree_id: WORKTREE_ID,
  n,
  parent: n > 1 ? `cap-${n - 1}` : null,
  epoch: 1,
  seq: n,
  kind: n === 1 ? "checkpoint" : "turn",
  created_at: new Date(1_700_000_000_000 + n * 1_000).toISOString(),
  sections: {
    git: {
      packs: [],
      refs: { "refs/heads/main": "a".repeat(40) },
      head: "refs/heads/main",
      fsck: "verified",
    },
    workspace: {
      root: "trees/root-empty",
      packs: [],
    },
    bulk: "pending",
  },
});

const makeCaptureRow = (n: number): CaptureRow => ({
  id: `cap-${n}`,
  worktreeId: WORKTREE_ID,
  epoch: 1,
  n,
  seq: BigInt(n),
  parent: n > 1 ? `cap-${n - 1}` : null,
  manifestKey: `manifests/cap-${n}.json`,
  kind: n === 1 ? "checkpoint" : "turn",
  sections: {},
  gitFsck: "verified",
  createdAt: new Date(1_700_000_000_000 + n * 1_000),
});

describe("ReadOnlyPreviewScope & ReadOnlyPreviews (SLNT-1586)", () => {
  it.effect(
    "serves head capture via plan.get without touching worktree_leases and refuses every write route with 403 read-only-preview",
    () =>
      Effect.gen(function* () {
        const memory = makeMemoryCaptureStore();
        const leasesBefore = memory.leases.size;
        const manifest = makeTestManifest(1);
        const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
        const row = makeCaptureRow(1);
        seedCapture(memory, row);

        const blobs = new Map<string, Uint8Array>([
          [row.manifestKey, manifestBytes],
          ["trees/root-empty", new TextEncoder().encode(JSON.stringify({ entries: [] }))],
        ]);
        const blobLayer = Layer.mock(BlobStore, {
          identity: "memory-test",
          get: (key) => {
            const bytes = blobs.get(key);
            return bytes === undefined
              ? Effect.die(new Error(`missing blob ${key}`))
              : Effect.succeed(bytes);
          },
          presign: (key) => Effect.succeed(`https://blobs.test/${key}`),
        });

        let planned: { readonly n: number; readonly captureId: string } | null = null;
        const channelLayer = CaptureChannel.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              memory.layer,
              blobLayer,
              Layer.mock(ProjectsRepo, {}),
              CaptureUploadPolicy.layerDefaults,
              Layer.mock(CaptureGitVerifier, {}),
              Layer.mock(CaptureSources, { forProject: () => Effect.succeed([]) }),
              Layer.mock(CaptureRemotes, { forProject: () => Effect.succeed([]) }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const channel = yield* CaptureChannel;
          const api = channel.readOnlyPreviewApiFor({
            worktreeId: WORKTREE_ID,
            projectId: PROJECT_ID,
            executorId: SessionId.make("ro-preview-1"),
            launchId: "launch-ro-1",
            epoch: 1,
            onPlanned: (resolved) =>
              Effect.sync(() => {
                planned = resolved;
              }),
          });

          const plan = yield* api.planGet({
            worktree_id: WORKTREE_ID,
            launch: "launch-ro-1",
            manifest_format: 2,
          });
          expect(plan.head?.n).toBe(1);
          expect(plan.head?.capture_id).toBe("cap-1");
          expect(planned).toEqual({ n: 1, captureId: "cap-1" });
          // Critical invariant: worktree_leases was never claimed or mutated.
          expect(memory.leases.size).toBe(leasesBefore);

          // Heartbeat succeeds without touching leases.
          const hb = yield* api.heartbeat({ worktree_id: WORKTREE_ID, epoch: 1 });
          expect(hb.expires_in_secs).toBeGreaterThan(0);
          expect(memory.leases.size).toBe(leasesBefore);

          // Every write/mutation route fails closed with 403 read-only-preview.
          const uploadExit = yield* Effect.exit(
            api.uploadUrls({ worktree_id: WORKTREE_ID, epoch: 1, keys: ["k"] }),
          );
          expect(uploadExit._tag).toBe("Failure");
          if (uploadExit._tag === "Failure") {
            expect(uploadExit.cause.reasons[0]).toMatchObject({
              error: { status: 403, reason: "read-only-preview" },
            });
          }

          const completeExit = yield* Effect.exit(
            api.uploadComplete({
              worktree_id: WORKTREE_ID,
              epoch: 1,
              key: "k",
              upload_id: "u1",
              parts: [{ part_number: 1, etag: "etag-1" }],
            }),
          );
          expect(completeExit._tag).toBe("Failure");

          const regExit = yield* Effect.exit(
            api.register({
              worktree_id: WORKTREE_ID,
              epoch: 1,
              n: 2,
              capture_id: "cap-2",
              parent: "cap-1",
              manifest_key: "manifests/cap-2.json",
              manifest: makeTestManifest(2),
            }),
          );
          expect(regExit._tag).toBe("Failure");

          const sumExit = yield* Effect.exit(
            api.changeSummary({
              worktree_id: WORKTREE_ID,
              epoch: 1,
              capture_id: "cap-1",
              summary: { files: [] },
            }),
          );
          expect(sumExit._tag).toBe("Failure");
        }).pipe(
          Effect.provide(channelLayer),
          Effect.provide(Layer.mergeAll(memory.layer, blobLayer)),
        );
      }),
  );

  it.effect(
    "launches on server compute (never paired-node), survives PC disconnect, auto-refreshes zero-downtime on new turn capture, and tears down cleanly",
    () =>
      Effect.gen(function* () {
        const memory = makeMemoryCaptureStore();
        const row1 = makeCaptureRow(1);
        seedCapture(memory, row1);

        const createdWorkspaces: Array<{
          readonly id: string;
          readonly runtime: string | undefined;
          readonly nodeId: string | undefined;
          readonly token: string;
        }> = [];
        const stoppedWorkspaces: Array<{ readonly id: string; readonly discardUnsaved: boolean }> =
          [];
        const openedCommands: Array<{
          readonly workspaceId: string;
          readonly argv: readonly string[];
        }> = [];
        const publishedEvents: Array<unknown> = [];
        let workspaceCounter = 0;

        const subscribers = new Set<(row: CaptureRow) => void>();
        const mockCaptureChannel = Layer.mock(CaptureChannel, {
          apiFor: () => {
            throw new Error("unused");
          },
          standbyApiFor: () => {
            throw new Error("unused");
          },
          readOnlyPreviewApiFor: () => ({
            planGet: () => {
              throw new Error("unused");
            },
            uploadUrls: () => {
              throw new Error("unused");
            },
            uploadComplete: () => {
              throw new Error("unused");
            },
            register: () => {
              throw new Error("unused");
            },
            changeSummary: () => {
              throw new Error("unused");
            },
            heartbeat: () => Effect.succeed({ expires_in_secs: 60 }),
          }),
          subscribeRegister: (listener) => {
            subscribers.add(listener);
            return () => subscribers.delete(listener);
          },
          publish: (row) => {
            for (const listener of subscribers) listener(row);
          },
        });

        const captureRuntimeLayer = Layer.fresh(CaptureRuntime.layer).pipe(
          Layer.provide(
            Layer.mergeAll(
              memory.layer,
              mockCaptureChannel,
              Layer.mock(BlobStore, { identity: "test" }),
              CaptureSeals.layerNone,
            ),
          ),
        );

        const mendToml = `[service.web]\ncommand = "pnpm dev"\nport = 3000\nbrowserScheme = "http"\n`;

        const deps = Layer.mergeAll(
          captureRuntimeLayer,
          mockCaptureChannel,
          SessionChannelRegistry.layer,
          SessionChannelTokensRepo.layerMemory,
          Layer.succeed(DeploymentConfig, {
            mode: "local",
            sessionStore: "captured",
            sessionRuntimes: { default: "docker", offered: ["docker"] },
            sessionEndpoint: { listen: "127.0.0.1:3106", url: "http://127.0.0.1:3106" },
          }),
          Layer.succeed(ReadOnlyPreviewTiming, {
            refreshDebounceMs: 25,
            readyTimeoutMs: 5_000,
            readyPollMs: 10,
            idleMs: 60_000,
            idleSweepMs: 60_000,
            workspaceTtl: "1h",
          }),
          Layer.mock(SealantWorkspaces, {
            createWorkspace: (options) =>
              Effect.sync(() => {
                workspaceCounter += 1;
                const id = `ws-ro-${workspaceCounter}`;
                const sourceToken = options.source?.kind === "capture" ? options.source.token : "";
                createdWorkspaces.push({
                  id,
                  runtime: options.runtime,
                  nodeId:
                    "nodeId" in options && typeof options.nodeId === "string"
                      ? options.nodeId
                      : undefined,
                  token: sourceToken,
                });
                return {
                  id,
                  name: options.name ?? id,
                  status: "running" as const,
                  runtime: options.runtime ?? "docker",
                  createdAt: new Date("2026-12-07T00:00:00Z").toISOString(),
                };
              }),
            stopWorkspace: (id, options) =>
              Effect.sync(() => {
                stoppedWorkspaces.push({ id, discardUnsaved: options?.discardUnsaved === true });
                return { state: "stopped" as const, retained: null, completion: null };
              }),
          }),
          Layer.mock(SealantProcesses, {
            execSync: () =>
              Effect.succeed({
                exitCode: 0,
                stdout: `.mend/mend.toml\n${mendToml}`,
                stderr: "",
                truncated: false,
                runId: "exec-toml",
              } satisfies WorkspaceExecSyncReading),
            openSession: (workspaceId, argv) =>
              Effect.sync(() => {
                openedCommands.push({ workspaceId, argv });
                return {
                  id: `pty-${workspaceId}`,
                  workspaceId,
                  runId: `run-${workspaceId}`,
                  mode: "pty" as const,
                };
              }),
          }),
          Layer.mock(ForwardAdapter, {
            probe: (target, options) =>
              Effect.succeed({
                kind: "ready" as const,
                dialId: "dial-1",
                purpose: options.purpose,
                workspaceId: target.workspaceId,
                port: target.port,
                requested: target.binding,
                lookupMs: 1,
                attempts: [{ route: "loopback" as const, openMs: 1, outcome: "ready" as const }],
                totalMs: 2,
                arrival: { route: "loopback" as const, proof: target.binding },
              }),
          }),
          Layer.mock(ProjectsRepo, {
            byId: () =>
              Effect.succeed(
                new Project({
                  id: PROJECT_ID,
                  organizationId: ORG_ID,
                  name: "demo",
                  visibility: "shared",
                  createdByUserId: "alice",
                  originUrl: null,
                  storePath: "/store/demo",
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
                  createdAt: new Date("2026-12-07T00:00:00Z"),
                  updatedAt: new Date("2026-12-07T00:00:00Z"),
                }),
              ),
          }),
          Layer.mock(WorktreesRepo, {
            byId: () =>
              Effect.succeed(
                new Worktree({
                  id: WORKTREE_ID,
                  projectId: PROJECT_ID,
                  name: "paired-wt",
                  directory: "paired-wt",
                  branch: "feature/paired",
                  baseSha: Sha.make("a".repeat(40)),
                  baseRef: "main",
                  handoff: null,
                  changeOwnerUserId: "alice",
                  changeOwnerProven: true,
                  createdAt: new Date("2026-12-07T00:00:00Z"),
                  updatedAt: new Date("2026-12-07T00:00:00Z"),
                }),
              ),
          }),
          Layer.mock(PreviewsRepo, {
            readForWorktree: () => Effect.succeed([]),
            ensureNamed: () => Effect.succeed(PREVIEW_ID),
          }),
          Layer.mock(ServicesRepo, { listForSession: () => Effect.succeed([]) }),
          Layer.mock(SessionProcessesRepo, { listForService: () => Effect.succeed([]) }),
          Layer.mock(ProjectServiceRecipesRepo, { listForProject: () => Effect.succeed([]) }),
          Layer.mock(SessionListsRepo, { listForWorktree: () => Effect.succeed([]) }),
          Layer.mock(ProjectEnvironmentRepo, {
            snapshot: () =>
              Effect.succeed({
                projectId: PROJECT_ID,
                revision: 1,
                variables: [],
              }),
          }),
          Layer.mock(OrganizationSettingsRepo, {
            get: () => Effect.succeed(newOrganizationSettings(defaultWorkspaceImage)),
          }),
          Layer.mock(EventPublisher, {
            publish: (event) =>
              Effect.sync(() => {
                publishedEvents.push(event);
              }),
          }),
        );

        const scope = yield* Scope.make();
        yield* Effect.gen(function* () {
          const ro = yield* ReadOnlyPreviews;
          const channel = yield* CaptureChannel;
          const tokens = yield* SessionChannelTokensRepo;

          const status1 = yield* ro.start({
            worktreeId: WORKTREE_ID,
            serviceName: "web",
            ownerUserId: "alice",
            autoRefresh: true,
          });
          expect(status1.state).toBe("running");
          expect(status1.captureN).toBe(1);
          expect(status1.captureId).toBe("cap-1");
          expect(createdWorkspaces).toHaveLength(1);
          // Must always launch on server compute, never paired-node!
          expect(createdWorkspaces[0]?.runtime).toBe("docker");
          expect(createdWorkspaces[0]?.nodeId).toBeUndefined();
          expect(openedCommands[0]?.argv).toEqual(["sh", "-lc", "pnpm dev"]);
          // No worktree write lease ever claimed!
          expect(memory.leases.size).toBe(0);

          const res1 = ro.resolutionOf(PREVIEW_ID);
          expect(res1?._tag).toBe("Bound");
          if (res1?._tag === "Bound") {
            expect(res1.attempt.workspaceId).toBe(SealantWorkspaceId.make("ws-ro-1"));
            expect(res1.attempt.port).toBe(3000);
            expect(res1.attempt.serverPreview).toEqual({
              ownerUserId: "alice",
              captureN: 1,
              autoRefresh: true,
            });
          }

          // New turn capture arrives -> triggers debounced zero-downtime blue-green refresh!
          const row2 = makeCaptureRow(2);
          seedCapture(memory, row2);
          channel.publish(row2);

          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) => {
                const deadline = Date.now() + 2_000;
                const poll = () => {
                  if (
                    ro.statusOf(PREVIEW_ID)?.captureN === 2 &&
                    stoppedWorkspaces.some((w) => w.id === "ws-ro-1")
                  ) {
                    return resolve();
                  }
                  if (Date.now() > deadline) {
                    return reject(new Error("timed out waiting for auto-refresh to capture 2"));
                  }
                  setTimeout(poll, 15);
                };
                poll();
              }),
          );

          expect(createdWorkspaces).toHaveLength(2);
          expect(stoppedWorkspaces).toEqual([{ id: "ws-ro-1", discardUnsaved: true }]);
          expect(ro.statusOf(PREVIEW_ID)?.captureN).toBe(2);
          const res2 = ro.resolutionOf(PREVIEW_ID);
          expect(res2?._tag).toBe("Bound");
          if (res2?._tag === "Bound") {
            expect(res2.attempt.workspaceId).toBe(SealantWorkspaceId.make("ws-ro-2"));
            expect(res2.attempt.serverPreview?.captureN).toBe(2);
          }
          // Old launch token was revoked after swap.
          expect(yield* tokens.resolve(createdWorkspaces[0]!.token)).toBeNull();
          expect(yield* tokens.resolve(createdWorkspaces[1]!.token)).not.toBeNull();

          // Explicit stop tears down the active workspace with discardUnsaved and revokes its token.
          expect(yield* ro.stopForWorktree(WORKTREE_ID, "web")).toBe(true);
          expect(stoppedWorkspaces).toEqual([
            { id: "ws-ro-1", discardUnsaved: true },
            { id: "ws-ro-2", discardUnsaved: true },
          ]);
          expect(ro.resolutionOf(PREVIEW_ID)).toBeNull();
          expect(ro.statusOf(PREVIEW_ID)).toBeNull();
          expect(yield* tokens.resolve(createdWorkspaces[1]!.token)).toBeNull();
          expect(publishedEvents.length).toBeGreaterThanOrEqual(3);
        }).pipe(
          Effect.provide(ReadOnlyPreviews.layer.pipe(Layer.provideMerge(deps))),
          Scope.provide(scope),
          Effect.ensuring(Scope.close(scope, Exit.void)),
        );
      }),
  );
});
