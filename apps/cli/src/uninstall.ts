import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  HOST_USER_NAMESPACE_SYSCTL_FILE,
  HOST_USER_NAMESPACE_SYSCTL_MARKER,
  HOST_USER_NAMESPACE_SYSCTL_PREVIOUS,
} from "@mend/domain/workbench";
import {
  listManagedWorkspaceSshBlocks,
  type ManagedWorkspaceSshBlockFacts,
  stripManagedWorkspaceSshBlocks,
  workspaceSshAlias,
} from "@mend/workspace-ssh";

import { BOAT_GATEWAY_IMAGE_LABEL } from "./server-boat.ts";
import {
  BUNDLE_NAMED_VOLUMES,
  bundleComposeVolumes,
  bundleNetworks,
  GENERATION_DIRECTORY,
  MEND_DOCKER_NAMESPACE,
  MEND_DOCKER_NAMESPACE_WITH_GARAGE,
  SERVER_VOLUME_OWNER_LABEL,
  secondaryVolumesOf,
  serverVolumeOwner,
} from "./server-docker-volumes.ts";
import { composeOverlays, EDGE_IMAGE, T3_GATEWAY_VOLUME } from "./server-edge.ts";
import { removeMacHostVm } from "./server-host-vm-mac.ts";
import { mirrorServices } from "./server-mirrors.ts";
import {
  serverComposeArgs,
  serverProcessDeadlines,
  type ServerProcessOutput,
} from "./server-runtime.ts";
import {
  NETWORK_GUARD_IMAGE,
  readServerInstallation,
  type ServerSetupRuntime,
} from "./server-setup.ts";
import { ServerRefusal, withServerStore } from "./server-store.ts";
import type { ThisMachineKeyRemoval } from "./ssh-setup.ts";

/**
 * `mend uninstall`: the one command that deletes. Three scopes, chosen up front and
 * shown as a plan before anything is touched:
 *
 * - `server`: the Docker Compose installation on this machine (its live sessions' workspaces,
 *   containers, networks, every volume it owns, its release image) and the private configuration
 *   under the config directory (identity, generations, backups).
 * - `home`: what this CLI keeps for itself (the sign-in, the workspace SSH key, and the
 *   ~/.ssh/config blocks for the servers going: the signed-in one, and with `all` this machine's).
 *   First, while the sign-in still works, the server removes the workspace SSH key this machine
 *   registered and revokes this terminal's device token. The account's other keys and devices,
 *   other servers' blocks, and the legacy block that names no server are left alone.
 * - `all`: both, server first, and what else Mend put on the Docker host: the images it pulled
 *   and built, and the user-namespace sysctl file setup wrote.
 *
 * Nothing is touched until everything the plan needs answers: with Docker down, `server` and
 * `all` refuse before the first removal. The anchor volume and the identity go last, once every
 * other volume, network and workspace the installation owns is gone; anything left keeps them,
 * and is written to `uninstall-left.json`, so a second run, or a reinstall, finishes the job.
 *
 * Workspaces are this installation's when they mount its control volume (the volume carries the
 * installation's label); their Docker sidecars and networks are named after them. Nothing else
 * under the config directory is touched: a host-run store or keys root, or a file another tool
 * left there, is listed and left in place.
 */

export type UninstallScope = "all" | "server" | "home";

export interface UninstallArgs {
  readonly scope: UninstallScope | null;
  readonly yes: boolean;
}

export const UNINSTALL_USAGE = "usage: mend uninstall [--all | --server | --home] [--yes]";

/** Exactly one scope flag at most, `--yes` anywhere; anything else is a usage error. */
export const parseUninstallArgs = (
  args: ReadonlyArray<string>,
): UninstallArgs | { readonly error: string } => {
  let scope: UninstallScope | null = null;
  let yes = false;
  for (const arg of args) {
    if (arg === "--yes" || arg === "-y") {
      yes = true;
      continue;
    }
    const next: UninstallScope | null =
      arg === "--all" ? "all" : arg === "--server" ? "server" : arg === "--home" ? "home" : null;
    if (next === null) return { error: `${UNINSTALL_USAGE} · "${arg}" is not an option` };
    if (scope !== null && scope !== next) {
      return { error: `${UNINSTALL_USAGE} · pick one scope` };
    }
    scope = next;
  }
  return { scope, yes };
};

/** What the CLI knows about this machine, gathered once at the command boundary. */
export interface UninstallRuntime {
  readonly server: ServerSetupRuntime;
  /** `$XDG_CONFIG_HOME/mend` (or the legacy `~/.mend`): where cli.json and the ssh key live. */
  readonly cliHome: string;
  /** `~/.ssh/config`, where `mend ssh setup` keeps its managed block. */
  readonly sshConfigFile: string;
  /** The saved sign-in, when there is one. */
  readonly signedIn: { readonly url: string; readonly deviceId: string | null } | null;
  /** Revoke this terminal's device token; resolves to the failure's words, or null when done. */
  revokeDevice(): Promise<string | null>;
  /** Remove the workspace SSH keys this machine registered, and only those. */
  removeWorkspaceSshKey(): Promise<ThisMachineKeyRemoval>;
  /**
   * Clear the saved token (cli.json stays), once the server it was issued by is deleted: it can
   * never be used or revoked again. Absent: the token stays in the file.
   */
  forgetSignIn?(): void;
}

/** One workspace container of this installation's sessions. */
export interface WorkspaceHolding {
  readonly name: string;
  /** Running: a live session (or a warm standby) works in it right now. */
  readonly running: boolean;
}

/** What Docker holds for the installation's sessions: workspaces, their sidecars and networks. */
export interface DockerHoldings {
  readonly workspaces: ReadonlyArray<WorkspaceHolding>;
  /** Each workspace's sidecars (`<workspace>-docker`, `<workspace>-proxy`), labelled with its workspace. */
  readonly sidecars: ReadonlyArray<string>;
  /** Each workspace's own networks (`-network`, `-egress`, `-isolated`, `-proxy-egress`). */
  readonly networks: ReadonlyArray<string>;
  /** The images the workspaces and sidecars run, for `all` to remove with the rest. */
  readonly images: ReadonlyArray<string>;
}

const NO_HOLDINGS: DockerHoldings = { workspaces: [], sidecars: [], networks: [], images: [] };

/** With `all`: what else Mend put on the Docker host, beside the installation itself. */
export interface HostExtras {
  /** Image references (tags) Mend pulled or built that are on the daemon now. */
  readonly images: ReadonlyArray<string>;
  /** Their size on disk, each image counted once however many tags it has. */
  readonly imageBytes: number;
  /** Docker's own words for the build cache's size; null when it holds none or did not say. */
  readonly buildCache: string | null;
  /**
   * The user-namespace sysctl file: absent, written by setup (`mend`), written by hand, or not
   * readable through Docker; with the setting that puts the kernel back once it is gone, when known.
   */
  readonly sysctl:
    | { readonly state: "absent" | "unknown" }
    | { readonly state: "mend" | "by-hand"; readonly restore: SysctlSetting | null };
}

/** One kernel setting, as `sysctl -w key=value` takes it. */
export interface SysctlSetting {
  readonly key: string;
  readonly value: string;
}

export interface ServerPlan {
  readonly version: string;
  readonly appUrl: string;
  readonly dockerContext: string;
  /** The TLS edge's host when the install runs one; its container and volumes go with the rest. */
  readonly edgeHost: string | null;
  /** The port workspace SSH is published on, when known: its ~/.ssh/config block points there. */
  readonly sshPort?: number;
  /** The mirrors' Compose services the install runs; their containers and caches go too. */
  readonly mirrors?: ReadonlyArray<string>;
  /**
   * Whether the t3code gateway's volume goes too: it is on, or one turned off left its volume
   * behind. The volume holds paired people's Mend device tokens.
   */
  readonly t3GatewayVolume?: boolean;
  readonly generations: number;
  readonly backups: number;
  /** Why Docker did not answer on the installation's context; null or absent when it did. */
  readonly dockerProblem?: string | null;
  /** The installation's workspaces, found by the control volume they mount. */
  readonly holdings?: DockerHoldings;
  /** What an earlier `mend uninstall` could not remove, from `uninstall-left.json`. */
  readonly leftByEarlier?: ReadonlyArray<string>;
  /** With `all`: images, build cache and the sysctl file. */
  readonly extras?: HostExtras;
  /**
   * What Docker holds of the server itself, as observed: absent when Docker could not be asked,
   * and the plan then names everything an install has. A re-run after a partial uninstall names
   * only what is still there.
   */
  readonly present?: ServerPresent;
  /**
   * With an identity and no active generation (a setup that stopped before it activated one):
   * what Docker holds that no installation owns, or that this identity claimed. It goes before
   * the identity does.
   */
  readonly leftovers?: LeftoversPlan;
  /** The identity and active generation observed; execution refuses a replacement installation. */
  readonly observedInstallation: {
    readonly owner: string | null;
    readonly directory: string | null;
  };
}

/** The server's own Compose containers (by service), volumes and release image Docker holds. */
export interface ServerPresent {
  readonly containers: ReadonlyArray<string>;
  readonly volumes: ReadonlyArray<string>;
  readonly image: boolean;
}

/**
 * No installation is configured here, but Docker holds what one left, with no anchor beside it:
 * volumes with Mend's installation label or the bundle's Compose names, the bundle's networks,
 * the containers a generation started (a partial uninstall, volumes removed by hand, a setup that
 * stopped part way).
 */
export interface LeftoversPlan {
  readonly kind: "leftovers";
  readonly dockerContext: string;
  readonly volumes: ReadonlyArray<string>;
  readonly networks: ReadonlyArray<string>;
  readonly containers: ReadonlyArray<string>;
  readonly holdings: DockerHoldings;
}

/** Server cleanup observation is incomplete; neither resources nor local records may be removed. */
export interface ServerObservationFailure {
  readonly kind: "unobserved";
  readonly source: "docker" | "retry-record";
  readonly dockerContext: string | null;
  readonly problem: string;
}

type LeftoversObservation =
  | {
      readonly state: "observed";
      readonly dockerContext: string;
      readonly leftovers: LeftoversPlan | null;
    }
  | ServerObservationFailure;

export interface HomePlan {
  readonly cliConfig: string | null;
  readonly sshDirectory: string | null;
  /** The ~/.ssh/config blocks of the servers this uninstall removes or signs out of. */
  readonly sshBlocks: ReadonlyArray<ManagedWorkspaceSshBlockFacts>;
  /**
   * Blocks that stay: other servers', and the legacy block, which names no server. One that uses
   * a key in `sshDirectory` keeps the directory too.
   */
  readonly sshBlocksKept?: ReadonlyArray<ManagedWorkspaceSshBlockFacts>;
  /** The key directory stays: these kept blocks sign with a key in it. */
  readonly sshDirectoryKept?: {
    readonly directory: string;
    readonly aliases: ReadonlyArray<string>;
  };
  readonly signedIn: UninstallRuntime["signedIn"];
  /**
   * The sign-in is to the server this uninstall deletes: its device token and workspace ssh key
   * live in that server's database and go with it, so there is nothing to revoke.
   */
  readonly signedInToThisServer?: boolean;
}

export interface UninstallPlan {
  readonly scope: UninstallScope;
  /** `null` when the server is out of scope; `"none"` when nothing is installed here. */
  readonly server: ServerPlan | LeftoversPlan | ServerObservationFailure | "none" | null;
  readonly home: HomePlan | null;
}

