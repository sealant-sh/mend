import {
  AuditEventsRepo,
  type NewAuditEvent,
  LastOwnerError,
  OrganizationMembersRepo,
  MemberRevocationsRepo,
  type NodeRevocation,
  NodeRevocationsRepo,
  ProjectsRepo,
  SessionControlEventsRepo,
  type SshKeyRevocation,
  SshKeyRevocationsRepo,
  UserEvents,
  EventBus,
  makeEventBus,
} from "@mend/db";
import { OrganizationId, ProjectId, SessionId } from "@mend/domain";
import { ComputeNode, Organization, RevokedComputeNode } from "@mend/domain/workbench";
import {
  SealantClients,
  SealantNodes,
  SealantPlatformError,
  sealantNodesEmptyLayer,
} from "@mend/sealant";
import { LaunchActions, ConversationActions, MaintenanceActions } from "@mend/sessions";
import { TestClock } from "@mend/test-ci/effect-vitest";
import { Deferred, Duration, Effect, Exit, Fiber, Layer, Queue, Scope, Stream } from "effect";
import * as Context from "effect/Context";
import { Socket } from "effect/socket";
import { describe, expect, it } from "vitest";

import { makeProject } from "../test/support/tenancy-harness.ts";
import {
  type ConnectionHolder,
  ConnectionRegistry,
  guardSocket,
  makeConnectionRegistry,
} from "./connections.ts";
import { MemberRemoval } from "./member-removal.ts";
import { NodeFirstAttemptLimit, NodeRevoker } from "./node-revocation.ts";
import {
  SSH_KEY_REVOCATION_LEASE,
  SshKeyFirstAttemptLimit,
  SshKeyRevoker,
} from "./ssh-key-revocation.ts";

const ACME = OrganizationId.make("org-acme");
const PROJECT = ProjectId.make("project-acme");

const unreachable = () =>
  new SealantPlatformError({
    code: "UNREACHABLE",
    status: null,
    message: "platform down",
    cause: null,
  });

const keyView = (userId: string, sshKeyId: string) => ({
  sshKeyId,
  ownerUserId: `sealant-${userId}`,
  name: sshKeyId,
  algorithm: "ssh-ed25519",
  fingerprint: `SHA256:${sshKeyId}`,
  createdAt: "2026-10-01T00:00:00.000Z",
});

/**
 * A removal whose every effect is appended, in order, as `service.method:subject`. The platform
 * holds `keys` workspace SSH keys for each account; `failOnce` makes a key's next archive fail,
 * `listDown` makes listing fail. The revocation table is in memory: `beginRemoval` records its aggregate outcome
 * as the real transaction does, held off until `makeDue` stands in for its lease running out.
 */
