import type { SessionInboxRow, WorktreePreviews } from "@mend/api-contracts";
import { SessionId } from "@mend/domain";
import {
  isLoopbackHostname,
  type ReviewComment,
  serviceConnectCommand,
  serviceReach,
  type ServiceView,
} from "@mend/domain/workbench";
import { Duration, Effect, Option, Schema } from "effect";

import type { MendError } from "./mend-client.ts";
import {
  isRegistryId,
  LOCAL_PREFIX,
  Registry,
  type RegistryError,
  type RegistryRow,
} from "./registry.ts";
import { StatusSource } from "./status-source.ts";
import {
  AcpStatus,
  type AcpStatusAttached,
  type AcpStatusChange,
  AcpStatusErrorCode,
  type AcpStatusPreview,
  type AcpStatusService,
} from "./status.ts";

/** Which ACP session `mend acp status` is asked about. */
export type AcpStatusQuery =
  /** By the id the tool holds: a registry local id, or a Mend session id it imported. */
  | { readonly _tag: "Session"; readonly acpSessionId: string }
  /** By the tool and its own thread id: the newest row that thread recorded. */
  | { readonly _tag: "Thread"; readonly client: string; readonly threadId: string };

/**
 * How much `mend acp status` reads. `lineCounts` false leaves out the change's line counts, which
 * the server runs git for, for a caller that reads often (a panel while a turn runs).
 */
export interface AcpStatusRead {
  readonly lineCounts: boolean;
}

/** Why `mend acp status` has no answer, as its `error.code` says it. */
export class AcpStatusError extends Schema.TaggedError<AcpStatusError>()("AcpStatusError", {
  code: AcpStatusErrorCode,
  message: Schema.String,
}) {}

/** The reads of Mend, together, end unanswered past this many seconds. */
const STATUS_TIMEOUT_SECONDS = 10;

/** `mend.example.com`, `localhost:3105`: where a server is, never who signed in to it. */
const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return "an unreadable server URL";
  }
};

/**
 * An address a browser opens, absolute: one Mend gave relative to itself (a preview's
 * `/preview-auth?…`) is resolved against the login's server. Never a user name or password, and
 * nothing but http and https.
 */
const browserUrlOf = (value: string | null, server: string): string | null => {
  if (value === null) return null;
  try {
    const url = new URL(value, `${server}/`);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.username = "";
    url.password = "";
    return url.href;
  } catch {
    return null;
  }
};

const failureOf = (error: MendError | RegistryError): AcpStatusError => {
  switch (error._tag) {
    case "MendAuthRequired":
      return new AcpStatusError({ code: "signed_out", message: error.message });
    case "MendUnreachable":
      return new AcpStatusError({ code: "unreachable", message: error.message });
    case "MendRefused":
      return new AcpStatusError({
        code: "refused",
        message: `Mend refused the ${error.operation} read: ${error.message}`,
      });
    case "RegistryError":
      return new AcpStatusError({ code: "registry", message: error.message });
  }
};

/** Mend's NotFound to the session's own read: this login cannot see the session. */
const isSessionGone = (error: MendError): boolean =>
  error._tag === "MendRefused" && error.tag === "NotFound" && error.operation === "session";

const previewOf =
  (server: string) =>
  (view: WorktreePreviews["previews"][number]): AcpStatusPreview => ({
    name: view.preview.serviceName,
    state: view.status[0] ?? null,
    url: browserUrlOf(view.open, server),
  });

/**
 * One Service as a person reaches it from the tool, which is never taken to be on the Mend host (a
 * phone, a remote desktop): Mend's own `serviceReach` rule. An endpoint on the Mend host's loopback
 * is no link there; it needs the tunnel, and the status says which command opens it.
 */
const serviceOf =
  (server: string) =>
  (view: ServiceView): AcpStatusService => {
    const state =
      view.latestObservation?.state ??
      view.attempts.find((attempt) => attempt.id === view.service.currentAttemptId)?.status ??
      view.currentForward?.state ??
      "unknown";
    const reach = serviceReach(view.endpoints, false);
    switch (reach.kind) {
      case "direct": {
        const url = browserUrlOf(reach.browserUrl, server);
        return {
          name: view.service.name,
          state,
          url,
          reach: url === null ? "none" : "link",
          connect: null,
        };
      }
      case "tunnel":
        return {
          name: view.service.name,
          state,
          url: null,
          reach: "tunnel",
          connect: serviceConnectCommand(view.service.name),
        };
      case "none":
        return { name: view.service.name, state, url: null, reach: "none", connect: null };
    }
  };

/** Whether the server's links open anywhere, or only on the machine that ran `mend` (loopback). */
const linksReachOf = (server: string): "anywhere" | "this-machine" => {
  try {
    return isLoopbackHostname(new URL(server).hostname) ? "this-machine" : "anywhere";
  } catch {
    return "anywhere";
  }
};

/** A request or an activity as a panel shows it: a command's text left out, the rest kept. */
const withoutCommandText = <
  Item extends { readonly kind: string; readonly subject: string | null },
>(
  item: Item | null,
): Item | null => (item === null || item.kind !== "command" ? item : { ...item, subject: null });

const openComments = (comments: ReadonlyArray<ReviewComment>): number =>
  comments.filter((comment) => comment.state === "open").length;

