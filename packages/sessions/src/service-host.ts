import * as dgram from "node:dgram";
import * as net from "node:net";
import * as os from "node:os";

import { ServiceForwardsRepo, ServiceObservationsRepo } from "@mend/db";
import type { SealantWorkspaceId, ServiceForwardId, ServiceId } from "@mend/domain";
import { capturedServices } from "@mend/domain/captured-services";
import type { ServiceObservationSource } from "@mend/domain/workbench";
import {
  asSealantUser,
  forkSealantBackground,
  type SealantPlatformServices,
  SealantProcesses,
} from "@mend/sealant";
import type { WorkspaceForward } from "@sealant/sdk";
import {
  Cause,
  Clock,
  Config,
  Duration,
  Effect,
  type Fiber,
  Layer,
  Schedule,
  Schema,
  Scope,
} from "effect";
import * as Context from "effect/Context";

import { forwardSockets, relayForwardSocket } from "./forward-node.ts";
import { ForwardAdapter, type ForwardDialRecord, portTarget } from "./forward.ts";
import { checkReady, type ReadyCheck, type ReadyVerdict, TCP_READY } from "./service-launch.ts";
import { warnOnFailure } from "./session-channel.ts";

/**
 * The host side of a Service (docs/SESSION-SERVICES.md): one ordinary TCP
 * listener per Service on the machine's private interfaces, and per accepted
 * connection one bounded forward into the workspace, through the forward
 * adapter (forward.ts) — accept, dial, relay, nothing protocol-aware anywhere.
 *
 * UDP Services bind a datagram socket instead. Each source address is one
 * flow: its first datagram dials the workspace (loopback AND the docker
 * sidecar — UDP has no refused connect to drive the TCP fallback chain, so
 * both are dialed and the first target that answers is pinned). One frame on
 * the forward is exactly one datagram, both directions. Reachability is
 * traffic-driven only: a reply is evidence, silence is not — an idle UDP
 * Service simply keeps whatever status it had.
 *
 * Interfaces and port range are operator policy, not platform facts:
 *   MEND_SERVICE_HOSTS      comma-separated bind addresses (default 127.0.0.1)
 *   MEND_SERVICE_PORT_MIN/) MAX  allocation range (default 43100..43999)
 *
 * Observed state is a side effect of traffic plus a slow probe: a connection
 * that dials through flips the row reachable, a refused dial flips it
 * unreachable, and a 20s probe keeps an idle Service's state honest. The
 * supervisor also notices its row exiting (service stopped, workspace
 * reaped) and closes the listener — the host never decides lifecycle, it
 * follows the record.
 */

export class ServiceBindError extends Schema.TaggedError<ServiceBindError>()("ServiceBindError", {
  message: Schema.String,
}) {}

class ServiceHostPortInUse extends Schema.TaggedError<ServiceHostPortInUse>()(
  "ServiceHostPortInUse",
  { port: Schema.Int },
) {}

export interface ServiceStartInput {
  readonly serviceId: ServiceId;
  readonly forwardId: ServiceForwardId;
  readonly workspaceId: SealantWorkspaceId;
  readonly workspacePort: number;
  /** Declared transport; UDP binds a datagram socket and relays flows. */
  readonly protocol: "tcp" | "udp";
  /** Effective operator policy snapshot; validated again so stale interfaces fail closed. */
  readonly bindAddresses: ReadonlyArray<string>;
  /** Reconciliation passes the recorded port so restarts keep URLs stable. */
  readonly preferredHostPort?: number;
  /**
   * The session owner. Detached work (the probe timer, per-connection dials) runs outside any
   * request context, so the principal must be captured here — a dial without one fails on
   * deployments where the platform requires an owner assertion (service-key auth).
   */
  readonly ownerUserId: string | null;
  /** The current attempt's `ready` rule; the background probe asks it. A TCP accept if absent. */
  readonly ready?: ReadyCheck;
}

export interface ServiceHostBinding {
  readonly hostPort: number;
  readonly boundAddresses: ReadonlyArray<string>;
}

export type ServiceSeverReason = "service-stopping" | "service-restarting";

