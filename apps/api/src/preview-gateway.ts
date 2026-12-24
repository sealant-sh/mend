import { createServer } from "node:http";
import type { Duplex } from "node:stream";

import { EventBus } from "@mend/db";
import type { PreviewId, SealantWorkspaceId } from "@mend/domain";
import { capturedServices } from "@mend/domain/captured-services";
import { asSealantUser } from "@mend/sealant";
import { type ForwardAdapter, WorkspaceCaller } from "@mend/sessions";
import { quietWhenIdle } from "@mend/telemetry";
import {
  Cause,
  Clock,
  Effect,
  Exit,
  Layer,
  Option,
  Schedule,
  Schema,
  type Scope,
  Stream,
} from "effect";

import { budgetMessage, Budgets, ceilingMessage, overCeiling } from "./budgets.ts";
import { ConnectionRegistry } from "./connections.ts";
import { makePreviewActivity } from "./preview-activity.ts";
import { type PreviewGatewayLimits, PreviewGatewayOptions } from "./preview-gateway-settings.ts";
import {
  budgetPage,
  CEILING_RETRY_SECONDS,
  type ForwardRequest,
  notDelivered,
} from "./preview-headers.ts";
import { browserOf, servePreviewRequest } from "./preview-host.ts";
import {
  type PreviewAccessEnded,
  PreviewConfig,
  PreviewIdentity,
  PreviewNoIdentity,
  PreviewNotFound,
  PreviewUnavailable,
  type PreviewViewer,
} from "./preview-identity.ts";
import { generationOf, makePreviewPools, type PreviewEntry } from "./preview-pools.ts";
import {
  declaredLength,
  destroyDownstream,
  type Downstream,
  type Exchange,
  exchangeOf,
  relay,
  respond,
} from "./preview-relay.ts";
import {
  answer,
  gatewayPage,
  opensStartingPage,
  type PreviewAnswer,
  refusalAnswer,
} from "./preview-requests.ts";
import { cookiePolicyOf, reachedPreviewOrigin, type PreviewRouting } from "./preview-routing.ts";
import { makeStartWaves, routeOf, type WaveOutcome } from "./preview-start-wave.ts";
import { startingPage } from "./preview-starting-page.ts";
import { PreviewTargets } from "./preview-targets.ts";
import { addressWindowWait } from "./request-budgets.ts";

export class PreviewListenFailed extends Schema.TaggedError<PreviewListenFailed>()(
  "PreviewListenFailed",
  { address: Schema.String, message: Schema.String },
) {}

const REFRESH_EVERY = "1 second";
const LENDING_SWEEP_EVERY = "50 seconds";

const LIMIT_WORDS = {
  perPreview: "open requests for one preview",
  gateway: "open requests across previews",
  forwards: "open forwards across previews",
  admitting: "requests being admitted across previews",
  waiting: "requests waiting for a forward across previews",
} as const satisfies Record<keyof PreviewGatewayLimits, string>;

const NOT_FOUND = refusalAnswer(new PreviewNotFound());
const UNAVAILABLE = refusalAnswer(new PreviewUnavailable({ operation: "admit" }));
const ACCESS_ENDED = refusalAnswer(
  new PreviewNoIdentity({ reason: "membership-ended", previewId: null }),
);
const statusAnswer = (state: "starting" | "ready" | "failed", line: string) =>
  answer(200, JSON.stringify({ state, line }), {
    "content-type": "application/json; charset=utf-8",
    "x-robots-tag": "noindex",
    "cache-control": "no-store, private",
  });

const FAILED = answer(500, "The preview gateway could not answer this request.");
const PIPELINED = answer(400, "Bad request.", { connection: "close" });
const TLS_ASK_PATH = "/__mend/tls-ask";
const INTERNAL_TLS_ASK_HOSTS = new Set(["mend", "127.0.0.1", "localhost", "[::1]"]);

