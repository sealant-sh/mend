/**
 * `host-vm` on a paired computer (ADR 0030 §2): each workspace a virtual machine of its own, booted by
 * sealant's `sealant-vm-runner` on this computer's KVM, behind a per-workspace egress proxy. The
 * jail, the disks, the runner image pin and the proxy are sealant's (`@sealant/sdk/host-vm`), the
 * same code a server's worker runs; this module drives them from `mend node` as an unprivileged
 * user and answers the node's lifecycle RPCs for a VM.
 *
 * Layout, under the pairing's state directory:
 *
 *  - `vm-images/`: one read-only ext4 base disk per workspace image digest, `<key>.img`, with the
 *    image's OCI config beside it. Built once per digest from the image the node already loaded.
 *  - `vm-data/<runner>/data.img`: each workspace's sparse data disk, owned by the runner's uid
 *    65532 (made and removed through sealant's tools container, never by this process).
 *  - `c/<scope>/`: the control scope the runner mounts at `/run/sealant` (2770, this user's
 *    group): `control.sock` (sealantd over vsock), the staged boot files, and the node's own
 *    `capture.sock` and `session.sock` relays. The same scope layout Docker workspaces use, so the
 *    node opens a VM's control socket exactly as it opens a container's.
 *  - `p/<runner>-proxy/` (or a short directory under the system temp directory, when the state
 *    directory's path is too long for a Unix socket): the egress proxy's admin socket, reached
 *    through this user's group.
 *  - `vm-subnets.json`: which subnet each workspace network holds.
 *
 * What a VM on a paired computer does not do yet is refused at launch by the node's launch handler,
 * with what to do instead: resources (the node's resource tunnel joins a container's network,
 * never a VM's), and a restricted or secret-brokering network policy (its executor CA and brokered
 * values are minted by the server for its own proxies). A standard policy runs: every public host,
 * never this computer's private networks.
 */
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { SealantClient } from "@sealant/runtime-client";
import {
  buildProxyPolicyDocument,
  createDockerPipeRunner,
  DEFAULT_HOST_VM_RUNNER_IMAGE,
  DEFAULT_HOST_VM_SHUTDOWN_GRACE_SECONDS,
  DEFAULT_HOST_VM_STOP_TIMEOUT_SECONDS,
  DEFAULT_HOST_VM_VCPUS,
  dockerBridgeCidrs,
  EgressProxyOrchestrator,
  egressProxyName,
  generateExecutorCa,
  HOST_VM_BASE_IMAGE_LABEL,
  HOST_VM_GUEST_DOCKER_HOST,
  HOST_VM_LABEL,
  HOST_VM_LAUNCH_FILE,
  hostVmBaseImageKey,
  hostVmMemory,
  hostVmMountArgs,
  hostVmRunnerStartCommands,
  HostVmStorage,
  probeIsolatedGatewaySupport,
  readHostVmRecoveryTemplate,
  stageHostVmLaunch,
  WorkspaceSubnetError,
  type DockerCommandRunner,
  type HostVmRunnerConfig,
  type HostVmRunnerStartInput,
} from "@sealant/sdk/host-vm";
import { Effect, Option, Redacted, Schema } from "effect";

import { selfTestFailure } from "../server-host-vm.ts";
import { type CommandRunner, NodeRuntimeError } from "./docker-runtime.ts";

const GiB = 1024 ** 3;

/**
 * The runner exits 76 only on the guest's synced "nothing to save" and a clean VMM exit
 * (sealant's `SEALANTD_EXIT_NOTHING_TO_SAVE`).
 */
const RUNNER_EXIT_NOTHING_TO_SAVE = 76;

/** The image with busybox `ip` the isolated-gateway probe runs, as sealant's Docker runtime pins. */
const NETWORK_GUARD_IMAGE =
  "busybox:1.37@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e";

/** Where the node's workspace networks come from: clear of the server bundle's `10.233.0.0/16`. */
export const DEFAULT_NODE_VM_SUBNETS = "10.234.0.0/16";
const SUBNET_PREFIX = 28;

/** A guest's memory when nothing else says: 4 GiB, sealant's own default. */
const DEFAULT_GUEST_MEMORY_BYTES = 4 * GiB;
const HEALTH_ATTEMPT_MS = 10_000;
const READINESS_POLL_MS = 500;
/** Base disks kept beyond the ones a runner uses: recent images relaunch without a rebuild. */
const KEPT_UNUSED_BASE_DISKS = 2;

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const unavailable = (message: string): NodeRuntimeError =>
  new NodeRuntimeError({ code: "adapter-unavailable", message });

