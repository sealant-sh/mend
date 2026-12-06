import { Auth } from "@mend/auth";
import {
  OrganizationMembersRepo,
  SessionControlEventsRepo,
  SessionProcessesRepo,
  SessionsRepo,
  SessionLifecycleRepo,
  UpgradeTicketsRepo,
} from "@mend/db";
import { SessionId, SessionProcessId, type SealantWorkspaceId } from "@mend/domain";
import {
  currentAgentProcess,
  isLiveProcess,
  TERMINAL_CLIENT_TOUCH_EVERY_MS,
} from "@mend/domain/workbench";
import { requestOpened } from "@mend/network/http-observation";
import {
  withSealantRequestPriority,
  asSealantUser,
  type PlatformSession,
  SealantPlatformError,
  SealantProcesses,
} from "@mend/sealant";
import { WorkspaceCaller, TerminalActions } from "@mend/sessions";
import { logFailure } from "@mend/telemetry";
import { Clock, Duration, Effect, Option, Stream, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { Socket } from "effect/socket";

import { Budgets } from "../budgets.ts";
import { ConnectionRegistry, guardSocket } from "../connections.ts";
import { SessionSteering } from "../session-steering.ts";
import { connectionRefusal, forEachFrame, makeFrameGuard } from "../socket-budgets.ts";
import { isTyping, makeKeystrokeClear } from "./tty-typing.ts";
import { isUpgradeCaller, resolveUpgradeCaller, UrlBearers } from "./upgrade-tickets.ts";

/** How long the platform may take to hand over a terminal before the upgrade is answered without one. */
export const TTY_ATTACH_BOUND = Duration.seconds(20);

/** What one client frame asks of the PTY. */
export type TtyInput =
  | { readonly kind: "input"; readonly data: string | Uint8Array }
  | { readonly kind: "resize"; readonly cols: number; readonly rows: number };

/**
 * `?from=`: the first journal sequence to replay, inclusive (default 0, the session's whole
 * output). A client that kept its place asks for the sequence after the last cursor frame it was
 * given; null when the value is no decimal sequence.
 */
export const ttyFromOf = (value: string | null): bigint | null =>
  value === null || value === "" ? 0n : /^(0|[1-9]\d*)$/.test(value) ? BigInt(value) : null;

/**
 * The cursor frame sent before each binary output frame: the journal sequence of the bytes that
 * follow it, as decimal text (a `bigint` survives JSON that way). It mirrors the platform's own
 * attach socket (`sealant.attach.v1`'s `seq`). A client that keeps the last sequence it drew
 * attaches again with `?from=<sequence + 1>` and draws nothing twice; one that ignores the frame
 * replays from 0 as before.
 */
export const ttyCursorFrame = (sequence: bigint): string =>
  JSON.stringify({ t: "seq", sequence: sequence.toString() });

/** The session ended: sent once, after its last output, then the socket closes with 1000. */
const TTY_END_FRAME = JSON.stringify({ t: "end" });

/** What the platform's session errors mean over HTTP (their contract's `httpApiStatus`). */
const SESSION_REFUSALS: Readonly<Record<string, number>> = {
  SessionBadRequestError: 400,
  SessionUnauthorizedError: 401,
  SessionForbiddenError: 403,
  SessionNotFoundError: 404,
  SessionConflictError: 409,
};

const refusalStatusOf = (error: SealantPlatformError): number | null => {
  if (error.status !== null && error.status >= 400 && error.status < 500) return error.status;
  return SESSION_REFUSALS[error.code] ?? null;
};

type AttachRefused = { readonly ok: false; readonly status: number; readonly message: string };

/**
 * The answer for an attach the platform did not open. Its own refusal keeps its status (a
 * terminal it has not, one it will not hand over yet); anything else is a gateway failure
 * (review 4 of mend#558, P3). A WebSocket sees no status, so `status` reads the session once.
 */
const attachRefusal = (
  error: unknown,
  status: Effect.Effect<PlatformSession, SealantPlatformError>,
): Effect.Effect<AttachRefused> => {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof SealantPlatformError) {
    const refused = refusalStatusOf(error);
    if (refused !== null) return Effect.succeed({ ok: false, status: refused, message });
  }
  return Effect.match(status, {
    onSuccess: (session): AttachRefused =>
      session.status === "starting"
        ? { ok: false, status: 409, message: "the session is still starting · attach again" }
        : { ok: false, status: 502, message },
    onFailure: (read): AttachRefused => ({
      ok: false,
      status: refusalStatusOf(read) ?? 502,
      message: read.message,
    }),
  });
};

