import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { NodeHttpServer } from "@effect/platform-node";
import { Auth } from "@mend/auth";
import { InstanceRolesRepo } from "@mend/db";
import { it } from "@mend/test-ci/effect-vitest";
import { ConfigProvider, Effect, Layer, Option } from "effect";
import { HttpRouter } from "effect/http";
import { afterEach, describe, expect } from "vitest";

import { backlogLimitOf, ServerLogStreamRoutes } from "./server-log-stream.ts";

/** alice operates the server; sam does not. `<user>:key` is that person's access key. */
const authLayer = Layer.mock(Auth, {
  getSession: (headers) => {
    const bearer = headers.get("authorization")?.replace("Bearer ", "") ?? "";
    const [user = "", key] = bearer.split(":");
    return Effect.succeed(
      user === ""
        ? Option.none()
        : Option.some({
            user: { id: user, email: `${user}@example.invalid`, name: user },
            expiresAt: new Date("2027-01-01T00:00:00Z"),
            ...(key === undefined ? {} : { credential: `key:${user}-${key}` as const }),
          }),
    );
  },
});
const rolesLayer = Layer.mock(InstanceRolesRepo, {
  isOperator: (userId) => Effect.succeed(userId === "alice"),
});

const record = (time: string, service: string, message: string) =>
  `${JSON.stringify({ time, service, stream: "stdout", level: "info", message })}\n`;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** Serves the route with `MEND_BUNDLE_LOG_DIR` set to `dir`, or unset. */
const startServer = Effect.fn(function* (dir: string | null) {
  const server = createServer();
  const serving = HttpRouter.serve(
    ServerLogStreamRoutes.pipe(Layer.provide(Layer.mergeAll(authLayer, rolesLayer))),
    { disableLogger: true, disableListenLog: true },
  ).pipe(
    Layer.provide(NodeHttpServer.layer(() => server, { port: 0, host: "127.0.0.1" })),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown(dir === null ? {} : { MEND_BUNDLE_LOG_DIR: dir }),
      ),
    ),
  );
  yield* Layer.build(serving);
  const listening = server.address();
  if (listening === null || typeof listening === "string") throw new Error("no server address");
  return {
    /** Reads frames until `until` holds for one (or the body ends), then stops reading. */
    read: async (
      user: string,
      query = "",
      until: (data: {
        readonly t: string;
        readonly line?: { readonly message: string };
      }) => boolean = () => false,
    ) => {
      const controller = new AbortController();
      const response = await fetch(
        `http://127.0.0.1:${listening.port}/api/operator/logs/stream${query}`,
        {
          headers: user === "" ? {} : { authorization: `Bearer ${user}` },
          signal: controller.signal,
        },
      );
      const frames: Array<{ readonly t: string; readonly line?: { readonly message: string } }> =
        [];
      if (response.body === null || response.status !== 200)
        return { status: response.status, frames };
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let text = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
        const blocks = text.split("\n\n");
        text = blocks.pop() ?? "";
        let stop = false;
        for (const block of blocks) {
          const data = block
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
            .join("\n");
          if (data === "") continue;
          const frame = JSON.parse(data);
          frames.push(frame);
          if (until(frame)) stop = true;
        }
        if (stop) break;
      }
      controller.abort();
      return { status: response.status, frames };
    },
  };
});

const scratch = async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mend-server-log-stream-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

describe("the operator's log stream", () => {
  it.live("refuses everyone but the operator, and access keys and no sign-in", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.promise(scratch);
      const server = yield* startServer(dir);
      const statuses = yield* Effect.promise(() =>
        Promise.all(["sam", "alice:k1", ""].map(async (user) => (await server.read(user)).status)),
      );
      expect(statuses).toEqual([404, 403, 401]);
    }),
  );

  it.live("says unavailable on a server that keeps no output", () =>
    Effect.gen(function* () {
      const server = yield* startServer(null);
      const answer = yield* Effect.promise(() => server.read("alice"));
      expect(answer.status).toBe(200);
      expect(answer.frames).toEqual([{ t: "unavailable", message: expect.any(String) }]);
    }),
  );

  it.live("sends the kept records of the named processes, then caught-up, then new ones", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.promise(scratch);
      yield* Effect.promise(() =>
        Promise.all([
          writeFile(
            path.join(dir, "sealant-worker.jsonl"),
            record("2026-12-25T10:00:00.000Z", "sealant-worker", "image build step 24/24"),
          ),
          writeFile(
            path.join(dir, "mend-api.jsonl"),
            record("2026-12-25T10:00:01.000Z", "mend-api", "listening on 3101"),
          ),
        ]),
      );
      const server = yield* startServer(dir);
      const kept = yield* Effect.promise(() =>
        server.read("alice", "?service=sealant-worker", (frame) => frame.t === "caught-up"),
      );
      expect(kept.frames.map((frame) => frame.line?.message ?? frame.t)).toEqual([
        "image build step 24/24",
        "caught-up",
      ]);

      // A record written after the stream caught up arrives on its own.
      const follow = server.read("alice", "", (frame) => frame.line?.message === "booted");
      yield* Effect.promise(async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        await writeFile(
          path.join(dir, "sealant-worker.jsonl"),
          record("2026-12-25T10:00:00.000Z", "sealant-worker", "image build step 24/24") +
            record("2026-12-25T10:00:05.000Z", "sealant-worker", "booted"),
        );
      });
      const followed = yield* Effect.promise(() => follow);
      expect(followed.frames.map((frame) => frame.line?.message ?? frame.t)).toEqual([
        "image build step 24/24",
        "listening on 3101",
        "caught-up",
        "booted",
      ]);
    }),
  );
});

describe("backlogLimitOf", () => {
  it("defaults, and caps what it sends first", () => {
    expect(backlogLimitOf(null)).toBe(2000);
    expect(backlogLimitOf("x")).toBe(2000);
    expect(backlogLimitOf("50")).toBe(50);
    expect(backlogLimitOf("999999")).toBe(5000);
  });
});