// ─── availability ───────────────────────────────────────────────────────────

/** Whether this computer can run host-vm, and when it cannot, what stopped it and what to do. */
export type HostVmAvailability =
  | { readonly available: true; readonly backend: "cloud-hypervisor" }
  | { readonly available: false; readonly observed: string; readonly remedy: string };

/** What the probe needs of this computer. */
export interface HostVmProbeDeps {
  readonly platform: NodeJS.Platform;
  readonly runner: CommandRunner;
  /** Whether `/dev/kvm` is there. */
  readonly kvmDevice?: () => boolean;
  readonly runnerImage?: string;
}

/**
 * Whether this computer can boot host-vm workspaces: Linux with `/dev/kvm`, the pinned runner's
 * own `--self-test` (KVM, TUN, nftables, Landlock and Cloud Hypervisor, all inside its image, so
 * no `cloud-hypervisor` on this computer is needed), and a Docker Engine that isolates a network's
 * gateway. The first probe pulls the runner image.
 */
export const probeNodeHostVm = async (deps: HostVmProbeDeps): Promise<HostVmAvailability> => {
  if (deps.platform === "darwin") {
    return {
      available: false,
      observed: "host-vm on a paired Mac is not supported yet",
      remedy: "use a Linux computer with KVM, or run this computer's sessions on Docker",
    };
  }
  if (deps.platform !== "linux") {
    return {
      available: false,
      observed: `host-vm needs Linux with KVM, and this computer runs ${deps.platform}`,
      remedy: "use a Linux computer with KVM, or run this computer's sessions on Docker",
    };
  }
  if (!(deps.kvmDevice ?? (() => existsSync("/dev/kvm")))()) {
    return {
      available: false,
      observed: "/dev/kvm unavailable",
      remedy:
        "turn on virtualization (VT-x or AMD-V) in the firmware and load kvm_intel or kvm_amd, then run mend node up again",
    };
  }
  const selfTest = await deps
    .runner(
      "docker",
      [
        "run",
        "--rm",
        "--device",
        "/dev/kvm",
        "--device",
        "/dev/net/tun",
        "--cap-drop",
        "ALL",
        "--cap-add",
        "NET_ADMIN",
        "--cap-add",
        "SETUID",
        "--cap-add",
        "SETGID",
        "--cap-add",
        "SETPCAP",
        "--security-opt",
        "no-new-privileges:true",
        deps.runnerImage ?? DEFAULT_HOST_VM_RUNNER_IMAGE,
        "--self-test",
      ],
      // The first run pulls the runner image.
      { timeoutMs: 10 * 60_000, allowNonZero: true },
    )
    .then(
      (result) => ({ status: result.exitCode, stdout: result.stdout, stderr: result.stderr }),
      (error: unknown) => ({ status: null, stdout: "", stderr: "", error: errorText(error) }),
    );
  const failed = selfTestFailure(selfTest);
  if (failed !== null) {
    return {
      available: false,
      observed: failed,
      remedy: "fix what the runner's self-test names, then run mend node up again",
    };
  }
  const gateway = await probeIsolatedGatewaySupport({
    run: dockerCommandRunner(deps.runner),
    image: NETWORK_GUARD_IMAGE,
  });
  if (!gateway.supported) {
    return {
      available: false,
      observed: `Docker cannot isolate a workspace network's gateway: ${gateway.reason}`,
      remedy: "upgrade Docker Engine to 28 or later, then run mend node up again",
    };
  }
  return { available: true, backend: "cloud-hypervisor" };
};

/** The node's command runner as the one sealant's host VM code drives `docker` through. */
export const dockerCommandRunner =
  (runner: CommandRunner): DockerCommandRunner =>
  async (command, args, options) => {
    const result = await runner(command, args, {
      ...(options?.input === undefined ? {} : { input: options.input }),
      ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
    });
    return { stdout: result.stdout, stderr: result.stderr };
  };

// ─── subnets ────────────────────────────────────────────────────────────────

const SubnetLedger = Schema.Record(Schema.String, Schema.String);
const decodeSubnetLedger = Schema.decodeUnknownOption(Schema.fromJsonString(SubnetLedger));

interface Ipv4Block {
  readonly base: number;
  readonly size: number;
}

const ipv4ToInt = (ip: string): number | undefined => {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return undefined;
  }
  return parts.reduce((acc, part) => acc * 256 + part, 0);
};

