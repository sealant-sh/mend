import type { MendOpened, MendResync, MendResyncReason } from "@mend/api-contracts/events";
import { Auth, bearsEmbedGrant } from "@mend/auth";
import {
  ProjectsRepo,
  OrganizationMembersRepo,
  type MendPointer,
  type SignIn,
  EventBus,
  type BusSignal,
  type EmbedScope,
  SessionEmbedsRepo,
} from "@mend/db";
import { ProjectId } from "@mend/domain";
import { embedGrantOf } from "@mend/network/embed-credential";
import { currentOrigin, inOwnTrace, traced, untraced } from "@mend/telemetry";
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Option,
  Redacted,
  Ref,
  Schedule,
  Stream,
  Layer,
} from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";

import { ProjectAccess, signInOf } from "../access.ts";
import { Budgets } from "../budgets.ts";
import { ConnectionRegistry } from "../connections.ts";
import { embedAdmits, EmbedWatch } from "../embed-watch.ts";
import { connectionRefusal } from "../socket-budgets.ts";
import { sseComment, sseFrame, sseResponse } from "./sse.ts";

const resyncData = (reason: MendResyncReason) =>
  JSON.stringify({ type: "resync", reason } satisfies MendResync);

const OPENED_DATA = JSON.stringify({ type: "opened" } satisfies MendOpened);

/**
 * What a stream hears: the bus, its own heartbeat, its own opening, and what a sign-in removal on
 * the bus turned out to mean for its own sign-in: gone (`signed-out`, sent as `payload`), or
 * replaced in the same browser by a password change (`renewed`).
 */
type StreamSignal =
  | BusSignal
  | { readonly kind: "tick" }
  | { readonly kind: "subscribed" }
  | { readonly kind: "opened" }
  | { readonly kind: "signed-out"; readonly payload: string }
  | { readonly kind: "renewed" };

/** What a stream sends: a numbered frame of `data`, or a comment. */
type Outgoing = { readonly data: string } | { readonly comment: string };

/** Which part of the caller's view an event belongs to (docs/adr/0003-organizations-and-tenancy.md). */
export type EventAudience =
  | { readonly kind: "project"; readonly projectId: string }
  | { readonly kind: "organization"; readonly organizationId: string }
  | { readonly kind: "user"; readonly userId: string }
  | { readonly kind: "member"; readonly userId: string; readonly organizationId: string }
  | { readonly kind: "operator" };

export const audienceOf = (event: MendPointer): EventAudience => {
  switch (event.type) {
    case "project":
    case "session":
    case "session-progress":
    case "session-process":
    case "agent-conversation":
    case "worktree":
    case "worktree-capture":
    case "session-change":
    case "review-comment":
    case "shared-control-off":
    case "screen":
    case "executor-call":
    case "conversation-wait":
    case "hot-workspaces":
      return { kind: "project", projectId: event.projectId };
    case "organization":
    case "boat-key":
      return { kind: "organization", organizationId: event.organizationId };
    case "user":
      return event.organizationId === undefined
        ? { kind: "user", userId: event.userId }
        : { kind: "member", userId: event.userId, organizationId: event.organizationId };
    case "sign-in-organization":
    case "adoption":
    case "queued-session":
      return { kind: "user", userId: event.userId };
    case "issue":
    case "run":
    case "run-progress":
    case "brief":
    case "brief-comment":
      // The retired queue has no project to scope by; it is the operator's.
      return { kind: "operator" };
  }
};

/** What one stream may deliver, refreshed when membership or visibility can have moved. */
export interface EventView {
  readonly userId: string;
  readonly organizationId: string | null;
  /** Present on the account feed, including memberships with no projects yet. */
  readonly organizationIds?: ReadonlySet<string>;
  readonly projectIds: ReadonlySet<string>;
  readonly operator: boolean;
}

const belongsTo = (view: EventView, id: string) =>
  view.organizationIds?.has(id) ?? view.organizationId === id;

