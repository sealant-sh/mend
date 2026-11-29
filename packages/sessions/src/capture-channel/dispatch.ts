import { BlobStorePresignEndpoint, type PresignEndpoint } from "@mend/store";
import { Cause, Effect, Predicate, Schema } from "effect";

import { bad, type CaptureRouteError } from "./errors.ts";
import {
  ChangeSummaryRequest,
  HeartbeatRequest,
  PlanGetRequest,
  RegisterRequest,
  type SessionCaptureApi,
  UploadCompleteRequest,
  UploadUrlsRequest,
} from "./wire.ts";

// ─── Route dispatch (shared by both listeners) ──────────────────────────────

const decodeBody =
  <S extends Schema.Codec<unknown, unknown, never, unknown>>(schema: S) =>
  (body: unknown): Effect.Effect<S["Type"], CaptureRouteError> =>
    Schema.decodeUnknownEffect(schema)(body).pipe(
      Effect.mapError((error) => bad(`request: ${error.message}`)),
    );

/** The fields of a registrar request worth a log line: never the manifest, never a URL. */
const asRequestSummary = (body: unknown): Record<string, string | number> => {
  if (!Predicate.isObject(body)) return {};
  const record = body;
  const out: Record<string, string | number> = {};
  for (const key of ["worktree_id", "epoch", "n", "capture_id", "key", "upload_id"] as const) {
    const value = record[key];
    if (typeof value === "string" || typeof value === "number") out[key] = value;
  }
  if (Array.isArray(record["keys"])) out["keys"] = record["keys"].length;
  if (Array.isArray(record["parts"])) out["parts"] = record["parts"].length;
  return out;
};

/** The POST route names, exactly as sealantd's `HttpRegistrar` appends them to the endpoint. */
export const CAPTURE_ROUTES = new Set([
  "/plan.get",
  "/upload.urls",
  "/upload.complete",
  "/capture.register",
  "/change.summary",
  "/lease.heartbeat",
]);

/**
 * Serve one capture route, answering through `respond`. `api` is undefined for a session whose
 * deployment is not in capture mode — the routes then answer 404, exactly like any unknown route.
 * The listener runs it in its own runtime, so the route's logs and spans reach the app's. A
 * defect (a bucket or a database away) answers 500 and is logged; sealantd asks again.
 */
export const dispatchCaptureRoute = (
  api: SessionCaptureApi | undefined,
  pathname: string,
  body: unknown,
  respond: (status: number, payload: unknown) => void,
  options?: { readonly presignEndpoint?: PresignEndpoint },
): Effect.Effect<void> => {
  const unknownRoute = Effect.sync(() =>
    respond(404, { message: `unknown route: POST ${pathname}` }),
  );
  if (api === undefined) return unknownRoute;
  // One line per registrar call, so an operator can watch an executor claim, ship and register
  // from the API log alone (`POST /plan.get`, `POST /capture.register n=3 … 200`).
  const requested = asRequestSummary(body);
  const route = `POST ${pathname}`;
  const observed = (status: number, detail: string) =>
    Effect.logInfo("session channel: capture route").pipe(
      Effect.annotateLogs({ route, ...requested, status, detail }),
    );
  const presignEndpoint = options?.presignEndpoint;
  const run = <A>(effect: Effect.Effect<A, CaptureRouteError>): Effect.Effect<void> =>
    (presignEndpoint === undefined
      ? effect
      : effect.pipe(Effect.provideService(BlobStorePresignEndpoint, presignEndpoint))
    ).pipe(
      Effect.tap(() => observed(200, "ok")),
      Effect.map((value) => respond(200, value)),
      Effect.catchTag("CaptureRouteError", (error) =>
        observed(error.status, `${error.reason}: ${error.message}`).pipe(
          Effect.andThen(
            Effect.sync(() =>
              respond(error.status, {
                reason: error.reason,
                message: error.message,
                ...(error.live_epoch === undefined ? {} : { live_epoch: error.live_epoch }),
                ...(error.head_n === undefined ? {} : { head_n: error.head_n }),
                ...(error.head_capture_id === undefined
                  ? {}
                  : { head_capture_id: error.head_capture_id }),
                ...(error.missing === undefined ? {} : { missing: error.missing }),
                ...(error.key === undefined ? {} : { key: error.key }),
                ...(error.limit === undefined ? {} : { limit: error.limit }),
                ...(error.used === undefined ? {} : { used: error.used }),
                ...(error.requested === undefined ? {} : { requested: error.requested }),
              }),
            ),
          ),
        ),
      ),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.logError("session channel: capture route failed").pipe(
              Effect.annotateLogs({ route, ...requested, cause: Cause.pretty(cause) }),
              Effect.andThen(
                Effect.sync(() => {
                  const error = Cause.squash(cause);
                  respond(500, { message: error instanceof Error ? error.message : String(error) });
                }),
              ),
            ),
      ),
      Effect.withSpan("SessionCaptureChannel.route", {
        attributes: { "mend.capture.route": route },
      }),
    );
  switch (pathname) {
    case "/plan.get":
      return run(decodeBody(PlanGetRequest)(body).pipe(Effect.flatMap(api.planGet)));
    case "/upload.urls":
      return run(decodeBody(UploadUrlsRequest)(body).pipe(Effect.flatMap(api.uploadUrls)));
    case "/upload.complete":
      return run(decodeBody(UploadCompleteRequest)(body).pipe(Effect.flatMap(api.uploadComplete)));
    case "/capture.register":
      return run(decodeBody(RegisterRequest)(body).pipe(Effect.flatMap(api.register)));
    case "/change.summary":
      return run(decodeBody(ChangeSummaryRequest)(body).pipe(Effect.flatMap(api.changeSummary)));
    case "/lease.heartbeat":
      return run(decodeBody(HeartbeatRequest)(body).pipe(Effect.flatMap(api.heartbeat)));
    default:
      return unknownRoute;
  }
};

/** Largest capture-route body: a manifest lists every pack across epochs, so more than 64 KiB. */
export const MAX_CAPTURE_BODY_BYTES = 16 * 1024 * 1024;
