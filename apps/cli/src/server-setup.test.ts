import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomInt, X509Certificate } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as tls from "node:tls";

import * as FastCheck from "fast-check";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { DockerProtocol } from "../test-fixtures/docker-protocol.ts";
import { hasOpenssl, makeCertificate } from "../test-fixtures/preview-certificate.ts";
import { parseDockerInfo } from "./docker-shutdown.ts";
import { SERVER_VOLUME_OWNER_LABEL } from "./server-docker-volumes.ts";
import { PREVIEW_CADDYFILE, T3_GATEWAY_CADDYFILE } from "./server-edge.ts";
import {
  HOST_VM_COMPOSE_FILE,
  HOST_VM_COMPOSE_OVERLAY,
  VM_RUNNER_IMAGE,
} from "./server-host-vm.ts";
import type { GuideUi } from "./server-setup-guide.ts";
import {
  HOST_HELPER_IMAGE,
  instanceIdOf,
  NETWORK_GUARD_IMAGE,
  nodeServerRuntime,
  reachableAddressesOf,
  serverCommand,
  serverJsonCommand,
  sshBannerAt,
  type ServerSetupRuntime,
} from "./server-setup.ts";
import {
  describeUninstall,
  executeUninstall,
  planLines,
  planRefusal,
  type UninstallRuntime,
} from "./uninstall.ts";

const composeAsset = fs.readFileSync(
  new URL("../test-fixtures/docker/compose.v2.yaml", import.meta.url),
  "utf8",
);
const postgresAsset = fs.readFileSync(
  new URL("../test-fixtures/docker/postgres-init.sh", import.meta.url),
  "utf8",
);

const temporaryDirectories: Array<string> = [];

const temporaryDirectory = (suffix = "server"): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `mend ${suffix} `));
  temporaryDirectories.push(root);
  return path.join(root, "config with spaces");
};

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

interface RuntimeControl {
  readonly runtime: ServerSetupRuntime;
  readonly commands: ReadonlyArray<readonly [string, ReadonlyArray<string>]>;
  readonly fetched: ReadonlyArray<string>;
  readonly lines: ReadonlyArray<string>;
  readonly randomSizes: ReadonlyArray<number>;
  readonly daemon: DockerProtocol;
  /** Every `garage …` subcommand the init ran through `docker compose exec`, in order. */
  readonly garageCalls: ReadonlyArray<ReadonlyArray<string>>;
  readonly randomCalls: () => number;
}

/** A TCP listener on loopback that does `onConnection` with each connection. */
const listen = (onConnection: (socket: net.Socket) => void) =>
  new Promise<{ readonly port: number; readonly close: () => Promise<void> }>((resolve) => {
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      onConnection(socket);
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        port: typeof address === "object" && address !== null ? address.port : 0,
        close: () =>
          new Promise<void>((done) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => done());
          }),
      });
    });
  });

const okDockerResponse = (stdout = "") => ({ status: 0, stdout, stderr: "" });

