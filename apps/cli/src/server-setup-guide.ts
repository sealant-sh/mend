import * as net from "node:net";

import type { SessionRuntime } from "@mend/domain";
import {
  DEFAULT_TAILNET_PREVIEW_PORTS,
  previewDomainOverlap,
  readPreviewPorts,
  writePreviewPorts,
} from "@mend/network";
import { type AddressKind, addressKindOf } from "@mend/network/address-kind";

import { sameBoat, type ServerBoat } from "./server-boat.ts";
import { KEEP_THE_DATA, leftoverItems, type ServerLeftovers } from "./server-docker-volumes.ts";
import {
  DECLARABLE_ITEMS,
  DEFAULT_T3_GATEWAY_PORT,
  type DeclarableItem,
  type Exposure,
  PREVIEW_PUBLISHED,
  type ServerPreview,
  parseEdgeHost,
  publishedAddress,
  t3GatewayBeyondMachine,
  type T3GatewayPlacement,
  t3GatewayPlacement,
  type Tenancy,
} from "./server-edge.ts";
import {
  DEFAULT_DOCKER_MIRROR_MAX_SIZE,
  DEFAULT_NPM_MIRROR_MAX_SIZE,
  dockerMirrorLogin,
  parseMirrorSize,
  type ServerMirrors,
} from "./server-mirrors.ts";
import { tailnetAppUrlProblem } from "./server-preview.ts";
import {
  parseRemoteEndpoints,
  sameRemoteEndpoints,
  type ServerRemoteEndpoints,
} from "./server-remote-endpoints.ts";
import { validTailscaleName, nameProblem } from "./server-tailscale.ts";
import { shellWord } from "./shared.ts";

/**
 * The guided `mend server setup`: questions in plain words on a terminal, answered one at a time,
 * whose answers become the same flags a script passes. The guide never writes anything itself.
 * It ends with the flags, the changes they make in words, and the command a script would run;
 * setup then runs those flags exactly as if they had been typed.
 *
 * Nothing here asks for a bind address. The questions are about who reaches the server; the
 * addresses, the origins, the posture and the declarations follow from the answers.
 */

/**
 * What setup decides about how the server is reached and what runs beside it: the part of the
 * server config a person chooses. Resolved from flags against the saved config by
 * `resolveSetupSettings` (server-setup.ts), so the guide's answers and a script's flags are
 * compared on the same terms.
 */
export interface SetupSettings {
  /**
   * Where an organization's new sessions run until it chooses. Setup offers docker and boat; a
   * server set to host-vm another way keeps it until the guide's question is answered.
   */
  readonly sessionRuntime?: SessionRuntime;
  /** The runtimes organizations may choose among; absent, the server offers `sessionRuntime`. */
  readonly sessionRuntimes?: ReadonlyArray<SessionRuntime>;
  /** Saved HTTPS origins and loopback listeners for remote workspaces. */
  readonly remoteEndpoints?: ServerRemoteEndpoints;
  /**
   * Boat's deployment and resources. No key is needed: each organization's owner connects its own.
   * The server's optional key of its own is given with flags only (`--boat-api-key-stdin`).
   */
  readonly boat?: ServerBoat;
  readonly bind: string;
  /** Where workspace SSH is published when not on `bind`; undefined, it follows `bind`. */
  readonly sshBind: string | undefined;
  readonly appUrl: string;
  readonly allowedOrigins: ReadonlyArray<string>;
  readonly appPort: number;
  readonly sshPort: number;
  readonly edgeHost: string | undefined;
  readonly tailscaleName?: string | undefined;
  readonly exposure: Exposure | undefined;
  readonly tenancy: Tenancy | undefined;
  readonly declared: ReadonlyArray<DeclarableItem>;
  readonly t3GatewayPort: number | undefined;
  /** The host the edge serves the gateway on; only with an edge. */
  readonly t3GatewayOrigin: string | undefined;
  readonly t3GatewayUrl?: string | undefined;
  readonly preview: ServerPreview | undefined;
  readonly mirrors: ServerMirrors;
}

const LOOPBACK = "127.0.0.1";

export const isLoopbackAddress = (address: string): boolean =>
  address === "::1" || address.startsWith("127.");

/** The kind of network a literal address belongs to (ADR 0004: an observation, nothing more). */
export const kindOfAddress = (address: string): AddressKind =>
  addressKindOf(address, net.isIPv6(address) ? "IPv6" : "IPv4");

/**
 * A literal address on the public internet. Every address (0.0.0.0, ::) is not one address, so it
 * is never one here; what it includes is the machine's own addresses.
 */
export const isPublicAddress = (address: string): boolean =>
  address !== "0.0.0.0" && address !== "::" && kindOfAddress(address) === "public";

/** An address on a network someone controls who joins: a LAN or VPN (RFC 1918, ULA), or CGNAT space. */
const isPrivateNetworkAddress = (address: string): boolean => {
  const kind = kindOfAddress(address);
  return kind === "private" || kind === "cgnat";
};

const isLoopbackName = (hostname: string): boolean =>
  hostname === "localhost" || hostname === "[::1]" || isLoopbackAddress(hostname);

const sameSet = <T>(left: ReadonlyArray<T>, right: ReadonlyArray<T>): boolean =>
  left.length === right.length && left.every((item) => right.includes(item));

const sameMirrors = (left: ServerMirrors, right: ServerMirrors): boolean =>
  left.npm?.maxSize === right.npm?.maxSize &&
  (left.npm === null) === (right.npm === null) &&
  (left.docker === null) === (right.docker === null) &&
  left.docker?.maxSize === right.docker?.maxSize &&
  dockerMirrorLogin(left.docker) === dockerMirrorLogin(right.docker);

const samePreview = (
  left: ServerPreview | undefined,
  right: ServerPreview | undefined,
): boolean => {
  if (left === undefined || right === undefined) return left === right;
  switch (left.mode) {
    case "external":
      return right.mode === "external" && left.domain === right.domain;
    case "domain":
      return (
        right.mode === "domain" &&
        left.domain === right.domain &&
        left.certificate === right.certificate &&
        left.key === right.key
      );
    case "tailnet":
      return (
        right.mode === "tailnet" &&
        left.hostname === right.hostname &&
        writePreviewPorts(left.ports) === writePreviewPorts(right.ports)
      );
  }
};

/** Where the server lets sessions run: its offered list, else its one runtime. */
const offeredOf = (settings: SetupSettings): ReadonlyArray<SessionRuntime> =>
  settings.sessionRuntimes ?? [settings.sessionRuntime ?? "docker"];

/** Each runtime as the guide names it. */
const RUNTIME_WORDS: Readonly<Record<SessionRuntime, string>> = {
  docker: "Docker",
  "host-vm": "this server's KVM",
  boat: "Boat",
};

/** The order the guide names runtimes in, whatever order the server offers them. */
const RUNTIME_ORDER: ReadonlyArray<SessionRuntime> = ["docker", "host-vm", "boat"];

/** Where sessions run, as the guide says it. */
const sessionsRunOf = (settings: SetupSettings): string => {
  const runtime = RUNTIME_WORDS[settings.sessionRuntime ?? "docker"];
  const offered = offeredOf(settings);
  return offered.length < 2
    ? runtime
    : `${RUNTIME_ORDER.filter((each) => offered.includes(each))
        .map((each) => RUNTIME_WORDS[each])
        .join(" or ")}, each organization chooses (new organizations: ${runtime})`;
};

/** Equal as settings: the lists as sets, since their order changes nothing the server reads. */
export const sameSettings = (left: SetupSettings, right: SetupSettings): boolean =>
  (left.sessionRuntime ?? "docker") === (right.sessionRuntime ?? "docker") &&
  sameSet(offeredOf(left), offeredOf(right)) &&
  sameRemoteEndpoints(left.remoteEndpoints, right.remoteEndpoints) &&
  sameBoat(left.boat, right.boat) &&
  left.bind === right.bind &&
  left.sshBind === right.sshBind &&
  left.appUrl === right.appUrl &&
  left.tailscaleName === right.tailscaleName &&
  sameSet(left.allowedOrigins, right.allowedOrigins) &&
  left.appPort === right.appPort &&
  left.sshPort === right.sshPort &&
  left.edgeHost === right.edgeHost &&
  left.exposure === right.exposure &&
  left.tenancy === right.tenancy &&
  sameSet(left.declared, right.declared) &&
  left.t3GatewayPort === right.t3GatewayPort &&
  left.t3GatewayUrl === right.t3GatewayUrl &&
  left.t3GatewayOrigin === right.t3GatewayOrigin &&
  samePreview(left.preview, right.preview) &&
  sameMirrors(left.mirrors, right.mirrors);

// ─── from settings to flags ─────────────────────────────────────────────────

/** The preview flags from one saved preview to another; the tailnet's name is observed, never a flag. */
const previewFlagsFor = (
  before: ServerPreview | undefined,
  after: ServerPreview | undefined,
): ReadonlyArray<string> => {
  switch (after?.mode) {
    case undefined:
      return before === undefined
        ? []
        : [before.mode === "tailnet" ? "--no-preview-tailnet" : "--no-preview-domain"];
    case "external":
      return samePreview(before, after) ? [] : ["--preview-domain", after.domain];
    case "domain": {
      const was = before?.mode === "domain" ? before : undefined;
      const hasCert = after.certificate !== undefined && after.key !== undefined;
      return [
        ...(after.domain === was?.domain ? [] : ["--preview-domain", after.domain]),
        ...(hasCert && (after.certificate !== was?.certificate || after.key !== was?.key)
          ? ["--preview-certificate", after.certificate, "--preview-key", after.key]
          : []),
      ];
    }
    case "tailnet": {
      const ports = writePreviewPorts(after.ports);
      const was = before?.mode === "tailnet" ? writePreviewPorts(before.ports) : undefined;
      if (ports === was) return [];
      return was === undefined && ports === DEFAULT_TAILNET_PREVIEW_PORTS
        ? ["--preview-tailnet"]
        : ["--preview-tailnet-ports", ports];
    }
  }
};

/**
 * The fewest flags that take `before` (the saved settings, or a fresh install's defaults) to
 * `after`. Setup keeps whatever a flag does not name, so only what differs is written. Setup
 * refuses the flags' result when it differs from `after`, so a gap here cannot apply silently.
 */
export const flagsFor = (before: SetupSettings, after: SetupSettings): ReadonlyArray<string> => {
  const flags: Array<string> = [];
  if (!sameSet(offeredOf(before), offeredOf(after)))
    flags.push("--session-runtimes", offeredOf(after).join(","));
  if ((before.sessionRuntime ?? "docker") !== (after.sessionRuntime ?? "docker"))
    flags.push("--session-runtime", after.sessionRuntime ?? "docker");
  // Naming Boat where sessions run turns it on with project resources; the guide never takes it away.
  if (after.boat !== undefined && after.boat.resources !== (before.boat?.resources ?? true))
    flags.push(after.boat.resources ? "--boat-resources" : "--no-boat-resources");
  if (!sameRemoteEndpoints(before.remoteEndpoints, after.remoteEndpoints)) {
    const remote = after.remoteEndpoints;
    flags.push(
      ...(remote === undefined
        ? ["--no-remote-endpoints"]
        : [
            "--session-endpoint-url",
            remote.sessionUrl,
            "--blob-store-public-url",
            remote.blobUrl,
            "--session-endpoint-port",
            String(remote.sessionPort),
            "--blob-store-port",
            String(remote.blobPort),
          ]),
    );
  }
  if (after.tailscaleName !== before.tailscaleName) {
    if (after.tailscaleName === undefined) flags.push("--no-tailscale");
    else {
      flags.push(
        ...(after.tailscaleName === "mend"
          ? ["--tailscale"]
          : ["--tailscale-name", after.tailscaleName]),
      );
      if (after.t3GatewayPort === undefined && before.t3GatewayPort === undefined)
        flags.push("--no-t3-gateway");
    }
  }
  if (after.edgeHost !== before.edgeHost)
    flags.push(...(after.edgeHost === undefined ? ["--no-edge"] : ["--edge", after.edgeHost]));
  if (after.bind !== before.bind) flags.push("--bind", after.bind);
  // Behind the edge the origin is https://<edge>, derived from --edge.
  if (
    after.tailscaleName === undefined &&
    after.edgeHost === undefined &&
    after.appUrl !== before.appUrl
  )
    flags.push("--url", after.appUrl);
  if (after.appPort !== before.appPort) flags.push("--port", String(after.appPort));
  if (after.sshPort !== before.sshPort) flags.push("--ssh-port", String(after.sshPort));
  // Naming the --bind address takes a separate SSH publication away.
  if (after.sshBind !== before.sshBind) flags.push("--ssh-bind", after.sshBind ?? after.bind);
  if (!sameSet(after.allowedOrigins, before.allowedOrigins))
    flags.push(
      ...(after.allowedOrigins.length === 0
        ? ["--origin", "none"]
        : after.allowedOrigins.flatMap((origin) => ["--origin", origin])),
    );
  if (after.exposure !== undefined && after.exposure !== before.exposure)
    flags.push("--exposure", after.exposure);
  if (after.tenancy !== undefined && after.tenancy !== before.tenancy)
    flags.push("--tenancy", after.tenancy);
  const added = after.declared.filter((item) => !before.declared.includes(item));
  const removed = before.declared.filter((item) => !after.declared.includes(item));
  if (after.declared.length === 0 && removed.length > 0) flags.push("--declare", "none");
  else {
    for (const item of added) flags.push("--declare", item);
    for (const item of removed) flags.push("--undeclare", item);
  }
  if (after.t3GatewayPort !== before.t3GatewayPort) {
    if (after.t3GatewayPort === undefined) flags.push("--no-t3-gateway");
    else if (
      before.t3GatewayPort === undefined &&
      after.t3GatewayPort === DEFAULT_T3_GATEWAY_PORT
    ) {
      // Its edge origin turns it on by itself.
      if (after.t3GatewayOrigin === undefined) flags.push("--t3-gateway");
    } else flags.push("--t3-gateway-port", String(after.t3GatewayPort));
  }
  // Turning the gateway off takes its origin with it.
  if (
    after.tailscaleName === undefined &&
    after.t3GatewayPort !== undefined &&
    after.t3GatewayUrl !== before.t3GatewayUrl
  )
    flags.push(
      ...(after.t3GatewayUrl === undefined
        ? ["--no-t3-gateway-url"]
        : ["--t3-gateway-url", after.t3GatewayUrl]),
    );
  if (after.t3GatewayPort !== undefined && after.t3GatewayOrigin !== before.t3GatewayOrigin)
    flags.push(
      ...(after.t3GatewayOrigin === undefined
        ? ["--no-t3-gateway-origin"]
        : ["--t3-gateway-origin", after.t3GatewayOrigin]),
    );
  flags.push(...previewFlagsFor(before.preview, after.preview));
  const npmBefore = before.mirrors.npm;
  const npmAfter = after.mirrors.npm;
  if (npmAfter === null && npmBefore !== null) flags.push("--no-npm-mirror");
  if (npmAfter !== null) {
    const sized = npmAfter.maxSize !== (npmBefore?.maxSize ?? DEFAULT_NPM_MIRROR_MAX_SIZE);
    if (sized) flags.push("--npm-mirror-max-size", npmAfter.maxSize);
    else if (npmBefore === null) flags.push("--npm-mirror");
  }
  const dockerBefore = before.mirrors.docker;
  const dockerAfter = after.mirrors.docker;
  if (dockerAfter === null && dockerBefore !== null) flags.push("--no-docker-mirror");
  if (dockerAfter !== null) {
    const sized = dockerAfter.maxSize !== (dockerBefore?.maxSize ?? DEFAULT_DOCKER_MIRROR_MAX_SIZE);
    if (sized) flags.push("--docker-mirror-max-size", dockerAfter.maxSize);
    else if (dockerBefore === null) flags.push("--docker-mirror");
    if (
      dockerMirrorLogin(dockerBefore) !== undefined &&
      dockerMirrorLogin(dockerAfter) === undefined
    )
      flags.push("--no-docker-hub-login");
  }
  return flags;
};

