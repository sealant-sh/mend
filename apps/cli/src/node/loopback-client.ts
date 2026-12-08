import type { LocalTicketKind } from "./loopback-grants.ts";
import { discoverLocalNodeLoopbackState, type NodeLoopbackState } from "./loopback-state.ts";

export interface LocalTicketIssueResponse {
  readonly ticketId: string;
  readonly ticket: string;
  readonly nodeId: string;
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly kind: LocalTicketKind;
  readonly target: string;
  readonly expiresAt: string;
  readonly leaseExpiresAt?: string;
}

export interface LocalLoopbackTarget {
  readonly wsUrl: string;
  readonly ticketId: string;
  readonly nodeId: string;
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly leaseExpiresAt?: string;
}

const LOCAL_PROBE_TIMEOUT_MS = 350;
const LOCAL_TICKET_TIMEOUT_MS = 5_000;

/**
 * Probe `mend node`'s `127.0.0.1:<port>/local-check` endpoint with the `0600` per-boot probeToken.
 * Fails closed (`false`) on any timeout, mismatch, or unreachable loopback listener.
 */
export const probeLocalNodeWorkspace = async (
  state: NodeLoopbackState,
  query?: {
    readonly workspaceId?: string;
    readonly runId?: string;
    readonly kind?: LocalTicketKind;
  },
): Promise<boolean> => {
  const url = new URL(`http://${state.host}:${String(state.port)}/local-check`);
  if (query?.workspaceId !== undefined) url.searchParams.set("workspaceId", query.workspaceId);
  if (query?.runId !== undefined) url.searchParams.set("runId", query.runId);
  if (query?.kind !== undefined) url.searchParams.set("kind", query.kind);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { "x-mend-probe-token": state.probeToken },
      signal: AbortSignal.timeout(LOCAL_PROBE_TIMEOUT_MS),
    });
    if (!res.ok) return false;
    const body: unknown = await res.json();
    return typeof body === "object" && body !== null && Reflect.get(body, "local") === true;
  } catch {
    return false;
  }
};

/**
 * Fast local check for `mend ssh proxy --check`: verifies a locally running `mend node` for
 * `serverUrl` currently hosts `workspaceId` (< 5ms, zero server RTT).
 */