export class ServiceHost extends Context.Service<
  ServiceHost,
  {
    /** Resolve and validate the operator-selected policy before persisting a Service. */
    readonly bindAddresses: () => Effect.Effect<ReadonlyArray<string>, ServiceBindError>;
    /** Bind the listener(s) and start relaying; resolves with the exact host binding. */
    readonly start: (
      input: ServiceStartInput,
    ) => Effect.Effect<ServiceHostBinding, ServiceBindError>;
    /**
     * Hold a connection to a Service that is not the listener's (a tunnel) while the scope is
     * open: `sever` resets it when the Service stops or restarts.
     */
    readonly hold: (
      serviceId: ServiceId,
      sever: (reason: ServiceSeverReason) => Effect.Effect<void>,
    ) => Effect.Effect<void, never, Scope.Scope>;
    /**
     * Reset every open connection to a Service, the listener's and every held one, and keep the
     * listener.
     */
    readonly sever: (serviceId: ServiceId, reason: ServiceSeverReason) => Effect.Effect<void>;
    /** Reset every open connection and close the listener(s). Idempotent. */
    readonly stop: (serviceId: ServiceId) => Effect.Effect<void>;
  }
>()("@mend/sessions/ServiceHost") {
  static readonly layer: Layer.Layer<
    ServiceHost,
    Config.ConfigError,
    ForwardAdapter | SealantPlatformServices | ServiceForwardsRepo | ServiceObservationsRepo
  > = Layer.effect(
    ServiceHost,
    Effect.gen(function* () {
      const settings = yield* serviceHostSettings;
      const sealantProcesses = yield* SealantProcesses;
      const adapter = yield* ForwardAdapter;
      const forwards = yield* ServiceForwardsRepo;
      const observations = yield* ServiceObservationsRepo;
      const clock = yield* Clock.Clock;
      const scope = yield* Scope.Scope;
      // The sockets' callbacks run their effects with this layer's logger, tracer and clock, never
      // its build's scope, span or log annotations.
      const runPromise = Effect.runPromiseWith(yield* capturedServices<never>());
      const active = new Map<ServiceId, ActiveService>();
      const held = new Map<ServiceId, Set<(reason: ServiceSeverReason) => Effect.Effect<void>>>();

      // Schedule.fixed uses epoch milliseconds. Native intervals were independent of
      // wall-clock corrections, so keep these boundaries on the monotonic clock.
      const intervalNanos = BigInt(PROBE_INTERVAL_MS) * 1_000_000n;
      const cadence = Schedule.fromStep(
        Effect.succeed((_now: number, started: bigint) =>
          Effect.sync((): [void, Duration.Duration] => {
            // Native intervals rearm from the actual callback start, including
            // late wakes. Never catch up to an older phase after an event-loop stall.
            const remaining = started + intervalNanos - clock.currentTimeNanosUnsafe();
            return [undefined, Duration.nanos(remaining > 0n ? remaining : 0n)];
          }),
        ),
      );

      // Fixed triggers preserve interval overlap: a slow pass does not postpone the next one.
      // Stop cancels only the triggers; passes already started remain owned by the layer scope.
      const supervise = (pass: Effect.Effect<void>) =>
        forkSealantBackground(
          clock.sleep(Duration.millis(PROBE_INTERVAL_MS)).pipe(
            Effect.andThen(
              Effect.gen(function* () {
                const started = clock.currentTimeNanosUnsafe();
                yield* forkSealantBackground(pass, scope);
                return started;
              }).pipe(Effect.repeat(cadence), Effect.asVoid),
            ),
            Effect.provideService(Clock.Clock, clock),
          ),
          scope,
        );

      // Graceful shutdown: close every listener and sever every relay, or the
      // open handles keep the process alive and `pnpm dev` restarts wedge into
      // a half-dead server (HTTP gone, Service ports still held).
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const serviceId of Array.from(active.keys())) {
            stopSync(serviceId);
          }
        }),
      );

      /**
       * Persist target-state episodes, but only when the state or its reason changes — not per
       * connection. A refused dial's reason is the observation's error.
       */
      const observe = (
        input: ServiceStartInput,
        state: "reachable" | "unreachable",
        source: ServiceObservationSource,
        error: string | null = null,
        httpStatus: number | null = null,
      ): Promise<void> => {
        const entry = active.get(input.serviceId);
        if (
          entry === undefined ||
          (entry.last?.state === state &&
            entry.last.error === error &&
            entry.last.httpStatus === httpStatus)
        ) {
          return Promise.resolve();
        }
        entry.last = { state, error, httpStatus };
        return runPromise(
          observations
            .record({
              serviceId: input.serviceId,
              forwardId: input.forwardId,
              state,
              source,
              error,
              httpStatus,
            })
            // The edge of a host bridge: socket callbacks call this unawaited, so it must never
            // reject. A defect from the repo (its queries are `orDie`) is logged like a failure.
            .pipe(warnOnFailure("service host: record failed; skipped")),
        );
      };

      const observeVerdict = (input: ServiceStartInput, verdict: ReadyVerdict): Promise<void> => {
        if (verdict._tag === "Ready") {
          return observe(input, "reachable", "probe", null, verdict.httpStatus);
        }
        if (verdict.issue?.reason === "cancelled") return Promise.resolve();
        return observe(input, "unreachable", "probe", verdict.reason);
      };

      const observeDial = (
        input: ServiceStartInput,
        record: ForwardDialRecord,
        source: ServiceObservationSource,
      ): Promise<void> => {
        // A connection accepted is no HTTP answer: only the probe says an HTTP-ready Service is up.
        if (record.kind === "ready") {
          return input.ready?._tag === "Http"
            ? Promise.resolve()
            : observe(input, "reachable", source);
        }
        // A dial given up because the client left says nothing about the Service.
        if (record.issue.reason === "cancelled") return Promise.resolve();
        return observe(input, "unreachable", source, record.issue.reason);
      };

      const stopSync = (serviceId: ServiceId): void => {
        const entry = active.get(serviceId);
        if (entry === undefined) {
          return;
        }
        active.delete(serviceId);
        entry.timer.interruptUnsafe();
        for (const server of entry.servers) {
          server.close();
        }
        for (const socket of entry.dgrams) {
          socket.close();
        }
        for (const flow of entry.flows.values()) {
          for (const forward of flow.forwards) {
            forward.close();
          }
        }
        entry.flows.clear();
        // server.close() only stops accepting; established relays must be
        // severed or they hold the event loop (and a graceful shutdown) open.
        resetSockets(entry);
      };

      /**
       * Bind a port and record what it bound in `active` as one step an interrupt cannot split: the
       * bind finishes and its sockets are recorded before an interrupt is seen, and an interrupt
       * seen then closes them. Otherwise a start interrupted mid-bind would leave a listener nobody
       * recorded, holding its port until the process exits.
       */
      const bindAndRecord = <Bound>(
        serviceId: ServiceId,
        bind: Effect.Effect<Bound | null, ServiceBindError>,
        record: (bound: Bound) => Effect.Effect<void>,
      ): Effect.Effect<Bound | null, ServiceBindError> =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const bound = yield* bind;
            if (bound === null) return null;
            yield* record(bound);
            return yield* restore(Effect.succeed(bound)).pipe(
              Effect.onInterrupt(() => Effect.sync(() => stopSync(serviceId))),
            );
          }),
        );

      const hold = (
        serviceId: ServiceId,
        sever: (reason: ServiceSeverReason) => Effect.Effect<void>,
      ) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const severs = held.get(serviceId) ?? new Set();
            severs.add(sever);
            held.set(serviceId, severs);
          }),
          () =>
            Effect.sync(() => {
              const severs = held.get(serviceId);
              severs?.delete(sever);
              if (severs?.size === 0) held.delete(serviceId);
            }),
        );

      const sever = Effect.fnUntraced(function* (serviceId: ServiceId, reason: ServiceSeverReason) {
        const entry = active.get(serviceId);
        if (entry !== undefined) resetSockets(entry);
        yield* Effect.forEach([...(held.get(serviceId) ?? [])], (close) => close(reason), {
          discard: true,
        });
      });

      const bindAddresses = Effect.fnUntraced(function* () {
        return yield* validatedBindAddresses(settings.bindAddresses);
      });

      const start = Effect.fn("ServiceHost.start")(function* (input: ServiceStartInput) {
        if (input.protocol === "udp") {
          return yield* startUdp(input);
        }
        const hosts = yield* validatedBindAddresses(input.bindAddresses);
        const { min, max } = settings.ports;
        const candidates = input.preferredHostPort === undefined ? [] : [input.preferredHostPort];
        for (let port = min; port <= max; port++) {
          if (port !== input.preferredHostPort) {
            candidates.push(port);
          }
        }

        // Every connection dials as the Service's owner: detached from any request.
        const connect = yield* forwardSockets.pipe(
          Effect.provideService(ForwardAdapter, adapter),
          asSealantUser(input.ownerUserId),
        );
        const target = portTarget(input.workspaceId, input.workspacePort);
        const onConnection = (socket: net.Socket): void => {
          const entry = active.get(input.serviceId);
          if (entry !== undefined) {
            entry.sockets.add(socket);
            socket.once("close", () => entry.sockets.delete(socket));
          }
          relayForwardSocket(socket, connect, target, {
            purpose: "service",
            observe: (record) => void observeDial(input, record, "connection"),
          });
        };

        // All configured interfaces bind the SAME port, so one URL works from
        // every route to the machine; any collision moves to the next port.
        const bindAll = (port: number) =>
          Effect.tryPromise({
            try: async () => {
              const servers: net.Server[] = [];
              try {
                for (const host of hosts) {
                  servers.push(await listenOnce(host, port));
                }
                return servers;
              } catch (cause) {
                await Promise.all(servers.map(closeServer));
                throw cause;
              }
            },
            catch: (cause) =>
              errorCode(cause) === "EADDRINUSE"
                ? new ServiceHostPortInUse({ port })
                : new ServiceBindError({
                    message: `Could not bind Service port ${port}: ${errorMessage(cause)}`,
                  }),
          }).pipe(Effect.catchTag("ServiceHostPortInUse", () => Effect.succeed(null)));

        const recordServers = Effect.fnUntraced(function* (servers: ReadonlyArray<net.Server>) {
          for (const server of servers) {
            server.on("connection", onConnection);
          }
          // The supervisor: keep an idle Service's state honest, and follow
          // the record — a row that exited (stopped, workspace reaped) closes
          // the listener from here.
          const timer = yield* supervise(
            Effect.gen(function* () {
              const row = yield* forwards.byId(input.forwardId);
              if (row === null || (row.state !== "binding" && row.state !== "bound")) {
                stopSync(input.serviceId);
                return;
              }
              const verdict = yield* checkReady(adapter, target, input.ready ?? TCP_READY);
              yield* Effect.promise(() => observeVerdict(input, verdict));
            }).pipe(
              asSealantUser(input.ownerUserId),
              warnOnFailure("service host: a forward's readiness check failed"),
            ),
          );
          active.set(input.serviceId, {
            servers,
            dgrams: [],
            flows: new Map(),
            timer,
            sockets: new Set(),
            last: null,
          });
        });

        for (const port of candidates) {
          const servers = yield* bindAndRecord(input.serviceId, bindAll(port), recordServers);
          if (servers === null) {
            continue;
          }
          return {
            hostPort: port,
            boundAddresses: servers.map(serverAddress).filter((address) => address !== null),
          };
        }

        return yield* new ServiceBindError({
          message: `No free host port in ${min}..${max} on ${hosts.join(", ")}.`,
        });
      });

      /** Dial one UDP forward to a target; null when the target cannot resolve. */
      const dialUdp = (
        workspaceId: SealantWorkspaceId,
        workspacePort: number,
        host: "127.0.0.1" | "docker",
        ownerUserId: string | null,
      ): Promise<WorkspaceForward | null> =>
        runPromise(
          sealantProcesses.forwardUdp(workspaceId, workspacePort, host).pipe(
            asSealantUser(ownerUserId),
            Effect.map((forward): WorkspaceForward | null => forward),
            Effect.catch(() => Effect.succeed(null)),
            // The edge of a host bridge: its callers chain it unawaited, so a rejection here would
            // end the process (e2e8 F8). Anything else is said with its cause, then the same null.
            // An interrupt here is the runtime shutting down: the same null, never a rejection.
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.succeed(null)
                : Effect.logError("service host: a UDP forward could not be dialled").pipe(
                    Effect.annotateLogs({ workspaceId, workspacePort, cause: Cause.pretty(cause) }),
                    Effect.as(null),
                  ),
            ),
          ),
        );

      const startUdp = Effect.fn("ServiceHost.startUdp")(function* (input: ServiceStartInput) {
        const hosts = yield* validatedBindAddresses(input.bindAddresses);
        const { min, max } = settings.ports;
        const candidates = input.preferredHostPort === undefined ? [] : [input.preferredHostPort];
        for (let port = min; port <= max; port++) {
          if (port !== input.preferredHostPort) {
            candidates.push(port);
          }
        }

        const openFlow = (socket: dgram.Socket, peer: dgram.RemoteInfo): UdpFlow => {
          const flow: UdpFlow = {
            forwards: [],
            pinned: null,
            pending: [],
            dialing: 2,
            lastSeen: clock.currentTimeMillisUnsafe(),
          };
          // Both possible targets, concurrently: a native process listens on
          // the workspace loopback, inner compose publishes on the sidecar.
          // The first one that sends anything back is THE target; the other
          // forward closes. Until then outbound datagrams go to both — the
          // wrong target simply drops them, which is UDP's own contract.
          const attach = (forward: WorkspaceForward | null): void => {
            flow.dialing--;
            if (forward === null) {
              if (flow.dialing === 0) flow.pending = [];
              return;
            }
            const current = active.get(input.serviceId)?.flows.get(`${peer.address}:${peer.port}`);
            if (current !== flow || flow.pinned !== null) {
              forward.close();
              return;
            }
            flow.forwards.push(forward);
            for (const datagram of flow.pending) {
              forward.send(datagram);
            }
            if (flow.dialing === 0) flow.pending = [];
            void (async () => {
              try {
                for await (const chunk of forward.output) {
                  if (flow.pinned !== null && flow.pinned !== forward) return;
                  flow.lastSeen = clock.currentTimeMillisUnsafe();
                  if (flow.pinned === null) {
                    flow.pinned = forward;
                    flow.pending = [];
                    for (const other of flow.forwards) {
                      if (other !== forward) {
                        other.close();
                      }
                    }
                    flow.forwards = [forward];
                    // A reply is the only reachability evidence UDP has.
                    void observe(input, "reachable", "udp-reply");
                  }
                  socket.send(chunk, peer.port, peer.address);
                }
              } catch {
                // Forward died; the flow reaps on idle or service stop.
              }
            })();
          };
          void dialUdp(input.workspaceId, input.workspacePort, "127.0.0.1", input.ownerUserId).then(
            attach,
          );
          void dialUdp(input.workspaceId, input.workspacePort, "docker", input.ownerUserId).then(
            attach,
          );
          return flow;
        };

        const bindAllUdp = (port: number) =>
          Effect.tryPromise({
            try: async () => {
              const sockets: dgram.Socket[] = [];
              try {
                for (const host of hosts) {
                  const socket = dgram.createSocket(host.includes(":") ? "udp6" : "udp4");
                  await new Promise<void>((resolve, reject) => {
                    socket.once("error", reject);
                    socket.bind(port, host, () => {
                      socket.removeListener("error", reject);
                      resolve();
                    });
                  });
                  sockets.push(socket);
                }
                return sockets;
              } catch (cause) {
                await Promise.all(sockets.map(closeDatagram));
                throw cause;
              }
            },
            catch: (cause) =>
              errorCode(cause) === "EADDRINUSE"
                ? new ServiceHostPortInUse({ port })
                : new ServiceBindError({
                    message: `Could not bind UDP Service port ${port}: ${errorMessage(cause)}`,
                  }),
          }).pipe(Effect.catchTag("ServiceHostPortInUse", () => Effect.succeed(null)));

        const recordSockets = Effect.fnUntraced(function* (sockets: ReadonlyArray<dgram.Socket>) {
          for (const socket of sockets) {
            socket.on("message", (data, peer) => {
              const entry = active.get(input.serviceId);
              if (entry === undefined) {
                return;
              }
              const key = `${peer.address}:${peer.port}`;
              let flow = entry.flows.get(key);
              if (flow === undefined) {
                flow = openFlow(socket, peer);
                entry.flows.set(key, flow);
              }
              flow.lastSeen = clock.currentTimeMillisUnsafe();
              if (flow.pinned !== null) {
                flow.pinned.send(data);
                return;
              }
              // Keep replay for every candidate still dialing, including packets
              // already sent to a candidate that attached earlier.
              if (flow.dialing > 0 && flow.pending.length < UDP_PENDING_MAX) {
                flow.pending.push(data);
              }
              for (const forward of flow.forwards) {
                forward.send(data);
              }
            });
          }
          // The supervisor follows the record (row exited → close) and reaps
          // idle flows. No probe: UDP offers no handshake to observe.
          const timer = yield* supervise(
            Effect.gen(function* () {
              const row = yield* forwards.byId(input.forwardId);
              if (row === null || (row.state !== "binding" && row.state !== "bound")) {
                stopSync(input.serviceId);
                return;
              }
              const entry = active.get(input.serviceId);
              if (entry === undefined) {
                return;
              }
              const now = clock.currentTimeMillisUnsafe();
              for (const [key, flow] of entry.flows) {
                if (now - flow.lastSeen > UDP_FLOW_IDLE_MS) {
                  for (const forward of flow.forwards) {
                    forward.close();
                  }
                  entry.flows.delete(key);
                }
              }
            }).pipe(warnOnFailure("service host: idle UDP flows were not swept")),
          );
          active.set(input.serviceId, {
            servers: [],
            dgrams: sockets,
            flows: new Map(),
            timer,
            sockets: new Set(),
            last: null,
          });
        });

        for (const port of candidates) {
          const sockets = yield* bindAndRecord(input.serviceId, bindAllUdp(port), recordSockets);
          if (sockets === null) {
            continue;
          }
          return { hostPort: port, boundAddresses: sockets.map(datagramAddress) };
        }

        return yield* new ServiceBindError({
          message: `No free host port in ${min}..${max} on ${hosts.join(", ")}.`,
        });
      });

      const stop = Effect.fn("ServiceHost.stop")(function* (serviceId: ServiceId) {
        yield* sever(serviceId, "service-stopping");
        yield* Effect.sync(() => stopSync(serviceId));
      });

      return { bindAddresses, start, hold, sever, stop };
    }),
  );
}

