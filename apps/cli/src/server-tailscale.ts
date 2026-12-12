import * as fs from "node:fs";
import * as path from "node:path";

import { setupError } from "./server-setup-error.ts";
import type { ServerConfig, ServerSetupRuntime } from "./server-setup.ts";

export const TAILSCALE_IMAGE = "tailscale/tailscale:v1.102.3";
export const TAILSCALE_FILE = "compose.tailscale.yaml";
export const TAILSCALE_STATE = "mend-tailscale";
const socket = "--socket=/tmp/tailscaled.sock";
const daemon = ["--tun=userspace-networking", "--statedir=/state", socket];
const user = () => `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`;
const sides = [
  { service: "tailscale-web", port: 3105 },
  { service: "tailscale-t3", port: 3120 },
] as const;

export const validTailscaleName = (name: string) =>
  /^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/.test(name);
export const nameProblem =
  "Use 1 to 60 lowercase letters, digits or hyphens. Start and end with a letter or digit.";

type Managed = Pick<ServerConfig, "tailscaleName" | "t3GatewayPort">;
export const tailscaleServices = (config: Managed) =>
  sides.filter(
    (side) =>
      config.tailscaleName !== undefined &&
      (side.port === 3105 || config.t3GatewayPort !== undefined),
  );

export const renderTailscale = (config: Managed): string | undefined => {
  if (config.tailscaleName === undefined) return undefined;
  // The proxies get their own bridge. Neither receives the Docker socket, host networking,
  // the server environment, or a route to the database through Compose's default network.
  return [
    "services:",
    "  mend:",
    "    networks: [default, tailnet]",
    ...tailscaleServices(config).flatMap(({ service }) => [
      `  ${service}:`,
      `    image: ${TAILSCALE_IMAGE}`,
      '    entrypoint: ["tailscaled"]',
      `    command: ${JSON.stringify(daemon)}`,
      `    user: "${user()}"`,
      "    restart: unless-stopped",
      "    cap_drop: [ALL]",
      "    security_opt: [no-new-privileges:true]",
      "    networks: [tailnet]",
      "    volumes:",
      "      - type: bind",
      `        source: ../../${TAILSCALE_STATE}/${service}`,
      "        target: /state",
      "        bind:",
      "          create_host_path: false",
    ]),
    "networks:",
    "  tailnet:",
    "",
  ].join("\n");
};

const record = (value: unknown): ReadonlyMap<string, unknown> =>
  new Map(typeof value === "object" && value !== null ? Object.entries(value) : []);

const readStatus = (body: string) => {
  try {
    const data: unknown = JSON.parse(body);
    return record(data);
  } catch {
    throw setupError("Could not read Tailscale status. Run mend server setup --tailscale again.");
  }
};

const privateDirectory = (dir: string) => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.())
    throw setupError(`Tailscale needs a private directory owned by you at ${dir}.`);
};

