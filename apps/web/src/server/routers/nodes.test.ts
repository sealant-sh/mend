import { once } from "node:events";
import { createServer } from "node:http";

import { makePublicNetwork, PublicOrigin } from "@mend/network";
import { createTRPCClient, httpLink } from "@trpc/client";
import superjson from "superjson";
import { afterEach, describe, expect, it } from "vitest";

import { createTrpcHandler } from "../trpc-handler.ts";
import type { AppRouter } from "./index.ts";

const origin = "http://localhost:3105";
const network = makePublicNetwork(PublicOrigin.make(origin), []);
const nowIso = "2026-12-07T10:00:00.000Z";

const sampleNode = {
  id: "node_1",
  ownerUserId: "user_1",
  scope: "personal",
  organizationId: "org_1",
  name: "workstation",
  status: "online",
  connected: true,
  capabilities: {
    runtimes: ["docker"],
    os: "linux",
    arch: "amd64",
    cpuCount: 8,
    memoryBytes: 16_000_000_000,
    diskFreeBytes: 50_000_000_000,
    cachedImageDigests: [],
    nodeAgentVersion: "0.36.0",
  },
  lastSeenAt: nowIso,
  revokedAt: null,
  createdAt: nowIso,
  updatedAt: nowIso,
};

const samplePairing = {
  pairingId: "pair_1",
  ownerUserId: "user_1",
  scope: "personal",
  organizationId: "org_1",
  name: "workstation",
  code: "one-time-code",
  expiresAt: nowIso,
};

const samplePlacement = {
  account: {
    target: { kind: "node", nodeId: "node_1", fallbackToServer: true },
    updatedAt: nowIso,
  },
  device: null,
  effective: {
    target: { kind: "node", nodeId: "node_1", fallbackToServer: true },
    updatedAt: nowIso,
  },
};

const sampleRevoked = {
  node: { ...sampleNode, status: "revoked", connected: false, revokedAt: nowIso },
  disconnected: true,
};

const startApi = async (answers: ReadonlyArray<unknown>) => {
  const requests: Array<{
    readonly method: string | undefined;
    readonly path: string | undefined;
    readonly body: unknown;
  }> = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => {
      body += chunk.toString();
    });
    request.on("end", () => {
      requests.push({
        method: request.method,
        path: request.url,
        body: body === "" ? null : JSON.parse(body),
      });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(answers[requests.length - 1]));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No API address");
  return {
    apiUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error !== undefined) {
            reject(error);
            return;
          }
          resolve();
        });
        server.closeAllConnections();
      }),
  };
};

const clientFor = (apiUrl: string) => {
  const handle = createTrpcHandler({ network, apiUrl });
  return createTRPCClient<AppRouter>({
    links: [
      httpLink({
        url: `${origin}/trpc`,
        transformer: superjson,
        headers: { origin, cookie: "test-cookie=credential" },
        fetch: (url, init) =>
          handle(
            new Request(url, {
              ...(init?.method === undefined ? {} : { method: init.method }),
              ...(init?.headers === undefined ? {} : { headers: init.headers }),
              ...(init?.body === undefined ? {} : { body: init.body }),
            }),
          ),
      }),
    ],
  });
};

describe("nodes tRPC router", () => {
  let closeApi: (() => Promise<void>) | undefined;
  afterEach(async () => {
    if (closeApi !== undefined) {
      await closeApi();
      closeApi = undefined;
    }
  });

  it("proxies list, createPairing, placement read/write/clear, and revoke over the contract", async () => {
    const api = await startApi([
      [sampleNode],
      samplePairing,
      samplePlacement,
      samplePlacement,
      samplePlacement,
      sampleRevoked,
    ]);
    closeApi = api.close;
    const client = clientFor(api.apiUrl);

    const nodes = await client.nodes.list.query();
    expect(nodes).toHaveLength(1);
    expect(nodes[0]?.name).toBe("workstation");

    const paired = await client.nodes.createPairing.mutate({
      name: "workstation",
      scope: "personal",
    });
    expect(paired.code).toBe("one-time-code");

    const placement = await client.nodes.getPlacement.query({ deviceId: "web-1" });
    expect(placement.effective?.target).toEqual({
      kind: "node",
      nodeId: "node_1",
      fallbackToServer: true,
    });

    await client.nodes.setPlacement.mutate({
      target: { kind: "node", nodeId: "node_1", fallbackToServer: true },
      deviceId: "web-1",
    });

    await client.nodes.clearPlacement.mutate({ deviceId: "web-1" });

    const revoked = await client.nodes.revoke.mutate({ nodeId: "node_1" });
    expect(revoked.disconnected).toBe(true);

    expect(api.requests).toEqual([
      { method: "GET", path: "/api/nodes", body: null },
      {
        method: "POST",
        path: "/api/nodes/pairings",
        body: { name: "workstation", scope: "personal" },
      },
      { method: "GET", path: "/api/me/compute-placement?deviceId=web-1", body: null },
      {
        method: "PUT",
        path: "/api/me/compute-placement",
        body: {
          target: { kind: "node", nodeId: "node_1", fallbackToServer: true },
          deviceId: "web-1",
        },
      },
      { method: "DELETE", path: "/api/me/compute-placement?deviceId=web-1", body: null },
      { method: "DELETE", path: "/api/nodes/node_1", body: null },
    ]);
  });
});
