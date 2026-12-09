import {
  MendApi,
  CurrentUser,
  SessionNotSteerable,
  ProtocolSessionNotLive,
  StoreFailure,
  PastedImageRejected,
  SessionNotLive,
  NotFound,
  PastedImage,
  WorkspaceReplaceRefused,
  TurnSteerForbidden,
  InvalidTurnSteer,
  TurnSteerKeyConflict,
} from "@mend/api-contracts";
import { OPENCODE_NOT_STEERABLE } from "@mend/domain/workbench";
import { ConversationActions, SessionCreateActions, LaunchActions } from "@mend/sessions";
import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { signInOf, ProjectAccess } from "../../../access.ts";
import { engineFailureAsStoreFailure } from "../../../engine-failure.ts";
import { nameOnMessage } from "../../../session-naming.ts";
import { SessionStart } from "../../../session-start.ts";
import { SessionSteering } from "../../../session-steering.ts";
import { recordControl, resumingMessageInto, turnRefusal } from "./shared.ts";

/** The sessions group's creates and turns: a new session, a turn, a pasted image, steering and interrupting, and the workspace a conversation runs in. */

export const createHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "create",
  ({ params, payload }) =>
    Effect.gen(function* () {
      // The auth middleware guarantees a real account here (the CLI's static token included).
      const caller = yield* CurrentUser;
      const start = yield* SessionStart;
      return yield* start.createAs(signInOf(caller), params.id, {
        harness: payload.harness,
        label: payload.label,
        name: payload.name,
        base: payload.base,
        origin: "mend",
        autoLand: payload.autoLand,
        ...(payload.purpose === undefined ? {} : { purpose: payload.purpose }),
        ...(payload.harnessLayout === undefined ? {} : { harnessLayout: payload.harnessLayout }),
        ...(payload.placement === undefined ? {} : { placement: payload.placement }),
      });
    }),
);

export const submitTurnHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "submitTurn",
  ({ params, payload }) =>
    Effect.gen(function* () {
      const steering = yield* SessionSteering;
      const session = yield* steering.session(params.id);
      const caller = yield* CurrentUser;
      // opencode is one person's harness (docs/adr/0016, decision 6), whatever the layout: an
      // opencode session whose shared control was on before this release takes its owner's
      // turns only. A field compare on the session already read (review of mend#572, P3-4).
      if (
        session.harness === "opencode" &&
        session.ownerUserId !== null &&
        caller.user.id !== session.ownerUserId
      ) {
        return yield* new SessionNotSteerable({
          sessionId: session.id,
          message: OPENCODE_NOT_STEERABLE,
        });
      }
      const conversationActions = yield* ConversationActions;
      return yield* conversationActions
        .submitTurn(params.id, payload.input, caller.user.id, payload.selection)
        .pipe(
          Effect.tap(() => nameOnMessage(session)),
          Effect.catchTag("ProtocolHostNotLiveError", (error) =>
            Effect.fail(new ProtocolSessionNotLive({ processId: error.processId })),
          ),
          // A person-layout executor takes turns from its owner only (docs/adr/0016).
          Effect.catchTag("SessionTurnRefusedError", (error) =>
            Effect.fail(new SessionNotSteerable({ sessionId: params.id, message: error.message })),
          ),
        );
    }),
);

export const pasteImageHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "pasteImage",
  ({ params, payload }) =>
    Effect.gen(function* () {
      // Storing an image types nothing: a conversation's composer attaches it to a turn, and a
      // terminal paste is a keystroke the terminal route drops for anyone but the owner
      // (docs/adr/0013).
      const steering = yield* SessionSteering;
      const session = yield* steering.session(params.id);
      const caller = yield* CurrentUser;
      const bytes = Buffer.from(payload.contentsBase64, "base64");
      const conversationActions = yield* ConversationActions;
      // Co-located: the mounted harness home on this machine. Capture mode: the live
      // workspace's own, through exec, as the caller in a person executor (docs/adr/0016); no
      // live workspace is `SessionNotLive`, unless the upload asks to resume a conversation.
      // Then, as a message does (SLNT-1666), the answer never waits for the resumed workspace:
      // once the resume is a conversation start, the engine keeps the image and its launch
      // places it before the agent takes any turn (SLNT-1669).
      const store = conversationActions.storePastedImage(
        session.id,
        new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        caller.user.id,
      );
      const stored = yield* (
        payload.resume === true
          ? resumingMessageInto(session.id, store, (error) => error._tag === "SessionNotLiveError")
          : store
      ).pipe(
        engineFailureAsStoreFailure,
        Effect.catchTags({
          PastedImageError: (error) =>
            Effect.fail(
              error.reason === "write-failed"
                ? new StoreFailure({ message: error.message })
                : new PastedImageRejected({ message: error.message }),
            ),
          SessionNotLiveError: () => Effect.fail(new SessionNotLive({ id: session.id })),
          SessionNotFoundError: () => Effect.fail(new NotFound({ id: session.id })),
          ProjectNotFoundError: () => Effect.fail(new NotFound({ id: session.projectId })),
        }),
      );
      return new PastedImage({
        path: stored.path,
        mediaType: stored.mediaType,
        bytes: stored.bytes,
      });
    }),
);

