import { createHash, randomBytes } from "node:crypto";

import {
  AuthMcpApprovalDecisionRequest,
  AuthMcpClientRegistration,
  AuthOrchestrationOperateScope,
  RuntimeMode,
  ProviderInteractionMode,
} from "@mend/t3-contracts";
import { ByteSize, Clock, Effect, Layer, Option, Schema } from "effect";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse as Response,
  HttpIncomingMessage,
} from "effect/http";

import { GatewayAuth } from "./auth.ts";
import { isLoopbackHost, GatewayEnvironment } from "./environment.ts";
import { Projections } from "./hub.ts";
import { callPeerTool, peerTools } from "./peer-tools.ts";

// The peer does not open a browser. It reads the authorization code from redirectTo.
const redirect = "http://127.0.0.1/t3code-peer-link";
const protocol = "2025-06-18";
const fresh = () => randomBytes(32).toString("base64url");
const registration = Schema.Struct({
  ...AuthMcpClientRegistration.fields,
  software_id: Schema.Literal("t3code-peer-link"),
});
const rpcRequest = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
  method: Schema.String,
  params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.jsonUnsafe(body, { status, headers: { "cache-control": "no-store", ...headers } });
const invalidGrant = () =>
  json(
    { error: "invalid_grant", error_description: "The link code or proof was not accepted." },
    400,
  );
const refused = () =>
  json(
    {
      _tag: "AuthMcpApprovalError",
      message: "Use a fresh Mend pairing code and the gateway's own address.",
    },
    400,
  );

interface Pending {
  readonly clientId: string;
  readonly resource: string;
  readonly challenge: string;
  readonly credential: string;
  readonly access: "read" | "organize";
  readonly label: string;
}

// Registrations, pending exchanges and transport sessions are short-lived. Only the
// resulting device grant survives a restart. Stock T3 reinitializes after a 404.
const leases = <A>(ttl: number) => {
  const entries = new Map<string, { value: A; expires: number }>();
  const issue = (value: A, now: number) => {
    const key = fresh();
    while (entries.size >= 512) {
      const oldest = entries.keys().next();
      if (oldest.done) break;
      entries.delete(oldest.value);
    }
    entries.set(key, { value, expires: now + ttl });
    return key;
  };
  const get = (key: string, now: number, consume = false) => {
    const entry = entries.get(key);
    if (!entry) return undefined;
    if (consume || entry.expires <= now) entries.delete(key);
    return entry.expires > now ? entry.value : undefined;
  };
  return { issue, get };
};

const validResource = (resource: string, host: string | undefined) => {
  const url = URL.parse(resource);
  return (
    url !== null &&
    url.host === host &&
    resource === url.origin + "/mcp" &&
    (url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname)))
  );
};

const isMode = Schema.is(RuntimeMode);
const isInteraction = Schema.is(ProviderInteractionMode);
const isRegistration = Schema.is(registration);
const isDecision = Schema.is(AuthMcpApprovalDecisionRequest);
const isRpc = Schema.is(rpcRequest);
type ForwardedChain = (
  forwardedFor: string | undefined,
  remote: string | undefined,
) => string | undefined;

