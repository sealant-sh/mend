import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";

import {
  SessionsRepo,
  BoatKeysRepo,
  ReferencesRepo,
  SkillsRepo,
  ProjectEnvironmentRepo,
  ProjectSecretsRepo,
  ProjectClusterBindingsRepo,
  ProjectMountsRepo,
  FoldersRepo,
  ProjectLinksRepo,
  OrganizationsRepo,
  ProjectsRepo,
  WorktreesRepo,
  HarnessLayoutsRepo,
  type UserDotfilesRepo,
  type InstanceRolesRepo,
  type SessionChannelTokensRepo,
  type UserGitAuthorRepo,
  type SetupRunsRepo,
  type McpServersRepo,
  type DopplerRepo,
  type HotWorkspacesRepo,
  type UserAgentLoginsRepo,
  type OrganizationSettingsRepo,
  type SessionHistoryRepo,
  type AgentMemoryRepo,
  type SessionProcessesRepo,
} from "@mend/db";
import {
  type SessionId,
  type WorktreeId,
  type SessionRuntime,
  workspaceImagePackages,
} from "@mend/domain";
import {
  type SessionPurpose,
  type Project,
  type SessionDotfilesNotApplied,
  type WorktreeAccessPolicyPin,
  linuxHomeOf,
  MEND_GROUP,
  boatFailureLogLine,
  boatProblemText,
  type RemoteSsh,
  SessionReferenceMount,
  SessionExtraMount,
  type ProjectLink,
  canUseLink,
  type BoatProblem,
  isBoatLaunchRefusalCode,
  type LinuxIdentity,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  type LoginProvider,
  SealantPlatformError,
  type CaptureOwnerMap,
  SealantClient,
  PersonLayoutPlatform,
  type WorkspaceRef,
} from "@mend/sealant";
import {
  harnessHomePathOf,
  worktreesRootOf,
  worktreePathOf,
  refuseRemoteCredentials,
  SecretCipher,
  type DotfilesStore,
  type SourcePolicy,
  type DeploymentConfig,
} from "@mend/store";
import {
  type WorkspaceCredentialsOptions,
  type CreateOptions,
  type Harness,
  codex,
  claudeCode,
  antigravity,
  opencode,
} from "@sealant/sdk";
import { Effect, Cause, Result, Option, Context, Layer } from "effect";

import { brokeredForLaunch, configuredPolicyMirrors } from "../../access-policy-enforcement.ts";
import {
  launchAccessPolicyOf,
  pinOrStandard,
  deliverableSecrets,
  accessPolicyAdmissionRefusal,
  launchNeedsNetworkPolicy,
  networkPolicyFor,
  brokeredSecretsFor,
  revocationsToCarry,
  AccessPolicyStore,
} from "../../access-policy.ts";
import { type CaptureDrainPolicy, type CaptureRuntime } from "../../capture-runtime.ts";
import {
  DotfilesResolveError,
  type DotfilesCloner,
  type ResolvedDotfilesArchive,
} from "../../dotfiles.ts";
import {
  executorScopeOf,
  WORKSPACE_SESSION_SOCKET,
  LaunchExecutorSockets,
} from "../../executor-sockets.ts";
import {
  type LaunchLayout,
  SHARED_AS_BEFORE,
  layoutRefused,
  loginNeedOf,
  withoutLaunchRefusedLogin,
  sharedHomeKeyRefusal,
  nextCreateAttempts,
  personCreateAttempts,
  createLoginRefusal,
  type HarnessLayoutConfig,
} from "../../harness-layout-steps.ts";
import { HARNESS_UPDATES_OFF_ENV, NO_PAGER_ENV } from "../../harness-seeds.ts";
import { HARNESS_HOME_MOUNT_PATH } from "../../harness-state.ts";
import { DOTFILES_NOT_ON_BOAT_SHARED } from "../../person-deliveries.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { SESSION_SOCKET_MOUNT_PATH } from "../../session-socket.ts";
import { mergeSkillLibraries, materializeSkills } from "../../skills.ts";
import { CaptureLaunchSetup } from "../capture/launch-setup.ts";
import { type SessionLaunchSetupError } from "../errors.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { ExecutorWiring } from "../executors/wiring.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { type LaunchRefusedError, type LaunchStepFailedError } from "../refusals.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { failureWords, onFailureOrDefect } from "../unrecorded.ts";
import { ExecutorPrep } from "./executor-prep.ts";
import { PersonDotfiles } from "./person-dotfiles.ts";
import { logSkillsVacated } from "./skills-delivery.ts";

/** Credentials ride connected accounts (references only); harness picks image behavior. */
const withGitHubCredentialFallback = (
  harnessCredentials: WorkspaceCredentialsOptions,
): ReadonlyArray<WorkspaceCredentialsOptions | undefined> => [
  { ...harnessCredentials, github: true },
  harnessCredentials,
  { github: true },
  undefined,
];

/**
 * A Claude or Codex session's create ladder (docs/adr/0016, decision 5, amended 2026-10-10): its
 * own agent's login in every rung that has one, the person's other agent login (`other`) added
 * while it is connected, then the same tail as before. The person who launches is the only person
 * whose accounts a create can name (the platform resolves `true` as the caller's own default), so
 * nothing here can reach anyone else's login.
 */
const withOtherAgentLogin = (
  own: "claude" | "codex",
  other: "claude" | "codex",
): ReadonlyArray<WorkspaceCredentialsOptions | undefined> => [
  { [own]: true, [other]: true, github: true },
  { [own]: true, github: true },
  { [own]: true, [other]: true },
  { [own]: true },
  { github: true },
  undefined,
];

export const platformShape = (
  harness: string,
  /**
   * The launcher chose "Give my sessions only the selected agent's login" (`UserAgentLoginsRepo`):
   * a Claude or Codex session's create names its own agent's login only.
   */
  selectedOnly = false,
): {
  harness: Harness;
  credentialAttempts: ReadonlyArray<WorkspaceCredentialsOptions | undefined>;
  /** What the launch starts, which decides the logins a person launch needs (`loginNeedOf`). */
  starts: string;
} => {
  switch (harness) {
    case "codex":
      return {
        harness: codex(),
        credentialAttempts: selectedOnly
          ? withGitHubCredentialFallback({ codex: true })
          : withOtherAgentLogin("codex", "claude"),
        starts: harness,
      };
    case "claude":
      return {
        harness: claudeCode(),
        credentialAttempts: selectedOnly
          ? withGitHubCredentialFallback({ claude: true })
          : withOtherAgentLogin("claude", "codex"),
        starts: harness,
      };
    case "antigravity":
      return {
        harness: antigravity(),
        credentialAttempts: selectedOnly
          ? withGitHubCredentialFallback({ antigravity: true })
          : [
              { antigravity: true, claude: true, codex: true, github: true },
              { antigravity: true, codex: true, github: true },
              { antigravity: true, claude: true, github: true },
              { antigravity: true, github: true },
              { antigravity: true, claude: true, codex: true },
              { antigravity: true, codex: true },
              { antigravity: true, claude: true },
              { antigravity: true },
              { github: true },
              undefined,
            ],
        starts: harness,
      };
    case "shell":
      // A shell is an open workbench: the unified image carries EVERY baked
      // agent CLI, so a shell session gets every harness's credentials — the
      // user may open either agent from inside.
      // The ladder degrades PER PROVIDER, never per bundle: a create that
      // names an account the user has not connected fails whole, so a
      // codex-only user must still reach `{ codex }` — the SDK offers no way
      // to ask which accounts exist, so Mend probes from most to least.
      return {
        harness: codex(),
        credentialAttempts: [
          { claude: true, codex: true, github: true },
          { codex: true, github: true },
          { claude: true, github: true },
          { claude: true, codex: true },
          { codex: true },
          { claude: true },
          { github: true },
          undefined,
        ],
        starts: harness,
      };
    case "opencode":
    case "pi":
      // Baked into the unified image with every other agent CLI (sealant 0.39): the shell's shape,
      // its credential ladder included, until each brings logins of its own.
      return { ...platformShape("shell"), starts: harness };
    default:
      return {
        harness: opencode(),
        credentialAttempts: [{ github: true }, undefined],
        starts: harness,
      };
  }
};

