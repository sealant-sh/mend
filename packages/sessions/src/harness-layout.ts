/**
 * Per-person harness homes (docs/adr/0016-per-person-harness-homes.md), the parts that need no
 * engine: which layout a launch runs (decision 14), the scripts that make people's users and
 * homes inside an executor (decisions 1 and 2), the worktree repair (decision 2), and the user a
 * process starts as. Everything here is reached only behind `MEND_HARNESS_LAYOUT=person` (the
 * default) or a worktree already recorded `person`; with neither, a launch runs exactly as before.
 */
import { createHash } from "node:crypto";

import { workspaceImagePackages, type WorkspaceImage } from "@mend/domain";
import {
  type HarnessLayout,
  type HarnessLayoutSource,
  type LinuxIdentity,
  LINUX_UID_RANGE,
  MEND_GROUP,
  linuxHomeOf,
} from "@mend/domain/workbench";

import { GIT_CREDENTIAL_HELPER_PATH } from "./git-credential.ts";
import { OPENCODE_DATABASE } from "./opencode-state.ts";
import {
  SCRIPT_PICKUP_FUNCTION,
  SCRIPT_PINNED_PUT_FUNCTION,
  SCRIPT_TRANSPORT_PRELUDE,
} from "./script-transport.ts";
import { shellQuote } from "./workspace-files.ts";

// ─── the decision ────────────────────────────────────────────────────────────

/**
 * What is known, before create, of whether an executor of this image can run the person layout
 * (decision 1). `person` null: nobody knows yet (no record for the image, and sealant reports
 * nothing). `missing`: what it lacks, each in the words the refusal line names.
 */
export interface LayoutCapability {
  readonly person: boolean | null;
  readonly missing: ReadonlyArray<string>;
  /** Who said so: Mend's record of a prepare, sealant's report, or what Mend knows statically. */
  readonly source: "mend" | "core" | "static" | null;
  /**
   * Mend's record, observed in a per-person executor: its prepare, or sealant's create refusing the
   * owner map. A shared launch's probe is a prediction, and nothing is retired on one.
   */
  readonly confirmed?: boolean;
  /**
   * A "no" a shared launch may check again (`recheckOf`): every reason one is something a shared
   * workspace can see, or it is a passing failure more than a day old. Its answer replaces the "no".
   */
  readonly recheck?: boolean;
}

export const UNKNOWN_CAPABILITY: LayoutCapability = { person: null, missing: [], source: null };

export interface LayoutDecisionInput {
  /** `MEND_HARNESS_LAYOUT`: decides only a worktree with no layout yet. */
  readonly flag: HarnessLayout;
  /** `worktrees.harness_layout` and the operator's `harnessLayout` for the worktree. */
  readonly worktree: {
    readonly layout: "person" | null;
    readonly requested: HarnessLayout | null;
  };
  /** The worktree's head capture holds `harness/people/`: person, record or not. */
  readonly headHasPeople: boolean;
  readonly capability: LayoutCapability;
  /** The image runs a screen, which only a person launch gets (ADR 0020). */
  readonly screen?: boolean;
  /**
   * The launch's harness needs Claude and the launcher's default Claude login is an API key,
   * which sealant places only in a person's own home (docs/adr/0018, decision 4): a shared launch
   * would be refused before anything starts.
   */
  readonly claudeKey?: boolean;
  /**
   * The launch claimed a standby, whose claim found it would run in this layout: the layout the
   * standby booted in (`HotWorkspace.harnessLayout`).
   */
  readonly standby?: HarnessLayout;
  /**
   * The launcher has dotfiles and the platform cannot apply them as a person yet
   * (`PersonLayoutPlatform.dotfilesUser`): a worktree with no layout yet runs `shared`, as decision
   * 1 runs any launch the platform cannot carry per person, so their dotfiles still apply at boot.
   */
  readonly dotfilesBlocked?: boolean;
}

/**
 * What prepare does about a `person` launch when it finds the executor cannot run it:
 * `refuse` releases the executor and runs nothing (a worktree already person, or an operator who
 * asked for person); `fallback` runs the launch `shared` on a fresh worktree, after the
 * launcher's logins and dotfiles are put where a shared executor reads them.
 */
export type PrepareFinding = "refuse" | "fallback";

export type LayoutDecision =
  | {
      readonly kind: "launch";
      readonly layout: "person";
      readonly source: HarnessLayoutSource;
      readonly onMissing: PrepareFinding;
    }
  | {
      readonly kind: "launch";
      readonly layout: "shared";
      readonly source: HarnessLayoutSource;
      /** Why, when it is not just the flag: said on the session line. */
      readonly reason: string | null;
      /** Prepare checks the image and records what it found, so the next launch knows. */
      readonly probe: boolean;
    }
  | { readonly kind: "refuse"; readonly message: string };

/**
 * The refusal of decision 14, naming what the image lacks: "This worktree's sessions are saved per
 * person, and its image cannot run per-person users (no sudo). Pick an image that can, or start a
 * new worktree."
 */
export const personLayoutRefusal = (missing: ReadonlyArray<string>): string =>
  `This worktree's sessions are saved per person, and its image cannot run per-person users` +
  `${missing.length === 0 ? "" : ` (${missing.join(", ")})`}. Pick an image that can, or start a new worktree.`;

/**
 * A person launch whose restore did not apply the owner map (decision 8): its worktree came back
 * root's, 0644, so nobody could edit a restored file and the repair would never reach them.
 * Refused whatever the worktree, before anything runs: nothing is changed, and an executor whose
 * sealantd applies the map makes the next launch work.
 */
export const ownerMapRefusal = (found: string): string =>
  `This workspace's restore did not give its files to the people working in it (${found}), so nobody could edit them. Nothing was started; the next launch tries again.`;

/**
 * A person launch whose people could not be given their Mend identity (decision 4): usually a
 * passing failure (Mend or its channel not answering), so the words say to try again, never to
 * change the image or the worktree. Nothing is recorded against the image.
 */
export const identityRefusal = (failed: ReadonlyArray<string>): string =>
  `This workspace could not give each person their Mend identity (${failed.join("; ")}). Nothing was started; the next launch tries again.`;

/**
 * A person launch whose image passed the probe, nothing missing, but whose people's users could
 * not be made (SLNT-1013: two copies of the person script at once, before they were kept apart).
 * Not the image's: the words name what failed and say to start again, never to change the image
 * or the worktree, and nothing is recorded against the image.
 */
export const usersNotMadeRefusal = (failed: ReadonlyArray<string>): string =>
  `This workspace could not make its per-person users` +
  `${failed.length === 0 ? "" : ` (${failed.join("; ")})`}. Nothing was started; start the session again.`;

/** Why a fresh worktree's launch ran as one person when its users could not be made. */
export const usersNotMadeFallback = (failed: ReadonlyArray<string>): string =>
  `the per-person users could not be made${failed.length === 0 ? "" : ` (${failed.join("; ")})`}, so this workspace takes one person`;

/** A person launch sealant refused because it could not check the image (`owner-map-unverified`). */
export const UNCHECKED_IMAGE_REFUSAL =
  "Sealant could not check whether this workspace's image runs per-person users, so nothing was started; the next launch tries again.";

/** The operator asked for person on an image that cannot run it (decision 14, the benchmark). */
export const operatorPersonRefusal = (missing: ReadonlyArray<string>): string =>
  `harnessLayout person was asked for, and this image cannot run per-person users` +
  `${missing.length === 0 ? "" : ` (${missing.join(", ")})`}.`;

/**
 * The layout a launch runs, decided before create (decision 14), in this order: the worktree's
 * sticky record (or a head that already holds `people/`), the operator's `harnessLayout` for a
 * worktree it made, then the flag, which the image's capability can rule `person` out of.
 */
export const decideHarnessLayout = (input: LayoutDecisionInput): LayoutDecision => {
  const { capability } = input;
  // There is no way back from person: whatever the flag, the operator or the image says.
  if (input.worktree.layout === "person" || input.headHasPeople) {
    if (capability.person === false && !passingOnly(capability.missing)) {
      return { kind: "refuse", message: personLayoutRefusal(capability.missing) };
    }
    return { kind: "launch", layout: "person", source: "worktree", onMissing: "refuse" };
  }
  if (input.worktree.requested === "shared") {
    return { kind: "launch", layout: "shared", source: "operator", reason: null, probe: false };
  }
  if (input.worktree.requested === "person") {
    if (capability.person === false) {
      return { kind: "refuse", message: operatorPersonRefusal(capability.missing) };
    }
    // Asked for by name: a prepare that finds otherwise refuses, it never falls back silently.
    return { kind: "launch", layout: "person", source: "operator", onMissing: "refuse" };
  }
  if (input.flag === "shared") {
    return { kind: "launch", layout: "shared", source: "flag", reason: null, probe: false };
  }
  // A standby this session claimed, on a worktree nothing makes person: its claim found the
  // launch would run in the layout the standby booted in, and that stands, whatever was learnt
  // about the image since (a probe racing the claim), rather than failing the launch (review 2
  // of mend#582, N7). A person standby booted with its owner's map: its prepare checks the image
  // as a cold person launch's does, and falls back to shared on a fresh worktree as that does.
  if (input.standby === "person") {
    return { kind: "launch", layout: "person", source: "flag", onMissing: "fallback" };
  }
  // A shared standby runs one person; its prepare checks the image as a cold shared launch's does.
  if (input.standby === "shared") {
    return {
      kind: "launch",
      layout: "shared",
      source: "capability",
      reason: STANDBY_REASON,
      probe: capability.person === null || capability.recheck === true,
    };
  }
  if (capability.person === true && input.dotfilesBlocked === true) {
    return {
      kind: "launch",
      layout: "shared",
      source: "capability",
      reason: DOTFILES_BLOCK_REASON,
      probe: false,
    };
  }
  if (capability.person === true) {
    return { kind: "launch", layout: "person", source: "flag", onMissing: "fallback" };
  }
  if (capability.person === false) {
    // Probed over only where a shared executor can see every reason (`recheckOf`): it cannot
    // see what only a per-person one meets (no-new-privileges, the owner map), so its "yes"
    // there would undo sealant's or a person prepare's answer, and launches would alternate
    // (review of mend#582, finding 1).
    return {
      kind: "launch",
      layout: "shared",
      source: "capability",
      reason: `this image cannot run per-person users (${capability.missing.join(", ")}), so this workspace takes one person`,
      probe: capability.recheck === true,
    };
  }
  // A screen runs only in a person launch (ADR 0020), so an image with one tries person while its
  // answer is unknown, as a person standby does: its prepare checks the image and falls back to
  // shared on a fresh worktree. Otherwise the first session after Screen is turned on has none.
  if (input.screen === true) {
    return { kind: "launch", layout: "person", source: "flag", onMissing: "fallback" };
  }
  // Likewise a launcher whose Claude login is a key: a shared launch refuses it at create, before
  // any prepare could answer for the image, so every retry on an image nobody has launched would
  // be refused the same way. Person answers the image; only an image that cannot run it falls
  // back to shared, where the key is refused in words that are then true.
  if (input.claudeKey === true) {
    return { kind: "launch", layout: "person", source: "flag", onMissing: "fallback" };
  }
  // Unknown means shared: the launch runs as before and its prepare records the answer, so the
  // next launch on this image can be person.
  return {
    kind: "launch",
    layout: "shared",
    source: "capability",
    reason: UNKNOWN_IMAGE_REASON,
    probe: true,
  };
};