export const isWorkspaceHostedLocally = async (input: {
  readonly serverUrl?: string;
  readonly workspaceId: string;
  readonly kind?: LocalTicketKind;
  readonly configPath?: string;
  readonly stateDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<NodeLoopbackState | null> => {
  const state = discoverLocalNodeLoopbackState({
    ...(input.configPath === undefined ? {} : { configPath: input.configPath }),
    ...(input.stateDir === undefined ? {} : { stateDir: input.stateDir }),
    ...(input.env === undefined ? {} : { env: input.env }),
    ...(input.serverUrl === undefined ? {} : { expectedServerUrl: input.serverUrl }),
  });
  if (state === null) return null;
  const ok = await probeLocalNodeWorkspace(state, {
    workspaceId: input.workspaceId,
    ...(input.kind === undefined ? {} : { kind: input.kind }),
  });
  return ok ? state : null;
};

const parseIssuedTicket = (raw: unknown): LocalTicketIssueResponse | null => {
  if (typeof raw !== "object" || raw === null) return null;
  const ticketId = Reflect.get(raw, "ticketId");
  const ticket = Reflect.get(raw, "ticket");
  const nodeId = Reflect.get(raw, "nodeId");
  const sessionId = Reflect.get(raw, "sessionId");
  const workspaceId = Reflect.get(raw, "workspaceId");
  const kind = Reflect.get(raw, "kind");
  const target = Reflect.get(raw, "target");
  const expiresAt = Reflect.get(raw, "expiresAt");
  const leaseExpiresAt = Reflect.get(raw, "leaseExpiresAt");
  if (
    typeof ticketId !== "string" ||
    typeof ticket !== "string" ||
    typeof nodeId !== "string" ||
    typeof sessionId !== "string" ||
    typeof workspaceId !== "string" ||
    (kind !== "tty" && kind !== "service" && kind !== "ssh") ||
    typeof target !== "string" ||
    typeof expiresAt !== "string"
  ) {
    return null;
  }
  return {
    ticketId,
    ticket,
    nodeId,
    sessionId,
    workspaceId,
    kind,
    target,
    expiresAt,
    ...(typeof leaseExpiresAt === "string" ? { leaseExpiresAt } : {}),
  };
};

/**
 * Attempt to mint a single-use loopback attach ticket from the Mend server for a session hosted
 * on this PC's running `mend node`. Returns `null` on ANY mismatch, offline node, or error so
 * callers fall back seamlessly to the Mend server path without breaking users.
 */
export const tryResolveLocalLoopbackTarget = async (input: {
  readonly serverUrl: string;
  readonly authHeaders: Readonly<Record<string, string>>;
  readonly sessionId: string;
  readonly executorNodeId?: string | null;
  readonly workspaceId?: string | null;
  readonly kind: LocalTicketKind;
  readonly processId?: string;
  readonly serviceId?: string;
  readonly target?: string;
  readonly fromSequence?: bigint;
  readonly configPath?: string;
  readonly stateDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  /** Skip the `/local-check` HTTP probe when the caller already verified local placement (e.g. `mend ssh proxy` after `--check`). */
  readonly skipLocalProbe?: boolean;
}): Promise<LocalLoopbackTarget | null> => {
  const normalizedServer = input.serverUrl.replace(/\/+$/, "");
  const state = discoverLocalNodeLoopbackState({
    ...(input.configPath === undefined ? {} : { configPath: input.configPath }),
    ...(input.stateDir === undefined ? {} : { stateDir: input.stateDir }),
    ...(input.env === undefined ? {} : { env: input.env }),
    expectedServerUrl: normalizedServer,
    ...(input.executorNodeId ? { expectedNodeId: input.executorNodeId } : {}),
  });
  if (state === null) return null;

  if (input.skipLocalProbe !== true) {
    const hostedHere = await probeLocalNodeWorkspace(
      state,
      input.workspaceId ? { workspaceId: input.workspaceId } : undefined,
    );
    if (!hostedHere) return null;
  }

  const payload: Record<string, unknown> = { kind: input.kind };
  if (input.processId !== undefined) payload["processId"] = input.processId;
  if (input.serviceId !== undefined) payload["serviceId"] = input.serviceId;
  if (input.target !== undefined) payload["target"] = input.target;

  try {
    const res = await fetch(
      `${normalizedServer}/api/sessions/${encodeURIComponent(input.sessionId)}/local-ticket`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...input.authHeaders,
        },
        body: JSON.stringify(payload),
        signal: input.signal ?? AbortSignal.timeout(LOCAL_TICKET_TIMEOUT_MS),
      },
    );
    if (!res.ok) return null;
    const issued = parseIssuedTicket(await res.json());
    if (issued === null || issued.nodeId !== state.nodeId || issued.kind !== input.kind) {
      return null;
    }

    const wsUrl = new URL(`ws://${state.host}:${String(state.port)}/${input.kind}`);
    wsUrl.searchParams.set("ticket", issued.ticket);
    if (input.kind === "tty" && input.fromSequence !== undefined) {
      wsUrl.searchParams.set("from", input.fromSequence.toString());
    }
    return {
      wsUrl: wsUrl.toString(),
      ticketId: issued.ticketId,
      nodeId: issued.nodeId,
      sessionId: issued.sessionId,
      workspaceId: issued.workspaceId,
      ...(issued.leaseExpiresAt === undefined ? {} : { leaseExpiresAt: issued.leaseExpiresAt }),
    };
  } catch {
    return null;
  }
};

/**
 * Extend the 60s SSH validation lease on the Mend server for an open loopback SSH connection.
 * Returns `true` when renewed; `false` triggers immediate client-side close (and server-side
 * revocation / node-side lease expiry enforces fail-closed termination regardless).
 */
export const renewLocalLoopbackTicket = async (input: {
  readonly serverUrl: string;
  readonly authHeaders: Readonly<Record<string, string>>;
  readonly sessionId: string;
  readonly ticketId: string;
}): Promise<boolean> => {
  const normalizedServer = input.serverUrl.replace(/\/+$/, "");
  try {
    const res = await fetch(
      `${normalizedServer}/api/sessions/${encodeURIComponent(input.sessionId)}/local-ticket/renew`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...input.authHeaders,
        },
        body: JSON.stringify({ ticketId: input.ticketId }),
        signal: AbortSignal.timeout(LOCAL_TICKET_TIMEOUT_MS),
      },
    );
    if (!res.ok) return false;
    const parsed: unknown = await res.json();
    return typeof parsed === "object" && parsed !== null && Reflect.get(parsed, "renewed") === true;
  } catch {
    return false;
  }
};
