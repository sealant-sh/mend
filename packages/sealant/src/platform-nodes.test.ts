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
          organizationId: "org-1",
        });
        expect(pairing.code).toBe("slnt_pair_secret");
        expect(pairing.expiresAt).toBeInstanceOf(Date);

        const listed = yield* nodes.list("alice");
        expect(listed).toHaveLength(1);
        expect(listed[0]?.capabilities?.runtimes).toEqual(["host-vm", "docker"]);

        const fetched = yield* nodes.get("alice", "node-42");
        expect(fetched.id).toBe("node-42");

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
      ]);
    }),
  );
});
