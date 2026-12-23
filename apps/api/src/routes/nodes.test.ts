import { createServer, request as httpRequest, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

import { NodeHttpServer } from "@effect/platform-node";
import { nodesGroup } from "@mend/api-contracts";
import { Auth } from "@mend/auth";
import {
  AuditEventsRepo,
  ComputePlacementRepo,
  FencedNodePreservationsRepo,
  type FencedNodePreservationRow,
  type NewAuditEvent,
  OrganizationMembersRepo,
  SessionChannelTokensRepo,
  SessionEmbedsRepo,
  UserEvents,
} from "@mend/db";
import { OrganizationId, SessionId, WorktreeId } from "@mend/domain";
import {
  ComputeNode,
  ComputeNodeCapabilities,
  ComputeNodePairing,
  ComputePlacementPreference,
  type ComputePlacementTarget,
  Organization,
  RevokedComputeNode,
} from "@mend/domain/workbench";
import { SealantEnv, SealantNodes, SealantPlatformError } from "@mend/sealant";
import { Effect, Layer, Option, Redacted } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import { describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";

import { RemovalFenceLayer } from "../removal-refusal.ts";
import { AuthMiddlewareLayer } from "./api-live.ts";
import {
  DEFAULT_NODE_RELAY_TARGETS,
  DEFAULT_NODE_TRANSPORT_TIMING,
  NODE_EXCHANGE_MAX_BODY_BYTES,
  NODE_WS_MAX_FRAME_BYTES,
  NODE_WS_SUBPROTOCOL,
  NodeRelayTargets,
  type NodeRelayTargetsConfig,
  NodeTransportRoutes,
  NodeTransportTiming,
  type NodeTransportTimingConfig,
  NodeWsProxyRoutes,
} from "./node-transport.ts";
import { NodesHandlers } from "./nodes.ts";

const ORG_A = OrganizationId.make("org-a");
const ORG_B = OrganizationId.make("org-b");
const SERVICE_KEY = "sealant-super-secret-service-key-must-never-leak";

const sampleNode = (overrides: Partial<ComputeNode> = {}) =>
  new ComputeNode({
    id: overrides.id ?? "node-1",
    ownerUserId: overrides.ownerUserId ?? "alice",
    scope: overrides.scope ?? "personal",
    organizationId: overrides.organizationId === undefined ? ORG_A : overrides.organizationId,
    name: overrides.name ?? "yiannis-pc",
    status: overrides.status ?? "online",
    connected: overrides.connected ?? true,
    capabilities: new ComputeNodeCapabilities({
      os: "linux",
      arch: "x86_64",
      runtimes: ["host-vm", "docker"],
      cpuCount: 8,
      memoryBytes: 16 * 1024 * 1024 * 1024,
      diskFreeBytes: 200 * 1024 * 1024 * 1024,
      cachedImageDigests: [],
      nodeAgentVersion: "0.40.0",
    }),
    lastSeenAt: new Date("2026-12-07T00:00:00Z"),
    revokedAt: overrides.revokedAt ?? null,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-07T00:00:00Z"),
  });

describe("NodesHandlers", () => {
  const makeHarness = () => {
    const audited: Array<NewAuditEvent> = [];
    const revokedLaunches: Array<string> = [];
    const prefs = new Map<string, ComputePlacementPreference>();
    const nodes = new Map<string, ComputeNode>([
      ["node-1", sampleNode()],
      ["node-org-b", sampleNode({ id: "node-org-b", organizationId: ORG_B, name: "org-b-pc" })],
      [
        "node-bob",
        sampleNode({ id: "node-bob", ownerUserId: "bob", organizationId: ORG_A, name: "bob-pc" }),
      ],
    ]);

    const authLayer = Layer.mock(Auth, {
      getSession: (headers) => {
        const auth = headers.get("authorization");
        if (auth === "Bearer alice-person") {
          return Effect.succeed(
            Option.some({
              user: { id: "alice", email: "alice@example.com", name: "Alice" },
              expiresAt: new Date("2030-01-01T00:00:00Z"),
              credential: "device:dev-laptop" as const,
            }),
          );
        }
        if (auth === "Bearer alice-key") {
          return Effect.succeed(
            Option.some({
              user: { id: "alice", email: "alice@example.com", name: "Alice" },
              expiresAt: new Date("2030-01-01T00:00:00Z"),
              credential: "key:key-1" as const,
            }),
          );
        }
        return Effect.succeed(Option.none());
      },
    });

    const nodesLayer = Layer.succeed(SealantNodes, {
      pair: (userId, input) =>
        Effect.succeed(
          new ComputeNodePairing({
            pairingId: "pair-1",
            ownerUserId: userId,
            scope: input.scope,
            organizationId: input.organizationId ?? null,
            name: input.name,
            code: "slnt_pair_testcode",
            expiresAt: new Date("2026-12-07T01:05:00Z"),
          }),
        ),
      list: (userId, options) =>
        Effect.succeed(
          [...nodes.values()].filter(
            (node) =>
              node.ownerUserId === userId ||
              (node.scope === "organization" &&
                options?.organizationId != null &&
                node.organizationId === options.organizationId),
          ),
        ),
      get: (userId, nodeId, options) => {
        const found = nodes.get(nodeId);
        const allowed =
          found !== undefined &&
          (found.ownerUserId === userId ||
            (found.scope === "organization" &&
              options?.organizationId != null &&
              found.organizationId === options.organizationId));
        return !allowed
          ? Effect.fail(
              new SealantPlatformError({
                code: "not-found",
                status: 404,
                message: "not found",
                cause: undefined,
              }),
            )
          : Effect.succeed(found);
      },
      revoke: (userId, nodeId, options) => {
        const found = nodes.get(nodeId);
        const allowed =
          found !== undefined &&
          (found.ownerUserId === userId ||
            (found.scope === "organization" &&
              options?.organizationId != null &&
              found.organizationId === options.organizationId));
        if (!allowed) {
          return Effect.fail(
            new SealantPlatformError({
              code: "not-found",
              status: 404,
              message: "not found",
              cause: undefined,
            }),
          );
        }
        const revoked = new ComputeNode({
          ...found,
          status: "revoked",
          connected: false,
          revokedAt: new Date("2026-12-07T01:10:00Z"),
        });
        nodes.set(nodeId, revoked);
        return Effect.succeed(new RevokedComputeNode({ node: revoked, disconnected: true }));
      },
      listTunnels: () => Effect.succeed([]),
      getTunnel: () => Effect.die("unused"),
      rotateTunnelKeys: () => Effect.die("unused"),
      closeTunnel: () => Effect.die("unused"),
      grantLocalTicket: () => Effect.die("unused"),
      renewLocalTicket: () => Effect.die("unused"),
      revokeLocalTickets: (_userId, nodeId) =>
        Effect.succeed({ nodeId, revokedCount: 0, online: true }),
      sendFenceNotice: (_userId, nodeId) =>
        Effect.succeed({
          nodeId,
          online: false,
          outcome: "offline" as const,
          hasUnsavedChanges: false,
        }),
      exportPreservation: (_userId, nodeId, preservationId) =>
        Effect.succeed({ nodeId, online: false, found: false, preservationId }),
      discardPreservation: (_userId, nodeId, preservationId) =>
        Effect.succeed({ nodeId, online: false, discarded: false, preservationId }),
    });

    const placementLayer = Layer.succeed(ComputePlacementRepo, {
      forUser: (userId, deviceId) =>
        Effect.sync(() => {
          const account = prefs.get(`${userId}:`) ?? null;
          const device =
            deviceId !== undefined && deviceId !== null && deviceId !== ""
              ? (prefs.get(`${userId}:${deviceId}`) ?? null)
              : null;
          return { account, device, effective: device ?? account };
        }),
      set: (userId, deviceId, target: ComputePlacementTarget) =>
        Effect.sync(() => {
          const pref = new ComputePlacementPreference({
            target,
            updatedAt: new Date("2026-12-07T01:00:00Z"),
          });
          prefs.set(`${userId}:${deviceId ?? ""}`, pref);
          return pref;
        }),
      clear: (userId, deviceId) =>
        Effect.sync(() => {
          prefs.delete(`${userId}:${deviceId ?? ""}`);
        }),
    });

    const orgsLayer = Layer.mock(OrganizationMembersRepo, {
      roleOf: (orgId, userId) =>
        Effect.succeed(orgId === ORG_A && userId === "alice" ? ("owner" as const) : null),
      activeMembership: () =>
        Effect.succeed({
          organization: new Organization({
            id: ORG_A,
            name: "Acme",
            createdByUserId: "alice",
            createdAt: new Date("2026-01-01T00:00:00Z"),
            updatedAt: new Date("2026-01-01T00:00:00Z"),
          }),
          role: "owner" as const,
          joinedAt: new Date("2026-01-01T00:00:00Z"),
        }),
    });

    const auditLayer = Layer.mock(AuditEventsRepo, {
      record: (event) =>
        Effect.sync(() => {
          audited.push(event);
        }),
    });

    const userEventsLayer = Layer.mock(UserEvents, {
      changed: () => Effect.void,
    });
    const fencedPreservationsLayer = Layer.mock(FencedNodePreservationsRepo, {
      markNodeRevoked: (nodeId) =>
        Effect.succeed<ReadonlyArray<FencedNodePreservationRow>>(
          nodeId === "node-1"
            ? [
                {
                  id: "fnp_revoked_1",
                  organizationId: ORG_A,
                  sessionId: SessionId.make("sess_revoked_1"),
                  worktreeId: WorktreeId.make("wt_revoked_1"),
                  ownerUserId: "alice",
                  nodeId: "node-1",
                  nodeName: "yiannis-pc",
                  fencedWorkspaceId: "ws_wrong_id",
                  fencedLaunchId: "launch_revoked_1",
                  fencedRunId: null,
                  fencedEpoch: 2,
                  baseCaptureN: 5,
                  baseCaptureId: null,
                  status: "discarded",
                  preservationId: null,
                  changedFileCount: null,
                  changedFiles: null,
                  byteSize: null,
                  summary: null,
                  baseCommitSha: null,
                  exportedBranch: null,
                  createdAt: new Date("2026-12-07T00:00:00Z"),
                  updatedAt: new Date("2026-12-07T01:10:00Z"),
                  resolvedAt: new Date("2026-12-07T01:10:00Z"),
                },
              ]
            : [],
        ),
    });
    const sessionChannelTokensLayer = Layer.mock(SessionChannelTokensRepo, {
      revokeLaunch: (launchId) =>
        Effect.sync(() => {
          revokedLaunches.push(launchId);
        }),
    });

    const api = HttpApi.make("mend").add(nodesGroup).prefix("/api");
    const layer = HttpApiBuilder.layer(api).pipe(
      Layer.provide(NodesHandlers),
      Layer.provide(AuthMiddlewareLayer.pipe(Layer.provide(SessionEmbedsRepo.layerMemory))),
      Layer.provide(RemovalFenceLayer),
      Layer.provideMerge(
        Layer.mergeAll(
          authLayer,
          nodesLayer,
          placementLayer,
          orgsLayer,
          auditLayer,
          userEventsLayer,
          fencedPreservationsLayer,
          sessionChannelTokensLayer,
        ),
      ),
      Layer.provide(HttpServer.layerServices),
    );

    const web = HttpRouter.toWebHandler(layer, { disableLogger: true });
    return { web, audited, revokedLaunches };
  };

  it("pairs, lists, inspects, and revokes nodes with audit and PersonCredentialOnly enforcement", async () => {
    const { web, audited, revokedLaunches } = makeHarness();
    try {
      // Access key cannot create a pairing code
      const keyPair = await web.handler(
        new Request("http://mend.local/api/nodes/pairings", {
          method: "POST",
          headers: {
            authorization: "Bearer alice-key",
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: "yiannis-pc", scope: "personal" }),
        }),
      );
      expect(keyPair.status).toBe(403);

      // Omitting scope is refused with HTTP 400 (no silent default)
      const missingScope = await web.handler(
        new Request("http://mend.local/api/nodes/pairings", {
          method: "POST",
          headers: {
            authorization: "Bearer alice-person",
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: "yiannis-pc" }),
        }),
      );
      expect(missingScope.status).toBe(400);

      // Person credential creates a personal pairing scoped to active org
      const paired = await web.handler(
        new Request("http://mend.local/api/nodes/pairings", {
          method: "POST",
          headers: {
            authorization: "Bearer alice-person",
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: "yiannis-pc", scope: "personal" }),
        }),
      );
      expect(paired.status).toBe(200);
      expect(await paired.json()).toMatchObject({
        name: "yiannis-pc",
        scope: "personal",
        organizationId: ORG_A,
        code: "slnt_pair_testcode",
      });

      // Org owner can create an organization-scoped team pairing
      const teamPaired = await web.handler(
        new Request("http://mend.local/api/nodes/pairings", {
          method: "POST",
          headers: {
            authorization: "Bearer alice-person",
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: "team-studio", scope: "organization" }),
        }),
      );
      expect(teamPaired.status).toBe(200);
      expect(await teamPaired.json()).toMatchObject({
        name: "team-studio",
        scope: "organization",
        organizationId: ORG_A,
      });

      // Empty name rejected
      const emptyName = await web.handler(
        new Request("http://mend.local/api/nodes/pairings", {
          method: "POST",
          headers: {
            authorization: "Bearer alice-person",
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: "   ", scope: "personal" }),
        }),
      );
      expect(emptyName.status).toBe(400);

      // List & get: person credential sees all of Alice's own nodes (never Bob's)
      const listed = await web.handler(
        new Request("http://mend.local/api/nodes", {
          headers: { authorization: "Bearer alice-person" },
        }),
      );
      expect(listed.status).toBe(200);
      expect(await listed.json()).toHaveLength(2);

      // Org-A access key sees ONLY Alice's org-A node (never org-B, never Bob's)
      const keyListed = await web.handler(
        new Request("http://mend.local/api/nodes", {
          headers: { authorization: "Bearer alice-key" },
        }),
      );
      expect(keyListed.status).toBe(200);
      expect(await keyListed.json()).toEqual([expect.objectContaining({ id: "node-1" })]);

      // Org-A access key cannot inspect Alice's org-B node (404) or Bob's node (404)
      const keyOtherOrgGet = await web.handler(
        new Request("http://mend.local/api/nodes/node-org-b", {
          headers: { authorization: "Bearer alice-key" },
        }),
      );
      expect(keyOtherOrgGet.status).toBe(404);

      const bobGet = await web.handler(
        new Request("http://mend.local/api/nodes/node-bob", {
          headers: { authorization: "Bearer alice-person" },
        }),
      );
      expect(bobGet.status).toBe(404);

      const missing = await web.handler(
        new Request("http://mend.local/api/nodes/missing-node", {
          headers: { authorization: "Bearer alice-person" },
        }),
      );
      expect(missing.status).toBe(404);

      // Access key cannot revoke a node
      const keyRevoke = await web.handler(
        new Request("http://mend.local/api/nodes/node-1", {
          method: "DELETE",
          headers: { authorization: "Bearer alice-key" },
        }),
      );
      expect(keyRevoke.status).toBe(403);

      // Person credential revokes and audits `node.revoked`
      const revoked = await web.handler(
        new Request("http://mend.local/api/nodes/node-1", {
          method: "DELETE",
          headers: { authorization: "Bearer alice-person" },
        }),
      );
      expect(revoked.status).toBe(200);
      expect(await revoked.json()).toMatchObject({
        disconnected: true,
        node: { id: "node-1", status: "revoked" },
      });
      expect(audited).toContainEqual(
        expect.objectContaining({
          organizationId: ORG_A,
          actorUserId: "alice",
          action: "node.revoked",
          subjectType: "compute_node",
          subjectId: "node-1",
        }),
      );
      expect(revokedLaunches).toEqual(["launch_revoked_1"]);
      expect(revokedLaunches).not.toContain("ws_wrong_id");
    } finally {
      await web.dispose();
    }
  });

  it("saves and clears account-wide and per-device compute placement preferences and refuses access key writes", async () => {
    const { web } = makeHarness();
    try {
      // Org-scoped access keys cannot mutate account-wide or per-device placement defaults
      const keySet = await web.handler(
        new Request("http://mend.local/api/me/compute-placement", {
          method: "PUT",
          headers: {
            authorization: "Bearer alice-key",
            "content-type": "application/json",
          },
          body: JSON.stringify({ target: { kind: "server" } }),
        }),
      );
      expect(keySet.status).toBe(403);

      const keyClear = await web.handler(
        new Request("http://mend.local/api/me/compute-placement", {
          method: "DELETE",
          headers: { authorization: "Bearer alice-key" },
        }),
      );
      expect(keyClear.status).toBe(403);

      const setAccount = await web.handler(
        new Request("http://mend.local/api/me/compute-placement", {
          method: "PUT",
          headers: {
            authorization: "Bearer alice-person",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            target: { kind: "node", nodeId: "node-1", runtime: "host-vm", fallbackToServer: true },
          }),
        }),
      );
      expect(setAccount.status).toBe(200);
      expect(await setAccount.json()).toMatchObject({
        account: { target: { kind: "node", nodeId: "node-1", runtime: "host-vm" } },
        device: null,
        effective: { target: { kind: "node", nodeId: "node-1", runtime: "host-vm" } },
      });

      // Override for the calling paired device ("dev-laptop") to use server
      const setDevice = await web.handler(
        new Request("http://mend.local/api/me/compute-placement", {
          method: "PUT",
          headers: {
            authorization: "Bearer alice-person",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            deviceId: "dev-laptop",
            target: { kind: "server" },
          }),
        }),
      );
      expect(setDevice.status).toBe(200);
      expect(await setDevice.json()).toMatchObject({
        account: { target: { kind: "node", nodeId: "node-1" } },
        device: { target: { kind: "server" } },
        effective: { target: { kind: "server" } },
      });

      // Clear device override -> effective falls back to account default
      const cleared = await web.handler(
        new Request("http://mend.local/api/me/compute-placement?deviceId=dev-laptop", {
          method: "DELETE",
          headers: { authorization: "Bearer alice-person" },
        }),
      );
      expect(cleared.status).toBe(200);
      expect(await cleared.json()).toMatchObject({
        account: { target: { kind: "node", nodeId: "node-1" } },
        device: null,
        effective: { target: { kind: "node", nodeId: "node-1" } },
      });
    } finally {
      await web.dispose();
    }
  });
});