export type ServiceBindPolicyResult =
  | { readonly ok: true; readonly addresses: ReadonlyArray<string> }
  | { readonly ok: false; readonly message: string };

const addressWithoutScope = (address: string): string => address.split("%")[0] ?? address;
const normalizedAddress = (address: string): string => addressWithoutScope(address).toLowerCase();

const isLoopbackAddress = (address: string): boolean => {
  const normalized = normalizedAddress(address);
  if (normalized === "::1") return true;
  if (net.isIP(normalized) !== 4) return false;
  return Number(normalized.split(".")[0]) === 127;
};

const isPrivateAddress = (address: string): boolean => {
  const normalized = normalizedAddress(address);
  const family = net.isIP(normalized);
  if (family === 4) {
    const parts = normalized.split(".").map(Number);
    const first = parts[0] ?? -1;
    const second = parts[1] ?? -1;
    return (
      first === 10 ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168) ||
      (first === 100 && second >= 64 && second <= 127)
    );
  }
  if (family !== 6) return false;
  const first = Number.parseInt(normalized.split(":")[0] ?? "", 16);
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
};

const localInterfaceAddresses = (): ReadonlySet<string> =>
  new Set(
    Object.values(os.networkInterfaces())
      .flatMap((entries) => entries ?? [])
      .map((entry) => normalizedAddress(entry.address)),
  );

