import * as net from "node:net";

import type { SessionRuntime } from "@mend/domain";
import { writePreviewPorts } from "@mend/network";

import { BOAT_COMPOSE_FILE, BOAT_IMAGES_COMPOSE_FILE, type ServerBoat } from "./server-boat.ts";
import { EDGE_CADDYFILE, EDGE_COMPOSE_OVERLAY, T3_GATEWAY_CADDYFILE } from "./server-edge-files.ts";
import { HOST_VM_COMPOSE_FILE, namesHostVm } from "./server-host-vm.ts";
import { MIRRORS_COMPOSE_FILE, runsMirrors, type ServerMirrors } from "./server-mirrors.ts";
import {
  REMOTE_ENDPOINTS_COMPOSE_FILE,
  type ServerRemoteEndpoints,
} from "./server-remote-endpoints.ts";
import { storeFileGroup } from "./server-store.ts";
import { type ServerTelemetry, TELEMETRY_COMPOSE_FILE } from "./server-telemetry.ts";
import {
  type ServerWorkspaceImages,
  WORKSPACE_IMAGES_COMPOSE_FILE,
} from "./server-workspace-images.ts";
import {
  type ServerWorkspaceMemory,
  WORKSPACE_MEMORY_COMPOSE_FILE,
} from "./server-workspace-memory.ts";

/**
 * The edge and the posture of a packaged install (docs/adr/0004-access-without-a-private-network.md
 * "The access model"; docs/adr/0003-organizations-and-tenancy.md "Multi mode gate").
 *
 * Both live in the server config and render into the generation: `server.env` carries the values,
 * `compose.edge.yaml` and `Caddyfile` are the repository's edge overlay byte for byte, and
 * `compose.posture.yaml` names which posture variables reach the `mend` container. Nothing here is
 * read from a second place: an upgrade re-renders the same files from the carried config.
 */

export const EXPOSURES = ["loopback", "private", "public"] as const;
/** `MEND_EXPOSURE`, as the operator declares it. */
export type Exposure = (typeof EXPOSURES)[number];

export const TENANCIES = ["single", "multi"] as const;
/** `MEND_TENANCY`. */
export type Tenancy = (typeof TENANCIES)[number];

export const isExposure = (value: string): value is Exposure =>
  EXPOSURES.some((exposure) => exposure === value);
export const isTenancy = (value: string): value is Tenancy =>
  TENANCIES.some((tenancy) => tenancy === value);

/** The edge image the overlay pins; `checkLocalImages` preloads it like Postgres's. */
export const EDGE_IMAGE = "caddy:2.10-alpine";
/** The files of a generation beyond the release assets. */
export const EDGE_COMPOSE_FILE = "compose.edge.yaml";
export const EDGE_CADDYFILE_NAME = "Caddyfile";
export const POSTURE_COMPOSE_FILE = "compose.posture.yaml";
export const T3_GATEWAY_COMPOSE_FILE = "compose.t3.yaml";
export const TAILSCALE_COMPOSE_FILE = "compose.tailscale.yaml";
/** The t3code gateway's port in the `mend` container (`scripts/bundle-supervisor.mjs`). */
export const T3_GATEWAY_CONTAINER_PORT = 3120;
/** The host port `--t3-gateway` publishes it on unless `--t3-gateway-port` names another. */
export const DEFAULT_T3_GATEWAY_PORT = 3120;
/**
 * The edge's site for the gateway, when `--t3-gateway-origin` names a host for it: a file of the
 * generation, mounted where the Caddyfile imports sites from.
 */
export const T3_GATEWAY_CADDYFILE_NAME = "Caddyfile.t3";
export const T3_GATEWAY_CADDY_SITE = "/etc/caddy/sites/t3code-gateway.caddy";

export const PREVIEW_COMPOSE_FILE = "compose.preview.yaml";
export const PREVIEW_GATEWAY_PORT = 3130;
export const PREVIEW_CADDYFILE_NAME = "Caddyfile.preview";
export const PREVIEW_CADDY_SITE = "/etc/caddy/sites/preview.caddy";
export const PREVIEW_CERTIFICATE_TARGET = "/etc/caddy/preview/certificate.pem";
export const PREVIEW_KEY_TARGET = "/etc/caddy/preview/key.pem";
export const PREVIEW_CERTIFICATE_COPY_NAME = "preview-certificate.pem";
export const PREVIEW_KEY_COPY_NAME = "preview-key.pem";

export { EDGE_CADDYFILE, EDGE_COMPOSE_OVERLAY, T3_GATEWAY_CADDYFILE };

/**
 * The public exposure gate's items an operator can state they verified from outside
 * (`MEND_EXPOSURE_DECLARED`; apps/api/src/exposure.ts `DECLARABLE`). `mend server setup --declare`
 * names them; nothing else reaches the server's statement.
 */