const makeRuntime = (
  options: {
    readonly configDir?: string;
    /** This CLI's version, the Mend a run sets up unless `--version` says otherwise. */
    readonly cliVersion?: string;
    readonly daemon?: DockerProtocol;
    readonly composeAsset?: string;
    readonly platform?: "linux" | "darwin";
    readonly contextList?: string;
    readonly contextListStatus?: number;
    readonly inspectedEndpoint?: string;
    readonly dockerVersion?: string;
    readonly dockerVersionStatus?: number;
    readonly composeVersionStatus?: number;
    readonly composeUpStatus?: number;
    readonly assetFailure?: string;
    readonly healthStatus?: number;
    readonly healthBody?: string;
    readonly operatingSystem?: string;
    readonly imageVersion?: string;
    readonly imageStatus?: number;
    /** The image's t3code gateway label: absent, an image from before the gateway. */
    readonly gatewayLabel?: string;
    /** The image's previews label; absent, an image with step 8b's previews. */
    readonly previewsLabel?: string;
    /** Whether the gateway answers on its loopback port once started. */
    readonly gatewayAnswers?: boolean;
    /** What the host-kernel probe container prints; absent: the probe fails, as on no image. */
    readonly hostKernel?: string;
    /** The image's cloud metadata guard label: absent, an image from before the guard. */
    readonly guardLabel?: string;
    /** Images `image inspect` does not find until a `pull` brings them. */
    readonly missingImages?: ReadonlyArray<string>;
    /** Whether a `pull` of a missing image fails. */
    readonly pullFails?: boolean;
    /** What the probe prints once the privileged helper ran; absent: what it printed before. */
    readonly hostKernelAllowed?: string;
    /** The privileged helper's exit status; absent: 0. */
    readonly allowStatus?: number;
    /** `docker info`'s SecurityOptions as JSON; absent: none. */
    readonly securityOptions?: string;
    /** What `GET /api/instance` answers; absent: 404, as a server that does not say. */
    readonly instanceBody?: string;
    /** Origins whose health does not answer from this machine. */
    readonly unreachable?: ReadonlyArray<string>;
    /** Health bodies by origin, where another server answers; elsewhere `healthBody`. */
    readonly healthAt?: Readonly<Record<string, string>>;
    /**
     * What each Docker context's engine says when the guide pings it, by context name: its
     * OperatingSystem, or null when it does not answer. Absent names answer as `operatingSystem`.
     */
    readonly engines?: Readonly<Record<string, string | null>>;
    readonly edgeValidation?: (
      args: ReadonlyArray<string>,
    ) => Awaited<ReturnType<ServerSetupRuntime["run"]>>;
    /**
     * What `tailscale status --json` and `tailscale serve status --json` print, read at each call;
     * null where the command fails. Absent: tailscale is not installed.
     */
    readonly tailscale?: { status: string | null; serve: string | null };
  } = {},
): RuntimeControl => {
  const commands: Array<readonly [string, ReadonlyArray<string>]> = [];
  const fetched: Array<string> = [];
  const lines: Array<string> = [];
  const randomSizes: number[] = [];
  const daemon = options.daemon ?? new DockerProtocol();
  const contextList =
    options.contextList ??
    `${JSON.stringify({ Name: "default", DockerEndpoint: "unix:///var/run/docker.sock", Current: true })}\n`;

  const garageCalls: ReadonlyArray<string>[] = [];
  const missing = new Set(options.missingImages ?? []);
  let allowed = false;
  const runtime: ServerSetupRuntime = {
    configDir: options.configDir ?? temporaryDirectory(),
    platform: options.platform ?? "linux",
    cliVersion: options.cliVersion ?? "0.23.0",
    run: async (command, args, processOptions) => {
      commands.push([command, args]);
      const protocol = daemon.run(command, args, processOptions);
      if (protocol !== undefined) return protocol;
      if (command === "tailscale") {
        const said = args[0] === "serve" ? options.tailscale?.serve : options.tailscale?.status;
        return said === null || said === undefined
          ? { status: 1, stdout: "", stderr: "tailscale: not available" }
          : { status: 0, stdout: said, stderr: "" };
      }
      if (args[0] === "context" && args[1] === "ls") {
        return {
          status: options.contextListStatus ?? 0,
          stdout: options.contextListStatus === 1 ? "" : contextList,
          stderr: options.contextListStatus === 1 ? "docker is not installed" : "",
        };
      }
      if (args[0] === "context" && args[1] === "inspect") {
        return {
          status: 0,
          stdout: `${options.inspectedEndpoint ?? "unix:///var/run/docker.sock"}\n`,
          stderr: "",
        };
      }
      if (
        args.includes("version") &&
        args.includes("{{.Client.APIVersion}} {{.Server.APIVersion}}")
      ) {
        return {
          status: options.dockerVersionStatus ?? 0,
          stdout:
            options.dockerVersionStatus === 1 ? "" : `${options.dockerVersion ?? "1.45 1.47"}\n`,
          stderr: options.dockerVersionStatus === 1 ? "Cannot connect to the Docker daemon" : "",
        };
      }
      if (args.includes("compose") && args.includes("version")) {
        return {
          status: options.composeVersionStatus ?? 0,
          stdout: options.composeVersionStatus === 1 ? "" : "2.35.0\n",
          stderr: options.composeVersionStatus === 1 ? "compose unavailable" : "",
        };
      }
      if (args.includes("compose") && args.includes("config")) {
        const envFile = args[args.indexOf("--env-file") + 1];
        if (envFile === undefined) throw new Error("missing Compose env file");
        const version = readEnv(envFile).get("MEND_VERSION");
        const composeFile = args[args.indexOf("-f") + 1];
        const withGarage =
          composeFile !== undefined && fs.readFileSync(composeFile, "utf8").includes("\n  garage:");
        // The edge overlay, when the generation has one, brings Caddy's image into the project.
        const withEdge = args.some((arg) => arg.endsWith("/compose.edge.yaml"));
        const extraImages = args
          .filter((arg) => /\/compose\.(mirrors|tailscale)\.yaml$/.test(arg))
          .flatMap((file) =>
            [...fs.readFileSync(file, "utf8").matchAll(/^ {4}image: (\S+)$/gm)].map(
              (match) => `${match[1]}\n`,
            ),
          );
        return {
          status: 0,
          stdout: `ghcr.io/sealant-sh/mend:${version}\npostgres:17-alpine\n${withGarage ? "dxflrs/garage:v2.4.1\n" : ""}${withEdge ? "caddy:2.10-alpine\n" : ""}${extraImages.join("")}`,
          stderr: "",
        };
      }
      if (args.includes("compose") && args.includes("exec") && args.includes("garage")) {
        // The Garage init: `status` names the node; `bucket info` shows the imported key.
        const envFile = args[args.indexOf("--env-file") + 1];
        const keyId =
          envFile === undefined ? "" : (readEnv(envFile).get("MEND_GARAGE_KEY_ID") ?? "");
        const sub = args.slice(args.indexOf("/etc/garage.toml") + 1);
        garageCalls.push(sub);
        if (sub[0] === "status")
          return {
            status: 0,
            stdout: "==== HEALTHY NODES ====\n0123456789abcdef  garage  127.0.0.1:3901\n",
            stderr: "",
          };
        if (sub[0] === "bucket" && sub[1] === "info")
          return {
            status: 0,
            stdout: `==== BUCKET INFORMATION ====\nRWO ${keyId} mend\n`,
            stderr: "",
          };
        return { status: 0, stdout: "", stderr: "" };
      }
      if (args.includes("image") && args.some((arg) => arg.includes("network-guard-image"))) {
        return { status: options.imageStatus ?? 0, stdout: options.guardLabel ?? "", stderr: "" };
      }
      if (args.includes("pull") && missing.has(args.at(-1) ?? "")) {
        if (options.pullFails === true)
          return { status: 1, stdout: "", stderr: "pull access denied" };
        missing.delete(args.at(-1) ?? "");
        return { status: 0, stdout: "", stderr: "" };
      }
      if (args.includes("image") && missing.has(args[args.indexOf("inspect") + 1] ?? "")) {
        return { status: 1, stdout: "", stderr: "No such image" };
      }
      if (args.includes("image") && args.some((arg) => arg.includes("dev.sealant.mend.previews"))) {
        return {
          status: options.imageStatus ?? 0,
          stdout: options.previewsLabel ?? "tailnet-ports,same-site-domain",
          stderr: "",
        };
      }
      if (args.includes("image") && args.some((arg) => arg.includes("t3-gateway"))) {
        return { status: options.imageStatus ?? 0, stdout: options.gatewayLabel ?? "", stderr: "" };
      }
      if (args.includes("image")) {
        const image = args[args.indexOf("inspect") + 1];
        return {
          status: options.imageStatus ?? 0,
          stdout: options.imageVersion ?? image?.split(":").at(-1) ?? "",
          stderr: "",
        };
      }
      if (args[2] === "info" && args.includes("{{.OperatingSystem}}\t{{json .SecurityOptions}}")) {
        const said = options.engines?.[args[1] ?? ""];
        return said === null
          ? { status: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" }
          : {
              status: 0,
              stdout: `${said ?? options.operatingSystem ?? "Ubuntu 24.04.1 LTS"}\t[]\n`,
              stderr: "",
            };
      }
      if (args.includes("info") && args.includes("{{json .SecurityOptions}}")) {
        return { status: 0, stdout: options.securityOptions ?? "[]", stderr: "" };
      }
      if (args.includes("info")) {
        return {
          status: 0,
          stdout: options.operatingSystem ?? "Docker Engine - Community",
          stderr: "",
        };
      }
      if (args[2] === "run" && args.includes("--privileged")) {
        if ((options.allowStatus ?? 0) === 0) allowed = true;
        return {
          status: options.allowStatus ?? 0,
          stdout: "",
          stderr: options.allowStatus === undefined ? "" : "permission denied",
        };
      }
      if (args[2] === "run" && args.includes("--entrypoint") && options.hostKernel !== undefined) {
        return {
          status: 0,
          stdout: allowed ? (options.hostKernelAllowed ?? options.hostKernel) : options.hostKernel,
          stderr: "",
        };
      }
      if (args.includes("compose") && args.includes("run") && args.includes("validate")) {
        return options.edgeValidation?.(args) ?? { status: 0, stdout: "", stderr: "" };
      }
      if (args.includes("compose") && args.includes("up")) {
        return {
          status: options.composeUpStatus ?? 0,
          stdout: "",
          stderr: options.composeUpStatus === 1 ? "container failed" : "",
        };
      }
      return { status: 1, stdout: "", stderr: `unexpected command: ${args.join(" ")}` };
    },
    fetchText: async (url) => {
      fetched.push(url);
      if (url === "http://127.0.0.1:3130/") {
        return {
          status: 404,
          body: "<!doctype html><html><head><title>No such preview.</title></head><body><main><h1>Mend preview · 404</h1></main></body></html>",
        };
      }
      if (url.endsWith("/.well-known/t3/environment")) {
        return options.gatewayAnswers === false
          ? { status: 0, body: "", error: "connection refused" }
          : { status: 200, body: "{}" };
      }
      if (options.unreachable?.some((origin) => url.startsWith(origin)) === true) {
        return { status: 0, body: "", error: "connection refused" };
      }
      if (url.endsWith("/api/instance") && options.instanceBody !== undefined) {
        return { status: 200, body: options.instanceBody };
      }
      if (url.endsWith("/api/health")) {
        const elsewhere = Object.entries(options.healthAt ?? {}).find(([origin]) =>
          url.startsWith(`${origin}/`),
        );
        return {
          status: options.healthStatus ?? 200,
          body:
            elsewhere?.[1] ??
            options.healthBody ??
            JSON.stringify({ status: "ok", version: options.cliVersion ?? "0.23.0" }),
        };
      }
      if (url.endsWith("/compose.v2.yaml")) {
        return options.assetFailure === "compose"
          ? { status: 0, body: "", error: "connection interrupted" }
          : { status: 200, body: options.composeAsset ?? composeAsset };
      }
      if (url.endsWith("/postgres-init.sh")) {
        return options.assetFailure === "postgres"
          ? { status: 0, body: "", error: "connection interrupted" }
          : { status: 200, body: postgresAsset };
      }
      if (url.endsWith("/releases/latest")) {
        return { status: 200, body: JSON.stringify({ tag_name: "v0.24.0" }) };
      }
      return { status: 404, body: "" };
    },
    randomBytes: (size) => {
      randomSizes.push(size);
      return randomBytes(size);
    },
    sleep: async () => undefined,
    writeLine: (line) => lines.push(line),
  };
  return {
    runtime,
    commands,
    fetched,
    lines,
    randomSizes,
    daemon,
    garageCalls,
    randomCalls: () => randomSizes.length,
  };
};

/**
 * Image work for the install itself. Setup's look at the Docker host's kernel comes first, through
 * the busybox every install preloads anyway (HOST_HELPER_IMAGE).
 */
const installImageWork = (args: ReadonlyArray<string>): boolean =>
  args[2] === "image" && !args.includes(HOST_HELPER_IMAGE);

const readEnv = (file: string): ReadonlyMap<string, string> => {
  const values = new Map<string, string>();
  for (const line of fs.readFileSync(file, "utf8").trim().split("\n")) {
    const separator = line.indexOf("=");
    values.set(line.slice(0, separator), line.slice(separator + 1));
  }
  return values;
};

const modeOf = (file: string): number => fs.statSync(file).mode & 0o777;
const renew = (files: { readonly certificate: string; readonly key: string }, days = 90) => {
  const renewed = makeCertificate(
    fs.mkdtempSync(path.join(path.dirname(files.certificate), "renewed-")),
    ["*.previews.example.net"],
    "preview",
    days,
  );
  fs.copyFileSync(renewed.certificate, files.certificate);
  fs.copyFileSync(renewed.key, files.key);
  return fs.readFileSync(files.certificate, "utf8");
};

const activeDirectory = (configDir: string): string =>
  path.join(configDir, fs.readlinkSync(path.join(configDir, "active")));
const activeFile = (configDir: string, name: string): string =>
  path.join(activeDirectory(configDir), name);

/** This host's daemon facts: docker.service stops after `timeoutStop` s, a workspace running. */
const daemonFacts =
  (timeoutStop: number, workspaceStopTimeout: number | null = null) =>
  (infoStdout: string | null) => ({
    info: infoStdout === null ? null : parseDockerInfo(infoStdout),
    dockerdPid: "840",
    containers:
      workspaceStopTimeout === null
        ? []
        : [{ name: "sealant-run-1", stopTimeout: workspaceStopTimeout }],
    unit: {
      name: "docker.service",
      activeState: "active",
      mainPid: "840",
      timeoutStopSeconds: timeoutStop,
    },
  });

const UBUNTU_REFUSES = "1\n|Y\n|1\n|";
const UBUNTU_ALLOWS = "0\n|Y\n|1\n|";
const USERNS_FIX =
  "echo 'kernel.apparmor_restrict_unprivileged_userns = 0' | sudo tee /etc/sysctl.d/60-mend-rootless-docker.conf && sudo sysctl --system";
const USERNS_REMINDER = `No session can start on this Docker host yet: its kernel refuses unprivileged user namespaces, which each workspace's rootless Docker service needs. On the host, run: ${USERNS_FIX}`;
/** With no one asked, --allow-userns leads: the file setup writes carries the marker uninstall reads. */
const USERNS_RERUN =
  "Re-run mend server setup with --allow-userns to let setup write it (and let mend uninstall undo it). Or, on the host, run:";
const USERNS_UNASKED_REMINDER = `No session can start on this Docker host yet: its kernel refuses unprivileged user namespaces, which each workspace's rootless Docker service needs. ${USERNS_RERUN} ${USERNS_FIX}`;
const privilegedRuns = (control: RuntimeControl) =>
  control.commands.filter(([, args]) => args.includes("--privileged"));
const asking = (control: RuntimeControl, answer: string | null) => {
  const prompts: Array<string> = [];
  const runtime: ServerSetupRuntime = {
    ...control.runtime,
    prompter: async (prompt) => {
      prompts.push(prompt);
      return answer;
    },
  };
  return { runtime, prompts };
};
/** `mend uninstall` on the same machine: its config directory, its Docker as the current context. */
const uninstallOn = (control: RuntimeControl): UninstallRuntime => ({
  server: {
    ...control.runtime,
    run: async (command, args, options) =>
      args[0] === "context" && args[1] === "show"
        ? { status: 0, stdout: "default\n", stderr: "" }
        : control.runtime.run(command, args, options),
  },
  cliHome: temporaryDirectory("uninstall-cli-home"),
  sshConfigFile: path.join(temporaryDirectory("uninstall-ssh"), "config"),
  signedIn: null,
  revokeDevice: async () => null,
  removeWorkspaceSshKey: async () => ({ removed: [], stillActive: [], problem: null }),
});

const prepareUnactivatedUninstall = async () => {
  const guard =
    "busybox:1.37@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e";
  const daemon = new DockerProtocol();
  const control = makeRuntime({
    daemon,
    guardLabel: guard,
    missingImages: [guard],
    pullFails: true,
  });
  expect(await serverCommand(["setup", "--yes"], control.runtime)).toMatchObject({
    _tag: "error",
  });
  const configDir = control.runtime.configDir;
  const identityFile = path.join(configDir, "identity.env");
  const identity = fs.readFileSync(identityFile);
  const savedGenerations = () =>
    fs
      .readdirSync(path.join(configDir, "generations"), { recursive: true, encoding: "utf8" })
      .flatMap((name) => {
        const file = path.join(configDir, "generations", name);
        return fs.statSync(file).isFile() ? [{ name, bytes: fs.readFileSync(file) }] : [];
      });
  const generations = savedGenerations();
  const uninstall = uninstallOn(control);
  fs.mkdirSync(uninstall.cliHome, { recursive: true });
  const homeFile = path.join(uninstall.cliHome, "cli.json");
  fs.writeFileSync(homeFile, "saved sign-in\n");
  const retained = () => {
    expect(fs.readFileSync(identityFile)).toEqual(identity);
    expect(savedGenerations()).toEqual(generations);
    expect(daemon.volumes.has("mend-store")).toBe(true);
    expect(fs.readFileSync(homeFile, "utf8")).toBe("saved sign-in\n");
  };
  const retry = async () => {
    daemon.response = () => undefined;
    expect(await executeUninstall(uninstall, await describeUninstall(uninstall, "server"))).toEqual(
      { failures: [], leftovers: [], remaining: [] },
    );
    expect(daemon.volumes.size).toBe(0);
    expect(fs.existsSync(identityFile)).toBe(false);
    expect(await executeUninstall(uninstall, await describeUninstall(uninstall, "server"))).toEqual(
      { failures: [], leftovers: [], remaining: [] },
    );
  };
  return { daemon, control, uninstall, retained, retry, identityFile, identity };
};

describe("uninstall Docker observations after an unactivated setup", () => {
  const prepare = prepareUnactivatedUninstall;

  const probes = [
    {
      name: "labelled volumes",
      matches: (args: ReadonlyArray<string>) =>
        args[2] === "volume" &&
        args[3] === "ls" &&
        args.includes(`label=${SERVER_VOLUME_OWNER_LABEL}`),
    },
    {
      name: "anchor ownership",
      matches: (args: ReadonlyArray<string>) =>
        args[2] === "volume" && args[3] === "inspect" && args[4] === "mend-store",
    },
    {
      name: "control ownership",
      matches: (args: ReadonlyArray<string>) =>
        args[2] === "volume" && args[3] === "inspect" && args[4] === "mend-control",
    },
    {
      name: "Compose volumes",
      matches: (args: ReadonlyArray<string>) =>
        args[2] === "volume" &&
        args[3] === "ls" &&
        args.includes("label=com.docker.compose.project=mend"),
    },
    {
      name: "Compose networks",
      matches: (args: ReadonlyArray<string>) =>
        args[2] === "network" &&
        args[3] === "ls" &&
        args.includes("label=com.docker.compose.project=mend"),
    },
    {
      name: "Compose containers",
      matches: (args: ReadonlyArray<string>) =>
        args[2] === "container" &&
        args[3] === "ls" &&
        args.includes("label=com.docker.compose.project=mend"),
    },
    {
      name: "mounted workspaces",
      matches: (args: ReadonlyArray<string>) =>
        args[2] === "container" && args[3] === "ls" && args.includes("volume=mend-control"),
    },
    {
      name: "workspace sidecars",
      matches: (args: ReadonlyArray<string>) =>
        args[2] === "container" && args[3] === "ls" && args.includes("label=sealant.workspace"),
    },
    {
      name: "workspace networks",
      matches: (args: ReadonlyArray<string>) =>
        args[2] === "network" && args[3] === "ls" && args.includes("name=sealant-"),
    },
  ];
  for (const status of [1, null]) {
    it.each(probes)(
      `refuses $name observation with status ${status}, retaining records for retry`,
      async ({ matches }) => {
        const { daemon, uninstall, retained, retry } = await prepare();
        daemon.containers.set("sealant-session", {});
        daemon.facts.set("sealant-session", {
          mounts: ["mend-control"],
          networks: ["sealant-session-network"],
        });
        daemon.networks.set("sealant-session-network", {});
        let faults = 0;
        daemon.response = (args) => {
          if (!matches(args)) return undefined;
          faults += 1;
          return { status, stdout: "", stderr: "Docker observation interrupted or unavailable" };
        };
        const calls = daemon.calls.length;
        const plan = await describeUninstall(uninstall, "all");
        const outcome = await executeUninstall(uninstall, plan);
        expect(faults).toBeGreaterThan(0);
        expect(planRefusal(plan)).toContain("Docker observation interrupted or unavailable");
        expect(planLines(plan, uninstall.server.configDir)[0]).toContain(
          "Docker could not be observed on context default",
        );
        expect(outcome.failures).not.toEqual([]);
        expect(daemon.calls.slice(calls).filter(({ args }) => args.includes("rm"))).toEqual([]);
        retained();
        await retry();
      },
    );

    it(`refuses current-context observation with status ${status}`, async () => {
      const { daemon, uninstall, retained, retry } = await prepare();
      const runtime: UninstallRuntime = {
        ...uninstall,
        server: {
          ...uninstall.server,
          run: async (command, args, options) =>
            args[0] === "context" && args[1] === "show"
              ? { status, stdout: "", stderr: "context discovery unavailable" }
              : uninstall.server.run(command, args, options),
        },
      };
      const calls = daemon.calls.length;
      const plan = await describeUninstall(runtime, "all");
      expect(planRefusal(plan)).toContain("context discovery unavailable");
      expect(plan.server).toMatchObject({ kind: "unobserved", dockerContext: null });
      expect(planLines(plan, runtime.server.configDir)[0]).toContain(
        "Docker could not be observed on the current context",
      );
      expect((await executeUninstall(runtime, plan)).failures).not.toEqual([]);
      expect(daemon.calls.slice(calls).filter(({ args }) => args.includes("rm"))).toEqual([]);
      retained();
      await retry();
    });

    it(`revalidates under the store lock after a healthy plan, with status ${status}`, async () => {
      const { daemon, uninstall, retained, retry } = await prepare();
      const plan = await describeUninstall(uninstall, "all");
      const calls = daemon.calls.length;
      daemon.response = () => ({ status, stdout: "", stderr: "daemon lost after planning" });
      expect((await executeUninstall(uninstall, plan)).failures).not.toEqual([]);
      expect(daemon.calls.slice(calls).filter(({ args }) => args.includes("rm"))).toEqual([]);
      retained();
      await retry();
    });
  }

  it.each(["mend-control", "mend-store"])(
    "retains the anchor and identity when final %s ownership inspection is unknown",
    async (volume) => {
      const { daemon, uninstall, retained, retry } = await prepare();
      const plan = await describeUninstall(uninstall, "server");
      let inspections = 0;
      daemon.response = (args) => {
        if (args[2] !== "volume" || args[3] !== "inspect" || args[4] !== volume) return undefined;
        inspections += 1;
        // Discovery proves ownership once; the failure is the second inspection, at removal.
        if (inspections === 1) return undefined;
        return { status: null, stdout: "", stderr: "ownership inspection interrupted" };
      };
      const outcome = await executeUninstall(uninstall, plan);
      expect(outcome.failures).toContainEqual(
        expect.stringContaining("ownership inspection interrupted"),
      );
      retained();
      expect(daemon.volumes.has(volume)).toBe(true);
      await retry();
    },
  );

  it("refuses an old unactivated plan after another setup activates the installation", async () => {
    const { daemon, control, uninstall } = await prepare();
    const plan = await describeUninstall(uninstall, "all");
    expect(
      await serverCommand(
        ["setup", "--yes"],
        makeRuntime({ daemon, configDir: control.runtime.configDir }).runtime,
      ),
    ).toEqual({ _tag: "ok" });
    const identity = fs.readFileSync(path.join(control.runtime.configDir, "identity.env"));
    const active = fs.readlinkSync(path.join(control.runtime.configDir, "active"));
    const calls = daemon.calls.length;
    expect((await executeUninstall(uninstall, plan)).failures).toContainEqual(
      expect.stringContaining("installation changed"),
    );
    expect(fs.readFileSync(path.join(control.runtime.configDir, "identity.env"))).toEqual(identity);
    expect(fs.readlinkSync(path.join(control.runtime.configDir, "active"))).toEqual(active);
    expect(daemon.volumes.size).toBe(3);
    expect(daemon.calls.slice(calls).filter(({ args }) => args.includes("rm"))).toEqual([]);
  });

  it("refuses an old plan after the saved identity is replaced", async () => {
    const { daemon, control, uninstall } = await prepare();
    const plan = await describeUninstall(uninstall, "all");
    const other = await prepare();
    const identity = fs.readFileSync(path.join(other.control.runtime.configDir, "identity.env"));
    fs.writeFileSync(path.join(control.runtime.configDir, "identity.env"), identity);
    const calls = daemon.calls.length;
    expect((await executeUninstall(uninstall, plan)).failures).toContainEqual(
      expect.stringContaining("installation changed"),
    );
    expect(fs.readFileSync(path.join(control.runtime.configDir, "identity.env"))).toEqual(identity);
    expect(daemon.volumes.size).toBe(3);
    expect(daemon.calls.slice(calls).filter(({ args }) => args.includes("rm"))).toEqual([]);
  });

  it("removes local records after healthy absence, while leaving a confirmed foreign anchor alone", async () => {
    for (const foreign of [false, true]) {
      const { daemon, uninstall } = await prepare();
      if (foreign) {
        for (const name of daemon.volumes.keys())
          daemon.volumes.set(name, { [SERVER_VOLUME_OWNER_LABEL]: "another-installation" });
      } else daemon.volumes.clear();
      expect(
        await executeUninstall(uninstall, await describeUninstall(uninstall, "server")),
      ).toEqual({ failures: [], leftovers: [], remaining: [] });
      expect(fs.existsSync(path.join(uninstall.server.configDir, "identity.env"))).toBe(false);
      expect(daemon.volumes.size).toBe(foreign ? 3 : 0);
    }
  });

  it("leaves a foreign control volume and its workspace alone beside this identity's anchor", async () => {
    const { daemon, uninstall } = await prepare();
    daemon.volumes.set("mend-control", { [SERVER_VOLUME_OWNER_LABEL]: "another-installation" });
    daemon.containers.set("sealant-foreign", {});
    daemon.facts.set("sealant-foreign", { mounts: ["mend-control"] });
    const outcome = await executeUninstall(uninstall, await describeUninstall(uninstall, "server"));
    expect(outcome.failures).toEqual([]);
    expect(outcome.remaining).toContain("volume mend-control");
    expect(daemon.volumes.has("mend-control")).toBe(true);
    expect(daemon.containers.has("sealant-foreign")).toBe(true);
    expect(daemon.volumes.has("mend-store")).toBe(false);
    expect(fs.existsSync(path.join(uninstall.server.configDir, "identity.env"))).toBe(false);
  });

  it("revalidates Docker even when the healthy plan found no volumes", async () => {
    const { daemon, uninstall } = await prepare();
    daemon.volumes.clear();
    const identityFile = path.join(uninstall.server.configDir, "identity.env");
    const identity = fs.readFileSync(identityFile);
    const plan = await describeUninstall(uninstall, "all");
    daemon.response = () => ({
      status: null,
      stdout: "",
      stderr: "daemon lost after an empty observation",
    });
    expect((await executeUninstall(uninstall, plan)).failures).toContainEqual(
      expect.stringContaining("daemon lost"),
    );
    expect(fs.readFileSync(identityFile)).toEqual(identity);
    daemon.response = () => undefined;
    expect(await executeUninstall(uninstall, await describeUninstall(uninstall, "server"))).toEqual(
      { failures: [], leftovers: [], remaining: [] },
    );
    expect(fs.existsSync(identityFile)).toBe(false);
  });
});

describe("uninstall retry records after an unactivated setup", () => {
  const prepare = prepareUnactivatedUninstall;
  for (const phase of ["planning", "execution"]) {
    it.each(["malformed JSON", "wrong shape", "invalid entry", "unreadable file", "legacy names"])(
      `retains an invalid retry record at ${phase}: %s`,
      async (failure) => {
        const { daemon, uninstall, identityFile, identity } = await prepare();
        fs.mkdirSync(uninstall.cliHome, { recursive: true });
        const homeFile = path.join(uninstall.cliHome, "cli.json");
        fs.writeFileSync(homeFile, "saved sign-in\n");
        const ledgerFile = path.join(uninstall.server.configDir, "uninstall-left.json");
        const healthy = await describeUninstall(uninstall, "all");
        const record =
          failure === "malformed JSON"
            ? "PRIVATE_RETRY_CONTENT{"
            : failure === "wrong shape"
              ? '{"names":"PRIVATE_RETRY_CONTENT"}'
              : failure === "legacy names"
                ? '{"names":["mend-control"]}'
                : '{"names":["mend-control","PRIVATE_RETRY_CONTENT / invalid"]}';
        if (failure === "unreadable file") {
          fs.mkdirSync(ledgerFile);
          fs.writeFileSync(path.join(ledgerFile, "record.json"), record);
        } else fs.writeFileSync(ledgerFile, record);
        const calls = daemon.calls.length;
        const plan = phase === "planning" ? await describeUninstall(uninstall, "all") : healthy;
        const outcome = await executeUninstall(uninstall, plan);
        expect(outcome.failures).toContainEqual(expect.stringContaining("retry record"));
        expect(outcome.failures.join("\n")).not.toContain("PRIVATE_RETRY_CONTENT");
        expect(daemon.calls.slice(calls).filter(({ args }) => args.includes("rm"))).toEqual([]);
        expect(fs.readFileSync(identityFile)).toEqual(identity);
        expect(daemon.volumes.size).toBe(3);
        expect(fs.readFileSync(homeFile, "utf8")).toBe("saved sign-in\n");
        expect(
          fs.readFileSync(
            failure === "unreadable file" ? path.join(ledgerFile, "record.json") : ledgerFile,
            "utf8",
          ),
        ).toBe(record);
        fs.rmSync(ledgerFile, { recursive: true });
        expect(
          await executeUninstall(uninstall, await describeUninstall(uninstall, "server")),
        ).toEqual({ failures: [], leftovers: [], remaining: [] });
        expect(daemon.volumes.size).toBe(0);
        expect(fs.existsSync(identityFile)).toBe(false);
      },
    );
  }

  it("persists an interrupted workspace-network removal and finishes after control is gone", async () => {
    const { daemon, uninstall, identityFile, identity } = await prepare();
    daemon.containers.set("sealant-session", {});
    daemon.facts.set("sealant-session", {
      mounts: ["mend-control"],
      networks: ["sealant-session-network"],
    });
    daemon.networks.set("sealant-session-network", {});
    const plan = await describeUninstall(uninstall, "server");
    const ledgerFile = path.join(uninstall.server.configDir, "uninstall-left.json");
    let recordedBeforeRemoval = false;
    daemon.response = (args) => {
      if (args[2] !== "network" || args[3] !== "rm" || !args.includes("sealant-session-network"))
        return undefined;
      recordedBeforeRemoval =
        fs.existsSync(ledgerFile) &&
        fs.readFileSync(ledgerFile, "utf8").includes('"sealant-session-network"');
      return { status: null, stdout: "", stderr: "network removal interrupted" };
    };
    expect((await executeUninstall(uninstall, plan)).failures).toContainEqual(
      expect.stringContaining("network removal interrupted"),
    );
    expect(fs.readFileSync(identityFile)).toEqual(identity);
    expect(daemon.volumes.has("mend-store")).toBe(true);
    expect(daemon.volumes.has("mend-control")).toBe(false);
    expect(recordedBeforeRemoval).toBe(true);
    expect(JSON.parse(fs.readFileSync(ledgerFile, "utf8"))).toEqual({
      names: ["sealant-session-network", "mend-store"],
      dockerContext: "default",
      owner: createHash("sha256").update(identity).digest("hex"),
    });
    daemon.response = () => undefined;
    const contexts: string[] = [];
    const switched: UninstallRuntime = {
      ...uninstall,
      server: {
        ...uninstall.server,
        run: async (command, args, options) => {
          if (args[0] === "context" && args[1] === "show")
            return { status: 0, stdout: "other-context\n", stderr: "" };
          if (args[0] === "--context") {
            contexts.push(args[1] ?? "");
            if (args[1] === "other-context") return { status: 0, stdout: "", stderr: "" };
          }
          return uninstall.server.run(command, args, options);
        },
      },
    };
    const retry = await describeUninstall(switched, "server");
    expect(planLines(retry, uninstall.server.configDir)).toContain(
      "         left by an earlier mend uninstall: sealant-session-network, mend-store",
    );
    expect(await executeUninstall(switched, retry)).toEqual({
      failures: [],
      leftovers: [],
      remaining: [],
    });
    expect(contexts.length).toBeGreaterThan(0);
    expect(new Set(contexts)).toEqual(new Set(["default"]));
    expect(daemon.networks.size).toBe(0);
    expect(daemon.volumes.size).toBe(0);
    expect(fs.existsSync(ledgerFile)).toBe(false);
    expect(fs.existsSync(identityFile)).toBe(false);
  });

  it("accepts an empty legacy retry record as healthy empty history", async () => {
    const { daemon, uninstall, identityFile } = await prepare();
    fs.writeFileSync(
      path.join(uninstall.server.configDir, "uninstall-left.json"),
      '{"names":[]}\n',
    );
    expect(await executeUninstall(uninstall, await describeUninstall(uninstall, "server"))).toEqual(
      { failures: [], leftovers: [], remaining: [] },
    );
    expect(daemon.volumes.size).toBe(0);
    expect(fs.existsSync(identityFile)).toBe(false);
  });
});

/** Real edges run Docker with only PATH and HOME, so nothing in this shell reaches Compose. */
const edgeDaemon = { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "" };

const edgeDocker = (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = edgeDaemon) =>
  spawnSync("docker", [...args], { encoding: "utf8", env });

/**
 * A real edge's project is named after the process that runs it, and every container, network and
 * volume it makes after the project, so a later run can tell what a run that died left behind.
 */
const edgeProjectName = /^(mend-preview-test-(\d+)-[0-9a-f]{8})[-_]/;

interface EdgeLeftover {
  readonly kind: "container" | "network" | "volume";
  readonly name: string;
  readonly project: string;
  readonly owner: number;
}

const edgeLeftovers = (kind: EdgeLeftover["kind"]): ReadonlyArray<EdgeLeftover> => {
  const listed = edgeDocker(
    kind === "container"
      ? ["ps", "--all", "--filter", "name=mend-preview-test-", "--format", "{{.Names}}"]
      : [kind, "ls", "--filter", "name=mend-preview-test-", "--format", "{{.Name}}"],
  );
  return listed.stdout.split("\n").flatMap((name) => {
    const match = edgeProjectName.exec(name);
    return match?.[1] === undefined || match[2] === undefined
      ? []
      : [{ kind, name, project: match[1], owner: Number(match[2]) }];
  });
};

/** Removes what `owned` claims, containers before the networks and volumes they hold; says what is left. */
const removeEdgeLeftovers = (owned: (leftover: EdgeLeftover) => boolean): ReadonlyArray<string> => {
  const kinds = ["container", "network", "volume"] as const;
  for (const kind of kinds) {
    const names = edgeLeftovers(kind)
      .filter(owned)
      .map((leftover) => leftover.name);
    if (names.length > 0)
      edgeDocker(kind === "container" ? ["rm", "--force", ...names] : [kind, "rm", ...names]);
  }
  return kinds.flatMap((kind) =>
    edgeLeftovers(kind)
      .filter(owned)
      .map((leftover) => `${leftover.kind} ${leftover.name}`),
  );
};

const running = (pid: number): boolean => {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

const ipv4 = (dotted: string): number =>
  dotted.split(".").reduce((sum, octet) => sum * 256 + Number(octet), 0);

/**
 * A /28 for the edge's network that no Docker network holds, in 172.16.0.0/16: outside the pools
 * Docker draws every unnamed subnet from (172.17-31.0.0/16, then 192.168.0.0/16 in /20s), so
 * neither this project's own default network nor one another run makes meanwhile can land on it.
 */
const freeEdgeSubnet = (): string => {
  const ids = edgeDocker(["network", "ls", "--quiet"])
    .stdout.split("\n")
    .filter((id) => id !== "");
  const held = edgeDocker([
    "network",
    "inspect",
    "--format",
    "{{range .IPAM.Config}}{{.Subnet}} {{end}}",
    ...ids,
  ])
    .stdout.split(/\s+/)
    .flatMap((subnet) => {
      const [dotted, bits] = subnet.split("/");
      if (dotted === undefined || bits === undefined || !net.isIPv4(dotted)) return [];
      const size = 2 ** (32 - Number(bits));
      const first = Math.floor(ipv4(dotted) / size) * size;
      return [{ first, last: first + size - 1 }];
    });
  const base = 172 * 2 ** 24 + 16 * 2 ** 16;
  const free = Array.from({ length: 4096 }, (_, index) => base + 16 * index).filter((first) =>
    held.every((range) => range.last < first || range.first > first + 15),
  );
  const first = free[randomInt(free.length)];
  if (first === undefined) throw new Error("Docker holds every /28 of 172.16.0.0/16");
  return `172.16.${Math.floor((first - base) / 256)}.${(first - base) % 256}/28`;
};

let sweptEdges = false;

const realEdge = () => {
  if (!sweptEdges) {
    sweptEdges = true;
    // A run killed mid-test never reached its clean-up, and every Compose network on this machine
    // takes one of the 31 subnets Docker's default pools hold.
    removeEdgeLeftovers((leftover) => !running(leftover.owner));
  }
  const project = `mend-preview-test-${process.pid}-${randomBytes(4).toString("hex")}`;
  // Passed, failed or timed out: the test leaves nothing in Docker, or fails saying what it left.
  onTestFinished(() => {
    const left = removeEdgeLeftovers((leftover) => leftover.project === project);
    if (left.length > 0) throw new Error(`the real edge left ${left.join(", ")} in Docker`);
  });
  const env = {
    ...edgeDaemon,
    MEND_EDGE_SUBNET: freeEdgeSubnet(),
    MEND_EDGE_HOST: "mend.internal",
    // Compose resolves the whole project, so the volumes setup claims must exist: these, by name.
    MEND_STORE_VOLUME_NAME: `${project}-store`,
    MEND_CONTROL_VOLUME_NAME: `${project}-control`,
    MEND_GARAGE_VOLUME_NAME: `${project}-garage`,
  };
  const docker = (args: ReadonlyArray<string>) => edgeDocker(args, env);
  for (const volume of [
    env.MEND_STORE_VOLUME_NAME,
    env.MEND_CONTROL_VOLUME_NAME,
    env.MEND_GARAGE_VOLUME_NAME,
  ])
    docker(["volume", "create", volume]);
  // Each generation's Compose files, as setup named them when it had the edge validate it.
  const files = new Map<string, ReadonlyArray<string>>();
  const compose = (directory: string, command: ReadonlyArray<string>) => {
    const named = files.get(directory);
    if (named === undefined) throw new Error(`setup never validated ${directory}`);
    return docker(["compose", "--project-name", project, ...named, ...command]);
  };
  return {
    project,
    compose,
    docker,
    validate: (args: ReadonlyArray<string>) => {
      const named = args.indexOf("--project-name");
      const directory = args[args.indexOf("--project-directory") + 1] ?? "";
      files.set(directory, args.slice(named + 2, args.indexOf("run")));
      const result = docker([...args.slice(0, named + 1), project, ...args.slice(named + 2)]);
      return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
    },
  };
};

const dockerEdge =
  hasOpenssl &&
  process.platform === "linux" &&
  spawnSync("docker", ["image", "inspect", "caddy:2.10-alpine"]).status === 0;

const remoteEndpointFlags = [
  "--session-endpoint-url",
  "https://mend.example.com:8443",
  "--blob-store-public-url",
  "https://mend.example.com:10000",
];

describe("remote workspace endpoints", () => {
  // server-runtime.test.ts renders this generation with real Compose; here, what setup keeps.
  it("keeps loopback listeners and HTTPS advertisements across a rerun until explicitly disabled", async () => {
    const control = makeRuntime();
    const configDir = control.runtime.configDir;
    expect(
      await serverCommand(["setup", "--yes", ...remoteEndpointFlags], control.runtime),
    ).toEqual({ _tag: "ok" });
    const config = fs.readFileSync(activeFile(configDir, "server.json"), "utf8");
    expect(JSON.parse(config)).toMatchObject({
      remoteEndpoints: {
        sessionUrl: "https://mend.example.com:8443",
        blobUrl: "https://mend.example.com:10000",
        sessionPort: 13106,
        blobPort: 13900,
      },
    });
    const directory = activeDirectory(configDir);
    expect(fs.existsSync(path.join(directory, "compose.remote-endpoints.yaml"))).toBe(true);
    expect(await serverCommand(["setup", "--yes"], control.runtime)).toEqual({ _tag: "ok" });
    expect(activeDirectory(configDir)).toBe(directory);
    expect(
      await serverCommand(
        ["setup", "--yes", "--no-remote-endpoints"],
        makeRuntime({
          configDir,
          daemon: control.daemon,
        }).runtime,
      ),
    ).toEqual({ _tag: "ok" });
    expect(fs.existsSync(activeFile(configDir, "compose.remote-endpoints.yaml"))).toBe(false);
    expect(fs.readFileSync(activeFile(configDir, "server.env"), "utf8")).not.toContain(
      "MEND_SESSION_ENDPOINT_URL=",
    );
  });

  it.each([
    ["--session-endpoint-url", "https://mend.example.com:8443"],
    [...remoteEndpointFlags, "--no-remote-endpoints"],
    [...remoteEndpointFlags, "--session-endpoint-port", "3105"],
    [...remoteEndpointFlags, "--t3-gateway", "--session-endpoint-port", "3120"],
  ])(
    "refuses incomplete, contradictory or colliding settings before writing: %s",
    async (...flags) => {
      const control = makeRuntime();
      expect(await serverCommand(["setup", "--yes", ...flags], control.runtime)).toMatchObject({
        _tag: "error",
      });
      expect(control.randomCalls()).toBe(0);
      expect(control.commands.some(([, args]) => args.includes("up"))).toBe(false);
    },
  );

  it("refuses a taken loopback port before writing", async () => {
    const control = makeRuntime();
    expect(
      await serverCommand(["setup", "--yes", ...remoteEndpointFlags], {
        ...control.runtime,
        portTaken: async (port, address) => port === 13106 && address === "127.0.0.1",
      }),
    ).toMatchObject({ _tag: "error", message: expect.stringContaining("--session-endpoint-port") });
    expect(control.randomCalls()).toBe(0);
  });

  it.each(["overlay", "env"])("refuses a damaged endpoint %s before operating", async (damage) => {
    const control = makeRuntime();
    expect(
      await serverCommand(["setup", "--yes", ...remoteEndpointFlags], control.runtime),
    ).toEqual({ _tag: "ok" });
    if (damage === "overlay")
      fs.appendFileSync(
        activeFile(control.runtime.configDir, "compose.remote-endpoints.yaml"),
        "# changed\n",
      );
    else {
      const file = activeFile(control.runtime.configDir, "server.env");
      fs.writeFileSync(
        file,
        fs.readFileSync(file, "utf8").replace(/^MEND_SESSION_ENDPOINT_URL=.*\n/m, ""),
      );
    }
    const count = control.commands.length;
    expect(await serverCommand(["status"], control.runtime)).toMatchObject({ _tag: "error" });
    expect(control.commands).toHaveLength(count);
  });

  it("refuses an old deployment without Garage before generating identity", async () => {
    const withoutGarage = composeAsset.replace(/^  garage:\n[\s\S]*?(?=^  [a-zA-Z]|^\S)/m, "");
    const control = makeRuntime({ composeAsset: withoutGarage });
    expect(
      await serverCommand(["setup", "--yes", ...remoteEndpointFlags], control.runtime),
    ).toMatchObject({
      _tag: "error",
      message: expect.stringContaining("Garage"),
    });
    expect(control.randomCalls()).toBe(0);
  });
});

describe("mend server setup", () => {
  it("persists the complete generation before claiming daemon data; retries retain identity and use fresh probes", async () => {
    const control = makeRuntime();
    const { configDir } = control.runtime;
    const events: string[] = [];
    let preparedDirectory: string | undefined;
    const runtime: ServerSetupRuntime = {
      ...control.runtime,
      run: async (command, args, options) => {
        if (args.includes("config") && args.includes("--images")) {
          preparedDirectory = args[args.indexOf("--project-directory") + 1];
        }
        const mutation =
          args[3] === "create" || ["import", "push", "pull", "rm"].includes(args[3] ?? "");
        const compose = args.includes("up");
        if (mutation || compose) {
          if (preparedDirectory === undefined) throw new Error("Expected a prepared generation");
          const directory = preparedDirectory;
          if (args[2] === "volume") {
            expect(fs.existsSync(path.join(configDir, "active"))).toBe(false);
          } else {
            expect(activeDirectory(configDir)).toBe(directory);
          }
          const identity = fs.readFileSync(path.join(configDir, "identity.env"));
          expect(fs.readFileSync(path.join(directory, "identity.env"))).toEqual(identity);
          expect(fs.readdirSync(directory).toSorted()).toEqual([
            "compose.mirrors.yaml",
            "compose.posture.yaml",
            "compose.yaml",
            "docker-mirror-guard.sh",
            "identity.env",
            "npm-mirror.conf",
            "postgres-init.sh",
            "server.env",
            "server.json",
          ]);
          if (compose || args[2] === "image") {
            const owner = createHash("sha256").update(identity).digest("hex");
            expect(control.daemon.volumes.get("mend-store")).toEqual({
              [SERVER_VOLUME_OWNER_LABEL]: owner,
            });
            expect(control.daemon.volumes.get("mend-control")).toEqual({
              [SERVER_VOLUME_OWNER_LABEL]: owner,
            });
            // The bucket's volume is claimed like the other two, before Compose, never by it.
            expect(control.daemon.volumes.get("mend-garage")).toEqual({
              [SERVER_VOLUME_OWNER_LABEL]: owner,
            });
          }
          events.push(compose ? "compose" : (args[3] ?? ""));
        }
        return control.runtime.run(command, args, options);
      },
      fetchText: async (url, timeout) => {
        if (url.endsWith("/api/health")) events.push("health");
        return control.runtime.fetchText(url, timeout);
      },
    };
    expect(await serverCommand(["setup", "--yes"], runtime)).toEqual({ _tag: "ok" });
    const identity = fs.readFileSync(path.join(configDir, "identity.env"));
    const generation = activeDirectory(configDir);
    const env = fs.readFileSync(path.join(generation, "server.env"));
    expect(events).toEqual(["create", "create", "create", "compose", "health"]);
    events.length = 0;
    expect(await serverCommand(["setup", "--yes"], runtime)).toEqual({ _tag: "ok" });
    expect(events).toEqual(["compose", "health"]);
    expect(fs.readFileSync(path.join(configDir, "identity.env"))).toEqual(identity);
    expect(fs.readFileSync(path.join(generation, "server.env"))).toEqual(env);
    expect(activeDirectory(configDir)).toBe(generation);
    // Credentials are generated exactly once; nothing else draws randomness (no registry probe).
    expect(control.randomSizes).toEqual([256]);
    expect(control.daemon.remote.size).toBe(0);
    expect(control.daemon.local.size).toBe(0);
    expect(control.daemon.archives).toEqual([]);
  });

  it("setup completes beside mend-dev and leaves its resources unchanged", async () => {
    const daemon = new DockerProtocol();
    const labels = { "com.docker.compose.project": "mend-dev" };
    daemon.containers.set("mend-dev-postgres-1", labels);
    daemon.networks.set("mend-dev_default", labels);
    daemon.volumes.set("mend-dev_postgres", labels);
    const containers = [...daemon.containers];
    const networks = [...daemon.networks];
    const control = makeRuntime({ daemon });
    expect(await serverCommand(["setup", "--yes"], control.runtime)).toEqual({ _tag: "ok" });
    expect([...daemon.containers]).toEqual(containers);
    expect([...daemon.networks]).toEqual(networks);
    expect(daemon.volumes.get("mend-dev_postgres")).toEqual(labels);
    const identity = fs.readFileSync(path.join(control.runtime.configDir, "identity.env"));
    const owner = createHash("sha256").update(identity).digest("hex");
    expect(daemon.volumes.get("mend-store")).toEqual({ [SERVER_VOLUME_OWNER_LABEL]: owner });
    expect(daemon.volumes.get("mend-control")).toEqual({ [SERVER_VOLUME_OWNER_LABEL]: owner });
    expect(
      control.commands.some(([, args]) => args.includes("compose") && args.includes("up")),
    ).toBe(true);
    expect(
      control.commands.some(
        ([, args]) => args.includes("down") || args.includes("--remove-orphans"),
      ),
    ).toBe(false);
  });

  it.each(["unlabelled", "mismatched", "reserved", "inspection-failure"])(
    "setup refuses %s container evidence before Compose or allocation",
    async (scenario) => {
      const daemon = new DockerProtocol();
      const name = scenario === "reserved" ? "mend-postgres-1" : "mend-dev-postgres-1";
      const project =
        scenario === "reserved"
          ? "mend-postgres"
          : scenario === "mismatched"
            ? "other"
            : "mend-dev";
      daemon.containers.set(
        name,
        scenario === "unlabelled" ? null : { "com.docker.compose.project": project },
      );
      if (scenario === "inspection-failure")
        daemon.response = (args) =>
          args[2] === "container" && args[3] === "inspect"
            ? { status: 1, stdout: "", stderr: "permission denied" }
            : undefined;
      const before = [...daemon.containers];
      const control = makeRuntime({ daemon });
      expect(await serverCommand(["setup", "--yes"], control.runtime)).toMatchObject({
        _tag: "error",
        // A Docker that does not say keeps its words; a container that is not Mend's is named.
        message: expect.stringContaining(
          scenario === "inspection-failure"
            ? "Docker volume ownership check failed (docker, container inspect)"
            : `Docker context default has a container named ${name} that is not Mend's: it ${
                scenario === "unlabelled"
                  ? "carries no labels"
                  : `belongs to Compose project ${project}`
              }. Setup leaves it alone and cannot install beside it. To see what it is: docker --context default container inspect ${name}.`,
        ),
      });
      expect([...daemon.containers]).toEqual(before);
      expect(daemon.volumes.size).toBe(0);
      expect(
        control.commands.some(
          ([, args]) => args.includes("up") || args.includes("create") || installImageWork(args),
        ),
      ).toBe(false);
    },
  );

  it("a different configDir identity cannot operate an existing daemon's data", async () => {
    const daemon = new DockerProtocol();
    const first = makeRuntime({ daemon });
    expect(await serverCommand(["setup", "--yes"], first.runtime)).toEqual({ _tag: "ok" });
    const identity = fs.readFileSync(path.join(first.runtime.configDir, "identity.env"));
    const volumes = [...daemon.volumes];
    const manifests = [...daemon.remote];
    const second = makeRuntime({ daemon });
    const result = await serverCommand(["setup", "--yes"], second.runtime);
    expect(result).toMatchObject({
      _tag: "error",
      message: expect.stringContaining("Restore the original Mend identity/configuration"),
    });
    expect(fs.readFileSync(path.join(second.runtime.configDir, "identity.env"))).not.toEqual(
      identity,
    );
    expect(fs.readFileSync(path.join(first.runtime.configDir, "identity.env"))).toEqual(identity);
    expect([...daemon.volumes]).toEqual(volumes);
    expect([...daemon.remote]).toEqual(manifests);
    expect(
      second.commands.some(
        ([, args]) => args.includes("up") || args.includes("create") || installImageWork(args),
      ),
    ).toBe(false);
    expect(second.randomSizes).toEqual([256]);
    expect(
      second.lines.some(
        (line) =>
          line.startsWith("Pulling") ||
          line.startsWith("Starting") ||
          line.includes("is reachable"),
      ),
    ).toBe(false);
    expect(await serverCommand(["setup", "--yes"], first.runtime)).toEqual({ _tag: "ok" });
  });

  it("names a volume in the way that carries no Mend label, and leaves it", async () => {
    const daemon = new DockerProtocol();
    daemon.volumes.set("mend-control", null);
    const refused = await serverCommand(["setup", "--yes"], makeRuntime({ daemon }).runtime);
    expect(refused).toEqual({
      _tag: "error",
      message:
        "Docker context default has a volume named mend-control that is not Mend's: it carries no labels. Setup leaves it alone and cannot install beside it. To see what it is: docker --context default volume inspect mend-control. Remove it yourself if nothing needs it, or install in another Docker context: mend server setup --context <name>.",
    });
    expect([...daemon.volumes.keys()]).toEqual(["mend-control"]);
  });

  it("names a same-named network that is not Mend's, without the ownership jargon", async () => {
    const daemon = new DockerProtocol();
    daemon.networks.set("mend_default", { "com.docker.compose.project": "other" });
    const control = makeRuntime({ daemon });
    expect(await serverCommand(["setup", "--yes"], control.runtime)).toEqual({
      _tag: "error",
      message:
        "Docker context default has a network named mend_default that is not Mend's: it belongs to Compose project other. Setup leaves it alone and cannot install beside it. To see what it is: docker --context default network inspect mend_default. Remove it yourself if nothing needs it, or install in another Docker context: mend server setup --context <name>.",
    });
    expect([...daemon.networks.keys()]).toEqual(["mend_default"]);
    expect(daemon.volumes.size).toBe(0);
  });

  it("names an earlier install's network as a leftover, points at mend uninstall, and that clears the way (RC 773)", async () => {
    // What a fresh install on a Mac met: the bundle's network, with Mend's Compose project label
    // and nothing attached, and no installation anywhere to own it.
    const daemon = new DockerProtocol();
    daemon.networks.set("mend_default", { "com.docker.compose.project": "mend" });
    const control = makeRuntime({ daemon });
    expect(await serverCommand(["setup", "--yes"], control.runtime)).toEqual({
      _tag: "error",
      message:
        "Docker context default holds what an earlier Mend install left, and no installation owns it: network mend_default. Setup does not install beside it. To remove it: DOCKER_CONTEXT=default mend uninstall --server, then run mend server setup again.",
    });
    expect([...daemon.networks.keys()]).toEqual(["mend_default"]);
    expect(daemon.volumes.size).toBe(0);
    // The failed setup kept its identity and an unactivated generation: uninstall takes both, and
    // the network with them.
    const uninstall = uninstallOn(control);
    const plan = await describeUninstall(uninstall, "server");
    expect(planLines(plan, control.runtime.configDir)).toContain("         networks mend_default");
    expect(await executeUninstall(uninstall, plan)).toEqual({
      failures: [],
      leftovers: [],
      remaining: [],
    });
    expect([...daemon.networks.keys()]).toEqual([]);
    expect(fs.existsSync(path.join(control.runtime.configDir, "identity.env"))).toBe(false);
    expect(await serverCommand(["setup", "--yes"], control.runtime)).toEqual({ _tag: "ok" });
  });

  it("uninstall twice after a setup that stopped: a removal Docker refused keeps the identity, and the second run finishes", async () => {
    const guard =
      "busybox:1.37@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e";
    const daemon = new DockerProtocol();
    const configDir = temporaryDirectory("claimed-then-stopped-twice");
    const stopped = makeRuntime({
      daemon,
      configDir,
      guardLabel: guard,
      missingImages: [guard],
      pullFails: true,
    });
    expect(await serverCommand(["setup", "--yes"], stopped.runtime)).toMatchObject({
      _tag: "error",
    });
    const identity = fs.readFileSync(path.join(configDir, "identity.env"));
    // The first run: Docker refuses the Garage volume once.
    let refusals = 1;
    daemon.response = (args) => {
      if (
        refusals > 0 &&
        args.includes("volume") &&
        args.includes("rm") &&
        args.includes("mend-garage")
      ) {
        refusals -= 1;
        return { status: 1, stdout: "", stderr: "Error response from daemon: volume is in use" };
      }
      return undefined;
    };
    const uninstall = uninstallOn(stopped);
    const first = await executeUninstall(uninstall, await describeUninstall(uninstall, "server"));
    expect(first.remaining).toEqual(
      expect.arrayContaining([expect.stringContaining("mend-garage")]),
    );
    // What is left is still owned: the anchor and the identity stay.
    expect([...daemon.volumes.keys()]).toEqual(
      expect.arrayContaining(["mend-garage", "mend-store"]),
    );
    expect(fs.readFileSync(path.join(configDir, "identity.env"))).toEqual(identity);
    // The second run finishes the job.
    const second = await executeUninstall(uninstall, await describeUninstall(uninstall, "server"));
    expect(second).toEqual({ failures: [], leftovers: [], remaining: [] });
    expect([...daemon.volumes.keys()]).toEqual([]);
    expect(fs.existsSync(path.join(configDir, "identity.env"))).toBe(false);
    // A third finds nothing, changes nothing, and setup installs.
    const calls = daemon.calls.length;
    const third = await executeUninstall(uninstall, await describeUninstall(uninstall, "server"));
    expect(third).toEqual({ failures: [], leftovers: [], remaining: [] });
    expect(daemon.calls.slice(calls).filter((call) => call.args.includes("rm"))).toEqual([]);
    expect(
      await serverCommand(["setup", "--yes"], makeRuntime({ daemon, configDir }).runtime),
    ).toEqual({ _tag: "ok" });
  });

  it("uninstall takes the volumes a setup claimed before it stopped, so the next setup is not refused", async () => {
    const guard =
      "busybox:1.37@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e";
    const daemon = new DockerProtocol();
    const configDir = temporaryDirectory("claimed-then-stopped");
    // The claim succeeds, then a pull fails: the identity owns the volumes, no generation is active.
    const stopped = makeRuntime({
      daemon,
      configDir,
      guardLabel: guard,
      missingImages: [guard],
      pullFails: true,
    });
    expect(await serverCommand(["setup", "--yes"], stopped.runtime)).toMatchObject({
      _tag: "error",
    });
    expect([...daemon.volumes.keys()]).toEqual(["mend-store", "mend-control", "mend-garage"]);
    const uninstall = uninstallOn(stopped);
    const plan = await describeUninstall(uninstall, "server");
    expect(planLines(plan, configDir)).toContain(
      "         volumes mend-control, mend-garage, mend-store",
    );
    expect(await executeUninstall(uninstall, plan)).toEqual({
      failures: [],
      leftovers: [],
      remaining: [],
    });
    expect([...daemon.volumes.keys()]).toEqual([]);
    expect(fs.existsSync(path.join(configDir, "identity.env"))).toBe(false);
    expect(
      await serverCommand(["setup", "--yes"], makeRuntime({ daemon, configDir }).runtime),
    ).toEqual({ _tag: "ok" });
  });

  it.each(["mend-control", "mend-garage"])(
    "refuses a foreign %s volume before and after the anchor exists, pointing at mend uninstall for an earlier install's leftovers",
    async (volume) => {
      // Before any anchor: an unowned volume with a bundle name is existing data, never adopted.
      // It carries Mend's installation label with no anchor beside it: what a partial uninstall
      // left, which mend uninstall removes.
      const orphaned = new DockerProtocol();
      orphaned.volumes.set(volume, { [SERVER_VOLUME_OWNER_LABEL]: "another-installation" });
      const first = makeRuntime({ daemon: orphaned });
      const refused = await serverCommand(["setup", "--yes"], first.runtime);
      expect(refused).toEqual({
        _tag: "error",
        message: `Docker context default holds what an earlier Mend install left, and no installation owns it: volume ${volume}. The volume may hold that install's data, and removing it deletes that data. To keep it, put that install's Mend config directory (identity.env and generations) back where it was and run mend server setup: setup takes up the volumes its identity owns. Setup does not install beside it. To remove it: DOCKER_CONTEXT=default mend uninstall --server, then run mend server setup again.`,
      });
      expect([...orphaned.volumes.keys()]).toEqual([volume]);
      expect(first.commands.some(([, args]) => args.includes("up") || args[3] === "create")).toBe(
        false,
      );
      // Beside an owned anchor: a volume somebody else labelled is a conflict for setup and start.
      const daemon = new DockerProtocol();
      const control = makeRuntime({ daemon });
      expect(await serverCommand(["setup", "--yes"], control.runtime)).toEqual({ _tag: "ok" });
      expect([...daemon.volumes.keys()]).toEqual(["mend-store", "mend-control", "mend-garage"]);
      daemon.volumes.set(volume, { [SERVER_VOLUME_OWNER_LABEL]: "another-installation" });
      const ups = control.commands.filter(([, args]) => args.includes("up")).length;
      const conflict = await serverCommand(["setup", "--yes"], control.runtime);
      expect(conflict).toMatchObject({
        _tag: "error",
        message: expect.stringContaining("Restore the original Mend identity/configuration"),
      });
      expect(await serverCommand(["start"], control.runtime)).toEqual(conflict);
      expect(control.commands.filter(([, args]) => args.includes("up"))).toHaveLength(ups);
      expect(daemon.volumes.get(volume)).toEqual({
        [SERVER_VOLUME_OWNER_LABEL]: "another-installation",
      });
      if (volume === "mend-garage") {
        // Word for word the refusal a foreign control volume gets, but for its name: one ownership
        // rule, three volumes.
        const other = new DockerProtocol();
        other.volumes.set("mend-control", { [SERVER_VOLUME_OWNER_LABEL]: "another-installation" });
        const byControl = await serverCommand(
          ["setup", "--yes"],
          makeRuntime({ daemon: other }).runtime,
        );
        expect(
          byControl._tag === "error"
            ? byControl.message.replace("mend-control", volume)
            : byControl,
        ).toEqual(refused._tag === "error" ? refused.message : refused);
      }
    },
  );

  it("matches the packaging ownership contract", () => {
    const contract: unknown = JSON.parse(
      fs.readFileSync(
        new URL("../test-fixtures/docker/setup-contract.v2.json", import.meta.url),
        "utf8",
      ),
    );
    expect(contract).toMatchObject({
      canonicalVolumes: { store: "mend-store", control: "mend-control", garage: "mend-garage" },
      volumeOwnership: {
        anchor: "mend-store",
        label: SERVER_VOLUME_OWNER_LABEL,
        identity: "SHA-256 of the persisted identity.env bytes",
        externalVolumes: ["mend-store", "mend-control", "mend-garage"],
      },
      captureStore: { bucket: "garage", image: "dxflrs/garage:v2.4.1", bucketName: "mend" },
    });
  });

  it.each(["missing-identity", "corrupt-identity", "corrupt-env", "corrupt-compose"])(
    "refuses %s without replacing credentials or touching daemon data",
    async (damage) => {
      const first = makeRuntime();
      expect(await serverCommand(["setup", "--yes"], first.runtime)).toEqual({ _tag: "ok" });
      const { configDir } = first.runtime;
      const identityFile = path.join(configDir, "identity.env");
      const identity = fs.readFileSync(identityFile);
      const generation = activeDirectory(configDir);
      const envFile = path.join(generation, "server.env");
      if (damage === "missing-identity") fs.unlinkSync(identityFile);
      if (damage === "corrupt-identity") fs.writeFileSync(identityFile, "truncated\n");
      if (damage === "corrupt-env") fs.writeFileSync(envFile, "truncated\n");
      if (damage === "corrupt-compose")
        fs.writeFileSync(
          path.join(generation, "compose.yaml"),
          composeAsset.replace("external: true", "external: false"),
        );
      const before = [...first.daemon.volumes];
      const retry = makeRuntime({ configDir, daemon: first.daemon });
      expect((await serverCommand(["setup", "--yes"], retry.runtime))._tag).toBe("error");
      expect(retry.randomSizes).toEqual([]);
      expect(retry.commands).toEqual([]);
      expect([...first.daemon.volumes]).toEqual(before);
      expect(fs.readFileSync(path.join(generation, "identity.env"))).toEqual(identity);
      if (damage === "missing-identity") expect(fs.existsSync(identityFile)).toBe(false);
      else
        expect(fs.readFileSync(identityFile)).toEqual(
          damage === "corrupt-identity" ? Buffer.from("truncated\n") : identity,
        );
      if (damage === "corrupt-env") expect(fs.readFileSync(envFile, "utf8")).toBe("truncated\n");
    },
  );

  it("retains the committed identity after a failed volume claim and retries without regeneration", async () => {
    const control = makeRuntime();
    control.daemon.response = (args) =>
      args[3] === "inspect" ? { status: 1, stdout: "", stderr: "permission denied" } : undefined;
    expect(await serverCommand(["setup", "--yes"], control.runtime)).toMatchObject({
      _tag: "error",
      message: expect.stringContaining("Docker volume ownership check failed"),
    });
    expect([...control.daemon.volumes.keys()]).toEqual(["mend-store"]);
    expect(control.commands.some(([, args]) => args.includes("up") || installImageWork(args))).toBe(
      false,
    );
    const identity = fs.readFileSync(path.join(control.runtime.configDir, "identity.env"));
    expect(fs.existsSync(path.join(control.runtime.configDir, "active"))).toBe(false);
    const prepared = fs.readdirSync(path.join(control.runtime.configDir, "generations"));
    expect(prepared).toHaveLength(1);
    const preparedName = prepared[0];
    if (preparedName === undefined) throw new Error("Expected a retained prepared generation");
    const generation = path.join(control.runtime.configDir, "generations", preparedName);
    control.daemon.response = () => undefined;
    expect(await serverCommand(["setup", "--yes"], control.runtime)).toEqual({ _tag: "ok" });
    expect(control.randomSizes).toEqual([256]);
    expect(fs.readFileSync(path.join(control.runtime.configDir, "identity.env"))).toEqual(identity);
    expect(activeDirectory(control.runtime.configDir)).not.toBe(generation);
    expect(fs.readFileSync(path.join(generation, "identity.env"))).toEqual(identity);
  });

  it("checks the same external volume contract on locally supplied assets", async () => {
    const assets = temporaryDirectory("invalid-assets");
    fs.mkdirSync(assets, { recursive: true });
    fs.writeFileSync(
      path.join(assets, "compose.v2.yaml"),
      composeAsset.replace("external: true", "external: false"),
    );
    fs.writeFileSync(path.join(assets, "postgres-init.sh"), postgresAsset);
    const control = makeRuntime();
    expect(
      await serverCommand(
        ["setup", "--version", "0.23.0", "--assets-dir", assets],
        control.runtime,
      ),
    ).toMatchObject({ _tag: "error", message: expect.stringContaining("external: true") });
    expect(control.daemon.calls).toEqual([]);
    expect(control.randomSizes).toEqual([]);
    expect(control.fetched).toEqual([]);
  });

  it("copies offline assets and no longer needs the source", async () => {
    const control = makeRuntime();
    const assets = temporaryDirectory("assets");
    fs.mkdirSync(assets, { recursive: true });
    fs.writeFileSync(path.join(assets, "compose.v2.yaml"), composeAsset);
    fs.writeFileSync(path.join(assets, "postgres-init.sh"), postgresAsset);
    expect(
      await serverCommand(
        ["setup", "--assets-dir", assets, "--offline", "--version", "0.23.0"],
        control.runtime,
      ),
    ).toEqual({ _tag: "ok" });
    const generation = activeDirectory(control.runtime.configDir);
    fs.rmSync(assets, { recursive: true });
    expect(await serverCommand(["setup", "--offline"], control.runtime)).toEqual({ _tag: "ok" });
    expect(activeDirectory(control.runtime.configDir)).toBe(generation);
    expect(
      readEnv(activeFile(control.runtime.configDir, "server.env")).has("MEND_REGISTRY_PORT"),
    ).toBe(false);
    // Only the server itself is asked: its health, and whether it has accounts yet.
    expect(control.fetched.every((url) => /\/api\/(health|instance)$/.test(url))).toBe(true);
    for (const [, args] of control.commands.filter(([, commandArgs]) =>
      commandArgs.includes("up"),
    )) {
      expect(args.slice(-3)).toEqual(["--pull", "never", "--no-build"]);
    }
    // Offline never pulls anything.
    expect(control.commands.filter(([, args]) => args.includes("pull"))).toHaveLength(0);
  });

  it("preloads the cloud metadata guard image the Mend image names, and refuses without it", async () => {
    const guard =
      "busybox:1.37@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e";
    const online = makeRuntime({ guardLabel: guard, missingImages: [guard] });
    expect(await serverCommand(["setup", "--yes"], online.runtime)).toEqual({ _tag: "ok" });
    expect(online.lines).toContain(`Pulling ${guard}`);
    const pull = online.commands.findIndex(
      ([, args]) => args.includes("pull") && args.includes(guard),
    );
    const up = online.commands.findIndex(
      ([, args]) => args.includes("compose") && args.includes("up"),
    );
    expect(pull).toBeGreaterThan(-1);
    expect(pull).toBeLessThan(up);

    const unreachable = makeRuntime({ guardLabel: guard, missingImages: [guard], pullFails: true });
    const failed = await serverCommand(["setup", "--yes"], unreachable.runtime);
    expect(failed).toMatchObject({
      _tag: "error",
      message: expect.stringContaining(`Could not pull ${guard}`),
    });
    expect(
      unreachable.commands.some(([, args]) => args.includes("compose") && args.includes("up")),
    ).toBe(false);

    const assets = temporaryDirectory("assets");
    fs.mkdirSync(assets, { recursive: true });
    fs.writeFileSync(path.join(assets, "compose.v2.yaml"), composeAsset);
    fs.writeFileSync(path.join(assets, "postgres-init.sh"), postgresAsset);
    const offline = makeRuntime({ guardLabel: guard, missingImages: [guard] });
    expect(
      await serverCommand(
        ["setup", "--assets-dir", assets, "--offline", "--version", "0.23.0"],
        offline.runtime,
      ),
    ).toMatchObject({
      _tag: "error",
      message: expect.stringContaining(
        `Preload ${guard}, which refuses the cloud metadata address`,
      ),
    });
    expect(offline.commands.filter(([, args]) => args.includes("pull"))).toHaveLength(0);
  });

  it("refuses a guard label that is not an image reference", async () => {
    const control = makeRuntime({ guardLabel: "--privileged" });
    expect(await serverCommand(["setup", "--yes"], control.runtime)).toMatchObject({
      _tag: "error",
      message: expect.stringContaining("invalid dev.sealant.mend.network-guard-image"),
    });
  });

  it("warns, before starting, when a Docker stop would outlast docker.service's stop timeout, and says nothing when it fits", async () => {
    const info = JSON.stringify({ OperatingSystem: "Ubuntu 24.04.1 LTS", SecurityOptions: [] });
    // A workspace from before sealant bounded its stop timeout, still running on a re-run.
    const old = makeRuntime({ operatingSystem: info });
    expect(
      await serverCommand(["setup", "--yes"], {
        ...old.runtime,
        dockerDaemonFacts: daemonFacts(90, 3600),
      }),
    ).toEqual({ _tag: "ok" });
    const warning = old.lines.findIndex((line) => line.startsWith("A Docker stop waits"));
    expect(old.lines[warning]).toBe(
      "A Docker stop waits up to 3600 s (sealant-run-1's stop timeout), but systemd kills docker.service after 90 s, and Docker's next start waits for what it left running: a restart or upgrade of Docker with a live session leaves Docker down until that workspace ends. To avoid it: stop that session (mend sessions, then mend stop <session>) before you restart or upgrade Docker.",
    );
    expect(warning).toBeLessThan(old.lines.findIndex((line) => line.startsWith("Starting")));
    // A unit too short for the workspaces this starts.
    const short = makeRuntime({ operatingSystem: info });
    expect(
      await serverCommand(["setup", "--yes"], {
        ...short.runtime,
        dockerDaemonFacts: daemonFacts(45),
      }),
    ).toEqual({ _tag: "ok" });
    expect(short.lines.find((line) => line.startsWith("A Docker stop waits"))).toContain(
      "sudo systemctl edit docker.service and set [Service] TimeoutStopSec=95",
    );
    // Ubuntu's stock unit and workspaces with the bounded stop timeout: nothing to say.
    const fits = makeRuntime({ operatingSystem: info });
    expect(
      await serverCommand(["setup", "--yes"], {
        ...fits.runtime,
        dockerDaemonFacts: daemonFacts(90, 60),
      }),
    ).toEqual({ _tag: "ok" });
    expect(fits.lines.some((line) => line.startsWith("A Docker stop waits"))).toBe(false);
    expect(fits.lines.some((line) => line.includes("shutdown-timeout"))).toBe(false);
  });

  it.each([
    ["--offline", "--version", "latest"],
    ["--assets-dir", "/missing"],
    ["--offline", "--version", "0.23.0"],
    ["--registry-port", "5000"],
    ["--port", "2222"],
    ["--ssh-port", "3105"],
  ])("rejects invalid/offline inputs before activation: %j", async (...flags) => {
    const control = makeRuntime();
    expect((await serverCommand(["setup", ...flags], control.runtime))._tag).toBe("error");
    expect(control.fetched).toEqual([]);
    expect(fs.existsSync(path.join(control.runtime.configDir, "active"))).toBe(false);
  });

  it.each([
    { imageVersion: "0.24.0" },
    { imageStatus: 1 },
    { healthBody: '{"status":"ok","version":"0.24.0"}' },
  ])("refuses offline image/readiness mismatches: %j", async (options) => {
    const control = makeRuntime(options);
    const result = await serverCommand(
      [
        "setup",
        "--version",
        "0.23.0",
        "--offline",
        "--assets-dir",
        path.resolve(import.meta.dirname, "../test-fixtures/docker"),
      ],
      control.runtime,
    );
    expect(result._tag).toBe("error");
    // Only the server itself is asked: its health, and whether it has accounts yet.
    expect(control.fetched.every((url) => /\/api\/(health|instance)$/.test(url))).toBe(true);
    expect(control.lines.some((line) => line.includes("is reachable"))).toBe(false);
  });

  it("reports the health wait while it lasts, then fails with the last observation", async () => {
    const control = makeRuntime({ healthStatus: 503, healthBody: "" });
    expect(await serverCommand(["setup", "--yes"], control.runtime)).toMatchObject({
      _tag: "error",
      message: expect.stringContaining("HTTP 503"),
    });
    expect(control.lines.filter((line) => line.startsWith("Waiting for"))).toEqual(
      Array.from({ length: 3 }, () => "Waiting for http://localhost:3105/api/health (HTTP 503)"),
    );
    expect(control.lines.some((line) => line.includes("is reachable at"))).toBe(false);
  });

  it.each([
    "{}",
    "<html>OK</html>",
    "{",
    "null",
    '{"status":"ok","version":"0.99.0"}',
    '{"status":"failed","version":"0.23.0"}',
  ])("rejects false health success: %s", async (healthBody) => {
    const control = makeRuntime({ healthBody });
    expect(await serverCommand(["setup", "--yes"], control.runtime)).toMatchObject({
      _tag: "error",
    });
    expect(control.lines.some((line) => line.includes("is reachable at"))).toBe(false);
  });

  it("uses the daemon-side socket on Linux Docker Desktop, including renamed contexts", async () => {
    const control = makeRuntime({
      operatingSystem: "Docker Desktop",
      inspectedEndpoint: "unix:///home/alice/.docker/desktop/docker.sock",
    });
    expect(
      await serverCommand(["setup", "--yes", "--context", "my-desktop"], control.runtime),
    ).toEqual({
      _tag: "ok",
    });
    expect(
      readEnv(activeFile(control.runtime.configDir, "server.env")).get("DOCKER_SOCKET_PATH"),
    ).toBe("/var/run/docker.sock");
  });
  it("on a host that refuses user namespaces (Ubuntu 24.04) and no one to ask: --allow-userns first, the command as the other way, before anything is pulled, and again last", async () => {
    const control = makeRuntime({ hostKernel: UBUNTU_REFUSES });
    expect(await serverCommand(["setup", "--yes"], control.runtime)).toEqual({ _tag: "ok" });
    expect(privilegedRuns(control)).toEqual([]);
    // The command written by hand has no marker, so mend uninstall would leave it (RC 761).
    const said = control.lines.indexOf(
      `Setup updates this setting only when asked. ${USERNS_RERUN} ${USERNS_FIX}`,
    );
    expect(said).toBeGreaterThan(0);
    expect(control.lines[said - 1]).toBe("Ubuntu blocks Docker workspaces by default.");
    expect(said).toBeLessThan(control.lines.indexOf("Downloading release assets for Mend 0.23.0"));
    expect(control.lines.at(-1)).toBe(USERNS_UNASKED_REMINDER);
    const probe = control.commands.find(([, args]) => args.includes("--entrypoint"));
    expect(probe?.[1].slice(0, 9)).toEqual([
      "--context",
      "default",
      "run",
      "--rm",
      "--network",
      "none",
      "--entrypoint",
      "sh",
      HOST_HELPER_IMAGE,
    ]);
  });

  it("asks before anything is pulled, and on a yes allows them through Docker and observes it", async () => {
    const control = makeRuntime({ hostKernel: UBUNTU_REFUSES, hostKernelAllowed: UBUNTU_ALLOWS });
    const { runtime, prompts } = asking(control, "");
    expect(await serverCommand(["setup", "--exposure", "loopback"], runtime)).toEqual({
      _tag: "ok",
    });
    expect(prompts).toEqual(["Allow Docker workspaces on this server? [Y/n] "]);
    expect(control.lines).toContain(
      "Allowing them updates a system setting on this server so sessions can run Docker inside workspaces. Running mend uninstall reverses it.",
    );
    const allowed = control.lines.indexOf("Docker workspaces are now enabled.");
    expect(allowed).toBeGreaterThan(0);
    expect(allowed).toBeLessThan(
      control.lines.indexOf("Downloading release assets for Mend 0.23.0"),
    );
    expect(privilegedRuns(control).map(([, args]) => args)).toEqual([
      [
        "--context",
        "default",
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
        `file="$1"; value="$2"; shift 2; printf '%s\\n' "$@" > /host/sysctl.d/60-mend-rootless-docker.conf && printf '%s\\n' "$value" > "/host/proc-sys/$file"`,
        "mend-allow-userns",
        "kernel/apparmor_restrict_unprivileged_userns",
        "0",
        "# written by mend server setup; mend uninstall removes it",
        "# previous: kernel.apparmor_restrict_unprivileged_userns = 1",
        "kernel.apparmor_restrict_unprivileged_userns = 0",
      ],
    ]);
    expect(control.lines).not.toContain(USERNS_REMINDER);
  });

  it("on a no, changes nothing on the host and prints the command, then repeats it last", async () => {
    const control = makeRuntime({ hostKernel: UBUNTU_REFUSES });
    const { runtime } = asking(control, "n");
    expect(await serverCommand(["setup", "--exposure", "loopback"], runtime)).toEqual({
      _tag: "ok",
    });
    expect(privilegedRuns(control)).toEqual([]);
    expect(control.lines).toContain(
      `Left as it is (--no-allow-userns or your answer). On the host, run: ${USERNS_FIX}`,
    );
    expect(control.lines.at(-1)).toBe(USERNS_REMINDER);
  });

  it("--allow-userns answers for a script; --no-allow-userns leaves it, and neither is a question", async () => {
    const yes = makeRuntime({ hostKernel: UBUNTU_REFUSES, hostKernelAllowed: UBUNTU_ALLOWS });
    expect(await serverCommand(["setup", "--yes", "--allow-userns"], yes.runtime)).toEqual({
      _tag: "ok",
    });
    expect(privilegedRuns(yes)).toHaveLength(1);
    expect(yes.lines).not.toContain(USERNS_REMINDER);

    const no = makeRuntime({ hostKernel: UBUNTU_REFUSES });
    const { runtime, prompts } = asking(no, "y");
    expect(
      await serverCommand(["setup", "--exposure", "loopback", "--no-allow-userns"], runtime),
    ).toEqual({ _tag: "ok" });
    expect(prompts).toEqual([]);
    expect(privilegedRuns(no)).toEqual([]);
    expect(no.lines.at(-1)).toBe(USERNS_REMINDER);
  });

  it("on a Boat install, neither asks about the host's user namespaces nor says sessions cannot start", async () => {
    // A Boat session runs in a Boat VM that carries its own Docker engine; the host keeps its
    // Docker only for image builds and resources, which need no user namespaces.
    const control = makeRuntime({ hostKernel: UBUNTU_REFUSES });
    const { runtime, prompts } = asking(control, "y");
    const boat = [
      "setup",
      "--exposure",
      "loopback",
      "--session-runtime",
      "boat",
      "--boat-api-key-stdin",
      "--no-boat-resources",
      "--session-endpoint-url",
      "https://mend.example.com:8443",
      "--blob-store-public-url",
      "https://mend.example.com:10000",
    ];
    const withKey: ServerSetupRuntime = {
      ...runtime,
      readStdin: async () => "boat_live_0123456789abcdefABCDEF\n",
    };
    expect(await serverCommand(boat, withKey)).toEqual({ _tag: "ok" });
    // A rerun with no flags keeps Boat, and keeps quiet about the kernel too.
    expect(await serverCommand(["setup", "--exposure", "loopback"], runtime)).toEqual({
      _tag: "ok",
    });
    expect(prompts).toEqual([]);
    expect(privilegedRuns(control)).toEqual([]);
    const said = control.lines.join("\n");
    expect(said).not.toContain("Sessions cannot start on this host yet");
    expect(said).not.toContain(USERNS_REMINDER);
    expect(said).not.toContain(USERNS_UNASKED_REMINDER);
  });

  it.each(["boat", "docker", "both"] as const)(
    "on an install with Boat set up, the guide asks about the host's user namespaces only once Docker sessions are offered: %s",
    async (choice) => {
      const control = makeRuntime({ hostKernel: UBUNTU_REFUSES });
      const withKey: ServerSetupRuntime = {
        ...control.runtime,
        readStdin: async () => "boat_live_0123456789abcdefABCDEF\n",
      };
      // Boat set up, sessions still on Docker: the guide may still move them to Boat.
      expect(
        await serverCommand(
          [
            "setup",
            "--yes",
            "--no-allow-userns",
            "--boat-api-key-stdin",
            "--no-boat-resources",
            "--session-endpoint-url",
            "https://mend.example.com:8443",
            "--blob-store-public-url",
            "https://mend.example.com:10000",
          ],
          withKey,
        ),
      ).toEqual({ _tag: "ok" });
      const transcript: Array<string> = [];
      // change something · where sessions run · Docker, Boat or both · nothing else · apply · (allow?)
      const result = await serverCommand(["setup"], {
        ...control.runtime,
        prompter: scriptedPrompter(
          ["2", "6", { docker: "1", boat: "2", both: "3" }[choice], "n", "", "n"],
          transcript,
        ),
      });
      expect(result).toEqual({ _tag: "ok" });
      expect(control.lines).toContain("Where can sessions run?");
      const asked = transcript.findIndex((line) =>
        line.startsWith("Allow Docker workspaces on this server?"),
      );
      if (choice === "boat") {
        expect(asked).toBe(-1);
        expect(
          readEnv(activeFile(control.runtime.configDir, "server.env")).get("MEND_SESSION_RUNTIME"),
        ).toBe("boat");
        expect(control.lines.slice(-3).join("\n")).not.toContain("No session can start");
      } else {
        if (choice === "both")
          expect(
            readEnv(activeFile(control.runtime.configDir, "server.env")).get(
              "MEND_SESSION_RUNTIMES",
            ),
          ).toBe("docker,boat");
        // Asked once the answers keep sessions on Docker, after the guide's questions.
        expect(asked).toBe(transcript.findIndex((line) => line.startsWith("Apply changes?")) + 1);
        expect(control.lines.at(-1)).toBe(USERNS_REMINDER);
      }
    },
  );

  it("does not try through a rootless daemon, and says the command when the helper fails", async () => {
    const rootless = makeRuntime({
      hostKernel: UBUNTU_REFUSES,
      securityOptions: '["name=seccomp,profile=builtin","name=rootless","name=cgroupns"]',
    });
    expect(await serverCommand(["setup", "--yes", "--allow-userns"], rootless.runtime)).toEqual({
      _tag: "ok",
    });
    expect(privilegedRuns(rootless)).toEqual([]);
    expect(rootless.lines).toContain(
      `Docker here runs rootless, so setup cannot update this setting automatically. On the host, run: ${USERNS_FIX}`,
    );

    const failed = makeRuntime({ hostKernel: UBUNTU_REFUSES, allowStatus: 1 });
    expect(await serverCommand(["setup", "--yes", "--allow-userns"], failed.runtime)).toEqual({
      _tag: "ok",
    });
    expect(failed.lines).toContain(
      `Setup could not apply it through Docker (permission denied). On the host, run: ${USERNS_FIX}`,
    );
    expect(failed.lines.at(-1)).toBe(USERNS_REMINDER);
  });

  it("a host flag alone is not an answer to how Mend is reached", async () => {
    const control = makeRuntime({ hostKernel: UBUNTU_REFUSES });
    expect(await serverCommand(["setup", "--allow-userns"], control.runtime)).toMatchObject({
      _tag: "error",
      message: expect.stringContaining("No terminal to ask on, and no flag says how"),
    });
    expect(privilegedRuns(control)).toEqual([]);
  });

  it("says nothing about user namespaces on a host that allows them", async () => {
    const control = makeRuntime({ hostKernel: "-|-|-|" });
    expect(await serverCommand(["setup", "--yes"], control.runtime)).toEqual({ _tag: "ok" });
    expect(control.lines.some((line) => line.includes("user namespaces"))).toBe(false);
  });

  it("creates a pinned localhost installation and starts compose through the selected context", async () => {
    const control = makeRuntime();

    const result = await serverCommand(["setup", "--yes"], control.runtime);

    expect(result).toEqual({ _tag: "ok" });
    expect(control.randomSizes).toEqual([256]);
    expect(modeOf(control.runtime.configDir)).toBe(0o700);
    expect(modeOf(activeDirectory(control.runtime.configDir))).toBe(0o700);
    expect(modeOf(activeFile(control.runtime.configDir, "server.json"))).toBe(0o600);
    expect(modeOf(activeFile(control.runtime.configDir, "server.env"))).toBe(0o600);
    expect(modeOf(activeFile(control.runtime.configDir, "postgres-init.sh"))).toBe(0o755);
    expect(
      JSON.parse(fs.readFileSync(activeFile(control.runtime.configDir, "server.json"), "utf8")),
    ).toMatchObject({
      serverVersion: "0.23.0",
      dockerContext: "default",
      dockerSocket: "/var/run/docker.sock",
      bind: "127.0.0.1",
      appUrl: "http://localhost:3105",
      allowedOrigins: [],
      appPort: 3105,
      sshPort: 2222,
    });
    const env = readEnv(activeFile(control.runtime.configDir, "server.env"));
    expect(env.get("MEND_IMAGE_REPOSITORY")).toBe("ghcr.io/sealant-sh/mend");
    expect(env.get("MEND_VERSION")).toBe("0.23.0");
    expect(env.get("MEND_STORE_VOLUME_NAME")).toBe("mend-store");
    expect(env.get("DOCKER_SOCKET_PATH")).toBe("/var/run/docker.sock");
    expect(env.get("MEND_ALLOWED_ORIGINS")).toBe("[]");
    expect([...env.keys()].toSorted()).toEqual(
      [
        "APP_URL",
        "BETTER_AUTH_SECRET",
        "DOCKER_SOCKET_PATH",
        "MEND_ALLOWED_ORIGINS",
        "MEND_BIND_HOST",
        "MEND_CAPTURE_REQUIRE_SIZES",
        "MEND_CONTROL_VOLUME_NAME",
        "MEND_DB_PASSWORD",
        "MEND_DOCKER_MIRROR_MAX_SIZE",
        "MEND_GARAGE_ADMIN_TOKEN",
        "MEND_GARAGE_KEY_ID",
        "MEND_GARAGE_KEY_SECRET",
        "MEND_GARAGE_RPC_SECRET",
        "MEND_GARAGE_VOLUME_NAME",
        "MEND_IMAGE_REPOSITORY",
        "MEND_NPM_MIRROR_MAX_SIZE",
        "MEND_PORT",
        "MEND_POSTGRES_ADMIN_PASSWORD",
        "MEND_SSH_PORT",
        "MEND_STORE_VOLUME_NAME",
        "MEND_TENANCY",
        "MEND_VERSION",
        "SEALANT_CREDENTIALS_KEY",
        "SEALANT_DB_PASSWORD",
        "SEALANT_SERVICE_KEY",
        "SEALANT_SSH_HOST",
        "WORKSPACE_SSH_GATEWAY_TOKEN",
      ].toSorted(),
    );
    expect(env.get("MEND_NPM_MIRROR_MAX_SIZE")).toBe("10g");
    // A fresh install serves several organizations, and leaves the source policy at operator.
    expect(env.get("MEND_TENANCY")).toBe("multi");
    expect(env.get("MEND_CAPTURE_REQUIRE_SIZES")).toBe("true");
    expect(env.has("MEND_SOURCE_POLICY")).toBe(false);
    expect(
      JSON.parse(fs.readFileSync(activeFile(control.runtime.configDir, "server.json"), "utf8"))
        .mirrors,
    ).toEqual({ npm: { maxSize: "10g" }, docker: { maxSize: "20g" } });
    expect(modeOf(activeFile(control.runtime.configDir, "npm-mirror.conf"))).toBe(0o644);
    expect(
      fs.readFileSync(activeFile(control.runtime.configDir, "compose.yaml"), "utf8"),
    ).toContain("mend-postgres");
    // Each slow phase announces itself before it starts, so a long pull or wait never looks like a hang.
    expect(control.lines).toEqual([
      'Using Docker context "default" (unix:///var/run/docker.sock)',
      "Downloading release assets for Mend 0.23.0",
      "Starting Mend 0.23.0 containers; Docker waits up to 120s for them to report healthy",
      "Capture store bucket mend is laid out in Garage",
      "Mend 0.23.0 is reachable at http://localhost:3105",
      "The npm mirror runs on this install. New sessions install npm packages through it, capped at 10g.",
      "The Docker mirror runs on this install. New sessions' Docker daemons pull Docker Hub images through it (mend-docker-mirror).",
      "Open http://localhost:3105, create the first account, then run: mend login --url http://localhost:3105",
    ]);

    const up = control.commands.find(([, args]) => args.includes("up"));
    expect(up?.[1]).toEqual([
      "--context",
      "default",
      "compose",
      "--project-name",
      "mend",
      "--project-directory",
      activeDirectory(control.runtime.configDir),
      "--env-file",
      activeFile(control.runtime.configDir, "server.env"),
      "-f",
      activeFile(control.runtime.configDir, "compose.yaml"),
      "-f",
      activeFile(control.runtime.configDir, "compose.posture.yaml"),
      "-f",
      activeFile(control.runtime.configDir, "compose.mirrors.yaml"),
      "up",
      "-d",
      "--wait",
      "--wait-timeout",
      "120",
      "--pull",
      "never",
      "--no-build",
    ]);
    expect(up?.[1]).not.toContain("down");
    expect(control.commands.some(([, args]) => args[0] === "context" && args[1] === "use")).toBe(
      false,
    );
  });

  it("preserves the server pin, context, ports, assets, and secrets on a rerun", async () => {
    const configDir = temporaryDirectory("rerun");
    const first = makeRuntime({ configDir });
    expect(
      await serverCommand(["setup", "--port", "4111", "--ssh-port", "2333"], first.runtime),
    ).toEqual({
      _tag: "ok",
    });
    const generationBefore = activeDirectory(configDir);
    const envBefore = fs.readFileSync(activeFile(configDir, "server.env"), "utf8");
    const identityBefore = fs.readFileSync(path.join(configDir, "identity.env"), "utf8");

    const second = makeRuntime({
      configDir,
      daemon: first.daemon,
      contextList: `${JSON.stringify({ Name: "other", DockerEndpoint: "unix:///tmp/other.sock", Current: true })}\n`,
      inspectedEndpoint: "unix:///var/run/docker.sock",
    });
    expect(await serverCommand(["setup", "--yes"], second.runtime)).toEqual({ _tag: "ok" });

    expect(second.randomSizes).toEqual([]);
    expect(second.fetched.filter((url) => !/\/api\/(health|instance)$/.test(url))).toEqual([]);
    expect(activeDirectory(configDir)).toBe(generationBefore);
    expect(fs.readdirSync(path.join(configDir, "generations"))).toHaveLength(1);
    expect(fs.readFileSync(activeFile(configDir, "server.env"), "utf8")).toBe(envBefore);
    expect(fs.readFileSync(path.join(configDir, "identity.env"), "utf8")).toBe(identityBefore);
    expect(JSON.parse(fs.readFileSync(activeFile(configDir, "server.json"), "utf8"))).toMatchObject(
      {
        serverVersion: "0.23.0",
        dockerContext: "default",
        appUrl: "http://localhost:4111",
        appPort: 4111,
        sshPort: 2333,
      },
    );
    expect(second.commands[0]?.[1]).toContain("inspect");
    expect(
      second.commands.some(([, args]) => args.includes("context") && args.includes("ls")),
    ).toBe(false);
  });

  it("directs changed setup pins to upgrade without changing the installation", async () => {
    const configDir = temporaryDirectory("upgrade");
    const first = makeRuntime({ configDir });
    expect(await serverCommand(["setup", "--yes"], first.runtime)).toEqual({ _tag: "ok" });
    const secrets = readEnv(activeFile(configDir, "server.env"));
    const previous = activeDirectory(configDir);

    const identity = fs.readFileSync(path.join(configDir, "identity.env"), "utf8");
    const upgraded = makeRuntime({
      configDir,
      daemon: first.daemon,
      healthBody: '{"status":"ok","version":"0.24.0"}',
    });
    expect(await serverCommand(["setup", "--version", "latest"], upgraded.runtime)).toMatchObject({
      _tag: "error",
      message: expect.stringContaining("mend server upgrade --version latest"),
    });
    const next = readEnv(activeFile(configDir, "server.env"));
    expect(activeDirectory(configDir)).toBe(previous);
    expect(readEnv(path.join(previous, "server.env"))).toEqual(secrets);

    expect(next.get("MEND_VERSION")).toBe("0.23.0");
    expect(next.get("MEND_IMAGE_REPOSITORY")).toBe("ghcr.io/sealant-sh/mend");
    expect(next.get("SEALANT_SERVICE_KEY")).toBe(secrets.get("SEALANT_SERVICE_KEY"));
    expect(next.get("SEALANT_DB_PASSWORD")).toBe(secrets.get("SEALANT_DB_PASSWORD"));
    expect(upgraded.randomSizes).toEqual([]);
    expect(fs.readFileSync(path.join(configDir, "identity.env"), "utf8")).toBe(identity);
    expect(upgraded.fetched).toEqual([]);
    expect(upgraded.commands).toEqual([]);
    expect([...next.keys()].some((key) => key.includes("SEALANT_VERSION"))).toBe(false);
  });

  it("a re-run on an install with accounts never says to create the first account", async () => {
    const configDir = temporaryDirectory("accounts");
    const first = makeRuntime({
      configDir,
      instanceBody: '{"users":"none","registration":"open"}',
    });
    expect(await serverCommand(["setup", "--yes"], first.runtime)).toEqual({ _tag: "ok" });
    expect(first.lines.at(-1)).toBe(
      "Open http://localhost:3105, create the first account, then run: mend login --url http://localhost:3105",
    );

    const some = '{"users":"some","registration":"closed"}';
    const signedOut = makeRuntime({ configDir, daemon: first.daemon, instanceBody: some });
    expect(await serverCommand(["setup", "--yes"], signedOut.runtime)).toEqual({ _tag: "ok" });
    expect(signedOut.lines.some((line) => line.includes("first account"))).toBe(false);
    expect(signedOut.lines.at(-1)).toBe(
      "Open http://localhost:3105 to sign in. To sign in this machine's CLI, run: mend login --url http://localhost:3105",
    );

    const signedIn = makeRuntime({ configDir, daemon: first.daemon, instanceBody: some });
    expect(
      await serverCommand(["setup", "--yes"], {
        ...signedIn.runtime,
        savedCliLogin: () => ({ url: "http://localhost:3105", signedIn: true }),
      }),
    ).toEqual({ _tag: "ok" });
    expect(signedIn.lines.some((line) => line.includes("first account"))).toBe(false);
    expect(signedIn.lines.some((line) => line.includes("mend login"))).toBe(false);
  });

  it("a changed URL moves this machine's CLI on a yes, keeping its sign-in, and tells everyone else", async () => {
    const configDir = temporaryDirectory("url-change");
    const first = makeRuntime({ configDir });
    expect(await serverCommand(["setup", "--yes"], first.runtime)).toEqual({ _tag: "ok" });

    const moved = makeRuntime({
      configDir,
      daemon: first.daemon,
      instanceBody: '{"users":"some","registration":"closed"}',
      unreachable: ["http://localhost:3105"],
    });
    const repointed: Array<string> = [];
    const prompts: Array<string> = [];
    expect(
      await serverCommand(["setup", "--bind", "10.0.0.52", "--url", "http://10.0.0.52:3105"], {
        ...moved.runtime,
        savedCliLogin: () => ({ url: "http://localhost:3105", signedIn: true }),
        repointCliLogin: (_dir, url) => repointed.push(url),
        prompter: async (prompt) => {
          prompts.push(prompt);
          return "";
        },
      }),
    ).toEqual({ _tag: "ok" });
    expect(prompts).toEqual([
      "This machine's CLI is signed in at http://localhost:3105, which no longer answers. Point it at http://10.0.0.52:3105? Its sign-in carries over. [Y/n] ",
    ]);
    expect(repointed).toEqual(["http://10.0.0.52:3105"]);
    expect(moved.lines).toContain(
      "Mend's URL changed from http://localhost:3105 to http://10.0.0.52:3105. Browsers open http://10.0.0.52:3105. A CLI signed in at the old URL (another account on this machine, another machine) signs in again with mend login --url http://10.0.0.52:3105, which asks for a new browser authorization.",
    );
    expect(moved.lines.at(-1)).toBe(
      "This machine's CLI now points at http://10.0.0.52:3105; its sign-in carried over.",
    );

    // No one to ask and no --yes: the command, not a silent change.
    const unasked = makeRuntime({
      configDir,
      daemon: first.daemon,
      instanceBody: '{"users":"some","registration":"closed"}',
      unreachable: ["http://10.0.0.52:3105/api/health"],
    });
    const untouched: Array<string> = [];
    expect(
      await serverCommand(["setup", "--bind", "127.0.0.1", "--url", "http://localhost:3105"], {
        ...unasked.runtime,
        savedCliLogin: () => ({ url: "http://10.0.0.52:3105", signedIn: true }),
        repointCliLogin: (_dir, url) => untouched.push(url),
      }),
    ).toEqual({ _tag: "ok" });
    expect(untouched).toEqual([]);
    expect(unasked.lines).toContain(
      "This machine's CLI still points at http://10.0.0.52:3105, which no longer answers. Move it with: mend login --url http://localhost:3105",
    );
  });

  it("requires explicit, matching non-local bind and URL settings", async () => {
    const missingUrl = makeRuntime();
    const missingResult = await serverCommand(["setup", "--bind", "0.0.0.0"], missingUrl.runtime);
    expect(missingResult).toMatchObject({ _tag: "error" });
    if (missingResult._tag === "error") expect(missingResult.message).toContain("explicit --url");
    expect(fs.existsSync(path.join(missingUrl.runtime.configDir, "active"))).toBe(false);

    const mismatched = makeRuntime();
    const mismatchResult = await serverCommand(
      ["setup", "--bind", "0.0.0.0", "--url", "http://localhost:3105"],
      mismatched.runtime,
    );
    expect(mismatchResult).toMatchObject({ _tag: "error" });
    if (mismatchResult._tag === "error")
      expect(mismatchResult.message).toBe(
        "--bind 0.0.0.0 publishes Mend beyond this machine, and --url http://localhost:3105 reaches it on this machine alone. Give --url the origin people reach Mend at.",
      );

    const exposed = makeRuntime();
    expect(
      await serverCommand(
        [
          "setup",
          "--bind",
          "0.0.0.0",
          "--url",
          "http://100.70.80.90:3105",
          "--origin",
          "https://mend.example.test",
        ],
        exposed.runtime,
      ),
    ).toEqual({ _tag: "ok" });
    const env = readEnv(activeFile(exposed.runtime.configDir, "server.env"));
    expect(env.get("MEND_ALLOWED_ORIGINS")).toBe('["https://mend.example.test"]');
  });

  it("takes HTTPS this machine runs in front of a loopback bind, on a fresh install too", async () => {
    const control = makeRuntime();
    expect(
      await serverCommand(
        ["setup", "--bind", "127.0.0.1", "--url", "https://mend.example.test"],
        control.runtime,
      ),
    ).toEqual({ _tag: "ok" });
    const env = readEnv(activeFile(control.runtime.configDir, "server.env"));
    expect(env.get("APP_URL")).toBe("https://mend.example.test");
    expect(env.get("MEND_BIND_HOST")).toBe("127.0.0.1");
    expect(control.lines).toContain(
      "Until that first account exists, anyone who reaches https://mend.example.test can create it, so it is worth doing that soon.",
    );
    expect(
      control.lines.some((line) =>
        line.endsWith(
          "answers at http://127.0.0.1:3105 on this machine · people reach it at https://mend.example.test through the HTTPS in front of it",
        ),
      ),
    ).toBe(true);
    expect(control.fetched.some((url) => url.startsWith("https://mend.example.test"))).toBe(false);
  });

  it("a public address on an existing install is said as observed beside the declared exposure, and nothing on a private one", async () => {
    const configDir = temporaryDirectory("public-bind");
    const first = makeRuntime({ configDir });
    expect(
      await serverCommand(
        ["setup", "--bind", "10.0.0.4", "--url", "http://10.0.0.4:3105"],
        first.runtime,
      ),
    ).toEqual({ _tag: "ok" });
    expect(first.lines.some((line) => line.includes("a public address"))).toBe(false);

    const second = makeRuntime({ configDir, daemon: first.daemon });
    expect(
      await serverCommand(
        ["setup", "--bind", "203.0.113.5", "--url", "http://203.0.113.5:3105"],
        second.runtime,
      ),
    ).toEqual({ _tag: "ok" });
    expect(second.lines).toContain(
      "Observed: Mend's port is published on 203.0.113.5:3105, a public address; the exposure is declared private (unset), so the public exposure gate is not evaluated.",
    );
    expect(second.lines).toContain(
      "Observed: workspace SSH is published on 203.0.113.5:2222, a public address; the exposure is declared private (unset).",
    );
  });

  it("moves a saved non-local URL to the port --port publishes, and keeps one on another port", async () => {
    const configDir = temporaryDirectory("port-move");
    expect(
      await serverCommand(
        ["setup", "--bind", "0.0.0.0", "--url", "http://mend-mini.local:3105"],
        makeRuntime({ configDir }).runtime,
      ),
    ).toEqual({ _tag: "ok" });
    expect(
      await serverCommand(["setup", "--port", "3205"], makeRuntime({ configDir }).runtime),
    ).toEqual({ _tag: "ok" });
    const moved = readEnv(activeFile(configDir, "server.env"));
    expect(moved.get("APP_URL")).toBe("http://mend-mini.local:3205");
    expect(moved.get("MEND_PORT")).toBe("3205");

    // A URL on a port setup does not publish (a forward in front of it) is the operator's own.
    const forwarded = temporaryDirectory("port-forwarded");
    expect(
      await serverCommand(
        ["setup", "--bind", "0.0.0.0", "--url", "http://mend-mini.local:8080"],
        makeRuntime({ configDir: forwarded }).runtime,
      ),
    ).toEqual({ _tag: "ok" });
    expect(
      await serverCommand(
        ["setup", "--port", "3206"],
        makeRuntime({ configDir: forwarded }).runtime,
      ),
    ).toEqual({ _tag: "ok" });
    expect(readEnv(activeFile(forwarded, "server.env")).get("APP_URL")).toBe(
      "http://mend-mini.local:8080",
    );

    // An https origin is an endpoint in front of Mend (a TLS terminator of the operator's own),
    // which --port does not move: not when it names the old port, not when its port is implicit.
    const cases: ReadonlyArray<readonly [ReadonlyArray<string>, string]> = [
      [["--port", "3105", "--url", "https://mini.example:3105"], "https://mini.example:3105"],
      [["--port", "443", "--url", "https://mini.example"], "https://mini.example"],
      [["--port", "80", "--url", "http://mini.example"], "http://mini.example"],
    ];
    for (const [first, kept] of cases) {
      const directory = temporaryDirectory("port-kept");
      expect(
        await serverCommand(
          ["setup", "--bind", "0.0.0.0", ...first],
          makeRuntime({ configDir: directory }).runtime,
        ),
      ).toEqual({ _tag: "ok" });
      expect(
        await serverCommand(
          ["setup", "--port", "3205"],
          makeRuntime({ configDir: directory }).runtime,
        ),
      ).toEqual({ _tag: "ok" });
      const env = readEnv(activeFile(directory, "server.env"));
      expect(env.get("APP_URL")).toBe(kept);
      expect(env.get("MEND_PORT")).toBe("3205");
    }
  });

  it("publishes workspace SSH with --ssh-bind while an edge keeps the web port on loopback", async () => {
    const configDir = temporaryDirectory("ssh-bind");
    expect(await serverCommand(["setup", "--yes"], makeRuntime({ configDir }).runtime)).toEqual({
      _tag: "ok",
    });
    const withSsh = makeRuntime({ configDir });
    expect(
      await serverCommand(
        ["setup", "--edge", "mend.example.test", "--ssh-bind", "0.0.0.0"],
        withSsh.runtime,
      ),
    ).toEqual({ _tag: "ok" });
    expect(
      withSsh.lines.some((line) => line.endsWith("Workspace SSH is published on 0.0.0.0:2222.")),
    ).toBe(true);
    const env = readEnv(activeFile(configDir, "server.env"));
    expect(env.get("MEND_BIND_HOST")).toBe("127.0.0.1");
    expect(env.get("MEND_SSH_BIND_HOST")).toBe("0.0.0.0");
    expect(JSON.parse(fs.readFileSync(activeFile(configDir, "server.json"), "utf8"))).toMatchObject(
      { bind: "127.0.0.1", sshBind: "0.0.0.0", edgeHost: "mend.example.test" },
    );
    // The compose asset publishes 2222 on it, and 3105 on --bind.
    const compose = fs.readFileSync(activeFile(configDir, "compose.yaml"), "utf8");
    expect(compose).toContain('"${MEND_BIND_HOST:-127.0.0.1}:${MEND_PORT:-3105}:3105"');
    expect(compose).toContain(
      '"${MEND_SSH_BIND_HOST:-${MEND_BIND_HOST:-127.0.0.1}}:${MEND_SSH_PORT:-2222}:2222"',
    );

    // Kept across a rerun; the --bind address takes it away.
    expect(await serverCommand(["setup", "--yes"], makeRuntime({ configDir }).runtime)).toEqual({
      _tag: "ok",
    });
    expect(readEnv(activeFile(configDir, "server.env")).get("MEND_SSH_BIND_HOST")).toBe("0.0.0.0");
    expect(
      await serverCommand(["setup", "--ssh-bind", "127.0.0.1"], makeRuntime({ configDir }).runtime),
    ).toEqual({ _tag: "ok" });
    expect(readEnv(activeFile(configDir, "server.env")).has("MEND_SSH_BIND_HOST")).toBe(false);
    expect(
      JSON.parse(fs.readFileSync(activeFile(configDir, "server.json"), "utf8")),
    ).not.toHaveProperty("sshBind");

    const refusals: ReadonlyArray<readonly [ReadonlyArray<string>, string]> = [
      [["--ssh-bind", "mend-mini.local"], "literal IPv4 or IPv6"],
      [["--exposure", "loopback", "--ssh-bind", "0.0.0.0"], "non-loopback --ssh-bind"],
    ];
    for (const [args, message] of refusals) {
      const refused = makeRuntime();
      const result = await serverCommand(["setup", ...args], refused.runtime);
      expect(result).toMatchObject({ _tag: "error", message: expect.stringContaining(message) });
      expect(fs.existsSync(path.join(refused.runtime.configDir, "active"))).toBe(false);
    }
  });

  it("hands workspace SSH published beside a public edge to the exposure gate, and starts public only once it is declared", async () => {
    const configDir = temporaryDirectory("ssh-gate");
    expect(await serverCommand(["setup", "--yes"], makeRuntime({ configDir }).runtime)).toEqual({
      _tag: "ok",
    });
    // Public, with SSH on every interface beside the edge, and nobody stated who reaches it.
    const undeclared = makeRuntime({ configDir });
    const refused = await serverCommand(
      ["setup", "--edge", "mend.example.test", "--exposure", "public", "--ssh-bind", "0.0.0.0"],
      undeclared.runtime,
    );
    expect(refused).toMatchObject({
      _tag: "error",
      message: expect.stringContaining("add --declare workspace-ssh"),
    });
    expect(undeclared.commands.some(([, args]) => args.includes("up"))).toBe(false);

    // Declared: the statement and where SSH is published both reach the mend container.
    const declared = makeRuntime({ configDir });
    const probed: Array<string> = [];
    expect(
      await serverCommand(
        [
          "setup",
          "--edge",
          "mend.example.test",
          "--exposure",
          "public",
          "--ssh-bind",
          "0.0.0.0",
          "--declare",
          "workspace-ssh",
          "--declare",
          "core-private",
        ],
        {
          ...declared.runtime,
          probeSsh: async (bind, port) => {
            probed.push(`${bind}:${port}`);
            return [
              { address: "192.168.1.20", banner: "SSH-2.0-sealant-gateway" },
              { address: "100.64.0.7", banner: null },
            ];
          },
        },
      ),
    ).toEqual({ _tag: "ok" });
    const env = readEnv(activeFile(configDir, "server.env"));
    expect(env.get("MEND_SSH_PUBLISHED")).toBe("0.0.0.0:2222");
    expect(env.get("MEND_EXPOSURE_DECLARED")).toBe("workspace-ssh,core-private");
    const overlay = fs.readFileSync(activeFile(configDir, "compose.posture.yaml"), "utf8");
    expect(overlay).toContain("MEND_SSH_PUBLISHED: ${MEND_SSH_PUBLISHED:?");
    expect(overlay).toContain("MEND_EXPOSURE_DECLARED: ${MEND_EXPOSURE_DECLARED:?");
    expect(JSON.parse(fs.readFileSync(activeFile(configDir, "server.json"), "utf8"))).toMatchObject(
      { sshBind: "0.0.0.0", declared: ["workspace-ssh", "core-private"] },
    );
    // What this machine observed, and only that: never a verdict about who else reaches it.
    expect(probed).toEqual(["0.0.0.0:2222"]);
    expect(declared.lines).toContain(
      "Workspace SSH is published on 0.0.0.0:2222. From this machine: 192.168.1.20:2222 answers (SSH-2.0-sealant-gateway), 100.64.0.7:2222 did not answer. Who else reaches it is up to the network and its firewall; mend operator exposure reports it as workspace-ssh.",
    );
    for (const line of declared.lines) expect(line).not.toMatch(/\bsafe\b|gate passed/i);

    // Kept across a rerun; taking the declaration away while SSH stays published is refused again.
    expect(await serverCommand(["setup", "--yes"], makeRuntime({ configDir }).runtime)).toEqual({
      _tag: "ok",
    });
    expect(readEnv(activeFile(configDir, "server.env")).get("MEND_EXPOSURE_DECLARED")).toBe(
      "workspace-ssh,core-private",
    );
    expect(
      await serverCommand(["setup", "--declare", "none"], makeRuntime({ configDir }).runtime),
    ).toMatchObject({ _tag: "error", message: expect.stringContaining("--declare workspace-ssh") });
    // SSH back on loopback: nothing to declare, and none of it in the environment.
    expect(
      await serverCommand(
        ["setup", "--ssh-bind", "127.0.0.1", "--declare", "none"],
        makeRuntime({ configDir }).runtime,
      ),
    ).toEqual({ _tag: "ok" });
    const after = readEnv(activeFile(configDir, "server.env"));
    expect(after.has("MEND_SSH_PUBLISHED")).toBe(false);
    expect(after.has("MEND_EXPOSURE_DECLARED")).toBe(false);

    const invalid = makeRuntime();
    expect(await serverCommand(["setup", "--declare", "budgets"], invalid.runtime)).toMatchObject({
      _tag: "error",
      message: expect.stringContaining(
        "--declare takes core-private, edge-tls, workspace-ssh, t3code-gateway, preview-gateway or none",
      ),
    });
  });

  it("keeps the edge, public exposure, --ssh-bind, every --declare and the t3code gateway together (mend#620 and #644/#645)", async () => {
    const configDir = temporaryDirectory("ssh-gate-gateway");
    expect(await serverCommand(["setup", "--yes"], makeRuntime({ configDir }).runtime)).toEqual({
      _tag: "ok",
    });
    const both = makeRuntime({ configDir, gatewayLabel: "1" });
    expect(
      await serverCommand(
        [
          "setup",
          "--edge",
          "mend.example.test",
          "--exposure",
          "public",
          "--ssh-bind",
          "0.0.0.0",
          "--t3-gateway",
          "--declare",
          "workspace-ssh",
          "--declare",
          "core-private",
          "--declare",
          "t3code-gateway",
        ],
        { ...both.runtime, probeSsh: async () => [] },
      ),
    ).toEqual({ _tag: "ok" });
    const env = readEnv(activeFile(configDir, "server.env"));
    expect(env.get("MEND_SSH_PUBLISHED")).toBe("0.0.0.0:2222");
    expect(env.get("MEND_EXPOSURE_DECLARED")).toBe("workspace-ssh,core-private,t3code-gateway");
    expect(env.get("MEND_T3_GATEWAY_PORT")).toBe("3120");
    expect(JSON.parse(fs.readFileSync(activeFile(configDir, "server.json"), "utf8"))).toMatchObject(
      {
        sshBind: "0.0.0.0",
        declared: ["workspace-ssh", "core-private", "t3code-gateway"],
        t3GatewayPort: 3120,
        edgeHost: "mend.example.test",
      },
    );
    const up = both.commands.find(([, args]) => args.includes("up"))?.[1] ?? [];
    for (const overlay of ["compose.edge.yaml", "compose.posture.yaml", "compose.t3.yaml"]) {
      expect(up.some((arg) => arg.endsWith(overlay))).toBe(true);
    }
    // A rerun keeps all of it: the generation reads back as written.
    expect(
      await serverCommand(
        ["setup", "--yes"],
        makeRuntime({ configDir, gatewayLabel: "1" }).runtime,
      ),
    ).toEqual({ _tag: "ok" });
    expect(readEnv(activeFile(configDir, "server.env")).get("MEND_EXPOSURE_DECLARED")).toBe(
      "workspace-ssh,core-private,t3code-gateway",
    );

    // The gateway off: SSH stays published, and every declaration stays.
    expect(
      await serverCommand(["setup", "--no-t3-gateway"], {
        ...makeRuntime({ configDir }).runtime,
        probeSsh: async () => [],
      }),
    ).toEqual({ _tag: "ok" });
    const off = readEnv(activeFile(configDir, "server.env"));
    expect(off.get("MEND_SSH_PUBLISHED")).toBe("0.0.0.0:2222");
    expect(off.get("MEND_EXPOSURE_DECLARED")).toBe("workspace-ssh,core-private,t3code-gateway");
    expect(off.has("MEND_T3_GATEWAY_PORT")).toBe(false);
    expect(fs.existsSync(activeFile(configDir, "compose.t3.yaml"))).toBe(false);
    expect(fs.existsSync(activeFile(configDir, "compose.posture.yaml"))).toBe(true);

    // The gateway on again and SSH back on loopback: the gateway's overlay stays, SSH's goes.
    expect(
      await serverCommand(
        ["setup", "--t3-gateway", "--ssh-bind", "127.0.0.1"],
        makeRuntime({ configDir, gatewayLabel: "1" }).runtime,
      ),
    ).toEqual({ _tag: "ok" });
    const back = readEnv(activeFile(configDir, "server.env"));
    expect(back.has("MEND_SSH_PUBLISHED")).toBe(false);
    expect(back.get("MEND_T3_GATEWAY_PORT")).toBe("3120");
    // Behind the edge the gateway's port stays on loopback, as Mend's own does.
    expect(back.get("MEND_T3_GATEWAY_BIND_HOST")).toBe("127.0.0.1");
    expect(back.get("MEND_T3_GATEWAY_PUBLISHED")).toBe("127.0.0.1:3120");
    // On loopback, SSH is not published apart: mend#620 keeps no override for it.
    const config = JSON.parse(fs.readFileSync(activeFile(configDir, "server.json"), "utf8"));
    expect(config).toMatchObject({ t3GatewayPort: 3120 });
    expect(config).not.toHaveProperty("sshBind");
  });

  it("reads an SSH banner, and settles on silence, a clean close before any bytes, and a refusal", async () => {
    const banner = await listen((socket) => socket.end("SSH-2.0-sealant-gateway\r\n"));
    const silent = await listen(() => undefined);
    // The reviewer's case: accept, then FIN before any bytes (a gateway restarting).
    const closing = await listen((socket) => socket.end());
    try {
      expect(await sshBannerAt("127.0.0.1", banner.port, 2_000)).toBe("SSH-2.0-sealant-gateway");
      const started = Date.now();
      expect(await sshBannerAt("127.0.0.1", silent.port, 300)).toBeNull();
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(await sshBannerAt("127.0.0.1", closing.port, 5_000)).toBeNull();
    } finally {
      await Promise.all([banner.close(), silent.close(), closing.close()]);
    }
    // Nothing listening: refused at once.
    expect(await sshBannerAt("127.0.0.1", banner.port, 2_000)).toBeNull();
  });

  it("finishes setup when its look at workspace SSH never answers", async () => {
    const configDir = temporaryDirectory("ssh-probe-bound");
    expect(await serverCommand(["setup", "--yes"], makeRuntime({ configDir }).runtime)).toEqual({
      _tag: "ok",
    });
    const control = makeRuntime({ configDir });
    expect(
      await serverCommand(["setup", "--edge", "mend.example.test", "--ssh-bind", "0.0.0.0"], {
        ...control.runtime,
        probeSsh: () => new Promise(() => undefined),
        sshProbeBoundMs: 50,
      }),
    ).toEqual({ _tag: "ok" });
    expect(control.lines).toContain(
      "Workspace SSH is published on 0.0.0.0:2222. This machine's look at it did not finish within 0.05 s. Who reaches it is up to the network and its firewall; mend operator exposure reports it as workspace-ssh.",
    );
  });

  it("refuses --ssh-bind with a release whose compose publishes SSH on --bind only", async () => {
    const assets = temporaryDirectory("ssh-bind-old-assets");
    fs.mkdirSync(assets, { recursive: true });
    fs.writeFileSync(
      path.join(assets, "compose.v2.yaml"),
      composeAsset.replace(
        "${MEND_SSH_BIND_HOST:-${MEND_BIND_HOST:-127.0.0.1}}",
        "${MEND_BIND_HOST:-127.0.0.1}",
      ),
    );
    fs.writeFileSync(path.join(assets, "postgres-init.sh"), postgresAsset);
    const control = makeRuntime();
    const result = await serverCommand(
      ["setup", "--version", "0.23.0", "--assets-dir", assets, "--ssh-bind", "0.0.0.0"],
      control.runtime,
    );
    expect(result).toMatchObject({
      _tag: "error",
      message: expect.stringContaining("cannot honour --ssh-bind 0.0.0.0"),
    });
    expect(fs.existsSync(path.join(control.runtime.configDir, "active"))).toBe(false);
  });

  it("rejects invalid origins and corrupt or truncated persisted state", async () => {
    const invalid = makeRuntime();
    const invalidResult = await serverCommand(
      ["setup", "--origin", "https://example.test/path"],
      invalid.runtime,
    );
    expect(invalidResult).toMatchObject({ _tag: "error" });
    if (invalidResult._tag === "error")
      expect(invalidResult.message).toContain("no credentials, path");
    expect(fs.existsSync(path.join(invalid.runtime.configDir, "active"))).toBe(false);

    const configDir = temporaryDirectory("corrupt");
    expect(await serverCommand(["setup", "--yes"], makeRuntime({ configDir }).runtime)).toEqual({
      _tag: "ok",
    });
    fs.writeFileSync(activeFile(configDir, "server.json"), '{"schemaVersion":');
    const corrupt = makeRuntime({ configDir });
    const corruptResult = await serverCommand(["setup", "--yes"], corrupt.runtime);
    expect(corruptResult).toMatchObject({ _tag: "error" });
    if (corruptResult._tag === "error") expect(corruptResult.message).toContain("not valid JSON");
    expect(corrupt.commands).toEqual([]);
  });

  it("rejects truncated secrets instead of replacing them", async () => {
    const configDir = temporaryDirectory("truncated-secrets");
    const first = makeRuntime({ configDir });
    expect(await serverCommand(["setup", "--yes"], first.runtime)).toEqual({ _tag: "ok" });
    const envFile = activeFile(configDir, "server.env");
    fs.writeFileSync(
      envFile,
      fs
        .readFileSync(envFile, "utf8")
        .replace(/SEALANT_SERVICE_KEY=.*/, "SEALANT_SERVICE_KEY=short"),
    );

    const rerun = makeRuntime({ configDir });
    const result = await serverCommand(["setup", "--yes"], rerun.runtime);

    expect(result).toMatchObject({ _tag: "error" });
    if (result._tag === "error")
      expect(result.message).toContain("SEALANT_SERVICE_KEY has an invalid value");
    expect(rerun.randomCalls()).toBe(0);
    expect(rerun.commands).toEqual([]);
  });

  it("selects OrbStack when no context is current and uses the daemon-side macOS socket", async () => {
    const contexts = [
      { Name: "remote", DockerEndpoint: "ssh://builder", Current: true },
      {
        Name: "desktop-linux",
        DockerEndpoint: "unix:///Users/alice/.docker/run/docker.sock",
        Current: false,
      },
      {
        Name: "orbstack",
        DockerEndpoint: "unix:///Users/alice/.orbstack/run/docker.sock",
        Current: false,
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n");
    const control = makeRuntime({ platform: "darwin", contextList: `${contexts}\n` });

    expect(await serverCommand(["setup", "--yes"], control.runtime)).toEqual({ _tag: "ok" });

    expect(
      JSON.parse(fs.readFileSync(activeFile(control.runtime.configDir, "server.json"), "utf8")),
    ).toMatchObject({
      dockerContext: "orbstack",
      dockerEndpoint: "unix:///Users/alice/.orbstack/run/docker.sock",
      dockerSocket: "/var/run/docker.sock",
    });
    expect(
      control.commands
        .filter(([, args]) => args[0] === "--context")
        .every(([, args]) => args[1] === "orbstack"),
    ).toBe(true);
  });

  it("uses the daemon-side socket for an explicit Docker Desktop context on macOS", async () => {
    const control = makeRuntime({
      platform: "darwin",
      inspectedEndpoint:
        "unix:///Users/alice/Library/Containers/com.docker.docker/Data/docker-cli.sock",
    });

    expect(
      await serverCommand(["setup", "--yes", "--context", "desktop-linux"], control.runtime),
    ).toEqual({
      _tag: "ok",
    });

    const env = readEnv(activeFile(control.runtime.configDir, "server.env"));
    expect(env.get("DOCKER_SOCKET_PATH")).toBe("/var/run/docker.sock");
    expect(
      control.commands
        .filter(([, args]) => args[0] === "--context")
        .every(([, args]) => args[1] === "desktop-linux"),
    ).toBe(true);
  });

  it("persists an explicit local socket override", async () => {
    const control = makeRuntime();
    const socket = "/custom docker/socket with spaces.sock";

    expect(
      await serverCommand(
        ["setup", "--yes", "--context", "default", "--docker-socket", socket],
        control.runtime,
      ),
    ).toEqual({ _tag: "ok" });

    const env = readEnv(activeFile(control.runtime.configDir, "server.env"));
    expect(env.get("DOCKER_SOCKET_PATH")).toBe(socket);
  });

  it("rejects a requested remote daemon before writing state", async () => {
    const control = makeRuntime({ inspectedEndpoint: "ssh://docker@example.test" });

    const result = await serverCommand(["setup", "--yes", "--context", "remote"], control.runtime);

    expect(result).toMatchObject({ _tag: "error" });
    if (result._tag === "error") expect(result.message).toContain("remote SSH/TCP daemons");
    expect(fs.existsSync(path.join(control.runtime.configDir, "active"))).toBe(false);
    expect(control.commands).toHaveLength(1);
  });

  it("fails Docker availability and capability checks before generating secrets or files", async () => {
    const missing = makeRuntime({ contextListStatus: 1 });
    const missingResult = await serverCommand(["setup", "--yes"], missing.runtime);
    expect(missingResult).toMatchObject({ _tag: "error" });
    if (missingResult._tag === "error")
      expect(missingResult.message).toContain("docker is not installed");
    expect(fs.existsSync(path.join(missing.runtime.configDir, "active"))).toBe(false);

    const stopped = makeRuntime({ dockerVersionStatus: 1 });
    const stoppedResult = await serverCommand(["setup", "--yes"], stopped.runtime);
    expect(stoppedResult).toMatchObject({ _tag: "error" });
    if (stoppedResult._tag === "error")
      expect(stoppedResult.message).toContain("Cannot connect to the Docker daemon");
    expect(fs.existsSync(path.join(stopped.runtime.configDir, "active"))).toBe(false);

    const oldApi = makeRuntime({ dockerVersion: "1.44 1.44" });
    const oldResult = await serverCommand(["setup", "--yes"], oldApi.runtime);
    expect(oldResult).toMatchObject({ _tag: "error" });
    if (oldResult._tag === "error") expect(oldResult.message).toContain("Docker API >= 1.45");
    expect(oldApi.randomCalls()).toBe(0);
    expect(fs.existsSync(path.join(oldApi.runtime.configDir, "active"))).toBe(false);

    const noCompose = makeRuntime({ composeVersionStatus: 1 });
    const composeResult = await serverCommand(["setup", "--yes"], noCompose.runtime);
    expect(composeResult).toMatchObject({ _tag: "error" });
    if (composeResult._tag === "error")
      expect(composeResult.message).toContain("Compose v2 plugin");
    expect(noCompose.randomCalls()).toBe(0);
    expect(fs.existsSync(path.join(noCompose.runtime.configDir, "active"))).toBe(false);
  });

  it("leaves no state when release download is interrupted", async () => {
    const control = makeRuntime({ assetFailure: "postgres" });

    const result = await serverCommand(["setup", "--yes"], control.runtime);

    expect(result).toMatchObject({ _tag: "error" });
    if (result._tag === "error") expect(result.message).toContain("connection interrupted");
    expect(fs.existsSync(path.join(control.runtime.configDir, "active"))).toBe(false);
    expect(control.randomCalls()).toBe(0);
    expect(fs.existsSync(path.join(control.runtime.configDir, "server.lock"))).toBe(false);
    expect(control.commands.some(([, args]) => args.includes("up"))).toBe(false);
  });

  it.each([false, true])(
    "retains an unactivated identity after image rejection, offline=%s",
    async (offline) => {
      const configDir = temporaryDirectory("image-rejection");
      const first = makeRuntime({ configDir, imageVersion: "0.22.0" });
      const flags = [
        "setup",
        "--version",
        "0.23.0",
        "--assets-dir",
        path.resolve(import.meta.dirname, "../test-fixtures/docker"),
        ...(offline ? ["--offline"] : []),
      ];
      expect(await serverCommand(flags, first.runtime)).toMatchObject({ _tag: "error" });
      const identity = fs.readFileSync(path.join(configDir, "identity.env"), "utf8");
      expect(first.randomCalls()).toBe(1);
      expect(fs.existsSync(path.join(configDir, "active"))).toBe(false);
      expect(fs.readdirSync(path.join(configDir, "generations"))).toHaveLength(1);
      expect(first.commands.some(([, args]) => args.includes("up") || args.includes("pull"))).toBe(
        false,
      );
      const second = makeRuntime({ configDir, daemon: first.daemon });
      expect(await serverCommand(flags, second.runtime)).toEqual({ _tag: "ok" });
      expect(second.randomSizes).toEqual([]);
      expect(fs.readFileSync(activeFile(configDir, "identity.env"), "utf8")).toBe(identity);
    },
  );

  it("reuses the first identity after a filesystem failure before activating a generation", async () => {
    const configDir = temporaryDirectory("first-write-failure");
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(configDir, "generations"), { mode: 0o500 });
    const first = makeRuntime({ configDir });
    const result = await serverCommand(["setup", "--yes"], first.runtime);
    expect(result._tag).toBe("error");
    expect(first.randomCalls()).toBe(1);
    const identity = fs.readFileSync(path.join(configDir, "identity.env"), "utf8");
    expect(fs.existsSync(path.join(configDir, "active"))).toBe(false);
    expect(fs.existsSync(path.join(configDir, "server.lock"))).toBe(false);
    expect(first.commands.some(([, args]) => args.includes("up"))).toBe(false);
    fs.chmodSync(path.join(configDir, "generations"), 0o700);
    const second = makeRuntime({ configDir });
    expect(await serverCommand(["setup", "--yes"], second.runtime)).toEqual({ _tag: "ok" });
    expect(second.randomSizes).toEqual([]);
    expect(fs.readFileSync(activeFile(configDir, "identity.env"), "utf8")).toBe(identity);
    expect(fs.readFileSync(path.join(configDir, "identity.env"), "utf8")).toBe(identity);
  });

  it("refuses an unrecognised flat installation instead of generating another identity", async () => {
    const control = makeRuntime();
    fs.mkdirSync(control.runtime.configDir, { recursive: true });
    const original = "existing unreleased credentials\n";
    fs.writeFileSync(path.join(control.runtime.configDir, "server.env"), original);
    const result = await serverCommand(["setup", "--yes"], control.runtime);
    expect(result._tag).toBe("error");
    expect(control.randomCalls()).toBe(0);
    expect(control.commands).toEqual([]);
    expect(fs.readFileSync(path.join(control.runtime.configDir, "server.env"), "utf8")).toBe(
      original,
    );
  });

  it("redetects daemon sockets but retains explicit overrides on reruns", async () => {
    const configDir = temporaryDirectory("socket-rerun");
    const first = makeRuntime({
      configDir,
      inspectedEndpoint: "unix:///run/user/1000/docker.sock",
    });
    expect(await serverCommand(["setup", "--yes", "--context", "local"], first.runtime)).toEqual({
      _tag: "ok",
    });
    expect(readEnv(activeFile(configDir, "server.env")).get("DOCKER_SOCKET_PATH")).toBe(
      "/run/user/1000/docker.sock",
    );
    const identity = fs.readFileSync(path.join(configDir, "identity.env"), "utf8");
    const desktop = makeRuntime({
      configDir,
      operatingSystem: "Docker Desktop",
      inspectedEndpoint: "unix:///home/alice/.docker/desktop/docker.sock",
    });
    expect(await serverCommand(["setup", "--yes"], desktop.runtime)).toEqual({ _tag: "ok" });
    expect(readEnv(activeFile(configDir, "server.env")).get("DOCKER_SOCKET_PATH")).toBe(
      "/var/run/docker.sock",
    );
    expect(
      await serverCommand(["setup", "--docker-socket", "/custom/socket"], desktop.runtime),
    ).toEqual({ _tag: "ok" });
    expect(await serverCommand(["setup", "--yes"], desktop.runtime)).toEqual({ _tag: "ok" });
    expect(readEnv(activeFile(configDir, "server.env")).get("DOCKER_SOCKET_PATH")).toBe(
      "/custom/socket",
    );
    expect(fs.readFileSync(path.join(configDir, "identity.env"), "utf8")).toBe(identity);
  });

  it.each([
    [["--edge", "10.0.0.4"], "DNS name"],
    [["--edge", "localhost"], "DNS name"],
    [
      ["--edge", "mend.example.test", "--bind", "0.0.0.0", "--url", "https://mend.example.test"],
      "stays on loopback",
    ],
    [
      ["--edge", "mend.example.test", "--url", "http://mend.example.test:3105"],
      "must be https://mend.example.test",
    ],
    [["--edge", "mend.example.test", "--exposure", "loopback"], "contradict"],
    [["--edge", "mend.example.test", "--no-edge"], "contradict"],
    [["--exposure", "public"], "needs the edge"],
    [["--edge", "mend.example.test"], "A fresh install cannot start with the edge or as public"],
    [["--edge", "mend.example.test", "--port", "443"], "must not be 80 or 443"],
    [["--edge", "mend.example.test", "--ssh-port", "80"], "must not be 80 or 443"],
    [
      ["--exposure", "public", "--edge", "mend.example.test"],
      "A fresh install cannot start with the edge or as public",
    ],
    [
      ["--exposure", "loopback", "--bind", "0.0.0.0", "--url", "http://10.0.0.4:3105"],
      "contradicts a non-loopback --bind",
    ],
    [
      ["--bind", "203.0.113.5", "--url", "http://203.0.113.5:3105", "--exposure", "private"],
      "A fresh install is not published on 203.0.113.5, a public address, as private",
    ],
    [
      ["--bind", "2a01:4f8::1", "--url", "http://[2a01:4f8::1]:3105"],
      "A fresh install is not published on 2a01:4f8::1, a public address, as private",
    ],
    [
      ["--bind", "127.0.0.1", "--url", "http://mend.example.test:3105"],
      "Run HTTPS on this machine in front of http://127.0.0.1:3105",
    ],
    [["--exposure", "sideways"], "--exposure must be one of"],
    [["--tenancy", "both"], "--tenancy must be one of"],
  ])(
    "refuses an edge or posture that cannot hold, before anything is written: %j",
    async (flags, reason) => {
      const control = makeRuntime();
      expect(await serverCommand(["setup", ...flags], control.runtime)).toMatchObject({
        _tag: "error",
        message: expect.stringContaining(reason),
      });
      expect(
        control.fetched.filter(
          (url) => !url.endsWith("/compose.v2.yaml") && !url.endsWith("/postgres-init.sh"),
        ),
      ).toEqual([]);
      expect(fs.existsSync(path.join(control.runtime.configDir, "active"))).toBe(false);
      expect(control.commands.some(([, args]) => args.includes("up"))).toBe(false);
    },
  );

  it("an edge host writes the overlay and the Caddyfile, runs them with compose.yaml, and probes Mend on loopback", async () => {
    const control = makeRuntime();
    // The plain install first, where the first account is created; the edge on a rerun.
    expect(await serverCommand(["setup", "--yes"], control.runtime)).toEqual({ _tag: "ok" });
    const plainCommands = control.commands.length;
    expect(await serverCommand(["setup", "--edge", "Mend.Example.Test."], control.runtime)).toEqual(
      { _tag: "ok" },
    );
    const { configDir } = control.runtime;
    const generation = activeDirectory(configDir);
    expect(fs.readdirSync(generation).toSorted()).toEqual([
      "Caddyfile",
      "compose.edge.yaml",
      "compose.mirrors.yaml",
      "compose.posture.yaml",
      "compose.yaml",
      "docker-mirror-guard.sh",
      "identity.env",
      "npm-mirror.conf",
      "postgres-init.sh",
      "server.env",
      "server.json",
    ]);
    expect(modeOf(path.join(generation, "Caddyfile"))).toBe(0o644);
    expect(modeOf(path.join(generation, "compose.edge.yaml"))).toBe(0o600);
    expect(fs.readFileSync(path.join(generation, "compose.edge.yaml"), "utf8")).toBe(
      fs.readFileSync(new URL("../../../deploy/docker/compose.edge.yaml", import.meta.url), "utf8"),
    );
    expect(fs.readFileSync(path.join(generation, "Caddyfile"), "utf8")).toBe(
      fs.readFileSync(new URL("../../../deploy/docker/Caddyfile", import.meta.url), "utf8"),
    );
    expect(JSON.parse(fs.readFileSync(path.join(generation, "server.json"), "utf8"))).toMatchObject(
      {
        edgeHost: "mend.example.test",
        bind: "127.0.0.1",
        appUrl: "https://mend.example.test",
      },
    );
    const env = readEnv(path.join(generation, "server.env"));
    expect(env.get("MEND_EDGE_HOST")).toBe("mend.example.test");
    expect(env.get("APP_URL")).toBe("https://mend.example.test");
    expect(env.get("MEND_BIND_HOST")).toBe("127.0.0.1");
    expect(env.has("MEND_EXPOSURE")).toBe(false);
    const up = control.commands.slice(plainCommands).find(([, args]) => args.includes("up"));
    expect(up?.[1].slice(0, 18)).toEqual([
      "--context",
      "default",
      "compose",
      "--project-name",
      "mend",
      "--project-directory",
      generation,
      "--env-file",
      path.join(generation, "server.env"),
      "-f",
      path.join(generation, "compose.yaml"),
      "-f",
      path.join(generation, "compose.edge.yaml"),
      "-f",
      path.join(generation, "compose.posture.yaml"),
      "-f",
      path.join(generation, "compose.mirrors.yaml"),
      "up",
    ]);
    expect(up?.[1]).not.toContain("--remove-orphans");
    // Health on Mend's own port, where this machine can reach it; the edge image checked like the rest.
    expect(control.fetched.filter((url) => url.endsWith("/api/health"))).toEqual([
      "http://localhost:3105/api/health",
      "http://127.0.0.1:3105/api/health",
    ]);
    expect(
      control.commands.some(
        ([, args]) =>
          args[2] === "image" && args[3] === "inspect" && args[4] === "caddy:2.10-alpine",
      ),
    ).toBe(true);
    expect(control.lines).toContain(
      "Mend 0.23.0 answers at http://127.0.0.1:3105 on this machine · the edge is set up for https://mend.example.test",
    );
    expect(
      control.lines.some((line) =>
        line.startsWith("The edge for mend.example.test is up on 80 and 443."),
      ),
    ).toBe(true);
    // The edge carries HTTPS only: setup says where workspace SSH stayed.
    expect(
      control.lines.some((line) =>
        line.includes(
          "Workspace SSH is published on 127.0.0.1:2222 only, so Remote-SSH and mend ssh from another machine cannot reach it; --ssh-bind 0.0.0.0 publishes it.",
        ),
      ),
    ).toBe(true);
    for (const line of control.lines) expect(line).not.toMatch(/\bsafe\b|gate passed/i);
    // A rerun keeps the edge without being told again, and writes nothing new.
    expect(await serverCommand(["setup", "--yes"], control.runtime)).toEqual({ _tag: "ok" });
    expect(activeDirectory(configDir)).toBe(generation);
    expect(fs.readdirSync(path.join(configDir, "generations"))).toHaveLength(2);
  });

  it("enrolls each private HTTPS name, keeps the assigned names for pairing and disables both without losing state", async () => {
    const control = makeRuntime({ gatewayLabel: "1" });
    const { configDir } = control.runtime;
    let launches = 0;
    let stops = 0;
    let signedIn = false;
    const served: string[] = [];

    const runtime: ServerSetupRuntime = {
      ...control.runtime,
      prompter: async () => null,
      run: async (command, args, opts) => {
        if (command === "docker" && args[2] === "ps") return okDockerResponse();
        if (args.includes("tailscaled")) {
          launches++;
          signedIn = false;
          expect(args).toContain("--cap-drop=ALL");
          return okDockerResponse("abcdef123456");
        }
        if (args.includes("abcdef123456")) {
          if (args.includes("stop")) stops++;
          if (args.includes("up")) signedIn = true;
          if (args.includes("serve")) served.push(args.at(-1) ?? "");
          if (args.includes("status")) {
            const host = launches === 1 ? "studio-1.demo.ts.net" : "studio-t3.demo.ts.net";
            return okDockerResponse(
              JSON.stringify(
                signedIn
                  ? {
                      BackendState: "Running",
                      Self: { DNSName: host + "." },
                      CurrentTailnet: { MagicDNSEnabled: true },
                      CertDomains: [host],
                    }
                  : { BackendState: "NeedsLogin" },
              ),
            );
          }
          return okDockerResponse();
        }
        return control.runtime.run(command, args, opts);
      },
    };
    expect(await serverCommand(["setup", "--tailscale-name", "studio"], runtime)).toEqual({
      _tag: "ok",
    });
    expect(served).toEqual(["http://mend:3105", "http://mend:3120"]);
    expect(stops).toBe(2);
    const overlay = fs.readFileSync(activeFile(configDir, "compose.tailscale.yaml"), "utf8");
    expect(overlay).toContain("tailscale-t3:");
    expect(overlay).not.toMatch(/ports:|docker.sock|NET_ADMIN|Funnel|authkey/i);
    const env = () => readEnv(activeFile(configDir, "server.env"));
    expect(env().get("MEND_T3_GATEWAY_URL")).toBe("https://studio-t3.demo.ts.net");
    expect(env().get("MEND_T3_GATEWAY_PUBLISHED")).toBe("127.0.0.1:3120");
    expect(control.lines.join("\n")).toContain("https://studio-1.demo.ts.net");
    expect(await serverCommand(["setup", "--offline", "--no-t3-gateway"], runtime)).toEqual({
      _tag: "ok",
    });
    expect(launches).toBe(2);
    expect(fs.readFileSync(activeFile(configDir, "compose.tailscale.yaml"), "utf8")).not.toContain(
      "tailscale-t3:",
    );
    expect(await serverCommand(["setup", "--no-tailscale"], runtime)).toEqual({ _tag: "ok" });
    expect(fs.existsSync(activeFile(configDir, "compose.tailscale.yaml"))).toBe(false);
    expect(fs.existsSync(path.join(configDir, "mend-tailscale", "tailscale-web"))).toBe(true);
    expect(fs.readFileSync(activeFile(configDir, "server.env"), "utf8")).not.toContain(".ts.net");
  });

  it.each([
    ["NeedsLogin", "in a terminal"],
    ["Running", "MagicDNS"],
  ])(
    "closes the temporary daemon without activating a generation when %s cannot proceed",
    async (state, reason) => {
      const { runtime } = makeRuntime({ gatewayLabel: "1" });
      const stopped = vi.fn();
      const result = await serverCommand(["setup", "--tailscale"], {
        ...runtime,
        run: async (cmd, args, opts) => {
          if (args[2] === "ps") return { status: 0, stdout: "", stderr: "" };
          if (args.includes("tailscaled")) return { status: 0, stdout: "123456abcdef", stderr: "" };
          if (args.includes("123456abcdef")) {
            if (args.includes("stop")) stopped();
            return {
              status: 0,
              stdout: JSON.stringify({
                BackendState: state,
                Self: { DNSName: "demo.test.ts.net." },
                CurrentTailnet: { MagicDNSEnabled: false },
                AuthURL: "https://bad.example/sign-in",
              }),
              stderr: "",
            };
          }
          return runtime.run(cmd, args, opts);
        },
      });
      expect(JSON.stringify(result)).toContain(reason);
      expect(stopped).toHaveBeenCalledOnce();
      expect(fs.existsSync(path.join(runtime.configDir, "active"))).toBe(false);
    },
  );

  it("behind HTTPS run on this machine, says how the gateway on loopback is reached from other devices", async () => {
    const control = makeRuntime({ gatewayLabel: "1" });
    expect(
      await serverCommand(
        ["setup", "--t3-gateway", "--url", "https://mend.example.test"],
        control.runtime,
      ),
    ).toEqual({ _tag: "ok" });
    expect(control.lines).toContain(
      "The t3code gateway answered at 127.0.0.1:3120, observed from this machine. It is published on 127.0.0.1:3120 only, as Mend's web port is, and the HTTPS in front of Mend does not reach it. T3 Code on this machine uses http://127.0.0.1:3120. For T3 Code on your other devices, have that HTTPS serve a name of its own, such as https://t3.mend.example.test, to http://127.0.0.1:3120 (a port of its own, https://mend.example.test:3120, works too), and add that as the Remote link. Pair with a code from mend pair.",
    );
    expect(control.lines).toContain(
      "Workspace SSH (mend ssh, VS Code Remote-SSH) is published on 127.0.0.1:2222 only, and the HTTPS in front of Mend does not carry it. To use it from your other devices, publish it on a private network with --ssh-bind <address>.",
    );
  });

  it("advertises an existing HTTPS proxy across reruns without moving the listener", async () => {
    const { runtime } = makeRuntime({ gatewayLabel: "1" });
    const env = () => readEnv(path.join(activeDirectory(runtime.configDir), "server.env"));
    const url = "https://t3.example.test:4443";
    expect(await serverCommand(["setup", "--t3-gateway-url", url], runtime)).toEqual({
      _tag: "ok",
    });
    expect(env().get("MEND_T3_GATEWAY_URL")).toBe(url);
    expect(env().get("MEND_T3_GATEWAY_PUBLISHED")).toBe("127.0.0.1:3120");
    expect(await serverCommand(["setup", "--yes"], runtime)).toEqual({ _tag: "ok" });
    expect(env().get("MEND_T3_GATEWAY_URL")).toBe(url);
    expect(await serverCommand(["setup", "--no-t3-gateway-url"], runtime)).toEqual({ _tag: "ok" });
    expect(env().get("MEND_T3_GATEWAY_URL")).toBe("http://127.0.0.1:3120");
  });

  it("--t3-gateway writes its overlay on loopback for a loopback install, runs it every time, keeps it, and --no-t3-gateway takes it away", async () => {
    const control = makeRuntime({ gatewayLabel: "1" });
    expect(await serverCommand(["setup", "--t3-gateway"], control.runtime)).toEqual({ _tag: "ok" });
    const { configDir } = control.runtime;
    const generation = activeDirectory(configDir);
    expect(fs.readdirSync(generation)).toContain("compose.t3.yaml");
    expect(modeOf(path.join(generation, "compose.t3.yaml"))).toBe(0o600);
    const overlay = fs.readFileSync(path.join(generation, "compose.t3.yaml"), "utf8");
    // Its own listener, where Mend's web port is (loopback here), and the switch the bundle
    // starts it by. What the server reports about it reaches the mend container.
    expect(overlay).toContain('MEND_T3_GATEWAY_ENABLED: "true"');
    expect(overlay).toContain(
      '- "${MEND_T3_GATEWAY_BIND_HOST:?set MEND_T3_GATEWAY_BIND_HOST in server.env}:${MEND_T3_GATEWAY_PORT:?set MEND_T3_GATEWAY_PORT in server.env}:3120"',
    );
    expect(overlay).toContain(
      "      MEND_T3_GATEWAY_PUBLISHED: ${MEND_T3_GATEWAY_PUBLISHED:?set MEND_T3_GATEWAY_PUBLISHED in server.env}",
    );
    expect(overlay).toContain(
      "      MEND_T3_GATEWAY_URL: ${MEND_T3_GATEWAY_URL:?set MEND_T3_GATEWAY_URL in server.env}",
    );
    expect(overlay).not.toMatch(/0\.0\.0\.0|\n {2}edge:/);
    const written = readEnv(path.join(generation, "server.env"));
    expect(written.get("MEND_T3_GATEWAY_BIND_HOST")).toBe("127.0.0.1");
    expect(written.get("MEND_T3_GATEWAY_PUBLISHED")).toBe("127.0.0.1:3120");
    expect(written.get("MEND_T3_GATEWAY_URL")).toBe("http://127.0.0.1:3120");
    expect(written.has("MEND_T3_GATEWAY_EDGE_HOST")).toBe(false);
    expect(fs.readdirSync(generation)).not.toContain("Caddyfile.t3");
    // Its state in a volume of its own, inside the root it is confined to.
    expect(overlay).toContain("      - mend-t3-gateway:/opt/mend-t3-gateway/state");
    expect(overlay).toMatch(/^volumes:\n {2}mend-t3-gateway:$/m);
    expect(readEnv(path.join(generation, "server.env")).get("MEND_T3_GATEWAY_PORT")).toBe("3120");
    expect(JSON.parse(fs.readFileSync(path.join(generation, "server.json"), "utf8"))).toMatchObject(
      { t3GatewayPort: 3120 },
    );
    const up = control.commands.find(([, args]) => args.includes("up"));
    expect(up?.[1]).toContain(path.join(generation, "compose.t3.yaml"));
    // What was observed at its port, not that it listens because it was asked to.
    expect(
      control.lines.some((line) =>
        line.startsWith(
          "The t3code gateway answered at 127.0.0.1:3120, observed from this machine. It is published on 127.0.0.1:3120 only, as Mend's web port is. In T3 Code on this machine, add a Remote link to http://127.0.0.1:3120",
        ),
      ),
    ).toBe(true);
    for (const line of control.lines) expect(line).not.toMatch(/\bsafe\b|gate passed/i);
    // A rerun keeps it; another port moves it; --no-t3-gateway takes the overlay away.
    expect(await serverCommand(["setup", "--yes"], control.runtime)).toEqual({ _tag: "ok" });
    expect(activeDirectory(configDir)).toBe(generation);
    expect(await serverCommand(["setup", "--t3-gateway-port", "3121"], control.runtime)).toEqual({
      _tag: "ok",
    });
    const moved = activeDirectory(configDir);
    expect(readEnv(path.join(moved, "server.env")).get("MEND_T3_GATEWAY_PORT")).toBe("3121");
    expect(await serverCommand(["setup", "--no-t3-gateway"], control.runtime)).toEqual({
      _tag: "ok",
    });
    const off = activeDirectory(configDir);
    expect(fs.readdirSync(off)).not.toContain("compose.t3.yaml");
    expect(readEnv(path.join(off, "server.env")).has("MEND_T3_GATEWAY_PORT")).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(off, "server.json"), "utf8"))).not.toHaveProperty(
      "t3GatewayPort",
    );
    expect(control.lines.some((line) => line.startsWith("The t3code gateway is off."))).toBe(true);
  });

  it("refuses --t3-gateway on an image that has no gateway, before activating anything (644-1)", async () => {
    const control = makeRuntime();
    const result = await serverCommand(["setup", "--t3-gateway"], control.runtime);
    expect(result).toMatchObject({
      _tag: "error",
      message: expect.stringContaining(
        "Mend 0.23.0 has no t3code gateway (its image carries no dev.sealant.mend.t3-gateway label)",
      ),
    });
    expect(fs.existsSync(path.join(control.runtime.configDir, "active"))).toBe(false);
    expect(control.commands.some(([, args]) => args.includes("up"))).toBe(false);
    // Without the gateway, the same image sets up as before.
    expect(await serverCommand(["setup", "--yes"], control.runtime)).toEqual({ _tag: "ok" });
  });

  it("refuses a gateway port something else holds, before anything changes (644 nit)", async () => {
    const control = makeRuntime({ gatewayLabel: "1" });
    const taken: Array<number> = [];
    const result = await serverCommand(["setup", "--t3-gateway"], {
      ...control.runtime,
      portTaken: async (port) => {
        taken.push(port);
        return port === 3120;
      },
    });
    expect(result).toMatchObject({
      _tag: "error",
      message: expect.stringContaining(
        "127.0.0.1:3120 is already in use on this machine, so the t3code gateway cannot be published there and Mend would not start",
      ),
    });
    // Mend's own ports first, then the gateway's.
    expect(taken).toEqual([3105, 2222, 3120]);
    expect(fs.existsSync(path.join(control.runtime.configDir, "active"))).toBe(false);
    expect(control.commands.some(([, args]) => args.includes("up"))).toBe(false);
  });

  it("publishes the gateway on a private install's own address, with no tunnel (tailnet)", async () => {
    const control = makeRuntime({ gatewayLabel: "1" });
    const taken: Array<readonly [number, string | undefined]> = [];
    expect(
      await serverCommand(
        [
          "setup",
          "--bind",
          "100.94.101.28",
          "--url",
          "http://mend-box.tailc79e49.ts.net:3105",
          "--exposure",
          "private",
          "--t3-gateway",
        ],
        {
          ...control.runtime,
          portTaken: async (port, address) => {
            taken.push([port, address]);
            return false;
          },
        },
      ),
    ).toEqual({ _tag: "ok" });
    const generation = activeDirectory(control.runtime.configDir);
    const env = readEnv(path.join(generation, "server.env"));
    expect(env.get("MEND_BIND_HOST")).toBe("100.94.101.28");
    expect(env.get("MEND_T3_GATEWAY_BIND_HOST")).toBe("100.94.101.28");
    expect(env.get("MEND_T3_GATEWAY_PUBLISHED")).toBe("100.94.101.28:3120");
    // The name people already reach Mend by, on the gateway's own port.
    expect(env.get("MEND_T3_GATEWAY_URL")).toBe("http://mend-box.tailc79e49.ts.net:3120");
    // The port is checked, and the gateway looked for, where it is published.
    expect(taken).toContainEqual([3120, "100.94.101.28"]);
    expect(control.fetched).toContain("http://100.94.101.28:3120/.well-known/t3/environment");
    expect(
      control.lines.some((line) =>
        line.startsWith(
          "The t3code gateway answered at 100.94.101.28:3120, observed from this machine. It is published on 100.94.101.28:3120, where Mend's web port is: T3 Code on a machine that reaches Mend reaches it too, with no tunnel. In T3 Code, add a Remote link to http://mend-box.tailc79e49.ts.net:3120",
        ),
      ),
    ).toBe(true);
    for (const line of control.lines) expect(line).not.toMatch(/ssh -L|\bsafe\b|gate passed/i);

    // Every address: the gateway goes there too, and keeps the URL's name.
    expect(
      await serverCommand(
        ["setup", "--bind", "0.0.0.0", "--url", "http://mend.lan:3105"],
        control.runtime,
      ),
    ).toEqual({ _tag: "ok" });
    const lan = readEnv(activeFile(control.runtime.configDir, "server.env"));
    expect(lan.get("MEND_T3_GATEWAY_PUBLISHED")).toBe("0.0.0.0:3120");
    expect(lan.get("MEND_T3_GATEWAY_URL")).toBe("http://mend.lan:3120");
    expect(control.fetched).toContain("http://127.0.0.1:3120/.well-known/t3/environment");

    // Back to this machine: the gateway follows to loopback.
    expect(
      await serverCommand(
        [
          "setup",
          "--bind",
          "127.0.0.1",
          "--url",
          "http://localhost:3105",
          "--exposure",
          "loopback",
        ],
        control.runtime,
      ),
    ).toEqual({ _tag: "ok" });
    const local = readEnv(activeFile(control.runtime.configDir, "server.env"));
    expect(local.get("MEND_T3_GATEWAY_PUBLISHED")).toBe("127.0.0.1:3120");
    expect(local.get("MEND_T3_GATEWAY_URL")).toBe("http://127.0.0.1:3120");
  });

  it("keeps the gateway's port on loopback behind the edge, and serves it on its own origin only when asked", async () => {
    const configDir = temporaryDirectory("t3-edge-origin");
    expect(await serverCommand(["setup", "--yes"], makeRuntime({ configDir }).runtime)).toEqual({
      _tag: "ok",
    });
    const lookups: Array<string> = [];
    const control = makeRuntime({ configDir, gatewayLabel: "1" });
    const runtime = {
      ...control.runtime,
      lookupHost: async (host: string) => {
        lookups.push(host);
        return host === "t3.mend.example.test" || host === "mend.example.test"
          ? ["203.0.113.10"]
          : null;
      },
    };
    // Public, no origin: the raw port never leaves loopback, and no site is added to the edge.
    expect(
      await serverCommand(
        ["setup", "--edge", "mend.example.test", "--exposure", "public", "--t3-gateway"],
        runtime,
      ),
    ).toEqual({ _tag: "ok" });
    const plain = activeDirectory(configDir);
    const plainEnv = readEnv(path.join(plain, "server.env"));
    expect(plainEnv.get("MEND_T3_GATEWAY_BIND_HOST")).toBe("127.0.0.1");
    expect(plainEnv.get("MEND_T3_GATEWAY_URL")).toBe("http://127.0.0.1:3120");
    expect(plainEnv.has("MEND_T3_GATEWAY_EDGE_HOST")).toBe(false);
    expect(fs.readdirSync(plain)).not.toContain("Caddyfile.t3");
    expect(fs.readFileSync(path.join(plain, "compose.t3.yaml"), "utf8")).not.toContain("edge:");
    // The edge's Caddyfile imports sites; none is there.
    expect(fs.readFileSync(path.join(plain, "Caddyfile"), "utf8")).toContain(
      "import /etc/caddy/sites/*.caddy",
    );

    // The edge serves it on a host of its own; its DNS is observed, never refused.
    const before = control.lines.length;
    expect(
      await serverCommand(["setup", "--t3-gateway-origin", "t3.mend.example.test"], runtime),
    ).toEqual({ _tag: "ok" });
    const served = activeDirectory(configDir);
    const env = readEnv(path.join(served, "server.env"));
    expect(env.get("MEND_T3_GATEWAY_BIND_HOST")).toBe("127.0.0.1");
    expect(env.get("MEND_T3_GATEWAY_PUBLISHED")).toBe("127.0.0.1:3120");
    expect(env.get("MEND_T3_GATEWAY_URL")).toBe("https://t3.mend.example.test");
    expect(env.get("MEND_T3_GATEWAY_EDGE_HOST")).toBe("t3.mend.example.test");
    expect(fs.readdirSync(served)).toContain("Caddyfile.t3");
    expect(modeOf(path.join(served, "Caddyfile.t3"))).toBe(0o644);
    const site = fs.readFileSync(path.join(served, "Caddyfile.t3"), "utf8");
    expect(site).toBe(T3_GATEWAY_CADDYFILE);
    const overlay = fs.readFileSync(path.join(served, "compose.t3.yaml"), "utf8");
    expect(overlay).toContain("\n  edge:\n");
    expect(overlay).toContain("      - ./Caddyfile.t3:/etc/caddy/sites/t3code-gateway.caddy:ro");
    expect(overlay).toContain(
      "      MEND_T3_GATEWAY_EDGE_HOST: ${MEND_T3_GATEWAY_EDGE_HOST:?set MEND_T3_GATEWAY_EDGE_HOST in server.env}",
    );
    expect(JSON.parse(fs.readFileSync(path.join(served, "server.json"), "utf8"))).toMatchObject({
      t3GatewayPort: 3120,
      t3GatewayOrigin: "t3.mend.example.test",
    });
    expect(lookups).toEqual(expect.arrayContaining(["t3.mend.example.test", "mend.example.test"]));
    expect(control.lines.slice(before)).toContain(
      "Observed: t3.mend.example.test resolves to 203.0.113.10, as mend.example.test does.",
    );
    // Kept across a rerun; the edge cannot go while it serves the gateway.
    expect(await serverCommand(["setup", "--yes"], runtime)).toEqual({ _tag: "ok" });
    expect(activeDirectory(configDir)).toBe(served);
    expect(
      await serverCommand(["setup", "--no-edge", "--exposure", "private"], runtime),
    ).toMatchObject({
      _tag: "error",
      message: expect.stringContaining("Add --no-t3-gateway-origin to take it away with the edge."),
    });
    // --no-t3-gateway-origin: the gateway stays on, on loopback; the site goes.
    expect(await serverCommand(["setup", "--no-t3-gateway-origin"], runtime)).toEqual({
      _tag: "ok",
    });
    const unserved = activeDirectory(configDir);
    expect(fs.readdirSync(unserved)).not.toContain("Caddyfile.t3");
    expect(readEnv(path.join(unserved, "server.env")).get("MEND_T3_GATEWAY_URL")).toBe(
      "http://127.0.0.1:3120",
    );
    // Off takes its origin with it.
    expect(
      await serverCommand(["setup", "--t3-gateway-origin", "t3.mend.example.test"], runtime),
    ).toEqual({ _tag: "ok" });
    expect(await serverCommand(["setup", "--no-t3-gateway"], runtime)).toEqual({ _tag: "ok" });
    const off = JSON.parse(fs.readFileSync(activeFile(configDir, "server.json"), "utf8"));
    expect(off).not.toHaveProperty("t3GatewayOrigin");
    expect(fs.readdirSync(activeDirectory(configDir))).not.toContain("Caddyfile.t3");
  });

  it.each([
    [["--t3-gateway-url", "http://t3.example.test"], "HTTPS origin"],
    [["--t3-gateway-url", "https://t3.example.test/path"], "no credentials"],
    [["--t3-gateway-url", "https://t3.example.test", "--no-t3-gateway"], "contradicts"],
    [["--t3-gateway-origin", "t3.mend.example.test"], "--t3-gateway-origin needs the edge"],
    [["--t3-gateway-origin", "100.64.1.2"], "--t3-gateway-origin must be a DNS name"],
    [["--t3-gateway-origin", "t3.example.test", "--no-t3-gateway"], "contradicts --no-t3-gateway"],
  ])("refuses a gateway origin that cannot hold: %j", async (flags, reason) => {
    const control = makeRuntime({ gatewayLabel: "1" });
    expect(await serverCommand(["setup", ...flags], control.runtime)).toMatchObject({
      _tag: "error",
      message: expect.stringContaining(reason),
    });
    expect(fs.existsSync(path.join(control.runtime.configDir, "active"))).toBe(false);
  });

  const servingPreviews = async (
    suffix: string,
    options: Parameters<typeof makeRuntime>[0] = {},
  ) => {
    const configDir = temporaryDirectory(suffix);
    const files = makeCertificate(path.dirname(configDir), ["*.previews.example.net"]);
    expect(await serverCommand(["setup", "--yes"], makeRuntime({ configDir }).runtime)).toEqual({
      _tag: "ok",
    });
    const control = makeRuntime({ ...options, configDir });
    const runtime = {
      ...control.runtime,
      lookupHost: async (host: string) =>
        host === "mend.example.test" || host === "mend-preview-probe.previews.example.net"
          ? ["203.0.113.10"]
          : null,
    };
    expect(await serverCommand(["setup", "--edge", "mend.example.test"], runtime)).toEqual({
      _tag: "ok",
    });
    const before = control.lines.length;
    expect(
      await serverCommand(
        [
          "setup",
          "--preview-domain",
          "previews.example.net",
          "--preview-certificate",
          files.certificate,
          "--preview-key",
          files.key,
        ],
        runtime,
      ),
    ).toEqual({ _tag: "ok" });
    return { configDir, files, runtime, control, said: control.lines.slice(before) };
  };

  it.skipIf(!hasOpenssl)(
    "serves previews behind the edge with the supplied certificate, and says what it observed",
    async () => {
      const { configDir, files, control, said } = await servingPreviews("preview-edge");
      const served = activeDirectory(configDir);
      const env = readEnv(path.join(served, "server.env"));
      expect(env.get("MEND_PREVIEW_DOMAIN")).toBe("previews.example.net");
      expect(env.get("MEND_PREVIEW_PUBLISHED")).toBe("127.0.0.1:3130");
      expect(fs.readFileSync(path.join(served, "Caddyfile.preview"), "utf8")).toBe(
        PREVIEW_CADDYFILE,
      );
      expect(modeOf(path.join(served, "Caddyfile.preview"))).toBe(0o644);
      expect(fs.readFileSync(path.join(served, "preview-certificate.pem"), "utf8")).toBe(
        fs.readFileSync(files.certificate, "utf8"),
      );
      expect(fs.readFileSync(path.join(served, "preview-key.pem"), "utf8")).toBe(
        fs.readFileSync(files.key, "utf8"),
      );
      expect(modeOf(path.join(served, "preview-certificate.pem"))).toBe(0o644);
      expect(modeOf(path.join(served, "preview-key.pem"))).toBe(0o640);
      expect(fs.statSync(path.join(served, "preview-key.pem")).gid).toBe(process.getegid?.());
      const overlay = fs.readFileSync(path.join(served, "compose.preview.yaml"), "utf8");
      expect(overlay).toContain('      - "127.0.0.1:3130:3130"\n');
      expect(overlay).toContain(`    group_add: ["${process.getegid?.()}"]\n`);
      expect(overlay).toContain("      - ./Caddyfile.preview:/etc/caddy/sites/preview.caddy:ro\n");
      expect(overlay).toContain("      - ./preview-key.pem:/etc/caddy/preview/key.pem:ro\n");
      expect(overlay).not.toContain(files.key);
      const validated = control.commands.findLastIndex(
        ([, args]) => args.includes("run") && args.includes("validate"),
      );
      const started = control.commands.findLastIndex(([, args]) => args.includes("up"));
      expect(validated).toBeGreaterThanOrEqual(0);
      expect(validated).toBeLessThan(started);
      expect(control.commands[validated]?.[1]).toEqual(
        expect.arrayContaining([
          path.join(served, "compose.preview.yaml"),
          "--no-deps",
          "edge",
          "caddy",
          "validate",
        ]),
      );
      expect(JSON.parse(fs.readFileSync(path.join(served, "server.json"), "utf8"))).toMatchObject({
        preview: { domain: "previews.example.net", ...files },
      });
      expect(said).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^Observed: .* is for \*\.previews\.example\.net, valid until /),
          "The preview gateway answered at 127.0.0.1:3130, observed from this machine. Its port is published there only; the edge serves each preview at https://<label>.<domain>.",
          "Observed: mend-preview-probe.previews.example.net resolves to 203.0.113.10, as mend.example.test does.",
        ]),
      );
    },
  );

  it.skipIf(!hasOpenssl)(
    "keeps previews across a rerun, keeps the edge while it serves them, and takes them off with --no-preview-domain",
    async () => {
      const { configDir, files, runtime } = await servingPreviews("preview-kept");
      const served = activeDirectory(configDir);
      expect(await serverCommand(["setup", "--yes"], runtime)).toEqual({ _tag: "ok" });
      expect(activeDirectory(configDir)).toBe(served);
      expect(await serverCommand(["setup", "--no-edge"], runtime)).toMatchObject({
        _tag: "error",
        message: expect.stringContaining(
          "Add --no-preview-domain to take them away with the edge.",
        ),
      });
      expect(await serverCommand(["setup", "--no-preview-domain"], runtime)).toEqual({
        _tag: "ok",
      });
      const off = activeDirectory(configDir);
      expect(fs.readdirSync(off)).not.toContain("compose.preview.yaml");
      expect(fs.readdirSync(off)).not.toContain("Caddyfile.preview");
      expect(readEnv(path.join(off, "server.env")).has("MEND_PREVIEW_DOMAIN")).toBe(false);
      expect(fs.existsSync(files.certificate)).toBe(true);
    },
  );

  it.skipIf(!hasOpenssl)(
    "serves files renewed in place once setup runs again: a new generation with the new copies",
    async () => {
      const { configDir, files, runtime, control } = await servingPreviews("preview-renewed");
      const before = activeDirectory(configDir);
      const renewed = renew(files);
      const said = control.lines.length;
      expect(await serverCommand(["setup", "--yes"], runtime)).toEqual({ _tag: "ok" });
      const after = activeDirectory(configDir);
      expect(after).not.toBe(before);
      expect(fs.readFileSync(path.join(after, "preview-certificate.pem"), "utf8")).toBe(renewed);
      expect(control.lines.slice(said)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            /^Observed: .* is for \*\.previews\.example\.net, valid until .*run mend server setup --yes to serve the renewed files\.$/,
          ),
        ]),
      );
    },
  );

  it.skipIf(!hasOpenssl)(
    "refuses a certificate the edge cannot load at the saved paths, whatever else the run changes, and changes nothing",
    async () => {
      const { configDir, files, runtime } = await servingPreviews("preview-broken");
      const before = activeDirectory(configDir);
      const other = makeCertificate(
        fs.mkdtempSync(path.join(path.dirname(files.key), "other-")),
        ["*.previews.example.net"],
        "other",
      );
      fs.copyFileSync(other.key, files.key);
      expect(await serverCommand(["setup", "--ssh-port", "2223"], runtime)).toMatchObject({
        _tag: "error",
        message: `${files.key} is not the key of ${files.certificate}.`,
      });
      expect(activeDirectory(configDir)).toBe(before);
      fs.rmSync(files.certificate);
      expect(await serverCommand(["setup", "--yes"], runtime)).toMatchObject({
        _tag: "error",
        message: `${files.certificate} cannot be read from this machine.`,
      });
      expect(activeDirectory(configDir)).toBe(before);
    },
  );

  it.skipIf(!hasOpenssl)(
    "refuses a run the edge's own container cannot load, before it goes live",
    async () => {
      const { configDir, runtime } = await servingPreviews("preview-unloadable");
      const before = activeDirectory(configDir);
      const refusing = makeRuntime({
        configDir,
        edgeValidation: () => ({
          status: 1,
          stdout: "",
          stderr:
            "Error: loading http app module: provision http: getting tls app: loading tls app module: provision tls: loading certificates: open /etc/caddy/preview/key.pem: permission denied\n",
        }),
      }).runtime;
      expect(
        await serverCommand(["setup", "--ssh-port", "2223"], {
          ...refusing,
          lookupHost: runtime.lookupHost,
        }),
      ).toMatchObject({
        _tag: "error",
        message: expect.stringContaining(
          "The edge's Caddy could not load this configuration, so nothing changed: Error: loading http app module: provision http: getting tls app: loading tls app module: provision tls: loading certificates: open /etc/caddy/preview/key.pem: permission denied.",
        ),
      });
      expect(activeDirectory(configDir)).toBe(before);
    },
  );

  it.skipIf(!hasOpenssl)(
    "says when the certificate expires soon or has expired, and refuses only an expired one it does not already serve",
    async () => {
      const { configDir, files, runtime, control } = await servingPreviews("preview-expiry");
      renew(files, 10);
      let said = control.lines.length;
      expect(await serverCommand(["setup", "--yes"], runtime)).toEqual({ _tag: "ok" });
      expect(control.lines.slice(said)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            /^Observed: .* is for \*\.previews\.example\.net and expires on .*, within 30 days\. Renew it in place, then run mend server setup --yes to serve the renewed files\.$/,
          ),
        ]),
      );
      const served = activeDirectory(configDir);
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 20 * 86_400_000 });
      try {
        said = control.lines.length;
        expect(await serverCommand(["setup", "--yes"], runtime)).toEqual({ _tag: "ok" });
        expect(activeDirectory(configDir)).toBe(served);
        expect(control.lines.slice(said)).toEqual(
          expect.arrayContaining([
            expect.stringMatching(
              / expired on .*, and browsers refuse every preview until it is renewed\./,
            ),
          ]),
        );
        const stale = makeCertificate(
          fs.mkdtempSync(path.join(path.dirname(files.key), "stale-")),
          ["*.previews.example.net"],
          "stale",
          10,
        );
        expect(
          await serverCommand(
            ["setup", "--preview-certificate", stale.certificate, "--preview-key", stale.key],
            runtime,
          ),
        ).toMatchObject({
          _tag: "error",
          message: expect.stringMatching(
            / expired on .*\. Renew it, then run mend server setup again\.$/,
          ),
        });
        expect(activeDirectory(configDir)).toBe(served);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.skipIf(!hasOpenssl)(
    "refuses previews on a public install until preview-gateway is stated, before anything changes",
    async () => {
      const { configDir, runtime } = await servingPreviews("preview-public");
      const before = activeDirectory(configDir);
      expect(await serverCommand(["setup", "--exposure", "public"], runtime)).toMatchObject({
        _tag: "error",
        message:
          "--exposure public with previews under previews.example.net needs a statement Mend cannot observe, or Mend refuses to start. Check from another network that *.previews.example.net resolves to this machine's edge, that https://<label>.previews.example.net answers over the certificate you supplied and it chains to a public root, and that 127.0.0.1:3130 answers nothing from another machine; then add --declare preview-gateway. To check before you state it, turn previews on under --exposure private first.",
      });
      expect(activeDirectory(configDir)).toBe(before);
      expect(
        await serverCommand(
          ["setup", "--exposure", "public", "--declare", "preview-gateway"],
          runtime,
        ),
      ).toEqual({ _tag: "ok" });
      expect(
        await serverCommand(["setup", "--undeclare", "preview-gateway"], runtime),
      ).toMatchObject({
        _tag: "error",
        message: expect.stringContaining("--declare preview-gateway"),
      });
    },
  );

  it.skipIf(!dockerEdge)(
    "the edge's own container loads setup's copy of a key only its owner can read",
    async () => {
      const edge = realEdge();
      const { configDir, files } = await servingPreviews("preview-real-key", {
        edgeValidation: edge.validate,
      });
      const source = fs.statSync(files.key);
      expect(source.mode & 0o777).toBe(0o600);
      expect(source.uid).not.toBe(0);
      const validated = edge.compose(activeDirectory(configDir), [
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
      ]);
      expect(validated.stderr).not.toContain("permission denied");
      expect(validated.status).toBe(0);
    },
    120_000,
  );

  it.skipIf(!dockerEdge)(
    "after a renewal in place and setup again, the edge Compose recreates serves the new certificate",
    async () => {
      const edge = realEdge();
      const { configDir, files, runtime } = await servingPreviews("preview-real-renewal", {
        edgeValidation: edge.validate,
      });
      const before = activeDirectory(configDir);
      const renewed = renew(files);
      expect(await serverCommand(["setup", "--yes"], runtime)).toEqual({ _tag: "ok" });
      const after = activeDirectory(configDir);
      const hash = (directory: string) =>
        edge.compose(directory, ["config", "--hash", "edge"]).stdout.trim();
      // What Compose compares to decide whether `up` recreates the running edge.
      expect(hash(after)).not.toBe(hash(before));
      const served = async (directory: string) => {
        const name = `${edge.project}-edge-served`;
        edge.docker(["rm", "-f", name]);
        const started = edge.compose(directory, ["run", "-d", "--no-deps", "--name", name, "edge"]);
        expect(started.status, started.stderr).toBe(0);
        const address = edge
          .docker([
            "inspect",
            "-f",
            "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
            name,
          ])
          .stdout.trim();
        for (let attempt = 0; attempt < 40; attempt += 1) {
          const fingerprint = await new Promise<string | null>((resolve) => {
            const socket = tls.connect({
              host: address,
              port: 443,
              servername: "p1.previews.example.net",
              rejectUnauthorized: false,
            });
            socket.setTimeout(1_000, () => socket.destroy());
            socket.once("secureConnect", () => {
              resolve(socket.getPeerX509Certificate()?.fingerprint256 ?? null);
              socket.end();
            });
            socket.once("error", () => resolve(null));
            socket.once("close", () => resolve(null));
          });
          if (fingerprint !== null) return fingerprint;
          await new Promise((done) => setTimeout(done, 250));
        }
        return null;
      };
      expect(await served(after)).toBe(new X509Certificate(renewed).fingerprint256);
      expect(await served(before)).not.toBe(new X509Certificate(renewed).fingerprint256);
    },
    180_000,
  );

  it.skipIf(!hasOpenssl)("refuses previews that cannot hold, before anything changes", async () => {
    const configDir = temporaryDirectory("preview-refused");
    const scratch = path.dirname(configDir);
    const wildcard = makeCertificate(scratch, ["*.previews.example.net"]);
    const other = makeCertificate(scratch, ["mend.example.test"], "other");
    expect(await serverCommand(["setup", "--yes"], makeRuntime({ configDir }).runtime)).toEqual({
      _tag: "ok",
    });
    const runtime = makeRuntime({ configDir }).runtime;
    const certified = [
      "--preview-certificate",
      wildcard.certificate,
      "--preview-key",
      wildcard.key,
    ];
    const refusals: ReadonlyArray<readonly [ReadonlyArray<string>, string]> = [
      [
        ["--preview-domain", "previews.example.net", ...certified],
        "--preview-domain needs the edge",
      ],
      [
        [
          "--edge",
          "mend.example.test",
          "--exposure",
          "public",
          "--preview-domain",
          "previews.example.net",
        ],
        "--declare preview-gateway",
      ],
      [
        ["--edge", "mend.example.test", "--preview-domain", "example.test", ...certified],
        "holds the edge's host mend.example.test",
      ],
      [
        ["--edge", "mend.example.test", "--preview-domain", "p.mend.example.test", ...certified],
        "is under the edge's host mend.example.test",
      ],
      [
        [
          "--edge",
          "mend.example.test",
          "--preview-domain",
          "previews.example.net",
          "--preview-certificate",
          other.certificate,
          "--preview-key",
          other.key,
        ],
        "is not for *.previews.example.net",
      ],
      [
        [
          "--edge",
          "mend.example.test",
          "--preview-domain",
          "previews.example.net",
          "--preview-certificate",
          wildcard.certificate,
          "--preview-key",
          other.key,
        ],
        "is not the key of",
      ],
      [["--preview-certificate", wildcard.certificate], "go together"],
      [["--preview-domain", "previews.example.net", "--no-preview-domain"], "contradicts"],
      [
        [
          "--preview-domain",
          "previews.example.net",
          "--preview-certificate",
          "previews.crt",
          "--preview-key",
          "/k",
        ],
        "must be an absolute path",
      ],
    ];
    const active = activeDirectory(configDir);
    for (const [flags, reason] of refusals) {
      expect(await serverCommand(["setup", ...flags], runtime), flags.join(" ")).toMatchObject({
        _tag: "error",
        message: expect.stringContaining(reason),
      });
      expect(activeDirectory(configDir)).toBe(active);
    }
  });

  it("refuses Mend's own origin as the gateway's: t3code always uses a server's root path", async () => {
    const configDir = temporaryDirectory("t3-same-origin");
    expect(await serverCommand(["setup", "--yes"], makeRuntime({ configDir }).runtime)).toEqual({
      _tag: "ok",
    });
    expect(
      await serverCommand(
        ["setup", "--edge", "mend.example.test", "--t3-gateway-origin", "mend.example.test"],
        makeRuntime({ configDir, gatewayLabel: "1" }).runtime,
      ),
    ).toMatchObject({
      _tag: "error",
      message: expect.stringContaining("such as t3.mend.example.test"),
    });
  });

  it("says the gateway did not answer when it did not, and Mend runs on (644-1)", async () => {
    const control = makeRuntime({ gatewayLabel: "1", gatewayAnswers: false });
    expect(await serverCommand(["setup", "--t3-gateway"], control.runtime)).toEqual({ _tag: "ok" });
    expect(
      control.lines.some((line) =>
        line.startsWith(
          "The t3code gateway did not answer at 127.0.0.1:3120 from this machine within about a minute. Mend runs without it;",
        ),
      ),
    ).toBe(true);
    expect(control.lines.some((line) => line.includes("gateway answered"))).toBe(false);
    expect(
      control.fetched.filter((url) => url.endsWith("/.well-known/t3/environment")),
    ).toHaveLength(15);
  });

  it.each([
    [["--t3-gateway", "--no-t3-gateway"], "contradicts"],
    [["--t3-gateway-port", "3105"], "Mend's own --port or --ssh-port"],
    [["--t3-gateway-port", "70000"], "--t3-gateway-port"],
  ])("refuses a t3code gateway that cannot hold: %j", async (flags, reason) => {
    const control = makeRuntime();
    expect(await serverCommand(["setup", ...flags], control.runtime)).toMatchObject({
      _tag: "error",
      message: expect.stringContaining(reason),
    });
    expect(fs.existsSync(path.join(control.runtime.configDir, "active"))).toBe(false);
  });

  it("does not report the advertised URL reachable when every health request fails", async () => {
    const control = makeRuntime({ healthStatus: 503 });

    const result = await serverCommand(["setup", "--yes"], control.runtime);

    expect(result).toMatchObject({ _tag: "error" });
    if (result._tag === "error")
      expect(result.message).toContain("did not answer successfully (HTTP 503)");
    expect(control.lines.some((line) => line.includes("is reachable at"))).toBe(false);
    expect(control.fetched.filter((url) => url.endsWith("/api/health"))).toHaveLength(30);
    expect(control.daemon.calls.some(({ args }) => args[2] === "image")).toBe(false);
    expect(control.randomSizes).toEqual([256]);
  });
});

