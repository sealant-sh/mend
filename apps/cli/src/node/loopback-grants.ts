import { createHash, timingSafeEqual } from "node:crypto";

export type LocalTicketKind = "tty" | "service" | "ssh";

export interface LocalTicketAllowedSshKey {
  readonly fingerprint: string;
  readonly algorithm: string;
}

export interface LocalTicketGrantInput {
  readonly ticketId: string;
  readonly ticketHash: string;
  readonly kind: LocalTicketKind;
  readonly runId: string;
  readonly workspaceId: string;
  readonly clientSessionId: string;
  readonly target: string;
  readonly expiresAt: string;
  readonly sessionId?: string;
  readonly leaseExpiresAt?: string;
  readonly allowedSshKeys?: ReadonlyArray<LocalTicketAllowedSshKey>;
}

export interface LocalTicketRenewInput {
  readonly ticketId: string;
  readonly leaseExpiresAt: string;
}

export interface LocalTicketRevokeFilter {
  readonly all?: true;
  readonly ticketId?: string;
  readonly workspaceId?: string;
  readonly sessionId?: string;
  readonly clientSessionId?: string;
  readonly sshKeyFingerprint?: string;
  readonly reason?: string;
}

export interface ConsumedLocalTicket {
  readonly ticketId: string;
  readonly kind: LocalTicketKind;
  readonly runId: string;
  readonly workspaceId: string;
  readonly clientSessionId: string;
  readonly target: string;
  readonly sessionId?: string;
  readonly leaseExpiresAtMs?: number;
  readonly allowedSshKeys: ReadonlyArray<LocalTicketAllowedSshKey>;
  readonly bindSshKeyFingerprint: (fingerprint: string) => void;
  readonly release: () => void;
}

interface PendingGrantRecord {
  readonly ticketId: string;
  readonly ticketHashBuf: Buffer;
  readonly kind: LocalTicketKind;
  readonly runId: string;
  readonly workspaceId: string;
  readonly clientSessionId: string;
  readonly target: string;
  readonly expiresAtMs: number;
  readonly sessionId?: string;
  readonly leaseExpiresAtMs?: number;
  readonly allowedSshKeys: ReadonlyArray<LocalTicketAllowedSshKey>;
}

interface ActiveConnectionRecord {
  readonly ticketId: string;
  readonly kind: LocalTicketKind;
  readonly workspaceId: string;
  readonly clientSessionId: string;
  readonly sessionId?: string;
  sshKeyFingerprint: string | null;
  readonly close: (reason: string) => void;
  leaseTimer: ReturnType<typeof setTimeout> | null;
}

const MAX_PENDING_GRANTS = 256;
const MAX_SSH_LEASE_MS = 65_000;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

export const hashLocalAttachTicket = (rawTicket: string): string =>
  createHash("sha256").update(rawTicket, "utf8").digest("hex");

export interface LocalTicketRegistry {
  readonly grant: (input: LocalTicketGrantInput) => {
    readonly accepted: true;
    readonly ticketId: string;
  };
  readonly consume: (input: {
    readonly rawTicket: string;
    readonly kind: LocalTicketKind;
    readonly expectedTarget?: string;
    readonly onRevoke: (reason: string) => void;
  }) => ConsumedLocalTicket | null;
  readonly renew: (input: LocalTicketRenewInput) => {
    readonly renewed: boolean;
    readonly ticketId: string;
  };
  readonly revoke: (filter: LocalTicketRevokeFilter) => { readonly revokedCount: number };
  readonly clearAll: (reason: string) => number;
  readonly pendingCount: () => number;
  readonly activeCount: () => number;
}

const matchesFilter = (
  item: {
    readonly ticketId: string;
    readonly workspaceId: string;
    readonly clientSessionId: string;
    readonly sessionId?: string;
    readonly sshKeyFingerprints: ReadonlyArray<string>;
  },
  filter: LocalTicketRevokeFilter,
): boolean => {
  if (filter.all === true) return true;
  if (filter.ticketId !== undefined && item.ticketId !== filter.ticketId) return false;
  if (filter.workspaceId !== undefined && item.workspaceId !== filter.workspaceId) return false;
  if (filter.clientSessionId !== undefined && item.clientSessionId !== filter.clientSessionId) {
    return false;
  }
  if (filter.sessionId !== undefined && item.sessionId !== filter.sessionId) return false;
  if (
    filter.sshKeyFingerprint !== undefined &&
    !item.sshKeyFingerprints.includes(filter.sshKeyFingerprint)
  ) {
    return false;
  }
  return true;
};

/**
 * In-memory, single-use grant and active-connection registry for `mend node`'s loopback fast path.
 * Never persists ticket material to disk; every grant is bound to the live WSS session and wiped
 * immediately on disconnect, `1012` replacement, `4001` revocation, or explicit revoke RPC.
 */
