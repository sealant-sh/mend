import {
  MendApi,
  SendSessionMessageRequest,
  InvalidSessionMessage,
  CurrentUser,
  NotFound,
  ProtocolSessionNotLive,
  MessageKeyConflict,
  MessageTargetAmbiguous,
} from "@mend/api-contracts";
import { ClientMessageId } from "@mend/domain";
import { ConversationActions } from "@mend/sessions";
import { Effect, Schema, Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { nameOnMessage } from "../../session-naming.ts";
import { SessionSteering } from "../../session-steering.ts";
import {
  checkpointHandler,
  forkHandler,
  mergeBackHandler,
  recoverRollbackHandler,
  restoreCheckpointHandler,
  rollbackHandler,
  rollbackReceiptHandler,
} from "./sessions/branches.ts";
import {
  controlEventsHandler,
  historyItemsHandler,
  historyRequestsHandler,
  historyTurnsHandler,
  listAgentRequestsHandler,
  listItemsHandler,
  listTurnsHandler,
  nativeHistoryHandler,
  respondAgentRequestHandler,
  transcriptHandler,
} from "./sessions/history.ts";
import {
  detailHandler,
  inboxHandler,
  inboxMarksHandler,
  inboxRowHandler,
  listActiveHandler,
  resourceStatusHandler,
  setInboxMarkHandler,
  wakeScreenHandler,
} from "./sessions/inbox.ts";
import {
  discardUnsavedHandler,
  followUpDeliverHandler,
  followUpPendingHandler,
  labelHandler,
  launchHandler,
  removeHandler,
  resumeHandler,
  stopHandler,
  stopPreviewHandler,
  stopServicesHandler,
  stopServiceStartsHandler,
  switchModeHandler,
} from "./sessions/lifecycle.ts";
import { moveHandler } from "./sessions/moves.ts";
import {
  addServiceHandler,
  declarationsHandler,
  launchLogHandler,
  listProcessesHandler,
  listRecipesHandler,
  listServicesHandler,
  openShellHandler,
  processLogsHandler,
  renameShellHandler,
  restartServiceHandler,
  runServiceHandler,
  runServiceRecipeHandler,
  serviceStartHandler,
  stopServiceHandler,
  stopShellHandler,
} from "./sessions/services.ts";
import {
  askSharedControlHandler,
  declineSharedControlHandler,
  grantSharedControlHandler,
  sharedControlHandler,
  sharedControlPeopleHandler,
  takeBackSharedControlHandler,
  withdrawSharedControlHandler,
} from "./sessions/shared-control.ts";
import { resumingMessageInto, turnRefusal } from "./sessions/shared.ts";
import {
  discardPreservationHandler,
  exportPreservationHandler,
  listPreservationsHandler,
  takeoverHandler,
} from "./sessions/takeover.ts";
import {
  conversationWaitHandler,
  createHandler,
  endBackgroundWorkHandler,
  interruptTurnHandler,
  pasteImageHandler,
  replaceWorkspaceHandler,
  steerTurnHandler,
  submitTurnHandler,
  workspaceRetirementHandler,
} from "./sessions/turns.ts";

export const SessionsHandlers = HttpApiBuilder.group(MendApi, "sessions", (handlers) =>
  handlers
    .handle("inbox", inboxHandler)
    .handle("inboxRow", inboxRowHandler)
    .handle("resourceStatus", resourceStatusHandler)
    .handle("inboxMarks", inboxMarksHandler)
    .handle("setInboxMark", setInboxMarkHandler)
    .handle("listActive", listActiveHandler)
    .handle("create", createHandler)
    .handle("detail", detailHandler)
    .handle("wakeScreen", wakeScreenHandler)
    .handleRaw("sendMessage", ({ params, request }) =>
      Effect.gen(function* () {
        const payload = yield* request.json.pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(SendSessionMessageRequest, { onExcessProperty: "error" }),
          ),
          Effect.mapError(
            () =>
              new InvalidSessionMessage({
                message:
                  "A message needs nonblank input, an optional UUID clientMessageId, and optional queue: true and resume: true.",
              }),
          ),
        );
        // A keyed retry reaches the engine, which replays the caller's own message before it
        // checks steering rights: they may have lost them since the first attempt.
        const steered = yield* (yield* SessionSteering)
          .session(params.id)
          .pipe(
            Effect.catchTag("SessionNotSteerable", (refusal) =>
              payload.clientMessageId === undefined ? Effect.fail(refusal) : Effect.succeed(null),
            ),
          );
        const caller = yield* CurrentUser;
        const conversationActions = yield* ConversationActions;
        const send = conversationActions.sendMessage({
          sessionId: params.id,
          sender: caller.user.id,
          ...(payload.historyPosition === undefined
            ? {}
            : { historyPosition: payload.historyPosition }),
          input: payload.input,
          ...(payload.selection === undefined ? {} : { selection: payload.selection }),
          clientMessageId:
            payload.clientMessageId === undefined
              ? null
              : ClientMessageId.make(payload.clientMessageId.toLowerCase()),
          intent: payload.queue === true ? "queue" : "default",
        });
        // A message to a stopped conversation resumes it, then goes as its next turn: the
        // sender never resumes by hand. The answer never waits for the resumed agent: the engine
        // keeps the message for it (SLNT-1666). A keyed retry that meets the resume its first
        // attempt started joins it, and the engine replays the message by its key.
        const resumingSend =
          payload.resume === true
            ? resumingMessageInto(
                params.id,
                send,
                (error) => error._tag === "ProtocolHostNotLiveError",
              )
            : send;
        return yield* resumingSend.pipe(
          // An unnamed session is named from the message it was sent.
          Effect.tap(() => (steered === null ? Effect.void : nameOnMessage(steered))),
          Effect.catchTags({
            SessionNotFoundError: () => Effect.fail(new NotFound({ id: params.id })),
            ProtocolHostNotLiveError: (error) =>
              Effect.fail(
                new ProtocolSessionNotLive({
                  processId: error.processId,
                  message: "This session has no live conversation; resume it first.",
                }),
              ),
            SessionTurnRefusedError: (error) => Effect.fail(turnRefusal(params.id, error)),
            MessageKeyConflictError: (error) =>
              Effect.fail(new MessageKeyConflict({ message: error.message })),
            MessageTargetAmbiguousError: (error) =>
              Effect.fail(
                new MessageTargetAmbiguous({ sessionId: params.id, message: error.message }),
              ),
          }),
        );
      }),
    )
    .handle("submitTurn", submitTurnHandler)
    .handle("pasteImage", pasteImageHandler)
    .handle("workspaceRetirement", workspaceRetirementHandler)
    .handle("replaceWorkspace", replaceWorkspaceHandler)
    .handle("conversationWait", conversationWaitHandler)
    .handle("endBackgroundWork", endBackgroundWorkHandler)
    .handle("steerTurn", steerTurnHandler)
    .handle("interruptTurn", interruptTurnHandler)
    .handle("listTurns", listTurnsHandler)
    .handle("listItems", listItemsHandler)
    .handle("historyItems", historyItemsHandler)
    .handle("historyTurns", historyTurnsHandler)
    .handle("historyRequests", historyRequestsHandler)
    .handle("listAgentRequests", listAgentRequestsHandler)
    .handle("respondAgentRequest", respondAgentRequestHandler)
    .handle("listProcesses", listProcessesHandler)
    .handle("launchLog", launchLogHandler)
    .handle("openShell", openShellHandler)
    .handle("stopShell", stopShellHandler)
    .handle("renameShell", renameShellHandler)
    .handle("addService", addServiceHandler)
    .handle("runService", runServiceHandler)
    .handle("runServiceRecipe", runServiceRecipeHandler)
    .handle("listRecipes", listRecipesHandler)
    .handle("serviceStart", serviceStartHandler)
    .handle("declarations", declarationsHandler)
    .handle("listServices", listServicesHandler)
    .handle("processLogs", processLogsHandler)
    .handle("restartService", restartServiceHandler)
    .handle("stopService", stopServiceHandler)
    .handle("remove", removeHandler)
    .handle("discardUnsaved", discardUnsavedHandler)
    .handle("label", labelHandler)
    .handle("stop", stopHandler)
    .handle("stopPreview", stopPreviewHandler)
    .handle("stopServiceStarts", stopServiceStartsHandler)
    .handle("stopServices", stopServicesHandler)
    .handle("sharedControl", sharedControlHandler)
    .handle("sharedControlPeople", sharedControlPeopleHandler)
    .handle("askSharedControl", askSharedControlHandler)
    .handle("withdrawSharedControl", withdrawSharedControlHandler)
    .handle("grantSharedControl", grantSharedControlHandler)
    .handle("declineSharedControl", declineSharedControlHandler)
    .handle("takeBackSharedControl", takeBackSharedControlHandler)
    .handle("controlEvents", controlEventsHandler)
    .handle("nativeHistory", nativeHistoryHandler)
    .handle("fork", forkHandler)
    .handle("mergeBack", mergeBackHandler)
    .handle("rollback", rollbackHandler)
    .handle("rollbackReceipt", rollbackReceiptHandler)
    .handle("recoverRollback", recoverRollbackHandler)
    .handle("checkpoint", checkpointHandler)
    .handle("restoreCheckpoint", restoreCheckpointHandler)
    .handle("transcript", transcriptHandler)
    .handle("switchMode", switchModeHandler)
    .handle("resume", resumeHandler)
    .handle("launch", launchHandler)
    .handle("followUpPending", followUpPendingHandler)
    .handle("followUpDeliver", followUpDeliverHandler)
    .handle("move", moveHandler)
    .handle("takeoverSession", takeoverHandler)
    .handle("listFencedPreservations", listPreservationsHandler)
    .handle("exportFencedPreservation", exportPreservationHandler)
    .handle("discardFencedPreservation", discardPreservationHandler),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "sessions">>(),
  Layer.satisfiesErrorType<never>(),
);