const isInternalTlsAskRequest = (
  request: Extract<Downstream, { readonly kind: "http" }>["request"],
): URL | null => {
  const url = URL.parse(request.url ?? "", "http://mend");
  if (url === null || url.pathname !== TLS_ASK_PATH) return null;
  if (
    request.headers["x-forwarded-for"] !== undefined ||
    request.headers["x-forwarded-host"] !== undefined ||
    request.headers["forwarded"] !== undefined
  ) {
    return null;
  }
  const rawHost = request.headers.host;
  if (typeof rawHost !== "string" || rawHost.trim() === "") return null;
  const host = rawHost.trim().toLowerCase().replace(/:\d+$/, "");
  return INTERNAL_TLS_ASK_HOSTS.has(host) ? url : null;
};

const ceilingPage = (limits: PreviewGatewayLimits, name: keyof PreviewGatewayLimits) =>
  budgetPage(ceilingMessage(limits[name], LIMIT_WORDS[name]), CEILING_RETRY_SECONDS);

const logged = (message: string, cause: Cause.Cause<unknown>) =>
  Effect.logError(message).pipe(Effect.annotateLogs({ cause: Cause.pretty(cause) }));

const ignoreNotRunning = () => undefined;

const once = (release: () => void) => {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    release();
  };
};

export interface ListeningServer {
  readonly listen: (port: number, host: string, listening: () => void) => unknown;
  readonly close: (closed?: (error?: Error) => void) => unknown;
  readonly once: (event: "error", failed: (error: Error) => void) => unknown;
  readonly removeListener: (event: "error", failed: (error: Error) => void) => unknown;
}

export const listening = (
  server: ListeningServer,
  address: { readonly bind: string; readonly port: number },
): Effect.Effect<void, PreviewListenFailed, Scope.Scope> =>
  Effect.andThen(
    Effect.addFinalizer(() => Effect.sync(() => server.close(ignoreNotRunning))),
    Effect.callback<void, PreviewListenFailed>((resume) => {
      const failed = (error: Error) =>
        resume(
          Effect.fail(
            new PreviewListenFailed({
              address: `${address.bind}:${address.port}`,
              message: error.message,
            }),
          ),
        );
      server.once("error", failed);
      server.listen(address.port, address.bind, () => {
        server.removeListener("error", failed);
        resume(Effect.void);
      });
      return Effect.sync(() => {
        server.removeListener("error", failed);
        server.close(ignoreNotRunning);
      });
    }),
  );

const bump = <K>(counts: Map<K, number>, key: K, by: number) => {
  const next = (counts.get(key) ?? 0) + by;
  if (next <= 0) counts.delete(key);
  else counts.set(key, next);
};

const reply = (exchange: Exchange, page: PreviewAnswer): Effect.Effect<undefined> =>
  Effect.sync(() => {
    respond(exchange, page);
    return undefined;
  });

const makeOccupancy = () => {
  const byPreview = new Map<PreviewId, number>();
  const byViewer = new Map<string, number>();
  let total = 0;
  return {
    occupy: (previewId: PreviewId, viewerId: string) => {
      bump(byPreview, previewId, 1);
      bump(byViewer, viewerId, 1);
      total += 1;
      return once(() => {
        bump(byPreview, previewId, -1);
        bump(byViewer, viewerId, -1);
        total -= 1;
      });
    },
    total: () => total,
    ofPreview: (previewId: PreviewId) => byPreview.get(previewId) ?? 0,
    ofViewer: (viewerId: string) => byViewer.get(viewerId) ?? 0,
  };
};

export const PreviewGatewayLayer: Layer.Layer<
  never,
  PreviewListenFailed,
  | PreviewGatewayOptions
  | PreviewIdentity
  | PreviewConfig
  | PreviewTargets
  | WorkspaceCaller
  | ForwardAdapter
  | EventBus
  | Budgets
  | ConnectionRegistry
