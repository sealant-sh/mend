import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@mend/domain";
import { Deferred, Effect, Fiber, Layer } from "effect";

import { CheckoutCapture } from "../src/capture.ts";
import { FolderHandoff, type FolderProject } from "../src/folder.ts";
import { AcpSettings } from "../src/settings.ts";
import { layerMendMemory, MendMemory } from "./support/mend-memory.ts";

const Settings: Layer.Layer<AcpSettings> = Layer.succeed(
  AcpSettings,
  AcpSettings.of({
    harness: "codex",
    project: null,
    client: null,
    mirror: true,
    threadId: null,
    bb: false,
    approvals: null,
    stateDirectory: os.tmpdir(),
    version: "test",
  }),
);

const Folder = FolderHandoff.layerNoDeps.pipe(
  Layer.provide(Layer.mergeAll(layerMendMemory, Settings, CheckoutCapture.layerInProcess)),
);

/** A git checkout whose origin carries a token, removed with the test. */
const checkoutWithToken = Effect.acquireRelease(
  Effect.sync(() => {
    const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mend-acp-folder-")));
    execFileSync("git", ["init", "-q", top]);
    execFileSync("git", [
      "-C",
      top,
      "remote",
      "add",
      "origin",
      "https://ana:ghp_secret123@github.com/acme/other.git",
    ]);
    return top;
  }),
  (top) => Effect.sync(() => fs.rmSync(top, { recursive: true, force: true })),
);

describe("FolderHandoff", () => {
  it.effect("refuses a folder no project matches without repeating its origin's token", () =>
    Effect.gen(function* () {
      const top = yield* checkoutWithToken;
      const folder = yield* FolderHandoff;
      const refused = yield* folder.projectOf(top).pipe(Effect.flip);
      expect(refused._tag).toBe("FolderRefused");
      expect(refused.message).toContain("mend adopt https://github.com/acme/other.git");
      expect(refused.message).not.toContain("ghp_secret123");
      expect(refused.message).not.toContain("ana:");
    }).pipe(Effect.scoped, Effect.provide(Folder)),
  );
});

/** A folder as `projectOf` would give it, for the memory Mend's one project. */
const FOLDER_PROJECT: FolderProject = {
  checkout: {
    top: "/home/a/app",
    gitDir: "/home/a/app/.git",
    commonDir: "/home/a/app/.git",
    originUrl: null,
  },
  project: { id: ProjectId.make("project-1"), name: "app", originUrl: null, defaultBranch: "main" },
};

/** A capture that runs until it is interrupted, and says so. */
const captureHeld = (interrupted: Deferred.Deferred<void>) =>
  Layer.succeed(
    CheckoutCapture,
    CheckoutCapture.of({
      capture: () =>
        Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined))),
    }),
  );

const folderWith = (capture: Layer.Layer<CheckoutCapture>) =>
  FolderHandoff.layerNoDeps.pipe(
    Layer.provideMerge(Layer.mergeAll(layerMendMemory, Settings, capture)),
  );

describe("FolderHandoff.handOff", () => {
  it.effect("stops the copy where it is when the prompt is stopped, and uploads nothing", () =>
    Effect.gen(function* () {
      const interrupted = yield* Deferred.make<void>();
      const stop = yield* Deferred.make<void>();
      const outcome = yield* Effect.gen(function* () {
        const folder = yield* FolderHandoff;
        const mend = yield* MendMemory;
        const handing = yield* folder
          .handOff(FOLDER_PROJECT, "codex", stop, () => Effect.void)
          .pipe(Effect.flip, Effect.forkChild);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(stop, undefined);
        const failed = yield* Fiber.join(handing);
        return {
          failed,
          calls: yield* mend.calls,
          interrupted: yield* Deferred.isDone(interrupted),
        };
      }).pipe(Effect.provide(folderWith(captureHeld(interrupted))));
      expect(outcome.failed._tag).toBe("HandoffStopped");
      expect(outcome.interrupted).toBe(true);
      expect(outcome.calls).toEqual([]);
    }),
  );

  it.effect("uploads nothing when the stop came while the copy finished", () =>
    Effect.gen(function* () {
      const stop = yield* Deferred.make<void>();
      const outcome = yield* Effect.gen(function* () {
        const folder = yield* FolderHandoff;
        const mend = yield* MendMemory;
        const failed = yield* folder
          .handOff(FOLDER_PROJECT, "codex", stop, () => Effect.void)
          .pipe(Effect.flip);
        return { failed, calls: yield* mend.calls };
      }).pipe(
        Effect.provide(
          folderWith(
            Layer.succeed(
              CheckoutCapture,
              CheckoutCapture.of({
                // The person stops the prompt just as the copy is packed.
                capture: () =>
                  Deferred.succeed(stop, undefined).pipe(
                    Effect.as({ bundle: new Uint8Array([1]), leftOut: [] }),
                  ),
              }),
            ),
          ),
        ),
      );
      expect(outcome.failed._tag).toBe("HandoffStopped");
      expect(outcome.calls).toEqual([]);
    }),
  );

  it.effect("records the session even when the process is stopped while Mend makes it", () =>
    Effect.gen(function* () {
      const stop = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const recorded = yield* Deferred.make<string>();
      yield* Effect.gen(function* () {
        const folder = yield* FolderHandoff;
        const mend = yield* MendMemory;
        yield* mend.holdHandoffs(gate);
        const handing = yield* folder
          .handOff(FOLDER_PROJECT, "codex", stop, (handed) =>
            Deferred.succeed(recorded, handed.sessionId).pipe(Effect.asVoid),
          )
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        // The process is told to stop while the upload is in flight.
        const stopping = yield* Fiber.interrupt(handing).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(stopping);
      }).pipe(
        Effect.provide(
          folderWith(
            Layer.succeed(
              CheckoutCapture,
              CheckoutCapture.of({
                capture: () => Effect.succeed({ bundle: new Uint8Array([1]), leftOut: [] }),
              }),
            ),
          ),
        ),
      );
      expect(yield* Deferred.isDone(recorded)).toBe(true);
      expect(yield* Deferred.await(recorded)).toBe("session-1");
    }),
  );
});