/** A terminal that answers from a script, keeping every prompt with its answer echoed. */
const scriptedPrompter = (answers: ReadonlyArray<string>, transcript: Array<string>) => {
  const queue = [...answers];
  return async (prompt: string): Promise<string | null> => {
    const given = queue.shift();
    transcript.push(`${prompt}${given ?? "^D"}`);
    return given ?? null;
  };
};

const serverJson = (configDir: string) =>
  JSON.parse(fs.readFileSync(activeFile(configDir, "server.json"), "utf8"));

/** The context `docker version` ran in: the engine setup checked and installed in. */
const checkedIn = (control: RuntimeControl): ReadonlyArray<string> =>
  control.commands
    .filter(([, args]) => args[0] === "--context" && args[2] === "version")
    .map(([, args]) => args[1] ?? "");

const TAILNET = "tailc79e49.ts.net";
const TAILNET_STATUS = JSON.stringify({
  BackendState: "Running",
  Self: { DNSName: `mend-box.${TAILNET}.`, TailscaleIPs: ["100.94.101.28"] },
  CurrentTailnet: { MagicDNSSuffix: TAILNET, MagicDNSEnabled: true },
});
const SERVED_ORIGIN = `https://mend-box.${TAILNET}`;
const serveOn = (port: number) =>
  `  tailscale serve --service=svc:mend-preview --https=${port} --yes http://127.0.0.1:3130`;
