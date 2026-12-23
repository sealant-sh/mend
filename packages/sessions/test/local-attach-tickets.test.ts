import { createHash } from "node:crypto";

import {
  HarnessLayoutsRepo,
  OrganizationMembersRepo,
  ProjectNotFoundError,
  ProjectsRepo,
  ServicesRepo,
  SessionNotFoundError,
  SessionProcessesRepo,
  SessionsRepo,
} from "@mend/db";
import {
  defaultWorkspaceImage,
  OrganizationId,
  ProjectId,
  SealantRunId,
  SealantWorkspaceId,
  SequenceNumber,
  ServiceId,
  SessionId,
  SessionProcessId,
  Sha,
  WorktreeId,
} from "@mend/domain";
import {
  ComputeNode,
  ComputeNodeCapabilities,
  Project,
  Service,
  Session,
  SessionProcess,
} from "@mend/domain/workbench";
import {
  PersonLayoutPlatform,
  SealantClients,
  SealantNodes,
  SealantPlatformError,
  type GrantComputeNodeLocalTicketInput,
  type PlatformSshKey,
  type RevokeComputeNodeLocalTicketsInput,
} from "@mend/sealant";
import { it } from "@mend/test-ci/effect-vitest";
import { Effect, Exit, Layer } from "effect";
import { describe, expect } from "vitest";

import {
  DEFAULT_LOCAL_SSH_LEASE_TTL_MS,
  DEFAULT_LOCAL_TICKET_TTL_MS,
  LocalAttachTickets,
  LocalAttachTicketsPolicy,
} from "../src/local-attach-tickets.ts";

const ORG_A = OrganizationId.make("org-a");
const PROJ_1 = ProjectId.make("proj-1");
const SESS_1 = SessionId.make("sess-1");
const PROC_1 = SessionProcessId.make("proc-1");
const SVC_TCP = ServiceId.make("svc-tcp");
const SVC_UDP = ServiceId.make("svc-udp");

const makeSession = (overrides: Partial<Session> = {}): Session =>
  new Session({
    id: SESS_1,
    projectId: PROJ_1,
    worktreeId: WorktreeId.make("wt-1"),
    harness: "claude",
    status: "running",
    label: null,
    worktree: "wt-1",
    branch: "mend/wt-1",
    baseSha: Sha.make("abc123"),
    baseRef: "main",
    contextSnapshotId: null,
    referenceMounts: [],
    extraMounts: [],
    sealantRunId: SealantRunId.make("run-1"),
    sealantWorkspaceId: SealantWorkspaceId.make("ws-1"),
    sealantSessionId: "slnt-pty-1",
    executorNodeId: "node-1",
    workspaceExpiresAt: null,
    workspaceTtlRenewedAt: null,
    workspaceTtlRenewalFailedAt: null,
    workspaceTtlRenewalError: null,
    workspaceImage: null,
    dotfiles: null,
    providerSessionId: null,
    model: null,
    effort: null,
    ownerUserId: "alice",
    origin: "mend",
    autoLand: null,
    purpose: null,
    createdAt: new Date("2026-12-08T00:00:00Z"),
    updatedAt: new Date("2026-12-08T00:00:00Z"),
    startedAt: new Date("2026-12-08T00:00:00Z"),
    settledAt: null,
    summary: null,
    hasTranscript: false,
    lastSeenSequence: SequenceNumber.make(0n),
    recordHistoryComplete: true,
    ...overrides,
  });

const makeProject = (): Project =>
  new Project({
    id: PROJ_1,
    organizationId: ORG_A,
    name: "demo",
    visibility: "shared",
    createdByUserId: "alice",
    originUrl: null,
    storePath: "/tmp/store/proj-1/repo.git",
    defaultBranch: "main",
    adoptedSha: Sha.make("abc123"),
    autoTour: "inherit",
    autoSuggest: "inherit",
    autoName: "inherit",
    autoLand: "inherit",
    backgroundSessions: "inherit",
    gitAuthMode: "mend-key",
    workspaceImage: defaultWorkspaceImage,
    applyDotfiles: false,
    defaultShellProfile: true,
    inheritUserSkills: true,
    hotSessions: 0,
    installCommand: null,
    installEnabled: true,
    createdAt: new Date("2026-12-08T00:00:00Z"),
    updatedAt: new Date("2026-12-08T00:00:00Z"),
  });

