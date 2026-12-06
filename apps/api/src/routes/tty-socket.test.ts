import { createServer } from "node:http";

import { NodeHttpServer } from "@effect/platform-node";
import {
  SessionControlEventsRepo,
  SessionsRepo,
  UpgradeTicketsRepo,
  makeUpgradeTicketsMemory,
} from "@mend/db";
import { SealantWorkspaceId, SessionProcessId } from "@mend/domain";
import { SessionProcess } from "@mend/domain/workbench";
import {
  SealantPlatformError,
  SealantPrincipal,
  currentSealantRequestPriority,
  type SealantProcessesShape,
} from "@mend/sealant";
import { sealantPlatformMock } from "@mend/sealant/test-client";
import { WorkspaceCaller, LaunchActions, TerminalActions } from "@mend/sessions";
import { it } from "@mend/test-ci/effect-vitest";
import { type SessionOutputChunk, SessionAttachError } from "@sealant/sdk/effect";
import { type Cause, Deferred, Effect, Layer, Option, Queue, type Scope, Stream } from "effect";
import { HttpRouter } from "effect/http";
import { describe, expect } from "vitest";

import {
  CAROL_SESSION_IN_SHARED_A,
  CAROL_SHELL_IN_SHARED_A,
  createTenancyWorld,
  type HarnessUser,
} from "../../test/support/tenancy-harness.ts";
import { ProjectAccess } from "../access.ts";
import { Budgets, DEFAULT_BUDGET_LIMITS, makeBudgets } from "../budgets.ts";
import { ConnectionRegistry, makeConnectionRegistry } from "../connections.ts";
import { SessionSteering } from "../session-steering.ts";
import { TtyRoutes } from "./tty.ts";
import { scopeOf, UrlBearers } from "./upgrade-tickets.ts";

type Attached = Effect.Success<ReturnType<SealantProcessesShape["attachSession"]>>;
const BANNER = new Uint8Array([0x1b, 0x5b, 0x33, 0x32, 0x6d, 0x00, 0xff]);
const LIVE_OUTPUT = new Uint8Array([0x72, 0x65, 0x61, 0x64, 0x79, 0x0d, 0x0a, 0x80]);
const INPUT = new Uint8Array([0x6c, 0x73, 0x0d, 0x00, 0xff]);

/**
 * The platform's session as its attach socket carries it (`Sessions.attach`): a journal of output
 * records numbered from `first`, each attachment replaying from the sequence it asked for and then
 * following, input and resizes recorded, and the session's end ending every attachment's output.
 */
const makeJournal = (first: bigint) => {
  const records: Array<{ readonly sequence: bigint; readonly data: Uint8Array }> = [
    { sequence: first, data: BANNER },
  ];
  const followers = new Set<Queue.Queue<SessionOutputChunk, SessionAttachError | Cause.Done>>();
  const closed = Effect.runSync(Deferred.make<void>());
  const written = Effect.runSync(Deferred.make<void>());
  const inputs: Array<string | Uint8Array> = [];
  const resizes: Array<readonly [number, number]> = [];
  let ended = false;
  let closeCount = 0;
  const attach = (from: bigint): Effect.Effect<Attached, never, Scope.Scope> =>
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<SessionOutputChunk, SessionAttachError | Cause.Done>();
      for (const record of records) if (record.sequence >= from) yield* Queue.offer(queue, record);
      if (ended) yield* Queue.end(queue);
      followers.add(queue);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          followers.delete(queue);
          closeCount++;
          Effect.runSync(Deferred.succeed(closed, undefined));
        }),
      );
      return {
        sessionId: "platform-session",
        replayTarget: Effect.succeed(Option.none()),
        output: Stream.fromQueue(queue),
        write: (data) =>
          Effect.sync(() => {
            inputs.push(typeof data === "string" ? data : Uint8Array.from(data));
          }),
        resize: (cols, rows) =>
          Effect.sync(() => {
            resizes.push([cols, rows]);
            Effect.runSync(Deferred.succeed(written, undefined));
          }),
        signal: () => Effect.void,
        exit: Effect.never,
      };
    });
  /** One more record, the sequence after the last. */
  const output = (data: Uint8Array) => {
    const sequence = (records.at(-1)?.sequence ?? first - 1n) + 1n;
    const record = { sequence, data };
    records.push(record);
    for (const queue of followers) Effect.runSync(Queue.offer(queue, record));
  };
  const end = () => {
    ended = true;
    for (const queue of followers) Effect.runSync(Queue.end(queue));
  };
  /** The platform's socket kept being cut: every attachment's output fails. */
  const cut = () => {
    const error = new SessionAttachError({ sessionId: "platform-session", message: "cut" });
    for (const queue of followers) Effect.runSync(Queue.fail(queue, error));
  };
  return {
    attach,
    output,
    end,
    cut,
    inputs,
    resizes,
    closed,
    written,
    closeCount: () => closeCount,
  };
};
const wait = <A>(signal: Deferred.Deferred<A>) =>
  Effect.runPromise(Deferred.await(signal).pipe(Effect.timeout("3 seconds")));

