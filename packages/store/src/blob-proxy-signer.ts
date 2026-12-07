import * as crypto from "node:crypto";

import { Clock, Config, Effect, Layer, Redacted, Schema } from "effect";
import * as Context from "effect/Context";

import {
  isValidBlobKey,
  PUT_URL_TTL_MAX_SECONDS,
  type PresignMethod,
  UPLOAD_ID,
} from "./blob-store-model.ts";
import { DeploymentConfig } from "./deployment.ts";

/**
 * Authenticated, single-object, expiry-signed capability tokens for the `dir://` blob proxy route
 * (`GET /blob/:token` and `PUT /blob/:token`, ADR 0030 Section 4.D).
 *
 * Every token binds:
 * - exact HTTP method (`GET` or `PUT`)
 * - exact logical blob key (never a filesystem path)
 * - hard expiration timestamp (`exp`, clamped to `PUT_URL_TTL_MAX_SECONDS` for PUTs)
 * - optional exact byte count (`len`) and content SHA-256 (`sha`)
 * - optional multipart target (`uploadId`, `partNumber`) for part PUTs
 *
 * Tokens are MAC'd with HMAC-SHA256 over `v1.<payload>` and verified in constant time.
 */

const TOKEN_VERSION = "v1";
const MAX_TOKEN_LENGTH = 2048;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const TOKEN_SEGMENT = /^[A-Za-z0-9_-]+$/;

const BlobProxyMultipartSchema = Schema.Struct({
  uploadId: Schema.String,
  partNumber: Schema.Int,
});

const BlobProxyPayloadSchema = Schema.Struct({
  m: Schema.Literals(["GET", "PUT"]),
  k: Schema.String,
  exp: Schema.Int,
  n: Schema.String,
  len: Schema.optionalKey(Schema.Int),
  sha: Schema.optionalKey(Schema.String),
  u: Schema.optionalKey(BlobProxyMultipartSchema),
});

const decodePayload = Schema.decodeUnknownSync(BlobProxyPayloadSchema);

export interface BlobProxyGrant {
  readonly method: PresignMethod;
  readonly key: string;
  readonly expiresAtMs: number;
  readonly contentLength?: number;
  readonly sha256?: string;
  readonly multipart?: {
    readonly uploadId: string;
    readonly partNumber: number;
  };
}

export interface SignBlobProxyInput {
  readonly method: PresignMethod;
  readonly key: string;
  readonly ttlSeconds: number;
  readonly contentLength?: number;
  readonly sha256?: string;
  readonly multipart?: {
    readonly uploadId: string;
    readonly partNumber: number;
  };
}

export type BlobProxyVerifyFailure =
  | "malformed"
  | "invalid-signature"
  | "expired"
  | "method-mismatch"
  | "invalid-claim";

export type BlobProxyVerifyResult =
  | { readonly ok: true; readonly grant: BlobProxyGrant }
  | { readonly ok: false; readonly reason: BlobProxyVerifyFailure };

export interface BlobProxySignerShape {
  /** Public base URL of the session channel serving `/blob/:token`, without a trailing slash. */
  readonly endpointUrl: string;
  /** Mint an expiry-signed single-object URL `${endpointUrl}/blob/${token}`. */
  readonly signUrl: (input: SignBlobProxyInput) => Effect.Effect<string>;
  /** Mint the raw token for one object operation. */
  readonly signToken: (input: SignBlobProxyInput) => Effect.Effect<string>;
  /** Verify a token for `method` at the current clock; constant-time MAC check, fail-closed. */
  readonly verifyToken: (
    token: string,
    method: PresignMethod,
  ) => Effect.Effect<BlobProxyVerifyResult>;
}

/** Derive a dedicated 32-byte MAC key from a high-entropy secret via HMAC domain separation. */
const deriveMacKey = (secret: string): Buffer =>
  crypto.createHmac("sha256", "mend:dir-blob-proxy:v1").update(secret).digest();

const computeMac = (key: Buffer, signingInput: string): Buffer =>
  crypto.createHmac("sha256", key).update(signingInput).digest();

