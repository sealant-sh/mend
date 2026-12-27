import {
  ChangeId,
  MendSettings,
  DotfilesRepository,
  WorkspaceImage,
  WorktreeId,
} from "@mend/domain";
import { Timestamp } from "@mend/domain";
import {
  ImportedThreadState,
  AutomationChoice,
  ChangePullRequest,
  WorktreePullRequest,
  RequestedGitAuthMode,
  GitAuthorSource,
  Person,
  ProjectVisibility,
  Project,
  RemovalBlocker,
  Session,
  SessionProcess,
  Worktree,
} from "@mend/domain/workbench";
import { Effect, Schema } from "effect";
import { HttpApiMiddleware } from "effect/http-api";

// ─── Workbench (the product model in apps/docs concepts/product-model.md) ────────────────────────

/**
 * Where the bytes of a change read came from (docs/adr/0002-session-capture-store.md "Review"):
 * the live worktree beside Mend, or a registered capture — stamped, never judged. `claimed` is
 * a summary the executor posted and no runner has recomputed yet; `observed` was computed or
 * recomputed by Mend. `partial` marks an `auto` capture, which is not atomic across files.
 * `label` is the terse line the UI renders: "observed at capture 12 · seq 4180".
 */
export class ObservationStamp extends Schema.Class<ObservationStamp>("ObservationStamp")({
  state: Schema.Literals(["claimed", "observed"]),
  source: Schema.Literals(["worktree", "capture"]),
  captureN: Schema.NullOr(Schema.Int),
  captureId: Schema.NullOr(Schema.String),
  seq: Schema.NullOr(Schema.String),
  partial: Schema.Boolean,
  /** When the capture was registered (ISO 8601); null for the deprecated worktree source. */
  observedAt: Schema.NullOr(Schema.String),
  label: Schema.String,
}) {}

/**
 * Worktree paths too long for git that the capture carries (sealantd keeps them in the workspace
 * class): saved and restored, and in no diff git computes. `label` is the line a change view
 * shows — `3 paths outside git (too long) · saved, not shown in the diff`; `paths` names the
 * first few, worktree-relative; `captureN` is the capture they were counted in.
 */
export class PathsOutsideGit extends Schema.Class<PathsOutsideGit>("PathsOutsideGit")({
  count: Schema.Int,
  paths: Schema.Array(Schema.String),
  captureN: Schema.NullOr(Schema.Int),
  label: Schema.String,
}) {}

/** A store or git operation that could not complete — the observed reason, verbatim. */
export class StoreFailure extends Schema.TaggedError<StoreFailure>()(
  "StoreFailure",
  {
    message: Schema.String,
    /**
     * Set when creating a session refused its base because the store does not know it, even after
     * fetching origin: that base, as requested. A client may start from another base then; any
     * other failure (a fetch, `git worktree add`, the disk) leaves it unset. Older servers omit it.
     */
    unknownBase: Schema.optionalKey(Schema.String),
  },
  { httpApiStatus: 422 },
) {}

/** A settings update that could not be validated or persisted — the observed reason. */
export class SettingsFailure extends Schema.TaggedError<SettingsFailure>()(
  "SettingsFailure",
  { message: Schema.String },
  { httpApiStatus: 422 },
) {}

/** A private project with no source; the response names the first available candidate. */
export class CreateProjectByName extends Schema.Class<CreateProjectByName>("CreateProjectByName")({
  name: Schema.String,
}) {}
/** Scratch ownership comes entirely from authentication. */
export const EnsureScratchProject = Schema.Record(Schema.String, Schema.Never);

/**
 * Adoption: clone one network Git URL into the store under `name`.
 * Omitted `gitAuthMode` means the caller's own default (`mend keys mode`), else `mend-key`.
 *
 * `source` is any string here, so a URL Mend refuses (a local path, a login or token in it) is
 * refused by the route with its reason, `repositoryCloneUrlIssue`'s words, as a `StoreFailure`,
 * before anything is cloned. A decode failure would answer only "the request's payload is not what
 * this route takes", which tells a client from before a rule nothing. Clients check the same rule
 * before they send.
 */
