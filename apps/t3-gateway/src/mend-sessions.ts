import { ConversationEvent } from "@mend/api-contracts/conversation-events";
import { SseConnectionError, type SseOpened, sseStream } from "@mend/api-contracts/sse";
import { type ConversationWaitWork } from "@mend/domain/workbench";
import {
  ForkOperation,
  MergeBackTransfer,
  SessionHistoryView,
  RollbackOperation,
  type RollbackRequest,
  type ForkPoint,
} from "@mend/domain/workbench";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { MendDeviceRefused, MendUnavailable } from "./mend-errors.ts";
export { MendDeviceRefused, MendNotFound, MendUnavailable } from "./mend-errors.ts";
import {
  MendActiveSession,
  MendConversationWait,
  MendEventPointer,
  MendItem,
  MendRemovalReport,
  MendRequest,
  MendSession,
  MendSessionDetail,
  MendTurn,
  MendWorkspaceRetirement,
} from "./mend-workbench.ts";
import {
  DELETE,
  EVENTS_IDLE,
  type MendCommand,
  type MendNewSession,
  type MendRead,
  answered,
  decodeActiveSessions,
  decodeConversationWait,
  decodeItems,
  decodeRemovalReport,
  decodeRequests,
  decodeSession,
  decodeSessionDetail,
  decodeTurns,
  decodeWorkspaceRetirement,
  MendHttp,
} from "./mend-client.ts";

/** Sessions in Mend: created, labelled, stopped and removed, their conversation read and followed, and their history forked, rolled back or merged back. */
export interface MendSessionsShape {
  /** `GET /api/sessions/:id/turns`: the session's protocol turns, oldest first. */
  readonly nativeHistory: (
    deviceToken: string,
    sessionId: string,
  ) => MendRead<SessionHistoryView>;
  readonly mergeBack: (
    deviceToken: string,
    sessionId: string,
    input: {
      readonly commandId: string;
      readonly targetSessionId: string;
      readonly at: ForkPoint;
    },
  ) => MendCommand<MergeBackTransfer>;
  readonly rollbackSession: (
    deviceToken: string,
    sessionId: string,
    input: {
      readonly commandId: string;
      readonly at: RollbackRequest["at"];
      readonly expected: RollbackRequest["expected"];
      readonly restoreFiles?: boolean;
    },
  ) => MendCommand<RollbackOperation>;
  readonly forkSession: (
    deviceToken: string,
    sessionId: string,
    input: {
      readonly commandId: string;
      readonly at: ForkPoint;
      readonly title: string | null;
      readonly clientTarget?: string;
      readonly clientSource?: string;
    },
  ) => MendCommand<ForkOperation>;
  readonly listTurns: (
    deviceToken: string,
    sessionId: string,
  ) => MendRead<ReadonlyArray<MendTurn>>;
  /**
   * `GET /api/sessions/:id/items?after=&limit=`: the items whose change-feed cursor is past
   * `after`, in cursor order, at most `limit` of them.
   */
  readonly listItems: (
    deviceToken: string,
    sessionId: string,
    after: number,
    limit: number,
  ) => MendRead<ReadonlyArray<MendItem>>;
  /** `GET /api/sessions/:id/requests`: what its agent asked, answered or not. */
  readonly listRequests: (
    deviceToken: string,
    sessionId: string,
  ) => MendRead<ReadonlyArray<MendRequest>>;
  /** `GET /api/sessions/:id`: the session, what the caller may do with it, and its change. */
  readonly sessionDetail: (deviceToken: string, sessionId: string) => MendRead<MendSessionDetail>;
  /**
   * `GET /api/sessions`: the person's live sessions, each with the people live in its executor
   * (docs/adr/0016, decision 13).
   */
  readonly listActiveSessions: (
    deviceToken: string,
  ) => MendRead<ReadonlyArray<MendActiveSession>>;
  /** End provider background work through Mend's ownership check. */
  readonly endBackgroundWork: (
    deviceToken: string,
    sessionId: string,
    work: { readonly kind: ConversationWaitWork["kind"]; readonly id: string },
  ) => MendCommand<void>;
  /** `GET /api/sessions/:id/waiting`: what holds the next sender's turn; null when nothing. */
  readonly conversationWait: (
    deviceToken: string,
    sessionId: string,
  ) => MendRead<MendConversationWait | null>;
  /**
   * `GET /api/sessions/:id/workspace-retirement`: the session's executor waiting to be replaced;
   * null while none of that is under way.
   */
  readonly workspaceRetirement: (
    deviceToken: string,
    sessionId: string,
  ) => MendRead<MendWorkspaceRetirement | null>;
  /**
   * `POST /api/projects/:id/sessions`: a session owned by the caller, in a new worktree. Mend
   * stamps origin `mend` and the caller as owner, so its agent runs as them (docs/adr/0016).
   */
  readonly createSession: (
    deviceToken: string,
    projectId: string,
    input: MendNewSession,
  ) => MendCommand<MendSession>;
  /** `POST /api/sessions/:id/label`: the session's name; null clears it. Owner only. */
  readonly labelSession: (
    deviceToken: string,
    sessionId: string,
    label: string | null,
  ) => MendCommand<MendSession>;
  /** `POST /api/sessions/:id/stop`: stops the session's processes and its workspace. */
  readonly stopSession: (deviceToken: string, sessionId: string) => MendCommand<MendSession>;
  /** `DELETE /api/sessions/:id`: a settled session, its record and workspace. Owner only. */
  readonly removeSession: (
    deviceToken: string,
    sessionId: string,
  ) => MendCommand<MendRemovalReport>;
  /**
   * `GET /api/events`: Mend's SSE pointers, filtered by Mend to what the person can see. It
   * reconnects on its own, and says `resync` when it may have missed some; it fails only when
   * Mend refuses it.
   */
  readonly events: (
    deviceToken: string,
  ) => Stream.Stream<MendEventPointer, MendDeviceRefused | MendUnavailable>;
  /**
   * `GET /api/sessions/:id/stream`: the session's conversation as it happens, the words as
   * they are said and items as they are stored. It reconnects on its own, and says `resync`
   * when it could not carry on; it fails when Mend refuses it (a session that is gone, or a
   * Mend from before the stream).
   */
  readonly conversation: (
    deviceToken: string,
    sessionId: string,
  ) => Stream.Stream<ConversationEvent, MendDeviceRefused | MendUnavailable>;
}

