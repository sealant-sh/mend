import {
  envRecordConfig,
  FORMAT_DIR_OBJECTS,
  FORMAT_DIR_PACKS,
  MAX_SECTION_FORMAT,
  type SectionFormat,
} from "@mend/store";
import { type Config, Effect, Layer } from "effect";
import * as Context from "effect/Context";

// ─── Policy ─────────────────────────────────────────────────────────────────

/** Presigned URL lifetime; compaction's 30 min grace derives from it (ADR-0015). */
export const PRESIGN_TTL_SECONDS = 15 * 60;

/**
 * How far behind Mend's the bucket's clock may run, for how long a PUT URL it handed out stays
 * usable there: an S3 URL expires at its signing time plus its TTL by the bucket's clock. The
 * signer (Mend, which stamps `X-Amz-Date`) and the verifier (the bucket, which compares it with its
 * own clock) share no clock source Mend can name — the bucket is S3, R2 or a Garage on another
 * host — and Mend never observes the bucket's clock, so the margin is not shrunk to what one NTP
 * host would need (e2e8, kept at 5 min): a bucket whose clock lags by more than it would accept an
 * expired URL past the window a seal waits out, and the seal would stand over bytes a URL could
 * still replace.
 */
export const PUT_URL_CLOCK_MARGIN_SECONDS = 5 * 60;
/**
 * The shortest PUT URL Mend hands out (e2e8, the seal window on Garage). Every URL withholds its
 * epoch's seal until it expires plus `PUT_URL_CLOCK_MARGIN_SECONDS`; at a flat 15 minutes every
 * Stop on a bucket that ignores `If-None-Match` waited 20 minutes to seal. A URL now lives for
 * what its call uploads (`putUrlTtlSeconds`), but never less than this: sealantd reuses a PUT URL
 * it holds for up to 5 minutes after it was answered (`PUT_URL_REUSE`, `registrar.rs`) — a bulk
 * batch paused for a small capture resumes on it, a PUT the store refused for now retries on it —
 * and a bucket checks expiry when the PUT arrives, so a URL must still be good 5 minutes after it
 * left Mend; 30 s more covers the answer's way to the executor.
 */
export const PUT_URL_TTL_MIN_SECONDS = 5 * 60 + 30;
/**
 * The upload rate a PUT URL's lifetime assumes (`putUrlTtlSeconds`): conservative — e2e8's
 * executors shipped at 15 MB/s through a throttled link — so a URL outlives its upload on a slow
 * link. A link slower still only costs a refused PUT that sealantd mints again, never bytes.
 */
export const PUT_URL_ASSUMED_BYTES_PER_SECOND = 1024 * 1024;

/**
 * How long the PUT URLs of one `upload.urls` call live: `PUT_URL_TTL_MIN_SECONDS`, plus the time
 * the call's declared bytes take at `PUT_URL_ASSUMED_BYTES_PER_SECOND` — sealantd uploads a
 * call's objects a few at a time in no set order, so any of them may go last — capped at
 * `PRESIGN_TTL_SECONDS`. A call with a key of unknown size gets the cap.
 */
export const putUrlTtlSeconds = (bytes: number | null): number =>
  bytes === null
    ? PRESIGN_TTL_SECONDS
    : Math.min(
        PRESIGN_TTL_SECONDS,
        PUT_URL_TTL_MIN_SECONDS + Math.ceil(Math.max(0, bytes) / PUT_URL_ASSUMED_BYTES_PER_SECOND),
      );
/** The longest a bound URL could be used, by the bucket's clock: its longest life plus the margin. */
export const BOUND_URL_LIFETIME_MS = (PRESIGN_TTL_SECONDS + PUT_URL_CLOCK_MARGIN_SECONDS) * 1000;

