import * as http from "node:http";
import type { AddressInfo } from "node:net";

import { it } from "@mend/test-ci/effect-vitest";
import { codex, SealantApiError } from "@sealant/sdk";
import { Effect, Layer, Option } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect } from "vitest";

import { SealantClients } from "./client.ts";
import { SealantEnv } from "./config.ts";
import { SealantIdentityStore } from "./identity.ts";
import { PrincipalSealantProcesses } from "./platform-processes.ts";
import { PrincipalSealantRuns } from "./platform-runs.ts";
import { PrincipalSealantWorkspaces } from "./platform-workspaces.ts";
import { PrincipalSealantPlatformLayer } from "./principal-platform-layer.ts";
import { asSealantUser } from "./principal.ts";
import { withSealantRequestPriority } from "./request-priority.ts";
import { SealantSdkLayer } from "./sdk.ts";

/** What each request told sealant: whose it is and how urgent. */
interface Seen {
  readonly method: string;
  readonly path: string;
  readonly owner: string | null;
  readonly priority: string | null;
  readonly idempotencyKey: string | null;
  readonly body: unknown;
}

const seen: Array<Seen> = [];
/** What `GET /v1/workspaces/:id` answers, per workspace; a workspace not here reads as ready. */
const workspaceReads = new Map<string, () => Record<string, unknown>>();
let server: http.Server;
let baseUrl = "";

const at = "2026-11-29T10:00:00.000Z";

const sessionWire = (sessionId: string, ownerUserId: string) => ({
  sessionId,
  workspaceId: "ws-1",
  runId: "run-1",
  ownerUserId,
  status: "running",
  argv: ["codex"],
  cols: 80,
  rows: 24,
  mode: "pipe",
  outputHighWater: "41",
  createdAt: at,
});

const workspaceWire = (workspaceId: string, ownerUserId: string, status: string) => ({
  workspaceId,
  name: `mend-${workspaceId}`,
  ownerUserId,
  status,
  registryId: "default",
  repository: "repo.git",
  tag: "latest",
  createdAt: at,
  updatedAt: at,
});

const execSyncWire = (ownerUserId: string, stdout: string) => ({
  run: {
    runId: `run-${ownerUserId}`,
    workspaceId: "ws-1",
    ownerUserId,
    harnessId: "exec",
    mode: "one-shot",
    status: "completed",
    exitCode: 0,
    createdAt: at,
    updatedAt: at,
  },
  results: [{ exitCode: 0, stdout, stderr: "", truncated: false }],
});

