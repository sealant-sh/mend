import {
  PreviewControlsRepo,
  PreviewPreparationsRepo,
  PreviewsRepo,
  ServiceObservationsRepo,
  ServicesRepo,
  SessionProcessesRepo,
} from "@mend/db";
import {
  OrganizationId,
  PreviewId,
  PreviewLabel,
  ProjectId,
  SealantWorkspaceId,
  ServiceId,
  SessionId,
  SessionProcessId,
  WorktreeId,
} from "@mend/domain";
import type { PreviewGatewayResolution, PreviewView } from "@mend/domain/workbench";
import { SealantPrincipal } from "@mend/sealant";
import { ForwardAdapter, ReadOnlyPreviews, WorkspaceCaller } from "@mend/sessions";
import { describe, expect, it } from "@mend/test-ci/effect-vitest";
import { Effect, Exit, Layer, Scope } from "effect";

import { serveFixture } from "../../test/fixtures/preview/apps.ts";
import { localForwards } from "../../test/support/preview-forward.ts";
import {
  APP_PORT,
  gatewayWorld,
  PREVIEWS,
  send,
} from "../../test/support/preview-gateway-world.ts";
import type { PreviewSetup } from "../preview-config.ts";
import { PREVIEW_GATEWAY_DEFAULTS } from "../preview-gateway-settings.ts";
import { generationOf, makePreviewPools } from "../preview-pools.ts";
import { describeWorktreePreviews } from "../preview-reads.ts";
import { PreviewTargets } from "../preview-targets.ts";

const RO_WORKSPACE = SealantWorkspaceId.make("ws-ro-server-preview");

