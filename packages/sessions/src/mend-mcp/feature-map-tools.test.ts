import { ProjectSettingsRepo, SessionsRepo, WorktreesRepo } from "@mend/db";
import { ProjectId, SequenceNumber, SessionId, Sha, WorktreeId } from "@mend/domain";
import {
  emptyFeatureMap,
  FEATURE_MAP_ARCHITECTURE_TOOL,
  FEATURE_MAP_FINISH_TOOL,
  FEATURE_MAP_SAVE_TOOL,
  FeatureMap,
  Session,
  Worktree,
  type FeatureMapSnapshot,
} from "@mend/domain/workbench";
import { Effect, Layer, Schema } from "effect";
import { describe, expect, it } from "vitest";

import { SessionChannelRegistry } from "../session-channel.ts";
import { MEND_MCP_PATH } from "./caller.ts";
import { FeatureMapMcp, FeatureMapToolsLayer } from "./feature-map-tools.ts";
import { MendMcp, mendMcpServing } from "./server.ts";

const COMMIT = Sha.make("a".repeat(40));
const PROJECT_ID = ProjectId.make("p-map");
const WORKTREE_ID = WorktreeId.make("w-map");
const DISCOVERY_SESSION = SessionId.make("00000000-0000-4000-8000-000000000001");
const OTHER_SESSION = SessionId.make("00000000-0000-4000-8000-000000000099");

const McpToolResponse = Schema.Struct({
  result: Schema.optionalKey(
    Schema.Struct({
      isError: Schema.optionalKey(Schema.Boolean),
      content: Schema.optionalKey(
        Schema.Array(Schema.Struct({ text: Schema.optionalKey(Schema.String) })),
      ),
    }),
  ),
  error: Schema.optionalKey(Schema.Unknown),
});
const decodeMcpToolResponse = Schema.decodeUnknownSync(McpToolResponse);

const now = new Date("2026-12-24T00:00:00.000Z");

const makeSession = (id: SessionId) =>
  new Session({
    id,
    projectId: PROJECT_ID,
    worktreeId: WORKTREE_ID,
    harness: "codex",
    providerSessionId: null,
    label: null,
    worktree: "wt",
    branch: "mend/wt",
    baseSha: COMMIT,
    baseRef: "main",
    contextSnapshotId: null,
    referenceMounts: [],
    extraMounts: [],
    sealantRunId: null,
    sealantWorkspaceId: null,
    sealantSessionId: null,
    workspaceExpiresAt: null,
    workspaceTtlRenewedAt: null,
    workspaceTtlRenewalFailedAt: null,
    workspaceTtlRenewalError: null,
    workspaceImage: null,
    dotfiles: null,
    ownerUserId: "yiannis",
    hasTranscript: null,
    status: "running",
    summary: null,
    lastSeenSequence: SequenceNumber.make(0n),
    recordHistoryComplete: true,
    startedAt: now,
    settledAt: null,
    createdAt: now,
    updatedAt: now,
  });

const makeWorktree = () =>
  new Worktree({
    id: WORKTREE_ID,
    projectId: PROJECT_ID,
    name: "wt",
    directory: "wt",
    branch: "mend/wt",
    baseSha: COMMIT,
    baseRef: "main",
    handoff: null,
    createdAt: now,
    updatedAt: now,
  });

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

