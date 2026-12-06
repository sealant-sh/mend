import * as fsp from "node:fs/promises";

import { SessionRuntime, SessionRuntimeOffer } from "@mend/domain";
import { type Config, Effect, Layer, Schema } from "effect";
import * as Context from "effect/Context";

import { envRecordConfig } from "./paths.ts";

/**
 * How this Mend instance is deployed — the one fact that decides where transient things may
 * live (docs/KUBERNETES.md):
 *
 * - `local` (default): Mend runs on the machine that also runs Docker workspaces. The store is
 *   a host directory, and each session's control surface is a Unix socket under
 *   `<store>/_run/sessions/<id>` that the workspace bind-mounts at `/run/mend`.
 * - `kubernetes`: the store is an RWX claim shared with workspace Pods on other nodes. No socket
 *   is ever created on that filesystem; the session control surface is the authenticated
 *   network endpoint instead, and the workspace reaches it with a per-session token.
 */
export type DeploymentMode = "local" | "kubernetes";

/**
 * Where a session's work product is authoritative (docs/adr/0002-session-capture-store.md):
 * `captured` (the default, and the only store new installs run) makes the capture store (object
 * storage + Postgres pointers) truth and the executor a disposable cache. `colocated` keeps the
 * bind-mounted worktree as truth; it is DEPRECATED since decision 8 (2026-09-13, "captures
 * everywhere from day one") and survives only for installs that have not moved yet — the API
 * logs a warning at start and the adapters behind it are scheduled for removal. Orthogonal to
 * `mode`. `captured` needs the network session endpoint for its channel routes; as with
 * `kubernetes`, the engine enforces that, not this parser (the web tier has no listener).
 */
export type SessionStoreKind = "colocated" | "captured";

/** The store kind every install runs unless it opts back into the deprecated one. */
export const DEFAULT_SESSION_STORE: SessionStoreKind = "captured";

/** The one-line fact the API logs when the deprecated store is selected. */
export const COLOCATED_STORE_DEPRECATION =
  "MEND_SESSION_STORE=colocated is deprecated: the co-located worktree store is retired by decision 8 (docs/adr/0002-session-capture-store.md); unset the variable to run the capture store, which every new install uses.";

export interface SessionEndpointConfig {
  /** `host:port` the network session channel listens on. */
  readonly listen: string;
  /** The URL workspaces are told to use, e.g. `http://mend-session.mend.svc:3106`. */
  readonly url: string;
  /** Optional TLS for the listener (PEM paths). */
  readonly tls?: { readonly certPath: string; readonly keyPath: string } | undefined;
}

/**
 * How a captured workspace's executor dials the session channel and the object store (sealantd
 * ADR-0015 "Transport"; docs/adr/0004-access-without-a-private-network.md). The daemon dials HTTPS
 * with a verified certificate and refuses anything else, unless the launcher states otherwise:
 *
 * - `plaintext` (`MEND_EXECUTOR_NETWORK=private`): the operator's statement that the network between
 *   executors and the channel is private (a Docker network, a cluster network, a VPC), so plain HTTP
 *   may be dialled. Reported by the exposure gate as declared, never as observed.
 * - `channelCaPem` (`MEND_SESSION_ENDPOINT_CA_FILE`): the roots the channel's certificate chains to,
 *   for a channel served under a private CA.
 * - `objectCaPem` (`MEND_BLOB_STORE_CA_FILE`): the same for presigned object URLs.
 */
export interface ExecutorTransport {
  readonly plaintext: boolean;
  readonly channelCaPem: string | undefined;
  readonly objectCaPem: string | undefined;
}

export class DeploymentConfig extends Context.Service<
  DeploymentConfig,
  {
    readonly mode: DeploymentMode;
    /**
     * Where this server lets sessions run (`sessionRuntimeOfferOf` reads it): what an organization
     * may choose and what it gets until it does. Null preserves sealant selection on Kubernetes.
     */
    readonly sessionRuntimes?: SessionRuntimeOffer | null;
    /** Present when the network session channel is configured (required in kubernetes mode). */
    readonly sessionEndpoint: SessionEndpointConfig | undefined;
    readonly sessionStore: SessionStoreKind;
    /**
     * What every capture launch tells the daemon about its transport. Absent (a test fake) means
     * no statement: the daemon then requires verified HTTPS, which is the fail-closed reading.
     */
    readonly executorTransport?: ExecutorTransport;
  }
