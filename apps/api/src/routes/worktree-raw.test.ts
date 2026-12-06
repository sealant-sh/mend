import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { Agent, get as httpGet } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CheckpointId, SequenceNumber, Sha } from "@mend/domain";
import { Checkpoint } from "@mend/domain/workbench";
import {
  parseImmutableTree,
  RawBlobCache,
  type RawBlobTarget,
  RawReadError,
  StoreConfig,
  StoreServicesLayer,
  type StoreServices,
} from "@mend/store";
import { type StoreShape, testStore } from "@mend/store/test-store";
import { it, layer } from "@mend/test-ci/effect-vitest";
import { Duration, Effect, Layer, type Tracer } from "effect";
import { afterAll, beforeAll, expect } from "vitest";

import { createTenancyApi, type TenancyApi } from "../../test/support/tenancy-api.ts";
import { ids } from "../../test/support/tenancy-harness.ts";

const worktree = ids("private-alice").worktree;
let api: TenancyApi;
const root = fs.mkdtempSync(join(tmpdir(), "mend-raw-http-"));
let store: StoreShape;
let raw: RawBlobCache["Service"];
const storeLayer = Layer.merge(StoreServicesLayer, RawBlobCache.layer).pipe(
  Layer.provide(StoreConfig.layerFor(root)),
);
const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
const checkpointFile = (
  commit: string,
  target: { readonly path: string; readonly within: string },
) =>
  Effect.gen(function* () {
    const tree = yield* parseImmutableTree(commit);
    const file: RawBlobTarget = {
      project: "project",
      name: { kind: "commit", commit: tree },
      path: target.path,
      within: target.within,
    };
    yield* raw.prepare(file, { repository: root, tree });
    return (yield* raw.open(file)) ?? (yield* new RawReadError({ reason: "preparing" }));
  });
const seedWorld = Effect.fn(function* () {
  fs.writeFileSync(join(root, "data.bin"), bytes);
  fs.writeFileSync(join(root, "empty.bin"), "");
  fs.symlinkSync("/etc/passwd", join(root, "escape.bin"));
  store = yield* testStore;
  raw = yield* RawBlobCache;
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", ...args], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    }).trim();
  git("init", "-q");
  fs.writeFileSync(join(root, "data.bin"), Uint8Array.of(17, 0, 255));
  git("add", "data.bin");
  git("commit", "-qm", "checkpoint");
  const checkpointSha = git("rev-parse", "HEAD");
  fs.writeFileSync(join(root, "data.bin"), bytes);
  const checkpoint = new Checkpoint({
    id: CheckpointId.make("checkpoint-raw"),
    worktreeId: worktree,
    sessionId: null,
    ordinal: 0,
    ref: "refs/mend/test",
    sha: Sha.make(checkpointSha),
    sealantRunId: null,
    seq: SequenceNumber.make(0n),
    trigger: "session-start",
    createdAt: new Date(),
  });
  api = yield* Effect.promise(async () =>
    createTenancyApi(
      {},
      {
        sessionStore: "colocated",
        browserHeaders: true,
        implement: {
          reads: {
            openDefaultBranchRawFile: (_project, target) => checkpointFile(checkpointSha, target),
            openRawFile: (_project, _worktree, target) =>
              target.view?.kind === "checkpoint"
                ? checkpointFile(target.view.commit, target)
                : store.openRawWorktreeFile(root, target.path, target.within),
          },
          checkpoints: {
            captureIdOf: () => Effect.succeed(null),
            listForWorktree: () =>
              Effect.succeed([
                checkpoint,
                new Checkpoint({
                  ...checkpoint,
                  id: CheckpointId.make("checkpoint-foreign"),
                  worktreeId: ids("shared-b").worktree,
                }),
              ]),
          },
        },
      },
    ),
  );
});
afterAll(async () => {
  await api?.dispose();
  fs.rmSync(root, { recursive: true, force: true });
});
const get = (query = "path=data.bin", headers = {}, method = "GET") =>
  api.request("alice", method, `/api/worktrees/${worktree}/raw?${query}`, undefined, headers);