/**
 * Why a launch on an image nobody has checked runs shared. Kept on the launch's layout row and in
 * the log, never on the session line: the check runs while the workspace starts, the next launch
 * knows its answer, and the person has nothing to do about it (SLNT-1196).
 */
export const UNKNOWN_IMAGE_REASON =
  "per-person users not yet known for this image; checked while this workspace starts";

/** Why a session served by a standby runs shared (`decideHarnessLayout`'s `standby`). */
export const STANDBY_REASON =
  "a standby workspace serves this session, and a standby takes one person";

/** Why no Cloudflare sandbox runs per person: sealant runs no process as a user there. */
export const CLOUDFLARE_LAYOUT_OBSTACLE = "Cloudflare sandboxes cannot run per-person users";

/**
 * sealant's workspace runtimes where per-person homes cannot run, whatever the image (sealant's
 * no-process-user runtimes): ruled out before any launch, so no launch is refused at create to
 * learn it (review 2 of mend#582, N3).
 */
export const runtimeLayoutObstacle = (runtime: string | null): string | null =>
  runtime === "cloudflare" ? CLOUDFLARE_LAYOUT_OBSTACLE : null;

/**
 * The reasons a shared workspace's probe sees for itself (`layoutProbeScript` without the
 * no-new-privileges check): a "no" made only of these is checked again by the next shared launch.
 */
const VISIBLE_TO_A_SHARED_PROBE: ReadonlyArray<RegExp> = [
  /^no (sudo|useradd|setfacl|setpriv)$/,
  /^its sealantd cannot run processes as a user$/,
  /^(uid|gid) \d+ is taken in this image$/,
  /^(group|user) \S+ is taken in this image$/,
  /^no ACLs on \/workspace$/,
];

/**
 * A person prepare's failures that may pass (a user that could not be made, an image that could
 * not be checked): a "no" made of these, or of reasons a shared probe sees, expires after a day.
 */
const PASSING: ReadonlyArray<RegExp> = [
  /^the users could not be made$/,
  /^the image could not be checked$/,
  // A person who could not be made (`parseLayoutReport`): `<name> could not be made`, `<name>: …`.
  /^m[a-z2-7]{8}(:| |$)/,
];

const passingOnly = (missing: ReadonlyArray<string>): boolean =>
  missing.length > 0 && missing.every((word) => PASSING.some((pattern) => pattern.test(word)));

/** How long a "no" made of passing failures is kept before a shared launch checks again. */
export const PASSING_NO_KEPT_MS = 24 * 60 * 60 * 1000;

/**
 * Whether a recorded "no" may be checked again by a shared launch (review 2 of mend#582, N1):
 * every reason is one a shared probe sees (it is checked again at once), or every reason is one
 * of those or a passing failure and the answer is a day old. Never over what only a per-person
 * executor or sealant sees: no-new-privileges, an owner map refused, a runtime ruled out, the
 * workspace's own refusal to run processes as a user.
 */
export const recheckOf = (missing: ReadonlyArray<string>, ageMs: number): boolean => {
  if (missing.length === 0) return true;
  const visible = (word: string) => VISIBLE_TO_A_SHARED_PROBE.some((pattern) => pattern.test(word));
  if (missing.every(visible)) return true;
  const passing = (word: string) => visible(word) || PASSING.some((pattern) => pattern.test(word));
  return missing.every(passing) && ageMs >= PASSING_NO_KEPT_MS;
};

/** Why a fresh worktree whose launcher has dotfiles runs shared until the verb ships. */
export const DOTFILES_BLOCK_REASON =
  "dotfiles cannot be applied as each person on this platform yet, so this workspace takes one person and applies them at boot";

/**
 * The key Mend records an image's capability under: sealant's digest when it reports one, else the
 * image as Mend asks for it, which builds the same image until sealant's images or pins change (and
 * each prepare records again, so a stale answer lasts one launch).
 */
export const imageLayoutKeyOf = (image: WorkspaceImage, digest: string | null): string => {
  if (digest !== null) return `digest:${digest}`;
  const packages = workspaceImagePackages(image);
  const spec =
    image.mode === "custom"
      ? { mode: "custom", baseImage: image.baseImage, packages: [...packages].toSorted() }
      : {
          mode: "family",
          os: image.os,
          shell: image.shell,
          packages: [...packages].toSorted(),
          docker: image.services.docker,
        };
  return `spec:${createHash("sha256").update(JSON.stringify(spec)).digest("hex").slice(0, 32)}`;
};

// ─── places ──────────────────────────────────────────────────────────────────

/** The saved root every person's saved directory sits under (decision 2). */
export const PEOPLE_DIR = "people";

/** `P`: a person's saved directory, under the harness home. */
export const savedDirOf = (harnessHome: string, accountId: string): string =>
  `${harnessHome}/${PEOPLE_DIR}/${accountId}`;

/** Codex's thread index and memory database, saved in `P` (`CODEX_SQLITE_HOME`). */
export const codexDatabaseDirOf = (harnessHome: string, accountId: string): string =>
  `${savedDirOf(harnessHome, accountId)}/codex-db`;

/**
 * The conversation state a person's home links into their saved directory (decision 2): every
 * piece of a harness's home saved today, each reached from `R` through one link at the same
 * relative path in `P`. Logins stay out: they are files in `R`, never under these links.
 */
export const PERSON_SAVED_STATE: ReadonlyArray<{
  readonly path: string;
  readonly kind: "directory" | "file";
}> = [
  // Claude: transcripts, tool results, sub-agents and auto memory; plans; todos; the task list;
  // what the agent writes of its own agents, commands and skills. Not `/rewind`'s file history:
  // it holds a copy of every file Claude edits, secret files included, so it is never saved
  // (`HARNESS_CREDENTIALS`) and stays in the home, ending with the executor.
  { path: ".claude/projects", kind: "directory" },
  { path: ".claude/plans", kind: "directory" },
  { path: ".claude/todos", kind: "directory" },
  { path: ".claude/tasks", kind: "directory" },
  { path: ".claude/agents", kind: "directory" },
  { path: ".claude/commands", kind: "directory" },
  { path: ".claude/skills", kind: "directory" },
  { path: ".claude/history.jsonl", kind: "file" },
  // Codex: rollouts, archived threads, memories, approvals, the session index and history; its
  // databases are `codex-db` (`CODEX_SQLITE_HOME`).
  { path: ".codex/sessions", kind: "directory" },
  { path: ".codex/archived_sessions", kind: "directory" },
  { path: ".codex/memories", kind: "directory" },
  { path: ".codex/rules", kind: "directory" },
  { path: ".codex/session_index.jsonl", kind: "file" },
  { path: ".codex/history.jsonl", kind: "file" },
  // pi: sessions and its settings.
  { path: ".pi/agent/sessions", kind: "directory" },
  { path: ".pi/agent/settings.json", kind: "file" },
  // opencode: its data directory (its database) and its state directory.
  { path: ".local/share/opencode", kind: "directory" },
  { path: ".local/state/opencode", kind: "directory" },
  // Antigravity: conversations, brain, annotations, summaries and skills; OAuth token and MCP
  // config stay in the person's home (`R`), never linked into saved state (`P`).
  { path: ".gemini/antigravity-cli/conversations", kind: "directory" },
  { path: ".gemini/antigravity-cli/brain", kind: "directory" },
  { path: ".gemini/antigravity-cli/annotations", kind: "directory" },
  { path: ".gemini/antigravity-cli/conversation_summaries.db", kind: "file" },
  { path: ".gemini/antigravity-cli/jetbox_summaries_proto.pb", kind: "file" },
  { path: ".gemini/antigravity-cli/jetski_state.pbtxt", kind: "file" },
  { path: ".gemini/config/skills", kind: "directory" },
];

/**
 * Mend's per-person saved records in `P` (decision 2), addressed by their absolute path, never
 * through `~/.mend` (`person-deliveries.ts`, `PERSON_RECORDS_DIR`).
 */
export const PERSON_RECORDS_IN_SAVED = ".mend-saved";

/** Where opencode's logins live in a person's home (`personHomeScript`), never in `P`. */
export const OPENCODE_LOGIN_DIR = ".mend/opencode";
/** opencode's login file, under its saved data directory. */
export const OPENCODE_AUTH_IN_DATA = ".local/share/opencode/auth.json";

/** A process's private temporary and runtime directories (decision 1), both 0700. */
export const privateTmpOf = (uid: number): string => `/tmp/u-${uid}`;
export const privateRuntimeOf = (uid: number): string => `/run/user/${uid}`;

/** The marker the worktree repair walks from: made when the executor starts, moved per repair. */
export const REPAIR_MARKER = "/run/mend/repair";

// ─── who a process runs as ───────────────────────────────────────────────────

/**
 * The user a process starts as: what the SDK's `user` option on sessions and exec carries
 * (sealant Delivery 8, sealantd Delivery 5). sealantd sets uid, gid and groups, `HOME`, `USER`,
 * `LOGNAME` and `SHELL` from the passwd entry, umask `0002`, and the private `TMPDIR` and
 * `XDG_RUNTIME_DIR`; Mend names the user and the ids it allocated.
 */
export interface ProcessUser {
  readonly name: string;
  readonly uid: number;
  readonly gid: number;
  readonly groups: ReadonlyArray<number>;
  readonly home: string;
  readonly umask: number;
}

export const processUserOf = (identity: LinuxIdentity): ProcessUser => ({
  name: identity.name,
  uid: identity.uid,
  gid: MEND_GROUP.gid,
  groups: [MEND_GROUP.gid],
  home: linuxHomeOf(identity),
  umask: 0o002,
});

/**
 * Where a person's Mend session token lives in their home (decision 4): `~/.mend/session-token`,
 * 0600, in a real `~/.mend` (0700), never linked into anything saved.
 */
export const SESSION_TOKEN_IN_HOME = ".mend/session-token";