/** Typing stamps the terminal idle stop's clock at most this often; the minute's stamp covers the rest. */
const TERMINAL_TYPING_TOUCH_EVERY_MS = 10_000;

/**
 * Read one client frame. Only the session's owner types in its terminal, even while control is
 * shared (docs/adr/0013-whoever-sends-a-turn-pays.md, "Terminal sessions: only the owner types"):
 * for anyone else every frame is null, keys and resizes alike, and the output keeps streaming.
 * An unknown or malformed text frame is null too.
 */
export const ttyInputOf = (data: string | Uint8Array, typing: boolean): TtyInput | null => {
  if (!typing) return null;
  if (typeof data !== "string") return { kind: "input", data };
  let frame: unknown;
  try {
    frame = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof frame !== "object" || frame === null || !("t" in frame)) return null;
  if (
    frame.t === "resize" &&
    "cols" in frame &&
    "rows" in frame &&
    typeof frame.cols === "number" &&
    typeof frame.rows === "number"
  ) {
    return { kind: "resize", cols: frame.cols, rows: frame.rows };
  }
  // Text-frame input: native clients (Hermes) send this — binary encoding is unreliable there,
  // and the SDK encodes.
  if (frame.t === "input" && "data" in frame && typeof frame.data === "string") {
    return { kind: "input", data: frame.data };
  }
  return null;
};

/**
 * The terminal proxy (plan §8.1.F) as a DATA PLANE: one WebSocket per attach.
 * The CLI (and later the phone/web pane) reaches a session's platform PTY
 * through Mend, never the control plane directly — Mend's token is the only
 * credential a client holds. Auth happens ONCE at the upgrade, the platform
 * attachment (`session.attach`, itself one held WebSocket to the control
 * plane's held daemon connection, `Sessions.attach`) is opened ONCE, and after that a keystroke
 * is a binary frame on open sockets — no per-event auth, DB, HTTP, or
 * process spawns anywhere on the path.
 *
 * Wire protocol (mirrors the platform's `sealant.attach.v1`):
 *   server → client   text   = `{"t":"seq","sequence":"<n>"}`: the journal sequence of the next
 *                              binary frame (`ttyCursorFrame`)
 *   server → client   binary = PTY output bytes (replay from `?from=`, then live)
 *   server → client   text   = `{"t":"end"}` then close 1000 (session settled)
 *   client → server   binary = PTY input bytes
 *   client → server   text   = `{"t":"resize","cols":n,"rows":n}`
 *
 * A close without `end` (1011 when the platform's socket could not be kept open) means the output
 * was cut and the session may still run: attach again with `?from=<last sequence + 1>`.
 *
 * Any steerer may attach; only the session's owner types (`ttyInputOf`, docs/adr/0013).
 *
 * Auth: the session cookie (browser), an `Authorization` header, or `?ticket=`: an upgrade
 * ticket, single use, thirty seconds, minted for exactly this terminal (docs/adr/0004, "Upgrade
 * tickets"), because a WebSocket opened by a browser or the CLI cannot set a header. A bearer as
 * `?token=` is read only while `MEND_URL_BEARERS=accept`. Addressing stays query-param: `?process=<id>` reaches any
 * workspace process by its plural record (docs/SESSION-SERVICES.md);
 * `?session=<id>` (legacy) resolves to the session's CURRENT agent process
 * — the newest live one, else the newest ever — falling back to the row's
 * mirrored pointer for sessions that predate process rows. `&from=<seq>`
 * replays either from that journal sequence. A session whose agent ended has no terminal to get
 * into: its `?session=` attach is refused (409), so a client rejoins the open shell or resumes.
 * `?process=` still replays an ended process, read-only: it takes no keys and no resizes.
 */