> = Layer.effectDiscard(
  Effect.gen(function* () {
    const settings = yield* PreviewGatewayOptions;
    const targets = yield* PreviewTargets;
    const caller = yield* WorkspaceCaller;
    const budgets = yield* Budgets;
    const connections = yield* ConnectionRegistry;
    const bus = yield* EventBus;
    const clock = yield* Clock.Clock;
    const identity = yield* PreviewIdentity;
    const run = Effect.runCallbackWith(yield* capturedServices<PreviewIdentity | PreviewConfig>());
    const { appUrl, routing: previewRouting } = yield* PreviewConfig;
    const backOf = (preview: PreviewViewer["preview"]) =>
      `${appUrl}/projects/${encodeURIComponent(preview.projectId)}`;
    const pools = yield* makePreviewPools(settings.limits.forwards, identity.canViewProject);
    const waves = yield* makeStartWaves(settings.startHoldMs);
    const activity = yield* makePreviewActivity(settings.idleMs, pools.closePreview);
    const { limits } = settings;
    const occupancy = makeOccupancy();

    /** Sockets Node stops tracking once it hands them over: upgrades and CONNECTs. */
    const rawSockets = new Set<Duplex>();
    const busy = new WeakSet<object>();
    let admitting = 0;
    let admitted = 0;
    let closing = false;

    const ceilingFor = (previewId: PreviewId, viewerId: string): PreviewAnswer | null => {
      const account = budgets.limits.accountPreviewConnections;
      if (overCeiling(occupancy.ofViewer(viewerId), account)) {
        return budgetPage(
          budgetMessage("accountPreviewConnections", account),
          CEILING_RETRY_SECONDS,
        );
      }
      if (overCeiling(occupancy.ofPreview(previewId), limits.perPreview)) {
        return ceilingPage(limits, "perPreview");
      }
      if (overCeiling(occupancy.total(), limits.gateway)) return ceilingPage(limits, "gateway");
      if (overCeiling(admitted - occupancy.total(), limits.waiting)) {
        return ceilingPage(limits, "waiting");
      }
      return null;
    };

    /**
     * Whether the viewer may act in the workspace. Only the platform's typed refusal or failure
     * reads as no, and the viewer is shown not found; a defect is a bug and fails the request.
     */
    const lent = (viewerId: string, workspaceId: SealantWorkspaceId) =>
      asSealantUser(viewerId)(caller.mayAct(workspaceId)).pipe(
        Effect.match({ onFailure: () => false, onSuccess: () => true }),
      );

    /**
     * Read-only server preview attempts are authorized by `PreviewIdentity` on `preview.projectId`
     * (never by `agent_sessions` lending); live workspace attempts require `WorkspaceCaller.mayAct`.
     */
    const mayViewAttempt = (
      viewerId: string,
      attempt: {
        readonly workspaceId: SealantWorkspaceId;
        readonly serverPreview?: unknown;
      },
    ) =>
      attempt.serverPreview !== undefined
        ? Effect.succeed(true)
        : lent(viewerId, attempt.workspaceId);

    const readResolution = (id: PreviewId) =>
      targets.snapshot(id).pipe(
        Effect.map(Option.some),
        Effect.catchTag("PreviewReadError", (error) =>
          logged("preview gateway: a binding could not be read", Cause.fail(error)).pipe(
            Effect.as(Option.none()),
          ),
        ),
      );

    const boundOrStarted = (
      entry: PreviewEntry,
      preview: PreviewViewer["preview"],
      viewerId: string,
      response: "wait" | "page" | "status",
    ): Effect.Effect<WaveOutcome> =>
      Effect.gen(function* () {
        const cached = entry.resolution();
        if (cached?._tag === "Bound") {
          const stopped = yield* targets.resourceStopOf(cached.attempt.attemptId);
          if (stopped !== null)
            return {
              _tag: "Refused",
              answer: gatewayPage(
                503,
                notDelivered(preview.serviceName, `@${stopped.name} stopped by ${stopped.by}`),
                backOf(preview),
              ),
            };
          return { _tag: "Bound", resolution: cached };
        }
        const read = yield* readResolution(preview.id);
        if (Option.isNone(read)) return { _tag: "Refused", answer: UNAVAILABLE };
        entry.remember(read.value);
        const route = routeOf(preview.serviceName, read.value, backOf(preview));
        if (route._tag === "Bound") {
          const stopped = yield* targets.resourceStopOf(route.resolution.attempt.attemptId);
          if (stopped !== null)
            return {
              _tag: "Refused",
              answer: gatewayPage(
                503,
                notDelivered(preview.serviceName, `@${stopped.name} stopped by ${stopped.by}`),
                backOf(preview),
              ),
            };
        }
        if (route._tag !== "Start") return route;
        if (route.workspaceId !== null && !(yield* lent(viewerId, route.workspaceId))) {
          return { _tag: "Refused", answer: NOT_FOUND };
        }
        const release = occupancy.occupy(preview.id, viewerId);
        const outcome = yield* waves[response === "wait" ? "join" : "poll"](
          { id: preview.id, serviceName: preview.serviceName, back: backOf(preview) },
          route.from,
          viewerId,
        ).pipe(Effect.ensuring(Effect.sync(release)));
        if (outcome === null) {
          const phase =
            read.value?._tag === "Starting"
              ? read.value.attemptId === null
                ? "setup"
                : "server"
              : "starting";
          const line = `preview · ${preview.serviceName} · ${phase}`;
          return {
            _tag: "Refused",
            answer:
              response === "status"
                ? statusAnswer("starting", line)
                : startingPage(line, backOf(preview)),
          };
        }
        if (outcome._tag === "Bound") entry.remember(outcome.resolution);
        return outcome;
      });

    const serveAdmitted = (
      exchange: Exchange,
      admittedViewer: PreviewViewer,
      routing: PreviewRouting,
      endAdmission: () => void,
    ): Effect.Effect<undefined, never, Scope.Scope> =>
      Effect.gen(function* () {
        endAdmission();
        const { viewer, preview, origin } = admittedViewer;
        const viewerId = viewer.userId;
        const cap = settings.bodyCap;
        const declared = declaredLength(exchange.head);
        if (cap._tag === "Capped" && declared !== null && declared > cap.bytes) {
          const fact = `the request body is over ${cap.bytes} bytes`;
          return yield* reply(exchange, gatewayPage(413, notDelivered(preview.serviceName, fact)));
        }
        const ceiling = ceilingFor(preview.id, viewerId);
        if (ceiling !== null) return yield* reply(exchange, ceiling);
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            admitted += 1;
          }),
          () =>
            Effect.sync(() => {
              admitted -= 1;
            }),
        );
        yield* connections.register(
          {
            userId: viewerId,
            credential: admittedViewer.credential,
            organizationId: viewer.organizationId,
          },
          Effect.sync(() => destroyDownstream(exchange.downstream)),
          undefined,
          "preview",
        );
        const releaseActivity = yield* activity.enter(preview.id);
        const entry = yield* pools.enter(preview);
        const status = URL.parse(exchange.head.target, origin)?.pathname === "/__mend/status";
        const outcome = yield* boundOrStarted(
          entry,
          preview,
          viewerId,
          status ? "status" : opensStartingPage(browserOf(exchange.head)) ? "page" : "wait",
        );
        if (
          status &&
          outcome._tag === "Bound" &&
          !(yield* mayViewAttempt(viewerId, outcome.resolution.attempt))
        )
          return yield* reply(exchange, NOT_FOUND);
        if (status)
          return yield* reply(
            exchange,
            outcome._tag === "Bound"
              ? statusAnswer("ready", `preview · ${preview.serviceName} · ready`)
              : outcome.answer.headers["content-type"] === "application/json; charset=utf-8"
                ? outcome.answer
                : statusAnswer("failed", outcome.answer.message ?? "Preview is unavailable."),
          );
        if (outcome._tag === "Refused") return yield* reply(exchange, outcome.answer);
        const generation = generationOf(outcome.resolution);
        if (!(yield* mayViewAttempt(viewerId, generation.attempt))) {
          entry.closeViewerPool(generation, viewerId);
          return yield* reply(exchange, NOT_FOUND);
        }
        // Readiness probes use the adapter directly; unfurlers never count as people visiting.
        const userAgent = exchange.downstream.request.headers["user-agent"] ?? "";
        const recordActivity = once(() => {
          if (exchange.downstream.kind === "http" && !/Slackbot|Slack-ImgProxy/i.test(userAgent))
            activity.admitted(preview.id);
        });
        const lease = yield* entry.lease(generation, viewerId, viewer.organizationId);
        const forward: ForwardRequest = {
          origin,
          port: generation.attempt.port,
          host: generation.attempt.host,
          cookies: cookiePolicyOf(routing, preview),
          upgrade: exchange.downstream.kind === "raw",
        };
        if (exchange.downstream.kind === "raw") releaseActivity();
        return yield* relay(
          exchange,
          {
            serviceName: preview.serviceName,
            forward,
            lease,
            holdsForward: () => occupancy.occupy(preview.id, viewerId),
            admitted: recordActivity,
          },
          settings,
        );
      });

    const settle = (
      exchange: Exchange,
      exit: Exit.Exit<PreviewAnswer | null, PreviewAccessEnded>,
    ): void => {
      if (Exit.isSuccess(exit)) {
        if (exit.value !== null) respond(exchange, exit.value);
        else if (!exchange.committed) destroyDownstream(exchange.downstream);
        return;
      }
      if (exchange.committed || Cause.hasInterruptsOnly(exit.cause)) {
        return destroyDownstream(exchange.downstream);
      }
      const ended = Exit.findErrorOption(exit);
      if (Option.isNone(ended)) return respond(exchange, FAILED);
      respond(exchange, ended.value.reason === "access-ended" ? ACCESS_ENDED : UNAVAILABLE);
    };

    const refusedAtTheDoor = (downstream: Downstream): PreviewAnswer | null => {
      const forwarded = downstream.request.headers["x-forwarded-for"];
      const wait = addressWindowWait(
        budgets.previewAddresses,
        budgets.limits.addressPreviewRequestsPerMinute,
        {
          socket: downstream.request.socket.remoteAddress,
          forwardedFor: Array.isArray(forwarded) ? forwarded.join(", ") : forwarded,
          trustedProxies: settings.trustedProxies,
        },
        clock.currentTimeMillisUnsafe(),
      );
      if (wait !== null) {
        const limit = budgets.limits.addressPreviewRequestsPerMinute;
        return budgetPage(budgetMessage("addressPreviewRequestsPerMinute", limit), wait);
      }
      return overCeiling(admitting, limits.admitting) ? ceilingPage(limits, "admitting") : null;
    };

    const accept = (downstream: Downstream): void => {
      if (closing) return destroyDownstream(downstream);
      if (downstream.kind === "http") {
        const socket = downstream.request.socket;
        if (busy.has(socket)) {
          downstream.response.writeHead(PIPELINED.status, PIPELINED.headers);
          downstream.response.end(PIPELINED.body);
          return;
        }
        busy.add(socket);
        downstream.response.once("close", () => busy.delete(socket));
        const tlsAskUrl = isInternalTlsAskRequest(downstream.request);
        if (tlsAskUrl !== null) {
          const replyAsk = (status: number, body: string) => {
            if (downstream.response.writableEnded) return;
            downstream.response.writeHead(status, {
              "content-type": "text/plain; charset=utf-8",
              "cache-control": "no-store",
            });
            downstream.response.end(body);
          };
          if (downstream.request.method !== "GET") {
            replyAsk(405, "Method not allowed.");
            return;
          }
          const domain = tlsAskUrl.searchParams.get("domain")?.trim().toLowerCase() ?? "";
          if (
            domain === "" ||
            domain.includes(":") ||
            previewRouting?.mode !== "domain-https" ||
            identity.hasKeptPreview === undefined
          ) {
            replyAsk(403, "denied");
            return;
          }
          const authority =
            previewRouting.port === 443 ? domain : `${domain}:${previewRouting.port}`;
          const origin = reachedPreviewOrigin(previewRouting, authority);
          if (origin === null) {
            replyAsk(403, "denied");
            return;
          }
          let askSettled = false;
          const interruptAsk = run(identity.hasKeptPreview(origin), {
            onExit: (exit) => {
              askSettled = true;
              if (Exit.isSuccess(exit) && exit.value) replyAsk(200, "ok");
              else replyAsk(403, "denied");
            },
          });
          downstream.response.once("close", () => {
            if (!askSettled) interruptAsk();
          });
          return;
        }
      } else {
        rawSockets.add(downstream.socket);
        downstream.socket.on("error", () => downstream.socket.destroy());
        downstream.socket.once("close", () => rawSockets.delete(downstream.socket));
      }
      const exchange = exchangeOf(downstream, settings.frameAncestors);
      const refused = refusedAtTheDoor(downstream);
      if (refused !== null) return respond(exchange, refused);
      admitting += 1;
      const endAdmission = once(() => {
        admitting -= 1;
      });
      let settled = false;
      const interrupt = run(
        servePreviewRequest(exchange.head, (viewer, routing) =>
          serveAdmitted(exchange, viewer, routing, endAdmission),
        ).pipe(
          Effect.tapCause((cause) =>
            Cause.hasDies(cause) ? logged("preview gateway: a request failed", cause) : Effect.void,
          ),
        ),
        {
          onExit: (exit) => {
            settled = true;
            endAdmission();
            settle(exchange, exit);
          },
        },
      );
      const closed = downstream.kind === "http" ? downstream.response : downstream.socket;
      closed.once("close", () => {
        if (!settled) interrupt();
      });
    };

    const supervised = (what: string, effect: Effect.Effect<void>) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : logged(what, cause),
        ),
      );

    const server = createServer({
      // A held upload, then its delivery, outlives Node's default of 300 s.
      requestTimeout: 0,
      headersTimeout: 10_000,
      keepAliveTimeout: 5_000,
      maxHeaderSize: 16 * 1024,
      highWaterMark: 64 * 1024,
    });
    server.timeout = 0;
    server.maxHeadersCount = 64;
    server.on("request", (request, response) =>
      accept({ kind: "http", request, response, expectsContinue: false }),
    );
    server.on("checkContinue", (request, response) =>
      accept({ kind: "http", request, response, expectsContinue: true }),
    );
    server.on("upgrade", (request, socket, head) => accept({ kind: "raw", request, socket, head }));
    // Node emits CONNECT apart from `request`.
    server.on("connect", (request, socket, head) => accept({ kind: "raw", request, socket, head }));
    server.on("clientError", (_error, socket) => {
      if (socket.writable && !busy.has(socket)) {
        socket.write("HTTP/1.1 400 Bad Request\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
      }
      socket.destroy();
    });

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        closing = true;
        server.closeAllConnections();
        pools.closeAll();
        for (const socket of rawSockets) socket.destroy();
      }),
    );
    yield* listening(server, settings);
    server.on("error", (error) =>
      run(
        Effect.logError("preview gateway: the listener failed").pipe(
          Effect.annotateLogs({ error: error.message }),
        ),
      ),
    );

    yield* supervised("preview gateway: idle sweep failed", activity.sweep).pipe(
      Effect.repeat(Schedule.spaced("10 seconds")),
      // A pass that changes nothing leaves no trace (SLNT-1404).
      quietWhenIdle,
      Effect.forkScoped,
    );
    const subscription = yield* bus.subscribe;
    yield* Stream.fromSubscription(subscription).pipe(
      Stream.runForEach((signal) =>
        supervised("preview gateway: a refresh failed", pools.onSignal(signal)),
      ),
      quietWhenIdle,
      Effect.forkScoped,
    );
    yield* supervised("preview gateway: a refresh failed", pools.refreshAll).pipe(
      Effect.repeat(Schedule.spaced(REFRESH_EVERY)),
      quietWhenIdle,
      Effect.forkScoped,
    );
    yield* supervised("preview gateway: a lending sweep failed", pools.recheckAllLending).pipe(
      Effect.repeat(Schedule.spaced(LENDING_SWEEP_EVERY)),
      quietWhenIdle,
      Effect.forkScoped,
    );
    yield* Effect.logInfo("preview gateway listening").pipe(
      Effect.annotateLogs({ bind: settings.bind, port: settings.port }),
    );
  }),
);