/** Validate the complete list before any socket opens. One unsafe or stale address rejects all. */
export const validateServiceBindAddresses = (
  requested: ReadonlyArray<string>,
  assigned: ReadonlySet<string> = localInterfaceAddresses(),
): ServiceBindPolicyResult => {
  if (requested.length === 0) {
    return { ok: false, message: "Service bind policy contains no addresses." };
  }
  const seen = new Set<string>();
  const addresses: string[] = [];
  for (const raw of requested) {
    const address = raw.trim();
    const normalized = normalizedAddress(address);
    if (address === "" || net.isIP(addressWithoutScope(address)) === 0) {
      return { ok: false, message: `Service bind address "${raw}" is not a literal IP address.` };
    }
    if (normalized === "0.0.0.0" || normalized === "::") {
      return { ok: false, message: `Wildcard Service bind address "${address}" is not allowed.` };
    }
    if (!isLoopbackAddress(address) && !isPrivateAddress(address)) {
      return { ok: false, message: `Public Service bind address "${address}" is not allowed.` };
    }
    if (!isLoopbackAddress(address) && !assigned.has(normalized)) {
      return {
        ok: false,
        message: `Service bind address "${address}" is not assigned to this machine.`,
      };
    }
    if (seen.has(normalized)) {
      return { ok: false, message: `Service bind address "${address}" is duplicated.` };
    }
    seen.add(normalized);
    addresses.push(address);
  }
  return { ok: true, addresses };
};

