import * as http from "node:http";

import { SessionsRepo, SessionProcessesRepo } from "@mend/db";
import { PreviewId, PreviewLabel } from "@mend/domain";
import type { Preview } from "@mend/domain/workbench";
import { SealantPlatformError, SealantPrincipal } from "@mend/sealant";
import { sealantPlatform, sealantPlatformFrom } from "@mend/sealant/test-client";
import { ResourceRuntime, ServiceActions, readOnlyPreviewsOffLayer } from "@mend/sessions";
import {
  makeMemoryCaptureStore,
  adapterLayer,
  echo,
  fakeForward,
  previewsRepoOf,
  refusal,
  scriptedSealant,
  sealantLaunchLayer,
  servedSocketApis,
  setup,
  withEngine,
  type World,
  engineServices,
} from "@mend/sessions/testing";
import type { CreateOptions } from "@sealant/sdk";
import { Effect, Layer, Schedule } from "effect";
import { expect, it } from "vitest";

import { PreviewTargets } from "../src/preview-targets.ts";
import { localForwards } from "./support/preview-forward.ts";
import { APP_PORT, gatewayWorld, PREVIEWS, send } from "./support/preview-gateway-world.ts";

const OWNER = "user-fixture";

const noPrincipal = new SealantPlatformError({
  code: "NO_PRINCIPAL",
  status: null,
  message: "no Sealant principal",
  cause: null,
});

const principalPlatform = (
  opened: Array<ReadonlyArray<string>> = [],
  control = { stopped: false, failResume: false, resumes: 0 },
) =>
  sealantPlatformFrom(
    Effect.map(sealantPlatform, (client) => {
      const asSomeone = <A, E, R>(call: Effect.Effect<A, E, R>) =>
        Effect.gen(function* () {
          const principal = yield* SealantPrincipal;
          return principal.kind === "user" ? yield* call : yield* noPrincipal;
        });
      return {
        ...client,
        createWorkspace: (options, launch) =>
          asSomeone(
            Effect.gen(function* () {
              if (control.stopped) {
                control.resumes += 1;
                if (control.failResume)
                  return yield* new SealantPlatformError({
                    code: "resume_failed",
                    status: 503,
                    message: "resume failed",
                    cause: null,
                  });
              }
              const workspace = yield* client.createWorkspace(options, launch);
              control.stopped = false;
              return workspace;
            }),
          ),
        workspaceStatus: (workspaceId) =>
          asSomeone(
            client
              .workspaceStatus(workspaceId)
              .pipe(Effect.map((status) => (control.stopped ? "stopped" : status))),
          ),
        openSession: (workspaceId, argv, options) =>
          asSomeone(
            Effect.andThen(
              Effect.sync(() => opened.push(argv)),
              client.openSession(workspaceId, argv, options),
            ),
          ),
      };
    }),
  ).pipe(Layer.provide(sealantLaunchLayer(Array<CreateOptions>())));

const workspacePort = (world: { current: World | null }) =>
  adapterLayer(
    scriptedSealant(async () => {
      const live = [...(world.current?.processes.values() ?? [])].some(
        (process) =>
          process.kind === "service" &&
          process.exitedAt === null &&
          process.sealantSessionId !== null,
      );
      if (!live) throw refusal("connection-refused");
      return fakeForward(echo).forward;
    }).layer,
  );

const serveApp = Effect.acquireRelease(
  Effect.callback<http.Server>((resume) => {
    const server = http.createServer((_request, response) => response.end("started"));
    server.listen(0, "127.0.0.1", () => {
      resume(Effect.succeed(server));
    });
  }),
  (server) =>
    Effect.callback<void>((resume) => {
      server.close(() => resume(Effect.void));
    }),
);

const stagePreview = (world: World, tmp: string) =>
  Effect.gen(function* () {
    const project = yield* setup(tmp, world);
    const engine = yield* engineServices;
    const session = yield* engine.sessionCreate.provision({
      projectId: project.id,
      harness: "codex",
      label: null,
      name: null,
      ownerUserId: OWNER,
      start: { kind: "base", base: null },
    });
    yield* engine.launches.launch(session.id, ["codex"]);
    const web = yield* engine.services.runService(
      session.id,
      ["pnpm", "dev"],
      APP_PORT,
      "web",
      "tcp",
      "http",
      { kind: "person", userId: OWNER },
    );
    const row = world.sessions.get(session.id);
    if (row?.sealantWorkspaceId == null) return yield* Effect.die("no live workspace");
    const preview: Preview = {
      id: PreviewId.make(PREVIEWS.web.id),
      label: PreviewLabel.make(PREVIEWS.web.label),
      projectId: project.id,
      worktreeId: row.worktreeId,
      serviceName: "web",
      state: "kept",
      scope: "worktree",
    };
    world.previews.set(preview.id, preview);

    const app = yield* serveApp;
    const address = app.address();
    if (address === null || typeof address === "string") return yield* Effect.die("no port");
    const forwards = localForwards([
      {
        workspaceId: row.sealantWorkspaceId,
        port: APP_PORT,
        entry: { kind: "listen", localPort: address.port },
      },
    ]);
    const sessionRows = Layer.mock(SessionsRepo, {
      byId: (id) => {
        const found = world.sessions.get(id);
        return found === undefined ? Effect.die("no fixture session") : Effect.succeed(found);
      },
    });
    const processRows = Layer.mock(SessionProcessesRepo, {
      launchOf: (id) => Effect.succeed(world.launches.get(id) ?? null),
      byId: (id) => Effect.succeed(world.processes.get(id) ?? null),
    });
    const gateway = yield* gatewayWorld({
      // Fresh: the engine built the forward adapter over its own platform in this memo map.
      forwards: Layer.fresh(forwards.layer),
      targets: PreviewTargets.layer.pipe(
        Layer.provide(previewsRepoOf(world)),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ServiceActions, engine.services),
            sessionRows,
            processRows,
            ResourceRuntime.layerNone,
            readOnlyPreviewsOffLayer,
          ),
        ),
      ),
      settings: { startHoldMs: 20_000 },
    });
    const request = () =>
      Effect.promise(() =>
        send(gateway.port, {
          host: gateway.hostOf("web"),
          path: "/",
          headers: { cookie: gateway.cookieFor("carol", "web") },
        }),
      );
    return { engine, session, service: web.service, request };
  });

