/**
 * The session engine's per-person steps (docs/adr/0016-per-person-harness-homes.md), behind
 * `MEND_HARNESS_LAYOUT`: the layout decided before create, what prepare runs and what it found,
 * the people an executor holds, the user each of their processes starts as, and the logins in
 * each person's home (decision 5). With `MEND_HARNESS_LAYOUT=shared` (the operator's opt-out) and
 * nothing recorded, nothing here reads the store, execs or calls sealant.
 */
import type { HarnessLayoutsRepo, LinuxIdentitiesRepo, OrganizationMembersRepo } from "@mend/db";
import { type OrganizationId, type WorkspaceImage, WorktreeId } from "@mend/domain";
import {
  type HarnessLayout,
  type HarnessLayoutSource,
  type LinuxIdentity,
  loginWords,
} from "@mend/domain/workbench";
import {
  type HeldHome,
  type LoginProvider,
  type LoginSkip,
  PersonLayoutPlatform,
  type PlacedLogin,
  type PlacedLogins,
  type ProcessUser,
  SealantPlatformError,
  type SealantProcessesShape,
  type WorkspaceRef,
} from "@mend/sealant";
import type { Harness, WorkspaceCredentialsOptions } from "@sealant/sdk";
import { Deferred, Duration, Effect } from "effect";
import type * as Scope from "effect/Scope";

import { LaunchRefusedError, LaunchStepFailedError } from "./engine/refusals.ts";
import { type PrepareFinding, layoutProbeScript, personPrepareScript } from "./harness-layout.ts";

// ─── configuration ───────────────────────────────────────────────────────────

/** A person's logins outlive a start by this much before an idle check may release them. */
export const LOGIN_RELEASE_GRACE: Duration.Duration = Duration.minutes(1);

/**
 * The waits between attempts to set a fallback executor's SSH user back to root (decision 10),
 * after the first: about two minutes in all, then again at the executor's next process start.
 */
export const SSH_RESET_DELAYS: ReadonlyArray<Duration.Duration> = [1, 2, 4, 8, 16, 32, 60].map(
  (seconds) => Duration.seconds(seconds),
);

/**
 * The session line when sealant runs SSH sessions as a user but the launcher's person could not be
 * bound there (a refused or unanswered binding, a sealant without the route): Remote-SSH stays root.
 */
export const REMOTE_SSH_ROOT_WORDS = "Remote-SSH: root, sealant can't bind your person";

/** The session line when sealant runs no SSH session as a user (an older sealant or SDK). */
export const REMOTE_SSH_ROOT_UNSUPPORTED_WORDS = "Remote-SSH: root, this Sealant runs it as root";

/** What a person launch's line says when its Remote-SSH runs as root (docs/adr/0016). */
export const remoteSshRootWords = (reason: "unbound" | "not-taken"): string =>
  reason === "unbound" ? REMOTE_SSH_ROOT_WORDS : REMOTE_SSH_ROOT_UNSUPPORTED_WORDS;

/** The session line while a fallback executor's SSH user is not yet back to root. */
export const REMOTE_SSH_RESET_PENDING_WORDS =
  "Remote-SSH unavailable · the workspace's SSH user is not yet back to root · retrying";

// ─── what a launch runs ──────────────────────────────────────────────────────

/**
 * A launch's layout, decided before its create. `recorded`: the decision is in
 * `executor_layouts` (anything but the flag-off default, which leaves no row: a launch with no
 * row is `shared`, as every launch before this release).
 */
export type LaunchLayout =
  | {
      readonly layout: "shared";
      readonly source: HarnessLayoutSource;
      readonly reason: string | null;
      /** Prepare runs the image probe and records what it found. */
      readonly probe: boolean;
      /**
       * The recorded "no" the probe checks again (its reasons, compared when the probe's answer
       * replaces it); null where nothing was recorded, and the answer is only a first guess.
       */
      readonly replaces?: ReadonlyArray<string> | null;
      readonly imageKey: string | null;
      readonly runtime: string;
      readonly recorded: boolean;
    }
  | {
      readonly layout: "person";
      readonly source: HarnessLayoutSource;
      readonly onMissing: PrepareFinding;
      readonly launcher: LinuxIdentity;
      /** Current members of the organization other than the launcher, made when their saved directory is in the restored head. */
      readonly members: ReadonlyArray<LinuxIdentity>;
      readonly imageKey: string;
      readonly runtime: string;
    };

/** The flag-off launch: no row, no probe, exactly as before this release. */
export const SHARED_AS_BEFORE: LaunchLayout = {
  layout: "shared",
  source: "flag",
  reason: null,
  probe: false,
  imageKey: null,
  runtime: "unknown",
  recorded: false,
};

/** A launch refused before create, with the line the session settles on (decision 14). */
export const layoutRefused = (message: string) =>
  new LaunchRefusedError({ reason: "harness-layout", message: message });

