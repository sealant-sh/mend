import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import { SessionChannelTokensRepo } from "@mend/db";
import {
  BlobProxySigner,
  BlobStore,
  BlobStoreConfig,
  DeploymentConfig,
  makeBlobProxySigner,
} from "@mend/store";
import { Effect, Layer, Redacted } from "effect";
import { describe, expect, it } from "vitest";

import { SessionChannelNetworkHost, SessionChannelRegistry } from "../src/session-channel.ts";

const SECRET = Redacted.make("blob-proxy-integration-secret-0123456789abcdef");

const withBlobProxyServer = async <A>(
  run: (ctx: {
    readonly baseUrl: string;
    readonly blobs: BlobStore["Service"];
    readonly signer: ReturnType<typeof makeBlobProxySigner>;
  }) => Promise<A>,
): Promise<A> => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mend-blob-proxy-http-"));
  const blobConfig = Layer.succeed(BlobStoreConfig, {
    target: { kind: "dir", root: dir },
    publicUrl: undefined,
  });
  const signer = makeBlobProxySigner(SECRET, "http://127.0.0.1:0");
  const signerLayer = Layer.succeed(BlobProxySigner, signer);
  const blobsLayer = BlobStore.layerWithProxy.pipe(
    Layer.provide(Layer.mergeAll(blobConfig, signerLayer)),
  );
  const deploymentLayer = Layer.succeed(DeploymentConfig, {
    mode: "local",
    sessionStore: "captured",
    sessionRuntimes: null,
    sessionEndpoint: { listen: "127.0.0.1:0", url: "http://127.0.0.1:0" },
  });
  const tokensLayer = Layer.mock(SessionChannelTokensRepo, {
    resolve: () => Effect.succeed(null),
  });
  const fullLayer = Layer.mergeAll(
    blobsLayer,
    SessionChannelNetworkHost.layerWithBlobProxy.pipe(
      Layer.provide(
        Layer.mergeAll(
          deploymentLayer,
          SessionChannelRegistry.layer,
          tokensLayer,
          blobConfig,
          blobsLayer,
          signerLayer,
        ),
      ),
    ),
  );

  try {
    return await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const ctx = yield* Layer.build(fullLayer);
          const host = yield* Effect.provide(SessionChannelNetworkHost, ctx);
          const blobs = yield* Effect.provide(BlobStore, ctx);
          if (host.address === undefined) {
            throw new Error("SessionChannelNetworkHost did not bind a port");
          }
          const baseUrl = `http://${host.address}`;
          const boundSigner = makeBlobProxySigner(SECRET, baseUrl);
          return yield* Effect.promise(() => run({ baseUrl, blobs, signer: boundSigner }));
        }),
      ),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

