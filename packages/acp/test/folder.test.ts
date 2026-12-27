import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@mend/domain";
import { countedCheckout, handoffWorlds } from "@mend/local-git/testing";
import {
  Deferred,
  Duration,
  Effect,
  Fiber,
  type FileSystem,
  Layer,
  Option,
  type Path,
  Schedule,
} from "effect";

import { CheckoutCapture } from "../src/capture.ts";
import {
  FolderHandoff,
  type FolderProject,
  type HandoffAttempt,
  type Superseded,
} from "../src/folder.ts";
import { MendApi, MendRefused } from "../src/mend-api.ts";
import { PENDING_FOR, PendingHandoffs } from "../src/pending.ts";
import { Registry, RegistryError } from "../src/registry.ts";
import { AcpSettings } from "../src/settings.ts";
import { layerMendMemory, MendMemory } from "./support/mend-memory.ts";

const world = handoffWorlds();
const SERVER = "http://mend.test";
const THREAD = "bb-thread-1";
const PROJECT = ProjectId.make("project-1");

const settingsIn = (stateDirectory: string, threadId: string | null): Layer.Layer<AcpSettings> =>
  Layer.succeed(
    AcpSettings,
    AcpSettings.of({
      harness: "codex",
      project: null,
      client: "bb",
      mirror: true,
      threadId,
      bb: true,
      stateDirectory,
      version: "test",
    }),
  );

/** A state folder of its own, removed with the test. */
const stateFolder = Effect.acquireRelease(
  Effect.sync(() => fs.mkdtempSync(path.join(os.tmpdir(), "mend-acp-folder-state-"))),
  (directory) => Effect.sync(() => fs.rmSync(directory, { recursive: true, force: true })),
);

/**
 * One `mend acp` process of a bb thread: its own services over a state folder and a Mend that
 * the test shares between processes.
 */
const processIn = (
  stateDirectory: string,
  capture: Layer.Layer<CheckoutCapture> = CheckoutCapture.layerInProcess,
  threadId: string | null = THREAD,
  registry: Layer.Layer<
    Registry,
    never,
    AcpSettings | FileSystem.FileSystem | Path.Path
  > = Registry.layer,
) =>
  FolderHandoff.layerNoDeps.pipe(
    Layer.provideMerge(PendingHandoffs.layerNoDeps),
    Layer.provideMerge(registry),
    Layer.provideMerge(Layer.mergeAll(settingsIn(stateDirectory, threadId), capture)),
    Layer.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
  );

const projectAt = (top: string): FolderProject => ({
  checkout: { top, gitDir: `${top}/.git`, commonDir: `${top}/.git`, originUrl: null },
  project: { id: PROJECT, name: "app", originUrl: null, defaultBranch: "main" },
});

/**
 * A bridge's attempt. Its row is written as `remember` writes it, for a tool with no thread; each
 * report of a superseded session lands in `reports`, with how many handoffs Mend had seen then.
 */
const attemptOf = (
  localId: string,
  cwd: string,
  reports: Array<Superseded & { readonly handoffsBefore: number }> = [],
) =>
  Effect.gen(function* () {
    const registry = yield* Registry;
    const memory = yield* MendMemory;
    const attempt: HandoffAttempt = {
      localId,
      cwd,
      server: SERVER,
      harness: "codex",
      createdAt: "2026-12-07T10:00:00.000Z",
      record: (handed) =>
        registry
          .put({
            localId,
            sessionId: handed.sessionId,
            worktreeId: handed.worktreeId,
            server: SERVER,
            cwd,
            threadId: THREAD,
            client: "bb",
            harness: "codex",
            createdAt: "2026-12-07T10:00:00.000Z",
            updatedAt: new Date().toISOString(),
          })
          .pipe(Effect.orDie),
      superseded: (superseded) =>
        Effect.map(memory.calls, (calls) => {
          reports.push({
            ...superseded,
            handoffsBefore: calls.filter((call) => call._tag === "handOff").length,
          });
        }),
    };
    return attempt;
  });

