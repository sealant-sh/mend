import { createHash, randomBytes } from "node:crypto";

import {
  HarnessLayoutsRepo,
  OrganizationMembersRepo,
  ProjectsRepo,
  SessionProcessesRepo,
  SessionsRepo,
  ServicesRepo,
} from "@mend/db";
import { SessionId, SessionProcessId } from "@mend/domain";
import {
  PersonLayoutPlatform,
  SealantClients,
  SealantNodes,
  type ComputeNodeLocalTicketKind,
  type ComputeNodeLocalTicketSshKey,
} from "@mend/sealant";
import { Clock, Context, Effect, Layer, Result, Schema } from "effect";

export const LOCAL_ATTACH_TICKET_PREFIX = "mlt_";
export const LOCAL_ATTACH_TICKET_ID_PREFIX = "mltid_";
export const DEFAULT_LOCAL_TICKET_TTL_MS = 30_000;
export const DEFAULT_LOCAL_SSH_LEASE_TTL_MS = 60_000;

const MAX_TRACKED_TICKETS = 4096;

/**
 * Policy configuration for `LocalAttachTickets` (ADR 0030 §7, Effect A27 fail-closed default):
 * defaults to `enabled: false` until explicitly enabled by the composition root or test layer,
 * and caps TTLs strictly to the 30s single-use attach window and 60s SSH re-validation contract.
 */
export interface LocalAttachTicketsPolicyConfig {
  readonly enabled: boolean;
  readonly ticketTtlMs: number;
  readonly sshLeaseTtlMs: number;
}

export const DEFAULT_LOCAL_ATTACH_TICKETS_POLICY: LocalAttachTicketsPolicyConfig = {
  enabled: false,
  ticketTtlMs: DEFAULT_LOCAL_TICKET_TTL_MS,
  sshLeaseTtlMs: DEFAULT_LOCAL_SSH_LEASE_TTL_MS,
};

export const LocalAttachTicketsPolicy: Context.Reference<LocalAttachTicketsPolicyConfig> =
  Context.Reference<LocalAttachTicketsPolicyConfig>("@mend/sessions/LocalAttachTicketsPolicy", {
    defaultValue: () => DEFAULT_LOCAL_ATTACH_TICKETS_POLICY,
  });

export class LocalAttachTicketBadRequestError extends Schema.TaggedError<LocalAttachTicketBadRequestError>()(
  "LocalAttachTicketBadRequestError",
  { message: Schema.String },
) {}

export class LocalAttachTicketUnauthorizedError extends Schema.TaggedError<LocalAttachTicketUnauthorizedError>()(
  "LocalAttachTicketUnauthorizedError",
  { message: Schema.String },
) {}

export class LocalAttachTicketNotFoundError extends Schema.TaggedError<LocalAttachTicketNotFoundError>()(
  "LocalAttachTicketNotFoundError",
  { message: Schema.String },
) {}

export class LocalAttachTicketNotLocalError extends Schema.TaggedError<LocalAttachTicketNotLocalError>()(
  "LocalAttachTicketNotLocalError",
  { message: Schema.String },
) {}

export class LocalAttachTicketUnavailableError extends Schema.TaggedError<LocalAttachTicketUnavailableError>()(
  "LocalAttachTicketUnavailableError",
  { code: Schema.String, message: Schema.String },
) {}

export type LocalAttachTicketError =
  | LocalAttachTicketBadRequestError
  | LocalAttachTicketUnauthorizedError
  | LocalAttachTicketNotFoundError
  | LocalAttachTicketNotLocalError
  | LocalAttachTicketUnavailableError;

export interface IssueLocalAttachTicketInput {
  readonly accountId: string;
  readonly sessionId: string;
  readonly kind: ComputeNodeLocalTicketKind;
  readonly processId?: string;
  readonly serviceId?: string;
  readonly target?: string;
}

export interface IssuedLocalAttachTicket {
  readonly ticketId: string;
  readonly ticket: string;
  readonly nodeId: string;
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly kind: ComputeNodeLocalTicketKind;
  readonly target: string;
  readonly expiresAt: string;
  readonly leaseExpiresAt?: string;
}

export interface RenewLocalAttachTicketInput {
  readonly accountId: string;
  readonly sessionId: string;
  readonly ticketId: string;
}

export interface RenewedLocalAttachTicket {
  readonly renewed: boolean;
  readonly ticketId: string;
  readonly leaseExpiresAt: string;
}