/**
 * The command a script runs for the same result. With no answer flags it carries `--yes`: without
 * a terminal and without them, a fresh install is refused rather than guessed. `given` are the
 * flags the person typed that answer no question (`--context orbstack`), carried as typed.
 */
export const setupCommandOf = (
  flags: ReadonlyArray<string>,
  given: ReadonlyArray<string> = [],
): string =>
  [
    "mend",
    "server",
    "setup",
    ...(flags.length === 0 ? ["--yes"] : flags.map(shellWord)),
    ...given.map(shellWord),
  ].join(" ");

// ─── settings in words ──────────────────────────────────────────────────────

const sshAt = (settings: SetupSettings): string => settings.sshBind ?? settings.bind;

/** Whether Remote-SSH from another machine has a port to reach. */
const sshBeyondThisMachine = (settings: SetupSettings): boolean =>
  !isLoopbackAddress(sshAt(settings));

const reachOf = (settings: SetupSettings): string =>
  settings.tailscaleName !== undefined
    ? `private HTTPS on Tailscale, ${settings.appUrl.startsWith("https://") ? settings.appUrl : "requesting " + settings.tailscaleName}`
    : settings.edgeHost !== undefined
      ? `the public internet, over HTTPS at ${settings.edgeHost} (the edge, Caddy, on 80 and 443)`
      : isLoopbackAddress(settings.bind)
        ? `this machine only, at ${settings.appUrl}`
        : `your network, at ${settings.appUrl} (listening on ${settings.bind})`;

const exposureOf = (settings: SetupSettings): string =>
  settings.exposure === undefined
    ? "none declared (the server reads private)"
    : `declared ${settings.exposure}`;

const sshOf = (settings: SetupSettings): string => {
  const at = publishedAddress(sshAt(settings), settings.sshPort);
  return sshBeyondThisMachine(settings)
    ? `published on ${at}, beyond this machine`
    : `this machine only (${at})`;
};

/** Where the gateway would be, from the settings, as setup publishes it. */
export const t3PlacementOf = (
  settings: SetupSettings,
  port: number | undefined = settings.t3GatewayPort,
): T3GatewayPlacement | undefined =>
  t3GatewayPlacement({
    bind: settings.bind,
    appUrl: settings.appUrl,
    ...(settings.edgeHost === undefined ? {} : { edgeHost: settings.edgeHost }),
    ...(settings.exposure === undefined ? {} : { exposure: settings.exposure }),
    ...(port === undefined ? {} : { t3GatewayPort: port }),
    ...(settings.t3GatewayUrl === undefined ? {} : { t3GatewayUrl: settings.t3GatewayUrl }),
    ...(settings.t3GatewayOrigin === undefined
      ? {}
      : { t3GatewayOrigin: settings.t3GatewayOrigin }),
  });

const t3Of = (settings: SetupSettings): string => {
  const placement = t3PlacementOf(settings);
  if (placement === undefined) return "off";
  if (settings.tailscaleName !== undefined)
    return (
      "on, private HTTPS on Tailscale, " +
      (settings.t3GatewayUrl ?? "requesting " + settings.tailscaleName + "-t3")
    );
  const published = publishedAddress(placement.bind, placement.port);
  if (placement.proxy) return `on, at ${placement.url} through your proxy (port on ${published})`;
  return placement.edgeHost !== undefined
    ? `on, at ${placement.url} through the edge (its port on ${published})`
    : t3GatewayBeyondMachine(placement)
      ? `on, at ${placement.url} (published on ${published})`
      : `on, at ${placement.url}, this machine only`;
};

const previewsOf = (settings: SetupSettings): string => {
  const preview = settings.preview;
  switch (preview?.mode) {
    case undefined:
      return "off";
    case "external":
      return `on, at https://*.${preview.domain} through your HTTPS proxy`;
    case "domain":
      return preview.certificate !== undefined
        ? `on, at https://*.${preview.domain} with ${preview.certificate}`
        : `on, at https://*.${preview.domain} (automatic HTTPS)`;
    case "tailnet":
      return `on, at https://${preview.hostname}:<port> through tailscale serve, a port each from ${writePreviewPorts(preview.ports)}`;
  }
};

const tenancyOf = (settings: SetupSettings): string =>
  settings.tenancy === "multi" ? "several organizations (multi)" : "one organization (single)";

const mirrorsOf = (mirrors: ServerMirrors): string => {
  const login = dockerMirrorLogin(mirrors.docker);
  return [
    `npm ${mirrors.npm === null ? "off" : `on, ${mirrors.npm.maxSize}`}`,
    `Docker Hub ${mirrors.docker === null ? "off" : `on, ${mirrors.docker.maxSize}${login === undefined ? "" : `, pulls as ${login}`}`}`,
  ].join(" · ");
};

const declaredOf = (settings: SetupSettings): string =>
  settings.declared.length === 0 ? "nothing" : settings.declared.join(", ");

const originsOf = (settings: SetupSettings): string =>
  settings.allowedOrigins.length === 0 ? "none" : settings.allowedOrigins.join(", ");

/** One row per thing setup decides, as `label` and value. */
const rowsOf = (settings: SetupSettings): ReadonlyArray<readonly [string, string]> => [
  ["reached", reachOf(settings)],
  ["sessions run", sessionsRunOf(settings)],
  ...(settings.boat === undefined
    ? []
    : [
        [
          "Boat",
          `${settings.boat.deploymentId === undefined ? "" : `VMs named ${settings.boat.deploymentId}; `}project resources ${settings.boat.resources ? "on" : "off"}`,
        ] as const,
      ]),
  ...(settings.remoteEndpoints === undefined
    ? []
    : [
        [
          "remote workspaces",
          `${settings.remoteEndpoints.sessionUrl}, ${settings.remoteEndpoints.blobUrl}; loopback ${settings.remoteEndpoints.sessionPort}, ${settings.remoteEndpoints.blobPort}`,
        ] as const,
      ]),
  ["exposure", exposureOf(settings)],
  ["workspace SSH", sshOf(settings)],
  ["T3 Code gateway", t3Of(settings)],
  ["live previews", previewsOf(settings)],
  ["organizations", tenancyOf(settings)],
  ["mirrors", mirrorsOf(settings.mirrors)],
  ["you declared", declaredOf(settings)],
  ["extra origins", originsOf(settings)],
];

const LABEL_WIDTH = 17;

/** The settings as a table: what is saved, or what a fresh install will be. */
export const settingsLines = (settings: SetupSettings): ReadonlyArray<string> =>
  rowsOf(settings)
    .filter(
      ([label]) =>
        (label !== "you declared" ||
          settings.exposure === "public" ||
          settings.declared.length > 0) &&
        (label !== "live previews" || settings.preview !== undefined) &&
        (label !== "extra origins" || settings.allowedOrigins.length > 0),
    )
    .map(([label, value]) => `  ${label.padEnd(LABEL_WIDTH)}${value}`);

/** The settings in one line, the way a person would say them. */
export const headlineOf = (settings: SetupSettings): string =>
  [
    settings.tailscaleName !== undefined
      ? reachOf(settings)
      : settings.edgeHost !== undefined
        ? `public HTTPS at ${settings.edgeHost}`
        : isLoopbackAddress(settings.bind)
          ? "this machine only"
          : `your network at ${settings.appUrl}`,
    `VS Code SSH from other machines ${sshBeyondThisMachine(settings) ? "on" : "off"}`,
    `T3 gateway ${settings.t3GatewayPort === undefined ? "off" : "on"}`,
  ].join(", ");

/** What differs between two settings, one line each: `label: before → after`. */
export const changeLines = (before: SetupSettings, after: SetupSettings): ReadonlyArray<string> => {
  const was = new Map(rowsOf(before));
  return rowsOf(after).flatMap(([label, value]) => {
    const previous = was.get(label);
    return previous === value ? [] : [`  ${label}: ${previous ?? ""} → ${value}`];
  });
};

// ─── what the guide looks at ────────────────────────────────────────────────

/** An https origin Tailscale Serve forwards, and where to. */
export interface ServeRoute {
  readonly origin: string;
  /** The https port it is served on. */
  readonly port: number;
  /** The port on this machine's loopback it forwards to; null when it goes elsewhere. */
  readonly loopbackPort: number | null;
  /** `scheme://host:port/path` it forwards to; null unless its only handler is a proxy at `/`. */
  readonly upstream: string | null;
  /** How the port listens: Tailscale ends TLS (`https`), plain `http`, a `tcp` forward, or unlisted. */
  readonly listener: "https" | "http" | "tcp" | null;
  /** Whether Funnel publishes it to the public internet. */
  readonly funnel: boolean;
}

/** What `tailscale status --json` and `tailscale serve status --json` said. */
export interface TailscaleFacts {
  readonly running: boolean;
  /** MagicDNS name, without the trailing dot. */
  readonly dnsName: string | null;
  /** The tailnet's MagicDNS suffix (`tailc79e49.ts.net`); Tailscale reports it whether or not MagicDNS is on. */
  readonly magicDnsSuffix: string | null;
  readonly magicDns: boolean;
  readonly ipv4: string | null;
  readonly ipv6: string | null;
  readonly serve: ReadonlyArray<ServeRoute>;
  /**
   * What this machine serves for each Tailscale Service (`svc:<name>`), by name. Null when
   * `tailscale serve status --json` was not read.
   */
  readonly services: ReadonlyMap<string, ReadonlyArray<ServeRoute>> | null;
}

const fieldsOf = (value: unknown): ReadonlyMap<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? new Map(Object.entries(value))
    : new Map();

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/** A Serve proxy target as a URL: `http://127.0.0.1:3105`, `localhost:3105` or `3105`. */
const proxyUrlOf = (target: string): URL | null =>
  URL.parse(
    /^\d+$/.test(target)
      ? `http://127.0.0.1:${target}`
      : /^[a-z+]+:\/\//.test(target)
        ? target
        : `http://${target}`,
  );

const loopbackPortOf = (target: string): number | null => {
  const url = proxyUrlOf(target);
  if (url === null || !isLoopbackName(url.hostname) || url.port === "") return null;
  return Number(url.port);
};

const listenerOf = (handler: ReadonlyMap<string, unknown>): ServeRoute["listener"] =>
  handler.get("HTTPS") === true
    ? "https"
    : handler.get("HTTP") === true
      ? "http"
      : typeof handler.get("TCPForward") === "string"
        ? "tcp"
        : null;

/**
 * The https routes of a serve config's `Web` (`host:port` keys, each with its `Handlers`), with the
 * listener its `TCP` entry gives the port. Funnel is on for a route when the node's `AllowFunnel`,
 * or a Service's own, names its `host:port`.
 */
const serveRoutesOf = (
  config: ReadonlyMap<string, unknown>,
  funnels: ReadonlyArray<ReadonlyMap<string, unknown>>,
): ReadonlyArray<ServeRoute> => {
  const listeners = fieldsOf(config.get("TCP"));
  return [...fieldsOf(config.get("Web")).entries()].flatMap(([hostPort, site]) => {
    const match = /^(.+):(\d+)$/.exec(hostPort);
    if (match === null) return [];
    const [, host = "", port = ""] = match;
    const handlers = fieldsOf(fieldsOf(site).get("Handlers"));
    const root = fieldsOf(handlers.get("/"));
    const proxy = root.get("Proxy");
    const only = handlers.size === 1 && root.size === 1 && typeof proxy === "string";
    const target = only ? proxyUrlOf(proxy) : null;
    return [
      {
        origin: port === "443" ? `https://${host}` : `https://${host}:${port}`,
        port: Number(port),
        loopbackPort: typeof proxy === "string" ? loopbackPortOf(proxy) : null,
        upstream: target === null ? null : `${target.protocol}//${target.host}${target.pathname}`,
        listener: listenerOf(fieldsOf(listeners.get(port))),
        funnel: funnels.some((funnel) => funnel.get(hostPort) === true),
      },
    ];
  });
};

const dnsNameOf = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value.replace(/\.$/, "") : null;

/** Tailscale's own words, read; null when the status is not Tailscale's JSON. */
export const tailscaleFactsOf = (status: string, serve: string): TailscaleFacts | null => {
  const fields = fieldsOf(parseJson(status));
  if (!fields.has("BackendState")) return null;
  const self = fieldsOf(fields.get("Self"));
  const ips = self.get("TailscaleIPs");
  const addresses = Array.isArray(ips)
    ? ips.filter((ip): ip is string => typeof ip === "string")
    : [];
  const ipv4 = addresses.find((ip) => net.isIPv4(ip));
  const ipv6 = addresses.find((ip) => net.isIPv6(ip));
  const serveJson = parseJson(serve);
  const serveFields = fieldsOf(serveJson);
  const funnel = fieldsOf(serveFields.get("AllowFunnel"));
  const read = typeof serveJson === "object" && serveJson !== null && !Array.isArray(serveJson);
  return {
    running: fields.get("BackendState") === "Running",
    dnsName: dnsNameOf(self.get("DNSName")),
    magicDnsSuffix: dnsNameOf(fieldsOf(fields.get("CurrentTailnet")).get("MagicDNSSuffix")),
    magicDns: fieldsOf(fields.get("CurrentTailnet")).get("MagicDNSEnabled") === true,
    ipv4: ipv4 ?? null,
    ipv6: ipv6 ?? null,
    serve: serveRoutesOf(serveFields, [funnel]),
    services: read
      ? new Map(
          [...fieldsOf(serveFields.get("Services")).entries()].map(([name, service]) => [
            name,
            serveRoutesOf(fieldsOf(service), [
              funnel,
              fieldsOf(fieldsOf(service).get("AllowFunnel")),
            ]),
          ]),
        )
      : null,
  };
};

