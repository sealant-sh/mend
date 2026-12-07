import {
  PreviewControlsRepo,
  PreviewPreparationsRepo,
  PreviewsRepo,
  ServiceObservationsRepo,
  ServicesRepo,
  SessionProcessesRepo,
} from "@mend/db";
import {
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
import { ForwardAdapter, ReadOnlyPreviews } from "@mend/sessions";
import { describe, expect, it } from "@mend/test-ci/effect-vitest";
import { Effect, Layer } from "effect";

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
import { describeWorktreePreviews } from "../preview-reads.ts";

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
});
