import { Effect, Schema } from "effect";

import { OrganizationId, ProjectId, Sha } from "../ids.ts";
import {
  REPOSITORY_URL_CREDENTIAL_GUIDANCE,
  repositoryUrlHasCredential,
} from "../repository-url.ts";
import { WorkspaceImage } from "../settings.ts";
import { Timestamp } from "../timestamp.ts";
import { ProjectVisibility } from "./organization.ts";

export * from "./project-rules.ts";

/**
 * A project's stance on one automation switch: follow the session owner's own
 * value (`PersonSettings`), or override it either way. A session takes whatever
 * its project resolves to at settle.
 */
export const AutomationChoice = Schema.Literals(["inherit", "on", "off"]);
export type AutomationChoice = typeof AutomationChoice.Type;

/**
 * How host-side git reaches this project's remote (docs/GIT-ACCESS.md):
 * `mend-key` uses the calling user's Mend-generated key, whose private half
 * never leaves the server; `bridge` signs through an ssh-agent shared from
 * another machine via `mend keys share` — the key (often hardware) physically
 * stays there, and ops fail readably when no signer is connected. Both modes
 * run ssh with BatchMode=yes — a daemon cannot answer a prompt, so auth
 * failures surface as readable errors instead of hangs.
 *
 * `ambient` (the server's own git/ssh setup) was removed in 0.36: on every packaged server that
 * setup is an empty container, so it reached only public HTTPS remotes, which both modes reach
 * the same way. Its projects moved to their creator's mode (migration 0129).
 */
export const GitAuthMode = Schema.Literals(["mend-key", "bridge"]);
export type GitAuthMode = typeof GitAuthMode.Type;

/**
 * The mode a recorded git operation ran under. Records from before 0.36 may say `ambient`; they
 * keep saying it, since that is what happened.
 */
export const RecordedGitAuthMode = Schema.Literals(["ambient", "mend-key", "bridge"]);
export type RecordedGitAuthMode = typeof RecordedGitAuthMode.Type;

/**
 * A mode a client may still send. `ambient` decodes so an older client hears why it is refused
 * (`AMBIENT_REMOVED_GUIDANCE`) instead of "the payload is not what this route takes".
 */
export const RequestedGitAuthMode = Schema.Literals(["mend-key", "bridge", "ambient"]);
export type RequestedGitAuthMode = typeof RequestedGitAuthMode.Type;

/** Why a request for `ambient` is refused, and the two modes that replace it. */
export const AMBIENT_REMOVED_GUIDANCE =
  "Mend no longer has an ambient git mode: a packaged server holds no git or ssh credential of its own. Use your Mend key (`--auth mend-key`; `mend keys` prints it to add on your git host) or your own key through `mend keys share` (`--auth bridge`).";

/** The recovery guidance shown wherever project adoption accepts a repository source. */
export const REPOSITORY_CLONE_URL_GUIDANCE =
  "Use an HTTP(S), SSH, SCP-style, or git:// repository URL. Local paths and file:// URLs are not supported.";

const isScpStyleGitUrl = (value: string): boolean =>
  /^(?:[^@\s/:[\]]+@)?(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9][a-zA-Z0-9.-]*):[^:\s\\][^\s\\]*$/.test(
    value,
  );