/** What the guide may look at on this machine. Each is an observation, shown as one. */
export interface GuideObservations {
  /** Tailscale's facts, or null when `tailscale` did not answer. */
  readonly tailscale: () => Promise<TailscaleFacts | null>;
  /** The addresses a name resolves to here; null when it does not resolve. */
  readonly lookupHost: (host: string) => Promise<ReadonlyArray<string> | null>;
  /** This machine's own addresses, loopback excluded. */
  readonly localAddresses: () => ReadonlyArray<string>;
  /** Outbound public IPv4 address (for servers behind NAT such as Proxmox or cloud VMs). */
  readonly publicIp?: () => Promise<string | null>;
  /** Whether something on this machine already holds the port, on 127.0.0.1 unless given. */
  readonly portTaken: (port: number, address?: string) => Promise<boolean>;
  /**
   * What holds `address:port` here, in words ("another Mend, 0.27.4, answers there"), or null
   * when it is free.
   */
  readonly portHolder: (
    address: string,
    port: number,
    what: "web" | "ssh",
  ) => Promise<string | null>;
}

/** One choice as a drawn prompt shows it: its label, and its detail beside it when focused. */
export interface GuideOption<T> {
  readonly label: string;
  readonly hint?: string;
  readonly value: T;
}

/**
 * A terminal that draws its prompts (server-setup-clack.ts): choices picked with the arrow keys, a
 * Yes / No toggle, typed answers checked as they are typed, and notes in a box, all along one rail.
 * Each prompt returns null when the person cancelled (Ctrl+C, Esc).
 */
export interface GuideUi {
  readonly intro: (title: string) => void;
  readonly outro: (message: string) => void;
  /** Closes the rail on a run that stopped. */
  readonly cancel: (message: string) => void;
  readonly note: (title: string, lines: ReadonlyArray<string>) => void;
  /** A line, or lines, on the rail. */
  readonly message: (text: string) => void;
  /** An observation: what the guide looked at and saw. */
  readonly info: (text: string) => void;
  readonly warn: (text: string) => void;
  readonly select: <T>(
    question: string,
    options: ReadonlyArray<GuideOption<T>>,
    initial: number,
  ) => Promise<T | null>;
  readonly multiselect?: <T>(
    question: string,
    options: ReadonlyArray<GuideOption<T>>,
    initial: ReadonlyArray<number>,
  ) => Promise<ReadonlyArray<T> | null>;
  readonly confirm: (question: string, initial: boolean) => Promise<boolean | null>;
  /**
   * A typed answer. `preferred` is what Enter takes; `validate` returns the refusal to show under
   * the answer, or undefined to take it.
   */
  readonly text: (
    question: string,
    options: {
      readonly preferred: string | undefined;
      readonly validate: (input: string) => string | undefined;
    },
  ) => Promise<string | null>;
  readonly password?: (
    question: string,
    options: {
      readonly validate: (input: string) => string | undefined;
    },
  ) => Promise<string | null>;
}

/**
 * Where the guide talks: a line out, and one answer in (null: the terminal closed, or Ctrl+C).
 * With `ui`, the questions are drawn prompts instead; the lines and answers mean the same.
 */
export interface GuideIo {
  readonly write: (line: string) => void;
  readonly ask: (prompt: string) => Promise<string | null>;
  readonly ui?: GuideUi;
}

/** An observation: a line of its own, or drawn as one. */
export const sayObserved = (io: GuideIo, line: string): void =>
  io.ui === undefined ? io.write(line) : io.ui.info(line);

/** Lines that belong together: written one by one, or drawn as one block on the rail. */
const sayLines = (
  io: GuideIo,
  lines: ReadonlyArray<string>,
  tone: "message" | "warn" = "message",
): void => {
  if (io.ui === undefined) for (const line of lines) io.write(line);
  else io.ui[tone](reflowed(lines));
};

/** Table lines without the indent a plain terminal gives them; a note's box indents them. */
const trimmed = (lines: ReadonlyArray<string>): ReadonlyArray<string> =>
  lines.map((line) => line.trimStart());

/**
 * Lines wrapped for a plain terminal, as one text the drawn rail wraps itself: a sentence carried
 * over a line break is joined again, and an indented line, or one after a colon, keeps its own.
 */
const reflowed = (lines: ReadonlyArray<string>): string =>
  lines.reduce((text, line, index) => {
    if (index === 0) return line;
    const previous = lines[index - 1] ?? "";
    const own = line.startsWith(" ") || previous.startsWith(" ") || previous.endsWith(":");
    return `${text}${own ? "\n" : " "}${line}`;
  }, "");

/** A refusal the drawn prompts show under the answer; said as its own line where answers are typed. */
const sayRefused = (io: GuideIo, line: string): void =>
  io.ui === undefined ? io.write(`  ${line}`) : io.ui.warn(line);

export interface GuideContext {
  /** The saved settings; null on a fresh install. */
  readonly saved: SetupSettings | null;
  /** A fresh install's settings, with no flags. */
  readonly defaults: SetupSettings;
  readonly observe: GuideObservations;
  /** The settings flags give against the saved config; throws setup's own refusal. */
  readonly resolve: (flags: ReadonlyArray<string>) => SetupSettings;
  /**
   * Flags the person typed that answer no question: the Docker engine (`--context orbstack`) and
   * host flags. The run applies them, so the equivalent command says them too.
   */
  readonly given?: ReadonlyArray<string>;
  /** Setup already opened with `GUIDE_INTRO`, before the Docker engine and the host's kernel. */
  readonly introduced?: boolean;
  /** This server's KVM passed setup's host-vm checks: the runtime question offers host-vm. */
  readonly hostVm?: boolean;
  /** Running inside a remote SSH session: fresh setup leads with remote reachability, not localhost. */
  readonly remoteSession?: boolean;
  /**
   * The name Tailscale here gives live previews on the tailnet (`mend-preview.<tailnet>.ts.net`)
   * and this machine's own name; null when previews cannot be served on the tailnet here. Looked
   * at only when the answers could take them; `resolve` reads the same observation, so
   * `--preview-tailnet` resolves to this name.
   */
  readonly previewTailnet?: () => Promise<{
    readonly hostname: string;
    readonly self: string | null;
  } | null>;
}

/** First operator account created on localhost before a fresh public HTTPS edge opens. */
export interface GuideFirstAccount {
  readonly name: string;
  readonly email: string;
  readonly password?: string;
}

export type GuideOutcome =
  | {
      readonly _tag: "apply";
      readonly flags: ReadonlyArray<string>;
      /** Loopback bootstrap flags run before creating `firstAccount` on a fresh public install. */
      readonly bootstrapFlags?: ReadonlyArray<string>;
      readonly firstAccount?: GuideFirstAccount;
      /** True when the user continued before DNS pointed to this server. */
      readonly dnsPending?: boolean;
      /** Detected public IPv4 used in DNS guidance, when available. */
      readonly publicIp?: string | null;
    }
  | { readonly _tag: "stopped" }
  | { readonly _tag: "refused"; readonly message: string };

// ─── asking ─────────────────────────────────────────────────────────────────

class GuideStopped extends Error {
  readonly _tag = "GuideStopped" as const;
}

const answer = async (io: GuideIo, prompt: string): Promise<string> => {
  const line = await io.ask(prompt);
  if (line === null) throw new GuideStopped();
  return line.trim();
};

interface Choice<T> {
  readonly label: string;
  /** One line on what it means; empty when the label says it all. */
  readonly detail: string;
  readonly value: T;
}

/** Numbered choices; enter takes `preferred`, the current answer or the usual one. */
const choose = async <T>(
  io: GuideIo,
  question: string,
  choices: ReadonlyArray<Choice<T>>,
  preferred: number,
): Promise<T> => {
  if (io.ui !== undefined) {
    const picked = await io.ui.select(
      question,
      choices.map((choice) => ({
        label: choice.label,
        ...(choice.detail === "" ? {} : { hint: choice.detail }),
        value: choice.value,
      })),
      choices[preferred] === undefined ? 0 : preferred,
    );
    if (picked === null) throw new GuideStopped();
    return picked;
  }
  io.write("");
  io.write(question);
  choices.forEach((choice, index) =>
    io.write(`  ${index + 1}. ${choice.label}${choice.detail === "" ? "" : ` · ${choice.detail}`}`),
  );
  const range =
    choices.length === 1 ? "1" : choices.length === 2 ? "1 or 2" : `1-${choices.length}`;
  const fallback = choices[preferred] ?? choices[0];
  for (;;) {
    const given = await answer(io, `  ${range} [${preferred + 1}]: `);
    const picked =
      given === "" ? fallback : /^\d+$/.test(given) ? choices[Number(given) - 1] : undefined;
    if (picked !== undefined) return picked.value;
    io.write(`  "${given}" is not one of the choices.`);
  }
};

const yesNo = async (io: GuideIo, question: string, preferred: boolean): Promise<boolean> => {
  if (io.ui !== undefined) {
    const given = await io.ui.confirm(question.trim(), preferred);
    if (given === null) throw new GuideStopped();
    return given;
  }
  for (;;) {
    const given = (await answer(io, `${question} ${preferred ? "[Y/n]" : "[y/N]"} `)).toLowerCase();
    if (given === "") return preferred;
    if (given === "y" || given === "yes") return true;
    if (given === "n" || given === "no") return false;
    io.write("  y or n.");
  }
};

/** A typed answer; `parse` returns the value, or the reason it is refused. */
const typed = async <T>(
  io: GuideIo,
  question: string,
  preferred: string | undefined,
  parse: (input: string) => { readonly value: T } | { readonly refused: string },
): Promise<T> => {
  if (io.ui !== undefined) {
    const read = (raw: string): { readonly value: T } | { readonly refused: string } => {
      const input = raw.trim() === "" ? preferred : raw.trim();
      return input === undefined ? { refused: "An answer is needed here." } : parse(input);
    };
    for (;;) {
      const given = await io.ui.text(question.trim(), {
        preferred,
        validate: (raw) => {
          const parsed = read(raw);
          return "refused" in parsed ? parsed.refused : undefined;
        },
      });
      if (given === null) throw new GuideStopped();
      const parsed = read(given);
      if ("value" in parsed) return parsed.value;
      io.ui.warn(parsed.refused);
    }
  }
  for (;;) {
    const given = await answer(
      io,
      `${question}${preferred === undefined ? "" : ` [${preferred}]`}: `,
    );
    const input = given === "" ? preferred : given;
    if (input === undefined) {
      io.write("  An answer is needed here.");
      continue;
    }
    const parsed = parse(input);
    if ("value" in parsed) return parsed.value;
    io.write(`  ${parsed.refused}`);
  }
};

/** Multi-select prompt with pre-checked defaults; fallback accepts Enter (defaults), "none", or numbers. */
const multiChoose = async <T>(
  io: GuideIo,
  question: string,
  choices: ReadonlyArray<Choice<T>>,
  initialIndices: ReadonlyArray<number>,
): Promise<ReadonlyArray<T>> => {
  if (io.ui?.multiselect !== undefined) {
    const picked = await io.ui.multiselect(
      question,
      choices.map((choice) => ({
        label: choice.label,
        ...(choice.detail === "" ? {} : { hint: choice.detail }),
        value: choice.value,
      })),
      initialIndices,
    );
    if (picked === null) throw new GuideStopped();
    return picked;
  }
  io.write("");
  io.write(question);
  choices.forEach((choice, index) => {
    const mark = initialIndices.includes(index) ? "x" : " ";
    io.write(
      `  [${mark}] ${index + 1}. ${choice.label}${choice.detail === "" ? "" : ` (${choice.detail})`}`,
    );
  });
  const defaultValues = initialIndices.flatMap((index) => {
    const choice = choices[index];
    return choice === undefined ? [] : [choice.value];
  });
  for (;;) {
    const given = await answer(
      io,
      "  Select numbers separated by commas, 'none', or Enter to keep checked: ",
    );
    if (given === "") return defaultValues;
    if (given.toLowerCase() === "none") return [];
    const parts = given
      .split(/[,\s]+/)
      .map((part) => part.trim())
      .filter((part) => part !== "");
    if (parts.length > 0 && parts.every((part) => /^\d+$/.test(part))) {
      const indices = [...new Set(parts.map((part) => Number(part) - 1))];
      if (indices.every((index) => index >= 0 && index < choices.length)) {
        return indices.flatMap((index) => {
          const choice = choices[index];
          return choice === undefined ? [] : [choice.value];
        });
      }
    }
    io.write(`  "${given}" is not a valid selection.`);
  }
};

/** A masked password prompt; falls back to `typed` on non-Clack test streams. */
const typedPassword = async (
  io: GuideIo,
  question: string,
  validate: (input: string) => string | undefined,
): Promise<string> => {
  if (io.ui?.password !== undefined) {
    for (;;) {
      const given = await io.ui.password(question.trim(), { validate });
      if (given === null) throw new GuideStopped();
      const problem = validate(given);
      if (problem === undefined) return given;
      io.ui.warn(problem);
    }
  }
  for (;;) {
    const given = await answer(io, `${question}: `);
    const problem = validate(given);
    if (problem === undefined) return given;
    io.write(`  ${problem}`);
  }
};

/** Parse a user-entered domain, stripping any pasted `https://` scheme or trailing path. */
export const parseDomainInput = (input: string): string | null => {
  const cleaned = input
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .trim();
  return parseEdgeHost(cleaned);
};

// ─── the Docker engine ──────────────────────────────────────────────────────

/** How the guide opens on a fresh install. */
export const GUIDE_INTRO =
  "Mend server setup. A few questions; enter takes the answer in brackets.";

/** The guide's title where its prompts are drawn: Enter takes the highlighted answer there. */
export const GUIDE_TITLE = "Mend server setup";

/** A Docker engine on this machine that answered, as the guide offers it. */
export interface DockerEngine {
  /** Its Docker context's name: what `--context` takes. */
  readonly context: string;
  /** What it is, in a few words: OrbStack, Docker Desktop, colima, rootless Docker Engine. */
  readonly what: string;
  /** The Unix socket its context points at. */
  readonly socket: string;
  /** Whether it is the current Docker context, the one `docker` uses with no flag. */
  readonly current: boolean;
  /** What of Mend's was observed there: a server running, its volumes, nothing; null: not read. */
  readonly mend: "running" | "volumes" | "none" | null;
}