export class AdoptProject extends Schema.Class<AdoptProject>("AdoptProject")({
  name: Schema.String,
  source: Schema.String,
  /** `ambient` is refused with `AMBIENT_REMOVED_GUIDANCE`; it decodes so an older client hears why. */
  gitAuthMode: Schema.optional(RequestedGitAuthMode),
  /** `private` (only the adopter sees it) unless the request says `shared`. */
  visibility: Schema.optional(ProjectVisibility),
  /**
   * A key the client chose for this adoption, to read how far it got while the request runs
   * (`GET /adoptions/:id`). With one, the clone goes on when the request is cut off, and its end
   * is read there.
   */
  adoptionId: Schema.optional(Schema.String.check(Schema.isUUID())),
}) {}

/** What git reported last while it cloned, in its own words (`git clone --progress`). */
export class AdoptionGitProgress extends Schema.Class<AdoptionGitProgress>("AdoptionGitProgress")({
  /** `Receiving objects`, `Resolving deltas`, `Counting objects` (the server's)… */
  step: Schema.String,
  remote: Schema.Boolean,
  percent: Schema.NullOr(Schema.Int),
  done: Schema.Int,
  total: Schema.NullOr(Schema.Int),
  /** What has arrived so far, as git prints it: `1.20 MiB`. */
  received: Schema.NullOr(Schema.String),
  rate: Schema.NullOr(Schema.String),
}) {}

/**
 * How far one adoption got, as the Mend server observed it. `phase` is the last step reached:
 * `preparing` (git access, the source policy), `cloning` (git, with `git` once it reports),
 * `checking` (the repository's format and history), `recording` (the project row). `state` ends
 * `adopted`, with the project, or `failed`, with Mend's sentence and what git said, verbatim.
 * Kept in the server's memory for a while after it ends; a restart forgets it.
 */
export class AdoptionProgress extends Schema.Class<AdoptionProgress>("AdoptionProgress")({
  id: Schema.String,
  name: Schema.String,
  source: Schema.String,
  state: Schema.Literals(["running", "adopted", "failed"]),
  phase: Schema.Literals(["preparing", "cloning", "checking", "recording"]),
  git: Schema.NullOr(AdoptionGitProgress),
  projectId: Schema.NullOr(Schema.String),
  failure: Schema.NullOr(Schema.String),
  /** Git's own words when git failed, without its progress lines. */
  gitSaid: Schema.NullOr(Schema.String),
  startedAt: Timestamp,
  updatedAt: Timestamp,
}) {}

/**
 * List decoration for one session — the DB-cheap review facts (plan §6.1:
 * "which local changes have not been reviewed"). Diff stats stay behind
 * /changes/:id/stats; git is never spawned for a list.
 */
export class SessionAnnotation extends Schema.Class<SessionAnnotation>("SessionAnnotation")({
  sessionId: Schema.String,
  changeId: Schema.NullOr(ChangeId),
  openComments: Schema.Int,
  totalComments: Schema.Int,
  pendingFollowUp: Schema.Boolean,
  /**
   * The session's current agent process — newest live, else newest ever; null before the first
   * launch. List readers need it because session status is a fold over EVERY process: a
   * session reads `idle` while a shell holds the workspace after its agent ended, and this is
   * where that agent's outcome lives.
   */
  currentAgent: Schema.NullOr(SessionProcess),
  importedThreadState: Schema.optionalKey(ImportedThreadState),
  /** Last completed turn of a waiting import when the list can stand alone. No message bodies. */
  importedHistory: Schema.optionalKey(
    Schema.Struct({
      id: Schema.String,
      ordinal: Schema.Int,
      createdAt: Timestamp,
      startedAt: Schema.NullOr(Timestamp),
      endedAt: Schema.NullOr(Timestamp),
    }),
  ),
  /**
   * Services that keep the session's workspace up: a live attempt or an open forward. A stop
   * leaves them running, so a list reads `agent stopped · 3 services keep the workspace up`
   * (docs/SESSION-SERVICES.md). Older servers omit it.
   */
  liveServices: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
  /**
   * The change's newest pull request, as `gh` last reported it (docs/adr/0007-landing.md): what
   * a list links to. Read from Mend's own record, never from GitHub. Older servers omit it.
   */
  pullRequest: Schema.NullOr(ChangePullRequest).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  /** The newest of each repository of the worktree (docs/adr/0032); absent from older servers. */
  pullRequests: Schema.optionalKey(Schema.Array(WorktreePullRequest)),
}) {}

