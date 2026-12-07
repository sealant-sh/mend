import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";

import { it, TestClock } from "@mend/test-ci/effect-vitest";
import { Duration, Effect, Layer, Redacted } from "effect";
import { describe, expect } from "vitest";

import { BlobProxySigner, makeBlobProxySigner } from "./blob-proxy-signer.ts";
import { BlobStore, BlobStoreConfig, BlobStorePresignEndpoint } from "./blob-store.ts";

const SECRET = Redacted.make("test-blob-proxy-secret-for-unit-tests-0123456789");
const ENDPOINT = "https://session.mend.example.com/";

describe("BlobProxySigner", () => {
  it.effect("signs and verifies GET, PUT, and multipart PUT tokens", () =>
    Effect.gen(function* () {
      const signer = makeBlobProxySigner(SECRET, ENDPOINT);
      expect(signer.endpointUrl).toBe("https://session.mend.example.com");

      const sha = crypto.createHash("sha256").update("hello").digest("hex");
      const putToken = yield* signer.signToken({
        method: "PUT",
        key: "captures/wt-1/1/manifest.json",
        ttlSeconds: 330,
        contentLength: 5,
        sha256: sha,
      });
      const verifiedPut = yield* signer.verifyToken(putToken, "PUT");
      expect(verifiedPut.ok).toBe(true);
      if (verifiedPut.ok) {
        expect(verifiedPut.grant.method).toBe("PUT");
        expect(verifiedPut.grant.key).toBe("captures/wt-1/1/manifest.json");
        expect(verifiedPut.grant.contentLength).toBe(5);
        expect(verifiedPut.grant.sha256).toBe(sha);
      }

      const partToken = yield* signer.signToken({
        method: "PUT",
        key: "captures/wt-1/1/bulk.tar.zst",
        ttlSeconds: 330,
        contentLength: 1024,
        multipart: { uploadId: "0123456789abcdef0123456789abcdef", partNumber: 2 },
      });
      const verifiedPart = yield* signer.verifyToken(partToken, "PUT");
      expect(verifiedPart.ok).toBe(true);
      if (verifiedPart.ok) {
        expect(verifiedPart.grant.multipart).toEqual({
          uploadId: "0123456789abcdef0123456789abcdef",
          partNumber: 2,
        });
      }

      const url = yield* signer.signUrl({
        method: "GET",
        key: "captures/wt-1/1/manifest.json",
        ttlSeconds: 120,
      });
      expect(url.startsWith("https://session.mend.example.com/blob/v1.")).toBe(true);
    }),
  );

  it.effect("rejects tampered, expired, method-mismatched, and malformed tokens", () =>
    Effect.gen(function* () {
      const signer = makeBlobProxySigner(SECRET, ENDPOINT);
      const token = yield* signer.signToken({
        method: "PUT",
        key: "captures/wt-1/1/small.tar.zst",
        ttlSeconds: 60,
        contentLength: 12,
      });

      // Method mismatch
      expect(yield* signer.verifyToken(token, "GET")).toEqual({
        ok: false,
        reason: "method-mismatch",
      });

      // Tampered MAC
      const tamperedMac = `${token.slice(0, -1)}${token.endsWith("a") ? "b" : "a"}`;
      expect(yield* signer.verifyToken(tamperedMac, "PUT")).toEqual({
        ok: false,
        reason: "invalid-signature",
      });

      // Different signing secret
      const otherSigner = makeBlobProxySigner(Redacted.make("different-secret-xyz"), ENDPOINT);
      expect(yield* otherSigner.verifyToken(token, "PUT")).toEqual({
        ok: false,
        reason: "invalid-signature",
      });

      // Malformed strings
      expect(yield* signer.verifyToken("", "PUT")).toEqual({ ok: false, reason: "malformed" });
      expect(yield* signer.verifyToken("v2.abc.def", "PUT")).toEqual({
        ok: false,
        reason: "malformed",
      });

      // Expiry enforced against Clock
      yield* TestClock.adjust(Duration.seconds(61));
      expect(yield* signer.verifyToken(token, "PUT")).toEqual({
        ok: false,
        reason: "expired",
      });
    }),
  );

  it.effect(
    "presigns public URLs through /blob/:token on FsLive while keeping internal file:// URLs",
    () =>
      Effect.gen(function* () {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mend-blob-proxy-store-"));
        try {
          const layer = BlobStore.layerWithProxy.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(BlobStoreConfig, {
                  target: { kind: "dir", root: dir },
                  publicUrl: undefined,
                }),
                BlobProxySigner.layerFor(SECRET, "https://channel.mend.example.com"),
              ),
            ),
          );

          yield* Effect.gen(function* () {
            const blobs = yield* BlobStore;
            const pubPut = yield* blobs.presign("captures/wt-1/1/small.tar.zst", "PUT", 330, 4);
            expect(pubPut.startsWith("https://channel.mend.example.com/blob/v1.")).toBe(true);

            const internalPut = yield* blobs
              .presign("captures/wt-1/1/small.tar.zst", "PUT", 330)
              .pipe(Effect.provideService(BlobStorePresignEndpoint, "internal"));
            expect(internalPut.startsWith("file://")).toBe(true);

            const created = yield* blobs.createMultipart("captures/wt-1/1/bulk.tar.zst");
            expect(created.kind).toBe("created");
            if (created.kind !== "created") return;
            const uploadId = created.uploadId;
            const partUrl = yield* blobs.presignPart(
              "captures/wt-1/1/bulk.tar.zst",
              uploadId,
              1,
              330,
              6,
            );
            expect(partUrl.startsWith("https://channel.mend.example.com/blob/v1.")).toBe(true);

            expect(blobs.putPart).toBeDefined();
            const part1 = yield* blobs.putPart!("captures/wt-1/1/bulk.tar.zst", uploadId, 1, {
              stream: Readable.from([Buffer.from("hello ")]),
              length: 6,
            });
            const part2 = yield* blobs.putPart!("captures/wt-1/1/bulk.tar.zst", uploadId, 2, {
              stream: Readable.from([Buffer.from("world")]),
              length: 5,
            });
            yield* blobs.completeMultipart("captures/wt-1/1/bulk.tar.zst", uploadId, [
              { partNumber: 1, etag: part1.etag },
              { partNumber: 2, etag: part2.etag },
            ]);
            const assembled = yield* blobs.get("captures/wt-1/1/bulk.tar.zst");
            expect(Buffer.from(assembled).toString("utf8")).toBe("hello world");

            // Symlinks planted beneath the store root are refused on read, head, range, and put.
            const outside = path.join(os.tmpdir(), `mend-symlink-outside-${crypto.randomUUID()}`);
            fs.writeFileSync(outside, "secret-outside-root");
            try {
              fs.mkdirSync(path.join(dir, "captures/wt-1/sym"), { recursive: true });
              fs.symlinkSync(outside, path.join(dir, "captures/wt-1/sym/leak.bin"));
              fs.symlinkSync(path.dirname(outside), path.join(dir, "captures/wt-1/sym-dir"));
              const symGet = yield* blobs.get("captures/wt-1/sym/leak.bin").pipe(Effect.result);
              expect(symGet._tag).toBe("Failure");
              const symRange = yield* blobs
                .getRange("captures/wt-1/sym/leak.bin", 0, 10)
                .pipe(Effect.result);
              expect(symRange._tag).toBe("Failure");
              const symHead = yield* blobs.head("captures/wt-1/sym/leak.bin").pipe(Effect.result);
              expect(symHead._tag).toBe("Failure");
              const symDirPut = yield* blobs
                .put("captures/wt-1/sym-dir/escape.bin", Buffer.from("nope"))
                .pipe(Effect.result);
              expect(symDirPut._tag).toBe("Failure");
            } finally {
              fs.rmSync(outside, { force: true });
            }
          }).pipe(Effect.provide(layer));
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }),
  );
});
