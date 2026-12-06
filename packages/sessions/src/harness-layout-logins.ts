import { randomBytes } from "node:crypto";

/**
 * The session engine's per-person steps (docs/adr/0016-per-person-harness-homes.md), behind
 * `MEND_HARNESS_LAYOUT`: the layout decided before create, what prepare runs and what it found,
 * the people an executor holds, the user each of their processes starts as, and the logins in
 * each person's home (decision 5). With `MEND_HARNESS_LAYOUT=shared` (the operator's opt-out) and
 * nothing recorded, nothing here reads the store, execs or calls sealant.
 */
import { WorktreeId } from "@mend/domain";
import { type LinuxIdentity, MEND_GROUP, linuxHomeOf } from "@mend/domain/workbench";
import {
  type HomeLogins,
  type LoginProvider,
  type LoginSkip,
  type WorkspaceRef,
} from "@mend/sealant";
import { Cause, Clock, Deferred, Duration, Effect, Exit, Option } from "effect";

import { LaunchStepFailedError } from "./engine/refusals.ts";
import type { LayoutPrepares } from "./harness-layout-prepares.ts";
import type { LayoutState } from "./harness-layout-state.ts";
import { covers, heldAfter, homeKey, UNKNOWN_LAUNCH_REFUSAL } from "./harness-layout-state.ts";
// ─── configuration ───────────────────────────────────────────────────────────
import {
  layoutRefused,
  type LoginNeed,
  narrowsToOwnLogin,
  loginNeedOf,
  loginRefusal,
  loginLeftOutWords,
  isLoginNotWritten,
  loginRefused,
  refusedAccountOf,
  type HarnessLayoutSteps,
  type HarnessLayoutStepsDeps,
} from "./harness-layout-types.ts";
import {
  identityPickupScript,
  writeTokenFileOf,
  writeTokenNameOf,
  homeForWriteScript,
  personHomeEnsureScript,
  personHomeScript,
  personProcessEnv,
  processUserOf,
  worktreeRepairScript,
} from "./harness-layout.ts";
/**
 * A person's process started as them: their user and home made, and their logins written into it,
 * once their launch's prepare settled.
 */