/** What prepare found, once the executor exists. */
export type PrepareOutcome =
  | {
      readonly layout: "person";
      /**
       * The people prepare made whose restored saved directory holds an opencode database:
       * scrubbed of in-app logins as each of them, off the launch path (decision 8a).
       */
      readonly opencode: ReadonlyArray<LinuxIdentity>;
    }
  | {
      readonly layout: "shared";
      readonly fallback: string | null;
      /**
       * Why the launcher's dotfiles were not applied, when decision 1's fallback to `/root` had
       * some: sealant's `dotfiles.apply` runs only as a person, never as root (sealant#334), and the
       * create, made for a person launch, applied none at boot. Null otherwise.
       */
      readonly dotfilesNotApplied?: string | null;
    };

// ─── logins per person (decision 5) ──────────────────────────────────────────

/**
 * The logins a process needs in its person's home: the harness's own provider, without which it
 * is refused, and the rest, written when connected and left out when not. An agent session
 * gets the person's other logins too, so Codex can run agy as the same person, unless that person
 * chose "Give my sessions only the selected agent's login" (`selectedOnly`, amendment of
 * 2026-10-10). A shell, a Service, pi and opencode are open workbenches (the create's own ladder
 * for them names every provider), so nothing is required of them, and the setting does not narrow
 * them. pi and opencode also take the ChatGPT login sealant makes for each from the person's Codex
 * account (sealant#336), in place of the copy Mend's seed made. Whose logins they are is never a
 * question here: every write names the person whose process it is (`onBehalfOf`).
 */
export interface LoginNeed {
  readonly required: ReadonlyArray<LoginProvider>;
  readonly optional: ReadonlyArray<LoginProvider>;
}

/** Whether a harness's sessions are narrowed by `selectedOnly`: Claude, Codex, and Antigravity. */
export const narrowsToOwnLogin = (harness: string): boolean =>
  harness === "claude" || harness === "codex" || harness === "antigravity";

export const loginNeedOf = (
  harness: string,
  options: { readonly selectedOnly?: boolean } = {},
): LoginNeed => {
  const selectedOnly = options.selectedOnly === true;
  switch (harness) {
    case "claude":
      return {
        required: ["claude"],
        optional: selectedOnly ? ["github"] : ["codex", "antigravity", "github"],
      };
    case "codex":
      return {
        required: ["codex"],
        optional: selectedOnly ? ["github"] : ["claude", "antigravity", "github"],
      };
    case "antigravity":
      return {
        required: ["antigravity"],
        optional: selectedOnly ? ["github"] : ["claude", "codex", "github"],
      };
    case "pi":
      return { required: [], optional: ["claude", "codex", "antigravity", "github", "pi"] };
    case "opencode":
      return { required: [], optional: ["claude", "codex", "antigravity", "github", "opencode"] };
    default:
      return { required: [], optional: ["claude", "codex", "antigravity", "github"] };
  }
};

const PROVIDER_NAMES: Readonly<Record<LoginProvider, string>> = {
  claude: "Claude",
  codex: "Codex",
  github: "GitHub",
  antigravity: "Antigravity",
  pi: "pi's ChatGPT",
  opencode: "opencode's ChatGPT",
};

/** Why sealant refused or left out a provider's login (`SealantApiError.reason`, sealant#335/#337). */
export type LoginRefusalReason = LoginSkip["reason"];

/**
 * The refusal before start (decision 5): the needed provider is not connected, its login needs
 * reconnecting, its account is not one the provider takes, or its login file in the person's home
 * cannot be written. Nobody else's login is used. The person's user and home may already be made
 * (that runs beside the POST), and what the POST wrote of the rest is released with the Mend token
 * minted for them.
 */
export const loginRefusal = (provider: LoginProvider, reason: LoginRefusalReason): string => {
  const name = PROVIDER_NAMES[provider];
  switch (reason) {
    case "connected-account-invalid":
      return `Your ${name} login needs reconnecting. Reconnect ${name} to start a session here. ${connectWay(provider)}`;
    case "connected-account-unsupported":
      return `Your connected ${name} account cannot be used for this. Connect another to start a session here. ${connectWay(provider)}`;
    case "login-file-unusable":
      return `Your ${name} login could not be written into your home in this workspace: its file there is not a plain file of yours. Start a new worktree, or remove the file.`;
    case "connected-account-missing":
      return `Connect ${name} to start a session here. ${connectWay(provider)}`;
  }
};

/**
 * Where a person connects the account a refusal names: the web's settings or the CLI. pi's and
 * opencode's ChatGPT logins are made from the person's Codex account (sealant#336).
 */
export const connectWay = (provider: LoginProvider): string =>
  `Connect it in Settings → Connected accounts, or run mend connect ${
    provider === "pi" || provider === "opencode" ? "codex" : provider
  }.`;