/** The status of one Mend session, read from Mend: null when this login cannot see it. */
const attachedOf = (input: {
  readonly acpSessionId: string;
  readonly sessionId: SessionId;
  readonly row: RegistryRow | null;
  /** Read the change's line counts, which the server runs git for. */
  readonly lineCounts: boolean;
}) =>
  Effect.gen(function* () {
    const source = yield* StatusSource;
    const server = yield* source.server;
    if (input.row !== null && input.row.server !== server)
      return yield* new AcpStatusError({
        code: "other_server",
        message: `This ACP session was recorded against ${hostOf(input.row.server)}, but this machine signs in to ${hostOf(server)}`,
      });

    const changeOf = (inbox: SessionInboxRow): Effect.Effect<AcpStatusChange | null, MendError> => {
      const changeId = inbox.annotation?.changeId ?? null;
      if (changeId === null) return Effect.succeed(null);
      if (!input.lineCounts)
        return source.comments(changeId).pipe(
          Effect.map((comments) => ({
            files: inbox.annotation?.fileCount ?? null,
            additions: null,
            deletions: null,
            openComments: openComments(comments),
          })),
        );
      return Effect.all([source.changeStats(changeId), source.comments(changeId)], {
        concurrency: "unbounded",
      }).pipe(
        Effect.map(([stats, comments]) => ({
          files: stats.files,
          additions: stats.additions,
          deletions: stats.deletions,
          openComments: openComments(comments),
        })),
      );
    };

    // At most four reads of one server at once: the session, then its change (stats and comments)
    // and previews, beside the Services, which need nothing the session says.
    const [details, services] = yield* Effect.all(
      [
        source.inboxRow(input.sessionId).pipe(
          Effect.flatMap((inbox) =>
            Effect.all([changeOf(inbox), source.previews(inbox.session.worktreeId)], {
              concurrency: "unbounded",
            }).pipe(Effect.map(([change, previews]) => ({ inbox, change, previews }))),
          ),
          // Only the session's own read: a session this login cannot see is gone, not a failure.
          Effect.catchIf(isSessionGone, () => Effect.succeed(null)),
        ),
        source.services,
      ],
      { concurrency: "unbounded" },
    );
    if (details === null) return null;
    const { inbox, change, previews } = details;
    const sessionPage = `${server}/sessions/${encodeURIComponent(inbox.session.id)}`;
    const attached: AcpStatusAttached = {
      state: "attached",
      acpSessionId: input.acpSessionId,
      server: hostOf(server),
      session: {
        id: inbox.session.id,
        title: inbox.title,
        harness: inbox.session.harness,
        status: inbox.session.status,
        ask: withoutCommandText(inbox.ask),
        failure: inbox.failure ?? null,
        activity: withoutCommandText(inbox.activity ?? null),
        turnOpen: inbox.turnOpen ?? false,
      },
      change,
      previews: previews.previews.map(previewOf(server)),
      previewsUnprepared: previews.unprepared,
      services: services
        .filter((view) => view.service.sessionId === inbox.session.id)
        .map(serviceOf(server)),
      links: {
        session: sessionPage,
        // The session's Change view, where `/changes/<id>` sends a person too.
        review: change === null ? null : `${sessionPage}/change`,
      },
      linksReach: linksReachOf(server),
    };
    return attached;
  }).pipe(Effect.mapError((error) => (error._tag === "AcpStatusError" ? error : failureOf(error))));

/** The row a query names, if this machine has one. */
const rowOf = (query: AcpStatusQuery) =>
  Effect.gen(function* () {
    const registry = yield* Registry;
    if (query._tag === "Thread") {
      const rows = yield* registry.list;
      // Newest first: a thread that opened a session again reads its latest.
      return rows.find((row) => row.client === query.client && row.threadId === query.threadId);
    }
    if (!isRegistryId(query.acpSessionId)) return undefined;
    return Option.getOrUndefined(yield* registry.get(query.acpSessionId));
  }).pipe(Effect.mapError(failureOf));

/**
 * `mend acp status`: which Mend session an ACP session (or a tool's thread) drives, and what a
 * tool's panel shows of it. A local id or thread with no row, or a row with no session yet, is
 * `no-session`; a session this login cannot see is `gone`. The answer is encoded with `AcpStatus`,
 * so what a caller prints is the contract the plugins parse.
 */
export const readAcpStatus: (
  query: AcpStatusQuery,
  read: AcpStatusRead,
) => Effect.Effect<typeof AcpStatus.Encoded, AcpStatusError, Registry | StatusSource> = Effect.fn(
  "AcpStatus.read",
)(function* (query: AcpStatusQuery, read: AcpStatusRead) {
  const row = yield* rowOf(query);
  const asked = query._tag === "Session" ? query.acpSessionId : null;
  const acpSessionId = row?.localId ?? asked;
  // A tool's imported session is named by its Mend session id, with or without a row; a local id
  // has a session only once its row names one.
  const mendSessionId =
    row !== undefined
      ? row.sessionId
      : asked !== null && !asked.startsWith(LOCAL_PREFIX)
        ? asked
        : null;
  const status: AcpStatus =
    acpSessionId === null || mendSessionId === null
      ? { state: "no-session", acpSessionId }
      : yield* attachedOf({
          acpSessionId,
          sessionId: SessionId.make(mendSessionId),
          row: row ?? null,
          lineCounts: read.lineCounts,
        }).pipe(
          Effect.timeoutOrElse({
            duration: Duration.seconds(STATUS_TIMEOUT_SECONDS),
            orElse: () =>
              Effect.fail(
                new AcpStatusError({
                  code: "unreachable",
                  message: `Mend did not answer within ${STATUS_TIMEOUT_SECONDS} s · is the server up, and is MEND_URL or mend login pointing at it?`,
                }),
              ),
          }),
          Effect.map(
            (attached): AcpStatus =>
              attached ?? { state: "gone", acpSessionId, sessionId: mendSessionId },
          ),
        );
  return yield* Schema.encodeEffect(AcpStatus)(status).pipe(
    Effect.mapError(
      (error) =>
        new AcpStatusError({
          code: "unreachable",
          message: `Mend answered in a shape this mend cannot report · update mend (${error.message})`,
        }),
    ),
  );
});