const intToIpv4 = (value: number): string =>
  [24, 16, 8, 0].map((shift) => String(Math.floor(value / 2 ** shift) % 256)).join(".");

/** `a.b.c.d/n` as its block, or undefined for anything else (IPv6 included). */
export const parseIpv4Block = (cidr: string): Ipv4Block | undefined => {
  const [ip, prefixText] = cidr.split("/");
  const prefix = Number(prefixText);
  const value = ip === undefined ? undefined : ipv4ToInt(ip);
  if (value === undefined || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    return undefined;
  }
  const size = 2 ** (32 - prefix);
  return { base: value - (value % size), size };
};

/**
 * The first `/28` of `pool` that no block in `taken` overlaps, or undefined when the pool is full.
 */
export const firstFreeSubnet = (
  pool: Ipv4Block,
  taken: ReadonlyArray<Ipv4Block>,
): string | undefined => {
  const size = 2 ** (32 - SUBNET_PREFIX);
  for (let base = pool.base; base + size <= pool.base + pool.size; base += size) {
    if (taken.some((block) => block.base < base + size && base < block.base + block.size)) {
      continue;
    }
    return `${intToIpv4(base)}/${String(SUBNET_PREFIX)}`;
  }
  return undefined;
};

/**
 * The node's subnet pool: each workspace network keeps the `/28` it was given (recorded in
 * `vm-subnets.json`, so a restarted daemon gives a network the same one), and a new one is the
 * first in the pool that no recorded network and no Docker bridge on this host overlaps.
 */
const createSubnetPool = (input: {
  readonly ledgerPath: string;
  readonly pool: string;
  readonly run: DockerCommandRunner;
}) => {
  let queue: Promise<unknown> = Promise.resolve();
  const serialized = <A>(work: () => Promise<A>): Promise<A> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };
  const read = async (): Promise<Readonly<Record<string, string>>> => {
    const text = await readFile(input.ledgerPath, "utf8").catch(() => "{}");
    return Option.getOrElse(decodeSubnetLedger(text), () => ({}));
  };
  const write = async (ledger: Readonly<Record<string, string>>): Promise<void> => {
    const temporary = `${input.ledgerPath}.tmp-${String(process.pid)}`;
    await writeFile(temporary, `${JSON.stringify(ledger)}\n`, { mode: 0o600 });
    await rename(temporary, input.ledgerPath);
  };
  const failure = (message: string, cause: unknown) =>
    new WorkspaceSubnetError({ message: `${message}: ${errorText(cause)}`, cause });
  return {
    allocate: ({ name }: { readonly name: string; readonly owner: string }) =>
      Effect.tryPromise({
        try: () =>
          serialized(async () => {
            const pool = parseIpv4Block(input.pool);
            if (pool === undefined) throw new Error(`the pool ${input.pool} is not IPv4`);
            const ledger = await read();
            const held = ledger[name];
            if (held !== undefined) return held;
            const taken = [...Object.values(ledger), ...(await dockerBridgeCidrs(input.run))]
              .map(parseIpv4Block)
              .filter((block): block is Ipv4Block => block !== undefined);
            const subnet = firstFreeSubnet(pool, taken);
            if (subnet === undefined) {
              throw new Error(`no /${String(SUBNET_PREFIX)} is free in ${input.pool}`);
            }
            await write({ ...ledger, [name]: subnet });
            return subnet;
          }),
        catch: (cause) => failure(`Could not give the network '${name}' a subnet`, cause),
      }),
    release: (name: string) =>
      Effect.tryPromise({
        try: () =>
          serialized(async () => {
            const ledger = await read();
            if (ledger[name] === undefined) return;
            await write(Object.fromEntries(Object.entries(ledger).filter(([key]) => key !== name)));
          }),
        catch: (cause) => failure(`Could not release the subnet of '${name}'`, cause),
      }),
  };
};

// ─── the executor ───────────────────────────────────────────────────────────

export interface HostVmNodeExecutorOptions {
  /** The pairing's scoped state directory (`resolveScopedNodeStateDir`). */
  readonly nodeStateRoot: string;
  /** The node's control-scope root: VMs share it with containers. */
  readonly controlsRoot: string;
  /** Where each VM's egress proxy keeps its admin socket (`<name>-proxy/`), kept short. */
  readonly proxiesRoot: string;
  readonly runner: CommandRunner;
  /** The Docker socket the base-disk conversion streams `docker export` through. */
  readonly dockerSocketPath?: string;
  readonly runnerImage?: string;
  readonly subnetPool?: string;
  /** A guest's memory; 4 GiB by default. */
  readonly guestMemoryBytes?: number;
  readonly vcpus?: number;
  readonly readinessTimeoutMs: number;
}