interface TrackedLocalTicket {
  readonly ticketId: string;
  readonly accountId: string;
  readonly nodeId: string;
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly kind: ComputeNodeLocalTicketKind;
  readonly target: string;
  /** Fingerprints from the initial grant still believed active; shrunk per-key on removal. */
  readonly remainingSshKeyFingerprints: Set<string>;
  readonly createdAtMs: number;
  leaseExpiresAtMs: number;
}

export interface LocalAttachTicketsShape {
  readonly issue: (
    input: IssueLocalAttachTicketInput,
  ) => Effect.Effect<IssuedLocalAttachTicket, LocalAttachTicketError>;
  readonly renew: (
    input: RenewLocalAttachTicketInput,
  ) => Effect.Effect<RenewedLocalAttachTicket, LocalAttachTicketError>;
  readonly revokeBySshKey: (accountId: string, sshKeyFingerprint: string) => Effect.Effect<void>;
  readonly revokeForSession: (
    accountId: string,
    nodeId: string,
    sessionId: string,
    reason?: string,
  ) => Effect.Effect<void>;
  readonly revokeAllForUser: (accountId: string, reason?: string) => Effect.Effect<void>;
}

const sha256Hex = (value: string): string =>
  createHash("sha256").update(value, "utf8").digest("hex");

const parseExplicitPortTarget = (target: string): number | null => {
  const match = /^port:([1-9][0-9]{0,4})$/.exec(target);
  if (match === null) return null;
  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : null;
};

/**
 * Issues, renews, and revokes single-use 30s local loopback attach tickets for sessions hosted on
 * a person's own paired computer (`mend node`, ADR 0030 §7 / SLNT-1587).
 */
export class LocalAttachTickets extends Context.Service<
  LocalAttachTickets,
  LocalAttachTicketsShape
