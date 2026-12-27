import {
  ProjectLinkId,
  ProjectId,
  ProjectMountId,
  ProjectRepositoryId,
  ReferenceId,
  SessionId,
  WorktreeId,
  InferenceLogin,
} from "@mend/domain";
import {
  ApiOperation,
  ApiOperationDetail,
  ApiSurface,
  CatalogueQuery,
  CatalogueQueryRow,
  QUERY_OPERATIONS,
} from "@mend/domain/feature-catalogue";
import {
  Charter,
  CharterEdit,
  FeatureMapSnapshot,
  Outline,
  RemovedProject,
  ProjectName,
  ProjectLink,
  Project,
  ProjectEnvironmentVariable,
  ProjectMount,
  Reference,
} from "@mend/domain/workbench";
import { Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";

import { NotFound } from "./accounts.ts";
import { AuthMiddleware, BudgetExceeded } from "./common.ts";
import { RawFileNotFound, RawFileBusy, RawFilePreparing, RawFileTooLarge } from "./file-reads.ts";
import { ProjectContents, projectContentsQuery } from "./project-file-reads.ts";
import {
  ProjectRemovalReport,
  ProjectPurgeReport,
  ProjectNameConflict,
  ProjectRetentionForbidden,
  ProjectRestoreUnavailable,
  PurgeNotConfirmed,
  ProjectPurgeIncomplete,
  RemovedProjectsDisk,
} from "./project-retention.ts";
import { ProjectFileListing, ProjectPullRequests } from "./settings.ts";
import {
  AdoptProject,
  AdoptionProgress,
  CreateProjectByName,
  EnsureScratchProject,
  GitAccessView,
  GitAuthorView,
  GitBridgeStatusView,
  GitKeyCheck,
  GitKeyView,
  SetGitAccessRequest,
  SetGitAuthorRequest,
  ProjectApplyDotfilesRequest,
  ProjectDefaultShellProfileRequest,
  ProjectAutomationRequest,
  ProjectDetail,
  ProjectVisibilityRequest,
  ProjectGitAuthRequest,
  ProjectHotSessionsRequest,
  ProjectInstallCommandRequest,
  ProjectInstallDetection,
  ProjectInstallEnabledRequest,
  ProjectInheritUserSkillsRequest,
  ProjectHotSessionsStatus,
  ProjectWorkspaceImageRequest,
  ProjectWorkspaceImageSaveResult,
  RemovalInProgress,
  RemovalRefused,
  SettingsFailure,
  StoreFailure,
} from "./workbench-views.ts";

/** A repository a project has beside its first, which the project itself answers for. */
export const LaterRepository = Schema.Struct({
  id: ProjectRepositoryId,
  name: Schema.String,
  originUrl: Schema.NullOr(Schema.String),
  defaultBranch: Schema.String,
});

/** A project in the list of them, with what finds it from a checkout of any of its repositories. */
export class ListedProject extends Project.extend<ListedProject>("ListedProject")({
  /** Absent for a project of one repository. */
  laterRepositories: Schema.optional(Schema.Array(LaterRepository)),
}) {}

/** One branch a session can base on — origin's view merged with local-only heads. */
export class ProjectBranch extends Schema.Class<ProjectBranch>("ProjectBranch")({
  /** Short branch name (`main`, `yiannisp/refactor`) — never a session branch. */
  name: Schema.String,
  sha: Schema.String,
  /** Committer date of the tip, ISO 8601. */
  committedAt: Schema.String,
  isDefault: Schema.Boolean,
}) {}

const GitAccessObservation = Schema.Struct({
  state: Schema.Literals(["ok", "failed"]),
  method: Schema.Literals(["ls-remote", "push-dry-run"]),
  detail: Schema.String,
});

/** Read and dry-run observations do not publish a ref or test server hooks. */
export class ProjectGitCheck extends Schema.Class<ProjectGitCheck>("ProjectGitCheck")({
  read: GitAccessObservation,
  push: GitAccessObservation,
  observedAt: Schema.String,
}) {}

const question = Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(2000));
const answerText = Schema.String.check(Schema.isPattern(/\S/), Schema.isMaxLength(2400));
const citedAnswer = Schema.Struct({
  text: answerText,
  sources: Schema.Array(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(8),
  ),
});
export const FeatureUpdateRequest = Schema.Struct({
  feature: Schema.String.check(Schema.isUUID()),
  revision: Schema.Int,
  provider: InferenceLogin,
  question: Schema.NullOr(question),
  previousUpdate: Schema.NullOr(answerText),
  history: Schema.Array(Schema.Struct({ question, answer: answerText })).check(
    Schema.isMaxLength(6),
  ),
  records: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(900))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(48),
  ),
});
export type FeatureUpdateRequest = typeof FeatureUpdateRequest.Type;
export const FeatureUpdateAnswer = Schema.Struct({
  update: citedAnswer,
  reply: Schema.NullOr(citedAnswer),
});
export type FeatureUpdateAnswer = typeof FeatureUpdateAnswer.Type;

