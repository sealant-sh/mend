import * as path from "node:path";

import { type Config, Effect, Layer, Schema } from "effect";
import * as Context from "effect/Context";

import {
  BlobProxySigner,
  BlobStoreProxySigner,
  type BlobProxySignerShape,
} from "./blob-proxy-signer.ts";
import { makeFsBlobStore } from "./blob-store-fs.ts";
import { type BlobStoreShape, type BlobStoreTarget } from "./blob-store-model.ts";
import { makeS3BlobStore, type S3BlobStoreOptions } from "./blob-store-s3.ts";
import { envRecordConfig, storeRootConfig } from "./paths.ts";

export * from "./blob-proxy-signer.ts";
export * from "./blob-store-model.ts";
export * from "./blob-store-fs.ts";
export * from "./blob-store-s3.ts";

export class BlobStore extends Context.Service<BlobStore, BlobStoreShape>()(
  "@mend/store/BlobStore",
) {
  /** A store on the local filesystem under `root`. */
  static readonly layerFs = (
    root: string,
    proxy?: BlobProxySignerShape | null,
  ): Layer.Layer<BlobStore> => Layer.succeed(BlobStore, makeFsBlobStore(root, proxy));

  /** A store in an S3-compatible bucket. */
  static readonly layerS3 = (options: S3BlobStoreOptions): Layer.Layer<BlobStore> =>
    Layer.effect(BlobStore, makeS3BlobStore(options));

  /** The configured store: `dir://` → the directory implementation, `s3://` → the bucket. */
  static readonly layer: Layer.Layer<BlobStore, never, BlobStoreConfig> = Layer.unwrap(
    Effect.gen(function* () {
      const config = yield* BlobStoreConfig;
      const proxy = yield* BlobStoreProxySigner;
      const target = config.target;
      return target.kind === "dir"
        ? BlobStore.layerFs(target.root, proxy)
        : BlobStore.layerS3({
            bucket: target.bucket,
            endpoint: target.endpoint,
            region: target.region,
            forcePathStyle: target.forcePathStyle,
            publicEndpoint: config.publicUrl,
          });
    }),
  );

  /**
   * Like `BlobStore.layer`, explicitly reading `BlobProxySigner` so the composition root
   * binds `dir://` public presigned URLs to the session channel's `/blob/:token` proxy.
   */
  static readonly layerWithProxy: Layer.Layer<BlobStore, never, BlobStoreConfig | BlobProxySigner> =
    Layer.unwrap(
      Effect.gen(function* () {
        const config = yield* BlobStoreConfig;
        const proxy = yield* BlobProxySigner;
        const target = config.target;
        return target.kind === "dir"
          ? BlobStore.layerFs(target.root, proxy)
          : BlobStore.layerS3({
              bucket: target.bucket,
              endpoint: target.endpoint,
              region: target.region,
              forcePathStyle: target.forcePathStyle,
              publicEndpoint: config.publicUrl,
            });
      }),
    );
}

// ─── Configuration ──────────────────────────────────────────────────────────

export class BlobStoreConfig extends Context.Service<
  BlobStoreConfig,
  {
    readonly target: BlobStoreTarget;
    /** The S3 endpoint as executors reach it; presigned URLs are minted against it. */
    readonly publicUrl: string | undefined;
  }
>()("@mend/store/BlobStoreConfig") {
  static readonly layerFor = (
    target: BlobStoreTarget,
    publicUrl?: string,
  ): Layer.Layer<BlobStoreConfig> => Layer.succeed(BlobStoreConfig, { target, publicUrl });

  /** `MEND_BLOB_STORE*` and the store root, read through the current `ConfigProvider`. */
  static readonly layer: Layer.Layer<BlobStoreConfig, Config.ConfigError | BlobStoreConfigError> =
    Layer.effect(
      BlobStoreConfig,
      Effect.gen(function* () {
        const env = yield* envRecordConfig(["MEND_BLOB_STORE", "MEND_BLOB_STORE_PUBLIC_URL"]);
        const storeRoot = yield* storeRootConfig;
        return yield* Effect.try({
          try: () => resolveBlobStoreConfig({ ...env, MEND_STORE_ROOT: storeRoot }),
          catch: (cause) =>
            cause instanceof BlobStoreConfigError
              ? cause
              : new BlobStoreConfigError({ message: String(cause) }),
        });
      }),
    );
}