const CAROL_AGENT_IN_SHARED_A = SessionProcessId.make("process-shared-a-carol-agent");
const carolAgent = new SessionProcess({
  id: CAROL_AGENT_IN_SHARED_A,
  sessionId: CAROL_SESSION_IN_SHARED_A,
  sealantWorkspaceId: SealantWorkspaceId.make("workspace-shared-a"),
  sealantSessionId: "platform-process-shared-a-carol-agent",
  sealantRunId: null,
  launchCorrelationId: null,
  serviceId: null,
  attemptOrdinal: null,
  kind: "agent-pty",
  harness: "claude",
  providerSessionId: null,
  protocolOptions: null,
  label: "claude",
  argv: ["claude"],
  status: "running",
  exitCode: null,
  workspacePort: null,
  protocol: "tcp",
  hostPort: null,
  createdAt: new Date("2026-10-19T09:00:00.000Z"),
  exitedAt: null,
  updatedAt: new Date("2026-10-19T09:00:00.000Z"),
});

/** Carol's agent after it ended: its session idles on her open shell (SLNT-1445). */
const CAROL_ENDED_AGENT_IN_SHARED_A = SessionProcessId.make("process-shared-a-carol-ended-agent");
const carolEndedAgent = new SessionProcess({
  ...carolAgent,
  id: CAROL_ENDED_AGENT_IN_SHARED_A,
  sealantSessionId: "platform-process-shared-a-carol-ended-agent",
  status: "exited",
  exitCode: 0,
  exitedAt: new Date("2026-10-19T09:30:00.000Z"),
  updatedAt: new Date("2026-10-19T09:30:00.000Z"),
});

/** What one client saw on its socket, in order: cursor and end frames as text, output as bytes. */
type Seen = { readonly text: string } | { readonly bytes: Uint8Array };

