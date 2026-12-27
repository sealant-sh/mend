import {
  CheckpointId,
  ProjectClusterBindingId,
  ProjectEnvironmentVariableId,
  ProjectId,
  ProjectSecretId,
  ReviewCommentId,
  ReviewSliceId,
  Timestamp,
} from "@mend/domain";
import { BrokeredSecretBinding, CheckpointRestore, TurnSelection } from "@mend/domain/workbench";
import {
  AgentLaunchMode,
  CLUSTER_BINDING_KINDS,
  EFFORT_LEVELS,
  PERMISSION_MODES,
  SPEED_MODES,
  ChangeLanding,
  RepositoryLandings,
  Checkpoint,
  ComputePlacementTarget,
  DiffDigest,
  HarnessLayout,
  LaunchAdmissionRule,
  ProjectClusterBinding,
  ProjectEnvironmentSnapshot,
  ProjectSecret,
  ProjectSecretsSnapshot,
  ServiceBrowserScheme,
  ServiceRecipe,
  PreReleaseMemory,
  Session,
  SessionPurpose,
  SessionProcess,
  SessionRepository,
  WorktreeName,
} from "@mend/domain/workbench";
import { Change as SessionChange } from "@mend/domain/workbench";
import { Effect, Schema, SchemaTransformation } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

import { AccessPolicyOwnersOnly, AccessPolicyRejected } from "./access-policies.ts";
import { NotFound } from "./accounts.ts";
import { AuthMiddleware } from "./common.ts";
import {
  ProjectEnvironmentMutationResult,
  ProjectEnvironmentVariableRequest,
  ProjectEnvironmentVariableUpdateRequest,
  ProjectEnvironmentVariableRemoveRequest,
} from "./projects.ts";
import {
  EnvironmentLoadReport,
  EnvironmentLoadRequest,
  EnvironmentRejected,
  EnvironmentStaleWrite,
} from "./projects.ts";
import { RemovalInProgress, StoreFailure } from "./workbench-views.ts";