/** `MEND_BLOB_STORE*` names no store Mend can open: the server does not start. */
export class BlobStoreConfigError extends Schema.TaggedError<BlobStoreConfigError>()(
  "BlobStoreConfigError",
  { message: Schema.String },
) {}

export interface BlobStoreEnvLike {
  readonly MEND_BLOB_STORE?: string | undefined;
  readonly MEND_BLOB_STORE_PUBLIC_URL?: string | undefined;
  /** The store root the layer resolved (`MEND_STORE_ROOT`, else `<mend home>/store`). */
  readonly MEND_STORE_ROOT?: string | undefined;
}

/**
 * `MEND_BLOB_STORE` is `dir://<absolute path>` or
 * `s3://<bucket>?endpoint=<url>&region=<name>&forcePathStyle=<bool>`; credentials come from the
 * usual `AWS_*` variables through the SDK's default chain. Unset = a directory beside the store
 * root (`<MEND_STORE_ROOT>/_blobs`), which is what `pnpm dev` without Docker gets.
 */
export const resolveBlobStoreConfig = (
  env: BlobStoreEnvLike,
): {
  readonly target: BlobStoreTarget;
  readonly publicUrl: string | undefined;
} => {
  const raw = env.MEND_BLOB_STORE?.trim();
  const publicRaw = env.MEND_BLOB_STORE_PUBLIC_URL?.trim();
  const publicUrl = publicRaw === undefined || publicRaw === "" ? undefined : publicRaw;
  if (publicUrl !== undefined) {
    let parsed: URL;
    try {
      parsed = new URL(publicUrl);
    } catch {
      throw new BlobStoreConfigError({
        message: `MEND_BLOB_STORE_PUBLIC_URL is not a URL: "${publicUrl}".`,
      });
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new BlobStoreConfigError({
        message: "MEND_BLOB_STORE_PUBLIC_URL must be http:// or https://.",
      });
    }
  }
  if (raw === undefined || raw === "") {
    const storeRoot = env.MEND_STORE_ROOT;
    if (storeRoot === undefined || storeRoot === "") {
      throw new BlobStoreConfigError({ message: "A directory blob store needs the store root." });
    }
    return {
      target: { kind: "dir", root: path.join(storeRoot, "_blobs") },
      publicUrl,
    };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BlobStoreConfigError({ message: `MEND_BLOB_STORE is not a URL: "${raw}".` });
  }
  if (url.protocol === "dir:") {
    // `dir:///abs/path` parses with an empty host; `dir://relative` would put the first segment
    // in the host, which is never what anyone meant.
    if (url.host !== "" || !url.pathname.startsWith("/")) {
      throw new BlobStoreConfigError({
        message: `MEND_BLOB_STORE must be dir:///absolute/path for a directory store, got "${raw}".`,
      });
    }
    return {
      target: { kind: "dir", root: decodeURIComponent(url.pathname) },
      publicUrl,
    };
  }
  if (url.protocol === "s3:") {
    const bucket = url.host;
    if (bucket === "")
      throw new BlobStoreConfigError({ message: "MEND_BLOB_STORE s3:// needs a bucket." });
    const endpoint = url.searchParams.get("endpoint") ?? undefined;
    const region = url.searchParams.get("region") ?? "us-east-1";
    const fps = url.searchParams.get("forcePathStyle");
    const forcePathStyle = fps === null ? endpoint !== undefined : fps === "true" || fps === "1";
    return {
      target: { kind: "s3", bucket, endpoint, region, forcePathStyle },
      publicUrl,
    };
  }
  throw new BlobStoreConfigError({
    message: `MEND_BLOB_STORE must be dir:// or s3://, got "${raw}".`,
  });
};