const MEND_THERE: Readonly<Record<NonNullable<DockerEngine["mend"]>, string>> = {
  running: "a Mend server runs here",
  volumes: "Mend volumes from an earlier install are here",
  none: "nothing of Mend's here yet",
};

/** One engine in one line: what it is, its socket, and what of Mend's is already there. */
export const engineNote = (engine: DockerEngine): string =>
  [
    engine.what,
    `socket ${engine.socket}`,
    ...(engine.mend === null ? [] : [MEND_THERE[engine.mend]]),
  ].join(" · ");

/**
 * Which Docker engine a fresh install runs in, asked when more than one answers here (Docker
 * Desktop beside OrbStack on one Mac). Enter takes `preferred`, the current context. Null when the
 * person stopped.
 */
export const chooseDockerEngine = async (
  io: GuideIo,
  engines: ReadonlyArray<DockerEngine>,
  preferred: string | undefined,
): Promise<string | null> => {
  const index = engines.findIndex((engine) => engine.context === preferred);
  io.write("");
  io.write(
    "Mend's server, its data and every session's workspace live in the Docker engine you choose, and stay there: another engine later means a new install.",
  );
  try {
    return await choose(
      io,
      "Which Docker should Mend run in?",
      engines.map((engine) => ({
        label: `${engine.context}${engine.current ? " (the current context)" : ""}`,
        detail: engineNote(engine),
        value: engine.context,
      })),
      index < 0 ? 0 : index,
    );
  } catch (cause) {
    if (cause instanceof GuideStopped) return null;
    throw cause;
  }
};

/**
 * A fresh install's engine holds what an earlier install left, and no installation owns it: say
 * what each thing is, the volumes as the data they may hold, and ask whether to remove them. No is
 * the answer in brackets. Null when the person stopped.
 */
export const offerLeftoverRemoval = async (
  io: GuideIo,
  leftovers: ServerLeftovers,
): Promise<boolean | null> => {
  const count = leftovers.containers.length + leftovers.networks.length + leftovers.volumes.length;
  const them = count === 1 ? "it" : "them";
  const volumes = leftovers.volumes.length;
  io.write("");
  sayLines(
    io,
    [
      `Docker context ${leftovers.dockerContext} holds what an earlier Mend install left, and no installation owns ${them}:`,
      ...leftoverItems(leftovers).map((item) => `  ${item}`),
      ...(volumes > 0
        ? [
            `The ${volumes === 1 ? "volume" : "volumes"} may hold that install's data (its database, repositories and captures). Removing ${volumes === 1 ? "it" : "them"} deletes that data for good. ${KEEP_THE_DATA}`,
          ]
        : []),
      `Setup does not install beside ${them}.`,
    ],
    "warn",
  );
  try {
    return await yesNo(io, `Remove ${them} now?`, false);
  } catch (cause) {
    if (cause instanceof GuideStopped) return null;
    throw cause;
  }
};

// ─── the questions ──────────────────────────────────────────────────────────

type Reach = "machine" | "network" | "public" | "managed";

const reachModeOf = (settings: SetupSettings): Reach =>
  settings.tailscaleName !== undefined
    ? "managed"
    : settings.edgeHost !== undefined
      ? "public"
      : isLoopbackAddress(settings.bind)
        ? "machine"
        : "network";

const without = (
  declared: ReadonlyArray<DeclarableItem>,
  item: DeclarableItem,
): ReadonlyArray<DeclarableItem> => declared.filter((entry) => entry !== item);

const withItem = (
  declared: ReadonlyArray<DeclarableItem>,
  item: DeclarableItem,
): ReadonlyArray<DeclarableItem> => (declared.includes(item) ? declared : [...declared, item]);

/** An origin as typed: a name, `name:port`, or a whole http(s) origin. */
const originOf = (input: string, port: number): string | null => {
  const withScheme = /^https?:\/\//.test(input) ? input : `http://${input}`;
  try {
    const url = new URL(withScheme);
    if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "")
      return null;
    if (url.pathname !== "/") return null;
    if (!/^https?:\/\//.test(input) && url.port === "") url.port = String(port);
    return url.origin;
  } catch {
    return null;
  }
};

/** Memoized: one look at Tailscale per run. */
const tailscaleOnce = (observe: GuideObservations): (() => Promise<TailscaleFacts | null>) => {
  let facts: Promise<TailscaleFacts | null> | undefined;
  return () => (facts ??= observe.tailscale());
};

/** Memoized: one outbound public IPv4 lookup per run, falling back to local public interfaces. */
const publicIpOnce = (observe: GuideObservations): (() => Promise<string | null>) => {
  let detected: Promise<string | null> | undefined;
  return () =>
    (detected ??= (async () => {
      const localPublic = observe
        .localAddresses()
        .find((address) => net.isIPv4(address) && isPublicAddress(address));
      if (localPublic !== undefined) return localPublic;
      if (observe.publicIp === undefined) return null;
      try {
        const ip = await observe.publicIp();
        return ip !== null && net.isIPv4(ip) && isPublicAddress(ip) ? ip : null;
      } catch {
        return null;
      }
    })());
};

/** The address the tailnet reaches this machine at: IPv4 when it has one, else IPv6. */
const tailnetAddress = (tailscale: TailscaleFacts | null): string | null =>
  tailscale?.running === true ? (tailscale.ipv4 ?? tailscale.ipv6) : null;

/** An address as a URL's host: an IPv6 literal in brackets. */
const urlHost = (address: string): string => (net.isIPv6(address) ? `[${address}]` : address);

/**
 * The settings as setup itself keeps them: an extra origin that is now the URL is no longer extra,
 * and an SSH publication on the web's own address is no separate publication. The flag resolver
 * folds both the same way, so the guide compares like with like.
 */
const settled = (settings: SetupSettings): SetupSettings => ({
  ...settings,
  sshBind: settings.sshBind === settings.bind ? undefined : settings.sshBind,
  allowedOrigins: [...new Set(settings.allowedOrigins)].filter(
    (origin) => origin !== settings.appUrl,
  ),
});

interface Asked {
  readonly io: GuideIo;
  readonly context: GuideContext;
  readonly tailscale: () => Promise<TailscaleFacts | null>;
  readonly publicIp: () => Promise<string | null>;
  readonly fresh: boolean;
  /**
   * Edge domains observed not to resolve from this machine while the person answered. An edge on
   * one cannot get a certificate, so applying it is not the answer in brackets.
   */
  readonly unresolved: Set<string>;
  /** Operator account details collected on a fresh public install so registration closes before HTTPS opens. */
  firstAccount?: GuideFirstAccount;
  /** True when the user chose "Continue anyway" before DNS pointed to this server. */
  dnsPending?: boolean;
  /** Detected public IPv4 address for this server, if known. */
  detectedPublicIp?: string | null;
}

const toThisMachine = (settings: SetupSettings): SetupSettings => ({
  ...settings,
  bind: isLoopbackAddress(settings.bind) ? settings.bind : LOOPBACK,
  sshBind: undefined,
  edgeHost: undefined,
  t3GatewayOrigin: undefined,
  preview: undefined,
  appUrl:
    settings.edgeHost === undefined && isLoopbackName(new URL(settings.appUrl).hostname)
      ? settings.appUrl
      : `http://localhost:${settings.appPort}`,
  exposure: "loopback",
  declared: without(without(settings.declared, "workspace-ssh"), "preview-gateway"),
});

/** This machine's own IPv4 addresses that are public: published there, Mend answers the internet. */
const publicAddressesHere = (asked: Asked): ReadonlyArray<string> =>
  asked.context.observe
    .localAddresses()
    .filter((address) => net.isIPv4(address) && isPublicAddress(address));

/** This machine's own IPv6 addresses that are public. */
const publicIpv6AddressesHere = (asked: Asked): ReadonlyArray<string> =>
  asked.context.observe
    .localAddresses()
    .filter((address) => net.isIPv6(address) && isPublicAddress(address));

/** A sibling preview domain beside `edgeHost` that neither holds nor sits under `edgeHost`, or null for apex domains. */
export const defaultPreviewDomainFor = (edgeHost: string): string | null => {
  const parts = edgeHost.split(".");
  if (parts.length >= 3) {
    const prefix = parts[0] === "previews" ? "preview" : "previews";
    const candidate = `${prefix}.${parts.slice(1).join(".")}`;
    const overlap = previewDomainOverlap(candidate, edgeHost);
    if (overlap === null || overlap.kind === "same-site") return candidate;
  }
  return null;
};

/**
 * DNS records and firewall ports required for a custom-domain install: Mend itself,
 * T3 Code when enabled, and wildcard live previews when enabled.
 */
export const dnsGuideLines = (
  settings: SetupSettings,
  publicIpv4s: ReadonlyArray<string>,
  publicIpv6s: ReadonlyArray<string> = [],
): ReadonlyArray<string> => {
  const edgeHost = settings.edgeHost;
  if (edgeHost === undefined) return [];
  const target = publicIpv4s[0] ?? "<your server public IP>";
  const records: Array<readonly [string, string]> = [[edgeHost, "Mend web app and API"]];
  if (settings.t3GatewayOrigin !== undefined) records.push([settings.t3GatewayOrigin, "T3 Code"]);
  if (settings.preview !== undefined && settings.preview.mode !== "tailnet")
    records.push([`*.${settings.preview.domain}`, "Live previews"]);
  const hostWidth = Math.max(...records.map(([host]) => host.length), 16) + 2;
  const lines: Array<string> = records.map(
    ([host, note]) => `  A  ${host.padEnd(hostWidth)}->  ${target}  (${note})`,
  );
  if (publicIpv6s[0] !== undefined)
    lines.push(`  AAAA  ${edgeHost} -> ${publicIpv6s[0]} (optional IPv6)`);
  const sshExposed = settings.sshBind !== undefined && !isLoopbackAddress(settings.sshBind);
  lines.push(
    sshExposed
      ? `  Firewall: open TCP ports 80, 443, and ${settings.sshPort}.`
      : "  Firewall: open TCP ports 80 and 443.",
  );
  return lines;
};

const listed = (addresses: ReadonlyArray<string>): string =>
  addresses.length === 1
    ? `${addresses[0]} is a public address`
    : `${addresses.join(", ")} are public addresses`;

/**
 * Where a network install listens. Offered are only addresses of a network someone controls who
 * joins: the tailnet, a LAN or VPN address, carrier-grade NAT space. A public address never is:
 * published there, Mend answers the internet whatever is declared, and a fresh install's
 * registration is open to whoever arrives first. Null when this machine has none to offer.
 */
const askNetwork = async (asked: Asked, settings: SetupSettings): Promise<SetupSettings | null> => {
  const { io } = asked;
  const tailscale = await asked.tailscale();
  io.write("");
  if (tailscale === null) sayObserved(io, "Observed: tailscale did not answer on this machine.");
  else if (!tailscale.running)
    sayObserved(
      io,
      "Observed: Tailscale is installed here and not running (tailscale up starts it).",
    );
  else
    sayObserved(
      io,
      `Observed: Tailscale is up; this machine is ${tailscale.dnsName ?? "unnamed"} at ${[tailscale.ipv4, tailscale.ipv6].filter((ip) => ip !== null).join(" and ") || "no address"} on your tailnet.`,
    );
  const tailnet = tailnetAddress(tailscale);
  const others = asked.context.observe
    .localAddresses()
    .filter(
      (address) => net.isIPv4(address) && address !== tailnet && isPrivateNetworkAddress(address),
    );
  const exposed = publicAddressesHere(asked);
  if (exposed.length > 0)
    sayObserved(
      io,
      `Observed: ${listed(exposed)}. Published there, Mend answers the internet, not a network you control who joins, so setup does not offer ${exposed.length === 1 ? "it" : "them"} here.`,
    );
  const port = settings.appPort;
  // Where a network install listens now stays a choice, whatever this machine's addresses are,
  // unless it is a public address.
  const listening =
    reachModeOf(settings) === "network" &&
    settings.bind !== "0.0.0.0" &&
    settings.bind !== tailnet &&
    !others.includes(settings.bind) &&
    !isPublicAddress(settings.bind)
      ? settings.bind
      : null;
  // Every address includes the public ones: offered where this machine holds none, or kept where
  // it listens now, said as what it includes.
  const everyAddress = exposed.length === 0 || settings.bind === "0.0.0.0";
  const choices: ReadonlyArray<Choice<{ readonly bind: string; readonly host: string | null }>> = [
    ...(listening === null
      ? []
      : [
          {
            label: `where it listens now, ${listening}`,
            detail: "keeps the address it is published on",
            value: { bind: listening, host: urlHost(listening) },
          },
        ]),
    ...(tailnet === null
      ? []
      : [
          {
            label: `over Tailscale, as ${tailscale?.dnsName ?? tailnet}`,
            detail: `listens on ${tailnet}, this machine's tailnet address, and is published there only`,
            value: { bind: tailnet, host: tailscale?.dnsName ?? urlHost(tailnet) },
          },
        ]),
    ...others.map((address) => ({
      label: `on this network address, ${address}`,
      detail: `listens on ${address} only, and is published on that address`,
      value: { bind: address, host: address },
    })),
    ...(everyAddress
      ? [
          {
            label: "on every address of this machine",
            detail:
              exposed.length === 0
                ? "listens on 0.0.0.0, every address: who reaches it is up to your network and firewall"
                : `listens on 0.0.0.0, every address, and that includes ${exposed.join(", ")}, which the internet reaches`,
            value: { bind: "0.0.0.0", host: null },
          },
        ]
      : []),
  ];
  if (choices.length === 0) return null;
  const current = choices.findIndex((choice) => choice.value.bind === settings.bind);
  const picked = await choose(
    io,
    "Which network do people reach it on?",
    choices,
    current < 0 ? 0 : current,
  );
  const keepsUrl = picked.bind === settings.bind && reachModeOf(settings) === "network";
  const preferred = keepsUrl
    ? settings.appUrl
    : picked.host !== null
      ? `http://${picked.host}:${port}`
      : others[0] === undefined
        ? undefined
        : `http://${others[0]}:${port}`;
  const appUrl = await typed(
    io,
    "The address people open in a browser",
    preferred,
    (input): { readonly value: string } | { readonly refused: string } => {
      const origin = originOf(input, port);
      if (origin === null)
        return { refused: `"${input}" is not a name, an address or an http(s) origin.` };
      if (isLoopbackName(new URL(origin).hostname))
        return {
          refused:
            "That address names this machine itself; give a name or an address other machines use.",
        };
      return { value: origin };
    },
  );
  // SSH keeps what was saved: on the web's address it follows the new one, and published apart
  // (loopback only, the tailnet, every address) it stays where it is until the SSH question moves it.
  const followsWeb = settings.sshBind === undefined && !isLoopbackAddress(settings.bind);
  return settled({
    ...settings,
    bind: picked.bind,
    sshBind:
      followsWeb || reachModeOf(settings) === "machine"
        ? undefined
        : (settings.sshBind ?? settings.bind),
    edgeHost: undefined,
    t3GatewayOrigin: undefined,
    preview: undefined,
    declared: without(settings.declared, "preview-gateway"),
    appUrl,
    exposure: "private",
  });
};