/** The text an API document is exported as; JSON unless asked otherwise. */
export const OpenApiFormat = Schema.Literals(["json", "yaml"]);
export type OpenApiFormat = typeof OpenApiFormat.Type;

/** One API operation, what its spec says about it, and the queries that run under it. */
export const FeatureMapOperation = Schema.Struct({
  surface: Schema.Struct({
    id: ApiSurface.fields.id,
    name: ApiSurface.fields.name,
    kind: ApiSurface.fields.kind,
    source: ApiSurface.fields.source,
    mode: ApiSurface.fields.mode,
    commit: ApiSurface.fields.commit,
    commits: ApiSurface.fields.commits,
  }),
  operation: ApiOperation,
  detail: ApiOperationDetail,
  queries: Schema.Array(CatalogueQueryRow),
});
export type FeatureMapOperation = typeof FeatureMapOperation.Type;

/** One query, and the API operations it runs under. */
export const FeatureMapQuery = Schema.Struct({
  query: CatalogueQuery,
  operations: Schema.Array(ApiOperation),
});
export type FeatureMapQuery = typeof FeatureMapQuery.Type;

/** The API operations and queries of one feature. */
export const FeatureCatalogue = Schema.Struct({
  operations: Schema.Array(ApiOperation),
  queries: Schema.Array(CatalogueQueryRow),
});
export type FeatureCatalogue = typeof FeatureCatalogue.Type;

/** Each given value narrows the queries; `text` matches a name, file or table. */
export const featureMapQueryFilter = {
  text: Schema.optionalKey(Schema.String),
  engine: Schema.optionalKey(Schema.String),
  layer: Schema.optionalKey(Schema.String),
  operation: Schema.optionalKey(Schema.Literals(QUERY_OPERATIONS)),
  table: Schema.optionalKey(Schema.String),
  feature: Schema.optionalKey(Schema.String),
};

/** Lightweight change summary carried in the sidebar's batched feature-map summary. */
export const FeatureMapChangeSummary = Schema.Struct({
  id: Schema.String,
  shortId: Schema.String,
  title: Schema.String,
  featureId: Schema.NullOr(Schema.String),
  featureName: Schema.NullOr(Schema.String),
  worktree: Schema.NullOr(Schema.String),
  sessionIds: Schema.Array(Schema.String),
  running: Schema.Boolean,
  checkVerdict: Schema.NullOr(Schema.Literals(["Passed", "Failed", "Incomplete"])),
  updatedAt: Schema.Int,
});
export type FeatureMapChangeSummary = typeof FeatureMapChangeSummary.Type;

/**
 * One project's feature map at a glance: its feature count, open bugs, whether a map is being
 * generated, and its active and recorded changes (the inbox's map rows, the Projects page's
 * Feature map column, the project picker on the map).
 */
