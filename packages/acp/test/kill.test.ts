import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "@effect/vitest";
import { countedCheckout, handoffWorlds } from "@mend/local-git/testing";
import { Deferred, Duration, Effect, Fiber, Option, Schedule, Schema } from "effect";

import { MendApi } from "../src/mend-api.ts";
import { layerMendMemory, MendMemory } from "./support/mend-memory.ts";
import { relayOver } from "./support/relay.ts";

const world = handoffWorlds();
const CHILD = fileURLToPath(new URL("./support/acp-child.ts", import.meta.url));
const THREAD = "bb-thread-kill";

/** One `mend acp` process of the bb thread, spoken to over its stdio as bb does. */
const acpProcess = (relay: string, state: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const child = spawn(process.execPath, ["--experimental-strip-types", CHILD], {
        env: {
          PATH: process.env["PATH"] ?? "",
          HOME: process.env["HOME"] ?? os.homedir(),
          BB_THREAD_ID: THREAD,
          MEND_ACP_STATE: state,
          MEND_RELAY_URL: relay,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      // What the process says on stderr, kept for a failing test to show.
      child.stderr?.on("data", (chunk: Buffer) => process.stderr.write(chunk));
      return { child, client: clientOf(child) };
    }),
    ({ child }) =>
      Effect.sync(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }),
  ).pipe(
    Effect.map(({ child, client }) => ({
      ...client,
      kill: killOf(child),
      terminate: terminateOf(child),
    })),
  );

/** SIGTERM, as bb sends it 4 s after a stop: how the process ended, or null if it had not in 3 s. */
const terminateOf = (child: ChildProcess) =>
  Effect.callback<{ readonly code: number | null; readonly signal: string | null }>((resume) => {
    child.once("exit", (code, signal) => resume(Effect.succeed({ code, signal })));
    child.kill("SIGTERM");
  }).pipe(Effect.timeoutOption(Duration.seconds(3)), Effect.map(Option.getOrNull));

/** A real SIGKILL, waited for: nothing of the process runs after it. */
const killOf = (child: ChildProcess) =>
  Effect.promise(
    () =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once("exit", () => resolve());
        child.kill("SIGKILL");
      }),
  );

