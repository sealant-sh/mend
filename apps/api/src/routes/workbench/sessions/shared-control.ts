import {
  SharedControlRefused,
  NotFound,
  CurrentUser,
  SessionNotSteerable,
  MendApi,
} from "@mend/api-contracts";
import {
  SessionSharedControlRepo,
  type SharedControlStepRefused,
  type SharedControlSessionMissing,
  SessionsRepo,
  AuditEventsRepo,
} from "@mend/db";
import type { SessionId } from "@mend/domain";
import {
  type Session,
  canToggleSharedControl,
  OPENCODE_NOT_STEERABLE,
} from "@mend/domain/workbench";
import { SessionCreateActions, ConversationActions } from "@mend/sessions";
import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { ProjectAccess } from "../../../access.ts";
import { sharedControlView } from "../../../session-steering.ts";
import { recordControl } from "./shared.ts";

/** The sessions group's shared control: asking for, granting, declining and taking back control of a session. */

/** A session's shared control as the caller reads it now (docs/adr/0026, decision 7). */
const readSharedControl = (sessionId: SessionId) =>
  Effect.gen(function* () {
    const access = yield* ProjectAccess;
    const session = yield* access.session(sessionId);
    const people = yield* (yield* SessionSharedControlRepo).people(sessionId);
    return sharedControlView(
      session,
      yield* access.viewer(session.projectId),
      people,
      yield* (yield* SessionCreateActions).steersPerPerson(session),
    );
  });

/** A refused step of shared control, in words the person who tried it can act on. */
const sharedControlRefusal = (sessionId: SessionId, error: SharedControlStepRefused) => {
  switch (error.reason) {
    case "ended":
      return new SharedControlRefused({
        sessionId,
        reason: error.reason,
        message: "This session has ended, so shared control of it can no longer be asked for.",
      });
    case "owner":
      return new SharedControlRefused({
        sessionId,
        reason: error.reason,
        message: "Only someone else's session can be asked for: you own this one, or nobody does.",
      });
    case "steers":
      return new SharedControlRefused({
        sessionId,
        reason: error.reason,
        message: "You can already send messages in this session.",
      });
    case "not-asked":
      return new SharedControlRefused({
        sessionId,
        reason: error.reason,
        message: "There is no open ask from this person: it was withdrawn or already answered.",
      });
    case "not-granted":
      return new SharedControlRefused({
        sessionId,
        reason: error.reason,
        message: "This person doesn't have shared control of this session.",
      });
  }
};

/** A step on one person's shared control, refused and missing in the API's words. */
const sharedControlStep = <A, R>(
  sessionId: SessionId,
  step: Effect.Effect<A, SharedControlStepRefused | SharedControlSessionMissing, R>,
) =>
  step.pipe(
    Effect.catchTags({
      SharedControlStepRefused: (error) => Effect.fail(sharedControlRefusal(sessionId, error)),
      SharedControlSessionMissing: () => Effect.fail(new NotFound({ id: sessionId })),
    }),
  );

/** Only the session's owner answers an ask for shared control of it. */
const requireOwnerDecides = (session: Session) =>
  Effect.gen(function* () {
    const caller = yield* CurrentUser;
    if (session.ownerUserId !== null && session.ownerUserId === caller.user.id) return;
    return yield* new SessionNotSteerable({
      sessionId: session.id,
      message: "only the session owner answers an ask for shared control of this session",
    });
  });

export const sharedControlHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "sharedControl",
  ({ params, payload }) =>
    Effect.gen(function* () {
      const access = yield* ProjectAccess;
      const session = yield* access.session(params.id);
      const viewer = yield* access.viewer(session.projectId);
      if (viewer === null || !canToggleSharedControl(session, viewer, payload.enabled)) {
        return yield* new SessionNotSteerable({
          sessionId: session.id,
          message: "only the session owner can share control of this session",
        });
      }
      // opencode is one person's harness (docs/adr/0016, decision 6).
      if (payload.enabled && session.harness === "opencode") {
        return yield* new SessionNotSteerable({
          sessionId: session.id,
          message: OPENCODE_NOT_STEERABLE,
        });
      }
      const sessions = yield* SessionsRepo;
      const updated = yield* sessions
        .setSharedControl(params.id, payload.enabled ? viewer.userId : null)
        .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
      // Turned off: the turns other people queued are not sent (decision 6).
      if (!payload.enabled) yield* (yield* ConversationActions).cancelSteeredTurns(params.id);
      yield* recordControl(
        params.id,
        payload.enabled ? "shared-control-on" : "shared-control-off",
        null,
      );
      yield* (yield* AuditEventsRepo).record({
        organizationId: viewer.organizationId,
        actorUserId: viewer.userId,
        action: payload.enabled ? "session.shared_control_on" : "session.shared_control_off",
        subjectType: "session",
        subjectId: params.id,
      });
      return updated;
    }),
);