export const DECLARABLE_ITEMS = [
  "core-private",
  "edge-tls",
  "workspace-ssh",
  "t3code-gateway",
  "preview-gateway",
] as const;
export type DeclarableItem = (typeof DECLARABLE_ITEMS)[number];

export const isDeclarableItem = (value: string): value is DeclarableItem =>
  DECLARABLE_ITEMS.some((item) => item === value);

/** What a server config says about how the install is reached and for whom. */
export interface ServerPosture {
  readonly sessionRuntime?: SessionRuntime;
  /** The runtimes organizations may choose among; absent, the server offers `sessionRuntime`. */
  readonly sessionRuntimes?: ReadonlyArray<SessionRuntime>;
  /** The name the edge's certificate is for; absent, no edge runs. */
  readonly edgeHost?: string;
  readonly exposure?: Exposure;
  readonly tenancy?: Tenancy;
  /** Where workspace SSH is published apart from the web port (`--ssh-bind`); absent, it is not. */
  readonly sshBind?: string;
  readonly sshPort?: number;
  /** The gate items the operator states they verified from outside (`--declare`). */
  readonly declared?: ReadonlyArray<DeclarableItem>;
  /**
   * Where Mend's own web port is published, and the origin people open. The t3code gateway follows
   * them; absent, it reads as loopback.
   */
  readonly bind?: string;
  readonly appUrl?: string;
  /**
   * The t3code gateway's host port (docs/adr/0012), published where Mend's web port is; absent,
   * the gateway does not run.
   */
  readonly t3GatewayPort?: number;
  /** The host the edge serves the gateway on, its own origin (`--t3-gateway-origin`). */
  readonly t3GatewayOrigin?: string;
  /** Existing HTTPS proxy. Does not change the published port or configure Caddy. */
  readonly t3GatewayUrl?: string;
  readonly tailscaleName?: string;
  readonly preview?: ServerPreview;
}

/**
 * Live previews (docs/adr/0017).
 *
 * - `domain`: the edge serves each preview at `https://<label>.<domain>`. By default Caddy obtains
 *   each preview's certificate automatically using on-demand TLS gated by Mend's `/__mend/tls-ask`
 *   endpoint. Operators may also supply a wildcard certificate (`certificate` and `key`).
 * - `external`: the operator's HTTPS proxy serves the wildcard and holds the key.
 * - `tailnet` (decision 6): `tailscale serve` on this machine serves each preview at
 *   `https://<hostname>:<port>`, one port each from `ports`, under one Tailscale Service. No edge,
 *   no certificate of Mend's own.
 *
 * A config written before the tailnet mode has no `mode` and reads as `domain`.
 */
export type ServerPreview = DomainPreview | ExternalPreview | TailnetPreview;

export interface ExternalPreview {
  readonly mode: "external";
  readonly domain: string;
}

export interface DomainPreview {
  readonly mode: "domain";
  readonly domain: string;
  /** Absent when Caddy obtains per-preview certificates automatically via on-demand TLS. */
  readonly certificate?: string;
  readonly key?: string;
}

export interface TailnetPreview {
  readonly mode: "tailnet";
  /** `mend-preview.<MagicDNS suffix>`, the Tailscale Service's name. */
  readonly hostname: string;
  /** Ascending, no port twice (`readPreviewPorts`). */
  readonly ports: ReadonlyArray<number>;
}

/** `<address>:<port>` as Compose and the gate read it: IPv6 in brackets. */
export const publishedAddress = (address: string, port: number): string =>
  `${net.isIP(address) === 6 ? `[${address}]` : address}:${port}`;

const isLoopbackBindAddress = (address: string): boolean =>
  address === "::1" || address.startsWith("127.");

/** An address as a URL's host: IPv6 in brackets, every address as this machine's own loopback. */
const urlHostOf = (address: string): string =>
  address === "0.0.0.0"
    ? "127.0.0.1"
    : address === "::"
      ? "[::1]"
      : net.isIP(address) === 6
        ? `[${address}]`
        : address;

/**
 * Where a packaged install puts the t3code gateway (docs/adr/0012, "Access"; ADR 0004), and what a
 * T3 Code client enters in its Remote link. The gateway follows the exposure Mend's web port has:
 *
 * - on loopback, it stays on loopback;
 * - on a private address (a tailnet, a LAN), it is published on that same address, so a client on
 *   that network reaches it as it reaches Mend, with no tunnel;
 * - behind the edge, Mend's own port is on loopback and the gateway's stays beside it. The edge
 *   serves it only on an origin of its own (`--t3-gateway-origin`): a t3code client always uses a
 *   server's root path, so it cannot sit under a path of Mend's origin. Its raw port is never
 *   published beyond loopback on a public install.
 *
 * Every device pairs through Mend whatever the address, so who may use it does not change.
 */