/**
 * A first prompt in one process: its handoff, then, unless the person stopped it first, its
 * first turn (`started`).
 */
const promptIn = (
  stateDirectory: string,
  localId: string,
  top: string,
  options: {
    readonly turn?: boolean;
    readonly reports?: Array<Superseded & { readonly handoffsBefore: number }>;
  } = {},
) =>
  Effect.gen(function* () {
    const folder = yield* FolderHandoff;
    const stop = yield* Deferred.make<void>();
    const attempt = yield* attemptOf(localId, top, options.reports);
    const handed = yield* folder.handOff(projectAt(top), attempt, stop);
    if (options.turn !== false && handed.started !== null) yield* handed.started;
    return handed;
  }).pipe(Effect.provide(processIn(stateDirectory)));

/** The registry's folder as a person would list it. */
const filesIn = (stateDirectory: string): ReadonlyArray<string> => {
  const directory = path.join(stateDirectory, "sessions");
  return fs.existsSync(directory) ? fs.readdirSync(directory).toSorted() : [];
};

const bundlesIn = (stateDirectory: string) =>
  filesIn(stateDirectory).filter((name) => name.endsWith(".bundle"));

/** Every session the memory Mend made, from any process. */
const sessionsInMend = Effect.flatMap(Effect.service(MendApi), (mend) =>
  mend.projectSessions(PROJECT),
).pipe(Effect.map((sessions) => sessions.map((session) => session.id)));

const rowsIn = (stateDirectory: string) =>
  Effect.flatMap(Effect.service(Registry), (registry) => registry.list).pipe(
    Effect.provide(processIn(stateDirectory)),
    Effect.map((rows) =>
      rows.map((row) => ({
        localId: row.localId,
        sessionId: row.sessionId,
        pending: row.pending !== undefined,
      })),
    ),
  );

/**
 * What a first prompt killed mid-upload leaves: its pending row and bundle, cut a minute ago, and,
 * when Mend `received` it, the session Mend made before the kill, whose answer nobody read.
 */
const killedMidUpload = (
  stateDirectory: string,
  top: string,
  options: { readonly received: boolean; readonly updatedAt?: string },
) =>
  Effect.gen(function* () {
    const capture = yield* CheckoutCapture;
    const pending = yield* PendingHandoffs;
    const mend = yield* MendApi;
    const cutAt = new Date(Date.now() - 60_000).toISOString();
    const captured = yield* capture.capture({
      checkout: top,
      defaultBranch: "main",
      maxFileBytes: 1024 * 1024,
      cutAt,
    });
    yield* pending.begin(
      {
        localId: "mend-acp-first",
        sessionId: null,
        worktreeId: null,
        server: SERVER,
        cwd: top,
        threadId: THREAD,
        client: "bb",
        harness: "codex",
        createdAt: cutAt,
        updatedAt: options.updatedAt ?? new Date().toISOString(),
      },
      { projectId: PROJECT, cutAt, snapshot: captured.snapshot },
      captured.bundle,
    );
    const made = options.received
      ? Option.some(yield* mend.handOff({ id: PROJECT }, "codex", captured.bundle))
      : Option.none();
    return { snapshot: captured.snapshot, made };
  }).pipe(Effect.provide(processIn(stateDirectory)));

/** A capture that runs until it is interrupted, and says so. */
const captureHeld = (interrupted: Deferred.Deferred<void>) =>
  Layer.succeed(
    CheckoutCapture,
    CheckoutCapture.of({
      capture: () =>
        Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined))),
    }),
  );

const handOffCalls = Effect.flatMap(Effect.service(MendMemory), (mend) => mend.calls).pipe(
  Effect.map((calls) => calls.flatMap((call) => (call._tag === "handOff" ? [call] : []))),
);

const stopCalls = Effect.flatMap(Effect.service(MendMemory), (mend) => mend.calls).pipe(
  Effect.map((calls) => calls.filter((call) => call._tag === "stop")),
);