export const ProjectFeatureMapSummary = Schema.Struct({
  projectId: ProjectId,
  projectName: Schema.String,
  featureCount: Schema.Int,
  openBugs: Schema.Int,
  generating: Schema.Boolean,
  changes: Schema.Array(FeatureMapChangeSummary),
});
export type ProjectFeatureMapSummary = typeof ProjectFeatureMapSummary.Type;

export const projectsGroup = HttpApiGroup.make("projects")
  .add(
    HttpApiEndpoint.post("checkGitAccess", "/projects/:id/git/check", {
      params: { id: ProjectId },
      success: ProjectGitCheck,
      error: [NotFound, StoreFailure, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.get("removedDisk", "/removed-projects/disk", {
      success: RemovedProjectsDisk,
    }),
  )
  .add(
    HttpApiEndpoint.get("removed", "/removed-projects", { success: Schema.Array(RemovedProject) }),
  )
  .add(
    HttpApiEndpoint.post("restore", "/removed-projects/:id/restore", {
      params: { id: ProjectId },
      payload: Schema.Struct({ name: Schema.optionalKey(ProjectName) }),
      success: Project,
      error: [NotFound, ProjectRetentionForbidden, ProjectRestoreUnavailable, ProjectNameConflict],
    }),
  )
  .add(
    HttpApiEndpoint.post("purge", "/removed-projects/:id/purge", {
      params: { id: ProjectId },
      payload: Schema.Struct({ confirm: Schema.String }),
      success: ProjectPurgeReport,
      error: [
        NotFound,
        ProjectRetentionForbidden,
        PurgeNotConfirmed,
        ProjectPurgeIncomplete,
        RemovalRefused,
      ],
    }),
  )
  .add(HttpApiEndpoint.get("list", "/projects", { success: Schema.Array(ListedProject) }))
  .add(
    HttpApiEndpoint.get("featureMapSummary", "/feature-maps/summary", {
      success: Schema.Array(ProjectFeatureMapSummary),
    }),
  )
  .add(
    HttpApiEndpoint.post("adopt", "/projects", {
      payload: AdoptProject,
      success: Project,
      error: StoreFailure,
    }),
  )
  .add(
    // How far the caller's own adoption under this key got; another account's reads as missing.
    HttpApiEndpoint.get("adoption", "/adoptions/:id", {
      params: { id: Schema.String },
      success: AdoptionProgress,
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.post("createNew", "/projects/new", {
      payload: CreateProjectByName,
      success: Project,
      error: StoreFailure,
    }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" }),
  )
  .add(
    HttpApiEndpoint.post("ensureScratch", "/projects/scratch", {
      payload: EnsureScratchProject,
      success: Project,
      error: StoreFailure,
    }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" }),
  )
  .add(
    // Settled sessions without a captured transcript are left out unless asked for.
    // ProjectDetail reports how many this response omitted, so the capture gap stays visible.
    HttpApiEndpoint.get("detail", "/projects/:id", {
      params: { id: ProjectId },
      query: { deadEnds: Schema.optional(Schema.Literals(["include"])) },
      success: ProjectDetail,
      error: NotFound,
    }),
  )
  .add(
    // Removal deletes every row under the project and removes the store copy. It never stops
    // anything: while any session, anyone's, is live or saving, or any change is not on origin
    // (decisions Q1, Q2), it is refused with every blocker at once, and there is no force.
    // `leftover` reports a path that would not delete (container-uid files).
    HttpApiEndpoint.delete("remove", "/projects/:id", {
      params: { id: ProjectId },
      success: ProjectRemovalReport,
      error: [NotFound, RemovalRefused, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.post("rename", "/projects/:id/name", {
      params: { id: ProjectId },
      payload: Schema.Struct({ name: Schema.String }),
      success: Project,
      error: [NotFound, StoreFailure, RemovalInProgress],
    }),
  )
  .add(
    // Owners only (docs/adr/0003); anyone else gets the same 404 as a missing project.
    HttpApiEndpoint.put("visibility", "/projects/:id/visibility", {
      params: { id: ProjectId },
      payload: ProjectVisibilityRequest,
      success: Project,
      error: [NotFound, StoreFailure, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.put("automation", "/projects/:id/automation", {
      params: { id: ProjectId },
      payload: ProjectAutomationRequest,
      success: Project,
      error: [NotFound, RemovalInProgress],
    }),
  )
  .add(
    // Switching to mend-key generates the machine key if missing, so the
    // response is immediately followed by a public key the UI can show.
    HttpApiEndpoint.put("gitAuth", "/projects/:id/git-auth", {
      params: { id: ProjectId },
      payload: ProjectGitAuthRequest,
      success: Project,
      error: [NotFound, StoreFailure, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.put("workspaceImage", "/projects/:id/workspace-image", {
      params: { id: ProjectId },
      payload: ProjectWorkspaceImageRequest,
      success: ProjectWorkspaceImageSaveResult,
      error: [NotFound, SettingsFailure, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.put("applyDotfiles", "/projects/:id/apply-dotfiles", {
      params: { id: ProjectId },
      payload: ProjectApplyDotfilesRequest,
      success: Project,
      error: [NotFound, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.put("defaultShellProfile", "/projects/:id/default-shell-profile", {
      params: { id: ProjectId },
      payload: ProjectDefaultShellProfileRequest,
      success: Project,
      error: [NotFound, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.put(
      "newWorktreesUseProjectResources",
      "/projects/:id/new-worktrees-use-project-resources",
      {
        params: { id: ProjectId },
        payload: Schema.Struct({ newWorktreesUseProjectResources: Schema.Boolean }),
        success: Project,
        error: [NotFound, RemovalInProgress],
      },
    ),
  )
  .add(
    HttpApiEndpoint.put("inheritUserSkills", "/projects/:id/inherit-user-skills", {
      params: { id: ProjectId },
      payload: ProjectInheritUserSkillsRequest,
      success: Project,
      error: [NotFound, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.put("hotSessions", "/projects/:id/hot-sessions", {
      params: { id: ProjectId },
      payload: ProjectHotSessionsRequest,
      success: Project,
      error: [NotFound, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.put("installCommand", "/projects/:id/install-command", {
      params: { id: ProjectId },
      payload: ProjectInstallCommandRequest,
      success: Project,
      error: [NotFound, RemovalInProgress],
    }),
  )
  .add(
    // What a launch would detect from the default branch's lockfile, for the setup page.
    HttpApiEndpoint.get("installDetection", "/projects/:id/install-detection", {
      params: { id: ProjectId },
      success: ProjectInstallDetection,
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.put("installEnabled", "/projects/:id/install-enabled", {
      params: { id: ProjectId },
      payload: ProjectInstallEnabledRequest,
      success: Project,
      error: [NotFound, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.get("hotSessionsStatus", "/projects/:id/hot-sessions", {
      params: { id: ProjectId },
      success: ProjectHotSessionsStatus,
      error: NotFound,
    }),
  )
  .add(
    // What the store holds right now — no fetch. The composer's branch picker reads this.
    HttpApiEndpoint.get("branches", "/projects/:id/branches", {
      params: { id: ProjectId },
      success: Schema.Array(ProjectBranch),
      error: [NotFound, StoreFailure],
    }),
  )
  .add(
    // Fetch every origin branch into the store (heads + remote-tracking, never pruned),
    // then answer with the refreshed listing — one call serves "refresh" buttons everywhere.
    HttpApiEndpoint.post("refresh", "/projects/:id/refresh", {
      params: { id: ProjectId },
      success: Schema.Array(ProjectBranch),
      error: [NotFound, StoreFailure, RemovalInProgress],
    }),
  )
  .add(
    // `?worktree=` roots the listing at that worktree; `?session=` resolves
    // through the session's worktree (pre-worktree clients); `worktree` wins
    // when both are sent. Absent both, the default branch's tree in the bare
    // store. Ids from another project answer 404.
    HttpApiEndpoint.get("files", "/projects/:id/files", {
      params: { id: ProjectId },
      query: {
        session: Schema.optional(SessionId),
        worktree: Schema.optional(WorktreeId),
        after: Schema.optional(Schema.String),
      },
      success: ProjectFileListing,
      error: [NotFound, StoreFailure],
    }),
  )
  .add(
    // Never errors on GitHub's behalf: a missing origin, a non-GitHub origin,
    // an absent or signed-out gh, and a rate limit are all answered as state.
    HttpApiEndpoint.get("pullRequests", "/projects/:id/pull-requests", {
      params: { id: ProjectId },
      success: ProjectPullRequests,
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.get("featureFile", "/projects/:id/feature-map/files/:file", {
      params: { id: ProjectId, file: Schema.String.check(Schema.isUUID()) },
      success: Schema.Struct({ data: Schema.NullOr(Schema.String) }),
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.get("featureMap", "/projects/:id/feature-map", {
      params: { id: ProjectId },
      success: FeatureMapSnapshot,
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.post("featureUpdate", "/projects/:id/feature-map/update", {
      params: { id: ProjectId },
      payload: FeatureUpdateRequest,
      success: Schema.Struct({
        answer: Schema.NullOr(FeatureUpdateAnswer),
        failure: Schema.NullOr(Schema.Literals(["changed", "unavailable"])),
      }),
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.get("featureMapCharter", "/projects/:id/feature-map/charter", {
      params: { id: ProjectId },
      success: Schema.Struct({ charter: Schema.NullOr(Charter) }),
      error: NotFound,
    }),
  )
  .add(
    // Null when the map has no charter yet: only an interview settles the first one.
    HttpApiEndpoint.put("editFeatureMapCharter", "/projects/:id/feature-map/charter", {
      params: { id: ProjectId },
      payload: CharterEdit,
      success: Schema.Struct({ charter: Schema.NullOr(Charter) }),
      error: NotFound,
    }),
  )
  .add(
    // The outline while it waits for a person. Accepting it is answering its request, as for any
    // question the agent asks. False when it no longer waits: mapping started, or was called off.
    HttpApiEndpoint.put("editFeatureMapOutline", "/projects/:id/feature-map/outline", {
      params: { id: ProjectId },
      payload: Outline,
      success: Schema.Struct({ saved: Schema.Boolean }),
      error: NotFound,
    }),
  )
  .add(
    // Every API surface with its operations. The documents themselves are read one operation at a
    // time, or exported whole.
    HttpApiEndpoint.get("featureMapApis", "/projects/:id/feature-map/apis", {
      params: { id: ProjectId },
      success: Schema.Array(ApiSurface),
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.get("featureMapOperation", "/projects/:id/feature-map/apis/:operation", {
      params: { id: ProjectId, operation: Schema.String },
      success: FeatureMapOperation,
      error: NotFound,
    }),
  )
  .add(
    // The surfaces as one OpenAPI 3.1 document. Not found when nothing is catalogued.
    HttpApiEndpoint.get("exportFeatureMapApis", "/projects/:id/feature-map/openapi", {
      params: { id: ProjectId },
      query: { format: Schema.optionalKey(OpenApiFormat) },
      success: Schema.String.pipe(HttpApiSchema.asText({ contentType: "text/plain" })),
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.get("featureMapQueries", "/projects/:id/feature-map/queries", {
      params: { id: ProjectId },
      query: featureMapQueryFilter,
      success: Schema.Array(CatalogueQueryRow),
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.get("featureMapQuery", "/projects/:id/feature-map/queries/:query", {
      params: { id: ProjectId, query: Schema.String },
      success: FeatureMapQuery,
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.get(
      "featureCatalogue",
      "/projects/:id/feature-map/features/:feature/catalogue",
      {
        params: { id: ProjectId, feature: Schema.String },
        success: FeatureCatalogue,
        error: NotFound,
      },
    ),
  )
  .add(
    HttpApiEndpoint.put("saveFeatureMap", "/projects/:id/feature-map", {
      params: { id: ProjectId },
      payload: FeatureMapSnapshot,
      success: Schema.Struct({ revision: Schema.NullOr(Schema.Int) }),
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.get("contents", "/projects/:id/contents", {
      params: { id: ProjectId },
      query: projectContentsQuery,
      success: ProjectContents,
      error: [NotFound, StoreFailure],
    }),
  )
  .add(
    HttpApiEndpoint.get("raw", "/projects/:id/raw", {
      params: { id: ProjectId },
      query: { path: Schema.String, within: Schema.optional(Schema.String) },
      success: HttpApiSchema.StreamUint8Array(),
      error: [
        NotFound,
        RawFileNotFound,
        RawFileBusy,
        RawFilePreparing,
        RawFileTooLarge,
        BudgetExceeded,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.head("rawHead", "/projects/:id/raw", {
      params: { id: ProjectId },
      query: { path: Schema.String, within: Schema.optional(Schema.String) },
      success: HttpApiSchema.Empty(200),
      error: [
        NotFound,
        RawFileNotFound,
        RawFileBusy,
        RawFilePreparing,
        RawFileTooLarge,
        BudgetExceeded,
      ],
    }),
  )
  .middleware(AuthMiddleware);

/**
 * The calling user's Mend git key (docs/GIT-ACCESS.md): GET reads; POST
 * generates on first use ("mend keys init"). One key per user, held on the
 * server. `/me/git-access` is the user's default: which of their key or
 * their own machine (bridge) signs.
 */
export const gitKeysGroup = HttpApiGroup.make("gitKeys")
  .add(HttpApiEndpoint.get("show", "/keys/git", { success: GitKeyView }))
  .add(HttpApiEndpoint.post("init", "/keys/git", { success: GitKeyView, error: StoreFailure }))
  // Asks GitHub whether it accepts the caller's Mend key; no project needed (see GitKeyCheck).
  .add(HttpApiEndpoint.post("check", "/keys/git/check", { success: GitKeyCheck }))
  .add(HttpApiEndpoint.get("bridgeStatus", "/keys/bridge", { success: GitBridgeStatusView }))
  .add(HttpApiEndpoint.get("access", "/me/git-access", { success: GitAccessView }))
  .add(
    HttpApiEndpoint.put("setAccess", "/me/git-access", {
      payload: SetGitAccessRequest,
      success: GitAccessView,
      error: StoreFailure,
    }),
  )
  // The name and email this account's workspaces commit as; DELETE returns it to the account's
  // registration name and email (docs/GIT-ACCESS.md, "Git author").
  .add(HttpApiEndpoint.get("author", "/me/git-author", { success: GitAuthorView }))
  .add(
    HttpApiEndpoint.put("setAuthor", "/me/git-author", {
      payload: SetGitAuthorRequest,
      success: GitAuthorView,
      error: SettingsFailure,
    }),
  )
  .add(HttpApiEndpoint.delete("clearAuthor", "/me/git-author", { success: GitAuthorView }))
  .middleware(AuthMiddleware);

/** Add a reference: clone `source` shallow into the store, pinned to `ref` when given. */
export class AddReference extends Schema.Class<AddReference>("AddReference")({
  name: Schema.String,
  source: Schema.String,
  /** Branch or tag to hold the clone at; null = the remote's default branch. */
  ref: Schema.NullOr(Schema.String),
}) {}

/** The project's selection, replaced as a set — what its sessions will mount. */
export class ProjectReferenceSelection extends Schema.Class<ProjectReferenceSelection>(
  "ProjectReferenceSelection",
)({
  referenceIds: Schema.Array(ReferenceId),
}) {}

/**
 * References (plan §17, decided 2026-08-01): a global list of read-only
 * dependency clones, selected per project, mounted at `/workspace/ref/<name>`.
 */
export const referencesGroup = HttpApiGroup.make("references")
  .add(HttpApiEndpoint.get("list", "/references", { success: Schema.Array(Reference) }))
  .add(
    HttpApiEndpoint.post("add", "/references", {
      payload: AddReference,
      success: Reference,
      error: [StoreFailure, NotFound],
    }),
  )
  .add(
    HttpApiEndpoint.delete("remove", "/references/:id", {
      params: { id: ReferenceId },
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.post("refresh", "/references/:id/refresh", {
      params: { id: ReferenceId },
      success: Reference,
      error: [NotFound, StoreFailure],
    }),
  )
  .add(
    HttpApiEndpoint.get("forProject", "/projects/:id/references", {
      params: { id: ProjectId },
      success: Schema.Array(Reference),
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.put("selectForProject", "/projects/:id/references", {
      params: { id: ProjectId },
      payload: ProjectReferenceSelection,
      success: Schema.Array(Reference),
      error: [NotFound, RemovalInProgress],
    }),
  )
  .middleware(AuthMiddleware);

/**
 * Link another adopted project (ADR-0001): its named worktree is bound read-write at
 * `/workspace/repos/<name>` in this project's sessions. A null worktree name picks — creating it
 * if needed — the linked project's worktree named after its default branch.
 */
export class AddProjectLink extends Schema.Class<AddProjectLink>("AddProjectLink")({
  linkedProjectId: ProjectId,
  name: Schema.String,
  worktreeName: Schema.NullOr(Schema.String),
}) {}

export const projectLinksGroup = HttpApiGroup.make("projectLinks")
  .add(
    HttpApiEndpoint.get("list", "/projects/:id/links", {
      params: { id: ProjectId },
      success: Schema.Array(ProjectLink),
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.post("add", "/projects/:id/links", {
      params: { id: ProjectId },
      payload: AddProjectLink,
      success: ProjectLink,
      error: [NotFound, StoreFailure, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.delete("remove", "/projects/:id/links/:linkId", {
      params: { id: ProjectId, linkId: ProjectLinkId },
      error: [NotFound, RemovalInProgress],
    }),
  )
  .middleware(AuthMiddleware);

/** Declare a host folder the project's sessions can see; read-only unless chosen otherwise. */
export class AddProjectMount extends Schema.Class<AddProjectMount>("AddProjectMount")({
  name: Schema.String,
  hostPath: Schema.String,
  readOnly: Schema.Boolean,
}) {}

/**
 * Per-project extra mounts (plan §17, decided 2026-08-01): host folders
 * mounted at `/workspace/home/<name>` in the project's sessions. The review
 * scope is unchanged — mounts widen what the agent can see, never what Mend
 * reviews.
 */
export const projectMountsGroup = HttpApiGroup.make("projectMounts")
  .add(
    HttpApiEndpoint.get("list", "/projects/:id/mounts", {
      params: { id: ProjectId },
      success: Schema.Array(ProjectMount),
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.post("add", "/projects/:id/mounts", {
      params: { id: ProjectId },
      payload: AddProjectMount,
      success: ProjectMount,
      error: [NotFound, StoreFailure, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.delete("remove", "/projects/:id/mounts/:mountId", {
      params: { id: ProjectId, mountId: ProjectMountId },
      error: [NotFound, RemovalInProgress],
    }),
  )
  .middleware(AuthMiddleware);

/** One name/value to create; ordinary configuration only — stored and returned as plaintext. */
export class ProjectEnvironmentVariableRequest extends Schema.Class<ProjectEnvironmentVariableRequest>(
  "ProjectEnvironmentVariableRequest",
)({
  name: Schema.String,
  /** Empty string is a valid value ("set to empty"). */
  value: Schema.String,
}) {}

/** Atomic edit/rename of one stable ID; requires the last-seen integer row revision. */
export class ProjectEnvironmentVariableUpdateRequest extends Schema.Class<ProjectEnvironmentVariableUpdateRequest>(
  "ProjectEnvironmentVariableUpdateRequest",
)({
  name: Schema.String,
  value: Schema.String,
  expectedRevision: Schema.Int,
}) {}

export class ProjectEnvironmentVariableRemoveRequest extends Schema.Class<ProjectEnvironmentVariableRemoveRequest>(
  "ProjectEnvironmentVariableRemoveRequest",
)({
  expectedRevision: Schema.Int,
}) {}

/** A mutation's result: the touched variable (absent after delete) + new aggregate revision. */
export class ProjectEnvironmentMutationResult extends Schema.Class<ProjectEnvironmentMutationResult>(
  "ProjectEnvironmentMutationResult",
)({
  variable: Schema.NullOr(ProjectEnvironmentVariable),
  revision: Schema.Int,
}) {}

/**
 * A refused environment write: which field broke which rule, with the same wording the UI shows.
 * Duplicates and per-project limits arrive as issues too (`duplicate-name`, `entry-count`,
 * `total-size`, with `field: null` for the aggregate ones). Values never appear.
 */
export class EnvironmentRejected extends Schema.TaggedError<EnvironmentRejected>()(
  "EnvironmentRejected",
  {
    issues: Schema.Array(
      Schema.Struct({
        field: Schema.NullOr(Schema.Literals(["name", "value"])),
        rule: Schema.String,
        message: Schema.String,
      }),
    ),
  },
  { httpApiStatus: 422 },
) {}

/** The row moved since the caller read it. The browser keeps its draft; nothing was written. */
export class EnvironmentStaleWrite extends Schema.TaggedError<EnvironmentStaleWrite>()(
  "EnvironmentStaleWrite",
  {
    variableId: Schema.String,
    currentRevision: Schema.Int,
  },
  { httpApiStatus: 409 },
) {}

/**
 * Load a `.env` into the project store (`mend env load`, the "Load a .env" panel): the raw file
 * text, parsed and routed SERVER-SIDE. Each entry goes by NAME to Configuration or Secrets — or
 * everything acceptable to Secrets with `allSecret`, or the listed `secretNames` — create-or-
 * replace by name; the file is the intent. Values cross this request only; the response never
 * carries one.
 */
export class EnvironmentLoadRequest extends Schema.Class<EnvironmentLoadRequest>(
  "EnvironmentLoadRequest",
)({
  contents: Schema.String,
  allSecret: Schema.Boolean,
  secretNames: Schema.Array(Schema.String),
}) {}

export class EnvironmentLoadedEntry extends Schema.Class<EnvironmentLoadedEntry>(
  "EnvironmentLoadedEntry",
)({
  name: Schema.String,
  lane: Schema.Literals(["configuration", "secret"]),
  /** `moved` = it also left the other lane (a name lives in exactly one). */
  action: Schema.Literals(["created", "updated", "moved"]),
}) {}

export class EnvironmentRejectedEntry extends Schema.Class<EnvironmentRejectedEntry>(
  "EnvironmentRejectedEntry",
)({
  name: Schema.String,
  reason: Schema.String,
}) {}

/** The per-name report: what landed where, and what was refused and why. Never a value. */
export class EnvironmentLoadReport extends Schema.Class<EnvironmentLoadReport>(
  "EnvironmentLoadReport",
)({
  loaded: Schema.Array(EnvironmentLoadedEntry),
  rejected: Schema.Array(EnvironmentRejectedEntry),
  /** Line numbers the parser could not read as `NAME=value`; nothing on them was stored. */
  malformedLines: Schema.Array(Schema.Int),
  environmentRevision: Schema.Int,
  secretRevision: Schema.Int,
}) {}

/**
 * Project environment variables (the project-environment plan in git history): project-owned,
 * explicitly NON-SECRET configuration inherited by every process in the project's future
 * workspaces. Values ride only this group — project detail, session detail, and events carry
 * pointers or names, never values. Changes apply to new workspace launches (including
 * settled-session resume); a running workspace keeps what it started with.
 */