describe("FeatureMapToolsLayer (Mend MCP)", () => {
  it("streams features, architecture, and completion for the active discovery session and refuses other sessions", async () => {
    let stored: FeatureMapSnapshot = {
      revision: 1,
      map: {
        ...emptyFeatureMap,
        discovery: {
          key: "00000000-0000-4000-8000-000000000010",
          owner: "yiannis",
          branch: "main",
          harness: "codex",
          session: DISCOVERY_SESSION,
          mode: "replace",
          phase: "mapping",
        },
      },
    };

    const discoverySession = makeSession(DISCOVERY_SESSION);
    const otherSession = makeSession(OTHER_SESSION);
    const worktree = makeWorktree();
    const sessionLayer = Layer.mock(SessionsRepo)({
      byId: (id) => Effect.succeed(id === DISCOVERY_SESSION ? discoverySession : otherSession),
    });
    const worktreeLayer = Layer.mock(WorktreesRepo)({
      byId: () => Effect.succeed(worktree),
    });
    const settingsLayer = Layer.mock(ProjectSettingsRepo)({
      featureMap: () => Effect.succeed(stored),
      saveFeatureMap: (_id, next) =>
        Effect.sync(() => {
          if (next.revision !== stored.revision) return null;
          stored = { revision: stored.revision + 1, map: next.map };
          return stored.revision;
        }),
    });

    const serverLayer = mendMcpServing(FeatureMapToolsLayer).pipe(
      Layer.provide(FeatureMapMcp.layer),
      Layer.provide(Layer.mergeAll(sessionLayer, worktreeLayer, settingsLayer)),
      Layer.provide(SessionChannelRegistry.layer),
    );

    const runCall = (sessionId: SessionId, name: string, args: Record<string, unknown>) =>
      Effect.gen(function* () {
        const mcp = yield* MendMcp;
        const caller = { sessionId, accountId: "yiannis", agentProcess: null };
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
              params: { name, arguments: args },
            },
            {
              "mcp-session-id": opened.headers.get("mcp-session-id") ?? "",
              "mcp-protocol-version": "2025-06-18",
            },
          ),
          caller,
        );
        const body: unknown = yield* Effect.promise(() => answer.json());
        return decodeMcpToolResponse(body);
      });

    const saveArgs = {
      mode: "replace",
      features: [
        {
          name: "Google Ads exclusion lists",
          area: "Placement reports",
          description: "Manage, push, and retire channel exclusion lists in Google Ads.",
          evidence: {
            files: ["apps/skyflow/src/exclusion-lists.ts"],
            routes: ["/exclusions"],
            services: ["skyflow"],
            verify: "Open Exclusions and verify list statuses.",
            kind: "ui",
          },
          externalIssues: [
            {
              source: "linear",
              key: "DEV-1344",
              title: "Create exclusion list nightly",
              url: "https://linear.app/u-p/issue/DEV-1344",
              state: "Done",
            },
          ],
        },
      ],
    };

    const [unauthorized, saved, arch, finished] = await Effect.runPromise(
      Effect.gen(function* () {
        const r1 = yield* runCall(OTHER_SESSION, FEATURE_MAP_SAVE_TOOL, saveArgs);
        const r2 = yield* runCall(DISCOVERY_SESSION, FEATURE_MAP_SAVE_TOOL, saveArgs);
        const r3 = yield* runCall(DISCOVERY_SESSION, FEATURE_MAP_ARCHITECTURE_TOOL, {
          feature: "Google Ads exclusion lists",
          flows: [
            {
              id: "push",
              title: "Push exclusion list",
              entry: "/exclusions",
              steps: [
                {
                  id: "s1",
                  order: 1,
                  title: "Approve push",
                  subtitle: null,
                  file: "apps/skyflow/src/exclusion-lists.ts",
                  line: 42,
                },
              ],
            },
          ],
          stateMachines: [
            {
              id: "lifecycle",
              title: "Exclusion list lifecycle",
              resourceField: "exclusion_lists.status",
              sourceFile: "apps/skyflow/src/exclusion-lists.ts",
              states: [
                { id: "draft", label: "Draft", terminal: false },
                { id: "live", label: "Live", terminal: false },
                { id: "retired", label: "Retired", terminal: true },
              ],
              transitions: [
                {
                  from: "draft",
                  to: "live",
                  trigger: "Push to Google Ads",
                  file: "apps/skyflow/src/exclusion-lists.ts",
                  line: 88,
                },
              ],
            },
          ],
          schema: {
            engine: "Postgres",
            schemaFile: "packages/db/src/schema.ts",
            tables: [
              {
                name: "exclusion_lists",
                columns: [
                  { name: "id", type: "uuid", pk: true },
                  { name: "status", type: "text" },
                ],
              },
            ],
            queries: [
              {
                name: "listExclusionLists",
                file: "apps/skyflow/src/exclusion-lists.ts",
                line: 12,
                tables: ["exclusion_lists"],
                access: "Reads",
              },
            ],
          },
        });
        const r4 = yield* runCall(DISCOVERY_SESSION, FEATURE_MAP_FINISH_TOOL, {
          summary: "Mapped 1 feature with full architecture.",
        });
        return [r1, r2, r3, r4] as const;
      }).pipe(Effect.provide(serverLayer), Effect.scoped),
    );

    expect(unauthorized).toMatchObject({ result: { isError: true } });
    expect(saved.error).toBeUndefined();
    expect(saved.result?.isError).toBeUndefined();
    expect(arch.error).toBeUndefined();
    expect(arch.result?.isError).toBeUndefined();
    expect(finished.error).toBeUndefined();
    expect(finished.result?.isError).toBeUndefined();

    expect(Schema.is(FeatureMap)(stored.map)).toBe(true);
    expect(stored.map.discovery).toBeNull();
    expect(stored.map.features).toHaveLength(1);
    const feat = stored.map.features[0];
    expect(feat?.name).toBe("Google Ads exclusion lists");
    expect(feat?.externalIssues?.[0]?.key).toBe("DEV-1344");
    expect(feat?.architecture?.flows).toHaveLength(1);
    expect(feat?.architecture?.stateMachines).toHaveLength(1);
    expect(feat?.architecture?.schema?.tables[0]?.name).toBe("exclusion_lists");
  });
});