export const sessionTokenFileOf = (identity: LinuxIdentity): string =>
  `${linuxHomeOf(identity)}/${SESSION_TOKEN_IN_HOME}`;

/**
 * The environment a person's process gets beside what sealantd derives from the passwd entry:
 * Codex's databases in the person's saved directory, so a first start does not re-index and the
 * person's thread index is saved with their conversations (decision 2, Performance); and the Mend
 * identity the SSH shim and the `mend` helper present (decision 4): the session the process
 * belongs to, and the file holding its person's token. The file is named, not found through
 * `$HOME`, because a process may run with another `HOME` (a shared Codex conversation's
 * app-server runs with `HOME` at its conversation home). And `MEND_ORIGIN`, the server's `APP_URL`,
 * which the workspace's create env carries too; set here as well so a process started in a
 * standby booted before the server learned it still gets it.
 */
export const personProcessEnv = (
  harnessHome: string,
  identity: LinuxIdentity,
  sessionId: string,
  origin: string,
): Readonly<Record<string, string>> => ({
  CODEX_SQLITE_HOME: codexDatabaseDirOf(harnessHome, identity.accountId),
  TMPDIR: privateTmpOf(identity.uid),
  XDG_RUNTIME_DIR: privateRuntimeOf(identity.uid),
  MEND_ORIGIN: origin,
  MEND_SESSION_ID: sessionId,
  MEND_SESSION_TOKEN_FILE: sessionTokenFileOf(identity),
  // Never another person's login through the container's environment (decision 5): until sealant
  // stops putting the launcher's tokens there (Deliveries 7–8), a person's process sees none.
  GH_TOKEN: "",
  GITHUB_TOKEN: "",
  CLAUDE_CODE_OAUTH_TOKEN: "",
});

/** The person's own git config, which includes Mend's author file (decision 4). */
export const GIT_CONFIG_IN_HOME = ".config/git/config";

/** Mend's own file for the person's git author: Mend rewrites it at every identity pickup. */
export const GIT_AUTHOR_IN_HOME = ".mend/git-author";

/**
 * What a person's identity pickup writes into `home`: their token, and Mend's author file, which
 * `~/.config/git/config` includes at its top (`identityPickupScript`).
 */
export const identityFilesOf = (
  home: string,
): { readonly token: string; readonly gitAuthor: string } => ({
  token: `${home}/${SESSION_TOKEN_IN_HOME}`,
  gitAuthor: `${home}/${GIT_AUTHOR_IN_HOME}`,
});

/** A git config value, quoted: backslash and double quote escaped, control characters dropped. */
const gitConfigValue = (value: string): string =>
  `"${[...value]
    .filter((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code >= 0x20 && code !== 0x7f;
    })
    .join("")
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')}"`;

/**
 * Mend's author file for a person (decision 4): a `[user]` section and nothing else, empty when
 * they have no author. Mend owns it and rewrites it at every identity pickup, so a changed
 * setting applies at the next one. Their `~/.config/git/config` includes it at its very top, so
 * any `user.*` they set themselves (their dotfiles, `git config --global`) comes later and wins,
 * and so does their `~/.gitconfig`. Git reads it through `$XDG_CONFIG_HOME` or `$HOME`, so a tool
 * that moves either reads no author.
 */
export const gitAuthorConfigText = (
  author: { readonly name: string; readonly email: string } | null,
): string =>
  author === null
    ? ""
    : `[user]\n\tname = ${gitConfigValue(author.name)}\n\temail = ${gitConfigValue(author.email)}\n`;

// ─── the scripts ─────────────────────────────────────────────────────────────

const SAFE_ACCOUNT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_TICKET = /^[A-Za-z0-9_-]{43}$/;
const SAFE_LOGIN = /^m[a-z2-7]{8}$/;

/** Account ids and login names go into scripts unquoted only after this. */
export const assertScriptSafe = (identity: LinuxIdentity): void => {
  if (!SAFE_ACCOUNT_ID.test(identity.accountId)) {
    throw new Error(`account id ${JSON.stringify(identity.accountId)} cannot name a directory`);
  }
  if (!SAFE_LOGIN.test(identity.name)) {
    throw new Error(`login name ${JSON.stringify(identity.name)} is not one Mend allocates`);
  }
  if (
    !Number.isInteger(identity.uid) ||
    identity.uid <= LINUX_UID_RANGE.first ||
    identity.uid > LINUX_UID_RANGE.last
  ) {
    throw new Error(
      `uid ${identity.uid} is outside ${LINUX_UID_RANGE.first}–${LINUX_UID_RANGE.last}`,
    );
  }
};

/**
 * What a per-person prepare says when the executor runs under no-new-privileges (a Docker
 * daemon's `"no-new-privileges": true`, Kubernetes' `allowPrivilegeEscalation: false`): sudo
 * cannot raise anyone, and sealantd withholds `CAP_FOWNER` (decision 1).
 */
export const NO_NEW_PRIVILEGES_MISSING = "no-new-privileges is set, so no one's sudo works";

/** What a layout line on stdout says (`parseLayoutReport`). */
export const LAYOUT_LINE = "mend-layout";

/**
 * The image probe of decision 1, inside the executor, as root: `sudo`, `useradd` and `setfacl`,
 * sealantd's `exec.user`, `dotfiles.user` and `restore.owner_map` (`sealantd capabilities
 * --json`), no user or group in the reserved range other than `mend` and the people's own users
 * as Mend makes them, none of the people's names taken by another uid, and ACLs on `/workspace`.
 * Prints one `mend-layout missing <words>` per thing missing, then `mend-layout probed`. Folded
 * into the executor's first exec, so it costs no exec of its own.
 */
export const layoutProbeScript = (
  people: ReadonlyArray<LinuxIdentity>,
  options: {
    readonly passwd?: string;
    readonly group?: string;
    readonly aclDir?: string;
    /**
     * Check no-new-privileges (`NoNewPrivs` in this file, `/proc/self/status` unless a test names
     * another): only in a per-person executor, where sealantd imposes none of its own, so what is
     * set came from the runtime and no one's sudo would work (decision 1).
     */
    readonly noNewPrivileges?: string;
    /** `$mend_people` is already set (`personPrepareScript`): the loop reads it, `people` unused. */
    readonly listed?: boolean;
  } = {},
): string => {
  for (const person of people) assertScriptSafe(person);
  const loop = options.listed === true || people.length > 0;
  const passwd = shellQuote(options.passwd ?? "/etc/passwd");
  const group = shellQuote(options.group ?? "/etc/group");
  const aclDir = options.aclDir ?? "/workspace";
  const range = `$3>=${LINUX_UID_RANGE.first} && $3<=${LINUX_UID_RANGE.last}`;
  return [
    `layout_missing=0`,
    `missing() { printf '%s missing %s\\n' ${LAYOUT_LINE} "$1"; layout_missing=1; }`,
    // A sudo without its setuid bit raises no one (a nix store copy is never setuid).
    `s=$(command -v sudo 2>/dev/null) && [ -u "$s" ] || missing "no sudo"`,
    `command -v useradd >/dev/null 2>&1 || missing "no useradd"`,
    `command -v setfacl >/dev/null 2>&1 || missing "no setfacl"`,
    `command -v setpriv >/dev/null 2>&1 || missing "no setpriv"`,
    `caps=$(sealantd capabilities --json 2>/dev/null || true)`,
    `for c in exec.user dotfiles.user restore.owner_map; do case "$caps" in *"\\"$c\\""*) ;; ` +
      `*) missing "its sealantd cannot run processes as a user"; break ;; esac; done`,
    // The people list (`name:uid[:…]` each), read by the loops below however many people.
    ...(options.listed === true || people.length === 0
      ? []
      : [
          `mend_people=${shellQuote(people.map((person) => `${person.name}:${person.uid}`).join(" "))}`,
        ]),
    // Every reserved uid and gid the image already uses, whoever holds it; the people's names.
    // A line that is one of this launch's people exactly as Mend makes them (their name, their
    // uid, primary group `mend`) is Mend's, not the image's (SLNT-1038): their first shell, or
    // a copy of this script, may have made it. Any other user in the range is the image's.
    loop
      ? `for w in $(awk -F: -v l="$mend_people" ` +
        `'BEGIN { k=split(l, e, " "); for (i=1; i<=k; i++) { split(e[i], f, ":"); own[f[1] ":" f[2]]=1 } } ` +
        `${range} && !((($1 ":" $3) in own) && $4==${MEND_GROUP.gid}) { print $3 }' ${passwd} 2>/dev/null); ` +
        `do missing "uid $w is taken in this image"; done`
      : `for w in $(awk -F: '${range} { print $3 }' ${passwd} 2>/dev/null); do missing "uid $w is taken in this image"; done`,
    `for w in $(awk -F: '${range} && !($1=="${MEND_GROUP.name}" && $3==${MEND_GROUP.gid}) { print $3 }' ${group} 2>/dev/null); ` +
      `do missing "gid $w is taken in this image"; done`,
    `awk -F: '$1=="${MEND_GROUP.name}" && $3!=${MEND_GROUP.gid} { f=1 } END { exit !f }' ${group} 2>/dev/null && ` +
      `missing "group ${MEND_GROUP.name} is taken in this image"`,
    // Their names taken by another uid.
    ...(!loop
      ? []
      : [
          `for p in $mend_people; do n=\${p%%:*}; r=\${p#*:}; u=\${r%%:*}; ` +
            `awk -F: -v n="$n" -v u="$u" '$1==n && $3!=u { f=1 } END { exit !f }' ${passwd} 2>/dev/null && ` +
            `missing "user $n is taken in this image"; done`,
        ]),
    ...(options.noNewPrivileges === undefined
      ? []
      : [
          `grep -q '^NoNewPrivs:[[:space:]]*1' ${shellQuote(options.noNewPrivileges)} 2>/dev/null && ` +
            `missing "${NO_NEW_PRIVILEGES_MISSING}"`,
        ]),
    `if t=$(mktemp -d ${shellQuote(`${aclDir}/.mend-acl.`)}XXXXXX 2>/dev/null); then ` +
      `setfacl -m d:g::rwx "$t" >/dev/null 2>&1 || missing "no ACLs on /workspace"; rm -rf "$t"; ` +
      `else missing "no ACLs on /workspace"; fi`,
    `printf '%s probed\\n' ${LAYOUT_LINE}`,
  ].join("\n");
};