const removalWorld = (
  options: {
    readonly lastOwner?: boolean;
    readonly stillElsewhere?: boolean;
    readonly keys?: number;
    readonly nodes?: ReadonlyArray<ComputeNode>;
    readonly expectedNodeRevocations?: number;
    readonly failDelivery?: ReadonlyArray<string>;
  } = {},
) => {
  const effects: Array<string> = [];
  const audited: Array<NewAuditEvent> = [];
  const archiveCalls: Array<string> = [];
  const removalInputs: Array<Parameters<MemberRevocationsRepo["Service"]["beginRemoval"]>[0]> = [];
  const woundDown = Effect.runSync(Deferred.make<void>());
  const revokedNodeIds: Array<string> = [];
  const nodePlatform: {
    readonly active: Map<string, ComputeNode>;
    readonly failOnce: Set<string>;
    listDown: boolean;
    dieOnList: boolean;
  } = {
    active: new Map((options.nodes ?? []).map((n) => [n.id, n])),
    failOnce: new Set<string>(),
    listDown: false,
    dieOnList: false,
  };
  const nodesLayer =
    options.nodes === undefined
      ? sealantNodesEmptyLayer
      : Layer.succeed(SealantNodes, {
          pair: () => Effect.die("unused"),
          list: () =>
            Effect.suspend(() => {
              if (nodePlatform.dieOnList) return Effect.die(new Error("node client bug"));
              if (nodePlatform.listDown) return Effect.fail(unreachable());
              return Effect.succeed([...nodePlatform.active.values()]);
            }),
          get: () => Effect.die("unused"),
          revoke: (_userId, nodeId) =>
            Effect.suspend(() => {
              if (nodePlatform.failOnce.delete(nodeId)) return Effect.fail(unreachable());
              const found = nodePlatform.active.get(nodeId);
              if (found === undefined) return Effect.die(new Error(`missing node ${nodeId}`));
              revokedNodeIds.push(nodeId);
              const revoked = new ComputeNode({
                ...found,
                status: "revoked",
                connected: false,
                revokedAt: new Date("2026-12-07T01:00:00Z"),
              });
              nodePlatform.active.set(nodeId, revoked);
              return Effect.succeed(new RevokedComputeNode({ node: revoked, disconnected: true }));
            }),
          listTunnels: () => Effect.succeed([]),
          getTunnel: () => Effect.die("unused"),
          rotateTunnelKeys: () => Effect.die("unused"),
          closeTunnel: () => Effect.die("unused"),
          grantLocalTicket: () => Effect.die("unused"),
          renewLocalTicket: () => Effect.die("unused"),
          revokeLocalTickets: (_userId, nodeId) =>
            Effect.succeed({ nodeId, revokedCount: 0, online: true }),
          sendFenceNotice: () => Effect.die("unused"),
          exportPreservation: () => Effect.die("unused"),
          discardPreservation: () => Effect.die("unused"),
        });
  const note = (entry: string) =>
    Effect.sync(() => void effects.push(entry)).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          options.failDelivery?.includes(entry) === true
            ? Effect.die(`delivery unavailable: ${entry}`)
            : Effect.void,
        ),
      ),
    );
  const platform: {
    readonly active: Set<string>;
    readonly failOnce: Set<string>;
    listDown: boolean;
    /** While set, listing waits on it: the platform holding its answer. */
    listHeld: Deferred.Deferred<void> | null;
    readonly listAsked: Deferred.Deferred<void>;
  } = {
    active: new Set(Array.from({ length: options.keys ?? 1 }, (_, index) => `key-${index}`)),
    failOnce: new Set<string>(),
    listDown: false,
    listHeld: null,
    listAsked: Effect.runSync(Deferred.make<void>()),
  };
  let revocations = 0;
  const owed = new Map<string, SshKeyRevocation & { readonly due: boolean }>();
  const nodeOwed = new Map<string, NodeRevocation & { readonly due: boolean }>();
  const deps = Layer.mergeAll(
    Layer.mock(MemberRevocationsRepo, {
      beginRemoval: (input) =>
        options.lastOwner === true
          ? Effect.fail(new LastOwnerError({ organizationId: ACME }))
          : Effect.gen(function* () {
              yield* note(`revocations.beginRemoval:${input.userId}`);
              removalInputs.push(input);
              const requestedAt = new Date();
              revocations += 1;
              const nodeRevocationId = `node-revocation-${revocations}`;
              const lastOrganization = options.stillElsewhere !== true;
              nodeOwed.set(`${input.userId}:${input.organizationId}`, {
                id: nodeRevocationId,
                userId: input.userId,
                organizationId: input.organizationId,
                lastOrganization,
                actorUserId: input.actorUserId,
                requestedAt,
                attempts: 0,
                outstanding: null,
                lastError: null,
                due: false,
              });
              if (options.stillElsewhere === true) {
                return {
                  ...input,
                  revocationId: null,
                  nodeRevocationId,
                  requestedAt,
                  unshared: [],
                  released: [],
                  queuedSessions: [],
                  linkedSlackFacts: [],
                };
              }
              const revocationId = `revocation-${revocations}`;
              owed.set(input.userId, {
                id: revocationId,
                userId: input.userId,
                organizationId: input.organizationId,
                actorUserId: input.actorUserId,
                requestedAt,
                attempts: 0,
                outstanding: null,
                lastError: null,
                due: false,
              });
              return {
                ...input,
                revocationId,
                nodeRevocationId,
                requestedAt,
                unshared: [{ id: SessionId.make("session-shared"), projectId: PROJECT }],
                released: [],
                queuedSessions: [{ id: SessionId.make("session-shared"), projectId: PROJECT }],
                linkedSlackFacts: [{ teamId: "T-acme", slackUserId: `U-${input.userId}` }],
              };
            }),
      announce: (removed) => note(`revocations.announce:${removed.userId}`),
    }),
    Layer.mock(NodeRevocationsRepo, {
      list: () => Effect.sync(() => [...nodeOwed.values()]),
      claimDue: () =>
        Effect.sync(() =>
          [...nodeOwed.values()]
            .filter((row) => row.due)
            .map((row) => {
              nodeOwed.set(`${row.userId}:${row.organizationId}`, { ...row, due: false });
              return row;
            }),
        ),
      settle: (id) =>
        Effect.sync(() => {
          for (const [key, row] of nodeOwed.entries()) {
            if (row.id === id) nodeOwed.delete(key);
          }
        }),
      defer: (id, input) =>
        Effect.sync(() => {
          for (const [key, row] of nodeOwed.entries()) {
            if (row.id === id) {
              nodeOwed.set(key, {
                ...row,
                attempts: row.attempts + 1,
                outstanding: input.outstanding,
                lastError: input.lastError,
                due: false,
              });
            }
          }
        }),
    }),
    Layer.mock(SshKeyRevocationsRepo, {
      list: () => Effect.sync(() => [...owed.values()]),
      claimDue: () =>
        Effect.sync(() =>
          [...owed.values()]
            .filter((row) => row.due)
            .map((row) => {
              owed.set(row.userId, { ...row, due: false });
              return row;
            }),
        ),
      // Fenced by the obligation's id, as the real statements are.
      settle: (id) =>
        note(`revocations.settle:${id}`).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              for (const row of owed.values()) if (row.id === id) owed.delete(row.userId);
            }),
          ),
        ),
      defer: (id, input) =>
        note(`revocations.defer:${id}:${String(input.outstanding)}`).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              const row = [...owed.values()].find((candidate) => candidate.id === id);
              if (row === undefined) return;
              owed.set(row.userId, {
                ...row,
                attempts: row.attempts + 1,
                outstanding: input.outstanding,
                lastError: input.lastError,
                due: false,
              });
            }),
          ),
        ),
    }),
    Layer.mock(SessionControlEventsRepo, {
      record: (event) => note(`controlEvents.record:${event.kind}:${event.sessionId}`),
    }),
    Layer.mock(AuditEventsRepo, {
      record: (event) =>
        note(`audit.record:${event.action}:${event.subjectId}`).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              audited.push(event);
            }),
          ),
        ),
    }),
    Layer.mock(UserEvents, {
      changed: (userId, facet) => note(`userEvents.changed:${userId}:${facet}`),
      leftOrganization: (userId, organizationId) =>
        note(`userEvents.leftOrganization:${userId}:${organizationId}`),
    }),
    Layer.mock(ConnectionRegistry, {
      closeForUser: (userId) => note(`connections.closeForUser:${userId}`).pipe(Effect.as(0)),
      closeForMembership: (userId, organizationId) =>
        note(`connections.closeForMembership:${userId}:${organizationId}`).pipe(Effect.as(0)),
    }),
    Layer.mock(ProjectsRepo, {
      listForOrganization: (organizationId) =>
        Effect.succeed([
          makeProject({
            id: PROJECT,
            organizationId,
            visibility: "shared",
            createdByUserId: "alice",
            storePath: "/store/project-acme/repo.git",
          }),
        ]),
    }),
    Layer.mock(SealantClients, {
      connectedAccounts: () => ({
        list: () => Effect.die("not in this test"),
        connect: () => Effect.die("not in this test"),
        disconnect: () => Effect.die("not in this test"),
      }),
      sshKeys: (userId) => ({
        ensure: () => Effect.die("not in this test"),
        list: () =>
          Deferred.succeed(platform.listAsked, undefined).pipe(
            Effect.andThen(
              Effect.suspend(() =>
                platform.listHeld === null ? Effect.void : Deferred.await(platform.listHeld),
              ),
            ),
            Effect.andThen(
              Effect.suspend(() =>
                platform.listDown
                  ? Effect.fail(unreachable())
                  : Effect.succeed([...platform.active].map((id) => keyView(userId, id))),
              ),
            ),
          ),
        remove: (sshKeyId) =>
          Effect.suspend(() => {
            archiveCalls.push(sshKeyId);
            if (platform.failOnce.delete(sshKeyId)) return Effect.fail(unreachable());
            if (!platform.active.delete(sshKeyId)) return Effect.succeed(null);
            return note(`sshKeys.remove:${userId}:${sshKeyId}`).pipe(
              Effect.as(keyView(userId, sshKeyId)),
            );
          }),
      }),
    }),
    Layer.mergeAll(
      Layer.mock(LaunchActions, {
        launchUnderWay: () => false,
      }),
      Layer.mock(ConversationActions, {
        cancelQueuedTurnsBy: (userId, sessionIds) =>
          note(`engine.cancelQueuedTurnsBy:${userId}:${sessionIds.length}`).pipe(Effect.as(0)),
      }),
      Layer.mock(MaintenanceActions, {
        windDownPerson: (userId, organizationId) =>
          note(`engine.windDownPerson:${userId}:${organizationId}`).pipe(
            Effect.as({ stopped: 1, retired: [], remaining: 0 }),
          ),
        reconcileHotSessions: (projectId) =>
          note(`engine.reconcileHotSessions:${projectId}`).pipe(
            Effect.andThen(Deferred.succeed(woundDown, undefined)),
            Effect.asVoid,
          ),
      }),
    ),
    nodesLayer,
  );
  const layer = MemberRemoval.layer.pipe(
    Layer.provideMerge(SshKeyRevoker.layer),
    Layer.provideMerge(NodeRevoker.layer),
    Layer.provide(deps),
  );
  const makeDue = (userId: string) => {
    const row = owed.get(userId);
    if (row !== undefined) owed.set(userId, { ...row, due: true });
  };
  const makeNodeDue = (userId: string, organizationId: OrganizationId = ACME) => {
    const key = `${userId}:${organizationId}`;
    const row = nodeOwed.get(key);
    if (row !== undefined) nodeOwed.set(key, { ...row, due: true });
  };
  return {
    effects,
    removalInputs,
    audited,
    archiveCalls,
    revokedNodeIds,
    nodePlatform,
    nodeOwed,
    makeNodeDue,
    platform,
    owed,
    makeDue,
    woundDown,
    layer,
  };
};

