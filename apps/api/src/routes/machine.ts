import { access, readFile } from "node:fs/promises";
import { hostname, networkInterfaces, platform } from "node:os";

import { MachineView, MendApi, type AddressKind } from "@mend/api-contracts";
import {
  HOST_USER_NAMESPACE_FILES,
  type HostUserNamespaces,
  hostUserNamespacesOf,
} from "@mend/domain/workbench";
import { addressKindOf, isTrustedHop, NetworkConfig } from "@mend/network";
import { WorkspaceHostUserNamespaces } from "@mend/sessions";
import { DeploymentConfig, sessionRuntimeOfferOf } from "@mend/store";
import { Config, Effect, Layer, Option } from "effect";
import { HttpServerRequest } from "effect/http";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { ProjectAccess } from "../access.ts";
import { ExposureConfig } from "../exposure.ts";
import { MachineBoatReport } from "../machine-boat.ts";

/** The first IPv4 address in 100.64.0.0/10 bound to any interface. Kept for older clients. */
export const detectTailnetAddress = (
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): string | null => {
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (
        entry.family === "IPv4" &&
        !entry.internal &&
        addressKindOf(entry.address, "IPv4") === "cgnat"
      ) {
        return entry.address;
      }
    }
  }
  return null;
};

const KIND_ORDER: ReadonlyArray<AddressKind> = [
  "loopback",
  "private",
  "cgnat",
  "link-local",
  "public",
];

/** The kinds of address the host holds, each once, in a fixed order. No address leaves the server. */
export const observedAddressKinds = (
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): ReadonlyArray<AddressKind> => {
  const seen = new Set<AddressKind>();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) seen.add(addressKindOf(entry.address, entry.family));
  }
  return KIND_ORDER.filter((kind) => seen.has(kind));
};

/**
 * Whether the request that asked came through an edge in front of the web tier. This process's
 * own peer is always the web tier (loopback in the bundle, a Pod in the chart), which appends the
 * address IT saw; so that hop says nothing. What says something is the entry the web tier
 * appended: when it is a trusted hop and another entry stands before it, a proxy the operator
 * named (or one on this machine) forwarded a client. A browser that reached the web tier directly
 * leaves one entry, its own address.
 */
