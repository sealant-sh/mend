import { createHash, randomBytes } from "node:crypto";

import {
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadListItem,
  Project,
} from "@mend/t3-contracts";
import { assert, it } from "@mend/test-ci/effect-vitest";
import { Effect, Schema } from "effect";
import { HttpServer } from "effect/http";

import { startFakeMend } from "./support/fake-mend.ts";
import { gatewayTestLayer, PERSON } from "./support/gateway.ts";

const redirect = "http://127.0.0.1/t3code-peer-link";
const verifier = () => randomBytes(32).toString("base64url");
const withServer = (test: (base: string) => Promise<void>) =>
  Effect.gen(function* () {
    const mend = yield* startFakeMend;
    mend.workbench.addProject("shop", "Shop");
    mend.workbench.addWaitingImport("shop", "totals");
    mend.addPairingCode("ABCDEFGH", PERSON);
    mend.addPairingCode("READONLY", PERSON);
    yield* HttpServer.addressFormattedWith((base) => Effect.promise(() => test(base))).pipe(
      Effect.provide(gatewayTestLayer(mend.url)),
    );
  });
const post = (base: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(new URL(path, base), {
    method: "POST",
    headers: {
      "content-type":
        body instanceof URLSearchParams ? "application/x-www-form-urlencoded" : "application/json",
      ...headers,
    },
    body: body instanceof URLSearchParams ? body : JSON.stringify(body),
  });
const authorize = async (base: string, read = false) => {
  const registration = await post(base, "/oauth/mcp/register", {
    client_name: "T3 Code",
    software_id: "t3code-peer-link",
    redirect_uris: [redirect],
  });
  assert.equal(registration.status, 201);
  const { client_id } = await registration.json();
  const proof = verifier();
  const resource = new URL("/mcp", base).href;
  const result = await post(base, "/oauth/mcp/decision", {
    authorization: {
      response_type: "code",
      client_id,
      redirect_uri: redirect,
      code_challenge: createHash("sha256").update(proof).digest("base64url"),
      code_challenge_method: "S256",
      state: "nonce",
      resource,
    },
    decision: {
      _tag: "pairing-code",
      access: read ? "read-only" : "full-access",
      code: read ? "READONLY" : "ABCDEFGH",
    },
  });
  assert.equal(result.status, 200);
  const url = new URL((await result.json()).redirectTo);
  assert.equal(url.searchParams.get("state"), "nonce");
  const code = url.searchParams.get("code");
  assert.isString(code);
  return (code_verifier = proof) =>
    post(
      base,
      "/oauth/mcp/token",
      new URLSearchParams({
        client_id,
        grant_type: "authorization_code",
        redirect_uri: redirect,
        resource,
        code: code ?? "",
        code_verifier,
      }),
    );
};
const connect = async (base: string, read = false) => {
  const exchange = await authorize(base, read);
  const token = await exchange();
  assert.equal(token.status, 200);
  assert.equal((await exchange()).status, 400);
  const { access_token } = await token.json();
  const headers = {
    authorization: "Bearer " + access_token,
    "t3-mode-limit": "full-access/default",
  };
  const rpc = (method: string, params: unknown, extra: Record<string, string> = {}) =>
    post(base, "/mcp", { jsonrpc: "2.0", id: 1, method, params }, { ...headers, ...extra });
  const init = await rpc("initialize", { protocolVersion: "2025-06-18" });
  assert.equal(init.status, 200);
  const session = {
    "mcp-session-id": init.headers.get("mcp-session-id") ?? "",
    "mcp-protocol-version": "2025-06-18",
  };
  assert.equal((await rpc("notifications/initialized", {}, session)).status, 202);
  const call = async (name: string, args: unknown, mode = "full-access/default") => {
    const response = await rpc(
      "tools/call",
      { name, arguments: args },
      { ...session, "t3-mode-limit": mode },
    );
    assert.equal(response.status, 200);
    const { result } = await response.json();
    return JSON.parse(result.content[0].text);
  };
  return { access_token, headers, rpc, session, call };
};

it.live("links a peer, pages the person's threads and settles and reopens an import", () =>
  withServer(async (base) => {
    const descriptor = await (await fetch(new URL("/.well-known/t3/environment", base))).json();
    assert.equal(descriptor.capabilities.mcpModeLimitHeader, true);
    assert.equal(descriptor.capabilities.linkFence, true);
    const { call } = await connect(base);
    const projects = await call("t3_project_list", {});
    Schema.decodeUnknownSync(Project)(projects.projects[0]);
    await call("t3_thread_organize", { threadId: "totals", action: "unsettle" });
    const rows = await call("t3_thread_list", { allProjects: true, settled: false });
    assert.equal(rows.total, 1);
    Schema.decodeUnknownSync(OrchestratorMcpThreadListItem)(rows.threads[0]);
    assert.equal(rows.threads[0].threadId, "totals");
    const detail = await call("t3_thread_read", { threadId: "totals" });
    Schema.decodeUnknownSync(OrchestratorMcpThreadReadResult)(detail);
    assert.equal(detail.items.at(-1).text, "The total is correct.");
    const change = (action: string) => call("t3_thread_organize", { threadId: "totals", action });
    assert.isNumber((await change("settle")).sequence);
    assert.equal((await call("t3_thread_list", { projectId: "shop", settled: true })).total, 1);
    assert.isNumber((await change("unsettle")).sequence);
    assert.isNumber((await change("archive")).sequence);
    assert.equal((await call("t3_thread_list", { allProjects: true })).total, 0);
    assert.equal((await call("t3_thread_read", { threadId: "totals" })).thread.archived, true);
    assert.isNumber((await change("unarchive")).sequence);
    assert.equal((await call("t3_thread_list", { projectId: "shop", settled: true })).total, 0);
  }),
);

it.live(
  "keeps peer grants separate, checks PKCE, read-only and plan limits, and accepts revocation",
  () =>
    withServer(async (base) => {
      const invalid = await post(base, "/oauth/mcp/register", {
        software_id: "t3code-peer-link",
        redirect_uris: ["https://elsewhere.invalid/return"],
      });
      assert.equal(invalid.status, 400);
      const exchange = await authorize(base);
      assert.equal((await exchange(verifier())).status, 400);
      assert.equal((await exchange()).status, 400);
      const writer = await connect(base);
      const spent = await authorize(base);
      assert.equal((await spent()).status, 400);
      const reader = await connect(base, true);
      const action = { threadId: "totals", action: "settle" };
      await writer.call("t3_thread_organize", { threadId: "totals", action: "unsettle" });
      assert.equal((await reader.call("t3_thread_organize", action)).code, "capability_denied");
      assert.equal(
        (await writer.call("t3_thread_organize", action, "full-access/plan")).code,
        "capability_denied",
      );
      assert.equal((await writer.call("t3_thread_send", action)).code, "invalid_request");
      assert.equal(
        (await writer.call("t3_thread_read", { threadId: "hidden" })).code,
        "thread_not_found",
      );
      assert.equal((await writer.rpc("tools/list", {}, reader.session)).status, 404);
      assert.equal(
        (await writer.rpc("tools/list", {}, { ...writer.session, "t3-mode-limit": "anything" }))
          .status,
        400,
      );
      const tools = await (await reader.rpc("tools/list", {}, reader.session)).json();
      assert.deepEqual(
        tools.result.tools.map((t: { name: string }) => t.name),
        ["t3_project_list", "t3_thread_list", "t3_thread_read"],
      );
      const auth = await fetch(new URL("/api/auth/session", base), { headers: writer.headers });
      assert.equal((await auth.json()).authenticated, false);
      assert.equal(
        (await post(base, "/oauth/mcp/revoke", new URLSearchParams({ token: writer.access_token })))
          .status,
        200,
      );
      assert.equal((await writer.rpc("tools/list", {}, writer.session)).status, 401);
      assert.equal(
        (await reader.call("t3_thread_list", { allProjects: true, settled: false })).total,
        1,
      );
    }),
);
