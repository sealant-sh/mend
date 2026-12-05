import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

import { gitRemoteLocation, repositoryCloneUrlIssue } from "@mend/domain/workbench";
import { Config, Effect, Layer, Schema, type Scope } from "effect";
import * as Context from "effect/Context";

import { resolveGitRemoteOperation, type GitRemoteOperation } from "./git-remote-operation.ts";

/**
 * Where Mend's own git may reach (docs/adr/0003-organizations-and-tenancy.md, "Multi mode gate").
 * Adoption, reference repositories and dotfiles clone from a URL someone typed, with Mend's
 * network position and, often, a signer. On a machine shared by tenants that URL must not reach
 * the host itself, the cloud metadata service, or the private network behind the instance.
 *
 * `operator`: a single team's own machine. Private networks are fine (a Git server on the LAN),
 * the metadata service never is, and loopback or link-local only for the operator.
 * `tenant`: nothing private, reserved or local, and no unauthenticated `git://`, unless an
 * allowed host names it. Loopback and the metadata service can never be allowed.
 */
export type SourceProfile = "operator" | "tenant";

export class SourceRefused extends Schema.TaggedError<SourceRefused>()("SourceRefused", {
  message: Schema.String,
}) {}

export interface SourceActor {
  readonly isOperator: boolean;
}

/** A remote the policy let through, with the addresses it checked. */
export interface SourceClearance {
  /** Checked destination URL, retained for Git's URL-specific HTTP configuration. */
  readonly source: string;
  readonly scheme: "http" | "https" | "ssh" | "git";
  readonly host: string;
  readonly port: number | null;
  readonly addresses: ReadonlyArray<string>;
}

export class SourcePolicy extends Context.Service<
  SourcePolicy,
  {
    readonly profile: SourceProfile;
    /** Refuse a clone URL this actor may not make Mend reach. Never names resolved addresses. */
    readonly check: (
      source: string,
      actor: SourceActor,
    ) => Effect.Effect<SourceClearance, SourceRefused>;
    /** Resolve and clear the original operand in its actual operation context before transport. */
    readonly prepare: (
      source: string | null,
      actor: SourceActor,
      operation: GitRemoteOperation,
    ) => Effect.Effect<GitRemoteClearance, SourceRefused, Scope.Scope>;
    /**
     * The git environment that dials exactly the address the policy checked, so a name cannot
     * answer differently between the check and the connection (DNS rebinding). `tenant` pins
     * HTTP(S) through `http.curloptResolve` and ssh through `HostName` with `HostKeyAlias` (known
     * hosts still match the name). The supplied HTTP(S) URL refuses redirects, including IP
     * literals and URLs with inherited redirect settings. Git URL rewrites are not resolved here. `operator` leaves the environment as
     * it is, so a single team's ssh configuration keeps working.
     */
    readonly pinnedEnv: (
      clearance: SourceClearance,
      env: Readonly<Record<string, string>>,
    ) => Record<string, string>;
  }
>()("@mend/store/SourcePolicy") {
  static readonly layer: Layer.Layer<SourcePolicy, Config.ConfigError> = Layer.effect(
    SourcePolicy,
    Effect.gen(function* () {
      const profile = yield* Config.schema(
        Schema.Literals(["operator", "tenant"]),
        "MEND_SOURCE_POLICY",
      ).pipe(Config.withDefault("operator" as const));
      const allowed = yield* Config.String("MEND_SOURCE_ALLOWED_HOSTS").pipe(
        Config.withDefault(""),
      );
      return makeSourcePolicy({
        profile,
        allowedHosts: allowed
          .split(",")
          .map((entry) => entry.trim())
          .filter((entry) => entry !== ""),
        resolve: resolveAll,
        gitConfig: Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] =>
              entry[1] !== undefined &&
              /^GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$/.test(entry[0]),
          ),
        ),
      });
    }),
  );
}

/** Cleared effective destinations and the final environment composer for authentication. */
export interface GitRemoteClearance {
  readonly urls: ReadonlyArray<string>;
  /** Compose SSH command/socket and prompt overrides; other configuration stays as checked. */
  readonly pinnedEnv: (authentication: Readonly<Record<string, string>>) => Record<string, string>;
}