/** Said when "my private network" finds no address of one here. */
const NO_PRIVATE_NETWORK = [
  "This machine has no address on a private network: no tailnet, no LAN or VPN address. Mend can",
  "still be reached from other machines without publishing it to the internet:",
  "  - join this machine to a tailnet (tailscale up), then run mend server setup again;",
  "  - or choose the public internet, with HTTPS: the edge serves it on your domain, behind the public exposure gate.",
];

const askPublic = async (asked: Asked, settings: SetupSettings): Promise<SetupSettings> => {
  const { io } = asked;
  io.write("");
  io.write(
    "Mend runs an edge, Caddy, on ports 80 and 443 of every address. It gets and renews a certificate for your domain and forwards to Mend, which stays on 127.0.0.1.",
  );
  const domain = await typed(io, "Your domain for Mend", settings.edgeHost, (input) => {
    const host = parseEdgeHost(input);
    return host === null
      ? {
          refused: `"${input}" is not a DNS name a certificate can be issued for, such as mend.example.com.`,
        }
      : { value: host };
  });
  const resolved = await asked.context.observe.lookupHost(domain);
  const own = asked.context.observe.localAddresses();
  if (resolved === null || resolved.length === 0) asked.unresolved.add(domain);
  else asked.unresolved.delete(domain);
  if (resolved === null || resolved.length === 0) {
    const targetIp = publicAddressesHere(asked)[0] ?? "<this server's public IP>";
    sayObserved(
      io,
      `Observed: ${domain} does not resolve from this machine. Caddy cannot get a certificate until its DNS points here (add A ${domain} -> ${targetIp} and open ports 80 and 443).`,
    );
  } else if (resolved.some((address) => own.includes(address)))
    sayObserved(
      io,
      `Observed: ${domain} resolves to ${resolved.join(", ")}, an address of this machine.`,
    );
  else
    sayObserved(
      io,
      `Observed: ${domain} resolves to ${resolved.join(", ")}; this machine's own addresses are ${own.length === 0 ? "none" : own.join(", ")}. Setup cannot see a NAT or a load balancer in front of this machine; Caddy gets its certificate once 80 and 443 on this machine answer from the internet.`,
    );
  if (settings.edgeHost === undefined) {
    const taken = [];
    for (const port of [80, 443]) if (await asked.context.observe.portTaken(port)) taken.push(port);
    sayObserved(
      io,
      taken.length === 0
        ? "Observed: nothing on this machine listens on 80 or 443 yet."
        : `Observed: something on this machine already listens on ${taken.join(" and ")}; the edge needs ${taken.length === 1 ? "it" : "them"}.`,
    );
  }
  // The web goes back to loopback behind the edge; SSH stays where it was published until the
  // SSH question that follows moves it.
  const publicSettings = settled({
    ...settings,
    edgeHost: domain,
    appUrl: `https://${domain}`,
    bind: isLoopbackAddress(settings.bind) ? settings.bind : LOOPBACK,
    sshBind: reachModeOf(settings) === "machine" ? undefined : sshAt(settings),
    exposure: "public",
  });
  return askSsh(asked, publicSettings);
};

/**
 * Remote-SSH from other machines: workspace SSH is a port of its own, published on loopback, on
 * the web's address, on the tailnet or on every address. On a public install, publishing it beyond
 * loopback needs a statement Mend cannot check.
 */
const askSsh = async (
  asked: Asked,
  settings: SetupSettings,
  publishedBefore: string = sshAt(settings),
): Promise<SetupSettings> => {
  const { io } = asked;
  const tailnet = tailnetAddress(await asked.tailscale());
  const exposed = publicAddressesHere(asked);
  const port = settings.sshPort;
  const web = isLoopbackAddress(settings.bind) ? null : settings.bind;
  const candidates: ReadonlyArray<Choice<string>> = [
    {
      label: "no, this machine only",
      detail: `SSH on ${publishedAddress(LOOPBACK, port)}`,
      value: LOOPBACK,
    },
    ...(web === null || web === "0.0.0.0" || web === tailnet
      ? []
      : [
          {
            label: "yes, on the same address as the web",
            detail: `SSH on ${publishedAddress(web, port)}`,
            value: web,
          },
        ]),
    ...(tailnet === null
      ? []
      : [
          {
            label: "yes, over Tailscale only",
            detail: `SSH on ${publishedAddress(tailnet, port)}, the tailnet address`,
            value: tailnet,
          },
        ]),
    {
      label: "yes, from any network",
      detail:
        exposed.length === 0
          ? `SSH on ${publishedAddress("0.0.0.0", port)}, every address: who reaches it is up to your network and firewall`
          : `SSH on ${publishedAddress("0.0.0.0", port)}, every address, and that includes ${exposed.join(", ")}, which the internet reaches`,
      value: "0.0.0.0",
    },
  ];
  // Where SSH was published before this run's answers is the default, so moving the web does not
  // move SSH with it unasked; published somewhere none of these name, that stays a choice.
  const at = publishedBefore;
  const choices: ReadonlyArray<Choice<string>> =
    isLoopbackAddress(at) || candidates.some((choice) => choice.value === at)
      ? candidates
      : [
          ...candidates,
          {
            label: "yes, where it is published now",
            detail: `SSH on ${publishedAddress(at, port)}`,
            value: at,
          },
        ];
  // On a public install, SSH beyond this machine needs a statement the next question asks for and
  // leaves unmade by default; the default here is where that leaves it, this machine.
  const stated = settings.declared.includes("workspace-ssh");
  const current =
    isLoopbackAddress(at) || (settings.exposure === "public" && !stated)
      ? 0
      : choices.findIndex((choice) => choice.value === at);
  const chosen = await choose(
    io,
    `Should VS Code Remote-SSH and mend ssh reach sessions from other machines?${settings.edgeHost === undefined ? " Workspace SSH" : " The edge carries HTTPS only; workspace SSH"} is a port of its own.`,
    choices,
    current < 0 ? 0 : current,
  );
  const onLoopback = (): SetupSettings =>
    settled({
      ...settings,
      sshBind: isLoopbackAddress(settings.bind) ? undefined : LOOPBACK,
      declared: without(settings.declared, "workspace-ssh"),
    });
  if (isLoopbackAddress(chosen)) return onLoopback();
  if (settings.exposure !== "public") return settled({ ...settings, sshBind: chosen });
  const declared = stated && at === chosen;
  const checked = await choose(
    io,
    `Mend cannot see who reaches ${publishedAddress(chosen, port)} from outside, and a public server does not start until you state that you checked (the exposure gate's workspace-ssh item).`,
    [
      {
        label: "I checked it from a network that should not reach it",
        detail: "declares workspace-ssh",
        value: true,
      },
      { label: "not yet", detail: "SSH stays on this machine for now", value: false },
    ],
    declared ? 0 : 1,
  );
  return checked
    ? settled({
        ...settings,
        sshBind: chosen,
        declared: withItem(settings.declared, "workspace-ssh"),
      })
    : onLoopback();
};

/**
 * Origins Tailscale Serve forwards to Mend's port here, offered as extra browser origins. A Funnel
 * route is public: it is offered with No as the answer, said as public, and not at all on a fresh
 * install, whose registration is open to whoever reaches it first.
 */
