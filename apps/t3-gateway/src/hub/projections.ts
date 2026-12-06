import { detachTrace, inOwnTrace, logFailureByName } from "@mend/telemetry";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as RcMap from "effect/RcMap";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";

import { GatewayConfig } from "../config.ts";
import { gateDeviceCalls } from "../device-gate.ts";
import { FindParser } from "../find-parser.ts";
import { type MendClients, mendClientPieces } from "../mend-clients.ts";
import * as Queueing from "../queue.ts";
import { GatewayAuthState } from "../state-auth.ts";
import { GatewayChoiceState } from "../state-choices.ts";
import { GatewayImageState } from "../state-images.ts";
import { type GatewayStateServices } from "../state-layer.ts";
import { GatewayQueueState } from "../state-queues.ts";
import { GatewayThreadState } from "../state-threads.ts";
import { type BearerSession } from "../state.ts";
import type { PersonHub, PersonTokens } from "./api.ts";
import {
  HUB_IDLE_TTL,
  QUEUE_RESTORE_RETRY,
  UNSENT_IMAGE_TTL_MS,
  DEVICE_RECONCILE_RETRY,
} from "./limits.ts";
import { makePersonHub } from "./person-hub.ts";
import { isOutage } from "./refusals.ts";

/** Every person's hub, one each, kept a while after their last socket closes. */
export class Projections extends Context.Service<
  Projections,
  {
    /** The person's hub, reading with this bearer's device token among theirs. */
    readonly hub: (session: BearerSession) => Effect.Effect<PersonHub, never, Scope.Scope>;
    /**
     * Mend refused a device token outside any hub (the session check): the same refusal the gate
     * makes, closing its sockets and revoking its bearers.
     */
    readonly refuseDevice: (userId: string, deviceToken: string) => Effect.Effect<void>;
    /** Whether Mend refused this device token since the gateway started. */
    readonly isDeviceRefused: (deviceToken: string) => boolean;
  }