/** A Boat workspace's failure as the Boat failure table keys it, or null when it is not one. */
const boatProblemOf = (error: SealantPlatformError): BoatProblem | null =>
  error.boat !== undefined
    ? { kind: error.boat.kind, failure: error.boat }
    : isBoatLaunchRefusalCode(error.code)
      ? { kind: error.code, coreMessage: error.message }
      : null;

/**
 * A launch's dotfiles record with every source it resolved said not applied for `reason` (none
 * without one), beside what was already left out.
 */
/** A person standby's dotfiles at warm: none, resolved at its claim (`provisionWorkspace`). */
const NO_DOTFILES = {
  repository: null,
  snapshotSha: null,
  archives: [],
  notApplied: [],
};

/**
 * The capture owner map a person standby boots with (docs/adr/0016, per-person standbys): its
 * owner alone, as the worktree's owner and its one person. Complete for any worktree a person
 * standby serves (`standbyLayoutFor`): no `people/` in its head, and its change owner is the
 * launcher, who is the standby's owner. The claim names the same map (`captureReplan`'s
 * `expectedOwnerMap`), which sealant compares with the one the standby booted with.
 */
export const standbyOwnerMapOf = (owner: LinuxIdentity): CaptureOwnerMap => ({
  gid: MEND_GROUP.gid,
  worktreeUid: owner.uid,
  people: [{ id: owner.accountId, uid: owner.uid }],
});

export const withDotfilesNotApplied = (
  notApplied: ReadonlyArray<SessionDotfilesNotApplied>,
  resolved: { readonly repository: object | null; readonly snapshotSha: string | null },
  reason: string | null,
): ReadonlyArray<SessionDotfilesNotApplied> => {
  if (reason === null) return notApplied;
  const said = new Set(notApplied.map((entry) => entry.source));
  return [
    ...notApplied,
    ...(resolved.repository === null || said.has("repository")
      ? []
      : [{ source: "repository" as const, reason }]),
    ...(resolved.snapshotSha === null || said.has("snapshot")
      ? []
      : [{ source: "snapshot" as const, reason }]),
  ];
};

/** Anonymous worktrees are keyed by their own id, named ones by the name. */
/** Where a linked project is bound inside the workspace (ADR-0001). */
export const linkedProjectMountPath = (name: string) => `/workspace/repos/${name}`;

/** What `provisionWorkspace` makes a workspace from. */
export interface ProvisionWorkspaceInput {
  readonly project: Project;
  readonly runtime: SessionRuntime | null;
  /**
   * The worktree's Access policy pin (null: a worktree from before policies, Standard).
   * Omitted for a standby, which runs under the project's own policy and serves only a
   * worktree that pinned the same rules (`hotFingerprint`'s `accessPolicyHash`).
   */
  readonly accessPolicy?: WorktreeAccessPolicyPin | null;
  readonly purpose?: SessionPurpose | null;
  readonly sessionId: SessionId;
  /** The session socket dir from `socketHost.start`, mounted at `/run/mend`. */
  readonly socketDir: string;
  readonly shape: ReturnType<typeof platformShape>;
  readonly ownerUserId: string | null;
  /** Told why the launch did not start: its words, and the failure itself. */
  readonly onFailure: (message: string, failure?: unknown) => Effect.Effect<void>;
  /**
   * The platform accepted the create: from here on an executor exists. Runs before anything
   * executes in it, so the caller can make the executor addressable first.
   */
  readonly onCreated?: (workspace: WorkspaceRef) => Effect.Effect<void>;
  /**
   * What a setup command's failure does with the executor; a plain stop unless the caller
   * says. A capture-mode launch drains it instead: a setup command may already have written
   * work only that executor holds.
   */
  readonly abandon?: (workspace: WorkspaceRef, message: string) => Effect.Effect<void>;
  /**
   * A capture-mode standby: nothing executes in it until it is claimed (`prepareExecutor`
   * runs at claim instead, after the replan).
   */
  readonly deferPreparation?: boolean;
  /** The harness the launch starts: warmed while the setup runs (`forkHarnessWarmup`). */
  readonly warmHarness?: string;
  /**
   * The saved capture this executor lays the worktree down from (`restoredCaptureOf`), read
   * before the create; null or absent when it is laid down fresh.
   */
  readonly restoredFrom?: number | null;
  /**
   * Makes the create idempotent on the platform (sealant's next SDK): `onAsking` runs once,
   * right before the first create is asked, so the key is on the row before any executor
   * can exist under it.
   */
  readonly createKey?: {
    readonly key: string;
    readonly onAsking: Effect.Effect<void>;
  };
  /**
   * The physical executor this create makes — its launch identity (cross-repo decision 5):
   * the create's idempotency key, minted before it. Its channel token is issued for it and
   * its `plan.get` names it; no other executor ever shares it.
   */
  readonly launchId: string;
  /**
   * Watches the create while it gets ready (`SealantClient.createWorkspace`): a launch says
   * on the session line whether the platform builds the image or boots the executor.
   */
  readonly watchCreate?: (workspaceId: string) => Effect.Effect<void>;
  /**
   * The launch's harness layout (docs/adr/0016), decided before this create, which commits
   * to it: a person launch asks for the launcher's logins in their own home.
   */
  readonly layout?: { readonly launch: LaunchLayout; readonly worktreeId: WorktreeId };
  /**
   * A person standby (docs/adr/0016, per-person standbys): booted before any worktree is
   * known, in its owner's per-person posture: their logins in their own home, no dotfiles
   * at boot, and the owner map naming them alone (`standbyOwnerMapOf`). Everything else of
   * a person launch runs at claim.
   */
  readonly standbyPerson?: Extract<LaunchLayout, { readonly layout: "person" }>;
  /**
   * `"none"` when a Boat launch's worktree binds no resource at create: the workspace is
   * promised never to be linked, so Boat builds it no resource gateway. Omitted on other
   * runtimes (a control plane older than the option refuses it), for a worktree with a
   * binding, and for a standby, which serves whichever worktree claims it.
   */
  readonly resources?: "none";
}

/** A provisioning step reported to `onFailure` when it fails, then failing as it did. */
type FailureReport = <A, E extends { readonly message: string }>(
  effect: Effect.Effect<A, E>,
) => Effect.Effect<A, E>;

const reportFailuresTo =
  (onFailure: ProvisionWorkspaceInput["onFailure"]): FailureReport =>
  (effect) =>
    effect.pipe(
      onFailureOrDefect((cause) =>
        onFailure(failureWords(cause), Option.getOrUndefined(Cause.findErrorOption(cause))).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: a provisioning failure was not reported",
          }),
        ),
      ),
    );

