import { createHmac, randomBytes } from "node:crypto";
import * as dns from "node:dns/promises";
import * as fs from "node:fs";
import { readFile } from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import { SessionRuntime } from "@mend/domain";
import {
  HOST_USER_NAMESPACE_FILES,
  HOST_USER_NAMESPACE_SYSCTL_FILE,
  type HostUserNamespaces,
  hostUserNamespacesSysctlLines,
  hostUserNamespacesFix,
  hostUserNamespacesOf,
} from "@mend/domain/host-user-namespaces";
import {
  type BoatAddress,
  boatAddressLine,
  boatGatewayLine,
  parseDuration,
  ServerBoatFacts,
  serverBoatLines,
  sessionRuntimesLine,
  type StatusLine,
} from "@mend/domain/workbench";
import { readPreviewPorts, writePreviewPorts } from "@mend/network";
import { Schema } from "effect";

import {
  needsInput,
  readinessResult,
  requestFailure,
  type CommandResult,
  type ReadinessItem,
} from "./command-result.ts";
import {
  type DockerDaemonFacts,
  dockerStopSetupLine,
  hostDockerDaemonFacts,
  readDockerStop,
  WORKSPACE_STOP_TIMEOUT_SECONDS,
} from "./docker-shutdown.ts";
import { redact } from "./doctor-bundle.ts";
import { promptHidden } from "./mcp-servers.ts";
import { renderExposure, renderGate } from "./organization.ts";
import { createFirstAccount, type FirstAccountReceipt } from "./server-account.ts";
import {
  BOAT_COMPOSE_FILE,
  BOAT_GATEWAY_IMAGE_LABEL,
  BOAT_IMAGES_COMPOSE_FILE,
  boatEnvLines,
  boatImagesLine,
  isBoatApiKey,
  isBoatOrganization,
  isBoatOverlayOf,
  KEEP_BOAT,
  parseBoatApiKey,
  parseBoatDeploymentId,
  parseBoatField,
  parseBoatOrganization,
  renderBoatImagesOverlay,
  renderBoatOverlay,
  resolveBoat,
  resolveBoatKey,
  sameBoat,
  type BoatRequest,
  type ServerBoat,
  type ServerBoatKey,
} from "./server-boat.ts";
import {
  claimServerDockerVolumes,
  findServerOldData,
  leftoversRemoval,
  MEND_DOCKER_NAMESPACE,
  MEND_DOCKER_NAMESPACE_WITH_GARAGE,
  removeServerLeftovers,
  serverOldDataWords,
  SERVER_VOLUME_OWNER_LABEL,
  serverVolumeOwner,
  type ServerDockerNamespace,
  verifyServerDockerVolumes,
} from "./server-docker-volumes.ts";
import {
  composeOverlays,
  declaredPostureLines,
  type DomainPreview,
  DEFAULT_T3_GATEWAY_PORT,
  EDGE_CADDYFILE,
  EDGE_COMPOSE_OVERLAY,
  type EdgeCertificate,
  EXPOSURES,
  type Exposure,
  healthPosture,
  DECLARABLE_ITEMS,
  type DeclarableItem,
  isDeclarableItem,
  isExposure,
  isTenancy,
  observedEdgeLine,
  observedPostureLines,
  parseEdgeHost,
  postureEnvLines,
  postureEnvironment,
  PREVIEW_CADDY_SITE,
  PREVIEW_CADDYFILE_NAME,
  PREVIEW_ON_DEMAND_CADDYFILE,
  previewCaddyfileOf,
  PREVIEW_COMPOSE_FILE,
  publishedAddress,
  renderPostureOverlay,
  renderPreviewOverlay,
  renderT3GatewayOverlay,
  type ServerPreview,
  type TailnetPreview,
  T3_GATEWAY_CADDY_SITE,
  T3_GATEWAY_CADDYFILE,
  T3_GATEWAY_CADDYFILE_NAME,
  T3_GATEWAY_IMAGE_LABEL,
  T3_GATEWAY_VOLUME,
  TAILSCALE_COMPOSE_FILE,
  t3GatewayBeyondMachine,
  type T3GatewayPlacement,
  t3GatewayPlacement,
  type Tenancy,
  TENANCIES,
} from "./server-edge.ts";
import {
  ensureMacHostVmInstalled,
  observeMacVmdStatusLines,
  parseMacHostVmField,
  type ServerMacHostVm,
  upgradeMacHostVm,
} from "./server-host-vm-mac.ts";
import {
  HOST_VM_COMPOSE_FILE,
  type HostVmDockerHost,
  type HostVmObservation,
  hostVmChoice,
  hostVmChoiceLine,
  namesHostVm,
  observeHostVm,
  renderHostVmOverlay,
  sharedFilesystemLines,
} from "./server-host-vm.ts";
import {
  DEFAULT_MIRRORS,
  DEFAULT_NPM_MIRROR_MAX_SIZE,
  DOCKER_MIRROR_CONTAINER,
  dockerMirrorTraffic,
  DEFAULT_DOCKER_MIRROR_MAX_SIZE,
  DOCKER_MIRROR_GUARD,
  DOCKER_MIRROR_GUARD_NAME,
  dockerMirrorLogin,
  mirrorDiskOf,
  mirrorDiskProbe,
  isDockerHubCredential,
  mirrorImagesOf,
  mirrorServices,
  mirrorsEnvLines,
  MIRRORS_COMPOSE_FILE,
  NPM_MIRROR_CONF,
  NPM_MIRROR_CONF_NAME,
  npmMirrorTraffic,
  observedDockerMirrorLine,
  observedNpmMirrorLine,
  parseMirrorSize,
  renderMirrorsOverlay,
  runsMirrors,
  type ServerMirrors,
} from "./server-mirrors.ts";
import {
  checkPreview,
  KEEP_PREVIEW,
  observePreviewGateway,
  observeTailnet,
  parsePreviewFile,
  parsePreviewPorts,
  requiredPreviewCapability,
  previewDomainLine,
  previewImageProblem,
  type PreviewPem,
  type PreviewRequest,
  PREVIEWS_IMAGE_LABEL,
  resolvePreview,
  type TailnetObservation,
  tailnetServeLines,
} from "./server-preview.ts";
import {
  edgeServedEndpoints,
  parseRemoteEndpoints,
  REMOTE_ENDPOINTS_CADDYFILE,
  REMOTE_ENDPOINTS_CADDYFILE_NAME,
  remoteEndpointsEnvLines,
  renderRemoteEndpointsOverlay,
  REMOTE_ENDPOINTS_COMPOSE_FILE,
  type ServerRemoteEndpoints,
} from "./server-remote-endpoints.ts";
import { MendRequestError } from "./server-request.ts";
import {
  runServerProcess,
  serverComposeArgs,
  serverProcessDeadlines,
  type ServerProcessOptions,
} from "./server-runtime.ts";
import { ServerSetupError, setupError } from "./server-setup-error.ts";
import {
  changeLines,
  chooseDockerEngine,
  dnsGuideLines,
  type DockerEngine,
  GUIDE_INTRO,
  GUIDE_TITLE,
  type GuideIo,
  type GuideObservations,
  type GuideUi,
  isPublicAddress,
  offerLeftoverRemoval,
  runGuide,
  sayObserved,
  type SetupSettings,
  type TailscaleFacts,
  tailscaleFactsOf,
} from "./server-setup-guide.ts";
import {
  withServerStore,
  ServerStoreError,
  type ServerFiles,
  type HeldBackup,
  type ServerBackup,
  type ServerStore,
  type ServerStoreResult,
  type ServerGeneration,
} from "./server-store.ts";
import {
  connectTailscale,
  validTailscaleName,
  nameProblem,
  tailscaleServices,
  TAILSCALE_STATE,
  TAILSCALE_IMAGE,
  renderTailscale,
} from "./server-tailscale.ts";
import {
  parseTelemetryField,
  parseTelemetryValue,
  renderTelemetryOverlay,
  resolveTelemetry,
  type ServerTelemetry,
  TELEMETRY_COMPOSE_FILE,
  TELEMETRY_FIELDS,
  type TelemetryValue,
  telemetryChangedLines,
  telemetryLine,
} from "./server-telemetry.ts";
import {
  parseWorkspaceImageKeep,
  parseWorkspaceImageMinAge,
  parseWorkspaceImagesField,
  renderWorkspaceImagesOverlay,
  resolveWorkspaceImages,
  type ServerWorkspaceImages,
  WORKSPACE_IMAGE_KEEP_RULE,
  WORKSPACE_IMAGE_MIN_AGE_RULE,
  WORKSPACE_IMAGES_COMPOSE_FILE,
  type WorkspaceImageValue,
  workspaceImagesChangedLines,
  workspaceImagesLine,
} from "./server-workspace-images.ts";
import {
  parseWorkspaceMemory,
  parseWorkspaceMemoryField,
  renderWorkspaceMemoryOverlay,
  resolveWorkspaceMemory,
  type ServerWorkspaceMemory,
  WORKSPACE_MEMORY_COMPOSE_FILE,
  WORKSPACE_MEMORY_RULE,
  type WorkspaceMemoryValue,
  workspaceMemoryChangedLines,
  workspaceMemoryLine,
} from "./server-workspace-memory.ts";
import { redactCredentials } from "./shared.ts";
import { cliVersion } from "./version.ts";

const CONFIG_SCHEMA_VERSION = 1;
const ASSET_CONTRACT = "mend-docker-v2";
/**
 * Contracts an existing installation may still be on. v1 bundles ran RabbitMQ and a loopback
 * registry (`MEND_RABBITMQ_PASSWORD`, `MEND_REGISTRY_PORT`); v2 bundles need neither. A v1
 * generation stays readable so `mend server upgrade` can move it to v2 without touching the
 * volume-ownership identity.
 */
const LEGACY_ASSET_CONTRACTS: ReadonlySet<string> = new Set(["mend-docker-v1"]);
const MINIMUM_DOCKER_API = "1.45";
const DEFAULT_APP_PORT = 3105;
const DEFAULT_SSH_PORT = 2222;
const DEFAULT_BIND = "127.0.0.1";
const COMPOSE_ASSET = "compose.v2.yaml";
const POSTGRES_INIT_ASSET = "postgres-init.sh";
const RELEASE_BASE = "https://github.com/sealant-sh/Mend/releases/download";
const LATEST_RELEASE_URL = "https://api.github.com/repos/sealant-sh/Mend/releases/latest";

interface CommandOutput {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string;
}

interface FetchOutput {
  readonly status: number;
  readonly body: string;
  readonly error?: string;
}

/** Runtime operations for local server management; the historical name remains compatible. */
export interface ServerSetupRuntime {
  /** Directory where setup persists compose, configuration, and secrets. */
  readonly configDir: string;
  /** Host operating system reported by Node. */
  readonly platform: NodeJS.Platform;
  /** CPU architecture on macOS (`arm64` required for native Virtualization.framework). */
  readonly arch?: string;
  /** Darwin release (`os.release()`) on macOS. */
  readonly osRelease?: string;
  /** User home directory for macOS `~/Library/Application Support/Mend` and `LaunchAgents`. */
  readonly homeDir?: string;
  /** Numeric user id for `gui/<uid>` launchd operations on macOS. */
  readonly uid?: number;
  /** Optional local `.tar.gz` path overriding the pinned macOS `sealant-vmd` download URL. */
  readonly macVmdBundlePath?: string;
  /** Version of this CLI, used for a fresh server pin. */
  readonly cliVersion: string;
  /** Run without a shell; enforce deadlines and await group termination; capture bounded output or stream stdout to an exclusive private file. */
  readonly run: (
    command: string,
    args: ReadonlyArray<string>,
    options?: ServerProcessOptions,
  ) => Promise<CommandOutput>;
  /** Fetch text with a bounded request timeout, and the headers given, when any. */
  fetchText(
    url: string,
    timeoutMs: number,
    headers?: Readonly<Record<string, string>>,
  ): Promise<FetchOutput>;
  /** Generate installation credentials once. */
  randomBytes(size: number): Buffer;
  /** Wait between advertised health probes. */
  sleep(milliseconds: number): Promise<void>;
  /** Print one progress or result line. */
  readonly writeLine: (line: string) => void;
  /**
   * An abort signal for Ctrl+C (SIGINT) and SIGTERM while a command follows something without
   * end (`mend server logs --follow`); `release` stops listening. Absent: following is refused.
   */
  readonly interruption?: () => { readonly signal: AbortSignal; readonly release: () => void };
  /**
   * Whether /dev/kvm is on this machine. Present, setup chooses where a fresh install's sessions
   * run when nothing names it (`settleHostVm`): host-vm and Docker where the Mend it sets up has
   * host-vm and this server's KVM passes the vm-runner self-test, Docker alone otherwise. Absent: setup never looks, and an install that
   * names no runtime offers Docker, as before host-vm.
   */
  readonly kvmDevice?: () => boolean;
  /** Receives only public facts while the installation lock is held. */
  readonly observe?: (observation: ServerObservation) => void;
  /**
   * This machine's saved sign-in (`cli.json` under the config directory given, or `MEND_URL` and
   * `MEND_TOKEN`), when there is one: `mend server status` reads the operator's gate reports with
   * it. Absent: status reads health alone.
   */
  readonly readLogin?: (
    configDir: string,
  ) => { readonly url: string; readonly token: string } | null;
  /**
   * This host's Docker daemon facts beside `docker info`'s JSON (null when it did not answer): its
   * running containers' stop timeouts and the systemd unit that runs it (`docker-shutdown.ts`).
   * Absent: setup does not read them.
   */
  readonly dockerDaemonFacts?: (infoStdout: string | null, context: string) => DockerDaemonFacts;
  /**
   * Try workspace SSH where `--ssh-bind` published it, from this machine: the bind itself, or each
   * of this machine's addresses for an unspecified bind. Each answer is the SSH banner read, or null
   * when nothing answered. Absent: setup says where it is published and observes nothing.
   */
  readonly probeSsh?: (bind: string, port: number) => Promise<ReadonlyArray<SshProbe>>;
  /**
   * Whether something on this machine already holds `<address>:<port>` (127.0.0.1 when no address
   * is given): Mend's web and SSH ports before setup publishes them, the t3code gateway's before it
   * is first published. Absent, nothing is checked.
   */
  readonly portTaken?: (port: number, address?: string) => Promise<boolean>;
  /**
   * `DOCKER_CONTEXT` as the person's shell set it, when set: a fresh install takes it as docker
   * itself does, as if `--context` named it. Absent: the context comes from flags and Docker.
   */
  readonly dockerContextVariable?: string;
  /** How long setup waits for `probeSsh` altogether; `SSH_PROBE_BOUND_MS` when absent. */
  readonly sshProbeBoundMs?: number;
  /** Read standard input to its end: `--docker-hub-token-stdin` takes the token from here. */
  readonly readStdin?: () => Promise<string>;
  /**
   * Whether standard input is a terminal: then `--boat-api-key-stdin` asks for the key with
   * `askHidden` instead of reading standard input, which would echo a pasted key (SLNT-822).
   */
  readonly stdinIsTerminal?: boolean;
  /** Reads one line without echoing it, as `mend boat connect` does; null when cancelled. */
  readonly askHidden?: (label: string) => Promise<string | null>;
  /**
   * A terminal to ask on. Present, `mend server setup` with no flags asks its questions
   * (server-setup-guide.ts); absent, it asks nothing, and a fresh install with no flags is refused
   * unless `--yes` takes the defaults.
   */
  readonly prompter?: (prompt: string) => Promise<string | null>;
  /**
   * A terminal that draws its prompts (server-setup-clack.ts), given only beside `prompter`.
   * Present, the guide and setup's yes/no questions are drawn: arrow keys, a Yes / No toggle,
   * notes in a box. Absent, they are typed lines, as a script or a test answers them.
   */
  readonly guideUi?: () => Promise<GuideUi>;
  /** The addresses a name resolves to from here; null when it does not resolve. */
  readonly lookupHost?: (host: string) => Promise<ReadonlyArray<string> | null>;
  /** This machine's own addresses, loopback excluded. */
  readonly localAddresses?: () => ReadonlyArray<string>;
  /**
   * The URL this machine's CLI saved in `cli.json` under the config directory given (the file
   * alone, not `MEND_URL`), and whether a token is saved beside it. Null when there is none.
   * Absent: setup does not read it.
   */
  readonly savedCliLogin?: (configDir: string) => SavedCliLogin | null;
  /**
   * Point `cli.json` at another URL, writing the file when there is none. Its token and device
   * stay unless `keepSignIn` is false: a sign-in made at another server means nothing to this one.
   * Absent: setup only says how.
   */
  readonly repointCliLogin?: (
    configDir: string,
    url: string,
    options?: { readonly keepSignIn: boolean },
  ) => void;
  /** Present when running over SSH: guides fresh setup toward remote access and adds an `ssh -L` hint on loopback. */
  readonly sshSession?: { readonly user: string; readonly host: string };
  /** Overrides `createFirstAccount` when bootstrapping the first operator before opening public HTTPS. */
  readonly createFirstAccount?: typeof createFirstAccount;
  /** Outbound public IPv4 lookup for NAT/VM installs where local interfaces hold only private IPs. */
  readonly detectPublicIp?: () => Promise<string | null>;
}

/** This machine's CLI sign-in, as `cli.json` holds it. */
export interface SavedCliLogin {
  readonly url: string;
  readonly signedIn: boolean;
}

/** One address workspace SSH was tried at, and what answered there. */
export interface SshProbe {
  readonly address: string;
  /** The first line the gateway sent (`SSH-2.0-…`), or null when nothing answered in time. */
  readonly banner: string | null;
}

/** Observable result of a server command. Expected lifecycle failures do not reject. */
export type ServerCommandResult =
  | { readonly _tag: "ok" }
  | { readonly _tag: "error"; readonly message: string };

/** Public lifecycle facts. Installation credentials never enter this shape. */
export interface ServerObservation {
  readonly url: string | null;
  readonly version: string | null;
  readonly declared: { readonly exposure: string; readonly tenancy: string };
  readonly items: ReadonlyArray<ReadinessItem>;
  readonly firstAccount?: FirstAccountReceipt;
}

const reportServer = (
  runtime: ServerSetupRuntime,
  config: ServerConfig,
  items: ReadonlyArray<ReadinessItem>,
): void => {
  runtime.observe?.({
    url: config.appUrl,
    version: config.serverVersion,
    declared: { exposure: config.exposure ?? "loopback", tenancy: config.tenancy ?? "single" },
    items,
  });
};

interface SetupOptions {
  /**
   * `--session-runtime`: where an organization's new sessions run until it chooses. Naming host-vm
   * here or in `--session-runtimes` runs setup's host-vm checks, and a failed one, or a Mend from
   * before host-vm, refuses the run. With neither flag, a fresh install has them chosen
   * (`settleHostVm`).
   */
  readonly sessionRuntime?: SessionRuntime;
  /** `--session-runtimes`: the runtimes organizations may choose among. */
  readonly sessionRuntimes?: ReadonlyArray<SessionRuntime>;
  readonly remoteEndpoints?: ServerRemoteEndpoints | null;
  /**
   * `--boat-deployment-id`, `--boat-api-key-stdin`, `--no-boat-api-key`, `--[no-]boat-organization`,
   * `--[no-]boat-resources`, `--no-boat`.
   */
  readonly boat: BoatRequest;
  readonly context: string | undefined;
  readonly version: string | undefined;
  readonly bind: string | undefined;
  /** `--ssh-bind <ip>`: where the SSH gateway is published, when not on `--bind`. */
  readonly sshBind: string | undefined;
  readonly url: string | undefined;
  readonly origins: ReadonlyArray<string> | undefined;
  readonly appPort: number | undefined;
  readonly sshPort: number | undefined;
  readonly dockerSocket: string | undefined;
  readonly assetsDir: string | undefined;
  readonly offline: boolean;
  /** `--edge <host>`: run the TLS edge for this name. Omitted keeps the saved one. */
  readonly edge: string | undefined;
  readonly tailscale?: string | null;
  /** `--no-edge`: take a saved edge away. */
  readonly noEdge: boolean;
  /** `--exposure`, `--tenancy`: the posture declared; omitted keeps the saved one. */
  readonly exposure: Exposure | undefined;
  readonly tenancy: Tenancy | undefined;
  /** `--declare <item>`, repeatable: gate items verified from outside. `none` clears; omitted keeps. */
  readonly declared: ReadonlyArray<DeclarableItem> | undefined;
  /** `--undeclare <item>`, repeatable: take one statement back; the others stay. */
  readonly undeclared: ReadonlyArray<DeclarableItem>;
  /** `--yes`: no questions and no confirmation, with no other flag on a fresh install too. */
  readonly yes: boolean;
  /** `--npm-mirror` (true), `--no-npm-mirror` (false); omitted keeps the saved choice. */
  readonly npmMirror: boolean | undefined;
  /** `--npm-mirror-max-size`: the npm mirror's cap; omitted keeps the saved one. */
  readonly npmMirrorMaxSize: string | undefined;
  /** `--docker-mirror` (true), `--no-docker-mirror` (false); omitted keeps the saved choice. */
  readonly dockerMirror: boolean | undefined;
  /** `--docker-mirror-max-size`: the Docker mirror's cap; omitted keeps the saved one. */
  readonly dockerMirrorMaxSize: string | undefined;
  /**
   * `--workspace-image-keep`, `--workspace-image-min-age` (server-workspace-images.ts): how many
   * workspace images the bundled worker keeps, and for how long. `default` takes a saved value
   * away; omitted keeps the saved one.
   */
  readonly workspaceImageKeep: WorkspaceImageValue | undefined;
  readonly workspaceImageMinAge: WorkspaceImageValue | undefined;
  /**
   * `--workspace-memory`, `--workspace-docker-memory` (server-workspace-memory.ts): the memory
   * limit of each session's workspace and of its Docker service. `default` takes a saved value
   * away; omitted keeps the saved one.
   */
  readonly workspaceMemory: WorkspaceMemoryValue | undefined;
  readonly workspaceDockerMemory: WorkspaceMemoryValue | undefined;
  /**
   * `--sentry-dsn`, `--sealant-sentry-dsn`, `--sealantd-sentry-dsn`, `--sentry-browser-dsn`,
   * `--sentry-environment`, `--sentry-traces-sample-rate` (server-telemetry.ts): where errors and traces go. `default`
   * takes a saved value away; omitted keeps the saved one.
   */
  readonly telemetry: Readonly<Partial<Record<keyof ServerTelemetry, TelemetryValue>>>;
  /** `--docker-hub-username` with `--docker-hub-token-stdin`: the Docker mirror's upstream login. */
  readonly dockerHubUsername: string | undefined;
  readonly dockerHubTokenStdin: boolean;
  /** `--no-docker-hub-login`: the Docker mirror pulls anonymously again. */
  readonly noDockerHubLogin: boolean;
  /** `--t3-gateway`: run the t3code gateway (docs/adr/0012). Omitted keeps the saved choice. */
  readonly t3Gateway: boolean;
  /** `--t3-gateway-port <port>`: its port; implies `--t3-gateway`. */
  readonly t3GatewayPort: number | undefined;
  /** `--no-t3-gateway`: turn it off. */
  readonly noT3Gateway: boolean;
  /** `--t3-gateway-origin <host>`: the edge serves the gateway on this host; implies `--t3-gateway`. */
  readonly t3GatewayOrigin: string | undefined;
  /** `--no-t3-gateway-origin`: the edge stops serving it; the gateway stays on. */
  readonly noT3GatewayOrigin: boolean;
  readonly t3GatewayUrl: string | undefined;
  readonly noT3GatewayUrl: boolean;
  /**
   * `--preview-domain`, `--preview-certificate`, `--preview-key`, `--preview-tailnet`,
   * `--preview-tailnet-ports` and their `--no-` forms: what they ask of live previews.
   */
  readonly preview: PreviewRequest;
  /**
   * `--allow-userns` (true), `--no-allow-userns` (false): whether setup allows unprivileged user
   * namespaces on a Docker host whose kernel refuses them. Omitted: asked on a terminal, else the
   * command is printed.
   */
  readonly allowUserns: boolean | undefined;
}

/** Parsed server configuration shared by setup and lifecycle commands. */
export interface ServerConfig {
  /**
   * Where an organization's new sessions run until it chooses (`MEND_SESSION_RUNTIME`): docker,
   * host-vm or boat.
   */
  readonly sessionRuntime?: SessionRuntime;
  /**
   * The runtimes organizations may choose among (`MEND_SESSION_RUNTIMES`). Absent on a server set
   * up before organizations chose: it offers `sessionRuntime` alone.
   */
  readonly sessionRuntimes?: ReadonlyArray<SessionRuntime>;
  /** Remote workspaces use HTTPS through the operator's proxy; absent keeps Docker-network URLs. */
  readonly remoteEndpoints?: ServerRemoteEndpoints;
  /** Boat sessions' deployment and resources (server-boat.ts); the server's own key is in server.env only. */
  readonly boat?: ServerBoat;
  /** Per-install Apple Silicon macOS `sealant-vmd` settings when host-vm runs on macOS. */
  readonly macHostVm?: ServerMacHostVm;
  readonly schemaVersion: number;
  readonly assetContract: string;
  readonly serverVersion: string;
  readonly dockerContext: string;
  readonly dockerEndpoint: string;
  readonly dockerSocket: string;
  readonly dockerSocketSource: "detected" | "override";
  readonly bind: string;
  /**
   * Where the workspace SSH gateway is published, when it is not `bind`. An edge keeps the web port
   * on loopback, but Remote-SSH from another machine needs the gateway's port reachable: the edge
   * proxies HTTPS only. Absent: the gateway is published on `bind`, as before.
   */
  readonly sshBind?: string;
  readonly appUrl: string;
  readonly allowedOrigins: ReadonlyArray<string>;
  readonly appPort: number;
  readonly sshPort: number;
  /** Only on generations written under the v1 contract, which published a loopback registry. */
  readonly registryPort?: number;
  /**
   * The capture store's bucket, present when the generation's compose asset carries the Garage
   * service (every release since the capture store). Derived from the validated asset, never
   * from the CLI's own version: a generation pinned to an older release has no bucket, renders
   * no Garage values and owns no Garage volume.
   */
  readonly bucket?: "garage";
  /**
   * The TLS edge's host (docs/adr/0004): Caddy terminates TLS for this name on 80 and 443 and
   * proxies to Mend's web tier, whose own port stays on loopback. `APP_URL` is then exactly
   * `https://<edgeHost>`. Absent, no edge runs and nothing is published beyond `bind`.
   */
  readonly edgeHost?: string;
  readonly tailscaleName?: string;
  /** `MEND_EXPOSURE` as declared on this install; absent, the server's default (`private`). */
  readonly exposure?: Exposure;
  /** `MEND_TENANCY` as declared on this install; absent, the server's default (`single`). */
  readonly tenancy?: Tenancy;
  /**
   * `MEND_EXPOSURE_DECLARED`: the gate items the operator states they verified from outside
   * (`--declare`). Absent when none.
   */
  readonly declared?: ReadonlyArray<DeclarableItem>;
  /**
   * The package and image mirrors (server-mirrors.ts). Absent only on a config written before
   * them: setup and upgrade then write the default, both on.
   */
  readonly mirrors?: ServerMirrors;
  /**
   * How many workspace images the bundled worker keeps, and for how long
   * (server-workspace-images.ts). Absent, sealant's defaults apply.
   */
  readonly workspaceImages?: ServerWorkspaceImages;
  /**
   * The memory limit of each session's workspace and of its Docker service
   * (server-workspace-memory.ts). Absent, sealant's `auto` applies.
   */
  readonly workspaceMemory?: ServerWorkspaceMemory;
  /** Where this server's errors and traces go (server-telemetry.ts). Absent, nowhere. */
  readonly telemetry?: ServerTelemetry;
  /**
   * The t3code gateway's port (docs/adr/0012), when the operator turned it on with `--t3-gateway`;
   * absent, it does not run. Published where the web port is (`t3GatewayPlacement`).
   */
  readonly t3GatewayPort?: number;
  /**
   * The host the edge serves the gateway on, an origin of its own (`--t3-gateway-origin`); only
   * with an edge. Absent, the gateway is not served by the edge.
   */
  readonly t3GatewayOrigin?: string;
  readonly t3GatewayUrl?: string;
  readonly preview?: ServerPreview;
}

/**
 * The Mend image's label naming the image its bundled worker runs to refuse the cloud metadata
 * address in each workspace (the same Dockerfile ARG sets the worker's
 * SEALANT_DOCKER_NETWORK_GUARD_IMAGE). `checkLocalImages` preloads what the label names, so setup
 * and the worker cannot disagree. An image from before the guard has no label.
 */
const NETWORK_GUARD_IMAGE_LABEL = "dev.sealant.mend.network-guard-image";
/** An image reference as a label carries it: no space, no option-looking leading dash. */
const IMAGE_REFERENCE = /^[a-z0-9][A-Za-z0-9._/:@-]*$/;

/** The Garage image the bundle pins; `checkLocalImages` preloads it like Postgres's. */
const GARAGE_IMAGE = "dxflrs/garage:v2.4.1";
/** The bucket every install uses; `MEND_BLOB_STORE` in the compose names it. */
const GARAGE_BUCKET = "mend";

interface ServerSecrets {
  readonly postgresAdminPassword: string;
  readonly mendDatabasePassword: string;
  readonly sealantDatabasePassword: string;
  /**
   * Only on installations created under the v1 contract. The identity file's bytes anchor
   * Docker volume ownership, so a value that exists is carried forward forever; new
   * installations never generate one.
   */
  readonly queuePassword?: string;
  readonly betterAuthSecret: string;
  readonly sealantCredentialsKey: string;
  readonly sealantServiceKey: string;
  readonly workspaceSshGatewayToken: string;
  /**
   * The Docker mirror's Docker Hub access token, when the operator gave one. Kept in `server.env`
   * only, never in the identity: the identity's bytes anchor volume ownership and never change.
   */
  readonly dockerHubToken?: string;
  /**
   * The server's own Boat key and the Boat organization it bills, when the operator gave one
   * (server-boat.ts). Kept in `server.env` only, like the Docker Hub token.
   */
  readonly boatKey?: ServerBoatKey;
}

interface DockerContextRow {
  readonly name: string;
  readonly endpoint: string;
  readonly current: boolean;
}

const ownFields = (value: unknown): ReadonlyMap<string, unknown> | null => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return new Map(Object.entries(value));
};

const requiredString = (fields: ReadonlyMap<string, unknown>, key: string): string => {
  const value = fields.get(key);
  if (typeof value !== "string" || value.length === 0) {
    throw setupError(`Server config is corrupt: ${key} must be a non-empty string.`);
  }
  return value;
};

const requiredBucket = (fields: ReadonlyMap<string, unknown>): "garage" => {
  const value = fields.get("bucket");
  if (value !== "garage")
    throw setupError("Server config is corrupt: bucket must be garage when present.");
  return value;
};

const requiredInteger = (fields: ReadonlyMap<string, unknown>, key: string): number => {
  const value = fields.get(key);
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw setupError(`Server config is corrupt: ${key} must be an integer.`);
  }
  return value;
};

const parsePort = (value: string, flag: string): number => {
  if (!/^\d+$/.test(value)) throw setupError(`${flag} must be an integer from 1 to 65535.`);
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw setupError(`${flag} must be an integer from 1 to 65535.`);
  }
  return port;
};

const parseVersion = (value: string): string => {
  const normalized = value.startsWith("v") ? value.slice(1) : value;
  if (normalized === "latest") return normalized;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/.exec(normalized);
  const prerelease = match?.[4]?.split(".") ?? [];
  if (
    match === null ||
    prerelease.some((part) => !/^[0-9A-Za-z-]+$/.test(part) || /^0\d+$/.test(part))
  ) {
    throw setupError('--version must be "latest" or an exact Mend version such as 0.23.0.');
  }
  return normalized;
};

const nextFlagValue = (
  args: ReadonlyArray<string>,
  index: number,
  flag: string,
): readonly [string, number] => {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw setupError(`${flag} needs a value.`);
  }
  return [value, index + 1];
};

// The setup parser uses thrown refusals at its CLI boundary; the endpoint parser itself returns one.
const remoteEndpointsOf = (input: unknown): ServerRemoteEndpoints => {
  const parsed = parseRemoteEndpoints(input);
  if (parsed._tag === "error") throw parsed.error;
  return parsed.value;
};

/** Boat's VMs dial this server back: setup refuses Boat without the two public addresses. */
const BOAT_NEEDS_ENDPOINTS =
  "Boat VMs reach this server at two public HTTPS addresses, one for session traffic and one for saved work. Add --session-endpoint-url https://<host>:8443 --blob-store-public-url https://<host>:10000, and forward those two origins to this machine's 127.0.0.1:13106 and 127.0.0.1:13900 with a Tailscale Funnel or your own TLS proxy (https://docs.mend.run/operate/boat/).";

const isSessionRuntime = Schema.is(SessionRuntime);

const sessionRuntimeOf = (input: unknown): SessionRuntime => {
  if (isSessionRuntime(input)) return input;
  throw setupError(
    'Where sessions run must be "docker", "host-vm" or "boat". Use --session-runtime docker, --session-runtime host-vm or --session-runtime boat.',
  );
};

/** A saved default, read as the flag is. */
const savedSessionRuntimeOf = sessionRuntimeOf;

/** The saved offered list: an array of runtimes, each once; host-vm reads back too. */
const savedSessionRuntimes = (input: unknown): ReadonlyArray<SessionRuntime> => {
  if (!Array.isArray(input) || input.length === 0 || !input.every(isSessionRuntime))
    throw setupError(
      "Server config is corrupt: sessionRuntimes must list docker, host-vm or boat, each once.",
    );
  return [...new Set(input)];
};

/** `docker,boat`: the runtimes a server offers, each once, in the order given. */
const sessionRuntimesOf = (input: unknown): ReadonlyArray<SessionRuntime> => {
  const entries = typeof input === "string" ? input.split(",").map((entry) => entry.trim()) : [];
  const offered: Array<SessionRuntime> = [];
  for (const entry of entries) {
    if (!isSessionRuntime(entry))
      throw setupError(
        "The runtimes a server offers must be among docker, host-vm and boat. Use --session-runtimes docker,boat or --session-runtimes host-vm,docker.",
      );
    if (!offered.includes(entry)) offered.push(entry);
  }
  if (offered.length === 0)
    throw setupError("Name at least one runtime: --session-runtimes docker,boat.");
  return offered;
};

/** Where this server lets sessions run: its offered list, else its one runtime (Docker unset). */
export const offeredSessionRuntimes = (settings: {
  readonly sessionRuntime?: SessionRuntime;
  readonly sessionRuntimes?: ReadonlyArray<SessionRuntime>;
}): ReadonlyArray<SessionRuntime> =>
  settings.sessionRuntimes ?? [settings.sessionRuntime ?? "docker"];

/**
 * Whether setup chooses where sessions run itself: a fresh install whose flags name no runtime.
 * An install that exists keeps what it runs on, even one that never saved a runtime: its
 * organizations stay on Docker until an owner switches them (agent-home
 * `workspace-isolation-architecture.md` §8.3), and an operator offers host-vm with
 * `--session-runtimes`.
 */
const namesNoRuntime = (
  options: Pick<SetupOptions, "sessionRuntime" | "sessionRuntimes">,
  existing: Pick<ServerConfig, "sessionRuntime" | "sessionRuntimes"> | null | undefined,
): boolean =>
  options.sessionRuntime === undefined &&
  options.sessionRuntimes === undefined &&
  (existing === null || existing === undefined);

/** Whether the flags name host-vm: setup checks this server can run it before it applies. */
const flagsNameHostVm = (options: Pick<SetupOptions, "sessionRuntime" | "sessionRuntimes">) =>
  options.sessionRuntime === "host-vm" || options.sessionRuntimes?.includes("host-vm") === true;

/**
 * The options with the runtimes setup chose itself (`settleHostVm`), when nothing names any: host-vm
 * and Docker, new organizations on host-vm, where this server's KVM passed; Docker otherwise. The
 * choice is saved, so a later run keeps it as any saved choice is kept.
 */
const withChosenRuntimes = <
  Options extends Pick<SetupOptions, "sessionRuntime" | "sessionRuntimes">,
>(
  options: Options,
  existing: Pick<ServerConfig, "sessionRuntime" | "sessionRuntimes"> | null | undefined,
  observation: HostVmObservation | null,
): Options =>
  observation !== null && namesNoRuntime(options, existing)
    ? { ...options, ...hostVmChoice(observation) }
    : options;

/**
 * The first Mend whose image runs host-vm: the `next` build of mend#1960, B-next.N with N its
 * commit count (scripts/next-version.mjs). An image before it refuses compose.host-vm.yaml's four
 * volume mappings at boot. Every next build, preview (X.Y.Z-next.N.preview.R) and release after it
 * has host-vm; a legacy X.Y.Z-preview.K, from before the next channel, never does.
 */
const FIRST_HOST_VM_VERSION = "0.37.0-next.1748";

const RELEASE_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** Why Mend `version` cannot run host-vm, as setup says it after "Observed: "; null when it can. */
const hostVmVersionFailure = (version: string): string | null =>
  RELEASE_VERSION.test(version) &&
  !LEGACY_PREVIEW.test(version) &&
  compareServerVersions(version, FIRST_HOST_VM_VERSION) >= 0
    ? null
    : `Mend ${version} predates host-vm (the first Mend with it is ${FIRST_HOST_VM_VERSION})`;

/**
 * What setup knows of host-vm on this server running Mend `serverVersion`: unavailable, without
 * looking at KVM, when that Mend predates host-vm; else what the checks observe.
 */
const observeHostVmFor = async (
  runtime: ServerSetupRuntime,
  serverVersion: string,
  host: HostVmDockerHost,
): Promise<HostVmObservation> => {
  const tooOld = hostVmVersionFailure(serverVersion);
  return tooOld === null ? observeHostVm(runtime, host) : { _tag: "unavailable", observed: tooOld };
};

/**
 * Setup's host-vm checks, when this run needs them: where flags name host-vm (a failed check
 * refuses the run), and where nothing names a runtime and `auto` lets setup choose (the line it
 * chose by is printed). `observed`, when given, is what the guide already observed. Null when
 * nothing was checked. A Mend `serverVersion` from before host-vm is refused for a flag, and
 * chooses Docker alone, before KVM is looked at.
 */
const settleHostVm = async (
  runtime: ServerSetupRuntime,
  options: SetupOptions,
  existing: ServerConfig | null,
  serverVersion: string,
  dockerHost: { readonly context: string; readonly endpoint: string },
  auto: boolean,
  observed: HostVmObservation | undefined,
): Promise<HostVmObservation | null> => {
  const forced = flagsNameHostVm(options);
  const choosing = auto && runtime.kvmDevice !== undefined && namesNoRuntime(options, existing);
  if (!forced && !choosing) return null;
  if (forced && hostVmVersionFailure(serverVersion) !== null)
    throw setupError(
      `Mend ${serverVersion} cannot run host-vm sessions: host-vm came in Mend ${FIRST_HOST_VM_VERSION}. Name docker or boat instead, or ${existing === null ? "set up a later Mend with --version <version>" : "move this server to a later Mend with mend server upgrade --version <version> first"}.`,
    );
  const observation =
    observed ??
    (await observeHostVmFor(runtime, serverVersion, {
      ...dockerHost,
      offline: options.offline,
    }));
  if (forced) {
    if (observation._tag === "unavailable")
      throw setupError(
        `This server cannot run host-vm sessions: ${observation.observed}. Name docker or boat instead, or fix that and run mend server setup again.`,
      );
    return observation;
  }
  if (observed === undefined) runtime.writeLine(hostVmChoiceLine(observation));
  return observation;
};

/**
 * This run's runtimes: the flags over the saved install's. A new offered list keeps the saved
 * default when the list has it and takes the list's first otherwise; a default the offered list
 * lacks is refused, since only `--session-runtimes` changes what the server offers.
 */
const resolveSessionRuntimes = (
  options: Pick<SetupOptions, "sessionRuntime" | "sessionRuntimes">,
  existing: Pick<ServerConfig, "sessionRuntime" | "sessionRuntimes"> | null | undefined,
): Pick<ServerConfig, "sessionRuntime" | "sessionRuntimes"> => {
  const offered = options.sessionRuntimes ?? existing?.sessionRuntimes;
  if (offered === undefined) {
    const sessionRuntime = options.sessionRuntime ?? existing?.sessionRuntime;
    return sessionRuntime === undefined ? {} : { sessionRuntime };
  }
  const [first = "docker"] = offered;
  if (options.sessionRuntime !== undefined && !offered.includes(options.sessionRuntime))
    throw setupError(
      `--session-runtime ${options.sessionRuntime} names a runtime this server does not offer (${offered.join(", ")}). Offer it with --session-runtimes ${[...offered, options.sessionRuntime].join(",")}.`,
    );
  const saved = existing?.sessionRuntime;
  const sessionRuntime =
    options.sessionRuntime ?? (saved !== undefined && offered.includes(saved) ? saved : first);
  return { sessionRuntime, sessionRuntimes: offered };
};

/** The runtimes with Boat taken out: Docker where Boat was the default or the only one offered. */
const withoutBoat = (
  runtimes: Pick<ServerConfig, "sessionRuntime" | "sessionRuntimes">,
): Pick<ServerConfig, "sessionRuntime" | "sessionRuntimes"> => {
  if (runtimes.sessionRuntimes === undefined)
    return runtimes.sessionRuntime === "boat" ? {} : runtimes;
  const offered: ReadonlyArray<SessionRuntime> = runtimes.sessionRuntimes.filter(
    (runtime) => runtime !== "boat",
  );
  if (offered.length === 0) return {};
  const [first = "docker"] = offered;
  const kept = runtimes.sessionRuntime;
  return {
    sessionRuntime: kept !== undefined && offered.includes(kept) ? kept : first,
    sessionRuntimes: offered,
  };
};

const SETUP_FLAGS = new Set([
  "--session-runtime",
  "--session-runtimes",
  "--session-endpoint-url",
  "--blob-store-public-url",
  "--session-endpoint-port",
  "--blob-store-port",
  "--no-remote-endpoints",
  "--boat-deployment-id",
  "--boat-api-key-stdin",
  "--no-boat-api-key",
  "--boat-organization",
  "--no-boat-organization",
  "--boat-resources",
  "--no-boat-resources",
  "--boat-image-retention",
  "--no-boat-image-retention",
  "--no-boat",
  "--context",
  "--version",
  "--bind",
  "--ssh-bind",
  "--url",
  "--origin",
  "--port",
  "--ssh-port",
  "--docker-socket",
  "--assets-dir",
  "--offline",
  "--edge",
  "--tailscale-name",
  "--no-edge",
  "--tailscale",
  "--no-tailscale",
  "--exposure",
  "--tenancy",
  "--declare",
  "--npm-mirror",
  "--no-npm-mirror",
  "--npm-mirror-max-size",
  "--docker-mirror",
  "--no-docker-mirror",
  "--docker-mirror-max-size",
  "--workspace-image-keep",
  "--workspace-image-min-age",
  "--workspace-memory",
  "--workspace-docker-memory",
  ...TELEMETRY_FIELDS.map(({ flag }) => flag),
  "--docker-hub-username",
  "--docker-hub-token-stdin",
  "--docker-hub-public-only",
  "--no-docker-hub-login",
  "--t3-gateway",
  "--t3-gateway-port",
  "--no-t3-gateway",
  "--t3-gateway-origin",
  "--t3-gateway-url",
  "--no-t3-gateway-origin",
  "--no-t3-gateway-url",
  "--preview-domain",
  "--preview-certificate",
  "--preview-key",
  "--no-preview-domain",
  "--preview-tailnet",
  "--preview-tailnet-ports",
  "--no-preview-tailnet",
  "--undeclare",
  "--allow-userns",
  "--no-allow-userns",
  "--yes",
]);

/** Setup flags that take no value. */
const SWITCHES: ReadonlySet<string> = new Set([
  "--no-remote-endpoints",
  "--boat-api-key-stdin",
  "--no-boat-api-key",
  "--no-boat-organization",
  "--boat-resources",
  "--no-boat-resources",
  "--boat-image-retention",
  "--no-boat-image-retention",
  "--no-boat",
  "--offline",
  "--no-edge",
  "--tailscale",
  "--no-tailscale",
  "--npm-mirror",
  "--no-npm-mirror",
  "--docker-mirror",
  "--no-docker-mirror",
  "--docker-hub-token-stdin",
  "--docker-hub-public-only",
  "--no-docker-hub-login",
  "--t3-gateway",
  "--no-t3-gateway",
  "--no-t3-gateway-origin",
  "--no-t3-gateway-url",
  "--no-preview-domain",
  "--preview-tailnet",
  "--no-preview-tailnet",
  "--allow-userns",
  "--no-allow-userns",
  "--yes",
]);

/** Setup flags that may be given more than once. */
const REPEATABLE: ReadonlySet<string> = new Set(["--origin", "--declare", "--undeclare"]);

const parseExposure = (value: string): Exposure => {
  if (!isExposure(value))
    throw setupError(`--exposure must be one of ${EXPOSURES.join(", ")}, not "${value}".`);
  return value;
};

const parseTenancy = (value: string): Tenancy => {
  if (!isTenancy(value))
    throw setupError(`--tenancy must be one of ${TENANCIES.join(", ")}, not "${value}".`);
  return value;
};

/**
 * `--declare` and `--undeclare` values: each a declarable gate item. `--declare none`, alone,
 * clears the list, and reads as the empty list.
 */
const parseDeclared = (
  values: ReadonlyArray<string>,
  flag: "--declare" | "--undeclare",
): ReadonlyArray<DeclarableItem> => {
  if (flag === "--declare" && values.length === 1 && values[0] === "none") return [];
  return [
    ...new Set(
      values.map((value) => {
        if (!isDeclarableItem(value)) {
          throw setupError(
            `${flag} takes ${DECLARABLE_ITEMS.join(", ")}${flag === "--declare" ? " or none" : ""}, not "${value}". Every other gate item is observed by the server, never stated.`,
          );
        }
        return value;
      }),
    ),
  ];
};

const parseHostFlag = (value: string, flag: string): string => {
  const host = parseEdgeHost(value);
  if (host === null) {
    throw setupError(
      `${flag} must be a DNS name a certificate can be issued for, such as ${flag === "--edge" ? "mend.example.com" : "t3.mend.example.com"}, not "${value}". An IP address or a single label cannot carry a public certificate.`,
    );
  }
  return host;
};

const parseEdge = (value: string): string => parseHostFlag(value, "--edge");

const parsePreviewDomainFlag = (value: string): string => {
  const domain = parseEdgeHost(value);
  if (domain === null) {
    throw setupError(
      `--preview-domain must be a DNS name a wildcard certificate can be issued for, such as previews.example.net, not "${value}".`,
    );
  }
  return domain;
};

const parsePreviewFileFlag = (value: string, flag: string): string => {
  const file = parsePreviewFile(value);
  if (file === null) {
    throw setupError(
      `${flag} must be an absolute path on this machine with no colon, quote, # or $ in it, not "${value}": the edge mounts the file read-only.`,
    );
  }
  return file;
};

const parseSetupOptions = (args: ReadonlyArray<string>): SetupOptions => {
  const values = new Map<string, Array<string>>();
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === undefined) continue;
    if (!flag.startsWith("--")) throw setupError(`Unexpected server setup argument "${flag}".`);
    if (!SETUP_FLAGS.has(flag)) throw setupError(`Unknown server setup option "${flag}".`);
    if (SWITCHES.has(flag)) {
      if (values.has(flag)) throw setupError(`${flag} may be supplied only once.`);
      values.set(flag, ["true"]);
      continue;
    }
    const [value, valueIndex] = nextFlagValue(args, index, flag);
    index = valueIndex;
    const previous = values.get(flag) ?? [];
    if (!REPEATABLE.has(flag) && previous.length > 0) {
      throw setupError(`${flag} may be supplied only once.`);
    }
    previous.push(value);
    values.set(flag, previous);
  }
  const flagValue = (flag: string): string | undefined => values.get(flag)?.[0];
  const sessionUrl = flagValue("--session-endpoint-url");
  const blobUrl = flagValue("--blob-store-public-url");
  const sessionPort = flagValue("--session-endpoint-port");
  const blobPort = flagValue("--blob-store-port");
  const remoteRequested = [sessionUrl, blobUrl, sessionPort, blobPort].some(
    (value) => value !== undefined,
  );
  if (values.has("--no-remote-endpoints") && remoteRequested)
    throw setupError("--no-remote-endpoints contradicts the remote workspace endpoint flags.");
  if (remoteRequested && (sessionUrl === undefined || blobUrl === undefined))
    throw setupError(
      "--session-endpoint-url and --blob-store-public-url go together: remote workspaces need both HTTPS origins.",
    );
  const remoteEndpoints = values.has("--no-remote-endpoints")
    ? null
    : remoteRequested
      ? remoteEndpointsOf({
          sessionUrl,
          blobUrl,
          sessionPort: parsePort(sessionPort ?? "13106", "--session-endpoint-port"),
          blobPort: parsePort(blobPort ?? "13900", "--blob-store-port"),
        })
      : undefined;
  const version = flagValue("--version");
  const appPort = flagValue("--port");
  const sshPort = flagValue("--ssh-port");
  const origins = values.get("--origin");
  const edge = flagValue("--edge");
  const name = flagValue("--tailscale-name");
  if (name !== undefined && !validTailscaleName(name))
    throw setupError("--tailscale-name: " + nameProblem);
  const wantsTailscale = values.has("--tailscale") || name !== undefined;
  if (wantsTailscale && values.has("--no-tailscale"))
    throw setupError("Choose either --tailscale or --no-tailscale.");
  const exposure = flagValue("--exposure");
  const tenancy = flagValue("--tenancy");
  const declared = values.get("--declare");
  const declaredItems = declared === undefined ? undefined : parseDeclared(declared, "--declare");
  const undeclared = parseDeclared(values.get("--undeclare") ?? [], "--undeclare");
  const both = undeclared.filter((item) => declaredItems?.includes(item) === true);
  if (both.length > 0) throw setupError(`--declare and --undeclare both name ${both.join(", ")}.`);
  if (declaredItems?.length === 0 && undeclared.length > 0)
    throw setupError("--declare none already clears every statement; drop --undeclare.");
  if (origins !== undefined && origins.includes("none") && origins.length > 1)
    throw setupError("--origin none clears the extra origins and goes alone.");
  if (edge !== undefined && values.has("--no-edge"))
    throw setupError("--edge and --no-edge contradict each other.");
  const pair = (on: string, off: string): boolean | undefined => {
    if (values.has(on) && values.has(off))
      throw setupError(`${on} and ${off} contradict each other.`);
    return values.has(on) ? true : values.has(off) ? false : undefined;
  };
  const npmMirror = pair("--npm-mirror", "--no-npm-mirror");
  const dockerMirror = pair("--docker-mirror", "--no-docker-mirror");
  const maxSize = flagValue("--npm-mirror-max-size");
  const npmMirrorMaxSize = maxSize === undefined ? undefined : parseMirrorSize(maxSize);
  if (npmMirrorMaxSize === null)
    throw setupError(
      `--npm-mirror-max-size must be a whole number of gibibytes or mebibytes, at least 1g, such as 20g or 1536m, not "${maxSize ?? ""}".`,
    );
  if (npmMirrorMaxSize !== undefined && npmMirror === false)
    throw setupError("--npm-mirror-max-size and --no-npm-mirror contradict each other.");
  const dockerMaxSize = flagValue("--docker-mirror-max-size");
  const dockerMirrorMaxSize =
    dockerMaxSize === undefined ? undefined : parseMirrorSize(dockerMaxSize);
  if (dockerMirrorMaxSize === null)
    throw setupError(
      `--docker-mirror-max-size must be a whole number of gibibytes or mebibytes, at least 1g, such as 40g, not "${dockerMaxSize ?? ""}".`,
    );
  if (dockerMirrorMaxSize !== undefined && dockerMirror === false)
    throw setupError("--docker-mirror-max-size and --no-docker-mirror contradict each other.");
  const keepFlag = flagValue("--workspace-image-keep");
  const workspaceImageKeep = keepFlag === undefined ? undefined : parseWorkspaceImageKeep(keepFlag);
  if (workspaceImageKeep === null)
    throw setupError(
      `--workspace-image-keep must be ${WORKSPACE_IMAGE_KEEP_RULE}, not "${keepFlag ?? ""}".`,
    );
  const minAgeFlag = flagValue("--workspace-image-min-age");
  const workspaceImageMinAge =
    minAgeFlag === undefined ? undefined : parseWorkspaceImageMinAge(minAgeFlag);
  if (workspaceImageMinAge === null)
    throw setupError(
      `--workspace-image-min-age must be ${WORKSPACE_IMAGE_MIN_AGE_RULE}, not "${minAgeFlag ?? ""}".`,
    );
  const memoryFlag = flagValue("--workspace-memory");
  const workspaceMemory = memoryFlag === undefined ? undefined : parseWorkspaceMemory(memoryFlag);
  if (workspaceMemory === null)
    throw setupError(
      `--workspace-memory must be ${WORKSPACE_MEMORY_RULE}, not "${memoryFlag ?? ""}".`,
    );
  const dockerMemoryFlag = flagValue("--workspace-docker-memory");
  const workspaceDockerMemory =
    dockerMemoryFlag === undefined ? undefined : parseWorkspaceMemory(dockerMemoryFlag);
  if (workspaceDockerMemory === null)
    throw setupError(
      `--workspace-docker-memory must be ${WORKSPACE_MEMORY_RULE}, not "${dockerMemoryFlag ?? ""}".`,
    );
  const telemetry: Partial<Record<keyof ServerTelemetry, TelemetryValue>> = {};
  for (const field of TELEMETRY_FIELDS) {
    const given = flagValue(field.flag);
    if (given === undefined) continue;
    const value = parseTelemetryValue(field, given);
    if (value === null) throw setupError(`${field.flag} must be ${field.rule}.`);
    telemetry[field.key] = value;
  }
  const dockerHubUsername = flagValue("--docker-hub-username");
  const dockerHubTokenStdin = values.has("--docker-hub-token-stdin");
  const noDockerHubLogin = values.has("--no-docker-hub-login");
  if ((dockerHubUsername === undefined) !== !dockerHubTokenStdin)
    throw setupError(
      "--docker-hub-username and --docker-hub-token-stdin go together: the user name, and the access token on standard input.",
    );
  if (dockerHubUsername !== undefined && !isDockerHubCredential(dockerHubUsername))
    throw setupError(`--docker-hub-username "${dockerHubUsername}" is not a Docker Hub user name.`);
  const dockerHubPublicOnly = values.has("--docker-hub-public-only");
  if (dockerHubPublicOnly && dockerHubUsername === undefined)
    throw setupError(
      "--docker-hub-public-only goes with --docker-hub-username and --docker-hub-token-stdin: it states what the token you give can read.",
    );
  if (dockerHubUsername !== undefined && !dockerHubPublicOnly)
    throw setupError(
      'A Docker Hub login needs --docker-hub-public-only. The Docker mirror has no login of its own: every session that reaches it can pull whatever the token can read, private repositories included. Create a Docker Hub personal access token with the access permission "Public Repo Read-only", pipe it on standard input, and add --docker-hub-public-only to state that it is one. Mend cannot check a token\'s scope.',
    );
  if (dockerHubUsername !== undefined && (noDockerHubLogin || dockerMirror === false))
    throw setupError(
      `--docker-hub-username and ${noDockerHubLogin ? "--no-docker-hub-login" : "--no-docker-mirror"} contradict each other.`,
    );
  const t3GatewayPort = flagValue("--t3-gateway-port");
  if (
    values.has("--no-t3-gateway") &&
    (values.has("--t3-gateway") || t3GatewayPort !== undefined)
  ) {
    throw setupError("--no-t3-gateway contradicts --t3-gateway and --t3-gateway-port.");
  }
  const t3GatewayUrl = flagValue("--t3-gateway-url");
  if (
    t3GatewayUrl !== undefined &&
    (values.has("--no-t3-gateway") || values.has("--no-t3-gateway-url"))
  )
    throw setupError("--t3-gateway-url contradicts --no-t3-gateway or --no-t3-gateway-url.");
  const t3GatewayOrigin = flagValue("--t3-gateway-origin");
  if (
    t3GatewayOrigin !== undefined &&
    (values.has("--no-t3-gateway") || values.has("--no-t3-gateway-origin"))
  ) {
    throw setupError(
      `--t3-gateway-origin contradicts ${values.has("--no-t3-gateway") ? "--no-t3-gateway" : "--no-t3-gateway-origin"}.`,
    );
  }
  const previewDomain = flagValue("--preview-domain");
  const previewCertificate = flagValue("--preview-certificate");
  const previewKey = flagValue("--preview-key");
  if (
    values.has("--no-preview-domain") &&
    (previewDomain !== undefined || previewCertificate !== undefined || previewKey !== undefined)
  ) {
    throw setupError(
      "--no-preview-domain contradicts --preview-domain, --preview-certificate and --preview-key.",
    );
  }
  if ((previewCertificate === undefined) !== (previewKey === undefined)) {
    throw setupError(
      "--preview-certificate and --preview-key go together: the certificate for *.<domain> and its private key, as PEM files on this machine.",
    );
  }
  const previewTailnetPorts = flagValue("--preview-tailnet-ports");
  const previewTailnet = values.has("--preview-tailnet") || previewTailnetPorts !== undefined;
  if (values.has("--no-preview-tailnet") && previewTailnet) {
    throw setupError(
      "--no-preview-tailnet contradicts --preview-tailnet and --preview-tailnet-ports.",
    );
  }
  if (previewTailnet && (previewDomain !== undefined || previewCertificate !== undefined)) {
    throw setupError(
      "--preview-tailnet and --preview-domain are two ways to serve previews; give one. --preview-tailnet serves them through tailscale serve on this machine, a port each under one name on your tailnet; --preview-domain serves them through the edge, a host each under a domain of your own, with its certificate.",
    );
  }
  const offModes = [
    ...(values.has("--no-preview-domain") ? (["domain", "external"] as const) : []),
    ...(values.has("--no-preview-tailnet") ? (["tailnet"] as const) : []),
  ];
  const preview: PreviewRequest = previewTailnet
    ? {
        _tag: "Tailnet",
        ports:
          previewTailnetPorts === undefined
            ? undefined
            : parsePreviewPorts(previewTailnetPorts, "--preview-tailnet-ports"),
      }
    : previewDomain !== undefined || previewCertificate !== undefined || previewKey !== undefined
      ? {
          _tag: "Domain",
          domain: previewDomain === undefined ? undefined : parsePreviewDomainFlag(previewDomain),
          files:
            previewCertificate === undefined || previewKey === undefined
              ? undefined
              : {
                  certificate: parsePreviewFileFlag(previewCertificate, "--preview-certificate"),
                  key: parsePreviewFileFlag(previewKey, "--preview-key"),
                },
        }
      : offModes.length > 0
        ? { _tag: "Off", modes: offModes }
        : KEEP_PREVIEW;
  const boatDeploymentId = flagValue("--boat-deployment-id");
  const boatResources = pair("--boat-resources", "--no-boat-resources");
  const boatImageRetention = pair("--boat-image-retention", "--no-boat-image-retention");
  const boatApiKeyStdin = values.has("--boat-api-key-stdin");
  const noBoatApiKey = values.has("--no-boat-api-key");
  const boatOrganizationFlag = flagValue("--boat-organization");
  const noBoatOrganization = values.has("--no-boat-organization");
  const sessionRuntimeFlag = flagValue("--session-runtime");
  const sessionRuntimesFlag = flagValue("--session-runtimes");
  if (
    values.has("--no-boat") &&
    (boatDeploymentId !== undefined ||
      boatApiKeyStdin ||
      noBoatApiKey ||
      boatOrganizationFlag !== undefined ||
      noBoatOrganization ||
      boatResources !== undefined ||
      boatImageRetention !== undefined)
  )
    throw setupError("--no-boat contradicts the other --boat flags.");
  if (boatApiKeyStdin && noBoatApiKey)
    throw setupError("--boat-api-key-stdin and --no-boat-api-key contradict each other.");
  if (boatOrganizationFlag !== undefined && (noBoatOrganization || noBoatApiKey))
    throw setupError(
      `--boat-organization and ${noBoatOrganization ? "--no-boat-organization" : "--no-boat-api-key"} contradict each other.`,
    );
  if (boatApiKeyStdin && dockerHubTokenStdin)
    throw setupError(
      "--boat-api-key-stdin and --docker-hub-token-stdin both read standard input: give one of them per run of mend server setup.",
    );
  return {
    ...(remoteEndpoints === undefined ? {} : { remoteEndpoints }),
    boat: {
      deploymentId:
        boatDeploymentId === undefined ? undefined : parseBoatDeploymentId(boatDeploymentId),
      apiKeyStdin: boatApiKeyStdin,
      removeKey: noBoatApiKey,
      organization: noBoatOrganization
        ? null
        : boatOrganizationFlag === undefined
          ? undefined
          : parseBoatOrganization(boatOrganizationFlag),
      resources: boatResources,
      imageRetention: boatImageRetention,
      off: values.has("--no-boat"),
    },
    ...(sessionRuntimeFlag === undefined
      ? {}
      : { sessionRuntime: sessionRuntimeOf(sessionRuntimeFlag) }),
    ...(sessionRuntimesFlag === undefined
      ? {}
      : { sessionRuntimes: sessionRuntimesOf(sessionRuntimesFlag) }),
    context: flagValue("--context"),
    version: version === undefined ? undefined : parseVersion(version),
    bind: flagValue("--bind"),
    sshBind: flagValue("--ssh-bind"),
    url: flagValue("--url"),
    // `--origin none`: no extra origins at all.
    origins: origins === undefined ? undefined : origins[0] === "none" ? [] : origins,
    appPort: appPort === undefined ? undefined : parsePort(appPort, "--port"),
    sshPort: sshPort === undefined ? undefined : parsePort(sshPort, "--ssh-port"),
    dockerSocket: flagValue("--docker-socket"),
    assetsDir: flagValue("--assets-dir"),
    offline: values.has("--offline"),
    edge: edge === undefined ? undefined : parseEdge(edge),
    noEdge: values.has("--no-edge"),
    ...(wantsTailscale
      ? { tailscale: name ?? "" }
      : values.has("--no-tailscale")
        ? { tailscale: null }
        : {}),
    exposure: exposure === undefined ? undefined : parseExposure(exposure),
    tenancy: tenancy === undefined ? undefined : parseTenancy(tenancy),
    declared: declaredItems,
    undeclared,
    yes: values.has("--yes"),
    npmMirror,
    npmMirrorMaxSize,
    dockerMirror,
    dockerMirrorMaxSize,
    workspaceImageKeep,
    workspaceImageMinAge,
    workspaceMemory,
    workspaceDockerMemory,
    telemetry,
    dockerHubUsername,
    dockerHubTokenStdin,
    noDockerHubLogin,
    t3Gateway: values.has("--t3-gateway"),
    t3GatewayPort:
      t3GatewayPort === undefined ? undefined : parsePort(t3GatewayPort, "--t3-gateway-port"),
    noT3Gateway: values.has("--no-t3-gateway"),
    t3GatewayOrigin:
      t3GatewayOrigin === undefined
        ? undefined
        : parseHostFlag(t3GatewayOrigin, "--t3-gateway-origin"),
    t3GatewayUrl:
      t3GatewayUrl === undefined ? undefined : parseHttpOrigin(t3GatewayUrl, "--t3-gateway-url"),
    noT3GatewayUrl: values.has("--no-t3-gateway-url"),
    noT3GatewayOrigin: values.has("--no-t3-gateway-origin"),
    preview,
    allowUserns: pair("--allow-userns", "--no-allow-userns"),
  };
};

/** Flags about this host rather than about the install: they do not say how Mend is reached. */
const HOST_FLAGS: ReadonlySet<string> = new Set(["--allow-userns", "--no-allow-userns"]);

/**
 * Flags that choose the Docker engine setup works through, each with its value. On a Mac with
 * Docker Desktop and OrbStack, `--context` is how one is picked; it answers none of the questions.
 */
const ENGINE_FLAGS: ReadonlySet<string> = new Set(["--context", "--docker-socket"]);

/**
 * Whether these arguments leave every question open: only host flags and engine flags with their
 * values. Such a run is still guided on a terminal, and a fresh install without one is refused.
 */
const answersNoQuestion = (args: ReadonlyArray<string>): boolean => {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (HOST_FLAGS.has(arg)) continue;
    if (!ENGINE_FLAGS.has(arg)) return false;
    index += 1;
  }
  return true;
};

/**
 * The mirrors a setup writes: each flag given, else what the install saved, else on. A config from
 * before the mirrors gains both here, on setup and on upgrade alike. A Docker Hub login stays until
 * `--no-docker-hub-login` or `--no-docker-mirror` takes it away.
 */
const resolveMirrors = (
  saved: ServerMirrors | undefined,
  options: Pick<
    SetupOptions,
    | "npmMirror"
    | "npmMirrorMaxSize"
    | "dockerMirror"
    | "dockerMirrorMaxSize"
    | "dockerHubUsername"
    | "noDockerHubLogin"
  >,
): ServerMirrors => {
  const base = saved ?? DEFAULT_MIRRORS;
  const npmOn = options.npmMirror ?? (options.npmMirrorMaxSize !== undefined || base.npm !== null);
  const dockerOn =
    options.dockerMirror ??
    (options.dockerHubUsername !== undefined ||
      options.dockerMirrorMaxSize !== undefined ||
      base.docker !== null);
  // A login is taken only with --docker-hub-public-only (parseSetupOptions), so one carried here
  // was declared Public Repo Read-only when it was given.
  const upstreamUser =
    options.dockerHubUsername ??
    (options.noDockerHubLogin ? undefined : dockerMirrorLogin(base.docker));
  const dockerMaxSize =
    options.dockerMirrorMaxSize ?? base.docker?.maxSize ?? DEFAULT_DOCKER_MIRROR_MAX_SIZE;
  return {
    npm: npmOn
      ? {
          maxSize: options.npmMirrorMaxSize ?? base.npm?.maxSize ?? DEFAULT_NPM_MIRROR_MAX_SIZE,
        }
      : null,
    docker: !dockerOn
      ? null
      : upstreamUser === undefined
        ? { maxSize: dockerMaxSize }
        : { maxSize: dockerMaxSize, upstreamUser, upstreamPublicOnly: true },
  };
};

const mirrorsCorrupt = () =>
  setupError("Server config is corrupt: mirrors must hold npm and docker, each an object or null.");

const parseMirrorsField = (value: unknown): ServerMirrors => {
  const fields = ownFields(value);
  if (fields === null || !fields.has("npm") || !fields.has("docker")) throw mirrorsCorrupt();
  const npm = fields.get("npm");
  const docker = fields.get("docker");
  let parsedNpm: ServerMirrors["npm"] = null;
  if (npm !== null) {
    const maxSize = ownFields(npm)?.get("maxSize");
    if (typeof maxSize !== "string" || parseMirrorSize(maxSize) !== maxSize) throw mirrorsCorrupt();
    parsedNpm = { maxSize };
  }
  let parsedDocker: ServerMirrors["docker"] = null;
  if (docker !== null) {
    const dockerFields = ownFields(docker);
    if (dockerFields === null) throw mirrorsCorrupt();
    const maxSize = dockerFields.get("maxSize");
    if (typeof maxSize !== "string" || parseMirrorSize(maxSize) !== maxSize) throw mirrorsCorrupt();
    const user = dockerFields.get("upstreamUser");
    if (user !== undefined && (typeof user !== "string" || !isDockerHubCredential(user)))
      throw mirrorsCorrupt();
    // A login without the operator's public-only statement is never rendered.
    if (user !== undefined && dockerFields.get("upstreamPublicOnly") !== true)
      throw setupError(
        "Server config is corrupt: the Docker mirror's login lacks upstreamPublicOnly. Run mend server setup with --docker-hub-public-only and a Public Repo Read-only token, or --no-docker-hub-login.",
      );
    parsedDocker =
      user === undefined ? { maxSize } : { maxSize, upstreamUser: user, upstreamPublicOnly: true };
  }
  return { npm: parsedNpm, docker: parsedDocker };
};

const parseUrl = (input: string, label: string): URL => {
  try {
    return new URL(input);
  } catch {
    throw setupError(`${label} must be an absolute http:// or https:// URL.`);
  }
};

const parseHttpOrigin = (input: string, label: string): string => {
  if (input.trim() !== input || /[\r\n]/.test(input)) {
    throw setupError(`${label} must not contain whitespace or line breaks.`);
  }
  const parsed = parseUrl(input, label);
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw setupError(
      `${label} must be an http:// or https:// origin with no credentials, path, query, or fragment.`,
    );
  }
  return parsed.origin;
};

const isLoopbackBind = (bind: string): boolean =>
  bind === "127.0.0.1" || bind === "::1" || bind.startsWith("127.");

const isLoopbackHost = (hostname: string): boolean =>
  hostname === "localhost" ||
  hostname === "::1" ||
  hostname === "[::1]" ||
  hostname.startsWith("127.");

const resolveAppUrl = (
  existing: ServerConfig | null,
  options: SetupOptions,
  appPort: number,
  edgeHost: string | undefined,
): string => {
  if (edgeHost !== undefined) {
    // The edge serves exactly one origin (compose.edge.yaml: APP_URL is https://<MEND_EDGE_HOST>).
    const origin = parseHttpOrigin(options.url ?? `https://${edgeHost}`, "--url");
    if (origin !== `https://${edgeHost}`) {
      throw setupError(
        `With --edge ${edgeHost}, --url must be https://${edgeHost}, the origin the edge serves.`,
      );
    }
    return origin;
  }
  // An edge taken away leaves its https origin behind; the localhost default returns unless
  // --url says otherwise.
  if (existing?.edgeHost !== undefined) {
    return parseHttpOrigin(options.url ?? `http://localhost:${appPort}`, "--url");
  }
  // A saved URL that points at the app port directly (plain http, the port written out: the LAN or
  // tailnet case) moves with --port, on any host: left behind, it would send every client (the
  // browser, `mend login`, VS Code) to a port nothing publishes. An https origin, or one whose port
  // is implicit, is an endpoint in front of Mend that --port does not move, so it stays.
  const saved = existing === null ? null : new URL(existing.appUrl);
  const savedPointsAtOldPort =
    saved !== null &&
    existing !== null &&
    options.appPort !== undefined &&
    saved.protocol === "http:" &&
    saved.port !== "" &&
    Number(saved.port) === existing.appPort;
  if (saved !== null && savedPointsAtOldPort) saved.port = String(appPort);
  const fallback = saved === null ? `http://localhost:${appPort}` : saved.origin;
  return parseHttpOrigin(options.url ?? fallback, "--url");
};

const checkExposurePair = (
  bind: string,
  appPort: number,
  appUrl: string,
  requireExplicitUrl: boolean,
  tailnet: TailnetObservation | undefined,
): void => {
  const bindIsLoopback = isLoopbackBind(bind);
  if (!bindIsLoopback && requireExplicitUrl) {
    throw setupError("A non-loopback --bind also requires an explicit --url.");
  }
  const url = parseUrl(appUrl, "--url");
  const appHostIsLoopback = isLoopbackHost(url.hostname);
  if (bindIsLoopback === appHostIsLoopback) return;
  if (!bindIsLoopback) {
    throw setupError(
      `--bind ${bind} publishes Mend beyond this machine, and --url ${url.origin} reaches it on this machine alone. Give --url the origin people reach Mend at.`,
    );
  }
  // An https URL on a loopback bind is HTTPS this machine runs in front of Mend's port: tailscale
  // serve, or the operator's own proxy (nginx, Caddy, a Cloudflare Tunnel). Plain http to a name
  // beyond this machine has nothing in front of it, so nothing would answer there.
  if (url.protocol !== "https:") {
    throw setupError(
      `--url ${url.origin} is reached beyond this machine, and --bind ${bind} answers on this machine alone. Run HTTPS on this machine in front of http://${publishedAddress(bind, appPort)} and give its https origin as --url, or publish Mend where ${url.hostname} points with --bind <address>.`,
    );
  }
  // tailscale serve proxies this machine's own MagicDNS name only.
  const self = tailnet?._tag === "Observed" ? tailnet.self : null;
  if (url.hostname.endsWith(".ts.net") && self !== null && url.hostname !== self) {
    throw setupError(
      `--url ${url.origin} is another machine's name on the tailnet; this machine is ${self}. Use https://${self}, served by tailscale serve on this machine.`,
    );
  }
};

/** Which of Mend's own ports a config publishes on a public address, outside the edge's posture. */
const publicPublications = (
  config: Pick<ServerConfig, "bind" | "sshBind" | "edgeHost" | "exposure">,
): { readonly web: boolean; readonly ssh: boolean } => {
  if (config.exposure === "public") return { web: false, ssh: false };
  return {
    web: config.edgeHost === undefined && isPublicAddress(config.bind),
    ssh: isPublicAddress(config.sshBind ?? config.bind),
  };
};

/** What was observed beside what was declared (ADR 0004), one line per public publication. */
const publicPublicationLines = (
  config: Pick<ServerConfig, "bind" | "sshBind" | "appPort" | "sshPort" | "exposure">,
  published: { readonly web: boolean; readonly ssh: boolean },
): ReadonlyArray<string> => {
  const declared = config.exposure ?? "private (unset)";
  return [
    ...(published.web
      ? [
          `Observed: Mend's port is published on ${publishedAddress(config.bind, config.appPort)}, a public address; the exposure is declared ${declared}, so the public exposure gate is not evaluated.`,
        ]
      : []),
    ...(published.ssh
      ? [
          `Observed: workspace SSH is published on ${publishedAddress(config.sshBind ?? config.bind, config.sshPort)}, a public address; the exposure is declared ${declared}.`,
        ]
      : []),
  ];
};

/**
 * The posture the edge and the declarations must agree on. The server would refuse some of these
 * at start; said here instead, before a generation is written. None is a verdict about the install:
 * each names two settings that cannot both hold.
 */
const checkPosture = (
  bind: string,
  sshBind: string,
  ports: { readonly appPort: number; readonly sshPort: number },
  edgeHost: string | undefined,
  exposure: Exposure | undefined,
  declared: ReadonlyArray<DeclarableItem>,
): void => {
  if (edgeHost !== undefined && [ports.appPort, ports.sshPort].some((p) => p === 80 || p === 443)) {
    throw setupError(
      "With an edge, --port and --ssh-port must not be 80 or 443: the edge publishes both on every interface.",
    );
  }
  if (edgeHost !== undefined && !isLoopbackBind(bind)) {
    throw setupError(
      `With an edge, --bind stays on loopback, ${DEFAULT_BIND}: the edge publishes 80 and 443, and Mend's own port is reached through it alone.`,
    );
  }
  if (edgeHost !== undefined && exposure === "loopback") {
    throw setupError(
      "--exposure loopback and an edge contradict each other: the edge publishes 80 and 443 on every interface.",
    );
  }
  if (exposure === "loopback" && !isLoopbackBind(bind)) {
    throw setupError(
      "--exposure loopback contradicts a non-loopback --bind: the port is published beyond this machine.",
    );
  }
  if (exposure === "loopback" && !isLoopbackBind(sshBind)) {
    throw setupError(
      "--exposure loopback contradicts a non-loopback --ssh-bind: the SSH port is published beyond this machine.",
    );
  }
  // The server refuses a public start while the gate's workspace-ssh item is open: say so here.
  if (exposure === "public" && !isLoopbackBind(sshBind) && !declared.includes("workspace-ssh")) {
    throw setupError(
      `--exposure public with workspace SSH published on ${publishedAddress(sshBind, ports.sshPort)} beside the edge needs a statement Mend cannot observe: who reaches that port. Check it from each network that should not reach it, then add --declare workspace-ssh; or publish SSH on loopback.`,
    );
  }
  if (exposure === "public" && edgeHost === undefined) {
    throw setupError(
      "--exposure public needs the edge: add --edge <host>. Without it nothing sets MEND_TRUSTED_PROXIES or an https origin, and the server refuses to start as public.",
    );
  }
};

const validateExposure = (
  existing: ServerConfig | null,
  options: SetupOptions,
  tailnet?: TailnetObservation,
): Pick<
  ServerConfig,
  | "bind"
  | "sshBind"
  | "appUrl"
  | "allowedOrigins"
  | "appPort"
  | "sshPort"
  | "edgeHost"
  | "tailscaleName"
  | "exposure"
  | "tenancy"
  | "declared"
  | "t3GatewayPort"
  | "t3GatewayOrigin"
  | "t3GatewayUrl"
  | "preview"
  | "remoteEndpoints"
  | "sessionRuntime"
  | "sessionRuntimes"
  | "boat"
> => {
  const namesBoatRuntime =
    options.sessionRuntime === "boat" || options.sessionRuntimes?.includes("boat") === true;
  if (options.boat.off && namesBoatRuntime)
    throw setupError(
      "--no-boat takes Boat away, and --session-runtime or --session-runtimes names it. Give one of them.",
    );
  const resolvedRuntimes = resolveSessionRuntimes(options, existing);
  // Without Boat, nothing may still say sessions run on it: they would be refused as not set up.
  const runtimes = options.boat.off ? withoutBoat(resolvedRuntimes) : resolvedRuntimes;
  const remoteEndpoints =
    options.remoteEndpoints === null
      ? undefined
      : (options.remoteEndpoints ?? existing?.remoteEndpoints);
  const boat = resolveBoat(existing?.boat, options.boat, namesBoatRuntime);
  if (boat !== undefined && remoteEndpoints === undefined) throw setupError(BOAT_NEEDS_ENDPOINTS);
  const appPort = options.appPort ?? existing?.appPort ?? DEFAULT_APP_PORT;
  const sshPort = options.sshPort ?? existing?.sshPort ?? DEFAULT_SSH_PORT;
  if (appPort === sshPort) {
    throw setupError("--port and --ssh-port must use different ports.");
  }

  const tailscaleName =
    options.tailscale === null
      ? undefined
      : options.tailscale ||
        existing?.tailscaleName ||
        (options.tailscale === "" ? "mend" : undefined);
  const leaving = existing?.tailscaleName !== undefined && tailscaleName === undefined;
  const joining = tailscaleName !== undefined && existing?.tailscaleName === undefined;
  if (tailscaleName !== undefined) {
    if (existing?.tailscaleName !== undefined && tailscaleName !== existing.tailscaleName)
      throw setupError(
        "Rename the devices in Tailscale, then run mend server setup --tailscale to refresh the addresses.",
      );
    if (
      options.edge !== undefined ||
      (!options.noEdge && existing?.edgeHost !== undefined) ||
      options.url !== undefined ||
      options.t3GatewayUrl !== undefined ||
      options.t3GatewayOrigin !== undefined ||
      options.noT3GatewayUrl
    )
      throw setupError(
        "Managed Tailscale supplies both HTTPS addresses. Remove the edge or use --no-tailscale before supplying your own addresses.",
      );
    if (
      (options.bind !== undefined && options.bind !== DEFAULT_BIND) ||
      (options.exposure !== undefined && options.exposure !== "private")
    )
      throw setupError("Managed Tailscale needs --bind 127.0.0.1 and --exposure private.");
  }
  const bind = joining ? DEFAULT_BIND : (options.bind ?? existing?.bind ?? DEFAULT_BIND);
  if (net.isIP(bind) === 0) {
    throw setupError(
      "--bind must be a literal IPv4 or IPv6 address, such as 127.0.0.1 or 0.0.0.0.",
    );
  }
  // Kept across reruns like --bind; naming the same address as --bind takes it away.
  const requestedSshBind = options.sshBind ?? existing?.sshBind;
  if (requestedSshBind !== undefined && net.isIP(requestedSshBind) === 0) {
    throw setupError(
      "--ssh-bind must be a literal IPv4 or IPv6 address, such as 127.0.0.1 or 0.0.0.0.",
    );
  }
  const sshBind = requestedSshBind === bind ? undefined : requestedSshBind;
  // The edge and the posture are kept across reruns and upgrades; only a flag changes them.
  const edgeHost = options.noEdge ? undefined : (options.edge ?? existing?.edgeHost);
  const exposure =
    tailscaleName !== undefined ? "private" : (options.exposure ?? existing?.exposure);
  // A fresh install serves several organizations unless told otherwise; one that never declared
  // tenancy keeps the server's default, single, across reruns and upgrades (docs/adr/0003).
  const tenancy = options.tenancy ?? (existing === null ? "multi" : existing.tenancy);
  // The t3code gateway, like the edge, is kept across reruns and upgrades until a flag changes it.
  // Naming its edge origin turns it on too.
  const t3GatewayPort = options.noT3Gateway
    ? undefined
    : (options.t3GatewayPort ??
      existing?.t3GatewayPort ??
      (joining ||
      options.t3Gateway ||
      options.t3GatewayOrigin !== undefined ||
      options.t3GatewayUrl !== undefined
        ? DEFAULT_T3_GATEWAY_PORT
        : undefined));
  if (t3GatewayPort !== undefined && [appPort, sshPort].includes(t3GatewayPort)) {
    throw setupError(
      `--t3-gateway-port ${t3GatewayPort} is Mend's own --port or --ssh-port: the gateway needs a port of its own.`,
    );
  }
  if (t3GatewayPort !== undefined && edgeHost !== undefined && [80, 443].includes(t3GatewayPort)) {
    throw setupError("With an edge, --t3-gateway-port must not be 80 or 443: the edge has them.");
  }
  if (
    remoteEndpoints !== undefined &&
    [remoteEndpoints.sessionPort, remoteEndpoints.blobPort].some((port) =>
      [
        appPort,
        sshPort,
        t3GatewayPort,
        ...(edgeHost === undefined ? [] : [80, 443]),
        3130,
      ].includes(port),
    )
  )
    throw setupError(
      "Remote workspace loopback ports must differ from Mend, SSH, the edge and gateway ports. Choose --session-endpoint-port and --blob-store-port.",
    );
  // The edge's origin for the gateway goes with the gateway: off, it is gone too.
  const t3GatewayOrigin =
    options.noT3Gateway || options.noT3GatewayOrigin
      ? undefined
      : (options.t3GatewayOrigin ?? existing?.t3GatewayOrigin);
  if (t3GatewayOrigin !== undefined && edgeHost === undefined) {
    throw setupError(
      options.t3GatewayOrigin === undefined
        ? `The edge serves the t3code gateway at ${t3GatewayOrigin}; without the edge nothing does. Add --no-t3-gateway-origin to take it away with the edge.`
        : "--t3-gateway-origin needs the edge (--edge <host>): it is the edge that serves the gateway on its own origin. On a private network, the gateway is published where Mend's web port is, and needs no origin.",
    );
  }
  if (t3GatewayOrigin !== undefined && t3GatewayOrigin === edgeHost) {
    throw setupError(
      `--t3-gateway-origin ${t3GatewayOrigin} is Mend's own origin. A t3code client always uses a server's root path, so the gateway needs a host of its own, such as t3.${edgeHost}.`,
    );
  }
  // `--declare` adds to what is saved, `--declare none` clears it, and `--undeclare` takes one
  // statement back: naming one item never drops another.
  const saved = existing?.declared ?? [];
  const stated =
    options.declared === undefined
      ? saved
      : options.declared.length === 0
        ? []
        : [...new Set([...saved, ...options.declared])];
  const declared = stated.filter((item) => !options.undeclared.includes(item));
  checkPosture(bind, sshBind ?? bind, { appPort, sshPort }, edgeHost, exposure, declared);
  const appUrl = resolveAppUrl(leaving || joining ? null : existing, options, appPort, edgeHost);
  // Behind the edge, loopback bind and https origin is the pair; everywhere else both must agree.
  if (edgeHost === undefined)
    checkExposurePair(
      bind,
      appPort,
      appUrl,
      options.url === undefined && existing === null,
      tailscaleName === undefined ? tailnet : undefined,
    );
  if (exposure === "loopback" && !isLoopbackHost(parseUrl(appUrl, "--url").hostname)) {
    throw setupError(
      `--exposure loopback contradicts --url ${appUrl}: Mend is reached at a name beyond this machine.`,
    );
  }

  const requestedOrigins = options.origins?.map((origin) => parseHttpOrigin(origin, "--origin"));
  const inheritedOrigins = existing?.allowedOrigins ?? [];
  const allowedOrigins = [
    ...new Set((requestedOrigins ?? inheritedOrigins).filter((origin) => origin !== appUrl)),
  ];
  const t3GatewayUrl =
    options.noT3Gateway || options.noT3GatewayUrl
      ? undefined
      : (options.t3GatewayUrl ?? (joining || leaving ? undefined : existing?.t3GatewayUrl));
  if (t3GatewayUrl !== undefined) {
    if (
      !t3GatewayUrl.startsWith("https://") ||
      parseHttpOrigin(t3GatewayUrl, "--t3-gateway-url") !== t3GatewayUrl
    )
      throw setupError("--t3-gateway-url needs the HTTPS origin of an existing proxy.");
    if (t3GatewayOrigin !== undefined)
      throw setupError(
        "Choose either --t3-gateway-url for your proxy or --t3-gateway-origin for the edge. Clear the previous setting first.",
      );
    if ([appUrl, ...allowedOrigins].includes(t3GatewayUrl))
      throw setupError("--t3-gateway-url must be separate from Mend's web address.");
    if (exposure === "loopback" && !isLoopbackHost(new URL(t3GatewayUrl).hostname))
      throw setupError("--t3-gateway-url names another machine with --exposure loopback.");
  }
  const preview = resolvePreview(existing?.preview, options.preview, {
    edgeHost,
    hosts: [
      ...[appUrl, ...allowedOrigins].map((origin) => ({
        host: parseUrl(origin, "an origin").hostname,
        what: "Mend's origin's host",
      })),
      ...(t3GatewayUrl === undefined
        ? []
        : [{ host: new URL(t3GatewayUrl).hostname, what: "the T3 Code proxy" }]),
      ...(t3GatewayOrigin === undefined
        ? []
        : [{ host: t3GatewayOrigin, what: "the t3code gateway's origin" }]),
    ],
    ports: [
      appPort,
      sshPort,
      ...(t3GatewayPort === undefined ? [] : [t3GatewayPort]),
      ...(remoteEndpoints === undefined
        ? []
        : [remoteEndpoints.sessionPort, remoteEndpoints.blobPort]),
    ],
    exposure,
    declared,
    appUrl,
    bind,
    appPort,
    tailnet,
  });
  return {
    ...(remoteEndpoints === undefined ? {} : { remoteEndpoints }),
    ...runtimes,
    ...(tailscaleName === undefined ? {} : { tailscaleName }),
    ...(boat === undefined ? {} : { boat }),
    bind,
    ...(sshBind === undefined ? {} : { sshBind }),
    appUrl,
    allowedOrigins,
    appPort,
    sshPort,
    ...(edgeHost === undefined ? {} : { edgeHost }),
    ...(exposure === undefined ? {} : { exposure }),
    ...(tenancy === undefined ? {} : { tenancy }),
    ...(declared.length === 0 ? {} : { declared }),
    ...(t3GatewayPort === undefined ? {} : { t3GatewayPort }),
    ...(t3GatewayOrigin === undefined ? {} : { t3GatewayOrigin }),
    ...(t3GatewayUrl === undefined ? {} : { t3GatewayUrl }),
    ...(preview === undefined ? {} : { preview }),
  };
};

/** The part of a config a person chooses, as the guide compares it. */
const settingsOf = (
  config: Pick<ServerConfig, Exclude<keyof SetupSettings, "mirrors">> & {
    readonly mirrors: ServerMirrors;
  },
): SetupSettings => ({
  ...(config.sessionRuntime === undefined ? {} : { sessionRuntime: config.sessionRuntime }),
  ...(config.sessionRuntimes === undefined ? {} : { sessionRuntimes: config.sessionRuntimes }),
  bind: config.bind,
  sshBind: config.sshBind,
  appUrl: config.appUrl,
  allowedOrigins: config.allowedOrigins,
  appPort: config.appPort,
  sshPort: config.sshPort,
  edgeHost: config.edgeHost,
  ...(config.tailscaleName === undefined ? {} : { tailscaleName: config.tailscaleName }),
  exposure: config.exposure,
  tenancy: config.tenancy,
  declared: config.declared ?? [],
  t3GatewayPort: config.t3GatewayPort,
  t3GatewayOrigin: config.t3GatewayOrigin,
  t3GatewayUrl: config.t3GatewayUrl,
  preview: config.preview,
  mirrors: config.mirrors,
  ...(config.remoteEndpoints === undefined ? {} : { remoteEndpoints: config.remoteEndpoints }),
  ...(config.boat === undefined ? {} : { boat: config.boat }),
});

/**
 * What these flags make of the saved config (null: a fresh install), exactly as setup resolves
 * them: kept where a flag is silent, refused where two settings cannot both hold. The guide's
 * answers are checked against it before they apply, and its equivalent command round-trips here.
 */
export const resolveSetupSettings = (
  existing: ServerConfig | null,
  flags: ReadonlyArray<string>,
  hostVm: HostVmObservation | null = null,
  tailnet?: TailnetObservation,
): SetupSettings => {
  const options = withChosenRuntimes(parseSetupOptions(flags), existing, hostVm);
  return settingsOf({
    ...validateExposure(existing, options, tailnet),
    mirrors: resolveMirrors(existing?.mirrors, options),
  });
};

const parseServerConfig = (raw: string): ServerConfig => {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    throw setupError(
      "Server config is corrupt: server.json is not valid JSON. Restore it before setup.",
    );
  }
  const fields = ownFields(decoded);
  if (fields === null)
    throw setupError("Server config is corrupt: server.json must contain an object.");
  const origins = fields.get("allowedOrigins");
  if (!Array.isArray(origins) || !origins.every((origin) => typeof origin === "string")) {
    throw setupError("Server config is corrupt: allowedOrigins must be an array of strings.");
  }
  const serverVersion = parseVersion(requiredString(fields, "serverVersion"));
  if (serverVersion === "latest") {
    throw setupError("Server config is corrupt: serverVersion must be an exact pinned version.");
  }
  const dockerSocketSource = fields.get("dockerSocketSource");
  if (dockerSocketSource !== "detected" && dockerSocketSource !== "override") {
    throw setupError("Server config is corrupt: dockerSocketSource must be detected or override.");
  }
  const edgeHost = fields.has("edgeHost") ? requiredString(fields, "edgeHost") : undefined;
  if (edgeHost !== undefined && parseEdgeHost(edgeHost) !== edgeHost) {
    throw setupError("Server config is corrupt: edgeHost must be a lowercase DNS name.");
  }
  const exposure = fields.has("exposure") ? requiredString(fields, "exposure") : undefined;
  if (exposure !== undefined && !isExposure(exposure)) {
    throw setupError(`Server config is corrupt: exposure must be one of ${EXPOSURES.join(", ")}.`);
  }
  const tenancy = fields.has("tenancy") ? requiredString(fields, "tenancy") : undefined;
  if (tenancy !== undefined && !isTenancy(tenancy)) {
    throw setupError(`Server config is corrupt: tenancy must be one of ${TENANCIES.join(", ")}.`);
  }
  const declaredField = fields.get("declared");
  if (
    declaredField !== undefined &&
    (!Array.isArray(declaredField) ||
      !declaredField.every((item) => typeof item === "string" && isDeclarableItem(item)))
  ) {
    throw setupError(
      `Server config is corrupt: declared must be an array of ${DECLARABLE_ITEMS.join(", ")}.`,
    );
  }
  const declared = Array.isArray(declaredField)
    ? declaredField.filter((item): item is DeclarableItem => isDeclarableItem(item))
    : [];
  const t3GatewayPort = fields.has("t3GatewayPort")
    ? requiredInteger(fields, "t3GatewayPort")
    : undefined;
  const tailscaleName = fields.has("tailscaleName")
    ? requiredString(fields, "tailscaleName")
    : undefined;
  const t3GatewayUrl = fields.has("t3GatewayUrl")
    ? requiredString(fields, "t3GatewayUrl")
    : undefined;
  const t3GatewayOrigin = fields.has("t3GatewayOrigin")
    ? requiredString(fields, "t3GatewayOrigin")
    : undefined;
  if (t3GatewayOrigin !== undefined && parseEdgeHost(t3GatewayOrigin) !== t3GatewayOrigin) {
    throw setupError("Server config is corrupt: t3GatewayOrigin must be a lowercase DNS name.");
  }
  const preview = fields.has("preview") ? parsePreviewField(fields.get("preview")) : undefined;
  const remoteEndpoints = fields.has("remoteEndpoints")
    ? remoteEndpointsOf(fields.get("remoteEndpoints"))
    : undefined;
  const boat = fields.has("boat") ? parseBoatField(fields.get("boat")) : undefined;
  if (boat !== undefined && remoteEndpoints === undefined) throw setupError(BOAT_NEEDS_ENDPOINTS);
  const workspaceImages = fields.has("workspaceImages")
    ? parseWorkspaceImagesField(fields.get("workspaceImages"))
    : undefined;
  if (workspaceImages === null)
    throw setupError(
      "Server config is corrupt: workspaceImages must hold keep and minAgeHours, each a whole number. Run mend server setup with --workspace-image-keep and --workspace-image-min-age.",
    );
  const workspaceMemory = fields.has("workspaceMemory")
    ? parseWorkspaceMemoryField(fields.get("workspaceMemory"))
    : undefined;
  if (workspaceMemory === null)
    throw setupError(
      "Server config is corrupt: workspaceMemory must hold workspace and dockerService, each auto, none or a size of at least 64m such as 4g. Run mend server setup with --workspace-memory and --workspace-docker-memory.",
    );
  const telemetry = fields.has("telemetry")
    ? parseTelemetryField(fields.get("telemetry"))
    : undefined;
  if (telemetry === null)
    throw setupError(
      "Server config is corrupt: telemetry must hold Sentry DSNs, an environment name and a sample rate from 0 to 1. Run mend server setup with --sentry-dsn and the flags beside it.",
    );
  const macHostVm = fields.has("macHostVm")
    ? parseMacHostVmField(fields.get("macHostVm"))
    : undefined;
  if (macHostVm === null)
    throw setupError(
      "Server config is corrupt: macHostVm must hold installId, port, imagesHostPath, dataHostPath, tokenHostPath and network.",
    );
  const config: ServerConfig = {
    ...(fields.has("sessionRuntime")
      ? { sessionRuntime: savedSessionRuntimeOf(fields.get("sessionRuntime")) }
      : {}),
    ...(fields.has("sessionRuntimes")
      ? { sessionRuntimes: savedSessionRuntimes(fields.get("sessionRuntimes")) }
      : {}),
    ...(remoteEndpoints === undefined ? {} : { remoteEndpoints }),
    ...(boat === undefined ? {} : { boat }),
    ...(macHostVm === undefined ? {} : { macHostVm }),
    schemaVersion: requiredInteger(fields, "schemaVersion"),
    assetContract: requiredString(fields, "assetContract"),
    serverVersion,
    dockerContext: requiredString(fields, "dockerContext"),
    dockerEndpoint: requiredString(fields, "dockerEndpoint"),
    dockerSocket: parseDockerSocketPath(requiredString(fields, "dockerSocket")),
    dockerSocketSource,
    bind: requiredString(fields, "bind"),
    ...(fields.has("sshBind") ? { sshBind: requiredString(fields, "sshBind") } : {}),
    appUrl: parseHttpOrigin(requiredString(fields, "appUrl"), "Server config appUrl"),
    allowedOrigins: origins.map((origin) =>
      parseHttpOrigin(origin, "Server config allowedOrigins"),
    ),
    appPort: requiredInteger(fields, "appPort"),
    sshPort: requiredInteger(fields, "sshPort"),
    ...(fields.has("registryPort")
      ? { registryPort: requiredInteger(fields, "registryPort") }
      : {}),
    ...(tailscaleName === undefined ? {} : { tailscaleName }),
    ...(fields.has("bucket") ? { bucket: requiredBucket(fields) } : {}),
    ...(edgeHost === undefined ? {} : { edgeHost }),
    ...(exposure === undefined ? {} : { exposure }),
    ...(tenancy === undefined ? {} : { tenancy }),
    ...(declared.length === 0 ? {} : { declared }),
    ...(fields.has("mirrors") ? { mirrors: parseMirrorsField(fields.get("mirrors")) } : {}),
    ...(workspaceImages === undefined ? {} : { workspaceImages }),
    ...(workspaceMemory === undefined ? {} : { workspaceMemory }),
    ...(telemetry === undefined ? {} : { telemetry }),
    ...(t3GatewayPort === undefined ? {} : { t3GatewayPort }),
    ...(t3GatewayOrigin === undefined ? {} : { t3GatewayOrigin }),
    ...(t3GatewayUrl === undefined ? {} : { t3GatewayUrl }),
    ...(preview === undefined ? {} : { preview }),
  };
  if (
    config.schemaVersion !== CONFIG_SCHEMA_VERSION ||
    (config.assetContract !== ASSET_CONTRACT && !LEGACY_ASSET_CONTRACTS.has(config.assetContract))
  ) {
    throw setupError(
      `Server config uses unsupported contract ${config.schemaVersion}/${config.assetContract}. Upgrade the CLI before setup.`,
    );
  }
  parsePort(String(config.appPort), "Server config appPort");
  parsePort(String(config.sshPort), "Server config sshPort");
  if (config.registryPort !== undefined)
    parsePort(String(config.registryPort), "Server config registryPort");
  if (config.t3GatewayPort !== undefined)
    parsePort(String(config.t3GatewayPort), "Server config t3GatewayPort");
  // Checks how the saved settings reach the server. A saved Boat runtime is not checked against
  // Boat's settings here: an install from before setup took them reads as it did.
  validateExposure(null, {
    ...(remoteEndpoints === undefined ? {} : { remoteEndpoints }),
    boat: KEEP_BOAT,
    context: undefined,
    version: undefined,
    bind: config.bind,
    sshBind: config.sshBind,
    url: config.appUrl,
    origins: config.allowedOrigins,
    appPort: config.appPort,
    sshPort: config.sshPort,
    dockerSocket: undefined,
    assetsDir: undefined,
    offline: false,
    edge: config.edgeHost,
    noEdge: false,
    exposure: config.exposure,
    tenancy: config.tenancy,
    declared: config.declared,
    undeclared: [],
    yes: false,
    npmMirror: undefined,
    npmMirrorMaxSize: undefined,
    dockerMirror: undefined,
    dockerMirrorMaxSize: undefined,
    workspaceImageKeep: undefined,
    workspaceImageMinAge: undefined,
    workspaceMemory: undefined,
    workspaceDockerMemory: undefined,
    telemetry: {},
    dockerHubUsername: undefined,
    dockerHubTokenStdin: false,
    noDockerHubLogin: false,
    t3Gateway: false,
    t3GatewayPort: config.t3GatewayPort,
    noT3Gateway: false,
    t3GatewayOrigin: config.t3GatewayOrigin,
    t3GatewayUrl: config.t3GatewayUrl,
    noT3GatewayOrigin: false,
    noT3GatewayUrl: false,
    preview:
      config.preview === undefined ? KEEP_PREVIEW : { _tag: "Saved", preview: config.preview },
    allowUserns: undefined,
  });
  if (
    tailscaleName !== undefined &&
    (!validTailscaleName(tailscaleName) ||
      config.bind !== DEFAULT_BIND ||
      config.exposure !== "private" ||
      config.edgeHost !== undefined ||
      !config.appUrl.endsWith(".ts.net") ||
      (config.t3GatewayPort !== undefined && !config.t3GatewayUrl?.endsWith(".ts.net")))
  )
    throw setupError("Server config is corrupt: invalid managed Tailscale settings.");
  if (config.t3GatewayUrl !== undefined && config.t3GatewayPort === undefined)
    throw setupError("Server config is corrupt: t3GatewayUrl without t3GatewayPort.");
  if (config.t3GatewayOrigin !== undefined && config.t3GatewayPort === undefined) {
    throw setupError("Server config is corrupt: t3GatewayOrigin without t3GatewayPort.");
  }
  return config;
};

/** A saved preview; one written before the tailnet mode has no `mode`, and is the domain mode. */
const parsePreviewField = (raw: unknown): ServerPreview => {
  const fields = ownFields(raw);
  if (fields === null) throw setupError("Server config is corrupt: preview must be an object.");
  const mode = fields.get("mode");
  if (mode === "tailnet") return parseTailnetPreview(fields);
  if (mode === "external") {
    const domain = requiredString(fields, "domain");
    if (parseEdgeHost(domain) !== domain)
      throw setupError(
        "Server config is corrupt: the external preview domain must be a lowercase DNS name.",
      );
    return { mode, domain };
  }
  if (mode !== undefined && mode !== "domain")
    throw setupError(
      "Server config is corrupt: preview's mode must be domain, external or tailnet.",
    );
  return parseDomainPreview(fields);
};

const parseTailnetPreview = (fields: ReadonlyMap<string, unknown>): TailnetPreview => {
  const hostname = requiredString(fields, "hostname");
  const saved = fields.get("ports");
  const ports = Array.isArray(saved)
    ? saved.filter((port): port is number => typeof port === "number" && Number.isInteger(port))
    : [];
  // Read back as the server reads it: ascending, each port once, in range.
  const read = readPreviewPorts(writePreviewPorts(ports));
  if (
    parseEdgeHost(hostname) !== hostname ||
    !Array.isArray(saved) ||
    ports.length !== saved.length ||
    read._tag !== "Ports"
  ) {
    throw setupError(
      "Server config is corrupt: a tailnet preview needs a lowercase DNS name and ascending TCP ports.",
    );
  }
  return { mode: "tailnet", hostname, ports: read.ports };
};

const parseDomainPreview = (fields: ReadonlyMap<string, unknown>): DomainPreview => {
  const domain = requiredString(fields, "domain");
  const rawCertificate = fields.get("certificate");
  const rawKey = fields.get("key");
  if (parseEdgeHost(domain) !== domain) {
    throw setupError("Server config is corrupt: preview needs a lowercase DNS name.");
  }
  if (rawCertificate === undefined && rawKey === undefined) {
    return { mode: "domain", domain };
  }
  if (
    typeof rawCertificate !== "string" ||
    typeof rawKey !== "string" ||
    parsePreviewFile(rawCertificate) !== rawCertificate ||
    parsePreviewFile(rawKey) !== rawKey
  ) {
    throw setupError(
      "Server config is corrupt: preview needs a lowercase DNS name and two absolute paths.",
    );
  }
  return { mode: "domain", domain, certificate: rawCertificate, key: rawKey };
};

const envValue = (fields: ReadonlyMap<string, string>, key: string): string => {
  const value = fields.get(key);
  if (value === undefined || value.length === 0) {
    throw setupError(`Server secrets are corrupt: ${key} is missing or empty.`);
  }
  return value;
};

/** The `KEY=value` lines of `server.env` or `identity.env`, by key; a key appears once. */
const envFields = (raw: string): ReadonlyMap<string, string> => {
  const fields = new Map<string, string>();
  for (const line of raw.split("\n")) {
    if (line === "") continue;
    const separator = line.indexOf("=");
    if (separator < 1)
      throw setupError("Server secrets are corrupt: server.env has a malformed line.");
    const key = line.slice(0, separator);
    if (fields.has(key))
      throw setupError(`Server secrets are corrupt: ${key} appears more than once.`);
    fields.set(key, line.slice(separator + 1));
  }
  return fields;
};

const parseSecrets = (raw: string): ServerSecrets => {
  const fields = envFields(raw);
  const secrets: ServerSecrets = {
    postgresAdminPassword: envValue(fields, "MEND_POSTGRES_ADMIN_PASSWORD"),
    mendDatabasePassword: envValue(fields, "MEND_DB_PASSWORD"),
    sealantDatabasePassword: envValue(fields, "SEALANT_DB_PASSWORD"),
    ...(fields.has("MEND_RABBITMQ_PASSWORD")
      ? { queuePassword: envValue(fields, "MEND_RABBITMQ_PASSWORD") }
      : {}),
    betterAuthSecret: envValue(fields, "BETTER_AUTH_SECRET"),
    sealantCredentialsKey: envValue(fields, "SEALANT_CREDENTIALS_KEY"),
    sealantServiceKey: envValue(fields, "SEALANT_SERVICE_KEY"),
    workspaceSshGatewayToken: envValue(fields, "WORKSPACE_SSH_GATEWAY_TOKEN"),
    ...(fields.has("MEND_DOCKER_HUB_TOKEN")
      ? { dockerHubToken: envValue(fields, "MEND_DOCKER_HUB_TOKEN") }
      : {}),
    ...(fields.has("SEALANT_BOAT_API_KEY")
      ? {
          boatKey: {
            apiKey: envValue(fields, "SEALANT_BOAT_API_KEY"),
            ...(fields.has("SEALANT_BOAT_ORGANIZATION")
              ? { organization: envValue(fields, "SEALANT_BOAT_ORGANIZATION") }
              : {}),
          },
        }
      : {}),
  };
  if (secrets.boatKey !== undefined && !isBoatApiKey(secrets.boatKey.apiKey)) {
    throw setupError("Server secrets are corrupt: SEALANT_BOAT_API_KEY has an invalid value.");
  }
  if (fields.has("SEALANT_BOAT_ORGANIZATION") && secrets.boatKey === undefined)
    throw setupError(
      "Server secrets are corrupt: SEALANT_BOAT_ORGANIZATION is set and SEALANT_BOAT_API_KEY is not.",
    );
  if (
    secrets.boatKey?.organization !== undefined &&
    !isBoatOrganization(secrets.boatKey.organization)
  )
    throw setupError("Server secrets are corrupt: SEALANT_BOAT_ORGANIZATION has an invalid value.");
  if (secrets.dockerHubToken !== undefined && !isDockerHubCredential(secrets.dockerHubToken)) {
    throw setupError("Server secrets are corrupt: MEND_DOCKER_HUB_TOKEN has an invalid value.");
  }
  if (!/^slt_svc_[0-9a-f]{64}$/.test(secrets.sealantServiceKey)) {
    throw setupError("Server secrets are corrupt: SEALANT_SERVICE_KEY has an invalid value.");
  }
  const hexSecrets: ReadonlyArray<readonly [string, string]> = [
    ["MEND_POSTGRES_ADMIN_PASSWORD", secrets.postgresAdminPassword],
    ["MEND_DB_PASSWORD", secrets.mendDatabasePassword],
    ["SEALANT_DB_PASSWORD", secrets.sealantDatabasePassword],
    ...(secrets.queuePassword === undefined
      ? []
      : [["MEND_RABBITMQ_PASSWORD", secrets.queuePassword] as const]),
    ["WORKSPACE_SSH_GATEWAY_TOKEN", secrets.workspaceSshGatewayToken],
  ];
  for (const [name, value] of hexSecrets) {
    if (!/^[0-9a-f]{64}$/.test(value)) {
      throw setupError(`Server secrets are corrupt: ${name} has an invalid value.`);
    }
  }
  if (!/^[0-9a-f]{64}$/.test(secrets.betterAuthSecret)) {
    throw setupError("Server secrets are corrupt: BETTER_AUTH_SECRET has an invalid value.");
  }
  if (!/^[0-9A-Za-z+/]{43}=$/.test(secrets.sealantCredentialsKey)) {
    throw setupError("Server secrets are corrupt: SEALANT_CREDENTIALS_KEY has an invalid value.");
  }
  return secrets;
};

const createSecrets = (runtime: ServerSetupRuntime): ServerSecrets => {
  const bytes = runtime.randomBytes(256);
  if (bytes.length !== 256)
    throw setupError("Secure random source returned the wrong number of bytes.");
  const hex = (offset: number): string => bytes.subarray(offset, offset + 32).toString("hex");
  return {
    postgresAdminPassword: hex(0),
    mendDatabasePassword: hex(32),
    sealantDatabasePassword: hex(64),
    betterAuthSecret: hex(128),
    sealantCredentialsKey: bytes.subarray(160, 192).toString("base64"),
    sealantServiceKey: `slt_svc_${hex(192)}`,
    workspaceSshGatewayToken: hex(224),
  };
};

const parseContextRows = (raw: string): ReadonlyArray<DockerContextRow> => {
  const rows: Array<DockerContextRow> = [];
  for (const line of raw.split("\n").filter((candidate) => candidate.trim() !== "")) {
    let decoded: unknown;
    try {
      decoded = JSON.parse(line);
    } catch {
      throw setupError("Docker returned an unreadable context list.");
    }
    const fields = ownFields(decoded);
    if (fields === null) throw setupError("Docker returned an unreadable context list.");
    const name = fields.get("Name");
    const endpoint = fields.get("DockerEndpoint");
    const current = fields.get("Current");
    if (typeof name !== "string" || typeof endpoint !== "string") {
      throw setupError("Docker returned a context with no name or endpoint.");
    }
    rows.push({ name, endpoint, current: current === true || current === "true" });
  }
  return rows;
};

const localUnixEndpoint = (endpoint: string): boolean => endpoint.startsWith("unix:///");

/** What a failed command said: its stderr, else the runtime's failure, else its exit status. */
const outputDetail = (output: CommandOutput): string =>
  output.stderr.trim() || output.error || `exit ${output.status ?? "unknown"}`;

const commandFailure = (label: string, output: CommandOutput): ServerSetupError =>
  setupError(`${label}: ${outputDetail(output)}`);

/**
 * The local context setup takes when nobody names one: the current context, else OrbStack's,
 * Docker Desktop's, the default, or the only one there is.
 */
const preferredContext = <Row extends DockerContextRow>(
  local: ReadonlyArray<Row>,
): Row | undefined =>
  local.find((row) => row.current) ??
  local.find((row) => row.name === "orbstack") ??
  local.find((row) => row.name === "desktop-linux") ??
  local.find((row) => row.name === "default") ??
  (local.length === 1 ? local[0] : undefined);

const selectDockerContext = async (
  runtime: ServerSetupRuntime,
  requested: string | undefined,
): Promise<{
  readonly name: string;
  readonly endpoint: string;
  /** The other local contexts, when setup chose among them; empty when one was named. */
  readonly others: ReadonlyArray<string>;
}> => {
  if (requested !== undefined) {
    const inspect = await runtime.run("docker", [
      "context",
      "inspect",
      requested,
      "--format",
      "{{.Endpoints.docker.Host}}",
    ]);
    if (inspect.status !== 0)
      throw commandFailure(`Docker context "${requested}" is unavailable`, inspect);
    const endpoint = inspect.stdout.trim();
    if (!localUnixEndpoint(endpoint)) {
      throw setupError(
        `Docker context "${requested}" uses ${endpoint || "an unknown endpoint"}. Mend server setup supports local Unix-socket contexts only; remote SSH/TCP daemons would make the advertised health check report the wrong machine.`,
      );
    }
    return { name: requested, endpoint, others: [] };
  }

  const listed = await runtime.run("docker", ["context", "ls", "--format", "{{json .}}"]);
  if (listed.status !== 0) throw commandFailure("Docker contexts are unavailable", listed);
  const local = parseContextRows(listed.stdout).filter((row) => localUnixEndpoint(row.endpoint));
  const selected = preferredContext(local);
  if (selected === undefined) {
    throw setupError(
      local.length === 0
        ? "No local Unix-socket Docker context was found. Start Docker Desktop, OrbStack, or a local Docker Engine, then retry."
        : `Several local Docker contexts are available (${local.map((row) => row.name).join(", ")}). Choose one with --context.`,
    );
  }
  return {
    name: selected.name,
    endpoint: selected.endpoint,
    others: local.filter((row) => row !== selected).map((row) => row.name),
  };
};

const apiVersionParts = (value: string): readonly [number, number] => {
  const match = /^(\d+)\.(\d+)$/.exec(value);
  if (match === null) throw setupError(`Docker reported an invalid API version "${value}".`);
  return [Number(match[1]), Number(match[2])];
};

const compareApiVersions = (left: string, right: string): number => {
  const [leftMajor, leftMinor] = apiVersionParts(left);
  const [rightMajor, rightMinor] = apiVersionParts(right);
  return leftMajor === rightMajor ? leftMinor - rightMinor : leftMajor - rightMajor;
};

const checkDocker = async (runtime: ServerSetupRuntime, context: string): Promise<string> => {
  const version = await runtime.run("docker", [
    "--context",
    context,
    "version",
    "--format",
    "{{.Client.APIVersion}} {{.Server.APIVersion}}",
  ]);
  if (version.status !== 0) {
    throw commandFailure(`Docker context "${context}" cannot reach its daemon`, version);
  }
  const [clientApi, serverApi, extra] = version.stdout.trim().split(/\s+/);
  if (clientApi === undefined || serverApi === undefined || extra !== undefined) {
    throw setupError("Docker returned unreadable client/server API versions.");
  }
  if (
    compareApiVersions(clientApi, MINIMUM_DOCKER_API) < 0 ||
    compareApiVersions(serverApi, MINIMUM_DOCKER_API) < 0
  ) {
    throw setupError(
      `Docker API >= ${MINIMUM_DOCKER_API} is required (client ${clientApi}, server ${serverApi}). Update Docker before setup.`,
    );
  }
  const compose = await runtime.run("docker", [
    "--context",
    context,
    "compose",
    "version",
    "--short",
  ]);
  if (compose.status !== 0 || compose.stdout.trim() === "") {
    throw commandFailure("Docker Compose v2 plugin is required", compose);
  }
  const info = await runtime.run("docker", [
    "--context",
    context,
    "info",
    "--format",
    "{{.OperatingSystem}}",
  ]);
  if (info.status !== 0 || info.stdout.trim() === "") {
    throw commandFailure("Could not identify the Docker runtime; check the selected context", info);
  }
  return info.stdout.trim();
};

/**
 * The image the worker runs to refuse the cloud metadata address in every workspace: what the Mend
 * image's `dev.sealant.mend.network-guard-image` label names (the Dockerfile's
 * MEND_NETWORK_GUARD_IMAGE), which every install preloads. A test holds it equal to the
 * Dockerfile's pin. `mend uninstall --all` offers it even once the Mend image, and its label, are
 * gone (RC 0.36.0-next.761 on a Mac: a re-run left it, unmentioned).
 */
export const NETWORK_GUARD_IMAGE =
  "busybox:1.37@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e";

/**
 * The image setup reads and changes the Docker host's kernel through: the guard's busybox, a few
 * megabytes every install pulls anyway, so the user-namespace question comes before the guide's
 * questions and before the release's images are pulled (RC 0.36.0-next.761: the probe pulled
 * postgres first).
 */
export const HOST_HELPER_IMAGE = NETWORK_GUARD_IMAGE;

/**
 * Whether the Docker host's kernel lets an unprivileged process create a user namespace, which
 * every workspace's rootless Docker service needs (Ubuntu 23.10 and later refuse them by default).
 * Read from the host's own kernel through a throwaway container, so it holds whatever runs the
 * daemon. Null when the container could not answer: nothing observed, nothing said.
 */
const observeHostUserNamespaces = async (
  runtime: ServerSetupRuntime,
  context: string,
): Promise<HostUserNamespaces | null> => {
  const read = HOST_USER_NAMESPACE_FILES.map(
    (file) => `printf '%s|' "$(cat ${file} 2>/dev/null || echo -)"`,
  ).join("; ");
  const probe = await runtime.run("docker", [
    "--context",
    context,
    "run",
    "--rm",
    "--network",
    "none",
    "--entrypoint",
    "sh",
    HOST_HELPER_IMAGE,
    "-c",
    read,
  ]);
  if (probe.status !== 0) return null;
  const [restrict, apparmor, clone] = probe.stdout
    .trim()
    .split("|")
    .map((value) => (value.trim() === "-" ? null : value));
  return hostUserNamespacesOf({
    apparmorRestrictUnprivilegedUserns: restrict ?? null,
    apparmorEnabled: apparmor ?? null,
    unprivilegedUsernsClone: clone ?? null,
  });
};

/**
 * How to allow them when no one was asked: setup writes the file with its marker, so
 * `mend uninstall` can undo it; the command written by hand has none, and uninstall leaves it.
 */
const ALLOW_USERNS_RERUN =
  "Re-run mend server setup with --allow-userns to let setup write it (and let mend uninstall undo it). Or, on the host, run:";

/** The last line setup prints while the host still refuses them: the server runs, sessions do not. */
const userNamespacesReminder = (setting: string, how = "On the host, run:"): string =>
  `No session can start on this Docker host yet: its kernel refuses unprivileged user namespaces, which each workspace's rootless Docker service needs. ${how} ${hostUserNamespacesFix(setting)}`;

/** `kernel.apparmor_restrict_unprivileged_userns = 0` as the file under /proc/sys and its value. */
const sysctlOf = (setting: string): { readonly file: string; readonly value: string } | null => {
  const match = /^([a-z0-9_.]+) = ([0-9]+)$/.exec(setting);
  if (match?.[1] === undefined || match[2] === undefined) return null;
  return { file: match[1].replaceAll(".", "/"), value: match[2] };
};

/**
 * Whether the daemon runs rootless: its containers, privileged or not, cannot change the host's
 * kernel, so setup does not try.
 */
const rootlessDaemon = async (runtime: ServerSetupRuntime, context: string): Promise<boolean> => {
  const info = await runtime.run("docker", [
    "--context",
    context,
    "info",
    "--format",
    "{{json .SecurityOptions}}",
  ]);
  return info.status === 0 && info.stdout.includes("name=rootless");
};

/**
 * Allow them on the Docker host through the socket setup already drives: a short privileged
 * container with the host's /etc/sysctl.d and /proc/sys mounted writes the setting where it holds
 * across a restart and applies it now. The file carries setup's marker and the setting it replaced
 * (`hostUserNamespacesSysctlLines`), so `mend uninstall` can remove it and put the kernel back.
 * Null when it ran; otherwise what stopped it.
 */
const allowHostUserNamespaces = async (
  runtime: ServerSetupRuntime,
  context: string,
  setting: string,
): Promise<string | null> => {
  const sysctl = sysctlOf(setting);
  if (sysctl === null) return `setup does not know how to apply "${setting}"`;
  const written = await runtime.run("docker", [
    "--context",
    context,
    "run",
    "--rm",
    "--privileged",
    "--network",
    "none",
    "--volume",
    "/etc/sysctl.d:/host/sysctl.d",
    "--volume",
    "/proc/sys:/host/proc-sys",
    "--entrypoint",
    "sh",
    HOST_HELPER_IMAGE,
    "-c",
    // $1 and $2: the /proc/sys file and its value; the rest: the file's lines.
    `file="$1"; value="$2"; shift 2; printf '%s\\n' "$@" > /host/sysctl.d/${path.basename(HOST_USER_NAMESPACE_SYSCTL_FILE)} && printf '%s\\n' "$value" > "/host/proc-sys/$file"`,
    "mend-allow-userns",
    sysctl.file,
    sysctl.value,
    ...hostUserNamespacesSysctlLines(setting),
  ]);
  return written.status === 0 ? null : outputDetail(written);
};

/**
 * Whether this run's server offers no Docker sessions: its runtimes as `validateExposure` resolves
 * them. A Boat session runs in a Boat VM whose image carries its own Docker engine, so the host's
 * user namespaces never stop it; on a server that offers only Boat, setup neither asks about them
 * nor says sessions cannot start.
 */
const noDockerSessions = (options: SetupOptions, saved: ServerConfig | null): boolean =>
  !offeredSessionRuntimes(resolveSessionRuntimes(options, saved)).includes("docker");

/**
 * Before anything is pulled or written: when the Docker host's kernel refuses user namespaces, no
 * Docker session can start, so setup asks to allow them (`--allow-userns` answers for a script), allows
 * them through Docker on a yes, and prints the command on a no. Returns the line to repeat last
 * while they stay refused; null when the host allows them or nothing was observed.
 */
const settleHostUserNamespaces = async (
  runtime: ServerSetupRuntime,
  options: SetupOptions,
  context: string,
): Promise<string | null> => {
  // Suppress helper-image pull chatter during interactive guided prompts; scripts still see pull logs.
  const probeRuntime =
    runtime.prompter !== undefined && !options.yes
      ? { ...runtime, writeLine: () => undefined }
      : runtime;
  const helper = await inspectImage(
    probeRuntime,
    context,
    HOST_HELPER_IMAGE,
    "{{.Id}}",
    options.offline ? "local" : "pull-missing",
  ).catch(() => null);
  if (helper === null || helper.status !== 0) return null;
  const observed = await observeHostUserNamespaces(runtime, context);
  if (observed === null || observed.allowed) return null;
  const fix = hostUserNamespacesFix(observed.setting);
  const who = observed.setting.startsWith("kernel.apparmor_") ? "Ubuntu" : "This server";
  runtime.writeLine("");
  runtime.writeLine(`${who} blocks Docker workspaces by default.`);
  const printFix = (why: string, how = "On the host, run:"): string => {
    runtime.writeLine(`${why} ${how} ${fix}`);
    runtime.writeLine("");
    return userNamespacesReminder(observed.setting, how);
  };
  if (await rootlessDaemon(runtime, context)) {
    return printFix(
      "Docker here runs rootless, so setup cannot update this setting automatically.",
    );
  }
  let allow = options.allowUserns;
  if (allow === undefined && runtime.prompter !== undefined && !options.yes) {
    runtime.writeLine(
      "Allowing them updates a system setting on this server so sessions can run Docker inside workspaces. Running mend uninstall reverses it.",
    );
    const answer = await askYesNo(
      runtime,
      "Allow Docker workspaces on this server?",
      true,
      (given) => !/^n/i.test(given),
    );
    if (answer === null) throw setupError("Stopped before setup changed anything.");
    allow = answer;
  }
  if (allow === false) return printFix("Left as it is (--no-allow-userns or your answer).");
  if (allow !== true) {
    // No one was asked (--yes, or no terminal): the way that stays undoable leads.
    return printFix("Setup updates this setting only when asked.", ALLOW_USERNS_RERUN);
  }
  const stopped = await allowHostUserNamespaces(runtime, context, observed.setting);
  if (stopped !== null) return printFix(`Setup could not apply it through Docker (${stopped}).`);
  const after = await observeHostUserNamespaces(runtime, context);
  if (after === null || !after.allowed) {
    return printFix(
      `Setup wrote ${HOST_USER_NAMESPACE_SYSCTL_FILE}, but Docker workspaces are still blocked.`,
    );
  }
  runtime.writeLine("Docker workspaces are now enabled.");
  runtime.writeLine("");
  return null;
};

const resolveLatestVersion = async (runtime: ServerSetupRuntime): Promise<string> => {
  runtime.writeLine("Resolving the latest Mend server release");
  const response = await runtime.fetchText(LATEST_RELEASE_URL, 15_000);
  if (response.error !== undefined || response.status !== 200) {
    throw setupError(
      `Could not resolve the latest Mend server release: ${response.error ?? `HTTP ${response.status}`}.`,
    );
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(response.body);
  } catch {
    throw setupError(
      "Could not resolve the latest Mend server release: GitHub returned invalid JSON.",
    );
  }
  const fields = ownFields(decoded);
  const tag = fields?.get("tag_name");
  if (typeof tag !== "string") {
    throw setupError("Could not resolve the latest Mend server release: tag_name is missing.");
  }
  const version = parseVersion(tag);
  if (version === "latest") throw setupError("GitHub returned an invalid latest release tag.");
  return version;
};

/** The service names a compose asset declares, sorted; the shape check and the bucket flag read it. */
const composeServiceNames = (body: string): ReadonlyArray<string> => {
  const [, afterServices = ""] = body.split(/^services:\s*$/m);
  const [servicesBlock = ""] = afterServices.split(/^\S/m);
  return [...servicesBlock.matchAll(/^ {2}([0-9A-Za-z_-]+):\s*$/gm)]
    .map((match) => match[1])
    .filter((name) => name !== undefined)
    .toSorted((left, right) => left.localeCompare(right));
};

/** Whether a validated compose asset carries the capture store's bucket. */
const composeBucket = (body: string): "garage" | undefined =>
  composeServiceNames(body).includes("garage") ? "garage" : undefined;

const validateComposeAsset = (body: string): void => {
  const serviceNames = composeServiceNames(body);
  const withGarage = serviceNames.includes("garage");
  // This is the release template contract, not a general YAML parser. Accept only the two
  // explicit external declarations; reject duplicate sections, aliases and extra volume options.
  const volumeSections = body.split(/^volumes:[ \t]*$/m);
  const volumeBlock = (volumeSections[1] ?? "").split(/^\S/m)[0] ?? "";
  const volumeDeclarations = [
    ...volumeBlock.matchAll(/^ {2}([\w-]+):[^\n]*\n((?:(?: {4}[^\n]*|[ \t]*(?:#[^\n]*)?)\n)*)/gm),
  ];
  for (const [name, variable] of [
    ["mend-store", "MEND_STORE_VOLUME_NAME"],
    ["mend-control", "MEND_CONTROL_VOLUME_NAME"],
    ...(withGarage ? [["mend-garage", "MEND_GARAGE_VOLUME_NAME"]] : []),
  ]) {
    const declarations = volumeDeclarations.filter((match) => match[1] === name);
    const properties = (declarations[0]?.[2] ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"));
    if (
      volumeSections.length !== 2 ||
      [...body.matchAll(/^volumes:/gm)].length !== 1 ||
      declarations.length !== 1 ||
      declarations[0]?.[0].split("\n")[0] !== `  ${name}:` ||
      properties.length !== 2 ||
      !properties.includes("external: true") ||
      !properties.includes(`name: \${${variable}:-${name}}`)
    ) {
      throw setupError(
        `Downloaded ${COMPOSE_ASSET} must declare ${name} as external: true with its canonical name. Use release assets with the Docker volume ownership contract.`,
      );
    }
  }
  const requiredFragments = [
    "name: mend",
    "image: postgres:17-alpine",
    "MEND_IMAGE_REPOSITORY",
    "MEND_VERSION",
    "DOCKER_SOCKET_PATH",
    ":/var/run/docker.sock",
    "services:",
    "  mend:",
    "  postgres:",
    "mend-store:",
    "mend-control:",
    "mend-config:",
    "mend-ssh:",
    "mend-postgres:",
    "/var/lib/mend/store",
    "/run/sealant/sockets",
    // The capture store's bucket (a release since the capture store); an older release's asset
    // has none and is still a valid v2 bundle.
    ...(withGarage
      ? [
          `image: ${GARAGE_IMAGE}`,
          "  garage:",
          "mend-garage:",
          "MEND_GARAGE_RPC_SECRET",
          "MEND_GARAGE_ADMIN_TOKEN",
          "MEND_GARAGE_KEY_ID",
          "MEND_GARAGE_KEY_SECRET",
          "MEND_BLOB_STORE",
          "MEND_SESSION_ENDPOINT_URL",
        ]
      : []),
  ];
  if (
    requiredFragments.some((fragment) => !body.includes(fragment)) ||
    (serviceNames.join(",") !== "mend,postgres" &&
      serviceNames.join(",") !== "garage,mend,postgres")
  ) {
    throw setupError(`Downloaded ${COMPOSE_ASSET} does not implement ${ASSET_CONTRACT}.`);
  }
};

const validatePostgresAsset = (body: string): void => {
  if (
    !body.startsWith("#!/bin/sh") ||
    !body.includes("MEND_DB_PASSWORD") ||
    !body.includes("SEALANT_DB_PASSWORD") ||
    !body.includes("CREATE ROLE mend") ||
    !body.includes("CREATE ROLE sealant") ||
    !body.includes("CREATE DATABASE mend") ||
    !body.includes("sealant_control_plane")
  ) {
    throw setupError(`Downloaded ${POSTGRES_INIT_ASSET} does not implement ${ASSET_CONTRACT}.`);
  }
};

const downloadAsset = async (
  runtime: ServerSetupRuntime,
  version: string,
  name: string,
): Promise<string> => {
  const url = `${RELEASE_BASE}/v${version}/${name}`;
  const response = await runtime.fetchText(url, 30_000);
  if (response.error !== undefined || response.status !== 200) {
    throw setupError(
      `Could not download ${name} for Mend ${version}: ${response.error ?? `HTTP ${response.status}`}.`,
    );
  }
  return response.body;
};

const renderIdentity = (secrets: ServerSecrets): string =>
  [
    `MEND_POSTGRES_ADMIN_PASSWORD=${secrets.postgresAdminPassword}`,
    `MEND_DB_PASSWORD=${secrets.mendDatabasePassword}`,
    `SEALANT_DB_PASSWORD=${secrets.sealantDatabasePassword}`,
    ...(secrets.queuePassword === undefined
      ? []
      : [`MEND_RABBITMQ_PASSWORD=${secrets.queuePassword}`]),
    `BETTER_AUTH_SECRET=${secrets.betterAuthSecret}`,
    `SEALANT_CREDENTIALS_KEY=${secrets.sealantCredentialsKey}`,
    `SEALANT_SERVICE_KEY=${secrets.sealantServiceKey}`,
    `WORKSPACE_SSH_GATEWAY_TOKEN=${secrets.workspaceSshGatewayToken}`,
    "",
  ].join("\n");

/**
 * The Garage values a generation's compose reads, derived from the identity at render time
 * (setup-contract "derivedSecrets"): the identity file anchors Docker volume ownership byte for
 * byte, so the bucket's arrival must not change it, and an upgrade across the capture store must
 * reproduce the same values from the same identity. HMAC-SHA256 under distinct labels.
 */
const garageSecrets = (secrets: ServerSecrets) => {
  const derive = (label: string): string =>
    createHmac("sha256", Buffer.from(secrets.betterAuthSecret, "hex")).update(label).digest("hex");
  return {
    rpcSecret: derive("mend-garage-rpc-secret"),
    adminToken: derive("mend-garage-admin-token"),
    keyId: `GK${derive("mend-garage-key-id").slice(0, 24)}`,
    keySecret: derive("mend-garage-key-secret"),
  };
};

const renderGarage = (secrets: ServerSecrets, config: ServerConfig): ReadonlyArray<string> => {
  if (config.bucket !== "garage") return [];
  const garage = garageSecrets(secrets);
  return [
    `MEND_GARAGE_RPC_SECRET=${garage.rpcSecret}`,
    `MEND_GARAGE_ADMIN_TOKEN=${garage.adminToken}`,
    `MEND_GARAGE_KEY_ID=${garage.keyId}`,
    `MEND_GARAGE_KEY_SECRET=${garage.keySecret}`,
    "MEND_GARAGE_VOLUME_NAME=mend-garage",
  ];
};

/** Postgres's volume as Compose names it: the bundle's `mend-postgres` in project `mend`. */
const POSTGRES_VOLUME = "mend_mend-postgres";

/** The volumes a generation owns: the Garage volume only where its bundle carries Garage. */
const namespaceOf = (config: ServerConfig): ServerDockerNamespace =>
  config.bucket === "garage" ? MEND_DOCKER_NAMESPACE_WITH_GARAGE : MEND_DOCKER_NAMESPACE;

/** An address as Compose's `ports` needs it: IPv6 in brackets. */
const composeHost = (address: string): string =>
  net.isIP(address) === 6 ? `[${address}]` : address;

const renderSecrets = (secrets: ServerSecrets, config: ServerConfig): string => {
  const sshHost = parseUrl(config.appUrl, "Server config appUrl").hostname.replace(/^\[|\]$/g, "");
  const composeBind = composeHost(config.bind);
  return [
    `MEND_VERSION=${config.serverVersion}`,
    "MEND_IMAGE_REPOSITORY=ghcr.io/sealant-sh/mend",
    ...renderIdentity(secrets).trimEnd().split("\n"),
    `APP_URL=${config.appUrl}`,
    `MEND_ALLOWED_ORIGINS=${JSON.stringify(config.allowedOrigins)}`,
    `MEND_BIND_HOST=${composeBind}`,
    ...(config.sshBind === undefined ? [] : [`MEND_SSH_BIND_HOST=${composeHost(config.sshBind)}`]),
    `MEND_PORT=${config.appPort}`,
    `MEND_SSH_PORT=${config.sshPort}`,
    ...(config.registryPort === undefined ? [] : [`MEND_REGISTRY_PORT=${config.registryPort}`]),
    `SEALANT_SSH_HOST=${sshHost}`,
    // The edge's host and the posture (server-edge.ts): compose.edge.yaml and
    // compose.posture.yaml read them from here, and only from here.
    ...postureEnvLines(config),
    ...remoteEndpointsEnvLines(config.remoteEndpoints, config.edgeHost),
    // Boat's settings and the server's own key, if any (server-boat.ts); compose.boat.yaml hands them to Mend.
    ...boatEnvLines(config.boat, secrets.boatKey, secrets.betterAuthSecret),
    "MEND_STORE_VOLUME_NAME=mend-store",
    "MEND_CONTROL_VOLUME_NAME=mend-control",
    ...renderGarage(secrets, config),
    // The mirrors' size cap and Docker Hub login (server-mirrors.ts); the token reaches only the
    // Docker mirror's container.
    ...mirrorsEnvLines(config.mirrors, secrets.dockerHubToken),
    `DOCKER_SOCKET_PATH=${config.dockerSocket}`,
    "",
  ].join("\n");
};

const storeValue = <T>(result: ServerStoreResult<T>): T => {
  if (result._tag === "error") throw result.error;
  return result.value;
};

/** Parsed active deployment. Credentials remain in private files, not the lifecycle result. */
export interface ServerInstallation {
  readonly config: ServerConfig;
  readonly directory: string;
  /**
   * The edge image this generation's overlay pins, when it has one. Read from the generation, not
   * from this CLI: a newer CLI starting an older generation checks the image that generation runs.
   */
  readonly edgeImage?: string;
  /** The images this generation's mirrors overlay pins, read from the generation like the edge's. */
  readonly mirrorImages?: ReadonlyArray<string>;
  /** Whether its server.env gives the server a Boat key of its own; never the key. */
  readonly serverBoatKey?: boolean;
}

/** The generation's Compose target: its directory, context and the overlays its config declares. */
const composeTarget = (
  installation: ServerInstallation,
): {
  readonly directory: string;
  readonly dockerContext: string;
  readonly overlays: ReadonlyArray<string>;
} => ({
  directory: installation.directory,
  dockerContext: installation.config.dockerContext,
  overlays: composeOverlays(installation.config),
});

/** The image the edge overlay pins; the overlay is not an edge overlay without one. */
const edgeImageOf = (overlay: string): string => {
  const image = /^ {4}image:[ \t]*(caddy:[^\s#]+)[ \t]*$/m.exec(overlay)?.[1];
  if (image === undefined)
    throw setupError("Server generation is corrupt: compose.edge.yaml pins no Caddy image.");
  return image;
};

const checkRemoteEndpointsAsset = (
  config: Pick<ServerConfig, "remoteEndpoints">,
  bucket: "garage" | undefined,
): void => {
  if (config.remoteEndpoints !== undefined && bucket !== "garage")
    throw setupError(
      "Remote workspace endpoints need a Mend build with the Garage capture store. Upgrade Mend before enabling them.",
    );
};

/**
 * The generation's overlays agree with its config: an edge host has the edge overlay and its
 * Caddyfile, a posture has an overlay naming each of its variables, and neither is there otherwise.
 * Content is the generation's own snapshot (an upgrade writes the CLI's current copy), so this reads
 * shape, like the compose asset; remote endpoints use their fixed overlay contract.
 */
const validateOverlays = (
  config: ServerConfig,
  files: ServerGeneration["files"],
  envKeys: ReadonlySet<string>,
): string | undefined => {
  if (
    files.remoteEndpoints !== renderRemoteEndpointsOverlay(config.remoteEndpoints, config.edgeHost)
  )
    throw setupError(
      "Server generation is corrupt: remote workspace endpoints do not match the saved settings.",
    );
  checkRemoteEndpointsAsset(config, config.bucket);
  if (files.workspaceImages !== renderWorkspaceImagesOverlay(config.workspaceImages))
    throw setupError(
      `Server generation is corrupt: ${WORKSPACE_IMAGES_COMPOSE_FILE} does not match the saved workspace image settings.`,
    );
  if (files.workspaceMemory !== renderWorkspaceMemoryOverlay(config.workspaceMemory))
    throw setupError(
      `Server generation is corrupt: ${WORKSPACE_MEMORY_COMPOSE_FILE} does not match the saved workspace memory settings.`,
    );
  if (files.telemetry !== renderTelemetryOverlay(config.telemetry))
    throw setupError(
      `Server generation is corrupt: ${TELEMETRY_COMPOSE_FILE} does not match the saved telemetry settings.`,
    );
  if (files.tailscale !== renderTailscale(config))
    throw setupError(
      "Server generation is corrupt: compose.tailscale.yaml does not match the saved settings.",
    );
  if (files.hostVm !== renderHostVmOverlay(config))
    throw setupError(
      `Server generation is corrupt: ${HOST_VM_COMPOSE_FILE} does not match the saved session runtimes.`,
    );
  if (!isBoatOverlayOf(files.boat, config.boat))
    throw setupError(
      "Server generation is corrupt: compose.boat.yaml does not match the saved Boat settings.",
    );
  if (files.boatImages !== renderBoatImagesOverlay(config.boat))
    throw setupError(
      `Server generation is corrupt: ${BOAT_IMAGES_COMPOSE_FILE} does not match the saved Boat image retention.`,
    );
  if (
    (edgeServedEndpoints(config.remoteEndpoints, config.edgeHost) === undefined) !==
    (files.remoteEndpointsCaddyfile === undefined)
  )
    throw setupError(
      `Server generation is corrupt: ${REMOTE_ENDPOINTS_CADDYFILE_NAME} does not match the saved remote workspace endpoints.`,
    );
  if (config.remoteEndpoints !== undefined) {
    for (const line of remoteEndpointsEnvLines(config.remoteEndpoints, config.edgeHost)) {
      const key = line.split("=")[0] ?? "";
      if (!envKeys.has(key))
        throw setupError(`Server generation is corrupt: ${key} is missing from server.env.`);
    }
  }
  // The posture variables the generation's server.env carries: an older CLI wrote fewer
  // (validateServerEnv), and its overlay hands Mend those.
  const posture = postureEnvironment(config)
    .map(([key]) => key)
    .filter((key) => envKeys.has(key));
  if ((posture.length === 0) !== (files.posture === undefined)) {
    throw setupError(
      "Server generation is corrupt: compose.posture.yaml does not match the persisted server config.",
    );
  }
  for (const key of posture) {
    if (!(files.posture ?? "").includes(`      ${key}: \${${key}`)) {
      throw setupError(
        `Server generation is corrupt: compose.posture.yaml does not hand ${key} to Mend.`,
      );
    }
  }
  if ((config.t3GatewayPort === undefined) !== (files.t3Gateway === undefined)) {
    throw setupError(
      "Server generation is corrupt: compose.t3.yaml does not match the persisted server config.",
    );
  }
  // A generation from before the gateway followed the web port publishes it on 127.0.0.1.
  if (
    files.t3Gateway !== undefined &&
    (!files.t3Gateway.includes('MEND_T3_GATEWAY_ENABLED: "true"') ||
      !(
        files.t3Gateway.includes('"${MEND_T3_GATEWAY_BIND_HOST') ||
        files.t3Gateway.includes('"127.0.0.1:${MEND_T3_GATEWAY_PORT')
      ))
  ) {
    throw setupError("Server generation is corrupt: compose.t3.yaml is not the gateway overlay.");
  }
  if (!previewFilesMatch(config.preview, files)) {
    throw setupError(
      `Server generation is corrupt: ${PREVIEW_COMPOSE_FILE}, ${PREVIEW_CADDYFILE_NAME} and the certificate copies do not match the persisted server config.`,
    );
  }
  const servedByEdge = t3GatewayPlacement(config)?.edgeHost !== undefined;
  if (
    servedByEdge !== (files.t3Caddyfile !== undefined) ||
    (servedByEdge && !(files.t3Gateway ?? "").includes(T3_GATEWAY_CADDY_SITE))
  ) {
    throw setupError(
      `Server generation is corrupt: ${T3_GATEWAY_CADDYFILE_NAME} does not match the persisted server config.`,
    );
  }
  if (
    (config.edgeHost === undefined) !== (files.edge === undefined) ||
    (config.edgeHost === undefined) !== (files.caddyfile === undefined)
  ) {
    throw setupError(
      "Server generation is corrupt: compose.edge.yaml and Caddyfile do not match the persisted server config.",
    );
  }
  if (files.edge === undefined || files.caddyfile === undefined) return undefined;
  if (
    !files.edge.includes("\n  edge:") ||
    !files.edge.includes("MEND_EDGE_HOST") ||
    !files.edge.includes("./Caddyfile:/etc/caddy/Caddyfile")
  ) {
    throw setupError("Server generation is corrupt: compose.edge.yaml is not the edge overlay.");
  }
  if (
    !files.caddyfile.includes("{$MEND_EDGE_HOST}") ||
    !files.caddyfile.includes("reverse_proxy mend:3105")
  ) {
    throw setupError(
      "Server generation is corrupt: the Caddyfile does not route the edge host to Mend.",
    );
  }
  return edgeImageOf(files.edge);
};

/**
 * The generation's mirror files agree with its config: the overlay names each mirror it runs and
 * Mend's addresses for them, the npm mirror has its nginx configuration, and a Docker Hub login has
 * both its user name and its token in `server.env`. Returns the images the overlay pins.
 */
const validateMirrors = (
  config: ServerConfig,
  secrets: ServerSecrets,
  files: ServerGeneration["files"],
): ReadonlyArray<string> => {
  const mirrors = config.mirrors;
  if (runsMirrors(mirrors) !== (files.mirrors !== undefined)) {
    throw setupError(
      `Server generation is corrupt: ${MIRRORS_COMPOSE_FILE} does not match the persisted server config.`,
    );
  }
  if ((mirrors !== undefined && mirrors.npm !== null) !== (files.npmMirrorConf !== undefined)) {
    throw setupError(
      `Server generation is corrupt: ${NPM_MIRROR_CONF_NAME} does not match the persisted server config.`,
    );
  }
  if (
    (dockerMirrorLogin(mirrors?.docker ?? null) === undefined) !==
    (secrets.dockerHubToken === undefined)
  ) {
    throw setupError(
      "Server secrets are corrupt: a Docker Hub login needs both MEND_DOCKER_HUB_USERNAME and MEND_DOCKER_HUB_TOKEN.",
    );
  }
  if (files.mirrors === undefined) return [];
  for (const service of mirrorServices(mirrors)) {
    if (!files.mirrors.includes(`\n  ${service}:\n`))
      throw setupError(
        `Server generation is corrupt: ${MIRRORS_COMPOSE_FILE} does not run the ${service} its config declares.`,
      );
  }
  if (
    (mirrors !== undefined && mirrors.docker !== null) !==
    (files.dockerMirrorGuard !== undefined)
  ) {
    throw setupError(
      `Server generation is corrupt: ${DOCKER_MIRROR_GUARD_NAME} does not match the persisted server config.`,
    );
  }
  if (
    files.dockerMirrorGuard !== undefined &&
    !files.dockerMirrorGuard.includes("registry serve /etc/distribution/config.yml")
  )
    throw setupError(
      `Server generation is corrupt: ${DOCKER_MIRROR_GUARD_NAME} is not the Docker mirror's guard.`,
    );
  if (files.npmMirrorConf !== undefined && !files.npmMirrorConf.includes("proxy_cache npm;"))
    throw setupError(
      `Server generation is corrupt: ${NPM_MIRROR_CONF_NAME} is not the npm mirror's configuration.`,
    );
  return mirrorImagesOf(files.mirrors);
};

/**
 * The lines every `server.env` has carried since the first one. A generation lacking one of these,
 * or a secret line (`secretEnvKey`: Garage's, derived from the identity, and the Docker Hub login;
 * `parseSecrets` requires the identity's), is damaged, whichever CLI wrote it.
 */
const FOUNDING_ENV_KEYS: ReadonlySet<string> = new Set([
  "MEND_VERSION",
  "MEND_IMAGE_REPOSITORY",
  "APP_URL",
  "MEND_ALLOWED_ORIGINS",
  "MEND_BIND_HOST",
  "MEND_PORT",
  "MEND_SSH_PORT",
  "MEND_REGISTRY_PORT",
  "SEALANT_SSH_HOST",
  "MEND_STORE_VOLUME_NAME",
  "MEND_CONTROL_VOLUME_NAME",
  "DOCKER_SOCKET_PATH",
]);
const secretEnvKey = (key: string): boolean =>
  key.startsWith("MEND_GARAGE_") ||
  key.startsWith("MEND_DOCKER_HUB_") ||
  key.startsWith("SEALANT_BOAT_");

/**
 * `server.env` agrees with the config and identity beside it. This CLI renders the file from the
 * two, and an older CLI rendered fewer lines from the same config: a line added since (the
 * gateway's published address, say) is missing from a generation it wrote, and the generation
 * reads as that CLI left it. An upgrade renders the next one from the config and identity, with
 * the new lines at what the config says. Refused: a line no render of this config carries, a value
 * other than the one this config and identity render (a secret that is not the identity's, a
 * changed address), and a missing founding or secret line. Returns the keys the file carries.
 */
const validateServerEnv = (
  env: string,
  secrets: ServerSecrets,
  config: ServerConfig,
): ReadonlySet<string> => {
  const rendered = envFields(renderSecrets(secrets, config));
  const written = envFields(env);
  for (const [key, value] of written) {
    const expected = rendered.get(key);
    if (expected === undefined)
      throw setupError(
        `Server secrets are corrupt: server.env has ${key}, which the persisted server config does not account for.`,
      );
    if (value !== expected)
      throw setupError(
        `Server secrets are corrupt: ${key} in server.env does not match the persisted server config and identity.`,
      );
  }
  for (const key of rendered.keys()) {
    if (!written.has(key) && (FOUNDING_ENV_KEYS.has(key) || secretEnvKey(key)))
      throw setupError(`Server secrets are corrupt: ${key} is missing from server.env.`);
  }
  return new Set(written.keys());
};

/** Read and validate a complete active generation while holding the lifecycle lock. */
export const readServerInstallation = (
  store: ServerStore,
): ServerStoreResult<ServerInstallation | null> => {
  try {
    const generation = storeValue(store.readActive());
    if (generation === null) return { _tag: "ok", value: null };
    const config = parseServerConfig(generation.files.config);
    const secrets = parseSecrets(generation.files.env);
    if (generation.files.identity !== renderIdentity(secrets)) {
      throw setupError(
        "Server secrets are corrupt: server.env does not match the persisted server config and identity.",
      );
    }
    if (config.boat === undefined && secrets.boatKey !== undefined)
      throw setupError(
        "Server secrets are corrupt: server.env has SEALANT_BOAT_API_KEY and Boat is not set up.",
      );
    const envKeys = validateServerEnv(generation.files.env, secrets, config);
    validateComposeAsset(generation.files.compose);
    validatePostgresAsset(generation.files.postgresInit);
    const edgeImage = validateOverlays(config, generation.files, envKeys);
    const mirrorImages = validateMirrors(config, secrets, generation.files);
    return {
      _tag: "ok",
      value: {
        config,
        directory: generation.directory,
        ...(edgeImage === undefined ? {} : { edgeImage }),
        ...(mirrorImages.length === 0 ? {} : { mirrorImages }),
        ...(secrets.boatKey === undefined ? {} : { serverBoatKey: true }),
      },
    };
  } catch (cause) {
    return {
      _tag: "error",
      error: new ServerStoreError(
        cause instanceof Error ? cause.message : "Could not read server installation.",
      ),
    };
  }
};

/** The active generation as `mend doctor --bundle` reports it: config, compose, `.env` KEYS only. */
export interface ServerInstallationFacts {
  readonly directory: string;
  readonly config: ServerConfig;
  readonly compose: string;
  /** The generation's overlays beside compose.yaml, by file name; none carries a value. */
  readonly overlays: ReadonlyArray<{ readonly name: string; readonly content: string }>;
  readonly envKeys: ReadonlyArray<string>;
}

/** The KEY of every `KEY=value` line; comments and blanks are not keys. */
export const envKeyNames = (env: string): ReadonlyArray<string> =>
  env.split("\n").flatMap((line) => {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=/.exec(line);
    return match?.[1] === undefined ? [] : [match[1]];
  });

/** The Mend server `mend server setup` installed on this machine, as `mend doctor` reads it. */
export interface LocalServer {
  readonly url: string;
  readonly dockerContext: string;
  readonly version: string;
  /** What its `/api/health` reports as `instance` (`instanceIdOf`). */
  readonly instance: string;
}

/** The server installed here, or null when there is none; a busy lock or a missing store throws. */
export const readLocalServer = async (configDir: string): Promise<LocalServer | null> => {
  const result = await withServerStore(
    configDir,
    async (store) => {
      const installation = storeValue(readServerInstallation(store));
      const identity = storeValue(store.readIdentity());
      if (installation === null || identity === null) return null;
      return {
        url: installation.config.appUrl,
        dockerContext: installation.config.dockerContext,
        version: installation.config.serverVersion,
        instance: instanceIdOf(parseSecrets(identity).betterAuthSecret),
      };
    },
    { create: false },
  );
  if (result._tag === "error") throw result.error;
  return result.value;
};

/**
 * Read the active generation under the same lock every lifecycle command holds, then let go: the
 * bundle's Docker reads run unlocked. Null when this machine has a store but no active
 * generation; a missing store or a busy lock throws with the store's own words.
 */
export const readServerInstallationFacts = async (
  configDir: string,
): Promise<ServerInstallationFacts | null> => {
  const result = await withServerStore(
    configDir,
    async (store) => {
      const installation = storeValue(readServerInstallation(store));
      if (installation === null) return null;
      const generation = storeValue(store.readActive());
      if (generation === null) return null;
      return {
        directory: installation.directory,
        config: installation.config,
        compose: generation.files.compose,
        overlays: [
          ...(generation.files.tailscale === undefined
            ? []
            : [{ name: TAILSCALE_COMPOSE_FILE, content: generation.files.tailscale }]),
          ...(generation.files.edge === undefined
            ? []
            : [{ name: "compose.edge.yaml", content: generation.files.edge }]),
          ...(generation.files.caddyfile === undefined
            ? []
            : [{ name: "Caddyfile", content: generation.files.caddyfile }]),
          ...(generation.files.posture === undefined
            ? []
            : [{ name: "compose.posture.yaml", content: generation.files.posture }]),
          ...(generation.files.mirrors === undefined
            ? []
            : [{ name: MIRRORS_COMPOSE_FILE, content: generation.files.mirrors }]),
          ...(generation.files.workspaceImages === undefined
            ? []
            : [{ name: WORKSPACE_IMAGES_COMPOSE_FILE, content: generation.files.workspaceImages }]),
          ...(generation.files.workspaceMemory === undefined
            ? []
            : [{ name: WORKSPACE_MEMORY_COMPOSE_FILE, content: generation.files.workspaceMemory }]),
          ...(generation.files.telemetry === undefined
            ? []
            : [{ name: TELEMETRY_COMPOSE_FILE, content: generation.files.telemetry }]),
          ...(generation.files.hostVm === undefined
            ? []
            : [{ name: HOST_VM_COMPOSE_FILE, content: generation.files.hostVm }]),
          ...(generation.files.npmMirrorConf === undefined
            ? []
            : [{ name: NPM_MIRROR_CONF_NAME, content: generation.files.npmMirrorConf }]),
          ...(generation.files.dockerMirrorGuard === undefined
            ? []
            : [{ name: DOCKER_MIRROR_GUARD_NAME, content: generation.files.dockerMirrorGuard }]),
          ...(generation.files.t3Gateway === undefined
            ? []
            : [{ name: "compose.t3.yaml", content: generation.files.t3Gateway }]),
          ...(generation.files.t3Caddyfile === undefined
            ? []
            : [{ name: T3_GATEWAY_CADDYFILE_NAME, content: generation.files.t3Caddyfile }]),
          ...(generation.files.preview === undefined
            ? []
            : [{ name: PREVIEW_COMPOSE_FILE, content: generation.files.preview }]),
          ...(generation.files.previewCaddyfile === undefined
            ? []
            : [{ name: PREVIEW_CADDYFILE_NAME, content: generation.files.previewCaddyfile }]),
          ...(generation.files.remoteEndpoints === undefined
            ? []
            : [{ name: REMOTE_ENDPOINTS_COMPOSE_FILE, content: generation.files.remoteEndpoints }]),
          ...(generation.files.remoteEndpointsCaddyfile === undefined
            ? []
            : [
                {
                  name: REMOTE_ENDPOINTS_CADDYFILE_NAME,
                  content: generation.files.remoteEndpointsCaddyfile,
                },
              ]),
          ...(generation.files.boat === undefined
            ? []
            : [{ name: BOAT_COMPOSE_FILE, content: generation.files.boat }]),
          ...(generation.files.boatImages === undefined
            ? []
            : [{ name: BOAT_IMAGES_COMPOSE_FILE, content: generation.files.boatImages }]),
        ],
        envKeys: envKeyNames(generation.files.env),
      };
    },
    { create: false },
  );
  if (result._tag === "error") throw result.error;
  return result.value;
};

/**
 * The preview files a generation holds for its config: the domain mode's overlay, edge site and
 * certificate copies; only an overlay for an external proxy or Tailscale; nothing when previews are off.
 */
const previewFilesMatch = (
  preview: ServerPreview | undefined,
  files: ServerGeneration["files"],
): boolean => {
  const edgeFiles = [files.previewCaddyfile, files.previewCertificate, files.previewKey];
  switch (preview?.mode) {
    case undefined:
      return files.preview === undefined && edgeFiles.every((file) => file === undefined);
    case "domain": {
      const hasCertFiles = preview.certificate !== undefined && preview.key !== undefined;
      return (
        files.preview?.includes(PREVIEW_CADDY_SITE) === true &&
        files.previewCaddyfile !== undefined &&
        (hasCertFiles
          ? files.previewCertificate !== undefined && files.previewKey !== undefined
          : files.previewCertificate === undefined && files.previewKey === undefined)
      );
    }
    case "external":
    case "tailnet":
      return (
        files.preview?.includes(
          preview.mode === "external" ? "MEND_PREVIEW_DOMAIN" : "MEND_PREVIEW_TAILNET_HOSTNAME",
        ) === true &&
        !files.preview.includes(PREVIEW_CADDY_SITE) &&
        edgeFiles.every((file) => file === undefined)
      );
  }
};

/** The preview files a generation is written with, from its config and the copied pair. */
const renderPreviewFiles = (
  config: ServerConfig,
  pem: PreviewPem | undefined,
): Pick<ServerFiles, "preview" | "previewCaddyfile" | "previewCertificate" | "previewKey"> => {
  const preview = renderPreviewOverlay(config);
  switch (config.preview?.mode) {
    case undefined:
      return {};
    case "domain":
      if (preview === undefined) return {};
      if (config.preview.certificate !== undefined && config.preview.key !== undefined) {
        return pem === undefined
          ? {}
          : {
              preview,
              previewCaddyfile: previewCaddyfileOf(config.preview),
              previewCertificate: pem.certificate,
              previewKey: pem.key,
            };
      }
      return {
        preview,
        previewCaddyfile: PREVIEW_ON_DEMAND_CADDYFILE,
      };
    case "external":
    case "tailnet":
      return preview === undefined ? {} : { preview };
  }
};

/**
 * Every file of a generation, from one config: the release assets, `server.env`, and the overlays
 * the config declares. Setup and upgrade both render through here, so whatever a config carries
 * (the edge, the posture, the mirrors) reaches every generation written from it.
 */
const generationFiles = (
  config: ServerConfig,
  secrets: ServerSecrets,
  assets: { readonly compose: string; readonly postgresInit: string },
  previewPem: PreviewPem | undefined,
  identity: string = renderIdentity(secrets),
): ServerFiles => {
  const posture = renderPostureOverlay(config);
  const mirrors = renderMirrorsOverlay(config.mirrors);
  const workspaceImages = renderWorkspaceImagesOverlay(config.workspaceImages);
  const workspaceMemory = renderWorkspaceMemoryOverlay(config.workspaceMemory);
  const telemetry = renderTelemetryOverlay(config.telemetry);
  const hostVm = renderHostVmOverlay(config);
  const tailscale = renderTailscale(config);
  const t3Gateway = renderT3GatewayOverlay(config);
  const remoteEndpoints = renderRemoteEndpointsOverlay(config.remoteEndpoints, config.edgeHost);
  const remoteEndpointsCaddyfile =
    edgeServedEndpoints(config.remoteEndpoints, config.edgeHost) === undefined
      ? undefined
      : REMOTE_ENDPOINTS_CADDYFILE;
  const boat = renderBoatOverlay(config.boat);
  const boatImages = renderBoatImagesOverlay(config.boat);
  const t3Caddyfile =
    t3GatewayPlacement(config)?.edgeHost === undefined ? undefined : T3_GATEWAY_CADDYFILE;
  return {
    identity,
    config: `${JSON.stringify(config, null, 2)}\n`,
    env: renderSecrets(secrets, config),
    ...assets,
    ...(posture === undefined ? {} : { posture }),
    ...(tailscale === undefined ? {} : { tailscale }),
    ...(t3Gateway === undefined ? {} : { t3Gateway }),
    ...(remoteEndpoints === undefined ? {} : { remoteEndpoints }),
    ...(remoteEndpointsCaddyfile === undefined ? {} : { remoteEndpointsCaddyfile }),
    ...(boat === undefined ? {} : { boat }),
    ...(boatImages === undefined ? {} : { boatImages }),
    ...(t3Caddyfile === undefined ? {} : { t3Caddyfile }),
    ...renderPreviewFiles(config, previewPem),
    ...(config.edgeHost === undefined
      ? {}
      : { edge: EDGE_COMPOSE_OVERLAY, caddyfile: EDGE_CADDYFILE }),
    ...(mirrors === undefined ? {} : { mirrors }),
    ...(workspaceImages === undefined ? {} : { workspaceImages }),
    ...(workspaceMemory === undefined ? {} : { workspaceMemory }),
    ...(telemetry === undefined ? {} : { telemetry }),
    ...(hostVm === undefined ? {} : { hostVm }),
    ...(config.mirrors === undefined || config.mirrors.npm === null
      ? {}
      : { npmMirrorConf: NPM_MIRROR_CONF }),
    ...(config.mirrors === undefined || config.mirrors.docker === null
      ? {}
      : { dockerMirrorGuard: DOCKER_MIRROR_GUARD }),
  };
};

const persistSetup = (
  store: ServerStore,
  config: ServerConfig,
  secrets: ServerSecrets,
  assets: { readonly compose: string; readonly postgresInit: string },
  previewPem: PreviewPem | undefined,
): ServerGeneration =>
  storeValue(store.prepare(generationFiles(config, secrets, assets, previewPem)));

const validateEdge = async (
  runtime: ServerSetupRuntime,
  installation: ServerInstallation,
): Promise<void> => {
  const validated = await runtime.run(
    "docker",
    serverComposeArgs(composeTarget(installation), [
      "run",
      "--rm",
      "--no-deps",
      "-T",
      "edge",
      "caddy",
      "validate",
      "--config",
      "/etc/caddy/Caddyfile",
      "--adapter",
      "caddyfile",
    ]),
    { timeoutMs: serverProcessDeadlines.startup },
  );
  if (validated.status === 0) return;
  const said = `${validated.stderr}\n${validated.stdout}`
    .split("\n")
    .map((line) => line.trim())
    .findLast((line) => line.startsWith("Error:"));
  throw setupError(
    `The edge's Caddy could not load this configuration, so nothing changed: ${said ?? "caddy validate failed"}. With previews on, the edge reads setup's copies of the certificate and key as root with every capability dropped.`,
  );
};

/**
 * Where this machine reads Mend's health: the advertised origin, or, behind the edge, Mend's own
 * port on loopback. The edge's name resolves to a public address that may not route back to this
 * host, and what the probe asks is whether the Mend container answers with the pinned version.
 */
/**
 * HTTPS in front of a loopback bind (the edge, tailscale serve, the operator's own proxy) is
 * checked at Mend's own port: whether the front answers from this machine says nothing of Mend.
 */
const servedInFront = (config: ServerConfig): boolean =>
  config.edgeHost !== undefined ||
  (isLoopbackBind(config.bind) && !isLoopbackHost(new URL(config.appUrl).hostname));

const healthOrigin = (config: ServerConfig): string => {
  if (!servedInFront(config)) return config.appUrl;
  const host = net.isIP(config.bind) === 6 ? `[${config.bind}]` : config.bind;
  return `http://${host}:${config.appPort}`;
};

/** What setup and start say once health answered: where it answered, and what serves it. */
const reachableLine = (config: ServerConfig): string =>
  !servedInFront(config)
    ? `Mend ${config.serverVersion} is reachable at ${config.appUrl}`
    : config.edgeHost !== undefined
      ? `Mend ${config.serverVersion} answers at ${healthOrigin(config)} on this machine · the edge is set up for ${config.appUrl}`
      : `Mend ${config.serverVersion} answers at ${healthOrigin(config)} on this machine · people reach it at ${config.appUrl} through the HTTPS in front of it`;

/** How long setup watches for the gateway after Mend answered: it starts once Mend is ready. */
const T3_GATEWAY_OBSERVE_ATTEMPTS = 15;

/**
 * Where the gateway's edge origin resolves from this machine, beside the edge's own name: Caddy
 * gets a certificate for it, and T3 Code reaches it, only once its DNS points where the edge's
 * does. An observation, never a refusal. Null when the edge does not serve the gateway.
 */
const t3GatewayOriginLine = async (
  runtime: ServerSetupRuntime,
  config: ServerConfig,
): Promise<string | null> => {
  const edgeHost = config.edgeHost;
  const host = edgeHost === undefined ? undefined : config.t3GatewayOrigin;
  if (edgeHost === undefined || host === undefined || runtime.lookupHost === undefined) return null;
  const [origin, edge] = await Promise.all([
    runtime.lookupHost(host),
    runtime.lookupHost(edgeHost),
  ]);
  if (origin === null || origin.length === 0)
    return `Observed: ${host} does not resolve from this machine. Caddy cannot get its certificate, and T3 Code cannot reach it, until its DNS points where ${edgeHost} does.`;
  const edgeAddresses = edge ?? [];
  return origin.every((address) => edgeAddresses.includes(address))
    ? `Observed: ${host} resolves to ${origin.join(", ")}, as ${edgeHost} does.`
    : `Observed: ${host} resolves to ${origin.join(", ")}, and ${edgeHost} to ${edgeAddresses.length === 0 ? "nothing" : edgeAddresses.join(", ")}. Caddy gets a certificate for ${host} once it points where ${edgeHost} does.`;
};

/** Where the gateway is reached, as setup and status say it after what they observed. */
const t3GatewayReachLine = (placement: T3GatewayPlacement, appUrl: string): string => {
  const published = publishedAddress(placement.bind, placement.port);
  if (placement.edgeHost !== undefined)
    return `Its port is published on ${published} only; the edge serves it at ${placement.url} once ${placement.edgeHost} resolves to this machine and Caddy holds its certificate. In T3 Code, add a Remote link to ${placement.url} and pair with a code from mend pair.`;
  if (placement.proxy)
    return `Its port is published on ${published}. Run mend pair from the device using T3 Code to check your proxy at ${placement.url}.`;
  if (t3GatewayBeyondMachine(placement))
    return `It is published on ${published}, where Mend's web port is: T3 Code on a machine that reaches Mend reaches it too, with no tunnel. In T3 Code, add a Remote link to ${placement.url} and pair with a code from mend pair.`;
  // HTTPS run on this machine in front of Mend's port reaches Mend alone: the gateway needs its
  // own forward, on a port of its own, since a T3 Code client uses a server's root path.
  const appHost = new URL(appUrl).hostname;
  if (appHost.endsWith(".ts.net"))
    return `It is published on ${published} only, as Mend's web port is, and tailscale serve in front of Mend does not reach it. T3 Code on this machine uses ${placement.url}. For T3 Code on your other devices, serve it the same way on a port of its own, tailscale serve --bg --https=${placement.port} ${placement.url}, and add https://${appHost}:${placement.port} as the Remote link. Pair with a code from mend pair.`;
  if (!isLoopbackHost(appHost))
    return `It is published on ${published} only, as Mend's web port is, and the HTTPS in front of Mend does not reach it. T3 Code on this machine uses ${placement.url}. For T3 Code on your other devices, have that HTTPS serve a name of its own, such as https://t3.${appHost}, to ${placement.url} (a port of its own, https://${appHost}:${placement.port}, works too), and add that as the Remote link. Pair with a code from mend pair.`;
  return `It is published on ${published} only, as Mend's web port is. In T3 Code on this machine, add a Remote link to ${placement.url} and pair with a code from mend pair.`;
};

/**
 * Whether the t3code gateway answers on its published port, from this machine, within about 30 s
 * of Mend answering (review 644-1): what was observed, never that it listens because it was
 * asked to. Its absence never fails setup; Mend runs without it.
 */
const observeT3Gateway = async (
  runtime: ServerSetupRuntime,
  placement: T3GatewayPlacement,
  appUrl: string,
): Promise<string> => {
  const url = `${placement.probeUrl}/.well-known/t3/environment`;
  const at = new URL(placement.probeUrl).host;
  for (let attempt = 0; attempt < T3_GATEWAY_OBSERVE_ATTEMPTS; attempt += 1) {
    const response = await runtime.fetchText(url, 2_000);
    if (response.error === undefined && response.status === 200) {
      return `The t3code gateway answered at ${at}, observed from this machine. ${t3GatewayReachLine(placement, appUrl)}`;
    }
    if (attempt < T3_GATEWAY_OBSERVE_ATTEMPTS - 1) await runtime.sleep(2_000);
  }
  return `The t3code gateway did not answer at ${at} from this machine within about a minute. Mend runs without it; mend server logs shows what it said, and mend server status looks again.`;
};

/**
 * The id `/api/health` reports for one install: an HMAC of its Better Auth secret under a fixed
 * label, so two Mends of one version (Docker Desktop's and OrbStack's on one Mac) are told apart
 * while the secret stays where it is. The API derives it the same way (apps/api, health route).
 */
export const instanceIdOf = (betterAuthSecret: string): string =>
  createHmac("sha256", betterAuthSecret).update("mend instance id").digest("hex").slice(0, 32);

/** What a health request observed: a Mend, with its version and instance when it says them. */
type HealthAnswer =
  | {
      readonly kind: "mend";
      readonly ok: boolean;
      readonly version: string;
      readonly instance: string | undefined;
    }
  | { readonly kind: "other"; readonly failure: string };

const readHealth = (response: FetchOutput): HealthAnswer => {
  if (response.error !== undefined) return { kind: "other", failure: response.error };
  if (response.status < 200 || response.status >= 300)
    return { kind: "other", failure: `HTTP ${response.status}` };
  let fields: ReadonlyMap<string, unknown> | null;
  try {
    fields = ownFields(JSON.parse(response.body));
  } catch {
    return { kind: "other", failure: "health response is not valid JSON" };
  }
  const version = fields?.get("version");
  const instance = fields?.get("instance");
  if (fields === null || typeof version !== "string")
    return { kind: "other", failure: "health response names no Mend version" };
  return {
    kind: "mend",
    ok: fields.get("status") === "ok",
    version,
    instance: typeof instance === "string" ? instance : undefined,
  };
};

/**
 * Whether the answer is this install: the version it pins, and its instance id when the server
 * reports one. A server from before the id is matched on its version alone.
 */
const isThisInstall = (answer: HealthAnswer, version: string, instance: string): boolean =>
  answer.kind === "mend" &&
  answer.ok &&
  answer.version === version &&
  (answer.instance === undefined || answer.instance === instance);

/** An address to connect to for a port published there: loopback for every address. */
const connectHost = (address: string): string =>
  address === "0.0.0.0" ? "127.0.0.1" : address === "::" ? "::1" : address;

/**
 * What holds `address:port` on this machine, in words, or null when it is free. The web port's
 * holder is asked for its health, so another Mend is named with its version; anything else is
 * something else.
 */
const portHolder = async (
  runtime: ServerSetupRuntime,
  address: string,
  port: number,
  what: "web" | "ssh" | "session" | "blob",
): Promise<string | null> => {
  if (runtime.portTaken === undefined || !(await runtime.portTaken(port, address))) return null;
  if (what !== "web") return "something else listens there";
  const host = connectHost(address);
  const answer = readHealth(
    await runtime.fetchText(
      `http://${net.isIPv6(host) ? `[${host}]` : host}:${port}/api/health`,
      2_000,
    ),
  );
  return answer.kind === "mend"
    ? `another Mend, ${answer.version}, answers there`
    : "something else listens there";
};

/**
 * Refuse, before anything changes, to publish Mend's web or SSH port where something already
 * holds it. A port the install publishes now is its own: compose frees it when it recreates Mend.
 */
const refuseTakenPorts = async (
  runtime: ServerSetupRuntime,
  wanted: Pick<ServerConfig, "bind" | "sshBind" | "appPort" | "sshPort" | "remoteEndpoints">,
  existing: ServerConfig | null,
): Promise<void> => {
  const ours = (port: number): boolean =>
    existing !== null &&
    (existing.appPort === port ||
      existing.sshPort === port ||
      existing.remoteEndpoints?.sessionPort === port ||
      existing.remoteEndpoints?.blobPort === port);
  const taken: Array<string> = [];
  const flags: Array<string> = [];
  for (const [what, address, port, flag, name] of [
    ...(wanted.remoteEndpoints === undefined
      ? []
      : [
          [
            "session",
            "127.0.0.1",
            wanted.remoteEndpoints.sessionPort,
            "--session-endpoint-port <n>",
            "the session channel",
          ] as const,
          [
            "blob",
            "127.0.0.1",
            wanted.remoteEndpoints.blobPort,
            "--blob-store-port <n>",
            "the capture bucket",
          ] as const,
        ]),
    ["web", wanted.bind, wanted.appPort, "--port <n>", "Mend's web port"],
    ["ssh", wanted.sshBind ?? wanted.bind, wanted.sshPort, "--ssh-port <n>", "workspace SSH"],
  ] as const) {
    if (ours(port)) continue;
    const holder = await portHolder(runtime, address, port, what);
    if (holder === null) continue;
    taken.push(`${publishedAddress(address, port)}, ${name}, is taken: ${holder}.`);
    flags.push(flag);
  }
  if (taken.length === 0) return;
  throw setupError(
    `${taken.join(" ")} Setup changed nothing. Choose ${flags.length === 1 ? "another port" : "other ports"} with ${flags.join(" ")}, or stop what holds ${flags.length === 1 ? "it" : "them"}, then run mend server setup again.`,
  );
};

const probeHealth = async (
  runtime: ServerSetupRuntime,
  config: ServerConfig,
  instance: string,
): Promise<void> => {
  const healthUrl = `${healthOrigin(config)}/api/health`;
  const expectedVersion = config.serverVersion;
  let lastFailure = "request did not complete";
  let other: HealthAnswer | undefined;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const answer = readHealth(await runtime.fetchText(healthUrl, 2_000));
    if (isThisInstall(answer, expectedVersion, instance)) return;
    other = undefined;
    if (answer.kind === "other") lastFailure = answer.failure;
    else if (answer.ok && answer.instance !== undefined && answer.instance !== instance) {
      other = answer;
      lastFailure = `another Mend install, ${answer.version}, answers there`;
    } else if (answer.ok && answer.version !== expectedVersion) {
      other = answer;
      lastFailure = `Mend ${answer.version} answers there, not ${expectedVersion}`;
    } else lastFailure = `health response must report status ok and version ${expectedVersion}`;
    if (attempt % 10 === 0) runtime.writeLine(`Waiting for ${healthUrl} (${lastFailure})`);
    if (attempt < 29) await runtime.sleep(2_000);
  }
  if (other !== undefined) {
    throw setupError(
      `Mend started, but ${healthUrl} is not the Mend setup just started: ${lastFailure}. When another server holds port ${config.appPort} on this machine (another Docker engine, an older install), Docker cannot publish this one there. Choose another port with --port <n>, or stop what holds it, then run mend server setup again.`,
    );
  }
  throw setupError(
    `Mend started, but ${healthUrl} did not answer successfully (${lastFailure}). Check the Mend container logs in Docker, then retry mend server setup.`,
  );
};

const resolveServerVersion = async (
  runtime: ServerSetupRuntime,
  options: SetupOptions,
  existing: ServerConfig | null,
): Promise<string> => {
  if (existing === null && options.assetsDir !== undefined && options.version === undefined) {
    throw setupError("A fresh --assets-dir setup requires an explicit --version.");
  }
  const requested = options.version ?? existing?.serverVersion ?? runtime.cliVersion;
  if (options.offline && requested === "latest") {
    throw setupError("--offline requires an exact --version, not latest.");
  }
  const version =
    requested === "latest" ? await resolveLatestVersion(runtime) : parseVersion(requested);
  if (version === "latest" || version === "unknown") {
    throw setupError("A fresh setup needs a released CLI version or an explicit --version.");
  }
  return version;
};

const parseDockerSocketPath = (socket: string): string => {
  if (!path.isAbsolute(socket) || /[\r\n$'"#:\\]/.test(socket)) {
    throw setupError(
      "--docker-socket must be an absolute path without line breaks or Compose interpolation characters.",
    );
  }
  return socket;
};

const resolveDockerSocket = (
  runtime: ServerSetupRuntime,
  options: SetupOptions,
  existing: ServerConfig | null,
  selectedContext: {
    readonly name: string;
    readonly endpoint: string;
    readonly operatingSystem: string;
  },
): Pick<ServerConfig, "dockerSocket" | "dockerSocketSource"> => {
  const contextWasReplaced =
    options.context !== undefined &&
    existing !== null &&
    options.context !== existing.dockerContext;
  let endpointSocket: string;
  try {
    endpointSocket = decodeURIComponent(new URL(selectedContext.endpoint).pathname);
  } catch {
    throw setupError(`Docker context "${selectedContext.name}" returned an invalid Unix endpoint.`);
  }
  const override =
    options.dockerSocket ??
    (!contextWasReplaced && existing?.dockerSocketSource === "override"
      ? existing.dockerSocket
      : undefined);
  const detected =
    runtime.platform === "darwin" ||
    selectedContext.operatingSystem === "Docker Desktop" ||
    selectedContext.name === "desktop-linux"
      ? "/var/run/docker.sock"
      : endpointSocket;
  return {
    dockerSocket: parseDockerSocketPath(override ?? detected),
    dockerSocketSource: override === undefined ? "detected" : "override",
  };
};

/**
 * A release's compose asset from before `--ssh-bind` publishes SSH on `--bind` and would ignore
 * `MEND_SSH_BIND_HOST`: refused, rather than a gateway quietly left where the operator moved it from.
 */
const checkSshBindAsset = (
  config: Pick<ServerConfig, "sshBind" | "serverVersion">,
  compose: string,
): void => {
  if (config.sshBind !== undefined && !compose.includes("MEND_SSH_BIND_HOST")) {
    throw setupError(
      `Mend ${config.serverVersion}'s ${COMPOSE_ASSET} publishes workspace SSH on --bind and cannot honour --ssh-bind ${config.sshBind}. Use a release that supports --ssh-bind, or pass --ssh-bind with the --bind address.`,
    );
  }
};

const resolveAssets = async (
  runtime: ServerSetupRuntime,
  serverVersion: string,
  existing: ServerInstallation | null,
  store: ServerStore,
  options: SetupOptions,
): Promise<{ readonly compose: string; readonly postgresInit: string }> => {
  if (options.assetsDir !== undefined) {
    try {
      const [compose, postgresInit] = await Promise.all([
        readFile(path.join(options.assetsDir, COMPOSE_ASSET), "utf8"),
        readFile(path.join(options.assetsDir, POSTGRES_INIT_ASSET), "utf8"),
      ]);
      validateComposeAsset(compose);
      validatePostgresAsset(postgresInit);
      return { compose, postgresInit };
    } catch (cause) {
      if (cause instanceof ServerSetupError) throw cause;
      throw setupError(
        "Could not read release assets from --assets-dir. Supply compose.v2.yaml and postgres-init.sh.",
      );
    }
  }
  if (
    existing?.config.serverVersion === serverVersion &&
    existing.config.assetContract === ASSET_CONTRACT
  ) {
    const generation = storeValue(store.readActive());
    if (generation !== null)
      return { compose: generation.files.compose, postgresInit: generation.files.postgresInit };
  }
  if (options.offline)
    throw setupError("--offline needs --assets-dir or the retained assets for this exact version.");
  runtime.writeLine(`Downloading release assets for Mend ${serverVersion}`);
  const [compose, postgresInit] = await Promise.all([
    downloadAsset(runtime, serverVersion, COMPOSE_ASSET),
    downloadAsset(runtime, serverVersion, POSTGRES_INIT_ASSET),
  ]);
  validateComposeAsset(compose);
  validatePostgresAsset(postgresInit);
  return { compose, postgresInit };
};

const inspectImage = async (
  runtime: ServerSetupRuntime,
  context: string,
  image: string,
  format: string,
  policy: "local" | "pull-missing",
): Promise<CommandOutput> => {
  const args = ["--context", context, "image", "inspect", image, "--format", format];
  const inspected = await runtime.run("docker", args);
  if (inspected.status === 0 || policy === "local") return inspected;
  // Docker renders its own layer progress on the terminal; a silent pull looks like a hang.
  runtime.writeLine(`Pulling ${image}`);
  const pulled = await runtime.run("docker", ["--context", context, "pull", image], {
    timeoutMs: serverProcessDeadlines.pull,
    stdout: "inherit",
  });
  if (pulled.status !== 0) throw commandFailure(`Could not pull ${image}`, pulled);
  return runtime.run("docker", args);
};

const checkTailscaleImage = async (
  runtime: ServerSetupRuntime,
  context: string,
  policy: "local" | "pull-missing",
) => {
  const result = await inspectImage(runtime, context, TAILSCALE_IMAGE, "{{.Id}}", policy);
  if (result.status !== 0)
    throw commandFailure("Preload " + TAILSCALE_IMAGE + " before continuing", result);
};

const checkLocalImages = async (
  runtime: ServerSetupRuntime,
  installation: Pick<ServerInstallation, "config" | "edgeImage" | "mirrorImages">,
  policy: "local" | "pull-missing" = "local",
): Promise<void> => {
  const { config } = installation;
  const image = `ghcr.io/sealant-sh/mend:${config.serverVersion}`;
  const mend = await inspectImage(
    runtime,
    config.dockerContext,
    image,
    '{{index .Config.Labels "org.opencontainers.image.version"}}',
    policy,
  );
  if (mend.status !== 0) throw commandFailure(`Preload ${image} before continuing`, mend);
  if (mend.stdout.trim() !== config.serverVersion) {
    throw setupError(
      `Image ${image} must carry org.opencontainers.image.version=${config.serverVersion}.`,
    );
  }
  if (config.t3GatewayPort !== undefined) {
    // The overlay is the CLI's, the gateway the image's: an image from before it would take the
    // overlay and run no gateway (review 644-1). Refused before the generation is activated.
    const gateway = await runtime.run("docker", [
      "--context",
      config.dockerContext,
      "image",
      "inspect",
      image,
      "--format",
      `{{index .Config.Labels "${T3_GATEWAY_IMAGE_LABEL}"}}`,
    ]);
    if (gateway.status !== 0 || gateway.stdout.trim() !== "1") {
      throw setupError(
        `Mend ${config.serverVersion} has no t3code gateway (its image carries no ${T3_GATEWAY_IMAGE_LABEL} label). Upgrade to a version that has one with mend server upgrade --version <version>, then turn it on; or run mend server setup --no-t3-gateway`,
      );
    }
  }
  // A server image from before these previews refuses their settings at start, after the working
  // generation is replaced: refused here, before it is activated.
  const capability = requiredPreviewCapability(config);
  if (capability !== null) {
    const previews = await runtime.run("docker", [
      "--context",
      config.dockerContext,
      "image",
      "inspect",
      image,
      "--format",
      `{{index .Config.Labels "${PREVIEWS_IMAGE_LABEL}"}}`,
    ]);
    const problem = previewImageProblem(
      config.serverVersion,
      capability,
      previews.status === 0 ? previews.stdout.trim() : "",
    );
    if (problem !== null) throw setupError(problem);
  }
  // Boat's resource gateway runs on this Docker host for every Boat session with resources: the
  // image names it (its label, which the bundle also hands the worker), and setup preloads it so a
  // host that cannot pull it fails here, not at the first Boat session.
  if (config.boat?.resources === true) {
    const label = await runtime.run("docker", [
      "--context",
      config.dockerContext,
      "image",
      "inspect",
      image,
      "--format",
      `{{index .Config.Labels "${BOAT_GATEWAY_IMAGE_LABEL}"}}`,
    ]);
    const gatewayImage = label.status === 0 ? label.stdout.trim() : "";
    if (gatewayImage === "" || gatewayImage === "<no value>")
      throw setupError(
        `Mend ${config.serverVersion} carries no Boat resource gateway (its image has no ${BOAT_GATEWAY_IMAGE_LABEL} label), so Boat sessions cannot reach project resources such as @db. Upgrade to a version that has one with mend server upgrade --version <version>, or run Boat without resources: mend server setup --no-boat-resources`,
      );
    if (!IMAGE_REFERENCE.test(gatewayImage))
      throw setupError(`Image ${image} names an invalid ${BOAT_GATEWAY_IMAGE_LABEL}.`);
    const gateway = await inspectImage(
      runtime,
      config.dockerContext,
      gatewayImage,
      "{{.Id}}",
      policy,
    );
    if (gateway.status !== 0)
      throw commandFailure(
        `Preload ${gatewayImage}, Boat's resource gateway, before continuing`,
        gateway,
      );
  }
  // Every session's launch runs the guard: preload it with the server, so a host that cannot pull
  // it fails here, not at the first session.
  const guardLabel = await runtime.run("docker", [
    "--context",
    config.dockerContext,
    "image",
    "inspect",
    image,
    "--format",
    `{{index .Config.Labels "${NETWORK_GUARD_IMAGE_LABEL}"}}`,
  ]);
  const guardImage = guardLabel.status === 0 ? guardLabel.stdout.trim() : "";
  if (guardImage !== "") {
    if (!IMAGE_REFERENCE.test(guardImage))
      throw setupError(`Image ${image} names an invalid ${NETWORK_GUARD_IMAGE_LABEL}.`);
    const guard = await inspectImage(runtime, config.dockerContext, guardImage, "{{.Id}}", policy);
    if (guard.status !== 0)
      throw commandFailure(
        `Preload ${guardImage}, which refuses the cloud metadata address in every session, before continuing`,
        guard,
      );
  }
  const postgres = await inspectImage(
    runtime,
    config.dockerContext,
    "postgres:17-alpine",
    "{{.Id}}",
    policy,
  );
  if (postgres.status !== 0)
    throw commandFailure("Preload postgres:17-alpine before continuing", postgres);
  if (config.bucket === "garage") {
    const garage = await inspectImage(
      runtime,
      config.dockerContext,
      GARAGE_IMAGE,
      "{{.Id}}",
      policy,
    );
    if (garage.status !== 0)
      throw commandFailure(`Preload ${GARAGE_IMAGE} before continuing`, garage);
  }
  if (installation.edgeImage !== undefined) {
    const edge = await inspectImage(
      runtime,
      config.dockerContext,
      installation.edgeImage,
      "{{.Id}}",
      policy,
    );
    if (edge.status !== 0)
      throw commandFailure(`Preload ${installation.edgeImage} before continuing`, edge);
  }
  if (config.tailscaleName !== undefined)
    await checkTailscaleImage(runtime, config.dockerContext, policy);
  for (const mirrorImage of installation.mirrorImages ?? []) {
    const mirror = await inspectImage(
      runtime,
      config.dockerContext,
      mirrorImage,
      "{{.Id}}",
      policy,
    );
    if (mirror.status !== 0)
      throw commandFailure(`Preload ${mirrorImage} before continuing`, mirror);
  }
};

const checkComposeImages = async (
  runtime: ServerSetupRuntime,
  installation: ServerInstallation,
): Promise<void> => {
  const output = await runtime.run(
    "docker",
    serverComposeArgs(composeTarget(installation), ["config", "--images"]),
  );
  if (output.status !== 0) throw commandFailure("Docker Compose config failed", output);
  const images = output.stdout.trim().split(/\s+/).toSorted();
  const expected = [
    `ghcr.io/sealant-sh/mend:${installation.config.serverVersion}`,
    "postgres:17-alpine",
    ...(installation.config.bucket === "garage" ? [GARAGE_IMAGE] : []),
    ...(installation.edgeImage === undefined ? [] : [installation.edgeImage]),
    ...tailscaleServices(installation.config).map(() => TAILSCALE_IMAGE),
    ...(installation.mirrorImages ?? []),
  ].toSorted();
  if (images.join("\n") !== expected.join("\n")) {
    throw setupError(
      `Compose must use only the canonical pinned Mend image, official postgres:17-alpine${installation.config.bucket === "garage" ? ` and ${GARAGE_IMAGE}` : ""}${installation.edgeImage === undefined ? "" : ` and the edge's ${installation.edgeImage}`}${installation.mirrorImages === undefined ? "" : ` and the mirrors' ${installation.mirrorImages.join(", ")}`}.`,
    );
  }
};

/**
 * Lay the bucket out once the containers report healthy: the single node's layout, bucket
 * `mend`, the key the compose hands Mend as AWS credentials, and the grant. Every step but the
 * last tolerates "already exists" (Garage answers 409 on a rerun), so setup, start and upgrade
 * all run it; `bucket info` is the observation that it holds. The garage image ships no shell,
 * so each step is one `docker compose exec` of the garage binary.
 */
const initGarage = async (
  runtime: ServerSetupRuntime,
  installation: ServerInstallation,
  secrets: ServerSecrets,
): Promise<void> => {
  if (installation.config.bucket !== "garage") return;
  const garage = garageSecrets(secrets);
  const exec = (args: ReadonlyArray<string>) =>
    runtime.run(
      "docker",
      serverComposeArgs(composeTarget(installation), [
        "exec",
        "-T",
        "garage",
        "/garage",
        "-c",
        "/etc/garage.toml",
        ...args,
      ]),
      { timeoutMs: serverProcessDeadlines.ordinary },
    );
  const status = await exec(["status"]);
  if (status.status !== 0 || status.error !== undefined)
    throw commandFailure("Garage did not answer its status", status);
  const node = status.stdout.match(/^([0-9a-f]{16})\s/m)?.[1];
  if (node === undefined) throw setupError("Garage reported no node in `garage status`.");
  // Tolerated: a layout already applied, a bucket or key that already exists.
  await exec(["layout", "assign", "-z", "mend", "-c", "1GB", node]);
  await exec(["layout", "apply", "--version", "1"]);
  await exec(["bucket", "create", GARAGE_BUCKET]);
  await exec(["key", "import", "--yes", "-n", GARAGE_BUCKET, garage.keyId, garage.keySecret]);
  await exec([
    "bucket",
    "allow",
    "--read",
    "--write",
    "--owner",
    GARAGE_BUCKET,
    "--key",
    GARAGE_BUCKET,
  ]);
  const info = await exec(["bucket", "info", GARAGE_BUCKET]);
  if (info.status !== 0 || info.error !== undefined || !info.stdout.includes(garage.keyId))
    throw commandFailure(`Garage bucket ${GARAGE_BUCKET} is not readable by Mend's key`, info);
  runtime.writeLine(`Capture store bucket ${GARAGE_BUCKET} is laid out in Garage`);
};

const startingNotice = (runtime: ServerSetupRuntime, version: string): void =>
  runtime.writeLine(
    `Starting Mend ${version} containers; Docker waits up to ${serverProcessDeadlines.composeWaitSeconds}s for them to report healthy`,
  );

/** A service this project may still have a container of after its config stopped running it. */
interface StrayService {
  readonly service: string;
  /** How the container is named in what the operator reads. */
  readonly label: string;
  /** What it may still hold while it runs, said when it could not be removed. */
  readonly holds: string;
}

/** The optional services this generation does not run: the edge, and each mirror turned off. */
const strayServices = (
  config: ServerConfig,
  hasDeviceState: boolean,
): ReadonlyArray<StrayService> => [
  ...(hasDeviceState ? ["tailscale-web", "tailscale-t3"] : [])
    .filter((service) => !tailscaleServices(config).some((s) => s.service === service))
    .map((service) => ({
      service,
      label: service,
      holds: "It may still serve this install on your tailnet.",
    })),
  ...(config.edgeHost === undefined
    ? [{ service: "edge", label: "edge", holds: "It may still hold 80 and 443." }]
    : []),
  ...(config.mirrors?.npm === null
    ? [{ service: "npm-mirror", label: "npm mirror", holds: "It keeps running beside Mend." }]
    : []),
  ...(config.mirrors?.docker === null
    ? [{ service: "docker-mirror", label: "Docker mirror", holds: "It keeps running beside Mend." }]
    : []),
];

/**
 * A container this project still has for a service its config no longer runs: the edge, or a
 * mirror turned off. The `up` that drops the service does not know it any more, so Compose leaves
 * its container running, and Caddy keeps 80 and 443 until something removes it. Every start looks
 * for one, by this project's and this service's labels and nothing wider, and removes it, so a start
 * that failed part-way is set right by the next one. A service the config runs, or one without a
 * stray container, changes nothing here.
 */
const removeStrayServices = async (
  runtime: ServerSetupRuntime,
  installation: ServerInstallation,
): Promise<void> => {
  const hasDeviceState = fs.existsSync(path.join(runtime.configDir, TAILSCALE_STATE));
  for (const stray of strayServices(installation.config, hasDeviceState))
    await removeStrayService(runtime, installation, stray);
};

const removeStrayService = async (
  runtime: ServerSetupRuntime,
  installation: ServerInstallation,
  stray: StrayService,
): Promise<void> => {
  const context = installation.config.dockerContext;
  // A disabled tailnet proxy must not keep serving after setup reports success.
  // Removing the other optional services remains best-effort on restart.
  const managed = stray.service.startsWith("tailscale-");
  const listed = await runtime.run("docker", [
    "--context",
    context,
    "container",
    "ls",
    "--all",
    "--filter",
    "label=com.docker.compose.project=mend",
    "--filter",
    `label=com.docker.compose.service=${stray.service}`,
    "--format",
    '{{.Names}}\t{{.Label "com.docker.compose.project.working_dir"}}',
  ]);
  if (listed.status !== 0 || listed.error !== undefined) {
    if (managed)
      throw setupError(
        `Could not confirm that ${stray.service} stopped. Check Docker and run mend server start again.`,
      );
    runtime.writeLine(
      `Could not list this project's containers: ${outputDetail(listed)}. An ${stray.label} container left by an earlier generation, if any, stays until the next start. mend server status shows it.`,
    );
    return;
  }
  // Only a container Compose started from one of this installation's generations is this
  // installation's: the working directory label names the generation it ran from. A project of the
  // same name run from somewhere else keeps its container.
  const generations = path.dirname(installation.directory);
  let resolvedGenerations = generations;
  try {
    resolvedGenerations = fs.realpathSync(generations);
  } catch {
    resolvedGenerations = generations;
  }
  const own = (workingDir: string): boolean =>
    [generations, resolvedGenerations].some((root) => workingDir.startsWith(`${root}${path.sep}`));
  const rows = listed.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => {
      const [name = "", workingDir = ""] = line.split("\t");
      return { name, workingDir };
    })
    .filter((row) => row.name !== "");
  const label = stray.label.charAt(0).toUpperCase() + stray.label.slice(1);
  for (const row of rows.filter((candidate) => !own(candidate.workingDir))) {
    runtime.writeLine(
      `${label} container ${row.name} was started from ${row.workingDir || "an unknown directory"}, not from this installation's generations. It stays.`,
    );
  }
  const names = rows.filter((row) => own(row.workingDir)).map((row) => row.name);
  if (names.length === 0) return;
  const removed = await runtime.run("docker", [
    "--context",
    context,
    "container",
    "rm",
    "--force",
    ...names,
  ]);
  if (removed.status !== 0 || removed.error !== undefined) {
    if (managed)
      throw setupError(
        `Could not remove ${stray.service}. ${stray.holds} Check Docker and run mend server start again.`,
      );
    runtime.writeLine(
      `Could not remove the ${stray.label} container ${names.join(", ")}: ${outputDetail(removed)}. ${stray.holds} To remove it: docker --context ${context} container rm --force ${names.join(" ")}`,
    );
    return;
  }
  runtime.writeLine(
    `Removed the ${stray.label} container ${names.join(", ")}, which this generation does not run.`,
  );
};

const startCompose = async (
  runtime: ServerSetupRuntime,
  installation: ServerInstallation,
): Promise<void> => {
  await removeStrayServices(runtime, installation);
  startingNotice(runtime, installation.config.serverVersion);
  const compose = await runtime.run(
    "docker",
    serverComposeArgs(composeTarget(installation), [
      "up",
      "-d",
      "--wait",
      "--wait-timeout",
      String(serverProcessDeadlines.composeWaitSeconds),
      "--pull",
      "never",
      "--no-build",
    ]),
    { timeoutMs: serverProcessDeadlines.startup },
  );
  if (compose.status !== 0) throw commandFailure("Mend containers did not start", compose);
};

/** How long setup waits for its look at workspace SSH, all addresses together. */
export const SSH_PROBE_BOUND_MS = 10_000;

/**
 * What this machine observed of workspace SSH published apart from the web port: where it was
 * tried and what answered. It says nothing about who else can reach it; that is the network's, and
 * the gate's workspace-ssh item reports it as declared or open.
 */
const sshPublicationLine = async (
  runtime: ServerSetupRuntime,
  config: ServerConfig,
): Promise<string | null> => {
  const sshBind = config.sshBind ?? config.bind;
  // HTTPS in front of a loopback bind carries the web port alone; SSH is not HTTP.
  if (isLoopbackBind(sshBind) && config.edgeHost === undefined && servedInFront(config))
    return `Workspace SSH (mend ssh, VS Code Remote-SSH) is published on ${publishedAddress(sshBind, config.sshPort)} only, and the HTTPS in front of Mend does not carry it. To use it from your other devices, publish it on a private network with --ssh-bind <address>.`;
  if (config.sshBind === undefined || isLoopbackBind(config.sshBind)) return null;
  const published = publishedAddress(config.sshBind, config.sshPort);
  if (runtime.probeSsh === undefined) return null;
  // Bounded as a whole: setup must finish whatever a probe does.
  const boundMs = runtime.sshProbeBoundMs ?? SSH_PROBE_BOUND_MS;
  let bound: ReturnType<typeof setTimeout> | undefined;
  const probes = await Promise.race([
    runtime.probeSsh(config.sshBind, config.sshPort),
    new Promise<null>((resolve) => {
      bound = setTimeout(() => resolve(null), boundMs);
    }),
  ]).finally(() => clearTimeout(bound));
  if (probes === null) {
    return `Workspace SSH is published on ${published}. This machine's look at it did not finish within ${boundMs / 1000} s. Who reaches it is up to the network and its firewall; mend operator exposure reports it as workspace-ssh.`;
  }
  const observed =
    probes.length === 0
      ? "this machine has no address to try it at"
      : probes
          .map((probe) =>
            probe.banner === null
              ? `${publishedAddress(probe.address, config.sshPort)} did not answer`
              : `${publishedAddress(probe.address, config.sshPort)} answers (${probe.banner})`,
          )
          .join(", ");
  return `Workspace SSH is published on ${published}. From this machine: ${observed}. Who else reaches it is up to the network and its firewall; mend operator exposure reports it as workspace-ssh.`;
};

/** What setup says once the edge's container is up: what Caddy does next, and where to read it. */
const edgeStartedLine = (config: ServerConfig): string | null =>
  config.edgeHost === undefined
    ? null
    : `The edge for ${config.edgeHost} is up on 80 and 443. Caddy asks for its certificate once ${config.edgeHost} resolves to this machine and both ports reach it from the Internet. mend server status says whether it holds one, and mend server logs shows what Caddy tried.${
        config.sshBind === undefined
          ? ` Workspace SSH is published on ${config.bind}:${config.sshPort} only, so Remote-SSH and mend ssh from another machine cannot reach it; --ssh-bind 0.0.0.0 publishes it.`
          : ` Workspace SSH is published on ${config.sshBind}:${config.sshPort}.`
      }`;

/**
 * The Docker mirror's Docker Hub token: read from standard input with `--docker-hub-token-stdin`,
 * else the one this install keeps in `server.env` while its login stays, else none. Never taken
 * from argv or the environment, and never written anywhere but `server.env`.
 */
const resolveDockerHubToken = async (
  runtime: ServerSetupRuntime,
  options: SetupOptions,
  mirrors: ServerMirrors,
  store: ServerStore,
): Promise<string | undefined> => {
  if (dockerMirrorLogin(mirrors.docker) === undefined) return undefined;
  if (options.dockerHubTokenStdin) {
    if (runtime.readStdin === undefined)
      throw setupError("--docker-hub-token-stdin needs standard input, and none is available.");
    const token = (await runtime.readStdin()).trim();
    if (!isDockerHubCredential(token))
      throw setupError(
        "--docker-hub-token-stdin read no Docker Hub access token: pipe the token alone, such as a personal access token (dckr_pat_…).",
      );
    return token;
  }
  const active = storeValue(store.readActive());
  return active === null ? undefined : parseSecrets(active.files.env).dockerHubToken;
};

/**
 * The server's own Boat key after this run (server-boat.ts `resolveBoatKey`): read from standard
 * input with `--boat-api-key-stdin`, else the one this install keeps in `server.env`, unless this
 * run drops it. Never taken from argv or the environment, and never written anywhere but
 * `server.env`. `dropped` is the generations directory when a key this install kept is dropped:
 * its earlier generations still hold it, and setup never rewrites or deletes a generation.
 */
const resolveServerBoatKey = async (
  runtime: ServerSetupRuntime,
  options: SetupOptions,
  boat: ServerBoat | undefined,
  store: ServerStore,
): Promise<{ readonly key: ServerBoatKey | undefined; readonly dropped: string | null }> => {
  const active = storeValue(store.readActive());
  const saved = active === null ? undefined : parseSecrets(active.files.env).boatKey;
  let given: string | undefined;
  if (options.boat.apiKeyStdin) {
    // At a terminal, the key is asked for without echo, as mend boat connect asks for it: read to
    // the end of standard input, a pasted key would show on the screen and in the scrollback.
    const hidden =
      runtime.stdinIsTerminal === true && runtime.askHidden !== undefined
        ? await runtime.askHidden("This server's Boat key (hidden): ")
        : undefined;
    if (hidden === null) throw setupError("Cancelled · no Boat key was read, and nothing changed.");
    if (hidden === undefined && runtime.readStdin === undefined)
      throw setupError("--boat-api-key-stdin needs standard input, and none is available.");
    const key = parseBoatApiKey(hidden ?? (await (runtime.readStdin?.() ?? Promise.resolve(""))));
    if (key instanceof ServerSetupError) throw key;
    given = key;
  }
  const key = boat === undefined ? undefined : resolveBoatKey(saved, options.boat, given);
  const dropped =
    active !== null && saved !== undefined && key?.apiKey !== saved.apiKey
      ? path.dirname(active.directory)
      : null;
  return { key, dropped };
};

/**
 * What setup says about Boat once the server is up: who connects a Boat key and where, which
 * sessions run where until one is, and who pays. Without a key of its own, an organization whose
 * sessions run on Boat starts none until its owner connects its key.
 */
const boatNextStepLines = (
  config: Pick<ServerConfig, "boat" | "sessionRuntime" | "sessionRuntimes">,
  key: ServerBoatKey | undefined,
  dropped: string | null,
): ReadonlyArray<string> => {
  const lines: Array<string> = [];
  if (dropped !== null)
    lines.push(
      `This server no longer has a Boat key of its own. Its earlier configurations in ${dropped} still hold the old key in their server.env, and setup leaves them as they are. Revoke that key in Boat if nothing else uses it.`,
    );
  if (config.boat === undefined) return lines;
  const offered = offeredSessionRuntimes(config);
  const defaultRuntime = config.sessionRuntime ?? offered[0] ?? "docker";
  const where = !offered.includes("boat")
    ? "Boat is set up, and this server offers no Boat sessions yet: offer them with --session-runtimes docker,boat or --session-runtime boat."
    : defaultRuntime === "boat"
      ? "New organizations' sessions run on Boat until an owner chooses otherwise in Settings, Organization, Defaults."
      : "Organizations' sessions run on Docker unless an owner chooses Boat in Settings, Organization, Defaults.";
  lines.push(where);
  lines.push(
    "Each organization's Boat sessions run in its own Boat account: an owner connects the organization's Boat key in Settings, Organization, Boat, or with mend boat connect, and that account pays for them.",
  );
  lines.push(
    key === undefined
      ? "Until an organization's key is connected, its Boat sessions are refused and its Docker sessions run as before. This server has no Boat key of its own; give it one with --boat-api-key-stdin to run every organization without a key in one shared Boat account, which then pays for all of them."
      : `Until an organization's key is connected, its Boat sessions run in this server's own Boat key's account${key.organization === undefined ? "" : ` (Boat organization ${key.organization})`}, which pays for them. Drop that key with --no-boat-api-key to make each organization connect its own.`,
  );
  return lines;
};

/**
 * Whether the two public addresses Boat VMs dial answer from this machine: any HTTP answer means
 * the forwarding reaches something. Said as observed; a VM on Boat's network is another place, so
 * this is the nearest check setup can make, not proof that a VM reaches them.
 */
const observeBoatAddresses = async (
  runtime: ServerSetupRuntime,
  remote: ServerRemoteEndpoints,
): Promise<ReadonlyArray<BoatAddress>> => {
  const addresses: Array<BoatAddress> = [];
  for (const [purpose, url] of [
    ["sessions", remote.sessionUrl],
    ["saved-work", remote.blobUrl],
  ] as const) {
    const answer = await runtime.fetchText(`${url}/`, 5_000);
    addresses.push({
      purpose,
      url,
      answer:
        answer.error === undefined && answer.status > 0
          ? { answered: true, status: answer.status }
          : { answered: false, detail: answer.error ?? "no answer" },
      observedAt: new Date(),
    });
  }
  return addresses;
};

const remoteEndpointLines = async (
  runtime: ServerSetupRuntime,
  remote: ServerRemoteEndpoints,
  hasBoat: boolean,
): Promise<ReadonlyArray<string>> =>
  (await observeBoatAddresses(runtime, remote)).map((address) => {
    const what = address.purpose === "sessions" ? "session traffic" : "saved work";
    const port = address.purpose === "sessions" ? remote.sessionPort : remote.blobPort;
    const subject = hasBoat ? "Boat VMs" : "Remote workspaces and paired nodes";
    const target = hasBoat ? "a Boat session" : "a remote or paired-node session";
    return address.answer.answered
      ? `${subject} reach this server for ${what} at ${address.url}: it answered from this machine (HTTP ${address.answer.status}) · observed.`
      : `${subject} reach this server for ${what} at ${address.url}, and it did not answer from this machine (${address.answer.detail}). Forward ${address.url} to 127.0.0.1:${port} (a Tailscale Funnel or your TLS proxy) before starting ${target}.`;
  });

/** What setup says when a mirror was turned on or off, and where an off mirror's cache stays. */
const mirrorsChangedLines = (
  before: ServerMirrors | undefined,
  config: ServerConfig,
): ReadonlyArray<string> => {
  const after = config.mirrors;
  if (after === undefined) return [];
  const lines: Array<string> = [];
  const said = (name: string, was: boolean, is: boolean, volume: string, reach: string): void => {
    if (is && !was) lines.push(`The ${name} runs on this install. ${reach}`);
    if (was && !is)
      lines.push(
        `The ${name} is off. Its cache stays until you remove it: docker --context ${config.dockerContext} volume rm ${volume}`,
      );
  };
  // A config from before the mirrors had neither.
  said(
    "npm mirror",
    before !== undefined && before.npm !== null,
    after.npm !== null,
    "mend_mend-npm-mirror",
    `New sessions install npm packages through it, capped at ${after.npm?.maxSize ?? ""}.`,
  );
  said(
    "Docker mirror",
    before !== undefined && before.docker !== null,
    after.docker !== null,
    "mend_mend-docker-mirror",
    `New sessions' Docker daemons pull Docker Hub images through it (${DOCKER_MIRROR_CONTAINER}).`,
  );
  return lines;
};

/**
 * Said when setup has nothing to go on: no terminal to ask on, no flag that answers a question, and
 * no install whose settings it could keep. It names the flags that answer the one question that
 * has no safe guess.
 */
const UNASKED_FRESH_SETUP =
  "No terminal to ask on, and no flag says how this Mend is reached (--context and --docker-socket only choose the Docker engine), so setup does not guess. Run mend server setup in a terminal to answer its questions, or say it with flags: --yes takes the defaults (this machine only, http://localhost:3105); --bind <address> --url <origin> serves a private network (a tailnet, a LAN, a VPN); for public HTTPS, set up on this machine first, create the first account, then run mend server setup --edge <host> --exposure public. mend help server setup lists every flag.";

/** How this setup run came about. */
interface SetupRun {
  /**
   * The guide asked its questions against this active generation (null: none yet). Another setup
   * or upgrade that ran meanwhile changed what the answers were about, so setup refuses.
   */
  readonly askedAgainst?: string | null;
  /**
   * The guide settled the host's user namespaces before its first question; `reminder` is the line
   * to repeat last while they stay refused (null: allowed, or nothing observed). Setup then neither
   * looks nor asks again.
   */
  readonly userNamespaces?: { readonly reminder: string | null };
  /** What the guide observed of host-vm on this server (`settleHostVm`); setup does not look again. */
  readonly hostVm?: HostVmObservation;
  /** True during step 1 of a fresh public HTTPS install (loopback bootstrap before creating the first operator). */
  readonly bootstrapForPublic?: boolean;
  /** True during step 2 of a fresh public HTTPS install (caller repoints CLI and prints the one-time setup link). */
  readonly finishPublicBootstrap?: boolean;
}

/**
 * The Docker context a run uses: --context, else DOCKER_CONTEXT on a fresh install (as docker
 * itself picks it), else the one the install's volumes are on.
 */
const requestedDockerContext = (
  runtime: ServerSetupRuntime,
  options: SetupOptions,
  existing: ServerInstallation | null,
): { readonly requested: string | undefined; readonly fromVariable: boolean } => {
  const variable = runtime.dockerContextVariable;
  const fromVariable = options.context === undefined && existing === null && variable !== undefined;
  return {
    requested: options.context ?? (fromVariable ? variable : existing?.config.dockerContext),
    fromVariable,
  };
};

const refuseLegacyContract = (existing: ServerInstallation | null): void => {
  if (existing !== null && existing.config.assetContract !== ASSET_CONTRACT) {
    throw setupError(
      `Mend ${existing.config.serverVersion} was installed under the ${existing.config.assetContract} bundle contract. Use mend server upgrade --version latest to move it to ${ASSET_CONTRACT}; setup cannot repair it in place.`,
    );
  }
};

/**
 * One yes/no question from setup: a drawn Yes / No toggle where the terminal draws its prompts,
 * else a typed line with the answer Enter takes in brackets, read by `typed`. Null when the person
 * stopped, or there is no terminal to ask on.
 */
const askYesNo = async (
  runtime: ServerSetupRuntime,
  question: string,
  preferred: boolean,
  typed: (given: string) => boolean,
): Promise<boolean | null> => {
  if (runtime.prompter === undefined) return null;
  if (runtime.guideUi !== undefined) return (await runtime.guideUi()).confirm(question, preferred);
  const answer = await runtime.prompter(`${question} ${preferred ? "[Y/n]" : "[y/N]"} `);
  return answer === null ? null : typed(answer.trim());
};

/** Tailscale's facts on this machine, or null when `tailscale` did not answer. */
const readTailscale = async (runtime: ServerSetupRuntime): Promise<TailscaleFacts | null> => {
  const status = await runtime.run("tailscale", ["status", "--json"], { timeoutMs: 5_000 });
  if (status.stdout.trim() === "") return null;
  const serve = await runtime.run("tailscale", ["serve", "status", "--json"], {
    timeoutMs: 5_000,
  });
  return tailscaleFactsOf(status.stdout, serve.status === 0 ? serve.stdout : "");
};

/** What the guide looks at on this machine, through the runtime. */
const guideObservations = (runtime: ServerSetupRuntime): GuideObservations => {
  // One look at Tailscale per run: the guide and the previews' name read the same answer.
  let tailscale: Promise<TailscaleFacts | null> | undefined;
  let publicIp: Promise<string | null> | undefined;
  return {
    tailscale: () => (tailscale ??= readTailscale(runtime)),
    lookupHost: runtime.lookupHost ?? (async () => null),
    localAddresses: runtime.localAddresses ?? (() => []),
    publicIp: () => (publicIp ??= runtime.detectPublicIp?.() ?? Promise.resolve(null)),
    portTaken: runtime.portTaken ?? (async () => false),
    portHolder: (address, port, what) => portHolder(runtime, address, port, what),
  };
};

/** How long one Docker engine has to answer before the guide leaves it out. */
const ENGINE_PING_MS = 5_000;

/** A context's Unix socket, from its endpoint (`unix:///Users/a/.orbstack/run/docker.sock`). */
const socketOf = (endpoint: string): string => {
  try {
    return decodeURIComponent(new URL(endpoint).pathname);
  } catch {
    return endpoint;
  }
};

/** What an engine is, from its context's name and what `docker info` said. */
const engineKind = (name: string, operatingSystem: string, rootless: boolean): string => {
  if (operatingSystem === "OrbStack" || operatingSystem === "Docker Desktop")
    return operatingSystem;
  if (name === "colima" || name.startsWith("colima-")) return "colima";
  if (name.startsWith("rancher-desktop")) return "Rancher Desktop";
  return `${rootless ? "rootless " : ""}Docker Engine${operatingSystem === "" ? "" : ` on ${operatingSystem}`}`;
};

/** Names a bounded `docker … ls` printed, or null when it did not answer. */
const namesFrom = (output: CommandOutput): ReadonlyArray<string> | null =>
  output.status === 0
    ? output.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "")
    : null;

/** What of Mend's runs or rests in an engine: its server's containers, else its volumes. */
const mendIn = async (
  runtime: ServerSetupRuntime,
  context: string,
): Promise<DockerEngine["mend"]> => {
  const [running, volumes] = await Promise.all([
    runtime.run(
      "docker",
      [
        "--context",
        context,
        "container",
        "ls",
        "--filter",
        `label=com.docker.compose.project=${MEND_DOCKER_NAMESPACE.project}`,
        "--format",
        "{{.Names}}",
      ],
      { timeoutMs: ENGINE_PING_MS },
    ),
    runtime.run(
      "docker",
      [
        "--context",
        context,
        "volume",
        "ls",
        "--filter",
        `label=${SERVER_VOLUME_OWNER_LABEL}`,
        "--format",
        "{{.Name}}",
      ],
      { timeoutMs: ENGINE_PING_MS },
    ),
  ]);
  const containers = namesFrom(running);
  const owned = namesFrom(volumes);
  if (containers === null || owned === null) return null;
  return containers.length > 0 ? "running" : owned.length > 0 ? "volumes" : "none";
};

/** The Docker contexts here: the local engines that answered, and the rest as observed. */
interface ObservedEngines {
  readonly engines: ReadonlyArray<DockerEngine>;
  /** Local contexts whose engine did not answer in time. */
  readonly silent: ReadonlyArray<DockerContextRow>;
  /** Contexts on another machine (SSH, TCP): setup runs Mend in a local engine only. */
  readonly remote: ReadonlyArray<DockerContextRow>;
  /** What setup takes unasked: `preferredContext` of every local context. */
  readonly unasked: string | undefined;
}

/**
 * Every Docker context here, each local one asked once, together: `docker info` within
 * `ENGINE_PING_MS`, then what of Mend's is there. Null when Docker lists no contexts at all;
 * setup then says why.
 */
const observeDockerEngines = async (
  runtime: ServerSetupRuntime,
): Promise<ObservedEngines | null> => {
  const listed = await runtime.run("docker", ["context", "ls", "--format", "{{json .}}"], {
    timeoutMs: ENGINE_PING_MS,
  });
  if (listed.status !== 0) return null;
  let rows: ReadonlyArray<DockerContextRow>;
  try {
    rows = parseContextRows(listed.stdout);
  } catch {
    return null;
  }
  const local = rows.filter((row) => localUnixEndpoint(row.endpoint));
  const answers = await Promise.all(
    local.map(async (row): Promise<DockerEngine | null> => {
      const info = await runtime.run(
        "docker",
        [
          "--context",
          row.name,
          "info",
          "--format",
          "{{.OperatingSystem}}\t{{json .SecurityOptions}}",
        ],
        { timeoutMs: ENGINE_PING_MS },
      );
      if (info.status !== 0 || info.stdout.trim() === "") return null;
      const [operatingSystem = "", security = ""] = info.stdout.trim().split("\t");
      return {
        context: row.name,
        what: engineKind(row.name, operatingSystem.trim(), security.includes("name=rootless")),
        socket: socketOf(row.endpoint),
        current: row.current,
        mend: await mendIn(runtime, row.name),
      };
    }),
  );
  return {
    engines: answers.filter((engine): engine is DockerEngine => engine !== null),
    silent: local.filter((_, index) => answers[index] === null),
    remote: rows.filter((row) => !localUnixEndpoint(row.endpoint)),
    unasked: preferredContext(local)?.name,
  };
};

/**
 * A fresh guided install's Docker engine, before any other question: the host's kernel is read in
 * the engine chosen. Asked only when more than one engine here answers; the current context is
 * the answer in brackets. The flags that say the choice (`--context <name>`), none when setup takes
 * the same engine unasked; null when the person stopped.
 */
const settleDockerEngine = async (
  runtime: ServerSetupRuntime,
  io: GuideIo,
): Promise<ReadonlyArray<string> | null> => {
  const observed = await observeDockerEngines(runtime);
  if (observed === null) return [];
  for (const row of observed.remote)
    sayObserved(
      io,
      `Observed: Docker context ${row.name} is on another machine (${row.endpoint}); Mend runs in a Docker engine on this machine only.`,
    );
  for (const row of observed.silent)
    sayObserved(
      io,
      `Observed: Docker context ${row.name} (socket ${socketOf(row.endpoint)}) did not answer; start it and run mend server setup again to choose it.`,
    );
  const [only, ...others] = observed.engines;
  if (only === undefined) return [];
  if (others.length === 0) {
    return only.context === observed.unasked ? [] : ["--context", only.context];
  }
  const preferred = preferredContext(
    observed.engines.map((engine) => ({
      name: engine.context,
      endpoint: "",
      current: engine.current,
    })),
  )?.name;
  const picked = await chooseDockerEngine(io, observed.engines, preferred);
  return picked === null ? null : ["--context", picked];
};

/**
 * A fresh guided install in an engine that holds an earlier install's leftovers, with no
 * installation to own them: name them and offer to remove them, No in brackets. Setup cannot
 * install beside them, so No ends the run, with the command that removes them later. Anything
 * else in the way, or a Docker that does not say, is setup's refusal all the same: said now, before
 * the questions, not after the last answer. Null: go on.
 */
const settleLeftovers = async (
  runtime: ServerSetupRuntime,
  io: GuideIo,
  dockerContext: string,
): Promise<ServerCommandResult | null> => {
  const found = await findServerOldData(runtime, dockerContext);
  if (found._tag === "error") return { _tag: "error", message: found.error.message };
  if (found.value === null) return null;
  if (found.value._tag === "in-the-way")
    return { _tag: "error", message: serverOldDataWords(found.value) };
  const leftovers = found.value.leftovers;
  const remove = await offerLeftoverRemoval(io, leftovers);
  if (remove !== true) {
    const words =
      remove === null
        ? "Nothing changed."
        : `Nothing changed. To remove them later: ${leftoversRemoval(dockerContext)}, then run mend server setup again.`;
    if (io.ui === undefined) runtime.writeLine(words);
    else io.ui.cancel(words);
    return { _tag: "ok" };
  }
  const failures = await removeServerLeftovers(runtime, leftovers, runtime.writeLine);
  if (failures.length === 0) return null;
  return {
    _tag: "error",
    message: `Setup stopped: ${failures.join("; ")}. Stop what uses ${failures.length === 1 ? "it" : "them"}, then run mend server setup again: it offers to remove what is left.`,
  };
};

/**
 * `mend server setup` on a terminal with no flags: read what is saved, let go of the lock while
 * the person answers, then run the flags the answers became, exactly as a script would.
 */
const guidedSetup = async (
  runtime: ServerSetupRuntime,
  prompter: (prompt: string) => Promise<string | null>,
  hostFlags: ReadonlyArray<string> = [],
): Promise<ServerCommandResult> => {
  if (runtime.platform !== "linux" && runtime.platform !== "darwin") {
    throw setupError(`mend server setup supports Linux and macOS, not ${runtime.platform}.`);
  }
  const read = await withServerStore(
    runtime.configDir,
    async (store) => storeValue(readServerInstallation(store)),
    { create: true },
  );
  if (read._tag === "error") return { _tag: "error", message: read.error.message };
  const existing = read.value;
  refuseLegacyContract(existing);
  const drawn = runtime.guideUi === undefined ? undefined : await runtime.guideUi();
  if (drawn === undefined) return guidedRun(runtime, prompter, hostFlags, existing, undefined);
  // On a terminal that draws, the guide is one rail from its title to its end: setup's own lines
  // join it while the person answers, and it is closed once, by the first of an end or a stop.
  let open = true;
  const close = (end: () => void): void => {
    if (!open) return;
    open = false;
    end();
  };
  const ui: GuideUi = {
    ...drawn,
    outro: (message) => close(() => drawn.outro(message)),
    cancel: (message) => close(() => drawn.cancel(message)),
  };
  ui.intro(GUIDE_TITLE);
  const talking: ServerSetupRuntime = {
    ...runtime,
    writeLine: (line) => {
      if (!open) runtime.writeLine(line);
      else if (line.trim() !== "") ui.message(line);
    },
    // Docker's own progress (a pull before the questions) would break the rail: captured while it
    // is open, shown again once the answers are given.
    run: (command, args, options) => {
      if (!open || options?.stdout === undefined) return runtime.run(command, args, options);
      const { stdout: _shown, ...captured } = options;
      return runtime.run(command, args, captured);
    },
  };
  try {
    const result = await guidedRun(talking, prompter, hostFlags, existing, ui);
    if (result._tag === "error") ui.cancel("Setup stopped.");
    return result;
  } catch (cause) {
    ui.cancel("Setup stopped.");
    throw cause;
  }
};

const guidedRun = async (
  runtime: ServerSetupRuntime,
  prompter: (prompt: string) => Promise<string | null>,
  hostFlags: ReadonlyArray<string>,
  existing: ServerInstallation | null,
  ui: GuideUi | undefined,
): Promise<ServerCommandResult> => {
  const io: GuideIo = {
    write: runtime.writeLine,
    ask: prompter,
    ...(ui === undefined ? {} : { ui }),
  };
  const stopped = (): ServerCommandResult => {
    if (ui === undefined) runtime.writeLine("Nothing changed.");
    else ui.cancel("Nothing changed.");
    return { _tag: "ok" };
  };
  // The Docker engine first: the host's kernel and everything after it are read there. A fresh
  // install with no --context and no DOCKER_CONTEXT asks, when more than one engine answers.
  const hostOptions = parseSetupOptions(hostFlags);
  let given = hostFlags;
  if (existing === null) {
    if (ui === undefined) io.write(GUIDE_INTRO);
    if (requestedDockerContext(runtime, hostOptions, null).requested === undefined) {
      const engine = await settleDockerEngine(runtime, io);
      if (engine === null) return stopped();
      given = [...engine, ...hostFlags];
    }
  }
  const context = await selectDockerContext(
    runtime,
    requestedDockerContext(runtime, parseSetupOptions(given), existing).requested,
  );
  await checkDocker(runtime, context.name);
  // An install stays in the engine its data is in; the guide does not move it.
  if (existing !== null && hostOptions.context === undefined)
    io.write(
      `Docker: this install runs in context ${context.name} (socket ${socketOf(context.endpoint)}), where its data is, and stays there. Running Mend in another Docker engine is a new install: mend uninstall --server removes this one, its data included, then mend server setup there.`,
    );
  // What an earlier install left in this engine would stop the install after every answer: asked
  // about first, and removed only on a yes.
  if (existing === null) {
    const settled = await settleLeftovers(runtime, io, context.name);
    if (settled !== null) return settled;
  }
  const saved = existing?.config ?? null;
  const settleKernel = () =>
    settleHostUserNamespaces({ ...runtime, prompter }, hostOptions, context.name);
  // Silently probe KVM before the questions so fresh installs default to KVM + Docker when available.
  const hostVm =
    runtime.kvmDevice === undefined
      ? null
      : await observeHostVmFor(runtime, existing?.config.serverVersion ?? runtime.cliVersion, {
          context: context.name,
          endpoint: context.endpoint,
          offline: hostOptions.offline,
        });
  const chosen = existing === null ? hostVm : null;
  const observe = guideObservations(runtime);
  // Previews on the tailnet take their name from Tailscale here: looked at only when the answers
  // could turn them on, and read by the flags the answers become.
  let tailnet: TailnetObservation | undefined;
  const previewTailnet = async () => {
    tailnet ??= await observeTailnet(observe.tailscale, context.endpoint);
    return tailnet._tag === "Observed" ? { hostname: tailnet.hostname, self: tailnet.self } : null;
  };
  const outcome = await runGuide(io, {
    saved: existing === null ? null : resolveSetupSettings(existing.config, []),
    defaults: resolveSetupSettings(null, [], chosen),
    observe,
    resolve: (flags) =>
      resolveSetupSettings(
        existing?.config ?? null,
        flags,
        chosen,
        flags.includes("--preview-tailnet") ? tailnet : undefined,
      ),
    given,
    introduced: ui !== undefined || existing === null,
    hostVm: hostVm?._tag === "passed",
    remoteSession: runtime.sshSession !== undefined,
    previewTailnet,
  });
  if (outcome._tag === "refused") return { _tag: "error", message: outcome.message };
  if (outcome._tag === "stopped") return stopped();
  const args = [...outcome.flags, ...given];
  // Check Ubuntu user namespaces only after answers are confirmed and only when Docker workspaces are enabled.
  const reminder = noDockerSessions(parseSetupOptions(args), saved) ? null : await settleKernel();
  // The answers are given: setup's own lines from here are its progress, below the guide.
  ui?.outro("Installing Mend.");
  if (
    existing === null &&
    outcome.firstAccount !== undefined &&
    outcome.bootstrapFlags !== undefined
  ) {
    const firstAccount = outcome.firstAccount;
    const bootstrapArgs = [...outcome.bootstrapFlags, ...given];
    const quietRuntime: ServerSetupRuntime = { ...runtime, writeLine: () => undefined };
    return underLock(
      runtime.configDir,
      async (store) => {
        runtime.writeLine("Starting Mend and preparing storage...");
        await setupServer(bootstrapArgs, quietRuntime, store, {
          askedAgainst: null,
          bootstrapForPublic: true,
          userNamespaces: { reminder },
          ...(hostVm === null ? {} : { hostVm }),
        });
        const bootstrapped = storeValue(readServerInstallation(store));
        if (bootstrapped === null)
          throw setupError(
            "Localhost bootstrap did not leave a saved install; HTTPS was not opened.",
          );
        const loopbackUrl = `http://127.0.0.1:${bootstrapped.config.appPort}`;
        const createAccount = runtime.createFirstAccount ?? createFirstAccount;
        runtime.writeLine("Creating admin account...");
        let receipt: FirstAccountReceipt | null;
        try {
          receipt = await createAccount({
            url: loopbackUrl,
            origin: bootstrapped.config.appUrl,
            email: firstAccount.email,
            name: firstAccount.name,
            ...(firstAccount.password === undefined ? {} : { password: firstAccount.password }),
            configDir: runtime.configDir,
            timeoutMs: serverProcessDeadlines.ordinary,
          });
        } catch (cause) {
          throw setupError(
            `Could not create the admin account locally (${cause instanceof Error ? cause.message : String(cause)}). Ports 80 and 443 were not opened so open registration is not exposed.`,
          );
        }
        if (receipt === null)
          throw setupError(
            "This server already has an account; HTTPS was not opened automatically. Run mend server setup again.",
          );
        runtime.writeLine("Enabling HTTPS with Caddy...");
        try {
          await setupServer(args, quietRuntime, store, {
            finishPublicBootstrap: true,
            userNamespaces: { reminder },
            ...(hostVm === null ? {} : { hostVm }),
          });
        } catch (cause) {
          runtime.writeLine(
            `Admin account ${firstAccount.email} was created and this CLI is signed in. Fix the issue above and run mend server setup again.`,
          );
          throw cause;
        }
        const finalInstall = storeValue(readServerInstallation(store));
        const finalConfig = finalInstall?.config ?? bootstrapped.config;
        const finalUrl = finalConfig.appUrl;
        runtime.repointCliLogin?.(runtime.configDir, finalUrl, { keepSignIn: true });

        const activeGen = storeValue(store.readActive());
        const secrets = activeGen === null ? null : parseSecrets(activeGen.files.env);
        const instance = secrets === null ? null : instanceIdOf(secrets.betterAuthSecret);

        let httpsReady = false;
        if (instance !== null && finalUrl.startsWith("https://")) {
          if (outcome.dnsPending !== true) {
            runtime.writeLine(`Checking ${finalUrl}...`);
          }
          const attempts = outcome.dnsPending === true ? 1 : 3;
          for (let attempt = 0; attempt < attempts; attempt += 1) {
            if (await answersAs(runtime, finalUrl, finalConfig.serverVersion, instance)) {
              httpsReady = true;
              break;
            }
            if (attempt + 1 < attempts) await runtime.sleep(2_000);
          }
        }

        const t3Placement = t3GatewayPlacement(finalConfig);
        runtime.writeLine("");
        if (httpsReady) {
          runtime.writeLine(`Mend is running at ${finalUrl}`);
          runtime.writeLine("");
          runtime.writeLine(`  Web app        ${finalUrl}`);
          if (t3Placement !== undefined) {
            runtime.writeLine(`  T3 Code        ${t3Placement.url}`);
          }
          if (finalConfig.preview !== undefined && finalConfig.preview.mode !== "tailnet") {
            runtime.writeLine(`  Live previews  https://*.${finalConfig.preview.domain}`);
          }
          runtime.writeLine(
            receipt.passwordSet === true
              ? `  Sign in        ${firstAccount.email} (use the password you chose)`
              : `  Sign in        ${firstAccount.email}`,
          );
          runtime.writeLine(`  From laptop    mend login --url ${finalUrl}`);
        } else {
          const targetIp = outcome.publicIp ?? null;
          const dnsLines = dnsGuideLines(
            resolveSetupSettings(finalConfig, []),
            targetIp === null ? [] : [targetIp],
          );
          const sshUser = runtime.sshSession?.user ?? "root";
          const sshHost = targetIp ?? runtime.sshSession?.host ?? "<your-server-ip>";
          runtime.writeLine("Mend is installed and waiting for DNS");
          runtime.writeLine("");
          runtime.writeLine("  Your admin account is created and open registration is closed.");
          runtime.writeLine("  HTTPS certificates will start automatically once DNS updates.");
          runtime.writeLine("");
          runtime.writeLine(
            `  Point these DNS records at ${targetIp ?? "<your server public IP>"} (DNS only, not proxied):`,
          );
          for (const line of dnsLines) runtime.writeLine(`  ${line}`);
          runtime.writeLine("");
          runtime.writeLine("  Until DNS updates, reach Mend over SSH port forwarding:");
          runtime.writeLine(
            `    ssh -L ${finalConfig.appPort}:127.0.0.1:${finalConfig.appPort} ${sshUser}@${sshHost}`,
          );
          runtime.writeLine(`    Then open http://localhost:${finalConfig.appPort}`);
          runtime.writeLine("");
          runtime.writeLine("  Check status anytime with: mend server status");
        }
        if (receipt.passwordSet !== true && receipt.webSetupUrl !== undefined) {
          const parsedReset = new URL(receipt.webSetupUrl);
          const publicResetUrl = new URL(
            `${parsedReset.pathname}${parsedReset.search}${parsedReset.hash}`,
            finalUrl,
          ).toString();
          runtime.writeLine("");
          runtime.writeLine(
            `Set your password with this one-time link (expires ${receipt.expiresAt ?? "soon"}):`,
          );
          runtime.writeLine(`  ${publicResetUrl}`);
        }
        if (reminder !== null) {
          runtime.writeLine("");
          runtime.writeLine(reminder);
        }
      },
      { create: true },
    );
  }
  return underLock(
    runtime.configDir,
    (store) =>
      setupServer(args, runtime, store, {
        askedAgainst: existing?.directory ?? null,
        userNamespaces: { reminder },
        ...(hostVm === null ? {} : { hostVm }),
      }),
    { create: true },
  );
};

/**
 * Run a server command under the store's lock. A refusal comes back in setup's own words: the
 * store reports anything else thrown under its lock as a filesystem failure, which a refused flag
 * or posture is not.
 */
const underLock = async (
  configDir: string,
  operation: (store: ServerStore) => Promise<void>,
  options: { readonly create: boolean },
): Promise<ServerCommandResult> => {
  let refused: ServerSetupError | undefined;
  const result = await withServerStore(
    configDir,
    async (store) => {
      try {
        await operation(store);
      } catch (cause) {
        if (!(cause instanceof ServerSetupError)) throw cause;
        refused = cause;
      }
    },
    options,
  );
  if (result._tag === "error") return { _tag: "error", message: result.error.message };
  return refused === undefined ? { _tag: "ok" } : { _tag: "error", message: refused.message };
};

const setupServer = async (
  args: ReadonlyArray<string>,
  runtime: ServerSetupRuntime,
  store: ServerStore,
  run: SetupRun = {},
): Promise<void> => {
  if (runtime.platform !== "linux" && runtime.platform !== "darwin") {
    throw setupError(`mend server setup supports Linux and macOS, not ${runtime.platform}.`);
  }
  const flagOptions = parseSetupOptions(args);
  const existing = storeValue(readServerInstallation(store));
  if (run.askedAgainst !== undefined && (existing?.directory ?? null) !== run.askedAgainst) {
    throw setupError(
      "The install changed while you answered: another mend server setup or upgrade ran. This one changed nothing; run mend server setup again to see the install as it is now.",
    );
  }
  if (run.askedAgainst === undefined && answersNoQuestion(args) && existing === null) {
    throw setupError(UNASKED_FRESH_SETUP);
  }
  const savedIdentity = storeValue(store.readIdentity());
  const savedSecrets = savedIdentity === null ? null : parseSecrets(savedIdentity);
  if (
    existing !== null &&
    flagOptions.version !== undefined &&
    flagOptions.version !== existing.config.serverVersion
  ) {
    throw setupError(
      `Setup retains Mend ${existing.config.serverVersion}. Use mend server upgrade --version ${flagOptions.version} to change the server pin.`,
    );
  }
  refuseLegacyContract(existing);
  // DOCKER_CONTEXT picks a fresh install's engine as it picks docker's own. An install stays on the
  // engine its volumes are on: only --context moves it.
  const variable = runtime.dockerContextVariable;
  const { requested, fromVariable } = requestedDockerContext(runtime, flagOptions, existing);
  const selectedContext = await selectDockerContext(runtime, requested);
  const operatingSystem = await checkDocker(runtime, selectedContext.name);
  runtime.writeLine(
    `Using Docker context "${selectedContext.name}" (${selectedContext.endpoint})${fromVariable ? ", from DOCKER_CONTEXT" : ""}`,
  );
  // A fresh install nobody asked about takes the current context; the others are said beside it.
  if (existing === null && run.askedAgainst === undefined && selectedContext.others.length > 0)
    runtime.writeLine(
      `Other Docker contexts here: ${selectedContext.others.join(", ")}. To install in one of them instead: mend server setup --context <name>.`,
    );
  if (
    existing !== null &&
    flagOptions.context === undefined &&
    variable !== undefined &&
    variable !== existing.config.dockerContext
  ) {
    runtime.writeLine(
      `DOCKER_CONTEXT is "${variable}"; this install runs on Docker context "${existing.config.dockerContext}", where its data is, and stays there. Running Mend in another Docker engine is a new install: mend uninstall --server removes this one, its data included, then mend server setup there.`,
    );
  }
  // The Mend this run sets up, first: whether it has host-vm decides what may run sessions.
  const serverVersion = await resolveServerVersion(runtime, flagOptions, existing?.config ?? null);
  // Where sessions run, when nothing names it, or a flag names host-vm: this server's KVM decides,
  // before anything is pulled or written. A saved choice is kept as it is.
  const hostVm = await settleHostVm(
    runtime,
    flagOptions,
    existing?.config ?? null,
    serverVersion,
    { context: selectedContext.name, endpoint: selectedContext.endpoint },
    run.askedAgainst === undefined || existing === null,
    run.hostVm,
  );
  const options = withChosenRuntimes(flagOptions, existing?.config, hostVm);
  // Previews on the tailnet take their name from Tailscale here, and setup says what tailscale
  // serve should hold for them; it looks only when they are, or were, on.
  const tailnet =
    options.preview._tag === "Tailnet" || existing?.config.preview?.mode === "tailnet"
      ? await observeTailnet(() => readTailscale(runtime), selectedContext.endpoint)
      : undefined;
  // Before anything is pulled or written: a port another server holds would leave this one
  // unpublished, and its health answered by the other (two Docker engines on one Mac).
  await refuseTakenPorts(
    runtime,
    validateExposure(existing?.config ?? null, options, tailnet),
    existing?.config ?? null,
  );
  // Before the Mend image is pulled or anything is written: a host that refuses user namespaces
  // starts no Docker session, and the person decides about it while it is still the first thing
  // said. The guide asked before its own questions; setup keeps that answer. Sessions on Boat run
  // in VMs that carry their own Docker engine: nothing is asked or said for them.
  const userNamespaces =
    run.userNamespaces !== undefined
      ? run.userNamespaces.reminder
      : noDockerSessions(options, existing?.config ?? null)
        ? null
        : await settleHostUserNamespaces(runtime, options, selectedContext.name);

  const mirrors = resolveMirrors(existing?.config.mirrors, options);
  const workspaceImages = resolveWorkspaceImages(existing?.config.workspaceImages, options);
  const workspaceMemory = resolveWorkspaceMemory(existing?.config.workspaceMemory, options);
  const telemetry = resolveTelemetry(existing?.config.telemetry, options.telemetry);
  const requestedConfig: ServerConfig = {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    assetContract: ASSET_CONTRACT,
    serverVersion,
    dockerContext: selectedContext.name,
    dockerEndpoint: selectedContext.endpoint,
    ...resolveDockerSocket(runtime, options, existing?.config ?? null, {
      ...selectedContext,
      operatingSystem,
    }),
    ...validateExposure(existing?.config ?? null, options, tailnet),
    mirrors,
    ...(workspaceImages === undefined ? {} : { workspaceImages }),
    ...(workspaceMemory === undefined ? {} : { workspaceMemory }),
    ...(telemetry === undefined ? {} : { telemetry }),
  };
  let configWithoutBucket = requestedConfig;
  if (requestedConfig.tailscaleName !== undefined) {
    if (existing === null)
      runtime.writeLine(
        "Anyone granted access to Mend on this tailnet can create the first account until you do.",
      );
    if (existing && existing.config.tailscaleName === undefined)
      runtime.writeLine(
        "Managed Tailscale replaces the saved web and T3 Code addresses. It leaves any proxy you run yourself unchanged.",
      );
    if (!selectedContext.endpoint.startsWith("unix://"))
      throw setupError("Managed Tailscale needs a local Docker engine for its device state.");
    if (
      !options.offline ||
      existing?.config.tailscaleName === undefined ||
      (requestedConfig.t3GatewayPort !== undefined && requestedConfig.t3GatewayUrl === undefined)
    ) {
      if (options.offline) throw setupError("Run setup online to sign in to Tailscale first.");
      await checkTailscaleImage(runtime, selectedContext.name, "pull-missing");
      configWithoutBucket = await connectTailscale(runtime, requestedConfig);
      // Recheck the assigned origins against the rest of the install before persisting them.
      const { allowedOrigins } = validateExposure(configWithoutBucket, options, tailnet);
      configWithoutBucket = { ...configWithoutBucket, allowedOrigins };
    }
  }
  const dockerHubToken = await resolveDockerHubToken(runtime, options, mirrors, store);
  const boatKey = await resolveServerBoatKey(runtime, options, configWithoutBucket.boat, store);
  const assets = await resolveAssets(runtime, serverVersion, existing, store, options);
  checkSshBindAsset(configWithoutBucket, assets.compose);
  const bucket = composeBucket(assets.compose);
  checkRemoteEndpointsAsset(configWithoutBucket, bucket);
  // A daemon stop waits for each container's own stop timeout, the workspaces this starts
  // included; one the host's systemd unit cuts short leaves Docker down on its next start. Said
  // once here, before anything starts.
  if (bucket !== undefined && runtime.dockerDaemonFacts !== undefined) {
    const info = await runtime.run("docker", [
      "--context",
      selectedContext.name,
      "info",
      "--format",
      "{{json .}}",
    ]);
    const line = dockerStopSetupLine(
      readDockerStop(
        runtime.dockerDaemonFacts(info.status === 0 ? info.stdout : null, selectedContext.name),
        WORKSPACE_STOP_TIMEOUT_SECONDS,
      ),
    );
    if (line !== null) runtime.writeLine(line);
  }
  const config: ServerConfig = {
    ...configWithoutBucket,
    ...(bucket === undefined ? {} : { bucket }),
  };
  // Flags change only what they name: say what this run changes, so a flag that moves more than
  // its owner expected is read before it applies. The guide has already shown it.
  if (existing !== null && run.askedAgainst === undefined) {
    const changes = changeLines(
      resolveSetupSettings(existing.config, []),
      settingsOf({ ...configWithoutBucket, mirrors }),
    );
    if (changes.length > 0) {
      runtime.writeLine("This run changes:");
      for (const line of changes) runtime.writeLine(line);
    }
  }
  // Published on a public address without the edge, the server answers the internet while the
  // exposure reads private: a fresh install's registration would be open to whoever reaches it
  // first, so that is refused; an existing one is told what was observed beside what was declared.
  const publicBinds = publicPublications(config);
  if (existing === null && publicBinds.web) {
    throw setupError(
      `A fresh install is not published on ${config.bind}, a public address, as ${config.exposure ?? "private"}: until the first account exists, registration is open to whoever reaches it first, and the internet reaches that address. Run mend server setup on this machine first and create the first account at http://localhost:${config.appPort}. Then publish it on a private address (a tailnet, a LAN or a VPN), or choose the public internet with --edge <host> --exposure public.`,
    );
  }
  for (const line of publicPublicationLines(config, publicBinds)) runtime.writeLine(line);
  // Until the first account exists, registration is open to whoever arrives first, and the
  // server refuses `public` without an operator (ADR 0004, decision 16). Said before anything
  // is written, with the order that works.
  if (existing === null && (config.edgeHost !== undefined || config.exposure === "public")) {
    throw setupError(
      `A fresh install cannot start with the edge or as public: until the first account exists, registration is open to whoever reaches the origin first, and the server refuses MEND_EXPOSURE=public without an operator account. Run mend server setup without --edge and --exposure public, create the first account at http://localhost:${config.appPort}, then run mend server setup --edge <host> and declare the posture.`,
    );
  }
  const secrets: ServerSecrets = {
    ...(savedSecrets ?? createSecrets(runtime)),
    ...(dockerHubToken === undefined ? {} : { dockerHubToken }),
    ...(boatKey.key === undefined ? {} : { boatKey: boatKey.key }),
  };
  // A port something else holds would keep the whole mend container from starting, gateway and
  // all: refused here, before anything changes, rather than Mend not coming up (review nit).
  // Checked on this machine's daemon only, and only for a port the gateway does not have yet.
  const t3Gateway = t3GatewayPlacement(config);
  const t3GatewayBefore = existing === null ? undefined : t3GatewayPlacement(existing.config);
  if (
    t3Gateway !== undefined &&
    (t3Gateway.port !== t3GatewayBefore?.port || t3Gateway.bind !== t3GatewayBefore.bind) &&
    config.dockerEndpoint.startsWith("unix://") &&
    runtime.portTaken !== undefined &&
    (await runtime.portTaken(t3Gateway.port, t3Gateway.bind))
  ) {
    throw setupError(
      `${publishedAddress(t3Gateway.bind, t3Gateway.port)} is already in use on this machine, so the t3code gateway cannot be published there and Mend would not start. Free it, or pick another with --t3-gateway-port <n>`,
    );
  }
  const active = existing === null ? null : storeValue(store.readActive());
  const preview = await checkPreview(
    runtime,
    config,
    existing?.config.preview === undefined
      ? undefined
      : {
          preview: existing.config.preview,
          pem:
            active?.files.previewCertificate === undefined || active.files.previewKey === undefined
              ? undefined
              : { certificate: active.files.previewCertificate, key: active.files.previewKey },
        },
  );
  const macHostVm =
    runtime.platform === "darwin" && namesHostVm(config)
      ? await ensureMacHostVmInstalled(runtime, {
          installId:
            existing?.config.macHostVm?.installId ??
            serverVolumeOwner(Buffer.from(renderIdentity(secrets))).slice(0, 12),
          dockerContext: config.dockerContext,
          helperImage: HOST_HELPER_IMAGE,
          offline: options.offline,
          existing: existing?.config.macHostVm,
        }).catch((cause) => {
          throw setupError(cause instanceof Error ? cause.message : String(cause));
        })
      : undefined;
  const persistedConfig: ServerConfig = macHostVm === undefined ? config : { ...config, macHostVm };
  const generation = persistSetup(store, persistedConfig, secrets, assets, preview.pem);
  const installation: ServerInstallation = {
    directory: generation.directory,
    config: persistedConfig,
    ...(generation.files.edge === undefined
      ? {}
      : { edgeImage: edgeImageOf(generation.files.edge) }),
    ...(generation.files.mirrors === undefined
      ? {}
      : { mirrorImages: mirrorImagesOf(generation.files.mirrors) }),
  };
  await checkComposeImages(runtime, installation);
  const ownership = await claimServerDockerVolumes(runtime, {
    dockerContext: config.dockerContext,
    identityBytes: Buffer.from(generation.files.identity),
    namespace: namespaceOf(config),
  });
  if (ownership._tag === "error") throw setupError(ownership.error.message);
  await checkLocalImages(runtime, installation, options.offline ? "local" : "pull-missing");
  if (config.preview?.mode === "domain") await validateEdge(runtime, installation);
  storeValue(store.activate(generation));
  await startCompose(runtime, installation);
  await initGarage(runtime, installation, secrets);
  const instance = instanceIdOf(secrets.betterAuthSecret);
  await probeHealth(runtime, config, instance);
  runtime.writeLine(reachableLine(config));
  const edgeStarted = edgeStartedLine(config);
  if (edgeStarted !== null) runtime.writeLine(edgeStarted);
  const sshPublication = await sshPublicationLine(runtime, config);
  if (sshPublication !== null) runtime.writeLine(sshPublication);
  if (t3Gateway !== undefined) {
    runtime.writeLine(await observeT3Gateway(runtime, t3Gateway, config.appUrl));
    const origin = await t3GatewayOriginLine(runtime, config);
    if (origin !== null) runtime.writeLine(origin);
  }
  if (config.remoteEndpoints !== undefined && (!options.offline || config.boat !== undefined))
    for (const line of await remoteEndpointLines(
      runtime,
      config.remoteEndpoints,
      config.boat !== undefined,
    ))
      runtime.writeLine(line);
  // Each workspace VM's data disk beside the server's own data (spec §5.4): a warning when one
  // filesystem holds both. Compose has created every volume by now. On macOS, VM disks live on
  // APFS bind mounts checked during ensureMacHostVmInstalled rather than the mend-vm-data volume.
  if (namesHostVm(persistedConfig) && persistedConfig.macHostVm === undefined)
    for (const line of await sharedFilesystemLines(
      runtime,
      persistedConfig.dockerContext,
      [
        { volume: POSTGRES_VOLUME, holds: "Postgres" },
        ...(persistedConfig.bucket === "garage"
          ? [{ volume: "mend-garage", holds: "Garage" }]
          : []),
      ],
      HOST_HELPER_IMAGE,
    ))
      runtime.writeLine(line);
  // Said when this run touched Boat or where sessions run, not on every rerun.
  const boatTouched =
    existing === null ||
    !sameBoat(existing.config.boat, config.boat) ||
    flagOptions.sessionRuntime !== undefined ||
    flagOptions.sessionRuntimes !== undefined ||
    options.boat.apiKeyStdin ||
    options.boat.removeKey ||
    options.boat.organization !== undefined;
  if (boatTouched || boatKey.dropped !== null)
    for (const line of boatNextStepLines(config, boatKey.key, boatKey.dropped))
      runtime.writeLine(line);
  for (const line of preview.lines) runtime.writeLine(line);
  if (config.preview !== undefined) {
    runtime.writeLine(await observePreviewGateway(runtime, config.preview));
    const resolves = await previewDomainLine(runtime, config);
    if (resolves !== null) runtime.writeLine(resolves);
  }
  for (const line of tailnetServeLines(
    existing?.config.preview,
    config.preview,
    tailnet?._tag === "Observed" ? tailnet.served : null,
  ))
    runtime.writeLine(line);
  if (existing?.config.t3GatewayPort !== undefined && config.t3GatewayPort === undefined) {
    runtime.writeLine(
      `The t3code gateway is off. Its state (pairings and the device tokens they hold, queued messages) stays in its volume and comes back if you turn it on again; to remove it: docker --context ${config.dockerContext} volume rm mend_${T3_GATEWAY_VOLUME}`,
    );
  }
  if (existing?.config.edgeHost !== undefined && config.edgeHost === undefined) {
    runtime.writeLine(
      `The edge for ${existing.config.edgeHost} is gone. Its certificate volumes stay until you remove them: docker --context ${config.dockerContext} volume rm mend_mend-edge-data mend_mend-edge-config`,
    );
  }
  for (const line of mirrorsChangedLines(existing?.config.mirrors, config)) runtime.writeLine(line);
  for (const line of workspaceImagesChangedLines(
    existing?.config.workspaceImages,
    config.workspaceImages,
  ))
    runtime.writeLine(line);
  if (
    config.boat !== undefined &&
    (existing?.config.boat?.imageRetention ?? true) !== (config.boat.imageRetention ?? true)
  )
    runtime.writeLine(boatImagesLine(config.boat));
  for (const line of workspaceMemoryChangedLines(
    existing?.config.workspaceMemory,
    config.workspaceMemory,
  ))
    runtime.writeLine(line);
  for (const line of telemetryChangedLines(existing?.config.telemetry, config.telemetry))
    runtime.writeLine(line);
  // A changed URL says how every CLI follows it; otherwise the last word is how to sign in, and
  // the first account only while there is none. Skip during step 1 of a fresh public bootstrap.
  const suppressSignInFooter =
    run.bootstrapForPublic === true || run.finishPublicBootstrap === true;
  const urlChanged = existing !== null && existing.config.appUrl !== config.appUrl;
  const cliHere = suppressSignInFooter
    ? null
    : urlChanged
      ? await followUrlChange(runtime, options, existing.config, config, instance)
      : await offerCliHere(runtime, options, existing?.config ?? null, config, instance);
  const users = suppressSignInFooter ? null : await instanceUsers(runtime, healthOrigin(config));
  if (suppressSignInFooter) {
    // Caller handles operator bootstrap and prints the final HTTPS reset link.
  } else if (users === "none" || (users === null && existing === null)) {
    const served = new URL(config.appUrl);
    if (isLoopbackHost(served.hostname) && runtime.sshSession !== undefined) {
      const port = served.port || String(config.appPort);
      runtime.writeLine(
        "You are connected over SSH, so localhost refers to this server. Forward the port from your laptop:",
      );
      runtime.writeLine(
        `  ssh -L ${port}:127.0.0.1:${port} ${runtime.sshSession.user}@${runtime.sshSession.host}`,
      );
      runtime.writeLine(
        `Then open ${config.appUrl}, create the first account, and run: mend login --url ${config.appUrl}`,
      );
    } else {
      runtime.writeLine(
        `Open ${config.appUrl}, create the first account, then run: mend login --url ${config.appUrl}`,
      );
    }
    // HTTPS run on this machine in front of the loopback bind may face the internet; setup cannot
    // see from where it is reached. A tailnet name is private.
    if (
      config.edgeHost === undefined &&
      isLoopbackBind(config.bind) &&
      !isLoopbackHost(served.hostname) &&
      !served.hostname.endsWith(".ts.net")
    )
      runtime.writeLine(
        `Until that first account exists, anyone who reaches ${config.appUrl} can create it, so it is worth doing that soon.`,
      );
  } else if (urlChanged) {
    // Said by followUrlChange.
  } else if (
    cliHere === null ||
    !cliHere.signedIn ||
    !(await answersAs(runtime, cliHere.url, config.serverVersion, instance))
  ) {
    runtime.writeLine(
      `Open ${config.appUrl} to sign in. To sign in this machine's CLI, run: mend login --url ${config.appUrl}`,
    );
  }
  // Last, where it is read: the server runs, but its sessions cannot until this is changed.
  if (userNamespaces !== null) runtime.writeLine(userNamespaces);
  reportServer(runtime, config, [
    { id: "server", state: "ok", detail: "Exact-version health was observed.", fix: null },
    ...(userNamespaces === null
      ? []
      : [
          {
            id: "user_namespaces",
            state: "todo" as const,
            detail: "The host refuses workspace user namespaces.",
            fix: "Run mend server setup --yes --allow-userns --json.",
          },
        ]),
  ]);
};

/**
 * Whether any account exists, from the instance's signed-out answer (`GET /api/instance`). Null
 * when it did not answer in a way setup can read: nothing observed.
 */
const instanceUsers = async (
  runtime: ServerSetupRuntime,
  origin: string,
): Promise<"none" | "some" | null> => {
  const response = await runtime.fetchText(`${origin}/api/instance`, 3_000);
  if (response.error !== undefined || response.status !== 200) return null;
  try {
    const users = ownFields(JSON.parse(response.body))?.get("users");
    return users === "none" || users === "some" ? users : null;
  } catch {
    return null;
  }
};

/** Whether this Mend answers its health at `url`, from this machine. */
const answersAs = async (
  runtime: ServerSetupRuntime,
  url: string,
  version: string,
  instance: string,
): Promise<boolean> => isThisInstall(await healthAt(runtime, url), version, instance);

const healthAt = async (runtime: ServerSetupRuntime, url: string): Promise<HealthAnswer> =>
  readHealth(await runtime.fetchText(`${url.replace(/\/+$/, "")}/api/health`, 3_000));

/** The URL this machine's CLI uses when `cli.json` names none (main.ts). */
const DEFAULT_CLI_URL = `http://localhost:${DEFAULT_APP_PORT}`;

/**
 * This machine's CLI points where this install does not answer: at another server, or at nothing.
 * Setup offers to point it here (`--yes` answers for a script). A sign-in made at another server
 * that still answers stays behind, so then the offer leads with no. One where nothing answers now
 * carries over on an existing install, as on a URL change, and is dropped on a fresh one, which
 * has no accounts. Returns this machine's sign-in as it stands afterwards.
 */
const offerCliHere = async (
  runtime: ServerSetupRuntime,
  options: SetupOptions,
  existing: ServerConfig | null,
  config: ServerConfig,
  instance: string,
): Promise<SavedCliLogin | null> => {
  if (runtime.savedCliLogin === undefined) return null;
  const saved = runtime.savedCliLogin(runtime.configDir);
  if (runtime.repointCliLogin === undefined) return saved;
  const url = saved?.url ?? DEFAULT_CLI_URL;
  const there = await healthAt(runtime, url);
  if (isThisInstall(there, config.serverVersion, instance)) return saved;
  const signedIn = saved?.signedIn === true;
  const keepSignIn = signedIn && there.kind === "other" && existing !== null;
  const preferred = !(signedIn && there.kind === "mend");
  const what =
    there.kind === "mend" ? `another Mend, ${there.version}, answers` : "nothing answers";
  const signIn = keepSignIn
    ? " Its sign-in carries over."
    : signedIn
      ? ` Its sign-in at ${url} stays behind.`
      : "";
  let move = options.yes && preferred;
  if (!options.yes && runtime.prompter !== undefined) {
    const answer = await askYesNo(
      runtime,
      `This machine's CLI points at ${url}, where ${what}. Point it at ${config.appUrl}?${signIn}`,
      preferred,
      (given) => (given === "" ? preferred : /^y/i.test(given)),
    );
    move = answer === true;
  }
  if (!move) return saved;
  runtime.repointCliLogin(runtime.configDir, config.appUrl, { keepSignIn });
  runtime.writeLine(
    `This machine's CLI now points at ${config.appUrl}${keepSignIn ? "; its sign-in carried over" : ""}.`,
  );
  return { url: config.appUrl, signedIn: keepSignIn };
};

/**
 * Whether a CLI URL reached the install before this run: its URL, the origin setup checks health
 * at, or this machine's loopback on its port while the web was published there.
 */
const reachedBefore = (url: string, before: ServerConfig): boolean => {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.origin === new URL(before.appUrl).origin) return true;
  if (parsed.origin === new URL(healthOrigin(before)).origin) return true;
  const port = parsed.port === "" ? (parsed.protocol === "https:" ? 443 : 80) : Number(parsed.port);
  return (
    isLoopbackHost(parsed.hostname) &&
    port === before.appPort &&
    (isLoopbackBind(before.bind) || before.bind === "0.0.0.0" || before.bind === "::")
  );
};

/**
 * Mend's URL changed: every CLI signed in at the old one is left pointing there. This machine's
 * own, when the old URL no longer answers, is moved with a yes (`--yes` answers it): a device's
 * token is not bound to a URL, so its sign-in carries over. Everyone else is told the command, which
 * is a new sign-in: `mend login --url` asks for a browser authorization.
 * Returns this machine's sign-in as it stands afterwards.
 */
const followUrlChange = async (
  runtime: ServerSetupRuntime,
  options: SetupOptions,
  before: ServerConfig,
  after: ServerConfig,
  instance: string,
): Promise<SavedCliLogin | null> => {
  runtime.writeLine(
    `Mend's URL changed from ${before.appUrl} to ${after.appUrl}. Browsers open ${after.appUrl}. A CLI signed in at the old URL (another account on this machine, another machine) signs in again with mend login --url ${after.appUrl}, which asks for a new browser authorization.`,
  );
  const saved = runtime.savedCliLogin?.(runtime.configDir) ?? null;
  if (
    saved === null ||
    !saved.signedIn ||
    !reachedBefore(saved.url, before) ||
    (await answersAs(runtime, saved.url, after.serverVersion, instance))
  ) {
    return saved;
  }
  let move = options.yes;
  if (!move && runtime.prompter !== undefined) {
    const answer = await askYesNo(
      runtime,
      `This machine's CLI is signed in at ${saved.url}, which no longer answers. Point it at ${after.appUrl}? Its sign-in carries over.`,
      true,
      (given) => !/^n/i.test(given),
    );
    move = answer === true;
  }
  if (move && runtime.repointCliLogin !== undefined) {
    runtime.repointCliLogin(runtime.configDir, after.appUrl);
    runtime.writeLine(
      `This machine's CLI now points at ${after.appUrl}; its sign-in carried over.`,
    );
    return { url: after.appUrl, signedIn: true };
  }
  runtime.writeLine(
    `This machine's CLI still points at ${saved.url}, which no longer answers. Move it with: mend login --url ${after.appUrl}`,
  );
  return saved;
};

const serverVersionParts = (version: string) => {
  const separator = version.indexOf("-");
  return {
    core: (separator < 0 ? version : version.slice(0, separator)).split("."),
    pre: separator < 0 ? [] : version.slice(separator + 1).split("."),
  };
};

const compareNumericIdentifiers = (x: string, y: string): number => {
  if (BigInt(x) === BigInt(y)) return 0;
  return BigInt(x) < BigInt(y) ? -1 : 1;
};

const compareServerVersions = (left: string, right: string): number => {
  const a = serverVersionParts(left);
  const b = serverVersionParts(right);
  for (let index = 0; index < 3; index += 1) {
    const order = compareNumericIdentifiers(a.core[index] ?? "0", b.core[index] ?? "0");
    if (order !== 0) return order;
  }
  if (a.pre.length === 0 || b.pre.length === 0) {
    if (a.pre.length === b.pre.length) return 0;
    return a.pre.length === 0 ? 1 : -1;
  }
  for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index += 1) {
    const x = a.pre[index];
    const y = b.pre[index];
    if (x === undefined || y === undefined) {
      if (x === y) return 0;
      return x === undefined ? -1 : 1;
    }
    if (x === y) continue;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) return compareNumericIdentifiers(x, y);
    if (xn !== yn) return xn ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
};

const composeCommand = async (
  runtime: ServerSetupRuntime,
  installation: ServerInstallation,
  args: ReadonlyArray<string>,
): Promise<CommandOutput> => {
  const output = await runtime.run(
    "docker",
    serverComposeArgs(
      composeTarget(installation),
      args.flatMap((arg) =>
        arg === "--wait"
          ? [arg, "--wait-timeout", String(serverProcessDeadlines.composeWaitSeconds)]
          : [arg],
      ),
    ),
    {
      timeoutMs:
        args[0] === "up"
          ? serverProcessDeadlines.startup
          : args[0] === "stop"
            ? serverProcessDeadlines.stop
            : serverProcessDeadlines.ordinary,
    },
  );
  if (output.status !== 0 || output.error !== undefined)
    throw commandFailure(`Docker Compose ${args[0] ?? "command"} failed`, output);
  return output;
};

const interruptionNotice = (runtime: ServerSetupRuntime): void =>
  runtime.writeLine(
    "Connections will be interrupted. Workspace containers and data are retained, but active work can lose connectivity and may need reconnection. Mend does not stop workspace containers.",
  );

const startInstallation = async (
  runtime: ServerSetupRuntime,
  installation: ServerInstallation,
  secrets: ServerSecrets,
): Promise<void> => {
  await removeStrayServices(runtime, installation);
  startingNotice(runtime, installation.config.serverVersion);
  await composeCommand(runtime, installation, [
    "up",
    "-d",
    "--wait",
    "--pull",
    "never",
    "--no-build",
  ]);
  await initGarage(runtime, installation, secrets);
  await probeHealth(runtime, installation.config, instanceIdOf(secrets.betterAuthSecret));
  runtime.writeLine(reachableLine(installation.config));
};

/** How many completed upgrade backups an upgrade keeps, its own included, unless told otherwise. */
const DEFAULT_KEEP_BACKUPS = 2;

const parseUpgradeOptions = (
  args: ReadonlyArray<string>,
): SetupOptions & { readonly fromPreview: boolean; readonly keepBackups: number } => {
  const fromPreview = args.includes("--from-preview");
  const rest: Array<string> = [];
  let keepBackups = DEFAULT_KEEP_BACKUPS;
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === undefined || flag === "--from-preview") continue;
    if (flag === "--keep-backups") {
      const value = args[index + 1];
      if (value === undefined || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
        throw setupError(
          "--keep-backups takes a whole number: how many upgrade backups to keep, 0 for all.",
        );
      keepBackups = Number(value);
      index += 1;
      continue;
    }
    rest.push(flag);
  }
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index];
    if (flag === "--offline") continue;
    if (flag !== "--version" && flag !== "--assets-dir")
      throw setupError(`Unknown server upgrade option "${flag}".`);
    index += 1;
  }
  const options = parseSetupOptions(rest);
  if (options.version === undefined)
    throw setupError(
      "Upgrade requires --version TARGET. Use --version latest only to request the latest release explicitly.",
    );
  return { ...options, fromPreview, keepBackups };
};

/** Bytes as people read them, in binary units. */
const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
};

/** Why a backup stayed, in the words the operator reads. */
const heldReason = (entry: HeldBackup): string => {
  switch (entry.reason) {
    case "pending":
      return "pending: its upgrade never recorded a healthy target";
    case "unfinished":
      return "unfinished: no complete database dump";
    case "no-outcome":
      return "no recorded outcome: written after a 0.36 backup by a CLI that records none";
    case "unreadable":
      return `unreadable: ${entry.detail ?? "not read"}`;
  }
};

/**
 * After a healthy upgrade: record it, then keep the newest `keep` completed backups (0 keeps all).
 * The upgrade already succeeded, so a pruning failure is reported and never fails the command.
 */
const pruneUpgradeBackups = (
  runtime: ServerSetupRuntime,
  store: ServerStore,
  backup: ServerBackup,
  keep: number,
): void => {
  const marked = backup.markCompleted();
  if (marked._tag === "error") {
    runtime.writeLine(
      `Could not record the upgrade as completed in ${backup.directory}/recovery.json; no backups were removed. ${marked.error.message}`,
    );
    return;
  }
  if (keep === 0) {
    runtime.writeLine("Upgrade backups · all kept (--keep-backups 0)");
    return;
  }
  const pruned = store.pruneBackups(keep, backup, upgradeOrder);
  if (pruned._tag === "error") {
    runtime.writeLine(`Upgrade backups · not pruned: ${pruned.error.message}`);
    return;
  }
  const { removed, kept, held, failed, unsynced } = pruned.value;
  for (const entry of removed)
    runtime.writeLine(
      `Removed upgrade backup ${entry.directory} · ${formatBytes(entry.bytes)}${
        entry.interrupted
          ? " · finishing a removal a crash cut short"
          : entry.legacy
            ? " · from before 0.36, no recorded outcome"
            : ""
      }`,
    );
  const freed = removed.reduce((total, entry) => total + entry.bytes, 0);
  runtime.writeLine(
    `Upgrade backups · removed ${removed.length}${removed.length > 0 ? ` · ${formatBytes(freed)} freed` : ""} · kept ${kept.length} (--keep-backups ${keep})`,
  );
  for (const entry of failed)
    runtime.writeLine(`Could not remove upgrade backup ${entry.directory}: ${entry.message}`);
  if (unsynced !== undefined)
    runtime.writeLine(`Upgrade backups · removals made but not fsynced: ${unsynced}`);
  for (const entry of held)
    runtime.writeLine(`Kept upgrade backup ${entry.directory} · ${heldReason(entry)}`);
};

/**
 * Previews built before the `next` channel (ADR 0015) were numbered X.Y.Z-preview.K, which sorts
 * above every X.Y.Z-next.N and every new-style X.Y.Z-next.N.preview.R: `preview` comes after
 * `next`. A server on one could take neither until X.Y.Z itself. `--from-preview` moves it once, to
 * either, of the same X.Y.Z, after checking the target against every migration the server applied.
 */
const LEGACY_PREVIEW = /^(\d+\.\d+\.\d+)-preview\.(0|[1-9]\d*)$/;
const NEXT_BUILD = /^(\d+\.\d+\.\d+)-next\.(0|[1-9]\d*)(\.preview\.[1-9]\d*)?$/;

export const isPreviewToNext = (from: string, to: string): boolean => {
  const preview = LEGACY_PREVIEW.exec(from);
  const next = NEXT_BUILD.exec(to);
  return preview !== null && next !== null && preview[1] === next[1];
};

/** The order upgrades move in: by version, except that X.Y.Z-preview.K comes before X.Y.Z-next.N. */
const upgradeOrder = (a: string, b: string): number => {
  if (isPreviewToNext(a, b)) return -1;
  if (isPreviewToNext(b, a)) return 1;
  return compareServerVersions(a, b);
};

/**
 * A Mend migration as Effect's migrator stores it: the record key `0107_turn_payer` becomes
 * migration_id 107 and name `turn_payer` in `mend_migrations`.
 */
interface MendMigration {
  readonly id: number;
  readonly name: string;
}

/** A row of Sealant's drizzle journal: its folder name (empty on old rows), folder time and hash. */
interface SealantMigration {
  readonly name: string;
  readonly createdAt: string;
  readonly hash: string;
}

/** Drizzle's folder time: the first 14 digits of the folder name, read as UTC. */
const drizzleMillis = (folder: string): string => {
  const at = (start: number, end: number) => Number(folder.slice(start, end));
  return String(Date.UTC(at(0, 4), at(4, 6) - 1, at(6, 8), at(8, 10), at(10, 12), at(12, 14)));
};

const mendKey = (migration: MendMigration): string =>
  `${String(migration.id).padStart(4, "0")}_${migration.name}`;

/**
 * Why the target image cannot take this server's databases, one line per migration. `manifest` is
 * the image's /app/migrations.txt: `mend <id>_<name>` and `sealant <folder> <sha256>` lines.
 *
 * - A Mend migration the server applied that the target lacks, by id and name.
 * - A Mend migration the target has at or below the highest id applied that the server never ran:
 *   Effect's migrator runs only ids above the highest applied, so it would be skipped for good.
 * - A Sealant migration the server applied that the target lacks (by folder, or by folder time on
 *   an old row without a name), or whose SQL changed since (drizzle's hash).
 *
 * Not detectable: a Mend migration whose code changed under the same id and name. Mend stores no
 * hash of it.
 */
export const migrationProblems = (
  applied: {
    readonly mend: ReadonlyArray<MendMigration>;
    readonly sealant: ReadonlyArray<SealantMigration>;
  },
  manifest: string,
): ReadonlyArray<string> => {
  const mend = new Map<number, string>();
  const sealant = new Map<string, string>();
  const sealantTimes = new Map<string, string>();
  for (const line of manifest.split("\n")) {
    const [kind, entry, hash = ""] = line.trim().split(/\s+/);
    if (entry === undefined) continue;
    if (kind === "mend") {
      const match = /^(\d+)_(.+)$/.exec(entry);
      if (match?.[1] !== undefined && match[2] !== undefined) mend.set(Number(match[1]), match[2]);
    }
    if (kind === "sealant") {
      sealant.set(entry, hash);
      sealantTimes.set(drizzleMillis(entry), hash);
    }
  }
  const problems: Array<string> = [];
  for (const migration of applied.mend) {
    if (mend.get(migration.id) !== migration.name)
      problems.push(`mend ${mendKey(migration)} is applied here and not in the target`);
  }
  const appliedIds = new Set(applied.mend.map((migration) => migration.id));
  const highest = Math.max(0, ...appliedIds);
  for (const [id, name] of [...mend].toSorted(([a], [b]) => a - b)) {
    if (id <= highest && !appliedIds.has(id))
      problems.push(
        `mend ${mendKey({ id, name })} would never run: this server already applied ${highest}`,
      );
  }
  for (const row of applied.sealant) {
    const label = row.name === "" ? `(created ${row.createdAt})` : row.name;
    const hash = row.name === "" ? sealantTimes.get(row.createdAt) : sealant.get(row.name);
    if (hash === undefined) problems.push(`sealant ${label} is applied here and not in the target`);
    else if (hash !== row.hash)
      problems.push(`sealant ${label} changed after this server applied it`);
  }
  return problems;
};

const psqlRows = async (
  runtime: ServerSetupRuntime,
  installation: ServerInstallation,
  database: string,
  query: string,
): Promise<ReadonlyArray<string>> => {
  const output = await composeCommand(runtime, installation, [
    "exec",
    "-T",
    "postgres",
    "psql",
    "--username=postgres",
    `--dbname=${database}`,
    "--no-align",
    "--tuples-only",
    "--field-separator=|",
    "--command",
    query,
  ]);
  return output.stdout.split("\n").filter((line) => line.trim().length > 0);
};

/**
 * Before `--from-preview` touches anything: read what the server applied, from both databases, and
 * what the target image carries. Refuses, with the names, when the target lacks any of them.
 */
const checkPreviewMigrations = async (
  runtime: ServerSetupRuntime,
  existing: ServerInstallation,
  target: ServerConfig,
): Promise<void> => {
  const image = `ghcr.io/sealant-sh/mend:${target.serverVersion}`;
  const listed = await runtime.run(
    "docker",
    [
      "--context",
      target.dockerContext,
      "run",
      "--rm",
      "--entrypoint",
      "cat",
      image,
      "/app/migrations.txt",
    ],
    { timeoutMs: serverProcessDeadlines.ordinary },
  );
  if (listed.status !== 0 || listed.error !== undefined || listed.stdout.trim() === "")
    throw setupError(
      `${image} does not list its migrations (/app/migrations.txt), so --from-preview cannot check them. Nothing was changed.`,
    );
  await composeCommand(runtime, existing, [
    "up",
    "-d",
    "--wait",
    "--pull",
    "never",
    "--no-build",
    "postgres",
  ]);
  const mend = (
    await psqlRows(
      runtime,
      existing,
      "mend",
      "select migration_id, name from mend_migrations order by migration_id",
    )
  ).map((line) => {
    const [id = "", name = ""] = line.split("|");
    return { id: Number(id), name };
  });
  const sealant = (
    await psqlRows(
      runtime,
      existing,
      "sealant_control_plane",
      "select coalesce(name, ''), created_at, hash from drizzle.__drizzle_migrations order by id",
    )
  ).map((line) => {
    const [name = "", createdAt = "", hash = ""] = line.split("|");
    return { name, createdAt, hash };
  });
  const problems = migrationProblems({ mend, sealant }, listed.stdout);
  if (problems.length > 0)
    throw setupError(
      `${image} cannot take this server's databases (${problems.length}): ${problems.join("; ")}. Choose a build that contains every migration this server applied. Nothing was changed.`,
    );
  runtime.writeLine(
    `${image} carries all ${mend.length + sealant.length} migrations this server applied.`,
  );
};

const upgradeServer = async (
  args: ReadonlyArray<string>,
  runtime: ServerSetupRuntime,
  store: ServerStore,
  existing: ServerInstallation,
): Promise<void> => {
  const options = parseUpgradeOptions(args);
  const version = await resolveServerVersion(runtime, options, existing.config);
  const order = compareServerVersions(version, existing.config.serverVersion);
  const previewToNext = isPreviewToNext(existing.config.serverVersion, version);
  if (options.fromPreview && !previewToNext)
    throw setupError(
      "--from-preview moves a server on X.Y.Z-preview.K to a next build or a new-style preview of the same version (X.Y.Z-next.N, X.Y.Z-next.N.preview.R), and nothing else.",
    );
  if (order < 0 && !options.fromPreview)
    throw setupError(
      `Refusing downgrade from ${existing.config.serverVersion} to ${version}. Database migrations may not be reversible.${
        previewToNext
          ? ` ${existing.config.serverVersion} is a preview numbered before the next channel. To move to the next channel once, run mend server upgrade --version ${version} --from-preview; it first checks that ${version} carries every migration this server applied.`
          : ""
      }`,
    );
  if (order === 0) {
    runtime.writeLine(
      `Mend is already pinned to ${version}. Use mend server start to retry startup; no upgrade was performed.`,
    );
    return;
  }
  const previous = storeValue(store.readActive());
  if (previous === null) throw setupError("The active server generation is missing.");
  const assets = await resolveAssets(runtime, version, existing, store, options);
  checkSshBindAsset({ ...existing.config, serverVersion: version }, assets.compose);
  // The target generation is always on the current contract: a v1 install loses its registry
  // port here (v2 bundles publish none) while its identity, and so its volume ownership, is
  // carried over byte for byte. The bucket follows the target's compose asset: an upgrade
  // across the capture store gains Garage here and claims its volume below.
  const {
    registryPort: _legacyRegistryPort,
    bucket: _previousBucket,
    ...carried
  } = existing.config;
  const bucket = composeBucket(assets.compose);
  checkRemoteEndpointsAsset(carried, bucket);
  const config: ServerConfig = {
    ...carried,
    assetContract: ASSET_CONTRACT,
    serverVersion: version,
    ...(bucket === undefined ? {} : { bucket }),
    // An install from before the mirrors gains both here; one that turned a mirror off keeps it off.
    mirrors: carried.mirrors ?? DEFAULT_MIRRORS,
  };
  // The identity has no Docker Hub token or Boat key; the install keeps them in its server.env.
  const previousSecrets = parseSecrets(previous.files.env);
  const previousToken = previousSecrets.dockerHubToken;
  const secrets: ServerSecrets = {
    ...parseSecrets(previous.files.identity),
    ...(previousToken === undefined ? {} : { dockerHubToken: previousToken }),
    ...(previousSecrets.boatKey === undefined ? {} : { boatKey: previousSecrets.boatKey }),
  };
  // The edge and the posture are in `carried`, so the target renders the same overlays from the
  // same config, with this CLI's copy of the edge files. Identity bytes come only from the old
  // generation.
  const files = generationFiles(
    config,
    secrets,
    assets,
    previous.files.previewCertificate === undefined || previous.files.previewKey === undefined
      ? undefined
      : { certificate: previous.files.previewCertificate, key: previous.files.previewKey },
    previous.files.identity,
  );
  // Parse the proposed pair before publication.
  const parsed = parseServerConfig(files.config);
  if (renderSecrets(parseSecrets(files.env), parsed) !== files.env)
    throw setupError("Invalid upgrade configuration.");
  const edgeImage = {
    ...(files.edge === undefined ? {} : { edgeImage: edgeImageOf(files.edge) }),
    ...(files.mirrors === undefined ? {} : { mirrorImages: mirrorImagesOf(files.mirrors) }),
  };
  await checkLocalImages(
    runtime,
    { config, ...edgeImage },
    options.offline ? "local" : "pull-missing",
  );
  await checkComposeImages(runtime, existing);
  // The previous generation stays the real preview, so a failure before activation recovers it.
  if (options.fromPreview) await checkPreviewMigrations(runtime, existing, config);
  const target = storeValue(store.prepare(files));
  const installation: ServerInstallation = { directory: target.directory, config, ...edgeImage };
  await checkComposeImages(runtime, installation);
  // The Garage volume arrives with the bundle that carries it: claim it under the unchanged
  // identity before anything starts. Claiming is idempotent for the volumes that already exist.
  if (config.bucket === "garage" && existing.config.bucket !== "garage") {
    const ownership = await claimServerDockerVolumes(runtime, {
      dockerContext: config.dockerContext,
      identityBytes: Buffer.from(previous.files.identity),
      namespace: namespaceOf(config),
    });
    if (ownership._tag === "error") throw setupError(ownership.error.message);
  }
  const running = await composeCommand(runtime, existing, [
    "ps",
    "--status",
    "running",
    "--services",
  ]);
  const appWasRunning = running.stdout.trim().split(/\s+/).includes("mend");
  const backup = storeValue(store.createBackup(previous, target));
  interruptionNotice(runtime);
  runtime.writeLine(
    `Upgrade recovery files: ${backup.directory}. Keep the previous generation: ${previous.directory}`,
  );
  try {
    await composeCommand(runtime, existing, ["stop", "--timeout", "30", "mend"]);
    await composeCommand(runtime, existing, [
      "up",
      "-d",
      "--wait",
      "--pull",
      "never",
      "--no-build",
      "postgres",
    ]);
    const dumped = await runtime.run(
      "docker",
      serverComposeArgs(composeTarget(existing), [
        "exec",
        "-T",
        "postgres",
        "pg_dumpall",
        "--username=postgres",
      ]),
      { stdoutFile: backup.partialFile, timeoutMs: serverProcessDeadlines.dump },
    );
    // Dump stderr can include SQL or credentials. Do not put it in a terminal error.
    if (dumped.status !== 0 || dumped.error !== undefined)
      throw setupError(
        "Database backup failed or timed out. The partial dump is not a usable backup.",
      );
    storeValue(backup.complete());
    storeValue(store.activate(target));
  } catch (cause) {
    // No target startup has been attempted. Even a failed activation fsync may have moved active.
    const restored = store.activate(previous);
    let recovery = "Previous pin retained; the app was already stopped.";
    if (restored._tag === "error")
      recovery =
        "Could not reselect the previous generation. Inspect active before retrying any command.";
    else if (appWasRunning) {
      try {
        await startInstallation(runtime, existing, secrets);
        recovery = "Previous pin and app recovered.";
      } catch {
        recovery =
          "Previous pin retained, but the old app could not recover. Run mend server start after fixing Docker.";
      }
    }
    const reason = cause instanceof Error ? cause.message : "Upgrade preparation failed.";
    throw setupError(
      `${reason} ${recovery} Recovery files: ${backup.directory}. Target startup was not attempted.`,
    );
  }
  // Activation is the write-ahead boundary: after this point assume migrations may have run.
  // Never select the old generation or restore its database in response to any startup failure.
  try {
    await startInstallation(runtime, installation, secrets);
  } catch {
    throw setupError(
      `Mend ${version} startup, exact-version health or registry verification failed; migrations may have begun. The target pin remains active. Do NOT downgrade or restore the database automatically. Run mend server logs --tail 100 and mend server status; fix the target, then mend server start --offline. Previous generation: ${previous.directory}. Target generation: ${target.directory}. Database backup and recovery record: ${backup.directory}.`,
    );
  }
  runtime.writeLine(`Upgraded to ${version}. Retained database backup: ${backup.directory}`);
  if (config.macHostVm !== undefined) {
    await upgradeMacHostVm(runtime, config.macHostVm, options.offline).catch((cause) => {
      runtime.writeLine(
        `Warning: could not update macOS host-vm helper: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    });
  }
  for (const line of mirrorsChangedLines(existing.config.mirrors, config)) runtime.writeLine(line);
  pruneUpgradeBackups(runtime, store, backup, options.keepBackups);
};

/**
 * Caddy's data volume holds one directory per issuer, and under it `<host>/<host>.crt` once a
 * certificate was obtained. The path, or null when Caddy holds none for the host yet. The edge
 * image ships BusyBox, so one `sh -c` with a glob is the whole question.
 */
const observeEdgeCertificate = async (
  runtime: ServerSetupRuntime,
  installation: ServerInstallation,
  host: string,
): Promise<EdgeCertificate> => {
  const listed = await runtime.run(
    "docker",
    serverComposeArgs(composeTarget(installation), [
      "exec",
      "-T",
      "edge",
      "sh",
      "-c",
      `ls /data/caddy/certificates/*/${host}/${host}.crt`,
    ]),
    { timeoutMs: serverProcessDeadlines.ordinary },
  );
  if (listed.error !== undefined) return { kind: "unavailable", reason: listed.error };
  if (listed.status !== 0) {
    // `ls` on a glob that matched nothing: the file is not there. Anything else was not a look.
    return /No such file or directory/.test(listed.stderr)
      ? { kind: "none" }
      : {
          kind: "unavailable",
          reason: listed.stderr.trim() || `exit ${listed.status ?? "unknown"}`,
        };
  }
  const file = listed.stdout.trim().split("\n")[0];
  return file === undefined || file === "" ? { kind: "none" } : { kind: "observed", file };
};

/**
 * The operator's two gate reports, through this machine's saved sign-in when it is to this
 * install. Read over Mend's own port with the bearer, the way the health probe reads. Lines to
 * print, or the reason they could not be read, as a fact.
 */
/**
 * The operator's reads of the running server, through this machine's saved sign-in when it is to
 * this install, over Mend's own port with the bearer, the way the health probe reads. `read`
 * answers the decoded body, or a line saying why it was not read.
 */
type OperatorReader =
  | { readonly _tag: "reader"; readonly read: (route: string) => Promise<unknown> }
  | { readonly _tag: "no-login" }
  | { readonly _tag: "unread"; readonly why: string };

const operatorReader = (
  runtime: ServerSetupRuntime,
  installation: ServerInstallation,
): OperatorReader => {
  const login = runtime.readLogin?.(runtime.configDir) ?? null;
  if (login === null) return { _tag: "no-login" };
  let loginOrigin: string;
  try {
    loginOrigin = new URL(login.url).origin;
  } catch {
    return {
      _tag: "unread",
      why: `the saved sign-in's URL "${login.url}" is not a URL · not read`,
    };
  }
  if (loginOrigin !== installation.config.appUrl) {
    return {
      _tag: "unread",
      why: `this machine is signed in to ${loginOrigin}, not ${installation.config.appUrl} · not read`,
    };
  }
  const headers = { Authorization: `Bearer ${login.token}` };
  // The answer's JSON, or its text when it is not JSON.
  const read = async (route: string): Promise<unknown> => {
    const response = await runtime.fetchText(
      `${healthOrigin(installation.config)}/api${route}`,
      5_000,
      headers,
    );
    if (response.error !== undefined) return `${route} · not read: ${response.error}`;
    if (response.status === 404)
      return `${route} · 404: the signed-in account does not hold the operator role`;
    if (response.status < 200 || response.status >= 300)
      return `${route} · not read: HTTP ${response.status}`;
    try {
      return JSON.parse(response.body);
    } catch {
      return `${route} · not read: the answer is not JSON`;
    }
  };
  return { _tag: "reader", read };
};

/** The operator's two gate reports. Lines to print, or the reason they could not be read, as a fact. */
const operatorReportLines = async (
  reader: OperatorReader,
  installation: ServerInstallation,
): Promise<ReadonlyArray<string>> => {
  if (reader._tag === "no-login")
    return [
      `gate items · every item with its detail needs the operator's sign-in on this machine: mend login --url ${installation.config.appUrl}, then mend server status again, or mend operator gate and mend operator exposure`,
    ];
  if (reader._tag === "unread") return [`gate items · ${reader.why}`];
  const { read } = reader;
  const lines: Array<string> = [];
  const gate = await read("/operator/gate");
  const gateItems = Array.isArray(gate) ? gate.flatMap(gateItemOf) : null;
  if (typeof gate === "string") lines.push(`gate items · ${gate}`);
  else if (gateItems === null || gateItems.length === 0)
    lines.push("gate items · /operator/gate answered in a shape this CLI does not read");
  else lines.push("multi mode gate, as the server reports each item:", ...renderGate(gateItems));
  const exposure = await read("/operator/exposure");
  const report = exposureReportOf(exposure);
  if (typeof exposure === "string") lines.push(`gate items · ${exposure}`);
  else if (report === null)
    lines.push("gate items · /operator/exposure answered in a shape this CLI does not read");
  else
    lines.push("public exposure gate, as the server reports each item:", ...renderExposure(report));
  return lines;
};

const gateItemOf = (
  value: unknown,
): ReadonlyArray<{
  readonly id: string;
  readonly ok: boolean;
  readonly detail: string;
  readonly fix: string | null;
}> => {
  const fields = ownFields(value);
  const id = fields?.get("id");
  const ok = fields?.get("ok");
  const detail = fields?.get("detail");
  const fix = fields?.get("fix");
  return typeof id === "string" &&
    typeof ok === "boolean" &&
    typeof detail === "string" &&
    (fix === null || typeof fix === "string")
    ? [{ id, ok, detail, fix: fix ?? null }]
    : [];
};

type ExposureReport = Parameters<typeof renderExposure>[0];
type ExposureItem = ExposureReport["items"][number];

const isEstablished = (value: unknown): value is ExposureItem["established"] =>
  value === "observed" || value === "carried" || value === "declared" || value === "open";

const exposureItemOf = (value: unknown): ReadonlyArray<ExposureItem> => {
  const fields = ownFields(value);
  const id = fields?.get("id");
  const established = fields?.get("established");
  const detail = fields?.get("detail");
  const fix = fields?.get("fix");
  const blocksStart = fields?.get("blocksStart");
  return typeof id === "string" &&
    isEstablished(established) &&
    typeof detail === "string" &&
    (fix === null || typeof fix === "string") &&
    typeof blocksStart === "boolean"
    ? [{ id, established, detail, fix: fix ?? null, blocksStart }]
    : [];
};

const exposureReportOf = (value: unknown): ExposureReport | null => {
  const fields = ownFields(value);
  const declared = fields?.get("declared");
  const items = fields?.get("items");
  if (typeof declared !== "string" || !isExposure(declared) || !Array.isArray(items)) return null;
  const parsed = items.flatMap(exposureItemOf);
  return parsed.length === items.length && parsed.length > 0 ? { declared, items: parsed } : null;
};

/**
 * One look at each mirror the install runs: whether its container runs, the bytes on its volume
 * (`du` inside the container), and its traffic. The npm mirror's comes from its own log of the last
 * 24 hours, one line per request; the Docker mirror's from the registry's proxy counters, which
 * count from the container's start. Every read is bounded and none is fatal: what could not be
 * read is said, never guessed.
 */
const mirrorStatusLines = async (
  runtime: ServerSetupRuntime,
  installation: ServerInstallation,
  runningServices: ReadonlyArray<string>,
): Promise<ReadonlyArray<string>> => {
  const mirrors = installation.config.mirrors;
  if (mirrors === undefined) return [];
  const run = (args: ReadonlyArray<string>) =>
    runtime.run("docker", serverComposeArgs(composeTarget(installation), args), {
      timeoutMs: serverProcessDeadlines.ordinary,
    });
  const failed = (output: CommandOutput): string | null =>
    output.status !== 0 || output.error !== undefined ? outputDetail(output) : null;
  const diskOf = async (service: string, directory: string) => {
    const probe = await run(["exec", "-T", service, "sh", "-c", mirrorDiskProbe(directory)]);
    return failed(probe) ?? mirrorDiskOf(probe.stdout) ?? "du and df answered nothing readable";
  };
  const lines: Array<string> = [];
  const npmRunning = runningServices.includes("npm-mirror");
  if (mirrors.npm === null || !npmRunning) {
    lines.push(observedNpmMirrorLine(mirrors, { running: false, disk: "", traffic: "" }));
  } else {
    const log = await run([
      "logs",
      "--no-color",
      "--no-log-prefix",
      "--since",
      "24h",
      "npm-mirror",
    ]);
    lines.push(
      observedNpmMirrorLine(mirrors, {
        running: true,
        disk: await diskOf("npm-mirror", "/var/cache/npm-mirror"),
        traffic: failed(log) ?? npmMirrorTraffic(log.stdout),
      }),
    );
  }
  const dockerRunning = runningServices.includes("docker-mirror");
  if (mirrors.docker === null || !dockerRunning) {
    lines.push(
      observedDockerMirrorLine(mirrors, { running: false, disk: "", traffic: "", startedAt: null }),
    );
  } else {
    const metrics = await run([
      "exec",
      "-T",
      "docker-mirror",
      "wget",
      "-q",
      "-O",
      "-",
      "http://127.0.0.1:5001/metrics",
    ]);
    const started = await runtime.run("docker", [
      "--context",
      installation.config.dockerContext,
      "container",
      "inspect",
      "--format",
      "{{.State.StartedAt}}",
      DOCKER_MIRROR_CONTAINER,
    ]);
    const startedAt = failed(started) === null ? started.stdout.trim().replace(/\.\d+Z$/, "Z") : "";
    lines.push(
      observedDockerMirrorLine(mirrors, {
        running: true,
        disk: await diskOf("docker-mirror", "/var/lib/registry"),
        traffic:
          failed(metrics) ??
          dockerMirrorTraffic(metrics.stdout) ??
          "the registry reported no proxy counters",
        startedAt: startedAt === "" ? null : startedAt,
      }),
    );
  }
  return lines;
};

const serverStatus = async (
  runtime: ServerSetupRuntime,
  installation: ServerInstallation,
): Promise<void> => {
  const { config } = installation;
  runtime.writeLine(`Pinned Mend ${config.serverVersion} at ${config.appUrl}`);
  runtime.writeLine(`Active generation: ${installation.directory}`);
  // What this install declares, from its own config: facts about the generation, whatever runs.
  for (const line of declaredPostureLines(config)) runtime.writeLine(line);
  const resolves = await previewDomainLine(runtime, config);
  if (resolves !== null) runtime.writeLine(resolves);
  runtime.writeLine(workspaceImagesLine(config.workspaceImages));
  runtime.writeLine(workspaceMemoryLine(config.workspaceMemory));
  runtime.writeLine(telemetryLine(config.telemetry));
  if (config.boat !== undefined) runtime.writeLine(boatImagesLine(config.boat));
  if (config.macHostVm !== undefined) {
    for (const line of await observeMacVmdStatusLines(runtime, config.macHostVm)) {
      runtime.writeLine(line);
    }
  }
  const state = await composeCommand(runtime, installation, ["ps", "--all"]);
  runtime.writeLine(state.stdout.trim() || "No Compose containers found. Run mend server start.");
  const running = await composeCommand(runtime, installation, [
    "ps",
    "--status",
    "running",
    "--services",
  ]);
  const runningServices = running.stdout.trim().split(/\s+/);
  for (const { service } of tailscaleServices(config)) {
    const address = service === "tailscale-web" ? config.appUrl : config.t3GatewayUrl;
    runtime.writeLine(
      `Managed Tailscale · ${service} · ${address} · ${runningServices.includes(service) ? "container running" : "container stopped"}`,
    );
  }
  if (config.edgeHost !== undefined) {
    const edgeRunning = runningServices.includes("edge");
    runtime.writeLine(
      observedEdgeLine(config.edgeHost, {
        running: edgeRunning,
        certificate: edgeRunning
          ? await observeEdgeCertificate(runtime, installation, config.edgeHost)
          : { kind: "unavailable", reason: "the edge is not running, so its data was not read" },
      }),
    );
  }
  for (const line of await mirrorStatusLines(runtime, installation, runningServices))
    runtime.writeLine(line);
  if (config.preview !== undefined && runningServices.includes("mend"))
    runtime.writeLine(await observePreviewGateway(runtime, config.preview));
  const t3Gateway = t3GatewayPlacement(config);
  if (t3Gateway !== undefined && runningServices.includes("mend")) {
    const gateway = await runtime.fetchText(
      `${t3Gateway.probeUrl}/.well-known/t3/environment`,
      2_000,
    );
    const at = new URL(t3Gateway.probeUrl).host;
    runtime.writeLine(
      gateway.error === undefined && gateway.status === 200
        ? `t3code gateway · observed answering at ${at} from this machine · T3 Code's Remote link takes ${t3Gateway.url}`
        : `t3code gateway · not observed at ${at} from this machine · mend server logs shows what it said`,
    );
  }
  if (!runningServices.includes("mend")) {
    runtime.writeLine("Mend is stopped. No health claim was made.");
    reportServer(runtime, config, [
      {
        id: "server",
        state: "todo",
        detail: "Mend is stopped. No health claim was made.",
        fix: "Run mend server start.",
      },
    ]);
    return;
  }
  const response = await runtime.fetchText(`${healthOrigin(config)}/api/health`, 2_000);
  let fields: ReadonlyMap<string, unknown> | null = null;
  let body: unknown = null;
  try {
    body = JSON.parse(response.body);
    fields = ownFields(body);
  } catch {
    /* Invalid health is not readiness. */
  }
  if (
    response.error !== undefined ||
    response.status < 200 ||
    response.status >= 300 ||
    fields?.get("status") !== "ok" ||
    fields.get("version") !== config.serverVersion
  ) {
    reportServer(runtime, config, [
      {
        id: "health",
        state: "failed",
        detail: "Exact-version health was not observed.",
        fix: "Run mend server logs --tail 100.",
      },
    ]);
    throw setupError(
      `Mend is running but exact-version health for ${config.serverVersion} was not observed. Check mend server logs --tail 100.`,
    );
  }
  runtime.writeLine(reachableLine(config));
  // What the running server reports, beside what was declared above.
  for (const line of observedPostureLines(config, healthPosture(body))) runtime.writeLine(line);
  const reader = operatorReader(runtime, installation);
  for (const line of await operatorReportLines(reader, installation)) runtime.writeLine(line);
  const sessions = await sessionStatusLines(runtime, installation, reader);
  for (const line of sessions) runtime.writeLine(statusLineText(line));
  if (runtime.observe !== undefined) {
    const userNamespaces = !offeredSessionRuntimes(config).includes("docker")
      ? null
      : await observeHostUserNamespaces(runtime, config.dockerContext);
    reportServer(runtime, config, [
      { id: "server", state: "ok", detail: "Exact-version health was observed.", fix: null },
      ...(userNamespaces !== null && !userNamespaces.allowed
        ? [
            {
              id: "user_namespaces",
              state: "todo" as const,
              detail: "The host refuses workspace user namespaces.",
              fix: "Run mend server setup --yes --allow-userns --json.",
            },
          ]
        : []),
      ...sessions
        .filter((line) => line.state === "failed")
        .map((line) => ({
          id: line.label.replace(/\s+/g, "_"),
          state: "todo" as const,
          detail: line.detail,
          fix: line.fix,
        })),
    ]);
  }
};

/** A status line as `mend server status` prints it: the fact, then what to do after an arrow. */
const statusLineText = (line: StatusLine): string =>
  `${line.label} · ${line.detail}${line.fix === null ? "" : ` → ${line.fix}`}`;

const decodeServerBoat = Schema.decodeUnknownOption(Schema.toCodecJson(ServerBoatFacts));

/**
 * Where sessions run and how Boat is doing (SLNT-799). What the server offers is its own config.
 * The two public addresses are asked from this machine, as setup asks them. The server's own Boat
 * key, whether Sealant lists Boat and the gateway come from the running server's machine view,
 * which only its operator reads; without that sign-in, what the config declares is said.
 */
const sessionStatusLines = async (
  runtime: ServerSetupRuntime,
  installation: ServerInstallation,
  reader: OperatorReader,
): Promise<ReadonlyArray<StatusLine>> => {
  const { config } = installation;
  const offered = offeredSessionRuntimes(config);
  const lines: Array<StatusLine> = [
    sessionRuntimesLine({ offered, default: config.sessionRuntime ?? offered[0] ?? "docker" }),
  ];
  if (config.remoteEndpoints !== undefined)
    for (const address of await observeBoatAddresses(runtime, config.remoteEndpoints))
      lines.push(boatAddressLine(address, "this machine"));
  if (config.boat === undefined || !offered.includes("boat")) return lines;
  const machine = reader._tag === "reader" ? await reader.read("/machine") : null;
  const boat: unknown =
    typeof machine === "object" && machine !== null ? Reflect.get(machine, "boat") : undefined;
  const facts = boat === undefined ? null : decodeServerBoat(boat);
  if (facts !== null && facts._tag === "Some") {
    const observed = serverBoatLines({
      facts: { ...facts.value, addresses: [] },
      now: new Date(),
      from: "the server",
      gatewayDeclared: config.boat.resources,
    });
    return [...lines, ...observed];
  }
  const why =
    reader._tag === "no-login"
      ? `what Sealant last observed of it, and whether a worker launches Boat, needs the operator's sign-in on this machine: mend login --url ${config.appUrl}, then mend server status again`
      : reader._tag === "unread"
        ? reader.why
        : typeof machine === "string"
          ? machine
          : "the server's machine view carried no Boat facts: the signed-in account does not hold the operator role, or the server predates them";
  lines.push({
    label: "boat key",
    state: "info",
    detail: `${installation.serverBoatKey === true ? "this server has a Boat key of its own" : "this server has no Boat key of its own"} · declared · ${why}`,
    fix: null,
  });
  const gateway = boatGatewayLine({ state: "unread", reason: "not read" }, config.boat.resources);
  if (gateway !== null) lines.push(gateway);
  return lines;
};

/** `mend server logs --service`: the bundle's processes each name reads, `all` the containers. */
export const SERVER_LOG_SERVICES = {
  all: null,
  worker: ["sealant-worker"],
  api: ["mend-api"],
  "sealant-api": ["sealant-api", "sealant-migrate"],
  web: ["mend-web"],
  ssh: ["sealant-ssh-gateway"],
  t3: ["mend-t3-gateway"],
  supervisor: ["supervisor"],
} as const satisfies Record<string, ReadonlyArray<string> | null>;
type ServerLogService = keyof typeof SERVER_LOG_SERVICES;

const isServerLogService = (value: string): value is ServerLogService =>
  Object.hasOwn(SERVER_LOG_SERVICES, value);

const SERVER_LOGS_USAGE = `usage: mend server logs [--tail N] [--follow] [--service ${Object.keys(SERVER_LOG_SERVICES).join("|")}], where N is 1..1000`;

/** How often `--follow --service` reads what the bundle kept since its last read. */
const SERVER_LOG_FOLLOW_MS = 1_000;
/** What `scripts/bundle-logs.mjs` writes its cursor after. */
const SERVER_LOG_CURSOR = "mend-log-cursor ";
/** A follow with no end: the longest deadline a process may have. */
const FOLLOW_DEADLINE_MS = 2_147_483_647;

export interface ServerLogsOptions {
  readonly tail: number;
  readonly follow: boolean;
  readonly service: ServerLogService;
}

/** `mend server logs`' arguments; a string says what was wrong. */
export const parseServerLogsArgs = (args: ReadonlyArray<string>): ServerLogsOptions | string => {
  let tail = 100;
  let follow = false;
  let service: ServerLogService = "all";
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    const flag = arg === "-f" ? "--follow" : arg;
    if (seen.has(flag)) return `${flag} is given twice. ${SERVER_LOGS_USAGE}`;
    seen.add(flag);
    if (flag === "--follow") {
      follow = true;
      continue;
    }
    if (flag === "--tail") {
      const value = args[index + 1];
      index += 1;
      if (value === undefined || !/^\d+$/.test(value)) return SERVER_LOGS_USAGE;
      tail = Number(value);
      if (tail < 1 || tail > 1000) return SERVER_LOGS_USAGE;
      continue;
    }
    if (flag === "--service") {
      const value = args[index + 1];
      index += 1;
      if (value === undefined || !isServerLogService(value)) return SERVER_LOGS_USAGE;
      service = value;
      continue;
    }
    return SERVER_LOGS_USAGE;
  }
  return { tail, follow, service };
};

/**
 * `mend server logs`: the installation's container logs (`--service all`, the default), or what
 * the Mend bundle kept of one of its processes (`--service worker` and the rest), which it reads in
 * the Mend container (`scripts/bundle-logs.mjs`). `--follow` keeps printing until Ctrl+C: Compose
 * follows the containers itself; a process's records are read again every second, so nothing is
 * left running in the container once it stops.
 */
const serverLogs = async (
  args: ReadonlyArray<string>,
  runtime: ServerSetupRuntime,
  installation: ServerInstallation,
): Promise<void> => {
  const options = parseServerLogsArgs(args);
  if (typeof options === "string") throw setupError(options);
  const interruption = options.follow ? runtime.interruption?.() : undefined;
  if (options.follow && interruption === undefined)
    throw setupError(
      "This terminal cannot be interrupted, so mend server logs cannot follow here.",
    );
  try {
    const services = SERVER_LOG_SERVICES[options.service];
    if (services === null) {
      const logs = ["logs", "--no-color", "--tail", String(options.tail)];
      if (interruption === undefined) {
        const output = await composeCommand(runtime, installation, logs);
        runtime.writeLine(output.stdout.trimEnd());
        if (output.stderr !== "") runtime.writeLine(output.stderr.trimEnd());
        return;
      }
      // Compose prints as the containers do; Ctrl+C ends it, and that is not a failure.
      const output = await runtime.run(
        "docker",
        serverComposeArgs(composeTarget(installation), [...logs, "--follow"]),
        { timeoutMs: FOLLOW_DEADLINE_MS, stdout: "inherit", signal: interruption.signal },
      );
      if (!interruption.signal.aborted && (output.status !== 0 || output.error !== undefined))
        throw commandFailure("Docker Compose logs failed", output);
      return;
    }
    const read = async (extra: ReadonlyArray<string>) => {
      const output = await runtime.run(
        "docker",
        serverComposeArgs(composeTarget(installation), [
          "exec",
          "-T",
          "mend",
          "node",
          "/app/scripts/bundle-logs.mjs",
          "--service",
          services.join(","),
          ...extra,
        ]),
        { timeoutMs: serverProcessDeadlines.ordinary },
      );
      if (output.status !== 0 || output.error !== undefined) {
        if (/Cannot find module|ERR_MODULE_NOT_FOUND/.test(output.stderr))
          throw setupError(
            "This Mend keeps no per-process logs. Upgrade it with mend server upgrade, or read every container with mend server logs --service all.",
          );
        throw commandFailure("Reading the Mend container's process logs failed", output);
      }
      const cursorLine = output.stderr
        .split("\n")
        .find((line) => line.startsWith(SERVER_LOG_CURSOR));
      if (output.stdout !== "") runtime.writeLine(output.stdout.trimEnd());
      return cursorLine?.slice(SERVER_LOG_CURSOR.length) ?? null;
    };
    let cursor = await read(["--tail", String(options.tail)]);
    if (interruption === undefined) return;
    while (!interruption.signal.aborted) {
      await Promise.race([
        runtime.sleep(SERVER_LOG_FOLLOW_MS),
        new Promise((resolve) =>
          interruption.signal.addEventListener("abort", resolve, { once: true }),
        ),
      ]);
      if (interruption.signal.aborted) break;
      cursor =
        cursor === null
          ? await read(["--tail", String(options.tail)])
          : ((await read(["--cursor", cursor])) ?? cursor);
    }
  } finally {
    interruption?.release();
  }
};

const manageServer = async (
  command: string,
  args: ReadonlyArray<string>,
  runtime: ServerSetupRuntime,
  store: ServerStore,
): Promise<void> => {
  const installation = storeValue(readServerInstallation(store));
  if (installation === null)
    throw setupError(
      "No Mend server is configured. Run mend server setup explicitly to install one.",
    );
  // Lifecycle commands only verify. Missing volumes must never become allocation permission.
  const identity = storeValue(store.readIdentity());
  if (identity === null) throw setupError("The persisted server identity is missing.");
  const ownership = await verifyServerDockerVolumes(runtime, {
    dockerContext: installation.config.dockerContext,
    identityBytes: Buffer.from(identity),
    namespace: namespaceOf(installation.config),
  });
  if (ownership._tag === "error") throw setupError(ownership.error.message);
  const secrets = parseSecrets(identity);
  if (command === "upgrade") return upgradeServer(args, runtime, store, installation);
  if (command === "logs") return serverLogs(args, runtime, installation);
  if (
    args.length !== 0 &&
    !(
      (command === "start" || command === "restart") &&
      args.length === 1 &&
      args[0] === "--offline"
    )
  ) {
    throw setupError(
      `usage: mend server ${command}${command === "start" || command === "restart" ? " [--offline]" : ""}`,
    );
  }
  if (command === "status") return serverStatus(runtime, installation);
  if (command === "stop") {
    interruptionNotice(runtime);
    await composeCommand(runtime, installation, ["stop", "--timeout", "30"]);
    const stopped = [
      "Mend",
      "Postgres",
      ...(installation.config.bucket === "garage" ? ["Garage"] : []),
      ...(installation.config.edgeHost === undefined ? [] : ["the edge"]),
      ...mirrorServices(installation.config.mirrors).map((service) =>
        service === "npm-mirror" ? "the npm mirror" : "the Docker mirror",
      ),
    ];
    runtime.writeLine(
      `${stopped.slice(0, -1).join(", ")} and ${stopped.at(-1)} stopped. Volumes, configuration and workspace containers are retained.`,
    );
    return;
  }
  await checkLocalImages(runtime, installation);
  if (command === "restart") {
    interruptionNotice(runtime);
    await composeCommand(runtime, installation, ["stop", "--timeout", "30", "mend"]);
  }
  await startInstallation(runtime, installation, secrets);
};

/** Capture host configuration once; all child commands use the controlled server environment. */
export const nodeServerRuntime = (): ServerSetupRuntime => {
  const environment = { ...process.env };
  const home = os.homedir();
  const configHome = environment["XDG_CONFIG_HOME"] ?? path.join(home, ".config");
  const macVmdBundlePath = environment["MEND_MAC_VMD_BUNDLE"]?.trim();
  const uid = process.getuid?.();
  return {
    configDir: path.join(configHome, "mend"),
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    homeDir: home,
    ...(uid === undefined ? {} : { uid }),
    ...(macVmdBundlePath === undefined || macVmdBundlePath === "" ? {} : { macVmdBundlePath }),
    cliVersion: cliVersion(),
    run: (command, args, options) => runServerProcess(command, args, environment, options),
    interruption: () => {
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      return {
        signal: controller.signal,
        release: () => {
          process.removeListener("SIGINT", stop);
          process.removeListener("SIGTERM", stop);
        },
      };
    },
    fetchText: async (url, timeoutMs, headers) => {
      try {
        const response = await fetch(url, {
          signal: AbortSignal.timeout(timeoutMs),
          ...(headers === undefined ? {} : { headers }),
        });
        return { status: response.status, body: await response.text() };
      } catch (cause) {
        return {
          status: 0,
          body: "",
          error: cause instanceof Error ? cause.message : String(cause),
        };
      }
    },
    randomBytes,
    sleep: (milliseconds) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)),
    writeLine: (line) => process.stdout.write(`${redactCredentials(line)}\n`),
    kvmDevice: () => fs.existsSync("/dev/kvm"),
    dockerDaemonFacts: hostDockerDaemonFacts,
    readLogin: (configDir) => savedLogin(configDir, environment),
    savedCliLogin: savedCliLoginHere,
    repointCliLogin: repointCliLoginHere,
    ...(() => {
      const sshConn = environment["SSH_CONNECTION"]?.trim();
      const isSsh =
        Boolean(sshConn) ||
        Boolean(environment["SSH_CLIENT"]?.trim()) ||
        Boolean(environment["SSH_TTY"]?.trim());
      if (!isSsh) return {};
      const serverIp = sshConn?.split(/\s+/)[2]?.trim();
      const host = serverIp && serverIp !== "" ? serverIp : os.hostname();
      const user = environment["USER"]?.trim() || os.userInfo().username || "root";
      return { sshSession: { user, host } };
    })(),
    probeSsh: probeSshFromHere,
    portTaken: portTakenHere,
    ...(environment["DOCKER_CONTEXT"] === undefined || environment["DOCKER_CONTEXT"].trim() === ""
      ? {}
      : { dockerContextVariable: environment["DOCKER_CONTEXT"].trim() }),
    ...(process.stdin.isTTY && process.stdout.isTTY
      ? {
          prompter: askOnTerminal,
          // A terminal that cannot move its cursor (TERM=dumb) is asked in typed lines.
          ...(environment["TERM"] === "dumb" ? {} : { guideUi: drawnPrompts }),
        }
      : {}),
    lookupHost: async (host) => {
      try {
        return (await dns.lookup(host, { all: true })).map((entry) => entry.address);
      } catch {
        return null;
      }
    },
    localAddresses: () => reachableAddressesOf(os.networkInterfaces()),
    detectPublicIp: async () => {
      const localPublic = reachableAddressesOf(os.networkInterfaces()).find(
        (address) => net.isIPv4(address) && isPublicAddress(address),
      );
      if (localPublic !== undefined) return localPublic;
      for (const endpoint of ["https://api.ipify.org", "https://ipv4.icanhazip.com"]) {
        try {
          const response = await fetch(endpoint, { signal: AbortSignal.timeout(2_000) });
          if (!response.ok) continue;
          const ip = (await response.text()).trim();
          if (net.isIPv4(ip) && isPublicAddress(ip)) return ip;
        } catch {
          // Offline or blocked; try next endpoint or fall back cleanly to null.
        }
      }
      return null;
    },
    readStdin: async () => {
      const chunks: Array<Buffer> = [];
      for await (const chunk of process.stdin)
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk));
      return Buffer.concat(chunks).toString("utf8");
    },
    stdinIsTerminal: process.stdin.isTTY,
    askHidden: (label) => promptHidden(label, process.stdin, process.stderr),
  };
};

/** Clack's prompts, loaded the first time setup asks: no other command pays for them. */
let drawn: Promise<GuideUi> | undefined;
const drawnPrompts = (): Promise<GuideUi> =>
  (drawn ??= import("./server-setup-clack.ts").then(({ clackGuideUi }) =>
    clackGuideUi({ redact: redactCredentials }),
  ));

/**
 * One question on the terminal. Null when the terminal closed (Ctrl+D) or the person pressed
 * Ctrl+C: readline would otherwise only pause on Ctrl+C and leave the question hanging.
 */
const askOnTerminal = async (prompt: string): Promise<string | null> => {
  const readline = await import("node:readline/promises");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await new Promise<string | null>((resolve) => {
      rl.once("close", () => resolve(null));
      rl.once("SIGINT", () => rl.close());
      rl.question(prompt).then(resolve, () => resolve(null));
    });
  } finally {
    rl.close();
  }
};

/**
 * The first line a TCP listener sends within `timeoutMs` of the attempt, or null: nothing answered,
 * the connection was refused, or the peer closed before it said anything (a gateway restarting, a
 * listener that drops connections before authentication). It settles exactly once, on every path,
 * and the deadline does not depend on the socket's own idle timer.
 */
export const sshBannerAt = async (
  host: string,
  port: number,
  timeoutMs: number,
): Promise<string | null> => {
  const socket = net.connect({ host, port });
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      new Promise<string | null>((resolve) => {
        socket.once("data", (bytes: Buffer) =>
          resolve(bytes.toString("utf8").split(/\r?\n/)[0]?.trim() ?? ""),
        );
        socket.once("end", () => resolve(null));
        socket.once("close", () => resolve(null));
        socket.once("error", () => resolve(null));
      }),
      new Promise<null>((resolve) => {
        deadline = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(deadline);
    socket.destroy();
  }
};

/**
 * Interfaces people never reach Mend on: Docker's, OrbStack's and other container and VM bridges
 * (`bridge100` and up on macOS: OrbStack, vmnet, the Virtualization framework).
 */
const BRIDGE_INTERFACE = /^(docker|br-|veth|virbr|cni|flannel|vmnet|vboxnet|bridge\d)/;

/** An IPv4 address as one number. */
const ipv4Value = (address: string): number =>
  address.split(".").reduce((sum, octet) => sum * 256 + Number(octet), 0);

/** A known IPv4 subnet base. The assigned addresses of /31 and /32 interfaces are hosts. */
const isNetworkAddress = (entry: os.NetworkInterfaceInfo): boolean => {
  if (entry.family !== "IPv4") return false;
  // Node derives CIDR from the netmask. Without a valid prefix, the assigned address gives no
  // evidence that it is a subnet base, so do not guess from its last octet.
  const prefixText = entry.cidr?.split("/")[1];
  if (prefixText === undefined || !/^(?:[0-9]|[12][0-9]|3[0-2])$/.test(prefixText)) return false;
  const prefix = Number(prefixText);
  return prefix < 31 && ipv4Value(entry.address) % 2 ** (32 - prefix) === 0;
};

/**
 * This machine's addresses where people may reach Mend: loopback, bridges and network addresses
 * left out. Tailscale's interface (`tailscale0`, `utun` on macOS) and the LAN's stay.
 */
export const reachableAddressesOf = (
  interfaces: NodeJS.Dict<ReadonlyArray<os.NetworkInterfaceInfo>>,
): ReadonlyArray<string> =>
  Object.entries(interfaces)
    .filter(([name]) => !BRIDGE_INTERFACE.test(name))
    .flatMap(([, entries]) => entries ?? [])
    .filter((entry) => !entry.internal && !isNetworkAddress(entry))
    .map((entry) => entry.address);

/**
 * Whether something here holds `<address>:<port>`: binding it fails as in use, or a connection to
 * it is answered. Both, since a listener on one address does not always stop a bind on another
 * (macOS lets 0.0.0.0 and 127.0.0.1 share a port), and a published port is not always a socket.
 */
const portTakenHere = async (port: number, address = "127.0.0.1"): Promise<boolean> => {
  const bindFails = await new Promise<boolean>((resolve) => {
    const server = net.createServer();
    server.once("error", (error: NodeJS.ErrnoException) => resolve(error.code === "EADDRINUSE"));
    server.listen(port, address, () => server.close(() => resolve(false)));
  });
  if (bindFails) return true;
  return new Promise<boolean>((resolve) => {
    const socket = net.connect({ host: connectHost(address), port });
    const done = (answered: boolean): void => {
      socket.destroy();
      resolve(answered);
    };
    socket.setTimeout(1_000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
};

/** `probeSsh` on this machine: the bind, or this machine's own addresses for an unspecified one. */
const probeSshFromHere = async (bind: string, port: number): Promise<ReadonlyArray<SshProbe>> => {
  const unspecified = bind === "0.0.0.0" || bind === "::";
  const addresses = unspecified
    ? Object.values(os.networkInterfaces())
        .flatMap((entries) => entries ?? [])
        .filter(
          (entry) =>
            !entry.internal &&
            (entry.family === "IPv4" || (bind === "::" && !entry.address.startsWith("fe80"))),
        )
        .map((entry) => entry.address)
        .slice(0, 4)
    : [bind];
  return Promise.all(
    addresses.map(async (address) => ({
      address,
      banner: await sshBannerAt(address, port, 3_000),
    })),
  );
};

/**
 * The sign-in `mend login` saved in `cli.json`, as `loadConfig` reads it: `MEND_URL` and
 * `MEND_TOKEN` first, then the file. Null when there is no token; an unreadable file is none too.
 */
const savedLogin = (
  configDir: string,
  environment: NodeJS.ProcessEnv,
): { readonly url: string; readonly token: string } | null => {
  let saved: ReadonlyMap<string, unknown> | null = null;
  try {
    saved = ownFields(JSON.parse(fs.readFileSync(path.join(configDir, "cli.json"), "utf8")));
  } catch {
    saved = null;
  }
  const savedUrl = saved?.get("url");
  const savedToken = saved?.get("token");
  const url = environment["MEND_URL"] ?? (typeof savedUrl === "string" ? savedUrl : null);
  const token = environment["MEND_TOKEN"] ?? (typeof savedToken === "string" ? savedToken : null);
  return url === null || token === null || token === "" ? null : { url, token };
};

/** `cli.json`'s own fields, or null when it is missing or unreadable. */
const cliJsonFields = (configDir: string): ReadonlyMap<string, unknown> | null => {
  try {
    return ownFields(JSON.parse(fs.readFileSync(path.join(configDir, "cli.json"), "utf8")));
  } catch {
    return null;
  }
};

const savedCliLoginHere = (configDir: string): SavedCliLogin | null => {
  const fields = cliJsonFields(configDir);
  const url = fields?.get("url");
  const token = fields?.get("token");
  return typeof url === "string"
    ? { url, signedIn: typeof token === "string" && token !== "" }
    : null;
};

/**
 * Write `cli.json`'s URL, as `mend login` writes the file: 0600, the rest kept, or the token and
 * device left out when the sign-in does not carry over. A missing file is written; an unreadable
 * one is left for the person to see.
 */
const repointCliLoginHere = (
  configDir: string,
  url: string,
  options: { readonly keepSignIn: boolean } = { keepSignIn: true },
): void => {
  const file = path.join(configDir, "cli.json");
  const fields =
    cliJsonFields(configDir) ?? (fs.existsSync(file) ? null : new Map<string, unknown>());
  if (fields === null) return;
  const kept = [...fields].filter(
    ([key]) => options.keepSignIn || (key !== "token" && key !== "deviceId"),
  );
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify({ ...Object.fromEntries(kept), url }, null, 2)}\n`, {
    mode: 0o600,
  });
  fs.chmodSync(file, 0o600);
};

/** Compatibility name for callers predating the lifecycle command family. */
export const nodeServerSetupRuntime = nodeServerRuntime;

/** Run the `mend server` command family through a supplied or real runtime. */
export const serverCommand = async (
  args: ReadonlyArray<string>,
  runtime: ServerSetupRuntime = nodeServerRuntime(),
): Promise<ServerCommandResult> => {
  const [command, ...rest] = args;
  if (
    command === undefined ||
    !["setup", "status", "start", "stop", "restart", "logs", "upgrade"].includes(command)
  ) {
    return {
      _tag: "error",
      message: "usage: mend server <setup|status|start|stop|restart|logs|upgrade> [options]",
    };
  }
  try {
    // Flags about this host (`--allow-userns`) or its Docker engine (`--context`) still leave the
    // questions to the guide. They are read first, so a bad one is said before any question.
    if (command === "setup" && answersNoQuestion(rest) && runtime.prompter !== undefined) {
      parseSetupOptions(rest);
      return await guidedSetup(runtime, runtime.prompter, rest);
    }
    return await underLock(
      runtime.configDir,
      (store) =>
        command === "setup"
          ? setupServer(rest, runtime, store)
          : manageServer(command, rest, runtime, store),
      { create: command === "setup" },
    );
  } catch (cause) {
    if (cause instanceof ServerSetupError) return { _tag: "error", message: cause.message };
    const detail = cause instanceof Error ? cause.message : String(cause);
    return { _tag: "error", message: `Server command failed unexpectedly: ${detail}` };
  }
};

/** Run setup or status with bounded subprocesses and structured public observations. */
export const serverJsonCommand = async (
  args: ReadonlyArray<string>,
  runtime: ServerSetupRuntime = nodeServerRuntime(),
  progress: (line: string) => void = () => {},
): Promise<CommandResult<ServerObservation>> => {
  const timeoutAt = args.indexOf("--timeout");
  const timeoutText = timeoutAt === -1 ? null : args[timeoutAt + 1];
  const timeoutMs =
    timeoutText === null
      ? 20 * 60_000
      : timeoutText === undefined
        ? null
        : parseDuration(timeoutText);
  if (timeoutMs === null || timeoutMs <= 0)
    return {
      status: "usage",
      error: {
        code: "usage",
        message: "Invalid timeout.",
        fix: "Pass --timeout <duration>, for example --timeout 10m.",
      },
    };
  const emailAt = args.indexOf("--account-email");
  const nameAt = args.indexOf("--account-name");
  const email = emailAt === -1 ? null : args[emailAt + 1];
  const name = nameAt === -1 ? null : args[nameAt + 1];
  if (
    (emailAt !== -1 || nameAt !== -1) &&
    (email == null ||
      name == null ||
      !/^[^\s@]+@[^\s@]+$/.test(email) ||
      name.trim() === "" ||
      args[0] !== "setup")
  )
    return needsInput(
      "First-account setup needs an email and name.",
      "Pass --account-email <email> --account-name <name> to mend server setup --yes --json.",
    );
  const accountFlags = new Set([
    emailAt,
    nameAt,
    ...(emailAt === -1 ? [] : [emailAt + 1]),
    ...(nameAt === -1 ? [] : [nameAt + 1]),
  ]);
  const ownArgs = args.filter(
    (arg, index) =>
      !accountFlags.has(index) &&
      arg !== "--json" &&
      index !== timeoutAt &&
      (timeoutAt === -1 || index !== timeoutAt + 1),
  );
  if (ownArgs[0] === "setup" && answersNoQuestion(ownArgs.slice(1)))
    return needsInput(
      "Server setup needs an explicit choice of reachability.",
      "Pass --yes to mend server setup --json, or pass --bind <address> --url <origin>.",
    );
  const deadline = Date.now() + timeoutMs;
  let timedOut = false;
  const observations: Array<ServerObservation> = [];
  const remaining = (): number => {
    const left = deadline - Date.now();
    if (left <= 0) {
      timedOut = true;
      throw setupError("The command deadline expired.");
    }
    return left;
  };
  const { prompter: _prompter, guideUi: _guideUi, ...noninteractive } = runtime;
  const result = await serverCommand(ownArgs, {
    ...noninteractive,
    observe: (value) => {
      observations.push(value);
    },
    writeLine: (line) => {
      progress(redact(line));
    },
    run: async (command, commandArgs, options) => {
      const { stdout: _stdout, ...captured } = options ?? {};
      const answer = await runtime.run(command, commandArgs, {
        ...captured,
        timeoutMs: Math.min(captured.timeoutMs ?? serverProcessDeadlines.ordinary, remaining()),
      });
      if (Date.now() >= deadline) timedOut = true;
      return answer;
    },
    fetchText: async (url, bound, headers) =>
      runtime.fetchText(url, Math.min(bound, remaining()), headers),
    sleep: async (ms) => {
      await runtime.sleep(Math.min(ms, remaining()));
      remaining();
    },
  });
  if (timedOut || Date.now() >= deadline)
    return {
      status: "timeout",
      error: {
        code: "timeout",
        message: "The server command reached its deadline.",
        fix: "Run mend server status --json before retrying setup. Existing work was retained.",
      },
    };
  const observation = observations.at(-1);
  if (observation !== undefined) {
    if (
      email != null &&
      name != null &&
      observation.url !== null &&
      observation.items.some((item) => item.id === "server" && item.state === "ok")
    ) {
      try {
        const firstAccount = await createFirstAccount({
          url: observation.url,
          email,
          name,
          configDir: runtime.configDir,
          timeoutMs: remaining(),
        });
        if (firstAccount === null)
          return needsInput(
            "This server already has an account.",
            `Run mend login --url ${observation.url} --json. Account setup did not change any account.`,
          );
        return readinessResult({ ...observation, firstAccount }, observation.items);
      } catch (cause) {
        if (cause instanceof MendRequestError) {
          const refusal = requestFailure(cause);
          if ("error" in refusal)
            return {
              ...refusal,
              error: {
                ...refusal.error,
                fix: `${refusal.error.fix} The account may already exist. If sign-in was saved, run mend operator reset-link ${email}; otherwise sign in with mend login --url ${observation.url} --json. Do not repeat registration blindly.`,
              },
            };
        }
        return {
          status: Date.now() >= deadline ? "timeout" : "failed",
          error: {
            code: "account_setup_incomplete",
            message: "First-account setup did not complete. The account may already exist.",
            fix: `If a CLI sign-in was saved, run mend operator reset-link ${email}. Otherwise run mend login --url ${observation.url} --json. Do not repeat registration blindly.`,
          },
        };
      }
    }
    return readinessResult(observation, observation.items);
  }
  if (result._tag === "error") {
    const items: ReadonlyArray<ReadinessItem> = [
      {
        id: "server",
        state: "failed",
        detail: redact(result.message),
        fix: "Read the blocking item; run mend help server setup for the flags that resolve it.",
      },
    ];
    return {
      status: "not_ready",
      data: {
        url: null,
        version: null,
        declared: { exposure: "unknown", tenancy: "unknown" },
        items,
      },
      items,
      error: {
        code: "server_not_ready",
        message: redact(result.message),
        fix: "Resolve the blocking item, then run mend server setup --yes --json.",
      },
    };
  }
  return {
    status: "failed",
    error: {
      code: "observation_missing",
      message: "No server readiness observation was returned.",
      fix: "Run mend server status --json.",
    },
  };
};