/** One VM launch, as the node's launch handler resolved it. */
export interface HostVmLaunch {
  /** The runner container's name: the workspace's resource id, kept across a recovery. */
  readonly name: string;
  readonly controlScope: string;
  readonly runId?: string;
  /** The node's ownership labels for the runner container. */
  readonly labels: Readonly<Record<string, string>>;
  /** The workspace image: its published digest and the local reference it was loaded as. */
  readonly image: { readonly digest: string; readonly reference: string };
  /** The normal boot's environment, every lane included. */
  readonly bootEnv: Readonly<Record<string, string>>;
  /** What a recovery boot reads: no clone auth, platform env or connected-account env. */
  readonly recoveryBootEnv: Readonly<Record<string, string>>;
  readonly secretEnv: Readonly<Record<string, string>>;
  /** The blueprint's Docker service: the guest runs its own `dockerd`. */
  readonly dockerService: boolean;
  /** A capture workspace: an ended runner's data disk may hold the newest work, and is kept. */
  readonly holdsCaptures: boolean;
}

type RunnerState =
  | { readonly kind: "absent" }
  | {
      readonly kind: "present";
      readonly running: boolean;
      readonly status: string;
      readonly exitCode: number;
      readonly error: string;
    };

const RunnerStateJson = Schema.Struct({
  Status: Schema.String,
  Running: Schema.Boolean,
  ExitCode: Schema.Int,
  Error: Schema.optional(Schema.String),
});
const decodeRunnerState = Schema.decodeUnknownOption(Schema.fromJsonString(RunnerStateJson));

const isNoSuch = (error: unknown): boolean =>
  /no such (container|object)|not found/i.test(errorText(error));

/** The runner ended while the node waited on it: its exit code, when Docker still has one. */
class RunnerEnded extends Error {
  public readonly exitCode: number | undefined;

  public constructor(message: string, exitCode: number | undefined) {
    super(message);
    this.exitCode = exitCode;
  }
}

export type HostVmInspection =
  | { readonly state: "running"; readonly platformState: string }
  | { readonly state: "exited"; readonly exitCode?: number; readonly detail: string }
  | { readonly state: "missing" };

export type HostVmRecovery =
  | { readonly outcome: "running" | "restarted" | "missing" }
  | { readonly outcome: "nothing-to-save" | "unsupported"; readonly detail: string };

/** The executor that runs host-vm workspaces on this computer. */
export interface HostVmNodeExecutor {
  readonly launch: (launch: HostVmLaunch, signal: AbortSignal) => Promise<void>;
  /** `end`: stop the VM and keep its disk. Otherwise remove the runner, its proxy and its disks. */
  readonly stop: (input: {
    readonly name: string;
    readonly controlScope: string;
    readonly phase: "end" | "remove" | undefined;
    readonly fence: boolean;
  }) => Promise<"stopped" | "not-found">;
  readonly inspect: (name: string) => Promise<HostVmInspection>;
  readonly recover: (input: {
    readonly name: string;
    readonly controlScope: string;
    readonly runId?: string;
    readonly labels: Readonly<Record<string, string>>;
    readonly secretEnv: Readonly<Record<string, string>>;
  }) => Promise<HostVmRecovery>;
  /** Run `script` with `sh -c` inside the VM over its control socket, `stdin` on its input. */
  readonly exec: (
    controlScope: string,
    script: string,
    stdin: string,
  ) => Promise<{ readonly exitCode: number; readonly output: string }>;
  /** Every VM this pairing made, gone: runners, proxies, networks, disks. Answers what failed. */
  readonly removeAll: (names: ReadonlyArray<string>) => Promise<ReadonlyArray<string>>;
}