/** What the probe and the prepare said, read from stdout. */
export interface LayoutReport {
  /** The probe ran to its end. */
  readonly probed: boolean;
  readonly missing: ReadonlyArray<string>;
  /** The person layout was made (`mend-layout ready`). */
  readonly ready: boolean;
  /**
   * The login names whose user and home this prepare made (`mend-layout made <name>`), and no
   * one else: a member with an identity but no saved directory in this head is not among them,
   * so their first process makes them.
   */
  readonly made: ReadonlyArray<string>;
  /**
   * Why the restore did not apply the owner map (`mend-layout unowned <words>`), or null: the
   * worktree came back root's, 0644, which nobody could edit and the repair never reaches.
   */
  readonly unowned: string | null;
  /** Who could not be made, and why (`mend-layout failed <name> <words>`). */
  readonly failed: ReadonlyArray<string>;
  /**
   * The login names of the people made whose restored saved directory holds an opencode database
   * (`mend-layout opencode <name>`): scrubbed of in-app logins off the launch path (decision 8a).
   */
  readonly opencode: ReadonlyArray<string>;
}

export const parseLayoutReport = (stdout: string): LayoutReport => {
  const missing: Array<string> = [];
  const made: Array<string> = [];
  let probed = false;
  let ready = false;
  let unowned: string | null = null;
  const failed: Array<string> = [];
  const opencode: Array<string> = [];
  for (const line of stdout.split("\n")) {
    if (!line.startsWith(`${LAYOUT_LINE} `)) continue;
    const rest = line.slice(LAYOUT_LINE.length + 1).trim();
    if (rest === "probed") probed = true;
    else if (rest === "ready") ready = true;
    else if (rest.startsWith("failed ")) {
      const words = rest.slice("failed ".length).trim();
      const name = words.split(" ")[0] ?? "";
      const why = words.slice(name.length).trim();
      if (name !== "") failed.push(why === "" ? `${name} could not be made` : `${name}: ${why}`);
    } else if (rest.startsWith("unowned ")) {
      unowned = rest.slice("unowned ".length).trim() || "the worktree is not group mend's";
    } else if (rest.startsWith("opencode ")) {
      const name = rest.slice("opencode ".length).trim();
      if (name !== "" && !opencode.includes(name)) opencode.push(name);
    } else if (rest.startsWith("made ")) {
      const name = rest.slice("made ".length).trim();
      if (name !== "" && !made.includes(name)) made.push(name);
    } else if (rest.startsWith("missing ")) {
      const words = rest.slice("missing ".length).trim();
      if (words !== "" && !missing.includes(words)) missing.push(words);
    }
  }
  return { probed, missing, ready, made, unowned, failed, opencode };
};

/** Every parent directory of these relative paths, shallowest first, once each. */
const parentsOf = (paths: ReadonlyArray<string>): ReadonlyArray<string> => [
  ...new Set(
    paths.flatMap((entry) => {
      const parts = entry.split("/").slice(0, -1);
      return parts.map((_, index) => parts.slice(0, index + 1).join("/"));
    }),
  ),
];

/**
 * The shell that moves something out of a person's way, never over anything (`aside <path>`):
 * into `~/.mend/displaced/` under a flat name of its own (a stamp, a count and the path with `/`
 * as `%`), so a destination is never resolved through anything the dotfiles placed, and a second
 * move of the same path keeps both. A link is recorded as a link to the absolute place it pointed
 * at (a relative one would dangle from there), and only the link itself is removed. Needs `H`
 * (the home); prints `mend-links displaced <path>`.
 */
export const ASIDE_FUNCTION =
  `A="$H/.mend/displaced"; aside_n=0; aside_stamp=$(date +%s%N 2>/dev/null || date +%s); ` +
  `aside() { [ -L "$H/.mend" ] && { printf 'mend: unexpected link: %s\\n' "$H/.mend" >&2; return 1; }; ` +
  `mkdir -p "$A" || return 1; [ -L "$A" ] && return 1; aside_n=$((aside_n + 1)); ` +
  `aside_d="$A/$aside_stamp-$aside_n-$(printf %s "$1" | tr / %)"; ` +
  `if [ -L "$H/$1" ]; then aside_t=$(readlink -f "$H/$1" 2>/dev/null || readlink "$H/$1"); ln -s "$aside_t" "$aside_d" && rm -f "$H/$1"; ` +
  `else mv -T -- "$H/$1" "$aside_d"; fi && printf 'mend-links displaced %s\\n' "$1"; }`;

/**
 * The part of a person's home and saved directory that is theirs to make (`personHomeScript`),
 * run as them: `P`'s `conversations/` (2710), `codex-db` and `.mend-saved` (0700), and in `R` one
 * link per entry of `PERSON_SAVED_STATE` into `P`. A real directory the image or a tool left at an
 * entry is merged into `P` without replacing anything there: an entry `P` already holds moves to
 * `~/.mend/displaced/`, never deleted. A link they left anywhere on these paths is refused by
 * name, and could lead only where they can already write.
 */
const personHomeAsPerson = (): string => {
  const dirs = PERSON_SAVED_STATE.filter((entry) => entry.kind === "directory");
  const all = PERSON_SAVED_STATE.map((entry) => entry.path);
  const savedDirs = [
    "conversations",
    "codex-db",
    PERSON_RECORDS_IN_SAVED,
    ...parentsOf(all),
    ...dirs.map((entry) => entry.path),
  ];
  // Every path below is `$H` or `$S` (the home and the saved directory, its two arguments) and a
  // fixed relative path with no space or quote, so the script is the same for everyone and rides
  // once in a prepare, however many people it makes.
  return [
    `set -e`,
    `umask 077`,
    `H=$1; S=$2`,
    ASIDE_FUNCTION,
    `fail() { printf 'mend: %s\\n' "$1" >&2; exit 1; }`,
    // A link anywhere on these paths is refused before anything is made through it.
    `for p in ${savedDirs.map((dir) => `"$S/${dir}"`).join(" ")} ` +
      `${[".mend", ".mend/opencode", ".config", ...parentsOf(all)].map((dir) => `"$H/${dir}"`).join(" ")}; ` +
      `do [ -L "$p" ] && fail "unexpected link: $p"; done; :`,
    `mkdir -p "$S/conversations" "$S/codex-db" "$S/${PERSON_RECORDS_IN_SAVED}"`,
    `chmod 2710 "$S/conversations"`,
    `chmod 0700 "$S/codex-db" "$S/${PERSON_RECORDS_IN_SAVED}"`,
    `for d in ${parentsOf(all).join(" ")}; do mkdir -p "$S/$d" "$H/$d"; done`,
    `for d in ${dirs.map((entry) => entry.path).join(" ")}; do mkdir -p "$S/$d"; done`,
    // A link per entry; a real directory or file the image or a tool left there first moves
    // into `P`, nothing already in `P` overwritten and nothing deleted, then the link takes its
    // place.
    `for e in ${all.join(" ")}; do f="$H/$e"; t="$S/$e"; ` +
      `if [ -L "$f" ]; then [ "$(readlink "$f")" = "$t" ] || fail "unexpected link: $f"; ` +
      `else if [ -e "$f" ]; then ` +
      `if [ -d "$f" ]; then for c in "$f"/* "$f"/.[!.]* "$f"/..?*; do ` +
      `[ -e "$c" ] || [ -L "$c" ] || continue; n=\${c##*/}; ` +
      `if [ -e "$t/$n" ] || [ -L "$t/$n" ]; then aside "$e/$n"; else mv "$c" "$t/$n"; fi; done; rmdir "$f"; ` +
      `elif [ ! -e "$t" ]; then mv "$f" "$t"; else aside "$e"; fi; fi; ` +
      `ln -s "$t" "$f"; fi; done`,
    // Where their Mend token and git author go (decision 4): real directories, theirs. What goes
    // in them arrives through a pickup (`identityPickupScript`), never in this script.
    `mkdir -p "$H/.mend"`,
    // A `~/.config/git` their dotfiles made (a link into their checkout included) stays theirs.
    `[ -e "$H/.config/git" ] || [ -L "$H/.config/git" ] || mkdir -p "$H/.config/git"`,
    `chmod 0700 "$H/.mend"`,
    // opencode keeps its logins (`auth.json`) in its data directory, which is saved (`P`): there
    // it is a link to `~/.mend/opencode/auth.json` in the home, so a login written there in place
    // (opencode's own, and sealant's ChatGPT login, sealant#336) never lands in saved state. A
    // regular file found there (from before this layout) moves into the home, never over one.
    `mkdir -p "$H/${OPENCODE_LOGIN_DIR}"`,
    `chmod 0700 "$H/${OPENCODE_LOGIN_DIR}"`,
    `oc="$S/${OPENCODE_AUTH_IN_DATA}"; ock="$H/${OPENCODE_LOGIN_DIR}/auth.json"`,
    `if [ -L "$oc" ]; then [ "$(readlink "$oc")" = "$ock" ] || fail "unexpected link: $oc"; ` +
      `else if [ -e "$oc" ]; then if [ ! -e "$ock" ]; then mv "$oc" "$ock"; else mkdir -p "$A"; mv -T -- "$oc" "$A/$aside_stamp-opencode-auth.json"; fi; fi; ` +
      `ln -s "$ock" "$oc"; fi`,
  ].join("\n");
};

/**
 * One person's user, home and saved directory, as root (decisions 1 and 2): the user made with its
 * fixed uid, primary group `mend`, the image's login shell and a home from `/etc/skel` set 0700;
 * the private temporary and runtime directories; `P` (0710, `conversations/` 2710, `codex-db`)
 * owned by the user; and in `R` one link per entry of `PERSON_SAVED_STATE` into `P`. Idempotent:
 * a user that exists with the same uid is kept, and a link already there is left. A user of that
 * name with another uid fails the script. As a non-root caller (the tests) it makes the same
 * directories and links and skips what only root does.
 *
 * A home that exists before its user does is the launcher's: sealant writes their logins into
 * `credentialsHome` at create, before prepare's first exec, as root, because the user it would
 * write them as does not exist yet. `useradd -m` then keeps the directory, copies nothing from
 * `/etc/skel` and changes no owner, so the script copies the skeleton in itself, never over a
 * file already there, and gives the user everything in the home. From then on the home belongs
 * to the user, and sealant writes every later login there as the home's owner.
 */
export const personHomeScript = (
  person: LinuxIdentity,
  options: PersonHomeOptions & {
    /** `R`; the passwd home, `/home/<name>`, unless a test names another. */
    readonly home?: string;
  },
): string => `${personHomeFunction(options)}\n${personHomeCall(person, options.home)}`;

/** Where `personHomeFunction` makes what is fixed per executor; the executor's own when absent. */
export interface PersonHomeOptions {
  readonly harnessHome: string;
  readonly tmpRoot?: string;
  readonly runRoot?: string;
  /** The skeleton a new home is made from; `/etc/skel` unless a test names another. */
  readonly skel?: string;
}

