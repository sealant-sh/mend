/**
 * The session engine's per-person steps (docs/adr/0016-per-person-harness-homes.md), behind
 * `MEND_HARNESS_LAYOUT`: the layout decided before create, what prepare runs and what it found,
 * the people an executor holds, the user each of their processes starts as, and the logins in
 * each person's home (decision 5). With `MEND_HARNESS_LAYOUT=shared` (the operator's opt-out) and
 * nothing recorded, nothing here reads the store, execs or calls sealant.
 */
import { type HarnessLayout, type LinuxIdentity, linuxHomeOf } from "@mend/domain/workbench";
import {
  type LoginProvider,
  type PlacedLogin,
  workspaceProcessUserObstacleOf,
  type WorkspaceRef,
} from "@mend/sealant";
import { Duration, Effect, Exit, Option } from "effect";

import { LaunchRefusedError } from "./engine/refusals.ts";
import type { LayoutDecisions } from "./harness-layout-decisions.ts";
import type { LayoutState } from "./harness-layout-state.ts";
import { ownerMapRefusalOf, homeLoginsOf, PREPARE_ENDED_REFUSAL } from "./harness-layout-state.ts";
// ─── configuration ───────────────────────────────────────────────────────────
import {
  SSH_RESET_DELAYS,
  layoutRefused,
  loginNeedOf,
  loginRefusal,
  loginRefused,
  loginsOfCreate,
  SHARED_HOME_CLAUDE_KEY_REFUSAL,
  isClaudeKeyRefusal,
  SHARED_STANDBY,
  type HarnessLayoutSteps,
  type HarnessLayoutStepsDeps,
} from "./harness-layout-types.ts";
import {
  identityRefusal,
  operatorPersonRefusal,
  ownerMapRefusal,
  parseLayoutReport,
  personLayoutRefusal,
  UNCHECKED_IMAGE_REFUSAL,
  usersNotMadeFallback,
  usersNotMadeRefusal,
} from "./harness-layout.ts";
import { DOTFILES_NOT_TO_ROOT } from "./person-deliveries.ts";
/**
 * A launch's prepare settled into its layout, a standby's layout, and the SSH user reset a fallback
 * to one shared home asks of sealant.
 */