export interface T3GatewayPlacement {
  /** The host address its port is published on. */
  readonly bind: string;
  readonly port: number;
  /** What T3 Code's Remote link takes, with a code from `mend pair`. */
  readonly url: string;
  /** Where this machine reads it: its published address, every address read as loopback. */
  readonly probeUrl: string;
  readonly proxy?: boolean;
  /** The host the edge serves it on, when it does. */
  readonly edgeHost?: string;
}

export const t3GatewayPlacement = (posture: ServerPosture): T3GatewayPlacement | undefined => {
  const port = posture.t3GatewayPort;
  if (port === undefined) return undefined;
  const web = posture.bind ?? "127.0.0.1";
  const behindEdge = posture.edgeHost !== undefined || posture.exposure === "public";
  const bind = behindEdge && !isLoopbackBindAddress(web) ? "127.0.0.1" : web;
  const probeUrl = `http://${urlHostOf(bind)}:${port}`;
  if (posture.edgeHost !== undefined && posture.t3GatewayOrigin !== undefined) {
    return {
      bind,
      port,
      url: `https://${posture.t3GatewayOrigin}`,
      probeUrl,
      edgeHost: posture.t3GatewayOrigin,
    };
  }
  if (posture.t3GatewayUrl !== undefined)
    return { bind, port, url: posture.t3GatewayUrl, probeUrl, proxy: true };
  if (isLoopbackBindAddress(bind)) return { bind, port, url: probeUrl, probeUrl };
  // The name people already reach Mend by, on the gateway's port; the address when there is none.
  const named = (() => {
    try {
      return posture.appUrl === undefined ? null : new URL(posture.appUrl).hostname;
    } catch {
      return null;
    }
  })();
  const host = named === null || named === "" ? urlHostOf(bind) : named;
  return { bind, port, url: `http://${host}:${port}`, probeUrl };
};

/** Whether the gateway answers from another machine without anything put in front of it. */
export const t3GatewayBeyondMachine = (placement: T3GatewayPlacement): boolean =>
  !isLoopbackBindAddress(placement.bind);

/**
 * A DNS name a public certificate can be issued for: two labels or more, letters, digits and
 * hyphens, no IP literal. Lowercased, a trailing dot dropped.
 */
export const parseEdgeHost = (value: string): string | null => {
  const host = value.trim().toLowerCase().replace(/\.$/, "");
  const labels = host.split(".");
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (
    host.length === 0 ||
    host.length > 253 ||
    labels.length < 2 ||
    !labels.every((part) => label.test(part)) ||
    net.isIP(host) !== 0
  ) {
    return null;
  }
  return host;
};

/**
 * The variables the posture puts in `server.env`, in order. `MEND_EXPOSURE` and `MEND_TENANCY`
 * are the operator's statements. With `multi`, and for a `public` exposure (ADR 0004 item 5: an
 * Internet-facing single-organization install needs the same items closed), every capture upload
 * is signed for its size. Only a `public` exposure also keeps Mend's own git to the tenant source
 * policy: several organizations on one Mend belong to one business (docs/adr/0003, "What multi
 * means"), so `multi` alone leaves it at `operator`, and private networks stay reachable.
 * `MEND_GIT_TRANSPORT_BIND_ORIGIN` and `MEND_SERVICE_HOSTS` stay unset, which is what the gate asks
 * of them. A `public` exposure also refuses bearers in URLs, which its gate needs
 * (`no-bearers-in-urls`).
 */
export const postureEnvironment = (
  posture: ServerPosture,
): ReadonlyArray<readonly [string, string]> => {
  const sizes = posture.tenancy === "multi" || posture.exposure === "public";
  return [
    ...(posture.sessionRuntime === undefined
      ? []
      : [["MEND_SESSION_RUNTIME", posture.sessionRuntime] as const]),
    ...(posture.sessionRuntimes === undefined
      ? []
      : [["MEND_SESSION_RUNTIMES", posture.sessionRuntimes.join(",")] as const]),
    ...(posture.exposure === undefined ? [] : [["MEND_EXPOSURE", posture.exposure] as const]),
    ...(posture.tenancy === undefined ? [] : [["MEND_TENANCY", posture.tenancy] as const]),
    ...(posture.exposure === "public" ? [["MEND_SOURCE_POLICY", "tenant"] as const] : []),
    ...(sizes ? [["MEND_CAPTURE_REQUIRE_SIZES", "true"] as const] : []),
    ...(posture.exposure === "public" ? [["MEND_URL_BEARERS", "refuse"] as const] : []),
    // The gate's workspace-ssh item reads where SSH is published apart from the web port; the
    // container cannot see what its host publishes.
    ...(posture.sshBind === undefined || posture.sshPort === undefined
      ? []
      : [["MEND_SSH_PUBLISHED", publishedAddress(posture.sshBind, posture.sshPort)] as const]),
    ...(posture.declared === undefined || posture.declared.length === 0
      ? []
      : [["MEND_EXPOSURE_DECLARED", posture.declared.join(",")] as const]),
  ];
};