/**
 * List decoration for one worktree — the container's DB-cheap facts. Same
 * discipline as SessionAnnotation: no git for a list; diff stats stay behind
 * /changes/:id/stats.
 */
export class WorktreeAnnotation extends Schema.Class<WorktreeAnnotation>("WorktreeAnnotation")({
  worktreeId: WorktreeId,
  changeId: Schema.NullOr(ChangeId),
  /** Conversations in the worktree — all, and currently live. */
  sessions: Schema.Int,
  liveSessions: Schema.Int,
  openComments: Schema.Int,
  totalComments: Schema.Int,
  pendingFollowUp: Schema.Boolean,
  /** Newest live agent process across the worktree's sessions, else newest ever; null before any launch. */
  currentAgent: Schema.NullOr(SessionProcess),
  /** As on `SessionAnnotation`: the change's newest pull request. Older servers omit it. */
  pullRequest: Schema.NullOr(ChangePullRequest).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  /** The newest of each repository of the worktree (docs/adr/0032); absent from older servers. */
  pullRequests: Schema.optionalKey(Schema.Array(WorktreePullRequest)),
}) {}

/** A project and its visible workbench history. */
/** The caller's permissions on one project (docs/adr/0003-organizations-and-tenancy.md). */
export class ProjectCapabilities extends Schema.Class<ProjectCapabilities>("ProjectCapabilities")({
  /** Settings, launch inputs and removal. */
  manage: Schema.Boolean,
  /** Private or shared. */
  changeVisibility: Schema.Boolean,
  /** Removal: an owner, or the creator of a private project. */
  remove: Schema.Boolean,
  /** Declaring host-path mounts: the operator of a single-organization install only. */
  hostMounts: Schema.Boolean,
}) {}

export class ProjectVisibilityRequest extends Schema.Class<ProjectVisibilityRequest>(
  "ProjectVisibilityRequest",
)({
  visibility: ProjectVisibility,
}) {}

export class ProjectDetail extends Schema.Class<ProjectDetail>("ProjectDetail")({
  project: Project,
  sessions: Schema.Array(Session),
  /** Ended sessions omitted from `sessions` because Mend captured no transcript. */
  hiddenEndedSessions: Schema.Int,
  /** Kept per session while pre-worktree clients read it; same facts as the worktree's. */
  annotations: Schema.Array(SessionAnnotation),
  /**
   * The project's worktree containers, embedded so lists never need a second
   * fetch. Clients detect the worktree-aware server by this key's presence.
   */
  worktrees: Schema.Array(Worktree),
  worktreeAnnotations: Schema.Array(WorktreeAnnotation),
  /** What the caller may do here, so clients hide controls instead of offering refusals. */
  capabilities: ProjectCapabilities,
  /**
   * Whether this deployment mounts folders, references and linked projects into workspaces:
   * `bind` beside the store, `none` in capture mode, where executors mount nothing yet.
   */
  mountDelivery: Schema.Literals(["bind", "sources"]),
}) {}

/** The outcome of a destructive removal — what went, what would not. */
export class RemovalReport extends Schema.Class<RemovalReport>("RemovalReport")({
  removed: Schema.Boolean,
  leftover: Schema.NullOr(Schema.String),
  resourceStatusLines: Schema.optional(Schema.Array(Schema.String)),
}) {}

/**
 * A worktree or project removal Mend refused (docs/adr/0007-landing.md, "Worktree removal"):
 * every blocker at once. `DELETE /worktrees/:id`, `DELETE /projects/:id` and `DELETE
 * /projects/:id/repositories/:repositoryId` all answer with it, so every client reads one shape.
 * `forceWouldLift`: `force=true` from this caller would remove it; never true for a project. `message` is the in-Mend words, which a client from
 * before this shape prints as they are.
 */