const validatedBindAddresses = (
  requested: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<string>, ServiceBindError> => {
  const result = validateServiceBindAddresses(requested);
  return result.ok
    ? Effect.succeed(result.addresses)
    : Effect.fail(new ServiceBindError({ message: result.message }));
};

/**
 * `MEND_SERVICE_HOSTS` (comma-separated, default loopback) and the host port range
 * `MEND_SERVICE_PORT_MIN`..`MEND_SERVICE_PORT_MAX`, read once through the current `ConfigProvider`.
 * A range that is not two positive integers in order falls back to the default one.
 */
const serviceHostSettings: Effect.Effect<
  {
    readonly bindAddresses: ReadonlyArray<string>;
    readonly ports: { readonly min: number; readonly max: number };
  },
  Config.ConfigError
> = Effect.gen(function* () {
  const hosts = yield* Config.String("MEND_SERVICE_HOSTS").pipe(Config.withDefault("127.0.0.1"));
  const min = Number(
    yield* Config.String("MEND_SERVICE_PORT_MIN").pipe(Config.withDefault("43100")),
  );
  const max = Number(
    yield* Config.String("MEND_SERVICE_PORT_MAX").pipe(Config.withDefault("43999")),
  );
  return {
    bindAddresses: hosts.split(",").map((address) => address.trim()),
    ports:
      Number.isInteger(min) && Number.isInteger(max) && min > 0 && max >= min
        ? { min, max }
        : { min: 43100, max: 43999 },
  };
});

const listenOnce = (host: string, port: number): Promise<net.Server> =>
  new Promise((resolve, reject) => {
    // Half-open: a client's FIN is forwarded as one, and the answer after it still arrives.
    const server = net.createServer({ allowHalfOpen: true });
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve(server);
    });
  });

