import * as crypto from "node:crypto";

const TAR_BLOCK_BYTES = 512;
const MAX_METADATA_JSON_BYTES = 256 * 1024;
const MAX_PAX_OR_LONGLINK_BYTES = 64 * 1024;
const STRICT_SHA256_RE = /^sha256:[0-9a-f]{64}$/;
const BLOB_SHA256_PATH_RE = /^blobs\/sha256\/([0-9a-f]{64})$/;
const LEGACY_CONFIG_JSON_RE = /^([0-9a-f]{64})\.json$/;

const parseTarString = (buf: Buffer, start: number, end: number): string => {
  const nul = buf.indexOf(0, start);
  const stop = nul !== -1 && nul < end ? nul : end;
  return buf.subarray(start, stop).toString("utf8").trim();
};

const parseTarSize = (buf: Buffer): number | null => {
  const first = buf[124] ?? 0;
  // GNU base-256 encoding when high bit is set (for files > 8 GiB).
  if ((first & 0x80) !== 0) {
    let size = BigInt(first & 0x7f);
    for (let i = 125; i < 136; i += 1) {
      size = (size << 8n) | BigInt(buf[i] ?? 0);
    }
    const asNum = Number(size);
    return Number.isSafeInteger(asNum) && asNum >= 0 ? asNum : null;
  }
  const octal = parseTarString(buf, 124, 136);
  if (octal === "") return 0;
  if (!/^[0-7]+$/.test(octal)) return null;
  const parsed = Number.parseInt(octal, 8);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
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

/** Parse POSIX PAX extended header records (`<length> <key>=<value>\n`). */
const parsePaxRecords = (raw: Buffer): ReadonlyMap<string, string> => {
  const records = new Map<string, string>();
  let offset = 0;
  while (offset < raw.byteLength) {
    const spaceIdx = raw.indexOf(0x20, offset);
    if (spaceIdx === -1) break;
    const lenStr = raw.subarray(offset, spaceIdx).toString("utf8");
    const recordLen = Number.parseInt(lenStr, 10);
    if (!Number.isInteger(recordLen) || recordLen <= 0 || offset + recordLen > raw.byteLength) {
      break;
    }
    const body = raw
      .subarray(spaceIdx + 1, offset + recordLen)
      .toString("utf8")
      .replace(/\n$/, "");
    const eqIdx = body.indexOf("=");
    if (eqIdx > 0) {
      records.set(body.slice(0, eqIdx), body.slice(eqIdx + 1));
    }
    offset += recordLen;
  }
  return records;
};

const extractDigestFromBlobPath = (normalizedName: string): string | null => {
  const ociMatch = BLOB_SHA256_PATH_RE.exec(normalizedName);
  if (ociMatch?.[1] !== undefined) return `sha256:${ociMatch[1]}`;
  const legacyMatch = LEGACY_CONFIG_JSON_RE.exec(normalizedName);
  if (legacyMatch?.[1] !== undefined) return `sha256:${legacyMatch[1]}`;
  return null;
};

export interface VerifiedContainerConfig {
  readonly entrypoint: ReadonlyArray<string>;
  readonly cmd: ReadonlyArray<string>;
  readonly env: ReadonlyArray<string>;
  readonly user: string;
  readonly workingDir: string;
  readonly labels: Readonly<Record<string, string>>;
}

const normalizeStringArray = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

const normalizeStringRecord = (value: unknown): Readonly<Record<string, string>> => {
  if (!isRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
};

/** Normalize an OCI / Docker image `.Config` / `.config` object for exact comparison. */
export const parseNormalizedContainerConfig = (raw: unknown): VerifiedContainerConfig => {
  if (!isRecord(raw)) {
    return { entrypoint: [], cmd: [], env: [], user: "", workingDir: "", labels: {} };
  }
  return {
    entrypoint: normalizeStringArray(raw["Entrypoint"]),
    cmd: normalizeStringArray(raw["Cmd"]),
    env: normalizeStringArray(raw["Env"]),
    user: typeof raw["User"] === "string" ? raw["User"] : "",
    workingDir: typeof raw["WorkingDir"] === "string" ? raw["WorkingDir"] : "",
    labels: normalizeStringRecord(raw["Labels"]),
  };
};

export interface VerifiedArchiveConfig {
  readonly configDigest: string;
  readonly os: string | undefined;
  readonly architecture: string | undefined;
  readonly created: string | undefined;
  readonly rootFsLayers: ReadonlyArray<string>;
  readonly containerConfig: VerifiedContainerConfig;
}

export interface TarDigestVerification {
  readonly matched: boolean;
  readonly reason: string;
  readonly config?: VerifiedArchiveConfig;
}

export interface StreamingTarDigestVerifier {
  readonly feed: (chunk: Uint8Array) => void;
  readonly finish: () => TarDigestVerification;
}

/**
 * Streaming POSIX/USTAR/PAX/GNU tar inspector for `docker image save` archives.
 *
 * Enforces:
 * - PAX (`x`/`g`) and GNU LongLink (`L`) extended path & size headers,
 * - strict 2-block zero EOF marker (rejecting truncated streams and ignoring trailing garbage),
 * - single-image non-ambiguity (rejecting multi-image archives),
 * - cryptographic SHA-256 verification of the requested `expectedDigest` blob AND the single
 *   image's `manifest.json[0].Config` blob,
 * - extraction of verified `config` identity (`configDigest`, `os`, `architecture`, `created`,
 *   `rootFsLayers`) so containerd-backed Docker daemons bind the requested digest strictly to
 *   the selected loaded immutable local image ID.
 */
export const createTarDigestVerifier = (expectedDigest: string): StreamingTarDigestVerifier => {
  const validDigest = STRICT_SHA256_RE.test(expectedDigest);

  let mode: "header" | "data" | "padding" | "eof" | "invalid" = "header";
  let invalidReason = "";
  let headerBuf: Buffer = Buffer.alloc(0);
  let consecutiveZeroBlocks = 0;
  let remainingData = 0;
  let remainingPadding = 0;

  let globalPax: ReadonlyMap<string, string> = new Map();
  let nextPax: ReadonlyMap<string, string> | null = null;
  let nextGnuLongName: string | null = null;

  type ActiveEntry =
    | { readonly kind: "none" }
    | {
        readonly kind: "pax-global" | "pax-next" | "gnu-longname";
        readonly chunks: Array<Buffer>;
        bytes: number;
      }
    | {
        readonly kind: "manifest" | "index";
        readonly chunks: Array<Buffer>;
        bytes: number;
      }
    | {
        readonly kind: "blob";
        readonly declaredDigest: string;
        readonly hash: crypto.Hash;
        readonly captureJson: boolean;
        readonly chunks: Array<Buffer>;
        bytes: number;
      };

  let activeEntry: ActiveEntry = { kind: "none" };
  let manifestJsonText: string | null = null;
  let indexJsonText: string | null = null;
  const verifiedBlobs = new Map<string, Buffer | null>();
  let sawCorruptBlob: string | null = null;

  const failStream = (reason: string): void => {
    mode = "invalid";
    invalidReason = reason;
  };

  const finalizeActiveEntry = (): void => {
    const entry = activeEntry;
    activeEntry = { kind: "none" };
    if (entry.kind === "none") return;

    if (entry.kind === "pax-global") {
      const merged = new Map(globalPax);
      for (const [k, v] of parsePaxRecords(Buffer.concat(entry.chunks))) {
        merged.set(k, v);
      }
      globalPax = merged;
      return;
    }
    if (entry.kind === "pax-next") {
      nextPax = parsePaxRecords(Buffer.concat(entry.chunks));
      return;
    }
    if (entry.kind === "gnu-longname") {
      const buf = Buffer.concat(entry.chunks);
      const nul = buf.indexOf(0);
      nextGnuLongName = (nul === -1 ? buf : buf.subarray(0, nul)).toString("utf8");
      return;
    }
    if (entry.kind === "manifest") {
      manifestJsonText = Buffer.concat(entry.chunks).toString("utf8");
      return;
    }
    if (entry.kind === "index") {
      indexJsonText = Buffer.concat(entry.chunks).toString("utf8");
      return;
    }
    if (entry.kind === "blob") {
      const computed = `sha256:${entry.hash.digest("hex")}`;
      if (computed !== entry.declaredDigest) {
        sawCorruptBlob = entry.declaredDigest;
        return;
      }
      verifiedBlobs.set(
        entry.declaredDigest,
        entry.captureJson ? Buffer.concat(entry.chunks) : null,
      );
    }
  };

  const feed = (chunk: Uint8Array): void => {
    if (!validDigest || mode === "eof" || mode === "invalid" || chunk.byteLength === 0) return;
    const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let offset = 0;

    while (offset < buf.byteLength) {
      if (mode === "header") {
        const need = TAR_BLOCK_BYTES - headerBuf.byteLength;
        const take = Math.min(need, buf.byteLength - offset);
        headerBuf =
          headerBuf.byteLength === 0
            ? Buffer.from(buf.subarray(offset, offset + take))
            : Buffer.concat([headerBuf, buf.subarray(offset, offset + take)]);
        offset += take;
        if (headerBuf.byteLength < TAR_BLOCK_BYTES) break;

        const block = headerBuf;
        headerBuf = Buffer.alloc(0);
        if (isZeroBlock(block)) {
          consecutiveZeroBlocks += 1;
          if (consecutiveZeroBlocks >= 2) {
            mode = "eof";
            break;
          }
          continue;
        }
        consecutiveZeroBlocks = 0;

        const parsedSize = parseTarSize(block);
        if (parsedSize === null) {
          failStream("Tar archive contains an invalid entry size header.");
          break;
        }

        const typeFlag = block[156] ?? 0;
        const namePart = parseTarString(block, 0, 100);
        const magic = parseTarString(block, 257, 263);
        const prefix = magic.startsWith("ustar") ? parseTarString(block, 345, 500) : "";
        const headerRawName = prefix === "" ? namePart : `${prefix}/${namePart}`;

        // PAX extended header ('x'), PAX global header ('g'), GNU LongLink ('L')
        if (typeFlag === 0x78 || typeFlag === 0x67 || typeFlag === 0x4c) {
          if (parsedSize > MAX_PAX_OR_LONGLINK_BYTES) {
            failStream("Tar archive extended metadata header exceeds maximum allowed size.");
            break;
          }
          activeEntry = {
            kind:
              typeFlag === 0x67 ? "pax-global" : typeFlag === 0x78 ? "pax-next" : "gnu-longname",
            chunks: [],
            bytes: 0,
          };
          remainingData = parsedSize;
          remainingPadding = (TAR_BLOCK_BYTES - (parsedSize % TAR_BLOCK_BYTES)) % TAR_BLOCK_BYTES;
          if (remainingData > 0) {
            mode = "data";
          } else {
            finalizeActiveEntry();
            mode = remainingPadding > 0 ? "padding" : "header";
          }
          continue;
        }

        // Apply and consume any pending PAX / GNU LongLink overrides for this entry.
        const paxPath = nextPax?.get("path") ?? globalPax.get("path");
        const paxSizeStr = nextPax?.get("size") ?? globalPax.get("size");
        const rawName = paxPath ?? nextGnuLongName ?? headerRawName;
        nextPax = null;
        nextGnuLongName = null;

        let effectiveSize = parsedSize;
        if (paxSizeStr !== undefined) {
          const paxSize = Number.parseInt(paxSizeStr, 10);
          if (!Number.isSafeInteger(paxSize) || paxSize < 0) {
            failStream("Tar archive PAX size record is invalid.");
            break;
          }
          effectiveSize = paxSize;
        }

        const name = normalizeTarEntryName(rawName);
        const isRegularFile = typeFlag === 0 || typeFlag === 0x30; // '\0' or '0'

        if (isRegularFile && name === "manifest.json") {
          if (effectiveSize > MAX_METADATA_JSON_BYTES) {
            failStream("Tar archive manifest.json exceeds size limit.");
            break;
          }
          activeEntry = { kind: "manifest", chunks: [], bytes: 0 };
        } else if (isRegularFile && name === "index.json") {
          if (effectiveSize > MAX_METADATA_JSON_BYTES) {
            failStream("Tar archive index.json exceeds size limit.");
            break;
          }
          activeEntry = { kind: "index", chunks: [], bytes: 0 };
        } else if (isRegularFile) {
          const declaredDigest = extractDigestFromBlobPath(name);
          if (
            declaredDigest !== null &&
            (declaredDigest === expectedDigest || effectiveSize <= MAX_METADATA_JSON_BYTES)
          ) {
            activeEntry = {
              kind: "blob",
              declaredDigest,
              hash: crypto.createHash("sha256"),
              captureJson: effectiveSize <= MAX_METADATA_JSON_BYTES,
              chunks: [],
              bytes: 0,
            };
          } else {
            activeEntry = { kind: "none" };
          }
        } else {
          activeEntry = { kind: "none" };
        }

        remainingData = effectiveSize;
        remainingPadding = (TAR_BLOCK_BYTES - (effectiveSize % TAR_BLOCK_BYTES)) % TAR_BLOCK_BYTES;
        if (remainingData > 0) {
          mode = "data";
        } else {
          finalizeActiveEntry();
          mode = remainingPadding > 0 ? "padding" : "header";
        }
      } else if (mode === "data") {
        const take = Math.min(remainingData, buf.byteLength - offset);
        const slice = buf.subarray(offset, offset + take);
        if (activeEntry.kind === "blob") {
          activeEntry.hash.update(slice);
          if (
            activeEntry.captureJson &&
            activeEntry.bytes + slice.byteLength <= MAX_METADATA_JSON_BYTES
          ) {
            activeEntry.chunks.push(Buffer.from(slice));
            activeEntry.bytes += slice.byteLength;
          }
        } else if (activeEntry.kind !== "none") {
          activeEntry.chunks.push(Buffer.from(slice));
          activeEntry.bytes += slice.byteLength;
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
    if (mode === "invalid") {
      return { matched: false, reason: invalidReason || "Malformed tar archive." };
    }
    if (mode !== "eof" || remainingData > 0 || remainingPadding > 0 || headerBuf.byteLength > 0) {
      return {
        matched: false,
        reason: "Image tar archive ended prematurely (missing EOF blocks or truncated entry).",
      };
    }
    if (sawCorruptBlob !== null) {
      return {
        matched: false,
        reason: `Archive blob '${sawCorruptBlob}' failed SHA-256 verification.`,
      };
    }

    // Require an unambiguous single-image manifest.json.
    if (manifestJsonText === null) {
      return { matched: false, reason: "Image archive is missing manifest.json." };
    }
    let manifestEntries: unknown;
    try {
      manifestEntries = JSON.parse(manifestJsonText);
    } catch {
      return { matched: false, reason: "Image archive manifest.json is not valid JSON." };
    }
    if (!Array.isArray(manifestEntries) || manifestEntries.length !== 1) {
      return {
        matched: false,
        reason: `Image archive must contain exactly 1 image entry in manifest.json (found ${Array.isArray(manifestEntries) ? String(manifestEntries.length) : "non-array"}).`,
      };
    }
    const manifestEntry = manifestEntries[0];
    if (!isRecord(manifestEntry) || typeof manifestEntry["Config"] !== "string") {
      return { matched: false, reason: "Image archive manifest.json entry is missing Config." };
    }
    const configDigest = extractDigestFromBlobPath(normalizeTarEntryName(manifestEntry["Config"]));
    if (configDigest === null) {
      return {
        matched: false,
        reason: `Image archive manifest.json Config '${manifestEntry["Config"]}' is not a sha256 blob.`,
      };
    }

    // If index.json is present, also require single-manifest non-ambiguity.
    let indexDigest: string | null = null;
    if (indexJsonText !== null) {
      let parsedIndex: unknown;
      try {
        parsedIndex = JSON.parse(indexJsonText);
      } catch {
        return { matched: false, reason: "Image archive index.json is not valid JSON." };
      }
      if (!isRecord(parsedIndex) || !Array.isArray(parsedIndex["manifests"])) {
        return { matched: false, reason: "Image archive index.json is missing manifests array." };
      }
      if (parsedIndex["manifests"].length !== 1) {
        return {
          matched: false,
          reason: `Image archive must contain exactly 1 manifest entry in index.json (found ${String(parsedIndex["manifests"].length)}).`,
        };
      }
      const firstManifest = parsedIndex["manifests"][0];
      if (
        isRecord(firstManifest) &&
        typeof firstManifest["digest"] === "string" &&
        STRICT_SHA256_RE.test(firstManifest["digest"])
      ) {
        indexDigest = firstManifest["digest"];
      }
    }

    const expectedReferenced = configDigest === expectedDigest || indexDigest === expectedDigest;
    if (!expectedReferenced) {
      return {
        matched: false,
        reason: `Single-image archive metadata references config '${configDigest}'${indexDigest === null ? "" : ` / index '${indexDigest}'`}, not expected '${expectedDigest}'.`,
      };
    }
    if (!verifiedBlobs.has(expectedDigest)) {
      return {
        matched: false,
        reason: `Image archive did not contain a verified blob hashing to '${expectedDigest}'.`,
      };
    }

    // When the requested digest is an OCI manifest (or OCI index) rather than the config blob
    // directly, cryptographically verify that the verified manifest's `config.digest` matches
    // `manifest.json[0].Config` so an attacker cannot pair an unrelated verified manifest with
    // a different config blob.
    if (configDigest !== expectedDigest) {
      const expectedBytes = verifiedBlobs.get(expectedDigest);
      if (expectedBytes === undefined || expectedBytes === null) {
        return {
          matched: false,
          reason: `Image archive did not capture verified manifest JSON for '${expectedDigest}'.`,
        };
      }
      let parsedExpected: unknown;
      try {
        parsedExpected = JSON.parse(expectedBytes.toString("utf8"));
      } catch {
        return {
          matched: false,
          reason: `Verified OCI manifest blob '${expectedDigest}' is not valid JSON.`,
        };
      }
      if (!isRecord(parsedExpected)) {
        return {
          matched: false,
          reason: `Verified OCI manifest blob '${expectedDigest}' is not a JSON object.`,
        };
      }

      const verifyImageManifestLinksConfig = (
        manifestObj: Record<string, unknown>,
        manifestDigestLabel: string,
      ): string | null => {
        const cfg = isRecord(manifestObj["config"]) ? manifestObj["config"] : undefined;
        const manifestConfigDigest = typeof cfg?.["digest"] === "string" ? cfg["digest"] : null;
        if (manifestConfigDigest === null || !STRICT_SHA256_RE.test(manifestConfigDigest)) {
          return `Verified OCI manifest '${manifestDigestLabel}' is missing a valid config.digest.`;
        }
        if (manifestConfigDigest !== configDigest) {
          return `Verified OCI manifest '${manifestDigestLabel}' references config '${manifestConfigDigest}', which does not match manifest.json Config '${configDigest}'.`;
        }
        return null;
      };

      if (isRecord(parsedExpected["config"])) {
        const err = verifyImageManifestLinksConfig(parsedExpected, expectedDigest);
        if (err !== null) return { matched: false, reason: err };
      } else if (Array.isArray(parsedExpected["manifests"])) {
        const nonAttestation = parsedExpected["manifests"].filter((entry) => {
          if (!isRecord(entry)) return false;
          const annotations = isRecord(entry["annotations"]) ? entry["annotations"] : undefined;
          if (annotations?.["vnd.docker.reference.type"] === "attestation-manifest") return false;
          const platform = isRecord(entry["platform"]) ? entry["platform"] : undefined;
          if (platform?.["os"] === "unknown" && platform?.["architecture"] === "unknown") {
            return false;
          }
          return true;
        });
        if (nonAttestation.length !== 1) {
          return {
            matched: false,
            reason: `Verified OCI index '${expectedDigest}' must contain exactly 1 image manifest (found ${String(nonAttestation.length)}).`,
          };
        }
        const childEntry = nonAttestation[0];
        const childDigest =
          isRecord(childEntry) &&
          typeof childEntry["digest"] === "string" &&
          STRICT_SHA256_RE.test(childEntry["digest"])
            ? childEntry["digest"]
            : null;
        if (childDigest === null) {
          return {
            matched: false,
            reason: `Verified OCI index '${expectedDigest}' child manifest is missing a valid sha256 digest.`,
          };
        }
        const childBytes = verifiedBlobs.get(childDigest);
        if (childBytes === undefined || childBytes === null) {
          return {
            matched: false,
            reason: `Image archive did not contain verified child manifest JSON '${childDigest}' referenced by OCI index '${expectedDigest}'.`,
          };
        }
        let parsedChild: unknown;
        try {
          parsedChild = JSON.parse(childBytes.toString("utf8"));
        } catch {
          return {
            matched: false,
            reason: `Verified child manifest '${childDigest}' is not valid JSON.`,
          };
        }
        if (!isRecord(parsedChild)) {
          return {
            matched: false,
            reason: `Verified child manifest '${childDigest}' is not a JSON object.`,
          };
        }
        const err = verifyImageManifestLinksConfig(parsedChild, childDigest);
        if (err !== null) return { matched: false, reason: err };
      } else {
        return {
          matched: false,
          reason: `Verified blob '${expectedDigest}' is neither an OCI image manifest nor an OCI index linking to '${configDigest}'.`,
        };
      }
    }

    const configBytes = verifiedBlobs.get(configDigest);
    if (configBytes === undefined || configBytes === null) {
      return {
        matched: false,
        reason: `Image archive did not contain a verified config JSON blob for '${configDigest}'.`,
      };
    }

    let parsedConfig: unknown;
    try {
      parsedConfig = JSON.parse(configBytes.toString("utf8"));
    } catch {
      return { matched: false, reason: "Verified image config blob is not valid JSON." };
    }
    if (!isRecord(parsedConfig)) {
      return { matched: false, reason: "Verified image config blob is not a JSON object." };
    }
    const rootfs = isRecord(parsedConfig["rootfs"]) ? parsedConfig["rootfs"] : undefined;
    const rawLayers = Array.isArray(rootfs?.["diff_ids"]) ? rootfs["diff_ids"] : [];
    const rootFsLayers = rawLayers.filter(
      (layer): layer is string => typeof layer === "string" && STRICT_SHA256_RE.test(layer),
    );
    if (rootFsLayers.length === 0 || rootFsLayers.length !== rawLayers.length) {
      return {
        matched: false,
        reason: "Verified image config blob is missing valid rootfs.diff_ids.",
      };
    }

    return {
      matched: true,
      reason: "ok",
      config: {
        configDigest,
        os: typeof parsedConfig["os"] === "string" ? parsedConfig["os"] : undefined,
        architecture:
          typeof parsedConfig["architecture"] === "string"
            ? parsedConfig["architecture"]
            : undefined,
        created: typeof parsedConfig["created"] === "string" ? parsedConfig["created"] : undefined,
        rootFsLayers,
        containerConfig: parseNormalizedContainerConfig(parsedConfig["config"]),
      },
    };
  };

  return { feed, finish };
};