export class RemovalRefused extends Schema.TaggedError<RemovalRefused>()(
  "RemovalRefused",
  {
    scope: Schema.Literals(["worktree", "project", "repository"]),
    blockers: Schema.NonEmptyArray(RemovalBlocker),
    forceWouldLift: Schema.Boolean,
    message: Schema.String,
  },
  { httpApiStatus: 409 },
) {}

/**
 * The caller sees the worktree but did not start its change (decision Q4): only `owner` removes
 * it, with or without force.
 */
export class RemovalForbidden extends Schema.TaggedError<RemovalForbidden>()(
  "RemovalForbidden",
  { owner: Person, message: Schema.String },
  { httpApiStatus: 403 },
) {}

/**
 * A session start or a new worktree in a worktree or project a removal is checking or deleting.
 * Asked again once that removal is refused, the start goes ahead. Also any change asked of a
 * removed project by someone who can see it: its words say to restore it first.
 */
export class RemovalInProgress extends Schema.TaggedError<RemovalInProgress>()(
  "RemovalInProgress",
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}

/**
 * Declares `RemovalInProgress` on every endpoint of the API: any route that changes something
 * may meet a removal, in the access check (a removed project the caller can still see) or in the
 * database's fence. Effect's HttpApi has no API-wide error list, so the contract carries it the
 * way it carries any cross-cutting error, on a middleware every endpoint runs through. The
 * middleware itself decides nothing; the refusal is raised where the removal is met.
 */
export class RemovalFence extends HttpApiMiddleware.Service<RemovalFence>()(
  "@mend/api-contracts/RemovalFence",
  { error: RemovalInProgress },
) {}

/** Deleting a live session is refused — stop it first. */
export class SessionActive extends Schema.TaggedError<SessionActive>()(
  "SessionActive",
  { id: Schema.String },
  { httpApiStatus: 409 },
) {}

/** A supporting process needs a current reachable workspace. */
export class SessionNotLive extends Schema.TaggedError<SessionNotLive>()(
  "SessionNotLive",
  { id: Schema.String },
  { httpApiStatus: 409 },
) {}

/** The project's stance on the cascade switches — all of them, replaced together. */
export class ProjectAutomationRequest extends Schema.Class<ProjectAutomationRequest>(
  "ProjectAutomationRequest",
)({
  autoTour: AutomationChoice,
  autoSuggest: AutomationChoice,
  autoName: AutomationChoice,
  /** Older clients omit the key — decode to `inherit` so they cannot clobber the stance. */
  backgroundSessions: AutomationChoice.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("inherit" as const)),
  ),
  /**
   * "Land when a turn completes" (docs/adr/0007-landing.md). Older clients omit the key, which
   * keeps the project's stance rather than resetting it.
   */
  autoLand: Schema.optionalKey(AutomationChoice),
}) {}

/** How host-side git reaches this project's remote (docs/GIT-ACCESS.md). */
export class ProjectGitAuthRequest extends Schema.Class<ProjectGitAuthRequest>(
  "ProjectGitAuthRequest",
)({
  /** `ambient` is refused with `AMBIENT_REMOVED_GUIDANCE`; it decodes so an older client hears why. */
  gitAuthMode: RequestedGitAuthMode,
}) {}

/**
 * The project's own workspace image. Null, what clients before SLNT-1155 sent for "use the
 * default", saves a copy of the organization's starting image as it is now (docs/adr/0025).
 */
export class ProjectWorkspaceImageRequest extends Schema.Class<ProjectWorkspaceImageRequest>(
  "ProjectWorkspaceImageRequest",
)({
  workspaceImage: Schema.NullOr(WorkspaceImage),
}) {}

/** Whether sessions in this project receive the launching user's dotfiles. */
export class ProjectApplyDotfilesRequest extends Schema.Class<ProjectApplyDotfilesRequest>(
  "ProjectApplyDotfilesRequest",
)({
  applyDotfiles: Schema.Boolean,
}) {}

