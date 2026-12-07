import { createHash } from "node:crypto";

/**
 * A git blob id, worked out in process: the hash of `blob <length>\0` and the bytes. The copy
 * never asks the folder's git for one, so nothing in the folder (a filter, a hook) runs.
 */

/** The object formats git has. */
export type BlobAlgorithm = "sha1" | "sha256";

const SHA1 = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;

/**
 * The algorithm behind a blob id the server named, by its length. What has to match is the
 * server's id, so its format decides, not the local repository's.
 */
export const algorithmOf = (blobId: string): BlobAlgorithm | null =>
  SHA1.test(blobId) ? "sha1" : SHA256.test(blobId) ? "sha256" : null;

/** Hashes a blob a chunk at a time; `size` is the byte count the header names. */
export interface BlobHasher {
  readonly update: (bytes: Uint8Array) => void;
  readonly digest: () => string;
}

export const blobHasher = (algorithm: BlobAlgorithm, size: number): BlobHasher => {
  const hash = createHash(algorithm);
  hash.update(`blob ${size}\u0000`);
  return {
    update: (bytes) => {
      hash.update(bytes);
    },
    digest: () => hash.digest("hex"),
  };
};

export const blobIdOf = (algorithm: BlobAlgorithm, bytes: Uint8Array): string => {
  const hasher = blobHasher(algorithm, bytes.byteLength);
  hasher.update(bytes);
  return hasher.digest();
};

/** A symbolic link's blob is its target's text. */
export const linkBlobIdOf = (algorithm: BlobAlgorithm, target: string): string =>
  blobIdOf(algorithm, new TextEncoder().encode(target));

/** A path's name in `originals/`: the sha256 of its text, so any path fits one flat folder. */
export const pathKeyOf = (path: string): string => createHash("sha256").update(path).digest("hex");