const CHATGPT_SKIP_WORDS: Readonly<Record<LoginRefusalReason, string>> = {
  "connected-account-missing": "no Codex account is connected",
  "connected-account-invalid": "the Codex login needs reconnecting",
  "connected-account-unsupported": "the Codex account is not a ChatGPT login",
  "login-file-unusable": "its login file in your home is not a plain file of yours",
};

/**
 * The session line when sealant left pi's or opencode's ChatGPT login out of a person's put
 * (sealant#336/#337): what was observed, never a verdict, and, when the Codex login it would be
 * made from is a key, which key (docs/adr/0018, decision 5). Null for any other provider, whose
 * absence an open workbench does not need said.
 */
export const loginLeftOutWords = (skip: LoginSkip, codex?: PlacedLogin): string | null => {
  if (skip.provider !== "pi" && skip.provider !== "opencode") return null;
  const what = `${PROVIDER_NAMES[skip.provider]} login not written`;
  return skip.reason === "connected-account-unsupported" && codex?.kind === "api-key"
    ? `${what} · it takes a ChatGPT login, and yours is ${loginWords("codex", { kind: "api-key", suffix: codex.suffix }, "added-it")}`
    : `${what} · ${CHATGPT_SKIP_WORDS[skip.reason]}`;
};

export const isLoginNotWritten = (error: unknown): error is LaunchStepFailedError =>
  error instanceof LaunchStepFailedError && error.reason === "login-not-written";

/** A process refused because its person's needed login is missing (`loginRefusal`). */
export const loginRefused = (message: string) =>
  new LaunchRefusedError({ reason: "person-login", message: message });

const loginProviderOf = (word: string | undefined): LoginProvider | null => {
  switch (word) {
    case "claude":
    case "codex":
    case "github":
    case "antigravity":
    case "pi":
    case "opencode":
      return word;
    default:
      return null;
  }
};

const refusalReasonOf = (code: string): LoginRefusalReason | null => {
  switch (code) {
    case "connected-account-missing":
    case "connected-account-invalid":
    case "connected-account-unsupported":
      return code;
    default:
      return null;
  }
};

/**
 * The account a whole POST was refused for, by sealant's stable code (`SealantApiError.reason`:
 * `connected-account-missing`, `-invalid` or `-unsupported`) and its `provider` (sealant#335).
 * Null for any other failure. Nothing was written: sealant resolves every account before it writes
 * any.
 */
export const refusedAccountOf = (
  error: SealantPlatformError,
): { readonly provider: LoginProvider; readonly reason: LoginRefusalReason } | null => {
  const reason = refusalReasonOf(error.code);
  const provider = loginProviderOf(error.provider);
  return provider === null || reason === null ? null : { provider, reason };
};

/**
 * Whether a failed turn's words say its harness was refused for its login (a 401, an expired or
 * revoked OAuth token, Claude's "Please run /login"): what makes Mend write the person's login
 * into their home once more (decision 5, "one re-POST after an authentication failure").
 */
export const isAuthenticationFailure = (error: string | null): boolean =>
  error !== null &&
  /\b401\b|unauthori[sz]ed|authentication[_ ](?:error|required)|failed to authenticate|invalid (?:api key|x-api-key|bearer|grant)|oauth token|please run \/login|please sign in|not logged in|token (?:has )?(?:expired|been revoked)/i.test(
    error,
  );

/** The providers a launch's create wrote into the launcher's home (`credentialsHome`). */
export const loginsOfCreate = (
  credentials: WorkspaceCredentialsOptions | undefined,
): ReadonlyArray<LoginProvider> =>
  (["claude", "codex", "antigravity", "github"] as const).filter(
    (provider) => credentials?.[provider] !== undefined && credentials[provider] !== false,
  );

/**
 * A person launch's create ladder (decision 5): only the attempts that name every provider its
 * harness needs. The ladder steps down past a provider sealant refused, and for a person launch it
 * stops at the harness's own: below it the agent would start signed out, so the create's refusal
 * of that account is the launch's (`createLoginRefusal`), as a join's POST refusal is.
 */
export const personCreateAttempts = (
  attempts: ReadonlyArray<WorkspaceCredentialsOptions | undefined>,
  harness: string,
): ReadonlyArray<WorkspaceCredentialsOptions | undefined> => {
  const required = loginNeedOf(harness).required;
  return attempts.filter((credentials) =>
    required.every((provider) => loginsOfCreate(credentials).includes(provider)),
  );
};

/**
 * The rungs a create asks next after sealant refused one, or null when it stops. A refusal sealant names
 * (sealant#335: missing, needs reconnecting, unsupported) of a provider the launch needs stops the
 * ladder: asking again with that login refuses again, and the refusal is the launch's
 * (`createLoginRefusal`). One of a provider it does not need drops every rung that names it, as a
 * join's partial write leaves it out. A refusal without sealant's code that still says a connected
 * account was refused steps down one rung, as before.
 */