/**
 * The t3code gateway's lines in `server.env`, read by `compose.t3.yaml` only: where its port is
 * published, and what the server reports about it (the exposure gate's `t3code-gateway` item,
 * `/api/machine`, which `mend pair` and `mend doctor` read). With an edge origin, the host Caddy
 * serves it on.
 */
export const t3GatewayEnvLines = (posture: ServerPosture): ReadonlyArray<string> => {
  const placement = t3GatewayPlacement(posture);
  if (placement === undefined) return [];
  return [
    `MEND_T3_GATEWAY_PORT=${placement.port}`,
    `MEND_T3_GATEWAY_BIND_HOST=${net.isIP(placement.bind) === 6 ? `[${placement.bind}]` : placement.bind}`,
    `MEND_T3_GATEWAY_PUBLISHED=${publishedAddress(placement.bind, placement.port)}`,
    `MEND_T3_GATEWAY_URL=${placement.url}`,
    ...(placement.edgeHost === undefined
      ? []
      : [`MEND_T3_GATEWAY_EDGE_HOST=${placement.edgeHost}`]),
  ];
};

export const PREVIEW_PUBLISHED = publishedAddress("127.0.0.1", PREVIEW_GATEWAY_PORT);

export const previewEnvLines = (posture: ServerPosture): ReadonlyArray<string> => {
  const preview = posture.preview;
  if (preview === undefined) return [];
  switch (preview.mode) {
    case "external":
    case "domain":
      return [
        `MEND_PREVIEW_DOMAIN=${preview.domain}`,
        `MEND_PREVIEW_PUBLISHED=${PREVIEW_PUBLISHED}`,
      ];
    case "tailnet":
      return [
        `MEND_PREVIEW_TAILNET_HOSTNAME=${preview.hostname}`,
        `MEND_PREVIEW_TAILNET_PORTS=${writePreviewPorts(preview.ports)}`,
        `MEND_PREVIEW_PUBLISHED=${PREVIEW_PUBLISHED}`,
      ];
  }
};

/** The `KEY=value` lines the posture and the edge add to `server.env`. */
export const postureEnvLines = (posture: ServerPosture): ReadonlyArray<string> => [
  ...(posture.edgeHost === undefined ? [] : [`MEND_EDGE_HOST=${posture.edgeHost}`]),
  ...t3GatewayEnvLines(posture),
  ...previewEnvLines(posture),
  ...postureEnvironment(posture).map(([key, value]) => `${key}=${value}`),
];

/**
 * `compose.posture.yaml`: the overlay that hands the posture to the `mend` container. It names
 * each variable and reads its value from `server.env`, so the value lives in one place. Absent
 * when no posture is declared, and the install renders as it did before the posture existed.
 */
export const renderPostureOverlay = (posture: ServerPosture): string | undefined => {
  const entries = postureEnvironment(posture);
  if (entries.length === 0) return undefined;
  return [
    "# Written by mend server setup: the posture this install declares, read from server.env",
    "# (docs/adr/0003-organizations-and-tenancy.md, docs/adr/0004-access-without-a-private-network.md).",
    "# MEND_EXPOSURE and MEND_TENANCY are the operator's statements. With multi tenancy or a public",
    "# exposure, every capture upload is signed for its size; a public exposure also keeps Mend's",
    "# own git to the tenant source policy. MEND_GIT_TRANSPORT_BIND_ORIGIN and MEND_SERVICE_HOSTS",
    "# are not set, which is what the multi mode gate asks of them.",
    "services:",
    "  mend:",
    "    environment:",
    ...entries.map(([key]) => `      ${key}: \${${key}:?set ${key} in server.env}`),
    "",
  ].join("\n");
};

/**
 * The gateway's state (pairings, the queue, archive flags) in a volume of its own, mounted in the
 * root the gateway is confined to (scripts/t3-gateway-root.sh): never in Mend's config volume,
 * which the gateway cannot see. It stays when the gateway is turned off.
 */
export const T3_GATEWAY_VOLUME = "mend-t3-gateway";
/** The label an image that carries the confined gateway has, set to `1` (Dockerfile). */
export const T3_GATEWAY_IMAGE_LABEL = "dev.sealant.mend.t3-gateway";
export const T3_GATEWAY_STATE_DIR = "/opt/mend-t3-gateway/state";

