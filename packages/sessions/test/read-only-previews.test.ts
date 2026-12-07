import {
  EventPublisher,
  OrganizationSettingsRepo,
  PreviewsRepo,
  ProjectEnvironmentRepo,
  ProjectSecretsRepo,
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
  SessionId,
  Sha,
  WorktreeId,
  defaultWorkspaceImage,
  newOrganizationSettings,
} from "@mend/domain";
import { Project, Worktree } from "@mend/domain/workbench";
import {
  SealantPlatformError,
  SealantProcesses,
  SealantWorkspaceAccess,
  SealantWorkspaces,
} from "@mend/sealant";
import { BlobStore, DeploymentConfig, SecretCipher, type CaptureManifest } from "@mend/store";
import { it, TestClock } from "@mend/test-ci/effect-vitest";
import { Effect, Exit, Fiber, Layer, Scope } from "effect";
import { describe, expect } from "vitest";

import {
  AccessPolicyStore,
  CaptureChannel,
  CaptureGitVerifier,
  CaptureRemotes,
  CaptureRuntime,
  CaptureSeals,
  CaptureSources,
  CaptureUploadPolicy,
  ForwardAdapter,
  ReadOnlyPreviewBudget,
  ReadOnlyPreviewError,
  ReadOnlyPreviews,
  ReadOnlyPreviewTiming,
  SessionChannelRegistry,
  STANDARD_POLICY_STORE,
  WorktreeReads,
  type ForwardTarget,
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

const waitUntil = (check: () => boolean, label: string, maxSteps = 200) =>
  Effect.gen(function* () {
    for (let step = 0; step < maxSteps; step += 1) {
      yield* Effect.yieldNow;
      if (check()) return;
      yield* TestClock.adjust("10 millis");
    }
    if (!check()) {
      throw new Error(`timed out waiting for ${label}`);
    }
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
          expect(memory.leases.size).toBe(leasesBefore);

          const hb = yield* api.heartbeat({ worktree_id: WORKTREE_ID, epoch: 1 });
          expect(hb.expires_in_secs).toBeGreaterThan(0);
          expect(memory.leases.size).toBe(leasesBefore);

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
    "launches on server compute with session-bound readiness probe, grace-drains auto-refresh, recovers dead same-head, and isolates stop/start incarnations",
    () =>
      Effect.gen(function* () {
        const memory = makeMemoryCaptureStore();
        seedCapture(memory, makeCaptureRow(1));

        const createdWorkspaces: Array<{
          readonly id: string;
          readonly runtime: string | undefined;
          readonly nodeId: string | undefined;
          readonly token: string;
        }> = [];
        const stoppedWorkspaces: Array<{ readonly id: string; readonly discardUnsaved: boolean }> =
          [];
        const probedTargets: Array<ForwardTarget> = [];
        const openedCommands: Array<{
          readonly workspaceId: string;
          readonly argv: readonly string[];
          readonly cwd: string | undefined;
          readonly env: Readonly<Record<string, string>> | undefined;
        }> = [];
        const publishedEvents: Array<unknown> = [];
        let workspaceCounter = 0;
        let probeReady = true;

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

        const mendToml = `[service.web]\ncommand = "pnpm dev"\nport = 3000\nbrowserScheme = "http"\ncwd = "apps/web"\n[service.web.env]\nFOO = "bar"\n`;

        const deps = Layer.mergeAll(
          captureRuntimeLayer,
          mockCaptureChannel,
          SessionChannelRegistry.layer,
          SessionChannelTokensRepo.layerMemory,
          Layer.succeed(AccessPolicyStore, STANDARD_POLICY_STORE),
          Layer.mock(ProjectSecretsRepo, {
            sealedForLaunch: () => Effect.succeed({ revision: 1, secrets: [] }),
          }),
          Layer.mock(SecretCipher, {
            decrypt: (v) => Effect.succeed(v),
          }),
          Layer.mock(SealantWorkspaceAccess, {
            revokeAccess: () =>
              Effect.succeed({ revocationWatermark: 1, enforcement: "enforced" as const }),
          }),
          Layer.mock(WorktreeReads, {
            readFile: (_projectId, _worktreeId, relative) =>
              Effect.succeed({
                stamp: {
                  source: "capture" as const,
                  captureN: 1,
                  captureId: "cap-1",
                  seq: "1",
                  kind: "checkpoint" as const,
                  partial: false,
                  observedAt: null,
                },
                value:
                  relative === ".mend/mend.toml"
                    ? {
                        bytes: new TextEncoder().encode(mendToml),
                        size: mendToml.length,
                        truncated: false,
                        binary: false,
                      }
                    : null,
              }),
          }),
          Layer.succeed(DeploymentConfig, {
            mode: "local",
            sessionStore: "captured",
            sessionRuntimes: { default: "docker", offered: ["docker"] },
            sessionEndpoint: { listen: "127.0.0.1:3106", url: "http://127.0.0.1:3106" },
          }),
          Layer.succeed(ReadOnlyPreviewTiming, {
            refreshDebounceMs: 20,
            readyTimeoutMs: 5_000,
            readyPollMs: 10,
            livenessTimeoutMs: 500,
            drainGraceMs: 25,
            idleMs: 60_000,
            idleSweepMs: 60_000,
            workspaceTtl: "1h",
          }),
          Layer.mock(SealantWorkspaces, {
            createWorkspace: (options, _launch, watch) =>
              Effect.gen(function* () {
                workspaceCounter += 1;
                const id = `ws-ro-${workspaceCounter}`;
                if (watch !== undefined) yield* watch(id);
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
            openSession: (workspaceId, argv, options) =>
              Effect.sync(() => {
                openedCommands.push({ workspaceId, argv, cwd: options?.cwd, env: options?.env });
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
              Effect.sync(() => {
                probedTargets.push(target);
                if (!probeReady) {
                  return {
                    kind: "failed" as const,
                    dialId: "dial-dead",
                    purpose: options.purpose,
                    workspaceId: target.workspaceId,
                    port: target.port,
                    requested: target.binding,
                    lookupMs: 1,
                    attempts: [
                      {
                        route: "loopback" as const,
                        openMs: 1,
                        outcome: "connection-refused" as const,
                      },
                    ],
                    totalMs: 2,
                    issue: { reason: "connection-refused" as const, message: "closed" },
                  };
                }
                return {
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
                };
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

          // `start()` returns immediately in `starting` and boots in service scope.
          const initial = yield* ro.start({
            worktreeId: WORKTREE_ID,
            serviceName: "web",
            ownerUserId: "alice",
            autoRefresh: true,
          });
          expect(initial.state).toBe("starting");

          yield* waitUntil(() => ro.statusOf(PREVIEW_ID)?.state === "running", "initial boot");
          const status1 = ro.statusOf(PREVIEW_ID)!;
          expect(status1.captureN).toBe(1);
          expect(status1.port).toBe(3000);
          expect(createdWorkspaces).toHaveLength(1);
          expect(createdWorkspaces[0]?.runtime).toBe("docker");
          expect(createdWorkspaces[0]?.nodeId).toBeUndefined();
          expect(openedCommands[0]?.argv).toEqual(["sh", "-c", "pnpm dev"]);
          expect(openedCommands[0]?.cwd).toBe("/workspace/repo/apps/web");
          expect(openedCommands[0]?.env).toMatchObject({ FOO: "bar", PORT: "3000" });
          // Readiness probe must use the exact session-bound PTY target, not plain port-scoped.
          expect(probedTargets[0]?.binding).toEqual({ kind: "session", session: "pty-ws-ro-1" });
          expect(memory.leases.size).toBe(0);

          const res1 = ro.resolutionOf(PREVIEW_ID);
          expect(res1?._tag).toBe("Bound");
          const incarnation1SessionId = res1?._tag === "Bound" ? res1.attempt.sessionId : null;

          // New turn capture triggers debounced blue-green refresh + bounded grace drain of ws-ro-1.
          const row2 = makeCaptureRow(2);
          seedCapture(memory, row2);
          channel.publish(row2);

          yield* waitUntil(
            () =>
              ro.statusOf(PREVIEW_ID)?.captureN === 2 &&
              stoppedWorkspaces.some((w) => w.id === "ws-ro-1"),
            "auto-refresh to capture 2 and grace drain",
          );
          expect(stoppedWorkspaces).toEqual([{ id: "ws-ro-1", discardUnsaved: true }]);
          expect(yield* tokens.resolve(createdWorkspaces[0]!.token)).toBeNull();
          expect(yield* tokens.resolve(createdWorkspaces[1]!.token)).not.toBeNull();

          // Explicit Refresh recovers even on the same head capture (e.g. dead process / TTL expiry).
          probeReady = false;
          yield* ro.refreshForWorktree(WORKTREE_ID, "web");
          probeReady = true;
          yield* waitUntil(
            () => createdWorkspaces.length === 3 && ro.statusOf(PREVIEW_ID)?.state === "running",
            "same-head recovery reboot",
          );

          // Stop + immediate re-Start creates a distinct channelSessionId incarnation.
          expect(yield* ro.stopForWorktree(WORKTREE_ID, "web")).toBe(true);
          yield* ro.start({ worktreeId: WORKTREE_ID, serviceName: "web", ownerUserId: "alice" });
          yield* waitUntil(() => ro.statusOf(PREVIEW_ID)?.state === "running", "re-start boot");
          const res4 = ro.resolutionOf(PREVIEW_ID);
          expect(res4?._tag).toBe("Bound");
          if (res4?._tag === "Bound") {
            expect(res4.attempt.sessionId).not.toBe(incarnation1SessionId);
          }

          expect(yield* ro.stopForWorktree(WORKTREE_ID, "web")).toBe(true);
          expect(ro.resolutionOf(PREVIEW_ID)).toBeNull();
          expect(ro.statusOf(PREVIEW_ID)).toBeNull();
          expect(publishedEvents.length).toBeGreaterThanOrEqual(4);
        }).pipe(
          Effect.provide(ReadOnlyPreviews.layer.pipe(Layer.provideMerge(deps))),
          Scope.provide(scope),
          Effect.ensuring(Scope.close(scope, Exit.void)),
        );
      }),
  );

  it.effect(
    "validates serviceName & missing service BEFORE ensureNamed/createWorkspace and enforces per-account budget",
    () =>
      Effect.gen(function* () {
        const memory = makeMemoryCaptureStore();
        seedCapture(memory, makeCaptureRow(1));

        let ensureNamedCalls = 0;
        let createWorkspaceCalls = 0;
        let budgetRefuse = false;

        const mockCaptureChannel = Layer.mock(CaptureChannel, {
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

        let tomlContent: string | null = null;
        const deps = Layer.mergeAll(
          captureRuntimeLayer,
          mockCaptureChannel,
          SessionChannelRegistry.layer,
          SessionChannelTokensRepo.layerMemory,
          Layer.succeed(AccessPolicyStore, STANDARD_POLICY_STORE),
          Layer.mock(ProjectSecretsRepo, {
            sealedForLaunch: () => Effect.succeed({ revision: 1, secrets: [] }),
          }),
          Layer.mock(SecretCipher, { decrypt: (v) => Effect.succeed(v) }),
          Layer.mock(SealantWorkspaceAccess, {
            revokeAccess: () =>
              Effect.succeed({ revocationWatermark: 1, enforcement: "enforced" as const }),
          }),
          Layer.mock(WorktreeReads, {
            readFile: (_projectId, _worktreeId, relative) =>
              Effect.succeed({
                stamp: {
                  source: "capture" as const,
                  captureN: 1,
                  captureId: "cap-1",
                  seq: "1",
                  kind: "checkpoint" as const,
                  partial: false,
                  observedAt: null,
                },
                value:
                  relative === ".mend/mend.toml" && tomlContent !== null
                    ? {
                        bytes: new TextEncoder().encode(tomlContent),
                        size: tomlContent.length,
                        truncated: false,
                        binary: false,
                      }
                    : null,
              }),
          }),
          Layer.succeed(ReadOnlyPreviewBudget, {
            claim: () =>
              budgetRefuse
                ? Effect.fail(
                    new ReadOnlyPreviewError({
                      code: "rate-limited",
                      budget: "accountPreviewStartsPerMinute",
                      limit: 4,
                      retryAfterSeconds: 30,
                      message: "Too many preview starts.",
                    }),
                  )
                : Effect.void,
          }),
          Layer.succeed(DeploymentConfig, {
            mode: "local",
            sessionStore: "captured",
            sessionRuntimes: { default: "docker", offered: ["docker"] },
            sessionEndpoint: { listen: "127.0.0.1:3106", url: "http://127.0.0.1:3106" },
          }),
          Layer.mock(SealantWorkspaces, {
            createWorkspace: () =>
              Effect.sync(() => {
                createWorkspaceCalls += 1;
                return {
                  id: "ws-should-not-create",
                  name: "ws",
                  status: "running" as const,
                  runtime: "docker",
                  createdAt: new Date("2026-12-07T00:00:00Z").toISOString(),
                };
              }),
            stopWorkspace: () =>
              Effect.succeed({ state: "stopped" as const, retained: null, completion: null }),
          }),
          Layer.mock(SealantProcesses, {}),
          Layer.mock(ForwardAdapter, {}),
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
            ensureNamed: () =>
              Effect.sync(() => {
                ensureNamedCalls += 1;
                return PREVIEW_ID;
              }),
          }),
          Layer.mock(ServicesRepo, { listForSession: () => Effect.succeed([]) }),
          Layer.mock(SessionProcessesRepo, { listForService: () => Effect.succeed([]) }),
          Layer.mock(ProjectServiceRecipesRepo, { listForProject: () => Effect.succeed([]) }),
          Layer.mock(SessionListsRepo, { listForWorktree: () => Effect.succeed([]) }),
          Layer.mock(ProjectEnvironmentRepo, {
            snapshot: () => Effect.succeed({ projectId: PROJECT_ID, revision: 1, variables: [] }),
          }),
          Layer.mock(OrganizationSettingsRepo, {
            get: () => Effect.succeed(newOrganizationSettings(defaultWorkspaceImage)),
          }),
          Layer.mock(EventPublisher, { publish: () => Effect.void }),
        );

        const scope = yield* Scope.make();
        yield* Effect.gen(function* () {
          const ro = yield* ReadOnlyPreviews;

          // 1. Invalid serviceName rejected before ensureNamed / createWorkspace.
          const badName = yield* Effect.result(
            ro.start({ worktreeId: WORKTREE_ID, serviceName: "BAD NAME!", ownerUserId: "alice" }),
          );
          expect(badName._tag).toBe("Failure");
          if (badName._tag === "Failure") expect(badName.failure.code).toBe("invalid-service-name");
          expect(ensureNamedCalls).toBe(0);
          expect(createWorkspaceCalls).toBe(0);

          // 2. Missing HTTP service rejected before ensureNamed / createWorkspace.
          const noSvc = yield* Effect.result(
            ro.start({ worktreeId: WORKTREE_ID, serviceName: "web", ownerUserId: "alice" }),
          );
          expect(noSvc._tag).toBe("Failure");
          if (noSvc._tag === "Failure") expect(noSvc.failure.code).toBe("no-preview-service");
          expect(ensureNamedCalls).toBe(0);
          expect(createWorkspaceCalls).toBe(0);

          // 3. Recipe with unsupported depends rejected before ensureNamed / createWorkspace.
          tomlContent = `[service.db]\ncommand = "echo db"\nport = 5432\n[service.web]\ncommand = "pnpm dev"\nport = 3000\nbrowserScheme = "http"\ndepends = ["db"]\n`;
          const depRefused = yield* Effect.result(
            ro.start({ worktreeId: WORKTREE_ID, serviceName: "web", ownerUserId: "alice" }),
          );
          expect(depRefused._tag).toBe("Failure");
          if (depRefused._tag === "Failure")
            expect(depRefused.failure.code).toBe("no-preview-service");
          expect(ensureNamedCalls).toBe(0);
          expect(createWorkspaceCalls).toBe(0);

          // 4. Recipe with HTTPS browserScheme rejected before ensureNamed / createWorkspace.
          tomlContent = `[service.secure]\ncommand = "pnpm dev"\nport = 3443\nbrowserScheme = "https"\n`;
          const httpsRefused = yield* Effect.result(
            ro.start({ worktreeId: WORKTREE_ID, serviceName: "secure", ownerUserId: "alice" }),
          );
          expect(httpsRefused._tag).toBe("Failure");
          if (httpsRefused._tag === "Failure") {
            expect(httpsRefused.failure.code).toBe("no-preview-service");
            expect(httpsRefused.failure.message).toContain("HTTPS");
          }
          expect(ensureNamedCalls).toBe(0);
          expect(createWorkspaceCalls).toBe(0);

          // 5. Per-account budget refusal rejected before createWorkspace.
          tomlContent = `[service.web]\ncommand = "pnpm dev"\nport = 3000\nbrowserScheme = "http"\n`;
          budgetRefuse = true;
          const rateLimited = yield* Effect.result(
            ro.start({ worktreeId: WORKTREE_ID, serviceName: "web", ownerUserId: "alice" }),
          );
          expect(rateLimited._tag).toBe("Failure");
          if (rateLimited._tag === "Failure") expect(rateLimited.failure.code).toBe("rate-limited");
          expect(createWorkspaceCalls).toBe(0);
        }).pipe(
          Effect.provide(ReadOnlyPreviews.layer.pipe(Layer.provideMerge(deps))),
          Scope.provide(scope),
          Effect.ensuring(Scope.close(scope, Exit.void)),
        );
      }),
  );

  it.effect(
    "recovers after failed first boot on Refresh, bills requesting teammate, stops on access policy enforcement, and drains cleanly on shutdown",
    () =>
      Effect.gen(function* () {
        const memory = makeMemoryCaptureStore();
        seedCapture(memory, makeCaptureRow(1));

        let createAttempt = 0;
        let fenceResolved = false;
        let failStopForWs3 = true;
        const stoppedIds: Array<string> = [];
        const billedUsers: Array<string> = [];
        const listeners = new Set<(row: CaptureRow) => void>();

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
          subscribeRegister: (fn) => {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
          publish: (row) => {
            for (const fn of listeners) fn(row);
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
          Layer.succeed(AccessPolicyStore, STANDARD_POLICY_STORE),
          Layer.mock(ProjectSecretsRepo, {
            sealedForLaunch: () => Effect.succeed({ revision: 1, secrets: [] }),
          }),
          Layer.mock(SecretCipher, { decrypt: (v) => Effect.succeed(v) }),
          Layer.mock(SealantWorkspaceAccess, {
            revokeAccess: () =>
              Effect.succeed({ revocationWatermark: 1, enforcement: "enforced" as const }),
          }),
          Layer.mock(WorktreeReads, {
            readFile: (_projectId, _worktreeId, relative) =>
              Effect.succeed({
                stamp: {
                  source: "capture" as const,
                  captureN: 1,
                  captureId: "cap-1",
                  seq: "1",
                  kind: "checkpoint" as const,
                  partial: false,
                  observedAt: null,
                },
                value:
                  relative === ".mend/mend.toml"
                    ? {
                        bytes: new TextEncoder().encode(mendToml),
                        size: mendToml.length,
                        truncated: false,
                        binary: false,
                      }
                    : null,
              }),
          }),
          Layer.succeed(ReadOnlyPreviewBudget, {
            claim: (userId) =>
              Effect.sync(() => {
                billedUsers.push(userId);
              }),
          }),
          Layer.succeed(DeploymentConfig, {
            mode: "local",
            sessionStore: "captured",
            sessionRuntimes: { default: "docker", offered: ["docker"] },
            sessionEndpoint: { listen: "127.0.0.1:3106", url: "http://127.0.0.1:3106" },
          }),
          Layer.succeed(ReadOnlyPreviewTiming, {
            refreshDebounceMs: 20,
            readyTimeoutMs: 5_000,
            readyPollMs: 10,
            livenessTimeoutMs: 500,
            drainGraceMs: 10_000,
            idleMs: 60_000,
            idleSweepMs: 60_000,
            workspaceTtl: "1h",
          }),
          Layer.mock(SealantWorkspaces, {
            createWorkspace: (options, _launch, watch) =>
              Effect.gen(function* () {
                createAttempt += 1;
                if (createAttempt === 1) {
                  return yield* Effect.fail(
                    new SealantPlatformError({
                      code: "INTERNAL",
                      status: 500,
                      message: "transient create failure",
                      cause: undefined,
                    }),
                  );
                }
                const id = `ws-retry-${createAttempt}`;
                if (watch !== undefined) yield* watch(id);
                return {
                  id,
                  name: options.name ?? id,
                  status: "running" as const,
                  runtime: options.runtime ?? "docker",
                  createdAt: new Date("2026-12-07T00:00:00Z").toISOString(),
                };
              }),
            fenceWorkspaceCreate: () =>
              Effect.succeed(
                fenceResolved
                  ? ({ kind: "cancelled" } as const)
                  : ({ kind: "open", state: "pending" } as const),
              ),
            stopWorkspace: (id) =>
              Effect.gen(function* () {
                if (id === "ws-retry-3" && failStopForWs3) {
                  return yield* Effect.fail(
                    new SealantPlatformError({
                      code: "INTERNAL",
                      status: 500,
                      message: "transient stop failure",
                      cause: undefined,
                    }),
                  );
                }
                stoppedIds.push(id);
                return { state: "stopped" as const, retained: null, completion: null };
              }),
          }),
          Layer.mock(SealantProcesses, {
            openSession: (workspaceId) =>
              Effect.succeed({
                id: `pty-${workspaceId}`,
                workspaceId,
                runId: `run-${workspaceId}`,
                mode: "pty" as const,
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
            snapshot: () => Effect.succeed({ projectId: PROJECT_ID, revision: 1, variables: [] }),
          }),
          Layer.mock(OrganizationSettingsRepo, {
            get: () => Effect.succeed(newOrganizationSettings(defaultWorkspaceImage)),
          }),
          Layer.mock(EventPublisher, { publish: () => Effect.void }),
        );

        const scope = yield* Scope.make();
        yield* Effect.gen(function* () {
          const ro = yield* ReadOnlyPreviews;
          const registry = yield* SessionChannelRegistry;

          // 1. First boot fails: record enters `failed`, channel stays registered for retry.
          yield* ro.start({ worktreeId: WORKTREE_ID, serviceName: "web", ownerUserId: "alice" });
          yield* waitUntil(() => ro.statusOf(PREVIEW_ID)?.state === "failed", "first boot failed");

          // 2. Teammate clicks Refresh preview: bills `teammate-bob` and succeeds using kept channel.
          yield* ro.refreshForWorktree(WORKTREE_ID, "web", "teammate-bob");
          yield* waitUntil(() => ro.statusOf(PREVIEW_ID)?.state === "running", "retry succeeded");
          expect(billedUsers).toEqual(["alice", "teammate-bob"]);
          const res = ro.resolutionOf(PREVIEW_ID);
          expect(res?._tag).toBe("Bound");
          if (res?._tag === "Bound") {
            expect(registry.lookup(res.attempt.sessionId)).toBeDefined();
          }

          // 3. Trigger a second refresh so ws-retry-2 enters the 10s grace drain, then enforce
          //    policy stop BEFORE the drain elapses:
          //    - unresolved first-boot fence is still `open` -> reported as `failed`
          //    - ws-retry-3 fails stop transiently -> retained & reported as `failed`
          //    - ws-retry-2 (draining) stops cleanly -> `enforced`
          yield* ro.refreshForWorktree(WORKTREE_ID, "web", "alice");
          yield* waitUntil(
            () => createAttempt === 3 && ro.statusOf(PREVIEW_ID)?.state === "running",
            "second refresh",
          );
          expect(stoppedIds).toEqual([]);

          const enforceFiber1 = yield* Effect.forkChild(
            ro.stopWorktreeForAccessPolicy(WORKTREE_ID),
          );
          yield* TestClock.adjust("1 second");
          yield* TestClock.adjust("1 second");
          const enforcement1 = yield* Fiber.join(enforceFiber1);
          expect(stoppedIds).toEqual(["ws-retry-2"]);
          expect(
            enforcement1.some(
              (e) => e.workspaceId === "ws-retry-2" && e.enforcement === "enforced",
            ),
          ).toBe(true);
          expect(
            enforcement1.some((e) => e.workspaceId === "ws-retry-3" && e.enforcement === "failed"),
          ).toBe(true);
          expect(
            enforcement1.some(
              (e) =>
                e.workspaceId !== "ws-retry-2" &&
                e.workspaceId !== "ws-retry-3" &&
                e.enforcement === "failed",
            ),
          ).toBe(true);

          // 4. Once fence resolves (`cancelled`) and ws-retry-3 stop succeeds, a retry of
          //    `stopWorktreeForAccessPolicy` confirms ws-retry-3 `enforced` and clears unresolved state.
          fenceResolved = true;
          failStopForWs3 = false;
          const enforcement2 = yield* ro.stopWorktreeForAccessPolicy(WORKTREE_ID);
          expect(stoppedIds.toSorted()).toEqual(["ws-retry-2", "ws-retry-3"]);
          expect(enforcement2).toEqual([
            { workspaceId: "ws-retry-3", enforcement: "enforced", message: null },
          ]);
          expect(yield* ro.stopWorktreeForAccessPolicy(WORKTREE_ID)).toEqual([]);
        }).pipe(
          Effect.provide(ReadOnlyPreviews.layer.pipe(Layer.provideMerge(deps))),
          Scope.provide(scope),
          Effect.ensuring(Scope.close(scope, Exit.void)),
        );
      }),
  );
});