/** Return the caller-visible problem with a repository clone URL, or null when it is accepted. */
export const repositoryCloneUrlIssue = (value: string): string | null => {
  // Git parses the original bytes, not WHATWG URL's repaired spelling. Exclude
  // options, control characters, backslashes and drive-relative Windows paths
  // before considering SCP syntax. A one-letter host needs an explicit URL.
  if (
    value === "" ||
    value.startsWith("-") ||
    /[\s\\\p{Cc}]/u.test(value) ||
    /^[a-z]:/i.test(value) ||
    /^file:/i.test(value)
  ) {
    return REPOSITORY_CLONE_URL_GUIDANCE;
  }
  if (!value.includes("://")) {
    // The first path character cannot be ':': Git interprets host::path as
    // an external transport helper, not an SSH repository.
    return !/^(?:https?|ssh|git):/i.test(value) && isScpStyleGitUrl(value)
      ? null
      : REPOSITORY_CLONE_URL_GUIDANCE;
  }
  // Require the actual network spelling; URL would repair http:/ and http:///.
  if (!/^(?:https?|ssh|git):\/\/[^/]+\//.test(value)) {
    return REPOSITORY_CLONE_URL_GUIDANCE;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return REPOSITORY_CLONE_URL_GUIDANCE;
  }
  if (
    (url.protocol !== "http:" &&
      url.protocol !== "https:" &&
      url.protocol !== "ssh:" &&
      url.protocol !== "git:") ||
    url.hostname === "" ||
    url.pathname === "" ||
    url.pathname === "/" ||
    // A host is a DNS name or an IP literal. `ssh:` is not a special scheme, so URL keeps any
    // code point in its host; a `$`, backtick or `;` there would reach a shell through
    // GIT_SSH_COMMAND.
    !/^(?:[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.?|\[[0-9a-f:.]+\])$/i.test(url.hostname)
  ) {
    return REPOSITORY_CLONE_URL_GUIDANCE;
  }
  // Mend stores the URL and returns it to everyone who can see the project.
  if (repositoryUrlHasCredential(value)) return REPOSITORY_URL_CREDENTIAL_GUIDANCE;
  return null;
};

/** A network Git clone URL accepted for project adoption. */
/** A remote's network location as git dials it: scheme, host without brackets, explicit port. */
export interface GitRemoteLocation {
  readonly scheme: "http" | "https" | "ssh" | "git";
  readonly host: string;
  readonly port: number | null;
}

/**
 * Where an accepted clone URL points, or null for one `repositoryCloneUrlIssue` refuses. SCP-style
 * `user@host:path` is ssh on its default port.
 */
export const gitRemoteLocation = (value: string): GitRemoteLocation | null => {
  if (repositoryCloneUrlIssue(value) !== null) return null;
  if (!value.includes("://")) {
    const hostPart = value.slice(value.indexOf("@") + 1, value.lastIndexOf(":"));
    const host = hostPart.startsWith("[") ? hostPart.slice(1, -1) : hostPart;
    return { scheme: "ssh", host: host.toLowerCase(), port: null };
  }
  const url = new URL(value);
  const scheme = url.protocol.slice(0, -1);
  if (scheme !== "http" && scheme !== "https" && scheme !== "ssh" && scheme !== "git") return null;
  const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
  return { scheme, host: host.toLowerCase(), port: url.port === "" ? null : Number(url.port) };
};

/**
 * Whether a workspace's git transport target is the project's own remote: the same host, and the
 * same ssh port (22 when unspecified).
 *
 * `target.host` is the destination git hands its ssh command, which is `user@host` for every
 * remote that names a user (`git@github.com`). The user is not part of where the connection
 * goes, so it is set aside the way ssh itself reads it: everything up to the last `@`.
 */
export const isSameGitRemote = (
  origin: GitRemoteLocation,
  target: { readonly host: string; readonly port: number | null },
): boolean =>
  origin.host === target.host.slice(target.host.lastIndexOf("@") + 1).toLowerCase() &&
  (origin.scheme === "ssh" ? (origin.port ?? 22) === (target.port ?? 22) : true);

export const RepositoryCloneUrl = Schema.String.pipe(
  Schema.check(Schema.makeFilter((value: string) => repositoryCloneUrlIssue(value) ?? undefined)),
  Schema.brand("RepositoryCloneUrl"),
);
export type RepositoryCloneUrl = typeof RepositoryCloneUrl.Type;

/** What a workspace git transport op is doing, named by its remote command. */
export type GitTransportKind = "fetch" | "push" | "archive";

/**
 * One or more repositories adopted into Mend's central store on this machine (docs/adr/0032).
 * Adoption clones a repository into the store; the store copy is canonical
 * for Mend. The user's pre-existing checkout, if any, is a peer that syncs
 * through git — never an execution target.
 *
 * `originUrl`, `storePath`, `defaultBranch`, `adoptedSha`, `gitAuthMode` and `installCommand` are
 * the first repository's, for clients that know one repository per project. The server reads them
 * from `ProjectRepository`.
 */
export class Project extends Schema.Class<Project>("Project")({
  id: ProjectId,
  /** Short name, unique within the organization. */
  name: Schema.String,
  /** The organization that owns the project (docs/adr/0003-organizations-and-tenancy.md). */
  organizationId: OrganizationId,
  /** `private`: its creator only. `shared`: every member of its organization. */
  visibility: ProjectVisibility,
  /** The account that adopted or created it; the creator a private project is visible to. */
  createdByUserId: Schema.NullOr(Schema.String),
  /** Durable per-person scratch identity, independent of the project's name. */
  scratchOwnerUserId: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
  /**
   * Network Git URL used for adoption. Null for projects created in Mend and legacy bare-created
   * repositories.
   */
  originUrl: Schema.NullOr(Schema.String),
  /**
   * Absolute path of the bare repo inside the store: `<storeRoot>/<projectId>/repo.git` for
   * projects adopted after organizations, `<storeRoot>/<name>/repo.git` before.
   */
  storePath: Schema.String,
  defaultBranch: Schema.String,
  /** HEAD of the default branch at adoption — display only; git is the source of truth. */
  adoptedSha: Schema.NullOr(Sha),
  /** Override of the Settings default: compose the tour when a session settles. */
  autoTour: AutomationChoice,
  /** Override of the Settings default: run the suggestion pass when a session settles. */
  autoSuggest: AutomationChoice,
  /** Override of the Settings default: name the session from its first prompt. */
  autoName: AutomationChoice,
  /**
   * Override of the Settings default: land the change when a turn completes (docs/adr/0007). `off`
   * also stops sessions started from Slack.
   */
  autoLand: AutomationChoice.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("inherit" as const)),
  ),
  /**
   * Override of the Settings default: sessions keep running when every client
   * disconnects. Resolved by the launching CLI (flag → project → settings) —
   * only the client that would stop the session can enforce foreground.
   */
  backgroundSessions: AutomationChoice,
  /** How host-side git authenticates to this project's remote. */
  gitAuthMode: GitAuthMode,
  /**
   * The project's own workspace image: a copy of its organization's starting image taken when the
   * project was created, then the project's to change (docs/adr/0025-one-home-per-setting.md,
   * decision 5). Never null: nothing is inherited.
   */
  workspaceImage: WorkspaceImage,
  /**
   * Whether sessions here receive the launching user's dotfiles (per-user store + repo). A
   * boolean, not a cascade: dotfiles are identity, so the only project-level question is
   * "does this project want them applied".
   */
  applyDotfiles: Schema.Boolean,
  /**
   * Whether a launch into a zsh workspace writes Mend's default shell profile (`~/.zshrc`,
   * `~/.config/starship.toml`) where the owner's dotfiles left no file. Never overwrites. Older
   * values decode to on, the column's default.
   */
  defaultShellProfile: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  /**
   * Whether sessions receive skills from the launching user's library. Project skills always
   * remain enabled and override inherited user skills with the same name. Older values decode to
   * enabled so adding this setting cannot silently drop an existing user's skills.
   */
  inheritUserSkills: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  /**
   * How many hot workspaces to keep ready for new sessions (0 = none). Each is a fully
   * pre-provisioned worktree + live workspace a new session claims at start, so the attach is
   * effectively instant. Explicit resource intent: N ready containers per project.
   */
  hotSessions: Schema.Number,
  /**
   * The command that builds this project's dependency tree, run by Mend in a workspace whose
   * tree does not match the executor's platform and by the install job that feeds the shared
   * cache (ADR-0002 decisions 2/9). Null = detected from the base tree's lockfile at launch.
   */
  installCommand: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  /**
   * "Automatic install": whether Mend runs the install command above (or the detected one) at
   * all. Off, neither a session's launch nor the install job runs one; restoring a dependency
   * tree from saved state, or a standby's from the shared cache, is unaffected. Older values
   * decode to on.
   */
  installEnabled: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  /** Whether new worktrees use project resources before a per-resource choice. */
  newWorktreesUseProjectResources: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(true)),
    Schema.withConstructorDefault(Effect.succeed(true)),
  ),
  createdAt: Timestamp,
  updatedAt: Timestamp,
}) {}