// ─── Addresses ──────────────────────────────────────────────────────────────

type AddressClass = "public" | "private" | "loopback" | "link-local" | "metadata";

const ipv4ToNumber = (address: string): number =>
  address.split(".").reduce((total, octet) => total * 256 + Number(octet), 0);

const inIpv4 = (address: string, cidr: string): boolean => {
  const [base = "", bitsText = "32"] = cidr.split("/");
  const bits = Number(bitsText);
  const size = 2 ** (32 - bits);
  const start = Math.floor(ipv4ToNumber(base) / size) * size;
  const value = ipv4ToNumber(address);
  return value >= start && value < start + size;
};

/** An IPv6 address as a 128-bit number; an embedded dotted IPv4 tail is folded in. */
const ipv6ToBigInt = (address: string): bigint => {
  let text = address.toLowerCase();
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted?.[1] !== undefined) {
    const value = ipv4ToNumber(dotted[1]);
    text = `${text.slice(0, -dotted[1].length)}${(value >>> 16).toString(16)}:${(value & 0xffff).toString(16)}`;
  }
  const [head = "", tail] = text.split("::");
  const headGroups = head === "" ? [] : head.split(":");
  const tailGroups = tail === undefined || tail === "" ? [] : tail.split(":");
  const missing = 8 - headGroups.length - tailGroups.length;
  const groups = [...headGroups, ...Array.from({ length: missing }, () => "0"), ...tailGroups];
  return groups.reduce((total, group) => (total << 16n) + BigInt(`0x${group || "0"}`), 0n);
};

const inIpv6 = (address: string, cidr: string): boolean => {
  const [base = "", bitsText = "128"] = cidr.split("/");
  const shift = BigInt(128 - Number(bitsText));
  return ipv6ToBigInt(address) >> shift === ipv6ToBigInt(base) >> shift;
};

const PRIVATE_V4 = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "224.0.0.0/4",
  "240.0.0.0/4",
];
const PRIVATE_V6 = ["::/128", "fc00::/7", "64:ff9b::/96", "2002::/16", "ff00::/8"];

/** What an address is, as far as reaching it from Mend goes. */
export const classifyAddress = (address: string): AddressClass => {
  const family = isIP(address);
  if (family === 4) {
    if (address === "169.254.169.254") return "metadata";
    if (inIpv4(address, "127.0.0.0/8")) return "loopback";
    if (inIpv4(address, "169.254.0.0/16")) return "link-local";
    return PRIVATE_V4.some((cidr) => inIpv4(address, cidr)) ? "private" : "public";
  }
  if (family === 6) {
    // An IPv4-mapped address is that IPv4 address.
    if (inIpv6(address, "::ffff:0:0/96")) {
      const value = ipv6ToBigInt(address) & 0xffffffffn;
      const dotted = [24n, 16n, 8n, 0n].map((shift) => String((value >> shift) & 255n)).join(".");
      return classifyAddress(dotted);
    }
    if (inIpv6(address, "fd00:ec2::254/128")) return "metadata";
    if (inIpv6(address, "::1/128")) return "loopback";
    if (inIpv6(address, "fe80::/10")) return "link-local";
    return PRIVATE_V6.some((cidr) => inIpv6(address, cidr)) ? "private" : "public";
  }
  return "private";
};

const METADATA_NAMES = new Set(["metadata.google.internal", "metadata"]);

const isLocalName = (host: string): boolean => host === "localhost" || host.endsWith(".localhost");

/** An allowed-host entry: a host name, or a CIDR over IPv4 or IPv6. */
const allows = (entry: string, host: string, address: string): boolean => {
  if (!entry.includes("/")) return entry.toLowerCase() === host;
  const base = entry.slice(0, entry.indexOf("/"));
  if (isIP(base) !== isIP(address)) return false;
  return isIP(address) === 4 ? inIpv4(address, entry) : inIpv6(address, entry);
};

// ─── The policy ─────────────────────────────────────────────────────────────