// The real store over a git repository on disk, on the live clock.
layer(Layer.effectDiscard(seedWorld()).pipe(Layer.provideMerge(storeLayer)), {
  excludeTestServices: true,
})("raw worktree files", (it) => {
  it.effect("serves exact binary bytes, full 200, empty files and HEAD metadata", () =>
    Effect.gen(function* () {
      const response = yield* Effect.promise(() => get());
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/octet-stream");
      expect(response.headers.get("x-mend-file-path")).toBe("data.bin");
      expect(response.headers.get("x-mend-file-identity")).toMatch(/^[a-f0-9]{64}$/);
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(response.headers.get("content-security-policy")).toBe(
        "default-src 'none'; frame-ancestors 'none'",
      );
      expect(new Uint8Array(yield* Effect.promise(() => response.arrayBuffer()))).toEqual(bytes);
      const head = yield* Effect.promise(() => get(undefined, { range: "bytes=1-2" }, "HEAD"));
      expect(head.status).toBe(200);
      expect(head.headers.get("content-length")).toBe("256");
      expect(yield* Effect.promise(() => head.text())).toBe("");
      expect((yield* Effect.promise(() => get("path=empty.bin"))).status).toBe(200);
    }),
  );
  it.effect(
    "answers single ranges exactly, unsatisfiable 416, and malformed or If-Range full 200",
    () =>
      Effect.gen(function* () {
        for (const [range, start, end] of [
          ["bytes=0-0", 0, 0],
          ["bytes=2-5", 2, 5],
          ["BYTES=253-", 253, 255],
          ["bytes=-3", 253, 255],
          ["bytes=-999", 0, 255],
          ["bytes=0-999999999999999999999999", 0, 255],
        ] as const) {
          const response = yield* Effect.promise(() => get(undefined, { range }));
          expect(response.status, range).toBe(206);
          expect(response.headers.get("content-range")).toBe(`bytes ${start}-${end}/256`);
          expect(response.headers.get("content-length")).toBe(String(end - start + 1));
          expect(new Uint8Array(yield* Effect.promise(() => response.arrayBuffer()))).toEqual(
            bytes.slice(start, end + 1),
          );
        }
        for (const range of ["bytes=256-", "bytes=-0", "bytes=999999999999999999999999-"]) {
          const response = yield* Effect.promise(() => get(undefined, { range }));
          expect(response.status).toBe(416);
          expect(response.headers.get("content-range")).toBe("bytes */256");
          expect(yield* Effect.promise(() => response.text())).toBe("");
        }
        expect(
          (yield* Effect.promise(() => get("path=empty.bin", { range: "bytes=0-" }))).status,
        ).toBe(416);
        for (const range of ["bytes=2-1", "bytes=-", "bytes=0-1,3-4", "items=0-1"])
          expect((yield* Effect.promise(() => get(undefined, { range }))).status).toBe(200);
        expect(
          (yield* Effect.promise(() =>
            get(undefined, { range: "bytes=0-1", "if-range": "anything" }),
          )).status,
        ).toBe(200);
      }),
  );
  it.effect("hides inaccessible files and refuses traversal and symlink escapes", () =>
    Effect.gen(function* () {
      for (const name of ["../secret", "escape.bin", ".git/config"])
        for (const range of [undefined, "bytes=999999-"])
          expect(
            (yield* Effect.promise(() =>
              get(`path=${encodeURIComponent(name)}`, range === undefined ? {} : { range }),
            )).status,
          ).toBe(404);
      expect(
        (yield* Effect.promise(() => get("path=data.bin&within=docs", { range: "bytes=999999-" })))
          .status,
      ).toBe(404);
      // A repeated parameter fails query decoding before the handler runs.
      for (const query of ["path=data.bin&path=empty.bin", "path=data.bin&within=&within=docs"])
        expect((yield* Effect.promise(() => get(query))).status).toBe(400);
      for (const user of ["carol", "bob"] as const)
        for (const headers of [{}, { range: "bytes=999999-" }])
          expect(
            (yield* Effect.promise(() =>
              api.request(
                user,
                "GET",
                `/api/worktrees/${worktree}/raw?path=data.bin`,
                undefined,
                headers,
              ),
            )).status,
          ).toBe(404);
      expect(
        (yield* Effect.promise(() =>
          api.request(null, "GET", `/api/worktrees/${worktree}/raw?path=data.bin`),
        )).status,
      ).toBe(401);
      expect(
        (yield* Effect.promise(() =>
          api.request(
            "alice",
            "GET",
            `/api/worktrees/${ids("private-carol").worktree}/raw?path=data.bin`,
          ),
        )).status,
      ).toBe(404);
      const shared = yield* Effect.promise(() =>
        api.request("carol", "GET", `/api/worktrees/${ids("shared-a").worktree}/raw?path=data.bin`),
      );
      expect(shared.status).toBe(200);
      expect(new Uint8Array(yield* Effect.promise(() => shared.arrayBuffer()))).toEqual(bytes);
    }),
  );
  it.effect(
    "serves checkpoint bytes instead of current bytes and hides unknown or foreign checkpoints",
    () =>
      Effect.gen(function* () {
        const known = yield* Effect.promise(() => get("path=data.bin&at=checkpoint-raw"));
        expect(known.status).toBe(200);
        expect(new Uint8Array(yield* Effect.promise(() => known.arrayBuffer()))).toEqual(
          Uint8Array.of(17, 0, 255),
        );
        expect((yield* Effect.promise(() => get("path=data.bin&at=unknown"))).status).toBe(404);
        expect(
          (yield* Effect.promise(() => get("path=data.bin&at=checkpoint-foreign"))).status,
        ).toBe(404);
      }),
  );
  it.effect(
    "answers preparation, a full or busy cache, and oversize refusals with typed 503 and 413",
    () =>
      Effect.gen(function* () {
        for (const [reason, status, body] of [
          ["preparing", 503, { _tag: "RawFilePreparing" }],
          ["full", 503, { _tag: "RawFileBusy", reason: "full" }],
          ["busy", 503, { _tag: "RawFileBusy", reason: "busy" }],
          ["too-large", 413, { _tag: "RawFileTooLarge" }],
        ] as const) {
          const captured = yield* Effect.promise(() =>
            createTenancyApi(
              {},
              {
                sessionStore: "captured",
                implement: {
                  reads: { openRawFile: () => Effect.fail(new RawReadError({ reason })) },
                },
              },
            ),
          );
          yield* Effect.addFinalizer(() => Effect.promise(() => captured.dispose()));
          const response = yield* Effect.promise(() =>
            captured.request("alice", "GET", `/api/worktrees/${worktree}/raw?path=data.bin`),
          );
          expect(response.status).toBe(status);
          expect(yield* Effect.promise(() => response.json())).toMatchObject(body);
        }
      }),
  );

  it.effect(
    "returns the selected capture observation and checks access again on warm requests",
    () =>
      Effect.gen(function* () {
        let calls = 0;
        const captured = yield* Effect.promise(() =>
          createTenancyApi(
            {},
            {
              sessionStore: "captured",
              implement: {
                reads: {
                  openRawFile: (_project, _worktree, target) =>
                    store.openRawWorktreeFile(root, target.path, target.within).pipe(
                      Effect.map((file) => {
                        calls++;
                        return {
                          ...file,
                          stamp: {
                            source: "capture" as const,
                            captureId: "a".repeat(64),
                            captureN: 7,
                            seq: "42",
                            kind: "auto",
                            partial: true,
                            observedAt: "2026-10-24T00:00:00.000Z",
                          },
                        };
                      }),
                    ),
                },
              },
            },
          ),
        );
        yield* Effect.addFinalizer(() => Effect.promise(() => captured.dispose()));
        for (const method of ["HEAD", "GET"]) {
          const response = yield* Effect.promise(() =>
            captured.request(
              "alice",
              method,
              `/api/worktrees/${worktree}/raw?path=data.bin&capture=${"a".repeat(64)}`,
            ),
          );
          expect(response.status).toBe(200);
          expect(response.headers.get("x-mend-capture-id")).toBe("a".repeat(64));
          expect(response.headers.get("x-mend-observation")).toBe(
            "observed at capture 7 · seq 42 · partial",
          );
          yield* Effect.promise(() => response.arrayBuffer());
          expect(
            (yield* Effect.promise(() =>
              captured.request(
                "carol",
                method,
                `/api/worktrees/${worktree}/raw?path=data.bin&capture=${"a".repeat(64)}`,
              ),
            )).status,
          ).toBe(404);
        }
        expect(calls).toBe(2);
      }),
  );

  it.effect(
    "logs and traces a raw read by its route's template, never its path, in any spelling the router accepts, even when query decoding fails",
    () =>
      Effect.gen(function* () {
        const logs: string[] = [];
        const spans: Tracer.Span[] = [];
        fs.writeFileSync(join(root, "private-file-needle.png"), bytes);
        const logged = yield* Effect.promise(() =>
          createTenancyApi(
            {},
            {
              logs,
              spans,
              sessionStore: "colocated",
              implement: {
                reads: {
                  openRawFile: (_project, _worktree, target) =>
                    store.openRawWorktreeFile(root, target.path, target.within),
                },
              },
            },
          ),
        );
        try {
          for (const route of [
            `/api/worktrees/${worktree}/raw`,
            `/api/worktrees/${worktree}/raw/`,
            `/api//worktrees/${worktree}/raw`,
            `/API/Worktrees/${worktree}/RAW`,
            `/api/worktrees/${worktree}/r%61w`,
          ]) {
            const found = yield* Effect.promise(() =>
              logged.request("alice", "GET", `${route}?path=private-file-needle.png`),
            );
            expect(found.status, route).toBe(200);
            yield* Effect.promise(() => found.arrayBuffer());
            const missing = yield* Effect.promise(() =>
              logged.request(
                "alice",
                "GET",
                `${route}?path=private-file-needle.gif&within=private-directory-needle`,
              ),
            );
            expect(missing.status, route).toBe(404);
          }
          // The router ends the path at `;`; the query no longer decodes, but the route still matched.
          const parameter = yield* Effect.promise(() =>
            logged.request(
              "alice",
              "GET",
              `/api/worktrees/${worktree}/raw;v=1?path=private-file-needle.png`,
            ),
          );
          expect(parameter.status).toBe(400);
          yield* Effect.promise(() =>
            logged.request(
              "alice",
              "HEAD",
              `/api/worktrees/${worktree}/raw?within=private-directory-needle`,
            ),
          );
          yield* Effect.promise(() => logged.request("alice", "GET", "/api/projects"));
          expect(logs.some((line) => line.includes("Sent HTTP response"))).toBe(true);
          expect(spans.length).toBeGreaterThan(0);
          const traces = JSON.stringify(spans.map((span) => [span.name, [...span.attributes]]));
          expect(traces).not.toContain("private-file-needle");
          expect(traces).not.toContain("private-directory-needle");
          expect(traces).not.toMatch(/r%61w|RAW|\/\/worktrees/);
          expect(
            logs.filter(
              (line) =>
                line.includes("private-file-needle") ||
                line.includes("private-directory-needle") ||
                /r%61w|RAW|\/\/worktrees/.test(line),
            ),
          ).toEqual([]);
          expect(
            logs.filter(
              (line) =>
                line.includes("Sent HTTP response") &&
                line.includes(`"http.route":"/api/worktrees/:id/raw"`),
            ),
          ).toHaveLength(12);
        } finally {
          yield* Effect.promise(() => logged.dispose());
          fs.rmSync(join(root, "private-file-needle.png"));
        }
      }),
  );

  const descriptors = () => fs.readdirSync("/proc/self/fd").length;

  it.effect(
    "streams a large file without holding it, and lets go of it when the reader goes",
    () =>
      Effect.gen(function* () {
        const large = join(root, "large.bin");
        const size = 1024 * 1024 * 1024;
        fs.writeFileSync(large, "");
        fs.truncateSync(large, size);
        const before = descriptors();
        const memoryBefore = process.memoryUsage().arrayBuffers;
        let peak = 0;
        let total = 0;
        const whole = yield* Effect.promise(() => get("path=large.bin"));
        expect(whole.headers.get("content-length")).toBe(String(size));
        const reader = whole.body?.getReader();
        for (;;) {
          const chunk = yield* Effect.promise(async () => reader?.read());
          if (chunk === undefined || chunk.done) break;
          total += chunk.value.byteLength;
          peak = Math.max(peak, process.memoryUsage().arrayBuffers - memoryBefore);
        }
        expect(total).toBe(size);
        // Bytes in flight, plus what the collector has not caught up with: never the file whole.
        expect(peak).toBeLessThan(size / 4);

        const abandoned = yield* Effect.promise(() => get("path=large.bin"));
        const partial = abandoned.body?.getReader();
        yield* Effect.promise(async () => partial?.read());
        yield* Effect.promise(async () => partial?.cancel());
        for (let attempt = 0; attempt < 50 && descriptors() > before; attempt++)
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)));
        expect(descriptors()).toBe(before);
        fs.rmSync(large);
      }),
    60_000,
  );

  /** What a browser on a keep-alive socket sees of a body: its end, a reset, or no end at all. */
  const readOverSocket = (url: string, onFirstChunk: () => void) => {
    // The first of end, reset or hang is the answer; a promise settles once.
    const seen = Promise.withResolvers<{
      status: number;
      length: number;
      received: number;
      outcome: string;
    }>();
    const agent = new Agent({ keepAlive: true });
    let status = 0;
    let length = 0;
    let received = 0;
    const finish = (outcome: string) => {
      clearTimeout(timer);
      request.destroy();
      agent.destroy();
      seen.resolve({ status, length, received, outcome });
    };
    const timer = setTimeout(() => finish("hang"), 3000);
    const request = httpGet(url, { agent, headers: { authorization: "Bearer alice" } }, (res) => {
      status = res.statusCode ?? 0;
      length = Number(res.headers["content-length"]);
      res.on("data", (chunk: Buffer) => {
        if (received === 0) {
          res.pause();
          onFirstChunk();
          setTimeout(() => res.resume(), 50);
        }
        received += chunk.length;
      });
      res.on("end", () => finish("end"));
      res.on("close", () => finish("reset"));
      res.on("error", () => finish("reset"));
    });
    request.on("error", () => finish("reset"));
    return seen.promise;
  };

  it.effect("resets the socket when the file stops short after the headers went out", () =>
    Effect.gen(function* () {
      const socketApi = yield* Effect.promise(() =>
        createTenancyApi(
          {},
          {
            node: true,
            sessionStore: "colocated",
            implement: {
              reads: {
                openRawFile: (_project, _worktree, target) =>
                  store.openRawWorktreeFile(root, target.path, target.within),
              },
            },
          },
        ),
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => socketApi.dispose()));
      const size = 64 * 1024 * 1024;
      const shrinking = join(root, "shrinking.bin");
      fs.writeFileSync(shrinking, "");
      fs.truncateSync(shrinking, size);
      const seen = yield* Effect.promise(() =>
        readOverSocket(
          `${socketApi.nodeOrigin}/api/worktrees/${worktree}/raw?path=shrinking.bin`,
          () => fs.truncateSync(shrinking, 0),
        ),
      );
      expect(seen.status).toBe(200);
      expect(seen.length).toBe(size);
      expect(seen.received).toBeLessThan(size);
      expect(seen.outcome).toBe("reset");
      const whole = yield* Effect.promise(() =>
        readOverSocket(
          `${socketApi.nodeOrigin}/api/worktrees/${worktree}/raw?path=data.bin`,
          () => undefined,
        ),
      );
      expect(whole).toEqual({ status: 200, length: 256, received: 256, outcome: "end" });
      fs.rmSync(shrinking);
    }),
  );

  it.effect(
    "bounds open raw reads per account and in all, and frees a slot when its reader goes",
    () =>
      Effect.gen(function* () {
        const large = join(root, "slots.bin");
        fs.writeFileSync(large, "");
        fs.truncateSync(large, 64 * 1024 * 1024);
        const bounded = yield* Effect.promise(() =>
          createTenancyApi(
            { accountRawReads: 2, rawReads: 3 },
            {
              sessionStore: "colocated",
              implement: {
                reads: {
                  openRawFile: (_project, _worktree, target) =>
                    store.openRawWorktreeFile(root, target.path, target.within),
                },
              },
            },
          ),
        );
        const read = (user: "alice" | "carol") =>
          bounded.request(
            user,
            "GET",
            `/api/worktrees/${user === "alice" ? worktree : ids("shared-a").worktree}/raw?path=slots.bin`,
          );
        try {
          const held = [
            yield* Effect.promise(() => read("alice")),
            yield* Effect.promise(() => read("alice")),
          ];
          for (const response of held) expect(response.status).toBe(200);
          const account = yield* Effect.promise(() => read("alice"));
          expect(account.status).toBe(429);
          expect(yield* Effect.promise(() => account.json())).toMatchObject({
            _tag: "BudgetExceeded",
            budget: "accountRawReads",
            limit: 2,
          });
          const other = yield* Effect.promise(() => read("carol"));
          expect(other.status).toBe(200);
          const instance = yield* Effect.promise(() => read("carol"));
          expect(instance.status).toBe(429);
          expect(yield* Effect.promise(() => instance.json())).toMatchObject({
            budget: "rawReads",
            limit: 3,
          });
          yield* Effect.promise(async () => held[0]?.body?.cancel());
          const admitted = yield* Effect.promise(() => read("alice"));
          expect(admitted.status).toBe(200);
          for (const response of [held[1], other, admitted])
            yield* Effect.promise(async () => response?.body?.cancel());
        } finally {
          yield* Effect.promise(() => bounded.dispose());
          fs.rmSync(large);
        }
      }),
  );

  it.effect(
    "resets a reader that stops taking bytes, and frees its slot and descriptor",
    () =>
      Effect.gen(function* () {
        const large = join(root, "stalled.bin");
        fs.writeFileSync(large, "");
        fs.truncateSync(large, 256 * 1024 * 1024);
        const stalling = yield* Effect.promise(() =>
          createTenancyApi(
            { accountRawReads: 1 },
            {
              sessionStore: "colocated",
              node: true,
              rawReadStall: Duration.millis(300),
              implement: {
                reads: {
                  openRawFile: (_project, _worktree, target) =>
                    store.openRawWorktreeFile(root, target.path, target.within),
                },
              },
            },
          ),
        );
        try {
          const before = descriptors();
          const first = Promise.withResolvers<void>();
          const agent = new Agent({ keepAlive: true });
          const request = httpGet(
            `${stalling.nodeOrigin}/api/worktrees/${worktree}/raw?path=stalled.bin`,
            { agent, headers: { authorization: "Bearer alice" } },
            (res) => {
              // A paused video: the reader takes one chunk, then nothing, and never closes.
              res.once("data", () => {
                res.pause();
                first.resolve();
              });
            },
          );
          request.on("error", () => undefined);
          yield* Effect.promise(() => first.promise);
          const head = () =>
            stalling.request("alice", "HEAD", `/api/worktrees/${worktree}/raw?path=data.bin`);
          expect((yield* Effect.promise(() => head())).status).toBe(429);
          let status = 429;
          for (let attempt = 0; attempt < 60 && status !== 200; attempt++) {
            yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 50)));
            status = (yield* Effect.promise(() => head())).status;
          }
          expect(status).toBe(200);
          // The reader's own socket lives in this process too.
          agent.destroy();
          for (let attempt = 0; attempt < 50 && descriptors() > before; attempt++)
            yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)));
          expect(descriptors()).toBeLessThanOrEqual(before);
        } finally {
          yield* Effect.promise(() => stalling.dispose());
          fs.rmSync(large);
        }
      }),
    20_000,
  );

  it.effect(
    "serves project default-branch bytes without a worktree and hides a private project",
    () =>
      Effect.gen(function* () {
        const path = `/api/projects/${ids("private-alice").project}/raw?path=data.bin`;
        const response = yield* Effect.promise(() =>
          api.request("alice", "GET", path, undefined, { range: "bytes=1-2" }),
        );
        expect(response.status).toBe(206);
        expect(new Uint8Array(yield* Effect.promise(() => response.arrayBuffer()))).toEqual(
          Uint8Array.of(0, 255),
        );
        expect(
          (yield* Effect.promise(() => api.request("alice", "HEAD", path))).headers.get(
            "content-length",
          ),
        ).toBe("3");
        expect((yield* Effect.promise(() => api.request("carol", "GET", path))).status).toBe(404);
        expect(
          (yield* Effect.promise(() =>
            api.request("alice", "GET", path.replace("data.bin", "../secret")),
          )).status,
        ).toBe(404);
      }),
  );
});