const startServer = Effect.fn(function* (
  address: "process" | "session",
  privateProject: boolean,
  process: SessionProcessId = CAROL_SHELL_IN_SHARED_A,
  clears = true,
  platformOptions: {
    /** The banner's journal sequence: the first record the fake session holds. */
    readonly first?: bigint;
    /** The platform refuses the attach, and the session read says why. */
    readonly refusedAs?: SealantPlatformError;
  } = {},
) {
  const world = yield* Effect.promise(() =>
    createTenancyWorld(
      [],
      process === CAROL_AGENT_IN_SHARED_A
        ? [carolAgent]
        : process === CAROL_ENDED_AGENT_IN_SHARED_A
          ? [carolEndedAgent]
          : [],
    ),
  );
  const typed: Array<SessionProcessId> = [];
  const pty = makeJournal(platformOptions.first ?? 17n);
  const audits: Array<Parameters<SessionControlEventsRepo["Service"]["record"]>[0]> = [];
  const lookups: Array<{
    operation: string;
    workspace: string;
    session: string;
    principal: unknown;
    priority: string;
  }> = [];
  const attaches: Array<bigint | undefined> = [];
  const permissions: Array<string> = [];
  const connection = Effect.runSync(makeConnectionRegistry);
  const tickets = makeUpgradeTicketsMemory();
  const server = createServer();
  const refusedAs = platformOptions.refusedAs;
  const platform = sealantPlatformMock({
    attachSession: (workspace, id, options) =>
      Effect.gen(function* () {
        lookups.push({
          operation: "attach",
          workspace,
          session: id,
          priority: yield* currentSealantRequestPriority,
          principal: yield* SealantPrincipal,
        });
        attaches.push(options?.fromSequence);
        if (refusedAs !== undefined) {
          return yield* new SessionAttachError({
            sessionId: id,
            message: `Could not attach to session ${id}.`,
          });
        }
        return yield* pty.attach(options?.fromSequence ?? 0n);
      }),
    sessionStatus: () =>
      refusedAs === undefined ? Effect.die("read only after a refusal") : Effect.fail(refusedAs),
  });
  const dependencies = Layer.mergeAll(
    world.authLayer,
    world.accessLayers,
    platform,
    Layer.succeed(ConnectionRegistry, connection),
    Layer.succeed(Budgets, makeBudgets(DEFAULT_BUDGET_LIMITS)),
    Layer.succeed(UpgradeTicketsRepo, tickets),
    Layer.succeed(UrlBearers, { mode: "refuse" }),
    Layer.mock(WorkspaceCaller, {
      mayAct: (workspace) =>
        Effect.gen(function* () {
          const principal = yield* SealantPrincipal;
          expect(principal).toEqual({ kind: "user", userId: "carol" });
          permissions.push(workspace);
        }),
      observe: () => (self) => self,
      act: () => (self) => self,
      observeRun: () => (self) => self,
      observeRunStream: () => (self) => self,
      observeStream: () => (self) => self,
    }),
    Layer.mock(SessionControlEventsRepo, {
      record: (event) =>
        Effect.sync(() => {
          audits.push(event);
        }),
    }),
    Layer.mergeAll(
      Layer.mock(LaunchActions, {
        launchUnderWay: () => false,
      }),
      Layer.mock(TerminalActions, {
        terminalClient: () => Effect.void,
        personTyped: (processId) =>
          Effect.sync(() => {
            typed.push(processId);
            return clears;
          }),
      }),
    ),
  );
  const authorization = SessionSteering.layer.pipe(
    Layer.provideMerge(ProjectAccess.layer),
    Layer.provideMerge(dependencies),
  );
  const serving = HttpRouter.serve(TtyRoutes.pipe(Layer.provide(authorization)), {
    disableLogger: true,
    disableListenLog: true,
  }).pipe(Layer.provide(NodeHttpServer.layer(() => server, { port: 0, host: "127.0.0.1" })));
  const clients = new Set<WebSocket>();
  try {
    yield* Effect.flatMap(SessionsRepo, (repo) =>
      repo.setSharedControl(CAROL_SESSION_IN_SHARED_A, "carol"),
    ).pipe(Effect.provide(world.accessLayers));
    if (privateProject) world.setVisibility("shared-a", "private");
    yield* Layer.build(serving);
    const listening = server.address();
    if (listening === null || typeof listening === "string")
      throw new Error("no owned HTTP server address");
    const query = address === "process" ? { process } : { session: CAROL_SESSION_IN_SHARED_A };
    const ticketFor = async (user: HarnessUser) =>
      (
        await Effect.runPromise(
          tickets.mint({
            userId: user,
            credential: null,
            target: "tty",
            scope: scopeOf("tty", query),
          }),
        )
      ).ticket;
    return {
      world,
      typed,
      pty,
      audits,
      lookups,
      attaches,
      permissions,
      connection,
      /** The upgrade asked as a plain GET: what a refused one answers. */
      refusal: async (user: HarnessUser, extra: Readonly<Record<string, string>> = {}) => {
        const params = new URLSearchParams({ ...query, ...extra, ticket: await ticketFor(user) });
        const response = await fetch(`http://127.0.0.1:${listening.port}/api/tty?${params}`);
        return { status: response.status, text: await response.text() };
      },
      connect: async (user: HarnessUser, from = "17") => {
        const params = new URLSearchParams({ ...query, ticket: await ticketFor(user), from });
        const client = new WebSocket(`ws://127.0.0.1:${listening.port}/api/tty?${params}`);
        clients.add(client);
        client.binaryType = "arraybuffer";
        const open = Effect.runSync(Deferred.make<void>());
        const banner = Effect.runSync(Deferred.make<void>());
        const live = Effect.runSync(Deferred.make<void>());
        const closed = Effect.runSync(Deferred.make<number>());
        const seen: Array<Seen> = [];
        const output: Array<Uint8Array> = [];
        client.addEventListener("open", () => Effect.runSync(Deferred.succeed(open, undefined)), {
          once: true,
        });
        client.addEventListener("message", (event) => {
          if (typeof event.data === "string") {
            seen.push({ text: event.data });
            return;
          }
          if (!(event.data instanceof ArrayBuffer)) throw new Error("expected binary PTY output");
          const bytes = new Uint8Array(event.data);
          seen.push({ bytes });
          output.push(bytes);
          Effect.runSync(Deferred.succeed(output.length === 1 ? banner : live, undefined));
        });
        client.addEventListener(
          "close",
          (event) => Effect.runSync(Deferred.succeed(closed, event.code)),
          { once: true },
        );
        await wait(open);
        await wait(banner);
        return {
          client,
          seen,
          output,
          live,
          /** The close code, once the server closed the socket. */
          closedWith: () =>
            Effect.runPromise(Deferred.await(closed).pipe(Effect.timeout("3 seconds"))),
          close: async () => {
            client.close();
            await wait(closed);
            await wait(pty.closed);
          },
        };
      },
      close: async () => {
        for (const client of clients) client.close();
        await world.dispose();
      },
    };
  } catch (error) {
    yield* Effect.promise(() => world.dispose());
    throw error;
  }
});