/** Whether a zsh launch writes Mend's default shell profile where no file exists. */
export class ProjectDefaultShellProfileRequest extends Schema.Class<ProjectDefaultShellProfileRequest>(
  "ProjectDefaultShellProfileRequest",
)({
  defaultShellProfile: Schema.Boolean,
}) {}

/** Whether sessions inherit the launching user's skills in addition to project skills. */
export class ProjectInheritUserSkillsRequest extends Schema.Class<ProjectInheritUserSkillsRequest>(
  "ProjectInheritUserSkillsRequest",
)({
  inheritUserSkills: Schema.Boolean,
}) {}

/** How many hot workspaces this project keeps ready for new sessions (0 = none). */
export class ProjectHotSessionsRequest extends Schema.Class<ProjectHotSessionsRequest>(
  "ProjectHotSessionsRequest",
)({
  hotSessions: Schema.Int.pipe(
    Schema.check(
      Schema.makeFilter((value: number) =>
        value >= 0 && value <= 8 ? undefined : "a count between 0 and 8",
      ),
    ),
  ),
}) {}

/** The install command Mend runs for dependency trees; null returns to lockfile detection. */
export class ProjectInstallCommandRequest extends Schema.Class<ProjectInstallCommandRequest>(
  "ProjectInstallCommandRequest",
)({
  installCommand: Schema.NullOr(
    Schema.String.pipe(
      Schema.check(
        Schema.makeFilter((value: string) =>
          value.trim().length > 0 && value.length <= 1000 && !value.includes("\n")
            ? undefined
            : "one non-empty line of at most 1000 characters",
        ),
      ),
    ),
  ),
}) {}

/**
 * "Automatic install": on, Mend runs the install command (the saved one, else the lockfile's)
 * before the agent starts; off, it never runs one for this project.
 */
export class ProjectInstallEnabledRequest extends Schema.Class<ProjectInstallEnabledRequest>(
  "ProjectInstallEnabledRequest",
)({
  installEnabled: Schema.Boolean,
}) {}

/**
 * What a launch would run with no saved command: the command detected from the lockfile at the
 * root of the ref a launch bases on (`origin/<default>` as last fetched, else the local default
 * branch; never fetched for this read), and the file that decided it. `read` false: no tree was
 * read, so nothing is said about the lockfile; a launch detects again from its own base.
 */
export class ProjectInstallDetection extends Schema.Class<ProjectInstallDetection>(
  "ProjectInstallDetection",
)({
  ref: Schema.String,
  read: Schema.Boolean,
  command: Schema.NullOr(Schema.String),
  from: Schema.NullOr(Schema.String),
}) {}

/** Observed pool state for the setup page: counts, plus the latest failure when one exists. */
export class ProjectHotSessionsStatus extends Schema.Class<ProjectHotSessionsStatus>(
  "ProjectHotSessionsStatus",
)({
  hotSessions: Schema.Int,
  ready: Schema.Int,
  warming: Schema.Int,
  failed: Schema.Int,
  error: Schema.NullOr(Schema.String),
}) {}

/** One file in the user's dotfiles snapshot — path relative to `~`, size as a fact. */
export class DotfilesSnapshotFileView extends Schema.Class<DotfilesSnapshotFileView>(
  "DotfilesSnapshotFileView",
)({
  path: Schema.String,
  bytes: Schema.Int,
}) {}

/** The user's current snapshot in the dotfiles store: an exact commit, source machine recorded. */
export class DotfilesSnapshotView extends Schema.Class<DotfilesSnapshotView>(
  "DotfilesSnapshotView",
)({
  sha: Schema.String,
  source: Schema.String,
  committedAt: Timestamp,
  files: Schema.Array(DotfilesSnapshotFileView),
}) {}

/** The current user's dotfiles: repository config + store snapshot. Dotfiles are per-account. */
export class DotfilesView extends Schema.Class<DotfilesView>("DotfilesView")({
  repository: Schema.NullOr(DotfilesRepository),
  snapshot: Schema.NullOr(DotfilesSnapshotView),
  /**
   * "Start my agents after install.sh" (docs/adr/0016, decision 11): where someone else launched
   * the workspace, your agents wait for your dotfiles' `install.sh` instead of starting beside it.
   * Absent from servers before it: off.
   */
  startAgentsAfterInstall: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
  ),
}) {}

