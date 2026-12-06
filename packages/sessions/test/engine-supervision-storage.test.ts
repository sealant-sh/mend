import { StorageUnavailable } from "@mend/db";
import { SessionCreateActions, LaunchActions } from "@mend/sessions";
import { it } from "@mend/test-ci/effect-vitest";
import type { TimelineEntry } from "@sealant/sdk";
import { Effect, Stream } from "effect";
import { describe, expect } from "vitest";

import { lifecycleLayer } from "./engine/capture-fixture.ts";
import {
  recordingProtocolHostLayer,
  setup,
  withEngineEffect,
  type World,
} from "./engine/fixture.ts";

/** One chunk of the agent's output, which supervision saves the place of as it follows. */
const outputEntry: TimelineEntry = {
  kind: "ioChunk",
  sequence: 1n,
  occurredAt: "2026-12-06T10:00:00.000Z",
  summary: "pty-out",
  data: { stream: 1, byteCount: "12", streamOffset: "0" },
};

/**
 * Launch a protocol session whose run's record carries one chunk and then nothing, so supervision
 * saves one place per follow; `firstSave` answers in place of the first save of that place.
 */
const superviseWithFirstSave = (
  firstSave: Effect.Effect<void, StorageUnavailable>,
  check: (world: World, sessionId: string, follows: () => number) => Effect.Effect<void>,
) => {
  let follows = 0;
  let saves = 0;
  const platform = lifecycleLayer([], {
    captureOps: {
      record: () =>
        Stream.suspend(() => {
          follows += 1;
          return Stream.make(outputEntry).pipe(Stream.concat(Stream.never));
        }),
    },
  });
  return withEngineEffect(
    (world, tmp) =>
      Effect.gen(function* () {
        const project = yield* setup(tmp, world);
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
          { mode: "protocol", permissionMode: "bypass" },
          "user-fixture",
        );
        yield* check(world, session.id, () => follows);
      }),
    {
      sealantLayer: platform,
      protocolHostLayer: recordingProtocolHostLayer([], []),
      wrapSessions: {
        lifecycle: (inner) => ({
          ...inner,
          saveLastSeenSequence: (id, sequence) => {
            saves += 1;
            return saves === 1 ? firstSave : inner.saveLastSeenSequence(id, sequence);
          },
        }),
      },
    },
  );
};

const agentsOf = (world: World, sessionId: string) =>
  [...world.processes.values()].filter(
    (row) => row.sessionId === sessionId && row.kind === "agent-protocol",
  );

describe("supervising a session's run while storage blips", () => {
  // SLNT-1478: one storage failure while following the run ended its supervision as a defect,
  // which failed a healthy session ("supervision died").
  it.live("follows the run again once storage answers, and fails nothing", () =>
    superviseWithFirstSave(
      Effect.fail(
        new StorageUnavailable({
          operation: "SessionLifecycleRepo.saveLastSeenSequence",
          message: "connection lost",
          cause: new Error("connection lost"),
        }),
      ),
      (world, sessionId, follows) =>
        Effect.gen(function* () {
          for (let tries = 0; tries < 500 && follows() < 2; tries += 1)
            yield* Effect.sleep("10 millis");
          expect(follows()).toBe(2);
          const now = world.sessions.get(sessionId);
          expect(now?.settledAt).toBeNull();
          expect(now?.summary ?? "").not.toContain("supervision died");
          expect(agentsOf(world, sessionId).map((row) => row.exitedAt)).toEqual([null]);
        }),
    ),
  );

  // SLNT-1559: only a typed storage failure is waited out. A defect is a bug that fails the same
  // way every time: it is not retried, and it settles the run instead of leaving it live.
  it.live("does not retry a defect, and settles the run it broke", () =>
    superviseWithFirstSave(Effect.die(new Error("broken invariant")), (world, sessionId, follows) =>
      Effect.gen(function* () {
        const ended = () => agentsOf(world, sessionId).every((row) => row.exitedAt !== null);
        for (let tries = 0; tries < 500 && !ended(); tries += 1) yield* Effect.sleep("10 millis");
        expect(ended()).toBe(true);
        expect(follows()).toBe(1);
      }),
    ),
  );
});
