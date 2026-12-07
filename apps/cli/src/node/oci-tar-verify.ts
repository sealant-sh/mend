import * as crypto from "node:crypto";

const TAR_BLOCK_BYTES = 512;
const MAX_METADATA_JSON_BYTES = 256 * 1024;
const STRICT_SHA256_RE = /^sha256:[0-9a-f]{64}$/;

const parseTarString = (buf: Buffer, start: number, end: number): string => {
  const nul = buf.indexOf(0, start);
  const stop = nul !== -1 && nul < end ? nul : end;
  return buf.subarray(start, stop).toString("utf8").trim();
};

const parseTarSize = (buf: Buffer): number => {
  const first = buf[124] ?? 0;
  // GNU base-256 encoding when high bit is set (for files > 8 GiB).
  if ((first & 0x80) !== 0) {
    let size = BigInt(first & 0x7f);
    for (let i = 125; i < 136; i += 1) {
      size = (size << 8n) | BigInt(buf[i] ?? 0);
    }
    return Number(size);
  }
  const octal = parseTarString(buf, 124, 136);
  if (octal === "") return 0;
  const parsed = Number.parseInt(octal, 8);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
};

const normalizeTarEntryName = (raw: string): string => raw.replace(/^\.\//, "").replace(/^\/+/, "");

const isZeroBlock = (buf: Buffer): boolean => {
  for (let i = 0; i < TAR_BLOCK_BYTES; i += 1) {
    if (buf[i] !== 0) return false;
  }
  return true;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export interface TarDigestVerification {
  readonly matched: boolean;
  readonly reason: string;
}

export interface StreamingTarDigestVerifier {
  readonly feed: (chunk: Uint8Array) => void;
  readonly finish: () => TarDigestVerification;
}

/**
 * Streaming POSIX/USTAR tar inspector for `docker image save` archives.
 *
 * Verifies cryptographically that the streamed archive contains the expected `sha256:<hex>`
 * config or manifest blob AND that the archive's `manifest.json` or `index.json` references it.
 * This allows `mend node` on containerd-backed Docker daemons (where `docker image load` assigns
 * a new OCI manifest ID to a classic `docker save` tarball) to prove archive integrity without
 * buffering gigabytes of image layers on disk or in memory.
 */
export const createTarDigestVerifier = (expectedDigest: string): StreamingTarDigestVerifier => {
  const validDigest = STRICT_SHA256_RE.test(expectedDigest);
  const expectedHex = validDigest ? expectedDigest.slice("sha256:".length) : "";
  const matchingBlobNames = new Set([`blobs/sha256/${expectedHex}`, `${expectedHex}.json`]);

  let mode: "header" | "data" | "padding" = "header";
  let headerBuf: Buffer = Buffer.alloc(0);
  let remainingData = 0;
  let remainingPadding = 0;
  let activeHash: crypto.Hash | null = null;
  let activeMetadataKind: "manifest" | "index" | null = null;
  let activeMetadataChunks: Array<Buffer> = [];
  let activeMetadataBytes = 0;

  let manifestJsonText: string | null = null;
  let indexJsonText: string | null = null;
  let verifiedBlobHashMatch = false;
  let sawCorruptBlob = false;

  const finalizeActiveEntry = (): void => {
    if (activeHash !== null) {
      const digestHex = activeHash.digest("hex");
      if (digestHex === expectedHex) {
        verifiedBlobHashMatch = true;
      } else {
        sawCorruptBlob = true;
      }
      activeHash = null;
    }
    if (activeMetadataKind !== null) {
      const text = Buffer.concat(activeMetadataChunks).toString("utf8");
      if (activeMetadataKind === "manifest") manifestJsonText = text;
      else indexJsonText = text;
      activeMetadataKind = null;
      activeMetadataChunks = [];
      activeMetadataBytes = 0;
    }
  };

  const feed = (chunk: Uint8Array): void => {
    if (!validDigest || chunk.byteLength === 0) return;
    const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let offset = 0;

    while (offset < buf.byteLength) {
      if (mode === "header") {
        const need = TAR_BLOCK_BYTES - headerBuf.byteLength;
        const take = Math.min(need, buf.byteLength - offset);
        headerBuf =
          headerBuf.byteLength === 0
            ? buf.subarray(offset, offset + take)
            : Buffer.concat([headerBuf, buf.subarray(offset, offset + take)]);
        offset += take;
        if (headerBuf.byteLength < TAR_BLOCK_BYTES) break;

        const block = headerBuf;
        headerBuf = Buffer.alloc(0);
        if (isZeroBlock(block)) {
          // End-of-archive zero block; keep scanning remaining blocks harmlessly.
          continue;
        }
        const namePart = parseTarString(block, 0, 100);
        const magic = parseTarString(block, 257, 263);
        const prefix = magic.startsWith("ustar") ? parseTarString(block, 345, 500) : "";
        const rawName = prefix === "" ? namePart : `${prefix}/${namePart}`;
        const name = normalizeTarEntryName(rawName);
        const size = parseTarSize(block);
        const typeFlag = block[156] ?? 0;
        const isRegularFile = typeFlag === 0 || typeFlag === 0x30; // '\0' or '0'

        if (isRegularFile && matchingBlobNames.has(name)) {
          activeHash = crypto.createHash("sha256");
        } else if (isRegularFile && name === "manifest.json" && size <= MAX_METADATA_JSON_BYTES) {
          activeMetadataKind = "manifest";
          activeMetadataChunks = [];
          activeMetadataBytes = 0;
        } else if (isRegularFile && name === "index.json" && size <= MAX_METADATA_JSON_BYTES) {
          activeMetadataKind = "index";
          activeMetadataChunks = [];
          activeMetadataBytes = 0;
        }

        remainingData = size;
        remainingPadding = (TAR_BLOCK_BYTES - (size % TAR_BLOCK_BYTES)) % TAR_BLOCK_BYTES;
        if (remainingData > 0) {
          mode = "data";
        } else {
          finalizeActiveEntry();
          mode = remainingPadding > 0 ? "padding" : "header";
        }
      } else if (mode === "data") {
        const take = Math.min(remainingData, buf.byteLength - offset);
        const slice = buf.subarray(offset, offset + take);
        if (activeHash !== null) {
          activeHash.update(slice);
        }
        if (activeMetadataKind !== null) {
          if (activeMetadataBytes + slice.byteLength <= MAX_METADATA_JSON_BYTES) {
            activeMetadataChunks.push(Buffer.from(slice));
            activeMetadataBytes += slice.byteLength;
          } else {
            activeMetadataKind = null;
            activeMetadataChunks = [];
          }
        }
        offset += take;
        remainingData -= take;
        if (remainingData === 0) {
          finalizeActiveEntry();
          mode = remainingPadding > 0 ? "padding" : "header";
        }
      } else if (mode === "padding") {
        const take = Math.min(remainingPadding, buf.byteLength - offset);
        offset += take;
        remainingPadding -= take;
        if (remainingPadding === 0) {
          mode = "header";
        }
      }
    }
  };

  const finish = (): TarDigestVerification => {
    if (!validDigest) {
      return { matched: false, reason: "Invalid expected sha256 digest." };
    }
    if (sawCorruptBlob) {
      return {
        matched: false,
        reason: `Archive blob for '${expectedDigest}' failed SHA-256 verification.`,
      };
    }

    let manifestReferencesExpected = false;
    if (manifestJsonText !== null) {
      try {
        const parsed: unknown = JSON.parse(manifestJsonText);
        if (Array.isArray(parsed)) {
          for (const entry of parsed) {
            if (!isRecord(entry) || typeof entry["Config"] !== "string") continue;
            const cfg = normalizeTarEntryName(entry["Config"]);
            if (matchingBlobNames.has(cfg)) {
              manifestReferencesExpected = true;
              break;
            }
          }
        }
      } catch {
        // Ignore malformed manifest.json.
      }
    }

    let indexReferencesExpected = false;
    if (indexJsonText !== null) {
      try {
        const parsed: unknown = JSON.parse(indexJsonText);
        if (isRecord(parsed) && Array.isArray(parsed["manifests"])) {
          for (const entry of parsed["manifests"]) {
            if (isRecord(entry) && entry["digest"] === expectedDigest) {
              indexReferencesExpected = true;
              break;
            }
          }
        }
      } catch {
        // Ignore malformed index.json.
      }
    }

    if (!manifestReferencesExpected && !indexReferencesExpected) {
      return {
        matched: false,
        reason: `Archive metadata does not reference expected digest '${expectedDigest}'.`,
      };
    }
    if (!verifiedBlobHashMatch) {
      return {
        matched: false,
        reason: `Archive did not contain a verified blob hashing to '${expectedDigest}'.`,
      };
    }
    return { matched: true, reason: "ok" };
  };

  return { feed, finish };
};