const makeProcess = (overrides: Partial<SessionProcess> = {}): SessionProcess =>
  new SessionProcess({
    id: PROC_1,
    sessionId: SESS_1,
    sealantWorkspaceId: SealantWorkspaceId.make("ws-1"),
    sealantSessionId: "slnt-shell-1",
    sealantRunId: SealantRunId.make("run-1"),
    launchCorrelationId: null,
    serviceId: null,
    attemptOrdinal: null,
    kind: "shell",
    harness: null,
    providerSessionId: null,
    protocolOptions: null,
    label: "shell-1",
    argv: ["/bin/bash"],
    status: "running",
    exitCode: null,
    workspacePort: null,
    protocol: "tcp",
    hostPort: null,
    createdAt: new Date("2026-12-08T00:00:00Z"),
    exitedAt: null,
    updatedAt: new Date("2026-12-08T00:00:00Z"),
    ...overrides,
  });

const makeService = (overrides: Partial<Service> = {}): Service =>
  new Service({
    id: SVC_TCP,
    sessionId: SESS_1,
    name: "web",
    declarationSource: "explicit-run",
    workspacePort: 3000,
    transport: "tcp",
    browserScheme: "http",
    bindAddresses: null,
    preferredHostPort: null,
    currentAttemptId: null,
    currentForwardId: null,
    attemptHistoryComplete: true,
    forwardHistoryComplete: true,
    observationHistoryComplete: true,
    hostPolicy: "rewrite",
    address: "loopback",
    createdAt: new Date("2026-12-08T00:00:00Z"),
    updatedAt: new Date("2026-12-08T00:00:00Z"),
    ...overrides,
  });

const makeNode = (id: string, ownerUserId: string): ComputeNode =>
  new ComputeNode({
    id,
    ownerUserId,
    scope: "personal",
    organizationId: ORG_A,
    name: "laptop",
    status: "online",
    connected: true,
    capabilities: new ComputeNodeCapabilities({
      os: "linux",
      arch: "x86_64",
      runtimes: ["docker"],
      cpuCount: 8,
      memoryBytes: 16 * 1024 * 1024 * 1024,
      diskFreeBytes: 200 * 1024 * 1024 * 1024,
      cachedImageDigests: [],
      nodeAgentVersion: "0.40.0",
    }),
    lastSeenAt: new Date("2026-12-08T00:00:00Z"),
    revokedAt: null,
    createdAt: new Date("2026-12-08T00:00:00Z"),
    updatedAt: new Date("2026-12-08T00:00:00Z"),
  });

interface HarnessState {
  session: Session | null;
  processes?: ReadonlyArray<SessionProcess>;
  worktreeLayout?: {
    readonly layout: "person" | null;
    readonly requested: "shared" | "person" | null;
  };
  platformSshUser?: boolean;
  renewAccepted?: boolean;
  sshKeys: Array<PlatformSshKey>;
  grants: Array<{
    readonly userId: string;
    readonly nodeId: string;
    readonly grant: GrantComputeNodeLocalTicketInput;
  }>;
  renews: Array<{
    readonly userId: string;
    readonly nodeId: string;
    readonly ticketId: string;
    readonly leaseExpiresAt: string;
  }>;
  revokes: Array<{
    readonly userId: string;
    readonly nodeId: string;
    readonly input: RevokeComputeNodeLocalTicketsInput;
  }>;
  roles: Map<string, "owner" | "member" | null>;
  grantFailure?: SealantPlatformError;
}

