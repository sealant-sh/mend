import { inOwnTrace, logFailure, survivePass } from "@mend/telemetry";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { MendDeviceRefused } from "../mend-client.ts";
import type { MendEventPointer } from "../mend-workbench.ts";
import type { HubBase } from "./context.ts";
import type { ConversationReads } from "./conversation-reads.ts";
import type { HubReadError } from "./errors.ts";
import type { HubState } from "./hub-state.ts";
import { makeImportReaders } from "./import-readers.ts";
import type { KeptQueues } from "./kept-queues.ts";
import {
  FULL_READ_RETRY,
  HEALTHY_STREAM_MS,
  IdleImportBytes,
  TARGETED_RETRY_BASE_MS,
  TARGETED_RETRY_MAX_MS,
  RECONNECT_MAX_MS,
  RECONNECT_BASE_MS,
  DEVICE_CHECK_INTERVAL,
} from "./limits.ts";
import type { PublishAll } from "./publish-all.ts";
import { isRefreshKey, refreshSpanOf, refreshKeyOf } from "./refresh-keys.ts";
import type { Refresh } from "./refresh.ts";
import { isOutage } from "./refusals.ts";

/**
 * The refresh loop: the first full read, the workers that run each refresh once however many
 * pointers ask for it, Mend's SSE stream, the periodic device and steer checks, and the teardown
 * once every device of the person is refused. Its fibers run in the hub's scope.
 */
