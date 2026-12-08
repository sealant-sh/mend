import type { ComputeNodeRuntime, ComputePlacementTarget } from "@mend/domain/workbench";

import type { ApiCall } from "./pair.ts";
import { takeoverCommand } from "./session-takeover.ts";
import { redactCredentials } from "./shared.ts";

/**
 * `mend move <session> --to server|<computer>` (ADR 0030 §5.B, SLNT-1588):
 * planned move of a live session between a paired personal computer and the Mend server.
 */

const paint = (code: string) => (text: string) =>
  process.stdout.isTTY ? `\u001b[${code}m${text}\u001b[0m` : text;
const dim = paint("2");
const green = paint("32");
const amber = paint("33");

export const MOVE_USAGE =
  "usage: mend move <session> --to server|<computer> [--runtime docker|host-vm] [--force] [--json]";

interface SessionRowDto {
  readonly id: string;
  readonly harness: string;
  readonly label?: string | null;
}

interface NodeRowDto {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly connected: boolean;
}

export interface MoveResponseDto {
  readonly session: SessionRowDto;
  readonly outcome: "moved" | "already-there" | "stopped-saved";
  readonly fromPlacement:
    | { readonly kind: "server" }
    | {
        readonly kind: "node";
        readonly nodeId: string;
        readonly nodeName: string | null;
        readonly runtime: ComputeNodeRuntime | null;
      };
  readonly toPlacement:
    | { readonly kind: "server" }
    | {
        readonly kind: "node";
        readonly nodeId: string;
        readonly nodeName: string | null;
        readonly runtime: ComputeNodeRuntime | null;
      };
  readonly savedCaptureN: number | null;
  readonly epoch: number | null;
  readonly message: string;
}

export interface ParsedMoveArgs {
  readonly sessionPrefix: string;
  readonly to: string;
  readonly runtime: ComputeNodeRuntime | undefined;
  readonly force: boolean;
  readonly json: boolean;
}

export const parseMoveArgs = (
  args: ReadonlyArray<string>,
):
  | { readonly ok: true; readonly parsed: ParsedMoveArgs }
  | { readonly ok: false; readonly error: string } => {
  let to: string | undefined;
  let runtime: ComputeNodeRuntime | undefined;
  let force = false;
  let json = false;
  const positional: Array<string> = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--force") {
      force = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    const eq = arg.indexOf("=");
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const inlineValue = eq === -1 ? undefined : arg.slice(eq + 1).trim();
    if (flag === "--to") {
      const value = inlineValue ?? args[i + 1];
      if (
        value === undefined ||
        value.length === 0 ||
        (inlineValue === undefined && value.startsWith("-"))
      ) {
        return { ok: false, error: "--to requires a target (server or a paired computer name/id)" };
      }
      to = value;
      if (inlineValue === undefined) i += 1;
      continue;
    }
    if (flag === "--runtime") {
      const value = inlineValue ?? args[i + 1];
      if (value !== "docker" && value !== "host-vm") {
        return { ok: false, error: '--runtime must be "docker" or "host-vm"' };
      }
      runtime = value;
      if (inlineValue === undefined) i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      return { ok: false, error: `unknown option "${arg}" · ${MOVE_USAGE}` };
    }
    positional.push(arg);
  }

  const sessionPrefix = positional[0];
  if (sessionPrefix === undefined || to === undefined || positional.length > 1) {
    return { ok: false, error: MOVE_USAGE };
  }
  if (to.toLowerCase() === "server" && runtime !== undefined) {
    return { ok: false, error: "--runtime applies only when moving to a paired computer" };
  }
  return { ok: true, parsed: { sessionPrefix, to, runtime, force, json } };
};

export interface MoveCommandIo {
  readonly stdout?: (line: string) => void;
  readonly fail?: (message: string) => never;
  readonly spin?: <T>(label: string, work: Promise<T>) => Promise<T>;
  readonly takeoverApi?: ApiCall;
}

const defaultIo: Required<Pick<MoveCommandIo, "stdout" | "fail" | "spin">> = {
  stdout: (line) => {
    process.stdout.write(`${redactCredentials(line)}\n`);
  },
  fail: (message) => {
    process.stderr.write(`mend: ${redactCredentials(message)}\n`);
    process.exit(1);
  },
  spin: (_label, work) => work,
};