describe("SessionChannelNetworkHost /blob/:token proxy", () => {
  it("supports write-once PUT with SHA-256 verification, full GET, and byte-range 206 GET", async () => {
    await withBlobProxyServer(async ({ blobs, signer }) => {
      const payload = Buffer.from("0123456789abcdef");
      const sha = crypto.createHash("sha256").update(payload).digest("hex");
      const putUrl = await Effect.runPromise(
        signer.signUrl({
          method: "PUT",
          key: "captures/wt-1/1/archive.tar.zst",
          ttlSeconds: 330,
          contentLength: payload.length,
          sha256: sha,
        }),
      );

      // Initial PUT succeeds
      const putRes = await fetch(putUrl, { method: "PUT", body: payload });
      expect(putRes.status).toBe(200);
      expect(putRes.headers.get("cache-control")).toBe("private, no-store");
      expect(putRes.headers.get("x-content-type-options")).toBe("nosniff");

      // Write-once replay returns 412 Precondition Failed
      const replayRes = await fetch(putUrl, { method: "PUT", body: payload });
      expect(replayRes.status).toBe(412);

      // Method mismatch (GET using PUT token) returns 403
      const wrongMethod = await fetch(putUrl, { method: "GET" });
      expect(wrongMethod.status).toBe(403);

      // Signed GET returns exact bytes
      const getUrl = await Effect.runPromise(
        signer.signUrl({
          method: "GET",
          key: "captures/wt-1/1/archive.tar.zst",
          ttlSeconds: 330,
        }),
      );
      const getRes = await fetch(getUrl);
      expect(getRes.status).toBe(200);
      expect(Buffer.from(await getRes.arrayBuffer()).equals(payload)).toBe(true);

      // Byte-range GET returns 206
      const rangeRes = await fetch(getUrl, { headers: { range: "bytes=4-9" } });
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers.get("content-range")).toBe("bytes 4-9/16");
      expect(await rangeRes.text()).toBe("456789");

      // Out-of-bounds range returns 416
      const badRange = await fetch(getUrl, { headers: { range: "bytes=99-120" } });
      expect(badRange.status).toBe(416);

      // Verify blob really sits in FsLive
      const direct = await Effect.runPromise(blobs.get("captures/wt-1/1/archive.tar.zst"));
      expect(Buffer.from(direct).equals(payload)).toBe(true);
    });
  });

  it("rejects mismatched SHA-256, mismatched length, and tampered tokens without storing data", async () => {
    await withBlobProxyServer(async ({ blobs, signer }) => {
      const payload = Buffer.from("good-bytes");
      const goodSha = crypto.createHash("sha256").update(payload).digest("hex");

      const shaUrl = await Effect.runPromise(
        signer.signUrl({
          method: "PUT",
          key: "captures/wt-1/2/bad-sha.bin",
          ttlSeconds: 330,
          contentLength: payload.length,
          sha256: goodSha,
        }),
      );
      const badShaRes = await fetch(shaUrl, { method: "PUT", body: Buffer.from("evil-bytes") });
      expect(badShaRes.status).toBe(400);
      expect(await Effect.runPromise(blobs.head("captures/wt-1/2/bad-sha.bin"))).toBeNull();

      const lenUrl = await Effect.runPromise(
        signer.signUrl({
          method: "PUT",
          key: "captures/wt-1/2/bad-len.bin",
          ttlSeconds: 330,
          contentLength: 10,
        }),
      );
      const badLenRes = await fetch(lenUrl, { method: "PUT", body: Buffer.from("short") });
      expect(badLenRes.status).toBe(400);
      expect(await Effect.runPromise(blobs.head("captures/wt-1/2/bad-len.bin"))).toBeNull();

      // Tampered token returns 403
      const tampered = `${lenUrl.slice(0, -1)}${lenUrl.endsWith("a") ? "b" : "a"}`;
      const tamperedRes = await fetch(tampered, { method: "PUT", body: Buffer.from("0123456789") });
      expect(tamperedRes.status).toBe(403);
    });
  });

  it("uploads multipart parts over /blob/:token and completes them into the final object", async () => {
    await withBlobProxyServer(async ({ blobs, signer }) => {
      const key = "captures/wt-1/3/bulk.tar.zst";
      const created = await Effect.runPromise(blobs.createMultipart(key));
      expect(created.kind).toBe("created");
      if (created.kind !== "created") return;
      const uploadId = created.uploadId;
      const p1Body = Buffer.from("part-one-");
      const p2Body = Buffer.from("part-two!");

      const url1 = await Effect.runPromise(
        signer.signUrl({
          method: "PUT",
          key,
          ttlSeconds: 330,
          contentLength: p1Body.length,
          multipart: { uploadId, partNumber: 1 },
        }),
      );
      const url2 = await Effect.runPromise(
        signer.signUrl({
          method: "PUT",
          key,
          ttlSeconds: 330,
          contentLength: p2Body.length,
          multipart: { uploadId, partNumber: 2 },
        }),
      );

      const res1 = await fetch(url1, { method: "PUT", body: p1Body });
      expect(res1.status).toBe(200);
      const etag1 = res1.headers.get("etag");
      expect(etag1).toBeTruthy();

      const res2 = await fetch(url2, { method: "PUT", body: p2Body });
      expect(res2.status).toBe(200);
      const etag2 = res2.headers.get("etag");
      expect(etag2).toBeTruthy();

      await Effect.runPromise(
        blobs.completeMultipart(key, uploadId, [
          { partNumber: 1, etag: etag1! },
          { partNumber: 2, etag: etag2! },
        ]),
      );

      const getUrl = await Effect.runPromise(
        signer.signUrl({ method: "GET", key, ttlSeconds: 330 }),
      );
      const got = await fetch(getUrl);
      expect(got.status).toBe(200);
      expect(await got.text()).toBe("part-one-part-two!");
    });
  });

  it("answers 400 Bad Request on a malformed request target without crashing the channel listener", async () => {
    await withBlobProxyServer(async ({ baseUrl, blobs, signer }) => {
      const parsed = new URL(baseUrl);
      const rawResponse = await new Promise<string>((resolve, reject) => {
        const sock = net.createConnection(
          { host: parsed.hostname, port: Number(parsed.port) },
          () => {
            sock.write(
              "GET http://[invalid HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
            );
          },
        );
        let data = "";
        sock.on("data", (chunk) => {
          data += chunk.toString("utf8");
        });
        sock.on("end", () => resolve(data));
        sock.on("error", reject);
      });
      expect(rawResponse.startsWith("HTTP/1.1 400")).toBe(true);

      // Listener is still healthy and serves a subsequent signed GET normally.
      const key = "captures/wt-1/4/after-malformed.txt";
      await Effect.runPromise(blobs.put(key, Buffer.from("still-alive")));
      const getUrl = await Effect.runPromise(
        signer.signUrl({ method: "GET", key, ttlSeconds: 120 }),
      );
      const res = await fetch(getUrl);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("still-alive");
    });
  });
});