/**
 * Request quota: `upload.urls` CALLS per session per rolling hour, and keys per call. Calls are
 * what cost the registrar (a presign is a local signature; the bucket is never asked); keys are
 * content-addressed dir objects and packs, tiny and many — the first bulk capture of a
 * Mend-size repository is 20,495 dir objects for 134,741 files (observed 2026-09-14), which
 * the daemon ships in batches of 500 keys per call. Counting keys, as the 2,000-URL quota did,
 * only ever punished a big tree; what a session can write is bounded by bytes, below.
 */
export const UPLOAD_CALLS_PER_HOUR = 600;
export const UPLOAD_KEYS_PER_CALL = 1_000;
/**
 * Byte quota: `max(floor, 4× the project's compressed footprint)` per executor launch, priced
 * once per object key. It bounds new work only: nothing a draining, kept or recovering executor
 * ships, no `final` capture's register, and no request an executor marks `flush: final`
 * (`isFinalFlush`), is refused for it (cross-repo decisions 30 and 35). `upload.urls` is the enforcement point — a batch whose declared sizes would take
 * the session over is refused with 413 `byte-quota` before any URL is handed out, so refused bytes
 * never land; `capture.register` is the backstop for what did land (keys the daemon sends no
 * size for), refusing with 409 `byte-quota`. A key is priced when first reserved or first
 * registered and never again: a later manifest lists every pack of the epoch, and unchanged
 * dir objects are not re-uploaded, so the count is naturally incremental. The floor is sized
 * for decision 2 (dependency trees are captured): a Mend-size `node_modules` is 775 MB across
 * 134,103 files (observed 2026-09-14, on the 512 MiB floor it replaced), and a session installs
 * more than once. `MEND_CAPTURE_BYTE_QUOTA_FLOOR` overrides the floor.
 */
export const BYTE_QUOTA_MULTIPLIER = 4;
export const BYTE_QUOTA_FLOOR = 8 * 1024 * 1024 * 1024;
/** Byte ledgers kept in memory, one per launch, the least recently asked about dropped first. */
export const LEDGERS_KEPT = 512;
/** Heartbeat expiry the executor is told (ADR-0002: heartbeat every 10 s against 30 s). */
export const LEASE_EXPIRES_IN_SECS = 30;
/**
 * The lease Mend claims at launch must outlive the executor's boot (cold materialise ≈ 25–55 s,
 * ADR-0002 "Consequences"); the first heartbeat brings it back to the 30 s cadence.
 */
export const LAUNCH_CLAIM_TTL_SECONDS = 5 * 60;
/**
 * How long a register may spend before it answers (e2e8 F2). sealantd times a register out after
 * 60 s and sends it again; a sealing register on the Mend repository over Garage took 4 m 35 s,
 * so every attempt timed out and ran on beside the next. Within this budget the register answers
 * whatever its seal checks concluded; past it, the capture registers without the seal, the answer
 * says `withheld` (`verifying`), the checks go on, and the seal is recorded once they pass — the
 * executor's re-ask (the same register again) reads how it stands. 40 s leaves 20 s of sealantd's
 * 60 s for the store's CAS, the answer and the network.
 */
export const REGISTER_ANSWER_BUDGET_MS = 40_000;
/** The register's answer budget in force (`REGISTER_ANSWER_BUDGET_MS`; a test sets its own). */
export const CaptureRegisterBudget: Context.Reference<number> = Context.Reference<number>(
  "@mend/sessions/capture-channel/CaptureRegisterBudget",
  { defaultValue: () => REGISTER_ANSWER_BUDGET_MS },
);

// ─── Upload policy ──────────────────────────────────────────────────────────

/** Keys at or above this size are planned as multipart uploads. */
export const MULTIPART_THRESHOLD_BYTES = 16 * 1024 * 1024;
/** Part size; S3 and R2 refuse parts under 5 MiB except the last. */
export const MULTIPART_PART_SIZE_BYTES = 16 * 1024 * 1024;
/** S3's cap on parts per upload. */
export const MULTIPART_MAX_PARTS = 10_000;
/**
 * The largest key a bindable call answers as one PUT bound to its bytes, past the multipart
 * threshold. A part URL cannot be bound (a part's bytes are not the object's), so a multipart key
 * records write authority and holds its seal until the URL expires; one bound PUT holds nothing.
 * sealantd takes a single URL for a key it asked parts for, and gives that PUT the time its length
 * needs. The ceiling is S3's own for one PUT: a git pack holding one large new file is a single
 * object of the file's size (2026-10-02: a 629 MiB pack went in parts under a 256 MiB ceiling,
 * and its Stop waited 18 minutes for the part URLs to expire). A bucket checks a URL's expiry
 * when the PUT arrives, so a long upload is not cut off by it.
 */