>()("@mend/store/DeploymentConfig") {
  /**
   * The deployment variables, read through the current `ConfigProvider`, and the CA bundles they
   * name, read once at startup without blocking. Malformed values stop the server (they always have).
   */
  static readonly layer: Layer.Layer<DeploymentConfig, Config.ConfigError | DeploymentConfigError> =
    Layer.effect(
      DeploymentConfig,
      Effect.gen(function* () {
        const env = yield* envRecordConfig(DEPLOYMENT_ENV_KEYS);
        const caFiles = new Map(
          yield* Effect.forEach(
            [env.MEND_SESSION_ENDPOINT_CA_FILE, env.MEND_BLOB_STORE_CA_FILE].filter(
              (file) => file !== undefined && file.trim() !== "",
            ),
            readCaFile,
            { concurrency: "unbounded" },
          ),
        );
        // The resolvers are pure and throw `DeploymentConfigError`; here it fails the layer, typed.
        return yield* Effect.try({
          try: () => ({
            ...resolveDeploymentConfig(env),
            executorTransport: resolveExecutorTransport(env, (file) => {
              const read = caFiles.get(file);
              if (read === undefined) throw new Error(`${file} was not read`);
              if ("error" in read) throw read.error;
              return read.text;
            }),
          }),
          catch: asDeploymentConfigError,
        });
      }),
    );

  static readonly layerLocal: Layer.Layer<DeploymentConfig> = Layer.succeed(DeploymentConfig, {
    mode: "local",
    sessionEndpoint: undefined,
    sessionStore: DEFAULT_SESSION_STORE,
  });

  /** The deprecated co-located store on this machine — for the tests of that adapter only. */
  static readonly layerColocated: Layer.Layer<DeploymentConfig> = Layer.succeed(DeploymentConfig, {
    mode: "local",
    sessionEndpoint: undefined,
    sessionStore: "colocated",
  });
}

/** The deployment variables contradict each other, or name a CA file Mend cannot use. */
export class DeploymentConfigError extends Schema.TaggedError<DeploymentConfigError>()(
  "DeploymentConfigError",
  { message: Schema.String },
) {}

const asDeploymentConfigError = (cause: unknown): DeploymentConfigError =>
  cause instanceof DeploymentConfigError
    ? cause
    : new DeploymentConfigError({
        message: cause instanceof Error ? cause.message : String(cause),
      });

export interface DeploymentEnvLike {
  readonly MEND_SESSION_RUNTIME?: string | undefined;
  readonly MEND_SESSION_RUNTIMES?: string | undefined;
  readonly MEND_DEPLOYMENT_MODE?: string | undefined;
  readonly MEND_SESSION_STORE?: string | undefined;
  readonly MEND_SESSION_ENDPOINT_LISTEN?: string | undefined;
  readonly MEND_SESSION_ENDPOINT_URL?: string | undefined;
  readonly MEND_SESSION_ENDPOINT_TLS_CERT?: string | undefined;
  readonly MEND_SESSION_ENDPOINT_TLS_KEY?: string | undefined;
  readonly MEND_EXECUTOR_NETWORK?: string | undefined;
  readonly MEND_SESSION_ENDPOINT_CA_FILE?: string | undefined;
  readonly MEND_BLOB_STORE_CA_FILE?: string | undefined;
}

/**
 * Pure: the transport statement from the environment, with the CA bundles read by `readFile`
 * (injected so the resolution stays testable without a filesystem).
 */
export const resolveExecutorTransport = (
  env: DeploymentEnvLike,
  readFile: (path: string) => string,
): ExecutorTransport => {
  const network = env.MEND_EXECUTOR_NETWORK?.trim();
  if (network !== undefined && network !== "" && network !== "private") {
    throw new DeploymentConfigError({
      message: `MEND_EXECUTOR_NETWORK must be "private" or unset, got "${network}".`,
    });
  }
  const pem = (variable: "MEND_SESSION_ENDPOINT_CA_FILE" | "MEND_BLOB_STORE_CA_FILE") => {
    const file = env[variable]?.trim();
    if (file === undefined || file === "") return undefined;
    let content: string;
    try {
      content = readFile(file);
    } catch (cause) {
      throw new DeploymentConfigError({
        message: `${variable} names ${file}, which could not be read: ${cause instanceof Error ? cause.message : String(cause)}`,
      });
    }
    if (!content.includes("-----BEGIN CERTIFICATE-----")) {
      throw new DeploymentConfigError({
        message: `${variable} names ${file}, which holds no PEM certificate.`,
      });
    }
    return content;
  };
  return {
    plaintext: network === "private",
    channelCaPem: pem("MEND_SESSION_ENDPOINT_CA_FILE"),
    objectCaPem: pem("MEND_BLOB_STORE_CA_FILE"),
  };
};

