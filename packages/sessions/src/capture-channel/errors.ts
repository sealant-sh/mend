import { Effect, Schema } from "effect";

/**
 * Refusal reasons; the executor pauses on every 409 and never kills. `quota-exceeded` is the
 * request quota (429: calls per hour, a retry later can pass); `byte-quota` is the byte quota
 * (413 on `upload.urls` before any URL is handed out, 409 on `capture.register` as the backstop),
 * which no retry of the same bytes can pass — the body carries `limit`, `used` and `requested`.
 * `unrestorable` (422 on `capture.register`): a section's tree would not restore from what the
 * manifest names — nothing is registered. `manifest-format` (409 on `plan.get`): the head holds
 * a section format the executor did not say it reads — refused before the claim.
 * `manifest-features` (409 on `plan.get`): the head holds manifest features the executor did not
 * say it reads (`missing` names them) — refused before the claim. `launch-mismatch` (409 on
 * `plan.get`): the request names a launch its token was not issued for — sealantd refuses its
 * boot.
 */
export const CaptureRefusalReason = Schema.Literals([
  "launch-mismatch",
  "stale-epoch",
  "wrong-parent",
  "wrong-worktree",
  "worktree-leased",
  "lease-lost",
  "not-head",
  "missing-objects",
  "capture-id-mismatch",
  "bad-request",
  "quota-exceeded",
  "byte-quota",
  "exists",
  "size-mismatch",
  "unrestorable",
  "manifest-format",
  "manifest-features",
  "read-only-preview",
]);
export type CaptureRefusalReason = typeof CaptureRefusalReason.Type;

export class CaptureRouteError extends Schema.TaggedError<CaptureRouteError>()(
  "CaptureRouteError",
  {
    status: Schema.Int,
    reason: CaptureRefusalReason,
    message: Schema.String,
    live_epoch: Schema.optional(Schema.Int),
    head_n: Schema.optional(Schema.Int),
    head_capture_id: Schema.optional(Schema.String),
    missing: Schema.optional(Schema.Array(Schema.String)),
    /** `exists`: the key whose bytes are already there. */
    key: Schema.optional(Schema.String),
    /** `byte-quota`: the session's budget, what it has priced so far, and what this call asked for — bytes. */
    limit: Schema.optional(Schema.Int),
    used: Schema.optional(Schema.Int),
    requested: Schema.optional(Schema.Int),
  },
) {}

/** 400 `bad-request`: the request is not one the route can read. */
export const bad = (message: string) =>
  new CaptureRouteError({ status: 400, reason: "bad-request", message });

/**
 * A bucket or pointer-store failure inside a route is a defect: 500, which the executor
 * retries. The key rides in the message, so the API log names what was asked of the bucket.
 */
export const storeError =
  (operation: string, key?: string) =>
  (cause: { readonly _tag: string }): Effect.Effect<never> =>
    Effect.die(
      new Error(
        `capture channel: ${operation} failed${key === undefined ? "" : ` for ${key}`}: ${cause._tag}`,
      ),
    );
