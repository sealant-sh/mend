import * as crypto from "node:crypto";

import {
  DeleteObjectCommand,
  PutObjectCommand,
  type S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import { Effect, Schema } from "effect";

/** A probe's own key was not deleted after it answered: left behind, never a failed probe. */
class ProbeCleanupError extends Schema.TaggedError<ProbeCleanupError>()("ProbeCleanupError", {
  key: Schema.String,
  cause: Schema.Defect(),
}) {}

/** The HTTP status an S3 call failed with, when it was an S3 answer. */
export const s3Status = (error: unknown): number | undefined =>
  error instanceof S3ServiceException ? error.$metadata.httpStatusCode : undefined;

/** The S3 error name an S3 call failed with, when it was an S3 answer. */
export const s3Name = (error: unknown): string | undefined =>
  error instanceof S3ServiceException ? error.name : undefined;

/** The `x-amz-checksum-sha256` of some text. */
const sumOf = (text: string) => crypto.createHash("sha256").update(text).digest("base64");

/**
 * Whether the bucket refuses to replace an object, and whether it refuses a body that does not
 * match a signed checksum: each asked once on a probe key of its own, remembered once answered.
 */
export const makeWriteOnceProbes = (client: S3Client, bucket: string) => {
  let refuses: boolean | null = null;
  const probeRefusesOverwrite = Effect.gen(function* () {
    if (refuses !== null) return refuses;
    const probe = `mend-probes/write-once/${crypto.randomUUID()}`;
    const conditional = (body: string) =>
      Effect.tryPromise({
        try: () =>
          client.send(
            new PutObjectCommand({
              Bucket: bucket,
              Key: probe,
              Body: body,
              ContentLength: body.length,
              IfNoneMatch: "*",
            }),
          ),
        catch: (cause) => cause,
      }).pipe(
        Effect.as(true),
        Effect.catch((cause) =>
          s3Status(cause) === 412 ? Effect.succeed(false) : Effect.fail(cause),
        ),
      );
    const answered = yield* Effect.gen(function* () {
      yield* conditional("a");
      return !(yield* conditional("b"));
    }).pipe(
      Effect.ensuring(
        Effect.tryPromise({
          try: () => client.send(new DeleteObjectCommand({ Bucket: bucket, Key: probe })),
          catch: (cause) => new ProbeCleanupError({ key: probe, cause }),
        }).pipe(Effect.ignore({ log: "Warn", message: "blob store: send failed; skipped" })),
      ),
      Effect.option,
    );
    if (answered._tag === "None") return false;
    refuses = answered.value;
    return refuses;
  });
  // ── Bytes-bound URLs (`bindsBytes`) ──
  // On a bucket that replaces objects, whether it refuses a body that does not match a signed
  // `x-amz-checksum-sha256`: Garage does (`InvalidDigest`), as S3 does (`BadDigest`). Asked once,
  // on a probe key of its own, with a checksum of other bytes; remembered once answered.
  let binds: boolean | null = null;
  const probeBindsBytes = Effect.gen(function* () {
    if (binds !== null) return binds;
    if (yield* probeRefusesOverwrite) {
      binds = false;
      return false;
    }
    const probe = `mend-probes/bound/${crypto.randomUUID()}`;
    const body = "these bytes";
    const putWith = (checksum: string) =>
      Effect.tryPromise({
        try: () =>
          client.send(
            new PutObjectCommand({
              Bucket: bucket,
              Key: probe,
              Body: body,
              ContentLength: body.length,
              ChecksumSHA256: checksum,
            }),
          ),
        catch: (cause) => cause,
      });
    const answered = yield* Effect.gen(function* () {
      // Other bytes' checksum: refused as a mismatch (`InvalidDigest` on Garage, `BadDigest` on
      // S3), and nothing else counts; then the right one is taken.
      const mismatch = yield* putWith(sumOf("not these bytes")).pipe(
        Effect.as("taken" as const),
        Effect.catch((cause) =>
          Effect.succeed(
            s3Name(cause) === "InvalidDigest" || s3Name(cause) === "BadDigest"
              ? ("mismatch" as const)
              : ("other" as const),
          ),
        ),
      );
      if (mismatch !== "mismatch") return false;
      yield* putWith(sumOf(body));
      return true;
    }).pipe(
      Effect.ensuring(
        Effect.tryPromise({
          try: () => client.send(new DeleteObjectCommand({ Bucket: bucket, Key: probe })),
          catch: (cause) => new ProbeCleanupError({ key: probe, cause }),
        }).pipe(Effect.ignore({ log: "Warn", message: "blob store: send failed; skipped" })),
      ),
      Effect.option,
    );
    if (answered._tag === "None") return false;
    binds = answered.value;
    return binds;
  });

  return { probeRefusesOverwrite, probeBindsBytes };
};