/**
 * Files streamed into the user's dotfiles store — contents captured on the machine that HAS
 * them (`mend dotfiles sync`, a web upload), never scanned off the server's own home. `merge`
 * overlays the current snapshot (web add-a-file); replace supersedes it (CLI sync).
 */
export class DotfilesSnapshotRequest extends Schema.Class<DotfilesSnapshotRequest>(
  "DotfilesSnapshotRequest",
)({
  files: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      contentsBase64: Schema.String,
      mode: Schema.optional(Schema.String),
    }),
  ),
  source: Schema.String,
  merge: Schema.Boolean,
}) {}

export class DotfilesRepositoryRequest extends Schema.Class<DotfilesRepositoryRequest>(
  "DotfilesRepositoryRequest",
)({
  repository: Schema.NullOr(DotfilesRepository),
}) {}

/** "Start my agents after install.sh", set for the current account (docs/adr/0016). */
export class DotfilesStartAfterInstallRequest extends Schema.Class<DotfilesStartAfterInstallRequest>(
  "DotfilesStartAfterInstallRequest",
)({
  startAgentsAfterInstall: Schema.Boolean,
}) {}

/**
 * The machine's Mend deploy key — public half only; the private key never
 * leaves the host and never crosses this API. `exists: false` is status, not
 * an error: no key has been generated yet.
 */
export class GitKeyView extends Schema.Class<GitKeyView>("GitKeyView")({
  exists: Schema.Boolean,
  publicKey: Schema.NullOr(Schema.String),
  fingerprint: Schema.NullOr(Schema.String),
}) {}

/**
 * GitHub greeted the Mend key (`ssh -T git@github.com`). A key on a GitHub account names its
 * login; a deploy key names the one repository it is for, and the login is null.
 */
export class GitKeyCheckAccepted extends Schema.Class<GitKeyCheckAccepted>("GitKeyCheckAccepted")({
  state: Schema.Literal("accepted"),
  githubLogin: Schema.NullOr(Schema.String),
  deployKeyRepository: Schema.NullOr(Schema.String),
  /** GitHub's greeting line, as it printed it. */
  observed: Schema.String,
  checkedAt: Timestamp,
}) {}

/** GitHub answered and does not know the key: `Permission denied (publickey)`. */
export class GitKeyCheckRefused extends Schema.Class<GitKeyCheckRefused>("GitKeyCheckRefused")({
  state: Schema.Literal("refused"),
  /** GitHub's refusal line, as it printed it. */
  observed: Schema.String,
  checkedAt: Timestamp,
}) {}

/**
 * No answer about the key: DNS, the network, a changed GitHub host key, a 30-second timeout, or
 * ssh itself failed. Says nothing about whether GitHub knows the key.
 */
export class GitKeyCheckUnreachable extends Schema.Class<GitKeyCheckUnreachable>(
  "GitKeyCheckUnreachable",
)({
  state: Schema.Literal("unreachable"),
  /** The line ssh printed, or the timeout, in its own words. */
  observed: Schema.String,
  checkedAt: Timestamp,
}) {}

/** The account has no Mend key yet; the check never creates one (`POST /keys/git` does). */
export class GitKeyCheckNoKey extends Schema.Class<GitKeyCheckNoKey>("GitKeyCheckNoKey")({
  state: Schema.Literal("no-key"),
  checkedAt: Timestamp,
}) {}

/**
 * Whether GitHub accepts the calling account's Mend key, with no project: GitHub's SSH greeting,
 * asked from the Mend server with that key alone. It observes the key, not any repository's
 * access; a project's own check is `POST /projects/:id/git/check`. Whatever the account's Git
 * access mode, it checks the Mend key: in bridge mode ("your computer's key") it never asks the
 * bridge to sign, and answers `no-key` when the account never made a Mend key. Neither the key
 * nor its path on the server appears in any answer.
 */
export const GitKeyCheck = Schema.Union([
  GitKeyCheckAccepted,
  GitKeyCheckRefused,
  GitKeyCheckUnreachable,
  GitKeyCheckNoKey,
]);
export type GitKeyCheck = typeof GitKeyCheck.Type;

