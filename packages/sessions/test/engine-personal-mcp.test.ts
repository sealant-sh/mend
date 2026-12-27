// A person's own MCP servers at launch (docs/adr/0024) in an executor that shares one home: what
// the agent is given, where the values go, and when they are kept back.

import type { OrganizationSentryForProject, SealedMcpServer } from "@mend/db";
import { McpServerId, type SessionId } from "@mend/domain";
import { McpServerName, McpServerUrl, Session, type McpTransport } from "@mend/domain/workbench";
import { SessionCreateActions, LaunchActions } from "@mend/sessions";
import type { CreateOptions } from "@sealant/sdk";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { mendMcpFlags } from "../src/mend-mcp/launch.ts";
import { CLAUDE_SIGN_INS_LAUNCH } from "../src/mend-mcp/sign-ins.ts";
import { makeMemoryCaptureStore } from "./capture-store-memory.ts";
import { lifecycleLayer } from "./engine/capture-fixture.ts";
import {
  isPickupExec,
  mcpServersLayerOf,
  now,
  recordingProtocolHostLayer,
  redeemPickupExec,
  setup,
  type World,
  withEngine,
} from "./engine/fixture.ts";
import { secretForms } from "./pickup-channel.ts";

const GITHUB_TOKEN = "ghp_0123456789abcdefSECRETvalue";
const FIGMA_HEADER = "Bearer figma_0123456789SECRETheader";
const TAVILY_KEY = "tvly-FAKEKEY-0123456789";
const TAVILY_URL = `https://mcp.tavily.com/mcp/?tavilyApiKey=${TAVILY_KEY}`;
const LINEAR_API_KEY = "lin_api_0123456789abcdefLINEARsecret";
const JIRA_EMAIL = "alice@acme.example";
const JIRA_API_TOKEN = "ATATT3x_0123456789abcdefJIRAsecret";
const JIRA_BASIC_AUTH = `Basic ${Buffer.from(`${JIRA_EMAIL}:${JIRA_API_TOKEN}`).toString("base64")}`;

const SENTRY_TOKEN = "sntryu_0123456789abcdefSENTRYsecret";

const sealed = (
  name: string,
  transport: McpTransport,
  secrets: Record<string, string> | null,
  fullUrl: string | null = null,
): SealedMcpServer => ({
  id: McpServerId.make(`mcp-${name}`),
  name: McpServerName.make(name),
  transport,
  sealedUrl: fullUrl === null ? null : `sealed:${fullUrl}`,
  sealedSecrets: secrets === null ? null : `sealed:${JSON.stringify(secrets)}`,
  signIn: null,
  signInResetAt: null,
});

const OWNERS_SERVERS = [
  sealed(
    "github",
    { _tag: "stdio", command: "npx", args: ["-y", "server-github"] },
    {
      GITHUB_TOKEN,
    },
  ),
  sealed(
    "figma",
    { _tag: "http", url: McpServerUrl.make("https://mcp.figma.com/mcp") },
    {
      Authorization: FIGMA_HEADER,
    },
  ),
  sealed("slack", { _tag: "sse", url: McpServerUrl.make("https://mcp.slack.com/sse") }, null),
  sealed(
    "tavily",
    { _tag: "http", url: McpServerUrl.make("https://mcp.tavily.com/mcp/?tavilyApiKey=…") },
    null,
    TAVILY_URL,
  ),
];

interface Launched {
  readonly spawned: ReadonlyArray<ReadonlyArray<string>>;
  readonly execs: ReadonlyArray<ReadonlyArray<string>>;
  readonly created: ReadonlyArray<CreateOptions>;
  /** Every file a pickup wrote, by path. */
  readonly written: ReadonlyMap<string, string>;
  readonly world: World;
  readonly sessionId: SessionId;
}

