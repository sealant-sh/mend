import { SessionId } from "@mend/domain";
import {
  AgentHookReport,
  AgentWait,
  type HookedHarness,
  SessionProcess,
  agentWaitLine,
  currentAgentProcess,
  liveAgentsReading,
} from "@mend/domain/workbench";
import { SessionCreateActions, LaunchActions, TerminalActions } from "@mend/sessions";
import type { CreateOptions } from "@sealant/sdk";
import { Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";

import {
  CHANNEL_NOT_STARTED_HERE,
  CONTAINER_TOKEN_REFUSED,
  containerTokenRefused,
  pickupOnly,
} from "../src/channel-identity.ts";
import { CLAUDE_AGENT_HOOKS } from "../src/claude-settings.ts";
import {
  sealantLaunchLayer,
  servedSocketApis,
  setup,
  withEngine,
  type World,
} from "./engine/fixture.ts";

const report = (
  event: string,
  fields: {
    readonly harness?: HookedHarness;
    readonly tool?: string;
    readonly providerSessionId?: string | null;
  } = {},
) =>
  new AgentHookReport({
    harness: fields.harness ?? "claude",
    event,
    notificationType: null,
    tool: fields.tool ?? null,
    providerSessionId: fields.providerSessionId ?? null,
  });

const hookOf = (sessionId: SessionId) => {
  const api = servedSocketApis.get(sessionId);
  if (api === undefined) throw new Error("the session serves no channel");
  return api.agentHook;
};

const rowsOf = (world: World, sessionId: SessionId) =>
  [...world.processes.values()].filter((row) => row.sessionId === sessionId);

const agentOf = (world: World, sessionId: SessionId) =>
  currentAgentProcess(rowsOf(world, sessionId));

const lineOf = (world: World, sessionId: SessionId) =>
  agentWaitLine(liveAgentsReading(rowsOf(world, sessionId)))?.line ?? null;

const statusOf = (world: World, sessionId: SessionId) => world.sessions.get(sessionId)?.status;

const own = (
  world: World,
  sessionId: SessionId,
  event: string,
  fields: { readonly harness?: HookedHarness; readonly tool?: string } = {},
) =>
  report(event, {
    ...fields,
    providerSessionId: agentOf(world, sessionId)?.providerSessionId ?? null,
  });

const withTerminalSession = <A, E>(
  harness: HookedHarness,
  work: (
    world: World,
    sessionId: SessionId,
  ) => Effect.Effect<A, E, SessionCreateActions | LaunchActions | TerminalActions>,
  spawned: Array<ReadonlyArray<string>> = [],
) => {
  const created: Array<CreateOptions> = [];
  return withEngine(
    (world, tmp) =>
      Effect.gen(function* () {
        const project = yield* setup(tmp, world);
        const sessionCreateActions = yield* SessionCreateActions;
        const launchActions = yield* LaunchActions;
        const session = yield* sessionCreateActions.provision({
          projectId: project.id,
          harness,
          label: null,
          name: null,
          ownerUserId: "user-fixture",
          start: { kind: "base", base: null },
        });
        yield* launchActions.launch(session.id, [harness]);
        expect(agentOf(world, session.id)?.kind).toBe("agent-pty");
        return yield* work(world, session.id);
      }),
    { sealantLayer: sealantLaunchLayer(created, undefined, undefined, spawned) },
  );
};

const withClaudeSession = <A, E>(
  work: (
    world: World,
    sessionId: SessionId,
  ) => Effect.Effect<A, E, SessionCreateActions | LaunchActions | TerminalActions>,
  spawned: Array<ReadonlyArray<string>> = [],
) => withTerminalSession("claude", work, spawned);

/** `count` changes to the wait from none, alternating an ask and its answer. */
const changeWait = (world: World, sessionId: SessionId, count: number) =>
  Effect.gen(function* () {
    for (let change = 0; change < count; change++) {
      const event = change % 2 === 0 ? "PermissionRequest" : "PostToolUse";
      expect(yield* hookOf(sessionId)(own(world, sessionId, event, { tool: "Bash" }))).toBe(
        "applied",
      );
    }
  });

/** Holds every move of a wait until `parties` of them arrived: they all read the same wait. */
const holdMovesUntil = (world: World, parties: number) => {
  let arrived = 0;
  const { promise, resolve } = Promise.withResolvers<void>();
  world.beforeWaitingMove.current = () => {
    arrived += 1;
    if (arrived === parties) {
      world.beforeWaitingMove.current = null;
      resolve();
    }
    return promise;
  };
};

/** Lands `change` on the agent's row once, between the next reader and its move. */
const landBeforeNextMove = (
  world: World,
  id: string,
  change: (process: SessionProcess) => SessionProcess,
) => {
  world.beforeWaitingMove.current = () => {
    world.beforeWaitingMove.current = null;
    const process = world.processes.get(id);
    if (process !== undefined) world.processes.set(id, change(process));
    return Promise.resolve();
  };
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ANOTHER_CONVERSATION = "7d1e6f0a-2b3c-4d5e-8f90-a1b2c3d4e5f6";

describe("a terminal agent's hooks (G4)", () => {
  it("starts a terminal claude in the shared layout pinned to a session id, with Mend's hooks and nothing else", async () => {
    const spawned: Array<ReadonlyArray<string>> = [];
    const recorded = await withClaudeSession(
      (world, sessionId) => Effect.succeed(agentOf(world, sessionId)?.providerSessionId),
      spawned,
    );
    const claude = spawned.find((argv) => argv.includes("claude")) ?? [];
    const [flag, pinned, ...rest] = claude.slice(-4);
    expect(flag).toBe("--session-id");
    expect(pinned).toMatch(UUID);
    expect(rest).toEqual(["--settings", JSON.stringify({ hooks: CLAUDE_AGENT_HOOKS })]);
    expect(recorded).toBe(pinned);
  });

  it("changes nothing for a report from another claude in the same session", async () => {
    await withClaudeSession((world, sessionId) =>
      Effect.gen(function* () {
        const hook = hookOf(sessionId);
        expect(
          yield* hook(
            report("PermissionRequest", { tool: "Bash", providerSessionId: ANOTHER_CONVERSATION }),
          ),
        ).toBe("other-process");
        expect(yield* hook(report("Stop", { providerSessionId: ANOTHER_CONVERSATION }))).toBe(
          "other-process",
        );
        expect(statusOf(world, sessionId)).toBe("running");
        expect(agentOf(world, sessionId)?.waiting).toBeNull();
        expect(yield* hook(report("Stop"))).toBe("unidentified");
        expect(statusOf(world, sessionId)).toBe("running");
      }),
    );
  });

  it("names a codex by its first session start, and nothing after it", async () => {
    await withTerminalSession("codex", (world, sessionId) =>
      Effect.gen(function* () {
        const hook = hookOf(sessionId);
        const THREAD = "019a2b3c-4d5e-7f60-8a9b-0c1d2e3f4a5b";
        const codex = (event: string, providerSessionId: string) =>
          hook(report(event, { harness: "codex", providerSessionId }));
        expect(agentOf(world, sessionId)?.providerSessionId).toBeNull();
        expect(yield* codex("Stop", THREAD)).toBe("other-process");
        expect(statusOf(world, sessionId)).toBe("running");

        expect(yield* codex("SessionStart", THREAD)).toBe("ignored");
        expect(agentOf(world, sessionId)?.providerSessionId).toBe(THREAD);
        expect(yield* codex("SessionStart", ANOTHER_CONVERSATION)).toBe("other-process");
        expect(agentOf(world, sessionId)?.providerSessionId).toBe(THREAD);

        expect(yield* codex("Stop", THREAD)).toBe("applied");
        expect(statusOf(world, sessionId)).toBe("idle");
      }),
    );
  });

  it("reads waiting while claude asks, and running once the tool ran or a prompt arrived", async () => {
    await withClaudeSession((world, sessionId) =>
      Effect.gen(function* () {
        const hook = hookOf(sessionId);
        expect(statusOf(world, sessionId)).toBe("running");

        expect(yield* hook(own(world, sessionId, "PermissionRequest", { tool: "Bash" }))).toBe(
          "applied",
        );
        expect(statusOf(world, sessionId)).toBe("waiting");
        expect(lineOf(world, sessionId)).toBe("waiting · claude needs your permission to use Bash");
        expect(
          yield* hook(
            new AgentHookReport({
              harness: "claude",
              event: "Notification",
              notificationType: "permission_prompt",
              tool: null,
              providerSessionId: agentOf(world, sessionId)?.providerSessionId ?? null,
            }),
          ),
        ).toBe("unchanged");

        expect(yield* hook(own(world, sessionId, "PostToolUse", { tool: "Bash" }))).toBe("applied");
        expect(statusOf(world, sessionId)).toBe("running");
        expect(agentOf(world, sessionId)?.waiting).toBeNull();

        expect(yield* hook(own(world, sessionId, "Stop"))).toBe("applied");
        expect(statusOf(world, sessionId)).toBe("idle");
        expect(lineOf(world, sessionId)).toBe("idle · claude finished its turn");
        expect(yield* hook(own(world, sessionId, "UserPromptSubmit"))).toBe("applied");
        expect(statusOf(world, sessionId)).toBe("running");
      }),
    );
  });

  it("reads idle after a finished turn, and waiting again when claude asks next", async () => {
    await withClaudeSession((world, sessionId) =>
      Effect.gen(function* () {
        const hook = hookOf(sessionId);
        expect(yield* hook(own(world, sessionId, "Stop"))).toBe("applied");
        expect(statusOf(world, sessionId)).toBe("idle");
        expect(agentOf(world, sessionId)?.exitedAt).toBeNull();
        expect(lineOf(world, sessionId)).toBe("idle · claude finished its turn");

        expect(yield* hook(own(world, sessionId, "PermissionRequest", { tool: "Bash" }))).toBe(
          "applied",
        );
        expect(statusOf(world, sessionId)).toBe("waiting");
        expect(lineOf(world, sessionId)).toBe("waiting · claude needs your permission to use Bash");
      }),
    );
  });

  it("keeps the wait across a reconcile some other process start runs", async () => {
    await withClaudeSession((world, sessionId) =>
      Effect.gen(function* () {
        const terminalActions = yield* TerminalActions;
        yield* hookOf(sessionId)(own(world, sessionId, "PermissionRequest", { tool: "Bash" }));
        yield* terminalActions.openShell(sessionId);
        expect(statusOf(world, sessionId)).toBe("waiting");
        expect(agentOf(world, sessionId)?.waiting?.tool).toBe("Bash");
      }),
    );
  });

  it("clears the wait when the person types in the agent's terminal, not in a shell beside it", async () => {
    await withClaudeSession((world, sessionId) =>
      Effect.gen(function* () {
        const terminalActions = yield* TerminalActions;
        yield* hookOf(sessionId)(own(world, sessionId, "PermissionRequest", { tool: "Bash" }));
        const shell = yield* terminalActions.openShell(sessionId);
        expect(yield* terminalActions.personTyped(shell.id, new Date())).toBe(false);
        expect(statusOf(world, sessionId)).toBe("waiting");
        const agent = agentOf(world, sessionId);
        if (agent === null) throw new Error("no agent");
        expect(yield* terminalActions.personTyped(agent.id, new Date())).toBe(true);
        expect(statusOf(world, sessionId)).toBe("running");
        expect(agentOf(world, sessionId)?.waiting).toBeNull();
        expect(yield* terminalActions.personTyped(agent.id, new Date())).toBe(false);
      }),
    );
  });

  it("keeps a wait that opened after the key", async () => {
    await withClaudeSession((world, sessionId) =>
      Effect.gen(function* () {
        const terminalActions = yield* TerminalActions;
        yield* hookOf(sessionId)(own(world, sessionId, "PermissionRequest", { tool: "Bash" }));
        const asked = agentOf(world, sessionId);
        const wait = asked?.waiting ?? null;
        if (asked === null || wait === null) throw new Error("no wait");
        expect(
          yield* terminalActions.personTyped(asked.id, new Date(wait.since.getTime() - 1)),
        ).toBe(false);
        expect(statusOf(world, sessionId)).toBe("waiting");
        expect(agentOf(world, sessionId)?.waiting).toEqual(wait);
      }),
    );
  });

  it("keeps a finished turn idle through keys, until a prompt is submitted", async () => {
    await withClaudeSession((world, sessionId) =>
      Effect.gen(function* () {
        const terminalActions = yield* TerminalActions;
        yield* hookOf(sessionId)(own(world, sessionId, "Stop"));
        const agent = agentOf(world, sessionId);
        if (agent === null) throw new Error("no agent");
        expect(yield* terminalActions.personTyped(agent.id, new Date())).toBe(false);
        expect(statusOf(world, sessionId)).toBe("idle");
        expect(lineOf(world, sessionId)).toBe("idle · claude finished its turn");
        yield* hookOf(sessionId)(own(world, sessionId, "UserPromptSubmit"));
        expect(statusOf(world, sessionId)).toBe("running");
      }),
    );
  });

  it("brings no wait back from a report that arrives after the agent ended", async () => {
    await withClaudeSession((world, sessionId) =>
      Effect.gen(function* () {
        const launchActions = yield* LaunchActions;
        const hook = hookOf(sessionId);
        yield* hook(own(world, sessionId, "PermissionRequest", { tool: "Bash" }));
        yield* launchActions.stop(sessionId);
        const ended = agentOf(world, sessionId);
        expect(ended?.exitedAt).not.toBeNull();
        expect(ended?.waiting).toBeNull();
        const statusAfterStop = statusOf(world, sessionId);
        expect(statusAfterStop).not.toBe("waiting");

        expect(yield* hook(own(world, sessionId, "PermissionRequest", { tool: "Bash" }))).toBe(
          "no-live-agent",
        );
        expect(statusOf(world, sessionId)).toBe(statusAfterStop);
        expect(agentOf(world, sessionId)?.waiting).toBeNull();
      }),
    );
  });

  it("answers no live agent when the session's live agent is not a terminal agent of that harness", async () => {
    await withClaudeSession((world, sessionId) =>
      Effect.gen(function* () {
        const hook = hookOf(sessionId);
        expect(
          yield* hook(
            own(world, sessionId, "PermissionRequest", { harness: "codex", tool: "shell" }),
          ),
        ).toBe("no-live-agent");
        const agent = agentOf(world, sessionId);
        if (agent === null) throw new Error("no agent");
        world.processes.set(agent.id, new SessionProcess({ ...agent, kind: "agent-protocol" }));
        expect(yield* hook(own(world, sessionId, "PermissionRequest", { tool: "Bash" }))).toBe(
          "no-live-agent",
        );
        expect(statusOf(world, sessionId)).toBe("running");
        expect(agentOf(world, sessionId)?.waiting).toBeNull();
      }),
    );
  });

  it("ignores an event outside the table without touching the session", async () => {
    await withClaudeSession((world, sessionId) =>
      Effect.gen(function* () {
        expect(
          yield* hookOf(sessionId)(own(world, sessionId, "PreToolUse", { tool: "Bash" })),
        ).toBe("ignored");
        expect(statusOf(world, sessionId)).toBe("running");
      }),
    );
  });

  it("reads waiting on a PermissionRequest that follows 70 PostToolUse reports in a minute", async () => {
    await withClaudeSession((world, sessionId) =>
      Effect.gen(function* () {
        const hook = hookOf(sessionId);
        for (let sent = 0; sent < 70; sent++) {
          expect(yield* hook(own(world, sessionId, "PostToolUse", { tool: "Bash" }))).toBe(
            "unchanged",
          );
        }
        expect(yield* hook(own(world, sessionId, "PermissionRequest", { tool: "Bash" }))).toBe(
          "applied",
        );
        expect(statusOf(world, sessionId)).toBe("waiting");
        expect(lineOf(world, sessionId)).toBe("waiting · claude needs your permission to use Bash");
      }),
    );
  });

  it("refuses the 61st change a session's agent makes to its wait in a minute", async () => {
    await withClaudeSession((world, sessionId) =>
      Effect.gen(function* () {
        const hook = hookOf(sessionId);
        for (let flip = 0; flip < 30; flip++) {
          expect(yield* hook(own(world, sessionId, "PermissionRequest", { tool: "Bash" }))).toBe(
            "applied",
          );
          expect(yield* hook(own(world, sessionId, "PostToolUse", { tool: "Bash" }))).toBe(
            "applied",
          );
        }
        expect(yield* hook(own(world, sessionId, "PostToolUse", { tool: "Bash" }))).toBe(
          "unchanged",
        );
        const refused = yield* hook(own(world, sessionId, "PermissionRequest", { tool: "Bash" }));
        expect(refused).toMatchObject({ _tag: "too-many" });
        expect(typeof refused === "object" ? refused.retryAfterSeconds : 0).toBeGreaterThan(0);
        expect(statusOf(world, sessionId)).toBe("running");
        expect(agentOf(world, sessionId)?.waiting).toBeNull();
      }),
    );
  });

  it("spends one change, and writes once, for two reports that answer the same ask at once", async () => {
    await withClaudeSession((world, sessionId) =>
      Effect.gen(function* () {
        const hook = hookOf(sessionId);
        yield* changeWait(world, sessionId, 1);
        holdMovesUntil(world, 2);
        const outcomes = yield* Effect.all(
          [
            hook(own(world, sessionId, "PostToolUse", { tool: "Bash" })),
            hook(own(world, sessionId, "PostToolUse", { tool: "Bash" })),
          ],
          { concurrency: "unbounded" },
        );
        expect(outcomes.filter((outcome) => outcome === "applied")).toHaveLength(1);
        expect(outcomes.filter((outcome) => outcome === "unchanged")).toHaveLength(1);
        expect(agentOf(world, sessionId)?.waiting).toBeNull();
        yield* changeWait(world, sessionId, 58);
        expect(
          yield* hook(own(world, sessionId, "PermissionRequest", { tool: "Bash" })),
        ).toMatchObject({ _tag: "too-many" });
      }),
    );
  });

  it("spends no change and brings no wait back when the agent ends between a report's read and its move", async () => {
    await withClaudeSession((world, sessionId) =>
      Effect.gen(function* () {
        const hook = hookOf(sessionId);
        yield* changeWait(world, sessionId, 1);
        const agent = agentOf(world, sessionId);
        if (agent === null) throw new Error("no agent");
        landBeforeNextMove(
          world,
          agent.id,
          (process) =>
            new SessionProcess({ ...process, exitedAt: world.clock.now(), waiting: null }),
        );
        expect(yield* hook(own(world, sessionId, "Stop"))).toBe("no-live-agent");
        expect(agentOf(world, sessionId)?.waiting).toBeNull();

        const ended = agentOf(world, sessionId);
        if (ended === null) throw new Error("no agent");
        world.processes.set(ended.id, new SessionProcess({ ...ended, exitedAt: null }));
        yield* changeWait(world, sessionId, 59);
        expect(yield* hook(own(world, sessionId, "PostToolUse", { tool: "Bash" }))).toMatchObject({
          _tag: "too-many",
        });
      }),
    );
  });

  it("never writes back a wait a key cleared between a report's read and its move", async () => {
    await withClaudeSession((world, sessionId) =>
      Effect.gen(function* () {
        const agent = agentOf(world, sessionId);
        if (agent === null) throw new Error("no agent");
        const asked = new AgentWait({
          kind: "permission",
          tool: null,
          since: new Date(world.clock.now().getTime() - 60_000),
        });
        world.processes.set(agent.id, new SessionProcess({ ...agent, waiting: asked }));
        landBeforeNextMove(
          world,
          agent.id,
          (process) => new SessionProcess({ ...process, waiting: null }),
        );
        // Read alone, this report would name the cleared ask's tool and keep its since.
        expect(
          yield* hookOf(sessionId)(own(world, sessionId, "PermissionRequest", { tool: "Bash" })),
        ).toBe("applied");
        const after = agentOf(world, sessionId)?.waiting;
        expect(after?.tool).toBe("Bash");
        expect(after?.since.getTime()).toBeGreaterThan(asked.since.getTime());
      }),
    );
  });

  it("clears only the wait a key read, not one that replaced it at the same time", async () => {
    await withClaudeSession((world, sessionId) =>
      Effect.gen(function* () {
        const terminalActions = yield* TerminalActions;
        yield* changeWait(world, sessionId, 1);
        const agent = agentOf(world, sessionId);
        const read = agent?.waiting ?? null;
        if (agent === null || read === null) throw new Error("no wait");
        const replacement = new AgentWait({ kind: "permission", tool: "Edit", since: read.since });
        landBeforeNextMove(
          world,
          agent.id,
          (process) => new SessionProcess({ ...process, waiting: replacement }),
        );
        expect(yield* terminalActions.personTyped(agent.id, new Date())).toBe(false);
        expect(agentOf(world, sessionId)?.waiting).toEqual(replacement);
      }),
    );
  });

  it("refuses the 601st report in a minute that changes nothing, and still applies a change after it", async () => {
    await withClaudeSession((world, sessionId) =>
      Effect.gen(function* () {
        const hook = hookOf(sessionId);
        for (let sent = 0; sent < 600; sent++) {
          expect(yield* hook(own(world, sessionId, "PostToolUse", { tool: "Bash" }))).toBe(
            "unchanged",
          );
        }
        expect(yield* hook(own(world, sessionId, "PostToolUse", { tool: "Bash" }))).toMatchObject({
          _tag: "too-many",
        });
        expect(yield* hook(own(world, sessionId, "PermissionRequest", { tool: "Bash" }))).toBe(
          "applied",
        );
        expect(statusOf(world, sessionId)).toBe("waiting");
      }),
    );
  });
});

const refusalOf = <A, E>(effect: Effect.Effect<A, E>) => {
  const exit = Effect.runSync(Effect.exit(effect));
  return Exit.isFailure(exit) ? String(exit.cause) : "";
};

describe("who may report a wait over the session channel", () => {
  it("refuses the workspace's own token in a person executor, and a token whose process has not started", () => {
    const asContainer = containerTokenRefused(undefined, undefined);
    expect(
      refusalOf(asContainer.agentHook(report("PermissionRequest", { tool: "Bash" }))),
    ).toContain(CONTAINER_TOKEN_REFUSED);
    expect(refusalOf(pickupOnly(undefined).agentHook(report("Stop")))).toContain(
      CHANNEL_NOT_STARTED_HERE,
    );
  });
});
