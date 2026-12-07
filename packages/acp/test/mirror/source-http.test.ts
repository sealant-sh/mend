import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted, Stream } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as HttpSource from "../../src/mirror/source-http.ts";
import { MirrorSource } from "../../src/mirror/source.ts";
import { AcpLogin } from "../../src/settings.ts";

const SERVER = "http://mend.test";
const CAPTURE = "c".repeat(64);

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const LISTING = {
  observation: {
    state: "observed",
    source: "capture",
    captureN: 2,
    captureId: CAPTURE,
    seq: "2",
    partial: false,
    observedAt: "2026-12-07T00:00:00.000Z",
    label: "capture 2",
  },
  from: "start",
  files: [
    {
      path: "README.md",
      status: "modified",
      mode: "100644",
      size: 5,
      blob: "a".repeat(40),
      previousBlob: "b".repeat(40),
      linkTarget: null,
    },
  ],
  skipped: [],
  truncated: false,
};

/**
 * Mend as the wire shows it: each route answers the status and body the server sends, the contract's
 * error tags included. `requests` records what the source asked for.
 */
const stubMend = (answer: (url: URL) => Response) => {
  const requests: Array<{ readonly url: string; readonly authorization: string | undefined }> = [];
  const http = HttpClient.make((request) => {
    requests.push({ url: request.url, authorization: request.headers["authorization"] });
    return Effect.succeed(HttpClientResponse.fromWeb(request, answer(new URL(request.url))));
  });
  const login = Layer.succeed(
    AcpLogin,
    AcpLogin.of({
      read: Effect.succeed({ url: `${SERVER}/`, token: Redacted.make("token-1") }),
    }),
  );
  const source = Effect.runSync(
    Effect.gen(function* () {
      return yield* MirrorSource;
    }).pipe(
      Effect.provide(
        HttpSource.layer.pipe(
          Layer.provide(Layer.mergeAll(login, Layer.succeed(HttpClient.HttpClient, http))),
        ),
      ),
    ),
  );
  return { source, requests };
};

describe("the copy's reads over HTTP", () => {
  it.effect("reads the listing, and tells no capture yet from a gone worktree", () =>
    Effect.gen(function* () {
      const listed = stubMend(() => json(200, LISTING)).source;
      const listing = yield* listed.changedFiles("wt-1", "start");
      expect(listing.observation.captureId).toBe(CAPTURE);
      expect(listing.files.map((file) => file.path)).toEqual(["README.md"]);

      const waiting = stubMend(() =>
        json(422, { _tag: "StoreFailure", message: "the worktree has no registered capture yet" }),
      ).source;
      expect((yield* Effect.flip(waiting.changedFiles("wt-1", "start")))._tag).toBe("NoCaptureYet");

      const failing = stubMend(() =>
        json(422, { _tag: "StoreFailure", message: "the listing hit its deadline" }),
      ).source;
      const failed = yield* Effect.flip(failing.changedFiles("wt-1", "start"));
      expect(failed).toMatchObject({
        _tag: "SourceUnavailable",
        message: "the listing hit its deadline",
      });

      const gone = stubMend(() => json(404, { _tag: "WorktreeNotFound", id: "wt-1" })).source;
      expect((yield* Effect.flip(gone.changedFiles("wt-1", "start")))._tag).toBe("WorktreeGone");
    }),
  );

  it.effect("reads bytes pinned to the capture, signed in, and maps each refusal", () =>
    Effect.gen(function* () {
      const ok = stubMend(() => new Response("hello", { status: 200 }));
      const bytes = yield* ok.source.raw("wt-1", "docs/a b.md", CAPTURE).pipe(Stream.runCollect);
      expect(new TextDecoder().decode(Buffer.concat([...bytes]))).toBe("hello");
      const asked = new URL(ok.requests[0]?.url ?? "");
      expect(asked.pathname).toBe("/api/worktrees/wt-1/raw");
      expect(asked.searchParams.get("path")).toBe("docs/a b.md");
      expect(asked.searchParams.get("capture")).toBe(CAPTURE);
      expect(ok.requests[0]?.authorization).toBe("Bearer token-1");

      const refusals = [
        [json(503, { _tag: "RawFilePreparing" }), "RawPreparing"],
        [json(503, { _tag: "RawFileBusy", reason: "busy" }), "RawBusy"],
        [json(429, { _tag: "BudgetExceeded" }), "RawBusy"],
        [json(413, { _tag: "RawFileTooLarge" }), "RawTooLarge"],
        [json(404, { _tag: "RawFileNotFound" }), "RawMissing"],
        [json(401, { _tag: "Unauthorized" }), "SourceUnavailable"],
      ] as const;
      for (const [response, tag] of refusals) {
        const refused = stubMend(() => response.clone()).source;
        const error = yield* refused
          .raw("wt-1", "README.md", CAPTURE)
          .pipe(Stream.runDrain, Effect.flip);
        expect(error._tag).toBe(tag);
      }
    }),
  );

  it.effect("reads the worktree's base commit", () =>
    Effect.gen(function* () {
      const detail = {
        worktree: {
          id: "wt-1",
          projectId: "p-1",
          name: "one",
          directory: "one",
          branch: "mend/one",
          baseSha: "d".repeat(40),
          baseRef: "main",
          createdAt: "2026-12-07T00:00:00.000Z",
          updatedAt: "2026-12-07T00:00:00.000Z",
        },
        change: null,
        checkpoints: [],
        sessions: [],
        sessionAnnotations: [],
      };
      const source = stubMend(() => json(200, detail)).source;
      expect(yield* source.baseSha("wt-1")).toBe("d".repeat(40));
    }),
  );

  it.effect(
    "hears a capture of a worktree and a resync, and nothing else, on the event stream",
    () =>
      Effect.gen(function* () {
        const frames = [
          { type: "opened" },
          { type: "project", projectId: "p-1" },
          { type: "worktree-capture", worktreeId: "wt-1", projectId: "p-1" },
          { type: "resync", reason: "lagged" },
        ]
          .map((frame, at) => `id: ${at + 1}\ndata: ${JSON.stringify(frame)}\n\n`)
          .join("");
        const source = stubMend(
          () =>
            new Response(frames, { status: 200, headers: { "content-type": "text/event-stream" } }),
        ).source;
        const events = yield* source.events.pipe(Stream.take(3), Stream.runCollect);
        expect([...events]).toEqual([
          { _tag: "Resync" },
          { _tag: "Capture", worktreeId: "wt-1" },
          { _tag: "Resync" },
        ]);
      }),
  );
});