export const makeRefreshLoop = (
  h: HubBase & KeptQueues & HubState & PublishAll & ConversationReads & Refresh,
) =>
  Effect.gen(function* () {
    const {
      cells,
      hooks,
      input,
      asPerson,
      conversationKeys,
      conversations,
      hubScope,
      keys,
      locked,
      mend,
      pendingKeys,
      projects,
      providerSignals,
      publishAll,
      queues,
      readNativeHistory,
      refreshAll,
      refreshConversation,
      refreshProject,
      requestRefresh,
      tokens,
    } = h;
    /** Refreshes asked for before the first full read finished: run once it has. */
    const deferredKeys = new Set<string>();
    /** The first full read is done: what arrived during it is read again. */
    const markLoaded = Effect.suspend(() => {
      const first = !cells.loaded;
      cells.loaded = true;
      const deferred = Array.from(deferredKeys);
      deferredKeys.clear();
      return Effect.forEach(deferred, (key) => requestRefresh(key), { discard: true }).pipe(
        // A queue kept across a restart waited for this read: it moves now.
        Effect.andThen(first && queues.size > 0 ? locked(publishAll) : Effect.void),
      );
    });
    const loadLock = Semaphore.makeUnsafe(1);
    // Let the first read follow subscription. An unavailable stream must not block opening.
    const subscribed = yield* Deferred.make<void>();
    let readStarted = false;
    const readAll = Effect.suspend(() => {
      readStarted = true;
      return refreshAll;
    });
    /** The first full read, made once by whoever needs it first; a failure is theirs to see. */
    const load = Effect.gen(function* () {
      if (cells.dead) return yield* new MendDeviceRefused({ operation: "every paired device" });
      if (cells.loaded) return;
      yield* Deferred.await(subscribed).pipe(Effect.timeoutOption("200 millis"));
      yield* readAll;
      yield* markLoaded;
    });
    const ensureLoaded = loadLock.withPermits(1)(load);
    const holdImport = makeImportReaders(h, yield* IdleImportBytes);
    /** A cold HTTP snapshot and its socket subscription can ask for the same import together. */
    const ensureThreadLoaded = (sessionId: string) =>
      loadLock.withPermits(1)(
        Effect.gen(function* () {
          yield* load;
          for (const project of projects.values()) {
            if (project.annotations.get(sessionId)?.importedHistory === undefined) continue;
            yield* holdImport(sessionId);
            if (!conversations.has(sessionId)) yield* refreshConversation(sessionId, "open-import");
            return;
          }
        }),
      );
    /**
     * Every device token of the person, checked against Mend: one it refuses (revoked) ends its
     * sockets, even while the hub reads with another device's token.
     */
    const checkDevices = Effect.suspend(() =>
      Effect.forEach(
        tokens.live(),
        (token) =>
          mend.checkDevice(token).pipe(
            Effect.asVoid,
            Effect.catch((error) =>
              Effect.logWarning("t3 gateway could not check a device with Mend", {
                cause: error.message,
              }),
            ),
          ),
        { concurrency: 4, discard: true },
      ),
    );
    /**
     * One refresh, as a trace of its own (SLNT-1404): the hub runs detached from the request that
     * opened it (`Projections`), and each of its traces is linked to that request.
     */
    const refreshTraced = (key: string): Effect.Effect<void, HubReadError> =>
      isRefreshKey(key) ? refreshOf(key).pipe(inOwnTrace(refreshSpanOf(key))) : Effect.void;
    const refreshOf = (key: string): Effect.Effect<void, HubReadError> => {
      if (key === "all") {
        return loadLock.withPermits(1)(readAll.pipe(Effect.tap(() => markLoaded)));
      }
      if (key.startsWith("project:")) return refreshProject(key.slice("project:".length));
      if (key.startsWith("conversation:")) {
        return refreshConversation(key.slice("conversation:".length));
      }
      if (key === "devices") return checkDevices;
      return Effect.void;
    };
    /** Targeted refreshes Mend did not answer, by how many times in a row. */
    const failedInARow = new Map<string, number>();
    /** A targeted refresh Mend did not answer, asked for again after a growing wait. */
    const retryLater = (key: string) =>
      Effect.suspend(() => {
        const failures = failedInARow.get(key) ?? 0;
        failedInARow.set(key, failures + 1);
        return Effect.sleep(
          Math.min(TARGETED_RETRY_MAX_MS, TARGETED_RETRY_BASE_MS * 2 ** failures),
        ).pipe(
          Effect.andThen(requestRefresh(key)),
          logFailure("t3 gateway could not ask for a refresh again", { key }),
          Effect.forkScoped,
          Effect.asVoid,
        );
      });
    const refreshWorker = (inbox: Queue.Queue<string>) =>
      Effect.forever(
        Queue.take(inbox).pipe(
          Effect.flatMap((key) =>
            Effect.suspend(() => {
              pendingKeys.delete(key);
              // Before the first full read ends, a pointer may concern what it already read: keep
              // it for after. Device checks need nothing loaded.
              if (!cells.loaded && key !== "devices") {
                deferredKeys.add(key);
                return Effect.void;
              }
              return refreshTraced(key).pipe(
                Effect.tap(() => Effect.sync(() => failedInARow.delete(key))),
                Effect.catch((error) =>
                  Effect.logWarning("t3 gateway could not refresh from Mend", {
                    key,
                    cause: error.message,
                  }).pipe(
                    // Mend coming back after a restart answers 502 for a while; the event stream
                    // may reconnect before the full read succeeds, so that read is tried again.
                    Effect.andThen(
                      key === "all"
                        ? Effect.sleep(FULL_READ_RETRY).pipe(
                            Effect.andThen(requestRefresh("all")),
                            logFailure("t3 gateway could not ask for a full read again"),
                            Effect.forkScoped,
                            Effect.asVoid,
                          )
                        : // A targeted read Mend did not answer (a blip, a restart) is asked for
                          // again; one it refused (a device revoked, a 4xx) would only be refused
                          // again.
                          error._tag === "MendUnavailable" && isOutage(error)
                          ? retryLater(key)
                          : Effect.void,
                    ),
                  ),
                ),
              );
            }).pipe(
              // A refresh that dies is logged, and the worker takes the next key: one bad read
              // never stops every later refresh of the hub.
              survivePass("t3 gateway's refresh failed", { key }),
            ),
          ),
        ),
      ).pipe(Effect.forkScoped);
    const worker = yield* refreshWorker(keys);
    const conversationWorker = yield* refreshWorker(conversationKeys);
    const onPointer = (pointer: MendEventPointer) => {
      if (pointer.type === "user" && pointer.facet === "accounts") {
        return providerSignals.publish(["accounts"]);
      }
      // If the bounded wait expired, a change between the read and subscription may be missing.
      if (pointer.type === "opened") {
        return Deferred.succeed(subscribed, undefined).pipe(
          Effect.andThen(readStarted ? requestRefresh("all") : Effect.void),
        );
      }
      // The stream came back, or Mend dropped pointers: the logins may have moved too.
      if (pointer.type === "resync") {
        return requestRefresh("all").pipe(
          Effect.andThen(providerSignals.publish(["accounts"])),
          Effect.asVoid,
        );
      }
      const key = refreshKeyOf(pointer);
      const refresh = key === null ? Effect.void : requestRefresh(key);
      // Retained native boundaries change no session or process status.
      if (pointer.type === "session" && pointer.sessionId !== undefined) {
        const sessionId = pointer.sessionId;
        return refresh.pipe(
          Effect.andThen(
            Effect.suspend(() => readNativeHistory(sessionId, ++cells.readGeneration)).pipe(
              inOwnTrace("mend.gateway.read_native_history", {
                attributes: { "mend.session_id": sessionId },
              }),
              logFailure("t3 gateway could not read a session's native history", { sessionId }),
              Effect.forkIn(hubScope),
              Effect.asVoid,
            ),
          ),
        );
      }
      return refresh;
    };
    const sse = yield* Effect.gen(function* () {
      let failures = 0;
      for (let attempt = 0; ; attempt++) {
        // The stream reconnects on its own and says `resync`; it ends only when Mend refuses it
        // or cannot be reached. Subscribed again, what it missed is read again, the logins too.
        if (attempt > 0) {
          yield* requestRefresh("all");
          yield* providerSignals.publish(["accounts"]);
        }
        const startedAt = yield* Clock.currentTimeMillis;
        yield* asPerson((token) => mend.events(token).pipe(Stream.runForEach(onPointer))).pipe(
          Effect.catch((error) =>
            Effect.logWarning("t3 gateway lost Mend's event stream", { cause: error.message }),
          ),
          // A pointer's handling that dies ends this subscription, logged; the loop subscribes
          // again as it does after a lost stream.
          survivePass("t3 gateway's reading of Mend's event stream failed"),
        );
        const endedAt = yield* Clock.currentTimeMillis;
        failures = endedAt - startedAt > HEALTHY_STREAM_MS ? 0 : failures + 1;
        yield* Effect.sleep(Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** failures));
      }
    }).pipe(
      // The reconnect's own reads (the full read, the logins) sit outside the pass above: a
      // failure there ends the loop, and is logged before the fork swallows it.
      logFailure("t3 gateway stopped following Mend's event stream"),
      Effect.forkScoped,
    );
    const deviceChecks = yield* requestRefresh("devices").pipe(
      Effect.delay(DEVICE_CHECK_INTERVAL),
      survivePass("t3 gateway could not ask for its device check"),
      Effect.forever,
      Effect.forkScoped,
    );
    const steerReads = yield* Effect.sleep("30 seconds").pipe(
      Effect.andThen(
        Effect.suspend(() =>
          Effect.forEach(
            Array.from(queues),
            ([sessionId, queue]) =>
              queue.steers.length > 0 ? requestRefresh(`conversation:${sessionId}`) : Effect.void,
            { discard: true },
          ),
        ),
      ),
      survivePass("t3 gateway could not ask to read its pending steers"),
      Effect.forever,
      Effect.forkScoped,
    );
    /**
     * Every device of the person was revoked: Mend keeps the event stream open (it closes it only
     * when the account goes), so the hub stops it itself, stops reading, and lets go of itself.
     */
    const teardown = Effect.gen(function* () {
      cells.dead = true;
      yield* Fiber.interruptAll([sse, worker, conversationWorker, deviceChecks, steerReads]);
      yield* Effect.suspend(() => hooks.onTeardown);
      yield* input.dispose ?? Effect.void;
    });
    yield* tokens.noneLeft.pipe(
      Effect.andThen(teardown),
      logFailure("t3 gateway could not tear down a hub whose devices were all refused"),
      Effect.forkScoped,
    );
    return { ensureLoaded, ensureThreadLoaded, loadLock };
  });

export type RefreshLoop = Effect.Success<ReturnType<typeof makeRefreshLoop>>;