/** Pure constructor for tests and layers: derives its MAC key once from `secret`. */
export const makeBlobProxySigner = (
  secret: Redacted.Redacted,
  endpointUrl: string,
): BlobProxySignerShape => {
  const macKey = deriveMacKey(Redacted.value(secret));
  const normalizedBase = endpointUrl.replace(/\/+$/, "");

  const signToken = Effect.fnUntraced(function* (input: SignBlobProxyInput) {
    const nowMs = yield* Clock.currentTimeMillis;
    const maxTtl =
      input.method === "PUT" ? PUT_URL_TTL_MAX_SECONDS : Math.max(PUT_URL_TTL_MAX_SECONDS, 3600);
    const clampedTtl = Math.max(1, Math.min(Math.floor(input.ttlSeconds), maxTtl));
    const payload = {
      m: input.method,
      k: input.key,
      exp: nowMs + clampedTtl * 1000,
      n: crypto.randomBytes(12).toString("base64url"),
      ...(input.contentLength === undefined ? {} : { len: input.contentLength }),
      ...(input.sha256 === undefined ? {} : { sha: input.sha256 }),
      ...(input.multipart === undefined ? {} : { u: input.multipart }),
    };
    const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const signingInput = `${TOKEN_VERSION}.${encodedPayload}`;
    const sig = computeMac(macKey, signingInput).toString("base64url");
    return `${signingInput}.${sig}`;
  });

  const signUrl = Effect.fnUntraced(function* (input: SignBlobProxyInput) {
    const token = yield* signToken(input);
    return `${normalizedBase}/blob/${token}`;
  });

  const verifyToken = Effect.fnUntraced(function* (token: string, method: PresignMethod) {
    if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
      return { ok: false, reason: "malformed" } as const;
    }
    const parts = token.split(".");
    if (parts.length !== 3) return { ok: false, reason: "malformed" } as const;
    const [version, payloadPart, sigPart] = parts;
    if (
      version !== TOKEN_VERSION ||
      payloadPart === undefined ||
      sigPart === undefined ||
      !TOKEN_SEGMENT.test(payloadPart) ||
      !TOKEN_SEGMENT.test(sigPart)
    ) {
      return { ok: false, reason: "malformed" } as const;
    }
    const providedMac = Buffer.from(sigPart, "base64url");
    const expectedMac = computeMac(macKey, `${version}.${payloadPart}`);
    const expectedB64 = Buffer.from(expectedMac.toString("base64url"), "utf8");
    const providedB64 = Buffer.from(sigPart, "utf8");
    // Compare canonical base64url encodings in constant time so non-canonical trailing padding
    // bits on the 43rd base64url character are also rejected.
    if (
      providedMac.length !== expectedMac.length ||
      providedB64.length !== expectedB64.length ||
      !crypto.timingSafeEqual(providedB64, expectedB64)
    ) {
      return { ok: false, reason: "invalid-signature" } as const;
    }
    let decoded: typeof BlobProxyPayloadSchema.Type;
    try {
      const raw: unknown = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
      decoded = decodePayload(raw);
    } catch {
      return { ok: false, reason: "malformed" } as const;
    }
    if (decoded.m !== method) {
      return { ok: false, reason: "method-mismatch" } as const;
    }
    if (!isValidBlobKey(decoded.k)) {
      return { ok: false, reason: "invalid-claim" } as const;
    }
    if (decoded.len !== undefined && (!Number.isInteger(decoded.len) || decoded.len < 0)) {
      return { ok: false, reason: "invalid-claim" } as const;
    }
    if (decoded.sha !== undefined && !SHA256_HEX.test(decoded.sha)) {
      return { ok: false, reason: "invalid-claim" } as const;
    }
    if (decoded.u !== undefined) {
      if (
        decoded.m !== "PUT" ||
        !UPLOAD_ID.test(decoded.u.uploadId) ||
        decoded.u.uploadId.length > 1024 ||
        !Number.isInteger(decoded.u.partNumber) ||
        decoded.u.partNumber < 1 ||
        decoded.u.partNumber > 10_000
      ) {
        return { ok: false, reason: "invalid-claim" } as const;
      }
    }
    const nowMs = yield* Clock.currentTimeMillis;
    if (nowMs > decoded.exp) {
      return { ok: false, reason: "expired" } as const;
    }
    return {
      ok: true,
      grant: {
        method: decoded.m,
        key: decoded.k,
        expiresAtMs: decoded.exp,
        ...(decoded.len === undefined ? {} : { contentLength: decoded.len }),
        ...(decoded.sha === undefined ? {} : { sha256: decoded.sha }),
        ...(decoded.u === undefined ? {} : { multipart: decoded.u }),
      },
    } as const;
  });

  return { endpointUrl: normalizedBase, signUrl, signToken, verifyToken };
};

export const BlobStoreProxySigner: Context.Reference<BlobProxySignerShape | null> =
  Context.Reference<BlobProxySignerShape | null>("@mend/store/BlobStoreProxySigner", {
    defaultValue: () => null,
  });

/**
 * Optional capability signer for the `dir://` blob proxy route. Null when no network session
 * endpoint or signing secret is configured, or when the blob store is S3/Garage.
 * Defaults to null (fail-closed: without a configured signer, `/blob/:token` is never served).
 */
export class BlobProxySigner extends Context.Service<
  BlobProxySigner,
  BlobProxySignerShape | null
>()("@mend/store/BlobProxySigner") {
  static readonly layerDisabled: Layer.Layer<BlobProxySigner> = Layer.succeed(
    BlobProxySigner,
    null,
  );

  static readonly layerFor = (
    secret: Redacted.Redacted,
    endpointUrl: string,
  ): Layer.Layer<BlobProxySigner> =>
    Layer.succeed(BlobProxySigner, makeBlobProxySigner(secret, endpointUrl));

  /**
   * Builds a signer from `BETTER_AUTH_SECRET` (or `MEND_BLOB_PROXY_SECRET`) and
   * `DeploymentConfig.sessionEndpoint.url` when the session endpoint is configured; yields null
   * when no session endpoint or secret is present (fail-closed).
   */
  static readonly layer: Layer.Layer<BlobProxySigner, Config.ConfigError, DeploymentConfig> =
    Layer.effect(
      BlobProxySigner,
      Effect.gen(function* () {
        const deployment = yield* DeploymentConfig;
        if (deployment.sessionEndpoint === undefined) return null;
        const secret = yield* Config.option(Config.Redacted("MEND_BLOB_PROXY_SECRET")).pipe(
          Effect.flatMap((explicit) =>
            explicit._tag === "Some"
              ? Effect.succeed(explicit)
              : Config.option(Config.Redacted("BETTER_AUTH_SECRET")),
          ),
        );
        if (secret._tag === "None" || Redacted.value(secret.value).trim() === "") return null;
        return makeBlobProxySigner(secret.value, deployment.sessionEndpoint.url);
      }),
    );
}