/** One launch of `harness` in a fresh executor that shares one home, by the session's owner. */
const launch = async (input: {
  readonly harness: "claude" | "codex" | "antigravity";
  readonly protocol: boolean;
  readonly onceShared?: boolean;
  readonly servers?: ReadonlyArray<SealedMcpServer>;
  readonly orgLinearToken?: string | null;
  readonly orgJira?: {
    readonly siteUrl: string;
    readonly email: string;
    readonly token: string;
  } | null;
  readonly orgSentry?: OrganizationSentryForProject | null;
}): Promise<Launched> => {
  const spawned: Array<ReadonlyArray<string>> = [];
  const execs: Array<ReadonlyArray<string>> = [];
  const created: Array<CreateOptions> = [];
  const tokenEvents: Array<string> = [];
  const written = new Map<string, string>();
  let sessionId: SessionId | null = null;
  let world: World | null = null;
  const launchOf = () => tokenEvents.findLast((event) => event.startsWith("issue:"))?.slice(6);
  await withEngine(
    (at, tmp) =>
      Effect.gen(function* () {
        world = at;
        const project = yield* setup(tmp, at);
        const sessionCreateActions = yield* SessionCreateActions;
        const launchActions = yield* LaunchActions;
        const session = yield* sessionCreateActions.provision({
          projectId: project.id,
          harness: input.harness,
          label: null,
          name: null,
          ownerUserId: "user-fixture",
          start: { kind: "base", base: null },
        });
        sessionId = session.id;
        if (input.onceShared === true) {
          const row = at.sessions.get(session.id);
          if (row === undefined) return yield* Effect.die("no session");
          at.sessions.set(session.id, new Session({ ...row, sharedControlEverAt: now() }));
        }
        if (input.protocol) {
          yield* launchActions.launchProtocol(session.id, { mode: "protocol" }, "user-fixture");
        } else {
          yield* launchActions.launch(session.id, [input.harness]);
        }
      }),
    {
      captured: makeMemoryCaptureStore(),
      tokenEvents,
      mcpServersLayer: mcpServersLayerOf(
        (accountId) =>
          Effect.succeed(accountId === "user-fixture" ? (input.servers ?? OWNERS_SERVERS) : []),
        undefined,
        () =>
          Effect.succeed(
            input.orgLinearToken === undefined || input.orgLinearToken === null
              ? null
              : `sealed:${input.orgLinearToken}`,
          ),
        () =>
          Effect.succeed(
            input.orgJira === undefined || input.orgJira === null
              ? null
              : {
                  siteUrl: input.orgJira.siteUrl,
                  email: input.orgJira.email,
                  sealedToken: `sealed:${input.orgJira.token}`,
                },
          ),
        () => Effect.succeed(input.orgSentry ?? null),
      ),
      protocolHostLayer: recordingProtocolHostLayer([], []),
      sealantLayer: lifecycleLayer(created, {
        spawned,
        execCalls: execs,
        captureOps: {
          execEffect: (argv) =>
            isPickupExec(argv) && argv[3] === "mend-write"
              ? redeemPickupExec(argv, sessionId, launchOf() ?? null).pipe(
                  Effect.map((answer) => {
                    for (const file of answer.files) {
                      written.set(file.path, Buffer.from(file.base64, "base64").toString("utf8"));
                    }
                    return { exitCode: 0, stdout: "", stderr: "" };
                  }),
                  Effect.orDie,
                )
              : undefined,
        },
      }),
    },
  );
  if (sessionId === null || world === null) throw new Error("the launch did not run");
  return { spawned, execs, created, written, world, sessionId };
};

const agentArgv = (launched: Launched, harness: string) =>
  launched.spawned.findLast((argv) => argv.includes(harness)) ?? [];

const noValueReachesThePlatform = (launched: Launched) => {
  const everything = [
    ...launched.execs.map((argv) => argv.join("\u0000")),
    ...launched.spawned.map((argv) => argv.join("\u0000")),
    ...launched.created.map((options) => JSON.stringify(options)),
  ].join("\n");
  for (const secret of [GITHUB_TOKEN, FIGMA_HEADER, TAVILY_KEY, LINEAR_API_KEY, SENTRY_TOKEN]) {
    for (const form of secretForms(new TextEncoder().encode(secret))) {
      expect(everything).not.toContain(form);
    }
  }
};

const summaryOf = (launched: Launched) => launched.world.sessions.get(launched.sessionId)?.summary;