export const projectEnvironmentGroup = HttpApiGroup.make("projectEnvironment")
  .add(
    HttpApiEndpoint.get("get", "/projects/:id/environment", {
      params: { id: ProjectId },
      success: ProjectEnvironmentSnapshot,
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.post("create", "/projects/:id/environment/variables", {
      params: { id: ProjectId },
      payload: ProjectEnvironmentVariableRequest,
      success: ProjectEnvironmentMutationResult,
      // An ARRAY, not Schema.Union: the union collapses per-member httpApiStatus to 500.
      error: [NotFound, EnvironmentRejected, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.put("update", "/projects/:id/environment/variables/:variableId", {
      params: { id: ProjectId, variableId: ProjectEnvironmentVariableId },
      payload: ProjectEnvironmentVariableUpdateRequest,
      success: ProjectEnvironmentMutationResult,
      error: [NotFound, EnvironmentRejected, EnvironmentStaleWrite, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.delete("remove", "/projects/:id/environment/variables/:variableId", {
      params: { id: ProjectId, variableId: ProjectEnvironmentVariableId },
      payload: ProjectEnvironmentVariableRemoveRequest,
      success: ProjectEnvironmentMutationResult,
      error: [NotFound, EnvironmentStaleWrite, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.post("load", "/projects/:id/environment/load", {
      params: { id: ProjectId },
      payload: EnvironmentLoadRequest,
      success: EnvironmentLoadReport,
      error: [NotFound, RemovalInProgress],
    }),
  )
  .middleware(AuthMiddleware);

/**
 * How a secret reaches the workspace from now on. `direct`: its value goes into the workspace's
 * environment at launch. `brokered`: the workspace holds a placeholder, and its egress proxy puts
 * the value into `binding.headerName` on HTTPS requests to `binding.bindHosts` only.
 */
export const ProjectSecretDeliveryChoice = Schema.Union([
  Schema.Struct({ mode: Schema.Literal("direct") }),
  Schema.Struct({ mode: Schema.Literal("brokered"), binding: BrokeredSecretBinding }),
]);
export type ProjectSecretDeliveryChoice = typeof ProjectSecretDeliveryChoice.Type;

/**
 * Create a secret: the value is sealed at rest and never returned by any response. `delivery`
 * makes it Brokered in the same write, so it never reaches a workspace as Direct first; omitted,
 * it is Direct.
 */
export class ProjectSecretRequest extends Schema.Class<ProjectSecretRequest>(
  "ProjectSecretRequest",
)({
  name: Schema.String,
  value: Schema.String,
  delivery: Schema.optional(ProjectSecretDeliveryChoice),
}) {}

/**
 * Replace a secret's value and/or rename it. `value: null` keeps the stored value (pure rename);
 * a string replaces it. Requires the last-seen row revision.
 */
export class ProjectSecretUpdateRequest extends Schema.Class<ProjectSecretUpdateRequest>(
  "ProjectSecretUpdateRequest",
)({
  name: Schema.String,
  value: Schema.NullOr(Schema.String),
  expectedRevision: Schema.Int,
}) {}

export class ProjectSecretRemoveRequest extends Schema.Class<ProjectSecretRemoveRequest>(
  "ProjectSecretRemoveRequest",
)({
  expectedRevision: Schema.Int,
}) {}

export class ProjectSecretDeliveryRequest extends Schema.Class<ProjectSecretDeliveryRequest>(
  "ProjectSecretDeliveryRequest",
)({
  delivery: ProjectSecretDeliveryChoice,
  /** The secret's row revision the caller read. */
  expectedRevision: Schema.Int,
}) {}

/** A secret mutation's result: the touched row (name/revision only) + new aggregate revision. */
export class ProjectSecretMutationResult extends Schema.Class<ProjectSecretMutationResult>(
  "ProjectSecretMutationResult",
)({
  secret: Schema.NullOr(ProjectSecret),
  revision: Schema.Int,
}) {}

/**
 * Project SECRETS (the project-environment plan in git history, "Scope expansion"): the encrypted,
 * write-only half of the project env store. Responses carry names and revisions only — a value
 * that has been written can never be read back through this API. At launch the current set goes
 * to Sealant's transient secret channel, which keeps it out of the blueprint, container env, and
 * captured output. Same lifecycle as Configuration: new workspace launches only.
 */
export const projectSecretsGroup = HttpApiGroup.make("projectSecrets")
  .add(
    HttpApiEndpoint.get("get", "/projects/:id/secrets", {
      params: { id: ProjectId },
      success: ProjectSecretsSnapshot,
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.post("create", "/projects/:id/secrets", {
      params: { id: ProjectId },
      payload: ProjectSecretRequest,
      success: ProjectSecretMutationResult,
      error: [NotFound, EnvironmentRejected, RemovalInProgress, AccessPolicyRejected],
    }),
  )
  .add(
    HttpApiEndpoint.put("update", "/projects/:id/secrets/:secretId", {
      params: { id: ProjectId, secretId: ProjectSecretId },
      payload: ProjectSecretUpdateRequest,
      success: ProjectSecretMutationResult,
      error: [NotFound, EnvironmentRejected, EnvironmentStaleWrite, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.delete("remove", "/projects/:id/secrets/:secretId", {
      params: { id: ProjectId, secretId: ProjectSecretId },
      payload: ProjectSecretRemoveRequest,
      success: ProjectSecretMutationResult,
      error: [NotFound, EnvironmentStaleWrite, RemovalInProgress],
    }),
  )
  .add(
    // Whoever manages the project. Making a secret Brokered is audited as
    // `project.secret_brokered`; turning a Brokered one back to Direct takes an Organization Owner
    // and is audited as `project.secret_unbrokered`. The answer shows the binding and the
    // placeholder, never the value.
    HttpApiEndpoint.put("setDelivery", "/projects/:id/secrets/:secretId/delivery", {
      params: { id: ProjectId, secretId: ProjectSecretId },
      payload: ProjectSecretDeliveryRequest,
      success: ProjectSecretMutationResult,
      error: [
        NotFound,
        AccessPolicyRejected,
        AccessPolicyOwnersOnly,
        EnvironmentStaleWrite,
        RemovalInProgress,
      ],
    }),
  )
  .middleware(AuthMiddleware);

/** 422: the object name failed the DNS-1123 grammar, or the binding set is full. */
export class ClusterBindingRejected extends Schema.TaggedError<ClusterBindingRejected>()(
  "ClusterBindingRejected",
  { message: Schema.String },
  { httpApiStatus: 422 },
) {}

/** 409: this (kind, objectName) pair is already bound on the project. */
export class ClusterBindingDuplicate extends Schema.TaggedError<ClusterBindingDuplicate>()(
  "ClusterBindingDuplicate",
  { kind: Schema.String, objectName: Schema.String },
  { httpApiStatus: 409 },
) {}

/**
 * The cluster-bindings read: aggregate revision, kind/name-ordered bindings, the workspace
 * service account, and `clusterCapable` — a UI HINT driving the panel's degraded state on
 * non-cluster installs, never enforcement (the platform's synchronous create-time rejection is
 * the fail-closed check; a flag can lie in both directions).
 */
export class ProjectClusterBindingsView extends Schema.Class<ProjectClusterBindingsView>(
  "ProjectClusterBindingsView",
)({
  revision: Schema.Int,
  bindings: Schema.Array(ProjectClusterBinding),
  serviceAccount: Schema.NullOr(Schema.String),
  clusterCapable: Schema.Boolean,
}) {}

export class ClusterBindingRequest extends Schema.Class<ClusterBindingRequest>(
  "ClusterBindingRequest",
)({
  kind: Schema.Literals(CLUSTER_BINDING_KINDS),
  objectName: Schema.String,
}) {}

/** A binding mutation's result: the touched row (removals carry null) + new aggregate revision. */
export class ClusterBindingMutationResult extends Schema.Class<ClusterBindingMutationResult>(
  "ClusterBindingMutationResult",
)({
  binding: Schema.NullOr(ProjectClusterBinding),
  revision: Schema.Int,
}) {}

/** Set or clear (null) the workspace ServiceAccount trust grant. */
export class ClusterServiceAccountRequest extends Schema.Class<ClusterServiceAccountRequest>(
  "ClusterServiceAccountRequest",
)({
  serviceAccount: Schema.NullOr(Schema.String),
}) {}

export class ClusterServiceAccountResult extends Schema.Class<ClusterServiceAccountResult>(
  "ClusterServiceAccountResult",
)({
  serviceAccount: Schema.NullOr(Schema.String),
  revision: Schema.Int,
}) {}

/**
 * Project CLUSTER BINDINGS (`.plans/cluster-env-sources.md`): bindings, not values — each row
 * names a Kubernetes Secret/ConfigMap the Sealant worker resolves at fresh workspace launches.
 * Responses carry names and revisions only; there is no value to return, ever. Mutations work on
 * every install (a non-cluster install must be able to REMOVE inherited bindings to launch);
 * only the panel's add affordance degrades there, guided by `clusterCapable`.
 */
export const projectClusterBindingsGroup = HttpApiGroup.make("projectClusterBindings")
  .add(
    HttpApiEndpoint.get("get", "/projects/:id/cluster-bindings", {
      params: { id: ProjectId },
      success: ProjectClusterBindingsView,
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.post("add", "/projects/:id/cluster-bindings", {
      params: { id: ProjectId },
      payload: ClusterBindingRequest,
      success: ClusterBindingMutationResult,
      // An ARRAY, not Schema.Union: the union collapses per-member httpApiStatus to 500.
      error: [NotFound, ClusterBindingRejected, ClusterBindingDuplicate, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.delete("remove", "/projects/:id/cluster-bindings/:bindingId", {
      params: { id: ProjectId, bindingId: ProjectClusterBindingId },
      success: ClusterBindingMutationResult,
      error: [NotFound, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.put("setServiceAccount", "/projects/:id/cluster-bindings/service-account", {
      params: { id: ProjectId },
      payload: ClusterServiceAccountRequest,
      success: ClusterServiceAccountResult,
      error: [NotFound, ClusterBindingRejected, RemovalInProgress],
    }),
  )
  .middleware(AuthMiddleware);

/** Declare a Service on the project itself; command-less = adopt-only. */
export class AddProjectServiceRecipe extends Schema.Class<AddProjectServiceRecipe>(
  "AddProjectServiceRecipe",
)({
  name: Schema.String,
  command: Schema.NullOr(Schema.String),
  port: Schema.Int,
  protocol: Schema.optional(Schema.Literals(["tcp", "udp"])),
  browserScheme: Schema.optional(ServiceBrowserScheme),
}) {}

/**
 * Project-level Service recipes (docs/SESSION-SERVICES.md): the web-editable
 * twin of mend.toml, stored on this machine. Sessions see the union of both;
 * on a name collision the file wins — it travels with the repo.
 */
export const projectRecipesGroup = HttpApiGroup.make("projectRecipes")
  .add(
    HttpApiEndpoint.get("list", "/projects/:id/service-recipes", {
      params: { id: ProjectId },
      success: Schema.Array(ServiceRecipe),
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.post("add", "/projects/:id/service-recipes", {
      params: { id: ProjectId },
      payload: AddProjectServiceRecipe,
      success: ServiceRecipe,
      error: [NotFound, StoreFailure, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.delete("remove", "/projects/:id/service-recipes/:name", {
      params: { id: ProjectId, name: Schema.String },
      error: [NotFound, RemovalInProgress],
    }),
  )
  .middleware(AuthMiddleware);

/** Provisioning a session: the worktree exists after this; launching is separate. */
export class NewWorkbenchSession extends Schema.Class<NewWorkbenchSession>("NewWorkbenchSession")({
  harness: Schema.String,
  purpose: Schema.optionalKey(SessionPurpose),
  /** Intended agent launch shape; omitted keeps the PTY default. */
  mode: Schema.optional(AgentLaunchMode),
  label: Schema.NullOr(Schema.String),
  /**
   * Names the worktree. An existing name JOINS that worktree — this request
   * becomes a new conversation inside it (a conflicting `base` is refused,
   * never silently re-based); an unused name creates it (branch
   * `mend/<name>`). Null (and older clients, which omit the key) derives an
   * anonymous worktree.
   */
  name: Schema.NullOr(WorktreeName).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /** Branch or sha to base the worktree on; null = the project's default branch. */
  base: Schema.NullOr(Schema.String),
  /**
   * This session's own "Land when a turn completes" (`--land` / `--no-land`,
   * docs/adr/0007-landing.md). Null (and older clients, which omit the key) follows the project.
   */
  autoLand: Schema.NullOr(Schema.Boolean).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /**
   * The instance operator's choice of harness layout for a worktree this start creates
   * (docs/adr/0016, decision 14): the benchmark runs `shared` and `person` launches on fresh
   * worktrees at one commit without flipping `MEND_HARNESS_LAYOUT`. Refused for anyone but the
   * operator, and on an existing worktree whose layout differs. Older clients omit it.
   */
  harnessLayout: Schema.optionalKey(HarnessLayout),
  /** Optional compute placement override (`server` or a specific paired node, ADR 0030). */
  placement: Schema.optionalKey(Schema.NullOr(ComputePlacementTarget)),
}) {}

/** What the caller may do with a session (docs/adr/0003), so clients show only real controls. */
export class SessionControlView extends Schema.Class<SessionControlView>("SessionControlView")({
  /** Delete, rename or switch modes: the owner's alone, even while control is shared. */
  own: Schema.Boolean,
  /** Send turns, interrupt, attach a terminal to read it, stop. */
  steer: Schema.Boolean,
  /** Stop, which an organization owner may do even without steering. */
  stop: Schema.Boolean,
  /** Turn shared control on (owner only) or off (owner or organization owner), as it stands. */
  toggleSharedControl: Schema.Boolean,
  /**
   * Type in the session's terminals, start its agent in one, open shells and run commands
   * (Services) in its workspace: the owner's alone, even while control is shared
   * (docs/adr/0013). Everyone else who attaches reads output only. Older servers omit it and
   * accept every steerer's keys.
   */
  terminalInput: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  /**
   * A steered turn runs as its sender, on their own login, in the neutral context (docs/adr/0016,
   * decisions 6 and 13): the session's worktree runs each person as themselves. False, a steered
   * turn spends the owner's logins, as before; the Shared control switch says which. Older servers
   * omit it.
   */
  turnsOnSendersLogin: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
}) {}

/**
 * A repository the session holds beside its own worktree (docs/adr/0011), with what the review
 * can say about it: the project's name, its change, and how far its own chain has moved.
 */
export class SessionRepositoryView extends Schema.Class<SessionRepositoryView>(
  "SessionRepositoryView",
)({
  repository: SessionRepository,
  /** The repository's project, by name; null when the project is gone. */
  projectName: Schema.NullOr(Schema.String),
  /** The repository's worktree's change, reviewed at `/changes/<id>`; null before it exists. */
  change: Schema.NullOr(SessionChange),
  /**
   * Checkpoints of the repository's worktree beyond its start. Zero while its files travel with
   * the main repository (`capture: nested`): the review has nothing of its own to show yet.
   */
  checkpointsBeyondStart: Schema.Int,
}) {}

const isLaunchAdmissionRule = Schema.is(LaunchAdmissionRule);

/** A rule this client does not know reads as no rule, as an older server's omitted key does. */
const LaunchAdmission = Schema.NullOr(Schema.String).pipe(
  Schema.decodeTo(
    Schema.NullOr(LaunchAdmissionRule),
    SchemaTransformation.transform({
      decode: (rule): LaunchAdmissionRule | null => (isLaunchAdmissionRule(rule) ? rule : null),
      encode: (rule): string | null => rule,
    }),
  ),
);

export class SessionDetail extends Schema.Class<SessionDetail>("SessionDetail")({
  session: Session,
  control: SessionControlView,
  /** The WORKTREE's chain and change, denormalized here for pre-worktree clients. */
  checkpoints: Schema.Array(Checkpoint),
  change: Schema.NullOr(SessionChange),
  /** The repositories the session holds beside its own worktree (docs/adr/0011). Older servers omit it. */
  repositories: Schema.Array(SessionRepositoryView).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  /**
   * The change's landings, newest first (docs/adr/0007-landing.md): what was pushed where, and
   * the pull request as `gh` last reported it. Older servers omit it.
   */
  landings: Schema.Array(ChangeLanding).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  /**
   * Every repository's landings in a worktree of several, the first one's included, in the
   * project's order (docs/adr/0032). Absent for a worktree of one, and from older servers.
   */
  repositoryLandings: Schema.optionalKey(Schema.Array(RepositoryLandings)),
  /**
   * Each time someone put the worktree's files back to a checkpoint (SLNT-1259), oldest first.
   * Older servers omit it.
   */
  restores: Schema.Array(CheckpointRestore).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  /** Every process the session has held, oldest first — agents, shells, Service attempts. */
  processes: Schema.Array(SessionProcess),
  /** The agent process "the session's agent" means right now; null before the first launch. */
  currentAgent: Schema.NullOr(SessionProcess),
  /**
   * Services that keep the workspace up (a live attempt or an open forward); a stop leaves them
   * running (docs/SESSION-SERVICES.md). Older servers omit it.
   */
  liveServices: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
  /**
   * What the migration of the session's worktree's shared home from before per-person homes did
   * with its memory (docs/adr/0016, decision 14): what it credited to nobody. Null when it never
   * ran, and with `MEND_HARNESS_LAYOUT=shared` and nothing recorded (nothing read). Older servers omit
   * it.
   */
  preReleaseMemory: Schema.NullOr(PreReleaseMemory).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  /**
   * How this server admits a Retry of a launch it never answered. Older servers omit it, and they
   * admit such a launch while no agent is live, so a client must not send one to them.
   */
  launchAdmission: LaunchAdmission.pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
}) {}

/** What Stop services did: the session as it reads after, and how many Services it stopped. */
export class SessionServicesStopped extends Schema.Class<SessionServicesStopped>(
  "SessionServicesStopped",
)({
  session: Session,
  stopped: Schema.Int,
}) {}

/** The API takes only the human-initiated triggers; the engine owns the rest. */
export class CheckpointRequest extends Schema.Class<CheckpointRequest>("CheckpointRequest")({
  trigger: Schema.Literals(["review-open", "user-mark"]),
}) {}

/** Immutable Review bundle plus the exact edited instruction and client retry key. */
export class DeliverFollowUpRequest extends Schema.Class<DeliverFollowUpRequest>(
  "DeliverFollowUpRequest",
)({
  reviewSliceId: ReviewSliceId,
  checkpointAId: CheckpointId,
  checkpointBId: CheckpointId,
  diffDigest: DiffDigest,
  commentIds: Schema.Array(ReviewCommentId),
  instruction: Schema.String,
  idempotencyKey: Schema.String,
}) {}

/**
 * The attempt a launching client saw (SLNT-167): the session's `settledAt` as it read it, null
 * when it read the session unsettled with no agent (never launched). The launch runs only while
 * the session still reads that way; one that moved on is refused (`SessionMovedOn`), as is a null
 * once any agent ran in the session (`reason: "agentRan"`).
 */
export const LaunchExpected = Schema.Struct({ settledAt: Schema.NullOr(Timestamp) });
export type LaunchExpected = typeof LaunchExpected.Type;

/**
 * What to run in the session's PTY. Two shapes: verbatim `argv` (argv[0] is
 * the program; wins when present), or the structured start — the server
 * composes the harness argv from it in one place (`composeLaunchArgv`).
 */
export class LaunchRequest extends Schema.Class<LaunchRequest>("LaunchRequest")({
  /** Omitted keeps the existing PTY launch shape. */
  mode: Schema.optional(AgentLaunchMode),
  argv: Schema.optional(Schema.Array(Schema.String)),
  /** The typed first message; rides the harness argv and seeds auto-naming. */
  prompt: Schema.optional(Schema.String),
  /**
   * Free-form harness model id. Absent runs the harness's default from the server's catalog
   * (`GET /harnesses/models`); either way the session records what runs.
   */
  model: Schema.optional(Schema.String),
  /** Absent is the harness's own default; a level the model does not take becomes the highest it does. */
  effort: Schema.optional(Schema.Literals(EFFORT_LEVELS)),
  permissionMode: Schema.optional(Schema.Literals(PERMISSION_MODES)),
  /** `fast` = priority processing where the harness supports it (codex). */
  speed: Schema.optional(Schema.Literals(SPEED_MODES)),
  /** Launch only over this attempt; wins over `restart`. */
  expected: Schema.optional(LaunchExpected),
  /**
   * Replace a live agent. Absent, a launch over a live or starting agent is refused
   * (`SessionAgentLive`); a server older than the field restarts it as before.
   */
  restart: Schema.optional(Schema.Boolean),
}) {}

/**
 * Mode switch: continue the same provider session in the requested mode. `prompt` rides as the
 * opening turn of a protocol pickup — one round trip performs takeover, history backfill, launch,
 * and first turn.
 */
export class HandoffRequest extends Schema.Class<HandoffRequest>("HandoffRequest")({
  to: Schema.Literals(["protocol", "pty"]),
  prompt: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  effort: Schema.optional(Schema.Literals(EFFORT_LEVELS)),
  permissionMode: Schema.optional(Schema.Literals(PERMISSION_MODES)),
}) {}

/** The session's harness cannot continue in the requested mode (claude and codex only). */
export class HandoffUnsupported extends Schema.TaggedError<HandoffUnsupported>()(
  "HandoffUnsupported",
  { sessionId: Schema.String, harness: Schema.String, to: Schema.String },
  { httpApiStatus: 422 },
) {}

/** Submit one authored input to the live protocol process. */
export class SubmitAgentTurnRequest extends Schema.Class<SubmitAgentTurnRequest>(
  "SubmitAgentTurnRequest",
)({
  selection: Schema.optionalKey(TurnSelection),
  input: Schema.String,
}) {}

/** A live protocol process is required for this operation. */
export class ProtocolSessionNotLive extends Schema.TaggedError<ProtocolSessionNotLive>()(
  "ProtocolSessionNotLive",
  { processId: Schema.String, message: Schema.optionalKey(Schema.String) },
  { httpApiStatus: 409 },
) {}

/** The request already has an observed answer or cancellation. */
export class AgentRequestResolved extends Schema.TaggedError<AgentRequestResolved>()(
  "AgentRequestResolved",
  { requestId: Schema.String },
  { httpApiStatus: 409 },
) {}

/** Approval and structured-input responses are disjoint on the wire. */

/**
 * An image pasted or dropped onto a session's terminal. The bytes are written
 * into the session's durable harness home — mounted read-write into every
 * workspace the session gets, never inside the worktree — and the reply
 * carries the path inside the workspace, which the terminal then pastes as
 * text. Both TUIs (claude, codex) accept a pasted path to an image file; the
 * clipboard the TUI would read on Ctrl+V belongs to a container that has none.
 * The format is sniffed from the bytes, never trusted from the client.
 */
export class PastedImageUpload extends Schema.Class<PastedImageUpload>("PastedImageUpload")({
  contentsBase64: Schema.String,
  /**
   * A session whose workspace is not running is resumed as a conversation (the composer's Attach
   * on a stopped session). The reply comes once the resume has started, not once its workspace is
   * up: Mend keeps the image and places it at the path the reply names before the resumed agent
   * takes any turn (SLNT-1669).
   */
  resume: Schema.optionalKey(Schema.Literal(true)),
}) {}

export class PastedImage extends Schema.Class<PastedImage>("PastedImage")({
  /** Path inside the workspace — what the terminal pastes. */
  path: Schema.String,
  mediaType: Schema.String,
  bytes: Schema.Int,
}) {}

/** The bytes are not an accepted image, or exceed the size cap. */
export class PastedImageRejected extends Schema.TaggedError<PastedImageRejected>()(
  "PastedImageRejected",
  { message: Schema.String },
  { httpApiStatus: 422 },
) {}