export const createHostVmNodeExecutor = (
  options: HostVmNodeExecutorOptions,
): HostVmNodeExecutor => {
  const run = dockerCommandRunner(options.runner);
  const gid = typeof process.getgid === "function" ? process.getgid() : 0;
  const imagesDir = { path: path.join(options.nodeStateRoot, "vm-images") };
  const dataDir = { path: path.join(options.nodeStateRoot, "vm-data") };
  const controlDir = { path: options.controlsRoot };
  const storage = new HostVmStorage({
    imagesDir,
    dataDir,
    controlDir,
    commandRunner: run,
    pipeRunner: createDockerPipeRunner(options.dockerSocketPath ?? "/var/run/docker.sock"),
    // Scopes are shared with this user, not root: the runner's sockets land in this group.
    controlGroupId: gid,
  });
  const proxies = new EgressProxyOrchestrator({
    run,
    subnets: createSubnetPool({
      ledgerPath: path.join(options.nodeStateRoot, "vm-subnets.json"),
      pool: options.subnetPool ?? DEFAULT_NODE_VM_SUBNETS,
      run,
    }),
    controlDir: options.proxiesRoot,
    controlMountArgs: (proxyName) =>
      hostVmMountArgs({ path: options.proxiesRoot }, proxyName, "/run/sealant", false),
    // The proxy runs in this user's group and binds its 0660 admin socket here.
    ownControlDirectory: (directory) => chmod(directory, 0o770),
    proxyGroupId: gid,
  });
  const runnerConfig = (labels: Readonly<Record<string, string>>): HostVmRunnerConfig => ({
    image: options.runnerImage ?? DEFAULT_HOST_VM_RUNNER_IMAGE,
    imagesDir,
    dataDir,
    controlDir,
    vcpus: options.vcpus ?? DEFAULT_HOST_VM_VCPUS,
    shutdownGraceSeconds: DEFAULT_HOST_VM_SHUTDOWN_GRACE_SECONDS,
    stopTimeoutSeconds: DEFAULT_HOST_VM_STOP_TIMEOUT_SECONDS,
    labels,
  });
  const memory = (dockerService: boolean) =>
    hostVmMemory(
      { workspace: options.guestMemoryBytes ?? DEFAULT_GUEST_MEMORY_BYTES, service: undefined },
      dockerService,
    );
  const stopTimeoutMs = (DEFAULT_HOST_VM_STOP_TIMEOUT_SECONDS + 15) * 1000;

  const state = async (name: string): Promise<RunnerState> => {
    try {
      const result = await run("docker", ["inspect", "--format", "{{json .State}}", name], {
        timeoutMs: 10_000,
      });
      const decoded = decodeRunnerState(result.stdout.trim());
      if (Option.isNone(decoded)) throw unavailable(`docker inspect ${name} printed no state.`);
      return {
        kind: "present",
        running: decoded.value.Running,
        status: decoded.value.Status,
        exitCode: decoded.value.ExitCode,
        error: decoded.value.Error ?? "",
      };
    } catch (error) {
      if (isNoSuch(error)) return { kind: "absent" };
      throw error;
    }
  };

  const logs = async (name: string): Promise<string | undefined> => {
    const result = await options
      .runner("docker", ["logs", "--tail", "40", name], { timeoutMs: 10_000, allowNonZero: true })
      .catch(() => undefined);
    const text = `${result?.stdout ?? ""}${result?.stderr ?? ""}`.trim();
    return text.length === 0 ? undefined : text;
  };

  const controlSocket = (scope: string): string =>
    path.join(storage.controlPath(scope), "control.sock");

  /** One `health` over the control socket, answered by sealantd in the guest. */
  const answersHealth = async (scope: string): Promise<boolean> => {
    let client: SealantClient | undefined;
    const attempt = (async () => {
      client = await SealantClient.connect(controlSocket(scope), { retries: 1 });
      await client.health();
      return true;
    })();
    try {
      return await withTimeout(attempt, HEALTH_ATTEMPT_MS);
    } catch {
      return false;
    } finally {
      client?.close();
    }
  };

  /**
   * Block until sealantd answers `health` through the runner's control socket. The runner binds
   * the socket before the guest boots, so a connection alone proves nothing: only the daemon's
   * answer does. Fails at once when the runner ends.
   */
  const awaitHealthy = async (name: string, scope: string, signal?: AbortSignal) => {
    const deadline = Date.now() + options.readinessTimeoutMs;
    for (;;) {
      if (signal?.aborted === true) throw unavailable(`The launch of '${name}' was aborted.`);
      if (await answersHealth(scope)) return;
      const current = await state(name).catch(() => undefined);
      if (current !== undefined && (current.kind === "absent" || !current.running)) {
        const tail = await logs(name);
        throw new RunnerEnded(
          `Host VM '${name}' ended during boot${current.kind === "present" ? ` (exit ${String(current.exitCode)})` : ""}.${tail === undefined ? "" : ` Logs:\n${tail}`}`,
          current.kind === "present" ? current.exitCode : undefined,
        );
      }
      if (Date.now() > deadline) {
        const tail = await logs(name);
        throw unavailable(
          `Host VM '${name}' did not answer on its control socket within ${String(options.readinessTimeoutMs)} ms.${tail === undefined ? "" : ` Logs:\n${tail}`}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, READINESS_POLL_MS));
    }
  };

  const startRunner = async (
    labels: Readonly<Record<string, string>>,
    input: HostVmRunnerStartInput,
  ): Promise<void> => {
    for (const args of hostVmRunnerStartCommands(runnerConfig(labels), input)) {
      await run("docker", [...args], { timeoutMs: 60_000 });
    }
  };

  const launchProxy = (name: string) => {
    const ca = generateExecutorCa({ executor: name });
    return Effect.runPromise(
      proxies.launchProxy({
        workspaceContainer: name,
        operatorAllowedPrivateCidrs: [],
        hostPublicIps: [],
        launch: {
          // The node's own first policy: standard, nothing brokered, nothing revoked.
          prepare: ({ host }) =>
            Effect.succeed({
              caCertPem: ca.certPem,
              document: buildProxyPolicyDocument({
                networkPolicy: undefined,
                brokeredSecrets: [],
                brokeredValues: Redacted.make({}),
                ca: { certPem: ca.certPem, keyPem: ca.keyPem },
                tombstones: { revocationWatermark: 0, revokedSecretIds: [], revokedHosts: [] },
                host,
              }),
            }),
        },
      }),
    );
  };

  const removeVm = async (name: string, scope: string): Promise<void> => {
    await run("docker", ["rm", "-f", name], { timeoutMs: 30_000 }).catch((error: unknown) => {
      if (!isNoSuch(error)) throw error;
    });
    await Effect.runPromise(proxies.remove(name));
    // The proxy's control directory is this user's (its admin socket the proxy's, inside it).
    await rm(path.join(options.proxiesRoot, egressProxyName(name)), {
      recursive: true,
      force: true,
    });
    await storage.removeExecutor(name, { controlScope: scope });
  };

  /** Base disks no runner uses, beyond the few most recently used, are removed. */
  const pruneBaseDisks = async (): Promise<void> => {
    const listed = await run("docker", [
      "ps",
      "-a",
      "--filter",
      `label=${HOST_VM_LABEL}=1`,
      "--format",
      `{{index .Labels "${HOST_VM_BASE_IMAGE_LABEL}"}}`,
    ]);
    const used = new Set(
      listed.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .map(hostVmBaseImageKey),
    );
    const entries = await readdir(imagesDir.path).catch((): ReadonlyArray<string> => []);
    const disks = await Promise.all(
      entries
        .filter((entry) => entry.endsWith(".img") && !entry.startsWith("."))
        .map(async (entry) => ({
          key: entry.slice(0, -".img".length),
          mtimeMs: (await stat(path.join(imagesDir.path, entry))).mtimeMs,
        })),
    );
    const unused = disks
      .filter((disk) => !used.has(disk.key))
      .toSorted((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(KEPT_UNUSED_BASE_DISKS);
    for (const disk of unused) {
      await rm(path.join(imagesDir.path, `${disk.key}.img`), { force: true });
      await rm(path.join(imagesDir.path, `${disk.key}.config.json`), { force: true });
    }
  };

  const launch: HostVmNodeExecutor["launch"] = async (input, signal) => {
    const { name, controlScope: scope } = input;
    const existing = await state(name);
    if (existing.kind === "present" && existing.running) {
      // A launch of the same run already started it: adopt it once it answers.
      await awaitHealthy(name, scope, signal);
      return;
    }
    if (existing.kind === "present") {
      if (input.holdsCaptures) {
        throw new NodeRuntimeError({
          code: "container-name-conflict",
          message: `Host VM '${name}' of this run already exists and has ended; its data disk is kept for recovery.`,
        });
      }
      await run("docker", ["rm", "-f", name], { timeoutMs: 30_000 });
    } else if (input.holdsCaptures && (await storage.dataDiskExists(name).catch(() => false))) {
      throw new NodeRuntimeError({
        code: "container-name-conflict",
        message: `Host VM '${name}' of this run left a data disk and no runner; the disk is kept for recovery.`,
      });
    }

    await mkdir(imagesDir.path, { recursive: true, mode: 0o700 });
    await mkdir(dataDir.path, { recursive: true, mode: 0o700 });
    await mkdir(options.proxiesRoot, { recursive: true, mode: 0o700 });
    await storage.assertLaunchHeadroom().catch((error: unknown) => {
      throw unavailable(errorText(error));
    });
    const owned = { disk: false, proxy: false, runner: false };
    const bootEnvPath = path.join(storage.controlPath(scope), HOST_VM_LAUNCH_FILE.normal);
    try {
      const base = await storage.ensureBaseImage(input.image);
      const prepared = await storage.prepareExecutor({
        containerName: name,
        baseImageDigest: input.image.digest,
        controlScope: scope,
      });
      owned.disk = prepared.created;
      owned.proxy = true;
      const proxy = await launchProxy(name);
      await stageHostVmLaunch(storage.controlPath(scope), base, {
        launch: {
          mode: "normal",
          bootEnv: input.dockerService
            ? { ...input.bootEnv, DOCKER_HOST: HOST_VM_GUEST_DOCKER_HOST }
            : input.bootEnv,
          secretEnv: input.secretEnv,
          dockerd: input.dockerService,
        },
        // A recovery boots with no secrets: `recover` adds only the capture token it is given.
        recoveryTemplate: {
          mode: "recover",
          bootEnv: input.recoveryBootEnv,
          secretEnv: {},
          dockerd: false,
        },
        executorCaPem: proxy.caCertPem,
      });
      const sized = memory(input.dockerService);
      owned.runner = true;
      await startRunner(input.labels, {
        name,
        controlScope: scope,
        mode: "normal",
        baseImageDigest: input.image.digest,
        guestMib: sized.guestMib,
        containerBytes: sized.containerBytes,
        runId: input.runId,
        egress: {
          network: proxy.networks.isolated.name,
          proxyIp: proxy.networks.proxyIp,
          egress: "standard",
          allowTcpPorts: [],
        },
      });
      await awaitHealthy(name, scope, signal);
    } catch (error) {
      // Nothing a failed launch made outlives it: the work is still the server's capture.
      if (owned.runner) {
        await run("docker", ["rm", "-f", name], { timeoutMs: 30_000 }).catch(() => undefined);
      }
      if (owned.proxy) {
        await Effect.runPromise(proxies.remove(name)).catch(() => undefined);
        await rm(path.join(options.proxiesRoot, egressProxyName(name)), {
          recursive: true,
          force: true,
        }).catch(() => undefined);
      }
      if (owned.disk) {
        await storage
          .removeExecutor(name, { controlScope: scope, keepCallerSockets: true })
          .catch(() => undefined);
      }
      throw error instanceof NodeRuntimeError
        ? error
        : unavailable(`Host VM '${name}' could not start: ${errorText(error)}`);
    } finally {
      // The guest has read its secrets, or never will: they are not left on disk.
      await rm(bootEnvPath, { force: true }).catch(() => undefined);
    }
  };

  const stop: HostVmNodeExecutor["stop"] = async ({ name, controlScope, phase, fence }) => {
    const current = await state(name);
    if (phase === "end") {
      if (current.kind === "absent") return "not-found";
      if (current.running) {
        // A planned stop lets the guest's final flush run inside the runner's shutdown grace.
        await run(
          "docker",
          fence
            ? ["kill", name]
            : ["stop", "-t", String(DEFAULT_HOST_VM_STOP_TIMEOUT_SECONDS), name],
          { timeoutMs: stopTimeoutMs },
        ).catch((error: unknown) => {
          if (!isNoSuch(error)) throw error;
        });
      }
      await proxies.park(name).catch(() => false);
      const after = await state(name);
      if (after.kind === "present" && after.running) {
        throw unavailable(`Host VM '${name}' is still running after stop.`);
      }
      return "stopped";
    }
    const disk = await storage.dataDiskExists(name).catch(() => false);
    if (current.kind === "absent" && !disk) {
      await Effect.runPromise(proxies.remove(name)).catch(() => undefined);
      return "not-found";
    }
    if (current.kind === "present" && current.running && !fence && phase !== "remove") {
      await run("docker", ["stop", "-t", String(DEFAULT_HOST_VM_STOP_TIMEOUT_SECONDS), name], {
        timeoutMs: stopTimeoutMs,
      }).catch(() => undefined);
    }
    await removeVm(name, controlScope);
    await pruneBaseDisks().catch(() => undefined);
    return "stopped";
  };

  const inspect: HostVmNodeExecutor["inspect"] = async (name) => {
    const current = await state(name);
    if (current.kind === "present" && current.status !== "removing") {
      if (current.running) return { state: "running", platformState: current.status };
      const tail = await logs(name);
      return {
        state: "exited",
        exitCode: current.exitCode,
        detail: `status: ${current.status}, exitCode: ${String(current.exitCode)}${current.error.length > 0 ? `, error: ${current.error}` : ""}${tail === undefined ? "" : `\nLogs:\n${tail}`}`,
      };
    }
    // A runner removed after it ended leaves its data disk: an ended VM, never a missing one.
    if (await storage.dataDiskExists(name).catch(() => false)) {
      return {
        state: "exited",
        detail: `The runner '${name}' is gone, and its data disk is kept at ${storage.dataDiskPath(name)}.`,
      };
    }
    return { state: "missing" };
  };

  const recover: HostVmNodeExecutor["recover"] = async (input) => {
    const { name, controlScope: scope } = input;
    const current = await state(name);
    if (current.kind === "present" && current.running) return { outcome: "running" };
    if (!(await storage.dataDiskExists(name))) {
      return current.kind === "absent"
        ? { outcome: "missing" }
        : {
            outcome: "unsupported",
            detail: `Host VM '${name}' has no data disk at ${storage.dataDiskPath(name)}; there is nothing to boot a recovery on.`,
          };
    }
    const digest = await storage.markedBaseImageDigest(name);
    if (digest === undefined || !existsSync(storage.baseImage(digest).imagePath)) {
      return {
        outcome: "unsupported",
        detail: `Host VM '${name}' cannot boot its data disk again: its base disk is gone. The disk is kept at ${storage.dataDiskPath(name)}.`,
      };
    }
    const base = storage.baseImage(digest);
    // Used again: fresh for the base-disk prune.
    const now = new Date();
    await utimes(base.imagePath, now, now).catch(() => undefined);
    const template = await readHostVmRecoveryTemplate(storage.controlPath(scope), name);
    await proxies.park(name).catch(() => false);
    // Stopped: it was made for a normal boot, and its mode is fixed at `docker run`.
    if (current.kind === "present") await run("docker", ["rm", "-f", name], { timeoutMs: 30_000 });
    const sized = memory(false);
    try {
      await stageHostVmLaunch(storage.controlPath(scope), base, {
        launch: { ...template, mode: "recover", secretEnv: input.secretEnv, dockerd: false },
      });
      await startRunner(input.labels, {
        name,
        controlScope: scope,
        mode: "recover",
        baseImageDigest: digest,
        guestMib: sized.guestMib,
        containerBytes: sized.containerBytes,
        runId: input.runId,
      });
      await awaitHealthy(name, scope);
      return { outcome: "restarted" };
    } catch (error) {
      if (error instanceof RunnerEnded && error.exitCode === RUNNER_EXIT_NOTHING_TO_SAVE) {
        return { outcome: "nothing-to-save", detail: error.message };
      }
      throw error instanceof NodeRuntimeError ? error : unavailable(errorText(error));
    } finally {
      // Booted, ended or never started: the capture token goes, and the template comes back.
      await stageHostVmLaunch(storage.controlPath(scope), base, {
        recoveryTemplate: template,
      }).catch(() => undefined);
    }
  };

  const exec: HostVmNodeExecutor["exec"] = async (scope, script, stdin) => {
    const client = await SealantClient.connect(controlSocket(scope), { retries: 1 });
    try {
      const { channel } = await client.execAttached({
        executable: "sh",
        args: ["-c", script],
        stdin: true,
      });
      if (stdin.length > 0) channel.write(Buffer.from(stdin, "utf8"));
      channel.end();
      let output = "";
      for await (const chunk of channel) {
        output = `${output}${Buffer.from(chunk).toString("utf8")}`.slice(-4096);
      }
      const closed = await channel.closed;
      if (closed.kind !== "remote") {
        throw unavailable(
          `The command in the VM ended without an exit status (${closed.kind === "error" ? closed.error.message : "closed"}).`,
        );
      }
      return { exitCode: closed.end.exitCode ?? 1, output };
    } finally {
      client.close();
    }
  };

  const removeAll: HostVmNodeExecutor["removeAll"] = async (names) => {
    const errors: Array<string> = [];
    const known = new Set(names);
    // A data disk a crashed launch left without its runner is this pairing's too.
    for (const entry of await readdir(dataDir.path).catch((): ReadonlyArray<string> => [])) {
      known.add(entry);
    }
    for (const name of known) {
      const scope = (await storage.markedControlScope(name).catch(() => undefined)) ?? name;
      await removeVm(name, scope).catch((error: unknown) => {
        errors.push(`Failed to remove host VM '${name}': ${errorText(error)}`);
      });
    }
    return errors;
  };

  return { launch, stop, inspect, recover, exec, removeAll };
};

const withTimeout = async <A>(promise: Promise<A>, ms: number): Promise<A> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${String(ms)} ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
};
