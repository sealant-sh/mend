import { randomBytes } from "node:crypto";

import { RemovalInProgress } from "@mend/api-contracts";
import {
  HOST_USER_NAMESPACE_FIXES,
  hostUserNamespacesRefusalParts,
} from "@mend/domain/host-user-namespaces";
import { HistoryAdmissionRefusedError } from "@mend/domain/workbench";
import { redactDetail } from "@mend/network";
import { withoutRequestUrl } from "@mend/network/http-observation";
import { reportCause } from "@mend/telemetry";
import { Cause, Config, Effect, Layer, Schema } from "effect";
import * as Context from "effect/Context";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { HttpApiSchemaError } from "effect/http-api/HttpApiError";

import { removalInProgressOf } from "./removal-refusal.ts";

/**
 * The one place error text leaves the API (docs/adr/0004, "Errors and browser headers"; MEND-11).
 *
 * - A declared contract error crosses with its tag and its message, and the message is scrubbed of
 *   what arrived from below: server paths, internal hosts, URL credentials and queries, tokens
 *   (`redactDetail`). Mend's own words pass through unchanged, so the person still reads why.
 * - A plain-text error body (the socket routes' 502s) is scrubbed the same way.
 * - A request that does not decode (its params, headers, query or payload; the HttpApi builder
 *   raises it as a defect) is the client's: `400 BadRequest`, naming which part (e2e run 6: a
 *   discard without its confirmation answered 500).
 * - A change a removal refused is `409 RemovalInProgress`, on any route: in the access check (a
 *   typed failure; HttpApi routes encode it themselves, the other routes are answered here) or in
 *   the database's fence (a failed query, so a defect).
 * - A defect, or any 5xx nobody declared, crosses as `InternalError` and a reference. The detail
 *   goes to the log under that reference, which is what an operator searches for, in either mode.
 *   A failed query's parameters never reach it: the patched Drizzle query error does not hold them
 *   (`patches/drizzle-orm@*.patch`). The request's URL reads as its route's template.
 *
 * - A defect, and a declared error answered with a 5xx, is reported to Sentry once, here, with the
 *   request's trace (`reportCause`; nothing when the process has no DSN). Telemetry scrubs what it
 *   sends whatever this mode says.
 *
 * `MEND_ERROR_DETAIL=verbose` turns the scrubbing off for an operator debugging a private
 * instance. It is an open item of the public exposure gate.
 */
export class ErrorDetail extends Context.Service<
  ErrorDetail,
  { readonly mode: "redacted" | "verbose" }
>()("@mend/api/ErrorDetail") {
  static readonly layer: Layer.Layer<ErrorDetail, Config.ConfigError> = Layer.effect(
    ErrorDetail,
    Effect.gen(function* () {
      const mode = yield* Config.schema(
        Schema.Literals(["redacted", "verbose"]),
        "MEND_ERROR_DETAIL",
      ).pipe(Config.withDefault("redacted" as const));
      if (mode === "verbose") {
        yield* Effect.logWarning(
          "MEND_ERROR_DETAIL=verbose: error responses carry upstream detail (paths, hosts, platform text)",
        );
      }
      return { mode };
    }),
  );
}

/** Eight bytes, hex: short enough to read out, long enough to find one line in a day of logs. */
export const makeReference = (): string => randomBytes(8).toString("hex");

const DETAIL_FIELDS: ReadonlySet<string> = new Set([
  "message",
  "stderr",
  "stdout",
  "output",
  // A failed setup's step (`ServiceSetupFailed`): the same text its message carries.
  "step",
  "detail",
  "reason",
  "recordError",
  "error",
  "cause",
  "stack",
  "path",
  "url",
]);

/**
 * Scrub a detail, but keep the command a host refusal carries as Mend wrote it: it names
 * /etc/sysctl.d, which the path scrubber turns into `<path>`, and a person pastes it into a shell
 * (RC 0.36.0-next.761). Only a command that is exactly one of Mend's own passes; the words around
 * it are scrubbed as any other.
 */
