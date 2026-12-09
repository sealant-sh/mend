// SLNT-1669: an image pasted into a stopped conversation answers before the resume's workspace is
// up. Mend keeps the image and places it, once, before the resumed agent is sent any turn; a
// resume that fails keeps it for the next one.

import * as path from "node:path";

import {
  ConversationActions,
  KEPT_PASTED_IMAGES_DIR,
  keptPastedImages,
  LaunchActions,
  ProtocolHost,
  SessionCreateActions,
} from "@mend/sessions";
import { sessionStatePathOf } from "@mend/store";
import { it } from "@mend/test-ci/effect-vitest";
import type { CreateOptions } from "@sealant/sdk";
import { Deferred, Effect, Exit, Fiber, Layer } from "effect";
import { describe, expect } from "vitest";

import { makeMemoryCaptureStore } from "./capture-store-memory.ts";
import { lifecycleLayer } from "./engine/capture-fixture.ts";
import { makeEngineClock, signalWrites } from "./engine/clock-fixture.ts";
import {
  recordingProtocolHostLayer,
  setup,
  withPreparedEngineEffect,
  writtenFiles,
} from "./engine/fixture.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
const AGENT_DID_NOT_START = "the agent did not start";

/** How many of the write execs so far put `file` into a workspace. */
const writesOf = (execCalls: ReadonlyArray<ReadonlyArray<string>>, file: string) =>
  execCalls.filter((argv, index) => writtenFiles(execCalls.slice(index, index + 1)).has(file))
    .length;

