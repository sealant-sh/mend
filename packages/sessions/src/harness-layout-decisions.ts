/**
 * The session engine's per-person steps (docs/adr/0016-per-person-harness-homes.md), behind
 * `MEND_HARNESS_LAYOUT`: the layout decided before create, what prepare runs and what it found,
 * the people an executor holds, the user each of their processes starts as, and the logins in
 * each person's home (decision 5). With `MEND_HARNESS_LAYOUT=shared` (the operator's opt-out) and
 * nothing recorded, nothing here reads the store, execs or calls sealant.
 */
import { imageHasScreen, type OrganizationId, type WorkspaceImage } from "@mend/domain";
import { type HarnessLayout } from "@mend/domain/workbench";
import { CONTROL_PLANE_UNREADABLE } from "@mend/sealant";
import type { Harness } from "@sealant/sdk";
import { Clock, Deferred, Effect } from "effect";

import type { LayoutState } from "./harness-layout-state.ts";
// ─── configuration ───────────────────────────────────────────────────────────
import {
  SHARED_AS_BEFORE,
  layoutRefused,
  SHARED_STANDBY,
  type HarnessLayoutSteps,
  type HarnessLayoutStepsDeps,
} from "./harness-layout-types.ts";
import {
  type LayoutCapability,
  UNKNOWN_CAPABILITY,
  decideHarnessLayout,
  imageLayoutKeyOf,
  recheckOf,
  runtimeLayoutObstacle,
} from "./harness-layout.ts";
/**
 * Which layout a launch runs in, and what its fresh launch or standby is predicted: the image's
 * recorded capability, the launcher's logins and the worktree's people.
 */