/** The server files uninstall owns; the lock directory is the store's and everything else stays. */
const SERVER_FILES = [
  "mend-tailscale",
  "identity.env",
  "active",
  "generations",
  "backups",
] as const;
/** What an unfinished uninstall left, for the next run to finish. */
const LEFT_FILE = "uninstall-left.json";

/** Sealant's Docker adapter runs each workspace's Docker service from this image by default. */
const DOCKER_SERVICE_IMAGE = "docker:27.5.1-dind-rootless";
/** Sealant names the workspace images it builds `sealant-workspace-<family>[-<harness>]`. */
const WORKSPACE_IMAGE_REFERENCE = "sealant-workspace-*";
/** And labels each with the plan it was built from. */
const WORKSPACE_IMAGE_LABEL = "sh.sealant.plan-hash";
/** The Mend image's label naming the image the worker runs to guard each workspace's network. */
const NETWORK_GUARD_IMAGE_LABEL = "dev.sealant.mend.network-guard-image";
/** The bundle's own Compose volumes under the `mend` project; setup reads leftovers by the same. */
const BUNDLE_COMPOSE_VOLUMES = bundleComposeVolumes(MEND_DOCKER_NAMESPACE.project);
/** The bundle's Compose networks: the project's default, and the edge's when it runs one. */
const BUNDLE_NETWORKS = bundleNetworks(MEND_DOCKER_NAMESPACE.project);
/** Every install pulls it and it has a shell: the helper that reads and removes the sysctl file. */
const HOST_HELPER_IMAGE = "postgres:17-alpine";
/** What each user-namespace setting is on a host Mend never touched. */
const SYSCTL_DEFAULTS: Readonly<Record<string, string>> = {
  "kernel.apparmor_restrict_unprivileged_userns": "1",
  "kernel.unprivileged_userns_clone": "0",
};

const DOCKER_DEADLINE_MS = serverProcessDeadlines.ordinary;
/** A name Docker would accept, and nothing that reads as an option. */
const DOCKER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const IMAGE_REFERENCE = /^[a-z0-9][A-Za-z0-9._/:@-]*$/;

type Run = ServerSetupRuntime["run"];

const dockerIn = (
  run: Run,
  context: string,
  args: ReadonlyArray<string>,
  timeoutMs: number = DOCKER_DEADLINE_MS,
): Promise<ServerProcessOutput> => run("docker", ["--context", context, ...args], { timeoutMs });

const detail = (output: ServerProcessOutput): string =>
  (output.error ?? output.stderr.trim()) || "no output";

const rows = (stdout: string): ReadonlyArray<ReadonlyArray<string>> =>
  stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => line.split("\t"));

/** Docker's words for a container, volume, network or image that is not there. */
const notFound = (output: ServerProcessOutput): boolean =>
  output.status !== null &&
  /no such (container|volume|network|image|object)|network \S+ not found/i.test(output.stderr);

const countEntries = (directory: string): number => {
  try {
    return fs.readdirSync(directory).length;
  } catch {
    return 0;
  }
};

const exists = (file: string): boolean => {
  try {
    fs.lstatSync(file);
    return true;
  } catch {
    return false;
  }
};

const readSshBlocks = (sshConfigFile: string): ReadonlyArray<ManagedWorkspaceSshBlockFacts> => {
  try {
    return listManagedWorkspaceSshBlocks(fs.readFileSync(sshConfigFile, "utf8"));
  } catch {
    return [];
  }
};

/** The servers whose ~/.ssh/config blocks go: by their URLs, and by a gateway's endpoint. */
export interface SshBlockOwners {
  /** Each server's URLs: `mend ssh setup` names its block after the URL it was signed in to. */
  readonly urls: ReadonlyArray<string>;
  /**
   * This machine's installation's gateway: a block pointing at its port on one of these hosts is
   * its, whichever URL it was set up under (setup can move the URL afterwards).
   */
  readonly gateway: { readonly hosts: ReadonlyArray<string>; readonly port: number } | null;
}

/** Whether a scoped block is one of these servers'. The legacy block names none, so never. */
export const sshBlockOwned =
  (owners: SshBlockOwners) =>
  (block: ManagedWorkspaceSshBlockFacts): boolean => {
    if (block.legacy) return false;
    if (owners.urls.some((url) => workspaceSshAlias(url) === block.alias)) return true;
    const { gateway } = owners;
    return (
      gateway !== null &&
      block.port === gateway.port &&
      block.hostname !== null &&
      gateway.hosts.includes(block.hostname.toLowerCase())
    );
  };

const blockLabel = (block: ManagedWorkspaceSshBlockFacts): string =>
  `Host ${block.alias}${block.hostname === null ? "" : ` → ${block.hostname}${block.port === null ? "" : `:${block.port}`}`}`;

/** Whether an IdentityFile (absolute, or `~/` as older blocks wrote it) lies in a directory. */
const within = (directory: string, file: string): boolean => {
  const resolved = file.startsWith("~/") ? path.join(os.homedir(), file.slice(2)) : file;
  const relative = path.relative(directory, resolved);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
};

/** What `mend uninstall` says of the legacy block it leaves, and how to remove it by hand. */
export const legacyBlockNote = (block: ManagedWorkspaceSshBlockFacts, sshConfigFile: string) =>
  `${sshConfigFile}: ${blockLabel(block)} stays. An older mend ssh setup wrote it, and nothing in it says which server it is for. If it is this one's, delete it from the line "# >>> mend workspace ssh (managed by \`mend ssh setup\`) >>>" to "# <<< mend workspace ssh <<<"`;

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

const listOf = (names: ReadonlyArray<string>, shown = 3): string =>
  `${names.slice(0, shown).join(", ")}${names.length > shown ? `, and ${names.length - shown} more` : ""}`;