describe("read-only server previews in PreviewGateway & PreviewReads (SLNT-1586)", () => {
  it.live(
    "serves a teammate's browser request over real HTTP via a read-only server preview without agent_sessions lending, dialing ForwardAdapter as serverPreview.ownerUserId",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const app = yield* Effect.acquireRelease(
            Effect.promise(() => serveFixture("all")),
            (running) => Effect.promise(running.stop),
          );
          const baseForwards = localForwards([
            {
              workspaceId: RO_WORKSPACE,
              port: APP_PORT,
              entry: { kind: "listen", localPort: app.port },
            },
          ]);
          const dialedUsers: Array<string | null> = [];
          const recordingForwards = Layer.effect(
            ForwardAdapter,
            Effect.map(ForwardAdapter, (inner) => ({
              ...inner,
              open: (target, options) =>
                Effect.flatMap(SealantPrincipal, (principal) =>
                  Effect.sync(() => {
                    dialedUsers.push(principal.kind === "user" ? principal.userId : null);
                  }),
                ).pipe(Effect.andThen(inner.open(target, options))),
            })),
          ).pipe(Layer.provide(baseForwards.layer));

          const serverResolution: PreviewGatewayResolution = {
            _tag: "Bound",
            revision: 7,
            attempt: {
              serviceId: ServiceId.make("ro-svc-web"),
              attemptId: SessionProcessId.make("ro-attempt-web-7"),
              sessionId: SessionId.make("ro-preview-web"),
              workspaceId: RO_WORKSPACE,
              port: APP_PORT,
              platformSessionId: "pty-ro-web",
              host: "rewrite",
              dial: "port-scoped",
              serverPreview: {
                ownerUserId: "alice",
                captureN: 4,
                autoRefresh: true,
              },
            },
          };

          const world = yield* gatewayWorld({
            forwards: recordingForwards,
          });
          // Carol is NOT lent any workspace via WorkspaceCaller — read-only server previews rely on
          // PreviewIdentity (project access) and dial ForwardAdapter as serverPreview.ownerUserId.
          world.lending.refused.add("carol");
          world.targets.resolutions.set(PREVIEWS.web.id, serverResolution);

          const answer = yield* Effect.promise(() =>
            send(world.port, {
              host: world.hostOf("web"),
              path: "/",
              headers: { cookie: world.cookieFor("carol", "web") },
            }),
          );
          expect(answer.status).toBe(200);
          expect(world.lending.askers).toEqual([]);
          // Teammate Carol viewed the preview, while ForwardAdapter dialed Alice's server preview workspace.
          expect(dialedUsers).toEqual(["alice"]);
        }),
      ),
  );

  it.effect(
    "describes an active read-only server preview as openable with ServerPreview status even when the paired PC worktree has no live attempt",
    () =>
      Effect.gen(function* () {
        const worktreeId = WorktreeId.make("wt-paired-offline");
        const projectId = ProjectId.make("proj-1");
        const previewId = PreviewId.make("pv-web-offline");
        const now = new Date("2026-12-07T18:00:00Z");

        const view: PreviewView = {
          preview: {
            id: previewId,
            projectId,
            worktreeId,
            serviceName: "web",
            label: PreviewLabel.make("aaaaaaaaaaaaaaaaaaaaaaaaaa"),
            state: "kept",
            scope: "worktree",
          },
          binding: { _tag: "Unbound", reason: "no-live-attempt" },
        };

        const serverResolution: PreviewGatewayResolution = {
          _tag: "Bound",
          revision: 2,
          attempt: {
            serviceId: ServiceId.make("ro-svc-web"),
            attemptId: SessionProcessId.make("ro-attempt-web-2"),
            sessionId: SessionId.make("ro-preview-web"),
            workspaceId: RO_WORKSPACE,
            port: 3000,
            platformSessionId: "pty-ro-2",
            host: "rewrite",
            dial: "port-scoped",
            serverPreview: {
              ownerUserId: "alice",
              captureN: 3,
              autoRefresh: true,
            },
          },
        };

        const setup: PreviewSetup = {
          _tag: "On",
          routing: { mode: "domain-https", domain: "preview.test", port: 443 },
          gateway: { bind: "127.0.0.1", port: 443, ...PREVIEW_GATEWAY_DEFAULTS },
        };

        const layer = Layer.mergeAll(
          Layer.mock(PreviewsRepo, {
            gatewaySnapshots: () => Effect.succeed(new Map()),
          }),
          Layer.mock(PreviewControlsRepo, {}),
          Layer.mock(PreviewPreparationsRepo, {
            latestForWorktree: () => Effect.succeed(null),
          }),
          Layer.mock(ServiceObservationsRepo, {}),
          Layer.mock(SessionProcessesRepo, {}),
          Layer.mock(ServicesRepo, {}),
          Layer.mock(ReadOnlyPreviews, {
            resolutionOf: (id) => (id === previewId ? serverResolution : null),
            statusOf: (id) =>
              id === previewId
                ? {
                    previewId,
                    worktreeId,
                    serviceName: "web",
                    state: "running",
                    port: 5173,
                    captureN: 3,
                    captureId: "cap-3",
                    autoRefresh: true,
                    updatedAt: now,
                    error: null,
                  }
                : null,
            statusesForWorktree: (id) =>
              id === worktreeId
                ? [
                    {
                      previewId,
                      worktreeId,
                      serviceName: "web",
                      state: "running",
                      port: 5173,
                      captureN: 3,
                      captureId: "cap-3",
                      autoRefresh: true,
                      updatedAt: now,
                      error: null,
                    },
                  ]
                : [],
          }),
        );

        const described = yield* describeWorktreePreviews(worktreeId, [view], setup).pipe(
          Effect.provide(layer),
        );

        expect(described.previews).toHaveLength(1);
        const first = described.previews[0];
        expect(first?.open._tag).toBe("Open");
        expect(first?.serverPreview?.captureN).toBe(3);
        expect(first?.serverPreview?.port).toBe(5173);
        expect(first?.facts[0]).toEqual({
          _tag: "ServerPreview",
          service: "web",
          state: "running",
          captureN: 3,
          observedAt: now,
        });

        // Embed grants (`onlySession !== null`) must never see serverPreview or ServerPreview facts.
        const embedded = yield* describeWorktreePreviews(
          worktreeId,
          [view],
          setup,
          SessionId.make("sess-embed"),
        ).pipe(Effect.provide(layer));
        expect(embedded.previews[0]?.serverPreview).toBeNull();
        expect(embedded.previews[0]?.facts.some((f) => f._tag === "ServerPreview")).toBe(false);
      }),
  );

  it.effect(
    "scopes organization EventBus signals in PreviewPools so unrelated org events or invitations never drop authorized server preview pools",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const orgA = OrganizationId.make("org-a");
          const orgB = OrganizationId.make("org-b");
          const previewId = PreviewId.make("pv-pool-1");
          const projectId = ProjectId.make("proj-pool-1");
          const generation = generationOf({
            _tag: "Bound",
            revision: 1,
            attempt: {
              serviceId: ServiceId.make("ro-svc-pool"),
              attemptId: SessionProcessId.make("ro-attempt-pool-1"),
              sessionId: SessionId.make("ro-preview-pool"),
              workspaceId: RO_WORKSPACE,
              port: APP_PORT,
              platformSessionId: "pty-ro-pool",
              host: "rewrite",
              dial: "port-scoped",
              serverPreview: { ownerUserId: "alice", captureN: 1, autoRefresh: true },
            },
          });

          const checked: Array<{ viewerId: string; orgId: OrganizationId }> = [];
          let carolAllowed = true;
          const pools = yield* makePreviewPools(16, (viewerId, orgId) =>
            Effect.sync(() => {
              checked.push({ viewerId, orgId });
              return carolAllowed;
            }),
          ).pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.mock(PreviewTargets, {}),
                Layer.mock(WorkspaceCaller, {
                  mayAct: () => Effect.void,
                  observe: () => (eff) => eff,
                  observeStream: () => (s) => s,
                  act: () => (eff) => eff,
                  observeRun: () => (eff) => eff,
                  observeRunStream: () => (s) => s,
                }),
                Layer.mock(ForwardAdapter, {}),
              ),
            ),
          );

          const entry = yield* pools.enter({ id: previewId, projectId, serviceName: "web" });
          const leaseScope = yield* Scope.make();
          const lease = yield* entry
            .lease(generation, "carol", orgA)
            .pipe(Scope.provide(leaseScope));

          // 1. An organization event in orgB must not even recheck orgA's server preview pool.
          yield* pools.onSignal({
            kind: "event",
            seq: 1,
            payload: "",
            event: { type: "organization", organizationId: orgB },
          });
          expect(checked).toEqual([]);

          // 2. An organization event in orgA (e.g. invitation created) rechecks orgA and keeps
          //    carol's pool open because she still has project access.
          yield* pools.onSignal({
            kind: "event",
            seq: 2,
            payload: "",
            event: { type: "organization", organizationId: orgA },
          });
          expect(checked).toEqual([{ viewerId: "carol", orgId: orgA }]);
          const agentBeforeRevoke = lease.agent;

          // 3. Once carol loses access in orgA, the next orgA event closes her pool so a new
          //    lease allocates a fresh ForwardAgent.
          carolAllowed = false;
          yield* pools.onSignal({
            kind: "event",
            seq: 3,
            payload: "",
            event: { type: "organization", organizationId: orgA },
          });
          const leaseAfter = yield* entry
            .lease(generation, "carol", orgA)
            .pipe(Scope.provide(leaseScope));
          expect(leaseAfter.agent).not.toBe(agentBeforeRevoke);
          yield* Scope.close(leaseScope, Exit.void);
        }),
      ),
  );
});
