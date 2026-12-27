import { UsersRepo } from "@mend/db";
import { SessionId } from "@mend/domain";
import { Effect, Layer, Schema } from "effect";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import * as Context from "effect/Context";
import { describe, expect, expectTypeOf, it } from "vitest";

import { AccessPoliciesStandardLayer } from "../access-policy-layers.ts";
import { AccessPolicies, STANDARD_ACCESS_POLICY } from "../access-policy.ts";
import type { SessionEngineLayer } from "../engine.ts";
import { ExecutorCallRelay } from "../executor/call-relay.ts";
import { Screens } from "../screen/screens.ts";
import { SessionChannelRegistry } from "../session-channel.ts";
import { asCaller, MEND_MCP_PATH } from "./caller.ts";
import { EXECUTOR_TOOLS_OFF_MESSAGE } from "./executor-tools.ts";
import { FeatureCatalogues } from "./feature-catalogues.ts";
import { FeatureInterviews } from "./feature-interviews.ts";
import { FeatureMapMcp } from "./feature-map-tools.ts";
import { ProofCaptures } from "./proof-captures.ts";
import { MendMcp, mendMcpServing } from "./server.ts";
import { SessionPages } from "./session-pages.ts";
import { MEND_TOOLKITS } from "./toolkits.ts";

class Greetings extends Context.Service<Greetings, { readonly to: (name: string) => string }>()(
  "@mend/sessions/mend-mcp/server.test/Greetings",
) {}

const GreetTool = Tool.make("greet", {
  parameters: Schema.Struct({ name: Schema.String }),
  success: Schema.String,
});
const GreetToolkit = Toolkit.make(GreetTool);
const GreetToolkitLive = McpServer.toolkit(GreetToolkit).pipe(
  Layer.provide(
    GreetToolkit.toLayer(
      Effect.gen(function* () {
        const greetings = yield* Greetings;
        return {
          greet: asCaller(({ name }, caller) =>
            Effect.succeed(`${greetings.to(name)}, from ${caller.accountId}`),
          ),
        };
      }),
    ),
  ),
);

const extended = mendMcpServing(Layer.mergeAll(MEND_TOOLKITS, GreetToolkitLive));

