import { createServer } from "node:http";

import { NodeHttpServer } from "@effect/platform-node";
import { SessionProcessId } from "@mend/domain";
import { type PlatformSession, SealantPlatformError, SealantPrincipal } from "@mend/sealant";
import { sealantPlatformMock } from "@mend/sealant/test-client";
import { WorkspaceCaller } from "@mend/sessions";
import { it } from "@mend/test-ci/effect-vitest";
import { Effect, Layer, Stream } from "effect";
import { HttpRouter } from "effect/http";
import { afterEach, describe, expect } from "vitest";

import {
  CAROL_SHELL_IN_SHARED_A,
  createTenancyWorld,
  type HarnessUser,
  ids,
} from "../../test/support/tenancy-harness.ts";
import { ProjectAccess } from "../access.ts";
import { Budgets, DEFAULT_BUDGET_LIMITS, makeBudgets } from "../budgets.ts";
import { ConnectionRegistry, makeConnectionRegistry } from "../connections.ts";
import { logResumeFrom, ProcessLogStreamRoutes } from "./process-log-stream.ts";

const encoder = new TextEncoder();

/** What the platform recorded of the process: three output records, from sequence 4. */
const JOURNAL = [
  { sequence: 4n, data: encoder.encode("listening on :3000\n") },
  { sequence: 5n, data: encoder.encode("GET / 200\n") },
  { sequence: 6n, data: encoder.encode("GET /checkout 200\n") },
];

/** One frame of the body: its `id:` when it had one, and its data as JSON. */
interface Frame {
  readonly id: string | undefined;
  readonly data: unknown;
}

const framesOf = (body: string): ReadonlyArray<Frame> =>
  body
    .split("\n\n")
    .filter((block) => block.trim() !== "" && !block.startsWith(":"))
    .map((block) => {
      const lines = block.split("\n");
      const id = lines
        .find((line) => line.startsWith("id:"))
        ?.slice(3)
        .trim();
      const data = lines
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      return { id, data: JSON.parse(data) };
    });

const base64 = (text: string) => Buffer.from(text).toString("base64");

const platformSession = (
  status: PlatformSession["status"],
  exitCode?: number,
): PlatformSession => ({
  sessionId: "platform-session",
  workspaceId: "workspace-shared-a",
  runId: "run-1",
  ownerUserId: "su-carol",
  status,
  argv: ["pnpm"],
  cols: 80,
  rows: 24,
  outputHighWater: "6",
  createdAt: "2026-11-29T00:00:00.000Z",
  ...(exitCode === undefined ? {} : { exitCode }),
});

const servers: Array<{ readonly close: () => Promise<void> }> = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

const startServer = Effect.fn(function* (
  options: {
    readonly refuse?: SealantPlatformError;
    readonly limits?: typeof DEFAULT_BUDGET_LIMITS;
  } = {},
) {
  const world = yield* Effect.promise(() => createTenancyWorld());
  const reads: Array<{
    workspace: string;
    session: string;
    from: bigint | undefined;
    principal: unknown;
  }> = [];
  const refuse = options.refuse;
  const platform = sealantPlatformMock({
    sessionOutputStream: (workspace, session, read) =>
      Stream.unwrap(
        Effect.map(SealantPrincipal, (principal) => {
          reads.push({ workspace, session, from: read?.fromSequence, principal });
          if (refuse !== undefined) return Stream.fail(refuse);
          const from = read?.fromSequence ?? 0n;
          return Stream.fromIterable(JOURNAL.filter((record) => record.sequence >= from));
        }),
      ),
    sessionStatus: () => Effect.succeed(platformSession("exited", 0)),
  });
  const connections = Effect.runSync(makeConnectionRegistry);
  const dependencies = Layer.mergeAll(
    world.authLayer,
    world.accessLayers,
    platform,
    Layer.succeed(ConnectionRegistry, connections),
    Layer.succeed(Budgets, makeBudgets(options.limits ?? DEFAULT_BUDGET_LIMITS)),
    Layer.mock(WorkspaceCaller, {
      observe: () => (self) => self,
      act: () => (self) => self,
      observeRun: () => (self) => self,
      observeRunStream: () => (self) => self,
      observeStream: () => (self) => self,
    }),
  );
  const server = createServer();
  const serving = HttpRouter.serve(
    ProcessLogStreamRoutes.pipe(
      Layer.provide(ProjectAccess.layer.pipe(Layer.provideMerge(dependencies))),
    ),
    { disableLogger: true, disableListenLog: true },
  ).pipe(Layer.provide(NodeHttpServer.layer(() => server, { port: 0, host: "127.0.0.1" })));
  const served = yield* Layer.build(serving);
  const listening = server.address();
  if (listening === null || typeof listening === "string") throw new Error("no server address");
  const handle = {
    reads,
    connections,
    read: async (
      /** Signs in as this harness user; any other name is no sign-in at all. */
      user: HarnessUser | "nobody",
      processId: SessionProcessId,
      init: { readonly lastEventId?: string; readonly after?: string } = {},
    ) => {
      const query = init.after === undefined ? "" : `?after=${init.after}`;
      const response = await fetch(
        `http://127.0.0.1:${listening.port}/api/processes/${processId}/logs/stream${query}`,
        {
          headers: {
            authorization: `Bearer ${user}`,
            ...(init.lastEventId === undefined ? {} : { "last-event-id": init.lastEventId }),
          },
        },
      );
      return {
        status: response.status,
        headers: response.headers,
        body: await response.text(),
      };
    },
    close: async () => {
      await world.dispose();
    },
  };
  servers.push(handle);
  return handle;
});

