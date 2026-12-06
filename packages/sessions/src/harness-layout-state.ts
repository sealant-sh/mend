/**
 * The session engine's per-person steps (docs/adr/0016-per-person-harness-homes.md), behind
 * `MEND_HARNESS_LAYOUT`: the layout decided before create, what prepare runs and what it found,
 * the people an executor holds, the user each of their processes starts as, and the logins in
 * each person's home (decision 5). With `MEND_HARNESS_LAYOUT=shared` (the operator's opt-out) and
 * nothing recorded, nothing here reads the store, execs or calls sealant.
 */
import { type HarnessLayout, type LinuxIdentity } from "@mend/domain/workbench";
import {
  type HomeLogins,
  type LoginProvider,
  type LoginSkip,
  type PlacedLogins,
  SealantPlatformError,
} from "@mend/sealant";
import type { WorkspaceCredentialsOptions } from "@sealant/sdk";
import { Deferred, Duration, Effect, Option, Schedule } from "effect";
import * as Semaphore from "effect/Semaphore";

// ─── configuration ───────────────────────────────────────────────────────────
import {
  LOGIN_RELEASE_GRACE,
  type LoginNeed,
  type HarnessLayoutStepsDeps,
} from "./harness-layout-types.ts";
import { PERSON_LOCK_WAIT_SECONDS } from "./harness-layout.ts";

const BOUND = 2_048;
/** A map that forgets everything at a bound: what it holds is a cache, rebuilt on a miss. */
export const bounded = <K, V>() => {
  const map = new Map<K, V>();
  return {
    get: (key: K) => map.get(key),
    delete: (key: K) => map.delete(key),
    set: (key: K, value: V) => {
      // The oldest goes, one at a time: live launches are never flushed together.
      map.delete(key);
      if (map.size >= BOUND) {
        const oldest = map.keys().next();
        if (oldest.done !== true) map.delete(oldest.value);
      }
      map.set(key, value);
    },
  };
};

/**
 * What a create refused for its owner map lacks, by sealant's code, or null when the failure is not
 * about the owner map.
 */
export const ownerMapRefusalOf = (error: SealantPlatformError): string | null =>
  error.code === "owner-map-unsupported"
    ? "its sealantd does not restore files per person"
    : error.code === "owner-map-unverified"
      ? "the image could not be checked"
      : null;

/** What a POST names for the launcher's create-time logins, put elsewhere (decision 1's fallback). */
export const homeLoginsOf = (credentials: WorkspaceCredentialsOptions | undefined): HomeLogins => {
  const logins: HomeLogins = {};
  for (const provider of ["claude", "codex", "antigravity", "github"] as const) {
    const choice = credentials?.[provider];
    if (choice === true || typeof choice === "string") logins[provider] = choice;
  }
  return logins;
};

/** A person's home in an executor, and what sealant keeps there for them (decision 5). */
export interface HeldLogins {
  readonly identity: LinuxIdentity;
  /** Providers whose login sealant writes there. */
  readonly held: ReadonlySet<LoginProvider>;
  /** Optional providers the person had not connected when Mend last asked. */
  readonly absent: ReadonlySet<LoginProvider>;
  /**
   * Optional providers whose login file in the home sealant could not write (`login-file-unusable`):
   * not named again while the home is held, since only the person can change the file.
   */
  readonly unusable: ReadonlySet<LoginProvider>;
  /** What each login sealant placed there spends, as its last answer said (docs/adr/0018). */
  readonly placed: PlacedLogins;
}

/** Whether what a home holds covers what a process needs: no POST then. */
export const covers = (holding: HeldLogins | undefined, need: LoginNeed): boolean =>
  holding !== undefined &&
  need.required.every((provider) => holding.held.has(provider)) &&
  need.optional.every(
    (provider) =>
      holding.held.has(provider) || holding.absent.has(provider) || holding.unusable.has(provider),
  );