/** What `mend acp` writes on stdout, as far as this test reads it. */
const Message = Schema.Struct({
  id: Schema.optionalKey(Schema.Number),
  method: Schema.optionalKey(Schema.String),
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.Unknown),
  params: Schema.optionalKey(
    Schema.Struct({
      update: Schema.optionalKey(
        Schema.Struct({
          sessionUpdate: Schema.optionalKey(Schema.String),
          title: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
});
const decodeMessage = Schema.decodeUnknownSync(Schema.fromJsonString(Message));
const decodeCreated = Schema.decodeUnknownOption(Schema.Struct({ sessionId: Schema.String }));

const clientOf = (child: ChildProcess) => {
  let next = 1;
  let buffer = "";
  const waiting = new Map<number, (message: { result?: unknown; error?: unknown }) => void>();
  /** Every `session/update` the process sent the tool. */
  const updates: Array<{ readonly sessionUpdate?: string; readonly title?: string }> = [];
  child.stdout?.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (!line.startsWith("{")) continue;
      const message = decodeMessage(line);
      if (message.method === "session/update" && message.params?.update !== undefined)
        updates.push(message.params.update);
      if (message.method === undefined && typeof message.id === "number") {
        waiting.get(message.id)?.(message);
        waiting.delete(message.id);
      }
    }
  });
  const request = (method: string, params: unknown) =>
    Effect.promise(
      () =>
        new Promise<{ result?: unknown; error?: unknown }>((resolve) => {
          const id = next++;
          waiting.set(id, resolve);
          child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        }),
    );
  /** `initialize`, then `session/new` in `cwd`: the ACP session id. */
  const open = (cwd: string) =>
    Effect.gen(function* () {
      yield* request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      const created = yield* request("session/new", { cwd, mcpServers: [] });
      const result = decodeCreated(created.result);
      if (result._tag === "None")
        return yield* Effect.die(`session/new failed: ${JSON.stringify(created.error)}`);
      return result.value.sessionId;
    });
  const prompt = (sessionId: string, text: string) =>
    request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
  const cancel = (sessionId: string) =>
    Effect.sync(() =>
      child.stdin?.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } })}\n`,
      ),
    );
  return { open, prompt, cancel, updates };
};

/** A checkout of the memory Mend's one project, `app`. */
const checkoutOfApp = () => {
  const top = countedCheckout(world());
  execFileSync("git", ["-C", top, "remote", "set-url", "origin", "https://github.com/acme/app"]);
  return top;
};

const stateFolder = Effect.acquireRelease(
  Effect.sync(() => fs.mkdtempSync(path.join(os.tmpdir(), "mend-acp-kill-"))),
  (directory) => Effect.sync(() => fs.rmSync(directory, { recursive: true, force: true })),
);

const registryFiles = (state: string) => {
  const directory = path.join(state, "sessions");
  return fs.existsSync(directory) ? fs.readdirSync(directory) : [];
};

type Relay = Effect.Success<ReturnType<typeof relayOver>>;

/** What a kill point holds: the relay, the memory Mend, and a gate the upload can wait on. */
interface Held {
  readonly relay: Relay;
  readonly memory: MendMemory["Service"];
  readonly gate: Deferred.Deferred<void>;
}

/**
 * Where bb's kill lands in the first prompt, and the moment the test waits for before it kills:
 * what Mend has seen of the prompt by then.
 */
const KILL_POINTS: ReadonlyArray<{
  readonly name: string;
  readonly before: (held: Held) => Effect.Effect<void>;
  readonly when: (held: Held) => Effect.Effect<void>;
  readonly after: (held: Held) => Effect.Effect<void>;
  readonly pendingAtKill: boolean;
}> = [
  {
    name: "before the attempt is recorded, while the folder is read",
    before: ({ relay }) => relay.mode("handoffTerms", "drop"),
    when: ({ relay }) => relay.arrived("handoffTerms"),
    after: ({ relay }) => relay.mode("handoffTerms", "forward"),
    pendingAtKill: false,
  },
  {
    name: "after the attempt is recorded, before the upload reaches Mend",
    before: ({ relay }) => relay.mode("handOff", "drop"),
    when: ({ relay }) => relay.arrived("handOff"),
    after: ({ relay }) => relay.mode("handOff", "forward"),
    pendingAtKill: true,
  },
  {
    name: "during the upload, while Mend makes the session",
    before: ({ memory, gate }) => memory.holdHandoffs(gate),
    when: ({ relay }) => relay.arrived("handOff"),
    // Mend goes on making the session after the process that asked for it is gone.
    after: ({ relay, memory, gate }) =>
      Deferred.succeed(gate, undefined).pipe(
        Effect.andThen(relay.taken("handOff")),
        Effect.andThen(memory.holdHandoffs(null)),
      ),
    pendingAtKill: true,
  },
  {
    name: "after Mend made the session, before its answer is recorded",
    before: ({ relay }) => relay.mode("handOff", "unanswered"),
    when: ({ relay }) => relay.taken("handOff"),
    after: ({ relay }) => relay.mode("handOff", "forward"),
    pendingAtKill: true,
  },
  {
    name: "after the session is recorded, while its agent starts",
    before: ({ relay }) => relay.mode("launchConversation", "drop"),
    when: ({ relay }) => relay.arrived("launchConversation"),
    after: ({ relay }) => relay.mode("launchConversation", "forward"),
    // Recorded, and still open: no turn reached the session yet.
    pendingAtKill: true,
  },
];

describe("a first prompt whose mend acp is killed (SIGKILL), then the thread's next prompt", () => {
  for (const point of KILL_POINTS) {
    it.live(
      `${point.name}: one session, and the next prompt runs in it`,
      () =>
        Effect.gen(function* () {
          const mend = yield* MendApi;
          const memory = yield* MendMemory;
          const relay = yield* relayOver(mend);
          const state = yield* stateFolder;
          const top = checkoutOfApp();

          // The first process: its prompt is cut off where this point says.
          const held: Held = { relay, memory, gate: yield* Deferred.make<void>() };
          yield* point.before(held);
          const first = yield* acpProcess(relay.url, state);
          const firstId = yield* first.open(top);
          yield* first.prompt(firstId, "fix the typo in notes.txt").pipe(Effect.forkScoped);
          yield* point.when(held);
          const pendingAtKill = registryFiles(state).some((name) => name.endsWith(".bundle"));
          yield* first.kill;
          yield* point.after(held);
          expect(pendingAtKill).toBe(point.pendingAtKill);

          // The thread's next process: bb's next prompt, in the same thread and folder.
          const next = yield* acpProcess(relay.url, state);
          const nextId = yield* next.open(top);
          const answering = yield* next
            .prompt(nextId, "fix the typo in notes.txt")
            .pipe(Effect.forkScoped);
          const turn = yield* memory.nextTurn;
          yield* memory.setTurn(turn.id, "completed");
          const answer = yield* Fiber.join(answering);
          expect(answer.result).toEqual({ stopReason: "end_turn" });

          const [project] = yield* mend.projects;
          if (project === undefined) return yield* Effect.die("the memory Mend has one project");
          const sessions = yield* mend.projectSessions(project.id);
          expect(sessions.map((session) => session.id)).toEqual(["session-1"]);
          expect(turn.sessionId).toBe("session-1");
          // Nothing is left pending: the attempt was finished, its bundle freed.
          yield* Effect.sync(() => registryFiles(state)).pipe(
            Effect.repeat({
              until: (files) => !files.some((name) => name.endsWith(".bundle")),
              schedule: Schedule.spaced(Duration.millis(20)),
            }),
            Effect.timeout(Duration.seconds(5)),
          );
        }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
      90_000,
    );
  }
});

describe("a first prompt killed mid-upload, then the folder changed, then the next prompt", () => {
  it.live(
    "starts a session from the folder as it is now, stops the earlier one, and says so once",
    () =>
      Effect.gen(function* () {
        const mend = yield* MendApi;
        const memory = yield* MendMemory;
        const relay = yield* relayOver(mend);
        const state = yield* stateFolder;
        const top = checkoutOfApp();

        yield* relay.mode("handOff", "unanswered");
        const first = yield* acpProcess(relay.url, state);
        const firstId = yield* first.open(top);
        yield* first.prompt(firstId, "fix the typo in notes.txt").pipe(Effect.forkScoped);
        yield* relay.taken("handOff");
        yield* first.kill;
        yield* relay.mode("handOff", "forward");

        // The person fixes the typo themselves, then prompts again.
        fs.writeFileSync(path.join(top, "notes.txt"), "fixed\n");
        const next = yield* acpProcess(relay.url, state);
        const nextId = yield* next.open(top);
        const answering = yield* next.prompt(nextId, "now run the tests").pipe(Effect.forkScoped);
        const turn = yield* memory.nextTurn;
        yield* memory.setTurn(turn.id, "completed");
        expect((yield* Fiber.join(answering)).result).toEqual({ stopReason: "end_turn" });

        expect(turn.sessionId).toBe("session-2");
        expect(yield* memory.stopped).toEqual(["session-1"]);
        expect(
          next.updates.filter(
            (update) =>
              update.sessionUpdate === "tool_call" &&
              update.title === "Started from your folder as it is now",
          ),
        ).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
    90_000,
  );
});

describe("bb's Stop during the upload, then the thread's next prompt", () => {
  it.live(
    "Mend answers inside bb's grace, the person edits a file: the turn runs on the edited folder",
    () =>
      Effect.gen(function* () {
        const mend = yield* MendApi;
        const memory = yield* MendMemory;
        const relay = yield* relayOver(mend);
        const state = yield* stateFolder;
        const top = checkoutOfApp();
        const gate = yield* Deferred.make<void>();
        yield* memory.holdHandoffs(gate);

        const first = yield* acpProcess(relay.url, state);
        const firstId = yield* first.open(top);
        const answered = yield* first
          .prompt(firstId, "fix the typo in notes.txt")
          .pipe(Effect.forkScoped);
        yield* relay.arrived("handOff");
        // Stop: the prompt answers at once; Mend goes on and answers inside bb's 4 s grace.
        yield* first.cancel(firstId);
        expect((yield* Fiber.join(answered)).result).toEqual({ stopReason: "cancelled" });
        yield* Deferred.succeed(gate, undefined);
        yield* relay.taken("handOff");
        yield* memory.holdHandoffs(null);
        // It ends on SIGTERM itself: bb never has to SIGKILL it.
        expect(yield* first.terminate).toMatchObject({ signal: null });

        fs.writeFileSync(path.join(top, "notes.txt"), "fixed by hand\n");
        const next = yield* acpProcess(relay.url, state);
        const nextId = yield* next.open(top);
        const answering = yield* next.prompt(nextId, "now run the tests").pipe(Effect.forkScoped);
        const turn = yield* memory.nextTurn;
        yield* memory.setTurn(turn.id, "completed");
        expect((yield* Fiber.join(answering)).result).toEqual({ stopReason: "end_turn" });

        expect(turn.sessionId).toBe("session-2");
        expect(yield* memory.stopped).toEqual(["session-1"]);
        // The session the turn ran in started from the edited folder.
        const calls = (yield* memory.calls).flatMap((call) =>
          call._tag === "handOff" ? [call] : [],
        );
        const made = calls.at(-1);
        if (made === undefined || made.snapshot === null) return yield* Effect.die("no handoff");
        const sent = path.join(state, "sent.bundle");
        fs.writeFileSync(sent, made.bundle);
        execFileSync("git", ["-C", top, "fetch", "-q", sent, "refs/*:refs/sent/*"]);
        expect(
          execFileSync("git", ["-C", top, "show", `${made.snapshot}:notes.txt`], {
            encoding: "utf8",
          }),
        ).toBe("fixed by hand\n");
      }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
    90_000,
  );

  it.live(
    "SIGTERM while Mend does not answer the upload: the process exits on it",
    () =>
      Effect.gen(function* () {
        const mend = yield* MendApi;
        const memory = yield* MendMemory;
        const relay = yield* relayOver(mend);
        const state = yield* stateFolder;
        const top = checkoutOfApp();
        yield* relay.mode("handOff", "unanswered");

        const first = yield* acpProcess(relay.url, state);
        const firstId = yield* first.open(top);
        yield* first.prompt(firstId, "fix the typo in notes.txt").pipe(Effect.forkScoped);
        yield* relay.taken("handOff");
        // It ends on SIGTERM within 3 s, with Mend still not answering: no SIGKILL needed.
        expect(yield* first.terminate).toMatchObject({ signal: null });
        yield* relay.mode("handOff", "forward");

        const next = yield* acpProcess(relay.url, state);
        const nextId = yield* next.open(top);
        const answering = yield* next.prompt(nextId, "fix the typo").pipe(Effect.forkScoped);
        const turn = yield* memory.nextTurn;
        yield* memory.setTurn(turn.id, "completed");
        expect((yield* Fiber.join(answering)).result).toEqual({ stopReason: "end_turn" });
        expect(turn.sessionId).toBe("session-1");
      }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
    90_000,
  );
});