export const BOUND_SINGLE_PUT_MAX_BYTES = 5 * 1024 * 1024 * 1024;

const S3_MIN_PART_BYTES = 5 * 1024 * 1024;
/** Home-uplink multipart part size for paired nodes (5 MiB S3 floor for fast Wi-Fi retries). */
export const HOME_UPLINK_PART_SIZE_BYTES = S3_MIN_PART_BYTES;
/** Rolling 60 s fast-lane byte allowance for paired-node `small` captures (0 ms pacing). */
export const HOME_UPLINK_SMALL_FAST_LANE_BYTES = 8 * 1024 * 1024;
/** Target sustained pacing rate for non-final `bulk` batches past the fast lane on paired nodes. */
export const HOME_UPLINK_PACE_BYTES_PER_SECOND = 4 * 1024 * 1024;
/** Maximum pacing delay on one `upload.urls` call (well below sealantd's 60 s timeout). */
export const HOME_UPLINK_PACE_MAX_DELAY_MS = 2_000;
/** Rolling window for paired-node home-uplink pacing. */
export const HOME_UPLINK_WINDOW_MS = 60_000;

/** Effective multipart part size for a capture scope's uplink policy (5 MiB for home-uplink, 16 MiB standard). */
export const effectivePartSizeFor = (
  policy: { readonly partSizeBytes: number; readonly homeUplinkPartSizeBytes: number },
  uplinkPolicy: "standard" | "home-uplink" | undefined,
): number =>
  uplinkPolicy === "home-uplink"
    ? Math.min(policy.partSizeBytes, policy.homeUplinkPartSizeBytes)
    : policy.partSizeBytes;

/**
 * How `upload.urls` plans an upload — single PUT below the threshold, parts of `partSizeBytes`
 * above it — how many calls a session may make per rolling hour, of how many keys each, and
 * the floor of the session's byte quota. A test provides small numbers against the directory
 * store; production reads the environment for the sizes and the floor and the constants for
 * the request quota.
 */
export class CaptureUploadPolicy extends Context.Service<
  CaptureUploadPolicy,
  {
    readonly multipartThresholdBytes: number;
    readonly partSizeBytes: number;
    readonly callsPerHour: number;
    readonly keysPerCall: number;
    /** The byte quota is `max(byteQuotaFloorBytes, BYTE_QUOTA_MULTIPLIER × footprint)`. */
    readonly byteQuotaFloorBytes: number;
    /**
     * Refuse a key the executor does not size (docs/adr/0003, multi mode gate). With sizes, every
     * upload URL is signed for exactly the declared bytes and the stored size is verified.
     */
    readonly requireSizes: boolean;
    /**
     * The `manifest_format` both `plan.get`s answer (`MEND_CAPTURE_MANIFEST_FORMAT`): 2 lets
     * executors write dir packs, 1 rolls them back to one object per directory. Reading is
     * never switched off — captures already written in either format keep restoring.
     */
    readonly manifestFormat: SectionFormat;
    /** Multipart part size cap for paired-node home uplinks (ADR 0030 §5.A). */
    readonly homeUplinkPartSizeBytes: number;
    /** Fast-lane byte allowance per rolling 60 s window before pacing non-final bulk batches. */
    readonly homeUplinkSmallFastLaneBytes: number;
    /** Sustained pacing rate (bytes/s) past the fast lane for non-final paired-node uploads. */
    readonly homeUplinkPaceBytesPerSecond: number;
    /** Maximum pacing delay (ms) applied to a single non-final paired-node `upload.urls` call. */
    readonly homeUplinkPaceMaxDelayMs: number;
  }