export const makeLayoutLogins = (
  deps: HarnessLayoutStepsDeps,
  state: LayoutState,
  prepares: LayoutPrepares,
) => {
  const { repo, identities, platform, sealant } = deps;
  const { madeIn, lastIn, loginsIn, startedAt, lockOf, executorOf, nothingRecorded, awaitPrepare } =
    state;
  const { sshResets, fallbacksFromStore, forkSshReset, layoutOfLaunch } = prepares;
  /** A home recorded as held although Mend cannot say what sealant wrote: a release reaches it. */
  const keepHeldFor = (workspaceId: string, launchId: string | null, identity: LinuxIdentity) => {
    const people = executorOf(workspaceId, launchId).people;
    const holding = people.get(identity.accountId);
    people.set(identity.accountId, {
      identity,
      held: new Set(holding?.held ?? []),
      absent: new Set(holding?.absent ?? []),
      unusable: new Set(holding?.unusable ?? []),
      placed: holding?.placed ?? {},
    });
  };

  /**
   * A person's logins written into their home in this executor (decision 5): one partial POST
   * (sealant#337) naming the providers the process needs that the home does not hold yet, so a
   * join is exactly one sealant call. sealant writes what the person has connected and answers what it
   * left out: an optional provider left out is not asked for again; a required one refuses the
   * process with sealant's reason, and what the POST did write is recorded held, so the release
   * that follows a refused start reaches it. One sealant answered `home-busy` is asked again
   * shortly. Any other failure leaves the home recorded as held (sealant may have written it), so a
   * release still reaches it, and is `person_login_not_written`. Run under the home's lock, once
   * the person's user and home exist (`processAs`).
   */
  const writeLogins = Effect.fn("HarnessLayoutSteps.writeLogins")(function* (input: {
    readonly workspace: WorkspaceRef;
    readonly launchId: string | null;
    readonly identity: LinuxIdentity;
    readonly need: LoginNeed;
  }) {
    const { identity, need } = input;
    const people = executorOf(input.workspace.id, input.launchId).people;
    const holding = people.get(identity.accountId);
    if (covers(holding, need)) return [];
    const required = new Set(need.required);
    const choices = new Map<LoginProvider, true | null>();
    for (const provider of [...need.required, ...need.optional]) {
      if (holding?.held.has(provider) === true || choices.has(provider)) continue;
      // A file only the person can fix is not named again while the home is held.
      if (holding?.unusable.has(provider) === true && !required.has(provider)) continue;
      choices.set(
        provider,
        holding?.absent.has(provider) === true && !required.has(provider) ? null : true,
      );
    }
    const logins: HomeLogins = {};
    for (const [provider, choice] of choices) logins[provider] = choice;
    const home = linuxHomeOf(identity);
    let busy = 0;
    for (let attempt = 0; attempt < 4; attempt++) {
      const written = yield* platform
        .postCredentials(input.workspace, {
          onBehalfOf: identity.accountId,
          home,
          owner: { uid: identity.uid, gid: MEND_GROUP.gid },
          logins,
          partial: true,
        })
        .pipe(Effect.result);
      if (written._tag === "Success") {
        const skipped = new Map(written.success.skipped.map((skip) => [skip.provider, skip]));
        people.set(identity.accountId, heldAfter(holding, identity, choices, written.success));
        const refused = need.required
          .map((provider) => skipped.get(provider))
          .find((skip) => skip !== undefined);
        if (refused !== undefined) {
          return yield* loginRefused(loginRefusal(refused.provider, refused.reason));
        }
        return written.success.skipped;
      }
      const error = written.failure;
      if (error.code === "home-busy" && busy < 3) {
        busy++;
        yield* Effect.sleep(Duration.millis(200 * busy));
        continue;
      }
      keepHeldFor(input.workspace.id, input.launchId, identity);
      // A put sealant refused whole for an account (never a partial one's, sealant#337): its words.
      const refusedWhole = refusedAccountOf(error);
      if (refusedWhole !== null) {
        return yield* loginRefused(loginRefusal(refusedWhole.provider, refusedWhole.reason));
      }
      return yield* new LaunchStepFailedError({
        reason: "login-not-written",
        message: `${identity.name}'s logins could not be written into this workspace: ${error.message}`,
        cause: error,
      });
    }
    keepHeldFor(input.workspace.id, input.launchId, identity);
    return yield* new LaunchStepFailedError({
      reason: "login-not-written",
      message: `${identity.name}'s logins could not be written into this workspace: sealant kept refusing`,
    });
  });

  const homeForWrite: HarnessLayoutSteps["homeForWrite"] = Effect.fnUntraced(function* (input) {
    if (input.launchId === null) {
      // As `processAs`: never as root in a worktree that runs per person.
      if (
        !nothingRecorded() &&
        (yield* repo.worktreeLayout(WorktreeId.make(input.worktreeId))).layout === "person"
      ) {
        return yield* layoutRefused(UNKNOWN_LAUNCH_REFUSAL);
      }
      return null;
    }
    const launchId = input.launchId;
    // As `processAs`: their user is made only once the launch's prepare has read the image.
    const unsettled = yield* awaitPrepare(launchId);
    if (unsettled !== null) return yield* layoutRefused(unsettled);
    if ((yield* layoutOfLaunch(launchId)) !== "person") return null;
    const identity = yield* identities
      .ensureIdentity(input.accountId)
      .pipe(Effect.mapError((error) => layoutRefused(error.message)));
    const user = processUserOf(identity);
    const workspaceId = input.workspace.id;
    // Every write its own token, a person already made here included: the token their processes
    // hold is theirs to lose to an idle release meanwhile (mend#615 review 3, 615-r3-2).
    const tokenFile = writeTokenFileOf(
      writeTokenNameOf(yield* Clock.currentTimeMillis, randomBytes(16).toString("hex")),
    );
    // The ticket and its end together, before anything can redeem it: whatever happens after,
    // the token it mints is revoked when the scope closes, and none is minted once it has.
    const ticket = yield* Effect.acquireRelease(
      deps.writeTokenTicket({
        sessionId: input.sessionId,
        worktreeId: input.worktreeId,
        launchId,
        person: identity,
        file: tokenFile,
      }),
      (minted) => deps.endWriteToken(minted),
    );
    // As root, one exec: their user and home ensured as a start's retry ensures them (#619), which
    // changes nothing in a home already made, and the token written into root's own directory.
    // Nothing of the person's is written by root.
    const result = yield* lockOf(homeKey(workspaceId, linuxHomeOf(identity))).withPermit(
      sealant.exec(input.workspace.id, [
        "sh",
        "-c",
        homeForWriteScript(identity, ticket, tokenFile, { harnessHome: deps.harnessHome }),
      ]),
    );
    if (result.exitCode !== 0) {
      return yield* new LaunchStepFailedError({
        reason: "user-not-made",
        message: `${identity.name} could not be made in this workspace: ${result.stderr.trim()}`,
      });
    }
    return { identity, user, tokenFile };
  });

  const processAs: HarnessLayoutSteps["processAs"] = Effect.fn("HarnessLayoutSteps.processAs")(
    function* (input) {
      // A fallback's SSH reset sealant has not taken yet: tried again, never awaited.
      yield* forkSshReset(input.workspace.id);
      if (input.launchId === null) {
        // A launch Mend cannot name: in a worktree that runs per person every executor is a
        // person executor, and a root process there could read every home. Refused.
        if (
          !nothingRecorded() &&
          (yield* repo.worktreeLayout(WorktreeId.make(input.worktreeId))).layout === "person"
        ) {
          return yield* layoutRefused(UNKNOWN_LAUNCH_REFUSAL);
        }
        return null;
      }
      const launchId = input.launchId;
      // Nothing makes their user before the launch's prepare has read the image (SLNT-1038).
      const unsettled = yield* awaitPrepare(launchId);
      if (unsettled !== null) return yield* layoutRefused(unsettled);
      if ((yield* layoutOfLaunch(launchId)) !== "person") {
        // A fallback executor this process did not settle (a restart since): its reset to root
        // may be pending, so it is made pending again, from the store's record (decision 10).
        if (fallbacksFromStore.delete(launchId) && !sshResets.has(input.workspace.id)) {
          sshResets.set(input.workspace.id, {
            workspace: input.workspace,
            notify: input.onSshReset ?? (() => Effect.void),
            running: false,
            told: false,
          });
          yield* forkSshReset(input.workspace.id);
        }
        return null;
      }
      const identity = yield* identities
        .ensureIdentity(input.accountId)
        .pipe(Effect.mapError((error) => layoutRefused(error.message)));
      const workspaceId = input.workspace.id;
      const key = homeKey(workspaceId, linuxHomeOf(identity));
      // The start's whole make-and-POST holds the home's lock, so a release or the startup
      // reconciliation never runs between what it reads and what it writes (review of mend#564,
      // P2-1).
      const leftOut = yield* lockOf(key).withPermit(
        Effect.gen(function* () {
          startedAt.set(key, yield* Clock.currentTimeMillis);
          const made = madeIn.get(workspaceId) ?? new Set<string>();
          const needsHome = !made.has(identity.accountId);
          const holding = loginsIn.get(workspaceId)?.people.get(identity.accountId);
          // The person's own choice, for their own process: whose setting it is and whose logins
          // are written are the same person. Read only when their home lacks something the
          // default asks for: a home that covers it covers the narrower need too, so a later
          // start reads nothing (Performance).
          const broad = loginNeedOf(input.harness);
          const need =
            covers(holding, broad) ||
            !narrowsToOwnLogin(input.harness) ||
            deps.selectedOnly === undefined
              ? broad
              : loginNeedOf(input.harness, {
                  selectedOnly: yield* deps.selectedOnly(input.accountId),
                });
          const needsLogins = !covers(holding, need);
          const tellHomeReady = (madeNow: boolean) =>
            input.homeReady === undefined
              ? Effect.void
              : Deferred.succeed(input.homeReady, {
                  identity,
                  user: processUserOf(identity),
                  made: madeNow,
                }).pipe(Effect.asVoid);
          if (!needsHome) yield* tellHomeReady(false);
          if (!needsHome && !needsLogins) return [];
          let minted = false;
          /** One exec as root, confirmed only by its exit. */
          const homeExec = (script: string) =>
            Effect.gen(function* () {
              const result = yield* sealant.exec(input.workspace.id, ["sh", "-c", script]);
              if (result.exitCode !== 0) {
                return yield* new LaunchStepFailedError({
                  reason: "user-not-made",
                  message: `${identity.name} could not be made in this workspace: ${result.stderr.trim()}`,
                });
              }
            });
          // Their first process in this executor: their user, home and saved directory
          // (`personHomeScript`, idempotent, so a server restart that forgot costs one more exec and
          // changes nothing), in one exec whose Mend token and git author ride through a pickup
          // (decision 4): no exec of their own, and neither in its arguments.
          const makeHome = Effect.gen(function* () {
            if (!needsHome) return;
            const ticket = yield* deps.identityTicket({
              sessionId: input.sessionId,
              worktreeId: input.worktreeId,
              launchId,
              person: identity,
            });
            minted = true;
            yield* homeExec(
              `${personHomeScript(identity, { harnessHome: deps.harnessHome })}\n` +
                identityPickupScript([{ person: identity, ticket }]),
            ).pipe(Effect.ensuring(Effect.sync(() => deps.discardTicket(ticket))));
            made.add(identity.accountId);
            madeIn.set(workspaceId, made);
            yield* tellHomeReady(true);
          });
          // Their own logins (decision 5), one sealant call, only once the exec above confirmed their
          // user and home: sealant's write and the making of the home never touch it at once (the
          // box, 2026-10-09: a first steer's write raced `useradd` and the skeleton copy, and
          // exited 1). A write that failed without refusing a login (unconfirmed, a home not
          // usable) is asked once more, after their user and home are ensured again without
          // touching what is in the home, where their deliveries may be running by then
          // (`personHomeEnsureScript`); then the start is refused. Nobody else's login is ever
          // read or written for them.
          const write = writeLogins({ workspace: input.workspace, launchId, identity, need });
          const writeThem = needsLogins
            ? write.pipe(
                Effect.catch((error) =>
                  !isLoginNotWritten(error)
                    ? Effect.fail(error)
                    : homeExec(
                        personHomeEnsureScript(identity, { harnessHome: deps.harnessHome }),
                      ).pipe(
                        Effect.andThen(write),
                        Effect.mapError((again) =>
                          isLoginNotWritten(again)
                            ? new LaunchStepFailedError({
                                reason: "login-not-written",
                                message: `${again.message} Asked twice; nothing was started for ${identity.name}.`,
                                cause: again,
                              })
                            : again,
                        ),
                      ),
                ),
              )
            : Effect.succeed<ReadonlyArray<LoginSkip>>([]);
          /**
           * A start that did not finish (refused, or interrupted): the Mend token its home exec
           * minted goes (review of mend#564, P2-3), and their next start makes them again; their
           * user and home stay, holding no login. Unless the person still runs something here:
           * their processes read the token file this start rewrote, so it stays theirs.
           */
          const undoMinted = Effect.gen(function* () {
            if (!minted) return;
            if ((yield* input.live).has(identity.accountId)) return;
            made.delete(identity.accountId);
            yield* deps.revokePersonToken(
              launchId,
              identity.accountId,
              new Date((yield* Clock.currentTimeMillis) + 1),
            );
          });
          return yield* makeHome.pipe(
            Effect.andThen(writeThem),
            // Refused: the token minted for it goes. Interrupted mid-write (a client that went
            // away) or died there: sealant may have written, so the home is recorded held for a
            // release to reach, and the token goes all the same.
            Effect.onExit((exit) =>
              Exit.isSuccess(exit)
                ? Effect.void
                : Effect.gen(function* () {
                    if (needsLogins && Option.isNone(Cause.findErrorOption(exit.cause))) {
                      keepHeldFor(workspaceId, launchId, identity);
                    }
                    yield* undoMinted;
                  }),
            ),
          );
        }),
      );
      const last = lastIn.get(workspaceId);
      if (last !== undefined && last !== identity.accountId) {
        // Another person's process starts in the worktree: what earlier processes left without
        // group write is repaired, off the critical path.
        yield* deps.fork(
          sealant.exec(input.workspace.id, ["sh", "-c", worktreeRepairScript()]).pipe(
            Effect.tap((result) =>
              Effect.logInfo("session engine: worktree repair · observed").pipe(
                Effect.annotateLogs({
                  workspaceId,
                  exitCode: result.exitCode,
                  repaired: result.stdout.split("\n").filter((line) => line.length > 0).length,
                }),
              ),
            ),
            Effect.catch((error) =>
              Effect.logWarning("session engine: worktree repair did not run").pipe(
                Effect.annotateLogs({ workspaceId, message: error.message }),
              ),
            ),
            Effect.asVoid,
          ),
        );
      }
      lastIn.set(workspaceId, identity.accountId);
      return {
        user: processUserOf(identity),
        env: personProcessEnv(deps.harnessHome, identity, input.sessionId, deps.origin),
        logins: loginsIn.get(workspaceId)?.people.get(identity.accountId)?.placed ?? {},
        loginsLeftOut: leftOut.flatMap((skip) => {
          const words = loginLeftOutWords(
            skip,
            loginsIn.get(workspaceId)?.people.get(identity.accountId)?.placed.codex,
          );
          return words === null ? [] : [words];
        }),
      };
    },
  );
  return {
    keepHeldFor,
    writeLogins,
    homeForWrite,
    processAs,
  };
};

export type LayoutLogins = ReturnType<typeof makeLayoutLogins>;