const serveOff = (port: number) =>
  `  tailscale serve --service=svc:mend-preview --https=${port} off`;
const range = (first: number, last: number): ReadonlyArray<number> =>
  Array.from({ length: last - first + 1 }, (_, index) => first + index);
/** `tailscale serve status --json` with the preview Service on these ports, Funnel on some. */
const serviceServing = (
  ports: ReadonlyArray<number>,
  funnel: ReadonlyArray<number> = [],
  proxy = "http://127.0.0.1:3130",
) =>
  JSON.stringify({
    Services: {
      "svc:mend-preview": {
        TCP: Object.fromEntries(ports.map((port) => [`${port}`, { HTTPS: true }])),
        Web: Object.fromEntries(
          ports.map((port) => [
            `mend-preview.${TAILNET}:${port}`,
            { Handlers: { "/": { Proxy: proxy } } },
          ]),
        ),
      },
    },
    AllowFunnel: Object.fromEntries(
      funnel.map((port) => [`mend-preview.${TAILNET}:${port}`, true]),
    ),
  });

/** What one setup run said, which must succeed. */
const saidBy = async (
  control: RuntimeControl,
  flags: ReadonlyArray<string>,
): Promise<ReadonlyArray<string>> => {
  const before = control.lines.length;
  expect(await serverCommand(["setup", ...flags], control.runtime)).toEqual({ _tag: "ok" });
  return control.lines.slice(before);
};