>()("@mend/sessions/capture-channel/CaptureUploadPolicy") {
  static readonly layerDefaults: Layer.Layer<CaptureUploadPolicy> = Layer.succeed(
    CaptureUploadPolicy,
    {
      multipartThresholdBytes: MULTIPART_THRESHOLD_BYTES,
      partSizeBytes: MULTIPART_PART_SIZE_BYTES,
      callsPerHour: UPLOAD_CALLS_PER_HOUR,
      keysPerCall: UPLOAD_KEYS_PER_CALL,
      byteQuotaFloorBytes: BYTE_QUOTA_FLOOR,
      requireSizes: false,
      manifestFormat: MAX_SECTION_FORMAT,
      homeUplinkPartSizeBytes: HOME_UPLINK_PART_SIZE_BYTES,
      homeUplinkSmallFastLaneBytes: HOME_UPLINK_SMALL_FAST_LANE_BYTES,
      homeUplinkPaceBytesPerSecond: HOME_UPLINK_PACE_BYTES_PER_SECOND,
      homeUplinkPaceMaxDelayMs: HOME_UPLINK_PACE_MAX_DELAY_MS,
    },
  );

  /** `MEND_CAPTURE_*`, read through the current `ConfigProvider`. */
  static readonly layer: Layer.Layer<CaptureUploadPolicy, Config.ConfigError> = Layer.effect(
    CaptureUploadPolicy,
    Effect.gen(function* () {
      const env = yield* envRecordConfig([
        "MEND_CAPTURE_MULTIPART_THRESHOLD",
        "MEND_CAPTURE_MULTIPART_PART_SIZE",
        "MEND_CAPTURE_BYTE_QUOTA_FLOOR",
        "MEND_CAPTURE_REQUIRE_SIZES",
        "MEND_CAPTURE_MANIFEST_FORMAT",
        "MEND_HOME_UPLINK_FAST_LANE_BYTES",
        "MEND_HOME_UPLINK_PACE_BYTES_PER_SEC",
        "MEND_HOME_UPLINK_PACE_MAX_DELAY_MS",
      ]);
      return resolveCaptureUploadPolicy(env);
    }),
  );
}

export class CaptureUploadPolicyError extends Error {
  override readonly name = "CaptureUploadPolicyError";
}

export interface CaptureUploadPolicyEnvLike {
  readonly MEND_CAPTURE_MULTIPART_THRESHOLD?: string | undefined;
  readonly MEND_CAPTURE_MULTIPART_PART_SIZE?: string | undefined;
  readonly MEND_CAPTURE_BYTE_QUOTA_FLOOR?: string | undefined;
  readonly MEND_CAPTURE_REQUIRE_SIZES?: string | undefined;
  readonly MEND_CAPTURE_MANIFEST_FORMAT?: string | undefined;
  readonly MEND_HOME_UPLINK_FAST_LANE_BYTES?: string | undefined;
  readonly MEND_HOME_UPLINK_PACE_BYTES_PER_SEC?: string | undefined;
  readonly MEND_HOME_UPLINK_PACE_MAX_DELAY_MS?: string | undefined;
}

/** `MEND_CAPTURE_MANIFEST_FORMAT`: `2` (the default) or `1`; anything else refuses to start. */
const manifestFormatOf = (raw: string | undefined): SectionFormat => {
  const trimmed = raw?.trim() ?? "";
  if (trimmed === "") return MAX_SECTION_FORMAT;
  if (trimmed === String(FORMAT_DIR_OBJECTS)) return FORMAT_DIR_OBJECTS;
  if (trimmed === String(FORMAT_DIR_PACKS)) return FORMAT_DIR_PACKS;
  throw new CaptureUploadPolicyError(
    `MEND_CAPTURE_MANIFEST_FORMAT must be ${FORMAT_DIR_OBJECTS} or ${FORMAT_DIR_PACKS}, got "${raw}".`,
  );
};

