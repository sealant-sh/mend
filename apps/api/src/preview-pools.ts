import type { ClientRequest } from "node:http";
import type { Duplex } from "node:stream";

import type { BusSignal } from "@mend/db";
import type { OrganizationId, PreviewId, ProjectId } from "@mend/domain";
import { capturedServices } from "@mend/domain/captured-services";
import type { PreviewBoundAttempt, PreviewGatewayResolution } from "@mend/domain/workbench";
import { asSealantUser, ForwardSessionOwner } from "@mend/sealant";
import {
  ForwardAdapter,
  ForwardAgent,
  ForwardRefusedError,
  ForwardSocket,
  type ForwardSocketConnect,
  type ForwardTarget,
  forwardSockets,
  WorkspaceCaller,
} from "@mend/sessions";
import { Cause, Duration, Effect, Option, Scope } from "effect";

import { ceilingMessage, overCeiling } from "./budgets.ts";
import {
  budgetPage,
  CEILING_RETRY_SECONDS,
  DIAL_DISPOSITION,
  notDelivered,
} from "./preview-headers.ts";
import { PreviewNotFound } from "./preview-identity.ts";
import type { ForwardLease } from "./preview-relay.ts";
import { gatewayPage, type PreviewAnswer, refusalAnswer } from "./preview-requests.ts";
import { PreviewTargets } from "./preview-targets.ts";

/** Dev servers close idle keep-alive connections after about 5 s (Node's `keepAliveTimeout`). */
const POOL = { maxSockets: 6, maxFreeSockets: 2, freeSocketMs: 4_000, idleMs: 10_000 } as const;

export type BoundResolution = Extract<PreviewGatewayResolution, { readonly _tag: "Bound" }>;

export interface Generation {
  readonly key: string;
  readonly attempt: PreviewBoundAttempt;
}

export const generationOf = (bound: BoundResolution): Generation => ({
  key: `${bound.revision}:${bound.attempt.attemptId}`,
  attempt: bound.attempt,
});

interface Pool {
  readonly key: string;
  readonly viewerId: string;
  readonly organizationId: OrganizationId;
  readonly generation: Generation;
  readonly open: () => ForwardSocket;
  readonly agent: ForwardAgent;
  readonly requests: Set<ClientRequest>;
  /** A Node `Agent` forgets a socket once it is upgraded. */
  readonly upgraded: Set<Duplex>;
  leases: number;
  closed: boolean;
  draining: boolean;
  /** Stops the idle timeout that would close this pool: a fiber in the gateway's scope. */
  idle: (() => void) | null;
  /** Stops the bounded grace-drain timeout on read-only server preview refresh. */
  drain: (() => void) | null;
}

interface Entry {
  readonly previewId: PreviewId;
  readonly projectId: ProjectId;
  readonly serviceName: string;
  readonly pools: Map<string, Pool>;
  readonly draining: Set<Pool>;
  resolution: PreviewGatewayResolution | null;
  users: number;
}

export interface PreviewOpen {
  readonly id: PreviewId;
  readonly projectId: ProjectId;
  readonly serviceName: string;
}

export interface PreviewEntry {
  readonly resolution: () => PreviewGatewayResolution | null;
  readonly remember: (resolution: PreviewGatewayResolution | null) => void;
  readonly lease: (
    generation: Generation,
    viewerId: string,
    organizationId: OrganizationId,
  ) => Effect.Effect<ForwardLease, never, Scope.Scope>;
  readonly closeViewerPool: (generation: Generation, viewerId: string) => void;
}

export interface PreviewPools {
  /** End an idle binding, including its hot-reload sockets. */
  readonly closePreview: (id: PreviewId) => void;
  readonly enter: (preview: PreviewOpen) => Effect.Effect<PreviewEntry, never, Scope.Scope>;
  readonly onSignal: (signal: BusSignal) => Effect.Effect<void>;
  readonly refreshAll: Effect.Effect<void>;
  readonly recheckAllLending: Effect.Effect<void>;
  readonly closeAll: () => void;
}

class ForwardCeilingReached extends Error {}

/** A socket refused before its dial: destroyed at once, it never runs a byte operation. */
const refusedSocket = (
  run: ConstructorParameters<typeof ForwardSocket>[0],
  error: Error,
): ForwardSocket => {
  const socket = new ForwardSocket(run);
  setImmediate(() => socket.destroy(error));
  return socket;
};

