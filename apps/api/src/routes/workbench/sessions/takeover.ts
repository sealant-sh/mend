import {
  CurrentUser,
  DiscardFencedPreservationResponse,
  ExportFencedPreservationResponse,
  FencedPreservationRefused,
  FencedPreservationView,
  ListFencedPreservationsResponse,
  MendApi,
  NotFound,
  SessionTakeoverRefused,
  TakeoverSessionResponse,
} from "@mend/api-contracts";
import type { FencedNodePreservationRow } from "@mend/db";
import { FencedPreservations, SessionTakeover } from "@mend/sessions";
import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { ProjectAccess } from "../../../access.ts";

const toView = (row: FencedNodePreservationRow): FencedPreservationView =>
  new FencedPreservationView({
    id: row.id,
    sessionId: row.sessionId,
    nodeId: row.nodeId,
    nodeName: row.nodeName,
    fencedEpoch: row.fencedEpoch,
    baseCaptureN: row.baseCaptureN,
    status: row.status,
    preservationId: row.preservationId,
    changedFileCount: row.changedFileCount,
    changedFiles: row.changedFiles === null ? null : [...row.changedFiles],
    byteSize: row.byteSize,
    summary: row.summary,
    exportedBranch: row.exportedBranch,
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt,
  });

/** Unplanned offline paired-PC takeover (`POST /api/sessions/:id/takeover`, ADR 0030 §5.C). */
export const takeoverHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "takeoverSession",
  ({ params, payload }) =>
    Effect.gen(function* () {
      const caller = yield* CurrentUser;
      const access = yield* ProjectAccess;
      yield* access.session(params.id);
      const takeover = yield* SessionTakeover;
      const result = yield* takeover
        .takeover({
          sessionId: params.id,
          actorUserId: caller.user.id,
          confirmUnsavedLoss: payload.confirmUnsavedLoss,
        })
        .pipe(
          Effect.catchTags({
            SessionNotFoundError: () => Effect.fail(new NotFound({ id: params.id })),
            SessionTakeoverRefusedError: (error) =>
              Effect.fail(
                new SessionTakeoverRefused({
                  sessionId: error.typedSessionId,
                  reason: error.typedReason,
                  message: error.message,
                  ...(error.lastSavedCaptureN === undefined
                    ? {}
                    : { lastSavedCaptureN: error.lastSavedCaptureN }),
                  ...(error.lastSavedAt === undefined ? {} : { lastSavedAt: error.lastSavedAt }),
                }),
              ),
          }),
        );
      return new TakeoverSessionResponse(result);
    }),
);

/** List fenced preservations and live chain head (`GET /api/sessions/:id/preservations`). */
export const listPreservationsHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "listFencedPreservations",
  ({ params }) =>
    Effect.gen(function* () {
      const caller = yield* CurrentUser;
      const access = yield* ProjectAccess;
      yield* access.session(params.id);
      const preservations = yield* FencedPreservations;
      const snapshot = yield* preservations
        .listForSession(params.id, caller.user.id)
        .pipe(
          Effect.catchTag("SessionNotFoundError", () =>
            Effect.fail(new NotFound({ id: params.id })),
          ),
        );
      return new ListFencedPreservationsResponse({
        preservations: snapshot.preservations.map(toView),
        lastSavedCaptureN: snapshot.lastSavedCaptureN,
        lastSavedAt: snapshot.lastSavedAt,
      });
    }),
);

/** Export preserved edits to a recovery branch (`POST /api/sessions/:id/preservations/:id/export`). */
export const exportPreservationHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "exportFencedPreservation",
  ({ params, payload }) =>
    Effect.gen(function* () {
      const caller = yield* CurrentUser;
      const access = yield* ProjectAccess;
      yield* access.session(params.id);
      const preservations = yield* FencedPreservations;
      const result = yield* preservations
        .exportAsBranch({
          sessionId: params.id,
          preservationRecordId: params.preservationRecordId,
          actorUserId: caller.user.id,
          ...(payload.branchName === undefined ? {} : { branchName: payload.branchName }),
        })
        .pipe(
          Effect.catchTags({
            SessionNotFoundError: () => Effect.fail(new NotFound({ id: params.id })),
            FencedPreservationRefusedError: (error) =>
              Effect.fail(
                new FencedPreservationRefused({
                  sessionId: error.typedSessionId,
                  reason: error.typedReason,
                  message: error.message,
                }),
              ),
          }),
        );
      return new ExportFencedPreservationResponse({
        preservation: toView(result.preservation),
        branchName: result.branchName,
        commitSha: result.commitSha,
        pushed: result.pushed,
        message: result.message,
      });
    }),
);

/** Discard preserved edits (`DELETE /api/sessions/:id/preservations/:id`). */
export const discardPreservationHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "discardFencedPreservation",
  ({ params }) =>
    Effect.gen(function* () {
      const caller = yield* CurrentUser;
      const access = yield* ProjectAccess;
      yield* access.session(params.id);
      const preservations = yield* FencedPreservations;
      const result = yield* preservations
        .discard({
          sessionId: params.id,
          preservationRecordId: params.preservationRecordId,
          actorUserId: caller.user.id,
        })
        .pipe(
          Effect.catchTags({
            SessionNotFoundError: () => Effect.fail(new NotFound({ id: params.id })),
            FencedPreservationRefusedError: (error) =>
              Effect.fail(
                new FencedPreservationRefused({
                  sessionId: error.typedSessionId,
                  reason: error.typedReason,
                  message: error.message,
                }),
              ),
          }),
        );
      return new DiscardFencedPreservationResponse({
        preservation: toView(result.preservation),
        nodeCleaned: result.nodeCleaned,
        message: result.message,
      });
    }),
);