>()("@mend/t3-gateway/hub/Projections") {
  static readonly layer: Layer.Layer<
    Projections,
    never,
    MendClients | GatewayStateServices | GatewayConfig | FindParser | Socket.WebSocketConstructor
  > = Layer.effect(
    Projections,
    Effect.gen(function* () {
      const mend = yield* mendClientPieces;
      const stateAuth = yield* GatewayAuthState;
      const stateThread = yield* GatewayThreadState;
      const stateQueue = yield* GatewayQueueState;
      const stateImage = yield* GatewayImageState;
      const stateChoice = yield* GatewayChoiceState;
      const config = yield* GatewayConfig;
      const parser = yield* FindParser;
      const webSocket = yield* Socket.WebSocketConstructor;
      /** Mend user id → the device tokens of theirs the gateway holds, in pairing order. */
      const known = new Map<string, Set<string>>();
      /** Mend user id → who they are, as their pairing recorded it: whom a hub reads for. */
      const viewers = new Map<string, { readonly id: string; readonly name: string }>();
      /** Device token → completed once Mend refuses it. */
      const refusals = new Map<string, Deferred.Deferred<void>>();
      const refusalOf = (token: string) => {
        const existing = refusals.get(token);
        if (existing !== undefined) return existing;
        const created = Deferred.makeUnsafe<void>();
        refusals.set(token, created);
        return created;
      };
      const isRefused = (token: string) => {
        const refusal = refusals.get(token);
        return refusal !== undefined && Deferred.isDoneUnsafe(refusal);
      };
      /** Mend user id → completed once every token of theirs the gateway holds was refused. */
      const exhausted = new Map<string, Deferred.Deferred<void>>();
      const exhaustedOf = (userId: string) => {
        const existing = exhausted.get(userId);
        if (existing !== undefined) return existing;
        const created = Deferred.makeUnsafe<void>();
        exhausted.set(userId, created);
        return created;
      };
      const liveOf = (userId: string) =>
        Array.from(known.get(userId) ?? []).filter((token) => !isRefused(token));

      const tokensOf = (userId: string): PersonTokens => ({
        current: () => {
          for (const token of known.get(userId) ?? []) {
            if (!isRefused(token)) return token;
          }
          return null;
        },
        live: () => liveOf(userId),
        refuse: (token) =>
          Effect.uninterruptible(
            Effect.suspend(() => {
              if (isRefused(token)) return Effect.void;
              // The bearers standing for the device stop authenticating first. Completing the
              // refusal closes sockets and can tear the hub down, interrupting whoever found it
              // (its event stream or device check): written after, the revocation was lost.
              return Effect.flatMap(Clock.currentTimeMillis, (now) =>
                stateAuth.revokeSessionsForDevice(token, now),
              ).pipe(
                Effect.catch((error) =>
                  Effect.logError("t3 gateway could not revoke a refused device's bearers", {
                    cause: error.message,
                  }),
                ),
                Effect.andThen(
                  Effect.sync(() => {
                    Deferred.doneUnsafe(refusalOf(token), Exit.void);
                    // The last device of the person: their hub tears itself down.
                    if (liveOf(userId).length === 0) {
                      Deferred.doneUnsafe(exhaustedOf(userId), Exit.void);
                    }
                  }),
                ),
              );
            }),
          ),
        isRefused,
        refusal: (token) => Deferred.await(refusalOf(token)),
        noneLeft: Deferred.await(exhaustedOf(userId)),
      });

      /** Mend user id → the scope holding their hub while a message is in the gateway's hands. */
      const keepers = new Map<string, Scope.Closeable>();
      const retainFor =
        (userId: string) =>
        (busy: boolean): Effect.Effect<void> =>
          Effect.suspend(() => {
            const held = keepers.get(userId);
            if (busy && held === undefined) {
              const scope = Scope.makeUnsafe();
              keepers.set(userId, scope);
              return RcMap.get(hubs, userId).pipe(
                Effect.provideService(Scope.Scope, scope),
                Effect.asVoid,
              );
            }
            if (!busy && held !== undefined) {
              keepers.delete(userId);
              return Scope.close(held, Exit.void);
            }
            return Effect.void;
          });

      /**
       * A person whose hub has closed (idle, or torn down) and not been asked for again: what the
       * gateway held for them goes, so it does not grow with everyone who ever connected. Refusals
       * Mend made stay (`isDeviceRefused` answers for the gateway's whole run); one not made yet
       * has nobody left waiting on it.
       */
      const forget = (userId: string) =>
        RcMap.has(hubs, userId).pipe(
          Effect.flatMap((held) => {
            if (held) return Effect.void;
            for (const token of known.get(userId) ?? []) {
              if (!isRefused(token)) refusals.delete(token);
            }
            known.delete(userId);
            viewers.delete(userId);
            exhausted.delete(userId);
            // No keeper is left: one holds the hub, which would not have closed.
            return Effect.void;
          }),
        );

      const hubs: RcMap.RcMap<string, PersonHub> = yield* RcMap.make({
        lookup: (userId: string) => {
          const tokens = tokensOf(userId);
          // Built inside the request that first asked for it, and living on long after: everything
          // the hub does on its own starts its own trace, linked to that request (SLNT-1404).
          // The first finalizer added runs last, once the hub has torn itself down.
          return Effect.addFinalizer(() => forget(userId)).pipe(
            Effect.andThen(
              makePersonHub({
                // Every call the hub makes with a device token goes through the gate.
                mend: gateDeviceCalls(mend, tokens.refuse),
                viewer: viewers.get(userId) ?? null,
                authState: stateAuth,
                threadState: stateThread,
                queueState: stateQueue,
                imageState: stateImage,
                choiceState: stateChoice,
                tokens,
                parser,
                retain: retainFor(userId),
                queueTimings: { ...Queueing.DEFAULT_QUEUE_TIMINGS, ...config.queueTimings },
                mendUrl: config.mendUrl,
                webSocket,
                dispose: RcMap.invalidate(hubs, userId),
              }),
            ),
            detachTrace,
          );
        },
        idleTimeToLive: config.hubIdleTimeToLive ?? HUB_IDLE_TTL,
      });
      // Each hub a message holds is let go of before the registry closes every hub.
      yield* Effect.addFinalizer(() =>
        Effect.suspend(() => {
          const held = Array.from(keepers.values());
          keepers.clear();
          return Effect.forEach(held, (keeper) => Scope.close(keeper, Exit.void), {
            discard: true,
          });
        }),
      );

      /** Makes the gateway hold a bearer's device token for its person. */
      const know = (session: BearerSession) => {
        const userId = session.mendUser.id;
        viewers.set(userId, { id: userId, name: session.mendUser.name });
        const tokens = known.get(userId) ?? new Set<string>();
        tokens.add(session.deviceToken);
        known.set(userId, tokens);
        // A person who pairs again after every device was revoked gets a fresh hub.
        const done = exhausted.get(userId);
        if (done !== undefined && Deferred.isDoneUnsafe(done) && liveOf(userId).length > 0) {
          exhausted.delete(userId);
        }
        return userId;
      };

      // Known again once the hub is held: a hub closing as this one was asked for may have
      // forgotten the device in between.
      const hub = (session: BearerSession) =>
        Effect.suspend(() => RcMap.get(hubs, know(session))).pipe(
          Effect.tap(() => Effect.sync(() => know(session))),
        );

      /**
       * After a restart, every person with a kept message that can still reach Mend gets their hub
       * back without waiting for a client: it reads Mend once, and holds itself while the message is
       * on its way (`retain`). Mend not answering yet is tried again; nothing kept is lost meanwhile.
       */
      const restoreQueues = Effect.gen(function* () {
        const senders = yield* stateQueue.peopleWithQueuedMessages();
        const people = new Set(senders.map(know));
        yield* Effect.forEach(
          people,
          (userId) =>
            Effect.scoped(
              RcMap.get(hubs, userId).pipe(Effect.flatMap((held) => held.shellSnapshot)),
            ).pipe(
              // Each attempt a trace of its own: Mend may not answer for a while (SLNT-1404).
              inOwnTrace("mend.gateway.restore_queue"),
              // A device Mend refused will not come back; only Mend not answering is waited out.
              Effect.retry({
                schedule: Schedule.spaced(QUEUE_RESTORE_RETRY),
                while: (error) => error._tag === "MendUnavailable",
              }),
              Effect.catch((error) =>
                Effect.logWarning("t3 gateway could not bring a kept queue back", {
                  cause: error.message,
                }),
              ),
            ),
          { concurrency: 4, discard: true },
        );
      }).pipe(
        Effect.catch((error) =>
          Effect.logError("t3 gateway could not read its kept queues", { cause: error.message }),
        ),
      );
      // Dropped drafts of everyone, before any hub holds its images in memory; a hub then looks
      // after its own person's every hour.
      yield* stateImage
        .pruneImages((yield* Clock.currentTimeMillis) - UNSENT_IMAGE_TTL_MS, null)
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("t3 gateway could not let go of unsent images", {
              cause: error.message,
            }),
          ),
        );
      yield* Effect.forkScoped(
        restoreQueues.pipe(logFailureByName("t3 gateway could not restore its kept queues")),
      );

      const refuseDevice = (userId: string, deviceToken: string) =>
        tokensOf(userId).refuse(deviceToken);

      /**
       * Every device a live bearer stands for, checked with Mend once on start: one revoked while
       * the gateway was not running gets its bearers revoked now, before any client of it asks.
       * Mend not answering yet is tried again; until then, a bearer is checked when it asks for a
       * ticket.
       */
      const reconcileDevices = Effect.gen(function* () {
        const sessions = yield* stateQueue.liveSessions(yield* Clock.currentTimeMillis);
        const devices = new Map(sessions.map((session) => [session.deviceToken, session] as const));
        yield* Effect.forEach(
          devices.values(),
          (session) =>
            mend.accounts.checkDevice(session.deviceToken).pipe(
              // Each attempt a trace of its own: Mend may not answer for a while (SLNT-1404).
              inOwnTrace("mend.gateway.check_device"),
              Effect.retry({ schedule: DEVICE_RECONCILE_RETRY, while: isOutage }),
              Effect.flatMap((verdict) =>
                // A person with no hub yet holds no known token, so this also completes their
                // "none left"; `know` clears it when one of their devices connects or pairs.
                verdict === "refused"
                  ? refuseDevice(session.mendUser.id, session.deviceToken)
                  : Effect.void,
              ),
              // Any other answer (a 403 or 404 from an older or misconfigured Mend) is not a
              // revocation and will not change by asking again: the device is left as it is, and
              // its tickets still ask Mend.
              Effect.catch((error) =>
                Effect.logWarning("t3 gateway could not check a paired device with Mend", {
                  cause: error.message,
                  status: error.status,
                }),
              ),
            ),
          { concurrency: 4, discard: true },
        );
      }).pipe(
        Effect.catch((error) =>
          Effect.logError("t3 gateway could not check its paired devices with Mend", {
            cause: error.message,
          }),
        ),
      );
      yield* Effect.forkScoped(
        reconcileDevices.pipe(
          logFailureByName("t3 gateway could not check its paired devices with Mend"),
        ),
      );

      return { hub, refuseDevice, isDeviceRefused: isRefused };
    }),
  );
}