describe("an image pasted into a stopped conversation, while its resume builds (SLNT-1669)", () => {
  for (const firstResumeFails of [false, true]) {
    it.effect(
      firstResumeFails
        ? "a resume that fails keeps the image, and the next resume places it before its agent takes a turn, once"
        : "answers before the workspace is up, and places the image before the resumed agent takes a turn, once",
      () =>
        Effect.gen(function* () {
          const created: Array<CreateOptions> = [];
          const execCalls: ReadonlyArray<string>[] = [];
          const createAsked = yield* Deferred.make<void>();
          const createAnswered = yield* Deferred.make<void>();
          const clock = yield* makeEngineClock(["sessions", "processes"], {
            drivesCheckpointWaits: true,
          });
          // What a turn dispatched first would have found: the image's bytes in the workspace, or
          // nothing, each time a newly hosted agent opened dispatch.
          const atDispatch: Array<Uint8Array | null> = [];
          let pasted: string | null = null;
          let blockCreates = false;
          // The resume's executor is still being made: sealant reports nothing running yet.
          let building = false;
          let failOpen = false;
          const hostLayer = Layer.effect(
            ProtocolHost,
            Effect.gen(function* () {
              const host = yield* ProtocolHost;
              return ProtocolHost.of({
                ...host,
                attach: (input) =>
                  Effect.gen(function* () {
                    yield* input.hooks.beforeDispatch?.() ?? Effect.void;
                    if (pasted !== null) {
                      const written = writtenFiles(execCalls).get(pasted);
                      atDispatch.push(written === undefined ? null : new Uint8Array(written));
                    }
                    return yield* host.attach(input);
                  }),
              });
            }),
          ).pipe(Layer.provideMerge(recordingProtocolHostLayer([], [])));
          yield* withPreparedEngineEffect(
            (world, dir) => setup(dir, world),
            (world, _dir, project) =>
              Effect.gen(function* () {
                const sessionCreateActions = yield* SessionCreateActions;
                const launchActions = yield* LaunchActions;
                const conversationActions = yield* ConversationActions;
                const session = yield* sessionCreateActions.provision({
                  projectId: project.id,
                  harness: "codex",
                  label: null,
                  name: null,
                  ownerUserId: "user-fixture",
                  start: { kind: "base", base: null },
                });
                yield* launchActions.launchProtocol(
                  session.id,
                  { mode: "protocol" },
                  "user-fixture",
                );
                yield* launchActions.stop(session.id);
                yield* clock.untilChanged(
                  () => (world.sessions.get(session.id)?.settledAt ?? null) !== null,
                  "the stop's settle",
                );
                // The stand-in platform names every executor `workspace-1`; a real resume's has an
                // id of its own, which the stop's final flush never names.
                world.finalFlushed.delete(session.id);
                const kept = path.join(
                  sessionStatePathOf(project.storePath, session.id),
                  KEPT_PASTED_IMAGES_DIR,
                );

                // Nothing resumes it: there is nowhere to put the image, and nothing keeps it.
                const refused = yield* conversationActions
                  .storePastedImage(session.id, PNG, "user-fixture")
                  .pipe(Effect.flip);
                expect(refused._tag).toBe("SessionNotLiveError");
                expect(yield* keptPastedImages(kept)).toEqual([]);

                blockCreates = true;
                const resume = yield* launchActions
                  .resumeSession(session.id, null, false, "user-fixture")
                  .pipe(Effect.forkChild);
                yield* launchActions.awaitConversationStart(session.id);
                yield* Deferred.await(createAsked);

                // The resume's workspace is still being made, and never will be while this waits:
                // the paste answers all the same, with where the image will be.
                const stored = yield* conversationActions.storePastedImage(
                  session.id,
                  PNG,
                  "user-fixture",
                );
                pasted = stored.path;
                expect(stored.path).toMatch(
                  /^\/workspace\/harness-home\/paste\/\d{8}-\d{6}-[0-9a-f]{8}\.png$/,
                );
                expect(stored.bytes).toBe(PNG.byteLength);
                expect(writesOf(execCalls, stored.path)).toBe(0);
                expect(yield* keptPastedImages(kept)).toHaveLength(1);

                failOpen = firstResumeFails;
                yield* Deferred.succeed(createAnswered, undefined);
                const first = yield* Fiber.await(resume);
                if (firstResumeFails) {
                  expect(Exit.isFailure(first)).toBe(true);
                  // Nothing placed, nothing lost: the next workspace gets it.
                  expect(writesOf(execCalls, stored.path)).toBe(0);
                  expect(yield* keptPastedImages(kept)).toHaveLength(1);
                  blockCreates = false;
                  // The failed launch's executor drains, its final flush recorded as it goes.
                  yield* clock.untilChanged(
                    () => world.finalFlushed.has(session.id),
                    "the failed launch's final flush",
                  );
                  world.finalFlushed.delete(session.id);
                  yield* launchActions.resumeSession(session.id, null, false, "user-fixture");
                } else {
                  expect(Exit.isSuccess(first)).toBe(true);
                }

                expect(atDispatch).toEqual([PNG]);
                expect(writesOf(execCalls, stored.path)).toBe(1);
                expect(yield* keptPastedImages(kept)).toEqual([]);
              }),
            {
              captured: makeMemoryCaptureStore(),
              prepareWorld: (world) => {
                clock.prepareWorld(world);
                signalWrites(world.finalFlushed, clock.changes);
              },
              wrapCaptureChannel: clock.wrapCaptureChannel,
              sealantLayer: lifecycleLayer(created, {
                execCalls,
                captureOps: {
                  status: (stopAsked) => (building || stopAsked ? "stopped" : "ready"),
                  beforeCreate: () =>
                    Effect.suspend(() =>
                      blockCreates
                        ? Effect.sync(() => void (building = true)).pipe(
                            Effect.andThen(Deferred.succeed(createAsked, undefined)),
                            Effect.andThen(Deferred.await(createAnswered)),
                            Effect.ensuring(Effect.sync(() => void (building = false))),
                          )
                        : Effect.void,
                    ),
                  // The first resume's agent never starts: its workspace is up, its launch fails.
                  beforeOpen: () => {
                    if (!failOpen) return;
                    failOpen = false;
                    throw new Error(AGENT_DID_NOT_START);
                  },
                },
              }),
              protocolHostLayer: hostLayer,
            },
          );
        }),
      { timeout: 30_000 },
    );
  }
});