/** A Compose reference to a `server.env` value that refuses to start without it. */
const required = (key: string): string => `\${${key}:?set ${key} in server.env}`;

/**
 * `compose.t3.yaml`: the t3code gateway (docs/adr/0012, phase 4), when the operator turned it on.
 * It turns the gateway on in the `mend` container, publishes its port where Mend's web port is
 * published (`t3GatewayPlacement`), hands Mend what it reports about it, and mounts its state
 * volume. With an edge origin for it, the edge mounts the gateway's site and serves it there.
 * Absent when it is off.
 */
export const renderT3GatewayOverlay = (posture: ServerPosture): string | undefined => {
  const placement = t3GatewayPlacement(posture);
  if (placement === undefined) return undefined;
  return [
    "# Written by mend server setup --t3-gateway: the t3code gateway (docs/adr/0012), its own",
    "# listener beside Mend's, published on the address Mend's web port is published on. Every device",
    "# pairs through Mend. mend server setup --no-t3-gateway removes it.",
    "services:",
    "  mend:",
    "    environment:",
    '      MEND_T3_GATEWAY_ENABLED: "true"',
    "      # What the exposure report, mend pair and mend doctor say about it.",
    `      MEND_T3_GATEWAY_PUBLISHED: ${required("MEND_T3_GATEWAY_PUBLISHED")}`,
    `      MEND_T3_GATEWAY_URL: ${required("MEND_T3_GATEWAY_URL")}`,
    "    ports:",
    `      - "${required("MEND_T3_GATEWAY_BIND_HOST")}:${required("MEND_T3_GATEWAY_PORT")}:${T3_GATEWAY_CONTAINER_PORT}"`,
    "    volumes:",
    `      - ${T3_GATEWAY_VOLUME}:${T3_GATEWAY_STATE_DIR}`,
    ...(placement.edgeHost === undefined
      ? []
      : [
          "  # The edge serves the gateway on its own origin (--t3-gateway-origin): Caddy gets a",
          "  # certificate for it once its DNS points here, and reaches the gateway on the edge network.",
          "  edge:",
          "    environment:",
          `      MEND_T3_GATEWAY_EDGE_HOST: ${required("MEND_T3_GATEWAY_EDGE_HOST")}`,
          "    volumes:",
          `      - ./${T3_GATEWAY_CADDYFILE_NAME}:${T3_GATEWAY_CADDY_SITE}:ro`,
        ]),
    "volumes:",
    `  ${T3_GATEWAY_VOLUME}:`,
    "",
  ].join("\n");
};

export const renderPreviewOverlay = (posture: ServerPosture): string | undefined => {
  const preview = posture.preview;
  if (preview === undefined) return undefined;
  switch (preview.mode) {
    case "external":
      return domainPreviewOverlay("external", false);
    case "domain":
      return domainPreviewOverlay(
        "domain",
        preview.certificate !== undefined && preview.key !== undefined,
      );
    case "tailnet":
      return TAILNET_PREVIEW_OVERLAY;
  }
};

const domainPreviewOverlay = (mode: "domain" | "external", hasCertificateFiles: boolean): string =>
  [
    "# Written by mend server setup --preview-domain: live previews (docs/adr/0017), each at",
    mode === "external"
      ? "# https://<label>.<domain>, served by your own HTTPS proxy."
      : hasCertificateFiles
        ? "# https://<label>.<domain>, served by the edge with setup's copy of the certificate you supplied."
        : "# https://<label>.<domain>, served by the edge with automatic per-preview HTTPS.",
    "# The gateway's port is published on this machine's loopback only. mend server setup",
    "# --no-preview-domain removes it.",
    "services:",
    "  mend:",
    "    environment:",
    `      MEND_PREVIEW_PORT: "${PREVIEW_GATEWAY_PORT}"`,
    "      # Where Docker's published port reaches it, inside the container.",
    "      MEND_PREVIEW_BIND: 0.0.0.0",
    `      MEND_PREVIEW_DOMAIN: ${required("MEND_PREVIEW_DOMAIN")}`,
    `      MEND_PREVIEW_PUBLISHED: ${required("MEND_PREVIEW_PUBLISHED")}`,
    "    ports:",
    `      - "127.0.0.1:${PREVIEW_GATEWAY_PORT}:${PREVIEW_GATEWAY_PORT}"`,
    ...(mode === "external"
      ? []
      : [
          "  edge:",
          "    environment:",
          `      MEND_PREVIEW_DOMAIN: ${required("MEND_PREVIEW_DOMAIN")}`,
          ...(hasCertificateFiles ? [`    group_add: ["${storeFileGroup()}"]`] : []),
          "    volumes:",
          `      - ./${PREVIEW_CADDYFILE_NAME}:${PREVIEW_CADDY_SITE}:ro`,
          ...(hasCertificateFiles
            ? [
                `      - ./${PREVIEW_CERTIFICATE_COPY_NAME}:${PREVIEW_CERTIFICATE_TARGET}:ro`,
                `      - ./${PREVIEW_KEY_COPY_NAME}:${PREVIEW_KEY_TARGET}:ro`,
              ]
            : []),
        ]),
    "",
  ].join("\n");

