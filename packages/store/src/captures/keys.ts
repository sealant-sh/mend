import * as crypto from "node:crypto";

import { Schema } from "effect";

import { type BlobNotFoundError, type BlobStoreError, isValidBlobKey } from "../blob-store.ts";

// ─── Errors ─────────────────────────────────────────────────────────────────

export class CaptureFormatError extends Schema.TaggedError<CaptureFormatError>()(
  "CaptureFormatError",
  { key: Schema.String, reason: Schema.String },
) {}

/** Bytes did not hash to what their key or index promised. */
export class CaptureIntegrityError extends Schema.TaggedError<CaptureIntegrityError>()(
  "CaptureIntegrityError",
  { key: Schema.String, expected: Schema.String, actual: Schema.String },
) {}

export class ChunkNotFoundError extends Schema.TaggedError<ChunkNotFoundError>()(
  "ChunkNotFoundError",
  { hash: Schema.String },
) {}

export class CaptureSectionPendingError extends Schema.TaggedError<CaptureSectionPendingError>()(
  "CaptureSectionPendingError",
  { section: Schema.String },
) {}

/** A filesystem write under the target directory failed (permissions, a non-empty target…). */
export class MaterializeError extends Schema.TaggedError<MaterializeError>()("MaterializeError", {
  at: Schema.String,
  cause: Schema.Defect(),
}) {}

export type CaptureReadError =
  | CaptureFormatError
  | CaptureIntegrityError
  | ChunkNotFoundError
  | BlobNotFoundError
  | BlobStoreError;

// ─── Keys and digests ───────────────────────────────────────────────────────

export const sha256Hex = (bytes: Uint8Array): string =>
  crypto.createHash("sha256").update(bytes).digest("hex");

/** ADR-0015's capture id: the digest of the manifest's bytes as stored. */
export const captureIdOf = (manifestBytes: Uint8Array): string => sha256Hex(manifestBytes);

/**
 * Key layout, fixed with ADR-0015; `<sha256>` is the lowercase hex digest of the object. A
 * `generation` puts the objects under `captures/<worktree>/<epoch>/g<generation>/` (cross-repo
 * decision 6): content retention condemned is uploaded again under a key no condemnation named, so
 * a delete still in flight for the old key can only reach bytes no capture names. Both forms are
 * read and registered alike; the epoch is always the segment after the worktree.
 */
export const captureKeys = (worktreeId: string, epoch: number, generation?: number) => {
  const base =
    generation === undefined
      ? `captures/${worktreeId}/${epoch}`
      : `captures/${worktreeId}/${epoch}/g${generation}`;
  return {
    pack: (sha: string) => `${base}/packs/${sha}`,
    packIdx: (sha: string) => `${base}/packs/${sha}.idx`,
    tree: (sha: string) => `${base}/trees/${sha}`,
    manifest: (captureId: string) => `${base}/manifests/${captureId}`,
  };
};

export const HEX64 = /^[0-9a-f]{64}$/;

/** The digest a content-addressed key promises: its last path segment (minus `.idx`). */
export const digestOfKey = (key: string): string | null => {
  const last = key.slice(key.lastIndexOf("/") + 1).replace(/\.idx$/, "");
  return HEX64.test(last) ? last : null;
};

/**
 * The SHA-256 of the bytes a key names, when its name says it: a pack, tree or manifest key ends
 * in it. A pack index names its pack's digest, not its own: null.
 */
export const contentDigestOfKey = (key: string): string | null =>
  key.endsWith(".idx") ? null : digestOfKey(key);

/** Git pack keys travel as `packs/<sha>` with the index at `packs/<sha>.idx`. */
export const packIdxKeyOf = (packKey: string): string => `${packKey}.idx`;

/**
 * Where one source archive lives for a session's epoch: content beside the worktree that Mend
 * publishes and sealantd lays down (`@mend/sessions/capture-sources.ts`). It sits under the
 * session's own epoch prefix, so the executor only ever holds URLs under that prefix and capture
 * retention sweeps it with the rest of the fenced epoch.
 */
export const captureSourceKey = (worktreeId: string, epoch: number, sha256: string): string =>
  `captures/${worktreeId}/${epoch}/sources/${sha256}.tar.gz`;

const SOURCE_KEY_TAIL = /\/sources\/[0-9a-f]{64}\.tar\.gz$/;

/**
 * Whether a key names a source archive. Kept apart from [`isCaptureObjectKey`]: an executor may
 * write and register capture objects, while a source is Mend's to publish and the executor's only
 * to read.
 */
export const isCaptureSourceKey = (key: string): boolean => SOURCE_KEY_TAIL.test(key);

const OBJECT_KEY_TAIL =
  /\/(packs\/[0-9a-f]{64}(\.idx)?|trees\/[0-9a-f]{64}|manifests\/[0-9a-f]{64})$/;

/**
 * Whether a key names one capture object — `…/packs/<sha256>`, `…/packs/<sha256>.idx`,
 * `…/trees/<sha256>` or `…/manifests/<sha256>` under some prefix — as opposed to a prefix, an
 * empty string, or anything else a manifest field could carry by mistake. Every HEAD, GET
 * presign and PUT presign the capture routes issue is gated on it: a bare `captures/<worktree>`
 * is never a request to the bucket.
 */
export const isCaptureObjectKey = (key: string): boolean =>
  isValidBlobKey(key) && OBJECT_KEY_TAIL.test(key);