>()("@mend/sessions/LocalAttachTickets") {
  static readonly make: Effect.Effect<
    LocalAttachTicketsShape,
    never,
    | SessionsRepo
    | ProjectsRepo
    | OrganizationMembersRepo
    | SessionProcessesRepo
    | ServicesRepo
    | HarnessLayoutsRepo
    | PersonLayoutPlatform
    | SealantClients
    | SealantNodes
  > = Effect.gen(function* () {
    const sessions = yield* SessionsRepo;
    const projects = yield* ProjectsRepo;
    const orgMembers = yield* OrganizationMembersRepo;
    const processes = yield* SessionProcessesRepo;
    const services = yield* ServicesRepo;
    const harnessLayouts = yield* HarnessLayoutsRepo;
    const personLayoutPlatform = yield* PersonLayoutPlatform;
    const sealantClients = yield* SealantClients;
    const sealantNodes = yield* SealantNodes;
    const policy = yield* LocalAttachTicketsPolicy;

    const tracked = new Map<string, TrackedLocalTicket>();

    const pruneTracked = (nowMs: number): void => {
      for (const [id, entry] of tracked.entries()) {
        if (entry.leaseExpiresAtMs <= nowMs) {
          tracked.delete(id);
        }
      }
      while (tracked.size >= MAX_TRACKED_TICKETS) {
        const oldest = tracked.keys().next().value;
        if (oldest === undefined) break;
        tracked.delete(oldest);
      }
    };

    const loadAuthorizedLocalSession = Effect.fn("LocalAttachTickets.authorize")(function* (
      accountId: string,
      sessionId: string,
    ) {
      const session = yield* sessions
        .byId(SessionId.make(sessionId))
        .pipe(
          Effect.catchTag("SessionNotFoundError", () =>
            Effect.fail(new LocalAttachTicketNotFoundError({ message: "Session not found." })),
          ),
        );
      const project = yield* projects
        .byId(session.projectId)
        .pipe(
          Effect.catchTag("ProjectNotFoundError", () =>
            Effect.fail(
              new LocalAttachTicketNotFoundError({ message: "Session project not found." }),
            ),
          ),
        );
      if (project.organizationId !== null) {
        const role = yield* orgMembers.roleOf(project.organizationId, accountId);
        if (role === null) {
          return yield* new LocalAttachTicketNotFoundError({ message: "Session not found." });
        }
        if (
          project.visibility === "private" &&
          role !== "owner" &&
          project.createdByUserId !== accountId
        ) {
          return yield* new LocalAttachTicketNotFoundError({ message: "Session not found." });
        }
      }
      // Personal paired nodes are strictly single-owner (ADR 0030 §3.2): only the owner who holds
      // the paired node may mint loopback attach tickets to it.
      if (session.ownerUserId === null || session.ownerUserId !== accountId) {
        return yield* new LocalAttachTicketUnauthorizedError({
          message: "Only the owner of this paired-computer session can attach over local loopback.",
        });
      }
      if (
        session.executorNodeId === null ||
        session.sealantWorkspaceId === null ||
        session.sealantRunId === null
      ) {
        return yield* new LocalAttachTicketNotLocalError({
          message: "This session does not currently have a live workspace on a paired computer.",
        });
      }
      if (session.status === "stopping") {
        return yield* new LocalAttachTicketNotLocalError({
          message: "This session is stopping and cannot accept new local loopback tickets.",
        });
      }
      if (session.settledAt !== null) {
        const sessionProcesses = yield* processes.listForSession(session.id);
        const hasLiveProcess = sessionProcesses.some((proc) => proc.exitedAt === null);
        if (!hasLiveProcess) {
          return yield* new LocalAttachTicketNotLocalError({
            message: "This session has stopped and no longer has a live local workspace.",
          });
        }
      }
      return {
        session,
        nodeId: session.executorNodeId,
        workspaceId: session.sealantWorkspaceId,
        runId: session.sealantRunId,
      };
    });

    const issue = Effect.fn("LocalAttachTickets.issue")(function* (
      input: IssueLocalAttachTicketInput,
    ) {
      if (!policy.enabled) {
        return yield* new LocalAttachTicketUnavailableError({
          code: "local-fast-path-disabled",
          message: "Local loopback attach tickets are disabled on this server.",
        });
      }

      const { session, nodeId, workspaceId, runId } = yield* loadAuthorizedLocalSession(
        input.accountId,
        input.sessionId,
      );

      const nowMs = yield* Clock.currentTimeMillis;
      const ticketTtlMs = Math.min(Math.max(1_000, policy.ticketTtlMs), 60_000);
      const sshLeaseTtlMs = Math.min(Math.max(5_000, policy.sshLeaseTtlMs), 120_000);
      const expiresAtMs = nowMs + ticketTtlMs;
      const expiresAt = new Date(expiresAtMs).toISOString();

      let target: string;
      let sealantSessionId: string | undefined;
      let leaseExpiresAt: string | undefined;
      let leaseExpiresAtMs = expiresAtMs;
      let allowedSshKeys: ReadonlyArray<ComputeNodeLocalTicketSshKey> | undefined;

      if (input.kind === "tty") {
        if (input.processId !== undefined) {
          const proc = yield* processes.byId(SessionProcessId.make(input.processId));
          if (proc === null || proc.sessionId !== session.id) {
            return yield* new LocalAttachTicketNotFoundError({
              message: "Terminal process not found in this session.",
            });
          }
          if (proc.exitedAt !== null || proc.sealantSessionId === null) {
            return yield* new LocalAttachTicketNotLocalError({
              message: "Terminal process does not have an active PTY session.",
            });
          }
          // `sealantd` tags every interactive PTY with `executionId = runId`; pass the process's
          // own Sealant run id when present so loopback attach targets this exact shell PTY.
          sealantSessionId = proc.sealantRunId ?? proc.sealantSessionId;
          target = `process:${proc.id}`;
        } else {
          if (session.settledAt !== null || session.sealantSessionId === null) {
            return yield* new LocalAttachTicketNotLocalError({
              message: "This session does not have an active terminal PTY.",
            });
          }
          sealantSessionId = runId;
          target = input.target ?? "tty";
        }
      } else if (input.kind === "service") {
        if (input.serviceId !== undefined) {
          const service = yield* services.byReference(input.serviceId);
          if (service === null || service.sessionId !== session.id) {
            return yield* new LocalAttachTicketNotFoundError({
              message: "Service not found in this session.",
            });
          }
          if (service.transport !== "tcp") {
            return yield* new LocalAttachTicketBadRequestError({
              message: "Loopback service forwarding supports TCP Services only.",
            });
          }
          target = `port:${String(service.workspacePort)}`;
        } else if (input.target !== undefined) {
          const port = parseExplicitPortTarget(input.target);
          if (port === null) {
            return yield* new LocalAttachTicketBadRequestError({
              message: "Service ticket target must name a Service id or port:<1-65535>.",
            });
          }
          const sessionServices = yield* services.listForSession(session.id);
          const matching = sessionServices.find(
            (svc) => svc.transport === "tcp" && svc.workspacePort === port,
          );
          if (matching === undefined) {
            return yield* new LocalAttachTicketNotFoundError({
              message: "No TCP Service is bound to that workspace port in this session.",
            });
          }
          target = `port:${String(port)}`;
        } else {
          return yield* new LocalAttachTicketBadRequestError({
            message: "Service local tickets require serviceId or target port:<n>.",
          });
        }
      } else {
        // kind === "ssh": decline workspaces configured with a custom per-person launcher Unix
        // identity (ADR 0016) so OpenSSH uses the server gateway rather than running as root
        // until launcher-user propagation lands (SLNT-1648).
        const wtLayout = yield* harnessLayouts.worktreeLayout(session.worktreeId);
        if (
          (wtLayout.layout === "person" || wtLayout.requested === "person") &&
          (yield* personLayoutPlatform.sshUser)
        ) {
          return yield* new LocalAttachTicketNotLocalError({
            message:
              "Local loopback SSH is not yet supported for workspaces configured with a per-person launcher Unix identity; connect via the Mend server SSH gateway.",
          });
        }
        // Require active registered SSH keys for this user (docs/WORKSPACE-SSH.md).
        const keys = yield* sealantClients
          .sshKeys(input.accountId)
          .list()
          .pipe(
            Effect.mapError(
              (err) =>
                new LocalAttachTicketUnavailableError({
                  code: err.code,
                  message: err.message,
                }),
            ),
          );
        if (keys.length === 0) {
          return yield* new LocalAttachTicketUnauthorizedError({
            message:
              "Register an SSH key with `mend ssh setup` before connecting over local loopback SSH.",
          });
        }
        allowedSshKeys = keys.map((key) => ({
          fingerprint: key.fingerprint,
          algorithm: key.algorithm,
        }));
        leaseExpiresAtMs = nowMs + sshLeaseTtlMs;
        leaseExpiresAt = new Date(leaseExpiresAtMs).toISOString();
        target = "ssh";
      }

      const ticketId = `${LOCAL_ATTACH_TICKET_ID_PREFIX}${randomBytes(16).toString("hex")}`;
      const rawTicket = `${LOCAL_ATTACH_TICKET_PREFIX}${randomBytes(32).toString("base64url")}`;
      const ticketHash = sha256Hex(rawTicket);

      yield* sealantNodes
        .grantLocalTicket(input.accountId, nodeId, {
          ticketId,
          ticketHash,
          kind: input.kind,
          runId,
          workspaceId,
          clientSessionId: session.id,
          target,
          expiresAt,
          ...(sealantSessionId === undefined ? {} : { sessionId: sealantSessionId }),
          ...(leaseExpiresAt === undefined ? {} : { leaseExpiresAt }),
          ...(allowedSshKeys === undefined ? {} : { allowedSshKeys }),
        })
        .pipe(
          Effect.mapError((err) => {
            if (err.status === 404) {
              return new LocalAttachTicketNotLocalError({
                message: "Paired computer was not found or has been revoked.",
              });
            }
            if (err.status === 503) {
              return new LocalAttachTicketNotLocalError({
                message: "Paired computer is offline.",
              });
            }
            return new LocalAttachTicketUnavailableError({
              code: err.code,
              message: err.message,
            });
          }),
        );

      pruneTracked(nowMs);
      tracked.set(ticketId, {
        ticketId,
        accountId: input.accountId,
        nodeId,
        sessionId: session.id,
        workspaceId,
        kind: input.kind,
        target,
        remainingSshKeyFingerprints: new Set((allowedSshKeys ?? []).map((k) => k.fingerprint)),
        createdAtMs: nowMs,
        leaseExpiresAtMs,
      });

      return {
        ticketId,
        ticket: rawTicket,
        nodeId,
        sessionId: session.id,
        workspaceId,
        kind: input.kind,
        target,
        expiresAt,
        ...(leaseExpiresAt === undefined ? {} : { leaseExpiresAt }),
      } satisfies IssuedLocalAttachTicket;
    });

    const renew = Effect.fn("LocalAttachTickets.renew")(function* (
      input: RenewLocalAttachTicketInput,
    ) {
      if (!policy.enabled) {
        return yield* new LocalAttachTicketUnavailableError({
          code: "local-fast-path-disabled",
          message: "Local loopback attach tickets are disabled on this server.",
        });
      }

      const record = tracked.get(input.ticketId);
      if (
        record === undefined ||
        record.accountId !== input.accountId ||
        record.sessionId !== input.sessionId
      ) {
        return yield* new LocalAttachTicketNotFoundError({
          message: "Local attach ticket not found.",
        });
      }

      const authorized = yield* loadAuthorizedLocalSession(input.accountId, input.sessionId).pipe(
        Effect.result,
      );
      if (
        Result.isFailure(authorized) ||
        authorized.success.nodeId !== record.nodeId ||
        authorized.success.workspaceId !== record.workspaceId
      ) {
        const replaced =
          Result.isSuccess(authorized) && authorized.success.workspaceId !== record.workspaceId;
        tracked.delete(record.ticketId);
        yield* sealantNodes
          .revokeLocalTickets(record.accountId, record.nodeId, {
            ticketId: record.ticketId,
            reason: replaced ? "workspace-replaced" : "session-unavailable",
          })
          .pipe(
            Effect.ignore({
              log: "Debug",
              message: "local-attach-tickets: revoke on renew rejection failed; skipped",
            }),
          );
        return yield* replaced
          ? new LocalAttachTicketNotLocalError({
              message: "Session workspace was replaced; reconnect to obtain a new local ticket.",
            })
          : new LocalAttachTicketUnauthorizedError({
              message: "Session is no longer active on this paired computer.",
            });
      }

      // Re-validate registered SSH keys on every renewal (docs/WORKSPACE-SSH.md 60s contract).
      // Push per-fingerprint revocations for any originally-allowed key that is no longer
      // registered so `mend node` drops a connection authenticated with the deleted key while
      // leaving a connection authenticated with a remaining valid key undisturbed.
      let removedAnyKey = false;
      if (record.kind === "ssh") {
        const currentKeys = yield* sealantClients
          .sshKeys(input.accountId)
          .list()
          .pipe(
            Effect.mapError(
              (err) =>
                new LocalAttachTicketUnavailableError({
                  code: err.code,
                  message: err.message,
                }),
            ),
          );
        const activeFingerprints = new Set(currentKeys.map((k) => k.fingerprint));
        const removedFingerprints: Array<string> = [];
        for (const fp of record.remainingSshKeyFingerprints) {
          if (!activeFingerprints.has(fp)) {
            removedFingerprints.push(fp);
          }
        }
        for (const fp of removedFingerprints) {
          record.remainingSshKeyFingerprints.delete(fp);
          removedAnyKey = true;
          yield* sealantNodes
            .revokeLocalTickets(record.accountId, record.nodeId, {
              ticketId: record.ticketId,
              sshKeyFingerprint: fp,
              reason: "ssh-key-removed",
            })
            .pipe(
              Effect.ignore({
                log: "Debug",
                message: "local-attach-tickets: per-key revoke on renew failed; skipped",
              }),
            );
        }
        if (record.remainingSshKeyFingerprints.size === 0) {
          tracked.delete(record.ticketId);
          yield* sealantNodes
            .revokeLocalTickets(record.accountId, record.nodeId, {
              ticketId: record.ticketId,
              reason: "ssh-key-removed",
            })
            .pipe(
              Effect.ignore({
                log: "Debug",
                message: "local-attach-tickets: revoke after last key removed failed; skipped",
              }),
            );
          return yield* new LocalAttachTicketUnauthorizedError({
            message: "Your registered SSH key is no longer active.",
          });
        }
      }

      const nowMs = yield* Clock.currentTimeMillis;
      const sshLeaseTtlMs = Math.min(Math.max(5_000, policy.sshLeaseTtlMs), 120_000);
      const nextLeaseMs = nowMs + sshLeaseTtlMs;
      const leaseExpiresAt = new Date(nextLeaseMs).toISOString();

      const renewed = yield* sealantNodes
        .renewLocalTicket(input.accountId, record.nodeId, {
          ticketId: record.ticketId,
          leaseExpiresAt,
        })
        .pipe(
          Effect.mapError((err) => {
            if (err.status === 404 || err.status === 503) {
              return new LocalAttachTicketNotLocalError({
                message: "Paired computer is offline or revoked.",
              });
            }
            return new LocalAttachTicketUnavailableError({
              code: err.code,
              message: err.message,
            });
          }),
        );

      if (renewed.renewed) {
        record.leaseExpiresAtMs = nextLeaseMs;
      } else {
        tracked.delete(record.ticketId);
        if (removedAnyKey) {
          return yield* new LocalAttachTicketUnauthorizedError({
            message: "The SSH key authenticating this connection is no longer active.",
          });
        }
      }
      return {
        renewed: renewed.renewed,
        ticketId: record.ticketId,
        leaseExpiresAt,
      } satisfies RenewedLocalAttachTicket;
    });

    const revokeBySshKey = Effect.fn("LocalAttachTickets.revokeBySshKey")(function* (
      accountId: string,
      sshKeyFingerprint: string,
    ) {
      const targetNodes = new Set<string>();
      for (const [id, entry] of tracked.entries()) {
        if (
          entry.accountId === accountId &&
          entry.remainingSshKeyFingerprints.has(sshKeyFingerprint)
        ) {
          targetNodes.add(entry.nodeId);
          // Shrink only the removed key; keep tracking the ticket if another allowed key remains
          // so deleting an unused second key does not break renewal for an active connection.
          entry.remainingSshKeyFingerprints.delete(sshKeyFingerprint);
          if (entry.remainingSshKeyFingerprints.size === 0) {
            tracked.delete(id);
          }
        }
      }
      const listed = yield* sealantNodes.list(accountId).pipe(Effect.orElseSucceed(() => []));
      for (const node of listed) {
        if (node.connected) targetNodes.add(node.id);
      }
      for (const nodeId of targetNodes) {
        yield* sealantNodes
          .revokeLocalTickets(accountId, nodeId, {
            sshKeyFingerprint,
            reason: "ssh-key-removed",
          })
          .pipe(
            Effect.ignore({
              log: "Debug",
              message: "local-attach-tickets: push ssh-key revoke failed; skipped",
            }),
          );
      }
    });

    const revokeForSession = Effect.fn("LocalAttachTickets.revokeForSession")(function* (
      accountId: string,
      nodeId: string,
      sessionId: string,
      reason = "session-stopped",
    ) {
      for (const [id, entry] of tracked.entries()) {
        if (entry.sessionId === sessionId) {
          tracked.delete(id);
        }
      }
      yield* sealantNodes
        .revokeLocalTickets(accountId, nodeId, {
          clientSessionId: sessionId,
          reason,
        })
        .pipe(Effect.ignore);
    });

    const revokeAllForUser = Effect.fn("LocalAttachTickets.revokeAllForUser")(function* (
      accountId: string,
      reason = "account-revoked",
    ) {
      const targetNodes = new Set<string>();
      for (const [id, entry] of tracked.entries()) {
        if (entry.accountId === accountId) {
          targetNodes.add(entry.nodeId);
          tracked.delete(id);
        }
      }
      const listed = yield* sealantNodes.list(accountId).pipe(Effect.orElseSucceed(() => []));
      for (const node of listed) {
        if (node.connected) targetNodes.add(node.id);
      }
      for (const nodeId of targetNodes) {
        yield* sealantNodes
          .revokeLocalTickets(accountId, nodeId, {
            all: true,
            reason,
          })
          .pipe(Effect.ignore);
      }
    });

    return LocalAttachTickets.of({
      issue,
      renew,
      revokeBySshKey,
      revokeForSession,
      revokeAllForUser,
    });
  });

  static readonly layerNoDeps: Layer.Layer<
    LocalAttachTickets,
    never,
    | SessionsRepo
    | ProjectsRepo
    | OrganizationMembersRepo
    | SessionProcessesRepo
    | ServicesRepo
    | HarnessLayoutsRepo
    | PersonLayoutPlatform
    | SealantClients
    | SealantNodes
  > = Layer.effect(LocalAttachTickets, LocalAttachTickets.make);

  static readonly layer: Layer.Layer<
    LocalAttachTickets,
    never,
    | SessionsRepo
    | ProjectsRepo
    | OrganizationMembersRepo
    | SessionProcessesRepo
    | ServicesRepo
    | HarnessLayoutsRepo
    | PersonLayoutPlatform
    | SealantClients
    | SealantNodes
  > = LocalAttachTickets.layerNoDeps;
}

/** No-op test layer for tests that do not exercise local loopback attach tickets. */
export const localAttachTicketsDisabledLayer: Layer.Layer<LocalAttachTickets> = Layer.succeed(
  LocalAttachTickets,
  {
    issue: () =>
      Effect.fail(
        new LocalAttachTicketUnavailableError({
          code: "local-fast-path-disabled",
          message: "Local loopback attach tickets are disabled in this test environment.",
        }),
      ),
    renew: () =>
      Effect.fail(
        new LocalAttachTicketUnavailableError({
          code: "local-fast-path-disabled",
          message: "Local loopback attach tickets are disabled in this test environment.",
        }),
      ),
    revokeBySshKey: () => Effect.void,
    revokeForSession: () => Effect.void,
    revokeAllForUser: () => Effect.void,
  },
);