/** Making a session's workspace: its mounts, linked projects, environment, secrets and capture wiring resolved, the workspace created, and its executor prepared. */
export interface WorkspaceCreatesShape {
  /**
   * The one gate in front of what a co-located workspace mounts (docs/GIT-ACCESS.md,
   * "Credentials in repository URLs"): the project's store, every selected reference and every
   * linked project's store, git config included, must hold no login, token or include, or the
   * caller is refused with the message a person may read, the commands in the server log.
   * Every path that hands a workspace a worktree calls it before it does: a new workspace
   * (`provisionWorkspace`: a launch, a resume, a join, a standby warming), the claim of a
   * standby at provision, and the adoption of a claimed standby at launch (review 6 of
   * mend#640). Capture mode mounts none of them: it passes.
   */
  readonly refuseWorkspaceRepositories: (
    project: Project,
    ownerUserId: string | null,
  ) => Effect.Effect<void, DotfilesResolveError>;
  /**
   * Create a live workspace over `worktree` — the create-time half of a launch, shared by
   * the cold launch path and the hot-session prewarm. Resolves every create-fixed input
   * (image, dotfiles, env, secrets, mounts), runs the credential ladder, executes
   * custom-image setup commands, and wires the in-workspace helper + git transport.
   * `onFailure` reports a readable message to the caller's ledger (session settle or pool
   * row) before the error propagates.
   */
  readonly provisionWorkspace: (input: {
    readonly project: Project;
    readonly runtime: SessionRuntime | null;
    readonly accessPolicy?: WorktreeAccessPolicyPin | null;
    readonly purpose?: SessionPurpose | null;
    readonly sessionId: SessionId;
    readonly socketDir: string;
    readonly shape: ReturnType<typeof platformShape>;
    readonly ownerUserId: string | null;
    readonly onFailure: (message: string, failure?: unknown) => Effect.Effect<void>;
    readonly onCreated?: (workspace: WorkspaceRef) => Effect.Effect<void>;
    readonly abandon?: (workspace: WorkspaceRef, message: string) => Effect.Effect<void>;
    readonly deferPreparation?: boolean;
    readonly warmHarness?: string;
    readonly restoredFrom?: number | null;
    readonly createKey?: { readonly key: string; readonly onAsking: Effect.Effect<void> };
    readonly launchId: string;
    readonly watchCreate?: (workspaceId: string) => Effect.Effect<void>;
    readonly layout?: { readonly launch: LaunchLayout; readonly worktreeId: WorktreeId };
    readonly standbyPerson?: Extract<LaunchLayout, { readonly layout: "person" }>;
    readonly resources?: "none";
  }) => Effect.Effect<
    {
      workspace: WorkspaceRef;
      workspaceImage:
        | {
            readonly mode: "family";
            readonly os: "fedora" | "arch" | "nix" | "ubuntu";
            readonly packages: readonly string[];
            readonly shell: "bash" | "zsh" | "fish";
            readonly services: { readonly docker: boolean };
            readonly screen: boolean;
          }
        | {
            readonly mode: "custom";
            readonly baseImage: string;
            readonly packages: readonly string[];
            readonly setupCommands: readonly string[];
            readonly services: { readonly docker: boolean };
          };
      boatKey: "person" | "server" | "organization" | null;
      setupSkippedFrom: number | null;
      executorLayout: "shared" | "person";
      layoutFallback: string | null;
      remoteSsh: "owner" | "not-taken" | "unbound";
      createdWith: undefined;
      opencodeRestored: readonly LinuxIdentity[];
      environmentManifest: {
        environmentRevision: number;
        environmentVariableNames: string[];
        secretRevision: number;
        secretNames: string[];
        clusterBindingRevision: number;
        clusterBindingNames: string[];
        clusterServiceAccount: string | null;
      };
      dotfiles: {
        repository: { url: string; ref: string | null } | null;
        snapshotSha: string | null;
        notApplied: readonly {
          readonly source: "repository" | "snapshot";
          readonly reason: string;
        }[];
      };
      personDotfiles: ResolvedDotfilesArchive[];
      referenceMounts: SessionReferenceMount[];
      extraMounts: SessionExtraMount[];
    },
    | DotfilesResolveError
    | LaunchRefusedError
    | SealantPlatformError
    | SessionLaunchSetupError
    | LaunchStepFailedError
  >;
  /**
   * Bind every linked project's worktree at its mount path (ADR-0001). Best-effort per
   * link: a worktree that no longer exists leaves that path unbound and a warning, never a
   * failed launch — the session's own repository is unaffected.
   */
  readonly bindLinkedProjects: (
    workspace: WorkspaceRef,
    project: Project,
    ownerUserId: string | null,
  ) => Effect.Effect<void>;
  /**
   * What mounts at `/workspace/home/<name>`: the operator's host mounts, then the organization
   * folders the project selected (docs/adr/0003-organizations-and-tenancy.md). Both share one
   * shape; a folder's host path is its directory in the store.
   */
  readonly declaredMountsOf: (
    project: Project,
  ) => Effect.Effect<{ name: string; hostPath: string; readOnly: boolean }[]>;
  /**
   * The project's links with their projects, as the session owner may use them
   * (docs/adr/0003): a link to a vanished project, a project in another organization, or one
   * the owner cannot see (a teammate's private project, say) is skipped with a warning, and
   * the session runs without that mount. Checked at every provision, claim and restore, so
   * access that changed after the link was made is honored.
   */
  readonly resolveLinkedProjects: (
    project: Project,
    ownerUserId: string | null,
  ) => Effect.Effect<{ readonly link: ProjectLink; readonly linked: Project }[]>;
}

