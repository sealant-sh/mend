import { SessionCreateActions, LaunchActions } from "@mend/sessions";
import { it } from "@mend/test-ci/effect-vitest";
import { Effect, Stream } from "effect";
import { SqlError } from "effect/sql";
import { describe, expect } from "vitest";

import { lifecycleLayer } from "./engine/capture-fixture.ts";
import { recordingProtocolHostLayer, setup, withEngineEffect } from "./engine/fixture.ts";

/** What a query reads when Postgres restarts under it: the repos turn it into a defect. */
const connectionLost = new SqlError.SqlError({
  reason: new SqlError.ConnectionError({
    cause: new Error("connection lost"),
    message: "connection lost",
  }),
});

describe("supervising a session's run while storage blips", () => {
  // SLNT-1478: one storage failure while following the run ended its supervision as a defect,
  // which failed a healthy session ("supervision died").
  it.live("follows the run again once storage answers, and fails nothing", () => {
    let follows = 0;
    const platform = lifecycleLayer([], {
      captureOps: {
        record: () =>
          Stream.suspend(() => {
            follows += 1;
            return follows === 1 ? Stream.die(connectionLost) : Stream.never;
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
          const followedAgain = () => follows >= 2;
          for (let tries = 0; tries < 500 && !followedAgain(); tries += 1)
            yield* Effect.sleep("10 millis");
          expect(follows).toBe(2);
          const now = world.sessions.get(session.id);
          expect(now?.settledAt).toBeNull();
          expect(now?.summary ?? "").not.toContain("supervision died");
          const agents = [...world.processes.values()].filter(
            (row) => row.sessionId === session.id && row.kind === "agent-protocol",
          );
          expect(agents.map((row) => row.exitedAt)).toEqual([null]);
        }),
      { sealantLayer: platform, protocolHostLayer: recordingProtocolHostLayer([], []) },
    );
  });
});