describe("following a process's log", () => {
  it.live("streams each chunk with the next sequence as its id, then the process's end", () =>
    Effect.gen(function* () {
      const server = yield* startServer();
      const answer = yield* Effect.promise(() => server.read("carol", CAROL_SHELL_IN_SHARED_A));
      expect(answer.status).toBe(200);
      expect(answer.headers.get("content-type")).toContain("text/event-stream");
      expect(answer.headers.get("x-accel-buffering")).toBe("no");
      expect(answer.headers.get("cache-control")).toContain("no-cache");
      expect(framesOf(answer.body)).toEqual([
        {
          id: "5",
          data: { t: "output", sequence: "4", dataBase64: base64("listening on :3000\n") },
        },
        { id: "6", data: { t: "output", sequence: "5", dataBase64: base64("GET / 200\n") } },
        {
          id: "7",
          data: { t: "output", sequence: "6", dataBase64: base64("GET /checkout 200\n") },
        },
        { id: undefined, data: { t: "end", status: "exited", exitCode: 0 } },
      ]);
      // Read from the start, as the session's owner.
      expect(server.reads).toEqual([
        expect.objectContaining({ from: 0n, principal: { kind: "user", userId: "carol" } }),
      ]);
      // Closed with the body: nothing is held for the account any more.
      expect(yield* server.connections.countFor("carol", "log-stream")).toBe(0);
    }),
  );

  it.live("carries on from Last-Event-ID, or ?after=, with nothing sent twice", () =>
    Effect.gen(function* () {
      const server = yield* startServer();
      for (const init of [{ lastEventId: "6" }, { after: "6" }]) {
        const answer = yield* Effect.promise(() =>
          server.read("alice", CAROL_SHELL_IN_SHARED_A, init),
        );
        expect(framesOf(answer.body).map((frame) => frame.id)).toEqual(["7", undefined]);
      }
      expect(server.reads.map((read) => read.from)).toEqual([6n, 6n]);
      expect(
        (yield* Effect.promise(() => server.read("alice", CAROL_SHELL_IN_SHARED_A, { after: "x" })))
          .status,
      ).toBe(400);
    }),
  );

  it.live.each([
    { name: "a member of another organization", user: "bob", process: CAROL_SHELL_IN_SHARED_A },
    { name: "someone in no organization", user: "dave", process: CAROL_SHELL_IN_SHARED_A },
    {
      name: "a member who cannot see the private project",
      user: "alice",
      process: ids("private-carol").process,
    },
    { name: "anyone, for a process that does not exist", user: "carol", process: "process-none" },
  ] as const)("answers 404 to $name, and reads nothing", (refusal) =>
    Effect.gen(function* () {
      const server = yield* startServer();
      const answer = yield* Effect.promise(() =>
        server.read(refusal.user, SessionProcessId.make(refusal.process)),
      );
      expect(answer.status).toBe(404);
      expect(server.reads).toEqual([]);
    }),
  );

  it.live("answers 401 without a sign-in", () =>
    Effect.gen(function* () {
      const server = yield* startServer();
      const answer = yield* Effect.promise(() => server.read("nobody", CAROL_SHELL_IN_SHARED_A));
      expect(answer.status).toBe(401);
    }),
  );

  it.live("refuses a stream over the account's budget before it reads anything", () =>
    Effect.gen(function* () {
      const server = yield* startServer({
        limits: { ...DEFAULT_BUDGET_LIMITS, accountLogStreams: 1 },
      });
      // One held already: the second is refused.
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* server.connections.register(
            { userId: "carol", credential: null, organizationId: null },
            Effect.void,
            undefined,
            "log-stream",
          );
          const answer = yield* Effect.promise(() => server.read("carol", CAROL_SHELL_IN_SHARED_A));
          expect(answer.status).toBe(429);
        }),
      );
      expect(server.reads).toEqual([]);
    }),
  );

  it.live("says the log is unavailable, once, when the platform refuses it", () =>
    Effect.gen(function* () {
      const server = yield* startServer({
        refuse: new SealantPlatformError({
          code: "SealantStreamRefusedError",
          status: 404,
          message: "Session not found.",
          cause: null,
        }),
      });
      const answer = yield* Effect.promise(() => server.read("carol", CAROL_SHELL_IN_SHARED_A));
      expect(framesOf(answer.body)).toEqual([
        { id: undefined, data: { t: "unavailable", message: "Session not found." } },
      ]);
    }),
  );
});

describe("the cursor a reconnect sends", () => {
  it.live("reads Last-Event-ID before ?after=, and 0 with neither", () =>
    Effect.sync(() => {
      expect(logResumeFrom(undefined, null)).toBe(0n);
      expect(logResumeFrom("12", "3")).toBe(12n);
      expect(logResumeFrom(undefined, "3")).toBe(3n);
      expect(logResumeFrom("-1", null)).toBeNull();
    }),
  );
});