/**
 * The ssh-agent bridge, as observed right now: whether a `mend keys share`
 * is connected and what that machine calls itself. Presence is a fact, not
 * a verdict — git ops for bridge-mode projects need it, and fail readably
 * without it.
 */
export class GitBridgeStatusView extends Schema.Class<GitBridgeStatusView>("GitBridgeStatusView")({
  connected: Schema.Boolean,
  clientName: Schema.NullOr(Schema.String),
  since: Schema.NullOr(Timestamp),
}) {}

/** The user-level git access choice: the mode new projects adopt with. */
export const GitAccessMode = Schema.Literals(["mend-key", "bridge"]);
export type GitAccessMode = typeof GitAccessMode.Type;

/**
 * How the calling user's remotes are reached by default: the mode, their Mend key (public
 * half; exists=false until created), and the bridge's presence. New projects adopt with the
 * mode; the CLI shares the machine's agent only while the mode is bridge.
 */
export class GitAccessView extends Schema.Class<GitAccessView>("GitAccessView")({
  mode: GitAccessMode,
  key: GitKeyView,
  bridge: GitBridgeStatusView,
}) {}

export class SetGitAccessRequest extends Schema.Class<SetGitAccessRequest>("SetGitAccessRequest")({
  mode: GitAccessMode,
}) {}

/**
 * The account's git author (docs/GIT-ACCESS.md, "Git author"): the name and email its workspaces
 * commit as. `source` says whether the account saved it (`setting`) or it is the account's own
 * registration name and email (`account`).
 */
export class GitAuthorView extends Schema.Class<GitAuthorView>("GitAuthorView")({
  name: Schema.String,
  email: Schema.String,
  source: GitAuthorSource,
}) {}

export class SetGitAuthorRequest extends Schema.Class<SetGitAuthorRequest>("SetGitAuthorRequest")({
  name: Schema.String,
  email: Schema.String,
}) {}

export const HostToolSuggestionView = Schema.Struct({
  executable: Schema.String,
  kind: Schema.Literals(["package", "service"]),
  id: Schema.String,
});

export const HostConfigSuggestionView = Schema.Struct({
  label: Schema.String,
  path: Schema.String,
});

export const HostEnvironmentSuggestionsView = Schema.Struct({
  tools: Schema.Array(HostToolSuggestionView),
  configs: Schema.Array(HostConfigSuggestionView),
});

export class WorkspacePackageResolutionView extends Schema.Class<WorkspacePackageResolutionView>(
  "WorkspacePackageResolutionView",
)({
  requested: Schema.String,
  normalized: Schema.String,
  status: Schema.Literals(["resolved", "ambiguous", "unsupported", "not-found", "invalid"]),
  canonicalId: Schema.NullOr(Schema.String),
  supported: Schema.Boolean,
  packageName: Schema.NullOr(Schema.String),
  alternatives: Schema.Array(Schema.String),
}) {}

/**
 * Saving a project override resolves family-mode packages exactly like the settings save;
 * `saved: false` reports the rejections and persists nothing. Custom-mode packages pass through
 * verbatim (the base's own package manager owns them), so they carry no resolutions.
 */
export class ProjectWorkspaceImageSaveResult extends Schema.Class<ProjectWorkspaceImageSaveResult>(
  "ProjectWorkspaceImageSaveResult",
)({
  saved: Schema.Boolean,
  project: Schema.NullOr(Project),
  resolutions: Schema.Array(WorkspacePackageResolutionView),
}) {}

export class WorkspaceEnvironmentSaveResult extends Schema.Class<WorkspaceEnvironmentSaveResult>(
  "WorkspaceEnvironmentSaveResult",
)({
  saved: Schema.Boolean,
  settings: MendSettings,
  resolutions: Schema.Array(WorkspacePackageResolutionView),
}) {}

/**
 * Product settings, one document (the review-automation cascade's root:
 * project `inherit` resolves against these defaults). PUT replaces the whole
 * document — clients edit what GET returned.
 */