export const admits = (view: EventView, audience: EventAudience): boolean => {
  switch (audience.kind) {
    case "project":
      return view.projectIds.has(audience.projectId);
    case "organization":
      return belongsTo(view, audience.organizationId);
    case "user":
      return view.userId === audience.userId;
    case "member":
      return view.userId === audience.userId && belongsTo(view, audience.organizationId);
    case "operator":
      return view.operator;
  }
};

/** How often a stream re-reads its view even without a membership or visibility event. */
const VIEW_REFRESH = "25 seconds";

/** How long a revoked stream stays open for the `access` event that says why it ends. */
const REVOKED_GRACE = "1 second";

/**
 * Live updates over SSE (docs/archive/ARCHITECTURE.md §4): pointer events from the shared event
 * bus, filtered to what the caller can see (docs/adr/0003). The caller's view is re-read when a
 * `project` event concerns their organization, when an `organization` event concerns them
 * (including joining one), after a `resync`, and on every heartbeat, so a pointer the sliding bus
 * buffer dropped cannot keep a project visible for long. A `project` event is delivered when the
 * project was visible before or after the refresh, so a client also learns that something left its
 * view. Clients re-read state through the API on receipt; the comment heartbeat keeps proxies from
 * closing the idle connection.
 *
 * Every frame has an `id:`, counting from 1 on each stream. Nothing is replayed: a stream opened
 * with `Last-Event-ID` starts with `resync` (`subscribed`), and a `resync` says when the bus lost
 * its listen connection, got it back, or dropped pointers this stream was too slow to take
 * (`lagged`, seen as a gap in the bus's own numbering). A first connection gets no opening
 * `resync`: every client reads what it shows as it connects, and the clients written before
 * this read any `resync` as "read everything again".
 */