const errorCode = (cause: unknown): string | null =>
  typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : null;

const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

const closeServer = (server: net.Server): Promise<void> =>
  new Promise((resolve) => server.close(() => resolve()));

const closeDatagram = (socket: dgram.Socket): Promise<void> =>
  new Promise((resolve) => socket.close(() => resolve()));

const serverAddress = (server: net.Server): string | null => {
  const address = server.address();
  return address === null || typeof address === "string" ? null : address.address;
};

const datagramAddress = (socket: dgram.Socket): string => socket.address().address;

/** One UDP peer's relay: the dialed forwards, pinned to whichever answered. */
interface UdpFlow {
  forwards: WorkspaceForward[];
  pinned: WorkspaceForward | null;
  dialing: number;
  /** Bounded replay for candidates whose dial has not finished yet. Each
   * candidate gets its own copy until a reply pins the flow. */
  pending: Uint8Array[];
  lastSeen: number;
}

/** How many pre-dial datagrams to hold per flow before dropping. */
const UDP_PENDING_MAX = 16;

interface ActiveService {
  readonly servers: ReadonlyArray<net.Server>;
  readonly dgrams: ReadonlyArray<dgram.Socket>;
  readonly flows: Map<string, UdpFlow>;
  readonly timer: Fiber.Fiber<void>;
  /** Live relayed sockets — a shutdown must sever these or the process never exits. */
  readonly sockets: Set<net.Socket>;
  /** The last observation written, so a connection that says nothing new writes nothing. */
  last: {
    readonly state: "reachable" | "unreachable";
    readonly error: string | null;
    readonly httpStatus: number | null;
  } | null;
}

const resetSockets = (entry: ActiveService): void => {
  for (const socket of entry.sockets) {
    socket.resetAndDestroy();
  }
  entry.sockets.clear();
};

const PROBE_INTERVAL_MS = 20_000;

/** A UDP flow with no datagram either way for this long is over. */
const UDP_FLOW_IDLE_MS = 120_000;
