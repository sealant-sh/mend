import * as http from "node:http";
import type { AddressInfo } from "node:net";

import { it } from "@mend/test-ci/effect-vitest";
import { Effect, Layer, Option } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect } from "vitest";

import { SealantClients } from "./client.ts";
import { SealantEnv } from "./config.ts";
import { SealantIdentityStore } from "./identity.ts";
import { PrincipalSealantProcesses } from "./platform-processes.ts";
import { PrincipalSealantRuns } from "./platform-runs.ts";
import { PrincipalSealantPlatformLayer } from "./principal-platform-layer.ts";
import { asSealantUser } from "./principal.ts";
import { withSealantRequestPriority } from "./request-priority.ts";
import { SealantSdkLayer } from "./sdk.ts";

/** What each request told sealant: whose it is and how urgent. */
interface Seen {
  readonly path: string;
  readonly owner: string | null;
  readonly priority: string | null;
}

const seen: Array<Seen> = [];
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
      seen.push({
        path: url.pathname,
        owner,
        priority: typeof priority === "string" ? priority : null,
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
});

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

  it.effect(
    "builds a facade for each call it needs one for, as that call's owner and priority",
    () =>
      Effect.gen(function* () {
        const sealantRuns = yield* PrincipalSealantRuns;
        // The decoded record is composed on the SDK's facade alone: one facade per call, never one
        // kept per person, so whoever asks next is not answered as whoever asked first.
        const commands = (userId: string, priority: "normal" | "interactive") =>
          sealantRuns
            .recordCommands(`run-${userId}`)
            .pipe(withSealantRequestPriority(priority), asSealantUser(userId));

        const [maria, joao, mariaAgain] = yield* Effect.all(
          [
            commands("maria", "interactive"),
            commands("joao", "normal"),
            commands("maria", "normal"),
          ],
          { concurrency: "unbounded" },
        );

        for (const read of [maria, joao, mariaAgain]) {
          expect(read.map((command) => command.executable)).toEqual(["git"]);
        }
        expect(
          seen.map(({ path, owner, priority }) => `${owner} ${priority} ${path}`).toSorted(),
        ).toEqual([
          "su-joao normal /v1/runs/run-joao",
          "su-joao normal /v1/runs/run-joao/timeline",
          "su-maria interactive /v1/runs/run-maria",
          "su-maria interactive /v1/runs/run-maria/timeline",
          "su-maria normal /v1/runs/run-maria",
          "su-maria normal /v1/runs/run-maria/timeline",
        ]);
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