export const resolveMoveTarget = async (
  api: ApiCall,
  to: string,
  runtime: ComputeNodeRuntime | undefined,
  fail: (message: string) => never,
): Promise<ComputePlacementTarget> => {
  if (to.trim().toLowerCase() === "server") {
    return { kind: "server" };
  }
  const nodes = await api<ReadonlyArray<NodeRowDto>>("GET", "/nodes");
  const active = nodes.filter((node) => node.status !== "revoked");
  const query = to.trim();
  const lower = query.toLowerCase();
  const exactId = active.find((node) => node.id === query);
  if (exactId !== undefined) {
    return {
      kind: "node",
      nodeId: exactId.id,
      ...(runtime === undefined ? {} : { runtime }),
      fallbackToServer: false,
    };
  }
  const byName = active.filter((node) => node.name.toLowerCase() === lower);
  if (byName.length === 1) {
    return {
      kind: "node",
      nodeId: byName[0]!.id,
      ...(runtime === undefined ? {} : { runtime }),
      fallbackToServer: false,
    };
  }
  if (byName.length > 1) {
    return fail(`"${query}" matches ${byName.length} paired computers; pass the node id instead`);
  }
  const byPrefix = active.filter((node) => node.id.startsWith(query));
  if (byPrefix.length === 1) {
    return {
      kind: "node",
      nodeId: byPrefix[0]!.id,
      ...(runtime === undefined ? {} : { runtime }),
      fallbackToServer: false,
    };
  }
  if (byPrefix.length > 1) {
    return fail(`"${query}" matches ${byPrefix.length} paired computers; type more of the id`);
  }
  const available =
    active.length === 0
      ? "no paired computers found"
      : `paired computers: ${active.map((n) => `${n.name} (${n.id})`).join(", ")}`;
  return fail(`unknown target "${query}" · pass "server" or a paired computer (${available})`);
};

export const moveCommand = async (
  api: ApiCall,
  args: ReadonlyArray<string>,
  io: MoveCommandIo = defaultIo,
): Promise<void> => {
  if (args.includes("--takeover")) {
    return takeoverCommand(io.takeoverApi ?? api, args, io);
  }
  const stdout = io.stdout ?? defaultIo.stdout;
  const fail = io.fail ?? defaultIo.fail;
  const spin = io.spin ?? defaultIo.spin;
  const result = parseMoveArgs(args);
  if (!result.ok) return fail(result.error);
  const { sessionPrefix, to, runtime, force, json } = result.parsed;

  const sessions = await api<ReadonlyArray<SessionRowDto>>("GET", "/sessions?retained=1");
  const matches = sessions.filter((session) => session.id.startsWith(sessionPrefix));
  if (matches.length > 1) {
    return fail(`"${sessionPrefix}" matches ${matches.length} sessions; type more of the id`);
  }
  const [session] = matches;
  if (session === undefined) {
    return fail(`no session starts with "${sessionPrefix}"`);
  }

  const targetPlacement = await resolveMoveTarget(api, to, runtime, fail);
  const targetLabel = targetPlacement.kind === "server" ? "the server" : to.trim();
  const movePromise = api<MoveResponseDto>("POST", `/sessions/${session.id}/move`, {
    targetPlacement,
    ...(force ? { force: true } : {}),
  });
  let response: MoveResponseDto;
  try {
    response = json
      ? await movePromise
      : await spin(`moving session to ${targetLabel}…`, movePromise);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (!force && msg.includes("An agent turn is still running.")) {
      return fail(`${msg} Pass --force to interrupt and move now.`);
    }
    throw error;
  }

  if (json) {
    stdout(JSON.stringify(response, null, 2));
    if (response.outcome === "stopped-saved") {
      process.exitCode = 1;
    }
    return;
  }

  if (response.outcome === "stopped-saved") {
    stdout(`${amber("!")} ${response.message}`);
    process.exitCode = 1;
    return;
  }

  const id8 = session.id.slice(0, 8);
  const epochNote = response.epoch === null ? "" : ` · epoch ${response.epoch}`;
  stdout(`${green("✓")} ${response.message} ${dim(`· ${session.harness} ${id8}${epochNote}`)}`);
};
