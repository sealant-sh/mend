import { randomBytes } from "node:crypto";

/**
 * The session engine's per-person steps (docs/adr/0016-per-person-harness-homes.md), behind
 * `MEND_HARNESS_LAYOUT`: the layout decided before create, what prepare runs and what it found,
 * the people an executor holds, the user each of their processes starts as, and the logins in
 * each person's home (decision 5). With `MEND_HARNESS_LAYOUT=shared` (the operator's opt-out) and
 * nothing recorded, nothing here reads the store, execs or calls sealant.
 */
import type { HarnessLayoutsRepo, LinuxIdentitiesRepo, OrganizationMembersRepo } from "@mend/db";
import {
  imageHasScreen,
  type OrganizationId,
  type WorkspaceImage,
  WorktreeId,
} from "@mend/domain";
import {
  DEFAULT_HARNESS_LAYOUT,
  type HarnessLayout,
  HarnessLayout as HarnessLayoutSchema,
  type HarnessLayoutSource,
  type LinuxIdentity,
  MEND_GROUP,
  linuxHomeOf,
  loginWords,
} from "@mend/domain/workbench";
import {
  CONTROL_PLANE_UNREADABLE,
  type HeldHome,
  type HomeLogins,
  type LoginProvider,
  type LoginSkip,
  PersonLayoutPlatform,
  type PlacedLogin,
  type PlacedLogins,
  type ProcessUser,
  SealantPlatformError,
  type SealantProcessesShape,
  workspaceProcessUserObstacleOf,
  type WorkspaceRef,
} from "@mend/sealant";
import type { Harness, WorkspaceCredentialsOptions } from "@sealant/sdk";
import {
  Cause,
  Clock,
  Config,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Schedule,
  Schema,
} from "effect";
import * as Context from "effect/Context";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { CONVERSATION_HOMES } from "./conversation-home.ts";
import { LaunchRefusedError, LaunchStepFailedError } from "./engine/refusals.ts";
import {
  type LayoutCapability,
  type PrepareFinding,
  UNKNOWN_CAPABILITY,
  decideHarnessLayout,
  identityPickupScript,
  writeTokenFileOf,
  writeTokenNameOf,
  homeForWriteScript,
  imageLayoutKeyOf,
  identityRefusal,
  layoutProbeScript,
  operatorPersonRefusal,
  ownerMapRefusal,
  parseLayoutReport,
  personLayoutRefusal,
  UNCHECKED_IMAGE_REFUSAL,
  usersNotMadeFallback,
  usersNotMadeRefusal,
  personHomeEnsureScript,
  personHomeScript,
  PERSON_LOCK_WAIT_SECONDS,
  personPrepareScript,
  personProcessEnv,
  processUserOf,
  recheckOf,
  runtimeLayoutObstacle,
  worktreeRepairScript,
} from "./harness-layout.ts";
import { DOTFILES_NOT_TO_ROOT } from "./person-deliveries.ts";

// ─── configuration ───────────────────────────────────────────────────────────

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
>()("@mend/sessions/HarnessLayoutConfig") {}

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

export const HarnessLayoutConfigLive: Layer.Layer<HarnessLayoutConfig, Config.ConfigError> =
  Layer.effect(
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
export const HarnessLayoutConfigShared: Layer.Layer<HarnessLayoutConfig> = Layer.succeed(
  HarnessLayoutConfig,
  { flag: "shared" },
);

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
 * is refused, and the rest, written when connected and left out when not. A Claude or Codex
 * session also takes its person's other agent login (Codex, Claude), so its agent can run the
 * other CLI (a Codex review from a Claude session) on the same person's login, unless that person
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
      return { required: ["claude"], optional: selectedOnly ? ["github"] : ["codex", "github"] };
    case "codex":
      return { required: ["codex"], optional: selectedOnly ? ["github"] : ["claude", "github"] };
    case "antigravity":
      return {
        required: ["antigravity"],
        optional: selectedOnly ? ["github"] : ["claude", "codex", "github"],
      };
    case "pi":
      return { required: [], optional: ["claude", "codex", "github", "pi"] };
    case "opencode":
      return { required: [], optional: ["claude", "codex", "github", "opencode"] };
    default:
      return { required: [], optional: ["claude", "codex", "github"] };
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

const isLoginNotWritten = (error: unknown): error is LaunchStepFailedError =>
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

const SHARED_STANDBY: StandbyLayout = { layout: "shared" };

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

const BOUND = 2_048;
/** A map that forgets everything at a bound: what it holds is a cache, rebuilt on a miss. */
const bounded = <K, V>() => {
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
const homeLoginsOf = (credentials: WorkspaceCredentialsOptions | undefined): HomeLogins => {
  const logins: HomeLogins = {};
  for (const provider of ["claude", "codex", "antigravity", "github"] as const) {
    const choice = credentials?.[provider];
    if (choice === true || typeof choice === "string") logins[provider] = choice;
  }
  return logins;
};

/** A person's home in an executor, and what sealant keeps there for them (decision 5). */
interface HeldLogins {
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
const covers = (holding: HeldLogins | undefined, need: LoginNeed): boolean =>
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
const heldAfter = (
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
const homeKey = (workspaceId: string, home: string) => `${workspaceId}\u0000${home}`;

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
const RELEASE_RETRY = Schedule.max([Schedule.exponential("200 millis"), Schedule.recurs(4)]);
/** A re-POST after an authentication failure, at most this often per person and executor. */
const RELOGIN_SPACING_MS = 60_000;

export const makeHarnessLayoutSteps = (deps: {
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
}): HarnessLayoutSteps => {
  const { flag, repo, identities, platform, sealant } = deps;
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
  const nothingRecorded = () => flag === "shared" && !layoutsRecorded;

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
    layoutsRecorded = true;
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
      const capability = yield* platform.workspaceProcessUser(input.workspace);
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
        const held = new Set(loginsOfCreate(input.fallback.credentials));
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
          // A create writes no Claude key (sealant refuses one), so nothing here needs a helper.
          placed: {},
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
      Effect.catchCause((cause) =>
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
      Effect.catchCause((cause) =>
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
      Effect.catchCause((cause) =>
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
    flag,
    decide,
    mayRunPerson,
    nextLaunchPerson,
    personPossible: () => !nothingRecorded(),
    noteRecorded: () => {
      layoutsRecorded = true;
    },
    freshLaunchLayout,
    standbyLayoutFor,
    prepareTickets,
    prepareScript: layoutPrepareScript,
    settlePrepare,
    refusedOwnerMap,
    layoutOfLaunch,
    processAs,
    homeForWrite,
    holdsReleasable,
    releaseIdle,
    relogin,
    reconcileLogins,
    forgetExecutor,
  };
};
