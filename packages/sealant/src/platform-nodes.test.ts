import { it } from "@mend/test-ci/effect-vitest";
import { ActingOwner, Nodes } from "@sealant/sdk/effect";
import { Effect, Layer } from "effect";
import { describe, expect } from "vitest";

import { SealantClients } from "./client.ts";
import { SealantNodes } from "./platform-nodes.ts";

describe("SealantNodes", () => {
  it.effect("binds ActingOwner to the resolved Sealant user for pair, list, get, and revoke", () =>
    Effect.gen(function* () {
      const seenOwners: Array<string> = [];
      const sampleWire = {
        id: "node-42",
        ownerUserId: "sealant-alice",
        scope: "personal" as const,
        organizationId: "org-1",
        name: "workstation",
        status: "online" as const,
        connected: true,
        capabilities: {
          os: "linux" as const,
          arch: "x86_64" as const,
          runtimes: ["host-vm" as const, "docker" as const],
          cpuCount: 8,
          memoryBytes: 16 * 1024 * 1024 * 1024,
          diskFreeBytes: 200 * 1024 * 1024 * 1024,
          cachedImageDigests: [],
          nodeAgentVersion: "0.40.0",
        },
        lastSeenAt: "2026-12-07T01:00:00.000Z",
        revokedAt: null,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-07T01:00:00.000Z",
      };

      const sampleTunnelWire = {
        runId: "run-9",
        nodeId: "node-42",
        ownerUserId: "sealant-alice",
        streamId: 7,
        keyGeneration: 1,
        reachSubnet: "10.220.4.0/27",
        aliases: ["db", "redis"],
        gatewayPublicKey: "gw-pub-key",
        clientPublicKey: "client-pub-key",
        tunnelCidr: "100.64.220.0/30",
        gatewayIp: "100.64.220.1",
        clientIp: "100.64.220.2",
        dnsIp: "10.220.4.2",
        mtu: 1280,
        attached: true,
        createdAt: "2026-12-07T01:02:00.000Z",
        rotatedAt: null,
      };

      const recordOwner = Effect.flatMap(ActingOwner, (owner) =>
        Effect.sync(() => {
          if (owner !== undefined && owner !== null) seenOwners.push(owner);
        }),
      );

      const mockNodesLayer = Layer.succeed(Nodes, {
        pair: (options) =>
          recordOwner.pipe(
            Effect.as({
              pairingId: "pair-1",
              ownerUserId: "sealant-alice",
              scope: options.scope ?? ("personal" as const),
              organizationId: options.organizationId ?? null,
              name: options.name,
              code: "slnt_pair_secret",
              expiresAt: "2026-12-07T01:05:00.000Z",
            }),
          ),
        list: () => recordOwner.pipe(Effect.as([sampleWire])),
        get: () => recordOwner.pipe(Effect.as(sampleWire)),
        revoke: () =>
          recordOwner.pipe(
            Effect.as({
              node: {
                ...sampleWire,
                status: "revoked" as const,
                connected: false,
                revokedAt: "2026-12-07T01:10:00.000Z",
              },
              disconnected: true,
            }),
          ),
        listTunnels: () => recordOwner.pipe(Effect.as([sampleTunnelWire])),
        getTunnel: () => recordOwner.pipe(Effect.as(sampleTunnelWire)),
        rotateTunnelKeys: () =>
          recordOwner.pipe(
            Effect.as({
              ...sampleTunnelWire,
              keyGeneration: 2,
              rotatedAt: "2026-12-07T01:08:00.000Z",
            }),
          ),
        closeTunnel: (nodeId, runId) =>
          recordOwner.pipe(
            Effect.as({
              runId,
              nodeId,
              closed: true,
              pending: false,
            }),
          ),
        grantLocalTicket: (nodeId, input) =>
          recordOwner.pipe(
            Effect.as({
              accepted: true,
              ticketId: input.ticketId,
              nodeId,
            }),
          ),
        renewLocalTicket: (nodeId, input) =>
          recordOwner.pipe(
            Effect.as({
              renewed: true,
              ticketId: input.ticketId,
              nodeId,
            }),
          ),
        revokeLocalTickets: (nodeId) =>
          recordOwner.pipe(
            Effect.as({
              nodeId,
              revokedCount: 2,
              online: true,
            }),
          ),
        sendFenceNotice: (nodeId) =>
          recordOwner.pipe(
            Effect.as({
              nodeId,
              online: true,
              outcome: "cleaned" as const,
              hasUnsavedChanges: false,
            }),
          ),
        exportPreservation: (nodeId, preservationId) =>
          recordOwner.pipe(
            Effect.as({
              nodeId,
              online: true,
              found: false,
              preservationId,
            }),
          ),
        discardPreservation: (nodeId, preservationId) =>
          recordOwner.pipe(
            Effect.as({
              nodeId,
              online: true,
              discarded: true,
              preservationId,
            }),
          ),
      });

      const mockClientsLayer = Layer.mock(SealantClients, {
        sealantUserId: (userId) => Effect.succeed(`sealant-${userId}`),
        connectedAccounts: () => {
          throw new Error("unused");
        },
        sshKeys: () => {
          throw new Error("unused");
        },
      });

      const layer = SealantNodes.layer.pipe(
        Layer.provide(Layer.mergeAll(mockNodesLayer, mockClientsLayer)),
      );

      yield* Effect.gen(function* () {
        const nodes = yield* SealantNodes;
        const pairing = yield* nodes.pair("alice", {
          name: "workstation",
          scope: "personal",
          organizationId: "org-1",
        });
        expect(pairing.code).toBe("slnt_pair_secret");
        expect(pairing.expiresAt).toBeInstanceOf(Date);

        const listed = yield* nodes.list("alice");
        expect(listed).toHaveLength(1);
        expect(listed[0]?.capabilities?.runtimes).toEqual(["host-vm", "docker"]);

        const fetched = yield* nodes.get("alice", "node-42");
        expect(fetched.id).toBe("node-42");

        const tunnels = yield* nodes.listTunnels("alice", "node-42");
        expect(tunnels).toHaveLength(1);
        expect(tunnels[0]?.aliases).toEqual(["db", "redis"]);
        expect(tunnels[0]?.createdAt).toBeInstanceOf(Date);

        const tunnel = yield* nodes.getTunnel("alice", "node-42", "run-9");
        expect(tunnel.streamId).toBe(7);

        const rotated = yield* nodes.rotateTunnelKeys("alice", "node-42", "run-9");
        expect(rotated.keyGeneration).toBe(2);
        expect(rotated.rotatedAt).toBeInstanceOf(Date);

        const closed = yield* nodes.closeTunnel("alice", "node-42", "run-9");
        expect(closed.closed).toBe(true);
        expect(closed.pending).toBe(false);

        const granted = yield* nodes.grantLocalTicket("alice", "node-42", {
          ticketId: "t-1",
          ticketHash: "a".repeat(64),
          kind: "tty",
          runId: "run-9",
          workspaceId: "ws-9",
          clientSessionId: "sess-9",
          target: "tty",
          expiresAt: "2026-12-08T05:00:30.000Z",
        });
        expect(granted.accepted).toBe(true);

        const renewed = yield* nodes.renewLocalTicket("alice", "node-42", {
          ticketId: "t-1",
          leaseExpiresAt: "2026-12-08T05:01:30.000Z",
        });
        expect(renewed.renewed).toBe(true);

        const revokedTickets = yield* nodes.revokeLocalTickets("alice", "node-42", {
          all: true,
          reason: "test",
        });
        expect(revokedTickets.revokedCount).toBe(2);

        const revoked = yield* nodes.revoke("alice", "node-42");
        expect(revoked.disconnected).toBe(true);
        expect(revoked.node.status).toBe("revoked");
        expect(revoked.node.revokedAt).toBeInstanceOf(Date);
      }).pipe(Effect.provide(layer));

      expect(seenOwners).toEqual([
        "sealant-alice",
        "sealant-alice",
        "sealant-alice",
        "sealant-alice",
        "sealant-alice",
        "sealant-alice",
        "sealant-alice",
        "sealant-alice",
        "sealant-alice",
        "sealant-alice",
        "sealant-alice",
      ]);
    }),
  );
});