const offerServeOrigins = async (asked: Asked, settings: SetupSettings): Promise<SetupSettings> => {
  const tailscale = await asked.tailscale();
  let next = settings;
  for (const route of tailscale?.serve ?? []) {
    if (
      route.loopbackPort !== settings.appPort ||
      route.origin === next.appUrl ||
      next.allowedOrigins.includes(route.origin)
    )
      continue;
    asked.io.write("");
    if (!route.funnel) {
      sayObserved(
        asked.io,
        `Observed: Tailscale Serve forwards ${route.origin} to Mend's port here.`,
      );
      if (await yesNo(asked.io, `Allow ${route.origin} as a browser origin too?`, true))
        next = { ...next, allowedOrigins: [...next.allowedOrigins, route.origin] };
      continue;
    }
    sayObserved(
      asked.io,
      `Observed: Tailscale Serve forwards ${route.origin} to Mend's port here, and Tailscale's settings have Funnel on for it: it is public, reached from the internet as well as your tailnet.`,
    );
    if (asked.fresh) {
      sayLines(
        asked.io,
        [
          "Setup does not add a public origin to a fresh install: until the first account exists, whoever reaches it first can register it. Create the first account on this machine, then run mend server setup again.",
        ],
        "warn",
      );
      continue;
    }
    asked.io.write(
      `As a browser origin, Mend is used from the internet through it while the exposure is declared ${next.exposure ?? "private"}, and the public exposure gate is not evaluated. For public use, choose the public internet, with HTTPS.`,
    );
    if (
      await yesNo(asked.io, `Allow ${route.origin}, a public origin, as a browser origin?`, false)
    )
      next = { ...next, allowedOrigins: [...next.allowedOrigins, route.origin] };
  }
  return next;
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+$/;
const MIN_PASSWORD_LENGTH = 8;

const askFirstAccount = async (asked: Asked): Promise<GuideFirstAccount> => {
  const { io } = asked;
  io.write("");
  sayLines(io, [
    "Create your admin account first. Setup registers it locally before opening ports 80 and 443, so nobody else can claim the server.",
  ]);
  const name = await typed(io, "Your name", undefined, (input) =>
    input.trim() === "" ? { refused: "Enter your name." } : { value: input.trim() },
  );
  const email = await typed(io, "Your email", undefined, (input) =>
    EMAIL_RE.test(input.trim())
      ? { value: input.trim() }
      : { refused: `"${input}" is not a valid email address.` },
  );
  const password = await typedPassword(io, "Your password", (input) =>
    input.length < MIN_PASSWORD_LENGTH
      ? `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`
      : undefined,
  );
  await typedPassword(io, "Confirm password", (input) =>
    input !== password ? "Passwords do not match." : undefined,
  );
  return { name, email, password };
};

const askDomainName = (
  io: GuideIo,
  question: string,
  preferred: string | undefined,
): Promise<string> =>
  typed(io, question, preferred, (input) => {
    const host = parseDomainInput(input);
    return host === null ? { refused: "Enter a domain like mend.example.com." } : { value: host };
  });

const askPreviewDomainName = (
  io: GuideIo,
  edgeHost: string,
  preferred: string | undefined,
): Promise<string> =>
  typed(io, "Domain for live previews", preferred, (input) => {
    const host = parseDomainInput(input);
    if (host === null) return { refused: "Enter a domain like previews.example.net." };
    const overlap = previewDomainOverlap(host, edgeHost);
    if (overlap !== null && overlap.kind !== "same-site") {
      return {
        refused: `${host} overlaps with ${edgeHost}. Use a sibling subdomain or a separate domain.`,
      };
    }
    return { value: host };
  });

type FreshExtra = "t3" | "ssh" | "previews";

/** Build fresh-install public settings from domain and chosen extras. */
const applyFreshPublicExtras = (
  base: SetupSettings,
  domain: string,
  extras: ReadonlySet<FreshExtra>,
  previewDomain: string | null,
): SetupSettings => {
  const hasT3 = extras.has("t3");
  const hasSsh = extras.has("ssh");
  const hasPreviews = extras.has("previews") && previewDomain !== null;
  let declared = without(without(base.declared, "workspace-ssh"), "preview-gateway");
  if (hasSsh) declared = withItem(declared, "workspace-ssh");
  if (hasPreviews) declared = withItem(declared, "preview-gateway");
  return settled({
    ...base,
    bind: isLoopbackAddress(base.bind) ? base.bind : LOOPBACK,
    edgeHost: domain,
    appUrl: `https://${domain}`,
    exposure: "public",
    sshBind: hasSsh ? "0.0.0.0" : undefined,
    t3GatewayPort: hasT3 ? (base.t3GatewayPort ?? DEFAULT_T3_GATEWAY_PORT) : undefined,
    t3GatewayOrigin: hasT3 ? `t3.${domain}` : undefined,
    t3GatewayUrl: undefined,
    preview: hasPreviews ? { mode: "domain", domain: previewDomain } : undefined,
    declared,
  });
};

const showDnsRecords = (
  io: GuideIo,
  settings: SetupSettings,
  publicIp: string | null,
  publicIpv6s: ReadonlyArray<string>,
): void => {
  const target = publicIp ?? "<your server public IP>";
  const records = dnsGuideLines(settings, publicIp === null ? [] : [publicIp], publicIpv6s);
  io.write("");
  sayLines(io, [`Point these DNS records at ${target} (DNS only, not proxied):`, ...records]);
};

const hostPointsHere = (
  resolved: ReadonlyArray<string> | null,
  expectedTargets: ReadonlyArray<string>,
): boolean => {
  if (resolved === null || resolved.length === 0) return false;
  if (expectedTargets.length === 0) return true;
  return resolved.some((address) => expectedTargets.includes(address));
};

/**
 * Step 4 of fresh custom-domain setup: print exact DNS records, check live DNS, and if not
 * pointing here yet let the user re-check, continue anyway, or change the domain in place.
 */
const checkDnsLoop = async (
  asked: Asked,
  base: SetupSettings,
  initialDomain: string,
  extras: ReadonlySet<FreshExtra>,
  initialPreviewDomain: string | null,
  customPreviewDomain: boolean,
): Promise<SetupSettings> => {
  const { io } = asked;
  const publicIp = await asked.publicIp();
  asked.detectedPublicIp = publicIp;
  const publicIpv6s = publicIpv6AddressesHere(asked);
  const expectedTargets =
    publicIp !== null ? [publicIp, ...publicIpv6s] : asked.context.observe.localAddresses();

  let domain = initialDomain;
  let previewDomain = initialPreviewDomain;
  let candidate = applyFreshPublicExtras(base, domain, extras, previewDomain);
  showDnsRecords(io, candidate, publicIp, publicIpv6s);

  for (;;) {
    const hostsToCheck = [
      domain,
      ...(candidate.t3GatewayOrigin === undefined ? [] : [candidate.t3GatewayOrigin]),
    ];
    const results = await Promise.all(
      hostsToCheck.map(async (host) => ({
        host,
        resolved: await asked.context.observe.lookupHost(host),
      })),
    );
    const mismatches = results.filter(({ resolved }) => !hostPointsHere(resolved, expectedTargets));
    if (mismatches.length === 0) {
      asked.unresolved.delete(domain);
      asked.dnsPending = false;
      sayObserved(
        io,
        publicIp !== null
          ? `DNS points to this server (${publicIp}).`
          : `DNS for ${domain} is ready.`,
      );
      return candidate;
    }

    const detailLines = mismatches.map(({ host, resolved }) => {
      if (resolved === null || resolved.length === 0) {
        return `${host} has no DNS record yet.`;
      }
      return publicIp !== null
        ? `${host} currently points to ${resolved.join(", ")} instead of ${publicIp}.`
        : `${host} currently points to ${resolved.join(", ")}.`;
    });
    sayLines(
      io,
      [...detailLines, "Make sure each record is set to DNS only, not proxied."],
      "warn",
    );

    const action = await choose(
      io,
      "DNS is not pointing to this server yet. What would you like to do?",
      [
        {
          label: "Check DNS again",
          detail: "run the lookup again after updating your DNS records",
          value: "recheck" as const,
        },
        {
          label: "Continue anyway",
          detail: "install now; HTTPS starts automatically once DNS updates",
          value: "continue" as const,
        },
        {
          label: "Change domain",
          detail: "enter a different domain name",
          value: "change" as const,
        },
      ],
      0,
    );
    if (action === "recheck") continue;
    if (action === "continue") {
      asked.unresolved.add(domain);
      asked.dnsPending = true;
      return candidate;
    }
    domain = await askDomainName(io, "Your domain", domain);
    if (extras.has("previews") && !customPreviewDomain) {
      previewDomain =
        defaultPreviewDomainFor(domain) ??
        (await askPreviewDomainName(io, domain, previewDomain ?? undefined));
    }
    candidate = applyFreshPublicExtras(base, domain, extras, previewDomain);
    showDnsRecords(io, candidate, publicIp, publicIpv6s);
  }
};

/**
 * Clean 6-step fresh install flow:
 * 1. Access (This computer only / Private over Tailscale / Your own domain)
 * 2. Domain (custom domain only)
 * 3. Extras (all pre-checked, user can untick)
 * 4. Live DNS check loop (custom domain only)
 * 5. Admin account with masked password (custom domain only)
 * 6. Review and quiet install (handled in runGuide + guidedRun)
 */
const walkFresh = async (asked: Asked, settings: SetupSettings): Promise<SetupSettings> => {
  const { io } = asked;
  const preferredAccess = asked.context.remoteSession === true ? 2 : 0;
  const access = await choose(
    io,
    "How will you reach Mend?",
    [
      {
        label: "This computer only",
        detail: `Open http://localhost:${settings.appPort} on this computer`,
        value: "machine" as const,
      },
      {
        label: "Private over Tailscale",
        detail: "Private HTTPS on your tailnet. No domain needed",
        value: "managed" as const,
      },
      {
        label: "Your own domain (HTTPS)",
        detail: "Automatic HTTPS with Caddy on ports 80 and 443",
        value: "public" as const,
      },
    ],
    preferredAccess,
  );

  if (access === "machine") {
    const picked = await multiChoose<FreshExtra>(
      io,
      "Extras to include",
      [
        {
          label: "T3 Code",
          detail: `http://127.0.0.1:${settings.t3GatewayPort ?? DEFAULT_T3_GATEWAY_PORT}`,
          value: "t3",
        },
      ],
      [0],
    );
    const local = toThisMachine(settings);
    return settled({
      ...local,
      t3GatewayPort: picked.includes("t3")
        ? (settings.t3GatewayPort ?? DEFAULT_T3_GATEWAY_PORT)
        : undefined,
    });
  }

  if (access === "managed") {
    sayLines(io, [
      "Turn on MagicDNS and HTTPS certificates in Tailscale. After setup starts, sign in once for Mend and once more if you include T3 Code.",
    ]);
    const name = await typed(io, "Tailscale device name", "mend", (input) =>
      validTailscaleName(input) ? { value: input } : { refused: nameProblem },
    );
    const picked = await multiChoose<FreshExtra>(
      io,
      "Extras to include",
      [
        {
          label: "T3 Code",
          detail: `${name}-t3 on Tailscale`,
          value: "t3",
        },
      ],
      [0],
    );
    return settled({
      ...toThisMachine(settings),
      bind: LOOPBACK,
      exposure: "private",
      tailscaleName: name,
      t3GatewayUrl: undefined,
      t3GatewayPort: picked.includes("t3")
        ? (settings.t3GatewayPort ?? DEFAULT_T3_GATEWAY_PORT)
        : undefined,
    });
  }

  // Step 2: Domain
  const domain = await askDomainName(io, "Your domain", settings.edgeHost);
  const derivedPreview = defaultPreviewDomainFor(domain);
  const previewHint =
    derivedPreview !== null
      ? `*.${derivedPreview} with automatic HTTPS`
      : "choose a preview domain with automatic HTTPS";

  // Step 3: Extras (all 3 pre-checked by default)
  const pickedExtras = await multiChoose<FreshExtra>(
    io,
    "Extras to include",
    [
      {
        label: "T3 Code",
        detail: `t3.${domain}`,
        value: "t3",
      },
      {
        label: "Workspace SSH",
        detail: `port ${settings.sshPort} for VS Code and mend ssh`,
        value: "ssh",
      },
      {
        label: "Live previews",
        detail: previewHint,
        value: "previews",
      },
    ],
    [0, 1, 2],
  );
  const extras = new Set<FreshExtra>(pickedExtras);
  let previewDomain: string | null = null;
  let customPreviewDomain = false;
  if (extras.has("previews")) {
    if (derivedPreview !== null) {
      previewDomain = derivedPreview;
    } else {
      previewDomain = await askPreviewDomainName(io, domain, undefined);
      customPreviewDomain = true;
    }
  }

  // Step 4: Live DNS check loop
  const configured = await checkDnsLoop(
    asked,
    settings,
    domain,
    extras,
    previewDomain,
    customPreviewDomain,
  );

  // Step 5: Admin account (masked password)
  asked.firstAccount = await askFirstAccount(asked);
  return configured;
};

/** Clean, plain-English summary rows for the fresh-install "Ready to install" box. */
const freshSummaryLines = (
  settings: SetupSettings,
  firstAccount: GuideFirstAccount | undefined,
): ReadonlyArray<string> => {
  const rows: Array<readonly [string, string]> = [];
  if (settings.tailscaleName !== undefined) {
    rows.push(["Access", `Private over Tailscale (${settings.tailscaleName})`]);
  } else if (settings.edgeHost !== undefined) {
    rows.push(["Domain", `https://${settings.edgeHost}`]);
  } else if (isLoopbackAddress(settings.bind)) {
    rows.push(["Access", `This computer only (${settings.appUrl})`]);
  } else {
    rows.push(["Access", `${settings.appUrl} (listening on ${settings.bind})`]);
  }
  const t3Placement = t3PlacementOf(settings);
  if (t3Placement === undefined) {
    rows.push(["T3 Code", "off"]);
  } else if (settings.tailscaleName !== undefined) {
    rows.push(["T3 Code", `${settings.tailscaleName}-t3 on Tailscale`]);
  } else {
    rows.push(["T3 Code", t3Placement.url]);
  }
  if (settings.preview !== undefined) {
    rows.push([
      "Live previews",
      settings.preview.mode === "tailnet"
        ? `https://${settings.preview.hostname}:<port>`
        : `https://*.${settings.preview.domain}`,
    ]);
  }
  if (settings.edgeHost !== undefined || sshBeyondThisMachine(settings)) {
    rows.push([
      "Workspace SSH",
      sshBeyondThisMachine(settings) ? `port ${settings.sshPort}` : "this computer only",
    ]);
  }
  if (firstAccount !== undefined) {
    rows.push(["Admin", `${firstAccount.name} <${firstAccount.email}>`]);
  }
  rows.push(["Workspaces", sessionsRunOf(settings)]);
  rows.push(["Caches", mirrorsOf(settings.mirrors)]);
  const width = 16;
  return rows.map(([label, value]) => `  ${label.padEnd(width)}${value}`);
};

const defaultFreshReachIndex = async (asked: Asked): Promise<number> => {
  if (asked.context.remoteSession !== true) return 0;
  if (publicAddressesHere(asked).length > 0) return 2;
  if (tailnetAddress(await asked.tailscale()) !== null) return 1;
  return 3;
};

const askReach = async (asked: Asked, settings: SetupSettings): Promise<SetupSettings> => {
  const preferred = asked.fresh
    ? await defaultFreshReachIndex(asked)
    : ["machine", "network", "public", "managed"].indexOf(reachModeOf(settings));
  const reach = await choose(
    asked.io,
    "How will people reach this Mend?",
    [
      {
        label: "just this machine",
        detail: `a browser here opens http://localhost:${settings.appPort}`,
        value: "machine" as const,
      },
      {
        label: "my private network or Tailscale",
        detail: "a tailnet, a LAN or a VPN you control who joins",
        value: "network" as const,
      },
      {
        label: "the public internet, with HTTPS",
        detail: "your domain, and an edge that gets its certificate",
        value: "public" as const,
      },
      {
        label: "private HTTPS with managed Tailscale",
        detail: "Docker runs Tailscale for Mend. No domain required.",
        value: "managed" as const,
      },
    ],
    preferred,
  );
  if (reach === "managed") {
    if (settings.tailscaleName !== undefined) return settings;
    asked.io.write(
      "Enable MagicDNS and HTTPS certificates in Tailscale. After confirmation, sign in once for Mend and once more if you enable T3 Code. Anyone allowed to reach Mend can create the first account until you do.",
    );
    const name = await typed(asked.io, "Device name to request for Mend", "mend", (input) =>
      validTailscaleName(input) ? { value: input } : { refused: nameProblem },
    );
    return {
      ...toThisMachine(settings),
      bind: LOOPBACK,
      exposure: "private",
      tailscaleName: name,
      t3GatewayUrl: undefined,
      t3GatewayPort: settings.t3GatewayPort ?? DEFAULT_T3_GATEWAY_PORT,
    };
  }
  if (settings.tailscaleName !== undefined)
    settings = { ...toThisMachine(settings), tailscaleName: undefined, t3GatewayUrl: undefined };
  let next: SetupSettings;
  if (reach === "public") next = await askPublic(asked, settings);
  else if (reach === "network") {
    const network = await askNetwork(asked, settings);
    if (network === null) {
      asked.io.write("");
      sayLines(
        asked.io,
        [
          ...NO_PRIVATE_NETWORK,
          asked.fresh
            ? "Setup installs Mend on this machine now."
            : "How Mend is reached stays as it is.",
        ],
        "warn",
      );
      next = asked.fresh ? toThisMachine(settings) : settings;
    } else
      next = await askSsh(
        asked,
        network,
        // A network install's SSH stays where it was published; it does not follow a new web
        // address unasked. From this machine, it starts on the web's new address.
        reachModeOf(settings) === "network" ? sshAt(settings) : sshAt(network),
      );
  } else next = toThisMachine(settings);
  return settled(await offerServeOrigins(asked, settled(next)));
};

const DECLARATIONS: ReadonlyArray<{
  readonly item: DeclarableItem;
  readonly text: (settings: SetupSettings) => string;
}> = [
  {
    item: "core-private",
    text: () => "Sealant, the database and the mirrors do not answer from the internet",
  },
  {
    item: "edge-tls",
    text: (settings) =>
      `the certificate for ${settings.edgeHost ?? "the edge"} chains to a public root and renews, and port 80 redirects to https`,
  },
  {
    item: "t3code-gateway",
    text: (settings) => {
      const placement = t3PlacementOf(settings);
      if (placement === undefined) return "";
      const published = publishedAddress(placement.bind, placement.port);
      return placement.edgeHost !== undefined
        ? `${placement.url} serves the T3 Code gateway with a certificate that chains to a public root, and ${published} answers nothing from another machine`
        : `the T3 Code gateway on ${published} answers only the networks that should reach it`;
    },
  },
  {
    item: "preview-gateway",
    text: (settings) => {
      const preview = settings.preview;
      switch (preview?.mode) {
        case undefined:
          return "";
        case "external":
        case "domain":
          return `*.${preview.domain} resolves to this machine's edge, https://<label>.${preview.domain} answers over the certificate you supplied and it chains to a public root, and ${PREVIEW_PUBLISHED} answers nothing from another machine`;
        case "tailnet":
          return `from a device on your tailnet https://${preview.hostname}:<port> answers, from one outside it nothing does, Funnel is off for its ports, and ${PREVIEW_PUBLISHED} answers nothing from another machine`;
      }
    },
  },
];

/**
 * Whether the gate's t3code-gateway item waits for a statement: Mend reads a port published on
 * loopback itself, and nothing else of the gateway.
 */
const t3NeedsStatement = (settings: SetupSettings): boolean => {
  const placement = t3PlacementOf(settings);
  return (
    placement !== undefined &&
    (placement.edgeHost !== undefined || t3GatewayBeyondMachine(placement))
  );
};

/** The gate items Mend cannot observe; open until the person says they checked from outside. */
const askDeclarations = async (asked: Asked, settings: SetupSettings): Promise<SetupSettings> => {
  const { io } = asked;
  io.write("");
  io.write(
    `Mend cannot observe these from inside. mend operator exposure lists each as open until you state you checked it from outside.${settings.preview === undefined ? "" : " Under a public exposure, Mend does not start while preview-gateway is open."} Say yes only to what you checked.`,
  );
  let declared = settings.declared;
  for (const { item, text } of DECLARATIONS) {
    if (item === "t3code-gateway" && !t3NeedsStatement(settings)) continue;
    if (item === "preview-gateway" && settings.preview === undefined) continue;
    const checked = await yesNo(
      io,
      `  ${item}: ${text(settings)}. Checked?`,
      declared.includes(item),
    );
    declared = checked ? withItem(declared, item) : without(declared, item);
  }
  return { ...settings, declared: DECLARABLE_ITEMS.filter((item) => declared.includes(item)) };
};

/**
 * The edge's own origin for the gateway: a host of its own, since a t3code client always uses a
 * server's root path. Where it resolves is said as observed; its DNS is the person's to point.
 */
const askT3Origin = async (asked: Asked, settings: SetupSettings): Promise<SetupSettings> => {
  const edgeHost = settings.edgeHost;
  if (edgeHost === undefined) return { ...settings, t3GatewayOrigin: undefined };
  const { io } = asked;
  const port = settings.t3GatewayPort ?? DEFAULT_T3_GATEWAY_PORT;
  const served = await choose(
    io,
    `T3 Code always uses a server's root path, so the edge cannot serve the gateway under ${edgeHost}. Serve it on a host of its own?`,
    [
      {
        label: "yes, on a host of its own",
        detail: `such as t3.${edgeHost}, whose DNS points here as ${edgeHost}'s does; Caddy gets its certificate`,
        value: true,
      },
      {
        label: "no, not through the edge",
        detail: `it stays on 127.0.0.1:${port}: this machine, or a tailnet through Tailscale Serve`,
        value: false,
      },
    ],
    settings.t3GatewayOrigin === undefined ? 1 : 0,
  );
  if (!served) return { ...settings, t3GatewayOrigin: undefined };
  const host = await typed(
    io,
    "The gateway's host",
    settings.t3GatewayOrigin ?? `t3.${edgeHost}`,
    (input) => {
      const parsed = parseEdgeHost(input);
      if (parsed === null)
        return {
          refused: `"${input}" is not a DNS name a certificate can be issued for, such as t3.${edgeHost}.`,
        };
      if (parsed === edgeHost)
        return { refused: `${edgeHost} is Mend's own origin; the gateway needs another host.` };
      return { value: parsed };
    },
  );
  const [resolved, edge] = await Promise.all([
    asked.context.observe.lookupHost(host),
    asked.context.observe.lookupHost(edgeHost),
  ]);
  if (resolved === null || resolved.length === 0)
    sayObserved(
      io,
      `Observed: ${host} does not resolve from this machine. Caddy cannot get its certificate until its DNS points where ${edgeHost}'s does.`,
    );
  else if (edge !== null && resolved.every((address) => edge.includes(address)))
    sayObserved(io, `Observed: ${host} resolves to ${resolved.join(", ")}, as ${edgeHost} does.`);
  else
    sayObserved(
      io,
      `Observed: ${host} resolves to ${resolved.join(", ")}, and ${edgeHost} to ${edge === null || edge.length === 0 ? "nothing" : edge.join(", ")}.`,
    );
  return { ...settings, t3GatewayOrigin: host, t3GatewayUrl: undefined };
};

const askT3 = async (asked: Asked, settings: SetupSettings): Promise<SetupSettings> => {
  const port = settings.t3GatewayPort ?? DEFAULT_T3_GATEWAY_PORT;
  const { io } = asked;
  io.write("");
  io.write(
    "The T3 Code gateway lets T3 Code's desktop, mobile and web apps pair with this Mend: in T3 Code, add a Remote link with its address and a code from mend pair. T3 Code's SSH mode is not for Mend: it starts T3 Code's own server on this machine.",
  );
  const placement = t3PlacementOf(settings, port);
  if (settings.tailscaleName !== undefined)
    io.write(
      "T3 Code gets a second Tailscale device, " +
        settings.tailscaleName +
        "-t3, with its own private HTTPS address.",
    );
  else if (placement !== undefined && settings.edgeHost !== undefined)
    io.write(
      `Behind the edge, its port stays on ${publishedAddress(placement.bind, placement.port)}, as Mend's own does; the edge can serve it on a host of its own${settings.t3GatewayOrigin === undefined ? "" : `, as it does now at https://${settings.t3GatewayOrigin}`}.`,
    );
  else if (placement !== undefined && t3GatewayBeyondMachine(placement))
    io.write(
      `It is published where Mend's web port is, on ${publishedAddress(placement.bind, placement.port)}: T3 Code reaches it at ${placement.url}, with no tunnel.`,
    );
  else if (placement !== undefined)
    io.write(
      `It is published where Mend's web port is, on ${publishedAddress(placement.bind, placement.port)}: T3 Code on this machine reaches it at ${placement.url}. Reached from your network, Mend's web port and the gateway are published there together.`,
    );
  // On loopback (this machine, or behind the edge), Tailscale Serve reaches it from the tailnet as
  // it reaches Mend's own port: said when Serve is observed doing that for Mend, or for the gateway.
  if (
    settings.tailscaleName === undefined &&
    placement !== undefined &&
    !t3GatewayBeyondMachine(placement)
  ) {
    const tailscale = await asked.tailscale();
    const gatewayRoute = tailscale?.serve.find((route) => route.loopbackPort === port);
    const webServed = tailscale?.serve.some((route) => route.loopbackPort === settings.appPort);
    if (tailscale?.running === true && gatewayRoute !== undefined)
      sayObserved(
        io,
        `Observed: Tailscale Serve forwards ${gatewayRoute.origin} to port ${port} here${gatewayRoute.funnel ? ", with Funnel on: public" : ""}. T3 Code on your tailnet uses it as its Remote link.`,
      );
    else if (tailscale?.running === true && tailscale.dnsName !== null && webServed === true)
      sayObserved(
        io,
        `Observed: Tailscale Serve forwards to Mend's port here. The gateway is reached the same way once Serve forwards to it too: tailscale serve --bg --https=${port} http://127.0.0.1:${port}, and T3 Code's Remote link takes https://${tailscale.dnsName}:${port}.`,
      );
  }
  const on = await yesNo(io, "Turn on the T3 Code gateway?", settings.t3GatewayPort !== undefined);
  if (!on)
    return {
      ...settings,
      t3GatewayPort: undefined,
      t3GatewayOrigin: undefined,
      t3GatewayUrl: undefined,
      declared: without(settings.declared, "t3code-gateway"),
    };
  return askT3Origin(asked, { ...settings, t3GatewayPort: port });
};

const askSize = (asked: Asked, question: string, preferred: string): Promise<string> =>
  typed(asked.io, question, preferred, (input) => {
    const size = parseMirrorSize(input);
    return size === null
      ? { refused: "A whole number of gibibytes or mebibytes, at least 1g, such as 20g or 1536m." }
      : { value: size };
  });

const askMirrors = async (
  asked: Asked,
  settings: SetupSettings,
  offerKeep: boolean,
): Promise<SetupSettings> => {
  const { io } = asked;
  const { npm, docker } = settings.mirrors;
  io.write("");
  io.write(
    `Mirrors: ${mirrorsOf(settings.mirrors)}. Sessions fetch npm packages and Docker Hub images through them, so each is downloaded once; neither publishes a port.`,
  );
  if (offerKeep && (await yesNo(io, "Keep the mirrors as they are?", true))) return settings;
  const npmOn = await yesNo(io, "Run the npm mirror?", npm !== null);
  const npmSize = npmOn
    ? await askSize(asked, "  its disk cap", npm?.maxSize ?? DEFAULT_NPM_MIRROR_MAX_SIZE)
    : null;
  const dockerOn = await yesNo(io, "Run the Docker Hub mirror?", docker !== null);
  const dockerSize = dockerOn
    ? await askSize(asked, "  its disk cap", docker?.maxSize ?? DEFAULT_DOCKER_MIRROR_MAX_SIZE)
    : null;
  const login = dockerMirrorLogin(docker);
  if (dockerOn && login !== undefined)
    io.write(`  It keeps pulling as ${login}; flags change the login (mend help server setup).`);
  return {
    ...settings,
    mirrors: {
      npm: npmSize === null ? null : { maxSize: npmSize },
      docker:
        dockerSize === null
          ? null
          : login === undefined
            ? { maxSize: dockerSize }
            : { maxSize: dockerSize, upstreamUser: login, upstreamPublicOnly: true },
    },
  };
};

const askTenancy = async (asked: Asked, settings: SetupSettings): Promise<SetupSettings> => {
  const tenancy = await choose(
    asked.io,
    "One organization on this server, or several?",
    [
      {
        label: "one organization",
        detail: "everyone who signs in shares its projects, folders and audit log",
        value: "single" as const,
      },
      {
        label: "several organizations",
        detail: "each with its own members and projects; also sets the multi mode gate's settings",
        value: "multi" as const,
      },
    ],
    settings.tenancy === "multi" ? 1 : 0,
  );
  // Unset reads as single: an install that never declared it stays as it was.
  return tenancy === "single" && settings.tenancy === undefined
    ? settings
    : { ...settings, tenancy };
};

const askOrigins = async (asked: Asked, settings: SetupSettings): Promise<SetupSettings> => {
  let next = await offerServeOrigins(asked, settings);
  for (;;) {
    asked.io.write("");
    asked.io.write(
      `Browser origins besides ${next.appUrl}: ${next.allowedOrigins.length === 0 ? "none" : next.allowedOrigins.join(", ")}.`,
    );
    const action = await choose(
      asked.io,
      "Allow another origin, or take one away?",
      [
        { label: "keep these", detail: "", value: "keep" as const },
        { label: "add one", detail: "such as a Tailscale Serve name", value: "add" as const },
        ...(next.allowedOrigins.length === 0
          ? []
          : [{ label: "remove one", detail: "", value: "remove" as const }]),
      ],
      0,
    );
    if (action === "keep") return next;
    if (action === "add") {
      const origin = await typed(asked.io, "The origin", undefined, (input) => {
        const parsed = /^https?:\/\//.test(input) ? originOf(input, next.appPort) : null;
        return parsed === null
          ? { refused: "An http:// or https:// origin, such as https://mend.tail1234.ts.net:8443." }
          : { value: parsed };
      });
      if (origin !== next.appUrl && !next.allowedOrigins.includes(origin))
        next = { ...next, allowedOrigins: [...next.allowedOrigins, origin] };
      continue;
    }
    const gone = await choose(
      asked.io,
      "Which one?",
      next.allowedOrigins.map((origin) => ({ label: origin, detail: "", value: origin })),
      0,
    );
    next = { ...next, allowedOrigins: next.allowedOrigins.filter((origin) => origin !== gone) };
  }
};

/**
 * What the guide can answer to "where can sessions run?": one runtime, Docker and Boat with a
 * default, host-vm and Docker with host-vm the default, or what the server runs now, kept as it is
 * where it is none of those (host-vm alone; Docker and host-vm with Docker the default).
 */
type RuntimeAnswer = "keep" | "docker" | "boat" | "both-docker" | "both-boat" | "host-vm-docker";

/** Where each answer but "keep" lets sessions run, and where new organizations start. */
const ANSWER_RUNTIMES: ReadonlyArray<{
  readonly answer: Exclude<RuntimeAnswer, "keep">;
  readonly sessionRuntime: SessionRuntime;
  readonly offered: ReadonlyArray<SessionRuntime>;
}> = [
  { answer: "docker", sessionRuntime: "docker", offered: ["docker"] },
  { answer: "boat", sessionRuntime: "boat", offered: ["boat"] },
  { answer: "both-docker", sessionRuntime: "docker", offered: ["docker", "boat"] },
  { answer: "both-boat", sessionRuntime: "boat", offered: ["docker", "boat"] },
  { answer: "host-vm-docker", sessionRuntime: "host-vm", offered: ["host-vm", "docker"] },
];

/** The answer that is exactly what `settings` run, or "keep" when no other answer is. */
const answerOf = (settings: SetupSettings): RuntimeAnswer => {
  const runtime = settings.sessionRuntime ?? "docker";
  const offered = offeredOf(settings);
  return (
    ANSWER_RUNTIMES.find(
      (each) => each.sessionRuntime === runtime && sameSet(each.offered, offered),
    )?.answer ?? "keep"
  );
};

const askSessionRuntime = async (asked: Asked, settings: SetupSettings): Promise<SetupSettings> => {
  // host-vm is offered where this server's KVM passed setup's checks, or the server offers it now.
  const hostVm = asked.context.hostVm === true || offeredOf(settings).includes("host-vm");
  const current = answerOf(settings);
  const answers: ReadonlyArray<RuntimeAnswer> = [
    ...(current === "keep" ? (["keep"] as const) : []),
    "docker",
    "boat",
    "both-docker",
    "both-boat",
    ...(hostVm ? (["host-vm-docker"] as const) : []),
  ];
  const picked = await choose<RuntimeAnswer>(
    asked.io,
    "Where can sessions run?",
    [
      ...(current === "keep"
        ? [{ label: "As it is", detail: sessionsRunOf(settings), value: "keep" as const }]
        : []),
      { label: "Docker", detail: "on this server", value: "docker" },
      {
        label: "Boat",
        detail: "remote VMs; needs Boat configuration and public session endpoints",
        value: "boat",
      },
      {
        label: "Docker or Boat",
        detail: "each organization's owner chooses; new organizations start on Docker",
        value: "both-docker",
      },
      {
        label: "Boat or Docker",
        detail: "each organization's owner chooses; new organizations start on Boat",
        value: "both-boat",
      },
      ...(hostVm
        ? [
            {
              label: "This server's KVM or Docker",
              detail:
                "each organization's owner chooses; new organizations start on host-vm, a virtual machine of its own per workspace",
              value: "host-vm-docker" as const,
            },
          ]
        : []),
    ],
    answers.indexOf(current),
  );
  // The answer that is what the server runs now changes nothing, its offered list's order included.
  if (picked === current) return settings;
  if (picked === "host-vm-docker") {
    asked.io.write(
      "Existing sessions keep where they run. Owners choose in Organization settings · Defaults. Existing worktrees keep where they run.",
    );
    return { ...settings, sessionRuntime: "host-vm", sessionRuntimes: ["host-vm", "docker"] };
  }
  // Picking Boat on a server without it sets Boat up here; a Boat key is never asked for.
  const next =
    picked !== "docker" && settings.boat === undefined ? await askBoat(asked, settings) : settings;
  asked.io.write(
    "Existing sessions keep where they run. Boat sessions use no local mirrors. Mend's environment settings show which environments Boat can run, as Sealant reports them.",
  );
  if (picked === "docker" || picked === "boat")
    return {
      ...next,
      sessionRuntime: picked,
      // A server that never offered both keeps the setting it had; one that did offers one now.
      ...(next.sessionRuntimes === undefined ? {} : { sessionRuntimes: [picked] }),
    };
  asked.io.write(
    "Owners choose in Organization settings · Defaults. Existing worktrees keep where they run.",
  );
  return {
    ...next,
    sessionRuntime: picked === "both-boat" ? "boat" : "docker",
    sessionRuntimes: ["docker", "boat"],
  };
};

/** An address Boat VMs dial, as typed: an HTTPS origin (`parseRemoteEndpoints` checks the pair). */
const httpsOrigin = (input: string): { readonly value: string } | { readonly refused: string } => {
  const url = URL.parse(input);
  return url !== null && url.protocol === "https:" && url.pathname === "/" && url.search === ""
    ? { value: url.origin }
    : { refused: "An https:// origin with no path, such as https://mend.example.com:8443." };
};

/**
 * Boat, as the guide sets it up: the two public addresses its VMs dial back, and whether its
 * sessions reach project resources. No Boat key is asked for; the guide says who connects one.
 */
const askBoat = async (asked: Asked, settings: SetupSettings): Promise<SetupSettings> => {
  asked.io.write("");
  asked.io.write(
    "Boat sessions run in each organization's own Boat account, which pays for them. No Boat key is asked for here: an owner of each organization connects one in Settings, Organization, Boat, or with mend boat connect, and Sealant keeps it sealed. Until then, that organization's Boat sessions are refused.",
  );
  let remote = settings.remoteEndpoints;
  if (remote === undefined) {
    asked.io.write(
      "Boat VMs reach this server at two public HTTPS addresses, one for session traffic and one for saved work. Forward them to this machine's 127.0.0.1:13106 and 127.0.0.1:13900 with a Tailscale Funnel or your own TLS proxy (https://docs.mend.run/operate/boat/).",
    );
    while (remote === undefined) {
      const sessionUrl = await typed(
        asked.io,
        "The address for session traffic",
        undefined,
        httpsOrigin,
      );
      const blobUrl = await typed(asked.io, "The address for saved work", undefined, httpsOrigin);
      const parsed = parseRemoteEndpoints({
        sessionUrl,
        blobUrl,
        sessionPort: 13106,
        blobPort: 13900,
      });
      if (parsed._tag === "ok") remote = parsed.value;
      else sayRefused(asked.io, parsed.error.message);
    }
  }
  const resources = await yesNo(
    asked.io,
    "Let Boat sessions reach project resources such as @db, through a gateway on this server's Docker?",
    true,
  );
  return { ...settings, remoteEndpoints: remote, boat: { resources } };
};

/** Every question, in order. */
const walk = async (asked: Asked, settings: SetupSettings): Promise<SetupSettings> => {
  let next = await askReach(asked, settings);
  next = await askT3(asked, next);
  next = await askPreviews(asked, next);
  if (next.exposure === "public" && asked.fresh) {
    asked.firstAccount = await askFirstAccount(asked);
  } else if (next.exposure === "public") {
    asked.io.write("");
    asked.io.write(
      "The public exposure gate has items Mend cannot observe from inside; each stays open until you state you checked it from outside. You can state them now, or later with mend server setup --declare.",
    );
    if (await yesNo(asked.io, "State what you have checked from outside the network now?", false))
      next = await askDeclarations(asked, next);
  }
  next = await askMirrors(asked, next, true);
  next = await askTenancy(asked, next);
  return askSessionRuntime(asked, next);
};

type Topic =
  | "runtime"
  | "reach"
  | "ssh"
  | "t3"
  | "previews"
  | "declared"
  | "mirrors"
  | "tenancy"
  | "origins";

/**
 * Previews on the tailnet, where they can be turned on here: Tailscale names them, the instance is
 * private, and Mend's own URL is on https, which they need (`tailnetAppUrlProblem`). Undefined
 * where they cannot; setup's flags then say why (`mend server setup --preview-tailnet`).
 */
const tailnetPreviewOffer = async (
  asked: Asked,
  settings: SetupSettings,
): Promise<string | undefined> => {
  if (
    asked.context.previewTailnet === undefined ||
    settings.preview !== undefined ||
    settings.edgeHost !== undefined ||
    settings.exposure === "public" ||
    tailnetAppUrlProblem(settings, null) !== null
  )
    return undefined;
  const tailnet = await asked.context.previewTailnet();
  if (
    tailnet === null ||
    [settings.appUrl, ...settings.allowedOrigins].some(
      (origin) => URL.parse(origin)?.hostname === tailnet.hostname,
    )
  )
    return undefined;
  return tailnet.hostname;
};

const askPreviews = async (asked: Asked, settings: SetupSettings): Promise<SetupSettings> => {
  const preview = settings.preview;
  if (preview === undefined) {
    const hostname = await tailnetPreviewOffer(asked, settings);
    if (hostname === undefined) return settings;
    asked.io.write("");
    asked.io.write(
      `Live previews open what a session serves on a port at https://${hostname}:<port>, from devices on your tailnet. tailscale serve on this machine serves them, a port each from ${DEFAULT_TAILNET_PREVIEW_PORTS}; setup says what it should hold.`,
    );
    const on = await yesNo(asked.io, "Serve live previews on your tailnet?", false);
    if (!on) return settings;
    const ports = readPreviewPorts(DEFAULT_TAILNET_PREVIEW_PORTS);
    return ports._tag === "Ports"
      ? { ...settings, preview: { mode: "tailnet", hostname, ports: ports.ports } }
      : settings;
  }
  const kept = await yesNo(
    asked.io,
    `Keep live previews at ${preview.mode !== "tailnet" ? `https://<label>.${preview.domain}` : `https://${preview.hostname}:<port>`}?`,
    true,
  );
  return kept
    ? settings
    : {
        ...settings,
        preview: undefined,
        declared: without(settings.declared, "preview-gateway"),
      };
};

const changeOne = async (asked: Asked, settings: SetupSettings): Promise<SetupSettings> => {
  let next = settings;
  for (;;) {
    const previewsOffered =
      next.preview !== undefined || (await tailnetPreviewOffer(asked, next)) !== undefined;
    const topic = await choose<Topic>(
      asked.io,
      "What should change?",
      [
        { label: "how people reach it", detail: reachOf(next), value: "reach" },
        ...(reachModeOf(next) === "machine"
          ? []
          : [
              {
                label: "VS Code Remote-SSH from other machines",
                detail: sshOf(next),
                value: "ssh" as const,
              },
            ]),
        { label: "the T3 Code gateway", detail: t3Of(next), value: "t3" },
        ...(!previewsOffered
          ? []
          : [{ label: "live previews", detail: previewsOf(next), value: "previews" as const }]),
        ...(next.exposure === "public"
          ? [
              {
                label: "what you checked from outside",
                detail: declaredOf(next),
                value: "declared" as const,
              },
            ]
          : []),
        { label: "the mirrors", detail: mirrorsOf(next.mirrors), value: "mirrors" },
        { label: "one organization or several", detail: tenancyOf(next), value: "tenancy" },
        { label: "extra browser origins", detail: originsOf(next), value: "origins" },
        {
          label: "where sessions run",
          detail: sessionsRunOf(next),
          value: "runtime",
        },
      ],
      0,
    );
    if (topic === "reach") next = await askReach(asked, next);
    else if (topic === "ssh") next = await askSsh(asked, next);
    else if (topic === "t3") next = await askT3(asked, next);
    else if (topic === "previews") next = await askPreviews(asked, next);
    else if (topic === "declared") next = await askDeclarations(asked, next);
    else if (topic === "mirrors") next = await askMirrors(asked, next, false);
    else if (topic === "runtime") next = await askSessionRuntime(asked, next);
    else if (topic === "tenancy") next = await askTenancy(asked, next);
    else next = await askOrigins(asked, next);
    asked.io.write("");
    if (!(await yesNo(asked.io, "Change something else?", false))) return next;
  }
};

/** A port as typed: a whole number from 1 to 65535. */
const portOf = (input: string): number | null => {
  if (!/^\d+$/.test(input)) return null;
  const port = Number(input);
  return port >= 1 && port <= 65_535 ? port : null;
};

/** The settings with the web on another port: a URL that named the old port names the new one. */
const withAppPort = (settings: SetupSettings, port: number): SetupSettings => {
  const url = new URL(settings.appUrl);
  if (settings.edgeHost === undefined && url.port === String(settings.appPort))
    url.port = String(port);
  return { ...settings, appPort: port, appUrl: url.origin };
};

/**
 * Mend's web and SSH ports, where the answers publish them: one something else holds is said with
 * what holds it, and another port is offered, the first free one after it. A port the saved
 * install publishes is its own, and setup frees it when it recreates Mend.
 */
const settlePorts = async (asked: Asked, settings: SetupSettings): Promise<SetupSettings> => {
  const { io, context } = asked;
  const ours = (port: number): boolean =>
    context.saved !== null && (context.saved.appPort === port || context.saved.sshPort === port);
  let next = settings;
  for (const what of ["web", "ssh"] as const) {
    const port = what === "web" ? next.appPort : next.sshPort;
    const other = what === "web" ? next.sshPort : next.appPort;
    const address = what === "web" ? next.bind : (next.sshBind ?? next.bind);
    if (ours(port)) continue;
    const holder = await context.observe.portHolder(address, port, what);
    if (holder === null) continue;
    io.write("");
    sayObserved(io, `Observed: ${publishedAddress(address, port)} is taken: ${holder}.`);
    const usable = async (candidate: number): Promise<boolean> =>
      candidate !== other &&
      candidate !== next.t3GatewayPort &&
      (ours(candidate) || !(await context.observe.portTaken(candidate, address)));
    let free: number | undefined;
    for (let candidate = port + 1; candidate <= Math.min(port + 100, 65_535); candidate += 1)
      if (await usable(candidate)) {
        free = candidate;
        break;
      }
    let picked: number | undefined;
    while (picked === undefined) {
      const answered = await typed(
        io,
        what === "web" ? "Mend's web port" : "The workspace SSH port",
        free === undefined ? undefined : String(free),
        (input): { readonly value: number } | { readonly refused: string } => {
          const parsed = portOf(input);
          if (parsed === null) return { refused: "A port is a whole number from 1 to 65535." };
          if (parsed === other)
            return { refused: `${parsed} is the ${what === "web" ? "SSH" : "web"} port.` };
          if (parsed === next.t3GatewayPort)
            return { refused: `${parsed} is the T3 Code gateway's port.` };
          return { value: parsed };
        },
      );
      const taken = ours(answered)
        ? null
        : await context.observe.portHolder(address, answered, what);
      if (taken === null) picked = answered;
      else sayRefused(io, `${publishedAddress(address, answered)} is taken too: ${taken}.`);
    }
    next = what === "web" ? withAppPort(next, picked) : { ...next, sshPort: picked };
  }
  return next;
};

/**
 * The conversation: on a fresh install every question; on a saved one, the current settings as
 * the defaults, and the choice to keep them, change one thing, or go through every question.
 * Ends with the changes in words and the equivalent command, and applies only on a yes.
 */
export const runGuide = async (io: GuideIo, context: GuideContext): Promise<GuideOutcome> => {
  const base = context.saved ?? context.defaults;
  const asked: Asked = {
    io,
    context,
    tailscale: tailscaleOnce(context.observe),
    publicIp: publicIpOnce(context.observe),
    fresh: context.saved === null,
    unresolved: new Set(),
  };
  try {
    let target: SetupSettings;
    if (context.saved === null) {
      if (context.introduced !== true) {
        if (io.ui === undefined) io.write(GUIDE_INTRO);
        else io.ui.intro(GUIDE_TITLE);
      }
      target = await walkFresh(asked, base);
    } else {
      if (io.ui === undefined) {
        io.write(`Currently: ${headlineOf(base)}.`);
        for (const line of settingsLines(base)) io.write(line);
      } else {
        if (context.introduced !== true) io.ui.intro(GUIDE_TITLE);
        io.ui.note("Currently", [
          `${headlineOf(base)}.`,
          "",
          ...settingsLines(base).map((line) => line.trimStart()),
        ]);
      }
      const how = await choose(
        io,
        "What would you like to do?",
        [
          {
            label: "Check and restart",
            detail: "verify this install and start it again",
            value: "keep" as const,
          },
          {
            label: "Change a setting",
            detail: "pick one setting and update it",
            value: "change" as const,
          },
          { label: "Run full setup again", detail: "", value: "walk" as const },
        ],
        0,
      );
      target =
        how === "keep"
          ? base
          : how === "change"
            ? await changeOne(asked, base)
            : await walk(asked, base);
    }
    target = await settlePorts(asked, settled(target));
    const flags = flagsFor(base, target);
    let resolved: SetupSettings;
    try {
      resolved = context.resolve(flags);
    } catch (cause) {
      return { _tag: "refused", message: cause instanceof Error ? cause.message : String(cause) };
    }
    if (!sameSettings(resolved, target))
      return {
        _tag: "refused",
        message: `Setup could not express these answers as flags: ${setupCommandOf(flags)} would set something else. Nothing changed.`,
      };
    const changes = changeLines(base, target);
    const command = `Same as: ${setupCommandOf(flags, context.given)}`;
    const detectedIp = asked.detectedPublicIp ?? (await asked.publicIp());
    const dnsIpv4s = detectedIp !== null ? [detectedIp] : publicAddressesHere(asked);
    const dnsLines =
      context.saved === null ? [] : dnsGuideLines(target, dnsIpv4s, publicIpv6AddressesHere(asked));
    const dnsBlock = dnsLines.length === 0 ? [] : ["", "DNS records for your domain:", ...dnsLines];
    if (io.ui !== undefined) {
      if (context.saved === null)
        io.ui.note("Ready to install", [
          ...trimmed(freshSummaryLines(target, asked.firstAccount)),
          "",
          command,
        ]);
      else if (changes.length === 0)
        io.ui.note("Nothing changes", [
          "Setup checks this install and starts it as it is.",
          "",
          command,
        ]);
      else
        io.ui.note("What changes", [
          ...trimmed(changes),
          ...dnsBlock.map((line) => line.trimStart()),
          "",
          command,
        ]);
    } else {
      io.write("");
      if (context.saved === null) {
        io.write("Ready to install:");
        for (const line of freshSummaryLines(target, asked.firstAccount)) io.write(line);
      } else if (changes.length === 0)
        io.write("Nothing changes: setup checks this install and starts it as it is.");
      else {
        io.write("What changes:");
        for (const line of changes) io.write(line);
        for (const line of dnsBlock) io.write(line);
      }
      io.write(command);
    }
    const unresolvedRerunEdge =
      context.saved !== null &&
      target.edgeHost !== undefined &&
      asked.unresolved.has(target.edgeHost)
        ? target.edgeHost
        : null;
    if (unresolvedRerunEdge !== null)
      sayLines(
        io,
        [
          `${unresolvedRerunEdge} did not point to this server yet, so Caddy cannot get a certificate until DNS updates.`,
        ],
        "warn",
      );
    const confirmQuestion = context.saved === null ? "Install Mend now?" : "Apply changes?";
    if (!(await yesNo(io, confirmQuestion, unresolvedRerunEdge === null))) {
      return { _tag: "stopped" };
    }
    if (asked.firstAccount === undefined) return { _tag: "apply", flags };
    const bootstrapTarget = settled(toThisMachine({ ...target, allowedOrigins: [] }));
    return {
      _tag: "apply",
      flags,
      bootstrapFlags: flagsFor(base, bootstrapTarget),
      firstAccount: asked.firstAccount,
      ...(asked.dnsPending === true ? { dnsPending: true } : {}),
      ...(detectedIp === undefined ? {} : { publicIp: detectedIp }),
    };
  } catch (cause) {
    if (cause instanceof GuideStopped) return { _tag: "stopped" };
    throw cause;
  }
};