const cursor = (sequence: bigint) => ({
  text: JSON.stringify({ t: "seq", sequence: `${sequence}` }),
});

describe("admitted terminal sockets", () => {
  for (const address of ["process", "session"] as const) {
    it.live.each([
      { name: "visible owner", user: "carol", privateProject: false, typing: true },
      { name: "shared viewer", user: "alice", privateProject: false, typing: false },
      {
        name: "owner admitted after visibility loss",
        user: "carol",
        privateProject: true,
        typing: false,
      },
    ] as const)(
      `${address}: $name receives output; only the admitted visible owner types/resizes`,
      (scenario) =>
        Effect.gen(function* () {
          const server = yield* startServer(address, scenario.privateProject);
          try {
            const socket = yield* Effect.promise(() => server.connect(scenario.user));
            // Each record after its cursor frame: the journal sequence it carries.
            expect(socket.seen).toEqual([cursor(17n), { bytes: BANNER }]);
            socket.client.send(INPUT);
            socket.client.send(JSON.stringify({ t: "input", data: "pwd\r" }));
            socket.client.send(JSON.stringify({ t: "resize", cols: 132, rows: 47 }));
            if (scenario.typing) yield* Effect.promise(() => wait(server.pty.written));
            server.pty.output(LIVE_OUTPUT);
            yield* Effect.promise(() => wait(socket.live));
            expect(socket.seen).toEqual([
              cursor(17n),
              { bytes: BANNER },
              cursor(18n),
              { bytes: LIVE_OUTPUT },
            ]);
            // Close is ordered after preceding client frames. The actual runRaw consumer then exits,
            // finalizes the platform attachment and unregisters the connection before negative assertions.
            yield* Effect.promise(() => socket.close());
            expect(server.pty.inputs).toEqual(scenario.typing ? [INPUT, "pwd\r"] : []);
            expect(server.typed).toEqual([]);
            expect(server.pty.resizes).toEqual(scenario.typing ? [[132, 47]] : []);
            expect(server.pty.closeCount()).toBe(1);
            expect(yield* server.connection.countFor(scenario.user, "terminal")).toBe(0);
            expect(server.attaches).toEqual([17n]);
            const target =
              address === "process"
                ? server.world.processes.get(CAROL_SHELL_IN_SHARED_A)
                : server.world.sessions.get(CAROL_SESSION_IN_SHARED_A);
            if (
              target === undefined ||
              target.sealantWorkspaceId === null ||
              target.sealantSessionId === null
            )
              throw new Error("missing addressed fixture PTY");
            // One attach, as the session's owner, with the typing owner's allowance.
            expect(server.lookups).toEqual([
              {
                operation: "attach",
                workspace: target.sealantWorkspaceId,
                session: target.sealantSessionId,
                priority: scenario.typing ? "interactive" : "normal",
                principal: { kind: "user", userId: "carol" },
              },
            ]);
            expect(server.permissions).toEqual(scenario.typing ? [target.sealantWorkspaceId] : []);
            expect(server.audits).toEqual([
              {
                sessionId: CAROL_SESSION_IN_SHARED_A,
                actorUserId: scenario.user,
                kind: scenario.typing ? "terminal-attach" : "terminal-watch",
                refId: address === "process" ? CAROL_SHELL_IN_SHARED_A : null,
              },
            ]);
          } finally {
            yield* Effect.promise(() => server.close());
          }
        }),
    );
  }
});

