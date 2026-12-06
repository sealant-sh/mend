/**
 * The session engine's per-person steps (docs/adr/0016-per-person-harness-homes.md), behind
 * `MEND_HARNESS_LAYOUT`: the layout decided before create, what prepare runs and what it found,
 * the people an executor holds, the user each of their processes starts as, and the logins in
 * each person's home (decision 5). With `MEND_HARNESS_LAYOUT=shared` (the operator's opt-out) and
 * nothing recorded, nothing here reads the store, execs or calls sealant.
 */
import { type LinuxIdentity, MEND_GROUP, linuxHomeOf } from "@mend/domain/workbench";
import { type HomeLogins, type LoginProvider, type WorkspaceRef } from "@mend/sealant";
import { catchUnlessInterrupted } from "@mend/telemetry";
import { Clock, Duration, Effect } from "effect";

import { CONVERSATION_HOMES } from "./conversation-home.ts";
import type { LayoutPrepares } from "./harness-layout-prepares.ts";
import type { LayoutState } from "./harness-layout-state.ts";
import { heldAfter, homeKey, RELEASE_RETRY, RELOGIN_SPACING_MS } from "./harness-layout-state.ts";
// ─── configuration ───────────────────────────────────────────────────────────
import {
  loginNeedOf,
  type HarnessLayoutSteps,
  type HarnessLayoutStepsDeps,
} from "./harness-layout-types.ts";
/**
 * Logins let go of: an idle person's home released, a login written again before it expires, the
 * homes an executor holds reconciled with what it should, and an executor forgotten.
 */