const isSessionRuntime = Schema.is(SessionRuntime);

/**
 * Pure: where this server lets sessions run. `MEND_SESSION_RUNTIMES` lists what organizations may
 * choose; `MEND_SESSION_RUNTIME` is what an organization gets until it chooses, the list's first
 * when unset. A server with only `MEND_SESSION_RUNTIME`, the setting before organizations chose,
 * offers that one runtime; with neither, a local install offers Docker and Kubernetes leaves the
 * choice to Sealant (null).
 */
export const resolveSessionRuntimes = (
  env: Pick<DeploymentEnvLike, "MEND_SESSION_RUNTIME" | "MEND_SESSION_RUNTIMES">,
  mode: DeploymentMode,
): SessionRuntimeOffer | null => {
  const rawDefault = env.MEND_SESSION_RUNTIME?.trim() || null;
  if (rawDefault !== null && !isSessionRuntime(rawDefault))
    throw new DeploymentConfigError({
      message: 'MEND_SESSION_RUNTIME must be "docker", "host-vm" or "boat".',
    });
  const rawList = env.MEND_SESSION_RUNTIMES?.trim() || null;
  if (rawList === null) {
    if (rawDefault !== null)
      return new SessionRuntimeOffer({ offered: [rawDefault], default: rawDefault });
    return mode === "kubernetes"
      ? null
      : new SessionRuntimeOffer({ offered: ["docker"], default: "docker" });
  }
  const offered: Array<SessionRuntime> = [];
  for (const entry of rawList.split(",").map((part) => part.trim())) {
    if (!isSessionRuntime(entry))
      throw new DeploymentConfigError({
        message: `MEND_SESSION_RUNTIMES must list one or more of "docker", "host-vm" and "boat", separated by commas, got "${rawList}".`,
      });
    if (!offered.includes(entry)) offered.push(entry);
  }
  const [first, ...rest] = offered;
  if (first === undefined)
    throw new DeploymentConfigError({
      message: "MEND_SESSION_RUNTIMES must list at least one runtime.",
    });
  if (rawDefault !== null && !offered.includes(rawDefault))
    throw new DeploymentConfigError({
      message: `MEND_SESSION_RUNTIME is "${rawDefault}", which MEND_SESSION_RUNTIMES (${offered.join(", ")}) does not offer.`,
    });
  return new SessionRuntimeOffer({ offered: [first, ...rest], default: rawDefault ?? first });
};

/**
 * Where this server lets sessions run. A configuration that does not say (a test's) offers Docker
 * locally and leaves Kubernetes to Sealant, as the environment does when nothing is set.
 */
export const sessionRuntimeOfferOf = (deployment: {
  readonly mode: DeploymentMode;
  readonly sessionRuntimes?: SessionRuntimeOffer | null;
}): SessionRuntimeOffer | null =>
  deployment.sessionRuntimes !== undefined
    ? deployment.sessionRuntimes
    : resolveSessionRuntimes({}, deployment.mode);

const LISTEN = /^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+):([0-9]{1,5})$/;