export const createLocalTicketRegistry = (options?: {
  readonly now?: () => number;
  readonly maxSshLeaseMs?: number;
}): LocalTicketRegistry => {
  const now = options?.now ?? Date.now;
  const maxSshLeaseMs = options?.maxSshLeaseMs ?? MAX_SSH_LEASE_MS;
  const pendingByHash = new Map<string, PendingGrantRecord>();
  const activeByTicketId = new Map<string, ActiveConnectionRecord>();

  const pruneExpiredPending = (currentMs: number): void => {
    for (const [hash, entry] of pendingByHash.entries()) {
      if (entry.expiresAtMs <= currentMs) {
        pendingByHash.delete(hash);
      }
    }
  };

  const armLeaseTimer = (record: ActiveConnectionRecord, leaseExpiresAtMs: number): void => {
    if (record.leaseTimer !== null) {
      clearTimeout(record.leaseTimer);
      record.leaseTimer = null;
    }
    const currentMs = now();
    const clampedTarget = Math.min(leaseExpiresAtMs, currentMs + maxSshLeaseMs);
    const delayMs = Math.max(0, clampedTarget - currentMs);
    record.leaseTimer = setTimeout(() => {
      record.leaseTimer = null;
      if (activeByTicketId.delete(record.ticketId)) {
        record.close("ssh-key-lease-expired");
      }
    }, delayMs);
    record.leaseTimer.unref();
  };

  const grant: LocalTicketRegistry["grant"] = (input) => {
    if (!SHA256_HEX_RE.test(input.ticketHash)) {
      throw new Error("Local ticket grant ticketHash must be 64 lowercase hex characters.");
    }
    const expiresAtMs = Date.parse(input.expiresAt);
    if (Number.isNaN(expiresAtMs)) {
      throw new Error("Local ticket grant expiresAt must be a valid ISO timestamp.");
    }
    let leaseExpiresAtMs: number | undefined;
    if (input.leaseExpiresAt !== undefined) {
      leaseExpiresAtMs = Date.parse(input.leaseExpiresAt);
      if (Number.isNaN(leaseExpiresAtMs)) {
        throw new Error("Local ticket grant leaseExpiresAt must be a valid ISO timestamp.");
      }
    }
    if (
      input.kind === "ssh" &&
      (leaseExpiresAtMs === undefined ||
        input.allowedSshKeys === undefined ||
        input.allowedSshKeys.length === 0)
    ) {
      throw new Error("SSH local ticket grant requires leaseExpiresAt and allowedSshKeys.");
    }

    const currentMs = now();
    pruneExpiredPending(currentMs);
    if (pendingByHash.size >= MAX_PENDING_GRANTS) {
      // Evict oldest pending grant to keep memory bounded under burst traffic.
      const oldestKey = pendingByHash.keys().next().value;
      if (oldestKey !== undefined) pendingByHash.delete(oldestKey);
    }

    pendingByHash.set(input.ticketHash, {
      ticketId: input.ticketId,
      ticketHashBuf: Buffer.from(input.ticketHash, "hex"),
      kind: input.kind,
      runId: input.runId,
      workspaceId: input.workspaceId,
      clientSessionId: input.clientSessionId,
      target: input.target,
      expiresAtMs,
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      ...(leaseExpiresAtMs === undefined ? {} : { leaseExpiresAtMs }),
      allowedSshKeys: input.allowedSshKeys ?? [],
    });

    return { accepted: true as const, ticketId: input.ticketId };
  };

  const consume: LocalTicketRegistry["consume"] = (input) => {
    const currentMs = now();
    pruneExpiredPending(currentMs);
    if (input.rawTicket.length === 0) return null;

    const hashHex = hashLocalAttachTicket(input.rawTicket);
    const candidate = pendingByHash.get(hashHex);
    if (candidate === undefined) return null;

    const providedBuf = Buffer.from(hashHex, "hex");
    if (
      providedBuf.length !== candidate.ticketHashBuf.length ||
      !timingSafeEqual(providedBuf, candidate.ticketHashBuf)
    ) {
      return null;
    }

    if (candidate.expiresAtMs <= currentMs) {
      pendingByHash.delete(hashHex);
      return null;
    }
    if (candidate.kind !== input.kind) {
      return null;
    }
    if (input.expectedTarget !== undefined && candidate.target !== input.expectedTarget) {
      return null;
    }
    if (candidate.kind === "ssh") {
      if (candidate.leaseExpiresAtMs === undefined || candidate.leaseExpiresAtMs <= currentMs) {
        pendingByHash.delete(hashHex);
        return null;
      }
    }

    // Single-use atomic spend before opening any local workspace channel.
    pendingByHash.delete(hashHex);

    const activeRecord: ActiveConnectionRecord = {
      ticketId: candidate.ticketId,
      kind: candidate.kind,
      workspaceId: candidate.workspaceId,
      clientSessionId: candidate.clientSessionId,
      ...(candidate.sessionId === undefined ? {} : { sessionId: candidate.sessionId }),
      sshKeyFingerprint: null,
      close: input.onRevoke,
      leaseTimer: null,
    };
    activeByTicketId.set(candidate.ticketId, activeRecord);
    if (candidate.leaseExpiresAtMs !== undefined) {
      armLeaseTimer(activeRecord, candidate.leaseExpiresAtMs);
    }

    return {
      ticketId: candidate.ticketId,
      kind: candidate.kind,
      runId: candidate.runId,
      workspaceId: candidate.workspaceId,
      clientSessionId: candidate.clientSessionId,
      target: candidate.target,
      ...(candidate.sessionId === undefined ? {} : { sessionId: candidate.sessionId }),
      ...(candidate.leaseExpiresAtMs === undefined
        ? {}
        : { leaseExpiresAtMs: candidate.leaseExpiresAtMs }),
      allowedSshKeys: candidate.allowedSshKeys,
      bindSshKeyFingerprint: (fingerprint: string) => {
        activeRecord.sshKeyFingerprint = fingerprint;
      },
      release: () => {
        if (activeRecord.leaseTimer !== null) {
          clearTimeout(activeRecord.leaseTimer);
          activeRecord.leaseTimer = null;
        }
        activeByTicketId.delete(candidate.ticketId);
      },
    };
  };

  const renew: LocalTicketRegistry["renew"] = (input) => {
    const leaseExpiresAtMs = Date.parse(input.leaseExpiresAt);
    if (Number.isNaN(leaseExpiresAtMs) || leaseExpiresAtMs <= now()) {
      return { renewed: false, ticketId: input.ticketId };
    }
    const active = activeByTicketId.get(input.ticketId);
    if (active === undefined) {
      return { renewed: false, ticketId: input.ticketId };
    }
    armLeaseTimer(active, leaseExpiresAtMs);
    return { renewed: true, ticketId: input.ticketId };
  };

  const revoke: LocalTicketRegistry["revoke"] = (filter) => {
    const hasSelector =
      filter.all === true ||
      filter.ticketId !== undefined ||
      filter.workspaceId !== undefined ||
      filter.sessionId !== undefined ||
      filter.clientSessionId !== undefined ||
      filter.sshKeyFingerprint !== undefined;
    if (!hasSelector) return { revokedCount: 0 };

    const reason = filter.reason ?? "revoked";
    let revokedCount = 0;

    for (const [hash, entry] of pendingByHash.entries()) {
      if (
        matchesFilter(
          {
            ticketId: entry.ticketId,
            workspaceId: entry.workspaceId,
            clientSessionId: entry.clientSessionId,
            ...(entry.sessionId === undefined ? {} : { sessionId: entry.sessionId }),
            sshKeyFingerprints: entry.allowedSshKeys.map((k) => k.fingerprint),
          },
          filter,
        )
      ) {
        pendingByHash.delete(hash);
        revokedCount += 1;
      }
    }

    for (const [ticketId, active] of activeByTicketId.entries()) {
      if (
        matchesFilter(
          {
            ticketId: active.ticketId,
            workspaceId: active.workspaceId,
            clientSessionId: active.clientSessionId,
            ...(active.sessionId === undefined ? {} : { sessionId: active.sessionId }),
            sshKeyFingerprints: active.sshKeyFingerprint === null ? [] : [active.sshKeyFingerprint],
          },
          filter,
        )
      ) {
        if (active.leaseTimer !== null) {
          clearTimeout(active.leaseTimer);
          active.leaseTimer = null;
        }
        activeByTicketId.delete(ticketId);
        revokedCount += 1;
        active.close(reason);
      }
    }

    return { revokedCount };
  };

  const clearAll: LocalTicketRegistry["clearAll"] = (reason) => {
    let count = pendingByHash.size;
    pendingByHash.clear();
    for (const [ticketId, active] of activeByTicketId.entries()) {
      if (active.leaseTimer !== null) {
        clearTimeout(active.leaseTimer);
        active.leaseTimer = null;
      }
      activeByTicketId.delete(ticketId);
      count += 1;
      active.close(reason);
    }
    return count;
  };

  return {
    grant,
    consume,
    renew,
    revoke,
    clearAll,
    pendingCount: () => pendingByHash.size,
    activeCount: () => activeByTicketId.size,
  };
};
