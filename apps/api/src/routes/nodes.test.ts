import { createServer, type IncomingMessage } from "node:http";

import { NodeHttpServer } from "@effect/platform-node";
import { nodesGroup } from "@mend/api-contracts";
import { Auth } from "@mend/auth";
import {
  AuditEventsRepo,
  ComputePlacementRepo,
  type NewAuditEvent,
  OrganizationMembersRepo,
  UserEvents,
} from "@mend/db";
import { OrganizationId } from "@mend/domain";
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
  NODE_EXCHANGE_MAX_BODY_BYTES,
  NODE_WS_SUBPROTOCOL,
  NodeTransportRoutes,
  NodeWsProxyRoutes,
} from "./node-transport.ts";
import { NodesHandlers } from "./nodes.ts";

const ORG_A = OrganizationId.make("org-a");
const SERVICE_KEY = "sealant-super-secret-service-key-must-never-leak";

const sampleNode = (overrides: Partial<ComputeNode> = {}) =>
  new ComputeNode({
    id: overrides.id ?? "node-1",
    ownerUserId: overrides.ownerUserId ?? "alice",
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
    const prefs = new Map<string, ComputePlacementPreference>();
    const nodes = new Map<string, ComputeNode>([["node-1", sampleNode()]]);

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
            organizationId: input.organizationId ?? null,
            name: input.name,
            code: "slnt_pair_testcode",
            expiresAt: new Date("2026-12-07T01:05:00Z"),
          }),
        ),
      list: () => Effect.succeed([...nodes.values()]),
      get: (_userId, nodeId) => {
        const found = nodes.get(nodeId);
        return found === undefined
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
      revoke: (_userId, nodeId) => {
        const found = nodes.get(nodeId);
        if (found === undefined) {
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

    const api = HttpApi.make("mend").add(nodesGroup).prefix("/api");
    const layer = HttpApiBuilder.layer(api).pipe(
      Layer.provide(NodesHandlers),
      Layer.provide(AuthMiddlewareLayer),
      Layer.provide(RemovalFenceLayer),
      Layer.provideMerge(
        Layer.mergeAll(
          authLayer,
          nodesLayer,
          placementLayer,
          orgsLayer,
          auditLayer,
          userEventsLayer,
        ),
      ),
      Layer.provide(HttpServer.layerServices),
    );

    const web = HttpRouter.toWebHandler(layer, { disableLogger: true });
    return { web, audited };
  };

  it("pairs, lists, inspects, and revokes nodes with audit and PersonCredentialOnly enforcement", async () => {
    const { web, audited } = makeHarness();
    try {
      // Access key cannot create a pairing code
      const keyPair = await web.handler(
        new Request("http://mend.local/api/nodes/pairings", {
          method: "POST",
          headers: {
            authorization: "Bearer alice-key",
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: "yiannis-pc" }),
        }),
      );
      expect(keyPair.status).toBe(403);

      // Person credential creates a pairing scoped to active org
      const paired = await web.handler(
        new Request("http://mend.local/api/nodes/pairings", {
          method: "POST",
          headers: {
            authorization: "Bearer alice-person",
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: "yiannis-pc" }),
        }),
      );
      expect(paired.status).toBe(200);
      expect(await paired.json()).toMatchObject({
        name: "yiannis-pc",
        organizationId: ORG_A,
        code: "slnt_pair_testcode",
      });

      // Empty name rejected
      const emptyName = await web.handler(
        new Request("http://mend.local/api/nodes/pairings", {
          method: "POST",
          headers: {
            authorization: "Bearer alice-person",
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: "   " }),
        }),
      );
      expect(emptyName.status).toBe(400);

      // List & get
      const listed = await web.handler(
        new Request("http://mend.local/api/nodes", {
          headers: { authorization: "Bearer alice-person" },
        }),
      );
      expect(listed.status).toBe(200);
      expect(await listed.json()).toHaveLength(1);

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
    } finally {
      await web.dispose();
    }
  });

  it("saves and clears account-wide and per-device compute placement preferences", async () => {
    const { web } = makeHarness();
    try {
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
      readonly seenUpstreamHeaders: Array<{
        readonly path: string;
        readonly headers: IncomingMessage["headers"];
      }>;
      readonly closeUpstreamWith: (code: number, reason: string) => void;
    }) => Promise<A>,
  ): Promise<A> => {
    const seenUpstreamHeaders: Array<{
      readonly path: string;
      readonly headers: IncomingMessage["headers"];
    }> = [];
    const upstreamSockets = new Set<WebSocket>();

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
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(Buffer.from("oci-payload-bytes"));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const upstreamWss = new WebSocketServer({
      noServer: true,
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
        ws.on("close", () => upstreamSockets.delete(ws));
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
      Layer.provide(NodeHttpServer.layer(() => mendHttp, { host: "127.0.0.1", port: 0 })),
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
                seenUpstreamHeaders,
                closeUpstreamWith: (code, reason) => {
                  for (const ws of upstreamSockets) ws.close(code, reason);
                },
              }),
            );
          }),
        ),
      );
    } finally {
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
});
