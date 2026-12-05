import { SealantWorkspaceId, SessionProcessId } from "@mend/domain";
import { SessionProcess } from "@mend/domain/workbench";
import { sealantPlatform, sealantPlatformFrom } from "@mend/sealant/test-client";
import { it } from "@mend/test-ci/effect-vitest";
import type { CreateOptions } from "@sealant/sdk";
import { Cause, Effect, Exit, Layer } from "effect";
import { describe, expect } from "vitest";

import { provisionIn } from "./engine/capture-fixture.ts";
import { makeEngineClock } from "./engine/clock-fixture.ts";
import { now, sealantLaunchLayer, setup, withPreparedEngineEffect } from "./engine/fixture.ts";

/**
 * A launch opens the agent's PTY before any row names it. Until its process row is written, the
 * launch owns that PTY and, for a fresh launch, the executor it runs in: a write that dies there
 * (a store gone, a bug) must close the PTY, or nothing ever would (audit A23).
 */
const recordingSealant = (created: Array<CreateOptions>, stopped: Array<string>) => {
  const opened: Array<string> = [];
  const closed: Array<string> = [];
  const layer = sealantPlatformFrom(
    Effect.map(sealantPlatform, (client) => ({
      ...client,
      openSession: (workspaceId, argv, options) =>
        client
          .openSession(workspaceId, argv, options)
          .pipe(Effect.tap((pty) => Effect.sync(() => opened.push(pty.id)))),
      closeSession: (workspaceId, ptyId) =>
        Effect.sync(() => closed.push(ptyId)).pipe(
          Effect.andThen(client.closeSession(workspaceId, ptyId)),
        ),
    })),
  ).pipe(Layer.provide(sealantLaunchLayer(created, undefined, stopped)));
  return { opened, closed, layer };
};

const storeGone = () => Effect.die(new Error("the store went away"));

/** What the retained case waits on: the process rows the stop's sweep ends. */
const makeProcessClock = makeEngineClock(["processes", "sessions"]);

describe("an agent PTY opened but not yet recorded", () => {
  it.effect("is closed, and its new executor stopped, when the fresh launch's record dies", () =>
    Effect.gen(function* () {
      const created: Array<CreateOptions> = [];
      const stopped: Array<string> = [];
      const sealant = recordingSealant(created, stopped);
      yield* withPreparedEngineEffect(
        (world, tmp) => setup(tmp, world),
        (_world, _tmp, project) =>
          Effect.gen(function* () {
            const { engine, session } = yield* provisionIn(project);
            const exit = yield* Effect.exit(engine.launches.launch(session.id, ["codex"]));

            expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
            expect(sealant.opened).toHaveLength(1);
            expect(sealant.closed).toEqual(sealant.opened);
            expect(stopped).toHaveLength(1);
          }),
        {
          sealantLayer: sealant.layer,
          wrapProcesses: (inner) => ({
            ...inner,
            create: (input) => (input.kind === "agent-pty" ? storeGone() : inner.create(input)),
          }),
        },
      );
    }),
  );

  it.effect("is closed, and the retained executor kept, when a retained launch's record dies", () =>
    Effect.gen(function* () {
      const created: Array<CreateOptions> = [];
      const clock = yield* makeProcessClock;
      const stopped = clock.watched<string>();
      const sealant = recordingSealant(created, stopped);
      let recordDies = false;
      yield* withPreparedEngineEffect(
        (world, tmp) => setup(tmp, world),
        (world, _tmp, project) =>
          Effect.gen(function* () {
            const { engine, session } = yield* provisionIn(project);
            yield* engine.launches.launch(session.id, ["codex"]);
            // A live shell keeps the executor once the agent is stopped: the next launch is a
            // retained one, into the same workspace.
            const shell = new SessionProcess({
              id: SessionProcessId.make("shell-1"),
              sessionId: session.id,
              sealantWorkspaceId: SealantWorkspaceId.make("workspace-1"),
              sealantSessionId: "pty-2",
              sealantRunId: null,
              launchCorrelationId: null,
              serviceId: null,
              attemptOrdinal: null,
              kind: "shell",
              harness: null,
              providerSessionId: null,
              protocolOptions: null,
              label: "shell",
              argv: ["bash", "-i"],
              status: "running",
              exitCode: null,
              workspacePort: null,
              protocol: "tcp",
              hostPort: null,
              createdAt: now(),
              exitedAt: null,
              updatedAt: now(),
            });
            world.processes.set(shell.id, shell);
            yield* engine.launches.stop(session.id);
            yield* clock.untilChanged(
              () =>
                [...world.processes.values()].some(
                  (process) => process.kind === "agent-pty" && process.exitedAt !== null,
                ),
              "the stop's sweep ends the agent's record",
            );

            sealant.opened.length = 0;
            sealant.closed.length = 0;
            recordDies = true;
            const exit = yield* Effect.exit(
              engine.launches.launchFollowUp(
                session.id,
                "Go on.",
                "follow-up:delivery-1",
                "user-fixture",
              ),
            );

            expect(Exit.isFailure(exit)).toBe(true);
            expect(sealant.opened).toHaveLength(1);
            expect(sealant.closed).toEqual(sealant.opened);
            expect(created).toHaveLength(1);
            expect(stopped).toEqual([]);
          }),
        {
          prepareWorld: clock.prepareWorld,
          sealantLayer: sealant.layer,
          wrapProcesses: (inner) => ({
            ...inner,
            create: (input) =>
              recordDies && input.kind === "agent-pty" ? storeGone() : inner.create(input),
          }),
        },
      );
    }),
  );
});