const positiveBytes = (name: string, raw: string | undefined, fallback: number): number => {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed === "") return fallback;
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value <= 0) {
    throw new CaptureUploadPolicyError(
      `${name} must be a positive integer of bytes, got "${raw}".`,
    );
  }
  return value;
};

const nonNegativeInt = (name: string, raw: string | undefined, fallback: number): number => {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed === "") return fallback;
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < 0) {
    throw new CaptureUploadPolicyError(`${name} must be a non-negative integer, got "${raw}".`);
  }
  return value;
};

/**
 * `MEND_CAPTURE_MULTIPART_THRESHOLD` (bytes, default 16 MiB),
 * `MEND_CAPTURE_MULTIPART_PART_SIZE` (bytes, default 16 MiB, at least 5 MiB for S3 and R2),
 * `MEND_CAPTURE_BYTE_QUOTA_FLOOR` (bytes, default 8 GiB), `MEND_CAPTURE_REQUIRE_SIZES`
 * (`true` refuses unsized upload keys), `MEND_CAPTURE_MANIFEST_FORMAT` (`2` default, `1` to
 * stop executors writing dir packs), and paired-node home-uplink pacing knobs.
 */
export const resolveCaptureUploadPolicy = (
  env: CaptureUploadPolicyEnvLike,
): typeof CaptureUploadPolicy.Service => {
  const partSizeBytes = positiveBytes(
    "MEND_CAPTURE_MULTIPART_PART_SIZE",
    env.MEND_CAPTURE_MULTIPART_PART_SIZE,
    MULTIPART_PART_SIZE_BYTES,
  );
  if (partSizeBytes < S3_MIN_PART_BYTES) {
    throw new CaptureUploadPolicyError(
      `MEND_CAPTURE_MULTIPART_PART_SIZE must be at least ${S3_MIN_PART_BYTES} (S3's minimum part).`,
    );
  }
  return {
    multipartThresholdBytes: positiveBytes(
      "MEND_CAPTURE_MULTIPART_THRESHOLD",
      env.MEND_CAPTURE_MULTIPART_THRESHOLD,
      MULTIPART_THRESHOLD_BYTES,
    ),
    partSizeBytes,
    callsPerHour: UPLOAD_CALLS_PER_HOUR,
    keysPerCall: UPLOAD_KEYS_PER_CALL,
    byteQuotaFloorBytes: positiveBytes(
      "MEND_CAPTURE_BYTE_QUOTA_FLOOR",
      env.MEND_CAPTURE_BYTE_QUOTA_FLOOR,
      BYTE_QUOTA_FLOOR,
    ),
    requireSizes: ["1", "true", "yes"].includes(
      (env.MEND_CAPTURE_REQUIRE_SIZES ?? "").trim().toLowerCase(),
    ),
    manifestFormat: manifestFormatOf(env.MEND_CAPTURE_MANIFEST_FORMAT),
    homeUplinkPartSizeBytes: Math.min(partSizeBytes, HOME_UPLINK_PART_SIZE_BYTES),
    homeUplinkSmallFastLaneBytes: positiveBytes(
      "MEND_HOME_UPLINK_FAST_LANE_BYTES",
      env.MEND_HOME_UPLINK_FAST_LANE_BYTES,
      HOME_UPLINK_SMALL_FAST_LANE_BYTES,
    ),
    homeUplinkPaceBytesPerSecond: positiveBytes(
      "MEND_HOME_UPLINK_PACE_BYTES_PER_SEC",
      env.MEND_HOME_UPLINK_PACE_BYTES_PER_SEC,
      HOME_UPLINK_PACE_BYTES_PER_SECOND,
    ),
    homeUplinkPaceMaxDelayMs: nonNegativeInt(
      "MEND_HOME_UPLINK_PACE_MAX_DELAY_MS",
      env.MEND_HOME_UPLINK_PACE_MAX_DELAY_MS,
      HOME_UPLINK_PACE_MAX_DELAY_MS,
    ),
  };
};