describe("the terminal idle stop's clock", () => {
  it.live("is stamped when a client attaches, types and leaves, and a watcher counts too", () =>
    Effect.gen(function* () {
      for (const scenario of [
        { user: "carol", stamps: 3 },
        { user: "alice", stamps: 2 },
      ] as const) {
        const server = yield* startServer("process", false);
        try {
          const socket = yield* Effect.promise(() => server.connect(scenario.user));
          socket.client.send(JSON.stringify({ t: "input", data: "pwd\r" }));
          // The fake answers a resize, which follows the key: the key has been taken by then.
          socket.client.send(JSON.stringify({ t: "resize", cols: 132, rows: 47 }));
          if (scenario.user === "carol") yield* Effect.promise(() => wait(server.pty.written));
          server.pty.output(LIVE_OUTPUT);
          yield* Effect.promise(() => wait(socket.live));
          yield* Effect.promise(() => socket.close());
          expect(
            server.world.calls.filter((call) => call === "sessions.touchTerminal"),
          ).toHaveLength(scenario.stamps);
        } finally {
          yield* Effect.promise(() => server.close());
        }
      }
    }),
  );
});

describe("keys in a terminal agent's terminal (G4)", () => {
  it.live(
    "tell the engine the person typed there, once per interval, and only for the owner who types",
    () =>
      Effect.gen(function* () {
        for (const scenario of [
          { user: "carol", typed: [CAROL_AGENT_IN_SHARED_A] },
          { user: "alice", typed: [] },
        ] as const) {
          const server = yield* startServer("process", false, CAROL_AGENT_IN_SHARED_A);
          try {
            const socket = yield* Effect.promise(() => server.connect(scenario.user));
            socket.client.send(INPUT);
            socket.client.send(JSON.stringify({ t: "input", data: "y" }));
            socket.client.send(JSON.stringify({ t: "resize", cols: 132, rows: 47 }));
            if (scenario.user === "carol") yield* Effect.promise(() => wait(server.pty.written));
            server.pty.output(LIVE_OUTPUT);
            yield* Effect.promise(() => wait(socket.live));
            yield* Effect.promise(() => socket.close());
            expect(server.typed).toEqual(scenario.typed);
          } finally {
            yield* Effect.promise(() => server.close());
          }
        }
      }),
  );

  it.live(
    "writes the emulator's own replies to the agent but reads only a key as the person typing",
    () =>
      Effect.gen(function* () {
        const server = yield* startServer("process", false, CAROL_AGENT_IN_SHARED_A, false);
        try {
          const socket = yield* Effect.promise(() => server.connect("carol"));
          const replies = "\x1b[?1;2c\x1b[>0;276;0c\x1b[24;1R\x1b[?0u\x1b[I";
          socket.client.send(new TextEncoder().encode(replies));
          socket.client.send(JSON.stringify({ t: "input", data: "\x1b[O" }));
          socket.client.send(JSON.stringify({ t: "input", data: "\r" }));
          socket.client.send(JSON.stringify({ t: "resize", cols: 132, rows: 47 }));
          yield* Effect.promise(() => wait(server.pty.written));
          server.pty.output(LIVE_OUTPUT);
          yield* Effect.promise(() => wait(socket.live));
          yield* Effect.promise(() => socket.close());
          expect(
            server.pty.inputs.map((input) =>
              typeof input === "string" ? input : new TextDecoder().decode(input),
            ),
          ).toEqual([replies, "\x1b[O", "\r"]);
          expect(server.typed).toEqual([CAROL_AGENT_IN_SHARED_A]);
        } finally {
          yield* Effect.promise(() => server.close());
        }
      }),
  );

  it.live(
    "does not read VS Code's replies to claude's replayed screen, its colour-scheme report included, as the person typing",
    () =>
      Effect.gen(function* () {
        const vscode1142ThemeRefreshReplies = [
          "\x1b[O",
          "\x1bP>|xterm.js(6.1.0-beta.304)\x1b\\",
          "\x1b[?1;2c",
          "\x1b[?997;1n",
        ];
        const server = yield* startServer("process", false, CAROL_AGENT_IN_SHARED_A, false);
        try {
          const socket = yield* Effect.promise(() => server.connect("carol"));
          for (const reply of vscode1142ThemeRefreshReplies)
            socket.client.send(new TextEncoder().encode(reply));
          socket.client.send(JSON.stringify({ t: "resize", cols: 132, rows: 47 }));
          yield* Effect.promise(() => wait(server.pty.written));
          server.pty.output(LIVE_OUTPUT);
          yield* Effect.promise(() => wait(socket.live));
          yield* Effect.promise(() => socket.close());
          expect(
            server.pty.inputs.map((input) =>
              typeof input === "string" ? input : new TextDecoder().decode(input),
            ),
          ).toEqual(vscode1142ThemeRefreshReplies);
          expect(server.typed).toEqual([]);
        } finally {
          yield* Effect.promise(() => server.close());
        }
      }),
  );
});