/**
 * The tailnet mode's overlay: the gateway's port published on this machine's loopback, where
 * `tailscale serve` on the host forwards each preview's port. No edge, no certificate.
 */
const TAILNET_PREVIEW_OVERLAY = [
  "# Written by mend server setup --preview-tailnet: live previews (docs/adr/0017, decision 6), each",
  "# at https://<hostname>:<port>, served by tailscale serve on this machine. The gateway's port is",
  "# published on this machine's loopback only. mend server setup --no-preview-tailnet removes it.",
  "services:",
  "  mend:",
  "    environment:",
  `      MEND_PREVIEW_PORT: "${PREVIEW_GATEWAY_PORT}"`,
  "      # Where Docker's published port reaches it, inside the container.",
  "      MEND_PREVIEW_BIND: 0.0.0.0",
  `      MEND_PREVIEW_TAILNET_HOSTNAME: ${required("MEND_PREVIEW_TAILNET_HOSTNAME")}`,
  `      MEND_PREVIEW_TAILNET_PORTS: ${required("MEND_PREVIEW_TAILNET_PORTS")}`,
  `      MEND_PREVIEW_PUBLISHED: ${required("MEND_PREVIEW_PUBLISHED")}`,
  "    ports:",
  `      - "127.0.0.1:${PREVIEW_GATEWAY_PORT}:${PREVIEW_GATEWAY_PORT}"`,
  "",
].join("\n");

export const PREVIEW_CADDYFILE = [
  "# Written by mend server setup --preview-domain: live previews (docs/adr/0017), one host each",
  "# under the preview domain, apart from Mend's own origin.",
  "*.{$MEND_PREVIEW_DOMAIN} {",
  "\t# A wildcard needs DNS-01, so its certificate is issued elsewhere and supplied.",
  `\ttls ${PREVIEW_CERTIFICATE_TARGET} ${PREVIEW_KEY_TARGET}`,
  "",
  `\treverse_proxy mend:${PREVIEW_GATEWAY_PORT} {`,
  "\t\t# Event streams, hot reload and downloads go out as they arrive.",
  "\t\tflush_interval -1",
  "\t\ttransport http {",
  "\t\t\t# A request held for a stopped preview waits for it to start.",
  "\t\t\tresponse_header_timeout 10m",
  "\t\t}",
  "\t}",
  "",
  "\t# No uri, no Location and no Referer: the sign-in exchange carries a ticket in its query,",
  "\t# and an app's own paths and queries are its own. uri-free is the Caddyfile's snippet; Caddy's",
  "\t# error lines about these requests go to its default log, which holds neither.",
  "\tlog preview {",
  "\t\toutput stdout",
  "\t\timport uri-free",
  "\t}",
  "}",
  "",
].join("\n");

export const PREVIEW_ON_DEMAND_CADDYFILE = [
  "# Written by mend server setup --preview-domain: live previews (docs/adr/0017), one host each",
  "# under the preview domain, with automatic per-preview HTTPS gated by Mend's tls-ask endpoint.",
  "*.{$MEND_PREVIEW_DOMAIN} {",
  "\ttls {",
  "\t\ton_demand",
  "\t}",
  "",
  `\treverse_proxy mend:${PREVIEW_GATEWAY_PORT} {`,
  "\t\t# Event streams, hot reload and downloads go out as they arrive.",
  "\t\tflush_interval -1",
  "\t\ttransport http {",
  "\t\t\t# A request held for a stopped preview waits for it to start.",
  "\t\t\tresponse_header_timeout 10m",
  "\t\t}",
  "\t}",
  "",
  "\t# No uri, no Location and no Referer: the sign-in exchange carries a ticket in its query,",
  "\t# and an app's own paths and queries are its own. uri-free is the Caddyfile's snippet; Caddy's",
  "\t# error lines about these requests go to its default log, which holds neither.",
  "\tlog preview {",
  "\t\toutput stdout",
  "\t\timport uri-free",
  "\t}",
  "}",
  "",
].join("\n");

export const previewCaddyfileOf = (preview: DomainPreview): string =>
  preview.certificate !== undefined && preview.key !== undefined
    ? PREVIEW_CADDYFILE
    : PREVIEW_ON_DEMAND_CADDYFILE;
