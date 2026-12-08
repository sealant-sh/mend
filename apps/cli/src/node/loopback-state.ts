import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { Option, Schema } from "effect";

import { resolveNodeConfigPath, resolveNodeStateDir, resolveScopedNodeStateDir } from "./config.ts";

/**
 * Runtime coordinates written by `mend node up` for the local loopback fast path (ADR 0030 §7,
 * SLNT-1587). Stored mode `0600` under the node's scoped state directory; carries no server tokens
 * or private keys — only the ephemeral `127.0.0.1:<port>` and a per-boot `probeToken` so other OS
 * users on a shared host cannot probe local workspace presence.
 */
export interface NodeLoopbackState {
  readonly version: 1;
  readonly nodeId: string;
  readonly serverUrl: string;
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly pid: number;
  readonly probeToken: string;
  readonly startedAt: string;
}

const NodeLoopbackStateSchema = Schema.Struct({
  version: Schema.Literal(1),
  nodeId: Schema.NonEmptyString,
  serverUrl: Schema.NonEmptyString,
  host: Schema.Literal("127.0.0.1"),
  port: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(65_535)),
  pid: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  probeToken: Schema.NonEmptyString,
  startedAt: Schema.NonEmptyString,
});

const decodeLoopbackState = Schema.decodeUnknownOption(NodeLoopbackStateSchema);

export const LOOPBACK_STATE_FILENAME = "loopback.json";

export const loopbackStatePath = (scopedNodeStateDir: string): string =>
  path.join(scopedNodeStateDir, LOOPBACK_STATE_FILENAME);

export const generateLoopbackProbeToken = (): string => randomBytes(24).toString("hex");

export const writeLoopbackState = (
  scopedNodeStateDir: string,
  state: NodeLoopbackState,
): string => {
  fs.mkdirSync(scopedNodeStateDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(scopedNodeStateDir, 0o700);
  } catch {
    // Best-effort permission tightening on non-POSIX filesystems.
  }
  const target = loopbackStatePath(scopedNodeStateDir);
  const tmp = `${target}.tmp.${String(process.pid)}.${randomBytes(6).toString("hex")}`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // Best-effort on non-POSIX.
  }
  fs.renameSync(tmp, target);
  return target;
};

export const removeLoopbackState = (scopedNodeStateDir: string, expectedPid?: number): void => {
  const target = loopbackStatePath(scopedNodeStateDir);
  try {
    if (expectedPid !== undefined) {
      const existing = readLoopbackStateFromFile(target);
      if (existing !== null && existing.pid !== expectedPid) {
        return;
      }
    }
    fs.rmSync(target, { force: true });
  } catch {
    // Best-effort cleanup.
  }
};

export const readLoopbackStateFromFile = (filePath: string): NodeLoopbackState | null => {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    const raw: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const decoded = decodeLoopbackState(raw);
    return Option.isSome(decoded) ? decoded.value : null;
  } catch {
    return null;
  }
};

/**
 * Locate and read the loopback state file for a locally paired node (`~/.config/mend/node.json`),
 * checking both recorded `stateDirs` and the default scoped state dir.
 */
export const discoverLocalNodeLoopbackState = (options?: {
  readonly configPath?: string;
  readonly stateDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly expectedServerUrl?: string;
  readonly expectedNodeId?: string;
}): NodeLoopbackState | null => {
  const env = options?.env ?? process.env;
  const cfgPath = options?.configPath ?? resolveNodeConfigPath(undefined, env);
  let nodeId = options?.expectedNodeId;
  let serverUrl = options?.expectedServerUrl?.replace(/\/+$/, "");
  const candidateRoots = new Set<string>();

  if (options?.stateDir !== undefined) {
    candidateRoots.add(options.stateDir);
  }
  candidateRoots.add(resolveNodeStateDir(undefined, env));

  try {
    const stat = fs.lstatSync(cfgPath);
    if (!stat.isSymbolicLink() && stat.isFile()) {
      const parsed: unknown = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      if (typeof parsed === "object" && parsed !== null) {
        const cfgNodeId = Reflect.get(parsed, "nodeId");
        const cfgServerUrl = Reflect.get(parsed, "serverUrl");
        const cfgStateDirs = Reflect.get(parsed, "stateDirs");
        if (typeof cfgNodeId === "string" && cfgNodeId.length > 0) {
          if (nodeId !== undefined && nodeId !== cfgNodeId) return null;
          nodeId = cfgNodeId;
        }
        if (typeof cfgServerUrl === "string" && cfgServerUrl.length > 0) {
          const normalizedCfgUrl = cfgServerUrl.replace(/\/+$/, "");
          if (serverUrl !== undefined && serverUrl !== normalizedCfgUrl) return null;
          serverUrl = normalizedCfgUrl;
        }
        if (Array.isArray(cfgStateDirs)) {
          for (const dir of cfgStateDirs) {
            if (typeof dir === "string" && dir.length > 0) candidateRoots.add(dir);
          }
        }
      }
    }
  } catch {
    if (nodeId === undefined) return null;
  }

  if (nodeId === undefined) return null;

  for (const root of candidateRoots) {
    const scoped = resolveScopedNodeStateDir(root, nodeId);
    const state = readLoopbackStateFromFile(loopbackStatePath(scoped));
    if (state === null) continue;
    if (state.nodeId !== nodeId) continue;
    if (serverUrl !== undefined && state.serverUrl.replace(/\/+$/, "") !== serverUrl) continue;
    return state;
  }
  return null;
};