export const nextCreateAttempts = (
  error: SealantPlatformError,
  remaining: ReadonlyArray<WorkspaceCredentialsOptions | undefined>,
  needed: ReadonlyArray<LoginProvider>,
): ReadonlyArray<WorkspaceCredentialsOptions | undefined> | null => {
  const refused = refusedAccountOf(error);
  if (refused !== null) {
    if (needed.includes(refused.provider)) return null;
    const next = remaining.filter(
      (credentials) => !loginsOfCreate(credentials).includes(refused.provider),
    );
    return next.length === 0 ? null : next;
  }
  return error.message.toLowerCase().includes("connected account") && remaining.length > 0
    ? remaining
    : null;
};

/**
 * What a person launch's create refused for the account its harness needs: the words a join's
 * refusal uses (`loginRefusal`). sealant names the account (sealant#335); a refusal without its code
 * that still says a connected account was refused is the harness's own, since the ladder asked
 * for it on every attempt. Null for any other failure, and for a harness that needs no login.
 */
export const createLoginRefusal = (
  error: SealantPlatformError,
  harness: string,
): LaunchRefusedError | null => {
  const required = loginNeedOf(harness).required;
  const refused = refusedAccountOf(error);
  if (refused !== null) {
    return required.includes(refused.provider)
      ? loginRefused(loginRefusal(refused.provider, refused.reason))
      : null;
  }
  const [provider] = required;
  return provider !== undefined && error.message.toLowerCase().includes("connected account")
    ? loginRefused(loginRefusal(provider, "connected-account-missing"))
    : null;
};

/**
 * A person launch's create ladder without a login sealant refused as one no launch carries: a Claude
 * API key, which sealant places only by a put into a person's own home (docs/adr/0018, decision 4).
 * Every rung from the refused one on loses that provider, and the person's first process puts it
 * into their home. Null for any other refusal.
 */
export const withoutLaunchRefusedLogin = (
  error: SealantPlatformError,
  attempts: ReadonlyArray<WorkspaceCredentialsOptions | undefined>,
): {
  readonly provider: LoginProvider;
  readonly attempts: ReadonlyArray<WorkspaceCredentialsOptions | undefined>;
} | null => {
  const refused = refusedAccountOf(error);
  if (refused === null || refused.reason !== "connected-account-unsupported") return null;
  const { provider } = refused;
  if (
    provider !== "claude" &&
    provider !== "codex" &&
    provider !== "antigravity" &&
    provider !== "github"
  )
    return null;
  return {
    provider,
    attempts: attempts.map((credentials) => {
      if (credentials?.[provider] === undefined) return credentials;
      const { [provider]: _, ...rest } = credentials;
      return rest;
    }),
  };
};

/**
 * The refusal of a Claude API key where everyone's logins share one home (`/root` in the shared
 * layout): sealant never places a key there, since a join or a shared-control turn would spend it for
 * someone else (docs/adr/0018, decision 4).
 */
export const SHARED_HOME_CLAUDE_KEY_REFUSAL = `Your Claude login is an API key. This workspace keeps everyone's logins in one shared home, where a key is never placed, so nothing was started. Make a Claude subscription your default login to start here. ${connectWay("claude")}`;

/** Whether sealant refused a Claude account for holding an API key (`connected-account-unsupported`). */
export const isClaudeKeyRefusal = (refused: {
  readonly provider: LoginProvider;
  readonly reason: LoginRefusalReason;
}): boolean => refused.provider === "claude" && refused.reason === "connected-account-unsupported";

/**
 * A shared launch's create refused for the harness's own Claude login because it is a key: its
 * words (`SHARED_HOME_CLAUDE_KEY_REFUSAL`), never a Claude started signed out. Null otherwise.
 */
export const sharedHomeKeyRefusal = (
  error: SealantPlatformError,
  harness: string,
): LaunchRefusedError | null => {
  const refused = refusedAccountOf(error);
  return refused !== null &&
    isClaudeKeyRefusal(refused) &&
    loginNeedOf(harness).required.includes("claude")
    ? loginRefused(SHARED_HOME_CLAUDE_KEY_REFUSAL)
    : null;
};

/** What a fresh worktree's launch is predicted on (`freshLaunchLayout`). */
export interface FreshLaunchInput {
  readonly ownerUserId: string;
  readonly image: Effect.Effect<WorkspaceImage>;
  readonly harness: Harness;
  readonly launcherHasDotfiles?: Effect.Effect<boolean>;
}

/**
 * The layout a standby boots in (docs/adr/0016, per-person standbys). A `person` standby boots
 * with its owner's capture owner map and their logins in their own home, on the image answer
 * `imageKey` named, so a new answer for the image drains it.
 */