const poolKey = (generation: Generation, viewerId: string) => `${generation.key}\u0000${viewerId}`;

const NOT_FOUND = refusalAnswer(new PreviewNotFound());

const logged = (message: string, cause: Cause.Cause<unknown>) =>
  Effect.logError(message).pipe(Effect.annotateLogs({ cause: Cause.pretty(cause) }));

export const makePreviewPools = (
  forwardCeiling: number,
  canViewProject?: (
    viewerId: string,
    organizationId: OrganizationId,
    projectId: ProjectId,
  ) => Effect.Effect<boolean>,
) =>
  Effect.gen(function* () {
    const targets = yield* PreviewTargets;
    const caller = yield* WorkspaceCaller;
    const forwarding = yield* capturedServices<ForwardAdapter>();
    const runForwarding = Effect.runPromiseWith(forwarding);
    // An idle pool's timeout runs on the gateway's clock, in its scope: a shutdown ends it.
    const scope = yield* Scope.Scope;
    const runSync = Effect.runSyncWith(yield* capturedServices<never>());
    const entries = new Map<PreviewId, Entry>();
    let openForwards = 0;

    const SERVER_PREVIEW_DRAIN_MS = 15_000;

    const retain = (entry: Entry) => {
      if (entry.users > 0 || entry.pools.size > 0 || entry.draining.size > 0) return;
      if (entries.get(entry.previewId) === entry) entries.delete(entry.previewId);
    };

    const closePool = (entry: Entry, pool: Pool) => {
      if (pool.closed) return;
      pool.closed = true;
      pool.idle?.();
      pool.idle = null;
      pool.drain?.();
      pool.drain = null;
      if (entry.pools.get(pool.key) === pool) entry.pools.delete(pool.key);
      entry.draining.delete(pool);
      for (const request of pool.requests) request.destroy();
      for (const socket of pool.upgraded) socket.destroy();
      pool.agent.destroy();
      retain(entry);
    };

    const drainPool = (entry: Entry, pool: Pool) => {
      if (pool.closed || pool.draining) return;
      pool.draining = true;
      pool.idle?.();
      pool.idle = null;
      if (entry.pools.get(pool.key) === pool) entry.pools.delete(pool.key);
      if (pool.leases === 0 && pool.requests.size === 0 && pool.upgraded.size === 0) {
        closePool(entry, pool);
        return;
      }
      entry.draining.add(pool);
      const timeout = runSync(
        Effect.sleep(Duration.millis(SERVER_PREVIEW_DRAIN_MS)).pipe(
          Effect.andThen(
            Effect.sync(() => {
              pool.drain = null;
              closePool(entry, pool);
            }),
          ),
          Effect.tapCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : logged("preview gateway: a draining forward pool did not close", cause),
          ),
          Effect.forkIn(scope),
        ),
      );
      pool.drain = () => timeout.interruptUnsafe();
    };

    const settlePool = (entry: Entry, pool: Pool) => {
      if (pool.closed) return;
      if (pool.leases > 0 || pool.requests.size > 0 || pool.upgraded.size > 0) return;
      if (pool.draining) {
        closePool(entry, pool);
        return;
      }
      if (pool.idle !== null) return;
      const timeout = runSync(
        Effect.sleep(Duration.millis(POOL.idleMs)).pipe(
          Effect.andThen(
            Effect.sync(() => {
              pool.idle = null;
              closePool(entry, pool);
            }),
          ),
          Effect.tapCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : logged("preview gateway: an idle forward pool did not close", cause),
          ),
          Effect.forkIn(scope),
        ),
      );
      pool.idle = () => timeout.interruptUnsafe();
    };

    const dial = (pool: Pool, connect: ForwardSocketConnect, target: ForwardTarget) => {
      if (pool.closed)
        return refusedSocket(runForwarding, new Error("the preview's attempt changed"));
      if (overCeiling(openForwards, forwardCeiling)) {
        return refusedSocket(runForwarding, new ForwardCeilingReached());
      }
      openForwards += 1;
      const socket = connect(target, { purpose: "preview" });
      socket.once("close", () => {
        openForwards -= 1;
      });
      // Registered before Node's request waits on `connect` to write: a late dial from a closed
      // generation never carries a request.
      socket.once("connect", () => {
        if (pool.closed) socket.destroy();
      });
      return socket;
    };

    const poolFor = (
      entry: Entry,
      generation: Generation,
      viewerId: string,
      organizationId: OrganizationId,
    ): Pool => {
      const key = poolKey(generation, viewerId);
      const known = entry.pools.get(key);
      if (known !== undefined && !known.closed) return known;
      const { attempt } = generation;
      const target: ForwardTarget = {
        workspaceId: attempt.workspaceId,
        port: attempt.port,
        binding:
          attempt.dial === "port-scoped"
            ? { kind: "port" }
            : { kind: "session", session: ForwardSessionOwner.make(attempt.platformSessionId) },
      };
      const dialUserId = attempt.serverPreview?.ownerUserId ?? viewerId;
      const connect = Effect.runSyncWith(forwarding)(asSealantUser(dialUserId)(forwardSockets));
      const open = () => dial(pool, connect, target);
      const pool: Pool = {
        key,
        viewerId,
        organizationId,
        generation,
        open,
        // The Agent's timeout destroys a socket only while it is free: an active SSE stream in a
        // long gap keeps its forward.
        agent: new ForwardAgent(open, {
          maxSockets: POOL.maxSockets,
          maxFreeSockets: POOL.maxFreeSockets,
          timeout: POOL.freeSocketMs,
        }),
        requests: new Set(),
        upgraded: new Set(),
        leases: 0,
        closed: false,
        draining: false,
        idle: null,
        drain: null,
      };
      entry.pools.set(key, pool);
      return pool;
    };

    const refusalOf = (entry: Entry, pool: Pool, error: Error): PreviewAnswer => {
      if (error instanceof ForwardCeilingReached) {
        return budgetPage(
          ceilingMessage(forwardCeiling, "open forwards across previews"),
          CEILING_RETRY_SECONDS,
        );
      }
      if (pool.closed) {
        return gatewayPage(503, notDelivered(entry.serviceName, "the preview restarted"));
      }
      if (!(error instanceof ForwardRefusedError)) {
        return gatewayPage(502, notDelivered(entry.serviceName, "the forward failed"));
      }
      const disposition = DIAL_DISPOSITION[error.record.issue.reason];
      if (disposition._tag === "NotLent") {
        closePool(entry, pool);
        return NOT_FOUND;
      }
      return gatewayPage(disposition.status, notDelivered(entry.serviceName, disposition.fact));
    };

    const leaseOf = (entry: Entry, pool: Pool): ForwardLease => ({
      agent: pool.agent,
      dialOwn: pool.open,
      closed: () => pool.closed,
      track: (request) => {
        pool.requests.add(request);
        return () => {
          pool.requests.delete(request);
          settlePool(entry, pool);
        };
      },
      holdUpgraded: (socket) => {
        pool.upgraded.add(socket);
        return () => {
          pool.upgraded.delete(socket);
          settlePool(entry, pool);
        };
      },
      refusal: (error) => refusalOf(entry, pool, error),
    });

    const entryHandle = (entry: Entry): PreviewEntry => ({
      resolution: () => entry.resolution,
      remember: (resolution) => {
        entry.resolution = resolution;
      },
      lease: (generation, viewerId, organizationId) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const pool = poolFor(entry, generation, viewerId, organizationId);
            pool.leases += 1;
            pool.idle?.();
            pool.idle = null;
            return pool;
          }),
          (pool) =>
            Effect.sync(() => {
              pool.leases -= 1;
              settlePool(entry, pool);
            }),
        ).pipe(Effect.map((pool) => leaseOf(entry, pool))),
      closeViewerPool: (generation, viewerId) => {
        const pool = entry.pools.get(poolKey(generation, viewerId));
        if (pool !== undefined) closePool(entry, pool);
      },
    });

    const enter = (preview: PreviewOpen) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const known = entries.get(preview.id);
          const entry: Entry = known ?? {
            previewId: preview.id,
            projectId: preview.projectId,
            serviceName: preview.serviceName,
            pools: new Map(),
            draining: new Set(),
            resolution: null,
            users: 0,
          };
          entries.set(preview.id, entry);
          entry.users += 1;
          return entry;
        }),
        (entry) =>
          Effect.sync(() => {
            entry.users -= 1;
            retain(entry);
          }),
      ).pipe(Effect.map(entryHandle));

    const refresh = (selected: ReadonlyArray<Entry>): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (selected.length === 0) return;
        const read = yield* targets.snapshots(selected.map((entry) => entry.previewId)).pipe(
          Effect.map(Option.some),
          Effect.catchTag("PreviewReadError", (error) =>
            logged("preview gateway: bindings could not be read", Cause.fail(error)).pipe(
              Effect.as(Option.none()),
            ),
          ),
        );
        if (Option.isNone(read)) return;
        for (const entry of selected) {
          const resolution = read.value.get(entry.previewId) ?? null;
          entry.resolution = resolution;
          const current = resolution?._tag === "Bound" ? generationOf(resolution).key : null;
          const nextIsServerPreview =
            resolution?._tag === "Bound" && resolution.attempt.serverPreview !== undefined;
          for (const pool of entry.pools.values()) {
            if (pool.generation.key !== current) {
              if (pool.generation.attempt.serverPreview !== undefined && nextIsServerPreview) {
                drainPool(entry, pool);
              } else {
                closePool(entry, pool);
              }
            }
          }
          if (!nextIsServerPreview) {
            for (const pool of entry.draining) closePool(entry, pool);
          }
          retain(entry);
        }
      });

    const recheckServerPreviewAccess = (entry: Entry, pool: Pool): Effect.Effect<void> =>
      canViewProject === undefined
        ? Effect.sync(() => closePool(entry, pool))
        : canViewProject(pool.viewerId, pool.organizationId, entry.projectId).pipe(
            Effect.tap((allowed) =>
              allowed ? Effect.void : Effect.sync(() => closePool(entry, pool)),
            ),
            Effect.onError((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.void
                : Effect.sync(() => closePool(entry, pool)),
            ),
            Effect.catch(() => Effect.void),
            Effect.asVoid,
          );

    const recheckLending = (
      selected: (pool: Pool, entry: Entry) => boolean,
      recheckServerPreviews = false,
    ): Effect.Effect<void> =>
      Effect.suspend(() =>
        Effect.forEach(
          [...entries.values()].flatMap((entry) =>
            [...entry.pools.values(), ...entry.draining]
              .filter((pool) => selected(pool, entry))
              .map((pool) => ({ entry, pool })),
          ),
          ({ entry, pool }) => {
            if (pool.generation.attempt.serverPreview !== undefined) {
              return recheckServerPreviews ? recheckServerPreviewAccess(entry, pool) : Effect.void;
            }
            return asSealantUser(pool.viewerId)(
              caller.mayAct(pool.generation.attempt.workspaceId),
            ).pipe(
              // A refusal closes the pool, and so does a defect, which still fails the recheck. An
              // interruption alone is the recheck stopping, not a reason to drop a good pool.
              Effect.onError((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.void
                  : Effect.sync(() => closePool(entry, pool)),
              ),
              Effect.catch(() => Effect.void),
            );
          },
          { concurrency: 4, discard: true },
        ),
      );

    const onSignal = (signal: BusSignal): Effect.Effect<void> => {
      if (signal.kind === "resync") {
        return refresh([...entries.values()]).pipe(
          Effect.andThen(recheckLending(() => true, true)),
        );
      }
      const { event } = signal;
      switch (event.type) {
        case "worktree": {
          const { projectId } = event;
          return refresh([...entries.values()].filter((entry) => entry.projectId === projectId));
        }
        case "project": {
          const { projectId } = event;
          return refresh(
            [...entries.values()].filter((entry) => entry.projectId === projectId),
          ).pipe(
            Effect.andThen(
              recheckLending(
                (pool, entry) =>
                  entry.projectId === projectId &&
                  pool.generation.attempt.serverPreview !== undefined,
                true,
              ),
            ),
          );
        }
        case "user": {
          const { userId } = event;
          return recheckLending((pool) => pool.viewerId === userId, true);
        }
        case "organization": {
          const { organizationId } = event;
          return recheckLending((pool) => pool.organizationId === organizationId, true);
        }
        default:
          return Effect.void;
      }
    };

    return {
      closePreview: (id) => {
        const entry = entries.get(id);
        if (entry === undefined) return;
        entry.resolution = null;
        for (const pool of [...entry.pools.values(), ...entry.draining]) closePool(entry, pool);
      },
      enter,
      onSignal,
      refreshAll: Effect.suspend(() => refresh([...entries.values()])),
      recheckAllLending: recheckLending(() => true),
      closeAll: () => {
        for (const entry of entries.values()) {
          for (const pool of [...entry.pools.values(), ...entry.draining]) closePool(entry, pool);
        }
      },
    } satisfies PreviewPools;
  });