/**
 * What a home holds once a partial POST answered (sealant#337): a provider named `true` and not
 * left out is held; one named `null`, or left out for its account, is absent (sealant removed its
 * login); one left out for its file is unusable. What each spends is sealant's answer for the whole
 * home.
 */
export const heldAfter = (
  holding: HeldLogins | undefined,
  identity: LinuxIdentity,
  choices: ReadonlyMap<LoginProvider, true | null>,
  written: { readonly skipped: ReadonlyArray<LoginSkip>; readonly placed: PlacedLogins },
): HeldLogins => {
  const skipped = new Map(written.skipped.map((skip) => [skip.provider, skip]));
  const held = new Set(holding?.held ?? []);
  const absent = new Set(holding?.absent ?? []);
  const unusable = new Set(holding?.unusable ?? []);
  for (const [provider, choice] of choices) {
    const skip = skipped.get(provider);
    held.delete(provider);
    absent.delete(provider);
    unusable.delete(provider);
    if (choice === true && skip === undefined) held.add(provider);
    else if (skip?.reason === "login-file-unusable") unusable.add(provider);
    else absent.add(provider);
  }
  return { identity, held, absent, unusable, placed: written.placed };
};

/**
 * The key of one person's home in one executor: what their starts, releases, re-POSTs and the
 * startup reconciliation are serialised on. By home, so a home sealant lists is locked before Mend
 * knows whose it is.
 */
export const homeKey = (workspaceId: string, home: string) => `${workspaceId}\u0000${home}`;

/** A launch Mend cannot name, in a worktree that runs per person: never run as root there. */
export const UNKNOWN_LAUNCH_REFUSAL =
  "Mend cannot tell which workspace launch this process belongs to, and this worktree runs each person as their own user, so nothing was started. Start the session again.";

/**
 * The longest a person's start waits for the prepare of the launch that made its executor
 * (SLNT-1038). A prepare holds the person lock at most `PERSON_LOCK_WAIT_SECONDS` while it makes
 * its people; twice that leaves room for the rest of its one exec.
 */
export const PREPARE_WAIT_SECONDS = 2 * PERSON_LOCK_WAIT_SECONDS;

/** A start refused because its executor's prepare never settled (`PREPARE_WAIT_SECONDS`). */
export const PREPARE_UNSETTLED_REFUSAL = `This workspace was still being prepared after ${PREPARE_WAIT_SECONDS} s, so nothing was started here. Try again.`;

/** A start refused because the launch that made its executor ended inside its prepare. */
export const PREPARE_ENDED_REFUSAL =
  "This workspace's launch ended while it was being prepared, so nothing was started here. Start the session again.";

/** DELETE is retried: a release that fails leaves a login where nobody runs any more. */
export const RELEASE_RETRY = Schedule.max([Schedule.exponential("200 millis"), Schedule.recurs(4)]);
/** A re-POST after an authentication failure, at most this often per person and executor. */
export const RELOGIN_SPACING_MS = 60_000;

/**
 * The in-memory state the layout steps share, per process: what each launch decided, who is made
 * and holds a home in each executor, the login locks, and whether any layout was recorded.
 */