const samplePairedNode = (id: string, organizationId: OrganizationId | null) =>
  new ComputeNode({
    id,
    ownerUserId: "carol",
    scope: "personal",
    organizationId,
    name: id,
    status: "online",
    connected: true,
    capabilities: null,
    lastSeenAt: new Date("2026-12-07T00:00:00Z"),
    revokedAt: null,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-07T00:00:00Z"),
  });

const CAROL = { organizationId: ACME, userId: "carol", actorUserId: "alice" };

const remove = (
  world: ReturnType<typeof removalWorld>,
  firstAttemptLimit: Duration.Duration = Duration.seconds(15),
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const removal = yield* MemberRemoval;
      const exit = yield* removal.remove(CAROL).pipe(Effect.exit);
      if (Exit.isSuccess(exit)) {
        yield* Deferred.await(world.woundDown);
      }
      return exit;
    }).pipe(
      Effect.provideService(SshKeyFirstAttemptLimit, firstAttemptLimit),
      Effect.provideService(NodeFirstAttemptLimit, firstAttemptLimit),
      Effect.provide(world.layer),
      Effect.scoped,
    ),
  );

/** One pass of the worker's sweep over the same world, after the removal answered. */
const sweep = (world: ReturnType<typeof removalWorld>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* SshKeyRevoker).sweep();
    }).pipe(Effect.provide(world.layer), Effect.scoped),
  );