export const TtyRoutes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const auth = yield* Auth;
    const connections = yield* ConnectionRegistry;
    const tickets = yield* UpgradeTicketsRepo;
    const organizations = yield* OrganizationMembersRepo;
    const urlBearers = yield* UrlBearers;
    const budgets = yield* Budgets;
    const sessions = yield* SessionsRepo;
    const sessionLifecycle = yield* SessionLifecycleRepo;
    const processes = yield* SessionProcessesRepo;
    const steering = yield* SessionSteering;
    const sealantProcesses = yield* SealantProcesses;
    const workspaces = yield* WorkspaceCaller;
    const controlEvents = yield* SessionControlEventsRepo;
    const engineTerminalActions = yield* TerminalActions;
    const terminalActions = yield* TerminalActions;

    yield* router.add("GET", "/api/tty", (request) =>
      Effect.gen(function* () {
        const url = new URL(request.url, "http://mend.local");

        // Authenticate once, before upgrading.
        const headers = new Headers(
          Object.entries(request.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(",") : v]),
        );
        // A ticket, a header or the cookie; a bearer in the URL only while MEND_URL_BEARERS allows it
        // (docs/adr/0004, "Upgrade tickets").
        const caller = yield* resolveUpgradeCaller({
          auth,
          tickets,
          organizations,
          urlBearers,
          headers,
          url,
          target: "tty",
        });
        if (!isUpgradeCaller(caller)) return caller;

        // Before anything is resolved, dialled or upgraded (docs/adr/0004, "Budgets").
        const overBudget = yield* connectionRefusal(
          budgets,
          connections,
          caller.userId,
          "terminal",
        );
        if (overBudget !== null) return overBudget;

        // Two address forms resolve to one (workspace, PTY) pair.
        const processParam = url.searchParams.get("process");
        const sessionParam = url.searchParams.get("session");
        // Whether the caller may steer the session: typing needs it (`authorizeTerminal`).
        let steer = false;
        let target: {
          readonly sealantWorkspaceId: SealantWorkspaceId;
          readonly sealantSessionId: string;
          /** The session owner: the PTY belongs to THEIR Sealant user, whoever attaches. */
          readonly ownerUserId: string | null;
          /** The session the PTY belongs to, and the process when one was named. */
          readonly sessionId: SessionId;
          readonly processId: string | null;
          readonly terminalAgentId: SessionProcessId | null;
          /** The process ended: its output replays, and it takes no keys or resizes. */
          readonly ended: boolean;
        };
        if (processParam !== null) {
          const process = yield* processes.byId(SessionProcessId.make(processParam));
          if (process === null) {
            return HttpServerResponse.text("unknown process", { status: 404 });
          }
          const owner = yield* sessions.byId(process.sessionId).pipe(Effect.option);
          if (Option.isNone(owner)) {
            return HttpServerResponse.text("unknown process", { status: 404 });
          }
          // Owners may keep watching after a visibility change; others still need steering access.
          const admitted = yield* steering.authorizeTerminal(owner.value, caller).pipe(
            Effect.map((terminal) => ({ refusal: null, steer: terminal.steer })),
            Effect.catch((error) => Effect.succeed({ refusal: error._tag, steer: false })),
          );
          if (admitted.refusal === "NotFound")
            return HttpServerResponse.text("unknown process", { status: 404 });
          if (admitted.refusal !== null) {
            return HttpServerResponse.text("forbidden", { status: 403 });
          }
          steer = admitted.steer;
          if (process.kind === "agent-protocol") {
            return HttpServerResponse.text("protocol agents use the structured conversation API", {
              status: 409,
            });
          }
          const processPtyId = process.sealantSessionId;
          if (processPtyId === null) {
            // Adopted Services forward a port; there is no PTY to attach.
            return HttpServerResponse.text("process has no platform PTY", { status: 409 });
          }
          target = {
            sealantWorkspaceId: process.sealantWorkspaceId,
            sealantSessionId: processPtyId,
            ownerUserId: owner.value.ownerUserId,
            sessionId: owner.value.id,
            processId: process.id,
            terminalAgentId: process.kind === "agent-pty" ? process.id : null,
            ended: !isLiveProcess(process),
          };
        } else if (sessionParam !== null) {
          const session = yield* sessions.byId(SessionId.make(sessionParam)).pipe(Effect.option);
          if (Option.isNone(session)) {
            return HttpServerResponse.text("unknown session", { status: 404 });
          }
          // Owners may keep watching after a visibility change; others still need steering access.
          const admitted = yield* steering.authorizeTerminal(session.value, caller).pipe(
            Effect.map((terminal) => ({ refusal: null, steer: terminal.steer })),
            Effect.catch((error) => Effect.succeed({ refusal: error._tag, steer: false })),
          );
          if (admitted.refusal === "NotFound")
            return HttpServerResponse.text("unknown session", { status: 404 });
          if (admitted.refusal !== null) {
            return HttpServerResponse.text("forbidden", { status: 403 });
          }
          steer = admitted.steer;
          const agent = currentAgentProcess(yield* processes.listForSession(session.value.id));
          if (agent?.kind === "agent-protocol") {
            return HttpServerResponse.text("protocol agents use the structured conversation API", {
              status: 409,
            });
          }
          // The agent ended: nothing in it reads keys any more, and replaying its journal would
          // only end the attach at once (SLNT-1445). Refused, so the client rejoins the shell that
          // holds the workspace open, or offers a resume.
          if (agent !== null && !isLiveProcess(agent)) {
            return HttpServerResponse.text("the session's agent has ended · no live terminal", {
              status: 409,
            });
          }
          const ownerUserId = session.value.ownerUserId;
          const resolved =
            agent !== null && agent.sealantSessionId !== null
              ? {
                  sealantWorkspaceId: agent.sealantWorkspaceId,
                  sealantSessionId: agent.sealantSessionId,
                  ownerUserId,
                  sessionId: session.value.id,
                  processId: agent.id,
                  terminalAgentId: agent.kind === "agent-pty" ? agent.id : null,
                  ended: false,
                }
              : session.value.sealantWorkspaceId !== null && session.value.sealantSessionId !== null
                ? {
                    sealantWorkspaceId: session.value.sealantWorkspaceId,
                    sealantSessionId: session.value.sealantSessionId,
                    ownerUserId,
                    sessionId: session.value.id,
                    processId: null,
                    terminalAgentId: null,
                    ended: false,
                  }
                : null;
          if (resolved === null) {
            return HttpServerResponse.text("session has no platform PTY", { status: 409 });
          }
          target = resolved;
        } else {
          return HttpServerResponse.text("missing ?process or ?session", { status: 400 });
        }
        const { sealantWorkspaceId, sealantSessionId, ownerUserId, sessionId } = target;
        const from = ttyFromOf(url.searchParams.get("from"));
        if (from === null) {
          return HttpServerResponse.text("from must be a decimal journal sequence", {
            status: 400,
          });
        }

        // Everything the platform hands over lives in this scope: the attach socket, its pump. The
        // client closing its socket ends the handler, and with it the attachment (the session
        // itself keeps running). A refusal or a slow platform answers the upgrade without one.
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const resolved = yield* Effect.gen(function* () {
              // Typing into an existing terminal is acting in its workspace (review 2 of mend#558,
              // P2-1): an owner who may no longer work there still watches, read-only, until the
              // session is stopped; their keys and resizes are dropped (review 3, P3-5).
              // Only someone who may steer the session types, and only its owner (docs/adr/0013);
              // an owner who can no longer see the project watches (review 4 of mend#558, P1).
              // An ended process takes no keys or resizes: its replay is only read (SLNT-1445).
              const typing =
                steer &&
                !target.ended &&
                caller.userId === ownerUserId &&
                (yield* workspaces.mayAct(sealantWorkspaceId).pipe(
                  Effect.as(true),
                  Effect.catch(() => Effect.succeed(false)),
                ));
              // One held socket to the platform, replaying from `from` (`Sessions.attach`). A
              // settled process addressed by `?process=` still attaches: its output, then its end.
              const attachment = yield* sealantProcesses.attachSession(
                sealantWorkspaceId,
                sealantSessionId,
                {
                  fromSequence: from,
                },
              );
              return { ok: true as const, attachment, typing };
            }).pipe(
              // Why the socket did not open: the platform answers a session it has not, or will not
              // hand over, with its status before any upgrade, and a WebSocket cannot read it. One
              // read of the session tells them apart; anything else is a gateway failure.
              Effect.catch((error) =>
                attachRefusal(
                  error,
                  sealantProcesses.sessionStatus(sealantWorkspaceId, sealantSessionId),
                ),
              ),
              // As the session's owner, after the caller was authorized above. A joined session's
              // PTY runs in another person's executor: the client asks about it as that executor's
              // creator, for an owner who may work there (`WorkspaceCaller`, alpha 2026-10-06).
              asSealantUser(ownerUserId),
              withSealantRequestPriority(
                steer && caller.userId === ownerUserId ? "interactive" : "normal",
              ),
              // Bounded, so the upgrade is answered before a client gives up on it (the CLI waits
              // 30 s): a platform slow to attach reads as that, and the session keeps running. An
              // attach still opening is interrupted, and the scope closes what it had opened.
              Effect.timeoutOrElse({
                duration: TTY_ATTACH_BOUND,
                orElse: () =>
                  Effect.succeed({
                    ok: false as const,
                    status: 504,
                    message: `the platform did not attach the terminal within ${Duration.toSeconds(TTY_ATTACH_BOUND)} s · the session keeps running · attach again`,
                  }),
              }),
            );
            if (!resolved.ok) {
              return HttpServerResponse.text(resolved.message, { status: resolved.status });
            }
            const attachment = resolved.attachment;

            const socket = yield* request.upgrade;
            const { write } = yield* socket.writer;
            // Anyone but the owner watches: output streams, their keys and resizes are dropped.
            const typing = resolved.typing;
            yield* controlEvents.record({
              sessionId,
              actorUserId: caller.userId,
              kind: typing ? "terminal-attach" : "terminal-watch",
              refId: target.processId,
            });
            // Removing the account closes this socket, and drops its input from then on (docs/adr/0003).
            const guard = yield* guardSocket(
              connections,
              caller,
              write,
              caller.stillAdmitted,
              sessionId,
              "terminal",
            );
            // Registered and checked: the socket is open, its request's span ends, and its life is
            // not that request's trace (SLNT-1404).
            yield* requestOpened(101);
            const frames = makeFrameGuard(budgets.limits.frameBytes, write);
            const agentProcessId = target.terminalAgentId;
            // The owner's terminal open on a terminal agent (SLNT-1235): once the last one
            // closes, a session taken over from a conversation goes back to being one.
            if (agentProcessId !== null && typing)
              yield* engineTerminalActions.terminalClient(agentProcessId);
            // The terminal idle stop's clock on Boat (`terminalIdleReading`): stamped on attach,
            // every minute while the client stays, on typing at most every few seconds, and when
            // it leaves. A stamp that fails is said and skipped; the next one lands.
            const touch = Effect.suspend(() => sessionLifecycle.touchTerminal(sessionId)).pipe(
              Effect.catchTag("TerminalTouchError", (error) =>
                Effect.logWarning("terminal: a terminal-activity stamp did not land").pipe(
                  Effect.annotateLogs({ sessionId, cause: String(error.cause) }),
                ),
              ),
            );
            yield* touch;
            yield* Effect.addFinalizer(() => touch);
            yield* Effect.forkScoped(
              touch.pipe(
                Effect.delay(Duration.millis(TERMINAL_CLIENT_TOUCH_EVERY_MS)),
                Effect.forever,
                logFailure("terminal: the terminal-activity stamps stopped", { sessionId }),
              ),
            );
            let touchedForTypingAt = Number.NEGATIVE_INFINITY;
            const scope = yield* Effect.scope;
            const typedTouch = Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              if (now - touchedForTypingAt < TERMINAL_TYPING_TOUCH_EVERY_MS) return;
              touchedForTypingAt = now;
              yield* Effect.forkIn(
                touch.pipe(logFailure("terminal: a typing stamp failed", { sessionId })),
                scope,
              );
            });
            const keystrokeClear =
              agentProcessId === null
                ? Effect.void
                : makeKeystrokeClear(
                    (typedAt) =>
                      terminalActions
                        .personTyped(agentProcessId, typedAt)
                        .pipe(Effect.catch(() => Effect.succeed(false))),
                    scope,
                  );
            const typed = Effect.andThen(typedTouch, keystrokeClear);

            // Each record goes out as its cursor frame, then its bytes; the session's end as
            // `end` and a clean close. A platform socket that could not be kept open closes this one
            // without `end`, so the client attaches again from the sequence after its last record.
            const pumpOutput = attachment.output.pipe(
              Stream.runForEach((chunk) =>
                write(ttyCursorFrame(chunk.sequence)).pipe(Effect.andThen(write(chunk.data))),
              ),
              Effect.matchEffect({
                onSuccess: () =>
                  write(TTY_END_FRAME).pipe(
                    Effect.andThen(write(new Socket.CloseEvent(1000, "session settled"))),
                  ),
                onFailure: () => write(new Socket.CloseEvent(1011, "terminal output was cut")),
              }),
              Effect.ignore({
                log: "Debug",
                message: "tty: the terminal's closing frames were not sent",
              }),
            );
            yield* Effect.forkScoped(
              pumpOutput.pipe(logFailure("tty: the terminal's output pump died", { sessionId })),
            );

            // Input in the order it was typed; a key for a session that ended is dropped.
            yield* forEachFrame(socket, (data) => {
              if (guard.revoked()) return Effect.void;
              const overFrame = frames.refuse(data);
              if (overFrame !== null) return overFrame;
              const input = ttyInputOf(data, typing);
              if (input?.kind === "resize")
                return Effect.ignore(attachment.resize(input.cols, input.rows), {
                  log: "Debug",
                  message: "tty: resize failed; skipped",
                });
              if (input?.kind !== "input") return Effect.void;
              const sent = Effect.ignore(attachment.write(input.data), {
                log: "Debug",
                message: "tty: write failed; skipped",
              });
              return isTyping(input.data) ? Effect.andThen(sent, typed) : sent;
            });
            return HttpServerResponse.empty();
          }),
        );
      }),
    );
  }),
).pipe(Layer.satisfiesSuccessType<never>(), Layer.satisfiesErrorType<never>());