export type StandbyLayout =
  | { readonly layout: "shared" }
  | { readonly layout: "person"; readonly imageKey: string; readonly runtime: string };

export const SHARED_STANDBY: StandbyLayout = { layout: "shared" };

export interface HarnessLayoutSteps {
  readonly flag: HarnessLayout;
  /** The layout of a capture-mode launch, before its create; a refusal fails with its line. */
  readonly decide: (input: {
    readonly worktreeId: WorktreeId;
    readonly sessionId: string;
    readonly launchId: string;
    readonly ownerUserId: string;
    readonly organizationId: OrganizationId;
    /** The image the create will ask for (read only when the flag or the worktree asks). */
    readonly image: Effect.Effect<WorkspaceImage>;
    /** The harness the create will ask for: part of the image sealant reports on. */
    readonly harness: Harness;
    /** Whether the worktree's head capture holds `harness/people/` (read only when needed). */
    readonly headHasPeople: Effect.Effect<boolean>;
    /**
     * The launch claimed a standby, booted in this layout, whose claim found the launch would run
     * in it (`standbyLayoutFor`): that stands.
     */
    readonly standby?: HarnessLayout;
    /**
     * Whether the launcher keeps dotfiles this project applies: read only when the flag would make
     * a fresh worktree person and the platform cannot apply dotfiles as a person yet.
     */
    readonly launcherHasDotfiles?: Effect.Effect<boolean>;
  }) => Effect.Effect<LaunchLayout, SealantPlatformError | LaunchRefusedError>;
  /**
   * Whether any executor of the worktree can run the person layout: `MEND_HARNESS_LAYOUT=person` (the default), or the worktree
   * already person. One row read; with neither, a process start asks nothing else here.
   */
  readonly mayRunPerson: (worktreeId: WorktreeId) => Effect.Effect<boolean>;
  /**
   * Whether the worktree's next launch would run `person` (decision 14), asked of a worktree whose
   * live executor is `shared`: the flag, the worktree's record and the image's capability, read as
   * `decide` reads them, with nothing recorded. True only on an answer a per-person executor gave
   * (Mend's confirmed record), never on a prediction. False with `MEND_HARNESS_LAYOUT=shared`,
   * with no read at all.
   */
  readonly nextLaunchPerson: (input: {
    readonly worktreeId: WorktreeId;
    readonly ownerUserId: string;
    readonly image: Effect.Effect<WorkspaceImage>;
    readonly harness: Harness;
    readonly launcherHasDotfiles?: Effect.Effect<boolean>;
  }) => Effect.Effect<boolean>;
  /**
   * Whether any worktree may run the person layout at all: `MEND_HARNESS_LAYOUT=person` (the default), or a layout recorded (at
   * startup, or since). Answered from memory. False means `mayRunPerson` answers false for every
   * worktree without a read, so a caller may skip the reads it would make to ask it.
   */
  readonly personPossible: () => boolean;
  /**
   * A worktree's layout is being recorded outside these steps (the operator's `harnessLayout`,
   * noted before its write): from now on the steps read the store again. With `MEND_HARNESS_LAYOUT=shared` and
   * nothing recorded, it is the only way a layout gets recorded (`decide` records nothing then),
   * so nothing polls the store for one (docs/adr/0016). Another engine over the same database (a
   * second Mend, or `MEND_MODE=api` beside `MEND_MODE=worker`) sees such a record only after it
   * restarts (deploy/aws/issues-for-real-ha.md, A6).
   */
  readonly noteRecorded: () => void;
  /**
   * The layout a fresh worktree's launch would run in for this owner, image and harness, as
   * `decide` would choose it: `shared` with the flag `shared`, an image or runtime that cannot
   * run per person, or dotfiles the platform cannot apply per person. What a standby for this
   * owner boots in. Null when it cannot be told now (the control plane could not be asked, and
   * nothing known of the image says shared): the pool keeps what it has rather than draining on a
   * passing failure (review 2 of mend#582, N7), and a claim goes cold.
   */
  readonly freshLaunchLayout: (input: FreshLaunchInput) => Effect.Effect<StandbyLayout | null>;
  /**
   * The layout a standby must have booted in to serve this worktree's launch, or null when none
   * may (a standby is created before any worktree is known): a worktree with no layout, whose
   * head holds no `people/`, takes a standby in the layout its fresh launch is predicted
   * (`fresh`, read only with the flag `person`). A worktree already person, or asked for per
   * person, launches cold.
   */
  readonly standbyLayoutFor: (
    worktreeId: WorktreeId,
    fresh: FreshLaunchInput,
    /** Whether the worktree's head holds `harness/people/`, read only with the flag `person`. */
    headHasPeople?: Effect.Effect<boolean>,
  ) => Effect.Effect<StandbyLayout | null>;
  /**
   * One identity pickup ticket per person prepare may make (docs/adr/0016, decision 4), by
   * account: what prepare's exec redeems for each person it makes, their Mend token of this
   * launch and their git author, minted only at redemption, so a person prepare skips gets none.
   * Null for a shared launch. Memory only: it rides prepare's exec, so it adds no exec; the
   * caller discards the tickets when that exec ends.
   */
  readonly prepareTickets: (input: {
    readonly layout: LaunchLayout;
    readonly launchId: string;
    readonly sessionId: string;
    readonly worktreeId: string;
  }) => Effect.Effect<ReadonlyMap<string, string> | null>;
  /** What prepare runs in the executor's first exec for this layout, after the helper install. */
  readonly prepareScript: (
    layout: LaunchLayout,
    places: { readonly harnessHome: string; readonly repo: string },
    tickets?: ReadonlyMap<string, string> | null,
  ) => string | null;
  /**
   * What prepare's output says, recorded: the person layout confirmed (the worktree is person
   * from now on), a fallback to shared on a fresh worktree (the launcher's logins and dotfiles put
   * where a shared executor reads them first), or a refusal.
   */
  readonly settlePrepare: (input: {
    readonly layout: LaunchLayout;
    readonly launchId: string;
    readonly worktreeId: WorktreeId;
    readonly workspace: WorkspaceRef;
    readonly stdout: string;
    readonly fallback: {
      /**
       * The launcher's create-time logins, as the create that answered named them: what their
       * home holds once the layout is person. Undefined when unknown (a standby claimed after a
       * restart): then nothing is taken as held, and their first process asks for their logins.
       */
      readonly credentials: WorkspaceCredentialsOptions | undefined;
      /**
       * What the create's ladder asked for first (`credentialAttempts[0]`): a provider asked for
       * and not in `credentials` was refused by sealant, absent until the home is released.
       */
      readonly asked?: WorkspaceCredentialsOptions | undefined;
      /**
       * Logins the create left out for a put into the launcher's home, because no launch carries
       * them (`withoutLaunchRefusedLogin`): neither held nor absent there, and asked for in the
       * `/root` write.
       */
      readonly deferred?: ReadonlyArray<LoginProvider>;
      /**
       * What the launch starts (`loginNeedOf`): the providers the `/root` write must not leave
       * out. Null when unknown: then every provider the create named is needed.
       */
      readonly harness?: string | null;
      readonly dotfiles: ReadonlyArray<{
        readonly data: string;
        readonly manager: string;
        readonly bootstrap: boolean;
      }>;
    };
    /**
     * Told when a fallback's reset of the workspace's SSH user to root (decision 10) has not
     * reached sealant (`false`: Remote-SSH is unavailable there), and again once it has (`true`).
     * The reset is tried off the launch path, with backoff, and again at the next process start
     * in the executor; nothing waits on it.
     */
    readonly onSshReset?: (resolved: boolean) => Effect.Effect<void>;
  }) => Effect.Effect<
    PrepareOutcome,
    SealantPlatformError | LaunchRefusedError | LaunchStepFailedError
  >;
  /**
   * A person launch's create, refused for its owner map (decision 13's words): sealant's
   * `owner-map-unsupported` (the image's sealantd does not restore files per person) or
   * `owner-map-unverified` (sealant could not check the image, recorded only over an unconfirmed
   * answer). What it found is recorded against the image, so the next launch of a fresh worktree
   * decides shared before create; a worktree already person stays person and is refused. Null for
   * any other failure.
   */
  readonly refusedOwnerMap: (input: {
    readonly layout: LaunchLayout;
    readonly launchId: string | undefined;
    readonly error: SealantPlatformError;
  }) => Effect.Effect<LaunchRefusedError | null>;
  /** The layout of the executor a launch made: its record, or `shared` without one. */
  readonly layoutOfLaunch: (launchId: string | null) => Effect.Effect<HarnessLayout>;
  /**
   * The user a person's process starts as in a person-layout executor, made there first when it
   * is their first process (one exec), with their own logins written into their home before it
   * starts (one sealant call, once that exec confirmed the user and home), and the worktree repair
   * started when the person differs from the last one whose process started there (one exec,
   * never awaited). A write that fails without refusing a login is asked once more, after the
   * user and home are ensured again; failing again, the start is refused. Refused when sealant left
   * the harness's own provider out of that call (not connected, needs reconnecting, or its file
   * unusable), what it did write recorded for the release that follows, and when the launch is
   * unknown in a worktree that runs per person (never run as root there). Never another
   * person's process or login in its place. Null in a shared executor: the process runs as root,
   * as before.
   */
  readonly processAs: (input: {
    readonly workspace: WorkspaceRef;
    readonly launchId: string | null;
    readonly accountId: string;
    /** The session the process belongs to: what its shim and helper name (`MEND_SESSION_ID`). */
    readonly sessionId: string;
    /** That session's worktree, which a person's identity ticket names. */
    readonly worktreeId: string;
    /** What the process runs, which decides the logins it needs (`loginNeedOf`). */
    readonly harness: string;
    /** Who has a live process in the executor: read only when a start does not finish. */
    readonly live: Effect.Effect<ReadonlySet<string>>;
    /**
     * Told once the person's user and home exist in the executor, before their logins are
     * written (decision 5): their deliveries run beside that write, and only the start waits for
     * both (Performance). Never told in a shared executor, or for a start refused before its
     * home exec confirmed them; the caller completes it with null.
     */
    readonly homeReady?: Deferred.Deferred<PersonHome | null>;
    /**
     * Told, as `settlePrepare`'s is, about a fallback executor's SSH reset this start found
     * pending after a restart (`resetSshUser`).
     */
    readonly onSshReset?: (resolved: boolean) => Effect.Effect<void>;
  }) => Effect.Effect<
    {
      readonly user: ProcessUser;
      readonly env: Readonly<Record<string, string>>;
      /** The session line's words for an optional login this start's put left out. */
      readonly loginsLeftOut: ReadonlyArray<string>;
      /** What each login in the person's home spends, as sealant last answered (docs/adr/0018). */
      readonly logins: PlacedLogins;
    } | null,
    SealantPlatformError | LaunchRefusedError | LaunchStepFailedError
  >;
  /**
   * The user a one-off write of a person's (a pasted image) runs as in a person-layout executor,
   * for the scope it is acquired in, with a Mend token of that write's own (mend#615 reviews 2
   * and 3). One root exec ensures their user and home as a start's retry does
   * (`personHomeEnsureScript`: made whole when missing, nothing in a home already made changed) and
   * writes the token into root's own `WRITE_TOKENS_DIR` (`tokenFile`, which the write's exec
   * names): root writes nothing of the person's. None of their logins is written, nothing is
   * delivered (no dotfiles or install.sh, skills, secret files or shell profile) and the worktree
   * repair does not start; the person is not recorded as made, so their first process here still
   * makes them and gets its first-process deliveries. The token redeems pickups only, lapses
   * `WRITE_TOKEN_TTL_MS` after it is issued, is never reached by a bulk revocation of the person's
   * tokens, and is revoked, exactly it, when the scope closes, on every path (`endWriteToken`).
   * Null in a shared executor; refused where `processAs` refuses.
   */
  readonly homeForWrite: (input: {
    readonly workspace: WorkspaceRef;
    readonly launchId: string | null;
    readonly accountId: string;
    readonly sessionId: string;
    readonly worktreeId: string;
  }) => Effect.Effect<
    {
      readonly identity: LinuxIdentity;
      readonly user: ProcessUser;
      readonly tokenFile: string;
    } | null,
    SealantPlatformError | LaunchRefusedError | LaunchStepFailedError,
    Scope.Scope
  >;
  /**
   * Whether Mend holds a home in this executor that an idle check could release: answered from
   * memory, so an exit in a shared executor, or one with only its launcher, reads nothing more.
   */
  readonly holdsReleasable: (workspaceId: string) => boolean;
  /**
   * Releases the logins of every person who holds a home in the executor and has no live process
   * there (`live`, read only when there is a home to release), except the launcher's create-time
   * home, which stays while the executor lives: DELETE, retried, then their Mend token of the
   * launch revoked. A person whose process started within the grace is checked again once it has
   * passed. Never fails: what could not be released stays held until the executor ends.
   */
  readonly releaseIdle: (input: {
    readonly workspaceId: string;
    readonly workspace: Effect.Effect<WorkspaceRef, SealantPlatformError>;
    readonly live: Effect.Effect<ReadonlySet<string>>;
    /** Whose launch made the executor: their create-time home is never released. Null: unknown. */
    readonly launcher: Effect.Effect<string | null>;
  }) => Effect.Effect<void>;
  /**
   * Writes a person's logins into their home once more after their harness was refused for its
   * login (decision 5): one sealant call, at most once a minute per person and executor. Never
   * fails.
   */
  readonly relogin: (input: {
    readonly workspace: WorkspaceRef;
    readonly launchId: string | null;
    readonly accountId: string;
    readonly harness: string;
    /** Who has a live process there: nobody is written into whom nothing runs. */
    readonly live: Effect.Effect<ReadonlySet<string>>;
  }) => Effect.Effect<void>;
  /**
   * At startup (decision 5, reconciliation against `GET`): what sealant keeps in a live person
   * executor's homes becomes what Mend knows it holds, and a home whose person has no live process
   * there is released, the launcher's create-time home excepted. Never fails.
   */
  readonly reconcileLogins: (input: {
    readonly workspace: WorkspaceRef;
    readonly launchId: string;
    readonly launcher: string;
    /** Who has a live process there, read after sealant's homes are listed. */
    readonly live: Effect.Effect<ReadonlySet<string>>;
    /**
     * A conversation home sealant lists (`/run/mend/conv/<session id>`, decision 6): kept for the
     * conversation's live process, or released, by the caller.
     */
    readonly conversationHome?: (held: HeldHome) => Effect.Effect<void>;
  }) => Effect.Effect<void>;
  /** An executor ended: what Mend kept about its people goes with it. */
  readonly forgetExecutor: (workspaceId: string) => void;
}