/** Pure: validate the env contract. Throws a readable error on a contradictory configuration. */
export const resolveDeploymentConfig = (
  env: DeploymentEnvLike,
): {
  readonly mode: DeploymentMode;
  readonly sessionRuntimes: SessionRuntimeOffer | null;
  readonly sessionEndpoint: SessionEndpointConfig | undefined;
  readonly sessionStore: SessionStoreKind;
} => {
  const rawMode = env.MEND_DEPLOYMENT_MODE?.trim();
  const mode: DeploymentMode =
    rawMode === undefined || rawMode === "" || rawMode === "local"
      ? "local"
      : rawMode === "kubernetes"
        ? "kubernetes"
        : (() => {
            throw new DeploymentConfigError({
              message: `MEND_DEPLOYMENT_MODE must be "local" or "kubernetes", got "${rawMode}".`,
            });
          })();
  const sessionRuntimes = resolveSessionRuntimes(env, mode);
  const rawStore = env.MEND_SESSION_STORE?.trim();
  const sessionStore: SessionStoreKind =
    rawStore === undefined || rawStore === "" || rawStore === "captured"
      ? DEFAULT_SESSION_STORE
      : rawStore === "colocated"
        ? "colocated"
        : (() => {
            throw new DeploymentConfigError({
              message: `MEND_SESSION_STORE must be "colocated" or "captured", got "${rawStore}".`,
            });
          })();
  const listen = env.MEND_SESSION_ENDPOINT_LISTEN?.trim();
  const url = env.MEND_SESSION_ENDPOINT_URL?.trim();
  // NOTE: kubernetes mode does not require the endpoint HERE — the web tier runs in kubernetes
  // mode without listening. The session ENGINE (worker) refuses to start without it, because
  // that is the process whose sessions would otherwise be unreachable.
  if (listen === undefined || listen === "") {
    return { mode, sessionRuntimes, sessionEndpoint: undefined, sessionStore };
  }
  const match = LISTEN.exec(listen);
  if (match === null || Number(match[2]) < 1 || Number(match[2]) > 65535) {
    throw new DeploymentConfigError({
      message: `MEND_SESSION_ENDPOINT_LISTEN must be host:port, got "${listen}".`,
    });
  }
  if (url === undefined || url === "") {
    throw new DeploymentConfigError({
      message:
        "MEND_SESSION_ENDPOINT_URL (the address workspaces use to reach the session channel) must be set with MEND_SESSION_ENDPOINT_LISTEN.",
    });
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new DeploymentConfigError({
      message: `MEND_SESSION_ENDPOINT_URL is not a URL: "${url}".`,
    });
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new DeploymentConfigError({
      message: "MEND_SESSION_ENDPOINT_URL must be http:// or https://.",
    });
  }
  const certPath = env.MEND_SESSION_ENDPOINT_TLS_CERT?.trim();
  const keyPath = env.MEND_SESSION_ENDPOINT_TLS_KEY?.trim();
  if ((certPath === undefined) !== (keyPath === undefined)) {
    throw new DeploymentConfigError({
      message:
        "MEND_SESSION_ENDPOINT_TLS_CERT and MEND_SESSION_ENDPOINT_TLS_KEY must be set together.",
    });
  }
  if (certPath !== undefined && parsedUrl.protocol !== "https:") {
    throw new DeploymentConfigError({
      message: "MEND_SESSION_ENDPOINT_URL must be https:// when TLS is configured.",
    });
  }
  return {
    mode,
    sessionRuntimes,
    sessionStore,
    sessionEndpoint: {
      listen,
      url: url.replace(/\/+$/, ""),
      ...(certPath !== undefined && keyPath !== undefined ? { tls: { certPath, keyPath } } : {}),
    },
  };
};

const DEPLOYMENT_ENV_KEYS = [
  "MEND_SESSION_RUNTIME",
  "MEND_SESSION_RUNTIMES",
  "MEND_DEPLOYMENT_MODE",
  "MEND_SESSION_STORE",
  "MEND_SESSION_ENDPOINT_LISTEN",
  "MEND_SESSION_ENDPOINT_URL",
  "MEND_SESSION_ENDPOINT_TLS_CERT",
  "MEND_SESSION_ENDPOINT_TLS_KEY",
  "MEND_EXECUTOR_NETWORK",
  "MEND_SESSION_ENDPOINT_CA_FILE",
  "MEND_BLOB_STORE_CA_FILE",
] as const satisfies ReadonlyArray<keyof DeploymentEnvLike>;

/** A CA bundle the environment names, read without blocking: its text, or why it could not be. */
const readCaFile = (
  file: string | undefined,
): Effect.Effect<readonly [string, { readonly text: string } | { readonly error: unknown }]> => {
  const trimmed = file?.trim() ?? "";
  return Effect.promise(() =>
    fsp.readFile(trimmed, "utf8").then(
      (text) => [trimmed, { text }] as const,
      (error: unknown) => [trimmed, { error }] as const,
    ),
  );
};