export const redactKeepingHostFix = (detail: string): string => {
  const parts = hostUserNamespacesRefusalParts(detail);
  if (parts === null || !HOST_USER_NAMESPACE_FIXES.includes(parts.command)) {
    return redactDetail(detail);
  }
  return `${redactDetail(parts.lead)}${parts.command}${redactDetail(parts.rest)}`;
};

/** Scrub every detail-bearing string in an error body, at any depth. Other values are untouched. */
export const redactErrorBody = (body: unknown): unknown => {
  if (Array.isArray(body)) return body.map(redactErrorBody);
  if (typeof body !== "object" || body === null) return body;
  return Object.fromEntries(
    Object.entries(body).map(([key, value]) => [
      key,
      typeof value === "string" && DETAIL_FIELDS.has(key)
        ? redactKeepingHostFix(value)
        : redactErrorBody(value),
    ]),
  );
};

const internalError = (reference: string) =>
  HttpServerResponse.jsonUnsafe(
    {
      _tag: "InternalError",
      reference,
      message: `internal error · reference ${reference}`,
    },
    { status: 500 },
  );

/**
 * The request part that did not decode, when `cause` is exactly that: a request the client got
 * wrong. A response body that did not encode (`Body`) is the server's, and stays a defect.
 */
const undecodedRequestPart = (cause: Cause.Cause<unknown>): string | null => {
  for (const reason of cause.reasons) {
    if (!Cause.isDieReason(reason)) continue;
    const defect = reason.defect;
    if (HttpApiSchemaError.is(defect) && defect.kind !== "Body") return defect.kind;
  }
  return null;
};

/**
 * New work a removal refused: a session that would become live, a shell, a Service, a forward, or
 * any change to a removed project. Every endpoint declares it (`RemovalFence`), and it is answered
 * as the conflict it is, whichever check met the removal.
 */
const removalInProgress = (refusal: RemovalInProgress) =>
  HttpServerResponse.jsonUnsafe({ _tag: refusal._tag, message: refusal.message }, { status: 409 });

const badRequest = (part: string) =>
  HttpServerResponse.jsonUnsafe(
    {
      _tag: "BadRequest",
      message: `the request's ${part.toLowerCase()} is not what this route takes`,
    },
    { status: 400 },
  );

const decoder = new TextDecoder();

/** Everything about a response but its body: a rewritten error still clears a cookie it meant to. */
const kept = (response: HttpServerResponse.HttpServerResponse) => ({
  status: response.status,
  ...(response.statusText === undefined ? {} : { statusText: response.statusText }),
  headers: response.headers,
  cookies: response.cookies,
});

/**
 * A contract error a route declared, answered with a 5xx: the server failed, so Sentry hears of it.
 * Its cause is gone by now (HttpApi encoded it), so it reports as its tag and its scrubbed message.
 */
/**
 * 5xx answers that are no failure of the server's: the boundary's own (`InternalError`, reported as
 * its defect), and a raw file still being prepared or a cache that is full, which ask the client
 * to come back and carry nothing to fix.
 */
const NOT_FAILURES: ReadonlySet<string> = new Set([
  "InternalError",
  "RawFilePreparing",
  "RawFileBusy",
]);

class DeclaredServerError extends Error {
  constructor(name: string, message: string) {
    super(message);
    this.name = name;
  }
}

const reportDeclared = (response: HttpServerResponse.HttpServerResponse): Effect.Effect<void> => {
  if (response.status < 500 || response.body._tag !== "Uint8Array") return Effect.void;
  if (!response.body.contentType.toLowerCase().includes("application/json")) return Effect.void;
  let body: unknown;
  try {
    body = JSON.parse(decoder.decode(response.body.body));
  } catch {
    return Effect.void;
  }
  if (typeof body !== "object" || body === null || !("_tag" in body)) return Effect.void;
  if (typeof body._tag !== "string" || NOT_FAILURES.has(body._tag)) return Effect.void;
  const message = "message" in body && typeof body.message === "string" ? body.message : body._tag;
  return reportCause(Cause.fail(new DeclaredServerError(body._tag, redactDetail(message))), {
    operation: "http.request",
    tags: { "http.response.status_code": response.status },
  });
};