const enroll = async (
  runtime: ServerSetupRuntime,
  config: ServerConfig,
  side: (typeof sides)[number],
  name: string,
) => {
  const docker = (...args: string[]) =>
    runtime.run("docker", ["--context", config.dockerContext, ...args], { timeoutMs: 15000 });
  const dir = path.join(runtime.configDir, TAILSCALE_STATE, side.service);
  privateDirectory(dir);
  if (dir.includes(",")) throw setupError("The Tailscale state directory cannot contain a comma.");
  // A running sidecar owns its state. Never start a second daemon with that identity.
  const active = await docker(
    "ps",
    "--filter",
    `volume=${dir}`,
    "--filter",
    "label=com.docker.compose.project=mend",
    "--filter",
    `label=com.docker.compose.service=${side.service}`,
    "--quiet",
  );
  if (active.status !== 0) throw setupError("Could not check the running Tailscale containers.");
  const existing = active.stdout.trim();
  const started = existing
    ? undefined
    : await docker(
        "run",
        "--rm",
        "-d",
        "--pull=never",
        "--cap-drop=ALL",
        "--user",
        user(),
        "--mount",
        `type=bind,src=${dir},dst=/state`,
        "--entrypoint",
        "timeout",
        TAILSCALE_IMAGE,
        "360",
        "tailscaled",
        ...daemon,
      );
  const id = started?.stdout.trim() ?? existing;
  if ((started !== undefined && started.status !== 0) || !/^[a-f0-9]{12,64}$/.test(id))
    throw setupError(`Could not start Tailscale for ${name}. Check Docker's access to ${dir}.`);
  const ts = (...args: string[]) => docker("exec", id, "tailscale", socket, ...args);
  const configure = async () => {
    let requested = false;
    let shown = false;
    let approval = false;
    for (let i = 0; i < 300; i++) {
      const result = await ts("status", "--json", "--peers=false");
      if (result.status === 0) {
        const status = readStatus(result.stdout);
        const state = status.get("BackendState");
        const self = record(status.get("Self"));
        const dns = self.get("DNSName");
        const tailnet = record(status.get("CurrentTailnet"));
        if (
          (state === "Running" || state === "Starting") &&
          typeof dns === "string" &&
          dns !== "" &&
          status.get("CurrentTailnet")
        ) {
          const host = dns.replace(/\.$/, "");
          const domains = status.get("CertDomains");
          if (
            !/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(host) ||
            tailnet.get("MagicDNSEnabled") !== true ||
            !Array.isArray(domains) ||
            !domains.includes(host)
          )
            throw setupError(
              "Turn on MagicDNS and HTTPS certificates in Tailscale DNS settings, then run mend server setup --tailscale again.",
            );
          const served = await ts(
            "serve",
            "--bg",
            "--yes",
            "--https=443",
            `http://mend:${side.port}`,
          );
          if (served.status !== 0)
            throw setupError(
              `Tailscale Serve could not configure HTTPS for ${host}. Check the tailnet's HTTPS settings.`,
            );
          return "https://" + host;
        }
        if (state === "NeedsMachineAuth" && !approval) {
          runtime.writeLine(`Approve ${name} in the Tailscale admin console.`);
          approval = true;
        }
        if ((state === "NeedsLogin" || state === "Stopped") && !requested) {
          if (!runtime.prompter)
            throw setupError(
              `Sign in to Tailscale for ${name} by running mend server setup --tailscale in a terminal.`,
            );
          const start = await docker(
            "exec",
            "-d",
            id,
            "tailscale",
            socket,
            "up",
            "--accept-dns=false",
            "--hostname=" + name,
            "--timeout=5m",
          );
          if (start.status !== 0)
            throw setupError(`Could not start Tailscale sign-in for ${name}.`);
          requested = true;
        }
        const url = status.get("AuthURL");
        if (
          requested &&
          !shown &&
          typeof url === "string" &&
          /^https:\/\/login\.tailscale\.com\/[a-zA-Z0-9/_-]+$/.test(url)
        ) {
          runtime.writeLine(`Sign in to Tailscale for ${name} at ${url}`);
          shown = true;
        }
      } else if (i >= 10)
        throw setupError(`Tailscale did not start for ${name}. Check Docker's access to ${dir}.`);
      await runtime.sleep(1000);
    }
    throw setupError(
      `Tailscale did not finish connecting ${name} within five minutes. Run setup again.`,
    );
  };
  if (existing) return configure();
  let stopped;
  let url;
  try {
    url = await configure();
  } finally {
    stopped = await docker("stop", "--time", "5", id);
  }
  if (stopped.status !== 0)
    throw setupError(
      `Could not stop the temporary Tailscale container ${id}. Check Docker before retrying setup.`,
    );
  return url;
};

export const connectTailscale = async (
  runtime: ServerSetupRuntime,
  config: ServerConfig,
): Promise<ServerConfig> => {
  if (config.tailscaleName === undefined) return config;
  privateDirectory(path.join(runtime.configDir, TAILSCALE_STATE));
  const appUrl = await enroll(runtime, config, sides[0], config.tailscaleName);
  runtime.writeLine(`Tailscale assigned Mend ${appUrl}`);
  if (config.t3GatewayPort === undefined) return { ...config, appUrl };
  const t3GatewayUrl = await enroll(runtime, config, sides[1], config.tailscaleName + "-t3");
  if (
    appUrl === t3GatewayUrl ||
    appUrl.split(".").slice(1).join(".") !== t3GatewayUrl.split(".").slice(1).join(".")
  )
    throw setupError(
      "Mend and T3 Code need separate names on the same tailnet. Check both devices in Tailscale.",
    );
  runtime.writeLine(`Tailscale assigned T3 Code ${t3GatewayUrl}`);
  return { ...config, appUrl, t3GatewayUrl };
};