export const composeOverlays = (
  posture: ServerPosture & {
    readonly mirrors?: ServerMirrors;
    readonly workspaceImages?: ServerWorkspaceImages;
    readonly workspaceMemory?: ServerWorkspaceMemory;
    readonly telemetry?: ServerTelemetry;
    readonly remoteEndpoints?: ServerRemoteEndpoints;
    readonly boat?: ServerBoat;
  },
): ReadonlyArray<string> => [
  ...(posture.edgeHost === undefined ? [] : [EDGE_COMPOSE_FILE]),
  ...(renderPostureOverlay(posture) === undefined ? [] : [POSTURE_COMPOSE_FILE]),
  ...(runsMirrors(posture.mirrors) ? [MIRRORS_COMPOSE_FILE] : []),
  ...(posture.workspaceImages === undefined ? [] : [WORKSPACE_IMAGES_COMPOSE_FILE]),
  ...(posture.workspaceMemory === undefined ? [] : [WORKSPACE_MEMORY_COMPOSE_FILE]),
  ...(posture.telemetry === undefined ? [] : [TELEMETRY_COMPOSE_FILE]),
  ...(namesHostVm(posture) ? [HOST_VM_COMPOSE_FILE] : []),
  ...(posture.t3GatewayPort === undefined ? [] : [T3_GATEWAY_COMPOSE_FILE]),
  ...(posture.tailscaleName === undefined ? [] : [TAILSCALE_COMPOSE_FILE]),
  ...(posture.preview === undefined ? [] : [PREVIEW_COMPOSE_FILE]),
  ...(posture.remoteEndpoints === undefined ? [] : [REMOTE_ENDPOINTS_COMPOSE_FILE]),
  ...(posture.boat === undefined ? [] : [BOAT_COMPOSE_FILE]),
  ...(posture.boat?.imageRetention === false ? [BOAT_IMAGES_COMPOSE_FILE] : []),
];

// ── what `mend server status` says ─────────────────────────────────────────

/** The facts `/api/health` carries about the posture; each absent on a server older than it. */
export interface HealthPosture {
  readonly tenancy: Tenancy | null;
  readonly tenancyGate: {
    readonly passed: boolean;
    readonly failing: ReadonlyArray<string>;
  } | null;
  readonly exposure: {
    readonly declared: Exposure;
    readonly open: number;
    readonly unobservable: number;
  } | null;
}

const record = (value: unknown): ReadonlyMap<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? new Map(Object.entries(value))
    : null;

/** What a health body says about tenancy and exposure; a field that is not there reads null. */
export const healthPosture = (body: unknown): HealthPosture => {
  const fields = record(body);
  const tenancy = fields?.get("tenancy");
  const gate = record(fields?.get("tenancyGate"));
  const passed = gate?.get("passed");
  const failing = gate?.get("failing");
  const exposure = record(fields?.get("exposure"));
  const declared = exposure?.get("declared");
  const open = exposure?.get("open");
  const unobservable = exposure?.get("unobservable");
  return {
    tenancy: typeof tenancy === "string" && isTenancy(tenancy) ? tenancy : null,
    tenancyGate:
      typeof passed === "boolean" && Array.isArray(failing)
        ? {
            passed,
            failing: failing.filter((item): item is string => typeof item === "string"),
          }
        : null,
    exposure:
      typeof declared === "string" &&
      isExposure(declared) &&
      typeof open === "number" &&
      typeof unobservable === "number"
        ? { declared, open, unobservable }
        : null,
  };
};

/** The gateway as the install publishes it, in one line; none when it is off. */
const t3GatewayDeclaredLines = (posture: ServerPosture): ReadonlyArray<string> => {
  const placement = t3GatewayPlacement(posture);
  if (placement === undefined) return [];
  const published = publishedAddress(placement.bind, placement.port);
  return [
    placement.proxy
      ? `t3code gateway · on · proxy at ${placement.url} · port published on ${published}`
      : placement.edgeHost !== undefined
        ? `t3code gateway · on · served by the edge at ${placement.url} · its port published on ${published} only`
        : t3GatewayBeyondMachine(placement)
          ? `t3code gateway · on · published on ${published}, where Mend's web port is · T3 Code's Remote link takes ${placement.url}`
          : `t3code gateway · on · published on ${published} only · reached from this machine${posture.edgeHost === undefined ? "" : "; mend server setup --t3-gateway-origin <host> serves it through the edge"}`,
  ];
};