export const EventsRoutes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const auth = yield* Auth;
    const bus = yield* EventBus;
    const access = yield* ProjectAccess;
    const projects = yield* ProjectsRepo;
    const organizations = yield* OrganizationMembersRepo;
    const connections = yield* ConnectionRegistry;
    const budgets = yield* Budgets;
    const embeds = yield* SessionEmbedsRepo;
    const embedWatch = yield* EmbedWatch;

    /**
     * An embed grant's stream (docs/adr/0031): the pointers of its session, its worktree and its
     * project, and nothing else. It is held under `EmbedWatch`, so signing out, revoking the
     * minting device or key, the grant's deadline or losing sight of the project closes it, and
     * registered like any stream, so removing the member closes it at once.
     */
    const embedStream = (scope: EmbedScope) =>
      Effect.gen(function* () {
        const subject = { userId: scope.userId, credential: scope.credential };
        const overBudget = yield* connectionRefusal(
          budgets,
          connections,
          scope.userId,
          "event-stream",
        );
        if (overBudget !== null) return overBudget;
        const admitted = yield* embedWatch.admit(scope).pipe(Effect.option);
        if (Option.isNone(admitted)) return HttpServerResponse.empty({ status: 401 });
        const ended = yield* Deferred.make<void>();
        const end = Deferred.succeed(ended, undefined).pipe(Effect.asVoid);
        const events = Stream.unwrap(
          Effect.gen(function* () {
            yield* connections.register(
              { ...subject, organizationId: admitted.value.organizationId },
              end,
              undefined,
              "event-stream",
            );
            // The grant's deadline ends the stream at that instant, not at the next sweep.
            const left = scope.expiresAt.getTime() - (yield* Clock.currentTimeMillis);
            yield* Effect.sleep(Duration.millis(Math.max(0, left))).pipe(
              Effect.andThen(end),
              Effect.tapCause((cause) =>
                Cause.hasDies(cause)
                  ? Effect.logError("events: an embed grant's deadline timer failed").pipe(
                      Effect.annotateLogs({ cause: Cause.pretty(cause) }),
                    )
                  : Effect.void,
              ),
              Effect.forkScoped,
            );
            // Held for the stream's life: a recheck that refuses the grant ends the stream. A
            // refusal is the expected end; anything else is logged before it ends the stream too.
            yield* embedWatch
              .hold(scope, () => Effect.never)
              .pipe(
                Effect.tapCause((cause) =>
                  Cause.hasDies(cause)
                    ? Effect.logError("events: an embed grant's stream watch failed").pipe(
                        Effect.annotateLogs({ cause: Cause.pretty(cause) }),
                      )
                    : Effect.void,
                ),
                Effect.ignore,
                Effect.ensuring(end),
                Effect.forkScoped,
              );
            const subscription = yield* bus.subscribe;
            return Stream.concat(
              Stream.succeed({ kind: "opened" } as const),
              Stream.fromSubscription(subscription),
            );
          }),
        );
        const ticks = Stream.fromSchedule(Schedule.spaced(VIEW_REFRESH)).pipe(
          Stream.map(() => ({ kind: "tick" as const })),
        );
        return sseResponse(
          Stream.merge(events, ticks).pipe(
            Stream.interruptWhen(Deferred.await(ended)),
            Stream.map((signal): ReadonlyArray<Outgoing> => {
              if (signal.kind === "tick") return [{ comment: "ping" }];
              if (signal.kind === "opened") return [{ data: OPENED_DATA }];
              if (signal.kind === "resync") return [{ data: resyncData(signal.reason) }];
              return embedAdmits(scope, signal.event) ? [{ data: signal.payload }] : [];
            }),
            Stream.flattenIterable,
            Stream.mapAccum(
              () => 0,
              (sent, outgoing): readonly [number, ReadonlyArray<string>] =>
                "comment" in outgoing
                  ? [sent, [sseComment(outgoing.comment)]]
                  : [sent + 1, [sseFrame(String(sent + 1), outgoing.data)]],
            ),
          ),
        );
      });

    const viewOf = (signIn: SignIn) =>
      Effect.gen(function* () {
        const account = signIn.projectScope === "account";
        const viewer = account ? null : yield* access.viewerOf(signIn);
        const held = account ? yield* organizations.memberships(signIn.userId) : [];
        const visible = yield* access.visibleProjectsOf(signIn);
        const view: EventView = {
          userId: signIn.userId,
          organizationId: viewer?.organizationId ?? null,
          ...(account
            ? { organizationIds: new Set(held.map(({ organization }) => organization.id)) }
            : {}),
          projectIds: new Set<string>(visible.map((project) => project.id)),
          operator: yield* access.isOperator(signIn.userId),
        };
        return view;
      });

    /** Whether a `project` event can change this view: its project is visible or in their organization. */
    const concerns = (view: EventView, projectId: string) =>
      Effect.gen(function* () {
        if (view.projectIds.has(projectId)) return true;
        if (view.organizationId === null && view.organizationIds === undefined) return false;
        const row = yield* projects
          .byId(ProjectId.make(projectId))
          .pipe(Effect.catchTag("ProjectNotFoundError", () => Effect.succeed(null)));
        return row !== null && belongsTo(view, row.organizationId);
      });

    yield* router.add("GET", "/api/events", (request) =>
      Effect.gen(function* () {
        const headers = new Headers(Object.entries(request.headers));
        // A grant is resolved before any cookie, and opens only its own narrow stream.
        if (bearsEmbedGrant(headers)) {
          // Strict: an attempt that is not exactly `Bearer meg_…` answers 401, never the cookie.
          const grant = embedGrantOf(request.headers["authorization"]);
          const caller =
            grant === null ? null : yield* embeds.resolve(Redacted.make(grant)).pipe(Effect.orDie);
          if (caller === null) return HttpServerResponse.empty({ status: 401 });
          return yield* embedStream(caller.scope);
        }
        const session = yield* auth.getSession(headers);
        if (Option.isNone(session)) return HttpServerResponse.empty({ status: 401 });
        const userId = session.value.user.id;
        const signIn = signInOf(session.value);
        // One account holds a bounded number of streams; a refused one subscribes to nothing.
        const overBudget = yield* connectionRefusal(budgets, connections, userId, "event-stream");
        if (overBudget !== null) return overBudget;
        const initial = yield* viewOf(signIn);
        const resuming = request.headers["last-event-id"] !== undefined;
        const view = yield* Ref.make(initial);
        // The stream lives for hours, and its request's span ends once its headers go out
        // (SLNT-1404). What the stream does after is not that request: a refresh an event asked
        // for is a trace of its own, linked to the request that opened the stream. Deciding which
        // frames to send, and the heartbeat's refresh every 25 seconds, are untraced: one per bus
        // event, and one per open stream every 25 seconds.
        const origin = yield* currentOrigin;
        const reread = Effect.gen(function* () {
          const next = yield* viewOf(signIn);
          yield* Ref.set(view, next);
          return next;
        });
        const refresh = reread.pipe(inOwnTrace("mend.page.refresh_view", { origin }), traced);

        /**
         * A sign-in removal of this account, judged against this stream's own sign-in, the one its
         * request proved: while it stands, the signal passes on and nothing is sent for it. Gone,
         * the stream ends, quietly when a password change in this browser replaced it (the page
         * opens its stream again on the new one), else saying `sign-ins` so the page goes to
         * sign-in (SLNT-1644).
         */
        const judgeSignIn = (signal: StreamSignal) =>
          Effect.gen(function* () {
            if (signal.kind !== "event") return signal;
            const event = signal.event;
            if (event.type !== "user" || event.facet !== "sign-ins" || event.userId !== userId) {
              return signal;
            }
            if (Option.isSome(yield* auth.getSession(headers))) return signal;
            if (signIn.credential !== null && event.renewed === signIn.credential) {
              return { kind: "renewed" } as const;
            }
            const signedOut: MendPointer = { type: "user", userId, facet: "sign-ins" };
            return { kind: "signed-out", payload: JSON.stringify(signedOut) } as const;
          });

        const ends = (signal: StreamSignal) =>
          Effect.gen(function* () {
            if (signal.kind === "signed-out" || signal.kind === "renewed") return true;
            if (signal.kind !== "event") return false;
            const event = signal.event;
            if (event.type === "sign-in-organization") {
              return signIn.credential !== null && event.credential === signIn.credential;
            }
            if (event.type !== "user" || event.facet !== "access" || event.userId !== userId) {
              return false;
            }
            return (
              event.organizationId === undefined ||
              event.organizationId === (yield* Ref.get(view)).organizationId
            );
          });

        // Removing the account ends the stream; the client's reconnect is then refused.
        const revoked = yield* Deferred.make<void>();

        // The bus's number of the last signal heard: one skipped is one the sliding buffer dropped.
        const heard = yield* Ref.make<number | null>(null);
        const lagged = (signal: BusSignal) =>
          Ref.modify(
            heard,
            (last) => [last !== null && signal.seq > last + 1, signal.seq] as const,
          );

        /**
         * What this caller may see of one signal: nothing, a heartbeat or a frame, after a
         * `lagged` resync when the bus dropped signals this stream had not taken.
         */
        const outgoingFor = (signal: StreamSignal) =>
          Effect.gen(function* () {
            const behind =
              (signal.kind === "event" || signal.kind === "resync") &&
              (yield* lagged(signal)) &&
              !(yield* Deferred.isDone(revoked));
            if (behind) yield* refresh;
            const frame = yield* frameFor(signal);
            const sent: ReadonlyArray<Outgoing> = frame === null ? [] : [frame];
            return behind ? [{ data: resyncData("lagged") }, ...sent] : sent;
          });

        /** The frame for one signal, or null when this caller must not see it. */
        const frameFor = (signal: StreamSignal) =>
          Effect.gen(function* () {
            // A revoked stream says nothing more but why it ended.
            if ((yield* Deferred.isDone(revoked)) && !(yield* ends(signal))) return null;
            if (signal.kind === "signed-out") return { data: signal.payload };
            if (signal.kind === "renewed") return null;
            if (signal.kind === "tick") {
              yield* reread;
              return { comment: "ping" };
            }
            if (signal.kind === "subscribed") return { data: resyncData("subscribed") };
            if (signal.kind === "opened") return { data: OPENED_DATA };
            if (signal.kind === "resync") {
              yield* refresh;
              return { data: resyncData(signal.reason) };
            }
            // The bus's sign-in removal is this stream's own to judge (`judgeSignIn`), never sent.
            if (signal.event.type === "user" && signal.event.facet === "sign-ins") return null;
            const frame = { data: signal.payload };
            const audience = audienceOf(signal.event);
            const before = yield* Ref.get(view);
            if (signal.event.type === "project" && audience.kind === "project") {
              if (!(yield* concerns(before, audience.projectId))) return null;
              const after = yield* refresh;
              return admits(before, audience) || admits(after, audience) ? frame : null;
            }
            if (
              before.organizationIds !== undefined &&
              audience.kind === "member" &&
              audience.userId === userId &&
              signal.event.type === "user" &&
              signal.event.facet === "access"
            ) {
              // A departure changes only this membership. Drop its ids before the next pointer.
              yield* refresh;
              return frame;
            }
            if (signal.event.type === "organization" && audience.kind === "organization") {
              // A member's own organization, or any organization for an account in none yet:
              // it may have just joined this one.
              if (!admits(before, audience) && before.organizationId !== null) return null;
              const after = yield* refresh;
              return admits(before, audience) || admits(after, audience) ? frame : null;
            }
            return admits(before, audience) ? frame : null;
          });

        const events = Stream.unwrap(
          Effect.gen(function* () {
            const end = Deferred.succeed(revoked, undefined).pipe(Effect.asVoid);
            yield* connections.register(
              { ...signIn, organizationId: initial.organizationId },
              end,
              undefined,
              "event-stream",
            );
            // A removal that landed between sign-in and registration ends the stream too.
            if (Option.isNone(yield* auth.getSession(headers))) yield* end;
            const subscription = yield* bus.subscribe;
            if (signIn.projectScope === "account") yield* reread;
            // Subscribed first: whatever is published from here on reaches this stream. A
            // reconnect (`Last-Event-ID`) is told it missed what came before. A first connection
            // is told it is subscribed (`opened`), so its client re-reads only what it read before
            // it asked for the stream.
            const live = Stream.fromSubscription(subscription);
            return Stream.concat(
              Stream.succeed(
                resuming ? ({ kind: "subscribed" } as const) : ({ kind: "opened" } as const),
              ),
              live,
            );
          }).pipe(inOwnTrace("mend.page.open_updates", { origin })),
        );
        const ticks = Stream.fromSchedule(Schedule.spaced(VIEW_REFRESH)).pipe(
          Stream.map(() => ({ kind: "tick" as const })),
        );

        return sseResponse(
          Stream.merge(events, ticks).pipe(
            Stream.mapEffect((signal) => untraced(judgeSignIn(signal))),
            // The page hears its `access` event and then the stream ends. Removal closes the
            // stream on that same event, from a subscriber that may hear it first: the close waits
            // a beat for the event, or a page is refused before it learns why and lands on a plain
            // sign-in (RC 0.36.0-next.754, B-F1).
            Stream.takeUntilEffect(ends),
            Stream.interruptWhen(
              Deferred.await(revoked).pipe(Effect.andThen(Effect.sleep(REVOKED_GRACE))),
            ),
            Stream.mapEffect((signal) => untraced(outgoingFor(signal))),
            Stream.flattenIterable,
            Stream.mapAccum(
              () => 0,
              (sent, outgoing): readonly [number, ReadonlyArray<string>] =>
                "comment" in outgoing
                  ? [sent, [sseComment(outgoing.comment)]]
                  : [sent + 1, [sseFrame(String(sent + 1), outgoing.data)]],
            ),
          ),
        );
      }),
    );
  }),
).pipe(Layer.satisfiesSuccessType<never>(), Layer.satisfiesErrorType<never>());