/**
 * The longest one copy of the person scripts waits while another copy that is still running
 * makes or checks people in the same executor (`personLockFunctions`). At the bound it fails,
 * saying so, and makes nothing.
 */
export const PERSON_LOCK_WAIT_SECONDS = 60;

/**
 * A lock with no holder written in it is taken as left behind once it is this old: a copy writes
 * its holder right after it takes the lock, so only a copy killed between the two leaves none.
 */
export const PERSON_LOCK_UNKNOWN_HOLDER_SECONDS = 10;

/**
 * Where the person scripts take their lock: beside the runtime directories, in `/run` unless a
 * test names another runtime root. One lock per executor, for every person: `useradd` and
 * `groupadd` write the same `/etc` files whoever they make.
 */
const personLockOf = (options: Pick<PersonHomeOptions, "runRoot">): string => {
  const runRoot = options.runRoot ?? "/run/user";
  const parent = runRoot.slice(0, Math.max(runRoot.lastIndexOf("/"), 0));
  return `${parent}/mend-person.lock`;
};

/**
 * The lock that keeps two copies of the person scripts apart in one executor (SLNT-1013): the
 * launch's prepare and a person's first shell, or two people's first processes, run at once,
 * and each checks for a user and then makes it, so both could find none and both run `useradd`
 * ("UID 40001 is not unique" for the one that lost). Only a POSIX shell's own tools, and
 * `mkdir`, `rm`, `stat` and `date`, which the scripts already use: `flock` is not on every base.
 *
 * - `mend_lock <dir>` takes the lock by making `<dir>` (atomic), then writes its holder in it: its
 *   pid and its start time, read from `/proc/self/stat`, so a pid used again by another process
 *   is never taken for the holder. Uncontended, that is one `mkdir` and two builtin reads.
 * - Another copy waits while the holder runs, polling every 50 ms, at most
 *   `PERSON_LOCK_WAIT_SECONDS`; at the bound `mend_lock` returns 1 and its caller fails, saying
 *   another copy is still making the person. A holder that is gone (its exec killed, a launch
 *   cancelled, a server restart that took the executor's processes) is seen at once by its pid,
 *   and its lock taken over; one with no holder written is taken over after
 *   `PERSON_LOCK_UNKNOWN_HOLDER_SECONDS`.
 * - Taking a lock over happens under a second lock, `<dir>.break`, and checks again inside it, so
 *   two waiters never both remove one: the second finds the first's live lock. A copy killed
 *   inside those few lines leaves `<dir>.break`, cleared after
 *   `PERSON_LOCK_UNKNOWN_HOLDER_SECONDS`.
 * - `mend_unlock <dir>` removes the lock only while it is still this copy's.
 * - Where the lock cannot be made at all (a read-only `/run`), the scripts run without it, as they
 *   did before.
 */
const personLockFunctions = (lock: string): string =>
  [
    `p_lock=${shellQuote(lock)}`,
    // `p_id` is `<pid> <start time>` of process `$1` (`self`: this shell), from its stat line.
    `mend_id() { p_id=; read -r lk_st 2>/dev/null < "/proc/$1/stat" || return 1; ` +
      `set -- \${lk_st##*') '}; [ -n "\${20:-}" ] || return 1; p_id="\${lk_st%% *} \${20}"; return 0; }`,
    // True when the lock's holder is gone; never for a lock that is not there.
    `mend_stale() { [ -d "$1" ] || return 1; lk_h=; read -r lk_h 2>/dev/null < "$1/holder" || lk_h=; ` +
      `if [ -n "$lk_h" ]; then if mend_id "\${lk_h%% *}" && [ "$p_id" = "$lk_h" ]; then return 1; fi; return 0; fi; ` +
      `lk_a=$(stat -c %Y "$1" 2>/dev/null) || return 1; ` +
      `if [ $(( $(date +%s) - lk_a )) -ge ${PERSON_LOCK_UNKNOWN_HOLDER_SECONDS} ]; then return 0; fi; return 1; }`,
    `mend_lock() { lk_me=-; [ -d "\${1%/*}" ] || mkdir -p "\${1%/*}" 2>/dev/null || :; [ -w "\${1%/*}" ] || return 0; lk_end=; ` +
      `until mkdir "$1" 2>/dev/null; do ` +
      `[ -n "$lk_end" ] || lk_end=$(( $(date +%s) + ${PERSON_LOCK_WAIT_SECONDS} )); ` +
      `if mend_stale "$1"; then ` +
      `if mkdir "$1.break" 2>/dev/null; then if mend_stale "$1"; then rm -rf "$1"; fi; rmdir "$1.break" 2>/dev/null || :; continue; fi; ` +
      `if lk_a=$(stat -c %Y "$1.break" 2>/dev/null) && [ $(( $(date +%s) - lk_a )) -ge ${PERSON_LOCK_UNKNOWN_HOLDER_SECONDS} ]; then rmdir "$1.break" 2>/dev/null || :; fi; fi; ` +
      `if [ "$(date +%s)" -ge "$lk_end" ]; then return 1; fi; ` +
      `sleep 0.05 2>/dev/null || sleep 1; done; ` +
      `mend_id self || p_id=; lk_me=$p_id; printf '%s\\n' "$lk_me" > "$1/holder" || :; return 0; }`,
    `mend_unlock() { [ "$lk_me" != - ] || return 0; lk_h=; read -r lk_h 2>/dev/null < "$1/holder" || lk_h=; ` +
      `if [ "$lk_h" = "$lk_me" ]; then rm -rf "$1"; fi; lk_me=-; return 0; }`,
  ].join("\n");

/** What a copy that waited for another to the bound says (`personLockFunctions`). */
const personLockTimeout = (name: string): string =>
  `another copy was still making ${name} after ${PERSON_LOCK_WAIT_SECONDS} s`;

/**
 * `personHomeScript`'s work as one shell function, `mend_person <name> <uid> <account id>
 * <home>`, defined once however many people a prepare makes (review of mend#582, finding 2: a
 * copy per person grew the exec past Linux's 128 KiB argument limit at about 13 people). The
 * person-side part rides once too, in `as_person`, which takes the home and saved directory as
 * its arguments.
 *
 * One copy at a time in an executor (`personLockFunctions`, SLNT-1013): `mend_person` takes the
 * lock, runs the work (`mend_make`) in a subshell of its own under `set -e`, so a failure there
 * ends only the subshell, gives the lock back, and returns the work's status. A copy that waited
 * finds everything the first made, and every step is idempotent: it keeps the user, makes no
 * skeleton copy, and finds the directories, owners and links already as it would make them.
 */
export const personHomeFunction = (options: PersonHomeOptions): string => {
  const q = shellQuote;
  const skel = q(options.skel ?? "/etc/skel");
  const people = `${options.harnessHome}/${PEOPLE_DIR}`;
  const group = MEND_GROUP.gid;
  return [
    `as_person=${q(personHomeAsPerson())}`,
    personLockFunctions(personLockOf(options)),
    `mend_person() {`,
    `set -e`,
    `mend_lock "$p_lock" || { printf 'mend: %s\\n' "${personLockTimeout("$1")}" >&2; return 1; }`,
    `set +e`,
    `( set -e; mend_make "$@" )`,
    `lk_r=$?`,
    `set -e`,
    `mend_unlock "$p_lock"`,
    `return "$lk_r"`,
    `}`,
    `mend_make() {`,
    `set -e`,
    `p_n=$1; p_u=$2; p_h=$4; p_p=${q(people)}; p_s="$p_p/$3"; p_o="$2:${group}"`,
    `p_t=${q(options.tmpRoot ?? "/tmp")}"/u-$2"; p_r=${q(options.runRoot ?? "/run/user")}"/$2"`,
    `fail() { printf 'mend: %s\\n' "$1" >&2; exit 1; }`,
    // A link at the home is never followed: Mend makes a directory there (review 2 of mend#619).
    `[ -L "$p_h" ] && fail "unexpected link: $p_h"`,
    `root=0; [ "$(id -u)" = 0 ] && root=1`,
    // The user, once: its uid is checked against the passwd entry whoever made it.
    `if [ "$root" = 1 ]; then ` +
      `if id -u "$p_n" >/dev/null 2>&1; then ` +
      `[ "$(id -u "$p_n")" = "$p_u" ] || fail "user $p_n has another uid in this image"; ` +
      `else ` +
      `grep -q '^${MEND_GROUP.name}:' /etc/group || groupadd -g ${group} ${MEND_GROUP.name}; ` +
      `sh_=$(awk -F: '$1=="root" { print $7 }' /etc/passwd); [ -n "$sh_" ] || sh_=/bin/sh; ` +
      `extra=; grep -q '^docker:' /etc/group && extra="-G docker"; ` +
      // The home is made before the user, already theirs by number, so sealant's POST of their
      // logins (decision 5), which may run beside this script and make the home itself when it
      // gets there first, always finds a home owned by them, and useradd never races it to the
      // mkdir.
      `mkdir -p "$(dirname "$p_h")"; ` +
      `if [ ! -d "$p_h" ]; then mkdir -m 0700 "$p_h" 2>/dev/null || [ -d "$p_h" ] || fail "the home of $p_n could not be made"; ` +
      `chown "$p_o" "$p_h"; fi; ` +
      `useradd -u "$p_u" -g ${MEND_GROUP.name} $extra -m -k ${skel} -d "$p_h" -s "$sh_" "$p_n"; ` +
      // useradd copied no skeleton into a home that was already there, and what sealant wrote
      // before the user existed may be root's: both become the user's, nothing already there
      // replaced. The home is new, so the walk is short.
      // `|| true`: a coreutils whose `-n` exits 1 when it skips (upstream 9.2) must not fail the
      // person.
      `if [ -d ${skel} ]; then cp -an ${skel}/. "$p_h"/ || true; fi; ` +
      `chown -hR "$p_o" "$p_h"; ` +
      `fi; fi`,
    // Root touches only what no person can replace: the home itself (under root's `/home`), the
    // private temporary and runtime directories (each checked not to be a link first: `/tmp` is
    // everyone's), the people root and `P` itself (under root's `people/`). Nothing below `P` or
    // the home: those are made as the person (below), so a link they left there leads root
    // nowhere (review of mend#566, P2-1).
    `mkdir -p "$p_h"`,
    `[ "$root" = 1 ] && chown "$p_o" "$p_h" || true`,
    `chmod 0700 "$p_h"`,
    // One someone else made first (in `/tmp`, anyone can) is renamed out of the way, never
    // adopted with whatever it holds, and theirs is made new (review of mend#566, round 2 P3-2).
    `for d in "$p_t" "$p_r"; do [ -L "$d" ] && fail "unexpected link: $d"; ` +
      `if [ "$root" = 1 ] && [ -e "$d" ] && [ "$(stat -c %u "$d")" != "$p_u" ]; then ` +
      `mv -T -- "$d" "$d.mend-set-aside-$(date +%s%N 2>/dev/null || date +%s)" || fail "could not move aside: $d"; fi; ` +
      `mkdir -p "$(dirname "$d")"; [ -d "$d" ] || mkdir -m 0700 "$d"; [ -L "$d" ] && fail "unexpected link: $d"; ` +
      `[ "$root" = 1 ] && chown -h "$p_o" "$d"; chmod 0700 "$d"; done`,
    // `P`: the people root is root's and traversable; each saved directory is its person's.
    `[ -L "$p_p" ] && fail "unexpected link: $p_p"`,
    `[ -L "$p_s" ] && fail "unexpected link: $p_s"`,
    `mkdir -p "$p_p" "$p_s"`,
    // A directory a restore brought back as root (before sealantd's owner map) becomes the
    // person's; one already theirs is not walked. `-R` follows no link inside it.
    `if [ "$root" = 1 ] && [ "$(stat -c %u "$p_s")" != "$p_u" ]; then chown -hR "$p_o" "$p_s"; fi`,
    `chmod 0710 "$p_s"`,
    `if [ "$root" = 1 ]; then chgrp ${group} "$p_p"; fi`,
    `chmod 0711 "$p_p"`,
    // Everything else, as the person: `setpriv` (util-linux, which the person layout requires).
    `if [ "$root" = 1 ]; then (cd / && setpriv --reuid="$p_u" --regid=${group} --clear-groups -- sh -c "$as_person" sh "$p_h" "$p_s") || exit 1; ` +
      `else sh -c "$as_person" sh "$p_h" "$p_s" || exit 1; fi`,
    `}`,
  ].join("\n");
};