export const makeLayoutState = (deps: HarnessLayoutStepsDeps) => {
  const layoutByLaunch = bounded<string, HarnessLayout>();
  /**
   * Person launches decided here whose prepare has not settled yet (SLNT-1038), by launch: told
   * null once `settlePrepare` settled a layout, or the words of the launch's refusal.
   */
  const preparing = bounded<string, Deferred.Deferred<string | null>>();
  /** The people already made in an executor, per workspace. */
  const madeIn = bounded<string, Set<string>>();
  /** Whose process started last in an executor's worktree, per workspace. */
  const lastIn = bounded<string, string>();
  /**
   * Who holds a home in each executor, by workspace and person, with the launch that made it and
   * its launcher, whose create-time home is never released while the executor lives.
   */
  const loginsIn = bounded<
    string,
    {
      readonly launchId: string | null;
      launcher: string | null;
      readonly people: Map<string, HeldLogins>;
    }
  >();
  /** When each person's last process start was asked for, by workspace and home. */
  const startedAt = bounded<string, number>();
  const reloggedAt = bounded<string, number>();
  /** One login write or release at a time per person and executor. */
  const loginLocks = bounded<string, Semaphore.Semaphore>();
  const lockOf = (key: string) => {
    const known = loginLocks.get(key);
    if (known !== undefined) return known;
    const made = Semaphore.makeUnsafe(1);
    loginLocks.set(key, made);
    return made;
  };
  const executorOf = (workspaceId: string, launchId: string | null) => {
    const known = loginsIn.get(workspaceId);
    if (known !== undefined) return known;
    const made = { launchId, launcher: null, people: new Map<string, HeldLogins>() };
    loginsIn.set(workspaceId, made);
    return made;
  };
  /** Whether a start of this home's person was asked for within the grace. */
  const startedWithinGrace = (key: string, now: number) =>
    now - (startedAt.get(key) ?? Number.NEGATIVE_INFINITY) < releaseGraceMs;
  const releaseGraceMs = Duration.toMillis(deps.loginReleaseGrace ?? LOGIN_RELEASE_GRACE);
  /** Some launch or worktree has a layout recorded (at startup, or since). */
  let layoutsRecorded = deps.anyRecorded;
  const nothingRecorded = () => deps.flag === "shared" && !layoutsRecorded;
  /** Something was recorded: layout questions read the store from now on. */
  const markRecorded = () => {
    layoutsRecorded = true;
  };

  /** Tells whoever waits on a launch's prepare (`awaitPrepare`) that it settled, and how. */
  const prepareSettled = (launchId: string, refusal: string | null): Effect.Effect<void> =>
    Effect.suspend(() => {
      const latch = preparing.get(launchId);
      return latch === undefined
        ? Effect.void
        : Deferred.succeed(latch, refusal).pipe(Effect.asVoid);
    });

  /**
   * Waits, before anything makes a person's user in a person executor, until the launch that made
   * it has settled its prepare (SLNT-1038). The prepare's probe reads `/etc/passwd`, and a user
   * a shell made a few milliseconds earlier read as one the image ships: the launch fell back to
   * shared, a confirmed "no" was recorded against the image, and the shell ran as a person where
   * the session ran as root. Returns null to go on (the layout is settled, or nothing here is
   * waiting: a shared launch, a launch settled already, or one this process did not decide, as
   * after a restart, where no probe of this process is left to race), or the words a start is
   * refused with: the launch's own refusal, or the bound reached.
   */
  const awaitPrepare = (launchId: string): Effect.Effect<string | null> =>
    Effect.suspend(() => {
      const latch = preparing.get(launchId);
      if (latch === undefined) return Effect.succeed(null);
      if (Deferred.isDoneUnsafe(latch)) return Deferred.await(latch);
      return Deferred.await(latch).pipe(
        Effect.timeoutOption(Duration.seconds(PREPARE_WAIT_SECONDS)),
        Effect.flatMap((settled) => {
          if (Option.isSome(settled)) return Effect.succeed(settled.value);
          // A launch that ended without settling (its create failed, a defect): nobody waits on
          // it again, and this start is refused once, having made nothing.
          if (preparing.get(launchId) === latch) preparing.delete(launchId);
          return Effect.logWarning(
            "session engine: a launch's prepare did not settle; a start was refused",
          ).pipe(Effect.annotateLogs({ launchId }), Effect.as(PREPARE_UNSETTLED_REFUSAL));
        }),
      );
    });
  return {
    layoutByLaunch,
    preparing,
    madeIn,
    lastIn,
    loginsIn,
    startedAt,
    reloggedAt,
    loginLocks,
    lockOf,
    executorOf,
    startedWithinGrace,
    releaseGraceMs,
    nothingRecorded,
    markRecorded,
    prepareSettled,
    awaitPrepare,
  };
};

/** `makeLayoutState`'s maps and latches, which every part of the steps reads. */
export type LayoutState = ReturnType<typeof makeLayoutState>;