export const sharedControlPeopleHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "sharedControlPeople",
  ({ params }) => readSharedControl(params.id),
);

export const askSharedControlHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "askSharedControl",
  ({ params }) =>
    Effect.gen(function* () {
      const session = yield* (yield* ProjectAccess).session(params.id);
      // opencode is one person's harness (docs/adr/0016, decision 6).
      if (session.harness === "opencode") {
        return yield* new SharedControlRefused({
          sessionId: session.id,
          reason: "opencode",
          message: OPENCODE_NOT_STEERABLE,
        });
      }
      const caller = yield* CurrentUser;
      const asked = yield* sharedControlStep(
        params.id,
        (yield* SessionSharedControlRepo).ask(params.id, caller.user.id),
      );
      if (asked) yield* recordControl(params.id, "shared-control-ask", caller.user.id);
      return yield* readSharedControl(params.id);
    }),
);

export const withdrawSharedControlHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "withdrawSharedControl",
  ({ params }) =>
    Effect.gen(function* () {
      yield* (yield* ProjectAccess).session(params.id);
      const caller = yield* CurrentUser;
      yield* sharedControlStep(
        params.id,
        (yield* SessionSharedControlRepo).withdraw(params.id, caller.user.id),
      );
      yield* recordControl(params.id, "shared-control-withdraw", caller.user.id);
      return yield* readSharedControl(params.id);
    }),
);

export const grantSharedControlHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "grantSharedControl",
  ({ params }) =>
    Effect.gen(function* () {
      const access = yield* ProjectAccess;
      const session = yield* access.session(params.id);
      yield* requireOwnerDecides(session);
      const caller = yield* CurrentUser;
      yield* sharedControlStep(
        params.id,
        (yield* SessionSharedControlRepo).grant(params.id, params.userId, caller.user.id),
      );
      yield* recordControl(params.id, "shared-control-grant", params.userId);
      const viewer = yield* access.viewer(session.projectId);
      if (viewer !== null) {
        yield* (yield* AuditEventsRepo).record({
          organizationId: viewer.organizationId,
          actorUserId: viewer.userId,
          action: "session.shared_control_granted",
          subjectType: "session",
          subjectId: params.id,
          data: { userId: params.userId },
        });
      }
      return yield* readSharedControl(params.id);
    }),
);

export const declineSharedControlHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "declineSharedControl",
  ({ params }) =>
    Effect.gen(function* () {
      const session = yield* (yield* ProjectAccess).session(params.id);
      yield* requireOwnerDecides(session);
      yield* sharedControlStep(
        params.id,
        (yield* SessionSharedControlRepo).decline(params.id, params.userId),
      );
      yield* recordControl(params.id, "shared-control-decline", params.userId);
      return yield* readSharedControl(params.id);
    }),
);

export const takeBackSharedControlHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "takeBackSharedControl",
  ({ params }) =>
    Effect.gen(function* () {
      const access = yield* ProjectAccess;
      const session = yield* access.session(params.id);
      const viewer = yield* access.viewer(session.projectId);
      // The owner, or an organization owner, as with the switch for everyone (`org-owner-off`).
      if (viewer === null || !canToggleSharedControl(session, viewer, false)) {
        return yield* new SessionNotSteerable({
          sessionId: session.id,
          message: "only the session owner or an organization owner takes shared control back",
        });
      }
      yield* sharedControlStep(
        params.id,
        (yield* SessionSharedControlRepo).takeBack(params.id, params.userId),
      );
      // Their queued turns are not sent, unless the switch for everyone still lets them steer.
      // A turn of theirs already running finishes, as when the switch is turned off.
      if (session.sharedControlEnabledAt === null) {
        yield* (yield* ConversationActions).cancelQueuedTurnsBy(params.userId, [params.id]);
      }
      yield* recordControl(params.id, "shared-control-take-back", params.userId);
      yield* (yield* AuditEventsRepo).record({
        organizationId: viewer.organizationId,
        actorUserId: viewer.userId,
        action: "session.shared_control_taken_back",
        subjectType: "session",
        subjectId: params.id,
        data: { userId: params.userId },
      });
      return yield* readSharedControl(params.id);
    }),
);