describe("mend server setup --preview-tailnet (ADR 0017, decision 6)", () => {
  /** An install on localhost, then this machine's web port served by Tailscale over https. */
  const onTailnet = async (suffix: string) => {
    const configDir = temporaryDirectory(suffix);
    expect(await serverCommand(["setup", "--yes"], makeRuntime({ configDir }).runtime)).toEqual({
      _tag: "ok",
    });
    const tailscale: { status: string | null; serve: string | null } = {
      status: TAILNET_STATUS,
      serve: null,
    };
    const control = makeRuntime({ configDir, tailscale });
    return { configDir, tailscale, control, runtime: control.runtime };
  };

  it("refuses an http APP_URL and offers the way to https through tailscale serve, before anything changes", async () => {
    const { configDir, runtime } = await onTailnet("tailnet-http");
    const active = activeDirectory(configDir);
    expect(await serverCommand(["setup", "--preview-tailnet"], runtime)).toEqual({
      _tag: "error",
      message:
        "Previews on the tailnet need Mend's own URL on https, and it is http://localhost:3105. They share Mend's site (every name in one tailnet is one registrable domain under ts.net), and only an https URL gives Mend's cookies the __Host- prefix, which a page on a preview cannot set. Serve Mend's web port over Tailscale on this machine: tailscale serve --bg --https=443 http://127.0.0.1:3105. Then run mend server setup --url https://mend-box.tailc79e49.ts.net --preview-tailnet.",
    });
    expect(activeDirectory(configDir)).toBe(active);
  });

  it("warns about a missing Tailscale service and replaces it with an existing wildcard proxy", async () => {
    const { configDir, control, runtime } = await onTailnet("preview-proxy");
    const noDns = { ...runtime, lookupHost: async () => null };
    expect(
      await serverCommand(
        ["setup", "--url", "https://mend.example.com", "--preview-tailnet"],
        noDns,
      ),
    ).toEqual({ _tag: "ok" });
    expect(control.lines.join("\n")).toContain(`mend-preview.${TAILNET} does not resolve`);
    expect(
      await serverCommand(["setup", "--preview-domain", "previews.example.com"], noDns),
    ).toEqual({ _tag: "ok" });
    expect(control.lines.join("\n")).toContain("Point *.previews.example.com at your HTTPS proxy");
    const env = readEnv(activeFile(configDir, "server.env"));
    expect(env.get("MEND_PREVIEW_DOMAIN")).toBe("previews.example.com");
    expect(env.has("MEND_PREVIEW_TAILNET_HOSTNAME")).toBe(false);
    expect(env.has("MEND_PREVIEW_TAILNET_PORTS")).toBe(false);
    expect(fs.readFileSync(activeFile(configDir, "compose.preview.yaml"), "utf8")).not.toContain(
      "MEND_PREVIEW_TAILNET_HOSTNAME",
    );
  });

  it("takes a tailnet name on a loopback bind only for this machine", async () => {
    const { configDir, runtime } = await onTailnet("tailnet-url");
    const active = activeDirectory(configDir);
    expect(
      await serverCommand(
        ["setup", "--url", `https://other-box.${TAILNET}`, "--preview-tailnet"],
        runtime,
      ),
    ).toEqual({
      _tag: "error",
      message: `--url https://other-box.${TAILNET} is another machine's name on the tailnet; this machine is mend-box.${TAILNET}. Use https://mend-box.${TAILNET}, served by tailscale serve on this machine.`,
    });
    expect(activeDirectory(configDir)).toBe(active);
  });

  it("behind tailscale serve, says to serve the gateway on a port of its own", async () => {
    const { configDir, tailscale } = await onTailnet("tailnet-gateway");
    const control = makeRuntime({ configDir, tailscale, gatewayLabel: "1" });
    expect(
      await serverCommand(["setup", "--t3-gateway", "--url", SERVED_ORIGIN], control.runtime),
    ).toEqual({ _tag: "ok" });
    expect(control.lines).toContain(
      `The t3code gateway answered at 127.0.0.1:3120, observed from this machine. It is published on 127.0.0.1:3120 only, as Mend's web port is, and tailscale serve in front of Mend does not reach it. T3 Code on this machine uses http://127.0.0.1:3120. For T3 Code on your other devices, serve it the same way on a port of its own, tailscale serve --bg --https=3120 http://127.0.0.1:3120, and add ${SERVED_ORIGIN}:3120 as the Remote link. Pair with a code from mend pair.`,
    );
  });

  it("refuses --exposure loopback with Mend's URL on the tailnet", async () => {
    const { configDir, runtime } = await onTailnet("tailnet-loopback");
    const active = activeDirectory(configDir);
    expect(
      await serverCommand(["setup", "--exposure", "loopback", "--url", SERVED_ORIGIN], runtime),
    ).toEqual({
      _tag: "error",
      message: `--exposure loopback contradicts --url ${SERVED_ORIGIN}: Mend is reached at a name beyond this machine.`,
    });
    expect(activeDirectory(configDir)).toBe(active);
  });

  it("refuses previews on the tailnet on a pinned server from before them, before anything changes", async () => {
    const { configDir } = await onTailnet("tailnet-old-image");
    const active = activeDirectory(configDir);
    const control = makeRuntime({
      configDir,
      tailscale: { status: TAILNET_STATUS, serve: null },
      previewsLabel: "",
    });
    expect(
      await serverCommand(["setup", "--url", SERVED_ORIGIN, "--preview-tailnet"], control.runtime),
    ).toEqual({
      _tag: "error",
      message:
        "Mend 0.23.0 predates previews on the tailnet (its image's dev.sealant.mend.previews label does not name tailnet-ports), and would refuse MEND_PREVIEW_TAILNET_PORTS at start. Upgrade the server to a version that has them with mend server upgrade --version <version>, then turn them on; or run mend server setup --no-preview-tailnet.",
    });
    expect(activeDirectory(configDir)).toBe(active);
    expect(control.commands.some(([, args]) => args.includes("up"))).toBe(false);
  });

  it("serves previews through tailscale serve with no edge, and prints the serve set, the Service and the six Tailscale steps once", async () => {
    const { configDir, control } = await onTailnet("tailnet-on");
    const said = await saidBy(control, ["--url", SERVED_ORIGIN, "--preview-tailnet"]);
    const served = activeDirectory(configDir);
    expect(serverJson(configDir)).toMatchObject({
      appUrl: SERVED_ORIGIN,
      preview: { mode: "tailnet", hostname: `mend-preview.${TAILNET}`, ports: range(20001, 20016) },
    });
    const env = readEnv(path.join(served, "server.env"));
    expect(env.get("MEND_PREVIEW_TAILNET_HOSTNAME")).toBe(`mend-preview.${TAILNET}`);
    expect(env.get("MEND_PREVIEW_TAILNET_PORTS")).toBe("20001-20016");
    expect(env.get("MEND_PREVIEW_PUBLISHED")).toBe("127.0.0.1:3130");
    expect(env.has("MEND_PREVIEW_DOMAIN")).toBe(false);
    const files = fs.readdirSync(served);
    expect(files).toContain("compose.preview.yaml");
    for (const edgeFile of ["Caddyfile.preview", "preview-certificate.pem", "preview-key.pem"])
      expect(files).not.toContain(edgeFile);
    expect(control.commands.some(([, args]) => args.includes("validate"))).toBe(false);
    const up = control.commands.findLast(([, args]) => args.includes("up"))?.[1] ?? [];
    expect(up).toContain(path.join(served, "compose.preview.yaml"));
    expect(control.commands.filter(([command]) => command === "tailscale")).toEqual([
      ["tailscale", ["status", "--json"]],
      ["tailscale", ["serve", "status", "--json"]],
    ]);
    expect(said).toEqual(
      expect.arrayContaining([
        `The preview gateway answered at 127.0.0.1:3130, observed from this machine. Its port is published there only; tailscale serve on this machine serves each preview at https://mend-preview.${TAILNET}:<port>.`,
        `Previews on the tailnet: each at https://mend-preview.${TAILNET}:<port>, a port each from 20001-20016, given when a preview is first opened. The gateway listens on 127.0.0.1:3130, and tailscale serve on this machine forwards each port to it.`,
      ]),
    );
    const head = said.findIndex((line) =>
      line.startsWith("Mend's container cannot reach tailscaled"),
    );
    expect(said[head]).toBe(
      "Mend's container cannot reach tailscaled, so setup does not run tailscale serve. Run these on this machine (tailscale serve status was not read here, so every port):",
    );
    expect(said.slice(head + 1, head + 17)).toEqual(range(20001, 20016).map(serveOn));
    expect(said[head + 17]).toBe(
      `In the Tailscale admin console, svc:mend-preview's definition lists these endpoints: ${range(
        20001,
        20016,
      )
        .map((port) => `tcp:${port}`)
        .join(",")}`,
    );
    const steps = said.slice(head + 19, head + 25);
    expect(steps.map((step) => step.slice(0, 5))).toEqual([
      "  1. ",
      "  2. ",
      "  3. ",
      "  4. ",
      "  5. ",
      "  6. ",
    ]);
    expect(steps.join("\n")).toContain("MagicDNS");
    expect(steps.join("\n")).toContain(
      '"your machine names and your tailnet DNS name will be published on a public ledger"',
    );
    expect(steps.join("\n")).toContain("svc:mend-preview");
    expect(steps.join("\n")).toContain("tag");
    expect(steps.join("\n")).toContain("Approval of this machine");
    expect(steps.join("\n")).toContain("Grants");
    expect(said[head + 25]).toBe(
      "Keep Funnel off for these ports: Funnel would open previews to the internet, outside your tailnet's grants.",
    );
  });

  it("on a rerun prints only what changed against the saved ports, then against what tailscale serve showed, and Funnel when it is on", async () => {
    const { configDir, control, tailscale } = await onTailnet("tailnet-rerun");
    await saidBy(control, ["--url", SERVED_ORIGIN, "--preview-tailnet"]);
    // Nothing changed and nothing read: nothing to say about tailscale serve.
    const unchanged = await saidBy(control, ["--yes"]);
    expect(unchanged.filter((line) => line.includes("tailscale serve --service"))).toEqual([]);
    expect(unchanged.some((line) => line.includes("What to turn on in Tailscale"))).toBe(false);

    const moved = await saidBy(control, ["--preview-tailnet-ports", "20001-20004,20020"]);
    expect(serverJson(configDir).preview.ports).toEqual([20001, 20002, 20003, 20004, 20020]);
    expect(readEnv(activeFile(configDir, "server.env")).get("MEND_PREVIEW_TAILNET_PORTS")).toBe(
      "20001-20004,20020",
    );
    expect(moved.filter((line) => line.includes("tailscale serve --service"))).toEqual([
      serveOn(20020),
      ...range(20005, 20016).map(serveOff),
    ]);
    expect(moved).toContain(
      "Mend's container cannot reach tailscaled, so setup does not run tailscale serve. Run these on this machine (tailscale serve status was not read here, so against the ports setup saved last time):",
    );
    expect(moved).toContain(
      "In the Tailscale admin console, svc:mend-preview's definition lists these endpoints: tcp:20001,tcp:20002,tcp:20003,tcp:20004,tcp:20020",
    );
    expect(moved.some((line) => line.includes("What to turn on in Tailscale"))).toBe(false);

    // What tailscale serve holds, read: two ports served, one with Funnel on, one stray, and one
    // served to something else.
    tailscale.serve = serviceServing([20001, 20002, 20099], [20002]);
    const observed = await saidBy(control, ["--yes"]);
    expect(observed.filter((line) => line.includes("tailscale serve --service"))).toEqual([
      serveOn(20003),
      serveOn(20004),
      serveOn(20020),
      serveOff(20099),
    ]);
    expect(observed).toContain(
      "Mend's container cannot reach tailscaled, so setup does not run tailscale serve. Run these on this machine (against what tailscale serve status on this machine showed):",
    );
    expect(observed).toContain(
      "Observed: Funnel is on for svc:mend-preview on port 20002, so that preview is open to the internet, not only to your tailnet. Turn Funnel off for it.",
    );

    tailscale.serve = serviceServing([20001, 20002, 20003, 20004, 20020]);
    expect(await saidBy(control, ["--yes"])).toContain(
      "Observed: tailscale serve on this machine serves svc:mend-preview on 20001-20004,20020, every preview port, to the gateway.",
    );
  });

  it("off, takes every port off tailscale serve and leaves nothing of the overlay", async () => {
    const { configDir, control } = await onTailnet("tailnet-off");
    await saidBy(control, ["--url", SERVED_ORIGIN, "--preview-tailnet-ports", "20001-20003"]);
    const off = await saidBy(control, ["--no-preview-tailnet"]);
    const head = off.indexOf(
      "Previews on the tailnet are off. Take svc:mend-preview off tailscale serve: run these on this machine (tailscale serve status was not read here, so against the ports setup saved last time):",
    );
    expect(head).toBeGreaterThanOrEqual(0);
    expect(off.slice(head + 1, head + 5)).toEqual([
      ...range(20001, 20003).map(serveOff),
      "Then remove svc:mend-preview in the Tailscale admin console.",
    ]);
    expect(serverJson(configDir)).not.toHaveProperty("preview");
    expect(fs.readdirSync(activeDirectory(configDir))).not.toContain("compose.preview.yaml");
    expect(readEnv(activeFile(configDir, "server.env")).has("MEND_PREVIEW_TAILNET_HOSTNAME")).toBe(
      false,
    );
  });

  it("reads a tailnet generation without the edge's files, and refuses one that has them", async () => {
    const { configDir, control } = await onTailnet("tailnet-generation");
    await saidBy(control, ["--url", SERVED_ORIGIN, "--preview-tailnet"]);
    const served = activeDirectory(configDir);
    await saidBy(control, ["--yes"]);
    expect(activeDirectory(configDir)).toBe(served);
    fs.writeFileSync(path.join(served, "Caddyfile.preview"), "*.example.net {\n}\n");
    expect(await serverCommand(["setup", "--yes"], control.runtime)).toEqual({
      _tag: "error",
      message:
        "Server generation is corrupt: compose.preview.yaml, Caddyfile.preview and the certificate copies do not match the persisted server config.",
    });
  });

  it.each([
    [
      "tailscale is not installed",
      { status: null, serve: null },
      "Observed: tailscale did not answer on this machine. Previews on the tailnet are served by tailscale serve here: install Tailscale and join this machine to your tailnet (tailscale up), then run mend server setup --preview-tailnet again.",
    ],
    [
      "Tailscale is stopped",
      { status: JSON.stringify({ BackendState: "Stopped", Self: {} }), serve: null },
      "Observed: Tailscale on this machine is not running. Start it (tailscale up), then run mend server setup --preview-tailnet again.",
    ],
    [
      "MagicDNS is off",
      { status: JSON.stringify({ BackendState: "Running", Self: {} }), serve: null },
      "Turn MagicDNS on in the Tailscale admin console (DNS), then run mend server setup --preview-tailnet again.",
    ],
  ])("refuses when %s, saying what to do, before anything changes", async (_, said, words) => {
    const { configDir, tailscale, runtime } = await onTailnet("tailnet-absent");
    tailscale.status = said.status;
    const active = activeDirectory(configDir);
    expect(
      await serverCommand(["setup", "--url", SERVED_ORIGIN, "--preview-tailnet"], runtime),
    ).toMatchObject({ _tag: "error", message: expect.stringContaining(words) });
    expect(activeDirectory(configDir)).toBe(active);
  });

  it.each([
    [
      ["--preview-tailnet", "--preview-domain", "previews.example.net"],
      "two ways to serve previews",
    ],
    [
      ["--preview-tailnet-ports", "20001", "--preview-certificate", "/c", "--preview-key", "/k"],
      "two ways to serve previews",
    ],
    [["--preview-tailnet", "--no-preview-tailnet"], "--no-preview-tailnet contradicts"],
    [
      ["--preview-tailnet-ports", "20001=p1"],
      '--preview-tailnet-ports: "20001=p1" pairs a port with a preview',
    ],
    [["--preview-tailnet-ports", "20003,20001"], "port 20001 comes after 20003"],
  ])("refuses %j", async (flags, words) => {
    const control = makeRuntime({ tailscale: { status: TAILNET_STATUS, serve: null } });
    expect(await serverCommand(["setup", ...flags], control.runtime)).toMatchObject({
      _tag: "error",
      message: expect.stringContaining(words),
    });
    expect(fs.existsSync(path.join(control.runtime.configDir, "active"))).toBe(false);
  });

  it.skipIf(!hasOpenssl)(
    "refuses a preview domain on Mend's own site on a pinned server from before it, before anything changes",
    async () => {
      const configDir = temporaryDirectory("same-site-old-image");
      const files = makeCertificate(path.dirname(configDir), ["*.previews.example.com"]);
      expect(await serverCommand(["setup", "--yes"], makeRuntime({ configDir }).runtime)).toEqual({
        _tag: "ok",
      });
      await saidBy(makeRuntime({ configDir }), ["--edge", "mend.example.com"]);
      const domain = [
        "--preview-domain",
        "previews.example.com",
        "--preview-certificate",
        files.certificate,
        "--preview-key",
        files.key,
      ];
      const active = activeDirectory(configDir);
      const old = makeRuntime({ configDir, previewsLabel: "tailnet-ports" });
      expect(await serverCommand(["setup", ...domain], old.runtime)).toEqual({
        _tag: "error",
        message:
          "Mend 0.23.0 predates a preview domain on Mend's own site (its image's dev.sealant.mend.previews label does not name same-site-domain), and would refuse MEND_PREVIEW_DOMAIN at start. Upgrade the server to a version that has it with mend server upgrade --version <version>, then turn it on; or run mend server setup --no-preview-domain.",
      });
      expect(activeDirectory(configDir)).toBe(active);
      await saidBy(makeRuntime({ configDir }), domain);
      expect(serverJson(configDir).preview).toMatchObject({ domain: "previews.example.com" });
    },
  );

  it.skipIf(!hasOpenssl)(
    "replaces a preview domain with the tailnet and says so; the tailnet needs no edge",
    async () => {
      const configDir = temporaryDirectory("tailnet-switch");
      const files = makeCertificate(path.dirname(configDir), ["*.previews.example.net"]);
      expect(await serverCommand(["setup", "--yes"], makeRuntime({ configDir }).runtime)).toEqual({
        _tag: "ok",
      });
      const control = makeRuntime({
        configDir,
        tailscale: { status: TAILNET_STATUS, serve: null },
      });
      await saidBy(control, ["--edge", "mend.example.test"]);
      await saidBy(control, [
        "--preview-domain",
        "previews.example.net",
        "--preview-certificate",
        files.certificate,
        "--preview-key",
        files.key,
      ]);
      const switched = await saidBy(control, ["--preview-tailnet"]);
      expect(switched).toContain(
        "Previews under previews.example.net move to the tailnet: the edge no longer serves them, and the certificate files stay where they are.",
      );
      expect(switched).toContain("This run changes:");
      expect(serverJson(configDir).preview).toEqual({
        mode: "tailnet",
        hostname: `mend-preview.${TAILNET}`,
        ports: range(20001, 20016),
      });
      for (const edgeFile of ["Caddyfile.preview", "preview-certificate.pem", "preview-key.pem"])
        expect(fs.readdirSync(activeDirectory(configDir))).not.toContain(edgeFile);
      // The edge was there for the domain; previews on the tailnet do not hold it.
      await saidBy(control, ["--no-edge", "--url", SERVED_ORIGIN]);
      expect(serverJson(configDir)).not.toHaveProperty("edgeHost");
      expect(serverJson(configDir).preview.mode).toBe("tailnet");
      expect(fs.readdirSync(activeDirectory(configDir))).toContain("compose.preview.yaml");
    },
  );

  it.skipIf(!hasOpenssl)(
    "reads a preview domain saved before the tailnet mode, with no mode, as the domain mode",
    async () => {
      const configDir = temporaryDirectory("preview-saved-before");
      const files = makeCertificate(path.dirname(configDir), ["*.previews.example.net"]);
      expect(await serverCommand(["setup", "--yes"], makeRuntime({ configDir }).runtime)).toEqual({
        _tag: "ok",
      });
      const control = makeRuntime({ configDir });
      await saidBy(control, ["--edge", "mend.example.test"]);
      await saidBy(control, [
        "--preview-domain",
        "previews.example.net",
        "--preview-certificate",
        files.certificate,
        "--preview-key",
        files.key,
      ]);
      const { mode: _mode, ...older } = serverJson(configDir).preview;
      fs.writeFileSync(
        activeFile(configDir, "server.json"),
        `${JSON.stringify({ ...serverJson(configDir), preview: older }, null, 2)}\n`,
      );
      expect(older).toEqual({ domain: "previews.example.net", ...files });
      const said = await saidBy(control, ["--yes"]);
      expect(said).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^Observed: .* is for \*\.previews\.example\.net, valid until /),
        ]),
      );
      expect(serverJson(configDir).preview).toEqual({
        mode: "domain",
        domain: "previews.example.net",
        ...files,
      });
      // The domain mode still needs the edge's site and its copies of the pair.
      fs.rmSync(activeFile(configDir, "Caddyfile.preview"));
      expect(await serverCommand(["setup", "--yes"], control.runtime)).toMatchObject({
        _tag: "error",
        message: expect.stringContaining("Server generation is corrupt: compose.preview.yaml"),
      });
    },
  );
});

