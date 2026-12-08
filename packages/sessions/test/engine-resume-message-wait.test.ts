// SLNT-1666: a message sent to a stopped conversation waits on the server for the agent its resume
// brings up, so the request that sent it answers before the workspace is built. The resume says it
// is a conversation start once admitted, before its workspace exists; one that fails ends what
// waited for it and leaves the session reading why.

import { SessionId } from "@mend/domain";
import {
  type SessionProcess,
  WAITING_TURN_NOT_STARTED,
  WAITING_TURN_STOPPED,
} from "@mend/domain/workbench";
import { SealantPlatformError } from "@mend/sealant";
import { LaunchActions, SessionCreateActions } from "@mend/sessions";
import { it } from "@mend/test-ci/effect-vitest";
import { Deferred, Effect, Exit, Fiber } from "effect";
import { describe, expect } from "vitest";

import { lifecycleLayer } from "./engine/capture-fixture.ts";
import { signalledFixture } from "./engine/clock-fixture.ts";
import {
  conversationStubLayer,
  recordingProtocolHostLayer,
  setup,
  withPreparedEngineEffect,
} from "./engine/fixture.ts";

const BUILD_FAILED = "workspace image build failed: the Docker service exited";

describe("a message to a stopped conversation, while its resume builds (SLNT-1666)", () => {
  for (const stopped of [false, true]) {
    it.effect(
      stopped
        ? "a resume stopped before its workspace is up ends what waited as stopped, in the stop's words"
        : "the resume is a conversation start before its workspace exists; failing, it ends what waited and the session reads why",
      () =>
        Effect.gen(function* () {
          const createAsked = yield* Deferred.make<void>();
          const createAnswered = yield* Deferred.make<void>();
          const { world, tmp } = yield* signalledFixture("mend-resume-wait-");
          const attached: Array<{
            readonly process: SessionProcess;
            readonly sessionId: string;
          }> = [];
          const ended: Array<{
            readonly sessionId: SessionId;
            readonly status: "cancelled" | "failed";
            readonly error: string;
          }> = [];
          let resuming = false;
          yield* withPreparedEngineEffect(
            (_world, dir) => setup(dir, world),
            (_world, _dir, project) =>
              Effect.gen(function* () {
                const sessionCreateActions = yield* SessionCreateActions;
                const launchActions = yield* LaunchActions;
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
                const before = world.sessions.get(session.id);
                expect(before?.settledAt).not.toBeNull();

                // The stop ended what waited for the first agent: only the resume's ends count.
                ended.length = 0;
                resuming = true;
                const resume = yield* launchActions
                  .resumeSession(session.id, null, false, "user-fixture")
                  .pipe(Effect.forkChild);
                // A message can wait for this resume's agent now, while its workspace is still
                // being made: the request that resumed the session answers here.
                yield* launchActions.awaitConversationStart(session.id);
                yield* Deferred.await(createAsked);
                expect(world.sessions.get(session.id)?.settledAt).not.toBeNull();
                expect(launchActions.launchUnderWay(session.id)).toBe(true);
                expect(ended).toEqual([]);

                if (stopped) {
                  yield* launchActions.stop(session.id, "stopped by the person");
                  // A launch the Stop cancelled only stands down: no message waits for it.
                  const waiting = yield* launchActions
                    .awaitConversationStart(session.id)
                    .pipe(Effect.forkChild);
                  yield* Effect.yieldNow;
                  expect(waiting.pollUnsafe()).toBeUndefined();
                  yield* Fiber.interrupt(waiting);
                }
                yield* Deferred.succeed(createAnswered, undefined);
                const result = yield* Fiber.await(resume);
                expect(Exit.isFailure(result)).toBe(true);

                const after = world.sessions.get(session.id);
                if (stopped) {
                  expect(ended.at(-1)).toEqual({
                    sessionId: session.id,
                    status: "cancelled",
                    error: WAITING_TURN_STOPPED,
                  });
                  expect(after?.summary ?? "").not.toContain(BUILD_FAILED);
                } else {
                  expect(ended).toContainEqual({
                    sessionId: session.id,
                    status: "failed",
                    error: WAITING_TURN_NOT_STARTED,
                  });
                  expect(after?.status).toBe("failed");
                  expect(after?.summary).toContain(BUILD_FAILED);
                }
                expect(after?.settledAt).not.toBeNull();
                expect(attached).toHaveLength(1);
              }),
            {
              fixture: { world, tmp },
              sealantLayer: lifecycleLayer([], {
                captureOps: {
                  beforeCreate: () =>
                    Effect.suspend(() =>
                      resuming
                        ? Deferred.succeed(createAsked, undefined).pipe(
                            Effect.andThen(Deferred.await(createAnswered)),
                            Effect.andThen(
                              Effect.fail(
                                new SealantPlatformError({
                                  code: "workspace_build_failed",
                                  status: 500,
                                  message: BUILD_FAILED,
                                  cause: null,
                                }),
                              ),
                            ),
                          )
                        : Effect.void,
                    ),
                },
              }),
              protocolHostLayer: recordingProtocolHostLayer(attached, []),
              conversationLayer: conversationStubLayer({
                admissions: {
                  endWaitingTurns: (sessionId, end) =>
                    Effect.sync(() => {
                      ended.push({ sessionId, ...end });
                      return 0;
                    }),
                },
              }),
            },
          );
        }),
    );
  }
});
