import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { ComputeNodeRuntime, ComputeNodeScope } from "@mend/domain/workbench";
import { Effect, Redacted, Schema } from "effect";

const StoredNodeConfigJson = Schema.Struct({
  version: Schema.Literal(1),
  serverUrl: Schema.NonEmptyString,
  nodeId: Schema.NonEmptyString,
  nodeName: Schema.NonEmptyString,
  scope: Schema.optionalKey(ComputeNodeScope),
  organizationId: Schema.NullOr(Schema.String),
  nodeToken: Schema.NonEmptyString,
  defaultRuntime: Schema.optionalKey(ComputeNodeRuntime),
  maxSessions: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  stateDirs: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
});

export class NodeConfigError extends Schema.TaggedError<NodeConfigError>()("NodeConfigError", {
  reason: Schema.Literals(["missing", "unreadable", "invalid", "symlink", "write-failed"]),
  message: Schema.String,
}) {}

/** Stored paired-node credentials in memory, with `nodeToken` always wrapped in `Redacted`. */
export interface StoredNodeConfig {
  readonly version: 1;
  readonly serverUrl: string;
  readonly nodeId: string;
  readonly nodeName: string;
  readonly scope?: ComputeNodeScope;
  readonly organizationId: string | null;
  readonly nodeToken: Redacted.Redacted;
  readonly defaultRuntime?: ComputeNodeRuntime;
  readonly maxSessions?: number;
  readonly stateDirs?: ReadonlyArray<string>;
}

/** Resolve the default Mend config directory (`$XDG_CONFIG_HOME/mend` or `~/.config/mend`). */
export const defaultNodeConfigDir = (env: NodeJS.ProcessEnv = process.env): string => {
  const xdg = env["XDG_CONFIG_HOME"];
  const base =
    xdg !== undefined && xdg.trim() !== "" ? xdg.trim() : path.join(os.homedir(), ".config");
  return path.join(base, "mend");
};