describe("mend server setup, guided and unasked", () => {
  it("refuses a fresh install with no terminal and no flags, naming the flags, before anything", async () => {
    const control = makeRuntime();
    const result = await serverCommand(["setup"], control.runtime);
    expect(result).toMatchObject({ _tag: "error" });
    if (result._tag === "error") {
      // Setup's own words, not a storage failure: nothing is wrong with the filesystem.
      expect(result.message).toMatch(/^No terminal to ask on/);
      for (const flag of [
        "--yes",
        "--bind <address> --url <origin>",
        "--edge <host> --exposure public",
      ])
        expect(result.message).toContain(flag);
    }
    expect(control.commands).toEqual([]);
    expect(fs.existsSync(path.join(control.runtime.configDir, "active"))).toBe(false);
    // An install to keep needs no answer: a rerun with no flags repairs it as before.
    expect(await serverCommand(["setup", "--yes"], control.runtime)).toEqual({ _tag: "ok" });
    expect(
      await serverCommand(["setup"], makeRuntime({ configDir: control.runtime.configDir }).runtime),
    ).toEqual({
      _tag: "ok",
    });
  });

  it("--declare adds to what is saved, --undeclare takes one back, and flags say what they change", async () => {
    const configDir = temporaryDirectory("declare-additive");
    expect(await serverCommand(["setup", "--yes"], makeRuntime({ configDir }).runtime)).toEqual({
      _tag: "ok",
    });
    const run = (flags: ReadonlyArray<string>) => {
      const control = makeRuntime({ configDir });
      return serverCommand(["setup", ...flags], {
        ...control.runtime,
        probeSsh: async () => [],
      }).then((result) => ({ result, lines: control.lines }));
    };
    expect(
      (
        await run([
          "--edge",
          "mend.example.test",
          "--exposure",
          "public",
          "--ssh-bind",
          "0.0.0.0",
          "--declare",
          "workspace-ssh",
          "--declare",
          "core-private",
        ])
      ).result,
    ).toEqual({ _tag: "ok" });
    // One more statement, alone: the saved ones stay (it used to replace them, and a public
    // install then refused to start for the workspace-ssh it dropped).
    const added = await run(["--declare", "edge-tls"]);
    expect(added.result).toEqual({ _tag: "ok" });
    expect(serverJson(configDir).declared).toEqual(["workspace-ssh", "core-private", "edge-tls"]);
    expect(added.lines).toContain("This run changes:");
    expect(added.lines).toContain(
      "  you declared: workspace-ssh, core-private → workspace-ssh, core-private, edge-tls",
    );
    expect((await run(["--undeclare", "core-private"])).result).toEqual({ _tag: "ok" });
    expect(serverJson(configDir).declared).toEqual(["workspace-ssh", "edge-tls"]);
    // One flag on an existing install keeps everything else.
    const gateway = makeRuntime({ configDir, gatewayLabel: "1" });
    expect(
      await serverCommand(["setup", "--t3-gateway"], {
        ...gateway.runtime,
        probeSsh: async () => [],
      }),
    ).toEqual({ _tag: "ok" });
    expect(serverJson(configDir)).toMatchObject({
      edgeHost: "mend.example.test",
      exposure: "public",
      sshBind: "0.0.0.0",
      declared: ["workspace-ssh", "edge-tls"],
      t3GatewayPort: 3120,
    });
    expect(gateway.lines).toContain(
      "  T3 Code gateway: off → on, at http://127.0.0.1:3120, this machine only",
    );
    for (const [flags, reason] of [
      [["--declare", "edge-tls", "--undeclare", "edge-tls"], "both name edge-tls"],
      [["--declare", "none", "--undeclare", "edge-tls"], "drop --undeclare"],
      [["--undeclare", "none"], "--undeclare takes"],
      [["--origin", "none", "--origin", "https://a.example"], "goes alone"],
    ] as const)
      expect((await run(flags)).result).toMatchObject({
        _tag: "error",
        message: expect.stringContaining(reason),
      });
  });

  it("guides a fresh install on a terminal and runs the flags its answers became", async () => {
    const control = makeRuntime();
    const transcript: Array<string> = [];
    const result = await serverCommand(["setup"], {
      ...control.runtime,
      // access: this computer · extras: none · install: yes
      prompter: scriptedPrompter(["1", "none", ""], transcript),
    });
    expect(result).toEqual({ _tag: "ok" });
    expect(serverJson(control.runtime.configDir)).toMatchObject({
      bind: "127.0.0.1",
      appUrl: "http://localhost:3105",
      exposure: "loopback",
    });
    expect(control.lines).toContain("Same as: mend server setup --exposure loopback");
    expect(control.lines).toContain("Mend 0.23.0 is reachable at http://localhost:3105");
    expect(control.lines).not.toContain("This run changes:");
    expect(transcript.at(-1)).toBe("Install Mend now? [Y/n] ");
  });

  it("offers to remove an earlier install's leftovers before the first question, and goes on after a yes", async () => {
    const daemon = new DockerProtocol();
    daemon.networks.set("mend_default", { "com.docker.compose.project": "mend" });
    const control = makeRuntime({ daemon });
    const transcript: Array<string> = [];
    const result = await serverCommand(["setup"], {
      ...control.runtime,
      // remove: yes · access: this computer · extras: none · install: yes
      prompter: scriptedPrompter(["y", "1", "none", ""], transcript),
    });
    expect(result).toEqual({ _tag: "ok" });
    expect(transcript[0]).toBe("Remove it now? [y/N] y");
    expect(control.lines).toEqual(
      expect.arrayContaining([
        "Docker context default holds what an earlier Mend install left, and no installation owns it:",
        "  network mend_default",
        "Setup does not install beside it.",
        "removed network mend_default",
        "Mend 0.23.0 is reachable at http://localhost:3105",
      ]),
    );
    expect(
      control.lines.indexOf("removed network mend_default") <
        control.lines.indexOf("Mend 0.23.0 is reachable at http://localhost:3105"),
    ).toBe(true);
  });

  it("leaves an earlier install's leftovers on Enter, names its volumes as data, and says what removes them", async () => {
    const daemon = new DockerProtocol();
    const compose = { "com.docker.compose.project": "mend" };
    daemon.networks.set("mend_default", compose);
    daemon.volumes.set("mend_mend-postgres", compose);
    daemon.volumes.set("mend-control", { [SERVER_VOLUME_OWNER_LABEL]: "an-identity-long-gone" });
    const control = makeRuntime({ daemon });
    const transcript: Array<string> = [];
    const result = await serverCommand(["setup"], {
      ...control.runtime,
      prompter: scriptedPrompter([""], transcript),
    });
    expect(result).toEqual({ _tag: "ok" });
    expect(transcript).toEqual(["Remove them now? [y/N] "]);
    expect(control.lines).toEqual(
      expect.arrayContaining([
        "Docker context default holds what an earlier Mend install left, and no installation owns them:",
        "  network mend_default",
        "  2 volumes (mend_mend-postgres, mend-control)",
        "The volumes may hold that install's data (its database, repositories and captures). Removing them deletes that data for good. To keep it, put that install's Mend config directory (identity.env and generations) back where it was and run mend server setup: setup takes up the volumes its identity owns.",
        "Nothing changed. To remove them later: DOCKER_CONTEXT=default mend uninstall --server, then run mend server setup again.",
      ]),
    );
    expect([...daemon.networks.keys()]).toEqual(["mend_default"]);
    expect([...daemon.volumes.keys()]).toEqual(["mend_mend-postgres", "mend-control"]);
    expect(fs.existsSync(path.join(control.runtime.configDir, "identity.env"))).toBe(false);
  });

  it("does not offer to remove a same-named network that is not Mend's: setup names it before the first question", async () => {
    const daemon = new DockerProtocol();
    daemon.networks.set("mend_default", null);
    const control = makeRuntime({ daemon });
    const transcript: Array<string> = [];
    const result = await serverCommand(["setup"], {
      ...control.runtime,
      prompter: scriptedPrompter(["1", "", "", "", "", ""], transcript),
    });
    expect(result).toMatchObject({
      _tag: "error",
      message: expect.stringContaining(
        "has a network named mend_default that is not Mend's: it carries no labels.",
      ),
    });
    // Refused up front: no question asked, so no answer is thrown away.
    expect(transcript).toEqual([]);
    expect([...daemon.networks.keys()]).toEqual(["mend_default"]);
  });

  it("says a Docker that cannot list its volumes before the first question, assuming no absence", async () => {
    const daemon = new DockerProtocol();
    daemon.response = (args) =>
      args.includes("volume") && args.includes("ls")
        ? { status: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" }
        : undefined;
    const control = makeRuntime({ daemon });
    const transcript: Array<string> = [];
    const result = await serverCommand(["setup"], {
      ...control.runtime,
      prompter: scriptedPrompter(["1", "", "", "", "", ""], transcript),
    });
    expect(result).toMatchObject({
      _tag: "error",
      message: expect.stringContaining("Check Docker access and the selected context"),
    });
    expect(transcript).toEqual([]);
  });

  it("after a removal Docker refused, says to stop what uses it and run setup again", async () => {
    const daemon = new DockerProtocol();
    daemon.networks.set("mend_default", { "com.docker.compose.project": "mend" });
    // Something joined the network between the look and the removal.
    daemon.response = (args) =>
      args.includes("network") && args.includes("rm")
        ? {
            status: 1,
            stdout: "",
            stderr: "error while removing network: network has active endpoints",
          }
        : undefined;
    const control = makeRuntime({ daemon });
    const transcript: Array<string> = [];
    const result = await serverCommand(["setup"], {
      ...control.runtime,
      prompter: scriptedPrompter(["y"], transcript),
    });
    expect(result).toEqual({
      _tag: "error",
      message:
        "Setup stopped: could not remove network mend_default: error while removing network: network has active endpoints. Stop what uses it, then run mend server setup again: it offers to remove what is left.",
    });
    expect(transcript).toEqual(["Remove it now? [y/N] y"]);
  });

  it("on a terminal that draws, keeps the guide on one rail and shows Docker's progress only after it", async () => {
    const control = makeRuntime({
      hostKernel: UBUNTU_REFUSES,
      hostKernelAllowed: UBUNTU_ALLOWS,
      missingImages: [HOST_HELPER_IMAGE],
      gatewayLabel: "1",
    });
    const drawn: Array<string> = [];
    let open = false;
    const shownWhileOpen: Array<ReadonlyArray<string>> = [];
    const ui: GuideUi = {
      intro: (title) => {
        open = true;
        drawn.push(`intro ${title}`);
      },
      outro: (message) => {
        open = false;
        drawn.push(`outro ${message}`);
      },
      cancel: (message) => {
        open = false;
        drawn.push(`cancel ${message}`);
      },
      note: (title) => drawn.push(`note ${title}`),
      message: (text) => drawn.push(`message ${text}`),
      info: (text) => drawn.push(`info ${text}`),
      warn: (text) => drawn.push(`warn ${text}`),
      // Every question takes the answer Enter takes.
      select: async (question, options, initial) => {
        drawn.push(`select ${question}`);
        return options[initial]?.value ?? null;
      },
      multiselect: async (question, options, initial) => {
        drawn.push(`multiselect ${question}`);
        return initial.flatMap((index) => {
          const opt = options[index];
          return opt === undefined ? [] : [opt.value];
        });
      },
      confirm: async (question, initial) => {
        drawn.push(`confirm ${question}`);
        return initial;
      },
      text: async (question, { preferred }) => {
        drawn.push(`text ${question}`);
        return preferred ?? null;
      },
    };
    const result = await serverCommand(["setup"], {
      ...control.runtime,
      prompter: async () => {
        throw new Error("a terminal that draws is never asked for a typed line");
      },
      guideUi: async () => ui,
      run: (command, args, options) => {
        if (open && options?.stdout !== undefined) shownWhileOpen.push(args);
        return control.runtime.run(command, args, options);
      },
    });
    expect(result).toEqual({ _tag: "ok" });
    expect(serverJson(control.runtime.configDir)).toMatchObject({ exposure: "loopback" });
    expect(drawn[0]).toBe("intro Mend server setup");
    expect(drawn).not.toContain("message Pulling " + HOST_HELPER_IMAGE);
    expect(drawn).toContain("multiselect Extras to include");
    expect(drawn).toContain("note Ready to install");
    expect(drawn).toContain("confirm Install Mend now?");
    expect(drawn).toContain("confirm Allow Docker workspaces on this server?");
    expect(drawn.at(-1)).toBe("outro Installing Mend.");
    // The helper's pull ran while the guide talked, its progress kept off the rail.
    expect(shownWhileOpen).toEqual([]);
    expect(control.commands.some(([, args]) => args.includes("pull"))).toBe(true);
    // Setup's own lines after the answers are plain lines again.
    expect(control.lines).toContain("Mend 0.23.0 is reachable at http://localhost:3105");
    expect(control.lines).not.toContain("Same as: mend server setup --exposure loopback");
  });

  it("closes the drawn rail with Nothing changed when the person stops", async () => {
    const control = makeRuntime();
    const drawn: Array<string> = [];
    const stopping: GuideUi = {
      intro: (title) => drawn.push(`intro ${title}`),
      outro: (message) => drawn.push(`outro ${message}`),
      cancel: (message) => drawn.push(`cancel ${message}`),
      note: () => {},
      message: () => {},
      info: () => {},
      warn: () => {},
      select: async () => null,
      confirm: async () => null,
      text: async () => null,
    };
    const result = await serverCommand(["setup"], {
      ...control.runtime,
      prompter: async () => null,
      guideUi: async () => stopping,
    });
    expect(result).toEqual({ _tag: "ok" });
    expect(drawn).toEqual(["intro Mend server setup", "cancel Nothing changed."]);
    expect(control.lines).not.toContain("Nothing changed.");
    expect(fs.existsSync(path.join(control.runtime.configDir, "active"))).toBe(false);
  });

  it("asks about Ubuntu Docker workspaces only after answers are confirmed, pulling only the helper, and not again", async () => {
    const control = makeRuntime({ hostKernel: UBUNTU_REFUSES, hostKernelAllowed: UBUNTU_ALLOWS });
    const transcript: Array<string> = [];
    const scripted = scriptedPrompter(["1", "none", "", ""], transcript);
    let imageWorkBeforeQuestion: ReadonlyArray<ReadonlyArray<string>> | null = null;
    const result = await serverCommand(["setup"], {
      ...control.runtime,
      // access: this computer · extras: none · install: yes · allow Docker workspaces: yes
      prompter: async (prompt) => {
        if (prompt === "Allow Docker workspaces on this server? [Y/n] ") {
          imageWorkBeforeQuestion = control.commands
            .map(([, args]) => args)
            .filter((args) => args[2] === "image" || args[2] === "pull" || args[2] === "run");
        }
        return scripted(prompt);
      },
    });
    expect(result).toEqual({ _tag: "ok" });
    expect(transcript[0]).toContain("1-3 [1]: 1");
    expect(transcript.at(-1)).toBe("Allow Docker workspaces on this server? [Y/n] ");
    expect(
      transcript.filter((line) => line.startsWith("Allow Docker workspaces on this server?")),
    ).toHaveLength(1);
    // Before the question: the helper image and its probe, nothing of the release.
    expect(imageWorkBeforeQuestion).not.toBeNull();
    for (const args of imageWorkBeforeQuestion ?? []) expect(args).toContain(HOST_HELPER_IMAGE);
    expect(privilegedRuns(control)).toHaveLength(1);
    expect(control.lines).not.toContain(USERNS_REMINDER);
  });

  it("probes the host's kernel through the guard image the Mend image names, so it pulls nothing extra", () => {
    const dockerfile = fs.readFileSync(
      path.join(import.meta.dirname, "..", "..", "..", "Dockerfile"),
      "utf8",
    );
    expect(/^ARG MEND_NETWORK_GUARD_IMAGE=(\S+)$/m.exec(dockerfile)?.[1]).toBe(NETWORK_GUARD_IMAGE);
    expect(HOST_HELPER_IMAGE).toBe(NETWORK_GUARD_IMAGE);
  });

  it("guides a rerun: shows what is saved, changes one thing, keeps the rest and every declaration", async () => {
    const configDir = temporaryDirectory("guided-rerun");
    expect(await serverCommand(["setup", "--yes"], makeRuntime({ configDir }).runtime)).toEqual({
      _tag: "ok",
    });
    expect(
      await serverCommand(
        [
          "setup",
          "--edge",
          "mend.example.test",
          "--exposure",
          "public",
          "--tenancy",
          "multi",
          "--ssh-bind",
          "0.0.0.0",
          "--origin",
          "https://box.tail1234.ts.net:8443",
          "--declare",
          "workspace-ssh",
          "--declare",
          "core-private",
        ],
        { ...makeRuntime({ configDir }).runtime, probeSsh: async () => [] },
      ),
    ).toEqual({ _tag: "ok" });
    const before = serverJson(configDir);
    const control = makeRuntime({ configDir, gatewayLabel: "1" });
    const transcript: Array<string> = [];
    // change something · the T3 Code gateway (3rd) · yes · no host of its own · nothing else ·
    // apply
    expect(
      await serverCommand(["setup"], {
        ...control.runtime,
        probeSsh: async () => [],
        prompter: scriptedPrompter(["2", "3", "y", "", "", ""], transcript),
      }),
    ).toEqual({ _tag: "ok" });
    expect(control.lines).toContain(
      "Currently: public HTTPS at mend.example.test, VS Code SSH from other machines on, T3 gateway off.",
    );
    expect(control.lines).toContain("Same as: mend server setup --t3-gateway");
    expect(serverJson(configDir)).toEqual({ ...before, t3GatewayPort: 3120 });
  });

  it("refuses to apply answers when another setup changed the install meanwhile", async () => {
    const configDir = temporaryDirectory("guided-race");
    expect(
      await serverCommand(
        ["setup", "--yes", "--tenancy", "single"],
        makeRuntime({ configDir }).runtime,
      ),
    ).toEqual({ _tag: "ok" });
    // keep it as it is · apply
    const answers = ["1", ""];
    const control = makeRuntime({ configDir });
    const result = await serverCommand(["setup"], {
      ...control.runtime,
      prompter: async () => {
        // While the person answers, a script changes the install: the lock is not held here.
        if (answers.length === 1)
          expect(
            await serverCommand(
              ["setup", "--tenancy", "multi"],
              makeRuntime({ configDir }).runtime,
            ),
          ).toEqual({ _tag: "ok" });
        return answers.shift() ?? null;
      },
    });
    expect(result).toMatchObject({
      _tag: "error",
      message: expect.stringContaining("The install changed while you answered"),
    });
    expect(serverJson(configDir)).toMatchObject({ tenancy: "multi" });
  });

  it("changing a private install's URL keeps SSH on loopback, in the files too (review 664-1)", async () => {
    const control = makeRuntime();
    const { configDir } = control.runtime;
    const runtime = {
      ...control.runtime,
      probeSsh: async () => [],
      localAddresses: () => ["192.168.1.20"],
    };
    expect(
      await serverCommand(
        [
          "setup",
          "--bind",
          "192.168.1.20",
          "--url",
          "http://192.168.1.20:3105",
          "--ssh-bind",
          "127.0.0.1",
          "--exposure",
          "private",
        ],
        runtime,
      ),
    ).toEqual({ _tag: "ok" });
    // change · reach · network · the same address · a new URL · SSH: enter keeps it on this
    // machine · nothing else · apply
    const lines: Array<string> = [];
    expect(
      await serverCommand(["setup"], {
        ...runtime,
        writeLine: (line) => lines.push(line),
        prompter: scriptedPrompter(["2", "1", "2", "", "http://mend.lan:3105", "", "", ""], []),
      }),
    ).toEqual({ _tag: "ok" });
    expect(lines).toContain("Same as: mend server setup --url http://mend.lan:3105");
    expect(serverJson(configDir)).toMatchObject({
      appUrl: "http://mend.lan:3105",
      bind: "192.168.1.20",
      sshBind: "127.0.0.1",
    });
    expect(readEnv(activeFile(configDir, "server.env")).get("MEND_SSH_BIND_HOST")).toBe(
      "127.0.0.1",
    );
  });

  it("the documented extra localhost origin does not block going back to this machine (review 664-2)", async () => {
    const control = makeRuntime();
    const { configDir } = control.runtime;
    const runtime = { ...control.runtime, probeSsh: async () => [] };
    expect(
      await serverCommand(
        [
          "setup",
          "--bind",
          "0.0.0.0",
          "--url",
          "http://mend-host:3105",
          "--origin",
          "http://localhost:3105",
        ],
        runtime,
      ),
    ).toEqual({ _tag: "ok" });
    // change · reach · just this machine · nothing else · apply
    expect(
      await serverCommand(["setup"], {
        ...runtime,
        prompter: scriptedPrompter(["2", "1", "1", "", ""], []),
      }),
    ).toEqual({ _tag: "ok" });
    expect(serverJson(configDir)).toMatchObject({
      bind: "127.0.0.1",
      appUrl: "http://localhost:3105",
      allowedOrigins: [],
      exposure: "loopback",
    });
  });

  it("stopping the guide changes nothing", async () => {
    const control = makeRuntime();
    expect(
      await serverCommand(["setup"], {
        ...control.runtime,
        prompter: scriptedPrompter(["2"], []),
      }),
    ).toEqual({ _tag: "ok" });
    expect(control.lines.at(-1)).toBe("Nothing changed.");
    expect(fs.existsSync(path.join(control.runtime.configDir, "active"))).toBe(false);
  });
});

/** One IPv4 interface address, as `os.networkInterfaces()` gives it. */
const v4 = (address: string, cidr: string, internal = false) => ({
  address,
  netmask: Array.from({ length: 4 }, (_, index) => {
    const bits = Math.max(0, Math.min(8, Number(cidr.split("/")[1]) - index * 8));
    return 256 - 2 ** (8 - bits);
  }).join("."),
  family: "IPv4" as const,
  mac: "00:00:00:00:00:00",
  internal,
  cidr,
});

/** What another Mend's health says: Docker Desktop's 0.27.4 in the RC on a Mac. */
const OTHER_MEND = JSON.stringify({ status: "ok", version: "0.27.4" });

/** A runtime whose random bytes are fixed, so the install's instance id is known before it runs. */
const fixedSecrets = (control: RuntimeControl): ServerSetupRuntime => ({
  ...control.runtime,
  randomBytes: (size) => Buffer.alloc(size, 7),
});
/** `instanceIdOf` of the Better Auth secret `fixedSecrets` gives: bytes 128 to 160, as hex. */
const FIXED_INSTANCE = instanceIdOf("07".repeat(32));

describe("mend server setup beside another server (the RC on a Mac with two Docker engines)", () => {
  // The same vector is in apps/api/src/instance-id.test.ts: setup and the server must agree.
  it("derives the instance id the server reports", () => {
    expect(instanceIdOf("ab".repeat(32))).toBe("95478bc04554a28d7584e2e232e451e0");
  });

  it("refuses a web port another Mend holds, naming it, before anything is pulled or written", async () => {
    const control = makeRuntime({ healthAt: { "http://127.0.0.1:3105": OTHER_MEND } });
    const asked: Array<string> = [];
    const result = await serverCommand(["setup", "--yes"], {
      ...control.runtime,
      portTaken: async (port, address) => {
        asked.push(`${address}:${port}`);
        return port === 3105 || port === 2222;
      },
    });
    expect(result).toEqual({
      _tag: "error",
      message:
        "127.0.0.1:3105, Mend's web port, is taken: another Mend, 0.27.4, answers there. 127.0.0.1:2222, workspace SSH, is taken: something else listens there. Setup changed nothing. Choose other ports with --port <n> --ssh-port <n>, or stop what holds them, then run mend server setup again.",
    });
    expect(asked).toEqual(["127.0.0.1:3105", "127.0.0.1:2222"]);
    expect(control.commands.some(([, args]) => args.includes("pull") || args.includes("up"))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(control.runtime.configDir, "active"))).toBe(false);
  });

  it("checks where the ports are published, and leaves the ports its own install publishes", async () => {
    const configDir = temporaryDirectory("ports-own");
    expect(await serverCommand(["setup", "--yes"], makeRuntime({ configDir }).runtime)).toEqual({
      _tag: "ok",
    });
    const asked: Array<string> = [];
    const rerun = makeRuntime({ configDir, unreachable: ["http://10.0.0.52:3115"] });
    const taken = {
      ...rerun.runtime,
      portTaken: async (port: number, address?: string) => {
        asked.push(`${address}:${port}`);
        return true;
      },
    };
    // Its own ports: compose frees them when it recreates Mend.
    expect(await serverCommand(["setup", "--yes"], taken)).toEqual({ _tag: "ok" });
    expect(asked).toEqual([]);
    // A port it does not publish yet is checked where it is to be published.
    const moved = await serverCommand(
      ["setup", "--bind", "10.0.0.52", "--url", "http://10.0.0.52:3115", "--port", "3115"],
      taken,
    );
    expect(moved).toMatchObject({
      _tag: "error",
      message: expect.stringContaining(
        "10.0.0.52:3115, Mend's web port, is taken: something else listens there.",
      ),
    });
    expect(moved).toMatchObject({ message: expect.stringContaining("with --port <n>,") });
    expect(asked).toEqual(["10.0.0.52:3115"]);
  });

  it("does not take another Mend's health for its own: another version", async () => {
    const control = makeRuntime({ healthBody: OTHER_MEND });
    const result = await serverCommand(["setup", "--yes"], control.runtime);
    expect(result).toEqual({
      _tag: "error",
      message:
        "Mend started, but http://localhost:3105/api/health is not the Mend setup just started: Mend 0.27.4 answers there, not 0.23.0. When another server holds port 3105 on this machine (another Docker engine, an older install), Docker cannot publish this one there. Choose another port with --port <n>, or stop what holds it, then run mend server setup again.",
    });
    expect(control.lines.some((line) => line.includes("is reachable at"))).toBe(false);
  });

  it("does not take another Mend's health for its own: the same version, another install", async () => {
    const other = makeRuntime({
      healthBody: JSON.stringify({ status: "ok", version: "0.23.0", instance: "f".repeat(32) }),
    });
    expect(await serverCommand(["setup", "--yes"], fixedSecrets(other))).toMatchObject({
      _tag: "error",
      message: expect.stringContaining(
        "is not the Mend setup just started: another Mend install, 0.23.0, answers there.",
      ),
    });
    const own = makeRuntime({
      healthBody: JSON.stringify({ status: "ok", version: "0.23.0", instance: FIXED_INSTANCE }),
    });
    expect(await serverCommand(["setup", "--yes"], fixedSecrets(own))).toEqual({ _tag: "ok" });
    expect(own.lines).toContain("Mend 0.23.0 is reachable at http://localhost:3105");
  });

  it("--context chooses the engine and answers no question: the guide still asks", async () => {
    const contexts = [
      {
        Name: "desktop-linux",
        DockerEndpoint: "unix:///Users/a/.docker/run/docker.sock",
        Current: true,
      },
      {
        Name: "orbstack",
        DockerEndpoint: "unix:///Users/a/.orbstack/run/docker.sock",
        Current: false,
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n");
    const control = makeRuntime({
      platform: "darwin",
      contextList: `${contexts}\n`,
      inspectedEndpoint: "unix:///Users/a/.orbstack/run/docker.sock",
    });
    const transcript: Array<string> = [];
    const result = await serverCommand(["setup", "--context", "orbstack"], {
      ...control.runtime,
      // access: this computer · extras: none · install: yes
      prompter: scriptedPrompter(["1", "none", ""], transcript),
    });
    expect(result).toEqual({ _tag: "ok" });
    expect(transcript[0]).toContain("1-3 [1]: 1");
    expect(transcript.at(-1)).toBe("Install Mend now? [Y/n] ");
    expect(serverJson(control.runtime.configDir)).toMatchObject({ dockerContext: "orbstack" });
    // The equivalent command picks the same engine.
    expect(control.lines).toContain(
      "Same as: mend server setup --exposure loopback --context orbstack",
    );

    // No terminal: refused, as with no flags at all.
    const unasked = makeRuntime();
    expect(
      await serverCommand(
        ["setup", "--context", "orbstack", "--docker-socket", "/s.sock"],
        unasked.runtime,
      ),
    ).toMatchObject({ _tag: "error", message: expect.stringMatching(/^No terminal to ask on/) });
    expect(unasked.commands).toEqual([]);
    // A bad engine flag is said before any question.
    const asked: Array<string> = [];
    expect(
      await serverCommand(["setup", "--context"], {
        ...makeRuntime().runtime,
        prompter: scriptedPrompter([], asked),
      }),
    ).toEqual({ _tag: "error", message: "--context needs a value." });
    expect(asked).toEqual([]);
  });

  it("DOCKER_CONTEXT picks a fresh install's engine; an install stays on its own", async () => {
    const configDir = temporaryDirectory("docker-context");
    const fresh = makeRuntime({ configDir });
    expect(
      await serverCommand(["setup", "--yes"], {
        ...fresh.runtime,
        dockerContextVariable: "orbstack",
      }),
    ).toEqual({ _tag: "ok" });
    expect(serverJson(configDir)).toMatchObject({ dockerContext: "orbstack" });
    expect(fresh.lines).toContain(
      'Using Docker context "orbstack" (unix:///var/run/docker.sock), from DOCKER_CONTEXT',
    );
    const rerun = makeRuntime({ configDir, daemon: fresh.daemon });
    expect(
      await serverCommand(["setup", "--yes"], {
        ...rerun.runtime,
        dockerContextVariable: "desktop-linux",
      }),
    ).toEqual({ _tag: "ok" });
    expect(serverJson(configDir)).toMatchObject({ dockerContext: "orbstack" });
    expect(rerun.lines).toContain(
      'DOCKER_CONTEXT is "desktop-linux"; this install runs on Docker context "orbstack", where its data is, and stays there. Running Mend in another Docker engine is a new install: mend uninstall --server removes this one, its data included, then mend server setup there.',
    );
  });

  /** Docker Desktop, current, beside OrbStack: the owner's Mac. */
  const TWO_ENGINES = `${[
    {
      Name: "desktop-linux",
      DockerEndpoint: "unix:///Users/a/.docker/run/docker.sock",
      Current: true,
    },
    {
      Name: "orbstack",
      DockerEndpoint: "unix:///Users/a/.orbstack/run/docker.sock",
      Current: false,
    },
    { Name: "box", DockerEndpoint: "ssh://yiannis@box.example", Current: false },
  ]
    .map((row) => JSON.stringify(row))
    .join("\n")}\n`;
  const TWO_ANSWER = { "desktop-linux": "Docker Desktop", orbstack: "OrbStack" } as const;
  it("one Docker engine answers: no question, runs quietly", async () => {
    const control = makeRuntime();
    const transcript: Array<string> = [];
    expect(
      await serverCommand(["setup"], {
        ...control.runtime,
        // access: this computer · extras: none · install: yes
        prompter: scriptedPrompter(["1", "none", ""], transcript),
      }),
    ).toEqual({ _tag: "ok" });
    expect(control.lines).not.toContain("Which Docker should Mend run in?");
    expect(transcript[0]).toContain("1-3 [1]: 1");
    expect(
      control.lines.indexOf(
        "Mend server setup. A few questions; enter takes the answer in brackets.",
      ),
    ).toBe(0);
    expect(control.lines).toContain("Same as: mend server setup --exposure loopback");
  });

  it("two Docker engines answer: asked first, the current one in brackets, and the choice carried into the flags", async () => {
    const control = makeRuntime({
      platform: "darwin",
      contextList: TWO_ENGINES,
      engines: TWO_ANSWER,
      inspectedEndpoint: "unix:///Users/a/.orbstack/run/docker.sock",
    });
    const transcript: Array<string> = [];
    expect(
      await serverCommand(["setup"], {
        ...control.runtime,
        // engine: OrbStack · access: this computer · extras: none · install: yes
        prompter: scriptedPrompter(["2", "1", "none", ""], transcript),
      }),
    ).toEqual({ _tag: "ok" });
    expect(transcript[0]).toBe("  1 or 2 [1]: 2");
    expect(control.lines).toContain("Which Docker should Mend run in?");
    expect(control.lines).toContain(
      "  1. desktop-linux (the current context) · Docker Desktop · socket /Users/a/.docker/run/docker.sock · nothing of Mend's here yet",
    );
    expect(control.lines).toContain(
      "  2. orbstack · OrbStack · socket /Users/a/.orbstack/run/docker.sock · nothing of Mend's here yet",
    );
    // A remote context is said, not offered: the server's health would report another machine.
    expect(control.lines).toContain(
      "Observed: Docker context box is on another machine (ssh://yiannis@box.example); Mend runs in a Docker engine on this machine only.",
    );
    expect(serverJson(control.runtime.configDir)).toMatchObject({ dockerContext: "orbstack" });
    expect(new Set(checkedIn(control))).toEqual(new Set(["orbstack"]));
    expect(control.lines).toContain(
      "Same as: mend server setup --exposure loopback --context orbstack",
    );
    // A remote context is never pinged.
    expect(control.commands.some(([, args]) => args[1] === "box" && args[0] === "--context")).toBe(
      false,
    );
  });

  it("Enter keeps the current Docker engine, and the command still names it", async () => {
    const control = makeRuntime({
      platform: "darwin",
      contextList: TWO_ENGINES,
      engines: TWO_ANSWER,
      inspectedEndpoint: "unix:///Users/a/.docker/run/docker.sock",
    });
    const transcript: Array<string> = [];
    expect(
      await serverCommand(["setup"], {
        ...control.runtime,
        prompter: scriptedPrompter(["", "1", "none", ""], transcript),
      }),
    ).toEqual({ _tag: "ok" });
    expect(serverJson(control.runtime.configDir)).toMatchObject({
      dockerContext: "desktop-linux",
    });
    expect(control.lines).toContain(
      "Same as: mend server setup --exposure loopback --context desktop-linux",
    );
  });

  it("a current engine that does not answer is said, and the one that does is used unasked", async () => {
    const control = makeRuntime({
      platform: "darwin",
      contextList: TWO_ENGINES,
      engines: { "desktop-linux": null, orbstack: "OrbStack" },
      inspectedEndpoint: "unix:///Users/a/.orbstack/run/docker.sock",
    });
    expect(
      await serverCommand(["setup"], {
        ...control.runtime,
        prompter: scriptedPrompter(["1", "none", ""], []),
      }),
    ).toEqual({ _tag: "ok" });
    expect(control.lines).not.toContain("Which Docker should Mend run in?");
    expect(control.lines).toContain(
      "Observed: Docker context desktop-linux (socket /Users/a/.docker/run/docker.sock) did not answer; start it and run mend server setup again to choose it.",
    );
    expect(serverJson(control.runtime.configDir)).toMatchObject({ dockerContext: "orbstack" });
    // Setup unasked would take the current context, so the command names the one used.
    expect(control.lines).toContain(
      "Same as: mend server setup --exposure loopback --context orbstack",
    );
  });

  it("a rerun keeps its saved engine and says so, with no engine question", async () => {
    const configDir = temporaryDirectory("guided-engine-rerun");
    const first = makeRuntime({
      configDir,
      platform: "darwin",
      contextList: TWO_ENGINES,
      engines: TWO_ANSWER,
      inspectedEndpoint: "unix:///Users/a/.orbstack/run/docker.sock",
    });
    expect(await serverCommand(["setup", "--yes", "--context", "orbstack"], first.runtime)).toEqual(
      { _tag: "ok" },
    );
    const rerun = makeRuntime({
      configDir,
      daemon: first.daemon,
      platform: "darwin",
      contextList: TWO_ENGINES,
      engines: TWO_ANSWER,
      inspectedEndpoint: "unix:///Users/a/.orbstack/run/docker.sock",
    });
    const transcript: Array<string> = [];
    expect(
      await serverCommand(["setup"], {
        ...rerun.runtime,
        // keep it as it is · apply
        prompter: scriptedPrompter(["", ""], transcript),
      }),
    ).toEqual({ _tag: "ok" });
    expect(rerun.lines).not.toContain("Which Docker should Mend run in?");
    expect(transcript[0]).toBe("  1-3 [1]: ");
    expect(rerun.lines).toContain(
      "Docker: this install runs in context orbstack (socket /Users/a/.orbstack/run/docker.sock), where its data is, and stays there. Running Mend in another Docker engine is a new install: mend uninstall --server removes this one, its data included, then mend server setup there.",
    );
    expect(serverJson(configDir)).toMatchObject({ dockerContext: "orbstack" });
    expect(new Set(checkedIn(rerun))).toEqual(new Set(["orbstack"]));
  });

  it("--context and DOCKER_CONTEXT skip the engine question; unasked, setup says the others", async () => {
    const engines = {
      platform: "darwin",
      contextList: TWO_ENGINES,
      engines: TWO_ANSWER,
      inspectedEndpoint: "unix:///Users/a/.orbstack/run/docker.sock",
    } as const;
    const named = makeRuntime(engines);
    const transcript: Array<string> = [];
    expect(
      await serverCommand(["setup", "--context", "orbstack"], {
        ...named.runtime,
        prompter: scriptedPrompter(["1", "none", ""], transcript),
      }),
    ).toEqual({ _tag: "ok" });
    expect(named.lines).not.toContain("Which Docker should Mend run in?");
    expect(transcript[0]).toContain("1-3 [1]: 1");
    expect(serverJson(named.runtime.configDir)).toMatchObject({ dockerContext: "orbstack" });

    const variable = makeRuntime(engines);
    expect(
      await serverCommand(["setup"], {
        ...variable.runtime,
        dockerContextVariable: "orbstack",
        prompter: scriptedPrompter(["1", "none", ""], []),
      }),
    ).toEqual({ _tag: "ok" });
    expect(variable.lines).not.toContain("Which Docker should Mend run in?");
    expect(serverJson(variable.runtime.configDir)).toMatchObject({ dockerContext: "orbstack" });

    // No terminal: --yes keeps the current context, and says the others.
    const unasked = makeRuntime({
      platform: "darwin",
      contextList: TWO_ENGINES,
      engines: TWO_ANSWER,
    });
    expect(await serverCommand(["setup", "--yes"], unasked.runtime)).toEqual({ _tag: "ok" });
    expect(serverJson(unasked.runtime.configDir)).toMatchObject({
      dockerContext: "desktop-linux",
    });
    expect(unasked.lines).toContain(
      'Using Docker context "desktop-linux" (unix:///Users/a/.docker/run/docker.sock)',
    );
    expect(unasked.lines).toContain(
      "Other Docker contexts here: orbstack. To install in one of them instead: mend server setup --context <name>.",
    );
  });

  it("offers to point this machine's CLI at the server it installed", async () => {
    const control = makeRuntime({
      healthAt: { "http://localhost:3105": OTHER_MEND },
      instanceBody: '{"users":"none","registration":"open"}',
    });
    const repointed: Array<readonly [string, boolean | undefined]> = [];
    const prompts: Array<string> = [];
    expect(
      await serverCommand(
        ["setup", "--port", "3115", "--ssh-port", "2232", "--url", "http://localhost:3115"],
        {
          ...control.runtime,
          savedCliLogin: () => null,
          repointCliLogin: (_dir, url, options) => repointed.push([url, options?.keepSignIn]),
          prompter: async (prompt) => {
            prompts.push(prompt);
            return "";
          },
        },
      ),
    ).toEqual({ _tag: "ok" });
    expect(prompts).toEqual([
      "This machine's CLI points at http://localhost:3105, where another Mend, 0.27.4, answers. Point it at http://localhost:3115? [Y/n] ",
    ]);
    expect(repointed).toEqual([["http://localhost:3115", false]]);
    expect(control.lines.slice(-2)).toEqual([
      "This machine's CLI now points at http://localhost:3115.",
      "Open http://localhost:3115, create the first account, then run: mend login --url http://localhost:3115",
    ]);
  });

  it("leads with no when the CLI is signed in at another server that answers, and keeps it with --yes", async () => {
    const control = makeRuntime({ healthAt: { "http://localhost:3105": OTHER_MEND } });
    const flags = ["--port", "3115", "--ssh-port", "2232", "--url", "http://localhost:3115"];
    const repointed: Array<string> = [];
    const prompts: Array<string> = [];
    const runtime: ServerSetupRuntime = {
      ...control.runtime,
      savedCliLogin: () => ({ url: "http://localhost:3105", signedIn: true }),
      repointCliLogin: (_dir, url) => repointed.push(url),
    };
    expect(
      await serverCommand(["setup", ...flags], {
        ...runtime,
        prompter: async (prompt) => {
          prompts.push(prompt);
          return "";
        },
      }),
    ).toEqual({ _tag: "ok" });
    expect(prompts).toEqual([
      "This machine's CLI points at http://localhost:3105, where another Mend, 0.27.4, answers. Point it at http://localhost:3115? Its sign-in at http://localhost:3105 stays behind. [y/N] ",
    ]);
    expect(await serverCommand(["setup", "--yes", ...flags], runtime)).toEqual({ _tag: "ok" });
    expect(repointed).toEqual([]);
    // Nothing answers where it points and nothing is signed in: --yes moves it.
    const quiet = makeRuntime({ unreachable: ["http://localhost:3105"] });
    expect(
      await serverCommand(["setup", "--yes", ...flags], {
        ...quiet.runtime,
        savedCliLogin: () => null,
        repointCliLogin: (_dir, url) => repointed.push(url),
      }),
    ).toEqual({ _tag: "ok" });
    expect(repointed).toEqual(["http://localhost:3115"]);
  });

  it("writes cli.json as mend login does: a new one, or the sign-in left out when it does not carry over", () => {
    const configDir = temporaryDirectory("cli-json");
    const write = nodeServerRuntime().repointCliLogin;
    if (write === undefined) throw new Error("the node runtime points cli.json");
    const file = path.join(configDir, "cli.json");
    write(configDir, "http://localhost:3115", { keepSignIn: false });
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ url: "http://localhost:3115" });
    expect(modeOf(file)).toBe(0o600);
    fs.writeFileSync(
      file,
      JSON.stringify({ url: "http://localhost:3105", token: "t", deviceId: "d", theme: "x" }),
    );
    write(configDir, "http://localhost:3115", { keepSignIn: false });
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
      url: "http://localhost:3115",
      theme: "x",
    });
    fs.writeFileSync(file, "{ not json");
    write(configDir, "http://localhost:3116");
    expect(fs.readFileSync(file, "utf8")).toBe("{ not json");
  });

  it("offers neither Docker's, OrbStack's nor vmnet's bridges, nor network addresses, as where people reach Mend", () => {
    expect(
      reachableAddressesOf({
        lo0: [v4("127.0.0.1", "127.0.0.1/8", true)],
        en0: [v4("192.168.1.184", "192.168.1.184/24")],
        utun4: [v4("100.64.135.118", "100.64.135.118/32")],
        bridge100: [v4("192.168.139.3", "192.168.139.3/24")],
        bridge101: [v4("192.168.97.0", "192.168.97.0/24")],
        en9: [v4("192.168.107.0", "192.168.107.0/24"), v4("10.8.0.64", "10.8.0.64/26")],
        docker0: [v4("172.17.0.1", "172.17.0.1/16")],
        vmnet8: [v4("172.16.5.1", "172.16.5.1/24")],
      }),
    ).toEqual(["192.168.1.184", "100.64.135.118"]);
  });

  it.each([
    { address: "100.70.1.0", prefix: 32, offered: true },
    { address: "192.168.1.0", prefix: 23, offered: true },
    { address: "192.168.0.0", prefix: 23, offered: false },
    { address: "10.0.0.0", prefix: 31, offered: true },
    { address: "10.0.0.1", prefix: 31, offered: true },
    { address: "10.8.0.64", prefix: 26, offered: false },
    { address: "10.8.0.65", prefix: 26, offered: true },
    { address: "192.168.1.128", prefix: 25, offered: false },
    { address: "192.168.1.129", prefix: 25, offered: true },
  ])("offers $address/$prefix only when it is a host", ({ address, prefix, offered }) => {
    expect(reachableAddressesOf({ en0: [v4(address, `${address}/${prefix}`)] })).toEqual(
      offered ? [address] : [],
    );
  });

  it("does not infer a subnet base when Node cannot derive a CIDR from the netmask", () => {
    const address = "100.70.1.0";
    expect(
      reachableAddressesOf({
        en0: [{ ...v4(address, `${address}/32`), netmask: "255.0.255.0", cidr: null }],
      }),
    ).toEqual([address]);
  });

  it("keeps assigned /31 and /32 hosts while excluding generated shorter-prefix subnet bases", () => {
    FastCheck.assert(
      FastCheck.property(
        FastCheck.integer({ min: 0, max: 32 }),
        FastCheck.integer({ min: 0, max: 2 ** 32 - 1 }),
        (prefix, network) => {
          const networkBits = network.toString(2).padStart(32, "0").slice(0, prefix);
          const hostWidth = 32 - prefix;
          const addressOf = (hostBits: string) =>
            Array.from({ length: 4 }, (_, index) =>
              Number.parseInt(`${networkBits}${hostBits}`.slice(index * 8, (index + 1) * 8), 2),
            ).join(".");
          const base = addressOf("0".repeat(hostWidth));
          const firstHost = hostWidth === 0 ? null : addressOf(`${"0".repeat(hostWidth - 1)}1`);
          const addresses = firstHost === null ? [base] : [base, firstHost];
          expect(
            reachableAddressesOf({
              en0: addresses.map((address) => v4(address, `${address}/${prefix}`)),
            }),
          ).toEqual(prefix >= 31 ? addresses : [firstHost]);
        },
      ),
      { seed: 786, numRuns: 1_000 },
    );
  });
});