describe("a person's own MCP servers in an executor that shares one home (docs/adr/0024)", () => {
  it("a cold Claude launch gets the owner's servers from root's directory, beside Mend's own", async () => {
    const launched = await launch({ harness: "claude", protocol: false });
    const argv = agentArgv(launched, "claude");
    const at = argv.indexOf("claude");
    expect(argv.slice(at, at + 4)).toEqual([
      "claude",
      ...mendMcpFlags("claude"),
      "--mcp-config=/run/mend/mcp/claude.json",
    ]);
    expect(JSON.parse(launched.written.get("/run/mend/mcp/claude.json") ?? "")).toEqual({
      mcpServers: {
        github: {
          type: "stdio",
          command: "npx",
          args: ["-y", "server-github"],
          env: { GITHUB_TOKEN },
        },
        figma: {
          type: "http",
          url: "https://mcp.figma.com/mcp",
          headers: { Authorization: FIGMA_HEADER },
        },
        slack: { type: "sse", url: "https://mcp.slack.com/sse" },
        tavily: { type: "http", url: TAVILY_URL },
      },
    });
    noValueReachesThePlatform(launched);
    expect(summaryOf(launched)).toContain("MCP servers · github, figma, slack, tavily");
  }, 30_000);

  it("a Codex launch gets one override a server, skips SSE, and says so", async () => {
    const launched = await launch({ harness: "codex", protocol: true });
    const argv = agentArgv(launched, "codex");
    expect(argv.filter((arg) => arg.startsWith("--config=mcp_servers."))).toEqual([
      '--config=mcp_servers.github={command="/bin/sh", args=["/run/mend/mcp/codex/github.sh"]}',
      `--config=mcp_servers.figma={url="https://mcp.figma.com/mcp", http_headers_helper="cat '/run/mend/mcp/codex/figma.headers.json'"}`,
    ]);
    expect(launched.written.get("/run/mend/mcp/codex/github.sh")).toBe(
      `export GITHUB_TOKEN='${GITHUB_TOKEN}'\nexec 'npx' '-y' 'server-github'\n`,
    );
    expect(
      JSON.parse(launched.written.get("/run/mend/mcp/codex/figma.headers.json") ?? ""),
    ).toEqual({ Authorization: FIGMA_HEADER });
    noValueReachesThePlatform(launched);
    expect(summaryOf(launched)).toContain(
      "MCP servers · github, figma · not for Codex: slack (SSE), tavily (its URL may carry a key)",
    );
  }, 30_000);

  it("records the agent's command before any MCP flag on its process row", async () => {
    for (const launched of [
      await launch({ harness: "claude", protocol: false }),
      await launch({ harness: "codex", protocol: true }),
    ]) {
      const rows = [...launched.world.processes.values()].filter(
        (process) => process.sessionId === launched.sessionId,
      );
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        expect(row.argv.some((arg) => /mcp-config|mcp_servers/.test(arg))).toBe(false);
      }
    }
  }, 60_000);

  it("keeps the owner's servers from a once-shared conversation, whose turns other people send", async () => {
    const launched = await launch({ harness: "claude", protocol: true, onceShared: true });
    const argv = agentArgv(launched, "claude");
    expect(argv.some((arg) => arg.includes("/run/mend/mcp"))).toBe(false);
    expect(argv).toContain(mendMcpFlags("claude")[0]);
    expect([...launched.written.keys()].some((file) => file.includes("/mcp/"))).toBe(false);
    expect(summaryOf(launched)).toContain(
      "MCP servers not delivered: this workspace shares one home, and the session is under shared control",
    );
  }, 30_000);

  it("puts no kept sign-in back in a home that shares one: everyone working there could use it", async () => {
    const entry = {
      serverName: "figma",
      serverUrl: "https://mcp.figma.com/mcp",
      accessToken: "figma-access-SECRET",
      refreshToken: "figma-refresh-SECRET",
      expiresAt: 1_700_000_000_000,
    };
    const [github, figma, slack] = OWNERS_SERVERS;
    if (github === undefined || figma === undefined || slack === undefined)
      throw new Error("fixture");
    const servers = [
      { ...github, signInResetAt: new Date(1) },
      {
        ...figma,
        signIn: {
          key: "figma|0123456789abcdef",
          sealed: `sealed:${JSON.stringify(entry)}`,
          expiresAt: new Date(entry.expiresAt),
        },
      },
      { ...slack, signInResetAt: new Date(1) },
    ];
    for (const protocol of [false, true]) {
      const launched = await launch({ harness: "claude", protocol, servers });
      const argv = agentArgv(launched, "claude");
      expect(argv).toContain("--mcp-config=/run/mend/mcp/claude.json");
      expect(argv).not.toContain(CLAUDE_SIGN_INS_LAUNCH);
      expect(launched.written.has("/run/mend/mcp/claude-sign-ins.json")).toBe(false);
      expect(argv.join("\u0000")).not.toContain("SECRET");
    }
  }, 60_000);

  it("writes no put-back for Claude when nothing is kept or forgotten", async () => {
    const launched = await launch({ harness: "claude", protocol: false });
    expect(agentArgv(launched, "claude")).not.toContain(CLAUDE_SIGN_INS_LAUNCH);
    expect(launched.written.has("/run/mend/mcp/claude-sign-ins.json")).toBe(false);
  }, 30_000);

  it("still gives them to a once-shared terminal: typing in the owner's terminal is 7a's exception", async () => {
    const launched = await launch({ harness: "claude", protocol: false, onceShared: true });
    expect(agentArgv(launched, "claude")).toContain("--mcp-config=/run/mend/mcp/claude.json");
  }, 30_000);

  it("delivers the organization's Linear MCP server to Claude and Codex without exposing the key on argv", async () => {
    const claudeLaunch = await launch({
      harness: "claude",
      protocol: true,
      servers: [],
      orgLinearToken: LINEAR_API_KEY,
    });
    expect(agentArgv(claudeLaunch, "claude")).toContain("--mcp-config=/run/mend/mcp/claude.json");
    expect(JSON.parse(claudeLaunch.written.get("/run/mend/mcp/claude.json") ?? "")).toEqual({
      mcpServers: {
        linear: {
          type: "http",
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: `Bearer ${LINEAR_API_KEY}` },
        },
      },
    });
    expect(summaryOf(claudeLaunch)).toContain("MCP servers · linear");
    noValueReachesThePlatform(claudeLaunch);

    const codexLaunch = await launch({
      harness: "codex",
      protocol: true,
      servers: [],
      orgLinearToken: LINEAR_API_KEY,
    });
    const codexArgv = agentArgv(codexLaunch, "codex");
    expect(
      codexArgv.some(
        (arg) => arg.includes("mcp_servers.linear=") && arg.includes("https://mcp.linear.app/mcp"),
      ),
    ).toBe(true);
    expect(
      JSON.parse(codexLaunch.written.get("/run/mend/mcp/codex/linear.headers.json") ?? ""),
    ).toEqual({
      Authorization: `Bearer ${LINEAR_API_KEY}`,
    });
    expect(summaryOf(codexLaunch)).toContain("MCP servers · linear");
    noValueReachesThePlatform(codexLaunch);
  }, 60_000);

  it("hands an Antigravity conversation the owner's servers and the organization's Linear by one file", async () => {
    const launched = await launch({
      harness: "antigravity",
      protocol: true,
      orgLinearToken: LINEAR_API_KEY,
    });
    const argv = agentArgv(launched, "agy");
    expect(argv).toContain("/run/mend/mcp/antigravity.json");
    expect(argv.slice(argv.indexOf("agy"))).toEqual(["agy", "acp", "--stdio"]);
    expect(JSON.parse(launched.written.get("/run/mend/mcp/antigravity.json") ?? "")).toEqual({
      mcpServers: {
        github: { command: "npx", args: ["-y", "server-github"], env: { GITHUB_TOKEN } },
        figma: { serverUrl: "https://mcp.figma.com/mcp", headers: { Authorization: FIGMA_HEADER } },
        tavily: { serverUrl: TAVILY_URL },
        linear: {
          serverUrl: "https://mcp.linear.app/mcp",
          headers: { Authorization: `Bearer ${LINEAR_API_KEY}` },
        },
      },
    });
    noValueReachesThePlatform(launched);
    expect(summaryOf(launched)).toContain(
      "MCP servers · github, figma, tavily, linear · not for Antigravity: slack (SSE)",
    );
  }, 30_000);

  it("lets a person's own linear MCP server override the organization's Linear connection", async () => {
    const personalLinear = sealed(
      "linear",
      { _tag: "http", url: McpServerUrl.make("https://mcp.linear.app/mcp/readonly") },
      { Authorization: "Bearer lin_api_personal_override" },
    );
    const launched = await launch({
      harness: "claude",
      protocol: true,
      servers: [personalLinear],
      orgLinearToken: LINEAR_API_KEY,
    });
    expect(JSON.parse(launched.written.get("/run/mend/mcp/claude.json") ?? "")).toEqual({
      mcpServers: {
        linear: {
          type: "http",
          url: "https://mcp.linear.app/mcp/readonly",
          headers: { Authorization: "Bearer lin_api_personal_override" },
        },
      },
    });
  }, 30_000);

  it("still delivers the organization's Linear MCP server in a once-shared conversation while withholding personal servers", async () => {
    const launched = await launch({
      harness: "claude",
      protocol: true,
      onceShared: true,
      orgLinearToken: LINEAR_API_KEY,
    });
    expect(agentArgv(launched, "claude")).toContain("--mcp-config=/run/mend/mcp/claude.json");
    expect(JSON.parse(launched.written.get("/run/mend/mcp/claude.json") ?? "")).toEqual({
      mcpServers: {
        linear: {
          type: "http",
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: `Bearer ${LINEAR_API_KEY}` },
        },
      },
    });
    expect(summaryOf(launched)).toContain("MCP servers · linear");
    expect(summaryOf(launched)).toContain(
      "MCP servers not delivered: this workspace shares one home, and the session is under shared control",
    );
    noValueReachesThePlatform(launched);
  }, 30_000);

  it("delivers the organization's Jira MCP server to Claude and Codex with Basic auth without exposing the token on argv", async () => {
    const orgJira = {
      siteUrl: "https://acme.atlassian.net",
      email: JIRA_EMAIL,
      token: JIRA_API_TOKEN,
    };
    const claudeLaunch = await launch({
      harness: "claude",
      protocol: true,
      servers: [],
      orgJira,
    });
    expect(agentArgv(claudeLaunch, "claude")).toContain("--mcp-config=/run/mend/mcp/claude.json");
    expect(JSON.parse(claudeLaunch.written.get("/run/mend/mcp/claude.json") ?? "")).toEqual({
      mcpServers: {
        jira: {
          type: "http",
          url: "https://mcp.atlassian.com/v2/mcp",
          headers: { Authorization: JIRA_BASIC_AUTH },
        },
      },
    });
    expect(summaryOf(claudeLaunch)).toContain("MCP servers · jira");
    expect(agentArgv(claudeLaunch, "claude").join("\u0000")).not.toContain(JIRA_API_TOKEN);

    const codexLaunch = await launch({
      harness: "codex",
      protocol: true,
      servers: [],
      orgJira,
    });
    const codexArgv = agentArgv(codexLaunch, "codex");
    expect(
      codexArgv.some(
        (arg) =>
          arg.includes("mcp_servers.jira=") && arg.includes("https://mcp.atlassian.com/v2/mcp"),
      ),
    ).toBe(true);
    expect(
      JSON.parse(codexLaunch.written.get("/run/mend/mcp/codex/jira.headers.json") ?? ""),
    ).toEqual({
      Authorization: JIRA_BASIC_AUTH,
    });
    expect(summaryOf(codexLaunch)).toContain("MCP servers · jira");
    expect(codexArgv.join("\u0000")).not.toContain(JIRA_API_TOKEN);
  }, 60_000);

  it("lets a person's own jira MCP server override the organization's Jira connection", async () => {
    const personalJira = sealed(
      "jira",
      { _tag: "http", url: McpServerUrl.make("https://mcp.atlassian.com/v1/mcp") },
      { Authorization: "Bearer jira_personal_override" },
    );
    const launched = await launch({
      harness: "claude",
      protocol: true,
      servers: [personalJira],
      orgJira: {
        siteUrl: "https://acme.atlassian.net",
        email: JIRA_EMAIL,
        token: JIRA_API_TOKEN,
      },
    });
    expect(JSON.parse(launched.written.get("/run/mend/mcp/claude.json") ?? "")).toEqual({
      mcpServers: {
        jira: {
          type: "http",
          url: "https://mcp.atlassian.com/v1/mcp",
          headers: { Authorization: "Bearer jira_personal_override" },
        },
      },
    });
  }, 30_000);

  const orgSentry: OrganizationSentryForProject = {
    url: "https://sentry.acme.example",
    organizationSlug: "acme",
    sealedToken: `sealed:${SENTRY_TOKEN}`,
    scopes: ["org:read", "project:read", "event:read"],
    allowAgentWrites: false,
    projectSlugs: [],
    environment: null,
  };

  it("delivers the organization's Sentry MCP server to each harness without its token on argv", async () => {
    for (const [harness, command, file] of [
      ["claude", "claude", "/run/mend/mcp/claude.json"],
      ["codex", "codex", "/run/mend/mcp/codex/sentry.sh"],
      ["antigravity", "agy", "/run/mend/mcp/antigravity.json"],
    ] as const) {
      const launched = await launch({ harness, protocol: true, servers: [], orgSentry });
      expect(agentArgv(launched, command).join(" ")).toContain(file);
      const written = launched.written.get(file) ?? "";
      expect(written).toContain(SENTRY_TOKEN);
      expect(written).toContain("https://sentry.acme.example");
      noValueReachesThePlatform(launched);
      expect(summaryOf(launched)).toContain("MCP servers · sentry");
    }
  }, 90_000);

  it("lets a person's own sentry MCP server override the organization's Sentry connection", async () => {
    const launched = await launch({
      harness: "claude",
      protocol: true,
      servers: [
        sealed(
          "sentry",
          { _tag: "http", url: McpServerUrl.make("https://mcp.sentry.dev/mcp") },
          null,
        ),
      ],
      orgSentry,
    });
    expect(JSON.parse(launched.written.get("/run/mend/mcp/claude.json") ?? "")).toEqual({
      mcpServers: { sentry: { type: "http", url: "https://mcp.sentry.dev/mcp" } },
    });
  }, 30_000);
});
