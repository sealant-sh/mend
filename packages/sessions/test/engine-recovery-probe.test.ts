import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { SessionId, SessionProcessId } from "@mend/domain";
import { SealantClient, SealantPlatformError } from "@mend/sealant";
import { ProtocolHost, SessionEngine } from "@mend/sessions";
import type { CreateOptions } from "@sealant/sdk";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";

import {
  makeWorld,
  recordingProtocolHostLayer,
  sealantLaunchLayer,
  setup,
  withPreparedEngineEffect,
  type World,
} from "./engine/fixture.ts";

/**
 * After a restart Mend probes each protocol agent that was live, then hosts it again. A probe the
 * platform did not answer says nothing of the agent: only the platform's word that the run is gone
 * gives it up.
 */

const liveProtocolAgents = (world: World, sessionId: SessionId) =>
  [...world.processes.values()].filter(
    (row) => row.sessionId === sessionId && row.kind === "agent-protocol" && row.exitedAt === null,
  );

/** A world whose protocol agent was live when Mend went down: the platform outlives it. */
const restartedWorld = async () => {
  const world = makeWorld();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mend-recovery-probe-"));
  const created: Array<CreateOptions> = [];
  const platform = sealantLaunchLayer(
    created,
    undefined,
    [],
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    [],
  );
  const sessionId = await Effect.runPromise(
    withPreparedEngineEffect(
      (w, dir) => setup(dir, w),
      (_world, _tmp, project) =>
        Effect.gen(function* () {
          const engine = yield* SessionEngine;
          const session = yield* engine.provision({
            projectId: project.id,
            harness: "claude",
            label: null,
            name: null,
            ownerUserId: "user-fixture",
            start: { kind: "base", base: null },
          });
          yield* engine.launchProtocol(
            session.id,
            { mode: "protocol", permissionMode: "bypass" },
            "user-fixture",
          );
          return session.id;
        }),
      {
        fixture: { world, tmp },
        sealantLayer: platform,
        protocolHostLayer: recordingProtocolHostLayer([], []),
      },
    ),
  );
  const [survivor] = liveProtocolAgents(world, sessionId);
  if (survivor === undefined) throw new Error("no protocol agent survived the restart");
  return { world, tmp, platform, survivor };
};

/** A host that records what boot recovery hosts again. */
const rehydratingHost = (rehydrated: Array<SessionProcessId>) =>
  Layer.effect(
    ProtocolHost,
    Effect.map(ProtocolHost, (original) => ({
      ...original,
      rehydrate: (input: Parameters<ProtocolHost["Service"]["rehydrate"]>[0]) =>
        Effect.sync(() => void rehydrated.push(input.process.id)),
    })),
  ).pipe(Layer.provide(recordingProtocolHostLayer([], [])));

/** The survivor's probe answers `answers` in turn (an error, or the platform's own answer). */
const probedPlatform = (
  platform: Layer.Layer<SealantClient>,
  ptyId: string | null,
  answers: Array<SealantPlatformError | "answer">,
  probes: { count: number },
) =>
  Layer.effect(
    SealantClient,
    Effect.map(SealantClient, (inner) => ({
      ...inner,
      sessionStatus: (workspaceId: string, id: string) =>
        Effect.suspend(() => {
          if (id !== ptyId) return inner.sessionStatus(workspaceId, id);
          probes.count += 1;
          const answer = answers.shift() ?? "answer";
          return answer === "answer" ? inner.sessionStatus(workspaceId, id) : Effect.fail(answer);
        }),
    })),
  ).pipe(Layer.provide(platform));

const until = (done: () => boolean, what: string) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 1000; tries += 1) {
      if (done()) return;
      yield* Effect.sleep("10 millis");
    }
    return yield* Effect.die(new Error(`timed out waiting for ${what}`));
  });

const unreachable = new SealantPlatformError({
  code: "daemon-unreachable",
  status: 503,
  message: "the workspace daemon did not answer",
  cause: null,
});

describe("boot recovery of a protocol agent", () => {
  it("asks again after a probe the platform did not answer, and hosts the agent once it does", async () => {
    const { world, tmp, platform, survivor } = await restartedWorld();
    const rehydrated: Array<SessionProcessId> = [];
    const probes = { count: 0 };
    try {
      await Effect.runPromise(
        withPreparedEngineEffect(
          () => Effect.void,
          () =>
            until(() => rehydrated.length > 0, "the agent hosted again").pipe(
              Effect.andThen(
                Effect.sync(() => {
                  expect(rehydrated).toEqual([survivor.id]);
                  expect(probes.count).toBeGreaterThanOrEqual(2);
                  expect(world.processes.get(survivor.id)?.exitedAt ?? null).toBeNull();
                }),
              ),
            ),
          {
            fixture: { world, tmp },
            sealantLayer: probedPlatform(
              platform,
              survivor.sealantSessionId,
              [unreachable],
              probes,
            ),
            protocolHostLayer: rehydratingHost(rehydrated),
          },
        ),
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("gives the agent up only when the platform says its run is gone", async () => {
    const { world, tmp, platform, survivor } = await restartedWorld();
    const rehydrated: Array<SessionProcessId> = [];
    const probes = { count: 0 };
    const gone = new SealantPlatformError({
      code: "SessionNotFound",
      status: 404,
      message: "no such session",
      cause: null,
    });
    try {
      await Effect.runPromise(
        withPreparedEngineEffect(
          () => Effect.void,
          () =>
            until(() => probes.count >= 1, "the probe").pipe(
              Effect.andThen(Effect.sleep("200 millis")),
              Effect.andThen(
                Effect.sync(() => {
                  // A 404 is an answer, not an outage: nothing to host again.
                  expect(rehydrated).toEqual([]);
                }),
              ),
            ),
          {
            fixture: { world, tmp },
            sealantLayer: probedPlatform(platform, survivor.sealantSessionId, [gone], probes),
            protocolHostLayer: rehydratingHost(rehydrated),
          },
        ),
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});