/** Bytes as Docker prints them (decimal units), for a plan line. */
export const formatBytes = (bytes: number): string => {
  const units = ["B", "kB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${unit === 0 ? value : value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
};

// ─── reading Docker ─────────────────────────────────────────────────────────

/** Null when Docker answers on the context; otherwise its words for why not. */
export const dockerProblemOn = async (run: Run, context: string): Promise<string | null> => {
  const version = await dockerIn(run, context, [
    "version",
    "--format",
    "{{.Client.APIVersion}} {{.Server.APIVersion}}",
  ]);
  if (version.status === 0 && version.stdout.trim().split(/\s+/).length === 2) return null;
  return detail(version).split("\n").at(-1) ?? "no output";
};

/** A volume's installation label: absent volume, its owner (null when unlabelled), or why unknown. */
const volumeOwner = async (
  run: Run,
  context: string,
  name: string,
): Promise<
  | { readonly state: "absent" }
  | { readonly state: "present"; readonly owner: string | null }
  | { readonly state: "unknown"; readonly detail: string }
> => {
  const inspected = await dockerIn(run, context, [
    "volume",
    "inspect",
    name,
    "--format",
    "{{json .}}",
  ]);
  if (inspected.status !== 0) {
    return notFound(inspected)
      ? { state: "absent" }
      : { state: "unknown", detail: detail(inspected) };
  }
  try {
    const volume: unknown = JSON.parse(inspected.stdout);
    if (typeof volume !== "object" || volume === null || !("Labels" in volume)) {
      return { state: "unknown", detail: "volume inspect said nothing of its labels" };
    }
    const labels = volume.Labels;
    if (labels === null || typeof labels !== "object" || Array.isArray(labels)) {
      return { state: "present", owner: null };
    }
    const owner: unknown = Object.entries(labels).find(
      ([key]) => key === SERVER_VOLUME_OWNER_LABEL,
    )?.[1];
    return { state: "present", owner: typeof owner === "string" ? owner : null };
  } catch {
    return { state: "unknown", detail: "volume inspect did not answer in JSON" };
  }
};

const listNamesIn = async (
  run: Run,
  context: string,
  kind: "volume" | "network" | "container",
  filters: ReadonlyArray<string>,
): Promise<ReadonlyArray<string> | { readonly problem: string }> => {
  const listed = await dockerIn(run, context, [
    kind,
    "ls",
    ...(kind === "container" ? ["--all"] : []),
    ...filters.flatMap((filter) => ["--filter", filter]),
    "--format",
    kind === "container" ? "{{.Names}}" : "{{.Name}}",
  ]);
  if (listed.status !== 0) return { problem: detail(listed) };
  return rows(listed.stdout)
    .map(([name]) => name ?? "")
    .filter((name) => DOCKER_NAME.test(name));
};

/**
 * The workspaces that mount the installation's control volume, with their Docker sidecars and
 * networks. The server's own Compose containers mount it too; they are the server, not sessions,
 * and Compose takes them down. Only call it once the volume's label proves it this installation's.
 */
export const findWorkspaces = async (
  run: Run,
  context: string,
  controlVolume: string,
): Promise<DockerHoldings | { readonly problem: string }> => {
  const mounted = await dockerIn(run, context, [
    "container",
    "ls",
    "--all",
    "--filter",
    `volume=${controlVolume}`,
    "--format",
    '{{.Names}}\t{{.State}}\t{{.Image}}\t{{.Label "com.docker.compose.project"}}',
  ]);
  if (mounted.status !== 0) return { problem: detail(mounted) };
  const sessionRows = rows(mounted.stdout).filter(
    ([, , , project]) => project !== MEND_DOCKER_NAMESPACE.project,
  );
  const workspaces = sessionRows.flatMap(([name, state]) =>
    name !== undefined && DOCKER_NAME.test(name) ? [{ name, running: state === "running" }] : [],
  );
  const images = new Set(
    sessionRows.flatMap(([, , image]) =>
      image !== undefined && IMAGE_REFERENCE.test(image) ? [image] : [],
    ),
  );
  if (workspaces.length === 0) return NO_HOLDINGS;
  const names = new Set(workspaces.map((workspace) => workspace.name));
  const labelled = await dockerIn(run, context, [
    "container",
    "ls",
    "--all",
    "--filter",
    "label=sealant.workspace",
    "--format",
    '{{.Names}}\t{{.Label "sealant.workspace"}}\t{{.Image}}',
  ]);
  if (labelled.status !== 0) return { problem: detail(labelled) };
  const sidecars = rows(labelled.stdout).flatMap(([name, workspace, image]) => {
    if (name === undefined || !DOCKER_NAME.test(name) || !names.has(workspace ?? "")) return [];
    if (image !== undefined && IMAGE_REFERENCE.test(image)) images.add(image);
    return [name];
  });
  const networks = await listNamesIn(run, context, "network", ["name=sealant-"]);
  if ("problem" in networks) return networks;
  const wanted = new Set(
    [...names].flatMap((name) => [
      `${name}-network`,
      `${name}-egress`,
      `${name}-isolated`,
      `${name}-proxy-egress`,
    ]),
  );
  return {
    workspaces,
    sidecars,
    networks: networks.filter((name) => wanted.has(name)),
    images: [...images],
  };
};

/** The Compose services an install runs, in the order uninstall names them. */
const serverServices = (plan: {
  readonly edgeHost?: string | null | undefined;
  /** The mirrors' services (`mirrorServices`). */
  readonly mirrors?: ReadonlyArray<string> | undefined;
}): ReadonlyArray<string> => [
  "mend",
  "postgres",
  "garage",
  ...(plan.edgeHost == null ? [] : ["edge"]),
  ...(plan.mirrors ?? []),
];

/**
 * The services Compose has a container for, running or not, in `serverServices` order and then any
 * other; null when Compose did not answer.
 */
const composeServices = async (
  run: Run,
  target: Parameters<typeof serverComposeArgs>[0],
): Promise<ReadonlyArray<string> | null> => {
  const listed = await run("docker", serverComposeArgs(target, ["ps", "--all", "--services"]), {
    timeoutMs: DOCKER_DEADLINE_MS,
  });
  if (listed.status !== 0) return null;
  const order = ["mend", "postgres", "garage", "edge", "npm-mirror", "docker-mirror"];
  const rank = (service: string) => {
    const at = order.indexOf(service);
    return at === -1 ? order.length : at;
  };
  return [
    ...new Set(
      rows(listed.stdout)
        .map(([service]) => service ?? "")
        .filter((service) => DOCKER_NAME.test(service)),
    ),
  ].toSorted((a, b) => rank(a) - rank(b));
};

/**
 * The server's volumes as the plan names them: the external ones by their own names, the
 * Compose-owned ones without Compose's `mend_` prefix.
 */
const serverVolumes = (plan: {
  readonly edgeHost: string | null;
  readonly mirrors?: ReadonlyArray<string>;
  readonly t3GatewayVolume?: boolean;
}): ReadonlyArray<string> => [
  MEND_DOCKER_NAMESPACE_WITH_GARAGE.store,
  ...secondaryVolumesOf(MEND_DOCKER_NAMESPACE_WITH_GARAGE),
  "mend-config",
  "mend-ssh",
  "mend-postgres",
  ...BUNDLE_NAMED_VOLUMES,
  ...(plan.edgeHost === null ? [] : ["mend-edge-data", "mend-edge-config"]),
  ...(plan.mirrors ?? []).map((service) => `mend-${service}`),
  // The t3code gateway's state, with paired people's device tokens, when it is there.
  ...(plan.t3GatewayVolume === true ? [T3_GATEWAY_VOLUME] : []),
];

/** What of the server Docker holds; undefined when Docker could not list it. */
const serverPresent = async (
  run: Run,
  target: Parameters<typeof serverComposeArgs>[0],
  volumes: ReadonlyArray<string>,
  image: string,
): Promise<ServerPresent | undefined> => {
  const containers = await composeServices(run, target);
  const listed = await listNamesIn(run, target.dockerContext, "volume", []);
  if (containers === null || "problem" in listed) return undefined;
  const inspected = await dockerIn(run, target.dockerContext, [
    "image",
    "inspect",
    image,
    "--format",
    "{{.Id}}",
  ]);
  return {
    containers,
    volumes: volumes.filter(
      (name) =>
        listed.includes(name) || listed.includes(`${MEND_DOCKER_NAMESPACE.project}_${name}`),
    ),
    // Unknown is not gone: only Docker saying there is no such image leaves it out.
    image: inspected.status === 0 || !notFound(inspected),
  };
};

interface UninstallRetryRecord {
  readonly names: ReadonlyArray<string>;
  readonly dockerContext: string;
  readonly owner: string;
}
type RetryRecordObservation =
  | { readonly state: "observed"; readonly record: UninstallRetryRecord | null }
  | { readonly state: "unknown"; readonly problem: string };

/** Only a missing record or an empty legacy record proves there is no saved cleanup to retry. */
const readLeft = (
  configDir: string,
  owner: string | null,
  context: string | null,
): RetryRecordObservation => {
  const file = path.join(configDir, LEFT_FILE);
  const unknown = (reason: string): RetryRecordObservation => ({
    state: "unknown",
    problem: `Could not read the uninstall retry record ${file}: ${reason}. Keep this record and the server identity; verify the recorded resources' original Docker context and ownership before repairing the record and running mend uninstall again.`,
  });
  let content: string;
  try {
    content = fs.readFileSync(file, "utf8");
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
      return { state: "observed", record: null };
    return unknown(
      cause instanceof Error && "code" in cause && typeof cause.code === "string"
        ? cause.code
        : "filesystem read failed",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return unknown("invalid JSON");
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("names" in parsed) ||
    !Array.isArray(parsed.names)
  )
    return unknown("invalid resource names");
  const names: Array<string> = [];
  for (const name of parsed.names) {
    if (typeof name !== "string" || !DOCKER_NAME.test(name))
      return unknown("invalid resource name");
    names.push(name);
  }
  if (names.length === 0) return { state: "observed", record: null };
  if (
    !("dockerContext" in parsed) ||
    typeof parsed.dockerContext !== "string" ||
    !DOCKER_NAME.test(parsed.dockerContext) ||
    !("owner" in parsed) ||
    typeof parsed.owner !== "string" ||
    parsed.owner.length === 0
  )
    return unknown("the record has no valid Docker context and installation owner");
  const record = { names, dockerContext: parsed.dockerContext, owner: parsed.owner };
  const problem = retryRecordProblem(record, owner, context);
  return problem === null ? { state: "observed", record } : unknown(problem);
};

const retryRecordProblem = (
  record: UninstallRetryRecord | null,
  owner: string | null,
  context: string | null,
): string | null => {
  if (record === null) return null;
  if (record.owner !== owner) return "the record belongs to a different installation identity";
  if (context !== null && record.dockerContext !== context)
    return "the record belongs to a different Docker context";
  return null;
};

const writeLeft = (
  configDir: string,
  names: ReadonlyArray<string>,
  dockerContext: string,
  owner: string,
): void => {
  fs.writeFileSync(
    path.join(configDir, LEFT_FILE),
    `${JSON.stringify({ names: [...new Set(names)], dockerContext, owner })}\n`,
    { mode: 0o600 },
  );
};

/** Read the sysctl file through a short container on the Docker host it lives on. */
const readSysctlFile = async (run: Run, context: string): Promise<HostExtras["sysctl"]> => {
  const read = await dockerIn(run, context, [
    "run",
    "--rm",
    "--pull",
    "never",
    "--network",
    "none",
    "--volume",
    `${path.dirname(HOST_USER_NAMESPACE_SYSCTL_FILE)}:/host/sysctl.d:ro`,
    "--entrypoint",
    "sh",
    HOST_HELPER_IMAGE,
    "-c",
    `f=/host/sysctl.d/${path.basename(HOST_USER_NAMESPACE_SYSCTL_FILE)}; [ -e "$f" ] || exit 3; cat "$f"`,
  ]);
  if (read.status === 3) return { state: "absent" };
  if (read.status !== 0) return { state: "unknown" };
  return sysctlFileOf(read.stdout);
};

/** `key = value` → the setting, when it is one of the user-namespace settings Mend knows. */
const parseSysctl = (line: string | undefined): SysctlSetting | null => {
  const [key, value] = (line ?? "").split("=").map((part) => part.trim());
  return key !== undefined && value !== undefined && key in SYSCTL_DEFAULTS && /^\d+$/.test(value)
    ? { key, value }
    : null;
};

/**
 * What the file is and what puts the kernel back: setup's file says on its first line that setup
 * wrote it and on its second what the kernel had before; without that line, or in a file written
 * by hand, the distribution's default for the setting the file holds.
 */
export const sysctlFileOf = (content: string): HostExtras["sysctl"] => {
  const lines = content.split("\n").map((line) => line.trim());
  const previous = parseSysctl(
    lines
      .find((line) => line.startsWith(HOST_USER_NAMESPACE_SYSCTL_PREVIOUS))
      ?.slice(HOST_USER_NAMESPACE_SYSCTL_PREVIOUS.length),
  );
  const setting = parseSysctl(lines.find((line) => line !== "" && !line.startsWith("#")));
  const fallback =
    setting === null ? null : { key: setting.key, value: SYSCTL_DEFAULTS[setting.key] ?? "" };
  return {
    state: lines[0] === HOST_USER_NAMESPACE_SYSCTL_MARKER ? "mend" : "by-hand",
    restore: previous ?? fallback,
  };
};

/** What removes the file and puts the host's own setting back, run by hand. */
export const sysctlRestoreCommand = (restore: SysctlSetting | null): string =>
  `sudo rm ${HOST_USER_NAMESPACE_SYSCTL_FILE}${restore === null ? " && sudo sysctl --system" : ` && sudo sysctl -w ${restore.key}=${restore.value}`}`;

/** The images Mend pulled or built on this daemon, with their size (each image once). */
const findImages = async (
  run: Run,
  context: string,
  candidates: ReadonlyArray<string>,
): Promise<{ readonly images: ReadonlyArray<string>; readonly bytes: number }> => {
  const references = new Set(candidates);
  for (const filter of [
    `reference=${WORKSPACE_IMAGE_REFERENCE}`,
    `label=${WORKSPACE_IMAGE_LABEL}`,
  ]) {
    const listed = await dockerIn(run, context, [
      "image",
      "ls",
      "--filter",
      filter,
      "--format",
      "{{.Repository}}:{{.Tag}}\t{{.ID}}",
    ]);
    if (listed.status !== 0) continue;
    for (const [reference, id] of rows(listed.stdout)) {
      // An untagged image goes by its id.
      const name = reference?.includes("<none>") ? id : reference;
      if (name !== undefined && IMAGE_REFERENCE.test(name)) references.add(name);
    }
  }
  const images: Array<string> = [];
  const sizes = new Map<string, number>();
  for (const reference of references) {
    const inspected = await dockerIn(run, context, [
      "image",
      "inspect",
      reference,
      "--format",
      "{{.Id}}\t{{.Size}}",
    ]);
    if (inspected.status !== 0) continue;
    const [id, size] = rows(inspected.stdout)[0] ?? [];
    images.push(reference);
    if (id !== undefined) sizes.set(id, Number(size) || 0);
  }
  return { images, bytes: [...sizes.values()].reduce((sum, size) => sum + size, 0) };
};

/** Docker's build cache size, in its own words; null when there is none or it did not say. */
const buildCacheSize = async (run: Run, context: string): Promise<string | null> => {
  const df = await dockerIn(run, context, ["system", "df", "--format", "{{json .}}"]);
  if (df.status !== 0) return null;
  for (const line of df.stdout.split("\n")) {
    try {
      const entry: unknown = JSON.parse(line);
      if (
        typeof entry === "object" &&
        entry !== null &&
        "Type" in entry &&
        entry.Type === "Build Cache" &&
        "Size" in entry &&
        typeof entry.Size === "string"
      ) {
        return /^0(\.0+)?\s*B$/.test(entry.Size.trim()) ? null : entry.Size;
      }
    } catch {
      // Not a JSON line; Docker prints none, but a wrapper might.
    }
  }
  return null;
};

/**
 * Leftovers of an install with no active configuration here, on the current Docker context.
 * `owner`: the identity a setup that never activated a generation left here; the anchor it
 * claimed is its own and goes too, last.
 */
const findLeftovers = async (
  run: Run,
  owner: string | null,
  selectedContext?: string,
): Promise<LeftoversObservation> => {
  let context = selectedContext;
  if (context === undefined) {
    const shown = await run("docker", ["context", "show"], { timeoutMs: DOCKER_DEADLINE_MS });
    if (shown.status !== 0)
      return {
        kind: "unobserved",
        source: "docker",
        dockerContext: null,
        problem: `could not read the current Docker context: ${detail(shown)}`,
      };
    context = shown.stdout.trim();
    if (!DOCKER_NAME.test(context))
      return {
        kind: "unobserved",
        source: "docker",
        dockerContext: null,
        problem: "Docker returned no valid current context",
      };
  }
  const unknown = (problem: string): ServerObservationFailure => ({
    kind: "unobserved",
    source: "docker",
    dockerContext: context,
    problem,
  });
  const observed = (leftovers: LeftoversPlan | null): LeftoversObservation => ({
    state: "observed",
    dockerContext: context,
    leftovers,
  });
  const listed = await listNamesIn(run, context, "volume", [`label=${SERVER_VOLUME_OWNER_LABEL}`]);
  if ("problem" in listed) return unknown(`could not list labelled volumes: ${listed.problem}`);
  // An anchor means an installation stands here, whoever's configuration it is: not leftovers,
  // unless it is this identity's own.
  const store = MEND_DOCKER_NAMESPACE.store;
  if (listed.includes(store)) {
    const anchor = await volumeOwner(run, context, store);
    if (anchor.state === "unknown")
      return unknown(`could not inspect volume ${store}: ${anchor.detail}`);
    if (anchor.state === "present" && (owner === null || anchor.owner !== owner))
      return observed(null);
  }
  const labelled = [
    ...listed.filter((name) => name !== store),
    ...listed.filter((name) => name === store),
  ];
  const compose = `label=com.docker.compose.project=${MEND_DOCKER_NAMESPACE.project}`;
  const composeVolumes = await listNamesIn(run, context, "volume", [compose]);
  if ("problem" in composeVolumes)
    return unknown(`could not list Compose volumes: ${composeVolumes.problem}`);
  const networks = await listNamesIn(run, context, "network", [compose]);
  if ("problem" in networks) return unknown(`could not list Compose networks: ${networks.problem}`);
  const composed = await dockerIn(run, context, [
    "container",
    "ls",
    "--all",
    "--filter",
    compose,
    "--format",
    '{{.Names}}\t{{.Label "com.docker.compose.project.working_dir"}}',
  ]);
  if (composed.status !== 0)
    return unknown(`could not list Compose containers: ${detail(composed)}`);
  let controlIsOurs = labelled.includes(MEND_DOCKER_NAMESPACE.control);
  if (controlIsOurs && owner !== null) {
    const control = await volumeOwner(run, context, MEND_DOCKER_NAMESPACE.control);
    if (control.state === "unknown")
      return unknown(
        `could not inspect volume ${MEND_DOCKER_NAMESPACE.control}: ${control.detail}`,
      );
    controlIsOurs = control.state === "present" && control.owner === owner;
  }
  const found = controlIsOurs
    ? await findWorkspaces(run, context, MEND_DOCKER_NAMESPACE.control)
    : NO_HOLDINGS;
  if ("problem" in found) return unknown(`could not list workspaces: ${found.problem}`);
  const holdings = found;
  // The bundle's Compose volumes before the labelled ones: the anchor, when it goes, goes last.
  const volumes = [
    ...composeVolumes.filter((name) => BUNDLE_COMPOSE_VOLUMES.has(name)),
    ...labelled,
  ];
  const bundleNetworksHere = networks.filter((name) => BUNDLE_NETWORKS.has(name));
  const containers =
    composed.status === 0
      ? rows(composed.stdout).flatMap(([name, directory]) =>
          name !== undefined && DOCKER_NAME.test(name) && GENERATION_DIRECTORY.test(directory ?? "")
            ? [name]
            : [],
        )
      : [];
  // A network or a stopped container alone is a leftover too: what setup refuses, this removes.
  if (
    volumes.length === 0 &&
    bundleNetworksHere.length === 0 &&
    containers.length === 0 &&
    holdings.workspaces.length === 0
  )
    return observed(null);
  return observed({
    kind: "leftovers",
    dockerContext: context,
    volumes,
    networks: bundleNetworksHere,
    containers,
    holdings,
  });
};

const parseUrl = (value: string): URL | null => {
  try {
    return new URL(value);
  } catch {
    return null;
  }
};
const isLoopback = (host: string): boolean =>
  ["localhost", "127.0.0.1", "[::1]", "::1"].includes(host);
const portOf = (url: URL): string => url.port || (url.protocol === "https:" ? "443" : "80");

/**
 * Whether a saved sign-in is to the server at `appUrl` (or its edge): the same origin, or this
 * machine's loopback on the same port.
 */
export const signedInTo = (
  signedInUrl: string,
  appUrl: string,
  edgeHost: string | null,
): boolean => {
  const signed = parseUrl(signedInUrl);
  if (signed === null) return false;
  if (edgeHost !== null && signed.protocol === "https:" && signed.hostname === edgeHost)
    return true;
  const app = parseUrl(appUrl);
  if (app === null) return false;
  if (signed.origin === app.origin) return true;
  return isLoopback(signed.hostname) && portOf(signed) === portOf(app);
};

// ─── the plan ───────────────────────────────────────────────────────────────

/** Read what each scope would remove. The server is read under its lock; nothing changes. */
export const describeUninstall = async (
  runtime: UninstallRuntime,
  scope: UninstallScope,
): Promise<UninstallPlan> => {
  let server: UninstallPlan["server"] = null;
  const run = runtime.server.run;
  if (scope !== "home") {
    const configDir = runtime.server.configDir;
    const read = await withServerStore(
      configDir,
      async (store) => {
        const installation = readServerInstallation(store);
        if (installation._tag === "error") throw installation.error;
        const identity = store.readIdentity();
        if (identity._tag === "error") throw identity.error;
        return {
          installation: installation.value,
          identity: identity.value,
          retry: readLeft(
            configDir,
            identity.value === null ? null : serverVolumeOwner(Buffer.from(identity.value)),
            installation.value?.config.dockerContext ?? null,
          ),
        };
      },
      { create: false },
    );
    if (read._tag === "error") {
      // An unconfigured directory is not an error for uninstall: there is nothing to remove,
      // unless Docker holds what an earlier install left.
      if (!read.error.message.startsWith("No Mend server is configured")) throw read.error;
      const found = await findLeftovers(run, null);
      server = "kind" in found ? found : (found.leftovers ?? "none");
    } else if (read.value.retry.state === "unknown") {
      server = {
        kind: "unobserved",
        source: "retry-record",
        dockerContext: read.value.installation?.config.dockerContext ?? null,
        problem: read.value.retry.problem,
      };
    } else if (read.value.installation === null) {
      const identity = read.value.identity;
      // A setup that stopped before it activated a generation still left its identity, and in
      // Docker what it claimed or found there: both go, or the next setup meets them again.
      const owner = identity === null ? null : serverVolumeOwner(Buffer.from(identity));
      const found = await findLeftovers(run, owner, read.value.retry.record?.dockerContext);
      server =
        "kind" in found
          ? found
          : exists(path.join(configDir, "identity.env"))
            ? {
                version: "(no active generation)",
                appUrl: "",
                dockerContext: found.dockerContext,
                observedInstallation: { owner, directory: null },
                leftByEarlier: read.value.retry.record?.names ?? [],
                edgeHost: null,
                generations: countEntries(path.join(configDir, "generations")),
                backups: countEntries(path.join(configDir, "backups")),
                ...(found.leftovers === null ? {} : { leftovers: found.leftovers }),
              }
            : (found.leftovers ?? "none");
    } else {
      const { config, directory } = read.value.installation;
      const context = config.dockerContext;
      const dockerProblem = await dockerProblemOn(run, context);
      let holdings: DockerHoldings = NO_HOLDINGS;
      let t3GatewayVolume = config.t3GatewayPort !== undefined;
      let extras: HostExtras | undefined;
      let present: ServerPresent | undefined;
      if (dockerProblem === null) {
        t3GatewayVolume ||=
          (await volumeOwner(run, context, `mend_${T3_GATEWAY_VOLUME}`)).state === "present";
        present = await serverPresent(
          run,
          { directory, dockerContext: context, overlays: composeOverlays(config) },
          serverVolumes({
            edgeHost: config.edgeHost ?? null,
            mirrors: mirrorServices(config.mirrors),
            t3GatewayVolume,
          }),
          `ghcr.io/sealant-sh/mend:${config.serverVersion}`,
        );
        const control = await volumeOwner(run, context, MEND_DOCKER_NAMESPACE.control);
        const owner =
          read.value.identity === null ? null : serverVolumeOwner(Buffer.from(read.value.identity));
        if (control.state === "present" && owner !== null && control.owner === owner) {
          const found = await findWorkspaces(run, context, MEND_DOCKER_NAMESPACE.control);
          if (!("problem" in found)) holdings = found;
        }
        if (scope === "all") {
          const composed = await run(
            "docker",
            serverComposeArgs(
              { directory, dockerContext: context, overlays: composeOverlays(config) },
              ["config", "--images"],
            ),
            { timeoutMs: DOCKER_DEADLINE_MS },
          );
          const mendImage = `ghcr.io/sealant-sh/mend:${config.serverVersion}`;
          const guard = await dockerIn(run, context, [
            "image",
            "inspect",
            mendImage,
            "--format",
            `{{index .Config.Labels "${NETWORK_GUARD_IMAGE_LABEL}"}}`,
          ]);
          // Boat's resource gateway, which the bundled worker pulled by the image's label.
          const boatGateway = await dockerIn(run, context, [
            "image",
            "inspect",
            mendImage,
            "--format",
            `{{index .Config.Labels "${BOAT_GATEWAY_IMAGE_LABEL}"}}`,
          ]);
          const candidates = [
            ...(composed.status === 0 ? composed.stdout.split(/\s+/) : []),
            ...(guard.status === 0 ? [guard.stdout.trim()] : []),
            ...(boatGateway.status === 0 ? [boatGateway.stdout.trim()] : []),
            // By its pin too: a re-run after a partial uninstall no longer has the Mend image,
            // and so no label to read it from.
            NETWORK_GUARD_IMAGE,
            DOCKER_SERVICE_IMAGE,
            // The edge's image stays after `--no-edge`, when the overlay no longer names it.
            EDGE_IMAGE,
            ...holdings.images,
          ].filter((image) => IMAGE_REFERENCE.test(image) && image !== mendImage);
          const found = await findImages(run, context, [...new Set(candidates)]);
          extras = {
            images: found.images,
            imageBytes: found.bytes,
            buildCache: await buildCacheSize(run, context),
            sysctl: await readSysctlFile(run, context),
          };
        }
      }
      server = {
        version: config.serverVersion,
        observedInstallation: {
          owner:
            read.value.identity === null
              ? null
              : serverVolumeOwner(Buffer.from(read.value.identity)),
          directory,
        },
        appUrl: config.appUrl,
        dockerContext: context,
        edgeHost: config.edgeHost ?? null,
        sshPort: config.sshPort,
        mirrors: mirrorServices(config.mirrors),
        t3GatewayVolume,
        generations: countEntries(path.join(configDir, "generations")),
        backups: countEntries(path.join(configDir, "backups")),
        dockerProblem,
        holdings,
        leftByEarlier: read.value.retry.record?.names ?? [],
        ...(extras === undefined ? {} : { extras }),
        ...(present === undefined ? {} : { present }),
      };
    }
  }
  let home: HomePlan | null = null;
  if (scope !== "server") {
    const cliConfig = path.join(runtime.cliHome, "cli.json");
    const sshDirectory = path.join(runtime.cliHome, "ssh");
    const installed = isInstallation(server) && server.appUrl !== "" ? server : null;
    const appHost = installed === null ? null : parseUrl(installed.appUrl)?.hostname;
    const owned = sshBlockOwned({
      urls: [
        ...(runtime.signedIn === null ? [] : [runtime.signedIn.url]),
        ...(installed === null ? [] : [installed.appUrl]),
        ...(installed?.edgeHost == null ? [] : [`https://${installed.edgeHost}`]),
      ],
      gateway:
        installed?.sshPort === undefined
          ? null
          : {
              hosts: [
                "localhost",
                "127.0.0.1",
                "::1",
                ...(appHost == null ? [] : [appHost.replace(/^\[|\]$/g, "").toLowerCase()]),
                ...(installed.edgeHost == null ? [] : [installed.edgeHost.toLowerCase()]),
              ],
              port: installed.sshPort,
            },
    });
    const blocks = readSshBlocks(runtime.sshConfigFile);
    const kept = blocks.filter((block) => !owned(block));
    // A kept block that signs with a key in the directory keeps the directory: that server still
    // has the key registered, and the block would stop working without it.
    const keyUsers = kept
      .filter((block) => block.identityFile !== null && within(sshDirectory, block.identityFile))
      .map((block) => block.alias);
    const sshDirectoryHere = exists(sshDirectory);
    home = {
      cliConfig: exists(cliConfig) ? cliConfig : null,
      sshDirectory: sshDirectoryHere && keyUsers.length === 0 ? sshDirectory : null,
      sshBlocks: blocks.filter(owned),
      sshBlocksKept: kept,
      ...(sshDirectoryHere && keyUsers.length > 0
        ? { sshDirectoryKept: { directory: sshDirectory, aliases: keyUsers } }
        : {}),
      signedIn: runtime.signedIn,
      signedInToThisServer:
        runtime.signedIn !== null &&
        isInstallation(server) &&
        server.appUrl !== "" &&
        signedInTo(runtime.signedIn.url, server.appUrl, server.edgeHost),
    };
  }
  return { scope, server, home };
};

const isInstallation = (server: UninstallPlan["server"]): server is ServerPlan =>
  server !== null && server !== "none" && !("kind" in server);

const isLeftovers = (server: UninstallPlan["server"]): server is LeftoversPlan =>
  server !== null && server !== "none" && "kind" in server && server.kind === "leftovers";

/** Why the plan cannot run as asked, before anything is touched; null when it can. */
export const planRefusal = (plan: UninstallPlan): string | null => {
  if (
    plan.server !== null &&
    plan.server !== "none" &&
    "kind" in plan.server &&
    plan.server.kind === "unobserved"
  ) {
    if (plan.server.source === "retry-record")
      return `${plan.server.problem} Nothing was removed${plan.scope === "all" ? "; run mend uninstall --home to remove only this machine's files" : ""}.`;
    const context = plan.server.dockerContext;
    return `Docker could not be observed${context === null ? " on the current context" : ` on context ${context}`} (${plan.server.problem}), so nothing was removed. Start Docker and run mend uninstall again${plan.scope === "all" ? ", or run mend uninstall --home to remove only this machine's files" : ""}.`;
  }
  if (!isInstallation(plan.server) || plan.server.dockerProblem == null) return null;
  return `Docker is not answering on context ${plan.server.dockerContext} (${plan.server.dockerProblem}), so nothing was removed. Start Docker and run mend uninstall again${plan.scope === "all" ? ", or run mend uninstall --home to remove only this machine's files" : ""}.`;
};

const workspaceLines = (holdings: DockerHoldings, context: string): ReadonlyArray<string> => {
  if (holdings.workspaces.length === 0) return [];
  const running = holdings.workspaces.filter((workspace) => workspace.running);
  const names = holdings.workspaces.map((workspace) => workspace.name);
  return [
    `sessions ${running.length === 0 ? "none live" : plural(running.length, "live session")} · ${plural(names.length, "workspace container")} on docker context ${context} (${listOf(names)})`,
    `         ${running.length === 0 ? "they are removed" : "uninstall stops them, then removes them"} with their Docker services, volumes and networks; unsaved work in them is lost`,
  ];
};

/** What an earlier install left, one line per kind, its sessions' workspaces after. */
const leftoverLines = (plan: LeftoversPlan): ReadonlyArray<string> => [
  ...(plan.containers.length === 0 ? [] : [`         containers ${plan.containers.join(", ")}`]),
  ...(plan.volumes.length === 0 ? [] : [`         volumes ${plan.volumes.join(", ")}`]),
  ...(plan.networks.length === 0 ? [] : [`         networks ${plan.networks.join(", ")}`]),
  ...workspaceLines(plan.holdings, plan.dockerContext),
];

/** The plan as the terminal shows it before asking: one line per thing that goes. */
export const planLines = (plan: UninstallPlan, configDir: string): ReadonlyArray<string> => {
  const lines: Array<string> = [];
  if (plan.server === "none") {
    lines.push(`server   none installed under ${configDir}`);
  } else if (isLeftovers(plan.server)) {
    lines.push(
      `server   none configured under ${configDir}, but docker context ${plan.server.dockerContext} holds what an earlier Mend install left:`,
    );
    lines.push(...leftoverLines(plan.server));
  } else if (isInstallation(plan.server)) {
    const { version, appUrl, dockerContext, edgeHost, generations, backups } = plan.server;
    lines.push(
      `server   Mend ${version}${appUrl === "" ? "" : ` at ${appUrl}`}${dockerContext === "" ? "" : ` · docker context ${dockerContext}`}`,
    );
    if (dockerContext !== "" && plan.server.observedInstallation.directory !== null) {
      // Only what Docker still holds, when it was asked: a re-run names nothing already gone.
      const present = plan.server.present;
      const containers = present?.containers ?? serverServices(plan.server);
      const volumes = present?.volumes ?? serverVolumes(plan.server);
      const image = present === undefined || present.image;
      const parts = [
        ...(containers.length === 0 ? [] : [`containers ${containers.join(", ")}`]),
        ...(volumes.length === 0 ? [] : [`volumes ${volumes.join(", ")}`]),
        ...(image ? [`image ghcr.io/sealant-sh/mend:${version}`] : []),
        ...(edgeHost === null ? [] : [`the edge for ${edgeHost}`]),
      ];
      if (parts.length > 0) lines.push(`         ${parts.join(" · ")}`);
    }
    lines.push(
      `         ${configDir}: identity.env, active, ${plural(generations, "generation")}, ${plural(backups, "backup")}`,
    );
    const leftovers = plan.server.leftovers;
    if (leftovers !== undefined) {
      lines.push(
        `         and on docker context ${leftovers.dockerContext}, what that setup or an earlier install left:`,
      );
      lines.push(...leftoverLines(leftovers));
    }
    lines.push(...workspaceLines(plan.server.holdings ?? NO_HOLDINGS, dockerContext));
    const left = plan.server.leftByEarlier ?? [];
    if (left.length > 0)
      lines.push(`         left by an earlier mend uninstall: ${left.join(", ")}`);
    const extras = plan.server.extras;
    if (extras !== undefined) {
      if (extras.images.length > 0) {
        lines.push(
          `images   ${plural(extras.images.length, "image")} Mend pulled or built, ${formatBytes(extras.imageBytes)}: ${listOf(extras.images, 4)}`,
        );
      }
      if (extras.buildCache !== null) {
        lines.push(
          `         Docker's build cache, ${extras.buildCache}: shared by every build on this daemon, so uninstall asks about it separately`,
        );
      }
      if (extras.sysctl.state === "mend") {
        lines.push(
          `host     ${HOST_USER_NAMESPACE_SYSCTL_FILE}, which setup wrote${extras.sysctl.restore === null ? "" : `; ${extras.sysctl.restore.key} goes back to ${extras.sysctl.restore.value}`}`,
        );
      } else if (extras.sysctl.state === "by-hand") {
        lines.push(
          `host     ${HOST_USER_NAMESPACE_SYSCTL_FILE} stays: setup did not write it (to restore the default: ${sysctlRestoreCommand(extras.sysctl.restore)})`,
        );
      }
    }
  } else if (plan.server !== null) {
    lines.push(
      plan.server.source === "retry-record"
        ? `server   ${plan.server.problem}; server files and resources stay`
        : `server   Docker could not be observed${plan.server.dockerContext === null ? " on the current context" : ` on context ${plan.server.dockerContext}`}: ${plan.server.problem}; server files and resources stay`,
    );
  }
  if (plan.home !== null) {
    const parts: Array<string> = [];
    if (plan.home.cliConfig !== null) {
      parts.push(
        plan.home.signedIn === null
          ? plan.home.cliConfig
          : `${plan.home.cliConfig} (signed in to ${plan.home.signedIn.url})`,
      );
    }
    if (plan.home.sshDirectory !== null) parts.push(plan.home.sshDirectory);
    for (const block of plan.home.sshBlocks) parts.push(`~/.ssh/config ${blockLabel(block)}`);
    if (plan.home.signedIn !== null && plan.home.signedInToThisServer !== true) {
      parts.push(`this machine's workspace ssh key on ${plan.home.signedIn.url}, if registered`);
    }
    lines.push(parts.length === 0 ? "home     nothing of Mend's here" : `home     ${parts[0]}`);
    for (const part of parts.slice(1)) lines.push(`         ${part}`);
    for (const block of plan.home.sshBlocksKept ?? []) {
      lines.push(
        block.legacy
          ? `stays    ~/.ssh/config ${blockLabel(block)}: an older mend ssh setup wrote it and it names no server`
          : `stays    ~/.ssh/config ${blockLabel(block)}: another server's`,
      );
    }
    const keyKept = plan.home.sshDirectoryKept;
    if (keyKept !== undefined) {
      lines.push(
        `stays    ${keyKept.directory}: ${keyKept.aliases.map((alias) => `Host ${alias}`).join(", ")} ${keyKept.aliases.length === 1 ? "signs" : "sign"} with a key in it`,
      );
    }
  }
  return lines;
};

/** True when the plan deletes repositories, worktrees or a database: the typed confirmation gate. */
export const planDeletesData = (plan: UninstallPlan): boolean =>
  plan.server !== null && plan.server !== "none";

/** True when there is nothing at all to remove. */
export const planIsEmpty = (plan: UninstallPlan): boolean =>
  (plan.server === null || plan.server === "none") &&
  (plan.home === null ||
    (plan.home.cliConfig === null &&
      plan.home.sshDirectory === null &&
      plan.home.sshBlocks.length === 0));

// ─── carrying it out ────────────────────────────────────────────────────────

export interface UninstallOutcome {
  /** What could not be done, in the words a person can act on. Empty means clean. */
  readonly failures: ReadonlyArray<string>;
  /** Things left in place on purpose, each with why. */
  readonly leftovers: ReadonlyArray<string>;
  /** Short names of what stays on this machine, for the last line; empty when nothing does. */
  readonly remaining: ReadonlyArray<string>;
  /**
   * What the plan named that the uninstall did not get to, because it stopped first: not kept by
   * anyone's choice, so never said as "kept". Absent when it got to everything.
   */
  readonly notReached?: ReadonlyArray<string>;
}

interface Report {
  readonly write: (line: string) => void;
  readonly failures: Array<string>;
  readonly leftovers: Array<string>;
  readonly remaining: Array<string>;
}

/**
 * Remove workspace containers, with their anonymous volumes: the Docker service keeps its image
 * store in one. Returns the names it could not remove.
 */
const removeWorkspaceContainers = async (
  run: Run,
  context: string,
  holdings: DockerHoldings,
  report: Report,
): Promise<ReadonlyArray<string>> => {
  const left: Array<string> = [];
  const containers = [
    ...holdings.workspaces.map((workspace) => workspace.name),
    ...holdings.sidecars,
  ];
  const removed: Array<string> = [];
  for (const name of containers) {
    const gone = await dockerIn(run, context, ["container", "rm", "-f", "-v", name], 120_000);
    if (gone.status === 0 || notFound(gone)) removed.push(name);
    else {
      left.push(name);
      report.failures.push(
        `could not remove workspace container ${name}: ${detail(gone)}. To remove it: docker --context ${context} rm -f -v ${name}`,
      );
    }
  }
  if (removed.length > 0) {
    const live = holdings.workspaces.filter(
      (workspace) => workspace.running && removed.includes(workspace.name),
    ).length;
    report.write(
      `removed ${plural(removed.length, "workspace container")}${live > 0 ? `, ${live} of them live` : ""}, with their volumes (${listOf(removed)})`,
    );
  }
  return left;
};

/**
 * Remove workspace networks. Only once nothing of the server's is on them either: the Docker
 * mirror joins every workspace's network, and Docker refuses to remove a network a container is
 * still attached to (RC 0.36.0-next.761). Returns the names it could not remove.
 */
const removeWorkspaceNetworks = async (
  run: Run,
  context: string,
  names: ReadonlyArray<string>,
  report: Report,
): Promise<ReadonlyArray<string>> => {
  const left: Array<string> = [];
  const networks: Array<string> = [];
  for (const name of names) {
    const gone = await dockerIn(run, context, ["network", "rm", name]);
    if (gone.status === 0 || notFound(gone)) networks.push(name);
    else {
      left.push(name);
      report.failures.push(
        `could not remove network ${name}: ${detail(gone)}. To remove it: docker --context ${context} network rm ${name}`,
      );
    }
  }
  if (networks.length > 0) report.write(`removed workspace networks ${listOf(networks)}`);
  return left;
};

/** Remove named networks and volumes, each on its own, saying which went and which did not. */
const removeEach = async (
  run: Run,
  context: string,
  kind: "network" | "volume",
  names: ReadonlyArray<string>,
  report: Report,
): Promise<ReadonlyArray<string>> => {
  const left: Array<string> = [];
  const removed: Array<string> = [];
  for (const name of names) {
    const gone = await dockerIn(run, context, [kind, "rm", name]);
    if (gone.status === 0 || notFound(gone)) removed.push(name);
    else {
      left.push(name);
      report.failures.push(`could not remove ${kind} ${name}: ${detail(gone)}`);
    }
  }
  if (removed.length > 0)
    report.write(`removed ${kind}${removed.length === 1 ? "" : "s"} ${removed.join(", ")}`);
  return left;
};

/** The pending names from an earlier run that are still there, as workspace holdings. */
const pendingHoldings = async (
  run: Run,
  context: string,
  names: ReadonlyArray<string>,
): Promise<
  | { readonly holdings: DockerHoldings; readonly volumes: ReadonlyArray<string> }
  | { readonly problem: string }
> => {
  if (names.length === 0) return { holdings: NO_HOLDINGS, volumes: [] };
  const containers = await listNamesIn(run, context, "container", []);
  if ("problem" in containers)
    return { problem: `could not rediscover pending containers: ${containers.problem}` };
  const networks = await listNamesIn(run, context, "network", []);
  if ("problem" in networks)
    return { problem: `could not rediscover pending networks: ${networks.problem}` };
  const volumes = await listNamesIn(run, context, "volume", []);
  if ("problem" in volumes)
    return { problem: `could not rediscover pending volumes: ${volumes.problem}` };
  return {
    holdings: {
      workspaces: names
        .filter((name) => containers.includes(name))
        .map((name) => ({ name, running: false })),
      sidecars: [],
      networks: names.filter((name) => networks.includes(name)),
      images: [],
    },
    volumes: names.filter((name) => volumes.includes(name)),
  };
};

const removeServer = async (
  runtime: UninstallRuntime,
  plan: ServerPlan,
  report: Report,
): Promise<"removed" | "partial" | "refused"> => {
  const { server } = runtime;
  const run = server.run;
  const configDir = server.configDir;
  let outcome: "removed" | "partial" | "refused" = "removed";
  const result = await withServerStore(
    configDir,
    async (store) => {
      const read = readServerInstallation(store);
      if (read._tag === "error") throw read.error;
      const installation = read.value;
      const identity = store.readIdentity();
      if (identity._tag === "error") throw identity.error;
      const left: Array<string> = [];
      const currentOwner =
        identity.value === null ? null : serverVolumeOwner(Buffer.from(identity.value));
      if (
        currentOwner !== plan.observedInstallation.owner ||
        (installation?.directory ?? null) !== plan.observedInstallation.directory
      ) {
        report.failures.push(
          "The server installation changed after the uninstall plan was read; nothing was removed. Run mend uninstall again to read its current identity and generation.",
        );
        outcome = "refused";
        return;
      }
      const retry = readLeft(
        configDir,
        currentOwner,
        installation?.config.dockerContext ?? plan.dockerContext,
      );
      if (retry.state === "unknown") {
        report.failures.push(retry.problem);
        outcome = "refused";
        return;
      }
      const pendingNames = retry.record?.names ?? [];
      const context = installation?.config.dockerContext ?? plan.dockerContext;
      const pending = await pendingHoldings(run, context, pendingNames);
      if ("problem" in pending) {
        report.failures.push(
          `${pending.problem}. The retry record, anchor and server files stay; run mend uninstall again once Docker answers.`,
        );
        report.remaining.push(...pendingNames, `volume ${MEND_DOCKER_NAMESPACE.store}`, configDir);
        outcome = "refused";
        return;
      }
      if (installation !== null) {
        // Nothing is touched while Docker does not answer: a refusal in Mend's words.
        const problem = await dockerProblemOn(run, context);
        if (problem !== null) {
          throw new ServerRefusal(
            `Docker is not answering on context ${context} (${problem}), so nothing was removed. Start Docker and run mend uninstall again.`,
          );
        }
        const owner =
          identity.value === null ? null : serverVolumeOwner(Buffer.from(identity.value));
        const namespace =
          installation.config.bucket === "garage"
            ? MEND_DOCKER_NAMESPACE_WITH_GARAGE
            : MEND_DOCKER_NAMESPACE;
        const controlIsOurs = async (): Promise<boolean> => {
          const control = await volumeOwner(run, context, namespace.control);
          if (control.state === "unknown") {
            report.failures.push(
              `could not inspect volume ${namespace.control}: ${control.detail}`,
            );
            left.push(namespace.control);
          }
          return control.state === "present" && owner !== null && control.owner === owner;
        };
        // Workspace networks wait until the server's own containers are gone: the Docker mirror
        // is attached to each of them.
        const workspaceNetworks = new Set<string>();
        const recordedNames = new Set(pendingNames);
        const sweepWorkspaces = async (): Promise<void> => {
          if (!(await controlIsOurs())) return;
          const found = await findWorkspaces(run, context, namespace.control);
          if ("problem" in found) {
            report.failures.push(`could not list the installation's workspaces: ${found.problem}`);
            left.push(namespace.control);
            return;
          }
          for (const name of [
            ...found.workspaces.map((workspace) => workspace.name),
            ...found.sidecars,
            ...found.networks,
          ])
            recordedNames.add(name);
          if (owner !== null) writeLeft(configDir, [...recordedNames], context, owner);
          left.push(...(await removeWorkspaceContainers(run, context, found, report)));
          for (const name of found.networks) workspaceNetworks.add(name);
        };
        const target = {
          directory: installation.directory,
          dockerContext: context,
          overlays: composeOverlays(installation.config),
        };
        // What Compose has here before anything stops, so the output names only what was there.
        const services = await composeServices(run, target);

        // The server first stops launching (its app container stops), then its sessions' workspaces
        // go, live ones included, so nothing holds the control volume or the project network.
        await run("docker", serverComposeArgs(target, ["stop", "--timeout", "30", "mend"]), {
          timeoutMs: serverProcessDeadlines.stop,
        });
        await sweepWorkspaces();
        left.push(...(await removeWorkspaceContainers(run, context, pending.holdings, report)));
        for (const name of pending.holdings.networks) workspaceNetworks.add(name);

        // Containers, the project network and the Compose-owned volumes go together; a
        // failure here keeps the files, so the next attempt can still find the installation.
        const down = await run(
          "docker",
          serverComposeArgs(target, ["down", "--volumes", "--remove-orphans", "--timeout", "30"]),
          { timeoutMs: serverProcessDeadlines.stop },
        );
        if (down.status !== 0) {
          throw new ServerRefusal(
            `Docker did not take the server down (docker compose down: ${detail(down)}). Its volumes and files are kept; run mend uninstall again once Docker answers.`,
          );
        }
        const containers =
          services ??
          serverServices({
            edgeHost: installation.config.edgeHost,
            mirrors: mirrorServices(installation.config.mirrors),
          });
        if (containers.length > 0) {
          server.writeLine(
            `removed containers ${containers.join(", ")} and the Compose-owned volumes`,
          );
        }
        // A workspace the server started while it stopped.
        await sweepWorkspaces();
        // The server's containers, the mirrors among them, are off the workspaces' networks now.
        left.push(...(await removeWorkspaceNetworks(run, context, [...workspaceNetworks], report)));

        // What Compose left: its project network while a workspace still held it, and the bundle's
        // volumes it could not remove. The t3code gateway's volume, with paired people's device
        // tokens, is one when the gateway was turned off: Compose no longer knows it.
        const compose = `label=com.docker.compose.project=${MEND_DOCKER_NAMESPACE.project}`;
        const networks = await listNamesIn(run, context, "network", [compose]);
        if ("problem" in networks) {
          // Unlisted is not gone: the project network counts as left, so the identity stays.
          report.failures.push(`could not list networks: ${networks.problem}`);
          left.push(`${MEND_DOCKER_NAMESPACE.project}_default`);
        } else {
          const bundle = networks.filter((name) => BUNDLE_NETWORKS.has(name));
          left.push(...(await removeEach(run, context, "network", bundle, report)));
        }
        const composeVolumes = await listNamesIn(run, context, "volume", [compose]);
        if ("problem" in composeVolumes) {
          report.failures.push(`could not list Compose volumes: ${composeVolumes.problem}`);
          left.push(namespace.store);
        }
        const gatewayVolume = `mend_${T3_GATEWAY_VOLUME}`;
        const gateway = await volumeOwner(run, context, gatewayVolume);
        if (gateway.state === "unknown") {
          report.failures.push(`could not inspect volume ${gatewayVolume}: ${gateway.detail}`);
          left.push(gatewayVolume);
        }
        const strayVolumes = [
          ...new Set([
            ...("problem" in composeVolumes
              ? []
              : composeVolumes.filter((name) => BUNDLE_COMPOSE_VOLUMES.has(name))),
            ...(gateway.state === "present" ? [gatewayVolume] : []),
            ...pending.volumes.filter((name) => BUNDLE_COMPOSE_VOLUMES.has(name)),
          ]),
        ];
        left.push(...(await removeEach(run, context, "volume", strayVolumes, report)));

        // The external volumes are the data. Only this installation's own label allows their
        // removal; anything else is somebody's data and stays, named. The anchor goes last.
        const owned: Array<string> = [];
        for (const name of secondaryVolumesOf(namespace)) {
          const volume = await volumeOwner(run, context, name);
          if (volume.state === "absent") continue;
          if (volume.state === "unknown") {
            report.failures.push(`could not inspect volume ${name}: ${volume.detail}`);
            left.push(name);
          }
          if (volume.state === "present" && owner !== null && volume.owner === owner) {
            owned.push(name);
          } else {
            report.leftovers.push(
              volume.state === "unknown"
                ? `volume ${name}: ${volume.detail}; it stays`
                : `volume ${name}: it carries another installation's label, or none, so it stays (docker --context ${context} volume inspect ${name})`,
            );
            report.remaining.push(`volume ${name}`);
          }
        }
        left.push(...(await removeEach(run, context, "volume", owned, report)));

        const image = `ghcr.io/sealant-sh/mend:${installation.config.serverVersion}`;
        const untagged = await dockerIn(run, context, ["image", "rm", image]);
        if (untagged.status === 0) server.writeLine(`removed image ${image}`);
        else if (!notFound(untagged)) {
          report.leftovers.push(`image ${image}: ${detail(untagged)}`);
          report.remaining.push(`image ${image}`);
        }

        const anchor = await volumeOwner(run, context, namespace.store);
        if (anchor.state === "unknown") {
          report.failures.push(`could not inspect volume ${namespace.store}: ${anchor.detail}`);
          left.push(namespace.store);
        }
        if (left.length > 0) {
          // Keep the anchor and the identity: they let the next run find and finish this, and a
          // reinstall over them claims what is left instead of refusing it.
          if (owner !== null) writeLeft(configDir, left, context, owner);
          report.failures.push(
            `the uninstall is not finished: ${left.join(", ")} ${left.length === 1 ? "is" : "are"} still there. Volume ${namespace.store} and ${configDir} (identity, generations) stay so that mend uninstall can finish it; run it again, or reinstall over it with mend server setup.`,
          );
          report.remaining.push(...left, `volume ${namespace.store}`, configDir);
          outcome = "partial";
          return;
        }
        if (anchor.state === "present" && owner !== null && anchor.owner === owner) {
          left.push(...(await removeEach(run, context, "volume", [namespace.store], report)));
        } else if (anchor.state !== "absent") {
          report.leftovers.push(
            `volume ${namespace.store}: ownership could not be confirmed for this installation, so it stays (docker --context ${context} volume inspect ${namespace.store})`,
          );
          report.remaining.push(`volume ${namespace.store}`);
        }
        if (left.length > 0) {
          if (owner !== null) writeLeft(configDir, left, context, owner);
          report.remaining.push(...left, configDir);
          outcome = "partial";
          return;
        }
        if (installation.config.macHostVm !== undefined) {
          const removedMac = await removeMacHostVm(server, installation.config.macHostVm);
          if (removedMac.length > 0) {
            server.writeLine(`removed macOS host-vm resources: ${removedMac.join(", ")}`);
          }
        }
      } else {
        // No generation was activated: what Docker holds goes first, and the identity stays while
        // anything does, so the next run still knows the anchor it claimed for its own.
        const found = await findLeftovers(run, currentOwner, plan.dockerContext);
        if ("kind" in found) {
          report.failures.push(
            planRefusal({ scope: "server", server: found, home: null }) ?? found.problem,
          );
          outcome = "refused";
          return;
        }
        const fresh: LeftoversPlan = found.leftovers ?? {
          kind: "leftovers",
          dockerContext: context,
          containers: [],
          networks: [],
          volumes: [],
          holdings: NO_HOLDINGS,
        };
        const leftovers: LeftoversPlan = {
          ...fresh,
          volumes: [...new Set([...fresh.volumes, ...pending.volumes])],
          holdings: {
            ...fresh.holdings,
            workspaces: [
              ...fresh.holdings.workspaces,
              ...pending.holdings.workspaces.filter(
                ({ name }) =>
                  !fresh.containers.includes(name) &&
                  !fresh.holdings.workspaces.some((workspace) => workspace.name === name),
              ),
            ],
            networks: [...new Set([...fresh.holdings.networks, ...pending.holdings.networks])],
          },
        };
        if (currentOwner !== null)
          writeLeft(
            configDir,
            [
              ...leftovers.containers,
              ...leftovers.volumes,
              ...leftovers.networks,
              ...leftovers.holdings.workspaces.map((workspace) => workspace.name),
              ...leftovers.holdings.sidecars,
              ...leftovers.holdings.networks,
            ],
            context,
            currentOwner,
          );
        const kept = await removeLeftovers(runtime, leftovers, report, currentOwner);
        if (kept.length > 0) {
          if (currentOwner !== null) writeLeft(configDir, kept, context, currentOwner);
          report.remaining.push(configDir);
          outcome = "partial";
          return;
        }
      }
      // The lock directory is the store's own; its release removes it after this returns.
      for (const name of [...SERVER_FILES, LEFT_FILE]) {
        fs.rmSync(path.join(configDir, name), { recursive: true, force: true });
      }
      server.writeLine(`removed ${configDir}/{identity.env, active, generations, backups}`);
    },
    { create: false },
  );
  if (result._tag === "error") {
    report.failures.push(result.error.message);
    return "refused";
  }
  return outcome;
};

/**
 * No active configuration here: remove what an earlier install left, as the plan named it.
 * Returns the names Docker kept.
 */
const removeLeftovers = async (
  runtime: UninstallRuntime,
  plan: LeftoversPlan,
  report: Report,
  owner: string | null = null,
): Promise<ReadonlyArray<string>> => {
  const run = runtime.server.run;
  const context = plan.dockerContext;
  const left: Array<string> = [];
  for (const name of plan.containers) {
    const gone = await dockerIn(run, context, ["container", "rm", "-f", "-v", name], 120_000);
    if (gone.status === 0 || notFound(gone)) report.write(`removed container ${name}`);
    else {
      left.push(name);
      report.failures.push(`could not remove container ${name}: ${detail(gone)}`);
    }
  }
  // The earlier install's containers went first, so nothing of its holds the workspaces' networks.
  left.push(...(await removeWorkspaceContainers(run, context, plan.holdings, report)));
  left.push(...(await removeWorkspaceNetworks(run, context, plan.holdings.networks, report)));
  left.push(...(await removeEach(run, context, "network", plan.networks, report)));
  // Each labelled volume once more by its label at removal: nothing else's data goes.
  const volumes: Array<string> = [];
  for (const name of plan.volumes) {
    if (BUNDLE_COMPOSE_VOLUMES.has(name)) {
      volumes.push(name);
      continue;
    }
    const volume = await volumeOwner(run, context, name);
    if (volume.state === "unknown") {
      left.push(name);
      report.failures.push(`could not inspect volume ${name}: ${volume.detail}`);
    }
    if (
      volume.state === "present" &&
      volume.owner !== null &&
      (owner === null || volume.owner === owner)
    )
      volumes.push(name);
    else if (volume.state === "present") {
      report.leftovers.push(
        `volume ${name}: it carries another installation's label, or none, so it stays (docker --context ${context} volume inspect ${name})`,
      );
      report.remaining.push(`volume ${name}`);
    }
  }
  // An anchor here is the unactivated setup's own (the plan holds it only then): it goes last,
  // once nothing else is left.
  const store = MEND_DOCKER_NAMESPACE.store;
  left.push(
    ...(await removeEach(
      run,
      context,
      "volume",
      volumes.filter((name) => name !== store),
      report,
    )),
  );
  if (volumes.includes(store)) {
    if (left.length === 0)
      left.push(...(await removeEach(run, context, "volume", [store], report)));
    else left.push(store);
  }
  if (left.length > 0) report.remaining.push(...left);
  return left;
};

/** Reobserve orphaned resources under the same lock a setup uses before claiming them. */
const removeOrphanedLeftovers = async (
  runtime: UninstallRuntime,
  plan: LeftoversPlan,
  report: Report,
): Promise<"removed" | "partial" | "refused"> => {
  const result = await withServerStore(runtime.server.configDir, async (store) => {
    const installation = readServerInstallation(store);
    if (installation._tag === "error") throw installation.error;
    const identity = store.readIdentity();
    if (identity._tag === "error") throw identity.error;
    if (installation.value !== null || identity.value !== null) {
      report.failures.push(
        "The server installation changed after the uninstall plan was read; nothing was removed. Run mend uninstall again to read its current identity and generation.",
      );
      return "refused";
    }
    const retry = readLeft(runtime.server.configDir, null, plan.dockerContext);
    if (retry.state === "unknown") {
      report.failures.push(retry.problem);
      return "refused";
    }
    const found = await findLeftovers(runtime.server.run, null, plan.dockerContext);
    if ("kind" in found) {
      report.failures.push(
        planRefusal({ scope: "server", server: found, home: null }) ?? found.problem,
      );
      return "refused";
    }
    if (found.leftovers === null) return "removed";
    const left = await removeLeftovers(runtime, found.leftovers, report);
    return left.length === 0 ? "removed" : "partial";
  });
  if (result._tag === "error") {
    report.failures.push(result.error.message);
    return "refused";
  }
  return result.value;
};

/** With `all`: the sysctl file setup wrote, then the images Mend pulled and built. */
const removeHostExtras = async (
  runtime: UninstallRuntime,
  context: string,
  extras: HostExtras,
  report: Report,
): Promise<void> => {
  const run = runtime.server.run;
  const sysctl = extras.sysctl;
  if (sysctl.state === "mend") {
    const { restore } = sysctl;
    const removed = await dockerIn(run, context, [
      "run",
      "--rm",
      "--pull",
      "never",
      "--privileged",
      "--network",
      "none",
      "--volume",
      `${path.dirname(HOST_USER_NAMESPACE_SYSCTL_FILE)}:/host/sysctl.d`,
      "--volume",
      "/proc/sys:/host/proc-sys",
      "--entrypoint",
      "sh",
      HOST_HELPER_IMAGE,
      "-c",
      // The marker is read again as the file goes: a file rewritten by hand since the plan stays.
      `f=/host/sysctl.d/${path.basename(HOST_USER_NAMESPACE_SYSCTL_FILE)}; [ "$(head -n 1 "$f")" = "$1" ] || exit 4; rm -f "$f" && { [ -z "$2" ] || printf '%s\\n' "$3" > "/host/proc-sys/$2"; }`,
      "mend-uninstall-userns",
      HOST_USER_NAMESPACE_SYSCTL_MARKER,
      restore === null ? "" : restore.key.replaceAll(".", "/"),
      restore === null ? "" : restore.value,
    ]);
    if (removed.status === 0) {
      report.write(
        `removed ${HOST_USER_NAMESPACE_SYSCTL_FILE}${restore === null ? "" : ` and set ${restore.key} back to ${restore.value}`}`,
      );
    } else {
      report.leftovers.push(
        `${HOST_USER_NAMESPACE_SYSCTL_FILE}: Docker could not remove it (${detail(removed)}). On the host, run: ${sysctlRestoreCommand(sysctl.restore)}`,
      );
      report.remaining.push(HOST_USER_NAMESPACE_SYSCTL_FILE);
    }
  } else if (sysctl.state === "by-hand") {
    report.leftovers.push(
      `${HOST_USER_NAMESPACE_SYSCTL_FILE}: setup did not write it, so it stays. To restore the kernel's default: ${sysctlRestoreCommand(sysctl.restore)}`,
    );
    report.remaining.push(HOST_USER_NAMESPACE_SYSCTL_FILE);
  }
  const removed: Array<string> = [];
  let refused: Array<{ readonly image: string; readonly why: string }> = [];
  for (const image of extras.images) {
    const gone = await dockerIn(run, context, ["image", "rm", image]);
    if (gone.status === 0 || notFound(gone)) removed.push(image);
    else refused.push({ image, why: detail(gone) });
  }
  // A refusal can be one the rest of the list answered: an id still tagged by a name removed
  // after it, or a parent of an image that went. Ask once more; an image no longer there is gone.
  const retried: Array<{ readonly image: string; readonly why: string }> = [];
  for (const { image } of refused) {
    const gone = await dockerIn(run, context, ["image", "rm", image]);
    if (gone.status === 0 || notFound(gone)) removed.push(image);
    else retried.push({ image, why: detail(gone) });
  }
  refused = retried;
  if (removed.length > 0) {
    report.write(`removed ${plural(removed.length, "image")} (${listOf(removed, 4)})`);
  }
  for (const { image, why } of refused) {
    report.leftovers.push(
      `image ${image}: ${why}. To remove it: docker --context ${context} image rm ${image}`,
    );
  }
  if (refused.length > 0) report.remaining.push(plural(refused.length, "image"));
};

/** What `all` removes once the server is gone, as said when the uninstall stopped before it. */
const notReachedExtras = (extras: HostExtras): ReadonlyArray<string> => [
  ...(extras.images.length === 0
    ? []
    : [`${plural(extras.images.length, "image")} (${listOf(extras.images, 4)})`]),
  ...(extras.sysctl.state === "mend" ? [HOST_USER_NAMESPACE_SYSCTL_FILE] : []),
];

/**
 * Docker's build cache after the uninstall ran, by the answer to its separate question. A yes is
 * carried out once the server is gone; a yes the uninstall stopped before is "not reached", never
 * "kept" (RC 0.36.0-next.761 on a Mac said "kept" after a y). Returns the line to say.
 */
export const settleBuildCache = async (
  runtime: UninstallRuntime,
  context: string,
  size: string,
  clear: boolean,
  outcome: UninstallOutcome,
): Promise<{ readonly kind: "removed" | "kept" | "not reached"; readonly line: string }> => {
  const prune = `docker --context ${context} builder prune --all removes it`;
  if (!clear) return { kind: "kept", line: `Docker's build cache, ${size}: ${prune}` };
  if (outcome.failures.length > 0) {
    return {
      kind: "not reached",
      line: `Docker's build cache, ${size}: the uninstall stopped before it; run mend uninstall again, or ${prune}`,
    };
  }
  const problem = await clearBuildCache(runtime, context);
  return problem === null
    ? { kind: "removed", line: `removed Docker's build cache (${size})` }
    : { kind: "kept", line: `Docker's build cache, ${size} (${problem}): ${prune}` };
};

/** Clear Docker's build cache, after the plan's separate question. */
export const clearBuildCache = async (
  runtime: UninstallRuntime,
  context: string,
): Promise<string | null> => {
  const pruned = await dockerIn(
    runtime.server.run,
    context,
    ["builder", "prune", "--all", "--force"],
    serverProcessDeadlines.stop,
  );
  return pruned.status === 0 ? null : detail(pruned);
};

/** The files a server keeps under the config directory, as `server setup` writes them. */
const SERVER_OWNED = new Set<string>([...SERVER_FILES, LEFT_FILE, "server.lock"]);

const removeHome = async (
  runtime: UninstallRuntime,
  plan: HomePlan,
  report: Report,
): Promise<void> => {
  const { server } = runtime;
  if (plan.cliConfig !== null) {
    fs.rmSync(plan.cliConfig, { force: true });
    server.writeLine(`removed ${plan.cliConfig}`);
  }
  if (plan.sshDirectory !== null) {
    fs.rmSync(plan.sshDirectory, { recursive: true, force: true });
    server.writeLine(`removed ${plan.sshDirectory}`);
  }
  if (plan.sshBlocks.length > 0) {
    // Exactly the blocks the plan named go; the file is read again, so nothing else is touched.
    const planned = new Set(plan.sshBlocks.map((block) => block.alias));
    try {
      const before = fs.readFileSync(runtime.sshConfigFile, "utf8");
      const stripped = stripManagedWorkspaceSshBlocks(before, (block) => planned.has(block.alias));
      if (!stripped.ok) throw stripped.error;
      if (stripped.value.removed.length > 0) {
        fs.writeFileSync(runtime.sshConfigFile, stripped.value.config, { mode: 0o600 });
        server.writeLine(
          `removed ${stripped.value.removed.map((block) => `Host ${block.alias}`).join(", ")} from ${runtime.sshConfigFile}`,
        );
      }
    } catch (cause) {
      report.failures.push(
        `${runtime.sshConfigFile}: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  }
  for (const block of plan.sshBlocksKept ?? []) {
    if (!block.legacy) continue;
    report.leftovers.push(legacyBlockNote(block, runtime.sshConfigFile));
    report.remaining.push(`Host ${block.alias} in ${runtime.sshConfigFile}`);
  }
  const keyKept = plan.sshDirectoryKept;
  if (keyKept !== undefined) {
    report.leftovers.push(
      `${keyKept.directory}: ${keyKept.aliases.map((alias) => `Host ${alias}`).join(", ")} in ${runtime.sshConfigFile} ${keyKept.aliases.length === 1 ? "signs" : "sign"} with a key in it, so it stays`,
    );
  }
  // The directory itself goes only when nothing else lives there.
  let remaining: ReadonlyArray<string> = [];
  try {
    remaining = fs.readdirSync(runtime.cliHome);
  } catch {
    return;
  }
  if (remaining.length === 0) {
    fs.rmdirSync(runtime.cliHome);
    server.writeLine(`removed ${runtime.cliHome}`);
    return;
  }
  const serverFiles = remaining.filter((name) => SERVER_OWNED.has(name));
  const keyDirectory = keyKept === undefined ? null : path.basename(keyKept.directory);
  const others = remaining.filter((name) => !SERVER_OWNED.has(name) && name !== keyDirectory);
  if (serverFiles.length > 0 && !report.remaining.includes(runtime.cliHome)) {
    report.leftovers.push(
      `${runtime.cliHome}: ${serverFiles.join(", ")} ${serverFiles.length === 1 ? "is" : "are"} the server's configuration, which mend uninstall --server removes`,
    );
  }
  if (others.length > 0) {
    report.leftovers.push(
      `${runtime.cliHome}: ${others.join(", ")} ${others.length === 1 ? "is" : "are"} not Mend's CLI or server configuration (a host-run server's store or keys, or another tool's files), so ${others.length === 1 ? "it stays" : "they stay"}`,
    );
  }
  if (!report.remaining.includes(runtime.cliHome)) report.remaining.push(runtime.cliHome);
};

/** Ask the signed-in server to forget this machine's key and device, while it can still answer. */
const revokeSignIn = async (
  runtime: UninstallRuntime,
  signedIn: NonNullable<HomePlan["signedIn"]>,
  report: Report,
): Promise<void> => {
  const { url } = signedIn;
  // The key goes while the sign-in can still ask for it, before the token is revoked.
  const removal = await runtime.removeWorkspaceSshKey();
  for (const fingerprint of removal.removed) {
    report.write(
      `removed workspace ssh key ${fingerprint} on ${url} · the gateway refuses it from the next connection`,
    );
  }
  // A key that may still open workspaces is a failure, named with what removes it; the rest of
  // the uninstall still runs.
  if (removal.problem !== null) {
    const [first] = removal.stillActive;
    report.failures.push(
      first === undefined
        ? `this machine's workspace ssh key on ${url} may still be registered: ${removal.problem}. From another signed-in machine, mend ssh keys lists your keys and mend ssh keys remove <fingerprint> removes one, or use Settings → Workspace SSH`
        : `workspace ssh key ${removal.stillActive.join(", ")} is still registered on ${url}: ${removal.problem}. From another signed-in machine: mend ssh keys remove ${first}, or use Settings → Workspace SSH`,
    );
  }
  if (signedIn.deviceId !== null) {
    const failure = await runtime.revokeDevice();
    if (failure === null) report.write(`revoked this terminal's device on ${url}`);
    else {
      report.leftovers.push(
        `device token on ${url}: ${failure}. If that server still runs, end it under Settings → Devices`,
      );
    }
  }
};

/**
 * Carry the plan out. In order: what the plan needs is checked to answer before anything is
 * touched; the server goes (its workspaces first); the signed-in server, when it is another one,
 * forgets this machine's key and device; and only then do this machine's files go. A server that
 * cannot be removed leaves everything else as it was.
 */
export const executeUninstall = async (
  runtime: UninstallRuntime,
  plan: UninstallPlan,
): Promise<UninstallOutcome> => {
  const report: Report = {
    write: (line) => runtime.server.writeLine(line),
    failures: [],
    leftovers: [],
    remaining: [],
  };
  const notReached: Array<string> = [];
  const done = (): UninstallOutcome => ({
    failures: report.failures,
    leftovers: report.leftovers,
    remaining: report.remaining,
    ...(notReached.length === 0 ? {} : { notReached }),
  });
  const refusal = planRefusal(plan);
  if (refusal !== null) {
    report.failures.push(refusal);
    return done();
  }
  let serverGone = false;
  if (isInstallation(plan.server)) {
    const server = await removeServer(runtime, plan.server, report);
    if (server === "refused") return done();
    serverGone = true;
    if (server === "removed" && plan.server.extras !== undefined) {
      await removeHostExtras(runtime, plan.server.dockerContext, plan.server.extras, report);
    } else if (plan.server.extras !== undefined) {
      notReached.push(...notReachedExtras(plan.server.extras));
    }
  } else if (isLeftovers(plan.server)) {
    if ((await removeOrphanedLeftovers(runtime, plan.server, report)) === "refused") return done();
  }
  const signedIn = runtime.signedIn;
  const toThisServer =
    signedIn !== null &&
    isInstallation(plan.server) &&
    plan.server.appUrl !== "" &&
    signedInTo(signedIn.url, plan.server.appUrl, plan.server.edgeHost);
  if (serverGone && toThisServer && plan.home === null) {
    // The token was issued by the server just deleted: it can never be used or revoked again.
    runtime.forgetSignIn?.();
    report.write(`signed out of ${signedIn.url}: its device token went with the server`);
  }
  if (plan.home !== null) {
    if (plan.home.signedIn !== null) {
      if (toThisServer && serverGone) {
        report.write(
          `this terminal's device token and workspace ssh key on ${plan.home.signedIn.url} went with the server's database`,
        );
      } else await revokeSignIn(runtime, plan.home.signedIn, report);
    }
    await removeHome(runtime, plan.home, report);
  }
  return done();
};