/** Wait until `count` handoffs reached the memory Mend: the upload is in flight. */
const uploading = (count = 1) =>
  Effect.flatMap(Effect.service(MendMemory), (mend) =>
    mend.handoffsEntered.pipe(
      Effect.repeat({
        until: (entered) => entered >= count,
        schedule: Schedule.spaced(Duration.millis(5)),
      }),
      Effect.timeout(Duration.seconds(10)),
      Effect.orDie,
    ),
  );

/** A file as the last handoff Mend took carries it, read from the bundle's snapshot. */
const fileInLastHandoff = (top: string, file: string) =>
  Effect.gen(function* () {
    const last = (yield* handOffCalls).at(-1);
    if (last === undefined || last.snapshot === null) return yield* Effect.die("no handoff");
    const scratch = yield* Effect.acquireRelease(
      Effect.sync(() => fs.mkdtempSync(path.join(os.tmpdir(), "mend-acp-bundle-"))),
      (directory) => Effect.sync(() => fs.rmSync(directory, { recursive: true, force: true })),
    );
    const bundle = path.join(scratch, "sent.bundle");
    fs.writeFileSync(bundle, last.bundle);
    execFileSync("git", ["-C", top, "fetch", "-q", bundle, "refs/*:refs/sent/*"]);
    return execFileSync("git", ["-C", top, "show", `${last.snapshot}:${file}`], {
      encoding: "utf8",
    });
  });

const BUDGET_REFUSED = new MendRefused({
  operation: "handoff",
  tag: "BudgetExceeded",
  message: "2 handoffs admitted at once for one account",
});