describe("NodeTransportRoutes and NodeWsProxyRoutes", () => {
  const withProxyServers = async <A>(
    run: (ctx: {
      readonly mendBaseUrl: string;
      readonly mendWsUrl: string;
      readonly mendPort: number;
      readonly seenUpstreamHeaders: Array<{
        readonly path: string;
        readonly headers: IncomingMessage["headers"];
      }>;
      readonly closeUpstreamWith: (code: number, reason: string) => void;
      readonly upstreamCloseEvents: Array<{ readonly code: number; readonly reason: string }>;
      readonly sendFromUpstream: (payload: Buffer) => void;
    }) => Promise<A>,
    options: {
      readonly timing?: Partial<NodeTransportTimingConfig>;
      readonly imageMode?: "normal" | "slow-progressing" | "header-stall" | "mid-stream-stall";
      readonly relayTargets?: Partial<NodeRelayTargetsConfig>;
    } = {},
  ): Promise<A> => {
    const seenUpstreamHeaders: Array<{
      readonly path: string;
      readonly headers: IncomingMessage["headers"];
    }> = [];
    const upstreamSockets = new Set<WebSocket>();
    const upstreamCloseEvents: Array<{ readonly code: number; readonly reason: string }> = [];
    const activeTimers = new Set<ReturnType<typeof setTimeout>>();

    // Fake Sealant HTTP + WS upstream server
    const upstreamHttp = createServer((req, res) => {
      seenUpstreamHeaders.push({ path: req.url ?? "", headers: req.headers });
      if (req.method === "POST" && req.url === "/v1/nodes/pairings/exchange") {
        let body = "";
        req.on("data", (chunk: Buffer) => {
          body += chunk.toString("utf8");
        });
        req.on("end", () => {
          const parsed: unknown = JSON.parse(body);
          const code =
            typeof parsed === "object" && parsed !== null && "code" in parsed
              ? parsed.code
              : undefined;
          if (code === "slnt_pair_good") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ nodeId: "node-1", token: "slnt_node_secret" }));
          } else {
            res.writeHead(401, { "content-type": "application/json" });
            res.end(JSON.stringify({ message: "invalid pairing code" }));
          }
        });
        return;
      }
      if (req.method === "GET" && req.url?.startsWith("/v1/nodes/images/")) {
        if (req.headers.authorization !== "Bearer slnt_node_valid") {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ message: "unauthorized" }));
          return;
        }
        const mode = options.imageMode ?? "normal";
        if (mode === "header-stall") {
          const timer = setTimeout(() => {
            activeTimers.delete(timer);
            if (!res.destroyed) {
              res.writeHead(200, { "content-type": "application/octet-stream" });
              res.end("late");
            }
          }, 5000);
          activeTimers.add(timer);
          res.on("close", () => {
            clearTimeout(timer);
            activeTimers.delete(timer);
          });
          return;
        }
        if (mode === "slow-progressing") {
          res.writeHead(200, { "content-type": "application/octet-stream" });
          let sent = 0;
          const sendNext = () => {
            if (res.destroyed) return;
            sent += 1;
            res.write(`chunk-${sent}:`);
            if (sent >= 5) {
              res.end("done");
              return;
            }
            const timer = setTimeout(() => {
              activeTimers.delete(timer);
              sendNext();
            }, 50);
            activeTimers.add(timer);
          };
          sendNext();
          return;
        }
        if (mode === "mid-stream-stall") {
          res.writeHead(200, { "content-type": "application/octet-stream" });
          res.write("first-chunk");
          // Hold open without writing more until aborted.
          const timer = setTimeout(() => {
            activeTimers.delete(timer);
            if (!res.destroyed) res.end();
          }, 5000);
          activeTimers.add(timer);
          res.on("close", () => {
            clearTimeout(timer);
            activeTimers.delete(timer);
          });
          return;
        }
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(Buffer.from("oci-payload-bytes"));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const upstreamWss = new WebSocketServer({
      noServer: true,
      maxPayload: NODE_WS_MAX_FRAME_BYTES,
      handleProtocols: (protocols) =>
        protocols.has(NODE_WS_SUBPROTOCOL) ? NODE_WS_SUBPROTOCOL : false,
    });
    upstreamHttp.on("upgrade", (req, socket, head) => {
      seenUpstreamHeaders.push({ path: req.url ?? "", headers: req.headers });
      if (
        req.url !== "/v1/nodes/connect" ||
        req.headers.authorization !== "Bearer slnt_node_valid"
      ) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
        socket.destroy();
        return;
      }
      upstreamWss.handleUpgrade(req, socket, head, (ws) => {
        upstreamSockets.add(ws);
        ws.on("close", (code, reason) => {
          upstreamSockets.delete(ws);
          upstreamCloseEvents.push({ code, reason: reason.toString("utf8") });
        });
        ws.on("message", (data, isBinary) => {
          // Echo frames back preserving binary/text type
          ws.send(data, { binary: isBinary });
        });
      });
    });

    await new Promise<void>((resolve) => upstreamHttp.listen(0, "127.0.0.1", resolve));
    const upstreamAddr = upstreamHttp.address();
    if (upstreamAddr === null || typeof upstreamAddr === "string") {
      throw new Error("upstream server failed to bind");
    }
    const upstreamBaseUrl = `http://127.0.0.1:${upstreamAddr.port}`;

    const timing: NodeTransportTimingConfig = {
      ...DEFAULT_NODE_TRANSPORT_TIMING,
      ...options.timing,
    };

    const relayTargets: NodeRelayTargetsConfig = {
      ...DEFAULT_NODE_RELAY_TARGETS,
      ...options.relayTargets,
    };

    const mendHttp = createServer();
    const serving = HttpRouter.serve(Layer.mergeAll(NodeTransportRoutes, NodeWsProxyRoutes), {
      disableLogger: true,
      disableListenLog: true,
    }).pipe(
      Layer.provide(
        Layer.succeed(SealantEnv, {
          baseUrl: upstreamBaseUrl,
          serviceKey: Option.some(Redacted.make(SERVICE_KEY)),
        }),
      ),
      Layer.provide(Layer.succeed(NodeTransportTiming, timing)),
      Layer.provide(Layer.succeed(NodeRelayTargets, relayTargets)),
      Layer.provide(
        NodeHttpServer.layer(() => mendHttp, {
          host: "127.0.0.1",
          port: 0,
          websocket: { maxPayload: NODE_WS_MAX_FRAME_BYTES },
        }),
      ),
    );

    try {
      return await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* Layer.build(serving);
            const mendAddr = mendHttp.address();
            if (mendAddr === null || typeof mendAddr === "string") {
              throw new Error("mend server failed to bind");
            }
            const mendBaseUrl = `http://127.0.0.1:${mendAddr.port}`;
            const mendWsUrl = `ws://127.0.0.1:${mendAddr.port}`;
            return yield* Effect.promise(() =>
              run({
                mendBaseUrl,
                mendWsUrl,
                mendPort: mendAddr.port,
                seenUpstreamHeaders,
                upstreamCloseEvents,
                closeUpstreamWith: (code, reason) => {
                  for (const ws of upstreamSockets) ws.close(code, reason);
                },
                sendFromUpstream: (payload) => {
                  for (const ws of upstreamSockets) {
                    if (ws.readyState === WebSocket.OPEN) ws.send(payload, { binary: true });
                  }
                },
              }),
            );
          }),
        ),
      );
    } finally {
      for (const timer of activeTimers) clearTimeout(timer);
      for (const ws of upstreamSockets) ws.terminate();
      upstreamWss.close();
      await new Promise<void>((resolve) => upstreamHttp.close(() => resolve()));
    }
  };

  it("proxies pairing exchange with 4 KiB cap and image pull with strict digest/auth checks, never forwarding serviceKey", async () => {
    await withProxyServers(async ({ mendBaseUrl, seenUpstreamHeaders }) => {
      // Oversized exchange body rejected with 413 before reaching Sealant
      const huge = await fetch(`${mendBaseUrl}/api/nodes/pairings/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "x".repeat(NODE_EXCHANGE_MAX_BODY_BYTES + 1),
      });
      expect(huge.status).toBe(413);
      expect(seenUpstreamHeaders).toHaveLength(0);

      // Valid exchange succeeds and never sends service key
      const exchanged = await fetch(`${mendBaseUrl}/api/nodes/pairings/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "slnt_pair_good" }),
      });
      expect(exchanged.status).toBe(200);
      expect(await exchanged.json()).toEqual({ nodeId: "node-1", token: "slnt_node_secret" });
      expect(seenUpstreamHeaders[0]?.headers.authorization).toBeUndefined();

      // Image proxy requires bearer auth
      const digest = `sha256:${"a".repeat(64)}`;
      const unauth = await fetch(`${mendBaseUrl}/api/nodes/images/${digest}/manifest`);
      expect(unauth.status).toBe(401);

      // Image proxy rejects invalid digest
      const badDigest = await fetch(`${mendBaseUrl}/api/nodes/images/not-a-digest/archive`, {
        headers: { authorization: "Bearer slnt_node_valid" },
      });
      expect(badDigest.status).toBe(400);

      // Valid image pull streams bytes and forwards ONLY the node bearer token
      const okArchive = await fetch(`${mendBaseUrl}/api/nodes/images/${digest}/archive`, {
        headers: { authorization: "Bearer slnt_node_valid" },
      });
      expect(okArchive.status).toBe(200);
      expect(await okArchive.text()).toBe("oci-payload-bytes");
      const lastImageHeaders = seenUpstreamHeaders.at(-1)?.headers;
      expect(lastImageHeaders?.authorization).toBe("Bearer slnt_node_valid");
      expect(JSON.stringify(lastImageHeaders)).not.toContain(SERVICE_KEY);
    });
  });

  it("proxies /api/nodes/connect binary frames bidirectionally and preserves 4001 revocation close code", async () => {
    await withProxyServers(async ({ mendWsUrl, seenUpstreamHeaders, closeUpstreamWith }) => {
      // Missing auth refused with 401 before upgrade
      const unauthStatus = await new Promise<number>((resolve) => {
        const ws = new WebSocket(`${mendWsUrl}/api/nodes/connect`, [NODE_WS_SUBPROTOCOL]);
        ws.on("unexpected-response", (_req, res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
      });
      expect(unauthStatus).toBe(401);

      // Missing subprotocol refused with 400 before upgrade
      const noProtoStatus = await new Promise<number>((resolve) => {
        const ws = new WebSocket(`${mendWsUrl}/api/nodes/connect`, {
          headers: { authorization: "Bearer slnt_node_valid" },
        });
        ws.on("unexpected-response", (_req, res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
      });
      expect(noProtoStatus).toBe(400);

      // Valid node connection relays binary frames and preserves upstream 4001 revocation close
      const ws = new WebSocket(`${mendWsUrl}/api/nodes/connect`, [NODE_WS_SUBPROTOCOL], {
        headers: { authorization: "Bearer slnt_node_valid" },
      });
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      expect(ws.protocol).toBe(NODE_WS_SUBPROTOCOL);
      expect(JSON.stringify(seenUpstreamHeaders.at(-1)?.headers)).not.toContain(SERVICE_KEY);

      const echoed = new Promise<Buffer>((resolve) => {
        ws.once("message", (data) =>
          resolve(
            Buffer.isBuffer(data)
              ? data
              : Array.isArray(data)
                ? Buffer.concat(data)
                : Buffer.from(data),
          ),
        );
      });
      ws.send(Buffer.from([0xde, 0xad, 0xbe, 0xef]));
      expect((await echoed).equals(Buffer.from([0xde, 0xad, 0xbe, 0xef]))).toBe(true);

      const closed = new Promise<{ code: number; reason: string }>((resolve) => {
        ws.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
      });
      closeUpstreamWith(4001, "node revoked");
      expect(await closed).toEqual({ code: 4001, reason: "node revoked" });
    });
  });

  it("enforces the 4 KiB cap incrementally on chunked pairing exchange requests", async () => {
    await withProxyServers(async ({ mendPort, seenUpstreamHeaders }) => {
      const status = await new Promise<number>((resolve, reject) => {
        let seenStatus: number | undefined;
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: mendPort,
            path: "/api/nodes/pairings/exchange",
            method: "POST",
            headers: {
              "content-type": "application/json",
              "transfer-encoding": "chunked",
            },
          },
          (res) => {
            seenStatus = res.statusCode ?? 0;
            res.resume();
            resolve(seenStatus);
          },
        );
        req.on("error", (err) => {
          // Server closing connection early with 413 after reading >4 KiB is valid.
          if (seenStatus !== undefined) resolve(seenStatus);
          else reject(err);
        });
        // Stream 1 KiB chunks with no Content-Length, crossing 4 KiB on the 5th chunk.
        for (let i = 0; i < 6; i++) {
          req.write("a".repeat(1024));
        }
        req.end();
      });
      expect(status).toBe(413);
      expect(seenUpstreamHeaders).toHaveLength(0);
    });
  });

  it("completes a progressing image pull longer than the header timeout and aborts header or mid-stream stalls", async () => {
    const digest = `sha256:${"b".repeat(64)}`;
    // Progressing stream: 5 chunks × 50ms = 250ms total > 120ms header timeout -> succeeds!
    await withProxyServers(
      async ({ mendBaseUrl }) => {
        const res = await fetch(`${mendBaseUrl}/api/nodes/images/${digest}/archive`, {
          headers: { authorization: "Bearer slnt_node_valid" },
        });
        expect(res.status).toBe(200);
        expect(await res.text()).toBe("chunk-1:chunk-2:chunk-3:chunk-4:chunk-5:done");
      },
      {
        imageMode: "slow-progressing",
        timing: { imageHeaderTimeoutMs: 120, imageIdleTimeoutMs: 250 },
      },
    );

    // Header stall > 100ms -> fails with 502 promptly.
    await withProxyServers(
      async ({ mendBaseUrl }) => {
        const res = await fetch(`${mendBaseUrl}/api/nodes/images/${digest}/archive`, {
          headers: { authorization: "Bearer slnt_node_valid" },
        });
        expect(res.status).toBe(502);
      },
      {
        imageMode: "header-stall",
        timing: { imageHeaderTimeoutMs: 100, imageIdleTimeoutMs: 250 },
      },
    );

    // Mid-stream stall > 120ms -> stream aborts instead of hanging forever.
    await withProxyServers(
      async ({ mendBaseUrl }) => {
        const res = await fetch(`${mendBaseUrl}/api/nodes/images/${digest}/archive`, {
          headers: { authorization: "Bearer slnt_node_valid" },
        });
        expect(res.status).toBe(200);
        await expect(res.text()).rejects.toThrow();
      },
      {
        imageMode: "mid-stream-stall",
        timing: { imageHeaderTimeoutMs: 250, imageIdleTimeoutMs: 120 },
      },
    );
  });

  it("rejects WebSocket frames over 4 MiB + 8B and closes upstream when a sleeping client misses pongs", async () => {
    await withProxyServers(
      async ({ mendWsUrl, mendPort, upstreamCloseEvents }) => {
        // 1. Frame over NODE_WS_MAX_FRAME_BYTES is rejected with 1009 (Message Too Big).
        const ws = new WebSocket(`${mendWsUrl}/api/nodes/connect`, [NODE_WS_SUBPROTOCOL], {
          headers: { authorization: "Bearer slnt_node_valid" },
        });
        await new Promise<void>((resolve, reject) => {
          ws.once("open", () => resolve());
          ws.once("error", reject);
        });
        const oversizeClosed = new Promise<number>((resolve) => {
          ws.once("close", (code) => resolve(code));
        });
        ws.send(Buffer.alloc(NODE_WS_MAX_FRAME_BYTES + 1, 0x41));
        expect(await oversizeClosed).toBe(1009);

        // 2. Sleeping/silent raw client that never answers pings: proxy closes upstream (1001)
        //    so Sealant promptly marks the node offline.
        const rawSocket = await new Promise<Duplex>((resolve, reject) => {
          const req = httpRequest({
            host: "127.0.0.1",
            port: mendPort,
            path: "/api/nodes/connect",
            headers: {
              connection: "Upgrade",
              upgrade: "websocket",
              "sec-websocket-version": "13",
              "sec-websocket-key": Buffer.from("0123456789abcdef").toString("base64"),
              "sec-websocket-protocol": NODE_WS_SUBPROTOCOL,
              authorization: "Bearer slnt_node_valid",
            },
          });
          req.on("upgrade", (_res, socket) => {
            // Drain incoming pings without sending any pong (simulating a vanished/sleeping laptop).
            socket.resume();
            resolve(socket);
          });
          req.on("response", (res) => reject(new Error(`unexpected status ${res.statusCode}`)));
          req.on("error", reject);
          req.end();
        });

        try {
          const deadline = Date.now() + 2000;
          while (
            !upstreamCloseEvents.some((e) => e.reason === "node stopped answering") &&
            Date.now() < deadline
          ) {
            await new Promise((r) => setTimeout(r, 20));
          }
          expect(upstreamCloseEvents).toContainEqual({
            code: 1001,
            reason: "node stopped answering",
          });
        } finally {
          rawSocket.destroy();
        }
      },
      {
        timing: {
          wsPingEveryMs: 40,
          wsMaxMissedPings: 2,
        },
      },
    );
  });

  it("delivers a legal 4 MiB + 8B frame and burst backpressure cleanly without tripping stall limits", async () => {
    await withProxyServers(
      async ({ mendWsUrl }) => {
        const ws = new WebSocket(`${mendWsUrl}/api/nodes/connect`, [NODE_WS_SUBPROTOCOL], {
          headers: { authorization: "Bearer slnt_node_valid" },
          maxPayload: NODE_WS_MAX_FRAME_BYTES,
        });
        await new Promise<void>((resolve, reject) => {
          ws.once("open", () => resolve());
          ws.once("error", reject);
        });
        try {
          // 1. Send an exact legal max-size frame (4 MiB + 8B) followed by a second frame:
          //    even with downstreamHighWaterBytes < 4 MiB, the proxy lets the legal frame drain.
          const maxPayload = Buffer.alloc(NODE_WS_MAX_FRAME_BYTES, 0x5a);
          const secondPayload = Buffer.from("after-max-frame");
          const received: Array<Buffer> = [];
          const bothReceived = new Promise<void>((resolve, reject) => {
            ws.on("message", (data) => {
              const buf = Buffer.isBuffer(data)
                ? data
                : Array.isArray(data)
                  ? Buffer.concat(data)
                  : Buffer.from(data);
              received.push(buf);
              if (received.length === 2) resolve();
            });
            ws.once("close", (code) =>
              reject(new Error(`closed early with ${code} after ${received.length} frames`)),
            );
          });
          ws.send(maxPayload, { binary: true });
          ws.send(secondPayload, { binary: true });
          await bothReceived;
          expect(received[0]?.byteLength).toBe(NODE_WS_MAX_FRAME_BYTES);
          expect(received[1]?.equals(secondPayload)).toBe(true);
        } finally {
          ws.close();
        }
      },
      {
        timing: {
          // Intentionally lower than a single 4 MiB + 8B frame to verify drain wait succeeds.
          downstreamHighWaterBytes: 64 * 1024,
          downstreamMaxBufferedBytes: 4 * 1024 * 1024,
          downstreamStallTimeoutMs: 5_000,
        },
      },
    );
  });

  it("relays single-box capture channel and presigned storage requests while failing closed without targets or signatures", async () => {
    const channelSeen: Array<{
      readonly method: string | undefined;
      readonly url: string | undefined;
      readonly auth: string | undefined;
      readonly body: string;
    }> = [];
    const storageSeen: Array<{
      readonly method: string | undefined;
      readonly url: string | undefined;
      readonly host: string | undefined;
      readonly checksum: string | undefined;
      readonly body: string;
    }> = [];

    const channelServer = createServer((req, res) => {
      const chunks: Array<Buffer> = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        channelSeen.push({
          method: req.method,
          url: req.url,
          auth: req.headers.authorization,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        if (req.url === "/v1/captures/204") {
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    const storageServer = createServer((req, res) => {
      const chunks: Array<Buffer> = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        storageSeen.push({
          method: req.method,
          url: req.url,
          host: req.headers.host,
          checksum:
            typeof req.headers["x-amz-checksum-sha256"] === "string"
              ? req.headers["x-amz-checksum-sha256"]
              : undefined,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end("stored-ok");
      });
    });

    await new Promise<void>((resolve) => channelServer.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => storageServer.listen(0, "127.0.0.1", resolve));
    const channelAddr = channelServer.address();
    const storageAddr = storageServer.address();
    if (
      channelAddr === null ||
      typeof channelAddr === "string" ||
      storageAddr === null ||
      typeof storageAddr === "string"
    ) {
      throw new Error("relay backend servers failed to bind");
    }

    try {
      // Unconfigured targets fail closed with 503.
      await withProxyServers(async ({ mendBaseUrl }) => {
        const unconfiguredChannel = await fetch(`${mendBaseUrl}/api/nodes/channel/v1/captures`);
        expect(unconfiguredChannel.status).toBe(503);
        const unconfiguredStorage = await fetch(
          `${mendBaseUrl}/api/nodes/storage/bucket/key?X-Amz-Signature=deadbeef`,
        );
        expect(unconfiguredStorage.status).toBe(503);
      });

      // Configured targets stream channel + presigned storage while rejecting unsigned storage.
      await withProxyServers(
        async ({ mendBaseUrl }) => {
          const ch = await fetch(
            `${mendBaseUrl}/api/nodes/channel/v1/captures/launch_1?step=init`,
            {
              method: "POST",
              headers: {
                authorization: "Bearer capture-tok",
                "content-type": "application/json",
              },
              body: JSON.stringify({ hello: "world" }),
            },
          );
          expect(ch.status).toBe(200);
          expect(await ch.json()).toEqual({ ok: true });
          expect(channelSeen[0]).toEqual({
            method: "POST",
            url: "/v1/captures/launch_1?step=init",
            auth: "Bearer capture-tok",
            body: JSON.stringify({ hello: "world" }),
          });

          const ch204 = await fetch(`${mendBaseUrl}/api/nodes/channel/v1/captures/204`, {
            method: "POST",
          });
          expect(ch204.status).toBe(204);

          const unsigned = await fetch(`${mendBaseUrl}/api/nodes/storage/captures/blob.tar.zst`, {
            method: "PUT",
            body: "nope",
          });
          expect(unsigned.status).toBe(403);

          const signed = await fetch(
            `${mendBaseUrl}/api/nodes/storage/captures/blob.tar.zst?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=abc123`,
            {
              method: "PUT",
              headers: {
                "content-type": "application/octet-stream",
                "x-amz-checksum-sha256": "abc123base64==",
              },
              body: "blob-bytes",
            },
          );
          expect(signed.status).toBe(200);
          expect(await signed.text()).toBe("stored-ok");
          expect(storageSeen[0]).toEqual({
            method: "PUT",
            url: "/captures/blob.tar.zst?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=abc123",
            host: "garage:3900",
            checksum: "abc123base64==",
            body: "blob-bytes",
          });
        },
        {
          relayTargets: {
            sessionChannelBaseUrl: `http://127.0.0.1:${channelAddr.port}`,
            storageBaseUrl: `http://127.0.0.1:${storageAddr.port}`,
            storageHostHeader: "garage:3900",
          },
        },
      );
    } finally {
      await new Promise<void>((resolve) => channelServer.close(() => resolve()));
      await new Promise<void>((resolve) => storageServer.close(() => resolve()));
    }
  });

  it("relays mend-git HTTP Upgrade and MCP headers through /api/nodes/channel/*", async () => {
    const seenMcpHeaders: Array<{
      readonly sessionId: string | undefined;
      readonly protocolVersion: string | undefined;
      readonly lastEventId: string | undefined;
    }> = [];
    const channelServer = createServer((req, res) => {
      seenMcpHeaders.push({
        sessionId:
          typeof req.headers["mcp-session-id"] === "string"
            ? req.headers["mcp-session-id"]
            : undefined,
        protocolVersion:
          typeof req.headers["mcp-protocol-version"] === "string"
            ? req.headers["mcp-protocol-version"]
            : undefined,
        lastEventId:
          typeof req.headers["last-event-id"] === "string"
            ? req.headers["last-event-id"]
            : undefined,
      });
      res.writeHead(200, {
        "content-type": "application/json",
        "mcp-session-id": "mcp-sess-1",
      });
      res.end(JSON.stringify({ ok: true }));
    });
    channelServer.on("upgrade", (req, socket) => {
      if (req.headers["x-mend-git-host"] === "deny.example") {
        socket.write(
          "HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\nx-mend-refusal: branch-protected\r\ncontent-length: 6\r\n\r\ndenied",
        );
        socket.end();
        return;
      }
      if (req.headers.upgrade?.toLowerCase() !== "mend-git") {
        socket.write("HTTP/1.1 400 Bad Request\r\ncontent-length: 0\r\n\r\n");
        socket.destroy();
        return;
      }
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: mend-git\r\n\r\n",
      );
      socket.on("data", (chunk: Buffer) => {
        socket.write(Buffer.concat([Buffer.from("git-echo:"), chunk]));
      });
      socket.on("end", () => {
        socket.end();
      });
    });

    await new Promise<void>((resolve) => channelServer.listen(0, "127.0.0.1", resolve));
    const addr = channelServer.address();
    if (addr === null || typeof addr === "string") throw new Error("channel bind failed");

    try {
      await withProxyServers(
        async ({ mendBaseUrl, mendPort }) => {
          // 1. MCP headers pass both ways
          const mcpRes = await fetch(`${mendBaseUrl}/api/nodes/channel/mcp`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "mcp-session-id": "mcp-sess-1",
              "mcp-protocol-version": "2025-03-26",
              "last-event-id": "42",
            },
            body: "{}",
          });
          expect(mcpRes.status).toBe(200);
          expect(mcpRes.headers.get("mcp-session-id")).toBe("mcp-sess-1");
          expect(seenMcpHeaders[0]).toEqual({
            sessionId: "mcp-sess-1",
            protocolVersion: "2025-03-26",
            lastEventId: "42",
          });

          // 2. HTTP Upgrade: mend-git tunnels raw bidirectional bytes
          const echoed = await new Promise<string>((resolve, reject) => {
            const req = httpRequest({
              host: "127.0.0.1",
              port: mendPort,
              path: "/api/nodes/channel/git/transport",
              method: "GET",
              headers: {
                connection: "Upgrade",
                upgrade: "mend-git",
                authorization: "Bearer git-sess-tok",
              },
            });
            req.on("upgrade", (_res, socket) => {
              socket.once("data", (chunk: Buffer) => {
                socket.end();
                resolve(chunk.toString("utf8"));
              });
              socket.write("0014git-upload-pack");
            });
            req.on("response", (res) => reject(new Error(`unexpected status ${res.statusCode}`)));
            req.on("error", reject);
            req.end();
          });
          expect(echoed).toBe("git-echo:0014git-upload-pack");

          // 3. Upstream refusal on exact /git/transport Upgrade preserves status and x-mend-refusal header
          const refusal = await new Promise<{
            status: number;
            header: string | undefined;
            body: string;
          }>((resolve, reject) => {
            const req = httpRequest({
              host: "127.0.0.1",
              port: mendPort,
              path: "/api/nodes/channel/git/transport",
              method: "GET",
              headers: {
                connection: "Upgrade",
                upgrade: "mend-git",
                "x-mend-git-host": "deny.example",
              },
            });
            req.on("response", (res) => {
              const chunks: Array<Buffer> = [];
              res.on("data", (c: Buffer) => chunks.push(c));
              res.on("end", () =>
                resolve({
                  status: res.statusCode ?? 0,
                  header:
                    typeof res.headers["x-mend-refusal"] === "string"
                      ? res.headers["x-mend-refusal"]
                      : undefined,
                  body: Buffer.concat(chunks).toString("utf8"),
                }),
              );
            });
            req.on("upgrade", () => reject(new Error("expected 403 refusal, got upgrade")));
            req.on("error", reject);
            req.end();
          });
          expect(refusal).toEqual({
            status: 403,
            header: "branch-protected",
            body: "denied",
          });

          // 4. Upgrade: mend-git on any path other than exact /api/nodes/channel/git/transport is rejected with 400
          const badUpgradeStatus = await new Promise<number>((resolve, reject) => {
            const req = httpRequest({
              host: "127.0.0.1",
              port: mendPort,
              path: "/api/nodes/channel/other",
              method: "GET",
              headers: {
                connection: "Upgrade",
                upgrade: "mend-git",
              },
            });
            req.on("response", (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            });
            req.on("upgrade", () => reject(new Error("expected 400, got upgrade")));
            req.on("error", reject);
            req.end();
          });
          expect(badUpgradeStatus).toBe(400);

          // 5. Encoded path traversal on /api/nodes/channel/* is rejected with 400
          const traversalStatus = await new Promise<number>((resolve, reject) => {
            const req = httpRequest(
              {
                host: "127.0.0.1",
                port: mendPort,
                path: "/api/nodes/channel/%2e%2e/admin",
                method: "GET",
              },
              (res) => {
                res.resume();
                resolve(res.statusCode ?? 0);
              },
            );
            req.on("error", reject);
            req.end();
          });
          expect(traversalStatus).toBe(400);
        },
        {
          relayTargets: {
            sessionChannelBaseUrl: `http://127.0.0.1:${addr.port}`,
            storageBaseUrl: null,
            storageHostHeader: null,
          },
        },
      );
    } finally {
      await new Promise<void>((resolve) => channelServer.close(() => resolve()));
    }
  });

  it("enforces streamed upload byte budget, progressing upload idle timeout, and download abort teardown on relays", async () => {
    let upstreamReceivedBytes = 0;
    let resolveDownloadAborted!: () => void;
    const downloadAbortedPromise = new Promise<void>((resolve) => {
      resolveDownloadAborted = resolve;
    });
    const storageServer = createServer((req, res) => {
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        const interval = setInterval(() => {
          if (res.destroyed) {
            clearInterval(interval);
            return;
          }
          res.write("d".repeat(16 * 1024));
        }, 15);
        req.on("close", () => {
          clearInterval(interval);
          resolveDownloadAborted();
        });
        return;
      }
      req.on("data", (c: Buffer) => {
        upstreamReceivedBytes += c.byteLength;
      });
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(`received:${upstreamReceivedBytes}`);
      });
    });

    await new Promise<void>((resolve) => storageServer.listen(0, "127.0.0.1", resolve));
    const addr = storageServer.address();
    if (addr === null || typeof addr === "string") throw new Error("storage bind failed");

    try {
      await withProxyServers(
        async ({ mendBaseUrl, mendPort }) => {
          // 1. Chunked upload exceeding maxBodyBytes (2 KiB) returns 413 cleanly.
          const oversizeStatus = await new Promise<number>((resolve, reject) => {
            let seenStatus: number | undefined;
            const req = httpRequest(
              {
                host: "127.0.0.1",
                port: mendPort,
                path: "/api/nodes/storage/bucket/big?X-Amz-Signature=sig",
                method: "PUT",
                headers: { "transfer-encoding": "chunked" },
              },
              (res) => {
                seenStatus = res.statusCode ?? 0;
                res.resume();
                resolve(seenStatus);
              },
            );
            req.on("error", (err) => {
              if (seenStatus !== undefined) resolve(seenStatus);
              else reject(err);
            });
            for (let i = 0; i < 4; i++) req.write("x".repeat(1024));
            req.end();
          });
          expect(oversizeStatus).toBe(413);

          // 2. Slow progressing upload (> imageHeaderTimeoutMs=120ms, each chunk < relayUploadIdleTimeoutMs=250ms) succeeds!
          upstreamReceivedBytes = 0;
          const slowResult = await new Promise<{ status: number; body: string }>(
            (resolve, reject) => {
              const req = httpRequest(
                {
                  host: "127.0.0.1",
                  port: mendPort,
                  path: "/api/nodes/storage/bucket/slow?X-Amz-Signature=sig",
                  method: "PUT",
                  headers: { "transfer-encoding": "chunked" },
                },
                (res) => {
                  const chunks: Array<Buffer> = [];
                  res.on("data", (c: Buffer) => chunks.push(c));
                  res.on("end", () =>
                    resolve({
                      status: res.statusCode ?? 0,
                      body: Buffer.concat(chunks).toString("utf8"),
                    }),
                  );
                },
              );
              req.on("error", reject);
              let sent = 0;
              const sendChunk = () => {
                sent += 1;
                req.write("a".repeat(200));
                if (sent >= 5) {
                  req.end();
                } else {
                  setTimeout(sendChunk, 45);
                }
              };
              sendChunk();
            },
          );
          expect(slowResult).toEqual({ status: 200, body: "received:1000" });

          // 3. Aborting a streaming download cancels the upstream response promptly.
          const ac = new AbortController();
          const dl = await fetch(
            `${mendBaseUrl}/api/nodes/storage/bucket/stream?X-Amz-Signature=sig`,
            { signal: ac.signal },
          );
          expect(dl.status).toBe(200);
          const reader = dl.body?.getReader();
          expect(reader).toBeDefined();
          await reader!.read();
          await reader!.cancel();
          ac.abort();
          const abortedWithin = await Promise.race([
            downloadAbortedPromise.then(() => true),
            new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000)),
          ]);
          expect(abortedWithin).toBe(true);
        },
        {
          timing: {
            imageHeaderTimeoutMs: 120,
            imageIdleTimeoutMs: 250,
            relayUploadIdleTimeoutMs: 250,
          },
          relayTargets: {
            sessionChannelBaseUrl: null,
            storageBaseUrl: `http://127.0.0.1:${addr.port}`,
            storageHostHeader: "garage:3900",
            maxBodyBytes: 2048,
          },
        },
      );
    } finally {
      await new Promise<void>((resolve) => storageServer.close(() => resolve()));
    }
  });
});