export const makeLayoutDecisions = (deps: HarnessLayoutStepsDeps, state: LayoutState) => {
  const { flag, repo, identities, platform } = deps;
  const { layoutByLaunch, preparing, nothingRecorded, markRecorded, prepareSettled } = state;
  const prepareTickets: HarnessLayoutSteps["prepareTickets"] = Effect.fnUntraced(function* (input) {
    const { layout } = input;
    if (layout.layout !== "person") return null;
    const tickets = yield* Effect.forEach(
      [layout.launcher, ...layout.members],
      (person) =>
        deps
          .identityTicket({
            sessionId: input.sessionId,
            worktreeId: input.worktreeId,
            launchId: input.launchId,
            person,
          })
          .pipe(Effect.map((ticket) => [person.accountId, ticket] as const)),
      { concurrency: 4 },
    );
    return new Map(tickets);
  });

  /**
   * Mend's record of what a prepare found for this image: under sealant's digest, else, while sealant
   * says nothing of that digest, under the image as Mend asks for it. sealant reports a digest only
   * once the image is built, and only to the account that built it, so the first launch on a new
   * image records under the spec, and every launch after the build would otherwise find nothing
   * and run shared to learn it again.
   */
  const recordedCapabilityOf = Effect.fnUntraced(function* (
    image: WorkspaceImage,
    report: { readonly digest: string | null; readonly person: boolean | null },
    runtime: string,
  ) {
    const recorded = yield* repo.capabilityOf(imageLayoutKeyOf(image, report.digest), runtime);
    if (recorded !== null || report.digest === null || report.person !== null) return recorded;
    return yield* repo.capabilityOf(imageLayoutKeyOf(image, null), runtime);
  });

  const capabilityFor = Effect.fnUntraced(function* (
    image: WorkspaceImage,
    ownerUserId: string,
    harness: Harness,
  ) {
    const obstacle = yield* platform.controlPlaneObstacle;
    if (obstacle !== null) {
      return {
        capability: { person: false, missing: [obstacle], source: "static" } as const,
        imageKey: imageLayoutKeyOf(image, null),
        runtime: "unknown",
        replaces: null,
      };
    }
    const report = yield* platform.imageReport({ ownerUserId, image, harness });
    const imageKey = imageLayoutKeyOf(image, report.digest);
    const runtime = report.runtime ?? "unknown";
    const ruledOut = runtimeLayoutObstacle(report.runtime);
    if (ruledOut !== null) {
      return {
        capability: { person: false, missing: [ruledOut], source: "static" } as const,
        imageKey,
        runtime,
        replaces: null,
      };
    }
    const core: LayoutCapability =
      report.person !== null
        ? { person: report.person, missing: report.missing, source: "core" }
        : UNKNOWN_CAPABILITY;
    // Mend's record of what a prepare found wins over sealant's report for the same image, but for
    // a shared probe's unconfirmed "yes" against sealant's explicit "no".
    const recorded = yield* recordedCapabilityOf(image, report, runtime);
    if (recorded === null || (recorded.person && !recorded.confirmed && report.person === false)) {
      return { capability: core, imageKey, runtime, replaces: null };
    }
    if (recorded.person) {
      const capability: LayoutCapability = {
        person: true,
        missing: recorded.missing,
        source: "mend",
        confirmed: recorded.confirmed,
      };
      return { capability, imageKey, runtime, replaces: null };
    }
    // A "no" a shared launch may check again (review 2 of mend#582, N1): never against sealant's
    // explicit "no", and never over what only a per-person executor sees.
    const now = yield* Clock.currentTimeMillis;
    const recheck =
      report.person !== false && recheckOf(recorded.missing, now - recorded.observedAt.getTime());
    const capability: LayoutCapability = {
      person: false,
      missing: recorded.missing,
      source: "mend",
      confirmed: recorded.confirmed,
      recheck,
    };
    return { capability, imageKey, runtime, replaces: recheck ? recorded.missing : null };
  });

  /**
   * Whether the launcher's own Claude login is a key (`decideHarnessLayout`'s `claudeKey`), asked
   * of sealant only where it can change the layout: the flag on, a worktree with no layout yet, a
   * Claude launch, and an image whose answer is unknown.
   */
  const launcherClaudeKey = (
    fresh: boolean,
    capability: LayoutCapability,
    ownerUserId: string,
    harness: Harness,
  ): Effect.Effect<boolean> =>
    flag === "person" && fresh && capability.person === null && harness.id === "claude-code"
      ? platform.loginIsKey(ownerUserId, "claude")
      : Effect.succeed(false);

  const membersOf = Effect.fnUntraced(function* (organizationId: OrganizationId, launcher: string) {
    const members = yield* deps.organizations.members(organizationId);
    return yield* identities.identitiesOf(
      members.map((member) => member.userId).filter((id) => id !== launcher),
    );
  });

  const decide: HarnessLayoutSteps["decide"] = Effect.fnUntraced(function* (input) {
    // `MEND_HARNESS_LAYOUT=shared` and nothing ever recorded: shared, as before, with no read at all.
    if (nothingRecorded()) {
      layoutByLaunch.set(input.launchId, "shared");
      return SHARED_AS_BEFORE;
    }
    const worktree = yield* repo.worktreeLayout(input.worktreeId);
    // Nothing asks for person: as before, nothing read, nothing recorded.
    if (worktree.layout === null && worktree.requested === null && flag === "shared") {
      // Known now, at no cost: the channel never reads this launch's layout from the store.
      layoutByLaunch.set(input.launchId, "shared");
      return SHARED_AS_BEFORE;
    }
    // The record is written before any person process runs; the head is read as a belt only
    // where the flag is on and the worktree has no record.
    const headHasPeople =
      worktree.layout === null && flag === "person" ? yield* input.headHasPeople : false;
    const image = yield* input.image;
    const { capability, imageKey, runtime, replaces } = yield* capabilityFor(
      image,
      input.ownerUserId,
      input.harness,
    );
    // Decision 1's fallback for dotfiles: where the platform cannot apply a person's dotfiles
    // as them yet, a fresh worktree whose launcher keeps some runs shared, as before, and their
    // dotfiles apply at boot. A worktree already person stays person (decision 14) and starts
    // without them, which the session says.
    const dotfilesBlocked =
      !platform.dotfilesUser &&
      worktree.layout === null &&
      worktree.requested === null &&
      !headHasPeople &&
      flag === "person" &&
      capability.person === true &&
      input.launcherHasDotfiles !== undefined &&
      (yield* input.launcherHasDotfiles);
    const decision = decideHarnessLayout({
      flag,
      worktree,
      headHasPeople,
      capability,
      screen: imageHasScreen(image),
      claudeKey: yield* launcherClaudeKey(
        worktree.layout === null &&
          worktree.requested === null &&
          !headHasPeople &&
          input.standby === undefined,
        capability,
        input.ownerUserId,
        input.harness,
      ),
      dotfilesBlocked,
      ...(input.standby === undefined ? {} : { standby: input.standby }),
    });
    if (decision.kind === "refuse") return yield* layoutRefused(decision.message);
    if (decision.layout === "shared") {
      yield* repo.recordLaunch({
        launchId: input.launchId,
        worktreeId: input.worktreeId,
        sessionId: input.sessionId,
        layout: "shared",
        source: decision.source,
        reason: decision.reason,
        imageKey,
        confirmed: !decision.probe,
      });
      layoutByLaunch.set(input.launchId, "shared");
      // The same create asked again, decided shared this time: nothing waits for a person
      // prepare that will not run.
      yield* prepareSettled(input.launchId, null);
      return {
        layout: "shared",
        source: decision.source,
        reason: decision.reason,
        probe: decision.probe,
        replaces: decision.probe ? replaces : null,
        imageKey,
        runtime,
        recorded: true,
      };
    }
    const launcher = yield* identities
      .ensureIdentity(input.ownerUserId)
      .pipe(Effect.mapError((error) => layoutRefused(error.message)));
    const members = yield* membersOf(input.organizationId, input.ownerUserId);
    yield* repo.recordLaunch({
      launchId: input.launchId,
      worktreeId: input.worktreeId,
      sessionId: input.sessionId,
      layout: "person",
      source: decision.source,
      reason: null,
      imageKey,
      confirmed: false,
    });
    markRecorded();
    layoutByLaunch.set(input.launchId, "person");
    // Nobody's user is made in this executor before its prepare settles (`awaitPrepare`). The
    // same create asked again keeps the latch its first decide made while that is still open.
    const open = preparing.get(input.launchId);
    if (open === undefined || Deferred.isDoneUnsafe(open)) {
      preparing.set(input.launchId, yield* Deferred.make<string | null>());
    }
    return {
      layout: "person",
      source: decision.source,
      onMissing: decision.onMissing,
      launcher,
      members,
      imageKey,
      runtime,
    };
  });

  const mayRunPerson: HarnessLayoutSteps["mayRunPerson"] = Effect.fnUntraced(
    function* (worktreeId) {
      if (flag === "person") return true;
      if (nothingRecorded()) return false;
      return (yield* repo.worktreeLayout(worktreeId)).layout === "person";
    },
  );

  /** The layout `decide` would choose for this worktree record, read as `decide` reads it. */
  const predictPerson = Effect.fnUntraced(function* (
    worktree: { readonly layout: "person" | null; readonly requested: HarnessLayout | null },
    input: {
      readonly ownerUserId: string;
      readonly image: Effect.Effect<WorkspaceImage>;
      readonly harness: Harness;
      readonly launcherHasDotfiles?: Effect.Effect<boolean>;
    },
  ) {
    const image = yield* input.image;
    const { capability, imageKey, runtime } = yield* capabilityFor(
      image,
      input.ownerUserId,
      input.harness,
    );
    const dotfilesBlocked =
      !platform.dotfilesUser &&
      worktree.layout === null &&
      worktree.requested === null &&
      capability.person === true &&
      input.launcherHasDotfiles !== undefined &&
      (yield* input.launcherHasDotfiles);
    const decision = decideHarnessLayout({
      flag,
      worktree,
      headHasPeople: false,
      capability,
      screen: imageHasScreen(image),
      claudeKey: yield* launcherClaudeKey(
        worktree.layout === null && worktree.requested === null,
        capability,
        input.ownerUserId,
        input.harness,
      ),
      dotfilesBlocked,
    });
    return {
      person: decision.kind === "launch" && decision.layout === "person",
      capability,
      imageKey,
      runtime,
    };
  });

  const nextLaunchPerson: HarnessLayoutSteps["nextLaunchPerson"] = Effect.fnUntraced(
    function* (input) {
      if (flag !== "person") return false;
      const worktree = yield* repo.worktreeLayout(input.worktreeId);
      if (worktree.requested === "shared") return false;
      const { person, capability } = yield* predictPerson(worktree, input);
      // Retired only on an answer a per-person executor gave (its prepare, or sealant's create): a
      // shared probe's yes, or sealant's build report, is a prediction, and replacing a live
      // executor on one could replace it into a refusal (review of mend#582, finding 1).
      // A worktree already person (or asked for per person) runs person next as a fact, not a
      // prediction (decision 14; review 2 of mend#582, N2).
      return (
        person &&
        (worktree.layout === "person" ||
          worktree.requested === "person" ||
          (capability.source === "mend" && capability.confirmed === true))
      );
    },
  );

  const freshLaunchLayout: HarnessLayoutSteps["freshLaunchLayout"] = Effect.fnUntraced(
    function* (input) {
      if (flag !== "person") return SHARED_STANDBY;
      const predicted = yield* predictPerson({ layout: null, requested: null }, input);
      if (predicted.person) {
        return { layout: "person", imageKey: predicted.imageKey, runtime: predicted.runtime };
      }
      if (!predicted.capability.missing.includes(CONTROL_PLANE_UNREADABLE)) return SHARED_STANDBY;
      // A passing failure to ask the control plane says nothing of the image, but what is known of
      // it still stands (review of mend#596, N2): a runtime ruled out, sealant's own "no", or Mend's
      // record of a "no" keep fresh launches shared, so shared standbys still serve them.
      const image = yield* input.image;
      const report = yield* platform.imageReport({
        ownerUserId: input.ownerUserId,
        image,
        harness: input.harness,
      });
      if (runtimeLayoutObstacle(report.runtime) !== null || report.person === false) {
        return SHARED_STANDBY;
      }
      const recorded = yield* recordedCapabilityOf(image, report, report.runtime ?? "unknown");
      return recorded !== null && !recorded.person ? SHARED_STANDBY : null;
    },
  );
  return {
    prepareTickets,
    recordedCapabilityOf,
    capabilityFor,
    launcherClaudeKey,
    membersOf,
    decide,
    mayRunPerson,
    predictPerson,
    nextLaunchPerson,
    freshLaunchLayout,
  };
};

export type LayoutDecisions = ReturnType<typeof makeLayoutDecisions>;