it("a request to a stopped preview starts it through the engine, as its session's owner", async () => {
  const known: { current: World | null } = { current: null };
  await withEngine(
    (world, tmp) =>
      Effect.gen(function* () {
        known.current = world;
        const { engine, service, request } = yield* stagePreview(world, tmp);
        yield* engine.services.stopService(service.id, {
          kind: "system",
          reason: "idle",
        });
        const reply = yield* request();
        expect(reply.body, "the started Service answered").toBe("started");
        expect(reply.status).toBe(200);
      }),
    {
      sealantLayer: principalPlatform(),
      forwardAdapterLayer: workspacePort(known),
    },
  );
});

it("a person's Stop serves the agent's own run while it lasts, then starts nothing until a person's Start", async () => {
  const known: { current: World | null } = { current: null };
  const opened: Array<ReadonlyArray<string>> = [];
  await withEngine(
    (world, tmp) =>
      Effect.gen(function* () {
        known.current = world;
        const { engine, session, service, request } = yield* stagePreview(world, tmp);
        yield* engine.services.stopService(service.id, {
          kind: "person",
          userId: OWNER,
        });
        expect((yield* request()).status, "the person's Stop holds").toBe(503);

        const agent = servedSocketApis.get(session.id);
        if (agent === undefined) return yield* Effect.die("the session serves no socket");
        yield* agent.runService(["pnpm", "dev"], APP_PORT, "web", "tcp", "http");
        const served = yield* request();
        expect(served.body, "the agent's run is served").toBe("started");
        expect(served.status).toBe(200);

        yield* agent.stopService(service.id);
        const opens = opened.length;
        const stopped = yield* request().pipe(
          Effect.repeat({
            // A request in flight when the gateway sees the run end is answered "the preview
            // restarted", also with a 503. Only the Stop's own page ends the wait.
            until: (reply) => reply.status === 503 && reply.body.includes("stopped the preview"),
            schedule: Schedule.spaced("100 millis"),
            times: 50,
          }),
        );
        expect(stopped.body, "the Stop holds again once the run ends").toContain(
          "stopped the preview",
        );
        expect(opened.length, "a request starts nothing").toBe(opens);

        yield* engine.services.runService(
          session.id,
          ["pnpm", "dev"],
          APP_PORT,
          "web",
          "tcp",
          "http",
          {
            kind: "person",
            userId: OWNER,
          },
        );
        yield* engine.services.stopService(service.id, {
          kind: "system",
          reason: "idle",
        });
        const woken = yield* request().pipe(
          Effect.repeat({
            until: (reply) => reply.status === 200,
            schedule: Schedule.spaced("100 millis"),
            times: 50,
          }),
        );
        expect(woken.body, "a person's Start lets a request start it again").toBe("started");
      }),
    {
      sealantLayer: principalPlatform(opened),
      forwardAdapterLayer: workspacePort(known),
    },
  );
});

for (const failResume of [false, true]) {
  it(`capture preview visit ${failResume ? "reports a failed resume once" : "restores the workspace and answers"} without an agent`, async () => {
    const known: { current: World | null } = { current: null };
    const captured = makeMemoryCaptureStore();
    const opened: Array<ReadonlyArray<string>> = [];
    const control = { stopped: false, failResume: false, resumes: 0 };
    await withEngine(
      (world, tmp) =>
        Effect.gen(function* () {
          known.current = world;
          const { engine, session, service, request } = yield* stagePreview(world, tmp);
          yield* engine.services.stopService(service.id, { kind: "system", reason: "idle" });
          const lease = captured.leases.get(session.worktreeId);
          if (lease === undefined) return yield* Effect.die("no lease");
          lease.expiresAt = 0;
          control.stopped = true;
          control.failResume = failResume;
          opened.length = 0;
          const reply = yield* request();
          if (failResume) {
            expect(reply.status).toBe(503);
            expect(reply.body).toContain("resume the session in Mend");
            const again = yield* request();
            expect(again.status).toBe(503);
            expect(again.body).toContain("resume the session in Mend");
            expect(opened).toEqual([]);
          } else {
            expect(reply.status).toBe(200);
            expect(reply.body).toBe("started");
            expect(opened).toHaveLength(2);
            expect(opened[0]?.at(-1)).toBe("zsh");
            expect(opened[1]).toEqual(["pnpm", "dev"]);
          }
          expect(control.resumes).toBe(1);
        }),
      {
        captured,
        sealantLayer: principalPlatform(opened, control),
        forwardAdapterLayer: workspacePort(known),
      },
    );
  });
}
