import { SessionCaptureDrainsRepo } from "@mend/db";
import { SessionId } from "@mend/domain";
import { type WorkspaceCredentialsOptions } from "@sealant/sdk";
import { Effect, Context, Layer } from "effect";

import { makeScreenPasswords } from "../../screen/passwords.ts";
import type { ScreenPasswords } from "../../screen/passwords.ts";
import { planIdOf, afterPlannedLaunch } from "../capture.ts";

/** What LaunchRegistry offers the rest of the engine. */
export interface LaunchRegistryShape {
  readonly creatingExecutors: Set<SessionId>;
  readonly standbyLogins: Map<string, WorkspaceCredentialsOptions | undefined>;
  readonly replacing: Set<SessionId>;
  readonly stoppedDuringReplacement: Set<SessionId>;
  readonly relaunching: Map<SessionId, string>;
  readonly updatePlan: (
    sessionId: SessionId,
    next: (stored: string | null) => string | null,
  ) => Effect.Effect<void>;
  readonly endPlannedLaunch: (
    sessionId: SessionId,
    own: string,
    launched: boolean,
  ) => Effect.Effect<void>;
  readonly screenPasswords: {
    issue: (sessionId: SessionId, runsAs: string | null) => ScreenPasswords;
    fetch: (sessionId: SessionId, caller: string | null) => ScreenPasswords | null;
    of: (sessionId: SessionId) => ScreenPasswords | null;
    forget: (sessionId: SessionId) => void;
  };
}

/**
 * What this process knows of launches under way: executor creates being asked, replacements,
 * planned relaunches and their plans, standby logins and screen passwords.
 */
export class LaunchRegistry extends Context.Service<LaunchRegistry, LaunchRegistryShape>()(
  "@mend/sessions/engine/capture/LaunchRegistry",
) {
  static readonly make: Effect.Effect<LaunchRegistryShape, never, SessionCaptureDrainsRepo> =
    Effect.gen(function* () {
      const sessions = yield* SessionCaptureDrainsRepo;

      /** Sessions whose executor create is being asked in this process right now. */
      const creatingExecutors = new Set<SessionId>();

      /**
       * The logins each person standby's create wrote into its owner's home, by standby, for its
       * claim (docs/adr/0016, decision 5). Forgotten by a restart: a standby claimed then takes
       * nothing as held, and its launcher's first process asks sealant for their logins.
       */
      const standbyLogins = new Map<string, WorkspaceCredentialsOptions | undefined>();

      /** Sessions the reaper is already replacing; one replacement at a time per session. */
      const replacing = new Set<SessionId>();

      /** Sessions the owner stopped while this process replaced their executor: none relaunches. */
      const stoppedDuringReplacement = new Set<SessionId>();

      /**
       * Sessions whose planned relaunch a launch in this process is carrying out, with the id of
       * the plan it carries out (`planIdOf`).
       */
      const relaunching = new Map<SessionId, string>();

      /**
       * The relaunch plan becomes `next(stored)`, from what was read, however often it moved. A
       * removed session has no plan to write.
       */
      const updatePlan = (
        sessionId: SessionId,
        next: (stored: string | null) => string | null,
      ): Effect.Effect<void> =>
        Effect.gen(function* () {
          while (true) {
            const stored = yield* sessions.relaunchOf(sessionId);
            const wanted = next(stored);
            if (wanted === stored) return;
            if ((yield* sessions.swapRelaunch(sessionId, stored, wanted)) !== "moved") return;
          }
        });

      /** A launch carrying out plan `own` ran its course: that plan ends; another writer's stays. */
      const endPlannedLaunch = (sessionId: SessionId, own: string, launched: boolean) =>
        updatePlan(sessionId, (stored) =>
          stored === null || planIdOf(stored) !== own
            ? stored
            : afterPlannedLaunch(stored, launched),
        );

      const screenPasswords = makeScreenPasswords();

      return LaunchRegistry.of({
        creatingExecutors,
        standbyLogins,
        replacing,
        stoppedDuringReplacement,
        relaunching,
        updatePlan,
        endPlannedLaunch,
        screenPasswords,
      });
    });
  static readonly layer: Layer.Layer<LaunchRegistry, never, SessionCaptureDrainsRepo> =
    Layer.effect(this, this.make);
}