describe("server readiness for shell agents", () => {
  it("requires explicit setup answers even when a prompter is available", async () => {
    const control = makeRuntime();
    const result = await serverJsonCommand(
      ["setup", "--json"],
      {
        ...control.runtime,
        prompter: async () => {
          throw new Error("must not prompt");
        },
      },
      () => {},
    );
    expect(result).toMatchObject({
      status: "usage",
      error: { code: "needs_input", fix: expect.stringContaining("--yes") },
    });
    expect(control.commands).toEqual([]);
  });

  it("reports the configured URL and a stopped server without claiming health", async () => {
    const control = makeRuntime();
    expect(await serverCommand(["setup", "--yes"], control.runtime)).toEqual({ _tag: "ok" });
    const result = await serverJsonCommand(
      ["status", "--json"],
      {
        ...control.runtime,
        run: (command, args, options) =>
          args.includes("ps")
            ? Promise.resolve({ status: 0, stdout: "", stderr: "" })
            : control.runtime.run(command, args, options),
      },
      () => {},
    );
    expect(result, JSON.stringify(result)).toMatchObject({
      status: "not_ready",
      data: { url: "http://localhost:3105", version: "0.23.0" },
      items: [{ id: "server", state: "todo", fix: "Run mend server start." }],
    });
  });

  it("reports a successful setup separately from an unfinished host prerequisite", async () => {
    const control = makeRuntime({ hostKernel: UBUNTU_REFUSES });
    const result = await serverJsonCommand(["setup", "--yes", "--json"], control.runtime, () => {});
    expect(result).toMatchObject({
      status: "not_ready",
      items: expect.arrayContaining([
        {
          id: "user_namespaces",
          state: "todo",
          detail: expect.any(String),
          fix: expect.stringContaining("--allow-userns"),
        },
      ]),
    });
  });

  it("bounds child work by the remaining command deadline", async () => {
    const control = makeRuntime();
    const bounds: Array<number | undefined> = [];
    const result = await serverJsonCommand(
      ["setup", "--yes", "--json", "--timeout", ".005s"],
      {
        ...control.runtime,
        run: async (_command, _args, options) => {
          bounds.push(options?.timeoutMs);
          await new Promise<void>((resolve) => setTimeout(resolve, 20));
          return { status: 1, stdout: "", stderr: "fixture process ended" };
        },
      },
      () => {},
    );
    expect(result).toMatchObject({
      status: "timeout",
      error: { code: "timeout", fix: expect.stringContaining("status --json") },
    });
    expect(bounds.every((bound) => bound !== undefined && bound <= 5)).toBe(true);
  });
});