/** Making a session's workspace: its mounts, linked projects, environment, secrets and capture wiring resolved, the workspace created, and its executor prepared. */
export class WorkspaceCreates extends Context.Service<WorkspaceCreates, WorkspaceCreatesShape>()(
  "@mend/sessions/engine/provisioning/WorkspaceCreates",
) {
  static readonly make: Effect.Effect<
    WorkspaceCreatesShape,
    never,
    | PersonDotfiles
    | ExecutorPrep
    | SealantClient
    | SessionsRepo
    | BoatKeysRepo
    | SkillsRepo
    | ProjectsRepo
    | WorktreesRepo
    | ReferencesRepo
    | ProjectMountsRepo
    | ProjectLinksRepo
    | OrganizationsRepo
    | FoldersRepo
    | AccessPolicyStore
    | ProjectEnvironmentRepo
    | ProjectSecretsRepo
    | ProjectClusterBindingsRepo
    | SecretCipher
    | HarnessLayoutsRepo
    | PersonLayoutPlatform
    | SessionPrincipals
    | CaptureLaunchSetup
    | ExecutorLayouts
    | ExecutorWiring
  > = Effect.gen(function* () {
    const { dotfilesNotPerPerson, resolveDotfiles } = yield* PersonDotfiles;
    const { prepareExecutor } = yield* ExecutorPrep;
    const sealant = yield* SealantClient;
    const sessions = yield* SessionsRepo;
    const boatKeys = yield* BoatKeysRepo;
    const skillsRepo = yield* SkillsRepo;
    const projects = yield* ProjectsRepo;
    const worktreesRepo = yield* WorktreesRepo;
    const references = yield* ReferencesRepo;
    const projectMounts = yield* ProjectMountsRepo;
    const projectLinks = yield* ProjectLinksRepo;
    const organizations = yield* OrganizationsRepo;
    const foldersRepo = yield* FoldersRepo;
    const policyStore = yield* AccessPolicyStore;
    const launchSockets = yield* LaunchExecutorSockets;
    const projectEnvironment = yield* ProjectEnvironmentRepo;
    const projectSecrets = yield* ProjectSecretsRepo;
    const projectClusterBindings = yield* ProjectClusterBindingsRepo;
    const secretCipher = yield* SecretCipher;

    // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
    // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
    // reads one row here and runs as before.
    const harnessLayouts = yield* HarnessLayoutsRepo;
    const personPlatform = yield* PersonLayoutPlatform;
    const { mendOrigin, capture, captureStoreOn } = yield* SessionPrincipals;
    const { sessionChannelLaunchEnv, captureSourceFor } = yield* CaptureLaunchSetup;
    const { layoutSteps } = yield* ExecutorLayouts;
    const { restrictedAutoHosts } = yield* ExecutorWiring;

    /**
     * Create a live workspace over `worktree` — the create-time half of a launch, shared by
     * the cold launch path and the hot-session prewarm. Resolves every create-fixed input
     * (image, dotfiles, env, secrets, mounts), runs the credential ladder, executes
     * custom-image setup commands, and wires the in-workspace helper + git transport.
     * `onFailure` reports a readable message to the caller's ledger (session settle or pool
     * row) before the error propagates.
     */
    /**
     * What a workspace is created from: the repositories that may ride beside it and its mounts,
     * the harness home and the person's dotfiles, the project's environment, secrets and cluster
     * bindings under its Access policy, and the executor scope and capture source it reports to.
     */
    const resolveLaunchInputs = Effect.fnUntraced(function* (
      input: ProvisionWorkspaceInput,
      report: FailureReport,
    ) {
      const { project, sessionId, socketDir, shape, ownerUserId } = input;
      const launchLayout = input.layout?.launch ?? input.standbyPerson ?? SHARED_AS_BEFORE;
      // Before anything is read for the mounts: what they would hold passes the gate first.
      yield* refuseWorkspaceRepositories(project, ownerUserId).pipe(report);
      // What rides beside the worktree (plan §17, 2026-08-01): selected
      // references read-only at /workspace/ref/<name>, and the project's
      // declared host folders at /workspace/home/<name> — read-only unless
      // deliberately chosen otherwise. Resolved at provision; the session
      // records exactly what it received.
      const selectedReferences = yield* references
        .listForProject(project.id)
        .pipe(Effect.orElseSucceed(() => []));
      const declaredMounts = yield* declaredMountsOf(project);
      const linkedProjects = yield* resolveLinkedProjects(project, ownerUserId);
      // The durable harness home (harness-state.ts): a store-backed directory mounted
      // read-write into the workspace; boot symlinks each harness's `$HOME` state dirs into
      // it, so conversation state survives any workspace death. A failed mkdir costs
      // durability for this launch, never the launch itself, except a pi launch's: its profile
      // cannot be set up in a home that is not there, and it refuses (`deliverPiProfile`).
      const harnessHome = harnessHomePathOf(project.storePath, sessionId);
      const harnessHomeReady = yield* Effect.promise(() =>
        fs.mkdir(harnessHome, { recursive: true }).then(
          () => true,
          () => false,
        ),
      );
      if (!harnessHomeReady) {
        yield* Effect.logWarning("session engine: harness home could not be created").pipe(
          Effect.annotateLogs({ sessionId, harnessHome }),
        );
      }
      // Skills ride the harness home: the resolved libraries (optional owner's + the
      // project's, project wins by name) are written server-side before the
      // workspace boots; the boot relocation keeps mount-side files, so the
      // harness discovers them natively. Best-effort by design — a launch
      // never fails over its skills.
      if (harnessHomeReady) {
        const skillLibraries = yield* skillsRepo.forLaunch(ownerUserId, project.id);
        const resolvedSkills = mergeSkillLibraries(skillLibraries, {
          inheritUserSkills: project.inheritUserSkills,
        });
        yield* materializeSkills(harnessHome, resolvedSkills).pipe(
          Effect.flatMap((outcomes) => logSkillsVacated(sessionId, outcomes)),
          Effect.catchTag("SkillMaterializeError", (error) =>
            Effect.logWarning("session engine: skills were not materialized").pipe(
              Effect.annotateLogs({ sessionId, harnessHome, message: error.message }),
            ),
          ),
        );
      }
      const workspaceMounts = [
        // The worktrees' shared git metadata: every worktree's `.git` file points at the bare
        // repository by absolute path, so it must sit at that same path inside the workspace.
        // (The SDK derived this itself for a mount source; a standby root has many worktrees.)
        { hostPath: project.storePath, mountPath: project.storePath, readOnly: false },
        { hostPath: socketDir, mountPath: SESSION_SOCKET_MOUNT_PATH },
        ...(harnessHomeReady
          ? [{ hostPath: harnessHome, mountPath: HARNESS_HOME_MOUNT_PATH, readOnly: false }]
          : []),
        ...selectedReferences.map((reference) => ({
          hostPath: reference.path,
          mountPath: `/workspace/ref/${reference.name}`,
        })),
        ...declaredMounts.map((mount) => ({
          hostPath: mount.hostPath,
          mountPath: `/workspace/home/${mount.name}`,
          // Omitted = the blueprint default (read-only). Only rw is explicit.
          ...(mount.readOnly ? {} : { readOnly: false }),
        })),
        // Linked projects (ADR-0001): the linked project's worktrees root as a BINDABLE mount
        // — the launch binds the named worktree at /workspace/repos/<name> — plus its bare
        // repository at its own absolute path, for the worktrees' `.git` pointers.
        ...linkedProjects.flatMap(({ link, linked }) => [
          { hostPath: linked.storePath, mountPath: linked.storePath, readOnly: false },
          {
            hostPath: worktreesRootOf(linked.storePath),
            mountPath: linkedProjectMountPath(link.name),
            readOnly: false,
            bindable: true,
          },
        ]),
      ];
      // The project's own image (docs/adr/0025). The caller records the one it ACTUALLY
      // provisioned with, so a later settings change never rewrites what a past session ran on.
      const workspaceImage = project.workspaceImage;
      // Dotfiles are the OWNER's (`resolveDotfiles`). Custom images skip dotfiles entirely. A
      // person launch applies none at boot (docs/adr/0016, decision 11): the launcher's go
      // through `dotfiles.apply` as them once prepare has made their user, or, where the
      // platform cannot do that yet, are not applied and the session says so. A shared launch
      // sends them with the create, which sealant's Boat runtime refuses, and `dotfiles.apply`
      // never writes root's home: a shared Boat launch starts without them and says so.
      const personLaunch = launchLayout.layout === "person";
      const {
        repository: dotfilesRepository,
        snapshotSha: dotfilesSnapshotSha,
        archives: dotfilesArchives,
        notApplied: dotfilesNotApplied,
      } = input.standbyPerson !== undefined
        ? // Resolved at claim, applied as the owner once prepare has made them.
          NO_DOTFILES
        : personLaunch && !personPlatform.dotfilesUser
          ? yield* dotfilesNotPerPerson(project, workspaceImage, ownerUserId)
          : !personLaunch && input.runtime === "boat"
            ? yield* dotfilesNotPerPerson(
                project,
                workspaceImage,
                ownerUserId,
                DOTFILES_NOT_ON_BOAT_SHARED,
              )
            : yield* resolveDotfiles(sessionId, project, workspaceImage, ownerUserId);
      // The project env store, read ONCE per fresh workspace (plan: one snapshot per launch, a
      // live workspace is never mutated). Configuration rides `env` (plaintext by contract);
      // Secrets are unsealed here — the only place Mend ever holds their plaintext — and ride
      // Sealant's transient secret channel. Only revision + NAMES are stamped on the run.
      const environment = yield* projectEnvironment.snapshot(project.id).pipe(
        Effect.mapError(
          (error) =>
            new DotfilesResolveError({
              message: `project environment could not be read: ${String(error)}`,
            }),
        ),
        report,
      );
      const sealedSecrets = yield* projectSecrets.sealedForLaunch(project.id).pipe(
        Effect.mapError(
          (error) =>
            new DotfilesResolveError({
              message: `project secrets could not be read: ${String(error)}`,
            }),
        ),
        report,
      );
      // The Access policy this launch runs under: the worktree's pin (a standby: the project's
      // own policy) less every revocation that reaches it (§7.3, §8.2). Admission is
      // fail-closed: a launch whose runtime cannot hold to it is refused before anything is
      // created, never run with less (§8.3).
      const launchPolicy = launchAccessPolicyOf(
        input.accessPolicy === undefined
          ? yield* policyStore.projectPolicy(project.id)
          : pinOrStandard(input.accessPolicy),
        yield* policyStore.revocationsForProject(project.id),
      );
      // A revoked secret reaches the workspace in no form. A Brokered one never reaches its
      // environment: only its placeholder does, and its value goes to the egress proxy alone.
      const deliverable = deliverableSecrets(sealedSecrets.secrets, launchPolicy);
      const brokeredNames = deliverable.brokered.map((secret) => secret.name);
      const admissionRefusal = accessPolicyAdmissionRefusal({
        rules: launchPolicy.rules,
        runtime: input.runtime,
        dockerInside: project.workspaceImage.services.docker,
        brokeredCount: brokeredNames.length,
        brokeredNames,
        revokesHosts: launchPolicy.revokedAll || launchPolicy.revokedHosts.length > 0,
      });
      if (admissionRefusal !== null) {
        return yield* new DotfilesResolveError({ message: admissionRefusal }).pipe(report);
      }
      const brokered = yield* brokeredForLaunch(
        deliverable.brokered,
        launchPolicy,
        secretCipher.decrypt,
      ).pipe(
        Effect.mapError((error) => new DotfilesResolveError({ message: error.message })),
        report,
      );
      const networkPolicy = launchNeedsNetworkPolicy(launchPolicy, brokered.secrets.length)
        ? networkPolicyFor({
            policy: launchPolicy,
            autoHosts: yield* restrictedAutoHosts({
              projectId: project.id,
              ownerUserId,
              // A standby serves whichever harness claims it.
              harness: input.layout === undefined ? null : shape.starts,
            }),
            mirrors: yield* configuredPolicyMirrors,
            brokered: brokered.secrets,
          })
        : null;
      const secretEnv = yield* Effect.forEach(
        deliverable.direct,
        (secret) =>
          secretCipher.decrypt(secret.sealedValue).pipe(
            Effect.map((value) => [secret.name, value] as const),
            // Named by KEY only: a broken/rotated machine key must never print a value.
            Effect.mapError(
              () =>
                new DotfilesResolveError({
                  message: `secret ${secret.name} could not be unsealed with this machine's key`,
                }),
            ),
          ),
        { concurrency: 1 },
      ).pipe(
        Effect.map((pairs) => Object.fromEntries(pairs)),
        report,
      );
      // Cluster bindings ride the same one-snapshot-per-launch read: names only — the Sealant
      // worker resolves the bound objects; Mend never sees their contents.
      const clusterBindings = yield* projectClusterBindings.snapshot(project.id).pipe(
        Effect.mapError(
          (error) =>
            new DotfilesResolveError({
              message: `project cluster bindings could not be read: ${String(error)}`,
            }),
        ),
        report,
      );
      const clusterBindingNames = clusterBindings.bindings.map(
        (binding) => `${binding.kind}/${binding.objectName}`,
      );
      const channel = yield* sessionChannelLaunchEnv(sessionId, input.launchId);
      const env = {
        // The harnesses' self-updaters are off for every process in the workspace, a `claude`
        // typed in a shell included, and nothing pages; a project variable of the same name wins.
        ...HARNESS_UPDATES_OFF_ENV,
        ...NO_PAGER_ENV,
        ...Object.fromEntries(
          environment.variables.map((variable) => [variable.name, variable.value] as const),
        ),
        // Every process in the workspace, with or without a session channel: launch, standby
        // and resume all create through here.
        MEND_ORIGIN: mendOrigin,
        ...channel.env,
      };
      Object.assign(secretEnv, channel.secretEnv);
      // Capture mode (ADR-0002 "provisionWorkspace"): the executor mounts nothing — not the
      // store, the socket dir, the harness home, references, declared folders or linked
      // projects; it materialises the worktree's head capture and ships captures back. The
      // session token is the capture credential (one token, two names) and rides the create
      // request on the source, sealed by sealant into the boot env file.
      // The executor's own channels (§6.1, SLNT-1332): `capture.sock` and `session.sock` in a
      // control scope Mend names, bound before the executor can dial them. Where Mend serves the
      // control root and the runtime mounts one (Docker, host-vm), a capture executor reaches
      // Mend over them and not over the network, which a workspace on its own network, or
      // behind its egress proxy, cannot.
      // A worktree with no recorded runtime (made before the choice) runs on this server's
      // Docker, as `workspaceOnThisServersDocker` reads it; where Mend serves the control root
      // there is no other runtime with no name.
      const scopeRuntime = input.runtime ?? "docker";
      const executorScope =
        launchSockets !== null &&
        capture !== null &&
        (scopeRuntime === "docker" || scopeRuntime === "host-vm")
          ? executorScopeOf(input.launchId)
          : null;
      if (launchSockets !== null && executorScope !== null) {
        yield* launchSockets
          .bind({ scope: executorScope, launchId: input.launchId, mode: "normal" })
          .pipe(
            Effect.mapError(
              (error) =>
                new DotfilesResolveError({
                  message: `the workspace's channels to Mend could not be opened: ${error.message}`,
                }),
            ),
            report,
          );
      }
      const captureSource = yield* captureSourceFor(
        sessionId,
        channel.secretEnv,
        executorScope !== null,
      );
      const unbindScope =
        launchSockets === null || executorScope === null
          ? Effect.void
          : launchSockets.unbind(executorScope);
      // On Docker the workspace's processes reach the session channel through its socket
      // (a host VM's sealantd hands them a loopback endpoint of its own instead).
      const workspaceEnv =
        executorScope !== null && scopeRuntime === "docker"
          ? { ...env, MEND_SESSION_SOCKET: WORKSPACE_SESSION_SOCKET }
          : env;
      // The first three mounts are the store, the socket dir and the harness home — never
      // user-facing; anything past them is a reference, a declared folder or a linked project.
      if (captureSource !== null && workspaceMounts.length > 3) {
        yield* Effect.logInfo(
          "session engine: capture mode · host mounts not applied · references, folders and linked projects stay on this machine",
        ).pipe(Effect.annotateLogs({ sessionId, mounts: workspaceMounts.length }));
      }
      const environmentManifest = {
        environmentRevision: environment.revision,
        environmentVariableNames: environment.variables.map((variable) => variable.name),
        secretRevision: sealedSecrets.revision,
        secretNames: sealedSecrets.secrets.map((secret) => secret.name),
        clusterBindingRevision: clusterBindings.revision,
        clusterBindingNames,
        clusterServiceAccount: clusterBindings.serviceAccount,
      };
      return {
        selectedReferences,
        declaredMounts,
        linkedProjects,
        workspaceMounts,
        workspaceImage,
        personLaunch,
        dotfilesRepository,
        dotfilesSnapshotSha,
        dotfilesArchives,
        dotfilesNotApplied,
        launchPolicy,
        brokered,
        networkPolicy,
        secretEnv,
        clusterBindings,
        clusterBindingNames,
        env,
        scopeRuntime,
        executorScope,
        captureSource,
        unbindScope,
        workspaceEnv,
        environmentManifest,
      };
    });

    const provisionWorkspace = Effect.fn("SessionEngine.provisionWorkspace")(function* (
      input: ProvisionWorkspaceInput,
    ) {
      const { project, sessionId, socketDir, shape, ownerUserId } = input;
      // The project's own image. What a runtime can run is sealant's to say: it refuses a create
      // it cannot run, before anything is reserved (sealant#633).
      // The Boat account this workspace runs in and is billed to, for its whole life: the
      // owner's own key in the organization (SLNT-797), else the organization's (SLNT-790), else
      // none (the server's). A standby asks as its owner, the person whose launch claims it.
      const boatKey =
        input.runtime === "boat"
          ? yield* boatKeys.launchKey(project.organizationId, ownerUserId)
          : null;
      const boatAccountId = boatKey?.sealantBoatAccountId ?? null;
      const launchLayout = input.layout?.launch ?? input.standbyPerson ?? SHARED_AS_BEFORE;
      const report = reportFailuresTo(input.onFailure);
      const {
        selectedReferences,
        declaredMounts,
        linkedProjects,
        workspaceMounts,
        workspaceImage,
        personLaunch,
        dotfilesRepository,
        dotfilesSnapshotSha,
        dotfilesArchives,
        dotfilesNotApplied,
        launchPolicy,
        brokered,
        networkPolicy,
        secretEnv,
        clusterBindings,
        clusterBindingNames,
        env,
        scopeRuntime,
        executorScope,
        captureSource,
        unbindScope,
        workspaceEnv,
        environmentManifest,
      } = yield* resolveLaunchInputs(input, report);
      // The capture owner map of a person launch (docs/adr/0016, decision 8), on its capture
      // source: sealantd restores each person's saved directory as theirs and the worktree to
      // the group. A shared launch sends none, and builds or reads nothing for one.
      const ownerMap =
        input.standbyPerson !== undefined
          ? standbyOwnerMapOf(input.standbyPerson.launcher)
          : launchLayout.layout === "person" && input.layout !== undefined
            ? yield* captureOwnerMapOf(launchLayout, input.layout.worktreeId)
            : null;
      const withLayoutOptions = (options: CreateOptions): CreateOptions =>
        ownerMap === null ? options : personPlatform.withOwnerMap(options, ownerMap);
      // A person launch's logins go into the launcher's own home, never `$HOME` and the
      // environment (docs/adr/0016, decision 5): decided by the layout alone, and a person
      // launch that could not send it is refused rather than run with the logins elsewhere.
      const credentialsHome =
        launchLayout.layout === "person"
          ? {
              path: linuxHomeOf(launchLayout.launcher),
              uid: launchLayout.launcher.uid,
              gid: MEND_GROUP.gid,
            }
          : undefined;
      // Remote-SSH is the launcher's (decision 10): the person whose launch started this
      // workspace, this create's (after it stops, whoever launches the next one; not the
      // worktree's first session's owner). The create is made as their Sealant user, so sealant's
      // gateway admits them and nobody else, and runs the session as their own user, the uid of
      // their `credentialsHome` (Mend names none), which prepare makes. sealant checks it against
      // the person their Sealant user is bound to (bound here, once); without that binding the
      // create asks nothing and Remote-SSH stays root, said on the line. A fallback to one shared
      // home sets it back to root (`settlePrepare`).
      const sshOwnerAnswer =
        credentialsHome !== undefined && launchLayout.layout === "person"
          ? yield* personPlatform.sshAsOwnerFor({
              accountId: launchLayout.launcher.accountId,
              uid: launchLayout.launcher.uid,
              home: credentialsHome.path,
            })
          : ("not-taken" as const);
      const sshAsOwner = sshOwnerAnswer === "yes";
      if (credentialsHome !== undefined && input.createKey === undefined) {
        return yield* layoutRefused(
          "This launch runs each person as their own user and has no create key to send the launcher's home with, so nothing was created.",
        );
      }
      let createAsked = false;
      const createWorkspace = (credentials: WorkspaceCredentialsOptions | undefined) =>
        Effect.suspend(() => {
          if (createAsked || input.createKey === undefined) return Effect.void;
          createAsked = true;
          return input.createKey.onAsking;
        }).pipe(
          Effect.andThen(
            sealant.createWorkspace(
              withLayoutOptions({
                ...(input.runtime === null ? {} : { runtime: input.runtime }),
                ...(boatAccountId === null ? {} : { boatAccountId }),
                ...(input.resources === undefined ? {} : { resources: input.resources }),
                // Standby (ADR-0001, sealantd ADR-0014): the ROOT is mounted, hidden; /workspace/repo
                // does not exist until the launch binds it to one worktree. Neither Docker nor
                // Kubernetes can add a mount later, and this is what lets a pooled workspace serve
                // any worktree of the project. Capture (ADR-0002): no mounts at all.
                ...(captureSource === null
                  ? {
                      source: { kind: "standby", rootPath: worktreesRootOf(project.storePath) },
                      ...(workspaceMounts.length === 0 ? {} : { mounts: workspaceMounts }),
                    }
                  : captureSource),
                harness: shape.harness,
                name: `mend-${sessionId.slice(0, 8)}`,
                ...(workspaceImage.mode === "custom"
                  ? { baseImage: workspaceImage.baseImage }
                  : { os: workspaceImage.os }),
                ...(workspaceImage.mode === "family" && workspaceImage.shell !== "bash"
                  ? { shell: workspaceImage.shell }
                  : {}),
                ...(dotfilesArchives.length === 0 || personLaunch
                  ? {}
                  : {
                      dotfiles: {
                        archives: dotfilesArchives.map((archive) => ({
                          data: archive.data,
                          manager: archive.manager,
                          bootstrap: archive.bootstrap,
                        })),
                      },
                    }),
                packages: workspaceImagePackages(workspaceImage),
                services: workspaceImage.services,
                env: workspaceEnv,
                ...(Object.keys(secretEnv).length === 0 ? {} : { secretEnv }),
                ...(executorScope === null
                  ? {}
                  : {
                      controlScope: executorScope,
                      ...(scopeRuntime === "docker"
                        ? { executorSockets: { capture: true, session: true } }
                        : {}),
                    }),
                // Access policies (§8.4): only when the policy needs the workspace's egress
                // proxy, so a Standard launch is created exactly as before.
                ...(networkPolicy === null ? {} : { networkPolicy }),
                ...(brokered.secrets.length === 0
                  ? {}
                  : {
                      brokeredSecrets: brokeredSecretsFor(brokered.secrets),
                      brokeredSecretValues: brokered.values,
                    }),
                // Cluster bindings (and the Docker service above) pass through unconditionally — no
                // Mend-side capability pre-check. The platform validates at create: a runtime that
                // cannot serve them refuses synchronously with a stable code
                // (`runtime-env-references-unsupported`, `workspace-docker-unsupported`), mapped to
                // a readable refusal below.
                ...(clusterBindings.bindings.length === 0
                  ? {}
                  : {
                      envFrom: clusterBindings.bindings.map((binding) => ({
                        kind: binding.kind,
                        name: binding.objectName,
                      })),
                    }),
                ...(clusterBindings.serviceAccount === null
                  ? {}
                  : { kubernetes: { serviceAccountName: clusterBindings.serviceAccount } }),
                // Belt for every path that forgets to stop: the platform reaper.
                ttl: "12h",
                // Requires the platform at 0.7.1+ (sealant#114): 0.7.0 dropped every
                // mount create that carried credentials at the worker's blueprint parse.
                ...(credentials === undefined ? {} : { credentials }),
              }),
              input.createKey === undefined
                ? undefined
                : {
                    idempotencyKey: input.createKey.key,
                    launchId: input.launchId,
                    ...(credentialsHome === undefined ? {} : { credentialsHome }),
                    ...(sshAsOwner ? { sshAsOwner: true as const } : {}),
                  },
              input.watchCreate,
            ),
          ),
        );
      // The attempt the create answered: what the launcher's home holds in a person launch.
      let createdWith: WorkspaceCredentialsOptions | undefined = undefined;
      // Logins no launch carries (a Claude key): a person launch's first process puts them.
      const deferred = new Set<LoginProvider>();
      // The logins a person launch may not start without; a shared launch steps down past any.
      const needed = credentialsHome === undefined ? [] : loginNeedOf(shape.starts).required;
      const createWithCredentialFallback = (
        attempts: ReadonlyArray<WorkspaceCredentialsOptions | undefined>,
      ): Effect.Effect<WorkspaceRef, SealantPlatformError> => {
        const [credentials, ...remaining] = attempts;
        /** The ladder's next attempt after sealant refused this one, or the refusal. */
        const afterRefusal = (error: SealantPlatformError) => {
          const without =
            credentialsHome === undefined ? null : withoutLaunchRefusedLogin(error, attempts);
          if (without !== null) {
            deferred.add(without.provider);
            return createWithCredentialFallback(without.attempts);
          }
          // A shared launch's own Claude login that is a key is refused, never stepped past.
          const next =
            credentialsHome === undefined && sharedHomeKeyRefusal(error, shape.starts) !== null
              ? null
              : nextCreateAttempts(error, remaining, needed);
          if (next === null) return Effect.fail(error);
          return Effect.logWarning("session engine: retrying with fewer connected accounts").pipe(
            Effect.annotateLogs({ sessionId, error: error.message }),
            Effect.andThen(createWithCredentialFallback(next)),
          );
        };
        return createWorkspace(credentials).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              createdWith = credentials;
            }),
          ),
          Effect.catch(afterRefusal),
        );
      };
      // A missing harness account must not discard a valid GitHub account (and vice versa).
      // Try the complete identity first, then each useful subset before interactive auth. A
      // person launch never steps below its harness's own login (docs/adr/0016, decision 5):
      // sealant refusing that account refuses the launch, in a join's words, before anything runs.
      const workspace = yield* createWithCredentialFallback(
        credentialsHome === undefined
          ? shape.credentialAttempts
          : personCreateAttempts(shape.credentialAttempts, shape.starts),
      ).pipe(
        // No executor exists to dial them: the scope's sockets close with the create, however it
        // ended.
        Effect.onError(() => unbindScope),
        Effect.mapError((error) =>
          credentialsHome === undefined
            ? (sharedHomeKeyRefusal(error, shape.starts) ?? error)
            : (createLoginRefusal(error, shape.starts) ?? error),
        ),
        // The platform's typed code IS Mend's capability check (a config flag could lie): the
        // workspace runtime refused the request synchronously — no workspace exists, no build
        // queued. Restate it naming what was refused, observationally.
        // Boat's refusals, and sealant's refusals of a Boat workspace before anything ran, in the
        // words of the one table (SLNT-793): what happened, who can fix it, what to do. Boat's own
        // code and request id go to the log, never to the session.
        Effect.tapError((error) =>
          !(error instanceof SealantPlatformError) || error.boat === undefined
            ? Effect.void
            : Effect.logWarning(
                `session engine: ${boatFailureLogLine(error.boat)} · session ${sessionId} · ${boatAccountId === null ? "server's Boat key" : `${boatKey?.decidedBy === "person" ? "its owner's own" : "organization's"} Boat key, Sealant account ${boatAccountId}`}`,
              ),
        ),
        Effect.mapError((error) => {
          if (!(error instanceof SealantPlatformError)) return error;
          const problem = input.runtime === "boat" ? boatProblemOf(error) : null;
          if (problem !== null) {
            return new SealantPlatformError({
              code: error.code,
              status: error.status,
              cause: error.cause,
              ...(error.provider === undefined ? {} : { provider: error.provider }),
              ...(error.boat === undefined ? {} : { boat: error.boat }),
              // Whose key decided, as the session records it (`Session.boatKey`).
              message: boatProblemText(problem, {
                holder: boatKey?.decidedBy ?? "server",
                place: "launch",
              }),
            });
          }
          if (error.code === "runtime-env-references-unsupported") {
            return new SealantPlatformError({
              code: error.code,
              status: error.status,
              cause: error.cause,
              message:
                `launch refused · ${clusterBindingNames.join(", ")}` +
                (clusterBindings.serviceAccount === null
                  ? ""
                  : ` · service account ${clusterBindings.serviceAccount}`) +
                " · cluster bindings do not resolve on this deployment's workspace runtime — remove them in project setup to launch here",
            });
          }
          if (error.code === "workspace-docker-unsupported") {
            return new SealantPlatformError({
              code: error.code,
              status: error.status,
              cause: error.cause,
              message: `launch refused · Docker · ${error.message}`,
            });
          }
          return error;
        }),
        // A person launch refused for its owner map (sealant#333): Mend's words, the image's
        // answer recorded, the worktree as the ADR says (docs/adr/0016, decisions 13 and 14).
        Effect.catch((error) =>
          launchLayout.layout === "person" && error instanceof SealantPlatformError
            ? layoutSteps
                .refusedOwnerMap({ layout: launchLayout, launchId: input.launchId, error })
                .pipe(Effect.flatMap((mapped) => Effect.fail(mapped ?? error)))
            : Effect.fail(error),
        ),
        report,
        Effect.onInterrupt(() =>
          input.onFailure("workspace provisioning was interrupted").pipe(
            Effect.ignore({
              log: "Warn",
              message: "session engine: a provisioning failure was not reported",
            }),
          ),
        ),
      );
      if (input.onCreated !== undefined) yield* input.onCreated(workspace);
      // The organization's revocations, held by sealant per workspace, before anything runs in
      // this one (§7.3): a revoked host stays refused and `all` takes even the automatic hosts.
      // A workspace that could not be told, or whose proxy would only hear it at its next start,
      // is not used: the launch is refused rather than run with what was revoked.
      const carried = revocationsToCarry(launchPolicy);
      if (carried !== null) {
        const refuseRevocation = (message: string) =>
          (input.abandon === undefined
            ? sealant.stopWorkspace(workspace.id).pipe(
                Effect.ignore({
                  log: "Warn",
                  message: "session engine: stop workspace failed; skipped",
                }),
              )
            : input.abandon(workspace, message)
          ).pipe(Effect.andThen(Effect.fail(new DotfilesResolveError({ message }))), report);
        const answer = yield* sealant.revokeAccess(workspace.id, carried).pipe(Effect.result);
        if (Result.isFailure(answer)) {
          return yield* refuseRevocation(
            `The organization's revocations could not be given to this workspace, so it was not used: ${answer.failure.message}`,
          );
        }
        if (answer.success.enforcement === "next-start") {
          return yield* refuseRevocation(
            "The organization's revocations would reach this workspace only at its next start, so it was not used.",
          );
        }
      }
      // A capture-mode standby admits no writer until it is claimed (review 2026-09-28 e2e9
      // F-B, sealantd#121): an exec clears sealantd's unclaimed marker, and a standby that ran
      // one reads as holding a session's work — a failed replan wedged its launch and a pool
      // shrink never released it. Its setup commands and tools run at claim, after the replan.
      const prepared =
        input.deferPreparation === true
          ? null
          : yield* prepareExecutor({
              sessionId,
              purpose: input.purpose ?? null,
              workspace,
              workspaceImage,
              captured: captureSource !== null,
              restoredFrom: input.restoredFrom ?? null,
              onFailure: input.onFailure,
              ...(input.abandon === undefined ? {} : { abandon: input.abandon }),
              ...(input.warmHarness === undefined ? {} : { warmHarness: input.warmHarness }),
              ...(input.layout === undefined ||
              (launchLayout.layout === "shared" && !launchLayout.recorded)
                ? {}
                : {
                    layout: {
                      launch: launchLayout,
                      launchId: input.launchId,
                      worktreeId: input.layout.worktreeId,
                      fallback: {
                        credentials: createdWith,
                        asked: shape.credentialAttempts[0],
                        deferred: [...deferred],
                        harness: input.warmHarness ?? null,
                        dotfiles: dotfilesArchives.map((archive) => ({
                          data: archive.data,
                          manager: archive.manager,
                          bootstrap: archive.bootstrap,
                        })),
                      },
                    },
                  }),
            });
      const remoteSsh: RemoteSsh = sshOwnerAnswer === "yes" ? "owner" : sshOwnerAnswer;
      return {
        workspace,
        workspaceImage,
        /** Which Boat key the workspace was created on; null off Boat. */
        boatKey: boatKey?.decidedBy ?? null,
        /** The capture the setup commands were skipped for (`prepareExecutor`); null when they ran. */
        setupSkippedFrom: prepared?.setupSkippedFrom ?? null,
        /** What prepare found the executor runs (docs/adr/0016); a standby's is `shared`. */
        executorLayout: prepared?.layout ?? ("shared" as const),
        /** Why a person prediction fell back to shared, for the session line. */
        layoutFallback: prepared?.fallback ?? null,
        /**
         * Who Remote-SSH runs as (docs/adr/0016, decision 10): the launcher's own user, or root
         * for its reason. Kept on a standby (`HotWorkspace.remoteSsh`) for its claim.
         */
        remoteSsh,
        /**
         * The logins the create wrote, the ladder's answered attempt: a person standby's claim
         * takes them as its launcher's home's (`standbyLogins`).
         */
        createdWith,
        /** People whose restored opencode database prepare found (decision 8a). */
        opencodeRestored: prepared?.opencode ?? [],
        environmentManifest,
        dotfiles: {
          repository:
            dotfilesRepository === null
              ? null
              : { url: dotfilesRepository.url, ref: dotfilesRepository.ref },
          snapshotSha: dotfilesSnapshotSha,
          // Decision 1's fallback to `/root` applies no dotfiles: each source says why.
          notApplied: withDotfilesNotApplied(
            dotfilesNotApplied,
            { repository: dotfilesRepository, snapshotSha: dotfilesSnapshotSha },
            prepared?.dotfilesNotApplied ?? null,
          ),
        },
        /**
         * A person launch's dotfiles, applied as the launcher once prepare has made them
         * (`deliverToPerson`), never at boot; empty where the platform cannot (docs/adr/0016).
         */
        personDotfiles: personLaunch ? dotfilesArchives : [],
        referenceMounts: selectedReferences.map(
          (reference) =>
            new SessionReferenceMount({
              name: reference.name,
              mountPath: `/workspace/ref/${reference.name}`,
              sha: reference.headSha,
            }),
        ),
        extraMounts: [
          ...declaredMounts.map(
            (mount) =>
              new SessionExtraMount({
                name: mount.name,
                hostPath: mount.hostPath,
                mountPath: `/workspace/home/${mount.name}`,
                readOnly: mount.readOnly,
              }),
          ),
          // A linked project rides as a read-write extra mount on the record: what the agent
          // could change, and where — the linked project's own worktree. A capture executor
          // mounts nothing, so nothing is recorded there (docs/adr/0011 "Linked projects"):
          // the record and the agent's note name only what the workspace holds.
          ...(captureSource !== null
            ? []
            : linkedProjects.map(
                ({ link, linked }) =>
                  new SessionExtraMount({
                    name: `repos/${link.name}`,
                    hostPath: worktreePathOf(linked.storePath, link.worktreeName),
                    mountPath: linkedProjectMountPath(link.name),
                    readOnly: false,
                  }),
              )),
        ],
      };
    });

    /**
     * What mounts at `/workspace/home/<name>`: the operator's host mounts, then the organization
     * folders the project selected (docs/adr/0003-organizations-and-tenancy.md). Both share one
     * shape; a folder's host path is its directory in the store.
     */
    const declaredMountsOf = Effect.fnUntraced(function* (project: Project) {
      const hostMounts = yield* projectMounts
        .listForProject(project.id)
        .pipe(Effect.orElseSucceed(() => []));
      const selectedFolders = yield* foldersRepo
        .listForProject(project.id)
        .pipe(Effect.orElseSucceed(() => []));
      return [
        ...hostMounts.map((mount) => ({
          name: mount.name,
          hostPath: mount.hostPath,
          readOnly: mount.readOnly,
        })),
        ...selectedFolders.map(({ folder, selection }) => ({
          name: selection.name,
          hostPath: folder.path,
          readOnly: selection.readOnly,
        })),
      ];
    });

    /**
     * The one gate in front of what a co-located workspace mounts (docs/GIT-ACCESS.md,
     * "Credentials in repository URLs"): the project's store, every selected reference and every
     * linked project's store, git config included, must hold no login, token or include, or the
     * caller is refused with the message a person may read, the commands in the server log.
     * Every path that hands a workspace a worktree calls it before it does: a new workspace
     * (`provisionWorkspace`: a launch, a resume, a join, a standby warming), the claim of a
     * standby at provision, and the adoption of a claimed standby at launch (review 6 of
     * mend#640). Capture mode mounts none of them: it passes.
     */
    const refuseWorkspaceRepositories = Effect.fnUntraced(function* (
      project: Project,
      ownerUserId: string | null,
    ) {
      if (captureStoreOn) return;
      // A read that fails ends the provision before anything is mounted: a reference or a linked
      // project this could not list is never mounted unchecked (fail closed). Both reads are typed
      // infallible, so a database failure arrives as a defect and fails the request.
      const selectedReferences = yield* references.listForProject(project.id);
      yield* projectLinks.listForProject(project.id);
      const linkedProjects = yield* resolveLinkedProjects(project, ownerUserId);
      yield* Effect.forEach(
        [
          { repository: `project ${project.name}`, gitDir: project.storePath },
          ...selectedReferences.map((reference) => ({
            repository: `reference ${reference.name}`,
            gitDir: reference.path,
          })),
          ...linkedProjects.map(({ linked }) => ({
            repository: `project ${linked.name}`,
            gitDir: linked.storePath,
          })),
        ].filter(({ gitDir }) => existsSync(gitDir)),
        ({ repository, gitDir }) => refuseRemoteCredentials(gitDir, repository),
        { discard: true },
      ).pipe(
        // The launch-input refusal every caller already answers with its message.
        Effect.mapError((error) => new DotfilesResolveError({ message: error.stderr })),
      );
    });

    /**
     * The project's links with their projects, as the session owner may use them
     * (docs/adr/0003): a link to a vanished project, a project in another organization, or one
     * the owner cannot see (a teammate's private project, say) is skipped with a warning, and
     * the session runs without that mount. Checked at every provision, claim and restore, so
     * access that changed after the link was made is honored.
     */
    const resolveLinkedProjects = Effect.fnUntraced(function* (
      project: Project,
      ownerUserId: string | null,
    ) {
      const links = yield* projectLinks
        .listForProject(project.id)
        .pipe(Effect.orElseSucceed(() => []));
      if (links.length === 0) return [];
      const owner = ownerUserId;
      const membership =
        owner === null ? null : yield* organizations.membershipIn(project.organizationId, owner);
      const resolved: Array<{ readonly link: ProjectLink; readonly linked: Project }> = [];
      for (const link of links) {
        const linked = yield* projects
          .byId(link.linkedProjectId)
          .pipe(Effect.catchTag("ProjectNotFoundError", () => Effect.succeed(null)));
        if (linked === null) continue;
        const usable = canUseLink(
          project,
          linked,
          owner === null || membership === null
            ? null
            : {
                userId: owner,
                organizationId: membership.organization.id,
                role: membership.role,
              },
        );
        if (usable) {
          resolved.push({ link, linked });
        } else {
          yield* Effect.logWarning(
            "session engine: linked project skipped · the session owner cannot see it",
          ).pipe(Effect.annotateLogs({ projectId: project.id, link: link.name }));
        }
      }
      return resolved;
    });

    /**
     * Bind every linked project's worktree at its mount path (ADR-0001). Best-effort per
     * link: a worktree that no longer exists leaves that path unbound and a warning, never a
     * failed launch — the session's own repository is unaffected.
     */
    const bindLinkedProjects = Effect.fnUntraced(function* (
      workspace: WorkspaceRef,
      project: Project,
      ownerUserId: string | null,
    ) {
      for (const { link, linked } of yield* resolveLinkedProjects(project, ownerUserId)) {
        const worktree = yield* worktreesRepo.byName(linked.id, link.worktreeName);
        const outcome: Effect.Effect<unknown, Error | SealantPlatformError> =
          worktree === null
            ? Effect.fail(new Error(`${linked.name} has no worktree named ${link.worktreeName}`))
            : sealant.bindWorkspace(workspace.id, {
                mountPath: linkedProjectMountPath(link.name),
                subpath: worktree.directory,
              });
        yield* outcome.pipe(
          Effect.catch((error) =>
            Effect.logWarning("session engine: linked project not bound").pipe(
              Effect.annotateLogs({
                projectId: project.id,
                link: link.name,
                error: String(error),
              }),
            ),
          ),
        );
      }
    });

    /**
     * A person launch's capture owner map (docs/adr/0016, decision 8): every person prepare may
     * make, and the change's owner (the owner of the worktree's first session) for the
     * worktree. Built only where the platform can hand it over.
     */
    const captureOwnerMapOf = Effect.fnUntraced(function* (
      layout: Extract<LaunchLayout, { readonly layout: "person" }>,
      worktreeId: WorktreeId,
    ) {
      const people = [layout.launcher, ...layout.members];
      const first = (yield* sessions.listForWorktree(worktreeId))
        .filter((member) => member.ownerUserId !== null)
        .toSorted((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];
      const owner =
        first?.ownerUserId === undefined || first.ownerUserId === null
          ? layout.launcher
          : (people.find((person) => person.accountId === first.ownerUserId) ??
            (yield* harnessLayouts
              .ensureIdentity(first.ownerUserId)
              .pipe(Effect.orElseSucceed(() => layout.launcher))));
      return {
        gid: MEND_GROUP.gid,
        worktreeUid: owner.uid,
        people: people.map((person) => ({ id: person.accountId, uid: person.uid })),
      } satisfies CaptureOwnerMap;
    });

    return WorkspaceCreates.of({
      refuseWorkspaceRepositories,
      provisionWorkspace,
      bindLinkedProjects,
      declaredMountsOf,
      resolveLinkedProjects,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    WorkspaceCreates,
    never,
    | PersonDotfiles
    | ExecutorPrep
    | SealantClient
    | SessionsRepo
    | BoatKeysRepo
    | SkillsRepo
    | ProjectsRepo
    | WorktreesRepo
    | ReferencesRepo
    | ProjectMountsRepo
    | ProjectLinksRepo
    | OrganizationsRepo
    | FoldersRepo
    | AccessPolicyStore
    | ProjectEnvironmentRepo
    | ProjectSecretsRepo
    | ProjectClusterBindingsRepo
    | SecretCipher
    | HarnessLayoutsRepo
    | PersonLayoutPlatform
    | SessionPrincipals
    | CaptureLaunchSetup
    | ExecutorLayouts
    | ExecutorWiring
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    WorkspaceCreates,
    never,
    | SealantClient
    | BoatKeysRepo
    | SkillsRepo
    | ProjectsRepo
    | WorktreesRepo
    | ReferencesRepo
    | ProjectMountsRepo
    | ProjectLinksRepo
    | OrganizationsRepo
    | FoldersRepo
    | AccessPolicyStore
    | ProjectEnvironmentRepo
    | ProjectSecretsRepo
    | ProjectClusterBindingsRepo
    | SecretCipher
    | HarnessLayoutsRepo
    | PersonLayoutPlatform
    | UserDotfilesRepo
    | DotfilesStore
    | DotfilesCloner
    | SourcePolicy
    | InstanceRolesRepo
    | HarnessLayoutConfig
    | SessionChannelTokensRepo
    | UserGitAuthorRepo
    | ResourceRuntime
    | CaptureDrainPolicy
    | SetupRunsRepo
    | McpServersRepo
    | DopplerRepo
    | HotWorkspacesRepo
    | SessionRepository
    | UserAgentLoginsRepo
    | (
        | SessionsRepo
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | NetworkConfig
      )
    | SessionHistoryRepo
    | AgentMemoryRepo
    | SessionProcessesRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          PersonDotfiles.layer,
          ExecutorWiring.layer,
          CaptureLaunchSetup.layer,
          SessionPrincipals.layer,
          ExecutorLayouts.layer,
          ExecutorPrep.layer,
        ),
      ),
    ),
  );
}