describe("the terminal's place in the session's output", () => {
  it.live("resumes from the sequence after the last one drawn, with nothing drawn twice", () =>
    Effect.gen(function* () {
      const server = yield* startServer("process", false, CAROL_SHELL_IN_SHARED_A, true, {
        first: 0n,
      });
      try {
        const first = yield* Effect.promise(() => server.connect("alice", "0"));
        server.pty.output(LIVE_OUTPUT);
        yield* Effect.promise(() => wait(first.live));
        yield* Effect.promise(() => first.close());
        // Printed while nobody watched.
        const missed = new Uint8Array([0x6d, 0x69, 0x73, 0x73, 0x65, 0x64]);
        server.pty.output(missed);
        const again = yield* Effect.promise(() => server.connect("alice", "2"));
        expect(again.seen).toEqual([cursor(2n), { bytes: missed }]);
        expect(server.attaches).toEqual([0n, 2n]);
        yield* Effect.promise(() => again.close());
      } finally {
        yield* Effect.promise(() => server.close());
      }
    }),
  );

  it.live("ends with the session: `end`, then a clean close", () =>
    Effect.gen(function* () {
      const server = yield* startServer("process", false);
      try {
        const socket = yield* Effect.promise(() => server.connect("carol"));
        server.pty.end();
        expect(yield* Effect.promise(() => socket.closedWith())).toBe(1000);
        expect(socket.seen).toEqual([cursor(17n), { bytes: BANNER }, { text: '{"t":"end"}' }]);
      } finally {
        yield* Effect.promise(() => server.close());
      }
    }),
  );

  it.live("closes without `end` when the platform's socket could not be kept open", () =>
    Effect.gen(function* () {
      const server = yield* startServer("process", false);
      try {
        const socket = yield* Effect.promise(() => server.connect("carol"));
        server.pty.cut();
        expect(yield* Effect.promise(() => socket.closedWith())).toBe(1011);
        expect(socket.seen).toEqual([cursor(17n), { bytes: BANNER }]);
      } finally {
        yield* Effect.promise(() => server.close());
      }
    }),
  );

  it.live("refuses a `from` that is no sequence before it attaches", () =>
    Effect.gen(function* () {
      const server = yield* startServer("process", false);
      try {
        const answer = yield* Effect.promise(() => server.refusal("carol", { from: "-1" }));
        expect(answer.status).toBe(400);
        expect(server.attaches).toEqual([]);
      } finally {
        yield* Effect.promise(() => server.close());
      }
    }),
  );

  it.live.each([
    { code: "SessionNotFoundError", status: 404 },
    { code: "SessionConflictError", status: 409 },
    { code: "SessionBadGatewayError", status: 502 },
  ])("answers a refused attach with the platform's own status ($code → $status)", (refusal) =>
    Effect.gen(function* () {
      const server = yield* startServer("process", false, CAROL_SHELL_IN_SHARED_A, true, {
        refusedAs: new SealantPlatformError({
          code: refusal.code,
          status: null,
          message: `the platform said ${refusal.code}`,
          cause: null,
        }),
      });
      try {
        const answer = yield* Effect.promise(() => server.refusal("carol"));
        expect(answer.status).toBe(refusal.status);
        expect(server.pty.closeCount()).toBe(0);
      } finally {
        yield* Effect.promise(() => server.close());
      }
    }),
  );
});