/** The scrubbed response, or the same one when there is nothing to scrub. */
export const redactErrorResponse = (
  response: HttpServerResponse.HttpServerResponse,
): Effect.Effect<HttpServerResponse.HttpServerResponse> =>
  Effect.gen(function* () {
    if (response.status < 400 || response.body._tag !== "Uint8Array") return response;
    const contentType = response.body.contentType.toLowerCase();
    const text = decoder.decode(response.body.body);
    if (contentType.includes("application/json")) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return response;
      }
      const tagged = typeof parsed === "object" && parsed !== null && "_tag" in parsed;
      if (response.status >= 500 && !tagged) {
        // An undeclared 5xx: whatever produced it, its body was not written for a client.
        const reference = makeReference();
        yield* Effect.logError("an undeclared error response was replaced").pipe(
          Effect.annotateLogs({ reference, status: response.status, body: text.slice(0, 2000) }),
        );
        // Without its body: it was not written for a client, and not for Sentry either.
        yield* reportCause(
          Cause.fail(
            new DeclaredServerError(
              "UndeclaredErrorResponse",
              `an undeclared ${response.status} response`,
            ),
          ),
          {
            operation: "http.request",
            tags: { reference, "http.response.status_code": response.status },
          },
        );
        return internalError(reference);
      }
      return HttpServerResponse.jsonUnsafe(redactErrorBody(parsed), kept(response));
    }
    if (contentType.includes("text/plain")) {
      return HttpServerResponse.text(redactKeepingHostFix(text), kept(response));
    }
    return response;
  });

/**
 * Installed on the router above every route and the request budgets, and beneath the origin
 * policy and the API's response headers, so a rewritten answer still gets its CORS and security
 * headers (http-middleware.ts states the order; http-middleware.test.ts holds it).
 */
export const errorBoundary = (
  detail: ErrorDetail["Service"],
): Layer.Layer<never, never, HttpRouter.HttpRouter> =>
  HttpRouter.middleware(
    (handler) =>
      handler.pipe(
        Effect.tap(reportDeclared),
        Effect.flatMap((response) =>
          detail.mode === "verbose" ? Effect.succeed(response) : redactErrorResponse(response),
        ),
        Effect.catchCause((cause) => {
          // A removal's refusal on a route outside the HttpApi contract (a socket, a preview), which
          // nothing else encodes.
          for (const reason of cause.reasons) {
            if (Cause.isFailReason(reason) && reason.error instanceof RemovalInProgress)
              return Effect.succeed(removalInProgress(reason.error));
          }
          // Otherwise only a defect is answered here. An interruption is the client going away, and
          // a typed failure (a route that does not exist, a malformed request) is the router's to
          // answer with its own status; both pass through untouched.
          if (!Cause.hasDies(cause)) return Effect.failCause(cause);
          const part = undecodedRequestPart(cause);
          if (part !== null) return Effect.succeed(badRequest(part));
          for (const reason of cause.reasons) {
            if (Cause.isDieReason(reason) && reason.defect instanceof HistoryAdmissionRefusedError)
              return Effect.succeed(
                HttpServerResponse.jsonUnsafe(
                  {
                    _tag: reason.defect._tag,
                    reason: reason.defect.reason,
                    message: reason.defect.message,
                    sessionId: reason.defect.sessionId,
                  },
                  { status: 409 },
                ),
              );
          }
          const refusal = removalInProgressOf(cause);
          if (refusal !== null) return Effect.succeed(removalInProgress(refusal));
          const reference = makeReference();
          return Effect.flatMap(withoutRequestUrl(Cause.pretty(cause)), (diagnostic) =>
            Effect.logError("an unhandled failure reached the error boundary").pipe(
              Effect.annotateLogs({ reference, cause: diagnostic }),
              Effect.andThen(
                reportCause(cause, { operation: "http.request", tags: { reference } }),
              ),
              Effect.as(internalError(reference)),
            ),
          );
        }),
      ),
    { global: true },
  );