beforeAll(async () => {
  server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    request.on("end", () => {
      const url = new URL(request.url ?? "/", "http://sealant.test");
      const payload: unknown = body === "" ? null : JSON.parse(body);
      const bodyOwner =
        typeof payload === "object" && payload !== null && "ownerUserId" in payload
          ? String(payload.ownerUserId)
          : null;
      const owner = url.searchParams.get("ownerUserId") ?? bodyOwner;
      const priority = request.headers["x-sealant-request-priority"];
      const idempotencyKey = request.headers["idempotency-key"];
      seen.push({
        method: request.method ?? "",
        path: url.pathname,
        owner,
        priority: typeof priority === "string" ? priority : null,
        idempotencyKey: typeof idempotencyKey === "string" ? idempotencyKey : null,
        body: payload,
      });
      const answer = (status: number, value: unknown) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(value));
      };
      const session = /^\/v1\/sessions\/([^/]+)$/.exec(url.pathname);
      if (request.method === "GET" && session !== null && owner !== null) {
        return answer(200, sessionWire(session[1] ?? "", owner));
      }
      if (request.method === "POST" && url.pathname === "/v1/workspaces/ws-1/exec-sync") {
        return answer(200, execSyncWire(owner ?? "", `hello ${owner ?? ""}`));
      }
      if (request.method === "POST" && url.pathname === "/v1/workspaces" && owner !== null) {
        const key =
          typeof payload === "object" && payload !== null && "idempotencyKey" in payload
            ? String(payload.idempotencyKey)
            : "";
        if (key === "key-login-refused") {
          return answer(409, {
            _tag: "WorkspaceConflictError",
            code: "connected-account-invalid",
            provider: "codex",
            message: "The codex connected account needs reconnecting.",
          });
        }
        return answer(202, {
          ...workspaceWire("ws-new", owner, "queued"),
          ...(key === "key-replayed" ? { replayed: true } : {}),
        });
      }
      const stop = /^\/v1\/workspaces\/([^/]+)\/stop$/.exec(url.pathname);
      if (request.method === "POST" && stop !== null) {
        const workspaceId = stop[1] ?? "";
        workspaceReads.set(workspaceId, () => ({ status: "stopped" }));
        const attested = typeof payload === "object" && payload !== null && "completion" in payload;
        return answer(202, {
          workspaceId,
          status: "running",
          ...(attested ? { completion: { outcome: "accepted" } } : {}),
        });
      }
      const workspace = /^\/v1\/workspaces\/([^/]+)$/.exec(url.pathname);
      if (request.method === "GET" && workspace !== null && owner !== null) {
        const workspaceId = workspace[1] ?? "";
        const read = workspaceReads.get(workspaceId)?.() ?? { status: "ready" };
        return answer(200, { ...workspaceWire(workspaceId, owner, "ready"), ...read });
      }
      const loss = /^\/v1\/runs\/([^/]+)\/loss$/.exec(url.pathname);
      if (request.method === "GET" && loss !== null && owner !== null) {
        return answer(200, {
          runId: loss[1] ?? "",
          droppedEventCount: "0",
          sequenceGapCount: 0,
          watchOverflowCount: 0,
          earlyClose: false,
          spans: [],
        });
      }
      const run = /^\/v1\/runs\/([^/]+)(\/timeline)?$/.exec(url.pathname);
      if (request.method === "GET" && run !== null && owner !== null) {
        const runId = run[1] ?? "";
        if (run[2] === undefined) return answer(200, { ...execSyncWire(owner, "").run, runId });
        return answer(200, {
          runId,
          items: [
            {
              eventId: "ev-1",
              sequence: "1",
              captureMethod: 1,
              confidence: 1,
              occurredAt: at,
              summary: "started",
              kind: "processStarted",
              processId: "p-1",
              ref: { executable: "git", argCount: 1, args: [] },
            },
          ],
          nextCursor: null,
        });
      }
      answer(404, { _tag: "WorkspaceNotFoundError", message: "not in test" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address: AddressInfo | string | null = server.address();
  if (address === null || typeof address === "string") throw new Error("no loopback port");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  seen.length = 0;
  workspaceReads.clear();
});

/** Each request sealant was sent, as `owner priority METHOD path`, in the order sent. */
const sent = (from: ReadonlyArray<Seen> = seen) =>
  from.map(({ method, path, owner, priority }) => `${owner} ${priority} ${method} ${path}`);

/** Requests about workspaces and runs: the events channel's own attempts are left out. */
const platformRequests = () =>
  seen.filter(({ path }) => path.startsWith("/v1/workspaces") || path.startsWith("/v1/runs"));

/** The server's composition: one SDK layer under the per-principal client. */
const platform = () =>
  PrincipalSealantPlatformLayer.pipe(
    Layer.provide(SealantClients.layer),
    Layer.provide(SealantSdkLayer),
    Layer.provide(Layer.succeed(SealantEnv, { baseUrl, serviceKey: Option.none() })),
    Layer.provide(
      Layer.succeed(SealantIdentityStore, {
        user: (userId) =>
          Effect.succeed({ id: userId, email: `${userId}@mend.test`, name: userId }),
        sealantUserId: (userId) => Effect.succeed(`su-${userId}`),
        record: () => Effect.void,
      }),
    ),
  );

describe("one shared SDK layer for every person", () => {
  it.effect("acts for each fiber's own principal and priority, concurrently", () =>
    Effect.gen(function* () {
      const sealantProcesses = yield* PrincipalSealantProcesses;
      const call = (userId: string, priority: "normal" | "interactive") =>
        Effect.all([
          sealantProcesses.execSync("ws-1", ["git", "status"]),
          sealantProcesses.sessionStatus("ws-1", `ses-${userId}`),
        ]).pipe(withSealantRequestPriority(priority), asSealantUser(userId));

      const [[mariaExec, mariaSession], [joaoExec, joaoSession]] = yield* Effect.all(
        [call("maria", "interactive"), call("joao", "normal")],
        { concurrency: "unbounded" },
      );

      // Each answer is the caller's own: nothing one fiber set reached the other's requests.
      expect(mariaExec).toMatchObject({
        exitCode: 0,
        stdout: "hello su-maria",
        runId: "run-su-maria",
      });
      expect(joaoExec).toMatchObject({
        exitCode: 0,
        stdout: "hello su-joao",
        runId: "run-su-joao",
      });
      expect(mariaSession.ownerUserId).toBe("su-maria");
      expect(joaoSession.outputHighWater).toBe("41");
      expect(
        seen.map(({ path, owner, priority }) => `${owner} ${priority} ${path}`).toSorted(),
      ).toEqual([
        "su-joao normal /v1/sessions/ses-joao",
        "su-joao normal /v1/workspaces/ws-1/exec-sync",
        "su-maria interactive /v1/sessions/ses-maria",
        "su-maria interactive /v1/workspaces/ws-1/exec-sync",
      ]);
    }).pipe(Effect.provide(platform())),
  );

  it.effect("reads a run's commands on the shared SDK, as each call's owner and priority", () =>
    Effect.gen(function* () {
      const sealantRuns = yield* PrincipalSealantRuns;
      // No facade per call: the record is read straight from its timeline, without the facade's
      // read of the run first, so whoever asks next is not answered as whoever asked first.
      const commands = (userId: string, priority: "normal" | "interactive") =>
        sealantRuns
          .recordCommands(`run-${userId}`)
          .pipe(withSealantRequestPriority(priority), asSealantUser(userId));

      const [maria, joao, mariaAgain] = yield* Effect.all(
        [commands("maria", "interactive"), commands("joao", "normal"), commands("maria", "normal")],
        { concurrency: "unbounded" },
      );

      for (const read of [maria, joao, mariaAgain]) {
        expect(read.map((command) => command.executable)).toEqual(["git"]);
      }
      expect(
        seen.map(({ path, owner, priority }) => `${owner} ${priority} ${path}`).toSorted(),
      ).toEqual([
        "su-joao normal /v1/runs/run-joao/timeline",
        "su-maria interactive /v1/runs/run-maria/timeline",
        "su-maria normal /v1/runs/run-maria/timeline",
      ]);
    }).pipe(Effect.provide(platform())),
  );

  it.effect("audits a run's record on the shared SDK: its commands, transcript and loss", () =>
    Effect.gen(function* () {
      const sealantRuns = yield* PrincipalSealantRuns;
      const audit = yield* sealantRuns
        .recordAudit("run-maria")
        .pipe(withSealantRequestPriority("interactive"), asSealantUser("maria"));

      expect(audit.commands.map((command) => command.executable)).toEqual(["git"]);
      expect(audit.transcript).toContain("git");
      expect(audit.loss).toMatchObject({ complete: true });
      expect(sent().toSorted()).toEqual([
        "su-maria interactive GET /v1/runs/run-maria/loss",
        "su-maria interactive GET /v1/runs/run-maria/timeline",
        "su-maria interactive GET /v1/runs/run-maria/timeline",
      ]);
    }).pipe(Effect.provide(platform())),
  );

  it.live("creates a workspace on the shared SDK and waits until it is ready", () =>
    Effect.gen(function* () {
      const sealantWorkspaces = yield* PrincipalSealantWorkspaces;
      const created = yield* sealantWorkspaces
        .createWorkspace(
          { repository: "https://example.test/org/repo.git", harness: codex() },
          {
            idempotencyKey: "key-1",
          },
        )
        .pipe(withSealantRequestPriority("interactive"), asSealantUser("maria"));

      expect(created).toEqual({ id: "ws-new", name: "mend-ws-new" });
      const [create, ...reads] = platformRequests();
      // The key goes in the header too, which only the SDK's Effect create sends.
      expect(create).toMatchObject({
        method: "POST",
        path: "/v1/workspaces",
        owner: "su-maria",
        priority: "interactive",
        idempotencyKey: "key-1",
      });
      expect(reads.length).toBeGreaterThanOrEqual(1);
      expect(new Set(sent(reads))).toEqual(
        new Set(["su-maria interactive GET /v1/workspaces/ws-new"]),
      );
    }).pipe(Effect.provide(platform())),
  );

  it.live("keeps a refused create's code and the login it refused, as the facade gave them", () =>
    Effect.gen(function* () {
      const sealantWorkspaces = yield* PrincipalSealantWorkspaces;
      // What a launch's create ladder reads (`refusedAccountOf`): the reason and the provider.
      const refused = yield* Effect.flip(
        sealantWorkspaces
          .createWorkspace(
            { repository: "https://example.test/org/repo.git", harness: codex() },
            { idempotencyKey: "key-login-refused" },
          )
          .pipe(asSealantUser("maria")),
      );
      expect(refused).toMatchObject({
        code: "connected-account-invalid",
        status: 409,
        provider: "codex",
        message: "The codex connected account needs reconnecting.",
      });
      expect(refused.cause).toBeInstanceOf(SealantApiError);
    }).pipe(Effect.provide(platform())),
  );

  it.live("fails a launch that settled where it will never be ready with the facade's code", () =>
    Effect.gen(function* () {
      const sealantWorkspaces = yield* PrincipalSealantWorkspaces;
      const create = sealantWorkspaces
        .createWorkspace({ repository: "https://example.test/org/repo.git", harness: codex() })
        .pipe(asSealantUser("maria"));

      workspaceReads.set("ws-new", () => ({
        status: "failed",
        error: { message: "the image build stopped", code: "image-build-stalled" },
      }));
      const stalled = yield* Effect.flip(create);
      expect(stalled.code).toBe("workspace_image_build_stalled");
      expect(stalled.message).toMatch(/^the workspace image build stopped making progress/);

      workspaceReads.set("ws-new", () => ({
        status: "failed",
        error: {
          message: "Boat refused the key",
          code: "boat-refused",
          boat: { kind: "key-refused", retryable: false },
        },
      }));
      const refused = yield* Effect.flip(create);
      expect(refused.code).toBe("workspace_not_ready");
      expect(refused.boat).toMatchObject({ kind: "key-refused", retryable: false });
    }).pipe(Effect.provide(platform())),
  );

  it.live("stops a launch it started once its readiness bound runs out, not a replayed one", () =>
    Effect.gen(function* () {
      const sealantWorkspaces = yield* PrincipalSealantWorkspaces;
      workspaceReads.set("ws-new", () => ({ status: "queued" }));
      const create = (key: string) =>
        sealantWorkspaces
          .createWorkspace(
            {
              repository: "https://example.test/org/repo.git",
              harness: codex(),
              readyTimeoutMs: 50,
            },
            {
              idempotencyKey: key,
            },
          )
          .pipe(asSealantUser("maria"));

      const started = yield* Effect.flip(create("key-1"));
      expect(started.code).toBe("workspace_ready_timeout");
      expect(started.message).toMatch(/A stop was requested/);
      // A stop asks at `interactive`, as the SDK asks every stop.
      expect(sent(platformRequests())).toContain(
        "su-maria interactive POST /v1/workspaces/ws-new/stop",
      );

      seen.length = 0;
      workspaceReads.set("ws-new", () => ({ status: "queued" }));
      const replayed = yield* Effect.flip(create("key-replayed"));
      expect(replayed.code).toBe("workspace_ready_timeout");
      expect(replayed.message).not.toMatch(/stop/);
      expect(platformRequests().map(({ path }) => path)).not.toContain(
        "/v1/workspaces/ws-new/stop",
      );
    }).pipe(Effect.provide(platform())),
  );

  it.live("stops a workspace on the shared SDK, its completion attestation sent whole", () =>
    Effect.gen(function* () {
      const sealantWorkspaces = yield* PrincipalSealantWorkspaces;
      workspaceReads.set("ws-1", () => ({ status: "running" }));
      const completion = {
        captureN: 41,
        epoch: 3,
        executorId: "container-7f3a",
        launchId: "launch:s:1:k",
        sealedAt: "2026-09-28T00:00:11.000Z",
      };
      const answer = yield* sealantWorkspaces
        .stopWorkspace("ws-1", { completion })
        .pipe(withSealantRequestPriority("interactive"), asSealantUser("maria"));

      expect(answer).toMatchObject({
        state: "stopped",
        completion: { outcome: "accepted", detail: null },
      });
      const [stop] = platformRequests();
      // No read of the workspace first: the facade's `workspaces.get` is gone.
      expect(stop).toMatchObject({
        method: "POST",
        path: "/v1/workspaces/ws-1/stop",
        owner: "su-maria",
        priority: "interactive",
        body: { ownerUserId: "su-maria", completion },
      });
    }).pipe(Effect.provide(platform())),
  );

  it.effect("refuses a call made for nobody before anything is sent", () =>
    Effect.gen(function* () {
      const sealantProcesses = yield* PrincipalSealantProcesses;
      const refused = yield* Effect.flip(sealantProcesses.execSync("ws-1", ["true"]));
      expect(refused.code).toBe("NO_PRINCIPAL");
      expect(seen).toEqual([]);
    }).pipe(Effect.provide(platform())),
  );

  it.effect("keeps a run that did not complete from reading as an answer", () =>
    Effect.gen(function* () {
      const sealantProcesses = yield* PrincipalSealantProcesses;
      const refused = yield* Effect.flip(
        sealantProcesses.execSync("ws-1", []).pipe(asSealantUser("maria")),
      );
      expect(refused.code).toBe("invalid_argv");
      expect(seen).toEqual([]);
    }).pipe(Effect.provide(platform())),
  );
});
