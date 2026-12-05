import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";

import type { PersonExecOptions, PersonSessionOptions } from "@mend/sealant";
import { it } from "@mend/test-ci/effect-vitest";
import type { SessionOptions } from "@sealant/sdk";
import { Effect } from "effect";
import { afterAll, afterEach, beforeAll, describe, expect } from "vitest";

import {
  type ExecAnswer,
  LAUNCHER,
  launched,
  lostReap,
  lostStart,
  withScreens,
} from "./engine/screen-fixture.ts";
import { eventually } from "./screen-world.ts";
import { dockerReady, fixtureImage, type RunningContainer, runContainer } from "./xvnc.ts";

const docker = (...args: ReadonlyArray<string>) =>
  execFileSync("docker", [...args], { encoding: "utf8", timeout: 30_000 });

/** Runs `docker` without blocking the worker, so the calling hook's budget is what bounds it. */
const answered = async (args: ReadonlyArray<string>, input?: string) => {
  const run = promisify(execFile)("docker", [...args]);
  run.child.stdin?.end(input);
  await run;
};

describe.skipIf(!dockerReady)("a screen's lost start, against TigerVNC Xvnc in a container", () => {
  const container = `mend-screen-lost-${process.pid}-${Date.now()}`;
  const running = () =>
    docker("exec", container, "ps", "-e", "-o", "comm=").trim().split("\n").toSorted();
  const IDLE = ["docker-init", "ps", "sleep"];
  const opened: Array<ChildProcess> = [];

  let started: RunningContainer | undefined;

  beforeAll(async () => {
    const image = fixtureImage("screen");
    started = runContainer(container, [
      "-d",
      "--init",
      "--network",
      "none",
      image,
      "sleep",
      "infinity",
    ]);
    await started.started;
    await answered(
      [
        "exec",
        "-i",
        container,
        "sh",
        "-c",
        "mkdir -p /run/mend/bin && cat > /run/mend/bin/mend && chmod 755 /run/mend/bin/mend",
      ],
      '#!/bin/sh\nprintf "%s\\n%s\\n" fullpass viewpass\n',
    );
  }, 660_000);

  afterEach(() => {
    docker(
      "exec",
      container,
      "sh",
      "-c",
      "pkill -KILL -u person; rm -f /tmp/.X10-lock /tmp/.X11-unix/X10",
    );
  });

  afterAll(() => {
    for (const child of opened) child.kill();
    started?.remove();
  });

  /** The platform starts the screen as the container's person, and its answer is still to come. */
  const xvncStarts = (
    argv: ReadonlyArray<string>,
    options: SessionOptions | PersonSessionOptions | undefined,
  ) =>
    argv[3] !== "mend-screen"
      ? Effect.void
      : Effect.callback<void>((resume) => {
          const user = options?.user;
          expect(typeof user === "string" ? user : user?.name).toBe(LAUNCHER);
          const child = spawn("docker", [
            "exec",
            "-u",
            "person",
            "-e",
            "XDG_RUNTIME_DIR=/run/user/40001",
            container,
            "setsid",
            "-w",
            ...argv,
          ]);
          opened.push(child);
          let printed = "";
          child.stdout.on("data", (chunk) => {
            printed += String(chunk);
            if (printed.includes("mend-screen ready")) resume(Effect.void);
          });
          child.once("close", () => resume(Effect.die(new Error(`no ready line: ${printed}`))));
        });

  const reapsInside = (argv: ReadonlyArray<string>, options: PersonExecOptions | undefined) =>
    Effect.sync((): ExecAnswer => {
      expect(options?.user?.name).toBe(LAUNCHER);
      return {
        exitCode: 0,
        stdout: docker("exec", "-u", "person", container, ...argv),
        stderr: "",
      };
    });

  // The launch starts the screen beside the agent by itself (ADR 0020, D7), so its start is the one
  // whose answers are lost: a start of the test's own would race it for the display.
  it.live(
    "two lost answers leave nothing on the display once the screen reads ended",
    () => {
      const lost = lostStart(2);
      lost.arm();
      return withScreens(
        (world) =>
          Effect.gen(function* () {
            const { session } = yield* launched(world);
            yield* eventually(
              () =>
                Effect.map(
                  world.screens.ofSession(session.id),
                  (screen) => screen?.life._tag === "Ended",
                ),
              "the screen's start never ended",
            );
            expect((yield* world.screens.ofSession(session.id))?.life).toEqual({
              _tag: "Ended",
              reason: "start-failed",
            });
            expect(running()).toEqual(IDLE);
          }),
        { openFails: lost.openFails, aroundOpen: xvncStarts, reap: reapsInside },
      );
    },
    { timeout: 120_000 },
  );

  it.live(
    "a Stop reaps a lost start whose own reap was lost",
    () => {
      const lost = lostStart(2);
      lost.arm();
      let reapFails = true;
      let refused = 0;
      return withScreens(
        (world) =>
          Effect.gen(function* () {
            const { engine, session } = yield* launched(world);
            yield* eventually(
              () => Effect.sync(() => refused === 2),
              "the lost start was never reaped",
            );
            expect(running()).toContain("Xvnc");
            reapFails = false;
            yield* engine.terminals.stopScreen(session.id, "idle");
            expect((yield* world.screens.ofSession(session.id))?.life).toEqual({
              _tag: "Ended",
              reason: "idle",
            });
            expect(running()).toEqual(IDLE);
          }),
        {
          openFails: lost.openFails,
          aroundOpen: xvncStarts,
          reap: (argv, options) =>
            reapFails
              ? Effect.sync(() => refused++).pipe(Effect.andThen(Effect.fail(lostReap)))
              : reapsInside(argv, options),
        },
      );
    },
    { timeout: 120_000 },
  );

  it.live.each([
    { when: "Xvnc is running", endXvnc: false },
    { when: "Xvnc has removed its lock", endXvnc: true },
  ])(
    "a Stop ends a panel that cannot handle TERM when $when",
    ({ endXvnc }) => {
      const lost = lostStart(2);
      lost.arm();
      let reapFails = true;
      let refused = 0;
      return withScreens(
        (world) =>
          Effect.gen(function* () {
            const { engine, session } = yield* launched(world);
            yield* eventually(
              () => Effect.sync(() => refused === 2),
              "the lost start was never reaped",
            );
            yield* Effect.promise(() =>
              expect.poll(() => running(), { timeout: 10_000 }).toContain("xfce4-panel"),
            );
            // A stopped child cannot handle TERM. Its process group must still be reaped.
            docker("exec", "-u", "person", container, "pkill", "-STOP", "-x", "xfce4-panel");
            if (endXvnc) {
              docker("exec", "-u", "person", container, "sh", "-c", "kill $(cat /tmp/.X10-lock)");
              yield* Effect.promise(() =>
                expect
                  .poll(
                    () =>
                      docker(
                        "exec",
                        container,
                        "sh",
                        "-c",
                        "test ! -e /tmp/.X10-lock && echo gone",
                      ),
                    { timeout: 10_000 },
                  )
                  .toBe("gone\n"),
              );
            }
            reapFails = false;
            yield* engine.terminals.stopScreen(session.id, "idle");
            expect((yield* world.screens.ofSession(session.id))?.life).toEqual({
              _tag: "Ended",
              reason: "idle",
            });
            expect(running()).toEqual(IDLE);
          }),
        {
          openFails: lost.openFails,
          aroundOpen: xvncStarts,
          reap: (argv, options) =>
            reapFails
              ? Effect.sync(() => refused++).pipe(Effect.andThen(Effect.fail(lostReap)))
              : reapsInside(argv, options),
        },
      );
    },
    { timeout: 120_000 },
  );
});