const buildTestLayer = (state: HarnessState, options?: { readonly enabled?: boolean }) => {
  const servicesList = [
    makeService({ id: SVC_TCP, workspacePort: 3000, transport: "tcp" }),
    makeService({ id: SVC_UDP, name: "dns", workspacePort: 5353, transport: "udp" }),
  ];

  const deps = Layer.mergeAll(
    Layer.mock(SessionsRepo, {
      byId: (id) =>
        state.session !== null && state.session.id === id
          ? Effect.succeed(state.session)
          : Effect.fail(new SessionNotFoundError({ sessionId: id })),
    }),
    Layer.mock(ProjectsRepo, {
      byId: (id) =>
        id === PROJ_1
          ? Effect.succeed(makeProject())
          : Effect.fail(new ProjectNotFoundError({ projectId: id })),
    }),
    Layer.mock(OrganizationMembersRepo, {
      roleOf: (_orgId, userId) => Effect.succeed(state.roles.get(userId) ?? null),
    }),
    Layer.mock(SessionProcessesRepo, {
      byId: (id) => Effect.succeed(id === PROC_1 ? makeProcess() : null),
      listForSession: () => Effect.succeed(state.processes ?? []),
    }),
    Layer.mock(ServicesRepo, {
      byReference: (ref) => Effect.succeed(servicesList.find((s) => s.id === ref) ?? null),
      listForSession: () => Effect.succeed(servicesList),
    }),
    Layer.mock(HarnessLayoutsRepo, {
      worktreeLayout: () =>
        Effect.succeed(state.worktreeLayout ?? { layout: null, requested: null }),
    }),
    Layer.mock(PersonLayoutPlatform, {
      dotfilesUser: false,
      sshUser: Effect.sync(() => state.platformSshUser ?? false),
      withOwnerMap: (createOptions) => createOptions,
    }),
    Layer.mock(SealantClients, {
      connectedAccounts: () => {
        throw new Error("unused");
      },
      sshKeys: () => ({
        list: () => Effect.succeed(state.sshKeys),
        ensure: () => Effect.die("unused"),
        remove: () => Effect.die("unused"),
      }),
    }),
    Layer.mock(SealantNodes, {
      list: (userId) => Effect.succeed([makeNode("node-1", userId)]),
      grantLocalTicket: (userId, nodeId, grant) => {
        if (state.grantFailure !== undefined) return Effect.fail(state.grantFailure);
        state.grants.push({ userId, nodeId, grant });
        return Effect.succeed({ accepted: true, ticketId: grant.ticketId, nodeId });
      },
      renewLocalTicket: (userId, nodeId, input) => {
        state.renews.push({ userId, nodeId, ...input });
        return Effect.succeed({
          renewed: state.renewAccepted ?? true,
          ticketId: input.ticketId,
          nodeId,
        });
      },
      revokeLocalTickets: (userId, nodeId, input) => {
        state.revokes.push({ userId, nodeId, input });
        return Effect.succeed({ nodeId, revokedCount: 1, online: true });
      },
    }),
  );

  const policy =
    options?.enabled === false
      ? Layer.empty
      : Layer.succeed(LocalAttachTicketsPolicy, {
          enabled: true,
          ticketTtlMs: DEFAULT_LOCAL_TICKET_TTL_MS,
          sshLeaseTtlMs: DEFAULT_LOCAL_SSH_LEASE_TTL_MS,
        });

  return LocalAttachTickets.layer.pipe(Layer.provide(deps), Layer.provide(policy));
};

const freshState = (): HarnessState => ({
  session: makeSession(),
  sshKeys: [
    {
      sshKeyId: "key-1",
      ownerUserId: "sealant-alice",
      name: "laptop",
      algorithm: "ssh-ed25519",
      fingerprint: "SHA256:aliceKeyFingerprint123",
      createdAt: "2026-12-08T00:00:00.000Z",
    },
  ],
  grants: [],
  renews: [],
  revokes: [],
  roles: new Map([
    ["alice", "owner"],
    ["bob", "member"],
  ]),
});