const post = (message: unknown, headers: Record<string, string> = {}) =>
  new Request(`http://mend.session${MEND_MCP_PATH}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(message),
  });

describe("Mend's MCP server", () => {
  it("serves a toolkit added as one more entry, with the services it needs and each request's caller", async () => {
    const answers = await Effect.runPromise(
      Effect.gen(function* () {
        const mcp = yield* MendMcp;
        const caller = {
          sessionId: SessionId.make("s-greet"),
          accountId: "maria",
          agentProcess: null,
        };
        const opened = yield* mcp.handle(
          post({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "test", version: "0" },
            },
          }),
          caller,
        );
        const session = {
          "mcp-session-id": opened.headers.get("mcp-session-id") ?? "",
          "mcp-protocol-version": "2025-06-18",
        };
        const listed = yield* mcp.handle(
          post({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, session),
          caller,
        );
        const called = yield* mcp.handle(
          post(
            {
              jsonrpc: "2.0",
              id: 3,
              method: "tools/call",
              params: { name: "greet", arguments: { name: "Anna" } },
            },
            session,
          ),
          caller,
        );
        return yield* Effect.promise(() => Promise.all([listed.json(), called.json()]));
      }).pipe(
        Effect.provide(
          extended.pipe(
            Layer.provide(Layer.mock(ProofCaptures)({})),
            Layer.provide(Layer.mock(FeatureMapMcp)({})),
            Layer.provide(Layer.mock(FeatureCatalogues)({})),
            Layer.provide(Layer.mock(FeatureInterviews)({})),
            Layer.provide(Layer.mock(ExecutorCallRelay)({})),
            Layer.provide(SessionChannelRegistry.layer),
            Layer.provide(Layer.succeed(Greetings, { to: (name) => `Hello ${name}` })),
            Layer.provide(AccessPoliciesStandardLayer),
            Layer.provide(
              Layer.succeed(SessionPages, { publish: () => Effect.die("not in this test") }),
            ),
            Layer.provide(Layer.mock(Screens)({})),
            Layer.provide(Layer.mock(UsersRepo)({})),
          ),
        ),
        Effect.scoped,
      ),
    );
    expect(answers[0]).toMatchObject({
      result: {
        tools: [
          { name: "html_render" },
          { name: "screen_look" },
          { name: "screen_act" },
          { name: "proof_screenshot" },
          { name: "proof_video_start" },
          { name: "proof_video_stop" },
          { name: "proof_run_log" },
          { name: "proof_missing" },
          ...["skills", "search", "describe", "call", "execute", "resume"].map((name) => ({
            name: `executor_${name}`,
          })),
          { name: "feature_map_reading" },
          { name: "feature_map_ask" },
          { name: "feature_map_propose_outline" },
          { name: "feature_map_save" },
          { name: "feature_map_set_architecture" },
          { name: "feature_map_set_api" },
          { name: "feature_map_set_queries" },
          { name: "feature_map_finish" },
          { name: "greet" },
        ],
      },
    });
    expect(answers[1]).toMatchObject({
      result: { content: [{ type: "text", text: "Hello Anna, from maria" }] },
    });
  });

  it("refuses an Executor tool when the session's worktree policy turns Executor tools off", async () => {
    const relayed: Array<{ readonly sessionId: string; readonly tool: string }> = [];
    const allowed = new Set(["s-allowed"]);
    const call = (sessionId: string) =>
      Effect.gen(function* () {
        const mcp = yield* MendMcp;
        const caller = {
          sessionId: SessionId.make(sessionId),
          accountId: "maria",
          agentProcess: null,
        };
        const opened = yield* mcp.handle(
          post({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "test", version: "0" },
            },
          }),
          caller,
        );
        const answer = yield* mcp.handle(
          post(
            {
              jsonrpc: "2.0",
              id: 2,
              method: "tools/call",
              params: { name: "executor_search", arguments: { query: "linear issues" } },
            },
            {
              "mcp-session-id": opened.headers.get("mcp-session-id") ?? "",
              "mcp-protocol-version": "2025-06-18",
            },
          ),
          caller,
        );
        return yield* Effect.promise(() => answer.json());
      });
    const [refused, served] = await Effect.runPromise(
      Effect.all([call("s-restricted"), call("s-allowed")]).pipe(
        Effect.provide(
          mendMcpServing(MEND_TOOLKITS).pipe(
            Layer.provide(Layer.mock(ProofCaptures)({})),
            Layer.provide(Layer.mock(FeatureMapMcp)({})),
            Layer.provide(Layer.mock(FeatureCatalogues)({})),
            Layer.provide(Layer.mock(FeatureInterviews)({})),
            Layer.provide(
              Layer.mock(ExecutorCallRelay)({
                relay: (caller, tool) =>
                  Effect.sync(() => {
                    relayed.push({ sessionId: caller.sessionId, tool });
                    return new McpSchema.CallToolResult({
                      content: [{ type: "text", text: "found" }],
                    });
                  }),
              }),
            ),
            Layer.provide(SessionChannelRegistry.layer),
            Layer.provide(
              Layer.succeed(SessionPages, { publish: () => Effect.die("not in this test") }),
            ),
            Layer.provide(Layer.mock(Screens)({})),
            Layer.provide(Layer.mock(UsersRepo)({})),
            Layer.provide(
              Layer.succeed(AccessPolicies, {
                forSession: (sessionId) =>
                  Effect.succeed({
                    ...STANDARD_ACCESS_POLICY,
                    allowExecutorTools: allowed.has(sessionId),
                  }),
              }),
            ),
          ),
        ),
        Effect.scoped,
      ),
    );
    expect(refused).toMatchObject({
      result: {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ message: EXECUTOR_TOOLS_OFF_MESSAGE }) }],
      },
    });
    expect(served).toMatchObject({ result: { content: [{ type: "text", text: "found" }] } });
    expect(relayed).toEqual([{ sessionId: "s-allowed", tool: "search" }]);
  });

  it("needs what its toolkits need, and the engine does not need it, so a toolkit may need the engine", () => {
    expectTypeOf<Layer.Services<typeof extended>>().toEqualTypeOf<
      | SessionChannelRegistry
      | SessionPages
      | Screens
      | UsersRepo
      | ProofCaptures
      | ExecutorCallRelay
      | AccessPolicies
      | FeatureMapMcp
      | FeatureCatalogues
      | FeatureInterviews
      | Greetings
    >();
    expectTypeOf<Extract<Layer.Services<typeof SessionEngineLayer>, MendMcp>>().toBeNever();
  });
});