/** A person's home in an executor, ready for their deliveries (`processAs`'s `homeReady`). */
export interface PersonHome {
  readonly identity: LinuxIdentity;
  readonly user: ProcessUser;
  /** This start made their user and home here: their first process in this executor. */
  readonly made: boolean;
}

/** What prepare runs for a layout (`HarnessLayoutSteps.prepareScript`). */
export const layoutPrepareScript: HarnessLayoutSteps["prepareScript"] = (
  layout,
  places,
  tickets,
) => {
  if (layout.layout === "person") {
    const ticketOf = (person: LinuxIdentity) => {
      const ticket = tickets?.get(person.accountId);
      return ticket === undefined ? {} : { ticket };
    };
    return personPrepareScript(
      [
        { person: layout.launcher, ifSaved: false, ...ticketOf(layout.launcher) },
        ...layout.members.map((person) => ({ person, ifSaved: true, ...ticketOf(person) })),
      ],
      places,
    );
  }
  return layout.probe ? layoutProbeScript([]) : null;
};

/** What `makeHarnessLayoutSteps` builds its steps over. */
export interface HarnessLayoutStepsDeps {
  readonly flag: HarnessLayout;
  readonly repo: HarnessLayoutsRepo["Service"];
  readonly identities: LinuxIdentitiesRepo["Service"];
  readonly platform: PersonLayoutPlatform["Service"];
  readonly organizations: OrganizationMembersRepo["Service"];
  readonly sealant: Pick<SealantProcessesShape, "exec">;
  readonly harnessHome: string;
  /** The server's `APP_URL`, every person process's `MEND_ORIGIN` (`personProcessEnv`). */
  readonly origin: string;
  /**
   * An identity pickup ticket (purpose `session-token`) for `person` in `launchId`, bound to them:
   * redeemed, it answers their Mend token, minted then, and their git author.
   */
  readonly identityTicket: (input: {
    readonly sessionId: string;
    readonly worktreeId: string;
    readonly launchId: string;
    readonly person: LinuxIdentity;
  }) => Effect.Effect<string>;
  /** Forget a ticket the exec that carried it no longer needs (`PickupTickets.discard`). */
  readonly discardTicket: (ticket: string) => void;
  /**
   * Revoke a person's Mend tokens of a launch issued before `issuedBefore`: their logins there
   * were released, or their start was refused. A token minted for a start after it stays.
   */
  readonly revokePersonToken: (
    launchId: string,
    accountId: string,
    issuedBefore: Date,
  ) => Effect.Effect<void>;
  /**
   * A ticket that mints a one-off write's own Mend token into `file` when redeemed
   * (`homeForWrite`). No read; nothing is minted until it is redeemed.
   */
  readonly writeTokenTicket: (input: {
    readonly sessionId: string;
    readonly worktreeId: string;
    readonly launchId: string;
    readonly person: LinuxIdentity;
    readonly file: string;
  }) => Effect.Effect<string>;
  /**
   * That write ended: its ticket goes, and the token it minted, exactly that one, is revoked, now
   * or by the redemption still in flight; a revocation that fails is retried until done
   * (`write-tokens.ts`). Never fails.
   */
  readonly endWriteToken: (ticket: string) => Effect.Effect<void>;
  /**
   * Whether a person chose "Give my sessions only the selected agent's login"
   * (`UserAgentLoginsRepo`): read for that person's own Claude or Codex process only, never for
   * anyone else's. False (every login they connected) when absent.
   */
  readonly selectedOnly?: (accountId: string) => Effect.Effect<boolean>;
  /** `HarnessLayoutConfig.loginReleaseGrace`; `LOGIN_RELEASE_GRACE` when absent. */
  readonly loginReleaseGrace?: Duration.Duration;
  /** Starts work that nothing waits on (the worktree repair). */
  readonly fork: (effect: Effect.Effect<void>) => Effect.Effect<void>;
  /**
   * Whether any launch or worktree had a layout recorded when this process started
   * (`HarnessLayoutsRepo.anyRecorded`, one query). With `MEND_HARNESS_LAYOUT=shared` and none, every layout
   * question answers `shared` with no store read, until something is recorded.
   */
  readonly anyRecorded: boolean;
}