export const arrivedThroughAnEdge = (
  peer: string | undefined,
  forwardedFor: string | undefined,
  trustedProxies: ReadonlyArray<string>,
): boolean => {
  // Forwarded entries are believed only from a trusted hop; anything else wrote its own.
  if (peer === undefined || !isTrustedHop(peer, trustedProxies)) return false;
  const entries = (forwardedFor ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  const webTierSaw = entries.at(-1);
  return (
    entries.length >= 2 && webTierSaw !== undefined && isTrustedHop(webTierSaw, trustedProxies)
  );
};

/** Whether a browser origin names this machine's own loopback: it is reachable from here only. */
export const originOnMachine = (appUrl: string): boolean => {
  try {
    const host = new URL(appUrl).hostname;
    return host === "localhost" || host === "[::1]" || host.startsWith("127.");
  } catch {
    return false;
  }
};

/** A kernel setting file's text, or null when it is absent or unreadable. */
const readHostFile = (file: string): Effect.Effect<string | null> =>
  Effect.promise(() =>
    readFile(file, "utf8").then(
      (text) => text,
      () => null,
    ),
  );

/** Whether this host's Docker socket is there. */
const dockerSocketPresent: Effect.Effect<boolean> = Effect.promise(() =>
  access("/var/run/docker.sock").then(
    () => true,
    () => false,
  ),
);

/**
 * Whether workspaces' rootless Docker services can start on this host, when workspaces run on its
 * Docker: the bundle drives the host's daemon through its socket unless the deployment turned that
 * runtime off (`scripts/bundle-supervisor.mjs`). A container reads its host's kernel in /proc/sys,
 * so this answers for the host. Null when workspaces run elsewhere. Pure over the files' contents.
 */
export const observedHostUserNamespaces = (
  read: (file: string) => string | null,
  dockerOnThisHost: boolean,
): HostUserNamespaces | null => {
  if (!dockerOnThisHost) return null;
  const [restrict, apparmor, clone] = HOST_USER_NAMESPACE_FILES;
  return hostUserNamespacesOf({
    apparmorRestrictUnprivilegedUserns: read(restrict),
    apparmorEnabled: read(apparmor),
    unprivilegedUsernsClone: read(clone),
  });
};

/** `observedHostUserNamespaces` as the machine view carries it; undefined when workspaces run elsewhere. */
export const observedUserNamespaces = (
  ...args: Parameters<typeof observedHostUserNamespaces>
): MachineView["userNamespaces"] => userNamespacesView(observedHostUserNamespaces(...args));

/** The machine view's `userNamespaces` for what was observed. */
const userNamespacesView = (observed: HostUserNamespaces | null): MachineView["userNamespaces"] => {
  if (observed === null) return undefined;
  return observed.allowed
    ? { allowed: true, setting: null }
    : { allowed: false, setting: observed.setting };
};

/**
 * The host's user namespaces, as the machine view and the session engine read them: a launch on
 * a refusing host fails before it builds. `DOCKER_RUNTIME_ENABLED` is read once, through the
 * current `ConfigProvider`; the socket and the kernel files are read afresh on every call, so a
 * host the operator fixed answers at once.
 */
export const WorkspaceHostUserNamespacesLayer: Layer.Layer<
  WorkspaceHostUserNamespaces,
  Config.ConfigError
> = Layer.effect(
  WorkspaceHostUserNamespaces,
  Effect.gen(function* () {
    const dockerRuntimeEnabled =
      (yield* Config.String("DOCKER_RUNTIME_ENABLED").pipe(Config.withDefault(""))).trim() !==
      "false";
    return WorkspaceHostUserNamespaces.of({
      observe: () =>
        Effect.gen(function* () {
          if (!dockerRuntimeEnabled || !(yield* dockerSocketPresent)) return null;
          const contents = new Map(
            yield* Effect.forEach(
              HOST_USER_NAMESPACE_FILES,
              (file) => Effect.map(readHostFile(file), (text) => [file as string, text] as const),
              { concurrency: "unbounded" },
            ),
          );
          return observedHostUserNamespaces((file) => contents.get(file) ?? null, true);
        }),
    });
  }),
);

/**
 * The machine view. A server that offers no Docker sessions keeps the host's Docker socket for
 * image builds and resources, but its workspaces are Boat VMs that carry their own Docker engine:
 * the host's user namespaces say nothing about whether a session can start, so the view leaves
 * them out. A server that offers Docker to any organization reports them.
 */
export const readMachine = (
  exposure: NonNullable<MachineView["exposure"]>,
  t3Gateway?: MachineView["t3Gateway"],
  dockerSessionsOffered = true,
  observeUserNamespaces: () => MachineView["userNamespaces"] = () => undefined,
  sessions: Pick<MachineView, "sessionRuntimes" | "boat"> = {},
): MachineView => {
  const address = detectTailnetAddress();
  const userNamespaces = dockerSessionsOffered ? observeUserNamespaces() : undefined;
  return new MachineView({
    hostname: hostname(),
    platform: platform(),
    tailnet:
      address === null
        ? { status: "not-detected", address: null }
        : { status: "reachable", address },
    exposure,
    ...(userNamespaces === undefined ? {} : { userNamespaces }),
    ...(t3Gateway === undefined ? {} : { t3Gateway }),
    ...(sessions.sessionRuntimes === undefined
      ? {}
      : { sessionRuntimes: sessions.sessionRuntimes }),
    ...(sessions.boat === undefined ? {} : { boat: sessions.boat }),
  });
};

/** The operator's check of the server's own Boat key, now (SLNT-822). */
export const ServerBoatKeyHandlers = HttpApiBuilder.group(MendApi, "serverBoatKey", (handlers) =>
  handlers.handle("check", () =>
    Effect.gen(function* () {
      // The server's own key is its operator's (docs/adr/0003): anyone else gets a 404.
      yield* (yield* ProjectAccess).requireOperator("machine");
      return yield* (yield* MachineBoatReport).checkServerKey();
    }),
  ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "serverBoatKey">>(),
  Layer.satisfiesErrorType<never>(),
);

export const MachineHandlers = HttpApiBuilder.group(MendApi, "machine", (handlers) =>
  handlers.handle("get", () =>
    Effect.gen(function* () {
      const exposure = yield* ExposureConfig;
      const network = yield* NetworkConfig;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const trusted = exposure.trustedProxies;
      const viaProxy = arrivedThroughAnEdge(
        Option.getOrUndefined(request.remoteAddress),
        request.headers["x-forwarded-for"],
        trusted,
      );
      const offer = sessionRuntimeOfferOf(yield* DeploymentConfig);
      // Kubernetes with no offer: Sealant picks, and the host may still run Docker sessions.
      const dockerSessionsOffered = offer?.offered.includes("docker") ?? true;
      const userNamespaces = dockerSessionsOffered
        ? userNamespacesView(yield* (yield* WorkspaceHostUserNamespaces).observe())
        : undefined;
      // The server's own Boat facts are its operator's (docs/adr/0003), signed in rather than
      // through an access key, as every operator route: nobody else reads them.
      const operator = yield* (yield* ProjectAccess).requireOperator("machine").pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      const boat =
        offer?.offered.includes("boat") === true && operator
          ? yield* (yield* MachineBoatReport).read()
          : undefined;
      return readMachine(
        {
          declared: exposure.exposure,
          originScheme: network.appUrl.startsWith("https://") ? "https" : "http",
          originOnMachine: originOnMachine(network.appUrl),
          arrivedVia: viaProxy ? "trusted-proxy" : "direct",
          addressKinds: observedAddressKinds(),
          gateOpen: (yield* exposure.gate).filter((outcome) => outcome.established === "open")
            .length,
        },
        exposure.t3Gateway,
        dockerSessionsOffered,
        () => userNamespaces,
        {
          ...(offer === null
            ? {}
            : { sessionRuntimes: { offered: offer.offered, default: offer.default } }),
          ...(boat === undefined ? {} : { boat }),
        },
      );
    }),
  ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "machine">>(),
  Layer.satisfiesErrorType<never>(),
);