/** Previews as the install declares them, in one line; none when they are off. */
const previewDeclaredLines = (preview: ServerPreview | undefined): ReadonlyArray<string> => {
  if (preview === undefined) return [];
  switch (preview.mode) {
    case "external":
      return [
        `previews · https://<label>.${preview.domain} · external HTTPS proxy · gateway published only on ${PREVIEW_PUBLISHED}`,
      ];
    case "domain":
      return [
        preview.certificate !== undefined
          ? `previews · https://<label>.${preview.domain} · served by the edge with setup's copy of ${preview.certificate} · the gateway's port published on ${PREVIEW_PUBLISHED} only`
          : `previews · https://<label>.${preview.domain} · served by Caddy with automatic HTTPS per preview · the gateway's port published on ${PREVIEW_PUBLISHED} only`,
      ];
    case "tailnet":
      return [
        `previews · https://${preview.hostname}:<port> · ports ${writePreviewPorts(preview.ports)} · served by tailscale serve on this machine · the gateway's port published on ${PREVIEW_PUBLISHED} only`,
      ];
  }
};

/** The posture as the install declares it, one line each; a default is said to be one. */
export const declaredPostureLines = (posture: ServerPosture): ReadonlyArray<string> => [
  ...(posture.edgeHost === undefined
    ? []
    : [`edge · ${posture.edgeHost} · ${EDGE_IMAGE} on 80 and 443 · Mend's own port on loopback`]),
  ...t3GatewayDeclaredLines(posture),
  ...previewDeclaredLines(posture.preview),
  `exposure · declared ${posture.exposure ?? "private"}${posture.exposure === undefined ? " · the default, not set on this install" : ""}`,
  `tenancy · declared ${posture.tenancy ?? "single"}${posture.tenancy === undefined ? " · the default, not set on this install" : ""}`,
  ...(posture.sshBind === undefined || posture.sshPort === undefined
    ? []
    : [
        `workspace ssh · published on ${publishedAddress(posture.sshBind, posture.sshPort)} apart from the web port`,
      ]),
  ...(posture.declared === undefined || posture.declared.length === 0
    ? []
    : [`stated verified from outside · ${posture.declared.join(", ")}`]),
];

/**
 * What a look into Caddy's data found: the certificate file for the host, none there, or no look
 * at all. Only the first two are observations; the third says why there was none.
 */
export type EdgeCertificate =
  | { readonly kind: "observed"; readonly file: string }
  | { readonly kind: "none" }
  | { readonly kind: "unavailable"; readonly reason: string };

/** What the edge's container and Caddy's data showed. */
export interface EdgeObservation {
  /** Whether the `edge` service is among the running Compose services. */
  readonly running: boolean;
  readonly certificate: EdgeCertificate;
}

export const observedEdgeLine = (host: string, observed: EdgeObservation): string =>
  [
    `edge · ${host}`,
    observed.running ? "container running" : "container not running",
    observed.certificate.kind === "observed"
      ? `certificate observed in Caddy's data · ${observed.certificate.file}`
      : observed.certificate.kind === "none"
        ? "no certificate in Caddy's data yet · mend server logs shows what Caddy tried"
        : `certificate not observed · ${observed.certificate.reason}`,
  ].join(" · ");

/** The posture as the running server reports it, beside what was declared. */
export const observedPostureLines = (
  posture: ServerPosture,
  health: HealthPosture,
): ReadonlyArray<string> => {
  const lines: Array<string> = [];
  if (health.exposure === null) {
    lines.push("exposure · observed · this server reports no exposure · it predates the gate");
  } else {
    const { declared, open, unobservable } = health.exposure;
    const observable = open - unobservable;
    lines.push(
      [
        `exposure · observed ${declared}`,
        open === 0
          ? "public exposure gate · nothing open"
          : `public exposure gate · ${open} item${open === 1 ? "" : "s"} open · ${observable} this build can observe · ${unobservable} no build can`,
        "mend operator exposure lists them",
      ].join(" · "),
    );
    if (posture.exposure !== undefined && declared !== posture.exposure) {
      lines.push(
        `exposure · the running server declares ${declared}, this install ${posture.exposure}: it was started before the last mend server setup`,
      );
    }
  }
  if (health.tenancy === null || health.tenancyGate === null) {
    lines.push("tenancy · observed · this server reports no tenancy · it predates organizations");
  } else {
    const { failing } = health.tenancyGate;
    lines.push(
      [
        `tenancy · observed ${health.tenancy}`,
        failing.length === 0
          ? "multi mode gate · nothing open"
          : `multi mode gate · open: ${failing.join(", ")}`,
        "mend operator gate lists every item",
      ].join(" · "),
    );
    if (posture.tenancy !== undefined && health.tenancy !== posture.tenancy) {
      lines.push(
        `tenancy · the running server declares ${health.tenancy}, this install ${posture.tenancy}: it was started before the last mend server setup`,
      );
    }
  }
  return lines;
};