export const makeLayoutPrepares = (
  deps: HarnessLayoutStepsDeps,
  state: LayoutState,
  decisions: LayoutDecisions,
) => {
  const { flag, repo, platform } = deps;

  // Create writes the launcher's logins without a later credentials POST. Use the same
  // receipts as a join. An unavailable receipt only skips model discovery.
  const launcherSubscriptions = (
    workspace: WorkspaceRef,
    launcher: LinuxIdentity,
    held: ReadonlySet<LoginProvider>,
  ) =>
    Effect.gen(function* () {
      const subscriptions: Partial<Record<LoginProvider, PlacedLogin>> = {};
      if (!held.has("codex") && !held.has("antigravity")) return subscriptions;
      const homes = yield* platform.listCredentials(workspace);
      const home = homes.find((entry) => entry.home === linuxHomeOf(launcher));
      if (!home || home.onBehalfOf !== (yield* platform.sealantUserOf(launcher.accountId)))
        return subscriptions;
      for (const provider of ["codex", "antigravity"] as const) {
        const receipt = home.placed[provider];
        if (held.has(provider) && receipt?.kind === "subscription")
          subscriptions[provider] = receipt;
      }
      return subscriptions;
    }).pipe(
      Effect.timeout("1 second"),
      Effect.orElseSucceed(() => ({})),
    );

  const { layoutByLaunch, madeIn, lastIn, executorOf, nothingRecorded, prepareSettled } = state;
  const { freshLaunchLayout } = decisions;
  // A standby boots before any worktree is known, and sealantd reads its capture owner map only
  // at boot (sealant#333): a shared standby boots with none, a person standby with its owner's
  // alone (`{ gid, worktreeUid: owner, people: [owner] }`), which is complete for a worktree
  // with no `people/` in its head whose change owner is that owner. So a standby serves a
  // worktree with no layout yet, in the layout its fresh launch is predicted; a worktree already
  // person, or asked for per person, launches cold.
  const standbyLayoutFor: HarnessLayoutSteps["standbyLayoutFor"] = Effect.fnUntraced(
    function* (worktreeId, fresh, headHasPeople) {
      if (flag !== "person" && nothingRecorded()) return SHARED_STANDBY;
      const worktree = yield* repo.worktreeLayout(worktreeId);
      if (worktree.layout !== null || worktree.requested === "person") return null;
      if (flag !== "person" || worktree.requested === "shared") return SHARED_STANDBY;
      // A head that holds `people/` is person whatever the record says (decision 14).
      if (headHasPeople !== undefined && (yield* headHasPeople)) return null;
      return yield* freshLaunchLayout(fresh);
    },
  );

  /**
   * Executors whose SSH user a fallback set back to root (decision 10) and sealant has not confirmed:
   * by workspace, with who to tell. Re-asserted by `resetSshUser` until sealant takes it or the
   * executor is forgotten.
   */
  const sshResets = new Map<
    string,
    {
      readonly workspace: WorkspaceRef;
      readonly notify: (resolved: boolean) => Effect.Effect<void>;
      running: boolean;
      told: boolean;
    }
  >();

  /**
   * Sets the workspace's SSH user back to root, retried with backoff (`SSH_RESET_DELAYS`); each
   * attempt is bounded by the platform. Told `false` while it has not reached sealant, `true` once it
   * has. Still pending after the last attempt, it is tried again at the next process start in the
   * executor (`processAs`).
   */
  const resetSshUser = (workspaceId: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      for (const delay of [Duration.zero, ...SSH_RESET_DELAYS]) {
        yield* Effect.sleep(delay);
        const entry = sshResets.get(workspaceId);
        if (entry === undefined) return;
        if (yield* platform.sshAsRoot(entry.workspace)) {
          sshResets.delete(workspaceId);
          if (entry.told)
            yield* entry.notify(true).pipe(
              Effect.ignore({
                log: "Warn",
                message: "harness layout steps: notify failed; skipped",
              }),
            );
          return;
        }
        entry.told = true;
        yield* entry
          .notify(false)
          .pipe(
            Effect.ignore({ log: "Warn", message: "harness layout steps: notify failed; skipped" }),
          );
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          const entry = sshResets.get(workspaceId);
          if (entry !== undefined) entry.running = false;
        }),
      ),
      Effect.withSpan("HarnessLayoutSteps.resetSshUser"),
    );

  /**
   * Launches whose fallback this process read from the store rather than settled itself (after a
   * restart): their executor's SSH reset may never have reached sealant, so the first process start
   * there makes it pending again (`processAs`). Idempotent at sealant: one call per executor.
   */
  const fallbacksFromStore = new Set<string>();

  /** Starts `resetSshUser` for a pending executor that has no attempt under way. */
  const forkSshReset = (workspaceId: string): Effect.Effect<void> =>
    Effect.suspend(() => {
      const entry = sshResets.get(workspaceId);
      if (entry === undefined || entry.running) return Effect.void;
      entry.running = true;
      return deps.fork(resetSshUser(workspaceId));
    });

  const settlePrepare: HarnessLayoutSteps["settlePrepare"] = (input) =>
    settlePrepareNow(input).pipe(
      Effect.onExit((exit) =>
        prepareSettled(
          input.launchId,
          Exit.isSuccess(exit)
            ? null
            : Option.match(Exit.findErrorOption(exit), {
                onNone: () => PREPARE_ENDED_REFUSAL,
                onSome: (error) => error.message,
              }),
        ),
      ),
    );

  const settlePrepareNow: HarnessLayoutSteps["settlePrepare"] = Effect.fnUntraced(
    function* (input) {
      const { layout } = input;
      if (layout.layout === "shared") {
        if (!layout.probe) return { layout: "shared", fallback: null };
        const report = parseLayoutReport(input.stdout);
        if (report.probed && layout.imageKey !== null) {
          // A prediction: a shared executor cannot see what only a per-person one meets, so it is
          // recorded only where nothing is, or over the "no" it checked again, and nothing is
          // retired on it.
          yield* repo.recordCapability({
            imageKey: layout.imageKey,
            runtime: layout.runtime,
            person: report.missing.length === 0,
            missing: report.missing,
            confirmed: false,
            // A "no" checked again is replaced, only while it is still the one checked.
            ...(layout.replaces === null || layout.replaces === undefined
              ? {}
              : { replacing: layout.replaces }),
          });
        }
        yield* repo.confirm(input.launchId);
        return { layout: "shared", fallback: null };
      }
      const prepared = parseLayoutReport(input.stdout);
      // The restore, not the image: nothing is recorded against the image, and the launch is
      // refused whatever the worktree, since nobody could edit what came back.
      if (prepared.unowned !== null) return yield* layoutRefused(ownerMapRefusal(prepared.unowned));
      // The workspace's own answer (sealant#343): a person launch runs only where its processes can
      // start as a person. `unsupported` is the image's sealantd, recorded against it like a probe's
      // finding; `unknown` is not a yes, and is not held against the image.
      const held = new Set(loginsOfCreate(input.fallback.credentials));
      const [capability, placed] = yield* Effect.all(
        [
          platform.workspaceProcessUser(input.workspace),
          prepared.ready
            ? launcherSubscriptions(input.workspace, layout.launcher, held)
            : Effect.succeed({}),
        ],
        { concurrency: 2 },
      );
      const workspaceObstacle = workspaceProcessUserObstacleOf(capability);
      const report =
        workspaceObstacle === null || !prepared.ready
          ? prepared
          : {
              ...prepared,
              ready: false,
              probed: capability === "unsupported",
              missing: [workspaceObstacle],
            };
      // A person could not be given their Mend identity: usually passing, never the image's fault,
      // so the launch is refused with words to try again and nothing is recorded against the image.
      const identityFailures = report.failed.filter((entry) => entry.includes(": identity: "));
      if (!report.ready && report.missing.length === 0 && identityFailures.length > 0) {
        return yield* layoutRefused(identityRefusal(identityFailures));
      }
      if (report.ready) {
        yield* repo.recordCapability({
          imageKey: layout.imageKey,
          runtime: layout.runtime,
          person: true,
          missing: [],
          confirmed: true,
        });
        yield* repo.confirmPerson(input.launchId, input.worktreeId);
        layoutByLaunch.set(input.launchId, "person");
        // Only the people this prepare says it made: a member with an identity (made in some other
        // worktree) whose saved directory did not come back with this head was skipped, and is
        // made at their first process here.
        const made = new Set(report.made);
        madeIn.set(
          input.workspace.id,
          new Set(
            [layout.launcher, ...layout.members]
              .filter((person) => made.has(person.name))
              .map((person) => person.accountId),
          ),
        );
        lastIn.set(input.workspace.id, layout.launcher.accountId);
        // The create wrote the launcher's logins into their home (`credentialsHome`): sealant holds it
        // for them while the executor lives, so it is never released (decision 5).
        const executor = executorOf(input.workspace.id, input.launchId);
        executor.launcher = layout.launcher.accountId;
        const deferred = new Set(input.fallback.deferred ?? []);
        executor.people.set(layout.launcher.accountId, {
          identity: layout.launcher,
          held,
          absent: new Set(
            loginsOfCreate(input.fallback.asked).filter(
              (provider) => !held.has(provider) && !deferred.has(provider),
            ),
          ),
          unusable: new Set(),
          placed,
        });
        const opencode = new Set(report.opencode);
        return {
          layout: "person",
          opencode: [layout.launcher, ...layout.members].filter(
            (person) => made.has(person.name) && opencode.has(person.name),
          ),
        };
      }
      const missing =
        report.missing.length > 0
          ? report.missing
          : report.failed.length > 0
            ? report.failed
            : [report.probed ? "the users could not be made" : "the image could not be checked"];
      if (report.probed && report.missing.length > 0) {
        yield* repo.recordCapability({
          imageKey: layout.imageKey,
          runtime: layout.runtime,
          person: false,
          missing,
          confirmed: true,
        });
      }
      // The probe passed and found nothing missing, yet the users were not made: not the image's
      // (SLNT-1013), so the words say to start again, never to pick another image or worktree.
      const usersNotMade = report.probed && report.missing.length === 0;
      if (layout.onMissing === "refuse") {
        return yield* layoutRefused(
          usersNotMade
            ? usersNotMadeRefusal(report.failed)
            : layout.source === "operator"
              ? `harnessLayout person was asked for, and this image cannot run per-person users (${missing.join(", ")}).`
              : `This worktree's sessions are saved per person, and its image cannot run per-person users (${missing.join(", ")}). Pick an image that can, or start a new worktree.`,
        );
      }
      // A wrong prediction never leaves an agent without a login: the create-time home is released
      // and the launcher's logins are written to `/root`, before anything starts. Either failing
      // fails the launch. Their dotfiles have no way to `/root`: sealant's `dotfiles.apply` runs only as
      // a person (sealant#334) and the create applied none at boot, so the session says they were
      // not applied. The image's answer is recorded below, so the next launch on it decides shared
      // before create and its dotfiles apply at boot, as before.
      const home = linuxHomeOf(layout.launcher);
      // The launcher's SSH sessions go back to root with the rest of the executor (decision 10):
      // the create named their user, which this prepare may not have made. Off the launch path:
      // nothing here waits on it, and until sealant takes it the session says Remote-SSH is down.
      sshResets.set(input.workspace.id, {
        workspace: input.workspace,
        notify: input.onSshReset ?? (() => Effect.void),
        running: false,
        told: false,
      });
      yield* forkSshReset(input.workspace.id);
      yield* platform.deleteCredentials(input.workspace, { home });
      const rootLogins = homeLoginsOf(input.fallback.credentials);
      for (const provider of input.fallback.deferred ?? []) rootLogins[provider] = true;
      if (Object.keys(rootLogins).length > 0) {
        // Partial, as a start's (sealant#337): a provider disconnected since the create is left
        // out, and only one the harness needs refuses the launch.
        const written = yield* platform.postCredentials(input.workspace, {
          onBehalfOf: layout.launcher.accountId,
          home: "/root",
          logins: rootLogins,
          partial: true,
        });
        const harness = input.fallback.harness ?? null;
        const needed = (provider: LoginProvider) =>
          harness === null || loginNeedOf(harness).required.includes(provider);
        const refused = written.skipped.find((skip) => needed(skip.provider));
        if (refused !== undefined) {
          return yield* loginRefused(
            isClaudeKeyRefusal(refused)
              ? SHARED_HOME_CLAUDE_KEY_REFUSAL
              : loginRefusal(refused.provider, refused.reason),
          );
        }
      }
      const reason = usersNotMade
        ? usersNotMadeFallback(report.failed)
        : `this image cannot run per-person users (${missing.join(", ")}), so this workspace takes one person`;
      yield* repo.recordFallback(input.launchId, reason);
      layoutByLaunch.set(input.launchId, "shared");
      return {
        layout: "shared",
        fallback: reason,
        dotfilesNotApplied: input.fallback.dotfiles.length > 0 ? DOTFILES_NOT_TO_ROOT : null,
      };
    },
  );

  const refusedOwnerMap: HarnessLayoutSteps["refusedOwnerMap"] = (input) =>
    refusedOwnerMapNow(input).pipe(
      // The create was refused, so this launch prepares nothing: a start waiting on it is told.
      Effect.tap((refusal) =>
        refusal === null || input.launchId === undefined
          ? Effect.void
          : prepareSettled(input.launchId, refusal.message),
      ),
    );

  const refusedOwnerMapNow: HarnessLayoutSteps["refusedOwnerMap"] = Effect.fnUntraced(
    function* (input) {
      const { layout } = input;
      if (layout.layout !== "person") return null;
      const lacks = ownerMapRefusalOf(input.error);
      if (lacks === null) return null;
      const unchecked = input.error.code === "owner-map-unverified";
      yield* repo.recordCapability({
        imageKey: layout.imageKey,
        runtime: layout.runtime,
        person: false,
        missing: [lacks],
        confirmed: !unchecked,
        ...(unchecked ? { replacing: "unconfirmed" as const } : {}),
      });
      const refused = (message: string) =>
        new LaunchRefusedError({ reason: "harness-layout", message: message, cause: input.error });
      if (layout.onMissing === "refuse") {
        return refused(
          unchecked
            ? UNCHECKED_IMAGE_REFUSAL
            : layout.source === "operator"
              ? operatorPersonRefusal([lacks])
              : personLayoutRefusal([lacks]),
        );
      }
      // A fresh worktree: nothing ran, and it stays without a layout; the image is known now.
      if (input.launchId !== undefined) {
        // An image sealant could not check is not one that cannot run per-person users.
        yield* repo.recordFallback(
          input.launchId,
          unchecked
            ? "sealant could not check whether this image runs per-person users"
            : `this image cannot run per-person users (${lacks})`,
        );
        layoutByLaunch.set(input.launchId, "shared");
      }
      return refused(
        unchecked
          ? UNCHECKED_IMAGE_REFUSAL
          : `This workspace cannot run per-person users (${lacks}), so nothing was started. The next launch here runs as one person.`,
      );
    },
  );

  const layoutOfLaunch: HarnessLayoutSteps["layoutOfLaunch"] = Effect.fnUntraced(
    function* (launchId) {
      if (launchId === null) return "shared";
      const known = layoutByLaunch.get(launchId);
      if (known !== undefined) return known;
      if (nothingRecorded()) return "shared";
      const record = yield* repo.launchLayout(launchId);
      if (record !== null && record.source === "fallback") fallbacksFromStore.add(launchId);
      // A person record is person, confirmed or still in prepare (decide wrote it before create;
      // a fallback rewrites it as shared): the window between decide and prepare's confirm is
      // person too, so nothing in it ever reads as a shared executor (review 3 of mend#553, P2-1).
      // Anything else, a launch from before this release included, ran as root.
      const layout: HarnessLayout =
        record !== null && record.layout === "person" ? "person" : "shared";
      // Compare-and-set: what settle wrote while the read was in flight (a fallback's shared, a
      // confirm's person) is newer than the record read, and stays (review 4 of mend#553, P3-5).
      const meanwhile = layoutByLaunch.get(launchId);
      if (meanwhile !== undefined) return meanwhile;
      layoutByLaunch.set(launchId, layout);
      return layout;
    },
  );
  return {
    standbyLayoutFor,
    sshResets,
    resetSshUser,
    fallbacksFromStore,
    forkSshReset,
    settlePrepare,
    settlePrepareNow,
    refusedOwnerMap,
    refusedOwnerMapNow,
    layoutOfLaunch,
  };
};

export type LayoutPrepares = ReturnType<typeof makeLayoutPrepares>;
