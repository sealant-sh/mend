import { isCaptureObjectKey } from "@mend/store";
import { Effect } from "effect";

import { bad, CaptureRouteError, storeError } from "./errors.ts";
import { effectivePartSizeFor } from "./policy.ts";
import type { SessionContext } from "./session-context.ts";
import type { UploadCompleteRequest } from "./wire.ts";

/** `upload.complete` for one session: assemble a multipart upload, write-once. */
export const makeUploadComplete = (session: SessionContext) => {
  const {
    channel: { blobs, policy },
    scope,
    ledger,
    underOwnPrefix,
    requireLease,
    requireWorktree,
  } = session;
  const effectivePartSizeBytes = effectivePartSizeFor(policy, scope.uplinkPolicy);
  const uploadComplete = Effect.fn("SessionCaptureApi.uploadComplete")(function* (
    input: UploadCompleteRequest,
  ) {
    yield* requireWorktree(input.worktree_id);
    yield* requireLease(input.epoch);
    if (!underOwnPrefix(input.key, input.epoch) || !isCaptureObjectKey(input.key)) {
      return yield* bad(
        "key must name one capture object (…/packs/<sha256> or …/trees/<sha256>) under the caller's epoch prefix",
      );
    }
    if (input.upload_id === "") return yield* bad("upload_id is empty");
    const numbers = new Set(input.parts.map((part) => part.part_number));
    if (
      input.parts.length === 0 ||
      numbers.size !== input.parts.length ||
      input.parts.some((part) => part.part_number < 1 || part.etag === "")
    ) {
      return yield* bad("parts must be non-empty, distinct by part_number, each with an etag");
    }
    // A declared size fixes how many parts assemble the object: each part URL was signed
    // for its bytes, so a missing or extra part is refused before the bucket assembles it.
    const declared = ledger.get(input.key);
    if (declared !== undefined) {
      const expected = Math.max(1, Math.ceil(declared / effectivePartSizeBytes));
      if (
        input.parts.length !== expected ||
        !input.parts.every((part) => part.part_number <= expected)
      ) {
        return yield* bad(
          `${input.key} was declared as ${declared} bytes: ${expected} parts numbered 1 to ${expected}`,
        );
      }
    }
    const parts = input.parts.map((part) => ({
      partNumber: part.part_number,
      etag: part.etag,
    }));
    // A completion that did not finish aborts the upload before the 500, whether it failed,
    // died or was interrupted, so the executor's retry starts from fresh URLs rather than an
    // upload in an unknown state. The write-once refusal is an answer, not a failure: it keeps
    // the upload as the bucket left it.
    const outcome = yield* blobs.completeMultipart(input.key, input.upload_id, parts).pipe(
      Effect.onError(() =>
        blobs.abortMultipart(input.key, input.upload_id).pipe(
          Effect.ignore({
            log: "Debug",
            message: "upload complete: abort multipart failed; skipped",
          }),
        ),
      ),
      Effect.catch(storeError("completing a multipart upload", input.key)),
    );
    if (!outcome.written) {
      return yield* new CaptureRouteError({
        status: 409,
        reason: "exists",
        message: "the key already holds bytes; the upload was discarded",
        key: input.key,
      });
    }
    // The assembled size, when the bucket reports it: the executor compares it with the
    // file it cut into parts instead of ranging a GET for it.
    const assembled = yield* blobs.head(input.key).pipe(Effect.catch(() => Effect.succeed(null)));
    if (assembled !== null && declared !== undefined && assembled.size !== declared) {
      // Nothing references the object before register, so removing it is safe.
      yield* blobs
        .remove(input.key)
        .pipe(Effect.ignore({ log: "Warn", message: "upload complete: remove failed; skipped" }));
      ledger.delete(input.key);
      return yield* new CaptureRouteError({
        status: 409,
        reason: "size-mismatch",
        message: `${input.key} holds ${assembled.size} bytes, not the ${declared} declared; the object was removed`,
        key: input.key,
      });
    }
    return assembled === null ? {} : { size: assembled.size };
  });
  return uploadComplete;
};