/** The vm-runner self-tests a run made. */
const selfTests = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls.filter((args) => args.includes(VM_RUNNER_IMAGE));

describe("mend server setup chooses where sessions run by this server's KVM (spec §9.1, §5.4)", () => {
  const PASSED = JSON.stringify({
    version: 1,
    ok: true,
    checks: [
      { name: "kvm", ok: true, observed: "/dev/kvm opened read-write, KVM API 12" },
      { name: "tun", ok: true, observed: "/dev/net/tun opened" },
      { name: "nftables", ok: true, observed: "nftables v1.1.3" },
      { name: "landlock", ok: true, observed: "Landlock ABI 7 (Cloud Hypervisor needs 3)" },
      { name: "cloudHypervisor", ok: true, observed: "cloud-hypervisor v54.0" },
    ],
  });
  const FAILED = JSON.stringify({
    version: 1,
    ok: false,
    checks: [
      { name: "kvm", ok: true, observed: "/dev/kvm opened read-write, KVM API 12" },
      {
        name: "nftables",
        ok: false,
        observed: "nftables v1.1.3, but a test table could not be created in this netns",
      },
    ],
  });
  const PASSED_LINE =
    "Observed: this server's KVM passed the vm-runner self-test — offering host-vm (a virtual machine of its own per workspace) and docker; new organizations start on host-vm";
  const DOCKER_ONLY =
    "offering docker runtime (shared Linux kernel; no per-workspace VM isolation)";
  /** The first Mend with host-vm; a run sets up this CLI's own Mend unless --version says. */
  const HOST_VM_MEND = "0.37.0-next.1748";
  const kvmRuntime = (options: Parameters<typeof makeRuntime>[0] = {}) =>
    makeRuntime({ cliVersion: HOST_VM_MEND, ...options });

  /**
   * A Docker host with KVM in front of `makeRuntime`'s: the self-test, the isolation check's
   * network, and the volumes and filesystems the shared-filesystem check reads. `filesystems`:
   * each backing path's device number, as `stat -c %d` prints it.
   */
  const withKvm = (
    control: RuntimeControl,
    host: {
      readonly kvm?: boolean;
      readonly selfTest?: { readonly status: number; readonly stdout: string };
      readonly networkCreate?: number;
      readonly volumes?: Readonly<Record<string, object>>;
      readonly filesystems?: Readonly<Record<string, string>>;
    } = {},
  ) => {
    const calls: Array<ReadonlyArray<string>> = [];
    const runtime: ServerSetupRuntime = {
      ...control.runtime,
      kvmDevice: () => host.kvm ?? true,
      run: async (command, args, options) => {
        const answer = (status: number, stdout = "", stderr = "") => {
          calls.push(args);
          return { status, stdout, stderr };
        };
        if (args.includes(VM_RUNNER_IMAGE)) {
          const said = host.selfTest ?? { status: 0, stdout: PASSED };
          return answer(said.status, `${said.stdout}\n`);
        }
        if (args[2] === "version" && args.includes("{{.Server.Version}}"))
          return answer(0, "29.1.3\n");
        if (args[2] === "network" && args.at(-1)?.startsWith("mend-setup-isolation-check-"))
          return args[3] === "create"
            ? answer(host.networkCreate ?? 0, "", host.networkCreate ? "invalid option" : "")
            : answer(0);
        if (
          args[2] === "volume" &&
          args[3] === "inspect" &&
          args.some((arg) => arg.includes("{{json .Mountpoint}}"))
        ) {
          const volume = host.volumes?.[args.at(-1) ?? ""];
          return volume === undefined
            ? answer(1, "", `Error response from daemon: get ${args.at(-1)}: no such volume`)
            : answer(0, JSON.stringify(volume));
        }
        if (args[2] === "info" && args.includes("{{.DockerRootDir}}"))
          return answer(0, "/var/lib/docker\n");
        if (args[2] === "run" && args.includes("stat")) {
          const paths = args
            .filter((arg) => arg.includes(":/mend-fs/"))
            .map((arg) => arg.split(":/mend-fs/")[0] ?? "");
          return answer(0, paths.map((each) => host.filesystems?.[each] ?? "2049").join("\n"));
        }
        return control.runtime.run(command, args, options);
      },
    };
    return { runtime, calls };
  };

  it("offers host-vm and docker where the self-test and the isolation check pass, with the overlay", async () => {
    const control = kvmRuntime();
    const { runtime, calls } = withKvm(control, {
      volumes: {
        "mend-vm-data": {
          Driver: "local",
          Mountpoint: "/var/lib/docker/volumes/mend-vm-data/_data",
          Options: { type: "none", o: "bind", device: "/srv/vm-data" },
        },
      },
      filesystems: { "/srv/vm-data": "64769" },
    });
    expect(await serverCommand(["setup", "--yes"], runtime)).toEqual({ _tag: "ok" });
    expect(selfTests(calls)).toEqual([
      [
        "--context",
        "default",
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
        VM_RUNNER_IMAGE,
        "--self-test",
      ],
    ]);
    // The isolation check's network is created, then removed.
    const networks = calls.filter((args) => args[2] === "network");
    expect(networks.map((args) => args[3])).toEqual(["create", "rm"]);
    expect(networks[0]).toContain("com.docker.network.bridge.gateway_mode_ipv4=isolated");
    expect(control.lines).toContain(PASSED_LINE);
    const env = readEnv(activeFile(runtime.configDir, "server.env"));
    expect(env.get("MEND_SESSION_RUNTIME")).toBe("host-vm");
    expect(env.get("MEND_SESSION_RUNTIMES")).toBe("host-vm,docker");
    expect(serverJson(runtime.configDir)).toMatchObject({
      sessionRuntime: "host-vm",
      sessionRuntimes: ["host-vm", "docker"],
    });
    expect(fs.readFileSync(activeFile(runtime.configDir, HOST_VM_COMPOSE_FILE), "utf8")).toBe(
      HOST_VM_COMPOSE_OVERLAY,
    );
    // mend-vm-data is bound to a filesystem of its own: nothing to warn about.
    expect(control.lines.some((line) => line.includes("mend-vm-data"))).toBe(false);
  });

  it("warns when mend-vm-data would share one filesystem with Postgres and Garage", async () => {
    const control = kvmRuntime();
    // Nothing created yet: every volume lands under Docker's own data root.
    const { runtime } = withKvm(control);
    expect(await serverCommand(["setup", "--yes"], runtime)).toEqual({ _tag: "ok" });
    expect(control.lines).toContain(
      "Warning: mend-vm-data shares one filesystem with mend_mend-postgres (and mend-garage). A workspace VM that fills its disk can leave Postgres and Garage without space. To move mend-vm-data to a filesystem of its own: https://docs.mend.run/reference/server-environment/#keep-vm-disks-apart-from-the-servers-data",
    );
  });

  it("offers docker alone where /dev/kvm is missing, in exactly these words", async () => {
    const control = kvmRuntime();
    const { runtime, calls } = withKvm(control, { kvm: false });
    expect(await serverCommand(["setup", "--yes"], runtime)).toEqual({ _tag: "ok" });
    expect(control.lines).toContain(
      "Observed: /dev/kvm unavailable — offering docker runtime (shared Linux kernel; no per-workspace VM isolation)",
    );
    expect(calls).toEqual([]);
    expect(readEnv(activeFile(runtime.configDir, "server.env")).get("MEND_SESSION_RUNTIME")).toBe(
      "docker",
    );
    expect(serverJson(runtime.configDir).sessionRuntimes).toBeUndefined();
    expect(fs.existsSync(activeFile(runtime.configDir, HOST_VM_COMPOSE_FILE))).toBe(false);
  });

  it("offers docker alone where the self-test fails, saying what failed", async () => {
    const control = kvmRuntime();
    const { runtime, calls } = withKvm(control, { selfTest: { status: 1, stdout: FAILED } });
    expect(await serverCommand(["setup", "--yes"], runtime)).toEqual({ _tag: "ok" });
    expect(control.lines).toContain(
      `Observed: nftables: nftables v1.1.3, but a test table could not be created in this netns — ${DOCKER_ONLY}`,
    );
    // No isolation check after a failed self-test.
    expect(calls.some((args) => args[2] === "network")).toBe(false);
    expect(serverJson(runtime.configDir)).toMatchObject({ sessionRuntime: "docker" });
    expect(fs.existsSync(activeFile(runtime.configDir, HOST_VM_COMPOSE_FILE))).toBe(false);
  });

  it("offers docker alone where Docker cannot isolate a network's gateway", async () => {
    const control = kvmRuntime();
    const { runtime, calls } = withKvm(control, { networkCreate: 1 });
    expect(await serverCommand(["setup", "--yes"], runtime)).toEqual({ _tag: "ok" });
    expect(control.lines).toContain(
      `Observed: Docker could not create a network with an isolated gateway (gateway_mode_ipv4=isolated): invalid option — ${DOCKER_ONLY}`,
    );
    expect(calls.filter((args) => args[2] === "network").map((args) => args[3])).toEqual([
      "create",
      "rm",
    ]);
    expect(serverJson(runtime.configDir)).toMatchObject({ sessionRuntime: "docker" });
  });

  it("runs no check where flags name the runtimes, and keeps a saved choice on a rerun", async () => {
    const configDir = temporaryDirectory("host-vm-flags");
    const flagged = withKvm(kvmRuntime({ configDir }));
    expect(
      await serverCommand(["setup", "--yes", "--session-runtime", "docker"], flagged.runtime),
    ).toEqual({ _tag: "ok" });
    expect(flagged.calls).toEqual([]);
    expect(serverJson(configDir).sessionRuntime).toBe("docker");
    // KVM would pass now; the saved choice stays as it is, and nothing is checked.
    const rerun = withKvm(kvmRuntime({ configDir }));
    expect(await serverCommand(["setup", "--yes"], rerun.runtime)).toEqual({ _tag: "ok" });
    expect(selfTests(rerun.calls)).toEqual([]);
    expect(serverJson(configDir).sessionRuntime).toBe("docker");
    expect(fs.existsSync(activeFile(configDir, HOST_VM_COMPOSE_FILE))).toBe(false);
  });

  it("leaves an install that exists on what it runs on, even one that never saved a runtime", async () => {
    const configDir = temporaryDirectory("host-vm-existing");
    // Set up before setup looked at KVM: no runtime saved, so it runs on Docker.
    expect(await serverCommand(["setup", "--yes"], kvmRuntime({ configDir }).runtime)).toEqual({
      _tag: "ok",
    });
    expect(serverJson(configDir).sessionRuntime).toBeUndefined();
    // KVM would pass now; its organizations stay on Docker until someone offers host-vm.
    const rerun = withKvm(kvmRuntime({ configDir }));
    expect(await serverCommand(["setup", "--yes"], rerun.runtime)).toEqual({ _tag: "ok" });
    expect(selfTests(rerun.calls)).toEqual([]);
    expect(serverJson(configDir).sessionRuntime).toBeUndefined();
    expect(serverJson(configDir).sessionRuntimes).toBeUndefined();
    expect(fs.existsSync(activeFile(configDir, HOST_VM_COMPOSE_FILE))).toBe(false);
  });

  it("keeps host-vm on a rerun without looking again; a flag naming it checks and refuses on a failure", async () => {
    const configDir = temporaryDirectory("host-vm-saved");
    expect(
      await serverCommand(["setup", "--yes"], withKvm(kvmRuntime({ configDir })).runtime),
    ).toEqual({ _tag: "ok" });
    const rerun = withKvm(kvmRuntime({ configDir }), { kvm: false });
    expect(await serverCommand(["setup", "--yes"], rerun.runtime)).toEqual({ _tag: "ok" });
    expect(selfTests(rerun.calls)).toEqual([]);
    expect(serverJson(configDir)).toMatchObject({
      sessionRuntime: "host-vm",
      sessionRuntimes: ["host-vm", "docker"],
    });
    expect(fs.readFileSync(activeFile(configDir, HOST_VM_COMPOSE_FILE), "utf8")).toBe(
      HOST_VM_COMPOSE_OVERLAY,
    );
    // Forcing host-vm where the self-test fails changes nothing.
    const forced = withKvm(kvmRuntime({ configDir }), {
      selfTest: { status: 1, stdout: FAILED },
    });
    const before = fs.readlinkSync(path.join(configDir, "active"));
    expect(
      await serverCommand(
        ["setup", "--yes", "--session-runtimes", "host-vm", "--session-runtime", "host-vm"],
        forced.runtime,
      ),
    ).toEqual({
      _tag: "error",
      message:
        "This server cannot run host-vm sessions: nftables: nftables v1.1.3, but a test table could not be created in this netns. Name docker or boat instead, or fix that and run mend server setup again.",
    });
    expect(fs.readlinkSync(path.join(configDir, "active"))).toBe(before);
  });

  it("starts the guide's answers from host-vm and docker on a fresh install where KVM passed", async () => {
    const control = kvmRuntime();
    const { runtime } = withKvm(control);
    const transcript: Array<string> = [];
    const result = await serverCommand(["setup"], {
      ...runtime,
      prompter: scriptedPrompter(["1", "none", ""], transcript),
    });
    expect(result, transcript.join("\n")).toEqual({ _tag: "ok" });
    expect(control.lines).toContain(
      "  Workspaces      Docker or this server's KVM, each organization chooses (new organizations: this server's KVM)",
    );
    expect(serverJson(runtime.configDir)).toMatchObject({
      sessionRuntime: "host-vm",
      sessionRuntimes: ["host-vm", "docker"],
    });
  });

  it("sets up a Mend from before host-vm on Docker alone, without looking at KVM", async () => {
    const control = kvmRuntime({
      healthBody: JSON.stringify({ status: "ok", version: "0.36.0" }),
    });
    // KVM would pass; Mend 0.36.0's image refuses the host-vm overlay's mappings at boot.
    const { runtime, calls } = withKvm(control);
    expect(await serverCommand(["setup", "--yes", "--version", "0.36.0"], runtime)).toEqual({
      _tag: "ok",
    });
    expect(control.lines).toContain(
      `Observed: Mend 0.36.0 predates host-vm (the first Mend with it is ${HOST_VM_MEND}) — ${DOCKER_ONLY}`,
    );
    expect(selfTests(calls)).toEqual([]);
    expect(serverJson(runtime.configDir)).toMatchObject({
      serverVersion: "0.36.0",
      sessionRuntime: "docker",
    });
    expect(serverJson(runtime.configDir).sessionRuntimes).toBeUndefined();
    expect(fs.existsSync(activeFile(runtime.configDir, HOST_VM_COMPOSE_FILE))).toBe(false);
  });

  it("refuses a flag naming host-vm for a Mend from before it, and changes nothing", async () => {
    const configDir = temporaryDirectory("host-vm-old-mend");
    const fresh = withKvm(kvmRuntime({ configDir }));
    expect(
      await serverCommand(
        ["setup", "--yes", "--version", "0.36.0", "--session-runtime", "host-vm"],
        fresh.runtime,
      ),
    ).toEqual({
      _tag: "error",
      message: `Mend 0.36.0 cannot run host-vm sessions: host-vm came in Mend ${HOST_VM_MEND}. Name docker or boat instead, or set up a later Mend with --version <version>.`,
    });
    expect(selfTests(fresh.calls)).toEqual([]);
    expect(fs.existsSync(path.join(configDir, "active"))).toBe(false);
    // An install on that Mend is refused the same way, and stays as it was.
    const old = { healthBody: JSON.stringify({ status: "ok", version: "0.36.0" }), configDir };
    expect(
      await serverCommand(
        ["setup", "--yes", "--version", "0.36.0"],
        withKvm(kvmRuntime(old), { kvm: false }).runtime,
      ),
    ).toEqual({ _tag: "ok" });
    const before = fs.readlinkSync(path.join(configDir, "active"));
    const rerun = withKvm(kvmRuntime(old));
    expect(
      await serverCommand(
        ["setup", "--yes", "--session-runtimes", "host-vm,docker"],
        rerun.runtime,
      ),
    ).toEqual({
      _tag: "error",
      message: `Mend 0.36.0 cannot run host-vm sessions: host-vm came in Mend ${HOST_VM_MEND}. Name docker or boat instead, or move this server to a later Mend with mend server upgrade --version <version> first.`,
    });
    expect(selfTests(rerun.calls)).toEqual([]);
    expect(fs.readlinkSync(path.join(configDir, "active"))).toBe(before);
    expect(serverJson(configDir)).toMatchObject({ sessionRuntime: "docker" });
  });

  it("offers no host-vm in the guide for a Mend from before it", async () => {
    const control = makeRuntime({ cliVersion: "0.36.0" });
    const { runtime, calls } = withKvm(control);
    const transcript: Array<string> = [];
    const result = await serverCommand(["setup"], {
      ...runtime,
      prompter: scriptedPrompter(["1", "none", ""], transcript),
    });
    expect(result, transcript.join("\n")).toEqual({ _tag: "ok" });
    expect(selfTests(calls)).toEqual([]);
    expect(control.lines.some((line) => line.includes("KVM or Docker"))).toBe(false);
    expect(serverJson(runtime.configDir)).toMatchObject({ sessionRuntime: "docker" });
    expect(fs.existsSync(activeFile(runtime.configDir, HOST_VM_COMPOSE_FILE))).toBe(false);
  });

  it("bootstraps a fresh public HTTPS install cleanly with password, Origin, quiet progress, and live URL", async () => {
    const control = makeRuntime({ cliVersion: "0.38.0", gatewayLabel: "1" });
    const created: Array<{
      readonly url: string;
      readonly origin: string | undefined;
      readonly email: string;
      readonly name: string;
      readonly password: string | undefined;
    }> = [];
    const repointed: Array<{ readonly url: string; readonly keepSignIn: boolean | undefined }> = [];
    const transcript: Array<string> = [];
    const result = await serverCommand(["setup"], {
      ...control.runtime,
      sshSession: { user: "root", host: "203.0.113.7" },
      localAddresses: () => ["203.0.113.7"],
      lookupHost: async () => ["203.0.113.7"],
      probeSsh: async () => [],
      prompter: scriptedPrompter(
        [
          "",
          "alpha.mend.run",
          "",
          "Ada Lovelace",
          "ada@example.com",
          "my-admin-pass-123",
          "my-admin-pass-123",
          "",
        ],
        transcript,
      ),
      repointCliLogin: (_dir, url, opts) => repointed.push({ url, keepSignIn: opts?.keepSignIn }),
      createFirstAccount: async (input) => {
        created.push({
          url: input.url,
          origin: input.origin,
          email: input.email,
          name: input.name,
          password: input.password,
        });
        return {
          account: { id: "u-1", email: input.email, name: input.name },
          organization: { id: "o-1", name: "Default", slug: "default" },
          signedIn: true,
          passwordSet: true,
        };
      },
    });
    expect(result, transcript.join("\n")).toEqual({ _tag: "ok" });
    expect(created).toEqual([
      {
        url: "http://127.0.0.1:3105",
        origin: "http://localhost:3105",
        email: "ada@example.com",
        name: "Ada Lovelace",
        password: "my-admin-pass-123",
      },
    ]);
    expect(repointed).toEqual([{ url: "https://alpha.mend.run", keepSignIn: true }]);
    expect(serverJson(control.runtime.configDir)).toMatchObject({
      edgeHost: "alpha.mend.run",
      appUrl: "https://alpha.mend.run",
      exposure: "public",
      t3GatewayOrigin: "t3.alpha.mend.run",
      preview: { mode: "domain", domain: "previews.mend.run" },
    });
    expect(control.lines).toContain("Starting Mend and preparing storage...");
    expect(control.lines).toContain("Creating admin account...");
    expect(control.lines).toContain("Enabling HTTPS with Caddy...");
    expect(control.lines).toContain("Mend is running at https://alpha.mend.run");
    expect(control.lines).toContain("  Web app        https://alpha.mend.run");
    expect(control.lines).toContain("  T3 Code        https://t3.alpha.mend.run");
    expect(control.lines).toContain("  Live previews  https://*.previews.mend.run");
    expect(control.lines).toContain(
      "  Sign in        ada@example.com (use the password you chose)",
    );
    expect(control.lines).toContain("  From laptop    mend login --url https://alpha.mend.run");
    // Internal loopback bootstrap chatter must never leak after installation starts
    const afterStart = control.lines.slice(
      control.lines.indexOf("Starting Mend and preparing storage..."),
    );
    expect(afterStart.join("\n")).not.toContain("http://localhost:3105");
    expect(afterStart.join("\n")).not.toContain("http://127.0.0.1:3120");
    expect(control.lines.join("\n")).not.toContain("my-admin-pass-123");
  });

  it("reports honestly when continuing before DNS points to this server", async () => {
    const control = makeRuntime({
      cliVersion: "0.38.0",
      gatewayLabel: "1",
      unreachable: ["https://alpha.mend.run"],
    });
    const transcript: Array<string> = [];
    const result = await serverCommand(["setup"], {
      ...control.runtime,
      sshSession: { user: "root", host: "10.0.0.45" },
      localAddresses: () => ["10.0.0.45"],
      detectPublicIp: async () => "49.12.133.97",
      lookupHost: async () => null,
      probeSsh: async () => [],
      prompter: scriptedPrompter(
        [
          "",
          "alpha.mend.run",
          "",
          "2",
          "Ada Lovelace",
          "ada@example.com",
          "my-admin-pass-123",
          "my-admin-pass-123",
          "",
        ],
        transcript,
      ),
      createFirstAccount: async (input) => ({
        account: { id: "u-1", email: input.email, name: input.name },
        organization: { id: "o-1", name: "Default", slug: "default" },
        signedIn: true,
        passwordSet: true,
      }),
    });
    expect(result, transcript.join("\n")).toEqual({ _tag: "ok" });
    expect(control.lines).toContain("Mend is installed and waiting for DNS");
    expect(control.lines).toContain(
      "  Point these DNS records at 49.12.133.97 (DNS only, not proxied):",
    );
    expect(control.lines).toContain("    ssh -L 3105:127.0.0.1:3105 root@49.12.133.97");
    expect(control.lines).not.toContain("Mend is running at https://alpha.mend.run");
  });

  it("refuses to open public HTTPS if localhost operator bootstrap fails", async () => {
    const control = makeRuntime({ cliVersion: "0.38.0" });
    const transcript: Array<string> = [];
    const result = await serverCommand(["setup"], {
      ...control.runtime,
      sshSession: { user: "root", host: "203.0.113.7" },
      localAddresses: () => ["203.0.113.7"],
      lookupHost: async () => ["203.0.113.7"],
      prompter: scriptedPrompter(
        [
          "",
          "mend.example.com",
          "none",
          "Ada Lovelace",
          "ada@example.com",
          "my-admin-pass-123",
          "my-admin-pass-123",
          "",
        ],
        transcript,
      ),
      createFirstAccount: async () => {
        throw new Error("sign-up rejected");
      },
    });
    expect(result._tag).toBe("error");
    if (result._tag === "error") {
      expect(result.message).toContain("Ports 80 and 443 were not opened");
    }
    expect(serverJson(control.runtime.configDir)).toMatchObject({
      appUrl: "http://localhost:3105",
      exposure: "loopback",
    });
    expect(serverJson(control.runtime.configDir)["edgeHost"]).toBeUndefined();
  });

  it("prints an ssh -L port-forward command when a fresh loopback install runs over SSH", async () => {
    const control = makeRuntime({ cliVersion: "0.38.0" });
    const result = await serverCommand(["setup", "--yes"], {
      ...control.runtime,
      sshSession: { user: "root", host: "49.12.133.97" },
    });
    expect(result).toEqual({ _tag: "ok" });
    expect(control.lines).toContain(
      "You are connected over SSH, so localhost refers to this server. Forward the port from your laptop:",
    );
    expect(control.lines).toContain("  ssh -L 3105:127.0.0.1:3105 root@49.12.133.97");
  });
});