/** One person's call of `personHomeFunction`'s `mend_person`. */
export const personHomeCall = (person: LinuxIdentity, home?: string): string => {
  assertScriptSafe(person);
  return `mend_person ${person.name} ${person.uid} ${person.accountId} ${shellQuote(home ?? linuxHomeOf(person))}`;
};

/**
 * A person's user and home ensured once more, after a start already made them
 * (`HarnessLayoutSteps.processAs`'s retry of a failed login write), without reading or changing
 * anything in the home: their deliveries (dotfiles that fold `~/.claude` into a link, the links
 * restored after them) may be running in it, and `personHomeScript` refuses a link it did not
 * make (review of mend#619, R1). The home itself is held to what `personHomeScript` makes of it
 * (review 2 of mend#619, R2 and R3): a link there is refused, never followed, dangling or not; their
 * user must have their uid and the `mend` group as its primary group, and the home must be theirs.
 * Its group and mode, which root sets on the directory alone (the person cannot rename it under
 * root's `/home`), are set again when they drifted. Only a user or home that is not there runs
 * `personHomeScript` whole. As a non-root caller (the tests) the user and owner are not asked for.
 */
export const personHomeEnsureScript = (
  person: LinuxIdentity,
  options: PersonHomeOptions & { readonly home?: string },
): string => {
  assertScriptSafe(person);
  const home = shellQuote(options.home ?? linuxHomeOf(person));
  const { gid } = MEND_GROUP;
  return [
    `h=${home}; n=${person.name}; u=${person.uid}`,
    `fail() { printf 'mend: %s\\n' "$1" >&2; exit 1; }`,
    `[ -L "$h" ] && fail "unexpected link: $h"`,
    `root=0; [ "$(id -u)" = 0 ] && root=1`,
    // Checked under the lock the whole script takes (`personLockFunctions`, SLNT-1013), so a copy
    // making them at this moment is waited for: a home whose user exists may still be having its
    // skeleton copied. The checks run in a subshell that exits 3 when the whole script is needed,
    // which then takes the lock again itself.
    personLockFunctions(personLockOf(options)),
    `mend_lock "$p_lock" || fail ${shellQuote(personLockTimeout(person.name))}`,
    `(`,
    // A user that is there is checked first, whether their home is there or not (review 3 of
    // mend#619, R4): only a user or home that is missing goes to the whole script.
    `known=0; [ "$root" = 1 ] && id -u "$n" >/dev/null 2>&1 && known=1`,
    `if [ "$known" = 1 ]; then`,
    `  [ "$(id -u "$n")" = "$u" ] || fail "user $n has another uid in this image"`,
    `  [ "$(id -g "$n")" = ${gid} ] || fail "user $n has another primary group in this image"`,
    `fi`,
    `if [ -d "$h" ]; then`,
    `  if [ "$root" != 1 ]; then exit 0; fi`,
    `  if [ "$known" = 1 ]; then`,
    `    [ "$(stat -c %u "$h")" = "$u" ] || fail "the home of $n belongs to someone else: $h"`,
    `    [ "$(stat -c %g "$h")" = ${gid} ] || chgrp -h ${gid} "$h" || fail "the home of $n could not be set to its group"`,
    // `00700`: a numeric `0700` keeps a directory's set-group-ID bit (GNU chmod).
    `    [ "$(stat -c %a "$h")" = 700 ] || { chmod 00700 "$h" && [ "$(stat -c %a "$h")" = 700 ]; } || ` +
      `fail "the home of $n could not be set to 0700"`,
    `    exit 0`,
    `  fi`,
    `fi`,
    `exit 3`,
    `)`,
    `ensured=$?`,
    `mend_unlock "$p_lock"`,
    `[ "$ensured" = 3 ] || exit "$ensured"`,
    personHomeScript(person, options),
  ].join("\n");
};

/**
 * Each person's Mend session token and git author, written into their home without either
 * reaching an exec's arguments (decision 4; sealant keeps every exec's argv, review of mend#552/#553
 * P1-1). The exec carries one pickup ticket per person (`pickup-tickets.ts`, purpose
 * `session-token`), and node, inside the same exec, redeems each over the session channel and
 * writes the token through a pinned directory (`pinnedPut`) to `~/.mend/session-token`, 0600, then
 * gives it to the person. Their git author goes into Mend's own file, `~/.mend/git-author`,
 * rewritten every time (`gitAuthorConfigText`), which their `~/.config/git/config` includes at its
 * top, added once and as the person, through a link if their dotfiles made one; a failure there
 * is said and fails nothing. A redemption that fails for a passing reason (Mend not
 * answering, the channel busy) is tried once more. A person whose `~/.mend` is not there (prepare
 * did not make them) is skipped and their ticket left unredeemed, so no token is minted for them.
 * Prints `mend-layout identity <name>` for each person written, and
 * `mend-layout failed <name> identity: <why>` (also on stderr) for one that could not be, then
 * exits 1.
 */
export const identityPickupScript = (
  people: ReadonlyArray<{
    readonly person: LinuxIdentity;
    readonly ticket: string;
    /** `R`; the passwd home unless a test names another. */
    readonly home?: string;
  }>,
): string => {
  if (people.length === 0) return ":";
  const args = people.flatMap(({ person, ticket, home }) => {
    assertScriptSafe(person);
    if (!SAFE_TICKET.test(ticket)) throw new Error("a pickup ticket is 43 base64url characters");
    return [ticket, person.name, home ?? linuxHomeOf(person), String(person.uid)];
  });
  return `${IDENTITY_COMMAND} ${args.map(shellQuote).join(" ")}`;
};

/**
 * What runs as the person to include Mend's author file at the top of their git config
 * (`identityPickupScript`), once: `git config --add` on a missing file, else a prepended
 * `[include]` under git's own lock (`config.lock`, created exclusively and renamed over the file,
 * re-read under the lock), so a concurrent git writer and a concurrent pickup exclude each other;
 * a lock untouched for 30 s was left by a writer that died, and is removed.
 * A leading BOM is dropped (git reads one only at byte 0). The file's mode, group write included,
 * is kept. A file git cannot parse is left alone and reported. When the include cannot be added,
 * the author is set in the file directly, only the keys it does not set, and that is reported too.
 * Exits 0 when the include is there; else says what failed, on one line.
 */
// Executes in a separate dependency-free Node process; lock expiry and pickup retries stay native.
const INCLUDE_SOURCE = String.raw`const fs = require("node:fs"), cp = require("node:child_process");
const [file, include] = process.argv.slice(1);
const fail = (code, why) => { process.stderr.write(why.replace(/\s+/g, " ").trim() + "\n"); process.exit(code); };
const git = (args) => cp.spawnSync("git", ["config", "--file", file, ...args], { encoding: "utf8" });
const lastWords = (run) => ((run.stderr || "").trim().split("\n").filter(Boolean).pop() || (run.error ? run.error.message : "git config failed"));
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const direct = (why) => {
  for (const key of ["user.name", "user.email"]) {
    const ours = cp.spawnSync("git", ["config", "--file", include, "--get", key], { encoding: "utf8" });
    if (ours.status !== 0) continue;
    if (git(["--get", key]).status === 0) continue;
    const set = git([key, ours.stdout.replace(/\n$/, "")]);
    if (set.status !== 0) fail(3, why + "; nor could the author be set in it directly: " + lastWords(set));
  }
  fail(3, why + "; the author was set in it directly instead, where it set none");
};
const withoutBom = (text) => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
const known = git(["--get-all", "include.path"]);
if (known.status === 0 && known.stdout.split("\n").includes(include)) process.exit(0);
if (known.status !== 0 && known.status !== 1) {
  fail(2, "git cannot read " + file + " (" + lastWords(known) + "), so nothing was added to it");
}
// No file yet: git makes it. One that exists, even empty or only a BOM, takes the locked prepend,
// which drops the BOM (git --add would keep it, after its own new lines).
try { fs.readFileSync(file); } catch (error) {
  if (error.code !== "ENOENT") direct(error.code + " reading " + file + ": " + error.message);
  const added = git(["--add", "include.path", include]);
  if (added.status !== 0) direct("the include could not be added: " + lastWords(added));
  process.exit(0);
}
let real;
try { real = fs.realpathSync(file); } catch (error) { direct(error.code + " finding " + file + ": " + error.message); }
const lock = real + ".lock";
// A lock nobody has touched for 30 s was left by a writer that died: it goes, and so does the wait.
const stale = () => {
  try {
    const held = fs.lstatSync(lock);
    if (Date.now() - held.mtimeMs > 30000) { fs.unlinkSync(lock); return true; }
  } catch {}
  return false;
};
let fd = null;
for (let i = 0; i < 40 && fd === null; i++) {
  try {
    fd = fs.openSync(lock, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  } catch (error) {
    if (error.code !== "EEXIST") direct(error.code + " taking git's lock " + lock + ": " + error.message);
    if (!stale()) sleep(50);
  }
}
if (fd === null) direct("git's lock " + lock + " stayed held");
try {
  const current = withoutBom(fs.readFileSync(real, "utf8"));
  const already = current.split(/\r?\n/).some((line) => /^\s*path\s*=\s*/.test(line) && line.replace(/^\s*path\s*=\s*/, "").trim() === include);
  if (already) {
    fs.closeSync(fd);
    fs.unlinkSync(lock);
    process.exit(0);
  }
  const mode = fs.statSync(real).mode & 0o7777;
  fs.writeSync(fd, "[include]\n\tpath = " + include + "\n" + current);
  fs.fchmodSync(fd, mode);
  fs.closeSync(fd);
  fd = null;
  fs.renameSync(lock, real);
} catch (error) {
  try { if (fd !== null) fs.closeSync(fd); } catch {}
  try { fs.unlinkSync(lock); } catch {}
  direct((error.code || "error") + " writing " + real + ": " + error.message);
}
`;

