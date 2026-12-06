import { createServer, type IncomingHttpHeaders } from "node:http";

import { enabledTelemetryLayer, telemetryLayer, telemetrySettings } from "@mend/telemetry";
import { codex, Sealant } from "@sealant/sdk";
import {
  listWorkspacesOp,
  resolveInternalConfig,
  SealantApiClientLayer,
} from "@sealant/sdk/effect";
import { ConfigProvider, Effect, Layer, Option } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { afterEach, describe, expect, it } from "vitest";

import { SealantClients } from "./client.ts";
import { SealantEnv } from "./config.ts";
import { SealantIdentityStore } from "./identity.ts";
import { PrincipalSealantProcesses } from "./platform-processes.ts";
import { PrincipalSealantWorkspaces } from "./platform-workspaces.ts";
import { PrincipalSealantPlatformLayer } from "./principal-platform-layer.ts";
import { asSealantUser } from "./principal.ts";
import { SealantSdkLayer } from "./sdk.ts";

const TRACE_HEADERS = ["traceparent", "tracestate", "baggage", "b3", "sentry-trace"];

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
}

/** A sealant that keeps each request's headers; `respond` overrides the default JSON answer. */
const serve = async (
  respond?: (request: RecordedRequest) => { readonly status?: number; readonly body: unknown },
) => {
  const seen: Array<RecordedRequest> = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const recorded: RecordedRequest = {
      method: request.method ?? "GET",
      path: url.pathname,
      headers: request.headers,
    };
    seen.push(recorded);
    const answered = respond?.(recorded) ?? { body: { data: [], nextCursor: null } };
    response.writeHead(answered.status ?? 200, { "content-type": "application/json" });
    response.end(JSON.stringify(answered.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return { baseUrl: `http://127.0.0.1:${port}`, seen };
};

/** Telemetry as a Mend server with no `SENTRY_DSN` has it (SLNT-1404). */
const withoutDsn = telemetryLayer({ name: "mend-test" }).pipe(
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
  Layer.orDie,
);

const traceHeadersOf = (headers: IncomingHttpHeaders) =>
  TRACE_HEADERS.filter((name) => headers[name] !== undefined);

describe("a Mend server with telemetry off", () => {
  it("sends sealant no trace header, through the SDK's Effect core or its facade", async () => {
    const sealant = await serve();
    const facade = new Sealant({ baseUrl: sealant.baseUrl });
    closers.push(() => facade.close());
    await Effect.runPromise(
      Effect.gen(function* () {
        // Only the headers are read: neither call needs to succeed.
        yield* Effect.exit(listWorkspacesOp({ ownerUserId: "user-1" }));
        yield* Effect.exit(Effect.tryPromise(() => facade.workspaces.list()));
      }).pipe(
        Effect.withSpan("mend.test.request"),
        Effect.provide(
          SealantApiClientLayer.layerFromInternalConfig(
            resolveInternalConfig({ baseUrl: sealant.baseUrl }),
          ),
        ),
        Effect.provide(withoutDsn),
      ),
    );
    expect(sealant.seen.length).toBeGreaterThanOrEqual(2);
    for (const request of sealant.seen) expect(traceHeadersOf(request.headers)).toEqual([]);
  });
});

describe("a Mend server with telemetry on", () => {
  it("traces workspace create but keeps readiness and exec polling untraced (SLNT-1438)", async () => {
    const now = "2026-11-29T00:00:00.000Z";
    let workspaceGets = 0;
    let runGets = 0;
    const workspaceWire = (status: string) => ({
      workspaceId: "ws_1",
      name: "mend-test",
      ownerUserId: "su-1",
      status,
      registryId: "default",
      repository: "repo.git",
      tag: "latest",
      createdAt: now,
      updatedAt: now,
    });
    const runWire = (status: string) => ({
      runId: "run_1",
      workspaceId: "ws_1",
      ownerUserId: "su-1",
      harnessId: "exec",
      mode: "one-shot",
      status,
      exitCode: status === "completed" ? 0 : null,
      createdAt: now,
      updatedAt: now,
    });
    const sealant = await serve((request) => {
      if (request.method === "POST" && request.path === "/v1/workspaces") {
        return { status: 202, body: workspaceWire("queued") };
      }
      if (request.method === "GET" && request.path === "/v1/workspaces/ws_1") {
        workspaceGets += 1;
        return { body: workspaceWire(workspaceGets >= 2 ? "ready" : "queued") };
      }
      if (request.method === "POST" && request.path === "/v1/workspaces/ws_1/exec") {
        return { status: 202, body: runWire("running") };
      }
      if (request.method === "GET" && request.path === "/v1/runs/run_1") {
        runGets += 1;
        return { body: runWire(runGets >= 2 ? "completed" : "running") };
      }
      if (request.method === "GET" && request.path === "/v1/runs/run_1/timeline") {
        return {
          body: {
            runId: "run_1",
            items: [],
            nextCursor: null,
          },
        };
      }
      if (request.method === "GET" && request.path === "/v1/runs/run_1/scrollback") {
        return { body: { contentBase64: "", truncated: false, totalBytes: 0 } };
      }
      if (request.method === "GET" && request.path === "/v1/runs/run_1/changes") {
        return { body: { runId: "run_1", status: "available", files: [], diff: "" } };
      }
      return {
        status: 404,
        body: { _tag: "NotFound", message: `${request.method} ${request.path}` },
      };
    });

    const settings = telemetrySettings({
      SENTRY_DSN: "https://0123456789abcdef0123456789abcdef@sentry.example.test/3",
    });
    if (settings === null) throw new Error("expected telemetry settings");
    const telemetry = enabledTelemetryLayer(
      settings,
      { name: "mend-test" },
      {
        otlp: Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}"))),
          ),
        ),
      },
    );

    const layer = Layer.merge(
      telemetry,
      PrincipalSealantPlatformLayer.pipe(
        Layer.provide(SealantClients.layer),
        Layer.provide(SealantSdkLayer),
        Layer.provide(
          Layer.succeed(SealantEnv, { baseUrl: sealant.baseUrl, serviceKey: Option.none() }),
        ),
        Layer.provide(
          Layer.succeed(SealantIdentityStore, {
            user: () =>
              Effect.succeed({ id: "user-1", email: "user-1@example.test", name: "User" }),
            sealantUserId: () => Effect.succeed("su-1"),
            record: () => Effect.void,
          }),
        ),
      ),
    );

    let watchPolled = false;
    await Effect.runPromise(
      Effect.gen(function* () {
        const clientWorkspaces = yield* PrincipalSealantWorkspaces;
        const clientProcesses = yield* PrincipalSealantProcesses;
        const workspace = yield* clientWorkspaces.createWorkspace(
          {
            repository: "https://example.test/org/repo.git",
            harness: codex(),
          },
          undefined,
          (workspaceId) =>
            clientWorkspaces.launchProgress(workspaceId).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  watchPolled = true;
                }),
              ),
              Effect.asVoid,
              Effect.ignore,
            ),
        );
        yield* clientProcesses.exec(workspace.id, ["true"]);
      }).pipe(
        asSealantUser("user-1"),
        Effect.withSpan("mend.session.launch"),
        Effect.provide(layer),
        Effect.scoped,
      ),
    );
    expect(watchPolled).toBe(true);

    const create = sealant.seen.find(
      (request) => request.method === "POST" && request.path === "/v1/workspaces",
    );
    expect(create?.headers["traceparent"]).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

    const readiness = sealant.seen.filter(
      (request) => request.method === "GET" && request.path === "/v1/workspaces/ws_1",
    );
    expect(readiness.length).toBeGreaterThanOrEqual(2);
    for (const request of readiness) expect(traceHeadersOf(request.headers)).toEqual([]);

    const execCalls = sealant.seen.filter(
      (request) =>
        request.path === "/v1/workspaces/ws_1/exec" || request.path.startsWith("/v1/runs/run_1"),
    );
    expect(execCalls.length).toBeGreaterThanOrEqual(3);
    for (const request of execCalls) expect(traceHeadersOf(request.headers)).toEqual([]);
  });
});