/** Sessions in Mend: created, labelled, stopped and removed, their conversation read and followed, and their history forked, rolled back or merged back. */
export class MendSessions extends Context.Service<MendSessions, MendSessionsShape>()("@mend/t3-gateway/MendSessions") {}

export const makeMendSessions: Effect.Effect<MendSessionsShape, never, MendHttp> = Effect.gen(function* () {
    const { url, send, read, command } = yield* MendHttp;
    /**
     * One of Mend's event streams over the shared client (`@mend/api-contracts/sse`), through
     * this layer's `HttpClient`: it reconnects with `Last-Event-ID`, so a drop comes back with
     * Mend's own `resync`, and drops a stream that answers nothing past two heartbeats. It ends
     * only when Mend refuses it.
     */
    const eventStream = <A>(
      operation: string,
      path: string,
      deviceToken: string,
      schema: Schema.Decoder<A>,
    ): Stream.Stream<A, MendDeviceRefused | MendUnavailable> =>
      sseStream({
        url: url(path).href,
        schema,
        headers: { authorization: `Bearer ${deviceToken}` },
        idleTimeout: EVENTS_IDLE,
        // A frame the gateway cannot read (a newer Mend's) is nothing, as before.
        onMalformed: () => Effect.void,
        connect: (request) =>
          send(
            operation,
            HttpClientRequest.get(request.url).pipe(
              HttpClientRequest.setHeaders(request.headers),
            ),
          ).pipe(
            Effect.map(
              (response): SseOpened => ({
                status: response.status,
                body: response.stream.pipe(
                  Stream.mapError((cause) => new SseConnectionError({ cause })),
                ),
              }),
            ),
            Effect.mapError((cause) => new SseConnectionError({ cause })),
          ),
      }).pipe(
        Stream.map((message) => message.data),
        Stream.mapError((error) =>
          error._tag === "SseRefusedError" && error.status === 401
            ? new MendDeviceRefused({ operation })
            : new MendUnavailable({
                operation,
                status: error._tag === "SseRefusedError" ? error.status : null,
                cause: error,
              }),
        ),
      );
    const nativeHistory = (deviceToken: string, sessionId: string) =>
      read(
        "GET /api/sessions/:id/native-history",
        `/api/sessions/${encodeURIComponent(sessionId)}/native-history`,
        deviceToken,
        Schema.decodeUnknownEffect(Schema.toCodecJson(SessionHistoryView)),
      );
    const mergeBack: MendSessionsShape["mergeBack"] = (deviceToken, sessionId, input) =>
      answered(
        command(
          "POST /api/sessions/:id/merge-backs",
          `/api/sessions/${encodeURIComponent(sessionId)}/merge-backs`,
          deviceToken,
          input,
          Schema.decodeUnknownEffect(Schema.toCodecJson(MergeBackTransfer)),
        ),
        "POST /api/sessions/:id/merge-backs",
      );
    const rollbackSession: MendSessionsShape["rollbackSession"] = (
      deviceToken,
      sessionId,
      input,
    ) =>
      answered(
        command(
          "POST /api/sessions/:id/rollbacks",
          `/api/sessions/${encodeURIComponent(sessionId)}/rollbacks`,
          deviceToken,
          input,
          Schema.decodeUnknownEffect(Schema.toCodecJson(RollbackOperation)),
        ),
        "POST /api/sessions/:id/rollbacks",
      );
    const forkSession = (
      deviceToken: string,
      sessionId: string,
      input: {
        readonly commandId: string;
        readonly at: ForkPoint;
        readonly title: string | null;
        readonly clientTarget?: string;
        readonly clientSource?: string;
      },
    ) =>
      answered(
        command(
          "POST /api/sessions/:id/forks",
          `/api/sessions/${encodeURIComponent(sessionId)}/forks`,
          deviceToken,
          input,
          Schema.decodeUnknownEffect(Schema.toCodecJson(ForkOperation)),
        ),
        "POST /api/sessions/:id/forks",
      );
    const listTurns = (deviceToken: string, sessionId: string) =>
      read(
        "GET /api/sessions/:id/turns",
        `/api/sessions/${encodeURIComponent(sessionId)}/turns`,
        deviceToken,
        decodeTurns,
      );
    const listItems = (deviceToken: string, sessionId: string, after: number, limit: number) =>
      read(
        "GET /api/sessions/:id/items",
        `/api/sessions/${encodeURIComponent(sessionId)}/items?after=${after}&limit=${limit}`,
        deviceToken,
        decodeItems,
      );
    const listRequests = (deviceToken: string, sessionId: string) =>
      read(
        "GET /api/sessions/:id/requests",
        `/api/sessions/${encodeURIComponent(sessionId)}/requests`,
        deviceToken,
        decodeRequests,
      );
    const sessionDetail = (deviceToken: string, sessionId: string) =>
      read(
        "GET /api/sessions/:id",
        `/api/sessions/${encodeURIComponent(sessionId)}`,
        deviceToken,
        decodeSessionDetail,
      );
    const listActiveSessions = (deviceToken: string) =>
      read("GET /api/sessions", "/api/sessions", deviceToken, decodeActiveSessions);
    const endBackgroundWork: MendSessionsShape["endBackgroundWork"] = (
      deviceToken,
      sessionId,
      work,
    ) =>
      command(
        "POST /api/sessions/:id/waiting/end",
        `/api/sessions/${encodeURIComponent(sessionId)}/waiting/end`,
        deviceToken,
        work,
        null,
      ).pipe(Effect.asVoid);
    const conversationWait = (deviceToken: string, sessionId: string) =>
      read(
        "GET /api/sessions/:id/waiting",
        `/api/sessions/${encodeURIComponent(sessionId)}/waiting`,
        deviceToken,
        decodeConversationWait,
      );
    const workspaceRetirement = (deviceToken: string, sessionId: string) =>
      read(
        "GET /api/sessions/:id/workspace-retirement",
        `/api/sessions/${encodeURIComponent(sessionId)}/workspace-retirement`,
        deviceToken,
        decodeWorkspaceRetirement,
      );
    const createSession = (deviceToken: string, projectId: string, input: MendNewSession) =>
      answered(
        command(
          "POST /api/projects/:id/sessions",
          `/api/projects/${encodeURIComponent(projectId)}/sessions`,
          deviceToken,
          { ...input, mode: "protocol" },
          decodeSession,
        ),
        "POST /api/projects/:id/sessions",
      );
    const labelSession = (deviceToken: string, sessionId: string, label: string | null) =>
      answered(
        command(
          "POST /api/sessions/:id/label",
          `/api/sessions/${encodeURIComponent(sessionId)}/label`,
          deviceToken,
          { label },
          decodeSession,
        ),
        "POST /api/sessions/:id/label",
      );
    const stopSession = (deviceToken: string, sessionId: string) =>
      answered(
        command(
          "POST /api/sessions/:id/stop",
          `/api/sessions/${encodeURIComponent(sessionId)}/stop`,
          deviceToken,
          {},
          decodeSession,
        ),
        "POST /api/sessions/:id/stop",
      );
    const removeSession = (deviceToken: string, sessionId: string) =>
      answered(
        command(
          "DELETE /api/sessions/:id",
          `/api/sessions/${encodeURIComponent(sessionId)}`,
          deviceToken,
          DELETE,
          decodeRemovalReport,
        ),
        "DELETE /api/sessions/:id",
      );
    const events = (deviceToken: string) =>
      eventStream("GET /api/events", "/api/events", deviceToken, MendEventPointer);
    const conversation = (deviceToken: string, sessionId: string) =>
      eventStream(
        "GET /api/sessions/:id/stream",
        `/api/sessions/${encodeURIComponent(sessionId)}/stream`,
        deviceToken,
        ConversationEvent,
      );

    return MendSessions.of({
      nativeHistory,
      mergeBack,
      rollbackSession,
      forkSession,
      listTurns,
      listItems,
      listRequests,
      sessionDetail,
      listActiveSessions,
      endBackgroundWork,
      conversationWait,
      workspaceRetirement,
      createSession,
      labelSession,
      stopSession,
      removeSession,
      events,
      conversation,
    });
  });

export const MendSessionsLive: Layer.Layer<MendSessions, never, MendHttp> = Layer.effect(MendSessions, makeMendSessions);