const IDENTITY_PROGRAM = [
  SCRIPT_TRANSPORT_PRELUDE,
  SCRIPT_PICKUP_FUNCTION,
  SCRIPT_PINNED_PUT_FUNCTION,
  `const a = process.argv.slice(1);
const people = [];
for (let i = 0; i + 3 < a.length; i += 4) people.push({ ticket: a[i], name: a[i + 1], home: a[i + 2], uid: Number(a[i + 3]) });
const root = typeof process.getuid === "function" && process.getuid() === 0;
const say = (line) => process.stdout.write("${LAYOUT_LINE} " + line + "\\n");
let failed = false;
const fail = (person, why) => {
  failed = true;
  say("failed " + person.name + " identity: " + why);
  process.stderr.write("mend: " + person.name + "'s Mend identity: " + why + "\\n");
};
const made = (person) => { try { return fs.lstatSync(person.home + "/.mend").isDirectory(); } catch { return false; } };
const write = (person, files, file) => {
  const bytes = files.get(file);
  if (bytes === undefined) return null;
  const dir = file.slice(0, file.lastIndexOf("/"));
  const name = file.slice(file.lastIndexOf("/") + 1);
  // A staging name of this exec's own: two first processes of one person never share one.
  const staging = ".mend-identity-part-" + process.pid + "-" + require("node:crypto").randomBytes(4).toString("hex");
  const why = pinnedPut(dir, name, staging, bytes);
  if (why !== null) return file + ": " + why;
  if (root) { try { fs.lchownSync(file, person.uid, ${MEND_GROUP.gid}); } catch { return file + ": could not give it to its person"; } }
  return null;
};
// Mend's author file, rewritten at every pickup, then included at the top of their git config,
// once, as the person, through a link their dotfiles made. Never fatal: said on stderr.
const INCLUDE_PROGRAM = ${JSON.stringify(INCLUDE_SOURCE)};
const includeAuthor = (person) => {
  const file = person.home + "/${GIT_CONFIG_IN_HOME}";
  const include = person.home + "/${GIT_AUTHOR_IN_HOME}";
  const run = require("node:child_process").spawnSync(process.execPath, ["-e", INCLUDE_PROGRAM, file, include], {
    cwd: person.home,
    encoding: "utf8",
    env: { PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin", HOME: person.home },
    ...(root ? { uid: person.uid, gid: ${MEND_GROUP.gid} } : {}),
  });
  if (run.error !== undefined || run.status !== 0) {
    const why = (run.stderr || "").trim() || String(run.error || "it failed");
    process.stderr.write("mend: " + person.name + "'s git author was not included in their git config: " + why + "\\n");
  }
};
const setAuthor = (person, files) => {
  const why = write(person, files, person.home + "/${GIT_AUTHOR_IN_HOME}");
  if (why !== null) { process.stderr.write("mend: " + person.name + "'s git author was not written: " + why + "\\n"); return; }
  includeAuthor(person);
};
// Passing reasons are tried once more; a ticket refused as spent or as someone else's is not.
const passing = (reason) => !reason.startsWith("the pickup was refused: this pickup ticket");
const redeem = (person, done) =>
  redeemPickup(person.ticket, (reason, files) => {
    if (reason === null || !passing(reason)) return done(reason, files);
    setTimeout(() => redeemPickup(person.ticket, done), 500);
  });
const next = (index) => {
  if (index >= people.length) process.exit(failed ? 1 : 0);
  const person = people[index];
  if (!made(person)) return next(index + 1);
  redeem(person, (reason, files) => {
    if (reason !== null) { fail(person, reason); return next(index + 1); }
    const why = write(person, files, person.home + "/${SESSION_TOKEN_IN_HOME}");
    if (why !== null) fail(person, why);
    else if (!files.has(person.home + "/${SESSION_TOKEN_IN_HOME}")) fail(person, "the pickup carried no token");
    else { setAuthor(person, files); say("identity " + person.name); }
    next(index + 1);
  });
};
next(0);
`,
].join("\n");

/** The identity pickup's node, before its words: `ticket name home uid` per person. */
const IDENTITY_COMMAND = `node -e ${shellQuote(IDENTITY_PROGRAM)} --`;

/**
 * Where one-off writes' Mend tokens wait for their writes (mend#615 review 3): root's own
 * directory, 0711, beside the conversation homes, never anywhere a person owns, so no person can
 * rename, link or replace anything on the way to a token's file. Not saved; gone with the executor.
 */
export const WRITE_TOKENS_DIR = "/run/mend/write-tokens";

/**
 * A one-off write's own token file in `WRITE_TOKENS_DIR`: a name of its own, which says when Mend
 * issued it (`<ms>-<32 hex>`), so the cleanup of lapsed files reads Mend's time, never a time its
 * person could set on the file (mend#615 review 4).
 */
export const writeTokenFileOf = (name: string, dir: string = WRITE_TOKENS_DIR): string =>
  `${dir}/${name}`;

/** A write token file's name: when it was issued, and a nonce. */
export const writeTokenNameOf = (issuedAtMs: number, nonce: string): string =>
  `${String(Math.floor(issuedAtMs)).padStart(13, "0")}-${nonce}`;
const WRITE_TOKEN_NAME = /^[0-9]{13}-[0-9a-f]{32}$/;

/** How long a token file is kept before a later write's exec removes it (it has lapsed by then). */
const WRITE_TOKEN_FILE_KEPT_MS = 30 * 60_000;

const WRITE_TOKEN_PROGRAM = [
  SCRIPT_TRANSPORT_PRELUDE,
  SCRIPT_PICKUP_FUNCTION,
  `const [ticket, name, uid, dir, nonce] = process.argv.slice(1);
const c = fs.constants;
const root = typeof process.getuid === "function" && process.getuid() === 0;
const fail = (why) => { process.stderr.write("mend: " + name + "'s write token: " + why + "\\n"); process.exit(3); };
const file = dir + "/" + nonce;
// Root's own directories, each a real directory of root's, never through a link.
const own = (path, mode) => {
  try { fs.mkdirSync(path, { mode }); } catch (error) { if (error.code !== "EEXIST") fail("could not make " + path + " (" + (error.code || "error") + ")"); }
  let fd;
  try { fd = fs.openSync(path, c.O_RDONLY | c.O_DIRECTORY | c.O_NOFOLLOW); } catch { fail("not a directory of its own: " + path); }
  const held = fs.fstatSync(fd);
  if (root && held.uid !== 0) fail("not root's: " + path);
  fs.fchmodSync(fd, mode);
  fs.closeSync(fd);
};
own(dir.slice(0, dir.lastIndexOf("/")), 0o755);
own(dir, 0o711);
// Token files left by earlier writes have lapsed: removed from root's own directory, by the time
// their names say Mend issued them, never a time on the file.
for (const entry of fs.readdirSync(dir)) {
  if (!${WRITE_TOKEN_NAME}.test(entry)) continue;
  if (Date.now() - Number(entry.slice(0, 13)) <= ${WRITE_TOKEN_FILE_KEPT_MS}) continue;
  try { fs.unlinkSync(dir + "/" + entry); } catch {}
}
const passing = (reason) => !reason.startsWith("the pickup was refused: this pickup ticket");
const written = (reason, files) => {
  if (reason !== null) return fail(reason);
  const bytes = files.get(file);
  if (bytes === undefined) return fail("the pickup carried no token");
  let fd;
  try {
    fd = fs.openSync(file, c.O_WRONLY | c.O_CREAT | c.O_EXCL | c.O_NOFOLLOW, 0o600);
    let done = 0;
    while (done < bytes.length) done += fs.writeSync(fd, bytes, done, bytes.length - done);
    // Given to its person through the file it made: never a name someone could have replaced.
    if (root) fs.fchownSync(fd, Number(uid), ${MEND_GROUP.gid});
    fs.fchmodSync(fd, 0o400);
  } catch (error) {
    return fail(file + ": could not be written (" + (error && error.code ? error.code : "error") + ")");
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
  process.exit(0);
};
redeemPickup(ticket, (reason, files) => {
  if (reason === null || !passing(reason)) return written(reason, files);
  setTimeout(() => redeemPickup(ticket, written), 500);
});
`,
].join("\n");

/**
 * What writes a one-off write's own Mend token (`HarnessLayoutSteps.homeForWrite`; mend#615
 * review 3): as root, it redeems `ticket` and writes the token it carries to `file`
 * (`writeTokenFileOf`) in root's own `WRITE_TOKENS_DIR`, created exclusively, never through a link,
 * then gives it to the person and makes it 0400 through its own descriptor. Nothing of the
 * person's is touched. The write's exec, as the person, names that file (`MEND_SESSION_TOKEN_FILE`),
 * so no other write or process of theirs shares it. Exits 0 once written; else says why on stderr
 * and exits 3.
 */
export const writeTokenPickupScript = (
  person: LinuxIdentity,
  ticket: string,
  file: string,
  /** `WRITE_TOKENS_DIR` unless a test names another. */
  dir: string = WRITE_TOKENS_DIR,
): string => {
  assertScriptSafe(person);
  if (!SAFE_TICKET.test(ticket)) throw new Error("a pickup ticket is 43 base64url characters");
  const nonce = file.slice(dir.length + 1);
  if (!file.startsWith(`${dir}/`) || !WRITE_TOKEN_NAME.test(nonce)) {
    throw new Error("a write token goes in the write tokens directory, under a name of its own");
  }
  return [
    `node -e ${shellQuote(WRITE_TOKEN_PROGRAM)} --`,
    ...[ticket, person.name, String(person.uid), dir, nonce].map(shellQuote),
  ].join(" ");
};