describe("FolderHandoff.projectOf", () => {
  it.live("refuses a folder no project matches without repeating its origin's token", () =>
    Effect.gen(function* () {
      const state = yield* stateFolder;
      const top = path.join(state, "other");
      execFileSync("git", ["init", "-q", top]);
      execFileSync("git", [
        "-C",
        top,
        "remote",
        "add",
        "origin",
        "https://ana:ghp_secret123@github.com/acme/other.git",
      ]);
      const refused = yield* Effect.flatMap(Effect.service(FolderHandoff), (folder) =>
        folder.projectOf(top).pipe(Effect.flip),
      ).pipe(Effect.provide(processIn(state)));
      expect(refused._tag).toBe("FolderRefused");
      expect(refused.message).toContain("mend adopt https://github.com/acme/other.git");
      expect(refused.message).not.toContain("ghp_secret123");
      expect(refused.message).not.toContain("ana:");
    }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
  );
});

describe("FolderHandoff.handOff", () => {
  it.live("stops the copy where it is when the prompt is stopped, and leaves nothing", () =>
    Effect.gen(function* () {
      const state = yield* stateFolder;
      const interrupted = yield* Deferred.make<void>();
      const stop = yield* Deferred.make<void>();
      const failed = yield* Effect.gen(function* () {
        const folder = yield* FolderHandoff;
        const handing = yield* folder
          .handOff(projectAt("/home/a/app"), yield* attemptOf("mend-acp-1", "/home/a/app"), stop)
          .pipe(Effect.flip, Effect.forkChild);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(stop, undefined);
        return yield* Fiber.join(handing);
      }).pipe(Effect.provide(processIn(state, captureHeld(interrupted))));
      expect(failed._tag).toBe("HandoffStopped");
      expect(yield* Deferred.isDone(interrupted)).toBe(true);
      expect(yield* handOffCalls).toEqual([]);
      expect(filesIn(state)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
  );

  it.live("uploads nothing and keeps no attempt when the stop came as the copy finished", () =>
    Effect.gen(function* () {
      const state = yield* stateFolder;
      const top = countedCheckout(world());
      const stop = yield* Deferred.make<void>();
      const failed = yield* Effect.gen(function* () {
        const folder = yield* FolderHandoff;
        return yield* folder
          .handOff(projectAt(top), yield* attemptOf("mend-acp-1", top), stop)
          .pipe(Effect.flip);
      }).pipe(
        Effect.provide(
          processIn(
            state,
            Layer.effect(
              CheckoutCapture,
              Effect.map(Effect.service(CheckoutCapture), (real) =>
                CheckoutCapture.of({
                  // The person stops the prompt just as the copy is packed.
                  capture: (job) =>
                    real.capture(job).pipe(Effect.tap(() => Deferred.succeed(stop, undefined))),
                }),
              ),
            ).pipe(Layer.provide(CheckoutCapture.layerInProcess)),
          ),
        ),
      );
      expect(failed._tag).toBe("HandoffStopped");
      expect(yield* handOffCalls).toEqual([]);
      expect(filesIn(state)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
  );

  it.live(
    "records the attempt, private, before the upload, and clears it only with the first turn",
    () =>
      Effect.gen(function* () {
        const state = yield* stateFolder;
        const top = countedCheckout(world());
        const memory = yield* MendMemory;
        const gate = yield* Deferred.make<void>();
        yield* memory.holdHandoffs(gate);
        const handing = yield* promptIn(state, "mend-acp-1", top, { turn: false }).pipe(
          Effect.forkChild,
        );
        yield* uploading();
        // While Mend makes the session, the row says so and the bundle waits beside it.
        expect(yield* rowsIn(state)).toEqual([
          { localId: "mend-acp-1", sessionId: null, pending: true },
        ]);
        const [bundle] = bundlesIn(state);
        const directory = path.join(state, "sessions");
        expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
        expect(fs.statSync(path.join(directory, bundle ?? "")).mode & 0o777).toBe(0o600);
        yield* Deferred.succeed(gate, undefined);
        const handed = yield* Fiber.join(handing);
        // Mend answered; no turn yet: the next prompt could still have to start afresh.
        expect(yield* rowsIn(state)).toEqual([
          { localId: "mend-acp-1", sessionId: handed.sessionId, pending: true },
        ]);
        expect(bundlesIn(state)).toEqual([bundle]);
        yield* Effect.provide(handed.started ?? Effect.void, processIn(state));
        expect(yield* rowsIn(state)).toEqual([
          { localId: "mend-acp-1", sessionId: handed.sessionId, pending: false },
        ]);
        expect(bundlesIn(state)).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
    30_000,
  );

  it.live(
    "ends the wait for Mend's answer at once on a stop or a signal, and keeps the attempt",
    () =>
      Effect.gen(function* () {
        const state = yield* stateFolder;
        const top = countedCheckout(world());
        const memory = yield* MendMemory;
        // Mend takes the upload and does not answer.
        yield* memory.holdHandoffs(yield* Deferred.make<void>());
        const stop = yield* Deferred.make<void>();
        const stopped = yield* Effect.gen(function* () {
          const folder = yield* FolderHandoff;
          const handing = yield* folder
            .handOff(projectAt(top), yield* attemptOf("mend-acp-1", top), stop)
            .pipe(Effect.flip, Effect.forkChild);
          yield* uploading(1);
          yield* Deferred.succeed(stop, undefined);
          return yield* Fiber.join(handing).pipe(Effect.timeout(Duration.seconds(2)));
        }).pipe(Effect.provide(processIn(state)));
        expect(stopped._tag).toBe("HandoffStopped");
        const signalled = yield* promptIn(state, "mend-acp-2", top).pipe(Effect.forkChild);
        yield* uploading(2);
        yield* Fiber.interrupt(signalled).pipe(Effect.timeout(Duration.seconds(2)));
        // Both attempts may have reached Mend: the thread's latest stays for its next prompt.
        expect((yield* rowsIn(state)).every((row) => row.pending && row.sessionId === null)).toBe(
          true,
        );
        expect(bundlesIn(state).length).toBeGreaterThan(0);
      }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
    30_000,
  );

  it.live("keeps no attempt for a tool that names no thread: no next process could find it", () =>
    Effect.gen(function* () {
      const state = yield* stateFolder;
      const top = countedCheckout(world());
      const handed = yield* Effect.gen(function* () {
        const folder = yield* FolderHandoff;
        const stop = yield* Deferred.make<void>();
        return yield* folder.handOff(projectAt(top), yield* attemptOf("mend-acp-1", top), stop);
      }).pipe(Effect.provide(processIn(state, CheckoutCapture.layerInProcess, null)));
      expect(handed.sessionId).toBe("session-1");
      expect(bundlesIn(state)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
  );
});

describe("a thread's next process after a first prompt killed mid-upload", () => {
  for (const received of [true, false]) {
    it.live(
      received
        ? "joins the session Mend made from the killed upload, with the folder unchanged"
        : "makes the one session when the killed upload never reached Mend",
      () =>
        Effect.gen(function* () {
          const state = yield* stateFolder;
          const top = countedCheckout(world());
          const first = yield* killedMidUpload(state, top, { received });
          const handed = yield* promptIn(state, "mend-acp-next", top);
          expect(yield* sessionsInMend).toEqual(["session-1"]);
          expect(handed.sessionId).toBe("session-1");
          expect(handed.replayed).toBe(received);
          // The same snapshot went again: the folder had not changed.
          expect((yield* handOffCalls).at(-1)?.snapshot).toBe(first.snapshot);
          expect(yield* rowsIn(state)).toEqual([
            { localId: "mend-acp-next", sessionId: "session-1", pending: false },
          ]);
          expect(bundlesIn(state)).toEqual([]);
        }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
      30_000,
    );
  }

  it.live(
    "starts from the folder as it is now when it changed, and stops the earlier session first",
    () =>
      Effect.gen(function* () {
        const state = yield* stateFolder;
        const top = countedCheckout(world());
        const memory = yield* MendMemory;
        const first = yield* killedMidUpload(state, top, { received: true });
        // The person fixes a typo before prompting again.
        fs.writeFileSync(path.join(top, "notes.txt"), "fixed\n");
        const reports: Array<Superseded & { readonly handoffsBefore: number }> = [];
        const handed = yield* promptIn(state, "mend-acp-next", top, { reports });
        expect(yield* sessionsInMend).toEqual(["session-1", "session-2"]);
        expect(handed.sessionId).toBe("session-2");
        expect(yield* memory.stopped).toEqual(["session-1"]);
        // Reported before the new session was asked for: the kill's, the unheld re-send.
        expect(reports).toEqual([
          { sessionId: "session-1", outcome: "stopped", handoffsBefore: 2 },
        ]);
        const calls = yield* handOffCalls;
        expect(
          calls.slice(-2).map((call) => [call.snapshot === first.snapshot, call.hold]),
        ).toEqual([
          [true, false],
          [false, true],
        ]);
        expect(yield* fileInLastHandoff(top, "notes.txt")).toBe("fixed\n");
        expect(yield* rowsIn(state)).toEqual([
          { localId: "mend-acp-next", sessionId: "session-2", pending: false },
        ]);
        expect(bundlesIn(state)).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
    30_000,
  );

  it.live(
    "leaves the earlier session alone when an agent ran in it meanwhile",
    () =>
      Effect.gen(function* () {
        const state = yield* stateFolder;
        const top = countedCheckout(world());
        const mend = yield* MendApi;
        const first = yield* killedMidUpload(state, top, { received: true });
        // Someone opened the session in Mend and started its agent.
        yield* mend.launchConversation(Option.getOrThrow(first.made).sessionId, {
          model: null,
          effort: null,
          permissionMode: undefined,
        });
        fs.writeFileSync(path.join(top, "notes.txt"), "fixed\n");
        const reports: Array<Superseded & { readonly handoffsBefore: number }> = [];
        const handed = yield* promptIn(state, "mend-acp-next", top, { reports });
        expect(handed.sessionId).toBe("session-2");
        expect(reports.map((report) => report.outcome)).toEqual(["in-use"]);
        expect(yield* stopCalls).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
    30_000,
  );

  it.live(
    "reads the session again before each retry of a refused stop",
    () =>
      Effect.gen(function* () {
        const state = yield* stateFolder;
        const top = countedCheckout(world());
        const memory = yield* MendMemory;
        const mend = yield* MendApi;
        const first = yield* killedMidUpload(state, top, { received: true });
        yield* memory.refuseStops(1);
        fs.writeFileSync(path.join(top, "notes.txt"), "fixed\n");
        // While the refused stop waits to be sent again, someone starts the session's agent.
        yield* stopCalls.pipe(
          Effect.repeat({
            until: (calls) => calls.length === 1,
            schedule: Schedule.spaced(Duration.millis(5)),
          }),
          Effect.andThen(
            mend.launchConversation(Option.getOrThrow(first.made).sessionId, {
              model: null,
              effort: null,
              permissionMode: undefined,
            }),
          ),
          Effect.forkChild,
        );
        const reports: Array<Superseded & { readonly handoffsBefore: number }> = [];
        yield* promptIn(state, "mend-acp-next", top, { reports });
        expect(reports.map((report) => report.outcome)).toEqual(["in-use"]);
        expect(yield* stopCalls).toHaveLength(1);
        expect(yield* memory.stopped).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
    30_000,
  );

  it.live(
    "sends a refused stop again a few times, then starts the new session anyway",
    () =>
      Effect.gen(function* () {
        const state = yield* stateFolder;
        const top = countedCheckout(world());
        const memory = yield* MendMemory;
        yield* killedMidUpload(state, top, { received: true });
        yield* memory.refuseStops(100);
        fs.writeFileSync(path.join(top, "notes.txt"), "fixed\n");
        const reports: Array<Superseded & { readonly handoffsBefore: number }> = [];
        const handed = yield* promptIn(state, "mend-acp-next", top, { reports });
        expect(handed.sessionId).toBe("session-2");
        expect(reports.map((report) => report.outcome)).toEqual(["not-stopped"]);
        // The first stop and three more, then no more.
        expect(yield* stopCalls).toHaveLength(4);
      }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
    30_000,
  );

  it.live(
    "fails the prompt and keeps the attempt when its kept copy is not a plain file",
    () =>
      Effect.gen(function* () {
        const state = yield* stateFolder;
        const top = countedCheckout(world());
        yield* killedMidUpload(state, top, { received: false });
        const [bundle] = bundlesIn(state);
        const kept = path.join(state, "sessions", bundle ?? "");
        fs.renameSync(kept, `${kept}.real`);
        fs.symlinkSync(`${kept}.real`, kept);
        fs.writeFileSync(path.join(top, "notes.txt"), "fixed\n");
        const failed = yield* promptIn(state, "mend-acp-next", top).pipe(Effect.flip);
        expect(failed._tag).toBe("FolderRefused");
        expect(yield* rowsIn(state)).toEqual([
          { localId: "mend-acp-next", sessionId: null, pending: true },
        ]);
        expect((yield* handOffCalls).length).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
    30_000,
  );

  it.live(
    "drops an attempt past its time and copies the folder afresh",
    () =>
      Effect.gen(function* () {
        const state = yield* stateFolder;
        const top = countedCheckout(world());
        const first = yield* killedMidUpload(state, top, {
          received: false,
          updatedAt: new Date(Date.now() - Duration.toMillis(PENDING_FOR) - 60_000).toISOString(),
        });
        yield* promptIn(state, "mend-acp-next", top);
        const calls = yield* handOffCalls;
        expect(calls).toHaveLength(1);
        expect(calls[0]?.snapshot).not.toBe(first.snapshot);
        expect(bundlesIn(state)).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
    30_000,
  );

  it.live(
    "drops an attempt whose bundle is gone and copies the folder afresh",
    () =>
      Effect.gen(function* () {
        const state = yield* stateFolder;
        const top = countedCheckout(world());
        const first = yield* killedMidUpload(state, top, { received: false });
        for (const bundle of bundlesIn(state)) fs.rmSync(path.join(state, "sessions", bundle));
        yield* promptIn(state, "mend-acp-next", top);
        const calls = yield* handOffCalls;
        expect(calls).toHaveLength(1);
        expect(calls[0]?.snapshot).not.toBe(first.snapshot);
        expect((yield* rowsIn(state)).map((row) => row.localId)).toEqual(["mend-acp-next"]);
      }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
    30_000,
  );
});

describe("a first prompt stopped after Mend answered, before its first turn", () => {
  it.live(
    "starts the next prompt from the folder as it is now, and stops the answered session",
    () =>
      Effect.gen(function* () {
        const state = yield* stateFolder;
        const top = countedCheckout(world());
        const memory = yield* MendMemory;
        // Mend answered within bb's grace; the person had stopped the prompt: no turn was sent.
        const first = yield* promptIn(state, "mend-acp-first", top, { turn: false });
        expect(first.sessionId).toBe("session-1");
        fs.writeFileSync(path.join(top, "notes.txt"), "fixed\n");
        const reports: Array<Superseded & { readonly handoffsBefore: number }> = [];
        const handed = yield* promptIn(state, "mend-acp-next", top, { reports });
        expect(handed.sessionId).toBe("session-2");
        expect(yield* memory.stopped).toEqual(["session-1"]);
        // The answered session was known from the row: nothing was sent again to learn it.
        expect(reports).toEqual([
          { sessionId: "session-1", outcome: "stopped", handoffsBefore: 1 },
        ]);
        expect(yield* fileInLastHandoff(top, "notes.txt")).toBe("fixed\n");
        expect(yield* rowsIn(state)).toEqual([
          { localId: "mend-acp-next", sessionId: "session-2", pending: false },
        ]);
      }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
    30_000,
  );

  it.live(
    "continues the answered session when the folder is unchanged",
    () =>
      Effect.gen(function* () {
        const state = yield* stateFolder;
        const top = countedCheckout(world());
        yield* promptIn(state, "mend-acp-first", top, { turn: false });
        const handed = yield* promptIn(state, "mend-acp-next", top);
        expect(handed.sessionId).toBe("session-1");
        expect(handed.replayed).toBe(true);
        expect(yield* stopCalls).toEqual([]);
        expect(yield* sessionsInMend).toEqual(["session-1"]);
        expect(yield* rowsIn(state)).toEqual([
          { localId: "mend-acp-next", sessionId: "session-1", pending: false },
        ]);
        expect(bundlesIn(state)).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
    30_000,
  );

  it.live(
    "joins the answered session as it is when an agent ran in it since",
    () =>
      Effect.gen(function* () {
        const state = yield* stateFolder;
        const top = countedCheckout(world());
        const mend = yield* MendApi;
        fs.writeFileSync(path.join(top, ".env"), "TOKEN=local\n");
        const first = yield* promptIn(state, "mend-acp-first", top, { turn: false });
        expect(first.leftOut.map((left) => left.path)).toEqual([".env"]);
        yield* mend.launchConversation(first.sessionId, {
          model: null,
          effort: null,
          permissionMode: undefined,
        });
        fs.writeFileSync(path.join(top, "notes.txt"), "fixed\n");
        const handed = yield* promptIn(state, "mend-acp-next", top);
        expect(handed.sessionId).toBe("session-1");
        // The copy takes the left-out files of the copy the session was made from.
        expect(handed.leftOut.map((left) => left.path)).toEqual([".env"]);
        expect(yield* stopCalls).toEqual([]);
        expect(yield* sessionsInMend).toEqual(["session-1"]);
      }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
    30_000,
  );

  it.live(
    "keeps the copy when the session's row cannot be written as an ordinary one",
    () =>
      Effect.gen(function* () {
        const state = yield* stateFolder;
        const top = countedCheckout(world());
        // The disk takes every write but the one that would make the row ordinary.
        const ordinaryRowFails = Layer.effect(
          Registry,
          Effect.map(Effect.service(Registry), (real) =>
            Registry.of({
              ...real,
              put: (row) =>
                row.pending === undefined && row.sessionId !== null
                  ? Effect.fail(
                      new RegistryError({
                        operation: "write a session",
                        message: "the disk is full",
                        cause: null,
                      }),
                    )
                  : real.put(row),
            }),
          ),
        ).pipe(Layer.provide(Registry.layer));
        yield* Effect.gen(function* () {
          const folder = yield* FolderHandoff;
          const stop = yield* Deferred.make<void>();
          const handed = yield* folder.handOff(
            projectAt(top),
            yield* attemptOf("mend-acp-1", top),
            stop,
          );
          if (handed.started !== null) yield* handed.started;
        }).pipe(
          Effect.provide(
            processIn(state, CheckoutCapture.layerInProcess, THREAD, ordinaryRowFails),
          ),
        );
        expect(yield* rowsIn(state)).toEqual([
          { localId: "mend-acp-1", sessionId: "session-1", pending: true },
        ]);
        expect(bundlesIn(state)).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
    30_000,
  );
});

describe("a send of an attempt Mend may have made, refused", () => {
  it.live(
    "keeps the attempt through a refused send, and the next send finds the session",
    () =>
      Effect.gen(function* () {
        const state = yield* stateFolder;
        const top = countedCheckout(world());
        const memory = yield* MendMemory;
        // Mend makes the session, and its answer is lost; the retry is refused a handoff slot.
        yield* memory.failHandoffs(["lost", BUDGET_REFUSED]);
        const lost = yield* promptIn(state, "mend-acp-1", top).pipe(Effect.flip);
        expect(lost._tag).toBe("MendUnreachable");
        const refused = yield* promptIn(state, "mend-acp-2", top).pipe(Effect.flip);
        expect(refused._tag).toBe("MendRefused");
        expect(yield* rowsIn(state)).toEqual([
          { localId: "mend-acp-2", sessionId: null, pending: true },
        ]);
        expect(bundlesIn(state)).toHaveLength(1);
        const handed = yield* promptIn(state, "mend-acp-3", top);
        expect(handed.sessionId).toBe("session-1");
        expect(handed.replayed).toBe(true);
        expect(yield* sessionsInMend).toEqual(["session-1"]);
      }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
    30_000,
  );

  it.live(
    "ends the attempt when Mend says the snapshot was not admitted",
    () =>
      Effect.gen(function* () {
        const state = yield* stateFolder;
        const top = countedCheckout(world());
        const memory = yield* MendMemory;
        yield* memory.failHandoffs([
          new MendRefused({
            operation: "handoff",
            tag: "HandoffRefused",
            reason: "base-unknown",
            message: "this handoff's base is not on the server · nothing was created",
          }),
        ]);
        const refused = yield* promptIn(state, "mend-acp-1", top).pipe(Effect.flip);
        expect(refused._tag).toBe("MendRefused");
        expect(yield* rowsIn(state)).toEqual([]);
        expect(bundlesIn(state)).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
    30_000,
  );
});

describe("the start-up sweep", () => {
  it.live(
    "clears attempts and bundles past their time, and keeps the recent ones",
    () =>
      Effect.gen(function* () {
        const state = yield* stateFolder;
        const top = countedCheckout(world());
        const old = new Date(Date.now() - Duration.toMillis(PENDING_FOR) - 60_000);
        yield* killedMidUpload(state, top, { received: false, updatedAt: old.toISOString() });
        const directory = path.join(state, "sessions");
        // A process killed between its bundle and its row: a bundle no row names, old and new.
        fs.writeFileSync(path.join(directory, "mend-acp-lost.old.bundle"), "x", { mode: 0o600 });
        fs.utimesSync(path.join(directory, "mend-acp-lost.old.bundle"), old, old);
        fs.writeFileSync(path.join(directory, "mend-acp-lost.new.bundle"), "x", { mode: 0o600 });
        // A new process starts: its sweep runs while it waits for the tool.
        const left = yield* Effect.gen(function* () {
          yield* FolderHandoff;
          return yield* Effect.sync(() => filesIn(state)).pipe(
            Effect.repeat({
              until: (files) => files.length === 1 && files[0] === "mend-acp-lost.new.bundle",
              schedule: Schedule.spaced(Duration.millis(20)),
            }),
            Effect.timeout(Duration.seconds(10)),
          );
        }).pipe(Effect.provide(processIn(state)));
        expect(left).toEqual(["mend-acp-lost.new.bundle"]);
      }).pipe(Effect.scoped, Effect.provide(layerMendMemory)),
    30_000,
  );
});