describe("a session whose agent ended (SLNT-1445)", () => {
  it.live(
    "refuses the session's terminal before it attaches, so the client rejoins the open shell",
    () =>
      Effect.gen(function* () {
        // The 30 Nov run: `a` on an `idle · agent ended · 1 shell` session replayed the ended agent
        // and ended at once, instead of being refused and rejoining the shell.
        const server = yield* startServer("session", false, CAROL_ENDED_AGENT_IN_SHARED_A);
        try {
          const answer = yield* Effect.promise(() => server.refusal("carol"));
          expect(answer.status).toBe(409);
          expect(server.attaches).toEqual([]);
        } finally {
          yield* Effect.promise(() => server.close());
        }
      }),
  );

  it.live("still replays the ended agent by its process, but sends it no keys or resizes", () =>
    Effect.gen(function* () {
      const server = yield* startServer("process", false, CAROL_ENDED_AGENT_IN_SHARED_A);
      try {
        const socket = yield* Effect.promise(() => server.connect("carol"));
        expect(socket.seen).toEqual([cursor(17n), { bytes: BANNER }]);
        socket.client.send(INPUT);
        socket.client.send(JSON.stringify({ t: "resize", cols: 132, rows: 47 }));
        // The close is read after the frames before it: both have been dropped by then.
        yield* Effect.promise(() => socket.close());
        expect(server.pty.inputs).toEqual([]);
        expect(server.pty.resizes).toEqual([]);
      } finally {
        yield* Effect.promise(() => server.close());
      }
    }),
  );
});
