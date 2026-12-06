import { UserGitAuthorRepo } from "@mend/db";
import { ResolvedGitAuthor } from "@mend/domain/workbench";
import { sealantPlatform, sealantPlatformFrom } from "@mend/sealant/test-client";
import { it } from "@mend/test-ci/effect-vitest";
import type { CreateOptions } from "@sealant/sdk";
import { Cause, Deferred, Effect, Exit, Layer } from "effect";
import { describe, expect } from "vitest";

import { warnOnFailure } from "../src/engine/unrecorded.ts";
import { provisionIn } from "./engine/capture-fixture.ts";
import { sealantLaunchLayer, setup, withPreparedEngineEffect } from "./engine/fixture.ts";

/**
 * Between its executor's provision and its process row, a launch runs a dozen steps in the new
 * workspace. Whatever ends it there (a failure, a defect, an interruption) ends what it holds by
 * construction: one exit handler over all of them, not one per step that remembered to.
 */

/** The owner has a git author, so the launch writes it into the workspace before the harness. */
const savedAuthor = Layer.succeed(UserGitAuthorRepo, {
  resolve: (userId) =>
    Effect.succeed(
      userId === "user-fixture"
        ? new ResolvedGitAuthor({
            name: "Anna Example",
            email: "anna@example.com",
            source: "setting",
          })
        : null,
    ),
  set: () => Effect.void,
  clear: () => Effect.void,
});

/** The exec that writes the owner's git author (`gitAuthorConfigArgv`): a step with no cleanup of its own. */
const isGitAuthorExec = (argv: ReadonlyArray<string>): boolean => argv[3] === "mend-git-author";

/** A platform whose git author exec does `atAuthor`, recording the workspaces Mend stops. */
const platformFailingAt = (
  atAuthor: Effect.Effect<never>,
  created: Array<CreateOptions>,
  stopped: Array<string>,
  opened: Array<string>,
) =>
  sealantPlatformFrom(
    Effect.map(sealantPlatform, (client) => ({
      ...client,
      exec: (workspaceId, argv, options) =>
        isGitAuthorExec(argv) ? atAuthor : client.exec(workspaceId, argv, options),
      openSession: (workspaceId, argv, options) =>
        client
          .openSession(workspaceId, argv, options)
          .pipe(Effect.tap((pty) => Effect.sync(() => opened.push(pty.id)))),
    })),
  ).pipe(
    Layer.provide(
      sealantLaunchLayer(
        created,
        undefined,
        stopped,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        [],
      ),
    ),
  );

describe("a fresh launch that ends after its executor was provisioned", () => {
  it.effect("stops the executor and settles the session failed when a step dies", () =>
    Effect.gen(function* () {
      const created: Array<CreateOptions> = [];
      const stopped: Array<string> = [];
      const opened: Array<string> = [];
      yield* withPreparedEngineEffect(
        (world, tmp) => setup(tmp, world),
        (world, _tmp, project) =>
          Effect.gen(function* () {
            const { engine, session } = yield* provisionIn(project);
            const exit = yield* Effect.exit(engine.launches.launch(session.id, ["codex"]));

            expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
            expect(created).toHaveLength(1);
            // Nothing names the co-located workspace yet: the launch stops it, or it runs until
            // the platform's TTL.
            expect(stopped).toEqual(["workspace-1"]);
            expect(opened).toEqual([]);
            const settled = world.sessions.get(session.id);
            expect(settled?.status).toBe("failed");
            expect(settled?.summary).toBe("launch failed: the daemon dropped the exec");
          }),
        {
          gitAuthorLayer: savedAuthor,
          sealantLayer: platformFailingAt(
            Effect.die(new Error("the daemon dropped the exec")),
            created,
            stopped,
            opened,
          ),
        },
      );
    }),
  );

  it.effect(
    "stops an executor nothing names when a shutdown interrupts it at a step, and leaves the session for the next start",
    () =>
      Effect.gen(function* () {
        const created: Array<CreateOptions> = [];
        const stopped: Array<string> = [];
        const opened: Array<string> = [];
        const reached = yield* Deferred.make<void>();
        const left = yield* withPreparedEngineEffect(
          (world, tmp) => setup(tmp, world),
          (world, _tmp, project) =>
            Effect.gen(function* () {
              const { engine, session } = yield* provisionIn(project);
              // The launch runs in the engine's scope: the engine shutting down is what interrupts
              // it, once it is under way in the new workspace.
              yield* Effect.forkChild(engine.launches.launch(session.id, ["codex"]));
              yield* Deferred.await(reached);
              return { world, sessionId: session.id };
            }),
          {
            gitAuthorLayer: savedAuthor,
            sealantLayer: platformFailingAt(
              Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never)),
              created,
              stopped,
              opened,
            ),
          },
        );

        expect(created).toHaveLength(1);
        expect(stopped).toEqual(["workspace-1"]);
        expect(opened).toEqual([]);
        // A shutdown is not how the session ended: the next start reads it as it stands.
        const session = left.world.sessions.get(left.sessionId);
        expect(session?.settledAt ?? null).toBeNull();
        expect(session?.status).toBe("starting");
      }),
  );
});

describe("a best-effort launch step", () => {
  it.effect("answers its fallback for a typed failure", () =>
    Effect.gen(function* () {
      const failed = yield* Effect.fail("unreachable").pipe(
        warnOnFailure("step failed", "session-1", "fallback"),
      );
      expect(failed).toBe("fallback");
    }),
  );

  it.effect("passes a defect on instead of answering its fallback", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        Effect.die(new Error("bug")).pipe(warnOnFailure("step died", "session-1", "fallback")),
      );
      expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
    }),
  );

  it.effect("passes an interruption on instead of answering its fallback", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        Effect.interrupt.pipe(warnOnFailure("step interrupted", "session-1", "fallback")),
      );
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    }),
  );
});