export const peerRoutes = (forwardedChain: ForwardedChain) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const auth = yield* GatewayAuth;
      const { environmentId } = (yield* GatewayEnvironment).descriptor;
      const projections = yield* Projections;
      const clients = leases<string>(120_000);
      const grants = leases<Pending>(60_000);
      const sessions = leases<string>(30 * 60_000);

      const route = (path: `/${string}`) =>
        HttpRouter.add(
          "POST",
          path,
          Effect.gen(function* () {
            const req = yield* HttpServerRequest.HttpServerRequest;
            // Server-to-server only. Browser pairing and all regular bearers use the existing routes.
            if (req.headers.origin !== undefined) return Response.empty({ status: 403 });
            const now = yield* Clock.currentTimeMillis;
            const contentType = req.headers["content-type"]?.split(";")[0]?.trim();
            if (path === "/oauth/mcp/token" || path === "/oauth/mcp/revoke") {
              if (contentType !== "application/x-www-form-urlencoded") return invalidGrant();
              const form = new URLSearchParams(yield* req.text);
              if (path === "/oauth/mcp/revoke") {
                yield* auth.revokePeer(form.get("token") ?? "");
                return Response.empty({ status: 200 });
              }
              const grant = grants.get(form.get("code") ?? "", now, true);
              const verifier = form.get("code_verifier") ?? "";
              if (
                !grant ||
                form.get("grant_type") !== "authorization_code" ||
                form.get("redirect_uri") !== redirect ||
                form.get("client_id") !== grant.clientId ||
                form.get("resource") !== grant.resource ||
                !validResource(grant.resource, req.headers.host) ||
                !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) ||
                createHash("sha256").update(verifier).digest("base64url") !== grant.challenge
              )
                return invalidGrant();
              // Mend spends the code only once, after proof of possession. No general client token is issued.
              const token = yield* auth.exchange({
                credential: grant.credential,
                peerAccess: grant.access,
                scope: undefined,
                dpop: false,
                forwardedFor: forwardedChain(
                  req.headers["x-forwarded-for"],
                  Option.getOrUndefined(req.remoteAddress),
                ),
                client: {
                  label: "linked agent · " + grant.label,
                  deviceType: undefined,
                  os: undefined,
                },
              });
              return json(token);
            }
            if (contentType !== "application/json") return Response.empty({ status: 415 });
            const body = yield* req.json;
            if (path === "/oauth/mcp/register") {
              if (
                !isRegistration(body) ||
                body.redirect_uris?.length !== 1 ||
                body.redirect_uris[0] !== redirect ||
                (body.token_endpoint_auth_method !== undefined &&
                  body.token_endpoint_auth_method !== "none")
              )
                return json(
                  {
                    error: "invalid_client_metadata",
                    error_description: "Only a T3 Code peer can link here.",
                  },
                  400,
                );
              const name = body.client_name?.trim().slice(0, 48) || "T3 Code";
              return json(
                {
                  client_id: clients.issue(name, now),
                  client_name: name,
                  redirect_uris: [redirect],
                  grant_types: ["authorization_code"],
                  response_types: ["code"],
                  token_endpoint_auth_method: "none",
                },
                201,
              );
            }
            if (path === "/oauth/mcp/decision") {
              if (!isDecision(body) || body.decision._tag !== "pairing-code") return refused();
              const { authorization: a, decision } = body;
              if (
                !a.client_id ||
                a.redirect_uri !== redirect ||
                a.response_type !== "code" ||
                a.code_challenge_method !== "S256" ||
                !a.code_challenge ||
                !/^[a-zA-Z0-9_-]{43}$/.test(a.code_challenge) ||
                !a.state ||
                !a.resource ||
                !validResource(a.resource, req.headers.host)
              )
                return refused();
              const label = clients.get(a.client_id, now, true);
              if (!label) return refused();
              const code = grants.issue(
                {
                  clientId: a.client_id,
                  challenge: a.code_challenge,
                  resource: a.resource,
                  credential: decision.code,
                  access: decision.access === "read-only" ? "read" : "organize",
                  label,
                },
                now,
              );
              return json({
                redirectTo:
                  redirect + "?" + new URLSearchParams({ code, state: a.state }).toString(),
              });
            }

            const bearer = yield* auth.authenticate(req.headers.authorization, "peer");
            const [runtime, interaction, ...extra] = (req.headers["t3-mode-limit"] ?? "").split(
              "/",
            );
            if (!isMode(runtime) || !isInteraction(interaction) || extra.length > 0)
              return Response.empty({ status: 400 });
            if (!isRpc(body)) return Response.empty({ status: 400 });
            const { method, id, params } = body;
            const reply = (result: unknown, headers?: Record<string, string>) =>
              json({ jsonrpc: "2.0", id, result }, 200, headers);
            const fail = (code: number, message: string) =>
              json({ jsonrpc: "2.0", id, error: { code, message } });
            yield* auth.confirmDevice(bearer);
            if (method === "initialize") {
              if (params?.protocolVersion !== protocol)
                return fail(-32602, "Unsupported MCP protocol.");
              return reply(
                {
                  protocolVersion: protocol,
                  capabilities: { tools: {} },
                  serverInfo: { name: "mend", version: "1" },
                },
                { "mcp-session-id": sessions.issue(bearer.session.sessionId, now) },
              );
            }
            if (sessions.get(req.headers["mcp-session-id"] ?? "", now) !== bearer.session.sessionId)
              return Response.empty({ status: 404 });
            if (req.headers["mcp-protocol-version"] !== protocol)
              return Response.empty({ status: 400 });
            if (method === "notifications/initialized") return Response.empty({ status: 202 });
            const organize =
              interaction === "default" &&
              bearer.session.scopes.includes(AuthOrchestrationOperateScope);
            if (method === "tools/list") return reply({ tools: peerTools(organize) });
            if (method !== "tools/call") return fail(-32601, "Unsupported method.");
            const hub = yield* projections.hub(bearer.session);
            return yield* callPeerTool(
              hub,
              bearer.session,
              organize,
              params?.name,
              params?.arguments,
              now,
              environmentId,
            ).pipe(
              Effect.map((result) =>
                reply({ content: [{ type: "text", text: JSON.stringify(result) }] }),
              ),
              Effect.catch((error) =>
                Effect.succeed(
                  reply({
                    isError: true,
                    content: [
                      {
                        type: "text",
                        text: JSON.stringify(
                          error._tag === "OrchestratorMcpFailure"
                            ? { code: error.code, message: error.message }
                            : {
                                code: "orchestration_error",
                                message: "Mend could not complete this request.",
                              },
                        ),
                      },
                    ],
                  }),
                ),
              ),
            );
          }).pipe(
            Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(16384)),
            Effect.catch((error) => {
              switch (error._tag) {
                case "GatewayCredentialInvalid":
                case "GatewayCredentialMissing":
                  return Effect.succeed(
                    path === "/mcp" ? Response.empty({ status: 401 }) : invalidGrant(),
                  );
                case "GatewayPairingRateLimited":
                  return Effect.succeed(Response.empty({ status: 429 }));
                case "GatewayDeviceUnconfirmed":
                case "MendUnavailable":
                case "GatewayStateError":
                  return Effect.succeed(Response.empty({ status: 503 }));
                default:
                  return Effect.succeed(Response.empty({ status: 400 }));
              }
            }),
          ),
        );
      return Layer.mergeAll(
        route("/oauth/mcp/register"),
        route("/oauth/mcp/decision"),
        route("/oauth/mcp/token"),
        route("/oauth/mcp/revoke"),
        route("/mcp"),
      );
    }),
  );