export const workspaceRetirementHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "workspaceRetirement",
  ({ params }) =>
    Effect.gen(function* () {
      yield* (yield* ProjectAccess).session(params.id);
      const caller = yield* CurrentUser;
      return yield* (yield* SessionCreateActions)
        .workspaceRetirement(params.id, caller.user.id)
        .pipe(
          Effect.catchTag("SessionNotFoundError", () =>
            Effect.fail(new NotFound({ id: params.id })),
          ),
        );
    }),
);

export const replaceWorkspaceHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "replaceWorkspace",
  ({ params, payload }) =>
    Effect.gen(function* () {
      yield* (yield* ProjectAccess).session(params.id);
      const caller = yield* CurrentUser;
      yield* (yield* LaunchActions)
        .replaceWorkspaceNow(params.id, caller.user.id, payload.seen)
        .pipe(
          Effect.catchTags({
            SessionNotFoundError: () => Effect.fail(new NotFound({ id: params.id })),
            WorkspaceReplaceRefusedError: (error) =>
              Effect.fail(
                new WorkspaceReplaceRefused({ sessionId: params.id, message: error.message }),
              ),
          }),
        );
    }),
);

export const conversationWaitHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "conversationWait",
  ({ params }) =>
    Effect.gen(function* () {
      yield* (yield* ProjectAccess).session(params.id);
      return yield* (yield* ConversationActions).conversationWait(params.id);
    }),
);

export const endBackgroundWorkHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "endBackgroundWork",
  ({ params, payload }) =>
    Effect.gen(function* () {
      const steering = yield* SessionSteering;
      const session = yield* steering.session(params.id);
      const caller = yield* CurrentUser;
      yield* (yield* ConversationActions)
        .endBackgroundWork(session.id, caller.user.id, { kind: payload.kind, id: payload.id })
        .pipe(
          Effect.catchTags({
            SessionNotFoundError: () => Effect.fail(new NotFound({ id: params.id })),
            ProtocolHostNotLiveError: (error) =>
              Effect.fail(new ProtocolSessionNotLive({ processId: error.processId })),
            SessionTurnRefusedError: (error) =>
              Effect.fail(
                new SessionNotSteerable({ sessionId: params.id, message: error.message }),
              ),
          }),
        );
    }),
);

export const steerTurnHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "steerTurn",
  ({ params, payload }) =>
    Effect.gen(function* () {
      const { session } = yield* (yield* SessionSteering).turn(params.id);
      const caller = yield* CurrentUser;
      return yield* (yield* ConversationActions)
        .steerTurn({
          turnId: params.id,
          input: payload.input,
          sender: caller.user.id,
          clientSteerId: payload.clientSteerId ?? null,
          ...(payload.historyPosition === undefined
            ? {}
            : { historyPosition: payload.historyPosition }),
          ...(payload.selection === undefined ? {} : { selection: payload.selection }),
        })
        .pipe(
          Effect.catchTags({
            AgentTurnNotFoundError: () => Effect.fail(new NotFound({ id: params.id })),
            ProtocolHostNotLiveError: (error) =>
              Effect.fail(new ProtocolSessionNotLive({ processId: error.processId })),
            SessionTurnRefusedError: (error) => Effect.fail(turnRefusal(session.id, error)),
            TurnSteerForbiddenError: (error) =>
              Effect.fail(
                new TurnSteerForbidden({
                  turnId: params.id,
                  reason: error.reason,
                  message: error.message,
                }),
              ),
            InvalidTurnSteerError: (error) =>
              Effect.fail(new InvalidTurnSteer({ message: error.message })),
            TurnSteerKeyConflictError: (error) =>
              Effect.fail(
                new TurnSteerKeyConflict({
                  clientSteerId: error.clientSteerId,
                  message: error.message,
                }),
              ),
          }),
        );
    }),
);

export const interruptTurnHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "interruptTurn",
  ({ params }) =>
    Effect.gen(function* () {
      const steering = yield* SessionSteering;
      const { session, turn } = yield* steering.turn(params.id);
      // A waiting turn is withdrawn by its sender or the session's owner (docs/adr/0016,
      // decision 6); a running turn is interrupted by anyone who steers.
      const caller = yield* CurrentUser;
      if (
        turn.status === "queued" &&
        turn.author !== null &&
        caller.user.id !== turn.author &&
        caller.user.id !== session.ownerUserId
      ) {
        return yield* new SessionNotSteerable({
          sessionId: session.id,
          message: "Only the person who sent this turn, or the session's owner, withdraws it.",
        });
      }
      const conversationActions = yield* ConversationActions;
      yield* conversationActions
        .interruptTurn(params.id)
        .pipe(
          Effect.catchTag("ProtocolHostNotLiveError", (error) =>
            Effect.fail(new ProtocolSessionNotLive({ processId: error.processId })),
          ),
        );
      yield* recordControl(session.id, "interrupt", params.id);
    }),
);
