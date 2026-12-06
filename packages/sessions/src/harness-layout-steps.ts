/**
 * The session engine's per-person steps (docs/adr/0016-per-person-harness-homes.md), behind
 * `MEND_HARNESS_LAYOUT`: the layout decided before create, what prepare runs and what it found,
 * the people an executor holds, the user each of their processes starts as, and the logins in
 * each person's home (decision 5). With `MEND_HARNESS_LAYOUT=shared` (the operator's opt-out) and
 * nothing recorded, nothing here reads the store, execs or calls sealant.
 */
import {
  DEFAULT_HARNESS_LAYOUT,
  type HarnessLayout,
  HarnessLayout as HarnessLayoutSchema,
} from "@mend/domain/workbench";
import { Config, Duration, Effect, Layer, Schema } from "effect";
import * as Context from "effect/Context";

// ─── configuration ───────────────────────────────────────────────────────────
import { makeLayoutDecisions } from "./harness-layout-decisions.ts";
import { makeLayoutLogins } from "./harness-layout-logins.ts";
import { makeLayoutPrepares } from "./harness-layout-prepares.ts";
import { makeLayoutReleases } from "./harness-layout-releases.ts";
import { makeLayoutState } from "./harness-layout-state.ts";
import {
  type HarnessLayoutSteps,
  type HarnessLayoutStepsDeps,
  layoutPrepareScript,
} from "./harness-layout-types.ts";

export * from "./harness-layout-types.ts";
export {
  ownerMapRefusalOf,
  UNKNOWN_LAUNCH_REFUSAL,
  PREPARE_WAIT_SECONDS,
  PREPARE_UNSETTLED_REFUSAL,
  PREPARE_ENDED_REFUSAL,
} from "./harness-layout-state.ts";

/**
 * `MEND_HARNESS_LAYOUT`: the layout of worktrees with none yet. `person` unless the operator sets
 * `shared` (Delivery 21); a worktree already `person` stays `person` either way (decision 14).
 */
export class HarnessLayoutConfig extends Context.Service<
  HarnessLayoutConfig,
  {
    readonly flag: HarnessLayout;
    /**
     * How long after a person's last process start their logins are kept although Mend sees no
     * live process of theirs (`LOGIN_RELEASE_GRACE` unless a test says): the start's process row
     * is written once the platform has opened it.
     */
    readonly loginReleaseGrace?: Duration.Duration;
    /**
     * How long a start waits for a person's dotfiles apply before the agent starts beside it
     * (`DOTFILES_APPLY_BOUND_MS` unless a test says).
     */
    readonly dotfilesApplyBound?: Duration.Duration;
  }
>()("@mend/sessions/HarnessLayoutConfig") {
  static readonly layer: Layer.Layer<HarnessLayoutConfig, Config.ConfigError> = Layer.effect(
    HarnessLayoutConfig,
    Effect.gen(function* () {
      // Unset or empty (a templated `MEND_HARNESS_LAYOUT=`) is the default; anything else but
      // `person` or `shared` stops the server.
      const flag = yield* Config.schema(
        Schema.Literals([...HarnessLayoutSchema.literals, ""]),
        "MEND_HARNESS_LAYOUT",
      ).pipe(
        Config.withDefault(""),
        Config.map((value): HarnessLayout => (value === "" ? DEFAULT_HARNESS_LAYOUT : value)),
      );
      return { flag };
    }),
  );

  /** `MEND_HARNESS_LAYOUT=shared`, for tests and compositions that never run the person layout. */
  static readonly layerShared: Layer.Layer<HarnessLayoutConfig> = Layer.succeed(
    HarnessLayoutConfig,
    { flag: "shared" },
  );
}

/**
 * A process's harness layout steps (docs/adr/0016): its state, then each part over it, decisions
 * first, as each later part reads the ones before it.
 */
export const makeHarnessLayoutSteps = (deps: HarnessLayoutStepsDeps): HarnessLayoutSteps => {
  const state = makeLayoutState(deps);
  const decisions = makeLayoutDecisions(deps, state);
  const prepares = makeLayoutPrepares(deps, state, decisions);
  const logins = makeLayoutLogins(deps, state, prepares);
  const releases = makeLayoutReleases(deps, state, prepares);
  return {
    flag: deps.flag,
    decide: decisions.decide,
    mayRunPerson: decisions.mayRunPerson,
    nextLaunchPerson: decisions.nextLaunchPerson,
    personPossible: () => !state.nothingRecorded(),
    noteRecorded: state.markRecorded,
    freshLaunchLayout: decisions.freshLaunchLayout,
    standbyLayoutFor: prepares.standbyLayoutFor,
    prepareTickets: decisions.prepareTickets,
    prepareScript: layoutPrepareScript,
    settlePrepare: prepares.settlePrepare,
    refusedOwnerMap: prepares.refusedOwnerMap,
    layoutOfLaunch: prepares.layoutOfLaunch,
    processAs: logins.processAs,
    homeForWrite: logins.homeForWrite,
    holdsReleasable: releases.holdsReleasable,
    releaseIdle: releases.releaseIdle,
    relogin: releases.relogin,
    reconcileLogins: releases.reconcileLogins,
    forgetExecutor: releases.forgetExecutor,
  };
};