describe("LocalAttachTickets", () => {
  it.effect("fails closed by default when LocalAttachTicketsPolicy is not enabled (A27)", () =>
    Effect.gen(function* () {
      const state = freshState();
      const exit = yield* Effect.exit(
        Effect.flatMap(LocalAttachTickets, (svc) =>
          svc.issue({ accountId: "alice", sessionId: SESS_1, kind: "tty" }),
        ).pipe(Effect.provide(buildTestLayer(state, { enabled: false }))),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(String(exit.cause)).toContain("LocalAttachTicketUnavailableError");
      }
      expect(state.grants).toHaveLength(0);
    }),
  );

  it.effect("enforces single-owner paired-node access and rejects teammates and non-members", () =>
    Effect.gen(function* () {
      const state = freshState();
      const layer = buildTestLayer(state);

      const bobExit = yield* Effect.exit(
        Effect.flatMap(LocalAttachTickets, (svc) =>
          svc.issue({ accountId: "bob", sessionId: SESS_1, kind: "tty" }),
        ).pipe(Effect.provide(layer)),
      );
      expect(Exit.isFailure(bobExit)).toBe(true);
      if (Exit.isFailure(bobExit)) {
        expect(String(bobExit.cause)).toContain("LocalAttachTicketUnauthorizedError");
      }

      const outsiderExit = yield* Effect.exit(
        Effect.flatMap(LocalAttachTickets, (svc) =>
          svc.issue({ accountId: "mallory", sessionId: SESS_1, kind: "tty" }),
        ).pipe(Effect.provide(layer)),
      );
      expect(Exit.isFailure(outsiderExit)).toBe(true);
      if (Exit.isFailure(outsiderExit)) {
        expect(String(outsiderExit.cause)).toContain("LocalAttachTicketNotFoundError");
      }
      expect(state.grants).toHaveLength(0);
    }),
  );

  it.effect(
    "rejects server-hosted sessions (executorNodeId null) with LocalAttachTicketNotLocalError",
    () =>
      Effect.gen(function* () {
        const state = freshState();
        state.session = makeSession({ executorNodeId: null });
        const exit = yield* Effect.exit(
          Effect.flatMap(LocalAttachTickets, (svc) =>
            svc.issue({ accountId: "alice", sessionId: SESS_1, kind: "tty" }),
          ).pipe(Effect.provide(buildTestLayer(state))),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(String(exit.cause)).toContain("LocalAttachTicketNotLocalError");
        }
      }),
  );

  it.effect("issues SHA-256 hashed TTY tickets for main PTY and supporting shell process", () =>
    Effect.gen(function* () {
      const state = freshState();
      const layer = buildTestLayer(state);
      const result = yield* Effect.gen(function* () {
        const svc = yield* LocalAttachTickets;
        const mainTty = yield* svc.issue({ accountId: "alice", sessionId: SESS_1, kind: "tty" });
        const shellTty = yield* svc.issue({
          accountId: "alice",
          sessionId: SESS_1,
          kind: "tty",
          processId: PROC_1,
        });
        return { mainTty, shellTty };
      }).pipe(Effect.provide(layer));

      expect(result.mainTty.ticket.startsWith("mlt_")).toBe(true);
      expect(result.mainTty.target).toBe("tty");
      expect(result.shellTty.target).toBe(`process:${PROC_1}`);
      expect(state.grants).toHaveLength(2);
      const expectedMainHash = createHash("sha256").update(result.mainTty.ticket).digest("hex");
      expect(state.grants[0]?.grant.ticketHash).toBe(expectedMainHash);
      expect(state.grants[0]?.grant.clientSessionId).toBe(SESS_1);
      expect(state.grants[0]?.grant.sessionId).toBe("run-1");
      expect(state.grants[1]?.grant.sessionId).toBe("run-1");
    }),
  );

  it.effect("issues TCP Service tickets and rejects UDP Services", () =>
    Effect.gen(function* () {
      const state = freshState();
      const layer = buildTestLayer(state);
      const tcpIssued = yield* Effect.flatMap(LocalAttachTickets, (svc) =>
        svc.issue({
          accountId: "alice",
          sessionId: SESS_1,
          kind: "service",
          serviceId: SVC_TCP,
        }),
      ).pipe(Effect.provide(layer));
      expect(tcpIssued.target).toBe("port:3000");

      const udpExit = yield* Effect.exit(
        Effect.flatMap(LocalAttachTickets, (svc) =>
          svc.issue({
            accountId: "alice",
            sessionId: SESS_1,
            kind: "service",
            serviceId: SVC_UDP,
          }),
        ).pipe(Effect.provide(layer)),
      );
      expect(Exit.isFailure(udpExit)).toBe(true);
      if (Exit.isFailure(udpExit)) {
        expect(String(udpExit.cause)).toContain("LocalAttachTicketBadRequestError");
      }
    }),
  );

  it.effect(
    "requires active SSH keys for SSH tickets, renews 60s lease, and revokes fail-closed when key removed",
    () =>
      Effect.gen(function* () {
        const state = freshState();
        const layer = buildTestLayer(state);

        // No registered SSH keys -> refused.
        state.sshKeys = [];
        const noKeyExit = yield* Effect.exit(
          Effect.flatMap(LocalAttachTickets, (svc) =>
            svc.issue({ accountId: "alice", sessionId: SESS_1, kind: "ssh" }),
          ).pipe(Effect.provide(layer)),
        );
        expect(Exit.isFailure(noKeyExit)).toBe(true);
        if (Exit.isFailure(noKeyExit)) {
          expect(String(noKeyExit.cause)).toContain("LocalAttachTicketUnauthorizedError");
        }

        // With registered key -> issued with allowedSshKeys and leaseExpiresAt.
        state.sshKeys = [
          {
            sshKeyId: "key-1",
            ownerUserId: "sealant-alice",
            name: "laptop",
            algorithm: "ssh-ed25519",
            fingerprint: "SHA256:aliceKeyFingerprint123",
            createdAt: "2026-12-08T00:00:00.000Z",
          },
        ];
        const flow = yield* Effect.gen(function* () {
          const svc = yield* LocalAttachTickets;
          const issued = yield* svc.issue({ accountId: "alice", sessionId: SESS_1, kind: "ssh" });
          expect(issued.leaseExpiresAt).toBeDefined();
          expect(state.grants[0]?.grant.allowedSshKeys).toEqual([
            { fingerprint: "SHA256:aliceKeyFingerprint123", algorithm: "ssh-ed25519" },
          ]);

          const renewed = yield* svc.renew({
            accountId: "alice",
            sessionId: SESS_1,
            ticketId: issued.ticketId,
          });
          expect(renewed.renewed).toBe(true);
          expect(state.renews).toHaveLength(1);

          // Remove key -> next renew fails closed AND sends revoke RPC.
          state.sshKeys = [];
          const afterRemove = yield* Effect.exit(
            svc.renew({ accountId: "alice", sessionId: SESS_1, ticketId: issued.ticketId }),
          );
          expect(Exit.isFailure(afterRemove)).toBe(true);
          expect(
            state.revokes.some(
              (r) => r.input.ticketId === issued.ticketId && r.input.reason === "ssh-key-removed",
            ),
          ).toBe(true);
        }).pipe(Effect.provide(layer));
        expect(flow).toBeUndefined();
      }),
  );

  it.effect("pushes revoke selectors for SSH key removal, session stop, and user revocation", () =>
    Effect.gen(function* () {
      const state = freshState();
      yield* Effect.gen(function* () {
        const svc = yield* LocalAttachTickets;
        yield* svc.revokeBySshKey("alice", "SHA256:aliceKeyFingerprint123");
        yield* svc.revokeForSession("alice", "node-1", SESS_1, "session-stopped");
        yield* svc.revokeAllForUser("alice", "member-removed");
      }).pipe(Effect.provide(buildTestLayer(state)));

      expect(state.revokes.map((r) => r.input)).toEqual([
        { sshKeyFingerprint: "SHA256:aliceKeyFingerprint123", reason: "ssh-key-removed" },
        { clientSessionId: SESS_1, reason: "session-stopped" },
        { all: true, reason: "member-removed" },
      ]);
    }),
  );

  it.effect(
    "refuses local tickets on a settled session with no live processes, and refuses main PTY while allowing TCP service when a service process keeps the workspace up",
    () =>
      Effect.gen(function* () {
        const stoppedState = freshState();
        stoppedState.session = makeSession({
          status: "stopped",
          settledAt: new Date("2026-12-08T00:10:00Z"),
        });
        const stoppedExit = yield* Effect.gen(function* () {
          const svc = yield* LocalAttachTickets;
          return yield* svc.issue({
            accountId: "alice",
            sessionId: SESS_1,
            kind: "tty",
          });
        }).pipe(Effect.provide(buildTestLayer(stoppedState)), Effect.exit);
        expect(Exit.isFailure(stoppedExit)).toBe(true);
        if (Exit.isFailure(stoppedExit)) {
          expect(String(stoppedExit.cause)).toContain("LocalAttachTicketNotLocalError");
        }

        const serviceAliveState = freshState();
        serviceAliveState.session = makeSession({
          status: "stopped",
          settledAt: new Date("2026-12-08T00:10:00Z"),
        });
        serviceAliveState.processes = [makeProcess({ kind: "service", exitedAt: null })];
        const ttyWhileServiceAlive = yield* Effect.gen(function* () {
          const svc = yield* LocalAttachTickets;
          return yield* svc.issue({ accountId: "alice", sessionId: SESS_1, kind: "tty" });
        }).pipe(Effect.provide(buildTestLayer(serviceAliveState)), Effect.exit);
        expect(Exit.isFailure(ttyWhileServiceAlive)).toBe(true);

        const serviceTicket = yield* Effect.gen(function* () {
          const svc = yield* LocalAttachTickets;
          return yield* svc.issue({
            accountId: "alice",
            sessionId: SESS_1,
            kind: "service",
            serviceId: SVC_TCP,
          });
        }).pipe(Effect.provide(buildTestLayer(serviceAliveState)));
        expect(serviceTicket.kind).toBe("service");
      }),
  );

  it.effect(
    "declines local SSH tickets for person-layout workspaces with custom launcher Unix identity and rejects stopping sessions",
    () =>
      Effect.gen(function* () {
        const personState = freshState();
        personState.worktreeLayout = { layout: "person", requested: null };
        personState.platformSshUser = true;
        const personExit = yield* Effect.gen(function* () {
          const svc = yield* LocalAttachTickets;
          return yield* svc.issue({ accountId: "alice", sessionId: SESS_1, kind: "ssh" });
        }).pipe(Effect.provide(buildTestLayer(personState)), Effect.exit);
        expect(Exit.isFailure(personExit)).toBe(true);
        if (Exit.isFailure(personExit)) {
          expect(String(personExit.cause)).toContain("LocalAttachTicketNotLocalError");
        }

        const stoppingState = freshState();
        stoppingState.session = makeSession({ status: "stopping" });
        const stoppingExit = yield* Effect.gen(function* () {
          const svc = yield* LocalAttachTickets;
          return yield* svc.issue({ accountId: "alice", sessionId: SESS_1, kind: "tty" });
        }).pipe(Effect.provide(buildTestLayer(stoppingState)), Effect.exit);
        expect(Exit.isFailure(stoppingExit)).toBe(true);
        if (Exit.isFailure(stoppingExit)) {
          expect(String(stoppingExit.cause)).toContain("LocalAttachTicketNotLocalError");
        }
      }),
  );

  it.effect(
    "rejects renewal when workspace is replaced and preserves active multi-key SSH renewal when an unused second key is deleted",
    () =>
      Effect.gen(function* () {
        const state = freshState();
        state.sshKeys.push({
          sshKeyId: "key-2",
          ownerUserId: "sealant-alice",
          name: "backup",
          algorithm: "ssh-ed25519",
          fingerprint: "SHA256:aliceSecondKeyFingerprint456",
          createdAt: "2026-12-08T00:00:00.000Z",
        });
        const layer = buildTestLayer(state);

        yield* Effect.gen(function* () {
          const svc = yield* LocalAttachTickets;
          const issued = yield* svc.issue({ accountId: "alice", sessionId: SESS_1, kind: "ssh" });

          // Removing unused key-2 pushes per-key revoke for key-2, but keeps ticket renewable for key-1.
          state.sshKeys = state.sshKeys.filter((k) => k.sshKeyId !== "key-2");
          yield* svc.revokeBySshKey("alice", "SHA256:aliceSecondKeyFingerprint456");
          const renewed = yield* svc.renew({
            accountId: "alice",
            sessionId: SESS_1,
            ticketId: issued.ticketId,
          });
          expect(renewed.renewed).toBe(true);

          // Replacing the workspace must reject renewal and push workspace-replaced revocation.
          state.session = makeSession({
            sealantWorkspaceId: SealantWorkspaceId.make("ws-replaced"),
          });
          const replacedExit = yield* svc
            .renew({
              accountId: "alice",
              sessionId: SESS_1,
              ticketId: issued.ticketId,
            })
            .pipe(Effect.exit);
          expect(Exit.isFailure(replacedExit)).toBe(true);
          if (Exit.isFailure(replacedExit)) {
            expect(String(replacedExit.cause)).toContain("LocalAttachTicketNotLocalError");
          }
          expect(
            state.revokes.some(
              (r) =>
                r.input.ticketId === issued.ticketId && r.input.reason === "workspace-replaced",
            ),
          ).toBe(true);
        }).pipe(Effect.provide(layer));
      }),
  );
});