const sweepNodes = (world: ReturnType<typeof removalWorld>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* NodeRevoker).sweep();
    }).pipe(Effect.provide(world.layer), Effect.scoped),
  );

describe("member removal (docs/adr/0003)", () => {
  it("revokes and unlinks Slack before it answers, then stops the account's sessions and drains the pools", async () => {
    const world = removalWorld();
    const exit = await remove(world);
    expect(exit).toEqual(Exit.succeed({ sshKeys: { removed: 1, outstanding: 0 } }));
    expect(world.owed.size).toBe(0);
    expect(world.removalInputs).toEqual([
      {
        ...CAROL,
        revocationLeaseMs: Duration.toMillis(SSH_KEY_REVOCATION_LEASE),
      },
    ]);
    expect(world.effects[0]).toBe("revocations.beginRemoval:carol");
    // Durable revocation precedes every notice; background cleanup is dispatched independently.
    const afterward = [
      "connections.closeForUser:carol",
      "engine.windDownPerson:carol:org-acme",
      `engine.reconcileHotSessions:${PROJECT}`,
      "userEvents.changed:carol:access",
      "revocations.announce:carol",
      "controlEvents.record:shared-control-off:session-shared",
      "audit.record:member.removed:carol",
      "audit.record:slack.link_removed:carol",
      "sshKeys.remove:carol:key-0",
      "audit.record:ssh_key.removed:carol",
      "revocations.settle:revocation-1",
    ];
    expect(world.effects.slice(1).toSorted()).toEqual(afterward.toSorted());
    expect(world.effects.indexOf("audit.record:member.removed:carol")).toBeLessThan(
      world.effects.indexOf("sshKeys.remove:carol:key-0"),
    );
  });

  it("leaving one of two organizations ends only what was there: the account, its sign-ins and its SSH keys stay", async () => {
    const world = removalWorld({ stillElsewhere: true });
    const exit = await remove(world);
    expect(exit).toEqual(Exit.succeed({ sshKeys: { removed: 0, outstanding: 0 } }));
    expect(world.effects.slice(1).toSorted()).toEqual(
      [
        "connections.closeForMembership:carol:org-acme",
        "engine.windDownPerson:carol:org-acme",
        `engine.reconcileHotSessions:${PROJECT}`,
        "userEvents.leftOrganization:carol:org-acme",
        "revocations.announce:carol",
        "audit.record:member.removed:carol",
      ].toSorted(),
    );
    expect(world.archiveCalls).toEqual([]);
    expect(world.owed.size).toBe(0);
  });

  it("revokes paired compute nodes scoped to the left organization and audits node.revoked", async () => {
    // Leaving one of two orgs revokes only org-acme nodes; other-org and unscoped stay.
    const partial = removalWorld({
      stillElsewhere: true,
      expectedNodeRevocations: 1,
      nodes: [
        samplePairedNode("node-acme", ACME),
        samplePairedNode("node-other", OrganizationId.make("org-other")),
        samplePairedNode("node-unscoped", null),
      ],
    });
    expect(await remove(partial)).toEqual(
      Exit.succeed({ sshKeys: { removed: 0, outstanding: 0 } }),
    );
    expect(partial.revokedNodeIds).toEqual(["node-acme"]);
    expect(partial.audited).toContainEqual(
      expect.objectContaining({
        organizationId: ACME,
        actorUserId: "alice",
        action: "node.revoked",
        subjectType: "compute_node",
        subjectId: "node-acme",
      }),
    );

    // Leaving the user's last org revokes both org-acme and unscoped personal nodes.
    const full = removalWorld({
      stillElsewhere: false,
      nodes: [
        samplePairedNode("node-acme", ACME),
        samplePairedNode("node-other", OrganizationId.make("org-other")),
        samplePairedNode("node-unscoped", null),
      ],
    });
    expect(await remove(full)).toEqual(Exit.succeed({ sshKeys: { removed: 1, outstanding: 0 } }));
    expect(full.revokedNodeIds).toEqual(["node-acme", "node-unscoped"]);
    expect(full.nodeOwed.size).toBe(0);
  });

  it("keeps node revocation owed across transient Sealant failures until sweep confirms and audits node.revoked", async () => {
    const world = removalWorld({
      stillElsewhere: true,
      nodes: [
        samplePairedNode("node-acme-1", ACME),
        samplePairedNode("node-acme-2", ACME),
        samplePairedNode("node-other", OrganizationId.make("org-other")),
      ],
    });
    // First attempt: Sealant listing is down -> row stays owed, nothing dropped.
    world.nodePlatform.listDown = true;
    expect(await remove(world)).toEqual(Exit.succeed({ sshKeys: { removed: 0, outstanding: 0 } }));
    expect(world.revokedNodeIds).toEqual([]);
    expect(world.nodeOwed.size).toBe(1);
    expect([...world.nodeOwed.values()][0]?.attempts).toBe(1);
    expect([...world.nodeOwed.values()][0]?.outstanding).toBeNull();

    // First sweep: listing succeeds, node-acme-1 fails once while node-acme-2 revokes + audits.
    world.nodePlatform.listDown = false;
    world.nodePlatform.failOnce.add("node-acme-1");
    world.makeNodeDue("carol");
    expect(await sweepNodes(world)).toEqual([
      { userId: "carol", outcome: { revoked: 1, outstanding: 1 } },
    ]);
    expect(world.revokedNodeIds).toEqual(["node-acme-2"]);
    expect(world.nodeOwed.size).toBe(1);
    expect([...world.nodeOwed.values()][0]?.outstanding).toBe(1);

    // Second sweep: node-acme-1 succeeds -> audited and durable row settled.
    world.makeNodeDue("carol");
    expect(await sweepNodes(world)).toEqual([
      { userId: "carol", outcome: { revoked: 1, outstanding: 0 } },
    ]);
    expect(world.revokedNodeIds).toEqual(["node-acme-2", "node-acme-1"]);
    expect(world.nodeOwed.size).toBe(0);
    expect(
      world.audited.filter((e) => e.action === "node.revoked").map((e) => e.subjectId),
    ).toEqual(["node-acme-2", "node-acme-1"]);
  });

  it("does not swallow unexpected defects during paired node revocation", async () => {
    const world = removalWorld({
      stillElsewhere: true,
      nodes: [samplePairedNode("node-acme", ACME)],
    });
    world.nodePlatform.dieOnList = true;
    const exit = await remove(world);
    expect(Exit.isFailure(exit)).toBe(true);
    // Durable obligation stays owed so a subsequent worker sweep can reconcile once the bug is fixed.
    expect(world.nodeOwed.size).toBe(1);
  });

  it("answers successfully and attempts each postcommit delivery when the others fail", async () => {
    const failed = [
      "userEvents.changed:carol:access",
      "revocations.announce:carol",
      "controlEvents.record:shared-control-off:session-shared",
      "audit.record:member.removed:carol",
      "audit.record:slack.link_removed:carol",
      "audit.record:ssh_key.revocation_pending:carol",
    ];
    const world = removalWorld({ failDelivery: failed });
    world.platform.listDown = true;
    const exit = await remove(world);
    expect(exit).toEqual(Exit.succeed({ sshKeys: { removed: 0, outstanding: null } }));
    for (const entry of failed) expect(world.effects).toContain(entry);
    expect(world.effects).toContain("connections.closeForUser:carol");
    expect(world.effects).toContain("engine.windDownPerson:carol:org-acme");
    expect(world.owed.has("carol")).toBe(true);
  });

  it("a platform holding its answer never delays Mend's own revocation; past the limit the removal answers and the sweep finishes", async () => {
    const world = removalWorld({ keys: 2 });
    world.platform.listHeld = Effect.runSync(Deferred.make<void>());
    const exit = await remove(world, Duration.millis(50));
    expect(exit).toEqual(Exit.succeed({ sshKeys: { removed: 0, outstanding: null } }));
    expect(world.effects).toContain("connections.closeForUser:carol");
    expect(world.effects).toContain("engine.windDownPerson:carol:org-acme");
    expect(world.effects.filter((entry) => entry.includes("ssh"))).toEqual([
      "audit.record:ssh_key.revocation_pending:carol",
    ]);
    // Still owed under the remover's lease; once it runs out, the sweep takes it.
    expect(world.owed.get("carol")).toMatchObject({ id: "revocation-1", attempts: 0 });
    world.platform.listHeld = null;
    world.makeDue("carol");
    expect(await sweep(world)).toEqual([
      { userId: "carol", outcome: { removed: 2, outstanding: 0 } },
    ]);
    expect(world.owed.size).toBe(0);
  });

  it("an interrupted removal loses no Mend-side revocation, and the sweep archives the keys", async () => {
    const world = removalWorld();
    world.platform.listHeld = Effect.runSync(Deferred.make<void>());
    await Effect.runPromise(
      Effect.gen(function* () {
        const removal = yield* MemberRemoval;
        const removing = yield* Effect.forkChild(removal.remove(CAROL));
        yield* Deferred.await(world.platform.listAsked);
        yield* Fiber.interrupt(removing);
        yield* Deferred.await(world.woundDown);
      }).pipe(Effect.provide(world.layer), Effect.scoped),
    );
    expect(world.effects).toContain("userEvents.changed:carol:access");
    expect(world.effects).toContain("connections.closeForUser:carol");
    expect(world.effects).toContain("engine.windDownPerson:carol:org-acme");
    expect([...world.platform.active]).toEqual(["key-0"]);
    world.platform.listHeld = null;
    world.makeDue("carol");
    expect(await sweep(world)).toEqual([
      { userId: "carol", outcome: { removed: 1, outstanding: 0 } },
    ]);
    expect(world.platform.active.size).toBe(0);
    expect(world.owed.size).toBe(0);
  });

  it("archives every key past a failure, tells the owner, and the sweep finishes after the membership is gone", async () => {
    const world = removalWorld({ keys: 101 });
    world.platform.failOnce.add("key-1");
    const exit = await remove(world);
    // One key the platform refused never stops the other hundred.
    expect(exit).toEqual(Exit.succeed({ sshKeys: { removed: 100, outstanding: 1 } }));
    expect(world.archiveCalls).toHaveLength(101);
    expect([...world.platform.active]).toEqual(["key-1"]);
    expect(world.audited.filter((event) => event.action === "ssh_key.removed")).toHaveLength(100);
    expect(world.audited.find((event) => event.action === "ssh_key.revocation_pending")).toEqual({
      organizationId: ACME,
      actorUserId: "alice",
      action: "ssh_key.revocation_pending",
      subjectType: "member",
      subjectId: "carol",
      data: { removed: 100, outstanding: 1 },
    });
    expect(world.owed.get("carol")).toMatchObject({ attempts: 1, outstanding: 1 });
    // Carol is signed out and gone from the organization whatever the platform said.
    expect(world.effects[0]).toBe("revocations.beginRemoval:carol");
    expect(world.effects).toContain("connections.closeForUser:carol");

    // Not due yet: the sweep leaves it alone.
    expect(await sweep(world)).toEqual([]);
    world.makeDue("carol");
    expect(await sweep(world)).toEqual([
      { userId: "carol", outcome: { removed: 1, outstanding: 0 } },
    ]);
    expect([...world.platform.active]).toEqual([]);
    expect(world.owed.size).toBe(0);
    expect(world.audited.at(-1)).toMatchObject({
      action: "ssh_key.removed",
      actorUserId: "alice",
      subjectId: "carol",
      data: { sshKeyId: "key-1", memberRemoved: true, attempt: 2 },
    });
  });

  it("removes the member when the platform cannot list their keys, and keeps trying until it can", async () => {
    const world = removalWorld({ keys: 3 });
    world.platform.listDown = true;
    const exit = await remove(world);
    expect(exit).toEqual(Exit.succeed({ sshKeys: { removed: 0, outstanding: null } }));
    expect(world.effects[0]).toBe("revocations.beginRemoval:carol");
    expect(
      world.audited.find((event) => event.action === "ssh_key.revocation_pending")?.data,
    ).toEqual({ removed: 0, outstanding: null });
    expect(world.owed.get("carol")).toMatchObject({ attempts: 1, outstanding: null });

    world.makeDue("carol");
    expect(await sweep(world)).toEqual([
      { userId: "carol", outcome: { removed: 0, outstanding: null } },
    ]);
    expect(world.owed.get("carol")).toMatchObject({ attempts: 2, lastError: "platform down" });

    world.platform.listDown = false;
    world.makeDue("carol");
    expect(await sweep(world)).toEqual([
      { userId: "carol", outcome: { removed: 3, outstanding: 0 } },
    ]);
    expect(world.platform.active.size).toBe(0);
    expect(world.owed.size).toBe(0);
  });

  it("refusing the last owner moves nothing", async () => {
    const world = removalWorld({ lastOwner: true });
    const exit = await remove(world);
    expect(Exit.isFailure(exit)).toBe(true);
    expect(world.effects).toEqual([]);
    // No key of the owner who stays is owed or touched.
    expect(world.owed.size).toBe(0);
    expect(world.archiveCalls).toEqual([]);
  });
});