export const makeLayoutReleases = (
  deps: HarnessLayoutStepsDeps,
  state: LayoutState,
  prepares: LayoutPrepares,
) => {
  const { identities, platform } = deps;
  const {
    madeIn,
    lastIn,
    loginsIn,
    reloggedAt,
    lockOf,
    executorOf,
    startedWithinGrace,
    releaseGraceMs,
  } = state;
  const { sshResets, layoutOfLaunch } = prepares;
  const holdsReleasable: HarnessLayoutSteps["holdsReleasable"] = (workspaceId) => {
    const entry = loginsIn.get(workspaceId);
    if (entry === undefined) return false;
    for (const accountId of entry.people.keys()) if (accountId !== entry.launcher) return true;
    return false;
  };

  /**
   * One person's home released: sealant's files and record (pi's and opencode's ChatGPT logins among
   * them, which sealant writes and removes, sealant#336), and their token.
   */
  const releaseHome = Effect.fnUntraced(function* (input: {
    readonly workspace: WorkspaceRef;
    readonly launchId: string | null;
    readonly home: string;
    readonly identity: LinuxIdentity | null;
    readonly startedAtMs: number;
    readonly why: string;
    /** Their Mend token goes too: not when the home only held someone else's login. */
    readonly revoke: boolean;
  }) {
    const workspaceId = input.workspace.id;
    yield* platform.deleteCredentials(input.workspace, { home: input.home }).pipe(
      Effect.retry(RELEASE_RETRY),
      Effect.andThen(
        Effect.logInfo(`session engine: a person's logins released ${input.why}· observed`).pipe(
          Effect.annotateLogs({ workspaceId, home: input.home }),
        ),
      ),
      Effect.catch((error) =>
        Effect.logWarning(
          "session engine: a person's logins were not released; they go with the executor",
        ).pipe(Effect.annotateLogs({ workspaceId, home: input.home, message: error.message })),
      ),
    );
    const identity = input.identity;
    if (identity === null) return;
    // Only tokens minted before the release began: one minted for a start since stays.
    if (input.revoke && input.launchId !== null) {
      yield* deps.revokePersonToken(
        input.launchId,
        identity.accountId,
        new Date(input.startedAtMs),
      );
    }
  });

  const releaseIdle: HarnessLayoutSteps["releaseIdle"] = (input) =>
    Effect.gen(function* () {
      const entry = loginsIn.get(input.workspaceId);
      if (entry === undefined) return;
      if (entry.launcher === null) entry.launcher = yield* input.launcher;
      // Whose create-time home it is must be known: unknown, nothing is released.
      const launcher = entry.launcher;
      if (launcher === null) return;
      const candidates = [...entry.people.keys()].filter((accountId) => accountId !== launcher);
      if (candidates.length === 0) return;
      const live = yield* input.live;
      const idle = candidates.filter((accountId) => !live.has(accountId));
      if (idle.length === 0) return;
      // The handle first, outside every lock: a start never waits on a sealant lookup.
      const workspace = yield* input.workspace;
      let recheck = false;
      for (const accountId of idle) {
        const holding = entry.people.get(accountId);
        if (holding === undefined) continue;
        const home = linuxHomeOf(holding.identity);
        const key = homeKey(input.workspaceId, home);
        yield* lockOf(key).withPermit(
          Effect.gen(function* () {
            // Under the lock, again: a start that ran meanwhile (it held this lock across its
            // make-and-POST) has set its time, and its process row may not be written yet.
            if (entry.people.get(accountId) !== holding) return;
            const now = yield* Clock.currentTimeMillis;
            if (startedWithinGrace(key, now)) {
              recheck = true;
              return;
            }
            entry.people.delete(accountId);
            // Their next process here makes them again: a new Mend token (theirs is revoked
            // below), and their logins written once more.
            madeIn.get(input.workspaceId)?.delete(accountId);
            yield* releaseHome({
              workspace,
              launchId: entry.launchId,
              home,
              identity: holding.identity,
              startedAtMs: now,
              why: "",
              revoke: true,
            });
          }),
        );
      }
      if (recheck) {
        yield* deps.fork(
          Effect.sleep(Duration.millis(releaseGraceMs)).pipe(Effect.andThen(releaseIdle(input))),
        );
      }
    }).pipe(
      catchUnlessInterrupted((cause) =>
        Effect.logWarning("session engine: the idle-login check did not finish").pipe(
          Effect.annotateLogs({ workspaceId: input.workspaceId, cause: String(cause) }),
        ),
      ),
      Effect.withSpan("HarnessLayoutSteps.releaseIdle"),
    );

  const relogin: HarnessLayoutSteps["relogin"] = (input) =>
    Effect.gen(function* () {
      if ((yield* layoutOfLaunch(input.launchId)) !== "person") return;
      const identity = yield* identities.ensureIdentity(input.accountId);
      const home = linuxHomeOf(identity);
      const key = homeKey(input.workspace.id, home);
      const now = yield* Clock.currentTimeMillis;
      const last = reloggedAt.get(key);
      if (last !== undefined && now - last < RELOGIN_SPACING_MS) return;
      // Nobody is written into whom nothing runs: that login would never be released.
      if (!(yield* input.live).has(input.accountId)) return;
      reloggedAt.set(key, now);
      const people = executorOf(input.workspace.id, input.launchId).people;
      yield* lockOf(key).withPermit(
        Effect.gen(function* () {
          const holding = people.get(input.accountId);
          const providers = new Set([
            ...(holding?.held ?? []),
            ...loginNeedOf(input.harness).required,
          ]);
          if (providers.size === 0) return;
          const choices = new Map<LoginProvider, true>();
          const logins: HomeLogins = {};
          for (const provider of providers) {
            choices.set(provider, true);
            logins[provider] = true;
          }
          // Recorded before the write: whatever sealant does with it, a release reaches it.
          people.set(input.accountId, {
            identity,
            held: providers,
            absent: new Set(holding?.absent ?? []),
            unusable: new Set(holding?.unusable ?? []),
            placed: holding?.placed ?? {},
          });
          // Partial, as a start's: an account refused since leaves the rest written.
          const written = yield* platform.postCredentials(input.workspace, {
            onBehalfOf: identity.accountId,
            home,
            owner: { uid: identity.uid, gid: MEND_GROUP.gid },
            logins,
            partial: true,
          });
          people.set(input.accountId, heldAfter(holding, identity, choices, written));
          yield* Effect.logInfo(
            "session engine: a person's logins written again after an authentication failure · observed",
          ).pipe(Effect.annotateLogs({ workspaceId: input.workspace.id, home }));
        }),
      );
    }).pipe(
      catchUnlessInterrupted((cause) =>
        Effect.logWarning("session engine: a person's logins were not written again").pipe(
          Effect.annotateLogs({ workspaceId: input.workspace.id, cause: String(cause) }),
        ),
      ),
      Effect.withSpan("HarnessLayoutSteps.relogin"),
    );

  const reconcileLogins: HarnessLayoutSteps["reconcileLogins"] = (input) =>
    Effect.gen(function* () {
      if ((yield* layoutOfLaunch(input.launchId)) !== "person") return;
      const workspaceId = input.workspace.id;
      const executor = executorOf(workspaceId, input.launchId);
      // The launcher's create-time home is theirs for the executor's life, whoever started first.
      executor.launcher = input.launcher;
      // sealant's homes first, then who is live: a person whose first process starts in between is
      // live by then, or inside the grace below (review of mend#564, P2-2).
      const listed = yield* platform.listCredentials(input.workspace);
      // A conversation home is its conversation's, whoever's login it holds: the caller decides.
      if (input.conversationHome !== undefined) {
        for (const held of listed) {
          if (held.home.startsWith(`${CONVERSATION_HOMES}/`)) yield* input.conversationHome(held);
        }
      }
      const homes = listed.filter((held) =>
        // Only a person's home under /home: `/root` is no person's in this layout.
        held.home.startsWith("/home/"),
      );
      if (homes.length === 0) return;
      const live = yield* input.live;
      // Whose each home is, by its name, whether or not they run anything now.
      const named = yield* identities.identitiesNamed(
        homes.map((held) => held.home.slice("/home/".length)),
      );
      const byHome = new Map(named.map((identity) => [linuxHomeOf(identity), identity]));
      let recheck = false;
      for (const held of homes) {
        const key = homeKey(workspaceId, held.home);
        yield* lockOf(key).withPermit(
          Effect.gen(function* () {
            const identity = byHome.get(held.home) ?? null;
            // A home Mend already holds for someone (a start since this Mend came up) is left as
            // Mend recorded it: never released from under them.
            const holder = [...executor.people.values()].find(
              (holding) => linuxHomeOf(holding.identity) === held.home,
            );
            if (holder !== undefined) return;
            const now = yield* Clock.currentTimeMillis;
            if (startedWithinGrace(key, now)) {
              recheck = true;
              return;
            }
            const running =
              identity !== null &&
              (identity.accountId === input.launcher || live.has(identity.accountId));
            // Whose sealant says it is must be the person the home belongs to: a login of anyone
            // else in it is released, never adopted (review of mend#564, P3-2).
            const owned =
              identity !== null &&
              (yield* platform.sealantUserOf(identity.accountId).pipe(
                Effect.map((sealantUser) => sealantUser === held.onBehalfOf),
                Effect.orElseSucceed(() => false),
              ));
            if (running && owned) {
              executor.people.set(identity.accountId, {
                identity,
                held: new Set(held.providers),
                absent: new Set(),
                unusable: new Set(),
                placed: held.placed,
              });
              // They are made in this executor (they run here), and their token file is theirs:
              // a later start makes them again only once released, so it rewrites and revokes
              // nothing of their running processes (review 2 of mend#564, P2).
              const made = madeIn.get(workspaceId) ?? new Set<string>();
              made.add(identity.accountId);
              madeIn.set(workspaceId, made);
              return;
            }
            // A person whose last process ended while this Mend was down, or a home holding
            // someone else's login: released. A running person keeps their own Mend token.
            if (identity !== null && !running) madeIn.get(workspaceId)?.delete(identity.accountId);
            yield* releaseHome({
              workspace: input.workspace,
              launchId: input.launchId,
              home: held.home,
              identity,
              startedAtMs: now,
              why: "at startup ",
              revoke: !running,
            });
          }),
        );
      }
      // A home left for a start inside the grace is looked at again once it has passed.
      if (recheck) {
        yield* deps.fork(
          Effect.sleep(Duration.millis(releaseGraceMs)).pipe(
            Effect.andThen(reconcileLogins(input)),
          ),
        );
      }
    }).pipe(
      catchUnlessInterrupted((cause) =>
        Effect.logWarning("session engine: the logins of a live executor were not reconciled").pipe(
          Effect.annotateLogs({ workspaceId: input.workspace.id, cause: String(cause) }),
        ),
      ),
      Effect.withSpan("HarnessLayoutSteps.reconcileLogins"),
    );

  const forgetExecutor: HarnessLayoutSteps["forgetExecutor"] = (workspaceId) => {
    sshResets.delete(workspaceId);
    loginsIn.delete(workspaceId);
    madeIn.delete(workspaceId);
    lastIn.delete(workspaceId);
  };
  return {
    holdsReleasable,
    releaseHome,
    releaseIdle,
    relogin,
    reconcileLogins,
    forgetExecutor,
  };
};

export type LayoutReleases = ReturnType<typeof makeLayoutReleases>;