/**
 * `HarnessLayoutSteps.homeForWrite`'s one root exec: the person's user and home ensured
 * (`personHomeEnsureScript`), then the write's own token written (`writeTokenPickupScript`). The
 * ensure runs in a subshell, so its `exit 0` for a home already made ends only that part and the
 * token is written every time, a person's second paste included (mend#615 review 4); its failure
 * fails the exec before any token is minted.
 */
export const homeForWriteScript = (
  person: LinuxIdentity,
  ticket: string,
  file: string,
  options: PersonHomeOptions & {
    readonly home?: string;
    /** `WRITE_TOKENS_DIR` unless a test names another. */
    readonly dir?: string;
  },
): string =>
  [
    "(",
    personHomeEnsureScript(person, options),
    ") || exit 1",
    writeTokenPickupScript(person, ticket, file, options.dir),
  ].join("\n");

/**
 * What prepare runs in a person-layout executor beside the helper install, as root and in the
 * same exec (decision 1): the probe, then, only when nothing is missing, every person's user and
 * home (`personHomeScript`), `/root` made traversable (0755: a custom image's toolchains under
 * `/root` still run for everyone), `core.sharedRepository=group` in the worktree's git config, and
 * the repair marker. First it checks that the restore applied the owner map (sealantd gives the
 * worktree to the change's owner and group `mend`, decision 8): a worktree whose group is not
 * `mend` came back root's, 0644, which nobody could edit, so it prints `mend-layout unowned`
 * with what it found and makes nobody. Prints `mend-layout made <name>` for each person it made, and
 * `mend-layout ready` when all of that was made. People are made one at a time; a person who
 * cannot be made prints `mend-layout failed <name>`, and nobody after them is made. The script
 * never exits itself, so the helper install's status it rides with is still the exec's.
 */
export const personPrepareScript = (
  people: ReadonlyArray<{
    readonly person: LinuxIdentity;
    /** Made only when their saved directory came back with the restored head (members). */
    readonly ifSaved: boolean;
    /** Their identity pickup (`identityPickupScript`), redeemed once they are made. */
    readonly ticket?: string;
  }>,
  options: {
    readonly harnessHome: string;
    readonly repo: string;
    /** Where the tests put what the executor keeps at fixed paths; the executor's own when absent. */
    readonly places?: {
      readonly homesRoot?: string;
      readonly tmpRoot?: string;
      readonly runRoot?: string;
      readonly skel?: string;
      readonly marker?: string;
      readonly passwd?: string;
      readonly group?: string;
      readonly aclDir?: string;
      /** The group the restored worktree must have; `mend`'s unless a test names another. */
      readonly worktreeGid?: number;
      /** Where `NoNewPrivs` is read; `/proc/self/status` unless a test names another. */
      readonly status?: string;
    };
  },
): string => {
  const q = shellQuote;
  const places = options.places ?? {};
  const worktreeGid = places.worktreeGid ?? MEND_GROUP.gid;
  const marker = places.marker ?? REPAIR_MARKER;
  const markerDir = marker.slice(0, marker.lastIndexOf("/"));
  // One data list, a word per person (`name:uid:account id:member:ticket`, `-` for no ticket), read
  // by every loop below: the exec grows by about a hundred bytes per person, never by a copy of a
  // script (review of mend#582, finding 2). Every field is checked safe, so a word never splits.
  const list = people.map(({ person, ifSaved, ticket }) => {
    assertScriptSafe(person);
    if (ticket !== undefined && !SAFE_TICKET.test(ticket)) {
      throw new Error("a pickup ticket is 43 base64url characters");
    }
    return `${person.name}:${person.uid}:${person.accountId}:${ifSaved ? 1 : 0}:${ticket ?? "-"}`;
  });
  const withTickets = people.some((entry) => entry.ticket !== undefined);
  const peopleRoot = `${options.harnessHome}/${PEOPLE_DIR}`;
  const homeOptions = {
    harnessHome: options.harnessHome,
    ...(places.tmpRoot === undefined ? {} : { tmpRoot: places.tmpRoot }),
    ...(places.runRoot === undefined ? {} : { runRoot: places.runRoot }),
    ...(places.skel === undefined ? {} : { skel: places.skel }),
  };
  /** Splits `$p`, one word of the list, into `$n $u $a $f $t`. */
  const split =
    `n=\${p%%:*}; r=\${p#*:}; u=\${r%%:*}; r=\${r#*:}; a=\${r%%:*}; r=\${r#*:}; ` +
    `f=\${r%%:*}; t=\${r#*:}`;
  return [
    `mend_people=${q(list.join(" "))}; mend_homes=${q(places.homesRoot ?? "/home")}`,
    layoutProbeScript([], {
      ...(places.passwd === undefined ? {} : { passwd: places.passwd }),
      ...(places.group === undefined ? {} : { group: places.group }),
      ...(places.aclDir === undefined ? {} : { aclDir: places.aclDir }),
      noNewPrivileges: places.status ?? "/proc/self/status",
      listed: true,
    }),
    `layout_failed=0`,
    // The owner map applied: the restored worktree is group mend's. Nobody is made otherwise.
    `if [ "$layout_missing" = 0 ]; then ` +
      `wg=$(stat -c %g ${q(options.repo)} 2>/dev/null || echo missing); ` +
      `if [ "$wg" != ${worktreeGid} ]; then ` +
      `printf '%s unowned %s\\n' ${LAYOUT_LINE} "the restored worktree's group is $wg, not ${MEND_GROUP.name} (${worktreeGid})"; ` +
      `layout_missing=1; fi; fi`,
    `if [ "$layout_missing" = 0 ]; then`,
    // What makes one person, defined once.
    personHomeFunction(homeOptions),
    // One person at a time, each in a subshell of its own: a failure names its person, and only
    // a person this prepare made is reported made. The subshell is a statement of its own, never
    // the left side of `&&` or `||`, where the shell would ignore its `set -e` and a failed
    // `useradd` would pass for made. A member (`1`) is made only when their saved directory came
    // back with the restored head; nobody after a failure is made.
    `for p in $mend_people; do ${split}`,
    `[ "$layout_failed" = 0 ] || break`,
    `if [ "$f" = 1 ] && [ ! -d ${q(peopleRoot)}"/$a" ]; then continue; fi`,
    `person_out=$( ( mend_person "$n" "$u" "$a" "$mend_homes/$n" ) 2>&1 )`,
    `if [ "$?" = 0 ]; then printf '%s made %s\\n' ${LAYOUT_LINE} "$n"; ` +
      // A restored opencode database: scrubbed of in-app logins off the launch path, as its
      // person (decision 8a), once prepare says whose it is.
      `if [ -f ${q(peopleRoot)}"/$a/${OPENCODE_DATABASE}" ]; then printf '%s opencode %s\\n' ${LAYOUT_LINE} "$n"; fi; ` +
      // What went wrong, in the person's line (review of mend#552, P3-8): its last words.
      `else printf '%s failed %s %s\\n' ${LAYOUT_LINE} "$n" "$(printf '%s' "$person_out" | tail -n 3 | tr '\\n' ' ')"; ` +
      `layout_failed=1; fi`,
    `done`,
    // Each person made gets their Mend token and git author through their own pickup: the words
    // `identityPickupScript` passes, built from the list (a person not made is skipped there).
    ...(!withTickets
      ? []
      : [
          `if [ "$layout_failed" = 0 ]; then set --; for p in $mend_people; do ${split}; ` +
            `[ "$t" = - ] || set -- "$@" "$t" "$n" "$mend_homes/$n" "$u"; done; ` +
            `${IDENTITY_COMMAND} "$@" || layout_failed=1; fi`,
        ]),
    `if [ "$layout_failed" = 0 ]; then`,
    `chmod 0755 /root 2>/dev/null || true`,
    // The folder of a worktree of several repositories is no repository: each checkout in it is.
    `git -C ${q(options.repo)} config core.sharedRepository group 2>/dev/null || ` +
      `for d in ${q(options.repo)}/*/; do [ ! -e "$d.git" ] || ` +
      `git -C "$d" config core.sharedRepository group 2>/dev/null; done || true`,
    // Git over HTTPS to GitHub answers with the calling user's own login (decision 4).
    `git config --system credential.https://github.com.helper ${q(GIT_CREDENTIAL_HELPER_PATH)} 2>/dev/null || true`,
    `mkdir -p ${q(markerDir)} && touch ${q(marker)}`,
    `printf '%s ready\\n' ${LAYOUT_LINE}`,
    `fi`,
    `fi`,
  ].join("\n");
};

/**
 * The worktree repair of decision 2, one root exec started after another person's process
 * starts, never awaited by it. A file a tool created with an explicit mode (`install -m 644`,
 * `tar x`, `open(…, 0644)`) is not group-writable whatever the ACL; this gives every entry of the
 * worktree and its git directory changed since the last repair group read and write (and execute
 * where the owner has it), and directories setgid. Changed means the ctime, which the kernel sets
 * at creation: `tar x` restores the archive's older mtimes. The marker for the next repair is
 * touched before the walk and moved over the old one after it, and only entries that need it are
 * changed, so a repair's own `chmod` never makes the next one walk everything again. Prints one
 * `mend-repair <path>` per entry it changed.
 */
export const worktreeRepairScript = (
  options: { readonly repo?: string; readonly marker?: string } = {},
): string => {
  const repo = shellQuote(options.repo ?? "/workspace/repo");
  const marker = shellQuote(options.marker ?? REPAIR_MARKER);
  const next = shellQuote(`${options.marker ?? REPAIR_MARKER}.next`);
  return [
    `m=${marker}; n=${next}`,
    `[ -e "$m" ] || { touch "$n" && mv -f "$n" "$m"; exit 0; }`,
    `touch "$n"`,
    `roots=${repo}`,
    `g=$(git -C ${repo} rev-parse --path-format=absolute --git-common-dir 2>/dev/null) && [ -d "$g" ] && ` +
      `case "$g/" in ${repo}/*) ;; *) roots="$roots $g" ;; esac`,
    `l=$(git -C ${repo} rev-parse --path-format=absolute --git-dir 2>/dev/null) && [ -d "$l" ] && ` +
      `case "$l/" in ${repo}/*|"$g"/*) ;; *) roots="$roots $l" ;; esac`,
    // Directories that lack group rwx or setgid; then anything else (links aside) lacking group
    // rw, or group x where the owner has x.
    `find $roots -cnewer "$m" -type d ! -perm -2070 -print -exec chmod g+rwxs {} + 2>/dev/null | sed 's/^/mend-repair /'`,
    `find $roots -cnewer "$m" ! -type d ! -type l \\( ! -perm -g+rw -o -perm -u+x ! -perm -g+x \\) ` +
      `-print -exec chmod g+rwX {} + 2>/dev/null | sed 's/^/mend-repair /'`,
    `mv -f "$n" "$m"`,
  ].join("\n");
};