const organizationNamed = (id: OrganizationId) =>
  new Organization({
    id,
    name: id,
    createdByUserId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

const holder = (
  userId: string,
  organizationId: string | null = ACME,
  credential: `session:${string}` | `device:${string}` = `session:${userId}`,
): ConnectionHolder => ({ userId, credential, organizationId });

// A later event's close callback acknowledges that the registry finished preceding signals.
const processed = (registry: ConnectionRegistry["Service"], source: Queue.Queue<string>) =>
  Effect.gen(function* () {
    const acknowledged = yield* Deferred.make<void>();
    yield* registry.register(
      holder("event-marker"),
      Deferred.succeed(acknowledged, undefined).pipe(Effect.asVoid),
    );
    yield* Queue.offer(
      source,
      JSON.stringify({ type: "user", userId: "event-marker", facet: "access" }),
    );
    yield* Deferred.await(acknowledged);
  });

describe("the connection registry", () => {
  const membersOnly = (members: ReadonlySet<string>) =>
    Layer.mock(OrganizationMembersRepo, {
      activeMembership: ({ userId }) =>
        Effect.succeed(
          members.has(userId)
            ? {
                organization: new Organization({
                  id: ACME,
                  name: "Acme",
                  createdByUserId: null,
                  createdAt: new Date(),
                  updatedAt: new Date(),
                }),
                role: "member" as const,
                joinedAt: new Date(),
              }
            : null,
        ),
    });

  /** Built in the caller's scope, so the registry's event fiber lives as long as the test. */
  const buildRegistry = <E>(listen: Stream.Stream<string, E>, members: ReadonlySet<string>) =>
    Layer.build(
      ConnectionRegistry.layer.pipe(
        Layer.provide(Layer.effect(EventBus, makeEventBus(Effect.succeed(listen)))),
        Layer.provide(membersOnly(members)),
      ),
    ).pipe(Effect.map((built) => Context.get(built, ConnectionRegistry)));

  it("closes an account's open connections on its access event, and none that already ended", async () => {
    const closed = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const source = yield* Queue.unbounded<string>();
          const registry = yield* buildRegistry(
            Stream.fromQueue(source),
            new Set(["alice", "carol"]),
          );
          const log: Array<string> = [];
          const open = yield* Effect.acquireRelease(Scope.make(), (scope) =>
            Scope.close(scope, Exit.void),
          );
          const ended = yield* Scope.make();
          yield* registry
            .register(
              holder("carol"),
              Effect.sync(() => void log.push("carol:terminal")),
            )
            .pipe(Scope.provide(open));
          yield* registry
            .register(
              holder("carol"),
              Effect.sync(() => void log.push("carol:ended")),
            )
            .pipe(Scope.provide(ended));
          yield* registry
            .register(
              holder("alice"),
              Effect.sync(() => void log.push("alice:events")),
            )
            .pipe(Scope.provide(open));
          yield* Scope.close(ended, Exit.void);
          yield* Queue.offer(
            source,
            JSON.stringify({ type: "user", userId: "carol", facet: "access" }),
          );
          yield* processed(registry, source);
          return log;
        }),
      ),
    );
    expect(closed).toEqual(["carol:terminal"]);
  });

  it("after a lost listen connection, closes whoever no longer belongs to an organization", async () => {
    const closed = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const lost = yield* Deferred.make<void>();
          const closedCarol = yield* Deferred.make<void>();
          const source = yield* Queue.unbounded<string>();
          let attempts = 0;
          // The connection drops only once the registry listens and both accounts are connected.
          const listen = Stream.unwrap(
            Effect.sync(() => {
              attempts++;
              return attempts === 1
                ? Stream.fromEffect(Deferred.await(lost)).pipe(
                    Stream.flatMap(() => Stream.fail("connection lost")),
                  )
                : Stream.fromQueue(source);
            }),
          );
          const registry = yield* buildRegistry(listen, new Set(["alice"]));
          const log: Array<string> = [];
          yield* registry.register(
            holder("carol"),
            Effect.sync(() => void log.push("carol")).pipe(
              Effect.andThen(Deferred.succeed(closedCarol, undefined)),
            ),
          );
          yield* registry.register(
            holder("alice"),
            Effect.sync(() => void log.push("alice")),
          );
          yield* Deferred.succeed(lost, undefined);
          yield* Deferred.await(closedCarol);
          yield* TestClock.adjust("1 second");
          yield* processed(registry, source);
          return log;
        }),
      ).pipe(Effect.provide(TestClock.layer()), Effect.timeout("3 seconds")),
    );
    // The bus says resync when the connection drops and again once it listens; this socket never
    // ends, so the second resync closes it again.
    expect(closed).toEqual(["carol", "carol"]);
  });

  it("keeps closing on later events after one signal could not be handled", async () => {
    const closed = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const lost = yield* Deferred.make<void>();
          const resyncRead = yield* Deferred.make<void>();
          const source = yield* Queue.unbounded<string>();
          // The first listen drops once carol is connected (a resync whose membership read dies);
          // the bus reconnects and the second listen carries events.
          let attempts = 0;
          const listen = Effect.sync(() => {
            attempts += 1;
            return attempts === 1
              ? Stream.fromEffect(Deferred.await(lost)).pipe(
                  Stream.flatMap(() => Stream.fail("connection lost")),
                )
              : Stream.fromQueue(source);
          });
          const built = yield* Layer.build(
            ConnectionRegistry.layer.pipe(
              Layer.provide(Layer.effect(EventBus, makeEventBus(listen))),
              Layer.provide(
                Layer.mock(OrganizationMembersRepo, {
                  activeMembership: () =>
                    Deferred.succeed(resyncRead, undefined).pipe(
                      Effect.andThen(Effect.die("db down")),
                    ),
                }),
              ),
            ),
          );
          const registry = Context.get(built, ConnectionRegistry);
          const log: Array<string> = [];
          yield* registry.register(
            holder("carol"),
            Effect.sync(() => void log.push("carol")),
          );
          yield* Deferred.succeed(lost, undefined);
          // The bus waits a second before listening again.
          yield* Deferred.await(resyncRead);
          yield* TestClock.adjust("1 second");
          const afterResync = [...log];
          yield* Queue.offer(
            source,
            JSON.stringify({ type: "user", userId: "carol", facet: "access" }),
          );
          yield* processed(registry, source);
          return { afterResync, log };
        }),
      ).pipe(Effect.provide(TestClock.layer()), Effect.timeout("3 seconds")),
    );
    expect(closed).toEqual({ afterResync: [], log: ["carol"] });
  });

  it("leaving one organization closes that organization's connections; a sign-in's switch closes only its own", async () => {
    const closed = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const source = yield* Queue.unbounded<string>();
          const registry = yield* buildRegistry(Stream.fromQueue(source), new Set(["erin"]));
          const log: Array<string> = [];
          const note = (entry: string) => Effect.sync(() => void log.push(entry));
          const web = (organizationId: string | null) =>
            holder("erin", organizationId, "session:erin-web");
          const cli = holder("erin", ACME, "device:erin-cli");
          yield* registry.register(web(ACME), note("web:A:terminal"), "s1", "terminal");
          yield* registry.register(web("org-b"), note("web:B:events"), undefined, "event-stream");
          yield* registry.register(web(null), note("web:key-bridge"), undefined, "key-bridge");
          yield* registry.register(cli, note("cli:A:terminal"), "s2", "terminal");
          yield* Queue.offer(
            source,
            JSON.stringify({
              type: "sign-in-organization",
              userId: "erin",
              credential: "session:erin-web",
            }),
          );
          yield* processed(registry, source);
          const afterSwitch = [...log];
          yield* Queue.offer(
            source,
            JSON.stringify({ type: "user", userId: "erin", facet: "access", organizationId: ACME }),
          );
          yield* processed(registry, source);
          return { afterSwitch, afterLeaving: log.slice(afterSwitch.length) };
        }),
      ),
    );
    expect(closed.afterSwitch.toSorted()).toEqual(["web:A:terminal", "web:B:events"]);
    expect(closed.afterLeaving.toSorted()).toEqual(["cli:A:terminal", "web:A:terminal"]);
  });

  it("after a lost listen connection, closes a sign-in's connections in an organization it no longer acts in", async () => {
    const closed = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const lost = yield* Deferred.make<void>();
          const switchedClosed = yield* Deferred.make<void>();
          const source = yield* Queue.unbounded<string>();
          let attempts = 0;
          const listen = Stream.unwrap(
            Effect.sync(() => {
              attempts++;
              return attempts === 1
                ? Stream.fromEffect(Deferred.await(lost)).pipe(
                    Stream.flatMap(() => Stream.fail("connection lost")),
                  )
                : Stream.fromQueue(source);
            }),
          );
          const built = yield* Layer.build(
            ConnectionRegistry.layer.pipe(
              Layer.provide(Layer.effect(EventBus, makeEventBus(Effect.succeed(listen)))),
              Layer.provide(
                Layer.mock(OrganizationMembersRepo, {
                  activeMembership: ({ credential }) =>
                    Effect.succeed({
                      organization: organizationNamed(
                        credential === "session:erin-web" ? OrganizationId.make("org-b") : ACME,
                      ),
                      role: "member" as const,
                      joinedAt: new Date(),
                    }),
                }),
              ),
            ),
          );
          const registry = Context.get(built, ConnectionRegistry);
          const log: Array<string> = [];
          yield* registry.register(
            holder("erin", ACME, "session:erin-web"),
            Effect.sync(() => void log.push("web:A")).pipe(
              Effect.andThen(Deferred.succeed(switchedClosed, undefined)),
            ),
          );
          yield* registry.register(
            holder("erin", ACME, "device:erin-cli"),
            Effect.sync(() => void log.push("cli:A")),
          );
          yield* registry.register(
            holder("erin", null, "session:erin-web"),
            Effect.sync(() => void log.push("web:key-bridge")),
          );
          yield* Deferred.succeed(lost, undefined);
          yield* Deferred.await(switchedClosed);
          yield* TestClock.adjust("1 second");
          yield* processed(registry, source);
          return log;
        }),
      ).pipe(Effect.provide(TestClock.layer()), Effect.timeout("3 seconds")),
    );
    expect(new Set(closed)).toEqual(new Set(["web:A"]));
  });

  it("turning shared control off closes the other accounts' sockets on that session only", async () => {
    const closed = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const source = yield* Queue.unbounded<string>();
          const registry = yield* buildRegistry(
            Stream.fromQueue(source),
            new Set(["alice", "carol"]),
          );
          const log: Array<string> = [];
          const note = (entry: string) => Effect.sync(() => void log.push(entry));
          yield* registry.register(holder("alice"), note("alice:s1"), "s1");
          yield* registry.register(holder("carol"), note("carol:s1"), "s1");
          yield* registry.register(holder("carol"), note("carol:s2"), "s2");
          yield* registry.register(holder("carol"), note("carol:events"));
          yield* Queue.offer(
            source,
            JSON.stringify({
              type: "shared-control-off",
              sessionId: "s1",
              projectId: "p1",
              ownerUserId: "alice",
            }),
          );
          yield* processed(registry, source);
          return log;
        }),
      ),
    );
    expect(closed).toEqual(["carol:s1"]);
  });

  it("turning shared control off leaves the session's screen viewers watching, and each counts on its screen", async () => {
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const source = yield* Queue.unbounded<string>();
          const registry = yield* buildRegistry(
            Stream.fromQueue(source),
            new Set(["alice", "carol"]),
          );
          const log: Array<string> = [];
          const note = (entry: string) => Effect.sync(() => void log.push(entry));
          yield* registry.register(holder("carol"), note("carol:terminal"), "s1", "terminal");
          yield* registry.register(holder("carol"), note("carol:screen"), "s1", "screen");
          yield* registry.register(holder("alice"), note("alice:screen"), "s1", "screen");
          yield* registry.register(holder("carol"), note("carol:screen:s2"), "s2", "screen");
          yield* Queue.offer(
            source,
            JSON.stringify({
              type: "shared-control-off",
              sessionId: "s1",
              projectId: "p1",
              ownerUserId: "alice",
            }),
          );
          yield* processed(registry, source);
          return {
            log,
            onS1: yield* registry.countOnSession("s1", "screen"),
            carols: yield* registry.countFor("carol", "screen"),
          };
        }),
      ),
    );
    expect(result).toEqual({ log: ["carol:terminal"], onS1: 2, carols: 2 });
  });

  it("a guarded socket drops input once revoked, and closes at once if the account is gone", async () => {
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const registry = yield* makeConnectionRegistry;
          const frames: Array<number> = [];
          const write = (event: Socket.CloseEvent) =>
            Effect.sync(() => void frames.push(event.code));
          const live = yield* guardSocket(registry, holder("carol"), write, Effect.succeed(true));
          const before = live.revoked();
          yield* registry.closeForUser("carol");
          const gone = yield* guardSocket(registry, holder("dave"), write, Effect.succeed(false));
          return { before, after: live.revoked(), gone: gone.revoked(), frames };
        }),
      ),
    );
    expect(result).toEqual({ before: false, after: true, gone: true, frames: [1008, 1008] });
  });
});