export interface SourcePolicyOptions {
  readonly profile: SourceProfile;
  /** Names or CIDRs a tenant profile may still reach (a Git server on the private network). */
  readonly allowedHosts: ReadonlyArray<string>;
  /** Every address a host name resolves to; injected so tests need no DNS. */
  readonly resolve: (host: string) => Promise<ReadonlyArray<string>>;
  /** Git command configuration captured at startup; explicit caller scopes take precedence. */
  readonly gitConfig?: Readonly<Record<string, string>>;
}

const quoteGitConfigParameter = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

export const makeSourcePolicy = (options: SourcePolicyOptions): SourcePolicy["Service"] => {
  const refused = (message: string) => new SourceRefused({ message });

  const check = Effect.fnUntraced(function* (source: string, actor: SourceActor) {
    const issue = repositoryCloneUrlIssue(source);
    if (issue !== null) return yield* refused(issue);
    const location = gitRemoteLocation(source);
    if (location === null) return yield* refused("That is not a repository URL Mend can clone.");
    const { host } = location;
    if (options.profile === "tenant" && location.scheme === "git") {
      return yield* refused("git:// is unauthenticated and unencrypted; use HTTPS or SSH.");
    }
    if (METADATA_NAMES.has(host)) return yield* refused(`${host} is not a repository host.`);
    const addresses =
      isIP(host) !== 0
        ? [host]
        : isLocalName(host)
          ? ["127.0.0.1"]
          : yield* Effect.tryPromise({
              try: () => options.resolve(host),
              catch: () => refused(`${host} does not resolve from this Mend.`),
            });
    if (addresses.length === 0) return yield* refused(`${host} does not resolve from this Mend.`);
    const clearance: SourceClearance = {
      source,
      scheme: location.scheme,
      host,
      port: location.port,
      addresses,
    };
    for (const address of addresses) {
      const kind = classifyAddress(address);
      if (kind === "public") continue;
      if (kind === "metadata") return yield* refused(`${host} is not a repository host.`);
      if (options.profile === "operator") {
        if (kind === "private" || actor.isOperator) continue;
        return yield* refused(`${host} is this machine; only the operator may clone from it.`);
      }
      // tenant: loopback and link-local can never be allowed, private only by name or range.
      if (
        kind === "private" &&
        options.allowedHosts.some((entry) => allows(entry, host, address))
      ) {
        continue;
      }
      return yield* refused(
        `${host} is on a private or reserved network. The operator can allow it with MEND_SOURCE_ALLOWED_HOSTS.`,
      );
    }
    return clearance;
  });

  const gitEnv = (env: Readonly<Record<string, string>>): Record<string, string> => {
    if (options.profile === "operator") return { ...env };
    const inherited = options.gitConfig ?? {};
    return {
      ...(env["GIT_CONFIG_COUNT"] === undefined ? inherited : {}),
      ...(env["GIT_CONFIG_PARAMETERS"] === undefined &&
      inherited["GIT_CONFIG_PARAMETERS"] !== undefined
        ? { GIT_CONFIG_PARAMETERS: inherited["GIT_CONFIG_PARAMETERS"] }
        : {}),
      ...env,
    };
  };

  const pinnedEnv = (
    clearance: SourceClearance,
    env: Readonly<Record<string, string>>,
  ): Record<string, string> => {
    const address = clearance.addresses[0];
    if (options.profile === "operator" || address === undefined) {
      return { ...env };
    }
    if (clearance.scheme === "ssh") {
      if (isIP(clearance.host) !== 0) return { ...env };
      return {
        ...env,
        GIT_SSH_COMMAND: `${env["GIT_SSH_COMMAND"] ?? "ssh"} -o HostName=${address} -o HostKeyAlias=${clearance.host}`,
      };
    }
    if (clearance.scheme === "http" || clearance.scheme === "https") {
      const port = clearance.port ?? (clearance.scheme === "https" ? 443 : 80);
      const pinned = gitEnv(env);
      const existing = Number(pinned["GIT_CONFIG_COUNT"] ?? "0");
      let index = Number.isInteger(existing) && existing > 0 ? existing : 0;
      const parameters = [pinned["GIT_CONFIG_PARAMETERS"] ?? ""];
      if (isIP(clearance.host) === 0) {
        const resolve = `${clearance.host}:${port}:${isIP(address) === 6 ? `[${address}]` : address}`;
        pinned[`GIT_CONFIG_KEY_${index}`] = "http.curloptResolve";
        pinned[`GIT_CONFIG_VALUE_${index}`] = resolve;
        index += 1;
        // PARAMETERS wins over counted config; URL-specific settings win over generic ones.
        // Append the checked host last so libcurl replaces earlier entries for that host/port.
        parameters.push(
          `${quoteGitConfigParameter("http.curloptResolve")}=${quoteGitConfigParameter(resolve)}`,
          `${quoteGitConfigParameter(`http.${clearance.source}.curloptResolve`)}=${quoteGitConfigParameter(resolve)}`,
        );
      }
      // Git prefers URL-specific settings over generic ones, even from a lower config scope.
      // The exact checked URL must refuse redirects too, before any unchecked host is reached.
      // PARAMETERS is read after counted config. Append refusals using Git's shell-quote grammar.
      return {
        ...pinned,
        GIT_CONFIG_PARAMETERS: [
          ...parameters,
          `${quoteGitConfigParameter("http.followRedirects")}='false'`,
          `${quoteGitConfigParameter(`http.${clearance.source}.followRedirects`)}='false'`,
        ]
          .filter((entry) => entry !== "")
          .join(" "),
        GIT_CONFIG_COUNT: String(index + 2),
        [`GIT_CONFIG_KEY_${index}`]: "http.followRedirects",
        [`GIT_CONFIG_VALUE_${index}`]: "false",
        [`GIT_CONFIG_KEY_${index + 1}`]: `http.${clearance.source}.followRedirects`,
        [`GIT_CONFIG_VALUE_${index + 1}`]: "false",
      };
    }
    return { ...env };
  };

  /**
   * Resolve and clear an operation before transport, retaining its original operand. The supplied
   * source still passes the existing policy. Captured command config composes before Git resolves
   * rewrites; only the effective destination receives pins, including SSH's first-option precedence.
   * Tenant operations with several distinct destinations refuse rather than share an ambiguous SSH
   * or DNS pin. Operators retain their configuration and every destination is checked.
   */
  const prepare = Effect.fnUntraced(function* (
    source: string | null,
    actor: SourceActor,
    operation: GitRemoteOperation,
  ): Effect.fn.Return<GitRemoteClearance, SourceRefused, Scope.Scope> {
    if (source !== null) yield* check(source, actor);
    else if (operation.direction === "clone") {
      return yield* new SourceRefused({ message: "A clone requires a repository source." });
    }
    const env = gitEnv(operation.env);
    const resolved = yield* resolveGitRemoteOperation({ ...operation, env }).pipe(
      Effect.mapError(
        (error) =>
          new SourceRefused({
            message:
              error.stage === "ambiguous-push" || error.stage.startsWith("clone-")
                ? error.message
                : "Git's effective repository destination could not be checked. The operation was refused.",
          }),
      ),
    );
    const { urls } = resolved;
    if (options.profile === "tenant" && new Set(urls).size > 1) {
      return yield* new SourceRefused({
        message:
          "This Git operation has several repository destinations. Tenant source policy requires one destination.",
      });
    }
    const clearances = yield* Effect.forEach(urls, (url) => check(url, actor));
    return {
      urls,
      pinnedEnv: (authentication) =>
        clearances.reduce((pinned, clearance) => pinnedEnv(clearance, pinned), {
          ...resolved.env,
          ...Object.fromEntries(
            Object.entries(authentication).filter(
              ([name]) =>
                name === "GIT_SSH_COMMAND" ||
                name === "SSH_AUTH_SOCK" ||
                name === "GIT_TERMINAL_PROMPT",
            ),
          ),
        }),
    };
  });

  return { profile: options.profile, check, prepare, pinnedEnv };
};

const resolveAll = async (host: string): Promise<ReadonlyArray<string>> =>
  (await lookup(host, { all: true, verbatim: true })).map((answer) => answer.address);