/** Resolve the node credentials file path (`--config` > `MEND_NODE_CONFIG` > `<configDir>/node.json`). */
export const resolveNodeConfigPath = (
  explicitPath?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string => {
  if (explicitPath !== undefined && explicitPath !== null && explicitPath.trim() !== "") {
    return path.resolve(explicitPath.trim());
  }
  const fromEnv = env["MEND_NODE_CONFIG"];
  if (fromEnv !== undefined && fromEnv.trim() !== "") {
    return path.resolve(fromEnv.trim());
  }
  return path.join(defaultNodeConfigDir(env), "node.json");
};

/** Resolve the local state directory for control sockets and staged secret env files (mode 0700). */
export const resolveNodeStateDir = (
  explicitDir?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string => {
  if (explicitDir !== undefined && explicitDir !== null && explicitDir.trim() !== "") {
    return path.resolve(explicitDir.trim());
  }
  const fromEnv = env["MEND_NODE_STATE_DIR"];
  if (fromEnv !== undefined && fromEnv.trim() !== "") {
    return path.resolve(fromEnv.trim());
  }
  const xdgState = env["XDG_STATE_HOME"];
  const base =
    xdgState !== undefined && xdgState.trim() !== ""
      ? xdgState.trim()
      : path.join(os.homedir(), ".local", "state");
  return path.join(base, "mend", "node");
};

const SAFE_NODE_ID_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

/**
 * Scope a pairing's runtime state under `<stateDir>/n-<16hex>` (keyed by SHA-256 of `nodeId`)
 * so multiple pairings sharing a parent state directory never overwrite or delete each other's
 * sockets, TLS keys, or secrets, while staying well under the 104-byte Unix socket path limit.
 */
export const resolveScopedNodeStateDir = (stateDir: string, nodeId: string): string => {
  const trimmed = nodeId.trim();
  if (
    trimmed.length === 0 ||
    trimmed === "." ||
    trimmed === ".." ||
    !SAFE_NODE_ID_SEGMENT_RE.test(trimmed)
  ) {
    throw new NodeConfigError({
      reason: "invalid",
      message: `Node id '${nodeId}' cannot be used as a state directory segment.`,
    });
  }
  const shortHash = crypto.createHash("sha256").update(trimmed).digest("hex").slice(0, 16);
  return path.join(path.resolve(stateDir), `n-${shortHash}`);
};

const ensurePrivateDir = (dirPath: string): void => {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dirPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new NodeConfigError({
      reason: "symlink",
      message: `Refusing to use non-directory or symbolic link path '${dirPath}'.`,
    });
  }
  fs.chmodSync(dirPath, 0o700);
};

/** Read and validate `node.json`, rejecting symbolic links and wrapping `nodeToken` in `Redacted`. */
export const readNodeConfig = (
  filePath: string,
): Effect.Effect<StoredNodeConfig, NodeConfigError> =>
  Effect.try({
    try: () => {
      if (!fs.existsSync(filePath)) {
        throw new NodeConfigError({
          reason: "missing",
          message: `No paired node configuration found at ${filePath}. Run 'mend node pair' first.`,
        });
      }
      const stat = fs.lstatSync(filePath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new NodeConfigError({
          reason: "symlink",
          message: `Refusing to read node configuration from non-regular file or symbolic link '${filePath}'.`,
        });
      }
      const raw = fs.readFileSync(filePath, "utf8");
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new NodeConfigError({
          reason: "invalid",
          message: `Node configuration at ${filePath} is not valid JSON.`,
        });
      }
      const decoded = Schema.decodeUnknownResult(StoredNodeConfigJson)(parsed);
      if (decoded._tag === "Failure") {
        throw new NodeConfigError({
          reason: "invalid",
          message: `Node configuration at ${filePath} is missing required fields.`,
        });
      }
      const value = decoded.success;
      return {
        version: value.version,
        serverUrl: value.serverUrl.replace(/\/+$/, ""),
        nodeId: value.nodeId,
        nodeName: value.nodeName,
        ...(value.scope === undefined ? {} : { scope: value.scope }),
        organizationId: value.organizationId,
        nodeToken: Redacted.make(value.nodeToken),
        ...(value.defaultRuntime === undefined ? {} : { defaultRuntime: value.defaultRuntime }),
        ...(value.maxSessions === undefined ? {} : { maxSessions: value.maxSessions }),
        ...(value.stateDirs === undefined ? {} : { stateDirs: value.stateDirs }),
      } satisfies StoredNodeConfig;
    },
    catch: (cause) =>
      cause instanceof NodeConfigError
        ? cause
        : new NodeConfigError({
            reason: "unreadable",
            message: `Could not read node configuration at ${filePath}: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
  });

/** Atomically write `node.json` with mode `0600` inside a `0700` parent directory (no symlink targets). */
export const writeNodeConfig = (
  filePath: string,
  config: StoredNodeConfig,
): Effect.Effect<void, NodeConfigError> =>
  Effect.try({
    try: () => {
      const dir = path.dirname(filePath);
      ensurePrivateDir(dir);
      if (fs.existsSync(filePath)) {
        const existing = fs.lstatSync(filePath);
        if (existing.isSymbolicLink() || !existing.isFile()) {
          throw new NodeConfigError({
            reason: "symlink",
            message: `Refusing to overwrite non-regular file or symbolic link '${filePath}'.`,
          });
        }
      }
      const payload = JSON.stringify(
        {
          version: 1,
          serverUrl: config.serverUrl.replace(/\/+$/, ""),
          nodeId: config.nodeId,
          nodeName: config.nodeName,
          ...(config.scope === undefined ? {} : { scope: config.scope }),
          organizationId: config.organizationId,
          nodeToken: Redacted.value(config.nodeToken),
          ...(config.defaultRuntime === undefined ? {} : { defaultRuntime: config.defaultRuntime }),
          ...(config.maxSessions === undefined ? {} : { maxSessions: config.maxSessions }),
          ...(config.stateDirs === undefined || config.stateDirs.length === 0
            ? {}
            : { stateDirs: config.stateDirs }),
        },
        null,
        2,
      );
      const tmpPath = path.join(dir, `.node.${crypto.randomBytes(8).toString("hex")}.tmp`);
      try {
        fs.writeFileSync(tmpPath, `${payload}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
        fs.chmodSync(tmpPath, 0o600);
        fs.renameSync(tmpPath, filePath);
        fs.chmodSync(filePath, 0o600);
      } catch (error) {
        fs.rmSync(tmpPath, { force: true });
        throw error;
      }
    },
    catch: (cause) =>
      cause instanceof NodeConfigError
        ? cause
        : new NodeConfigError({
            reason: "write-failed",
            message: `Could not save node configuration at ${filePath}: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
  });

/** Remove `node.json` if it exists as a regular file (never follows symlinks). */
export const removeNodeConfig = (filePath: string): Effect.Effect<boolean, NodeConfigError> =>
  Effect.try({
    try: () => {
      if (!fs.existsSync(filePath)) return false;
      const stat = fs.lstatSync(filePath);
      if (stat.isSymbolicLink()) {
        throw new NodeConfigError({
          reason: "symlink",
          message: `Refusing to remove symbolic link '${filePath}'.`,
        });
      }
      fs.unlinkSync(filePath);
      return true;
    },
    catch: (cause) =>
      cause instanceof NodeConfigError
        ? cause
        : new NodeConfigError({
            reason: "write-failed",
            message: `Could not remove node configuration at ${filePath}: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
  });

/** Path to the drain marker file inside a node's scoped state directory. */
export const nodeDrainMarkerPath = (stateDir: string, nodeId: string): string =>
  path.join(resolveScopedNodeStateDir(stateDir, nodeId), "draining");

/** True when this node has been marked draining (`mend node drain`). */
export const isNodeDraining = (stateDir: string, nodeId: string): boolean => {
  try {
    return fs.existsSync(nodeDrainMarkerPath(stateDir, nodeId));
  } catch {
    return false;
  }
};

/** Mark or unmark a node as draining so new cloud launches stop landing on it. */
export const setNodeDraining = (
  stateDir: string,
  nodeId: string,
  draining: boolean,
): Effect.Effect<void, NodeConfigError> =>
  Effect.try({
    try: () => {
      const marker = nodeDrainMarkerPath(stateDir, nodeId);
      if (draining) {
        ensurePrivateDir(path.dirname(marker));
        fs.writeFileSync(marker, `${new Date().toISOString()}\n`, {
          encoding: "utf8",
          mode: 0o600,
        });
      } else if (fs.existsSync(marker)) {
        fs.unlinkSync(marker);
      }
    },
    catch: (cause) =>
      cause instanceof NodeConfigError
        ? cause
        : new NodeConfigError({
            reason: "write-failed",
            message: `Could not update draining state: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
  });

/** Scrub any known token/code value or bearer credential from human-readable diagnostics. */
export const redactNodeSecret = (text: string, secret?: string | null): string => {
  let out = text.replace(/(Authorization:\s*Bearer\s+)[^\s'",]+/gi, "$1[redacted]");
  if (secret !== undefined && secret !== null && secret.length >= 6) {
    out = out.split(secret).join("[redacted]");
  }
  return out;
};
