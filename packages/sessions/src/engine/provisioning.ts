import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import {
  prepareNativeHistorySeed,
  type AgentStartOptions,
  nativeHistoryPaths,
  NativeHistoryError,
  rewriteNativeConversation,
} from "@mend/agent-protocol";
import type {
  OrganizationSettingsRepo,
  SessionChannelTokensRepo,
  HotWorkspacesRepo,
  UserAgentLoginsRepo,
  SetupRunsRepo,
  ServiceForwardsRepo,
  SessionRunsRepo,
  SessionPagesRepo,
  ServiceObservationsRepo,
  PreviewsRepo,
  WorktreeChangesRepo,
  CheckpointsRepo,
} from "@mend/db";
import {
  whileAdmitted,
  type McpSignInObserved,
  type McpSignInKept,
  type SealedMcpServer,
  SessionsRepo,
  UserDotfilesRepo,
  InstanceRolesRepo,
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
  ProjectServiceRecipesRepo,
  UserGitAuthorRepo,
  RemovalFencesRepo,
  PiProfilesRepo,
  AgentMemoryRepo,
  SessionProcessesRepo,
  SecretFilesRepo,
  DopplerRepo,
  McpServersRepo,
  HarnessLayoutsRepo,
  ImportedConversationsRepo,
  SessionHistoryRepo,
  AgentConversationRepo,
  SessionRepositoriesRepo,
  ScreensRepo,
  ServicesRepo,
} from "@mend/db";
import {
  type SessionId,
  type WorkspaceImage,
  type WorktreeId,
  type SessionRuntime,
  workspaceImagePackages,
  SealantWorkspaceId,
  type OrganizationId,
  imageHasScreen,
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
  type SessionRepository as SessionRepositoryRow,
  type Session,
  reservedSecretFileRoot,
  DOPPLER_CONFIG_PATH,
  dopplerConfigContents,
  type McpTransport,
  mcpServerNameIssue,
  McpServerName,
  type SessionDotfiles,
  AGENT_PROCESS_KINDS,
  sharesControl,
  isTextConversationFile,
  isConversationTranscript,
  type SessionProcess,
  canNestRepository,
  nestedRepositoryPath,
  isRepositoryName,
  repositoryPath,
  isLiveAgentProcess,
  mcpServerUrlIssue,
  McpServerUrl,
  type BoatProblem,
  isBoatLaunchRefusalCode,
  type LinuxIdentity,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  forkSealantBackground,
  type LoginProvider,
  SealantPlatformError,
  type ProcessUser,
  type DotfilesArchive,
  type DotfilesBootstrap,
  type DotfilesApplied,
  type PlacedLogins,
  type PlacedLogin,
  asSealantUser,
  type CaptureOwnerMap,
  SealantClient,
  PersonLayoutPlatform,
  type WorkspaceRef,
} from "@mend/sealant";
import type { DeploymentConfig, MendKeys, AgentBridge } from "@mend/store";
import {
  harnessHomePathOf,
  worktreesRootOf,
  worktreePathOf,
  refuseRemoteCredentials,
  type SecretCipherError,
  processStatePathOf,
  decodeManifest,
  listCaptureFiles,
  BlobStore,
  readCaptureFileBytes,
  unsupportedRepositoryReason,
  GitError,
  SourcePolicy,
  DotfilesStore,
  SecretCipher,
} from "@mend/store";
import { inOwnTrace } from "@mend/telemetry";
import {
  type WorkspaceCredentialsOptions,
  type CreateOptions,
  type Harness,
  codex,
  claudeCode,
  antigravity,
  opencode,
} from "@sealant/sdk";
import {
  Effect,
  Cause,
  Result,
  Exit,
  Clock,
  Option,
  Duration,
  Fiber,
  Deferred,
  Schema,
  Layer,
  Scope,
} from "effect";
import * as Context from "effect/Context";

import { brokeredForLaunch, configuredPolicyMirrors } from "../access-policy-enforcement.ts";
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
} from "../access-policy.ts";
import {
  planAgentMemory,
  AGENT_MEMORY_DELIVERED,
  materializeAgentMemory,
  deliverAgentMemoryExec,
  parseAgentMemoryOutcomes,
  mapAgentMemoryPlan,
  agentMemoryHandoverKeptDir,
  handOverAgentMemoryExec,
} from "../agent-memory.ts";
import { harnessWarmupArgv } from "../agent-start.ts";
import { workspaceRemoteUrl } from "../capture-remotes.ts";
import type { CaptureRuntime } from "../capture-runtime.ts";
import { CaptureDrainPolicy } from "../capture-runtime.ts";
import { claudePlanFileArgv } from "../claude-plan-file.ts";
import { CLAUDE_AGENT_HOOKS } from "../claude-settings.ts";
import {
  withholdCodexThreadsExec,
  codexMemoryMayStayOn,
  summarisedThreads,
  storedCodexDatabase,
  storedCodexThreadLines,
  type CodexRevision,
  type RolloutFacts,
  readRolloutFacts,
  planCodexCarry,
  prepareCarriedConversations,
  materializeCarriedConversations,
  carryConversationsExec,
  CARRIED_INCOMING,
  parseCarryOutcomes,
} from "../codex-memory.ts";
import {
  claudeSettingsOf,
  isConversationHarness,
  type ConversationHarness,
  conversationDirOf,
  conversationHomeOf,
} from "../conversation-home.ts";
import { DotfilesResolveError, snapshotArchive, DotfilesCloner } from "../dotfiles.ts";
import {
  executorScopeOf,
  WORKSPACE_SESSION_SOCKET,
  LaunchExecutorSockets,
} from "../executor-sockets.ts";
import { gitAuthorConfigArgv } from "../git-author.ts";
import {
  type LaunchLayout,
  SHARED_AS_BEFORE,
  type PrepareOutcome,
  layoutRefused,
  loginNeedOf,
  withoutLaunchRefusedLogin,
  sharedHomeKeyRefusal,
  nextCreateAttempts,
  personCreateAttempts,
  createLoginRefusal,
  type PersonHome,
  HarnessLayoutConfig,
} from "../harness-layout-steps.ts";
import { processUserOf, PEOPLE_DIR, savedDirOf } from "../harness-layout.ts";
import {
  codexSystemConfigScript,
  HARNESS_UPDATES_OFF_ENV,
  NO_PAGER_ENV,
  launchesCodex,
} from "../harness-seeds.ts";
import {
  HARNESS_HOME_MOUNT_PATH,
  relocateHarnessHomeScript,
  HarnessStateIOError,
  HarnessStateCommandError,
  readHarnessStateManifest,
  CARRIED_TRANSCRIPTS,
} from "../harness-state.ts";
import { makeHeadPeopleCheck } from "../head-people.ts";
import { historyBindingPaths } from "../history-binding.ts";
import {
  type McpPerson,
  PersonalMcp,
  withheldMcpWords,
  personalMcpWithheldWords,
  personalMcpWords,
  personalMcpDir,
  planPersonalMcp,
  piMcpJsonWith,
  type UnsealedMcpServer,
} from "../mend-mcp/personal.ts";
import { signInEntryOf, type ServerSignIns, claudeSignInsFileOf } from "../mend-mcp/sign-ins.ts";
import { type ConvertedNativeSession } from "../native-convert.ts";
import { nativeSeedProbeArgv, nativeHistoryReadArgv } from "../native-fork-seed.ts";
import {
  DOTFILES_NOT_PER_PERSON,
  DOTFILES_NOT_ON_BOAT_SHARED,
  FIRST_PROCESS_DONE,
  PERSON_SKILLS_MANIFEST,
  PERSON_SKILLS_DIGESTS,
  personSavedPathOf,
  personMemoryInPlace,
  personPlacesOf,
  opencodeDatabaseOf,
  opencodeScrubArgv,
  parseOpencodeScrub,
  opencodeScrubFailedWords,
  parsePersonRecords,
  personRecordsExec,
  personLinksScript,
  parseDisplacedLinks,
  dotfilesRefusalWords,
  DOTFILES_STILL_APPLYING,
  DOTFILES_STILL_APPLYING_WORDS,
  DOTFILES_LANDED_LATE_WORDS,
  dotfilesNotAppliedWords,
  BOOTSTRAP_RUNNING_WORDS,
  DOTFILES_APPLY_BOUND_MS,
  BOOTSTRAP_WAIT_BOUND_MS,
  BOOTSTRAP_STILL_RUNNING_WORDS,
  bootstrapFinishedLateWords,
  type PersonRecord,
} from "../person-deliveries.ts";
import { conversationFilesOf, personalPlaceOf } from "../person-readers.ts";
import {
  planPiProfile,
  materializePiProfile,
  preparePiProfileExec,
  piProfileKeptDir,
  piProfileFilesToWrite,
  PI_PROFILE_HOME_DIR,
  PI_PROFILE_SECRET_FILE,
  type PiProfilePlan,
} from "../pi-profile.ts";
import { type PickupBinding } from "../pickup-tickets.ts";
import { OPENCODE_PRE_RELEASE_REFUSAL } from "../pre-release.ts";
import {
  WORKSPACE_MEND_TOML_SCRIPT,
  parseWorkspaceMendToml,
  EMPTY_MEND_TOML,
  readMendToml,
  type MendTomlFile,
  RecipeFileError,
  resolveDeclarations,
  mendTomlName,
  MEND_TOML,
} from "../recipes.ts";
import { declarationsNote } from "../resource-tables.ts";
import type { ResourceRuntime } from "../resources/runtime.ts";
import { ResourceStatusReads } from "../resources/status-reads.ts";
import { type ScreenUser } from "../screen/script.ts";
import {
  secretFilesDeliveredExec,
  decodeSecretFilesRecord,
  secretFilesSetAsideExec,
  parseSecretFileOutcomes,
  encodeSecretFilesRecord,
  secretFilesRecordExec,
  SECRET_FILES_SET_ASIDE,
  planSecretFiles,
  type SecretFileOutcome,
  secretFilesPickupExec,
  secretFilesCleanupExec,
  secretFilesRemoveExec,
  type SecretFilesRecord,
  foldSecretFileOutcomes,
} from "../secret-files.ts";
import type { ServiceHost } from "../service-host.ts";
import { WORKSPACE_REPO } from "../service-launch.ts";
import {
  type AddableProject,
  repositoryCloneScript,
  REPOSITORY_EXISTS_EXIT,
  REPOSITORY_PATH_OCCUPIED_EXIT,
  REPOSITORY_OUTSIDE_EXIT,
  failureReason,
  repositoryRelinkScript,
  parseRelinkReport,
} from "../session-repositories.ts";
import type { SessionRepository } from "../session-repository.ts";
import { startFromBase } from "../session-repository.ts";
import { workspaceScriptStaging, SESSION_SOCKET_MOUNT_PATH } from "../session-socket.ts";
import { shellProfileApplies, loadShellProfile } from "../shell-profile.ts";
import {
  mergeSkillLibraries,
  materializeSkills,
  MANAGED_SKILLS_MANIFEST,
  MANAGED_SKILLS_DIGESTS,
  planSkills,
  parseManagedSkills,
  parseManagedSkillDigests,
  skillsKeptDir,
  vacateSkillsExec,
  parseSkillsVacateOutcomes,
  skillFilesToWrite,
  type SkillsVacateOutcome,
} from "../skills.ts";
import {
  type WorkspaceFile,
  type ContainedPlacement,
  writeFilesPickupExec,
  WorkspaceFileError,
  writeAbsentHomeFilesExecs,
  parseHomeFileOutcomes,
} from "../workspace-files.ts";
import {
  resourcesNote,
  MEND_WEB_APP_NOTE,
  PREVIEWS_NOTE,
  proofArtifactsNote,
  workspaceNoteExec,
  parseWorkspaceNoteOutcomes,
  WORKSPACE_NOTE_NOT_WRITTEN,
} from "../workspace-note.ts";
import type { WorktreeReads } from "../worktree-reads.ts";
import {
  withEnvArgv,
  CHECKPOINT_FLUSH_TIMEOUT,
  workspaceIsLive,
  CaptureEvidence,
} from "./capture.ts";
import { SessionLaunchSetupError, RepositoryAddError, SessionNotLiveError } from "./errors.ts";
import { personExecPrefix, type PersonExec, neverShared, Executors } from "./executors.ts";
import { makeKeyedLocks } from "./keyed-locks.ts";
import { SessionPrincipals } from "./principals.ts";
import {
  type EngineRefusal,
  LaunchRefusedError,
  LaunchStepFailedError,
  SessionBusyError,
} from "./refusals.ts";
import type { SessionScopeRegistry } from "./session-scope-registry.ts";
import {
  SECRET_FILES_SUMMARY_PREFIX,
  SETUP_SKIPPED_PREFIX,
  SessionWords,
} from "./session-words.ts";
import { failureWords, onFailureOrDefect } from "./unrecorded.ts";

/** A launch that carries none of a person's MCP servers, and what its session line says. */
const noPersonalMcp = (why: string, words: string | null = null) =>
  Effect.succeed({ mcp: PersonalMcp.none(why), words });

/** A server as a launch reads it: its secrets unsealed, its kept sign-in still sealed. */
type LaunchMcpServer = UnsealedMcpServer & Pick<SealedMcpServer, "signIn" | "signInResetAt">;

/** A person's MCP server secrets as sealed: a JSON object of name to value. */
const decodeMcpSecrets = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

/** A sealed server URL, checked; a refusal never quotes it, since it may carry a key. */
const mcpUrlOfSealed = (url: string) =>
  mcpServerUrlIssue(url) === null
    ? Effect.succeed(McpServerUrl.make(url))
    : Effect.die("an MCP server's sealed URL is not a server URL");

/** Why a launch stops before the harness home relocation (`evictReservedSecretFiles`). */
const secretFilesNotSetAside = (why: string) =>
  new LaunchStepFailedError({
    reason: "secret-files-not-set-aside",
    message: `a secret file under a directory sessions now save could not be taken out of it (${why}); the harness home was not moved, so nothing of it is saved`,
  });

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

const nativeBootstrapRefused = (message: string) =>
  new LaunchRefusedError({ reason: "native-fork", message: message });

/**
 * Permission prompts are the harness re-asking a question Mend already
 * answers: the session runs in an isolated workspace on its own
 * worktree, every byte is recorded, and nothing lands without review.
 * Default every harness to its bypass mode; a caller that passes the
 * flag itself (or a contrary one) is left alone.
 */
/**
 * A conversation a mode switch took ahead of its own start (review of mend#572, P2-3): provided
 * only to that switch's start, so no other start (a waiting turn's hand-over, a resume) can use it
 * (review 2 of mend#572, P3-1). Null everywhere else.
 */
export interface TakenAhead {
  readonly sessionId: SessionId;
  fence: number | null;
}

export const TakenAheadRef = Context.Reference<TakenAhead | null>("@mend/sessions/TakenAhead", {
  defaultValue: () => null,
});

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

/** A person in an executor: what their in-flight apply and their `install.sh` are kept by. */
const personKeyOf = (workspaceId: string, accountId: string) => `${workspaceId}\u0000${accountId}`;

/** One more entry in a map kept as a cache: the oldest goes past a bound. */
const boundedSet = <V>(map: Map<string, V>, key: string, value: V) => {
  map.delete(key);
  if (map.size >= 2_048) {
    const oldest = map.keys().next();
    if (oldest.done !== true) map.delete(oldest.value);
  }
  map.set(key, value);
};

/** A record with every source the apply was asked with said `reason`. */
const dotfilesRecordWith = (record: SessionDotfiles, reason: string): SessionDotfiles => ({
  ...record,
  notApplied: [
    ...record.notApplied,
    ...(record.repository === null ? [] : [{ source: "repository" as const, reason }]),
    ...(record.snapshotSha === null ? [] : [{ source: "snapshot" as const, reason }]),
  ],
});

/** What one memory delivery did, counted; a file it could not place is said by name. */
const logAgentMemoryDelivered = (
  sessionId: SessionId,
  outcomes: ReadonlyArray<{ readonly outcome: string; readonly path: string }>,
) => {
  const count = (outcome: string) => outcomes.filter((item) => item.outcome === outcome).length;
  return outcomes.length === 0
    ? Effect.void
    : Effect.logInfo("session engine: agent memory · delivered").pipe(
        Effect.annotateLogs({
          sessionId,
          written: count("written"),
          unchanged: count("unchanged"),
          leftAsTheSessionHasIt: count("left"),
          keptAside: count("kept"),
          errors: outcomes
            .filter((item) => item.outcome === "error")
            .map((item) => item.path)
            .join(", "),
        }),
      );
};

/**
 * A pi session's harness home could not be made to hold its owner's profile, or none: the launch
 * stops rather than run pi on another person's profile, or on the owner's half delivered.
 */
const piProfileNotDelivered = (message: string) =>
  new LaunchStepFailedError({
    reason: "pi-profile-not-delivered",
    message: `the pi profile could not be set up for this session: ${message}`,
  });

/** A hand-over that could not finish: the launch fails rather than start on another's memory. */
const notHandedOver = (message: string, cause: unknown) =>
  new LaunchStepFailedError({
    reason: "agent-memory-not-handed-over",
    message: message,
    cause: cause,
  });

/** A pi profile directory kept aside, or one that could not be cleared, is said once. */
const logPiProfileVacated = (sessionId: SessionId, outcomes: ReadonlyArray<SkillsVacateOutcome>) =>
  Effect.forEach(
    outcomes,
    (outcome) => {
      switch (outcome.outcome) {
        case "kept":
          return Effect.logInfo(
            "session engine: pi profile · the directory held something else and was kept aside",
          ).pipe(Effect.annotateLogs({ sessionId, dir: outcome.dir, keptAt: outcome.detail }));
        case "error":
          return Effect.logWarning(
            "session engine: pi profile · the directory could not be cleared",
          ).pipe(Effect.annotateLogs({ sessionId, dir: outcome.dir, code: outcome.detail }));
        default:
          return Effect.void;
      }
    },
    { discard: true },
  );

/** A skill directory kept aside, or one that could not be cleared, is said once. */
const logSkillsVacated = (sessionId: SessionId, outcomes: ReadonlyArray<SkillsVacateOutcome>) =>
  Effect.forEach(
    outcomes,
    (outcome) => {
      switch (outcome.outcome) {
        case "kept":
          return Effect.logInfo(
            "session engine: skills · a replaced or retired skill directory was kept aside",
          ).pipe(Effect.annotateLogs({ sessionId, dir: outcome.dir, keptAt: outcome.detail }));
        case "error":
          return Effect.logWarning(
            "session engine: skills · a directory could not be cleared",
          ).pipe(Effect.annotateLogs({ sessionId, dir: outcome.dir, code: outcome.detail }));
        default:
          return Effect.void;
      }
    },
    { discard: true },
  );

/**
 * A project whose repository Mend does not support — SHA-256 objects (`unsupportedRepositoryReason`;
 * owner, 2026-09-28) — starts no session: one adopted before adoption refused it is refused here,
 * as a `GitError` whose `stderr` is the reason. A store git could not read is left to the step that
 * needs it, which says why.
 */
export const refuseUnsupportedProject = (project: Project) =>
  unsupportedRepositoryReason(project.storePath).pipe(
    Effect.catch(() => Effect.succeed(null)),
    Effect.flatMap((reason) =>
      reason === null
        ? Effect.void
        : Effect.fail(
            new GitError({
              args: ["mend", "repository-format"],
              cwd: project.storePath,
              exitCode: null,
              stderr: reason,
            }),
          ),
    ),
  );

export const setupSkippedWords = (n: number) =>
  `${SETUP_SKIPPED_PREFIX} · restored from capture ${n}`;

const secretFilesRefusedWords = (refused: ReadonlyArray<SecretFileOutcome>) =>
  `${SECRET_FILES_SUMMARY_PREFIX} · ${refused.length} not written · ${refused
    .map((outcome) => `~/${outcome.path} · ${outcome.reason ?? "refused"}`)
    .join(" · ")}`;

/** A person's deliveries, with what Mend last delivered into their home (`personRecordsExec`). */
interface PersonDelivery extends PersonExec {
  readonly records: ReadonlyMap<PersonRecord, string | null>;
}

/** Said when another person's session holds the same conversation (review of mend#567). */
const PRE_RELEASE_COPY_REFUSED_WORDS =
  "conversation from before per-person homes not copied · another person's session in this worktree holds it too";

/** Said when a conversation from before per-person homes is over what a start copies. */
const preReleaseTooLargeWords = (bytes: number) =>
  `conversation from before per-person homes not copied · ${Math.ceil(bytes / (1024 * 1024))} MB is over the 64 MB a start copies`;

/** What a person's deliveries leave for the start that waits on them. */
export interface PersonDelivered {
  /** The Codex conversations carried in (never this session's own). */
  readonly carried: ReadonlyArray<string>;
  /** Their dotfiles' `install.sh`, running beside whatever starts now; null: none. */
  readonly bootstrap: DotfilesBootstrap | null;
}

/** Anonymous worktrees are keyed by their own id, named ones by the name. */
/** Where a linked project is bound inside the workspace (ADR-0001). */
export const linkedProjectMountPath = (name: string) => `/workspace/repos/${name}`;

const isLinkedProjectMountPath = (mountPath: string) => mountPath.startsWith("/workspace/repos/");

/**
 * A person's dotfiles apply that sealant runs in an executor, by workspace and person (review of
 * mend#569, P2-1 and P3-1). sealant's run goes on whatever Mend waits for, so the apply is kept
 * here until a start has seen it through: a start that comes while it runs joins it rather
 * than ask sealant again, and one that lands after every start stopped waiting is seen through
 * then (`seeDotfilesThrough`).
 */
interface DotfilesInFlight {
  readonly fiber: Fiber.Fiber<DotfilesApplied, SealantPlatformError>;
  /** The record the apply was asked with, for a start that joins it. */
  readonly record: SessionDotfiles;
  /** Seen through: Mend's links put back and every waiting session told. */
  handled: boolean;
  /** Something waits for it to land after its starts stopped waiting. */
  watched: boolean;
  /** The sessions whose start stopped waiting for it, told once it lands. */
  readonly told: Array<{ readonly sessionId: SessionId; record: SessionDotfiles }>;
}

/** What the service yields itself, its sibling services included. */
type WorkspaceProvisioningRequirementsNoDeps =
  | SealantClient
  | ResourceStatusReads
  | AgentConversationRepo
  | CaptureDrainPolicy
  | SessionsRepo
  | BoatKeysRepo
  | UserDotfilesRepo
  | UserGitAuthorRepo
  | DotfilesStore
  | DotfilesCloner
  | SkillsRepo
  | PiProfilesRepo
  | AgentMemoryRepo
  | SecretFilesRepo
  | McpServersRepo
  | DopplerRepo
  | SessionProcessesRepo
  | ScreensRepo
  | ServicesRepo
  | ProjectsRepo
  | WorktreesRepo
  | RemovalFencesRepo
  | SessionHistoryRepo
  | ImportedConversationsRepo
  | ReferencesRepo
  | ProjectMountsRepo
  | ProjectLinksRepo
  | SessionRepositoriesRepo
  | OrganizationsRepo
  | FoldersRepo
  | SourcePolicy
  | InstanceRolesRepo
  | AccessPolicyStore
  | ProjectEnvironmentRepo
  | ProjectSecretsRepo
  | ProjectClusterBindingsRepo
  | SecretCipher
  | ProjectServiceRecipesRepo
  | HarnessLayoutsRepo
  | HarnessLayoutConfig
  | PersonLayoutPlatform
  | SessionPrincipals
  | SessionWords
  | CaptureEvidence
  | Executors;
/** The infrastructure the composition root provides. */
type WorkspaceProvisioningRequirements =
  | SealantClient
  | ResourceStatusReads
  | AgentConversationRepo
  | CaptureDrainPolicy
  | SessionsRepo
  | BoatKeysRepo
  | UserDotfilesRepo
  | UserGitAuthorRepo
  | DotfilesStore
  | DotfilesCloner
  | SkillsRepo
  | PiProfilesRepo
  | AgentMemoryRepo
  | SecretFilesRepo
  | McpServersRepo
  | DopplerRepo
  | SessionProcessesRepo
  | ScreensRepo
  | ServicesRepo
  | ProjectsRepo
  | WorktreesRepo
  | RemovalFencesRepo
  | SessionHistoryRepo
  | ImportedConversationsRepo
  | ReferencesRepo
  | ProjectMountsRepo
  | ProjectLinksRepo
  | SessionRepositoriesRepo
  | OrganizationsRepo
  | FoldersRepo
  | SourcePolicy
  | InstanceRolesRepo
  | AccessPolicyStore
  | ProjectEnvironmentRepo
  | ProjectSecretsRepo
  | ProjectClusterBindingsRepo
  | SecretCipher
  | ProjectServiceRecipesRepo
  | HarnessLayoutsRepo
  | HarnessLayoutConfig
  | PersonLayoutPlatform
  | SessionScopeRegistry
  | DeploymentConfig
  | OrganizationSettingsRepo
  | CaptureRuntime
  | NetworkConfig
  | ResourceRuntime
  | SessionChannelTokensRepo
  | HotWorkspacesRepo
  | UserAgentLoginsRepo
  | SetupRunsRepo
  | ServiceForwardsRepo
  | SessionRepository
  | SessionRunsRepo
  | SessionPagesRepo
  | ServiceObservationsRepo
  | PreviewsRepo
  | ServiceHost
  | WorktreeChangesRepo
  | WorktreeReads
  | CheckpointsRepo
  | MendKeys
  | AgentBridge;
const build = Effect.gen(function* () {
  // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
  // Epoch milliseconds remain comparable with persisted records and platform timestamps.
  const clock = yield* Clock.Clock;

  const scope = yield* Effect.scope;

  const sealant = yield* SealantClient;

  const resourceStatus = yield* ResourceStatusReads;

  const conversations = yield* AgentConversationRepo;

  const drainPolicy = yield* CaptureDrainPolicy;

  const sessions = yield* SessionsRepo;

  const boatKeys = yield* BoatKeysRepo;

  const userDotfilesRepo = yield* UserDotfilesRepo;

  const gitAuthors = yield* UserGitAuthorRepo;

  const dotfilesStore = yield* DotfilesStore;

  const dotfilesCloner = yield* DotfilesCloner;

  const skillsRepo = yield* SkillsRepo;

  const piProfiles = yield* PiProfilesRepo;

  const agentMemory = yield* AgentMemoryRepo;

  const secretFiles = yield* SecretFilesRepo;

  const mcpServers = yield* McpServersRepo;

  const doppler = yield* DopplerRepo;

  const processes = yield* SessionProcessesRepo;

  const screens = yield* ScreensRepo;

  const services = yield* ServicesRepo;

  const projects = yield* ProjectsRepo;

  const worktreesRepo = yield* WorktreesRepo;

  const removalFences = yield* RemovalFencesRepo;

  const history = yield* SessionHistoryRepo;

  const importedConversations = yield* ImportedConversationsRepo;

  const references = yield* ReferencesRepo;

  const projectMounts = yield* ProjectMountsRepo;

  const projectLinks = yield* ProjectLinksRepo;

  const sessionRepositories = yield* SessionRepositoriesRepo;

  const organizations = yield* OrganizationsRepo;

  const foldersRepo = yield* FoldersRepo;

  const sourcePolicy = yield* SourcePolicy;

  const instanceRoles = yield* InstanceRolesRepo;

  const policyStore = yield* AccessPolicyStore;

  const launchSockets = yield* LaunchExecutorSockets;

  const projectEnvironment = yield* ProjectEnvironmentRepo;

  const projectSecrets = yield* ProjectSecretsRepo;

  const projectClusterBindings = yield* ProjectClusterBindingsRepo;

  const secretCipher = yield* SecretCipher;

  const projectRecipes = yield* ProjectServiceRecipesRepo;

  // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
  // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
  // reads one row here and runs as before.
  const harnessLayouts = yield* HarnessLayoutsRepo;

  const harnessLayoutConfig = yield* HarnessLayoutConfig;

  const personPlatform = yield* PersonLayoutPlatform;
  const { helperStagedIn, mendOrigin, capture, captureStoreOn, detach } = yield* SessionPrincipals;
  const { remoteSshResetLine, resourceEnvOf, noteLaunchWords, replaceLaunchWords } =
    yield* SessionWords;
  const {
    sessionChannelLaunchEnv,
    captureSourceFor,
    nodelessImages,
    workspaceFinalFlushed,
    observeCaptureFlush,
    memoryHandovers,
    executorLaunchIdOf,
  } = yield* CaptureEvidence;
  const {
    layoutSteps,
    discardPickup,
    forkMigration,
    restrictedAutoHosts,
    mintPickup,
    execAsPerson,
    pickups,
    recordedHomeOf,
    latestExecutorOf,
    inOneReadPass,
    agentMemoryFromCapture,
    creditAgentMemory,
    opencodeFromSharedHome,
    executorLayoutOf,
    requireSharedLoginHolder,
    conversationSteps,
    createWorktreeIn,
  } = yield* Executors;

  /**
   * Read the harness's files on a fresh executor once, in the background, while the rest of
   * the launch's setup runs (`harnessWarmupArgv`): its image disk is fetched lazily, and an
   * agent that reads node and its own files for the first time takes most of a minute to draw
   * (alpha 2026-09-30, fda7180d). Forked and bounded (`harnessWarmupTimeout`): it never
   * holds the launch up, and nothing it answers, or fails to, changes the launch. It writes
   * nothing that is the user's: it runs from `/` with a throwaway HOME.
   *
   * Runs only once the executor may admit writers (`prepareExecutor`): an exec on an
   * unclaimed capture-mode standby clears sealantd's unclaimed marker (e2e9 F-B), so a
   * standby is warmed at its claim, never before.
   */
  const forkHarnessWarmup = (
    sessionId: SessionId,
    workspace: WorkspaceRef,
    harness: string,
  ): Effect.Effect<void> => {
    const argv = harnessWarmupArgv(harness);
    if (argv === null) return Effect.void;
    return Effect.gen(function* () {
      const started = clock.currentTimeMillisUnsafe();
      const result = yield* sealant
        .exec(workspace.id, argv)
        .pipe(Effect.timeout(drainPolicy.harnessWarmupTimeout));
      yield* Effect.logInfo("session engine: harness warm-up · read · observed").pipe(
        Effect.annotateLogs({
          sessionId,
          harness,
          exitCode: result.exitCode,
          elapsedMs: clock.currentTimeMillisUnsafe() - started,
        }),
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logInfo("session engine: harness warm-up · not finished").pipe(
          Effect.annotateLogs({ sessionId, harness, cause: Cause.pretty(cause) }),
        ),
      ),
      // Its own trace, linked to the preparation that forked it: the launch does not wait.
      inOwnTrace("mend.session.warm_harness", {
        attributes: { "mend.session_id": sessionId, "sealant.workspace_id": workspace.id },
      }),
      forkSealantBackground(scope),
      Effect.asVoid,
    );
  };

  /**
   * What runs in an executor before anything else, once it may admit writers: the custom
   * image's setup commands (a failing one fails the launch), then the `mend` helper and git's
   * ssh transport shim. A cold launch runs it right after the create; a capture-mode standby
   * at claim, after its replan (review 2026-09-28 e2e9 F-B): an exec on an unclaimed standby
   * clears sealantd's unclaimed marker.
   *
   * Answers the capture the setup commands were skipped for: an executor that laid the
   * worktree down from a saved capture (`restoredFrom`) runs none of them (review 2026-09-28
   * (15) #1). That capture already holds what setup produced on the worktree's first launch,
   * and whatever was changed since: `npm ci` over a restored `node_modules` put a patched
   * dependency file back to the published bytes before the shell opened.
   */
  const prepareExecutor = Effect.fn("SessionEngine.prepareExecutor")(function* (input: {
    readonly sessionId: SessionId;
    readonly purpose?: SessionPurpose | null;
    readonly workspace: WorkspaceRef;
    readonly workspaceImage: WorkspaceImage;
    /** Capture mode: the socket dir is not mounted, so its scripts are written into it. */
    readonly captured: boolean;
    /**
     * The saved capture the executor laid the worktree down from (`restoredCaptureOf`); null
     * when it was laid down fresh (capture 0, a worktree's first launch) or nothing is
     * captured (the co-located store).
     */
    readonly restoredFrom: number | null;
    /** Told why the launch did not start: its words, and the failure itself. */
    readonly onFailure: (message: string, failure?: unknown) => Effect.Effect<void>;
    readonly abandon?: (workspace: WorkspaceRef, message: string) => Effect.Effect<void>;
    /**
     * The harness this executor is about to start: its files are read once in the background
     * while the setup runs (`forkHarnessWarmup`). Absent for a standby, which serves any.
     */
    readonly warmHarness?: string;
    /**
     * The launch's harness layout (docs/adr/0016), decided before its create; absent for a
     * launch that runs as before (the flag off, nothing recorded).
     */
    readonly layout?: {
      readonly launch: LaunchLayout;
      readonly launchId: string;
      readonly worktreeId: WorktreeId;
      /**
       * What decision 1's fallback re-posts to `/root` when a person prediction was wrong, and
       * what the launcher's home holds when it was right (`settlePrepare`).
       */
      readonly fallback: {
        readonly credentials: WorkspaceCredentialsOptions | undefined;
        readonly asked?: WorkspaceCredentialsOptions | undefined;
        readonly deferred?: ReadonlyArray<LoginProvider>;
        readonly harness: string | null;
        readonly dotfiles: ReadonlyArray<{
          readonly data: string;
          readonly manager: string;
          readonly bootstrap: boolean;
        }>;
      };
    };
  }) {
    const { sessionId, workspace, workspaceImage } = input;
    if (input.warmHarness !== undefined) {
      yield* forkHarnessWarmup(sessionId, workspace, input.warmHarness);
    }
    const launchLayout = input.layout?.launch ?? SHARED_AS_BEFORE;
    // The layout's own script rides the helper's exec (docs/adr/0016, Performance: no new
    // exec on the cold path): the image probe, and in the person layout every person's user,
    // home and saved directory, made before anything runs as them.
    // Each person prepare makes gets their Mend token and git author in the same exec
    // (docs/adr/0016, decision 4), through a pickup ticket of their own: only the ticket
    // rides the exec's arguments, and the token is minted when the exec redeems it.
    const identityTickets =
      input.layout === undefined
        ? null
        : yield* layoutSteps.prepareTickets({
            layout: launchLayout,
            launchId: input.layout.launchId,
            sessionId,
            worktreeId: input.layout.worktreeId,
          });
    const layoutScript = layoutSteps.prepareScript(
      launchLayout,
      { harnessHome: HARNESS_HOME_MOUNT_PATH, repo: "/workspace/repo" },
      identityTickets,
    );
    const stop = (message: string) =>
      input
        .onFailure(message)
        .pipe(
          Effect.ignore,
          Effect.andThen(
            input.abandon === undefined
              ? sealant.stopWorkspace(workspace.id).pipe(Effect.ignore)
              : input.abandon(workspace, message),
          ),
        );
    // The helper reaches everyone through PATH, not prompt engineering.
    // Git's ssh becomes the transport shim the same way: system config, so
    // every process in the workspace — agent, shell, service — pushes and
    // fetches through the host with zero credentials in the container.
    // ssh.variant=ssh keeps ports and protocol v2 working through it.
    // Touches /usr/local and system git config, never $HOME, so it is
    // safe before any state restore.
    //
    // A captured workspace mounts nothing (ADR-0002), so the socket dir that carries the two
    // scripts never arrives: they are written into it here instead, and reach this machine
    // over the session endpoint. Without this, both paths above named files that did not
    // exist, and every push, fetch and `mend service` inside a captured session failed.
    const notInstalled = (detail: Record<string, unknown>) =>
      Effect.logWarning(
        "session engine: the mend helper and git transport were not installed in the workspace",
      ).pipe(Effect.annotateLogs({ sessionId, ...detail }));
    // Codex's system default comes first, on its own: it never fails the helper's status.
    const helper =
      `${codexSystemConfigScript()}; ${
        !input.captured
          ? ""
          : `${workspaceScriptStaging(SESSION_SOCKET_MOUNT_PATH, {
              gitCredentialHelper: launchLayout.layout === "person",
            })} && `
      }` +
      `ln -sf ${SESSION_SOCKET_MOUNT_PATH}/bin/mend /usr/local/bin/mend && ` +
      `git config --system core.sshCommand ${SESSION_SOCKET_MOUNT_PATH}/bin/mend-git-ssh && ` +
      `git config --system ssh.variant ssh`;
    // The session still launches: an agent can work without a remote. It must not be
    // silent, though: that is how a workspace with no git transport went unnoticed.
    const installHelper = sealant
      .exec(workspace.id, [
        "sh",
        "-c",
        layoutScript === null ? helper : `( ${helper} ); h=$?\n${layoutScript}\nexit $h`,
      ])
      .pipe(
        // The exec that carried the identity tickets has ended: none is redeemable after it.
        Effect.ensuring(
          Effect.sync(() => {
            for (const ticket of identityTickets?.values() ?? []) discardPickup(ticket);
          }),
        ),
        Effect.tap((result) =>
          result.exitCode !== 0
            ? notInstalled({ exitCode: result.exitCode })
            : Effect.sync(() => {
                if (input.captured) helperStagedIn.add(workspace.id);
              }),
        ),
        Effect.map((result) => result.stdout),
        Effect.catch((error) => notInstalled({ message: error.message }).pipe(Effect.as(""))),
      );
    // What prepare found about the layout, recorded; a refusal stops the executor here.
    const settleLayout = (stdout: string) =>
      input.layout === undefined
        ? Effect.succeed<PrepareOutcome>({ layout: "shared", fallback: null })
        : layoutSteps
            .settlePrepare({
              layout: launchLayout,
              launchId: input.layout.launchId,
              worktreeId: input.layout.worktreeId,
              workspace,
              stdout,
              fallback: input.layout.fallback,
              onSshReset: remoteSshResetLine(sessionId),
            })
            .pipe(onFailureOrDefect((cause) => stop(failureWords(cause))));
    // In the person layout the people exist before the setup commands, which run as the
    // launcher (docs/adr/0016, decision 1); otherwise the setup runs first, as before.
    const person = launchLayout.layout === "person";
    const prepared = person ? yield* settleLayout(yield* installHelper) : null;
    const setupUser =
      launchLayout.layout === "person" && prepared?.layout === "person"
        ? processUserOf(launchLayout.launcher)
        : undefined;
    let setupSkippedFrom: number | null = null;
    if (input.purpose === "setup") {
      yield* Effect.logInfo("session engine: image setup skipped · setup session").pipe(
        Effect.annotateLogs({ sessionId, workspaceId: workspace.id }),
      );
    } else if (
      workspaceImage.mode === "custom" &&
      workspaceImage.setupCommands.length > 0 &&
      input.restoredFrom !== null
    ) {
      // Only the workspace-mutating setup commands are skipped: the helper and the git
      // transport below touch /usr/local/bin and system git config, never the worktree.
      setupSkippedFrom = input.restoredFrom;
      yield* Effect.logInfo(`session engine: ${setupSkippedWords(input.restoredFrom)}`).pipe(
        Effect.annotateLogs({
          sessionId,
          workspaceId: workspace.id,
          commands: workspaceImage.setupCommands.length,
        }),
      );
    } else if (workspaceImage.mode === "custom") {
      // Custom-image setup commands run in the fresh workspace BEFORE anything else (the
      // harness launch). They are part of the image contract, so a failing one fails the
      // provision loudly instead of handing the agent a half-prepared environment.
      // Setup commands get the worktree's resources too: a migration in one finds its database.
      const setupEnv =
        workspaceImage.setupCommands.length === 0
          ? {}
          : yield* sessions.byId(sessionId).pipe(
              Effect.flatMap((session) => resourceEnvOf(session, workspace, null, false)),
              Effect.orElseSucceed(() => ({})),
            );
      for (const command of workspaceImage.setupCommands) {
        const result = yield* sealant
          .exec(
            workspace.id,
            withEnvArgv(setupEnv, ["sh", "-lc", command]),
            setupUser === undefined ? undefined : { user: setupUser },
          )
          .pipe(
            onFailureOrDefect((cause) =>
              input
                .onFailure(failureWords(cause), Option.getOrUndefined(Cause.findErrorOption(cause)))
                .pipe(Effect.ignore),
            ),
          );
        if (result.exitCode !== 0) {
          const message = `setup command failed (exit ${result.exitCode}): ${command}`;
          yield* stop(message);
          return yield* new SessionLaunchSetupError({ sessionId, command, message });
        }
      }
    }
    const outcome = prepared ?? (yield* settleLayout(yield* installHelper));
    // A person executor: the worktree runs per person from now on, so the migration of its
    // old shared home reads its last shared-layout capture, off the launch path (decision
    // 14). A worktree whose migration is final reads one row and stops there.
    if (outcome.layout === "person" && input.layout !== undefined) {
      yield* forkMigration(input.layout.worktreeId);
    }
    return {
      setupSkippedFrom,
      layout: outcome.layout,
      fallback: outcome.layout === "shared" ? outcome.fallback : null,
      opencode: outcome.layout === "person" ? outcome.opencode : [],
      dotfilesNotApplied: outcome.layout === "shared" ? (outcome.dotfilesNotApplied ?? null) : null,
    };
  });

  /**
   * A person's dotfiles for a launch (docs/guides/dotfiles): the repository cloned as them and
   * the store's snapshot, both resolved server-side, so the workspace only ever sees file
   * trees. Custom images skip dotfiles entirely: the platform rejects them there
   * (POSIX-shell-only contract), and a project that brings its own base brings its own
   * environment. A source that cannot be resolved never costs the launch: it is left out, the
   * other source still applies, and what was left out is said.
   */
  const resolveDotfiles = Effect.fnUntraced(function* (
    sessionId: SessionId,
    project: Project,
    workspaceImage: WorkspaceImage,
    ownerUserId: string | null,
  ) {
    // Dotfiles are the person's. Both sources resolve server-side — the repo clone at
    // provision, the store snapshot as the exact commit the owner last synced — and the
    // workspace only ever sees file trees, never a URL or credential. Custom images skip
    // dotfiles entirely: the platform rejects them there (POSIX-shell-only contract), and a
    // project that brings its own base brings its own environment.
    const dotfilesEnabled =
      project.applyDotfiles && workspaceImage.mode !== "custom" && ownerUserId !== null;
    const dotfilesRepository =
      dotfilesEnabled && ownerUserId !== null
        ? yield* userDotfilesRepo.repository(ownerUserId)
        : null;
    // A dotfiles source that cannot be resolved never costs the launch (it costs every
    // launch of every project otherwise): the workspace launches without that archive, the
    // other source still applies, and the session records what was left out and why.
    const leftOut = (
      source: SessionDotfilesNotApplied["source"],
      error: { readonly message: string },
    ): Effect.Effect<SessionDotfilesNotApplied> =>
      Effect.logWarning("session engine: dotfiles source not applied").pipe(
        Effect.annotateLogs({ sessionId, source, reason: error.message }),
        Effect.as({ source, reason: error.message }),
      );
    // The repository was checked when it was saved; checked again here, and the clone dials the
    // address just checked, because a name can answer differently at every launch. The owner's
    // current role is checked again: a saved operator-only source cannot retain that authority
    // after the owner loses the role. Preparation checks its effective target with the same actor.
    // The pin composes over the clone's own defaults, so a pinned ssh keeps BatchMode.
    // The clone runs as the owner, with their own git access (DotfilesCloner).
    const repositoryOutcome =
      dotfilesRepository === null || ownerUserId === null
        ? null
        : yield* Effect.gen(function* () {
            const ownerIsOperator = yield* instanceRoles.isOperator(ownerUserId);
            return yield* sourcePolicy
              .check(dotfilesRepository.url, { isOperator: ownerIsOperator })
              .pipe(
                Effect.mapError(
                  (refused) =>
                    new DotfilesResolveError({
                      message: `dotfiles repository refused: ${refused.message}`,
                    }),
                ),
                Effect.flatMap(() =>
                  dotfilesCloner.archive(ownerUserId, dotfilesRepository, {
                    prepareCloneEnv: (operation) =>
                      sourcePolicy
                        .prepare(dotfilesRepository.url, { isOperator: ownerIsOperator }, operation)
                        .pipe(
                          Effect.map((cleared) => cleared.pinnedEnv(operation.env)),
                          Effect.mapError(
                            (refused) =>
                              new DotfilesResolveError({
                                message: `dotfiles repository refused: ${refused.message}`,
                              }),
                          ),
                        ),
                  }),
                ),
                Effect.map((archive) => ({ archive, notApplied: null })),
                Effect.catchTag("DotfilesResolveError", (error) =>
                  leftOut("repository", error).pipe(
                    Effect.map((notApplied) => ({ archive: null, notApplied })),
                  ),
                ),
              );
          });
    const snapshotOutcome =
      dotfilesEnabled && ownerUserId !== null
        ? yield* dotfilesStore.archive(ownerUserId).pipe(
            Effect.map((snapshot) => ({ snapshot, notApplied: null })),
            Effect.catchTag("DotfilesStoreError", (error) =>
              leftOut("snapshot", error).pipe(
                Effect.map((notApplied) => ({ snapshot: null, notApplied })),
              ),
            ),
          )
        : null;
    const dotfilesSnapshot = snapshotOutcome?.snapshot ?? null;
    // Apply order: the repository first, the snapshot after (the synced selection wins).
    const dotfilesArchives = [
      repositoryOutcome?.archive ?? null,
      dotfilesSnapshot === null ? null : snapshotArchive(dotfilesSnapshot),
    ].filter((archive) => archive !== null);
    const dotfilesNotApplied = [
      repositoryOutcome?.notApplied ?? null,
      snapshotOutcome?.notApplied ?? null,
    ].filter((entry) => entry !== null);
    return {
      repository: dotfilesRepository,
      snapshot: dotfilesSnapshot,
      snapshotSha: dotfilesSnapshot?.sha ?? null,
      archives: dotfilesArchives,
      notApplied: dotfilesNotApplied,
    };
  });

  /**
   * A person's dotfiles where the platform cannot apply them as that person yet
   * (`PersonLayoutPlatform.dotfilesUser`, docs/adr/0016), or where Boat cannot apply them at
   * all: nothing is resolved or applied, and every source the person keeps is named as not
   * applied, with the reason. Two reads, no clone.
   */
  const dotfilesNotPerPerson = Effect.fnUntraced(function* (
    project: Project,
    workspaceImage: WorkspaceImage,
    accountId: string | null,
    reason: string = DOTFILES_NOT_PER_PERSON,
  ) {
    const enabled = project.applyDotfiles && workspaceImage.mode !== "custom" && accountId !== null;
    const repository =
      enabled && accountId !== null ? yield* userDotfilesRepo.repository(accountId) : null;
    const snapshot =
      enabled && accountId !== null
        ? yield* dotfilesStore.current(accountId).pipe(Effect.orElseSucceed(() => null))
        : null;
    const notApplied: Array<SessionDotfilesNotApplied> = [
      ...(repository === null ? [] : [{ source: "repository" as const, reason }]),
      ...(snapshot === null ? [] : [{ source: "snapshot" as const, reason }]),
    ];
    return {
      repository,
      snapshot: null,
      snapshotSha: null,
      archives: [],
      notApplied,
    };
  });

  /**
   * Create a live workspace over `worktree` — the create-time half of a launch, shared by
   * the cold launch path and the hot-session prewarm. Resolves every create-fixed input
   * (image, dotfiles, env, secrets, mounts), runs the credential ladder, executes
   * custom-image setup commands, and wires the in-workspace helper + git transport.
   * `onFailure` reports a readable message to the caller's ledger (session settle or pool
   * row) before the error propagates.
   */
  const provisionWorkspace = Effect.fn("SessionEngine.provisionWorkspace")(function* (input: {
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
  }) {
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
    const report = <A, E extends { readonly message: string }>(
      effect: Effect.Effect<A, E>,
    ): Effect.Effect<A, E> =>
      effect.pipe(
        onFailureOrDefect((cause) =>
          input
            .onFailure(failureWords(cause), Option.getOrUndefined(Cause.findErrorOption(cause)))
            .pipe(Effect.ignore),
        ),
      );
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
        input.onFailure("workspace provisioning was interrupted").pipe(Effect.ignore),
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
          ? sealant.stopWorkspace(workspace.id).pipe(Effect.ignore)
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
    // A read that fails refuses, the way a finding does: a reference or a linked project
    // this could not list would be mounted unchecked (fail closed). Both reads are typed
    // infallible, so a database failure arrives as a defect.
    const readOrRefuse = <A>(what: string, read: Effect.Effect<A>) =>
      read.pipe(
        Effect.catchDefect((defect) =>
          Effect.logWarning(
            `session engine: could not read the ${what} of project ${project.name}; no workspace is opened`,
          ).pipe(
            Effect.annotateLogs({ projectId: project.id, cause: String(defect) }),
            Effect.andThen(
              Effect.fail(
                new DotfilesResolveError({
                  message: `Mend could not read this project's ${what}, so it does not open a workspace that would mount them. Try again; if it persists, the server log has the reason.`,
                }),
              ),
            ),
          ),
        ),
      );
    const selectedReferences = yield* readOrRefuse(
      "selected references",
      references.listForProject(project.id),
    );
    yield* readOrRefuse("linked projects", projectLinks.listForProject(project.id));
    const linkedProjects = yield* readOrRefuse(
      "linked projects",
      resolveLinkedProjects(project, ownerUserId),
    );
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
   * `mend.toml` read from inside a workspace — the worktree sits at `/workspace/repo` in
   * every workspace (the executor's working directory in capture mode, the bound mount
   * otherwise). An absent file is no declarations; an unreadable one is a typed error.
   */
  const readWorkspaceMendToml = Effect.fn("SessionEngine.readWorkspaceMendToml")(function* (
    workspace: WorkspaceRef,
  ) {
    const result = yield* sealant.exec(workspace.id, [
      "sh",
      "-c",
      WORKSPACE_MEND_TOML_SCRIPT,
      "sh",
      WORKSPACE_REPO,
    ]);
    return yield* parseWorkspaceMendToml(result, WORKSPACE_REPO);
  });

  /**
   * Tell the harness what rides beside the repo — Mend's block in each harness's global
   * memory file in the workspace $HOME (never the worktree: the note is not review content).
   * Every agent launch runs this after restore and home selection, into root's home and the
   * agent's effective home as its own user. A prewarm also writes root's note. Only the bounded block
   * is Mend's: what the user or the agent wrote around it stays byte for byte, and a file
   * that could not be read is never written (`workspace-note.ts`, review 2026-09-28 (17) #1).
   */
  const appendWorkspaceNote = Effect.fn("SessionEngine.appendWorkspaceNote")(function* (
    workspace: WorkspaceRef,
    project: Project,
    /** Null for a standby skeleton: no worktree, so no mend.toml, until it is claimed. */
    worktree: string | null,
    referenceMounts: ReadonlyArray<SessionReferenceMount>,
    extraMounts: ReadonlyArray<SessionExtraMount>,
    /** The session's repositories (docs/adr/0010), as they stand after the relink. */
    repositories: ReadonlyArray<SessionRepositoryRow> = [],
    resourceWorktreeId: WorktreeId | null = null,
    person: {
      readonly sessionId: SessionId;
      readonly user: ProcessUser;
      readonly env: Readonly<Record<string, string>>;
    } | null = null,
    proofScreen = false,
    purpose: SessionPurpose | null = null,
  ) {
    const readyRepositories = repositories.filter((row) => row.state === "ready");
    const repositoriesSection =
      `## Mend repositories\n\n` +
      (readyRepositories.length === 0
        ? ""
        : `Repositories of other projects added to this session, each a worktree of its ` +
          `project on a branch of its own. Commits there are that repository's own change, ` +
          `never part of this session's change:\n\n` +
          readyRepositories.map((row) => `- ${row.path} · branch ${row.branch}`).join("\n") +
          `\n\n`) +
      `Need another repository of the store beside this one? \`mend repo add <project>\` ` +
      `puts it at /workspace/repos/<project> on its own branch. \`mend repo projects\` lists ` +
      `what can be added and \`mend repo list\` what is here. Never clone a sibling by hand ` +
      `outside /workspace/repo: only what Mend adds is saved with the session.\n\n`;
    const referencesSection =
      referenceMounts.length === 0
        ? ""
        : `Read-only clones of dependency sources — read the actual source here ` +
          `before guessing a dependency's API:\n\n` +
          referenceMounts.map((reference) => `- ${reference.mountPath}`).join("\n") +
          `\n\n`;
    const linkedMounts = extraMounts.filter((mount) => isLinkedProjectMountPath(mount.mountPath));
    const folderMounts = extraMounts.filter((mount) => !isLinkedProjectMountPath(mount.mountPath));
    const linkedSection =
      linkedMounts.length === 0
        ? ""
        : `Linked repositories — sibling projects, read-write. Commits there are that ` +
          `repository's own change, reviewed on its side, not part of this session's change:\n\n` +
          linkedMounts.map((mount) => `- ${mount.mountPath}`).join("\n") +
          `\n\n`;
    const foldersSection =
      folderMounts.length === 0
        ? ""
        : `Project folders beside the repository:\n\n` +
          folderMounts
            .map((mount) =>
              mount.readOnly
                ? `- ${mount.mountPath} (read-only)`
                : `- ${mount.mountPath} (read-write — writes land in the ` +
                  `folder directly and are not part of the reviewed change)`,
            )
            .join("\n") +
          `\n\n`;
    const read =
      worktree === null
        ? EMPTY_MEND_TOML
        : yield* (
            capture === null ? readMendToml(worktree) : readWorkspaceMendToml(workspace)
          ).pipe(
            Effect.catchTag("RecipeFileError", (error) =>
              Effect.succeed<MendTomlFile | RecipeFileError>(error),
            ),
            Effect.orElseSucceed(() => EMPTY_MEND_TOML),
          );
    const declared = resolveDeclarations(
      read instanceof RecipeFileError ? EMPTY_MEND_TOML : read,
      yield* projectRecipes.listForProject(project.id).pipe(Effect.orElseSucceed(() => [])),
    );
    const runnable = declared.recipes.filter((recipe) => recipe.shadowedBy === null);
    const recipesLine =
      (runnable.length === 0
        ? ""
        : `Declared Services (${mendTomlName(read.path ?? MEND_TOML)} + project): ` +
          runnable.map((recipe) => recipe.name).join(", ") +
          ` — start one with \`mend service run <name>\`.\n\n`) +
      (read instanceof RecipeFileError
        ? `${mendTomlName(read.path)} declares nothing this session can run: ${read.message}\n\n`
        : declarationsNote(declared, mendTomlName(read.path ?? MEND_TOML)));
    const servicesSection =
      `## Mend Services\n\n` +
      `For any long-running server (dev server, database), use ` +
      `\`mend service run --port <port> [--name <n>] [--http|--https] -- <command...>\` — ` +
      `it runs the command supervised in this workspace, waits for the port, and makes it ` +
      `reachable from the user's own machine. Pass \`--http\` (or \`--https\`) when the ` +
      `server is something to open in a browser: the user then gets an Open link, and an ` +
      `attached \`mend\` terminal on their machine tunnels it to their localhost. NEVER ` +
      `background a server inside a tool call. ` +
      `Listen on IPv4 — \`127.0.0.1\` or \`0.0.0.0\`: the forward dials the workspace's ` +
      `\`127.0.0.1\`, so a server bound only to \`::1\` reports healthy and answers ` +
      `nothing (Vite and friends: pass \`--host\`). In a monorepo, run the ONE app's own ` +
      `dev command (\`pnpm --dir apps/<app> dev\`): a root-level dev script fans out to ` +
      `every app and hands each the same \`--port\`, so they collide and drift onto ports ` +
      `nobody asked for. ` +
      `\`mend service add <port> [--http|--https]\` adopts something already listening; ` +
      `\`mend service list\` shows what runs.\n\n` +
      recipesLine;
    const resourceSection =
      resourceWorktreeId === null
        ? ""
        : resourcesNote(yield* resourceStatus.forWorktree(project.id, resourceWorktreeId));
    const note =
      MEND_WEB_APP_NOTE +
      `## Mend mounts\n\nMounted beside the repo:\n\n` +
      referencesSection +
      linkedSection +
      foldersSection +
      `\n` +
      repositoriesSection +
      servicesSection +
      resourceSection +
      (purpose === "setup"
        ? "## Mend setup session\n\nWrite and review instructions only. Mend skips automatic installs, resource preparation and preview starts for this session. Do not start Services or resources or capture proof.\n\n"
        : PREVIEWS_NOTE) +
      (purpose !== "setup" && proofScreen && resourceWorktreeId !== null
        ? proofArtifactsNote()
        : "");
    const notWritten = (detail: Record<string, unknown>) =>
      Effect.logWarning("session engine: the workspace note was not written").pipe(
        Effect.annotateLogs({ workspaceId: workspace.id, ...detail }),
      );
    // Best-effort for the launch, never silent: a file left alone says why.
    for (const target of person === null ? [null] : [null, person]) {
      const write =
        target === null
          ? sealant.exec(workspace.id, workspaceNoteExec(note))
          : sealant.exec(
              workspace.id,
              [
                ...personExecPrefix(target.sessionId),
                ...workspaceNoteExec(note, { HOME: target.user.home, ...target.env }),
              ],
              { user: target.user },
            );
      yield* write.pipe(
        Effect.flatMap((result) =>
          Effect.gen(function* () {
            if (result.exitCode !== 0) {
              return yield* notWritten({
                exitCode: result.exitCode,
                stderr: result.stderr.trim().slice(-400),
              });
            }
            for (const file of parseWorkspaceNoteOutcomes(result.stdout)) {
              yield* WORKSPACE_NOTE_NOT_WRITTEN.has(file.outcome)
                ? notWritten({ file: file.file, outcome: file.outcome, detail: file.detail })
                : Effect.logInfo(`session engine: workspace note · ${file.outcome}`).pipe(
                    Effect.annotateLogs({ workspaceId: workspace.id, file: file.file }),
                  );
            }
          }),
        ),
        Effect.catch((error) => notWritten({ message: error.message })),
      );
    }
  });

  /**
   * Put every supported harness directory under the root sealantd captures, or under the
   * co-located store mount. Capture mode treats failure as a launch failure: starting anyway
   * would put the conversation in the executor's disposable HOME.
   */
  const relocateHarnessHome = Effect.fn("SessionEngine.relocateHarnessHome")(function* (
    session: Session,
    workspace: WorkspaceRef,
  ) {
    const result = yield* sealant.exec(workspace.id, [
      "sh",
      "-c",
      relocateHarnessHomeScript(HARNESS_HOME_MOUNT_PATH, {
        keepStoreReadable: capture === null,
        // A capture made before sealantd left opencode's MCP logins out may still hold one.
        dropCapturedLogins: capture !== null,
      }),
    ]);
    if (result.exitCode === 0) return;
    return yield* new LaunchStepFailedError({
      reason: "harness-home-not-placed",
      message: `Could not place ${session.harness} state in the durable harness root: ${result.stderr}`,
    });
  });

  /** Stage converted harness files through the mounted worktree into one workspace home. */
  const placeConvertedFiles = (
    session: Session,
    workspace: WorkspaceRef,
    worktree: string,
    files: ConvertedNativeSession["files"],
    dirName: string,
  ): Effect.Effect<void, HarnessStateIOError | HarnessStateCommandError | SealantPlatformError> => {
    const importDir = path.join(worktree, dirName);
    return Effect.tryPromise({
      try: async () => {
        for (const file of files) {
          const target = path.join(importDir, file.path);
          await fs.mkdir(path.dirname(target), { recursive: true });
          await fs.writeFile(target, file.content);
        }
      },
      catch: (cause) =>
        new HarnessStateIOError({
          sessionId: session.id,
          operation: "stage-import",
          path: importDir,
          message: `Could not stage the converted session state for session ${session.id}.`,
          cause,
        }),
    }).pipe(
      Effect.andThen(
        sealant.exec(workspace.id, [
          "sh",
          "-c",
          `cp -a "/workspace/repo/${dirName}/." "$HOME"/ && rm -rf "/workspace/repo/${dirName}"`,
        ]),
      ),
      Effect.flatMap((result) =>
        result.exitCode === 0
          ? Effect.void
          : Effect.fail(
              new HarnessStateCommandError({
                sessionId: session.id,
                harness: session.harness,
                operation: "import-session",
                exitCode: result.exitCode,
                stderr: result.stderr,
                message: `Could not import converted state for session ${session.id}.`,
              }),
            ),
      ),
      Effect.ensuring(
        Effect.promise(() => fs.rm(importDir, { recursive: true, force: true })).pipe(
          Effect.ignore,
        ),
      ),
    );
  };

  /**
   * Write the owner's git author into the workspace as system git config. Best-effort, like
   * the transport install: an agent without it still works, and the warning says why.
   */
  const applyGitAuthor = Effect.fn("SessionEngine.applyGitAuthor")(function* (
    sessionId: SessionId,
    workspace: WorkspaceRef,
    ownerUserId: string,
  ) {
    const author = yield* gitAuthors.resolve(ownerUserId);
    if (author === null) return;
    const notWritten = (detail: Record<string, unknown>) =>
      Effect.logWarning("session engine: the git author was not written in the workspace").pipe(
        Effect.annotateLogs({ sessionId, source: author.source, ...detail }),
      );
    yield* sealant.exec(workspace.id, gitAuthorConfigArgv(author)).pipe(
      Effect.flatMap((result) =>
        result.exitCode === 0
          ? Effect.void
          : notWritten({ exitCode: result.exitCode, stderr: result.stderr.trim() }),
      ),
      Effect.catch((error) => notWritten({ message: error.message })),
    );
  });

  /**
   * Write files into a live workspace (capture mode): one exec, carrying a pickup ticket and
   * the paths, that redeems the bytes over the session channel (`writeFilesPickupExec`). None
   * of a file rides argv, which the platform keeps for good: agent memory, skills, carried
   * conversations, pasted images and the pi profile alike, whatever they weigh (a skills
   * library that took 103 execs in argv takes one). A file marked `secret` is written 0600,
   * never through a link. A later write of the same path wins, as in order.
   */
  const writeWorkspaceFilesBody = Effect.fn("SessionEngine.writeWorkspaceFiles")(function* (
    session: Session,
    workspace: WorkspaceRef,
    files: ReadonlyArray<
      WorkspaceFile & {
        readonly replaceWithin?: string;
        readonly secret?: boolean;
        readonly absent?: boolean;
        readonly within?: ContainedPlacement;
      }
    >,
    purpose: PickupBinding["purpose"] = "workspace-files",
    /**
     * A person's own delivery (docs/adr/0016, Delivery 15): written as their user, through a
     * ticket bound to them, which only their own token redeems. Absent: as before, root and
     * the session's owner.
     */
    as?: PersonExec,
  ) {
    const latest = new Map<string, (typeof files)[number]>();
    for (const file of files) latest.set(file.path, file);
    const unique = [...latest.values()];
    if (unique.length === 0) return;
    const ticket = yield* mintPickup(
      purpose,
      session,
      as === undefined ? session.ownerUserId : as.person.accountId,
      workspace,
      unique,
    );
    const argv = writeFilesPickupExec(
      unique.map((file) => ({
        path: file.path,
        ...(file.replaceWithin === undefined ? {} : { replaceWithin: file.replaceWithin }),
        secret: file.secret === true,
        // A person's saved state stays theirs: 0600 files, no directory opened up.
        private:
          file.absent !== true &&
          file.within === undefined &&
          as !== undefined &&
          file.path.startsWith(`${as.places.saved}/`),
        absent: file.absent === true,
        ...(file.within === undefined ? {} : { within: file.within }),
      })),
      ticket,
    );
    const result = yield* (
      as === undefined ? sealant.exec(workspace.id, argv) : execAsPerson(workspace, as, argv)
    ).pipe(
      Effect.ensuring(Effect.sync(() => pickups.discard(ticket))),
      Effect.mapError((error) => new WorkspaceFileError({ path: "", message: error.message })),
    );
    if (result.exitCode !== 0) {
      return yield* new WorkspaceFileError({
        path: unique.at(-1)?.path ?? "",
        message: `exit ${result.exitCode}: ${result.stderr.trim()}`,
      });
    }
  });

  const writeWorkspaceFiles: typeof writeWorkspaceFilesBody = (session, ...rest) =>
    whileAdmitted(removalFences, session.id, writeWorkspaceFilesBody(session, ...rest));

  /**
   * Mend's default shell profile (`shell-profile.ts`): `~/.zshrc` and
   * `~/.config/starship.toml`, each written only where nothing exists, so a file the owner's
   * dotfiles put there at boot stays. Only for a managed image whose shell is zsh, and only
   * while the project leaves the switch on. Best-effort like the git author: a shell without
   * it still works, and the warning says why.
   */
  const applyDefaultShellProfile = Effect.fn("SessionEngine.applyDefaultShellProfile")(function* (
    sessionId: SessionId,
    workspace: WorkspaceRef,
    project: Project,
    workspaceImage: WorkspaceImage,
    /** Into a person's own home, as them, after their dotfiles (docs/adr/0016, decision 11). */
    as?: PersonExec,
    /** Whether the person's first-process marker rides the profile (not while dotfiles apply). */
    options: { readonly mark: boolean } = { mark: true },
  ) {
    // Answers whether the person's first-process marker was written with the profile.
    if (!shellProfileApplies(project, workspaceImage)) return false;
    return yield* Effect.gen(function* () {
      const profile = yield* loadShellProfile;
      // A person's first-process deliveries are done once this is written in their home.
      const files =
        as === undefined || !options.mark
          ? profile
          : [...profile, { path: FIRST_PROCESS_DONE, bytes: new TextEncoder().encode("done") }];
      for (const argv of writeAbsentHomeFilesExecs(files)) {
        const result = yield* as === undefined
          ? sealant.exec(workspace.id, argv)
          : execAsPerson(workspace, as, argv);
        if (result.exitCode !== 0) {
          return yield* new WorkspaceFileError({
            path: "~",
            message: `exit ${result.exitCode}: ${result.stderr.trim()}`,
          });
        }
        for (const file of parseHomeFileOutcomes(result.stdout)) {
          if (file.path === FIRST_PROCESS_DONE) continue;
          yield* Effect.logInfo(
            file.outcome === "written"
              ? "session engine: default shell profile · written"
              : "session engine: default shell profile · a file exists, left as it is",
          ).pipe(Effect.annotateLogs({ sessionId, path: `~/${file.path}` }));
        }
      }
      return as !== undefined && options.mark;
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          "session engine: the default shell profile was not written in the workspace",
        ).pipe(Effect.annotateLogs({ sessionId, message: error.message }), Effect.as(false)),
      ),
    );
  });

  /**
   * Capture mode's skills delivery: the same plan the co-located store writes beside the
   * mounted harness home (`skills.ts`), applied inside the live workspace's own. Best-effort
   * like the host write: a launch never fails over its skills. A directory that is not
   * exactly what Mend delivered there is moved aside, never deleted, and said so.
   */
  const deliverSkillsToWorkspace = Effect.fn("SessionEngine.deliverSkillsToWorkspace")(function* (
    session: Session,
    project: Project,
    workspace: WorkspaceRef,
    /**
     * A person's own delivery (docs/adr/0016, Delivery 15): their library into their home
     * `R`, as them, with Mend's manifests and anything kept aside in their saved directory
     * `P` (`.claude/skills` is itself `P`'s, through its link), read from what one exec read.
     */
    as?: PersonDelivery,
  ) {
    const libraries = yield* skillsRepo.forLaunch(
      as === undefined ? session.ownerUserId : as.person.accountId,
      project.id,
    );
    const bundles = mergeSkillLibraries(libraries, {
      inheritUserSkills: project.inheritUserSkills,
    });
    const home = as === undefined ? HARNESS_HOME_MOUNT_PATH : as.places.home;
    const manifestPath =
      as === undefined
        ? path.posix.join(home, MANAGED_SKILLS_MANIFEST)
        : path.posix.join(as.places.saved, PERSON_SKILLS_MANIFEST);
    const digestsPath =
      as === undefined
        ? path.posix.join(home, MANAGED_SKILLS_DIGESTS)
        : path.posix.join(as.places.saved, PERSON_SKILLS_DIGESTS);
    const readText = (file: string) =>
      sealant
        .exec(workspace.id, ["cat", file])
        .pipe(Effect.map((result) => (result.exitCode === 0 ? result.stdout : null)));
    const plan = planSkills(
      parseManagedSkills(
        as === undefined
          ? yield* readText(manifestPath)
          : (as.records.get("skills-manifest") ?? null),
      ),
      bundles,
      parseManagedSkillDigests(
        as === undefined
          ? yield* readText(digestsPath)
          : (as.records.get("skills-digests") ?? null),
      ),
    );
    if (plan === null) return;
    const inHome = (relative: string) => path.posix.join(home, relative);
    const kept =
      as === undefined
        ? skillsKeptDir(new Date(clock.currentTimeMillisUnsafe()))
        : path.posix.join(
            as.places.saved,
            personSavedPathOf(skillsKeptDir(new Date(clock.currentTimeMillisUnsafe()))),
          );
    const vacate = vacateSkillsExec(home, kept, plan);
    const prepared = yield* as === undefined
      ? sealant.exec(workspace.id, vacate)
      : execAsPerson(workspace, as, vacate);
    const vacated = parseSkillsVacateOutcomes(prepared.stdout);
    yield* logSkillsVacated(session.id, vacated);
    if (prepared.exitCode !== 0) {
      return yield* new WorkspaceFileError({
        path: home,
        message: `exit ${prepared.exitCode}: ${prepared.stderr.trim()}`,
      });
    }
    const encoder = new TextEncoder();
    yield* writeWorkspaceFiles(
      session,
      workspace,
      [
        ...skillFilesToWrite(plan, vacated).map((file) => ({
          path: inHome(file.path),
          bytes: encoder.encode(file.contents),
        })),
        { path: manifestPath, bytes: encoder.encode(plan.manifest) },
        { path: digestsPath, bytes: encoder.encode(plan.digests) },
      ],
      "workspace-files",
      as,
    );
  });

  /**
   * A pi session's harness home, made to hold its owner's freshly delivered profile, or none
   * (`preparePiProfileExec`, pi-profile.ts): in capture mode the harness home is the
   * worktree's, so the profile and settings there are whoever's session delivered last. What
   * is there is moved aside, never deleted, then the owner's profile is written. After the
   * relocation, so it lands where pi reads: beside the mounted harness home in the co-located
   * store, through exec in capture mode. Not best-effort: any failure stops the launch, since
   * pi would otherwise run on another person's profile, or on the owner's half delivered.
   */
  const deliverPiProfile = Effect.fnUntraced(function* (
    session: Session,
    project: Project,
    workspace: WorkspaceRef,
    /** Whose own MCP servers the profile's `mcp.json` gets (`mcpPersonOf`); null: none. */
    mcpOf: string | null,
    /** A person's own pi profile, into their own home, as them (docs/adr/0016, Delivery 15). */
    as?: PersonExec,
  ) {
    if (session.harness !== "pi") return;
    const owner = as === undefined ? session.ownerUserId : as.person.accountId;
    const saved = owner === null ? null : yield* piProfiles.forUser(owner);
    const profile =
      saved === null ? null : planPiProfile({ digest: saved.profile.digest, files: saved.files });
    const plan =
      profile === null || mcpOf === null ? profile : yield* withPersonalPiMcp(profile, mcpOf);
    if (capture === null) {
      const outcomes = yield* materializePiProfile(
        harnessHomePathOf(project.storePath, session.id),
        plan,
      ).pipe(Effect.mapError((error) => piProfileNotDelivered(error.message)));
      yield* logPiProfileVacated(session.id, outcomes);
      return;
    }
    // A person's profile lives in their home `R`, which is never saved: their keys
    // (`mcp.json`) never reach their saved directory.
    const home = as === undefined ? HARNESS_HOME_MOUNT_PATH : as.places.home;
    const prepare = preparePiProfileExec(
      home,
      piProfileKeptDir(new Date(clock.currentTimeMillisUnsafe())),
      plan,
    );
    const prepared = yield* (
      as === undefined ? sealant.exec(workspace.id, prepare) : execAsPerson(workspace, as, prepare)
    ).pipe(Effect.mapError((error) => piProfileNotDelivered(error.message)));
    const vacated = parseSkillsVacateOutcomes(prepared.stdout);
    yield* logPiProfileVacated(session.id, vacated);
    if (prepared.exitCode !== 0) {
      return yield* piProfileNotDelivered(`exit ${prepared.exitCode}: ${prepared.stderr.trim()}`);
    }
    if (plan === null) return;
    // The profile can hold the person's keys (`mcp.json`'s headers, env and client secrets;
    // settings and extensions may too), so none of it rides argv: the pickup writer. The
    // `mcp.json` is written 0600, never through a link.
    yield* writeWorkspaceFiles(
      session,
      workspace,
      piProfileFilesToWrite(plan, vacated).map((file) => ({
        path: path.posix.join(home, file.path),
        bytes: file.bytes,
        secret: file.path === path.posix.join(PI_PROFILE_HOME_DIR, PI_PROFILE_SECRET_FILE),
      })),
      "pi-profile",
      as,
    ).pipe(Effect.mapError((error) => piProfileNotDelivered(error.message)));
  });

  /**
   * The owner's agent memory for the project (`agent-memory.ts`, docs/adr/0009), into the
   * session's harness home after the relocation: host-side in the co-located store, through
   * exec in capture mode. Best-effort: an agent without it still starts.
   *
   * In capture mode another person's memory never reaches it: `handOverAgentMemory` has
   * already moved it aside. An image without node cannot run the program; that is said once
   * per image, and its later launches stage nothing.
   */
  const deliverAgentMemory = Effect.fn("SessionEngine.deliverAgentMemory")(function* (
    session: Session,
    project: Project,
    workspace: WorkspaceRef,
    /**
     * A person's own memory, into their own saved directory `P` (where `R`'s memory links lead,
     * and where Codex keeps its summary database), as them (docs/adr/0016, decision 9).
     */
    as?: PersonDelivery,
  ) {
    if (as !== undefined) return yield* deliverPersonMemory(session, project, workspace, as);
    if (session.ownerUserId === null) return;
    const stored = yield* agentMemory.forLaunch(session.ownerUserId, project.id);
    const plan = planAgentMemory(stored, new Date(clock.currentTimeMillisUnsafe()));
    if (capture === null) {
      const home = harnessHomePathOf(project.storePath, session.id);
      // Nothing stored and nothing delivered before: nothing to write, not even a record.
      const deliveredBefore = yield* Effect.promise(() =>
        fs.access(path.join(home, AGENT_MEMORY_DELIVERED)).then(
          () => true,
          () => false,
        ),
      );
      if (stored.length === 0 && !deliveredBefore) return;
      yield* logAgentMemoryDelivered(
        session.id,
        yield* materializeAgentMemory(home, plan, session.ownerUserId),
      );
      return;
    }
    const home = HARNESS_HOME_MOUNT_PATH;
    const image =
      session.workspaceImage === null
        ? "the default image"
        : JSON.stringify(session.workspaceImage);
    // Nothing staged where the program cannot run: staged files would stay in the shared home.
    if (nodelessImages.has(image)) return;
    if (stored.length === 0) {
      const before = yield* sealant.exec(workspace.id, [
        "cat",
        path.posix.join(home, AGENT_MEMORY_DELIVERED),
      ]);
      if (before.exitCode !== 0) return;
    }
    yield* writeWorkspaceFiles(
      session,
      workspace,
      plan.staged.map((file) => ({
        path: path.posix.join(home, file.path),
        bytes: file.bytes,
      })),
    );
    const delivered = yield* sealant.exec(
      workspace.id,
      deliverAgentMemoryExec(home, plan, session.ownerUserId),
    );
    // `sh` says 127 for a command it cannot find: an image without node. What was staged for
    // the program goes, so this person's memory does not stay in the worktree's home.
    if (delivered.exitCode === 127) {
      yield* sealant
        .exec(workspace.id, ["rm", "-rf", path.posix.join(home, ".mend/agent-memory-incoming")])
        .pipe(Effect.ignore);
      if (!nodelessImages.has(image)) {
        nodelessImages.add(image);
        yield* Effect.logInfo(
          "session engine: agent memory not delivered · the image has no node · said once per image",
        ).pipe(Effect.annotateLogs({ sessionId: session.id, image }));
      }
      return;
    }
    yield* logAgentMemoryDelivered(session.id, parseAgentMemoryOutcomes(delivered.stdout));
    if (delivered.exitCode !== 0) {
      return yield* new WorkspaceFileError({
        path: home,
        message: `exit ${delivered.exitCode}: ${delivered.stderr.trim()}`,
      });
    }
  });

  /**
   * A person's memory for the project into their saved directory `P` (docs/adr/0016, decision
   * 9): Claude's and Codex's memory folders where `R` links to them, Codex's summary database
   * in `P/codex-db` (`CODEX_SQLITE_HOME`), Mend's record and kept files in `P/.mend-saved`
   * (`personSavedPathOf`), as the person. No hand-over and no owner record: `P` is theirs.
   */
  const deliverPersonMemory = Effect.fn("SessionEngine.deliverPersonMemory")(function* (
    session: Session,
    project: Project,
    workspace: WorkspaceRef,
    as: PersonDelivery,
  ) {
    const stored = yield* agentMemory.forLaunch(as.person.accountId, project.id);
    // Nothing stored and nothing delivered before: nothing to write, not even a record.
    if (stored.length === 0 && (as.records.get("memory-delivered") ?? null) === null) return;
    const plan = mapAgentMemoryPlan(
      planAgentMemory(stored, new Date(clock.currentTimeMillisUnsafe())),
      personSavedPathOf,
    );
    // Already in `P` as stored, from their earlier start in this executor: nothing to stage or
    // run (a same-person join of a live executor).
    if (personMemoryInPlace(plan.list, as.records)) {
      return yield* Effect.logInfo("session engine: agent memory · already in place").pipe(
        Effect.annotateLogs({ sessionId: session.id, files: stored.length }),
      );
    }
    const home = as.places.saved;
    yield* writeWorkspaceFiles(
      session,
      workspace,
      plan.staged.map((file) => ({
        path: path.posix.join(home, file.path),
        bytes: file.bytes,
      })),
      "workspace-files",
      as,
    );
    const delivered = yield* execAsPerson(
      workspace,
      as,
      deliverAgentMemoryExec(home, plan, "", {
        incoming: plan.incoming,
        record: personSavedPathOf(AGENT_MEMORY_DELIVERED),
      }),
    );
    // `sh` says 127 for a command it cannot find: an image without node. What was staged goes.
    if (delivered.exitCode === 127) {
      yield* execAsPerson(workspace, as, ["rm", "-rf", path.posix.join(home, plan.incoming)]).pipe(
        Effect.ignore,
      );
      yield* Effect.logInfo(
        "session engine: agent memory not delivered · the image has no node",
      ).pipe(Effect.annotateLogs({ sessionId: session.id, person: as.person.name }));
      return;
    }
    yield* logAgentMemoryDelivered(session.id, parseAgentMemoryOutcomes(delivered.stdout));
    if (delivered.exitCode !== 0) {
      return yield* new WorkspaceFileError({
        path: home,
        message: `exit ${delivered.exitCode}: ${delivered.stderr.trim()}`,
      });
    }
  });

  /**
   * Capture mode: the worktree's home is handed to the person launching this executor before
   * any of their memory goes in (docs/adr/0009). The home holds whatever the worktree's last
   * executor left: the memory of the person the server recorded for it (`agent_memory_homes`,
   * which outlives the session rows). The launcher's own home costs a few database reads and
   * one write, and nothing in the executor. When it was someone else's, or nobody's the server
   * can name:
   * - the home is first read back into the previous person's memory, so what they learned and
   *   had not saved yet reaches them. Nobody the server cannot name is credited;
   * - then every memory path moves to `.mend/agent-memory-kept/<stamp>-handover-…`, never
   *   deleted, and the owner record names the new person, written even when the home held
   *   nothing;
   * - then the server records the home as the launcher's, pending, before any delivery step
   *   that can fail, and forces a capture of the moved home off the launch path. The record
   *   counts once this executor's first caught-up flush after the move has placed it and a
   *   capture of its epoch at that position is on the chain (`recordedHomeOf`). An executor
   *   lost before that leaves the previous home recorded, as the restored head holds it.
   *
   * Load-bearing, as pi's profile is: a hand-over that cannot finish fails the launch rather
   * than start an agent on another person's memory. A join waits while it runs
   * (`awaitWorktreeHolder`). A worktree the server recorded nothing for (executors launched
   * before the record): its latest executor that ran a process, else its other sessions, all
   * the launcher's or all one other person's.
   */
  const handOverAgentMemory = Effect.fn("SessionEngine.handOverAgentMemory")(
    function* (session: Session, workspace: WorkspaceRef) {
      if (capture === null) return;
      const owner = session.ownerUserId;
      // Pending until a caught-up flush of this executor places it and its capture is saved.
      const epoch = (yield* capture.repo.leaseOf(session.worktreeId))?.epoch ?? null;
      const recordHome =
        epoch === null
          ? Effect.logWarning(
              "session engine: agent memory · the hand-over was not recorded · no lease",
            ).pipe(Effect.annotateLogs({ sessionId: session.id }))
          : agentMemory.recordPendingHome(
              session.worktreeId,
              { userId: owner, sessionId: session.id, workspaceId: workspace.id },
              epoch,
            );
      const recorded = yield* recordedHomeOf(session.worktreeId);
      let from: { readonly userId: string | null; readonly sessionId: string | null } | null =
        recorded?.settled ??
        (yield* latestExecutorOf(session.worktreeId, recorded?.pendingWorkspaceId ?? null));
      if (from === null) {
        const others = (yield* sessions.listForWorktree(session.worktreeId)).filter(
          (member) => member.id !== session.id,
        );
        const owners = new Set(others.map((member) => member.ownerUserId));
        const [only] = others;
        from =
          owners.size === 0
            ? { userId: owner, sessionId: session.id }
            : owners.size === 1 && only !== undefined
              ? { userId: only.ownerUserId, sessionId: only.id }
              : null;
      }
      if (owner !== null && from?.userId === owner) return yield* recordHome;
      let credited: string | null = null;
      if (from !== null && from.userId !== null) {
        const read = yield* inOneReadPass(agentMemoryFromCapture(session)).pipe(
          Effect.mapError((error) =>
            notHandedOver(
              `the previous person's memory in this worktree could not be read: ${error.message}`,
              error,
            ),
          ),
        );
        if (read !== null) {
          yield* creditAgentMemory(
            from.userId,
            from.sessionId ?? `handover:${session.id}`,
            session.projectId,
            read,
          ).pipe(
            Effect.mapError((error) =>
              notHandedOver(
                `the previous person's memory in this worktree could not be saved for them: ${String(error)}`,
                error,
              ),
            ),
          );
          credited = from.userId;
        }
      }
      const kept = agentMemoryHandoverKeptDir(new Date(clock.currentTimeMillisUnsafe()));
      const result = yield* sealant.exec(
        workspace.id,
        handOverAgentMemoryExec(HARNESS_HOME_MOUNT_PATH, kept, owner ?? ""),
      );
      if (result.exitCode !== 0) {
        return yield* notHandedOver(
          `another person's memory in this worktree could not be moved aside: exit ${result.exitCode}: ${result.stderr.trim()}`,
          null,
        );
      }
      yield* recordHome;
      // A capture of the moved home, forced off the launch path: its caught-up answer places
      // the record (`observeCaptureFlushFenced`), and so does any later one of this executor.
      // Never a capture staged before the move.
      yield* forkSealantBackground(
        workspaceFinalFlushed(session.worktreeId, SealantWorkspaceId.make(workspace.id)).pipe(
          Effect.flatMap((ending) =>
            // An executor sent its final flush admits no other; that final places the record.
            ending
              ? Effect.void
              : observeCaptureFlush(
                  session,
                  workspace,
                  "agent memory hand-over",
                  CHECKPOINT_FLUSH_TIMEOUT,
                  "suspend",
                ),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("session engine: agent memory · forced capture failed").pipe(
              Effect.annotateLogs({ sessionId: session.id, cause: Cause.pretty(cause) }),
            ),
          ),
        ),
        scope,
      );
      yield* Effect.logInfo("session engine: agent memory · handed over").pipe(
        Effect.annotateLogs({
          sessionId: session.id,
          credited: credited === null ? "nobody" : "the previous person",
          kept,
          moved: result.stdout.split("\n").filter((line) => line.startsWith("memory moved")).length,
        }),
      );
    },
    (effect, session) =>
      Effect.suspend(() => {
        memoryHandovers.add(session.worktreeId);
        return effect;
      }).pipe(Effect.ensuring(Effect.sync(() => memoryHandovers.delete(session.worktreeId)))),
  );

  /**
   * Capture mode, before a Codex starts in a worktree's home that is the launcher's (a launch,
   * or a later run in their own executor): every conversation there that is not the
   * launcher's comes out of Codex's memory (`CODEX_WITHHOLD_PROGRAM`), or Codex would
   * summarise other people's conversations into the launcher's memory at its next turn. The
   * launcher's own: their sessions' conversations in this worktree and what this launch
   * carried. When that cannot be done (no node, no `node:sqlite`, a renamed state database, a
   * database another Codex held past the wait), this launch's Codex starts with its memory
   * off. Answers whether it may keep it on. A join never comes here.
   */
  const withholdCodexThreads = Effect.fnUntraced(function* (
    session: Session,
    workspace: WorkspaceRef,
    argv: ReadonlyArray<string>,
    carried: ReadonlyArray<string>,
  ) {
    if (capture === null || !launchesCodex(argv)) return true;
    const members = (yield* sessions.listForWorktree(session.worktreeId)).filter(
      (member) => member.ownerUserId !== null && member.ownerUserId === session.ownerUserId,
    );
    const rows =
      members.length === 0
        ? []
        : yield* processes.listForSessions(members.map((member) => member.id));
    const own = [
      ...new Set([
        ...rows.flatMap((row) =>
          row.harness === "codex" && row.providerSessionId !== null ? [row.providerSessionId] : [],
        ),
        ...carried,
      ]),
    ];
    const result = yield* sealant
      .exec(workspace.id, withholdCodexThreadsExec(HARNESS_HOME_MOUNT_PATH, own))
      .pipe(
        Effect.catch((error) =>
          Effect.succeed({ exitCode: -1, stdout: "", stderr: error.message }),
        ),
      );
    const mayStayOn = codexMemoryMayStayOn(result.exitCode, result.stdout);
    if (!mayStayOn) {
      yield* Effect.logInfo(
        "session engine: codex memory off for this launch · other people's conversations in the home could not be withheld",
      ).pipe(
        Effect.annotateLogs({
          sessionId: session.id,
          exitCode: result.exitCode,
          said: result.stdout.trim() || result.stderr.trim(),
        }),
      );
    }
    return mayStayOn;
  });

  /**
   * Before the harness home relocation runs over a home a secret file was delivered into: a
   * file at a path that has been reserved since (`.local/state/opencode` became a captured
   * directory on 2026-10-04) would otherwise move into the captured root with its directory,
   * and secret files are never captured. The home's own record names what Mend delivered
   * there. Each such file is removed while it still holds the bytes Mend wrote on a plain path;
   * anything else there (edited since, reached through a link) is moved whole to
   * `~/.mend/secret-files-set-aside/` in the executor's own home, never deleted, and the
   * session line says where. The record forgets each one that is gone from the path.
   *
   * Fails, and the caller refuses the relocation, when the record cannot be read or a file
   * cannot be taken out: starting anyway could capture a secret. A record that is another
   * workspace's names nothing here. Nothing to do on a fresh home, which has no record.
   */
  const evictReservedSecretFiles = Effect.fn("SessionEngine.evictReservedSecretFiles")(function* (
    session: Session,
    workspace: WorkspaceRef,
  ) {
    const read = yield* sealant
      .exec(workspace.id, secretFilesDeliveredExec)
      .pipe(
        Effect.mapError((error) => secretFilesNotSetAside(`the home's record: ${error.message}`)),
      );
    if (read.exitCode !== 0)
      return yield* secretFilesNotSetAside(`the home's record: exit ${read.exitCode}`);
    const recordText = read.stdout.trim();
    if (recordText === "") return;
    const json = yield* secretCipher
      .decrypt(recordText)
      .pipe(Effect.mapError(() => secretFilesNotSetAside("the home's record does not unseal")));
    const record = decodeSecretFilesRecord(json, workspace.id);
    if (record === null) return;
    const reserved = record.files.filter((file) => reservedSecretFileRoot(file.path) !== null);
    if (reserved.length === 0) return;
    const stamp = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
    const result = yield* sealant
      .exec(workspace.id, secretFilesSetAsideExec(reserved, stamp))
      .pipe(Effect.mapError((error) => secretFilesNotSetAside(error.message)));
    const outcomes = parseSecretFileOutcomes(result.stdout);
    const done = new Map(
      outcomes
        .filter(
          (outcome) =>
            outcome.outcome === "removed" ||
            outcome.outcome === "absent" ||
            outcome.outcome === "moved",
        )
        .map((outcome) => [outcome.path, outcome] as const),
    );
    const next = record.files.filter((file) => !done.has(file.path));
    const nextRecord =
      next.length === 0
        ? null
        : yield* secretCipher
            .encrypt(encodeSecretFilesRecord({ workspaceId: workspace.id, files: next }))
            .pipe(Effect.orElseSucceed(() => null));
    yield* sealant.exec(workspace.id, secretFilesRecordExec(nextRecord)).pipe(Effect.ignore);
    for (const outcome of done.values()) {
      if (outcome.outcome !== "moved") continue;
      const words = `secret file ~/${outcome.path} · under a directory sessions now save · moved to ${outcome.movedTo ?? `~/${SECRET_FILES_SET_ASIDE}`}`;
      yield* Effect.logWarning(`session engine: ${words}`).pipe(
        Effect.annotateLogs({ sessionId: session.id, path: `~/${outcome.path}` }),
      );
      yield* noteLaunchWords(session.id, words).pipe(Effect.ignore);
    }
    const left = reserved.filter((file) => !done.has(file.path));
    if (result.exitCode !== 0 || left.length > 0) {
      const failed = outcomes.filter((outcome) => outcome.outcome === "failed");
      return yield* secretFilesNotSetAside(
        failed.length > 0
          ? failed.map((outcome) => `~/${outcome.path}: ${outcome.reason ?? "failed"}`).join("; ")
          : `exit ${result.exitCode}: ${left.map((file) => `~/${file.path}`).join(", ")}`,
      );
    }
  });

  /**
   * The owner's secret files (docs/adr/0010-secret-files.md, `secret-files.ts`), into the
   * workspace's own `$HOME` after the relocation and before the harness starts, in both
   * stores through exec: the home is the executor's disk, which no capture root covers. The
   * sealed set is read once per launch and unsealed here, the only place Mend holds the
   * bytes; the workspace proves each path is still a plain path in the home before writing.
   * Best-effort like skills: an agent without its files still starts, and the session line
   * says which were not written and why.
   */
  const deliverSecretFiles = Effect.fn("SessionEngine.deliverSecretFiles")(function* (
    session: Session,
    workspace: WorkspaceRef,
    /**
     * A person's own files, into their own home, as them, through a ticket bound to them
     * (docs/adr/0016, decision 11), with their home's record read by `personRecordsExec`.
     */
    as?: PersonDelivery,
  ) {
    const person = as === undefined ? session.ownerUserId : as.person.accountId;
    if (person === null) return;
    const run = (argv: ReadonlyArray<string>) =>
      as === undefined ? sealant.exec(workspace.id, argv) : execAsPerson(workspace, as, argv);
    const sealed = yield* secretFiles.sealedForLaunch(person);
    // What an earlier delivery wrote into this home (`~/.mend/secret-files`, sealed with the
    // machine key and bound to this workspace, each file with its digest): a file the person
    // no longer keeps is removed, so a retained executor's next run does not read it. A record
    // that does not unseal, or is another workspace's, is nobody's word and says nothing.
    const recordText =
      as === undefined
        ? (yield* sealant.exec(workspace.id, secretFilesDeliveredExec)).stdout.trim()
        : (as.records.get("secret-files") ?? "").trim();
    const record =
      recordText === ""
        ? null
        : yield* secretCipher.decrypt(recordText).pipe(
            Effect.map((json) => decodeSecretFilesRecord(json, workspace.id)),
            Effect.orElseSucceed(() => null),
          );
    if (recordText !== "" && record === null) {
      yield* Effect.logWarning(
        "session engine: secret files · the home's record is not this workspace's, ignored",
      ).pipe(Effect.annotateLogs({ sessionId: session.id }));
    }
    const before = record?.files ?? [];
    const connection = yield* doppler.connection(person);
    if (sealed.length === 0 && before.length === 0 && connection === null) return;
    const unsealed = yield* Effect.forEach(
      sealed,
      (file) =>
        secretCipher.decrypt(file.sealedContents).pipe(
          Effect.map((base64) => ({
            path: file.path,
            bytes: new Uint8Array(Buffer.from(base64, "base64")),
          })),
          // Named by PATH only: a broken or rotated machine key must never print a file.
          Effect.mapError(
            () =>
              new WorkspaceFileError({
                path: file.path,
                message: `~/${file.path} could not be unsealed with this machine's key`,
              }),
          ),
        ),
      { concurrency: 1 },
    );
    if (connection !== null) {
      const selection =
        (yield* doppler.mappings(person)).find(
          (mapping) => mapping.projectId === session.projectId,
        ) ?? null;
      const token = yield* secretCipher.decrypt(connection.sealedToken).pipe(
        Effect.mapError(
          () =>
            new WorkspaceFileError({
              path: DOPPLER_CONFIG_PATH,
              message: "Doppler token could not be unsealed",
            }),
        ),
      );
      // Only the one pickup owns these bytes. No Doppler calls or CLI checks at launch.
      const contents = dopplerConfigContents(token, "/workspace/repo", selection);
      const existing = unsealed.findIndex((file) => file.path === DOPPLER_CONFIG_PATH);
      if (existing !== -1) unsealed.splice(existing, 1);
      unsealed.push({ path: DOPPLER_CONFIG_PATH, bytes: new TextEncoder().encode(contents) });
    }
    const plan = planSecretFiles(unsealed);
    const outcomes: Array<SecretFileOutcome> = [...plan.refused];
    // One delivery's own staging names, and its staging files gone whatever ends it early.
    const stamp = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
    const paths = plan.files.map((file) => file.path);
    // One exec for every file, carrying a pickup ticket and the paths, never a byte: the
    // platform keeps every exec's argv for good. The exec redeems the ticket over the session
    // channel; the ticket dies with the exec, redeemed or not.
    if (paths.length > 0) {
      const ticket = yield* mintPickup("secret-files", session, person, workspace, plan.files);
      yield* Effect.gen(function* () {
        const result = yield* run(secretFilesPickupExec(paths, stamp, ticket));
        outcomes.push(...parseSecretFileOutcomes(result.stdout));
        if (result.exitCode !== 0) {
          return yield* new WorkspaceFileError({
            path: "~",
            message: `exit ${result.exitCode}: ${result.stderr.trim()}`,
          });
        }
      }).pipe(
        Effect.ensuring(Effect.sync(() => pickups.discard(ticket))),
        Effect.onExit((exit) =>
          Exit.isSuccess(exit)
            ? Effect.void
            : run(secretFilesCleanupExec(paths, stamp)).pipe(Effect.ignore),
        ),
      );
    }
    // A planned path the workspace said nothing about was not written: said so, not lost.
    const answered = new Set(outcomes.map((outcome) => outcome.path));
    for (const file of plan.files) {
      if (!answered.has(file.path)) {
        outcomes.push({
          path: file.path,
          outcome: "refused",
          reason: "the workspace gave no word of it",
        });
      }
    }
    // A file delivered before and no longer kept goes, when it still holds the bytes Mend
    // wrote; one still kept but refused this time stays recorded, so a later delivery can
    // still remove it, and so does one whose removal was refused.
    const digests = new Map(
      plan.files.map((file) => [file.path, createHash("sha256").update(file.bytes).digest("hex")]),
    );
    const stale = before.filter((file) => !digests.has(file.path));
    if (stale.length > 0) {
      const removed = yield* run(secretFilesRemoveExec(stale, true));
      outcomes.push(...parseSecretFileOutcomes(removed.stdout));
    }
    const written = new Set(
      outcomes.filter((outcome) => outcome.outcome === "written").map((o) => o.path),
    );
    const removalRefused = new Set(
      outcomes.filter((outcome) => outcome.outcome === "kept").map((o) => o.path),
    );
    const next: SecretFilesRecord["files"] = [
      ...plan.files.flatMap((file) =>
        written.has(file.path)
          ? [{ path: file.path, sha256: digests.get(file.path) ?? "" }]
          : before.filter((old) => old.path === file.path),
      ),
      ...stale.filter((file) => removalRefused.has(file.path)),
    ];
    const nextRecord =
      next.length === 0
        ? null
        : yield* secretCipher
            .encrypt(encodeSecretFilesRecord({ workspaceId: workspace.id, files: next }))
            .pipe(Effect.orElseSucceed(() => null));
    yield* run(secretFilesRecordExec(nextRecord)).pipe(Effect.ignore);
    for (const outcome of foldSecretFileOutcomes(outcomes)) {
      yield* (
        outcome.outcome === "refused"
          ? Effect.logWarning("session engine: secret file · not written")
          : Effect.logInfo(`session engine: secret file · ${outcome.outcome}`)
      ).pipe(
        Effect.annotateLogs({
          sessionId: session.id,
          path: `~/${outcome.path}`,
          ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
        }),
      );
    }
    const refused = foldSecretFileOutcomes(outcomes).filter(
      (outcome) => outcome.outcome === "refused",
    );
    if (refused.length > 0) yield* noteLaunchWords(session.id, secretFilesRefusedWords(refused));
  });

  /** A server's transport with its full URL: unsealed, or as a row from before sealing holds it. */
  const fullMcpTransportOf = (
    transport: McpTransport,
    sealedUrl: string | null,
  ): Effect.Effect<McpTransport, SecretCipherError> => {
    if (transport._tag === "stdio" || sealedUrl === null) return Effect.succeed(transport);
    const tag = transport._tag;
    return secretCipher.decrypt(sealedUrl).pipe(
      Effect.flatMap(mcpUrlOfSealed),
      Effect.map((url) => ({ _tag: tag, url })),
    );
  };

  /**
   * A person's MCP servers that are on, their secrets unsealed (docs/adr/0024), each with its
   * kept sign-in still sealed.
   */
  const unsealedMcpServersOf = Effect.fnUntraced(function* (accountId: string) {
    const sealed = yield* mcpServers.forLaunch(accountId);
    return yield* Effect.forEach(
      sealed,
      (server) =>
        Effect.all({
          transport: fullMcpTransportOf(server.transport, server.sealedUrl),
          secrets:
            server.sealedSecrets === null
              ? Effect.succeed({})
              : secretCipher.decrypt(server.sealedSecrets).pipe(Effect.flatMap(decodeMcpSecrets)),
        }).pipe(
          Effect.map(
            ({ transport, secrets }): LaunchMcpServer => ({
              name: server.name,
              transport,
              secrets,
              signIn: server.signIn,
              signInResetAt: server.signInResetAt,
            }),
          ),
        ),
      { concurrency: 1 },
    );
  });

  /**
   * Keep a harvested sign-in for the server it names (`keepSignIn`). Claude reports the full URL
   * it called, and a row keeps a sealed URL's shown form, so the URL is matched here, unsealed,
   * and the repository is handed the URL as the row keeps it.
   */
  const keepMcpSignIn = (accountId: string, observed: McpSignInObserved) =>
    Effect.gen(function* () {
      const name = observed.serverName.toLowerCase();
      const saved =
        mcpServerNameIssue(name) === null
          ? yield* mcpServers.savedOf(accountId, McpServerName.make(name))
          : null;
      if (saved === null || saved.transport._tag === "stdio") {
        return "no-server" satisfies McpSignInKept;
      }
      const full = yield* fullMcpTransportOf(saved.transport, saved.sealedUrl);
      if (full._tag === "stdio" || full.url !== observed.serverUrl) {
        return "no-server" satisfies McpSignInKept;
      }
      return yield* mcpServers.keepSignIn(accountId, {
        ...observed,
        serverUrl: saved.transport.url,
      });
    }).pipe(Effect.orDie);

  /**
   * Claude's put-back for the delivered servers (`claudeSignInsFileOf`): their kept sign-ins,
   * unsealed, and the servers forgotten since. A sign-in that cannot be unsealed is left out,
   * and the home's own copy, if any, stays.
   */
  const claudeSignInsFor = (readAt: number, dir: string, servers: ReadonlyArray<LaunchMcpServer>) =>
    Effect.forEach(
      servers,
      (server) =>
        (server.signIn === null
          ? Effect.succeed(null)
          : secretCipher.decrypt(server.signIn.sealed).pipe(
              Effect.map(signInEntryOf),
              Effect.orElseSucceed(() => null),
            )
        ).pipe(
          Effect.map(
            (entry): ServerSignIns => ({
              name: server.name,
              transport: server.transport,
              signIn:
                entry === null || server.signIn === null ? null : { key: server.signIn.key, entry },
              forgotten: server.signIn === null && server.signInResetAt !== null,
            }),
          ),
        ),
      { concurrency: 1 },
    ).pipe(Effect.map((signIns) => claudeSignInsFileOf({ dir, servers: signIns, readAt })));

  /**
   * The person's own MCP servers for one agent process (docs/adr/0024): read, unsealed, planned
   * for the harness (`planPersonalMcp`) and written 0600 as the process's user through the
   * pickup writer, never on argv. `person` is `mcpPersonOf`'s answer at the call site; `as`
   * the person-layout user the process runs as, root when null. What the session line says
   * comes back with it, for after the launch's stale words go. Never fails the launch: a
   * server list that cannot be read or written is said, and the agent starts without it.
   */
  const personalMcpFor = (input: {
    readonly session: Session;
    readonly workspace: WorkspaceRef;
    /** What the process runs: the session's harness. */
    readonly harness: string;
    readonly person: McpPerson;
    readonly as: { readonly accountId: string; readonly user: ProcessUser } | null;
  }): Effect.Effect<{ readonly mcp: PersonalMcp; readonly words: string | null }> => {
    const { session, workspace, harness, person, as } = input;
    return Effect.gen(function* () {
      if (person._tag === "Withhold") {
        if (person.accountId === null) return yield* noPersonalMcp(person.why);
        const kept = yield* mcpServers.forLaunch(person.accountId);
        return yield* noPersonalMcp(
          person.why,
          withheldMcpWords({ harness, why: person.why, hasServers: kept.length > 0 }),
        );
      }
      const readAt = yield* Clock.currentTimeMillis;
      const servers = yield* unsealedMcpServersOf(person.accountId);
      if (servers.length === 0) return yield* noPersonalMcp("no servers");
      const names = servers.map((server) => server.name);
      if (harness === "pi") {
        const profile = yield* piProfiles.forUser(person.accountId);
        return yield* noPersonalMcp(
          "pi reads them from its profile",
          profile === null
            ? personalMcpWithheldWords("pi needs an MCP extension in your pi profile")
            : personalMcpWords({ harness, delivered: names, skipped: [] }),
        );
      }
      if (harness !== "claude" && harness !== "codex") {
        return yield* noPersonalMcp(
          "harness",
          harness === "opencode"
            ? personalMcpWithheldWords("Mend does not deliver them to opencode yet")
            : null,
        );
      }
      const dir = personalMcpDir(as?.user.home ?? null);
      const plan = planPersonalMcp({ harness, dir, servers });
      const words = personalMcpWords({
        harness,
        delivered: names.filter((name) => !plan.skipped.some((skip) => skip.name === name)),
        skipped: plan.skipped,
      });
      if (plan.flags.length === 0) return yield* noPersonalMcp("none for the harness", words);
      // Sign-ins are put back only in the person's own home: a home that shares one set of
      // logins would hand them to everyone working there (docs/adr/0024).
      const signIns =
        harness === "claude" && as !== null
          ? yield* claudeSignInsFor(
              readAt,
              dir,
              servers.filter((server) => !plan.skipped.some((skip) => skip.name === server.name)),
            )
          : null;
      const writer =
        as === null
          ? undefined
          : yield* harnessLayouts.ensureIdentity(as.accountId).pipe(
              Effect.map(
                (identity): PersonExec => ({
                  person: identity,
                  user: as.user,
                  sessionId: session.id,
                  places: personPlacesOf(HARNESS_HOME_MOUNT_PATH, identity),
                }),
              ),
            );
      const encoder = new TextEncoder();
      yield* writeWorkspaceFiles(
        session,
        workspace,
        [...plan.files, ...(signIns === null ? [] : [signIns])].map((file) => ({
          path: file.path,
          bytes: encoder.encode(file.content),
          secret: true,
        })),
        "workspace-files",
        writer,
      );
      const delivered: PersonalMcp = {
        _tag: "Delivered",
        harness,
        flags: plan.flags,
        signIns: signIns?.path ?? null,
      };
      return { mcp: delivered, words };
    }).pipe(
      // Named by what failed, never by a value: a decrypt or a write names paths at most.
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("session engine: MCP servers not delivered").pipe(
              Effect.annotateLogs({ sessionId: session.id, cause: Cause.pretty(cause) }),
              Effect.andThen(
                noPersonalMcp(
                  "not delivered",
                  personalMcpWithheldWords("they could not be read or written"),
                ),
              ),
            ),
      ),
    );
  };

  /**
   * pi's profile with the person's own MCP servers merged into its `mcp.json` (docs/adr/0024),
   * written with the rest of the profile: pi reads MCP servers only through an MCP extension
   * there. A list that cannot be read leaves the profile as the person sent it.
   */
  const withPersonalPiMcp = (plan: PiProfilePlan, accountId: string) =>
    Effect.gen(function* () {
      const servers = yield* unsealedMcpServersOf(accountId);
      if (servers.length === 0) return plan;
      const at = path.posix.join(PI_PROFILE_HOME_DIR, PI_PROFILE_SECRET_FILE);
      const own = plan.files.find((file) => file.path === at);
      const merged = piMcpJsonWith(
        own === undefined ? null : new TextDecoder().decode(own.bytes),
        servers,
      );
      if (merged === null) {
        yield* Effect.logWarning(
          "session engine: MCP servers not merged into pi's profile · its mcp.json is not an object",
        );
        return plan;
      }
      const bytes = new TextEncoder().encode(merged);
      return {
        ...plan,
        files: [...plan.files.filter((file) => file.path !== at), { path: at, bytes }],
      };
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("session engine: MCP servers not merged into pi's profile").pipe(
              Effect.annotateLogs({ cause: Cause.pretty(cause) }),
              Effect.as(plan),
            ),
      ),
    );

  /**
   * Codex's memory (docs/adr/0009, "Codex"): the person's own Codex conversations on the
   * project, laid into this session's home before Codex starts. In full, the few Codex would
   * summarise and has not; as stubs, the ones it has summarised, so it keeps their summaries.
   * Never a conversation already in the home that Mend did not carry, and never one from this
   * worktree in capture mode, whose sessions share the home.
   */
  const carryCodexConversations = Effect.fn("SessionEngine.carryCodexConversations")(function* (
    session: Session,
    project: Project,
    workspace: WorkspaceRef,
    /**
     * A person's own conversations, into their saved directory `P` (where `R`'s Codex sessions
     * link to), listed in `P/.mend-saved`, as them (docs/adr/0016, decision 9).
     */
    as?: PersonExec,
  ) {
    const owner = as === undefined ? session.ownerUserId : as.person.accountId;
    if (session.harness !== "codex" || owner === null) return [];
    const stored = yield* agentMemory.forLaunch(owner, project.id);
    const summarised = yield* summarisedThreads(storedCodexDatabase(stored));
    const imported = storedCodexThreadLines(stored);
    const others = (yield* sessions.listForProject(project.id)).filter(
      (other) =>
        other.id !== session.id &&
        other.ownerUserId === owner &&
        other.harness === "codex" &&
        (capture === null || other.worktreeId !== session.worktreeId),
    );
    const revisions: Array<CodexRevision> = [];
    const facts = new Map<string, RolloutFacts>();
    // A conversation an agent holds right now is still going: never carried in full.
    const live = new Set<string>();
    const rows =
      others.length === 0 ? [] : yield* processes.listForSessions(others.map((other) => other.id));
    for (const row of rows) {
      if (row.harness !== "codex") continue;
      if (row.exitedAt === null) {
        if (row.providerSessionId !== null) live.add(row.providerSessionId);
        continue;
      }
      const stateDir = processStatePathOf(project.storePath, row.sessionId, row.id);
      const manifest = yield* readHarnessStateManifest(stateDir, row.sessionId).pipe(Effect.option);
      if (Option.isNone(manifest) || manifest.value.providerSessionId === null) continue;
      const transcriptPath = path.join(stateDir, "transcript.native");
      const read = yield* readRolloutFacts(transcriptPath);
      if (read === null) continue;
      facts.set(transcriptPath, read);
      revisions.push({
        providerSessionId: manifest.value.providerSessionId,
        transcriptPath,
        capturedAt: new Date(manifest.value.capturedAt),
      });
    }
    const plan = planCodexCarry({
      revisions,
      facts,
      summarised,
      imported,
      live,
      now: clock.currentTimeMillisUnsafe(),
    });
    if (plan.full.length === 0 && plan.stubs.length === 0) return [];
    const files = yield* prepareCarriedConversations(plan);
    if (files.length === 0) return [];
    let outcomes: ReadonlyArray<{ readonly outcome: string; readonly id: string }>;
    if (capture === null) {
      outcomes = yield* materializeCarriedConversations(
        harnessHomePathOf(project.storePath, session.id),
        files,
      );
    } else if (as !== undefined) {
      const carry = carryConversationsExec(as.places.saved, files, {
        listed: personSavedPathOf(CARRIED_TRANSCRIPTS),
        incoming: personSavedPathOf(CARRIED_INCOMING),
      });
      yield* writeWorkspaceFiles(session, workspace, carry.staged, "workspace-files", as);
      const result = yield* execAsPerson(workspace, as, carry.argv);
      outcomes = parseCarryOutcomes(result.stdout);
    } else {
      const carry = carryConversationsExec(HARNESS_HOME_MOUNT_PATH, files);
      yield* writeWorkspaceFiles(session, workspace, carry.staged);
      const result = yield* sealant.exec(workspace.id, carry.argv);
      outcomes = parseCarryOutcomes(result.stdout);
    }
    const count = (outcome: string) =>
      outcomes.filter((candidate) => candidate.outcome === outcome).length;
    yield* Effect.logInfo("session engine: codex conversations carried").pipe(
      Effect.annotateLogs({
        sessionId: session.id,
        full: plan.full.length,
        stubs: plan.stubs.length,
        written: count("written"),
        present: count("present"),
        own: count("own"),
        failed: outcomes
          .filter((outcome) => outcome.outcome === "error")
          .map((outcome) => outcome.id)
          .join(", "),
      }),
    );
    return outcomes.flatMap((outcome) =>
      outcome.outcome === "written" || outcome.outcome === "present" ? [outcome.id] : [],
    );
  });

  /** One person's deliveries at a time in an executor (docs/adr/0016, decision 11). */
  const personDeliveryLocks = yield* makeKeyedLocks<string>();

  const personDeliveryLock = (workspaceId: string, accountId: string) => ({
    withPermit: personDeliveryLocks.withLock(`${workspaceId}\u0000${accountId}`),
  });

  /**
   * Decision 8a: the in-app logins a person made inside opencode, deleted from their own
   * opencode database as them (`OPENCODE_SCRUB_PROGRAM`). Skipped while another opencode of
   * theirs runs in the executor (it may be using one; its own exit scrubs). A scrub that does
   * not finish (something reads the database, so its log cannot be emptied) is tried twice
   * more, a second apart, then answers `failed`: the caller refuses the opencode it was about
   * to start, or says so on that session's own line. Never anyone else's line.
   */
  const scrubOpencodeAs = Effect.fnUntraced(function* (
    sessionId: SessionId,
    workspace: WorkspaceRef,
    as: PersonExec,
    when: "before" | "after" | "prepare",
  ) {
    if (
      yield* harnessLiveFor(SealantWorkspaceId.make(workspace.id), as.person.accountId, "opencode")
    ) {
      yield* Effect.logInfo(
        "session engine: opencode in-app logins left for now · another opencode of theirs runs here",
      ).pipe(Effect.annotateLogs({ sessionId, person: as.person.name, when }));
      return { outcome: "skipped" as const, reason: null };
    }
    const database = opencodeDatabaseOf(as.places.home);
    let reason = "the scrub did not run";
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) yield* Effect.sleep(Duration.seconds(1));
      const ran = yield* execAsPerson(workspace, as, opencodeScrubArgv([database])).pipe(
        Effect.result,
      );
      // An executor that is going (a Stop) runs nothing more: its next one's prepare scrubs.
      if (ran._tag === "Failure") {
        yield* Effect.logWarning("session engine: opencode in-app logins not removed").pipe(
          Effect.annotateLogs({
            sessionId,
            person: as.person.name,
            when,
            reason: ran.failure.message,
          }),
        );
        return { outcome: "failed" as const, reason: ran.failure.message };
      }
      const result = ran.success;
      const outcomes = parseOpencodeScrub(result.stdout);
      const failed = outcomes.find((outcome) => outcome.outcome === "failed");
      if (failed === undefined && result.exitCode === 0) {
        const rows = outcomes.reduce((sum, outcome) => sum + outcome.rows, 0);
        if (rows > 0) {
          yield* Effect.logInfo("session engine: opencode in-app logins removed · observed").pipe(
            Effect.annotateLogs({ sessionId, person: as.person.name, when, rows }),
          );
        }
        return { outcome: "scrubbed" as const, reason: null };
      }
      reason =
        failed?.reason ?? (result.stderr.trim() || `the scrub ended with exit ${result.exitCode}`);
    }
    yield* Effect.logWarning("session engine: opencode in-app logins not removed").pipe(
      Effect.annotateLogs({ sessionId, person: as.person.name, when, reason }),
    );
    // Said on the line of the session whose opencode ended, and only there.
    if (when === "after") {
      yield* noteLaunchWords(sessionId, opencodeScrubFailedWords(reason)).pipe(Effect.ignore);
    }
    return { outcome: "failed" as const, reason };
  });

  /**
   * A person's own deliveries in a person-layout executor (docs/adr/0016, Delivery 15), into
   * their own home, as them, never anyone else's:
   * - at their first process there (`made`): their dotfiles through the platform's
   *   `dotfiles.apply`, then Mend's links put back over them and Mend's default shell profile
   *   where the dotfiles left none;
   * - then, beside each other: their skills and secret files (first process, and every agent
   *   start), their memory (agents of sessions never shared), their pi profile (a pi, unless
   *   one of theirs runs here already), their Codex conversations (a Codex), and the opencode
   *   scrub (an opencode, before it starts).
   * One exec reads what Mend last delivered there (`personRecordsExec`). Best-effort but for
   * the pi profile, which stops the start as it stops a shared launch. Serialised per person
   * and executor.
   */
  const deliverToPerson = Effect.fn("SessionEngine.deliverToPerson")(function* (input: {
    readonly session: Session;
    readonly workspace: WorkspaceRef;
    readonly home: PersonHome;
    /** An agent of the session starts (everything it needs); else a shell or a Service. */
    readonly agent: boolean;
    /** What the agent runs. */
    readonly harness: string;
    /**
     * The launcher's dotfiles as the cold launch resolved them; absent: resolved here for this
     * person, when this is their first process.
     */
    readonly dotfiles?: {
      readonly archives: ReadonlyArray<DotfilesArchive>;
      readonly record: SessionDotfiles;
    };
    /** The conversation the agent resumes, by provider session id (decision 14's copy). */
    readonly resumeId?: string | null;
    /**
     * The agent runs in a conversation home (decision 6): no skills, memory, pi profile or
     * carried conversations of the person's own are read there, so none is delivered.
     */
    readonly conversation?: boolean;
  }) {
    const { session, workspace, home } = input;
    const personal = input.conversation !== true;
    // An opencode conversation from a prerelease's shared home is never opened per person
    // (decision 14): its database was the shared home's.
    if (
      input.agent &&
      input.harness === "opencode" &&
      input.resumeId !== undefined &&
      input.resumeId !== null &&
      (yield* opencodeFromSharedHome(session, workspace.id, input.resumeId))
    ) {
      return yield* new LaunchRefusedError({
        reason: "opencode-pre-release",
        message: OPENCODE_PRE_RELEASE_REFUSAL,
      });
    }
    const project = yield* projects.byId(session.projectId).pipe(
      Effect.mapError(
        (error) =>
          new LaunchStepFailedError({
            reason: "project-unread",
            message: error.message,
            cause: error,
          }),
      ),
    );
    const as: PersonExec = {
      person: home.identity,
      user: home.user,
      sessionId: session.id,
      places: personPlacesOf(HARNESS_HOME_MOUNT_PATH, home.identity),
    };
    return yield* personDeliveryLock(workspace.id, home.identity.accountId).withPermit(
      Effect.gen(function* () {
        const records = parsePersonRecords(
          yield* execAsPerson(
            workspace,
            as,
            personRecordsExec(as.places, {
              memoryDelivered: personSavedPathOf(AGENT_MEMORY_DELIVERED),
            }),
          ).pipe(
            Effect.map((result) => result.stdout),
            Effect.orElseSucceed(() => ""),
          ),
        );
        // Their first process in this executor: once, whatever was released or restarted
        // since, as the executor itself records it (`FIRST_PROCESS_DONE` in their home).
        // Their `install.sh` if it still runs from an earlier start (review of mend#569, P3-2):
        // this start waits for it, or says it runs, as their first did.
        let bootstrap: DotfilesBootstrap | null =
          personBootstraps.get(personKeyOf(workspace.id, home.identity.accountId)) ?? null;
        if ((records.get("first-done") ?? null) === null) {
          const image =
            session.workspaceImage ??
            (yield* sessions.executorSessionOf(SealantWorkspaceId.make(workspace.id)))
              ?.workspaceImage ??
            project.workspaceImage;
          const dotfiles = yield* applyPersonDotfiles(
            session,
            project,
            workspace,
            image,
            as,
            input.dotfiles,
          );
          bootstrap = dotfiles.bootstrap ?? bootstrap;
          // While their apply still runs nothing marks them done: it does once it lands.
          const profiled = yield* applyDefaultShellProfile(
            session.id,
            workspace,
            project,
            image,
            as,
            { mark: !dotfiles.pending },
          );
          // Marked done whatever ran: with no dotfiles and no profile, one small exec.
          if (!dotfiles.pending && !dotfiles.marked && !profiled) {
            yield* execAsPerson(workspace, as, [
              "sh",
              "-c",
              `mkdir -p "$HOME/.mend" && [ ! -L "$HOME/.mend" ] && printf done > "$HOME/${FIRST_PROCESS_DONE}"`,
            ]).pipe(Effect.ignore);
          }
        }
        const delivery: PersonDelivery = { ...as, records };
        const firstOrAgent = home.made || input.agent;
        const said =
          (what: string) =>
          <E extends { readonly message: string }, R>(
            effect: Effect.Effect<void, E, R>,
          ): Effect.Effect<void, never, R> =>
            effect.pipe(
              Effect.catch((error) =>
                Effect.logWarning(`session engine: ${what} not delivered to a person`).pipe(
                  Effect.annotateLogs({
                    sessionId: session.id,
                    person: home.identity.name,
                    message: error.message,
                  }),
                ),
              ),
            );
        const samePersonPiLive =
          input.agent && input.harness === "pi"
            ? yield* harnessLiveFor(
                SealantWorkspaceId.make(workspace.id),
                home.identity.accountId,
                "pi",
              )
            : false;
        const [, , , , carried] = yield* Effect.all(
          [
            firstOrAgent && personal
              ? deliverSkillsToWorkspace(session, project, workspace, delivery).pipe(said("skills"))
              : Effect.void,
            input.agent && personal && neverShared(session)
              ? deliverAgentMemory(session, project, workspace, delivery).pipe(said("agent memory"))
              : Effect.void,
            firstOrAgent
              ? deliverSecretFiles(session, workspace, delivery).pipe(
                  Effect.catch((error) =>
                    Effect.logWarning("session engine: secret files were not written").pipe(
                      Effect.annotateLogs({ sessionId: session.id, message: error.message }),
                      Effect.andThen(
                        noteLaunchWords(
                          session.id,
                          `${SECRET_FILES_SUMMARY_PREFIX} · not written · ${error.message}`,
                        ).pipe(Effect.ignore),
                      ),
                    ),
                  ),
                )
              : Effect.void,
            // Each person's pi runs on their own profile in their own home: another person's
            // live pi changes nothing here (decision 7, Delivery 11).
            input.agent && personal && input.harness === "pi" && !samePersonPiLive
              ? deliverPiProfile(session, project, workspace, as.person.accountId, as)
              : Effect.void,
            input.agent && personal && input.harness === "codex"
              ? carryCodexConversations(session, project, workspace, as).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("session engine: codex conversations were not carried").pipe(
                      Effect.annotateLogs({
                        sessionId: session.id,
                        cause: Cause.pretty(cause),
                      }),
                      Effect.as<ReadonlyArray<string>>([]),
                    ),
                  ),
                )
              : Effect.succeed<ReadonlyArray<string>>([]),
            // Decision 8a: before this person's opencode starts, what an exit Mend did not see
            // left behind goes.
            input.agent && input.harness === "opencode"
              ? scrubOpencodeAs(session.id, workspace, as, "before").pipe(
                  Effect.flatMap((scrub) =>
                    scrub.outcome === "failed"
                      ? Effect.fail(
                          new LaunchStepFailedError({
                            reason: "opencode-login-not-removed",
                            message: `opencode's data still holds an in-app login Mend could not remove (${scrub.reason ?? "unknown"}), so opencode was not started; start it again`,
                          }),
                        )
                      : Effect.void,
                  ),
                )
              : Effect.void,
            // A conversation from before the worktree ran per person, into its owner's `P`.
            input.agent && personal && input.resumeId !== undefined && input.resumeId !== null
              ? copyPreReleaseConversation(session, workspace, as, input.harness, input.resumeId)
              : Effect.void,
          ],
          { concurrency: "unbounded" },
        );
        return { carried, bootstrap } satisfies PersonDelivered;
      }),
    );
  });

  /** Where each harness keeps a conversation's files, relative to a home (decision 14). */
  const CONVERSATION_ROOTS: Readonly<Record<string, ReadonlyArray<string>>> = {
    claude: [".claude/projects"],
    codex: [".codex/sessions", ".codex/archived_sessions"],
    pi: [".pi/agent/sessions"],
  };

  /** The most a pre-release conversation copy carries in one start. */
  const PRE_RELEASE_COPY_MAX_BYTES = 64 * 1024 * 1024;

  /**
   * A session's conversation from before its worktree ran per person (docs/adr/0016, decision
   * 14): when it resumes in a person executor and its owner's saved directory does not hold
   * it, its files are copied by exact provider session id from the worktree's last
   * `shared`-layout capture (the final flush of the last shared executor) into their `P`, only
   * where nothing is. Nothing is moved or deleted: the old captures keep it. Never fails the
   * start; a copy that cannot be made is said in the log.
   */
  const copyPreReleaseConversation = Effect.fnUntraced(
    function* (
      session: Session,
      workspace: WorkspaceRef,
      as: PersonExec,
      harness: string,
      providerSessionId: string | null,
    ) {
      const roots = CONVERSATION_ROOTS[harness];
      if (capture === null || providerSessionId === null || roots === undefined) return;
      const blobs = capture.blobs;
      const manifestOf = (row: { readonly manifestKey: string }) =>
        blobs
          .get(row.manifestKey)
          .pipe(Effect.flatMap((bytes) => decodeManifest(row.manifestKey, bytes)));
      const listUnder = (manifest: Parameters<typeof listCaptureFiles>[0], root: string) =>
        Effect.forEach(roots, (dir) =>
          listCaptureFiles(manifest, "workspace", `${root}/${dir}`).pipe(
            Effect.provideService(BlobStore, blobs),
            Effect.orElseSucceed(() => []),
          ),
        ).pipe(Effect.map((lists) => lists.flat()));
      const filesOf = (
        listed: ReadonlyArray<{
          readonly path: string;
          readonly entry: { readonly kind: string; readonly size?: number };
        }>,
        root: string,
      ) => {
        const files = listed.filter((file) => file.entry.kind === "file");
        const relative = new Map(
          files.flatMap((file) =>
            file.path.startsWith(`${root}/`)
              ? [[file.path.slice(root.length + 1), file] as const]
              : [],
          ),
        );
        return conversationFilesOf(harness, providerSessionId, [...relative.keys()]).flatMap(
          (at) => {
            const file = relative.get(at);
            return file === undefined ? [] : [{ relative: at, file }];
          },
        );
      };
      const place = personalPlaceOf(as.person.accountId);
      const chain = [...(yield* capture.repo.listChain(session.worktreeId))].toSorted(
        (left, right) => left.n - right.n,
      );
      const head = chain.at(-1);
      if (head === undefined) return;
      const headManifest = yield* manifestOf(head);
      // Theirs already: nothing to copy.
      if (filesOf(yield* listUnder(headManifest, place.root), place.root).length > 0) return;
      // Someone else's session in the worktree is known to hold this conversation: a terminal
      // agent's harvest in a home two people shared took the newest transcript there, which
      // could be the other person's. Never carried into this person's directory (review of
      // mend#567, P2-2). One read.
      const others = (yield* sessions.listForWorktree(session.worktreeId)).filter(
        (member) => member.id !== session.id && member.ownerUserId !== as.person.accountId,
      );
      const othersRows =
        others.length === 0
          ? []
          : yield* processes.listForSessions(others.map((member) => member.id));
      if (
        others.some((member) => member.providerSessionId === providerSessionId) ||
        othersRows.some((row) => row.providerSessionId === providerSessionId)
      ) {
        yield* Effect.logWarning(
          "session engine: a conversation from before per-person homes was not copied · another person's session holds it too",
        ).pipe(Effect.annotateLogs({ sessionId: session.id }));
        yield* noteLaunchWords(session.id, PRE_RELEASE_COPY_REFUSED_WORDS).pipe(Effect.ignore);
        return;
      }
      // The last capture with no person's saved directory in it: a worktree is shared up to
      // its first person executor and person ever after, so one binary search finds the edge.
      // Mend's own capture 0 holds no harness at all and is never the answer.
      const holdsPeople = (row: (typeof chain)[number]) =>
        manifestOf(row).pipe(
          Effect.flatMap((manifest) =>
            listCaptureFiles(manifest, "workspace", `harness/${PEOPLE_DIR}`).pipe(
              Effect.provideService(BlobStore, blobs),
            ),
          ),
          Effect.map((listed) => listed.length > 0),
          // Unreadable reads as person: the search only moves earlier past it.
          Effect.orElseSucceed(() => true),
        );
      const candidates = chain.filter((row) => row.n > 0);
      let low = 0;
      let high = candidates.length - 1;
      let edge = -1;
      while (low <= high) {
        const middle = Math.floor((low + high) / 2);
        const row = candidates[middle];
        if (row === undefined) break;
        if (yield* holdsPeople(row)) {
          high = middle - 1;
        } else {
          edge = middle;
          low = middle + 1;
        }
      }
      // From that edge back, the first capture holding any of this harness's conversations and
      // no person's directory: a capture with no harness files (a section left out) is skipped.
      let source: (typeof chain)[number] | null = null;
      let sourceManifest = headManifest;
      let found: ReturnType<typeof filesOf> = [];
      for (let index = edge; index >= 0; index--) {
        const row = candidates[index];
        if (row === undefined) break;
        if (yield* holdsPeople(row)) continue;
        const manifest = yield* manifestOf(row).pipe(Effect.option);
        if (Option.isNone(manifest)) continue;
        const listed = yield* listUnder(manifest.value, "harness");
        if (listed.filter((file) => file.entry.kind === "file").length === 0) continue;
        source = row;
        sourceManifest = manifest.value;
        found = filesOf(listed, "harness");
        break;
      }
      // A person executor captures the old shared home as it found it: the head holds the
      // same files when no shared capture can be read any more.
      if (source === null) {
        source = head;
        sourceManifest = headManifest;
        found = filesOf(yield* listUnder(headManifest, "harness"), "harness");
      }
      if (found.length === 0) return;
      const total = found.reduce((sum, { file }) => sum + (file.entry.size ?? 0), 0);
      if (total > PRE_RELEASE_COPY_MAX_BYTES) {
        yield* Effect.logWarning(
          "session engine: a conversation from before per-person homes is too large to copy",
        ).pipe(Effect.annotateLogs({ sessionId: session.id, bytes: total }));
        yield* noteLaunchWords(session.id, preReleaseTooLargeWords(total)).pipe(Effect.ignore);
        return;
      }
      const bytes = yield* Effect.forEach(found, ({ relative, file }) =>
        readCaptureFileBytes(sourceManifest, "workspace", file.path).pipe(
          Effect.provideService(BlobStore, blobs),
          Effect.map((content) => ({
            path: `${as.places.saved}/${relative}`,
            bytes: content,
            absent: true,
          })),
        ),
      );
      yield* writeWorkspaceFiles(session, workspace, bytes, "workspace-files", as);
      yield* Effect.logInfo(
        "session engine: a conversation from before per-person homes copied into its owner's saved directory · observed",
      ).pipe(
        Effect.annotateLogs({
          sessionId: session.id,
          capture: source.n,
          files: found.length,
        }),
      );
    },
    (effect, session) =>
      inOneReadPass(effect).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            "session engine: a conversation from before per-person homes was not copied",
          ).pipe(Effect.annotateLogs({ sessionId: session.id, cause: Cause.pretty(cause) })),
        ),
      ),
  );

  /** Whether `accountId` has an agent of `harness` live in the executor already. */
  const harnessLiveFor = Effect.fnUntraced(function* (
    workspaceId: SealantWorkspaceId,
    accountId: string,
    harness: string,
  ) {
    for (const process of yield* processes.listLiveForWorkspace(workspaceId)) {
      if (process.harness !== harness || !AGENT_PROCESS_KINDS.has(process.kind)) continue;
      const owner = yield* sessions.byId(process.sessionId).pipe(
        Effect.map((row) => row.ownerUserId),
        Effect.orElseSucceed(() => null),
      );
      if (owner === accountId) return true;
    }
    return false;
  });

  const dotfilesInFlight = new Map<string, DotfilesInFlight>();

  /**
   * Each person's `install.sh` still running in an executor (review of mend#569, P3-2): every
   * start of theirs waits for it, or says it runs, not only their first.
   */
  const personBootstraps = new Map<string, DotfilesBootstrap>();

  /** A person's `install.sh`, kept until it ends, so each start of theirs sees it. */
  const trackBootstrap = (key: string, bootstrap: DotfilesBootstrap) =>
    Effect.gen(function* () {
      boundedSet(personBootstraps, key, bootstrap);
      yield* forkSealantBackground(
        bootstrap.ended.pipe(
          Effect.ignore,
          Effect.ensuring(
            Effect.sync(() => {
              if (personBootstraps.get(key) === bootstrap) personBootstraps.delete(key);
            }),
          ),
        ),
        scope,
      );
    });

  /**
   * What an apply that landed leaves: Mend's links put back over what the dotfiles placed, as
   * the person (which marks their first-process deliveries done), their `install.sh` kept for
   * every start of theirs, and each session whose start stopped waiting told what happened.
   * Run under the person's delivery lock, once per apply.
   */
  const seeDotfilesThrough = Effect.fnUntraced(function* (
    key: string,
    entry: DotfilesInFlight,
    exit: Exit.Exit<DotfilesApplied, SealantPlatformError>,
    workspace: WorkspaceRef,
    as: PersonExec,
  ) {
    entry.handled = true;
    if (dotfilesInFlight.get(key) === entry) dotfilesInFlight.delete(key);
    let marked = false;
    let bootstrap: DotfilesBootstrap | null = null;
    let reason: string | null = null;
    if (Exit.isSuccess(exit)) {
      bootstrap = exit.value.bootstrap;
      if (bootstrap !== null) yield* trackBootstrap(key, bootstrap);
      // Mend's links win over anything the dotfiles put in their place.
      const relinked = yield* execAsPerson(workspace, as, [
        "sh",
        "-c",
        personLinksScript(as.person, { harnessHome: HARNESS_HOME_MOUNT_PATH }),
      ]).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            marked = result.exitCode === 0;
          }),
        ),
        Effect.map((result) => parseDisplacedLinks(result.stdout)),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      );
      if (relinked.length > 0) {
        yield* Effect.logInfo(
          "session engine: dotfiles had replaced Mend's links · moved to ~/.mend/displaced",
        ).pipe(Effect.annotateLogs({ sessionId: as.sessionId, entries: relinked.join(", ") }));
      }
    } else {
      const failure = Cause.findErrorOption(exit.cause);
      // sealant's refusal as the session line says it (decision 13), by its stable code.
      reason = Option.isSome(failure)
        ? dotfilesRefusalWords(failure.value)
        : "the dotfiles apply was interrupted";
      yield* Effect.logWarning("session engine: a person's dotfiles were not applied").pipe(
        Effect.annotateLogs({
          sessionId: as.sessionId,
          person: as.person.name,
          code: Option.isSome(failure) ? failure.value.code : null,
          reason,
        }),
      );
    }
    // The sessions whose start went on without it: the record and the line made true.
    for (const told of entry.told.splice(0)) {
      const kept = told.record.notApplied.filter((item) => item.reason !== DOTFILES_STILL_APPLYING);
      const corrected = { ...told.record, notApplied: kept };
      yield* sessions
        .setDotfiles(
          told.sessionId,
          reason === null ? corrected : dotfilesRecordWith(corrected, reason),
        )
        .pipe(Effect.ignore);
      yield* replaceLaunchWords(
        told.sessionId,
        DOTFILES_STILL_APPLYING_WORDS,
        reason === null ? DOTFILES_LANDED_LATE_WORDS : dotfilesNotAppliedWords(reason),
      ).pipe(Effect.ignore);
      if (bootstrap !== null) {
        yield* watchBootstrap(told.sessionId, {
          words: BOOTSTRAP_RUNNING_WORDS,
          watch: bootstrap,
        });
      }
    }
    return { marked, bootstrap, reason };
  });

  /**
   * An apply a start stopped waiting for (its bound passed, or the start was refused or went
   * away): seen through once it lands, under the person's lock, unless a later start of theirs
   * joined it and saw it through first. Their first-process marker is written only then, so a
   * restart in between applies again rather than skip.
   */
  const watchDotfilesLanding = (
    key: string,
    entry: DotfilesInFlight,
    workspace: WorkspaceRef,
    as: PersonExec,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (entry.watched) return;
      entry.watched = true;
      yield* forkSealantBackground(
        Fiber.await(entry.fiber).pipe(
          Effect.flatMap((exit) =>
            personDeliveryLock(workspace.id, as.person.accountId).withPermit(
              Effect.gen(function* () {
                if (entry.handled) return;
                const seen = yield* seeDotfilesThrough(key, entry, exit, workspace, as);
                if (!seen.marked) {
                  yield* execAsPerson(workspace, as, [
                    "sh",
                    "-c",
                    `mkdir -p "$HOME/.mend" && [ ! -L "$HOME/.mend" ] && printf done > "$HOME/${FIRST_PROCESS_DONE}"`,
                  ]).pipe(Effect.ignore);
                }
              }),
            ),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("session engine: a late dotfiles apply was not seen through").pipe(
              Effect.annotateLogs({ person: as.person.name, cause: Cause.pretty(cause) }),
            ),
          ),
        ),
        scope,
      );
    });

  /**
   * A person's dotfiles at their first process in an executor (docs/adr/0016, decision 11):
   * applied as them into their home through the platform's `dotfiles.apply`, and Mend's links
   * put back over whatever they placed there. The start waits for it, bounded; sealant's run goes
   * on past that bound, and is seen through when it lands (`watchDotfilesLanding`), never
   * asked for twice. Recorded on the session as every launch records its dotfiles. Where the
   * platform cannot apply them as the person, none is applied and the record says why. Never
   * fails the start. `pending`: the apply still runs, so the caller writes no first-process
   * marker.
   */
  const applyPersonDotfiles = Effect.fn("SessionEngine.applyPersonDotfiles")(function* (
    session: Session,
    project: Project,
    workspace: WorkspaceRef,
    image: WorkspaceImage,
    as: PersonExec,
    resolved:
      | {
          readonly archives: ReadonlyArray<DotfilesArchive>;
          readonly record: SessionDotfiles;
        }
      | undefined,
  ) {
    const key = personKeyOf(workspace.id, as.person.accountId);
    const known = dotfilesInFlight.get(key);
    // An apply of theirs sealant still runs here (a start that went on without it, or one that
    // was refused): joined, never asked for again, nor its sources resolved again.
    const dotfiles =
      known !== undefined
        ? { archives: [], record: known.record }
        : (resolved ??
          (personPlatform.dotfilesUser
            ? yield* resolveDotfiles(session.id, project, image, as.person.accountId).pipe(
                Effect.map((found) => ({
                  archives: found.archives,
                  record: {
                    repository:
                      found.repository === null
                        ? null
                        : { url: found.repository.url, ref: found.repository.ref },
                    snapshotSha: found.snapshotSha,
                    notApplied: found.notApplied,
                  },
                })),
              )
            : yield* dotfilesNotPerPerson(project, image, as.person.accountId).pipe(
                Effect.map((found) => ({
                  archives: found.archives,
                  record: {
                    repository:
                      found.repository === null
                        ? null
                        : { url: found.repository.url, ref: found.repository.ref },
                    snapshotSha: null,
                    notApplied: found.notApplied,
                  },
                })),
              )));
    let record = dotfiles.record;
    let bootstrap: DotfilesBootstrap | null = null;
    // The links script marks the person's first-process deliveries done.
    let marked = false;
    let pending = false;
    const entry: DotfilesInFlight | null =
      known ??
      (dotfiles.archives.length > 0 && personPlatform.dotfilesUser
        ? {
            fiber: yield* Effect.forkIn(
              personPlatform.applyDotfiles(workspace, {
                onBehalfOf: as.person.accountId,
                user: as.user,
                home: as.places.home,
                archives: dotfiles.archives,
              }),
              scope,
            ),
            record: dotfiles.record,
            handled: false,
            watched: false,
            told: [],
          }
        : null);
    if (entry !== null && known === undefined) boundedSet(dotfilesInFlight, key, entry);
    if (entry !== null) {
      // The start waits, bounded; sealant's run does not stop with it.
      const landed = yield* Fiber.await(entry.fiber).pipe(
        Effect.timeoutOption(
          harnessLayoutConfig.dotfilesApplyBound ?? Duration.millis(DOTFILES_APPLY_BOUND_MS),
        ),
        Effect.onInterrupt(() => watchDotfilesLanding(key, entry, workspace, as)),
      );
      if (Option.isSome(landed)) {
        const seen = yield* seeDotfilesThrough(key, entry, landed.value, workspace, as);
        bootstrap = seen.bootstrap;
        marked = seen.marked;
        if (seen.reason !== null) record = dotfilesRecordWith(record, seen.reason);
      } else {
        pending = true;
        record = dotfilesRecordWith(record, DOTFILES_STILL_APPLYING);
        entry.told.push({ sessionId: session.id, record });
        yield* noteLaunchWords(session.id, DOTFILES_STILL_APPLYING_WORDS).pipe(Effect.ignore);
        yield* watchDotfilesLanding(key, entry, workspace, as);
      }
    }
    if (record.repository !== null || record.snapshotSha !== null || record.notApplied.length > 0) {
      yield* sessions.setDotfiles(session.id, record).pipe(Effect.ignore);
    }
    return { bootstrap, marked, pending };
  });

  /**
   * What a start does about its person's `install.sh` (docs/adr/0016, decision 11): waits for
   * it (the launcher's agent, as when it ran at boot, and a joiner who turned on "Start my
   * agents after install.sh"), bounded; else the agent starts beside it. Answers the words to
   * say once the process has started, and what to watch afterwards.
   */
  const awaitBootstrap = Effect.fn("SessionEngine.awaitBootstrap")(function* (
    bootstrap: DotfilesBootstrap | null,
    waits: Effect.Effect<boolean>,
  ) {
    if (bootstrap === null) return { words: null, watch: null };
    if (yield* waits) {
      const ended = yield* bootstrap.ended.pipe(
        Effect.timeoutOption(Duration.millis(BOOTSTRAP_WAIT_BOUND_MS)),
        Effect.orElseSucceed(() => Option.some({ exitCode: null })),
      );
      if (Option.isSome(ended)) return { words: null, watch: null };
      return { words: BOOTSTRAP_STILL_RUNNING_WORDS, watch: bootstrap };
    }
    return { words: BOOTSTRAP_RUNNING_WORDS, watch: bootstrap };
  });

  /**
   * Said once a start that did not wait for `install.sh` has started: "install.sh running",
   * then, when it ends, "install.sh finished after the agent started" in its place. Off the
   * start's path.
   */
  const watchBootstrap = (
    sessionId: SessionId,
    waited: { readonly words: string | null; readonly watch: DotfilesBootstrap | null },
  ): Effect.Effect<void> =>
    waited.words === null || waited.watch === null
      ? Effect.void
      : Effect.gen(function* () {
          const words = waited.words;
          const watch = waited.watch;
          if (words === null || watch === null) return;
          yield* noteLaunchWords(sessionId, words).pipe(Effect.ignore);
          yield* forkSealantBackground(
            watch.ended.pipe(
              Effect.map((ended) => ended.exitCode),
              Effect.orElseSucceed(() => null),
              Effect.flatMap((exitCode) =>
                replaceLaunchWords(sessionId, words, bootstrapFinishedLateWords(exitCode)),
              ),
              Effect.ignore,
            ),
            scope,
          );
        });

  /**
   * Whether a worktree's head capture holds a person's saved directory (`harness/people/`):
   * person, record or not (docs/adr/0016, decision 14). Capture 0 is Mend's own and never
   * holds one, so only a worktree that has run is read. Unreadable reads as holding none: the
   * record, written before any person process runs, is what decides.
   */
  const headHoldsPeople = makeHeadPeopleCheck({
    head: (worktreeId: WorktreeId) =>
      capture === null
        ? Effect.succeed(null)
        : capture.repo
            .headOf(worktreeId)
            .pipe(
              Effect.map((chain) =>
                chain === null || chain.head === null
                  ? null
                  : { key: chain.head.manifestKey, n: chain.headN },
              ),
            ),
    holdsPeople: (manifestKey) =>
      capture === null
        ? Effect.succeed(false)
        : capture.blobs.get(manifestKey).pipe(
            Effect.flatMap((bytes) => decodeManifest(manifestKey, bytes)),
            // One file is enough to say yes.
            Effect.flatMap((manifest) =>
              listCaptureFiles(manifest, "workspace", "harness/people", { limit: 1 }),
            ),
            Effect.provideService(BlobStore, capture.blobs),
            Effect.map((listed) => listed.length > 0),
          ),
  });

  /**
   * The user a session's process starts as in its executor (docs/adr/0016): its owner's own
   * user in a person-layout executor (made there at their first process), null elsewhere,
   * where it runs as root as before. Shells and Services run as the session's owner until the
   * caller is known here (Delivery 13); in a person executor only the owner opens them today.
   */
  /**
   * The user a process of `session` starts as in a person-layout executor (docs/adr/0016,
   * decision 1): `person`'s, read only once the worktree can run the person layout, so a
   * shared executor asks nothing more than before. Null: it runs as root, as before.
   */
  const startAsPerson = (
    session: Session,
    workspace: WorkspaceRef,
    person: Effect.Effect<string | null>,
    /** What the process runs: the session's harness for its agent, `shell` for anything else. */
    harness: string,
    /**
     * An agent of the session starts: everything it needs is delivered (`deliverToPerson`).
     * `conversation`: it runs in a conversation home, where nothing personal is read, so only
     * what its tools need (secret files, a first process's dotfiles) is delivered.
     */
    options: {
      readonly agent: boolean;
      readonly resumeId?: string | null;
      readonly conversation?: boolean;
    } = { agent: false },
  ): Effect.Effect<
    {
      readonly user: ProcessUser;
      readonly env: Readonly<Record<string, string>>;
      /** The line's words for an optional login sealant left out of the person's put. */
      readonly loginsLeftOut: ReadonlyArray<string>;
      /** What each login in the person's home spends (`processAs`). */
      readonly logins: PlacedLogins;
      /** What the person's deliveries left for the start (Delivery 15); null: none ran. */
      readonly delivered: PersonDelivered | null;
    } | null,
    SealantPlatformError | EngineRefusal
  > =>
    Effect.gen(function* () {
      if (capture === null || session.ownerUserId === null) return null;
      if (!(yield* layoutSteps.mayRunPerson(session.worktreeId))) return null;
      const accountId = (yield* person) ?? session.ownerUserId;
      // The person's deliveries start once their user and home exist, beside the write of
      // their logins; the process starts once both are done (docs/adr/0016, Performance).
      const homeReady = yield* Deferred.make<PersonHome | null>();
      const started = layoutSteps
        .processAs({
          workspace,
          launchId: yield* executorLaunchIdOf(session, SealantWorkspaceId.make(workspace.id)),
          accountId,
          sessionId: session.id,
          worktreeId: session.worktreeId,
          harness,
          live: peopleLiveIn(SealantWorkspaceId.make(workspace.id)),
          homeReady,
          onSshReset: remoteSshResetLine(session.id),
        })
        .pipe(Effect.ensuring(Deferred.succeed(homeReady, null)));
      // Only an agent's start, or a person's first process here, delivers anything.
      const delivered = Deferred.await(homeReady).pipe(
        Effect.flatMap((home) =>
          home === null || (!options.agent && !home.made)
            ? Effect.succeed(null)
            : deliverToPerson({
                session,
                workspace,
                home,
                agent: options.agent,
                harness,
                resumeId: options.resumeId ?? null,
                conversation: options.conversation === true,
              }),
        ),
      );
      const [as, deliveries] = yield* Effect.all([started, delivered], {
        concurrency: 2,
      }).pipe(
        // A start that failed, whenever it failed (a delivery may fail while the person's login
        // write is still in flight, and sealant finishes a write its caller abandoned): the idle
        // check releases the logins and Mend token of anyone with nothing live here, after
        // their start's grace (review of mend#566, P3-3 and round 2 P3-1). The launcher's
        // create-time home is never released.
        Effect.onError(() => releaseIdleLogins(SealantWorkspaceId.make(workspace.id), workspace)),
      );
      return as === null ? null : { ...as, delivered: deliveries };
    });

  /**
   * Scheduled prompts in a person-layout executor (docs/adr/0016, decision 6): a durable cron
   * lives in the worktree and fires in whichever Claude process next holds its lock there, so
   * only the worktree's change owner's own Claude processes run with crons on (the
   * `personal` settings, the session-state switch only); anyone else's personal Claude
   * processes get the `no-cron` settings, which a repository's `env` cannot turn back on. The
   * settings go inline on the command line, so no file has to exist in the executor. A
   * launch that names its own `--settings` is left as it is. A terminal Claude, root's
   * included, also gets `CLAUDE_AGENT_HOOKS`.
   */
  const withClaudeSettings = (
    session: Session,
    argv: ReadonlyArray<string>,
    runsAs: string | null,
    terminal: boolean,
    /** What the Claude login in `runsAs`'s home spends (`processAs`). */
    login: PlacedLogin | undefined,
  ): Effect.Effect<ReadonlyArray<string>> =>
    Effect.gen(function* () {
      if (argv[0] !== "claude" || argv.includes("--settings")) return argv;
      if (runsAs === null && !terminal) return argv;
      const hooks = terminal ? { hooks: CLAUDE_AGENT_HOOKS } : {};
      if (runsAs === null) return [...argv, "--settings", JSON.stringify(hooks)];
      const first = (yield* sessions.listForWorktree(session.worktreeId))
        .filter((member) => member.ownerUserId !== null)
        .toSorted((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];
      const changeOwner = first?.ownerUserId ?? session.ownerUserId;
      const settings = claudeSettingsOf(changeOwner === runsAs ? "personal" : "no-cron", login);
      return [...argv, "--settings", JSON.stringify({ ...settings, ...hooks })];
    });

  /** The session's imported conversation (SLNT-895) while its first agent has not started over it. */
  const undeliveredImportOf = (session: Session) =>
    importedConversations
      .bySession(session.id)
      .pipe(
        Effect.map((imported) =>
          imported === null || imported.deliveredAt !== null || imported.harness !== session.harness
            ? null
            : imported,
        ),
      );

  /**
   * Whether a protocol agent of `session` runs in its conversation home in the executor of
   * `launchId` (docs/adr/0016, decision 6): a Claude or Codex conversation in a person-layout
   * executor that shared control is on for now, or that moved into `C` before (once shared
   * from the move on, until the session ends, also once control is turned off). Null
   * otherwise; with the flag off and nothing recorded, nothing is read.
   */
  const conversationOf = Effect.fnUntraced(function* (
    session: Session,
    launchId: string | null,
    /**
     * A terminal start (a takeover, `mend attach`): it continues a conversation already in
     * `C`, and never moves one there (a terminal session moves nothing, decision 6).
     */
    terminal = false,
  ) {
    const harness = session.harness;
    if (!isConversationHarness(harness)) return null;
    const binding = yield* history.nativeBinding?.(session.id) ?? Effect.succeed(null);
    if (binding?.location === "holderHome") return null;
    if (binding !== null)
      return { harness, owner: binding.ownerId, move: false, revisionKey: binding.key };
    if (capture === null || session.ownerUserId === null || !layoutSteps.personPossible())
      return null;
    if ((yield* layoutSteps.layoutOfLaunch(launchId)) !== "person") return null;
    const record = yield* harnessLayouts.sharedConversationOf(session.id);
    const fork = yield* history.fork(session.id);
    // An imported conversation is delivered into `C` at its first launch, as a fork's is.
    const imported = yield* undeliveredImportOf(session);
    if (
      record === null &&
      (terminal || !sharesControl(session)) &&
      fork === null &&
      imported === null
    )
      return null;
    return {
      harness,
      owner: record?.owner ?? session.ownerUserId,
      move: record === null,
    } satisfies {
      readonly harness: ConversationHarness;
      readonly owner: string;
      readonly move: boolean;
    };
  });

  const deliverNativeBootstrap = Effect.fn("SessionEngine.deliverNativeBootstrap")(function* (
    seed: {
      readonly manifest: import("@mend/domain/workbench").NativeHistorySeed;
      readonly files: ReadonlyArray<{
        readonly relativePath: string;
        readonly content: string;
      }>;
    },
    session: Session,
    workspace: WorkspaceRef,
    root: string,
    nativeHome: string,
    childSessionId: string,
    purpose: "fork" | "rollback",
    as?: PersonExec,
  ) {
    const holder = root !== nativeHome && nativeHome === HARNESS_HOME_MOUNT_PATH;
    const prepared = yield* prepareNativeHistorySeed({
      ...seed,
      home: nativeHome,
      childSessionId,
      isolateNativeState: holder,
    }).pipe(Effect.mapError((error) => nativeBootstrapRefused(error.message)));
    const deliver = (target: string, files: typeof prepared.files, refs: typeof prepared.refs) =>
      Effect.gen(function* () {
        const probe = () =>
          Effect.gen(function* () {
            const argv = nativeSeedProbeArgv(target, refs);
            const result = yield* as === undefined
              ? sealant.exec(workspace.id, argv)
              : execAsPerson(workspace, as, argv);
            if (result.exitCode !== 0)
              return yield* nativeBootstrapRefused(
                "The retained native seed contains a link or modified file. Recovery is required before sending.",
              );
            return yield* Schema.decodeUnknownEffect(
              Schema.fromJsonString(Schema.Array(Schema.String)),
            )(result.stdout).pipe(
              Effect.mapError(() =>
                nativeBootstrapRefused("The retained native seed could not be verified."),
              ),
            );
          });
        const missing = new Set(yield* probe());
        yield* writeWorkspaceFiles(
          session,
          workspace,
          files
            .filter((file) => missing.has(file.relativePath))
            .map((file) => ({
              path: `${target}/${file.relativePath}`,
              bytes: new TextEncoder().encode(file.content),
              within: { root: target, directoryMode: 0o700, fileMode: 0o600 },
            })),
          "workspace-files",
          as,
        ).pipe(
          Effect.mapError(() =>
            nativeBootstrapRefused(
              "The retained native history could not be delivered to the child.",
            ),
          ),
        );
        if ((yield* probe()).length !== 0)
          return yield* nativeBootstrapRefused("The retained native seed is incomplete.");
      });
    yield* deliver(root, prepared.files, prepared.refs);
    if (holder) {
      const auxiliary = prepared.files.filter(
        (file) => file.relativePath !== prepared.selectedFile.relativePath,
      );
      const refs = prepared.refs.filter(
        (file) => file.relativePath !== prepared.selectedFile.relativePath,
      );
      if (prepared.cutoff.provider === "codex")
        yield* deliver(nativeHome, prepared.files, prepared.refs);
      else yield* deliver(nativeHome, auxiliary, refs);
    }
    return {
      kind: "seed",
      purpose,
      cutoff: prepared.cutoff,
      sourcePath: `${holder && prepared.cutoff.provider === "codex" ? nativeHome : root}/${prepared.selectedFile.relativePath}`,
      childSessionId,
    } satisfies NonNullable<AgentStartOptions["nativeBootstrap"]>;
  });

  const boundNativePaths = (
    workspace: WorkspaceRef,
    root: string,
    provider: ConversationHarness,
    providerSessionId: string,
    allowUnwritten = false,
  ) =>
    Effect.gen(function* () {
      const execute = (relative?: string) =>
        sealant.exec(workspace.id, nativeHistoryReadArgv(root, relative)).pipe(
          Effect.mapError((error) => nativeBootstrapRefused(error.message)),
          Effect.flatMap((result) =>
            result.exitCode === 0
              ? Effect.succeed(result.stdout)
              : Effect.fail(
                  nativeBootstrapRefused(
                    "The bound native history could not be read without following links.",
                  ),
                ),
          ),
        );
      const paths = yield* execute().pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.String))),
        ),
        Effect.mapError(() =>
          nativeBootstrapRefused("The bound native history could not be listed."),
        ),
      );
      return yield* nativeHistoryPaths({
        provider,
        sessionId: providerSessionId,
        paths,
        allowUnwritten,
        read: (relative) =>
          execute(relative).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.String))),
            Effect.mapError(
              () =>
                new NativeHistoryError({
                  message: "The selected native file could not be read.",
                }),
            ),
          ),
      }).pipe(Effect.mapError((error) => nativeBootstrapRefused(error.message)));
    });

  /** Claude initialize can acknowledge a prefix before writing the replacement transcript. */
  const unusedHistoryReplacement = (session: Session) =>
    Effect.gen(function* () {
      if (session.harness !== "claude") return null;
      const binding = yield* history.nativeBinding?.(session.id) ?? Effect.succeed(null);
      if (binding === null) return null;
      const position = yield* history.historyPosition(session.id);
      const turns = yield* conversations.listTurns(session.id);
      if (
        turns.some(
          (turn) =>
            turn.bornHistoryRevision === position?.historyRevision &&
            (turn.startedAt !== null || turn.providerTurnId !== null),
        )
      )
        return null;
      const view = yield* history.read(session.id);
      const operation = view.rollback;
      if (
        operation === undefined ||
        operation === null ||
        operation.progress.kind !== "complete" ||
        operation.intent.toRevision !== position?.historyRevision
      )
        return yield* nativeBootstrapRefused(
          "The replacement's exact source receipt is unavailable.",
        );
      const boundary = yield* history.boundary(operation.intent.targetBoundaryId);
      if (boundary === null)
        return yield* nativeBootstrapRefused(
          "The replacement's exact native source is unavailable.",
        );
      return { binding, boundary };
    });

  /** Consume a retained seed only in the child's ordinary, isolated launch home. */
  const prepareNativeFork = Effect.fn("SessionEngine.prepareNativeFork")(function* (
    session: Session,
    workspace: WorkspaceRef,
    protocol: boolean,
    conversationOwner: string | null,
    resumePath: string | null,
  ) {
    const activeBinding = yield* history.nativeBinding?.(session.id) ?? Effect.succeed(null);
    if (activeBinding !== null) {
      const unused = yield* unusedHistoryReplacement(session);
      if (unused === null || resumePath !== null) {
        if (activeBinding.location === "holderHome")
          yield* boundNativePaths(
            workspace,
            historyBindingPaths(activeBinding, session.id).saved,
            activeBinding.provider,
            activeBinding.providerSessionId,
          ).pipe(
            Effect.mapError(
              (error) =>
                new LaunchStepFailedError({
                  reason: "conversation-not-placed",
                  message: error.message,
                }),
            ),
          );
        return undefined;
      }
      if (!protocol)
        return yield* nativeBootstrapRefused(
          "Send a conversation message to materialize this retained prefix before switching modes.",
        );
      const { boundary, binding } = unused;
      if (boundary.nativeSeedId === null) {
        if (
          boundary.anchor.kind !== "threadStart" ||
          boundary.originProof?.beforeFirstDispatch !== true
        )
          return yield* nativeBootstrapRefused("This replacement has no proved empty origin.");
        return {
          kind: "emptyOrigin",
          purpose: "rollback",
          childSessionId: binding.providerSessionId,
        } satisfies NonNullable<AgentStartOptions["nativeBootstrap"]>;
      }
      const seed = yield* history.seed(boundary.nativeSeedId);
      if (seed === null)
        return yield* nativeBootstrapRefused(
          "This replacement's exact native prefix is unavailable.",
        );
      const person = yield* harnessLayouts
        .ensureIdentity(binding.ownerId)
        .pipe(Effect.mapError((error) => nativeBootstrapRefused(error.message)));
      const as: PersonExec | undefined =
        capture === null ||
        (yield* executorLayoutOf(session, session.sealantWorkspaceId)) !== "person"
          ? undefined
          : {
              person,
              user: processUserOf(person),
              sessionId: session.id,
              places: personPlacesOf(HARNESS_HOME_MOUNT_PATH, person),
            };
      return yield* deliverNativeBootstrap(
        seed,
        session,
        workspace,
        historyBindingPaths(binding, session.id).seed,
        historyBindingPaths(binding, session.id).home,
        binding.providerSessionId,
        "rollback",
        as,
      );
    }
    const retained = yield* history.fork(session.id);
    if (retained === null) return undefined;
    if (!protocol)
      return yield* nativeBootstrapRefused(
        "Prepare this fork with a conversation message before switching to terminal mode.",
      );
    if (session.ownerUserId === null)
      return yield* nativeBootstrapRefused("This fork has no owner login.");
    if (!isConversationHarness(session.harness))
      return yield* nativeBootstrapRefused("This fork has an unsupported native provider.");
    const login = yield* personPlatform.loginOf(session.ownerUserId, session.harness);
    if (login._tag !== "active")
      return yield* nativeBootstrapRefused(
        "Connect and select your own provider login before sending to this fork.",
      );
    const progress = retained.operation.progress;
    if (progress.kind !== "awaitingNative" && progress.kind !== "complete")
      return yield* nativeBootstrapRefused(
        "The fork's files are not prepared. Retry its original fork command.",
      );
    if (capture !== null && conversationOwner === null)
      return yield* nativeBootstrapRefused(
        "This fork requires an isolated person conversation home.",
      );
    if (progress.kind === "complete") {
      // A durable binding is not evidence of a saved native file. In particular Claude's
      // initialize acknowledges the cutoff before it creates a transcript. Never turn a
      // missing, already-used child into a new conversation.
      if (resumePath !== null || capture === null) return undefined;
      const turns = yield* conversations.listTurns(session.id);
      if (session.harness !== "claude" || turns.length > 0)
        return yield* nativeBootstrapRefused(
          "The bound native child history is unavailable. Recovery is required before another message can run.",
        );
    }
    const seed = yield* history.seed(retained.provenance.sourceNativeSeedId);
    if (seed === null || seed.manifest.cutoff.provider !== session.harness)
      return yield* nativeBootstrapRefused("The fork's retained native history is unavailable.");
    const root =
      conversationOwner === null
        ? HARNESS_HOME_MOUNT_PATH
        : conversationDirOf(HARNESS_HOME_MOUNT_PATH, conversationOwner, session.id);
    const person =
      conversationOwner === null
        ? null
        : yield* harnessLayouts
            .ensureIdentity(session.ownerUserId)
            .pipe(Effect.mapError((error) => nativeBootstrapRefused(error.message)));
    const as: PersonExec | undefined =
      person === null
        ? undefined
        : {
            person,
            user: processUserOf(person),
            sessionId: session.id,
            places: personPlacesOf(HARNESS_HOME_MOUNT_PATH, person),
          };
    return yield* deliverNativeBootstrap(
      seed,
      session,
      workspace,
      root,
      conversationOwner === null ? HARNESS_HOME_MOUNT_PATH : conversationHomeOf(session.id),
      session.id,
      "fork",
      as,
    );
  });

  /**
   * A person's imported conversation (SLNT-895), written into this launch's harness home before
   * its first agent starts, rewritten with every path for `/workspace/repo` and this home: the
   * session's conversation home (`C`, seen as `H`) in the person layout, else the shared
   * home. The agent then resumes the conversation by its own id. Undefined when the session
   * holds none, or its first agent already started over it; a later launch resumes through
   * the ordinary saved state.
   */
  const prepareImportedConversation = Effect.fnUntraced(function* (
    session: Session,
    workspace: WorkspaceRef,
    protocol: boolean,
    conversationOwner: string | null,
  ) {
    const imported = yield* undeliveredImportOf(session);
    if (imported === null) return undefined;
    if (!protocol)
      return yield* nativeBootstrapRefused(
        "Send a message to this imported conversation before opening it in a terminal.",
      );
    const root =
      conversationOwner === null
        ? HARNESS_HOME_MOUNT_PATH
        : conversationDirOf(HARNESS_HOME_MOUNT_PATH, conversationOwner, session.id);
    const home =
      conversationOwner === null ? HARNESS_HOME_MOUNT_PATH : conversationHomeOf(session.id);
    const person =
      conversationOwner === null
        ? null
        : yield* harnessLayouts
            .ensureIdentity(conversationOwner)
            .pipe(Effect.mapError((error) => nativeBootstrapRefused(error.message)));
    const as: PersonExec | undefined =
      person === null
        ? undefined
        : {
            person,
            user: processUserOf(person),
            sessionId: session.id,
            places: personPlacesOf(HARNESS_HOME_MOUNT_PATH, person),
          };
    const stored = yield* importedConversations.files(session.id);
    const utf8 = new TextDecoder("utf-8", { fatal: true });
    // Text the rewrite reads as UTF-8 (checked on the way in); a screenshot as its bytes.
    const asText = (file: (typeof stored)[number]) =>
      isTextConversationFile(file.relativePath)
        ? utf8.decode(file.bytes)
        : Buffer.from(file.bytes).toString("latin1");
    const rewritten = yield* Effect.try({
      try: () => stored.map((file) => ({ relativePath: file.relativePath, content: asText(file) })),
      catch: () => nativeBootstrapRefused("The imported conversation is no longer readable."),
    }).pipe(
      Effect.flatMap((files) =>
        rewriteNativeConversation({
          provider: imported.harness,
          files,
          source: imported.source,
          target: { checkout: "/workspace/repo", home },
        }).pipe(
          Effect.mapError((error) =>
            nativeBootstrapRefused(
              `The imported conversation could not be prepared for this workspace: ${error.message}`,
            ),
          ),
        ),
      ),
    );
    yield* writeWorkspaceFiles(
      session,
      workspace,
      rewritten.files.map((file) => ({
        path: `${root}/${file.relativePath}`,
        bytes: isTextConversationFile(file.relativePath)
          ? new TextEncoder().encode(file.content)
          : new Uint8Array(Buffer.from(file.content, "latin1")),
        within: { root, directoryMode: 0o700, fileMode: 0o600 },
      })),
      "workspace-files",
      as,
    ).pipe(
      Effect.mapError(() =>
        nativeBootstrapRefused(
          "The imported conversation could not be written into this workspace.",
        ),
      ),
    );
    // Counts only: the conversation's paths are the person's, and never logged.
    yield* Effect.logInfo("session engine: imported conversation delivered").pipe(
      Effect.annotateLogs({
        sessionId: session.id,
        files: rewritten.files.length,
        rewritten: rewritten.report.rewritten,
        leftovers: rewritten.report.leftovers.length,
      }),
    );
    const transcript = rewritten.files.find((file) =>
      isConversationTranscript(imported.harness, imported.nativeId, file.relativePath),
    );
    return {
      providerSessionId: imported.nativeId,
      resumePath: transcript === undefined ? null : `${home}/${transcript.relativePath}`,
    };
  });

  /** The same native plan scope on launch, resume and surviving-pipe reattachment. */
  const claudePlanFileFor = Effect.fnUntraced(function* (process: SessionProcess) {
    if (process.harness !== "claude" || process.providerSessionId === null) return undefined;
    const binding = yield* history.nativeBinding?.(process.sessionId) ?? Effect.succeed(null);
    const holder = binding?.location === "holderHome";
    const person =
      holder || process.runsAs === null
        ? null
        : ((yield* harnessLayouts.identitiesOf([process.runsAs]))[0] ?? null);
    if (!holder && process.runsAs !== null && person === null) return undefined;
    const conversation =
      person === null ? null : yield* harnessLayouts.sharedConversationOf(process.sessionId);
    const savedHome =
      binding !== null
        ? historyBindingPaths(binding, process.sessionId).saved
        : conversation !== null
          ? conversationDirOf(HARNESS_HOME_MOUNT_PATH, conversation.owner, process.sessionId)
          : person === null
            ? HARNESS_HOME_MOUNT_PATH
            : savedDirOf(HARNESS_HOME_MOUNT_PATH, person.accountId);
    const planScope = {
      savedClaudeDirectory: `${savedHome}/.claude`,
      providerSessionId: process.providerSessionId,
      cwd: "/workspace/repo",
      configDirectory:
        conversation !== null
          ? `${conversationHomeOf(process.sessionId)}/.claude`
          : person === null
            ? undefined
            : `${linuxHomeOf(person)}/.claude`,
    };
    return (filePath: string, blockedPath: string): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const result = yield* sealant.exec(
          process.sealantWorkspaceId,
          claudePlanFileArgv(planScope, filePath, blockedPath),
          person === null ? undefined : { user: processUserOf(person) },
        );
        return result.exitCode === 0 && result.stdout.trim() === "true";
      }).pipe(
        Effect.catch(() => Effect.succeed(false)),
        Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.succeed(false) }),
      );
  });

  /**
   * The one live agent process of a conversation (decision 6), taken by every start path in a
   * person-layout executor: refused while a process the platform has not reported exited
   * holds it, an unreachable executor's included, so nobody starts a second.
   */
  const takeConversation = Effect.fnUntraced(function* (
    sessionId: SessionId,
    launchId: string,
    /** The process this start replaces, taken from while it still runs (a hand-over's). */
    replacedProcess: string | null,
  ) {
    const take = yield* harnessLayouts.takeConversation(sessionId, launchId, replacedProcess);
    if (take.taken) return take.fence;
    return yield* new SessionBusyError({
      reason: "conversation-held",
      message:
        take.processId === null
          ? "Another start of this conversation is under way, so a second one was not started."
          : "This conversation's agent is still running, and Mend has not seen it end, so a second one was not started.",
    });
  });

  /**
   * The restart path of a once-shared conversation (decision 6): its next agent process, as
   * `sender`, in the conversation home, with the conversation moved into `C` the first time.
   * The sender's own user, home and logins come first (`startAsPerson`); then the hand-over:
   * the seed staged beside the old process's stop, its take, `H`'s login released, the
   * exchange, the sender's login written. What starts binds to the take's fence.
   */

  const startInConversation = Effect.fn("SessionEngine.startInConversation")(function* (input: {
    readonly session: Session;
    readonly workspace: WorkspaceRef;
    readonly launchId: string;
    readonly conversation: {
      readonly harness: ConversationHarness;
      readonly owner: string;
      readonly move: boolean;
      readonly revisionKey?: string;
    };
    readonly sender: string;
    /** The sender's own person environment (`processAs`). */
    readonly personEnv: Readonly<Record<string, string>>;
    readonly providerSessionId: string | null;
    readonly model: string | null;
    readonly stop: Effect.Effect<void, SealantPlatformError | EngineRefusal> | null;
    /** The process `stop` ends, which the take is made from; null when none runs. */
    readonly replacing?: string | null;
    /** A hand-over's check at the stop (`HandOverCheck.stillQuiescent`). */
    readonly beforeStop?: Effect.Effect<boolean>;
  }) {
    const sharedRoot =
      capture === null || (yield* layoutSteps.layoutOfLaunch(input.launchId)) !== "person";
    if (sharedRoot)
      yield* requireSharedLoginHolder(input.session, input.sender).pipe(
        Effect.mapError((error) => layoutRefused(error.message)),
      );
    const ahead = yield* TakenAheadRef;
    const unusedReplacement = yield* unusedHistoryReplacement(input.session).pipe(
      Effect.mapError((error) => layoutRefused(error.message)),
    );
    const identities = yield* Effect.all([
      harnessLayouts.ensureIdentity(input.conversation.owner),
      harnessLayouts.ensureIdentity(input.sender),
    ]).pipe(Effect.mapError((error) => layoutRefused(error.message)));
    const [owner, sender] = identities;
    const handed = yield* conversationSteps.handOver({
      workspace: input.workspace,
      sessionId: input.session.id,
      harness: input.conversation.harness,
      ...(input.conversation.revisionKey === undefined
        ? {}
        : { revisionKey: input.conversation.revisionKey }),
      owner,
      sender,
      providerSessionId: unusedReplacement === null ? input.providerSessionId : null,
      model: input.model,
      move: input.conversation.move,
      stop: input.stop,
      personEnv: input.personEnv,
      sharedRoot,
      take: Effect.suspend(() => {
        if (ahead !== null && ahead.sessionId === input.session.id && ahead.fence !== null) {
          const fence = ahead.fence;
          ahead.fence = null;
          return Effect.succeed(fence);
        }
        return takeConversation(input.session.id, input.launchId, input.replacing ?? null);
      }),
      untake: (fence) => harnessLayouts.releaseConversation(input.session.id, { fence }),
      ...(input.beforeStop === undefined ? {} : { beforeStop: input.beforeStop }),
      ...(input.replacing === undefined || input.replacing === null
        ? {}
        : {
            keep: (fence: number) =>
              harnessLayouts
                .bindConversation(input.session.id, fence, input.replacing ?? "")
                .pipe(Effect.asVoid),
          }),
    });
    if (handed.moved) {
      yield* harnessLayouts.markConversationShared(input.session.id, owner.accountId);
    }
    // What the previous agent left running in its home after it exited was ended: said, never
    // silent (review of mend#572, P3-6).
    if (handed.staged.ended > 0) {
      yield* noteLaunchWords(
        input.session.id,
        `ended ${handed.staged.ended} process${handed.staged.ended === 1 ? "" : "es"} the previous agent left running`,
      ).pipe(Effect.ignore);
    }
    return { ...handed, runsAs: sender.accountId };
  });

  // ─── Repositories in a session (docs/adr/0011) ─────────────────────────────────────────

  const viewerOf = Effect.fnUntraced(function* (
    ownerUserId: string | null,
    organizationId: OrganizationId,
  ) {
    if (ownerUserId === null) return null;
    const membership = yield* organizations.membershipIn(organizationId, ownerUserId);
    if (membership === null) return null;
    return {
      userId: ownerUserId,
      organizationId: membership.organization.id,
      role: membership.role,
    };
  });

  const listRepositories = Effect.fnUntraced(function* (sessionId: SessionId) {
    yield* sessions.byId(sessionId);
    return yield* sessionRepositories.listForSession(sessionId);
  });

  /** The origins of the repositories a session holds beside its own (ADR 0011). */
  const sessionRepositoryOrigins = Effect.fnUntraced(function* (sessionId: SessionId) {
    const rows = yield* sessionRepositories.listForSession(sessionId);
    const origins = yield* Effect.forEach(rows, (row) =>
      projects.byId(row.projectId).pipe(
        Effect.map((held) => held.originUrl),
        Effect.catchTag("ProjectNotFoundError", () => Effect.succeed(null)),
      ),
    );
    return origins.filter((origin) => origin !== null);
  });

  const addableProjects = Effect.fnUntraced(function* (sessionId: SessionId) {
    const session = yield* sessions.byId(sessionId);
    const project = yield* projects.byId(session.projectId);
    const viewer = yield* viewerOf(session.ownerUserId, project.organizationId);
    if (viewer === null) return [];
    const held = new Set(
      (yield* sessionRepositories.listForSession(sessionId)).map((row) => row.projectId),
    );
    const candidates = yield* projects.listForOrganization(project.organizationId);
    return candidates
      .filter(
        (candidate) =>
          candidate.id !== project.id &&
          !held.has(candidate.id) &&
          canUseLink(project, candidate, viewer) &&
          canNestRepository(project, candidate),
      )
      .map(
        (candidate): AddableProject => ({
          id: candidate.id,
          name: candidate.name,
          defaultBranch: candidate.defaultBranch,
          // What `mend repo projects` prints inside the workspace: no credential of an adopted
          // origin (review of mend#555, N-1).
          originUrl: candidate.originUrl === null ? null : workspaceRemoteUrl(candidate.originUrl),
        }),
      );
  });

  /**
   * Bring the repository's files into the live workspace (ADR 0011 "How the worktree
   * arrives", today): a clone of the project's origin through the workspace's own git
   * transport, checked out on the session's branch at Mend's recorded base, nested inside the
   * main worktree so the main worktree's captures carry it, and linked at its path. The row
   * records what happened; a failure is its reason, never a thrown error.
   */
  const bringRepositoryIn = Effect.fnUntraced(function* (
    session: Session,
    workspace: WorkspaceRef,
    row: SessionRepositoryRow,
    originUrl: string,
  ) {
    const script = repositoryCloneScript({
      originUrl,
      name: row.name,
      branch: row.branch,
      baseSha: row.baseSha,
    });
    const result = yield* sealant
      .exec(workspace.id, ["sh", "-c", script])
      .pipe(
        Effect.catch((error) =>
          Effect.succeed({ exitCode: -1, stdout: "", stderr: error.message }),
        ),
      );
    if (result.exitCode === 0) {
      yield* sessionRepositories.setState(row.id, "ready", null);
      yield* Effect.logInfo("session engine: repository added").pipe(
        Effect.annotateLogs({
          sessionId: session.id,
          repository: row.name,
          path: row.path,
          branch: row.branch,
        }),
      );
      return;
    }
    const reason =
      result.exitCode === REPOSITORY_EXISTS_EXIT
        ? `${nestedRepositoryPath(row.name)} already holds files that are not this repository`
        : result.exitCode === REPOSITORY_PATH_OCCUPIED_EXIT
          ? `${row.path} is a directory that is not Mend's link · nothing was cloned`
          : result.exitCode === REPOSITORY_OUTSIDE_EXIT
            ? `/workspace/repo/.mend is a link, not a directory inside the worktree · nothing was cloned`
            : failureReason(
                result.stderr,
                `the clone of ${originUrl} ended with exit ${String(result.exitCode)}`,
              );
    yield* sessionRepositories.setState(row.id, "failed", reason);
    yield* Effect.logWarning("session engine: repository not added").pipe(
      Effect.annotateLogs({ sessionId: session.id, repository: row.name, reason }),
    );
  });

  const addRepository = Effect.fn("SessionEngine.addRepository")(function* (
    sessionId: SessionId,
    input: {
      readonly project: string;
      readonly name: string | null;
      readonly worktree: string | null;
    },
  ) {
    const session = yield* sessions.byId(sessionId);
    const project = yield* projects.byId(session.projectId);
    const refuse = (reason: RepositoryAddError["reason"], message: string) =>
      new RepositoryAddError({ sessionId, reason, message });
    const viewer = yield* viewerOf(session.ownerUserId, project.organizationId);
    if (viewer === null) {
      return yield* refuse(
        "not-visible",
        "this session has no owner in an organization, so no project can be added",
      );
    }
    const target = yield* projects.byName(project.organizationId, input.project);
    if (target === null) {
      return yield* refuse(
        "unknown-project",
        `no project named "${input.project}" · mend repo projects lists what can be added`,
      );
    }
    if (target.id === project.id) {
      return yield* refuse(
        "own-project",
        `${target.name} is this session's own project · it is at /workspace/repo`,
      );
    }
    if (!canUseLink(project, target, viewer)) {
      return yield* refuse(
        "not-visible",
        `project ${target.name} is not visible to this session's owner`,
      );
    }
    // Its files and history would ride this worktree's captures to whoever opens it: a private
    // project goes only where nobody else can open the worktree (ADR 0011, decision 14).
    if (!canNestRepository(project, target)) {
      return yield* refuse(
        "private-project",
        project.visibility === "shared"
          ? `${target.name} is private and ${project.name} is shared · its files and history would be saved with this session's worktree, which every member of the organization can open · add it from a session in a private project of yours, or ask an owner to share ${target.name}`
          : `${target.name} is private and ${project.name} is another person's · its files and history would be saved with this session's worktree, which they can open · add it from a session in a private project of yours`,
      );
    }
    const name = input.name ?? target.name;
    if (!isRepositoryName(name)) {
      return yield* refuse(
        "bad-name",
        `"${name}" is not a directory name · lowercase letters, digits, dots, underscores and dashes · name it with --as`,
      );
    }
    if ((yield* sessionRepositories.byName(sessionId, name)) !== null) {
      return yield* refuse(
        "name-taken",
        `this session already has a repository named ${name} · mend repo list shows it`,
      );
    }
    if (target.originUrl === null) {
      return yield* refuse("no-origin", `project ${target.name} has no origin to clone from`);
    }
    // The clone uses the project's clean origin, never its store; a project Mend refuses to run
    // git with (`refuseRemoteCredentials`) is refused here too, for the same reason.
    if (existsSync(target.storePath)) {
      yield* refuseRemoteCredentials(target.storePath, `project ${target.name}`).pipe(
        Effect.mapError((error) => refuse("store-credentials", error.stderr)),
      );
    }
    const sessionWorktree = yield* worktreesRepo.byId(session.worktreeId).pipe(Effect.orDie);
    const worktreeName = input.worktree ?? sessionWorktree.name;
    if (!isRepositoryName(worktreeName)) {
      // Checked before anything is made: a bad name must never leave a branch, a worktree row
      // or a capture 0 behind it.
      return yield* refuse(
        "bad-name",
        `"${worktreeName}" is not a worktree name · lowercase letters, digits, dots, underscores and dashes · name it with --worktree`,
      );
    }
    // The files go into the live workspace: without one there is nowhere to put them.
    const workspace = yield* workspaceForSupportingProcess(session).pipe(
      Effect.mapError(() =>
        refuse("not-live", "this session has no live workspace to add a repository to"),
      ),
    );
    // Last before the worktree is made, so the window in which another add could make the
    // same worktree is the one between this read and the create, and the create's unique
    // constraint on the name is the backstop. Joining an existing worktree would clone the
    // base over work its chain already holds (ADR 0011 "Considered options"), so it is
    // refused until the daemon materialises from the chain.
    if ((yield* worktreesRepo.byName(target.id, worktreeName)) !== null) {
      return yield* refuse(
        "worktree-taken",
        `project ${target.name} already has a worktree named ${worktreeName} · pick another with --worktree`,
      );
    }
    // Create only, never join: a worktree made by another add in the same instant fails this
    // create at the table's unique name rather than being handed over.
    yield* refuseUnsupportedProject(target);
    const worktree = yield* createWorktreeIn(
      target,
      { name: worktreeName, start: startFromBase(null) },
      session.ownerUserId,
    ).pipe(
      Effect.catchTags({
        WorktreeNameTakenError: () =>
          Effect.fail(
            refuse(
              "worktree-taken",
              `project ${target.name} already has a worktree named ${worktreeName} · pick another with --worktree`,
            ),
          ),
        WorktreeStartUnsupportedError: Effect.die,
      }),
    );
    const row = yield* sessionRepositories
      .create({
        sessionId,
        projectId: target.id,
        worktreeId: worktree.id,
        name,
        path: repositoryPath(name),
        branch: worktree.branch,
        baseSha: worktree.baseSha,
        baseRef: worktree.baseRef,
        capture: "nested",
        source: "origin",
        addedByUserId: session.ownerUserId,
      })
      .pipe(
        Effect.mapError(() =>
          refuse("name-taken", `this session already has a repository named ${name}`),
        ),
      );
    yield* Effect.logInfo("session engine: repository adding").pipe(
      Effect.annotateLogs({
        sessionId,
        repository: name,
        project: target.name,
        worktree: worktree.name,
        origin: workspaceRemoteUrl(target.originUrl),
      }),
    );
    // In the engine's lifetime, as the owner: the channel answers within its timeout, the
    // clone takes what it takes, and the row says where it stands. A password in an adopted
    // `https://user:token@host/…` origin never enters the workspace, nor the clone's argv,
    // which the platform keeps: the clone asks without it, as the workspace's remotes do.
    yield* detach(
      bringRepositoryIn(session, workspace, row, workspaceRemoteUrl(target.originUrl)).pipe(
        asSealantUser(session.ownerUserId),
      ),
    );
    return row;
  });

  /**
   * After a restore the nested directories are back and the symlinks are not (they sit
   * outside the captured root): relink every repository that is there and mark the ones
   * that are not `missing`, so the record says what the workspace holds.
   */
  const relinkRepositories = Effect.fn("SessionEngine.relinkRepositories")(function* (
    session: Session,
    workspace: WorkspaceRef,
  ) {
    // Every row: an add the server did not see end (a restart between the clone and the
    // row's `ready`) is settled by what the workspace holds, never left `adding` for good, and
    // a `failed` row whose files and ready mark are there after all (the clone's answer was
    // lost, not the clone) comes back as `ready`.
    const rows = yield* sessionRepositories.listForSession(session.id);
    if (rows.length === 0) return rows;
    const result = yield* sealant.exec(workspace.id, [
      "sh",
      "-c",
      repositoryRelinkScript(rows.map((row) => row.name)),
    ]);
    const report = parseRelinkReport(result.stdout);
    if (result.exitCode !== 0 || report.size < rows.length) {
      yield* Effect.logWarning("session engine: repositories relink reported partly").pipe(
        Effect.annotateLogs({
          sessionId: session.id,
          exitCode: result.exitCode,
          reported: report.size,
          asked: rows.length,
          stderr: result.stderr.trim().slice(0, 500),
        }),
      );
    }
    // Only an explicit observation moves a row; an unreported row keeps what it said, and a
    // `failed` row moves only to `ready` (its reason stands otherwise).
    for (const row of rows) {
      const nested = nestedRepositoryPath(row.name);
      const observed = report.get(row.name);
      if (row.state === "failed" && observed !== "ready") continue;
      switch (observed) {
        case "ready":
          if (row.state !== "ready") yield* sessionRepositories.setState(row.id, "ready", null);
          break;
        case "outside":
          yield* sessionRepositories.setState(
            row.id,
            row.state === "adding" ? "failed" : "missing",
            `/workspace/repo/.mend is a link, so ${nested} is not inside the captured worktree · kept, not linked`,
          );
          break;
        case "missing":
          yield* sessionRepositories.setState(
            row.id,
            row.state === "adding" ? "failed" : "missing",
            row.state === "adding"
              ? "the add was interrupted before anything was brought in"
              : `not found in the restored workspace at ${nested}`,
          );
          break;
        case "partial":
          yield* sessionRepositories.setState(
            row.id,
            row.state === "adding" ? "failed" : "missing",
            row.state === "adding"
              ? `the add was interrupted · what it brought in is kept at ${nested}`
              : `its files are at ${nested} without their ready mark · kept, not linked`,
          );
          break;
        case "occupied":
          yield* sessionRepositories.setState(
            row.id,
            "failed",
            `${row.path} is a directory that is not Mend's link · its files are kept at ${nested}`,
          );
          break;
        case "unlinked":
          yield* Effect.logWarning("session engine: repository not linked").pipe(
            Effect.annotateLogs({ sessionId: session.id, repository: row.name }),
          );
          break;
        case undefined:
          break;
      }
    }
    yield* Effect.logInfo("session engine: repositories relinked").pipe(
      Effect.annotateLogs({
        sessionId: session.id,
        ready: rows.filter((row) => report.get(row.name) === "ready").length,
        other: rows.filter((row) => report.get(row.name) !== "ready").length,
      }),
    );
    return yield* sessionRepositories.listForSession(session.id);
  });

  /**
   * The session's display in this workspace for a process it opens there as its person (ADR
   * 0020, "One display per session"): reserved at its first launch when the workspace's image
   * has a screen, kept for the session's life; null without a screen, without a person (the
   * screen runs only as one), or with every display taken.
   */
  const displayOfLaunch = (
    sessionId: SessionId,
    workspaceId: SealantWorkspaceId,
    image: WorkspaceImage | null,
    user: ScreenUser | null,
  ) =>
    user !== null && imageHasScreen(image)
      ? screens.reserve({ sessionId, workspaceId }).pipe(
          Effect.map((screen) => ({ display: screen.display, user })),
          Effect.catchTag("ScreenDisplaysFullError", () =>
            Effect.logWarning("session engine: no display left for the session's screen").pipe(
              Effect.annotateLogs({ sessionId, workspaceId }),
              Effect.as(null),
            ),
          ),
        )
      : Effect.succeed(null);

  /**
   * Whether the session still runs: unsettled, with a live agent. Read under the screen's own
   * lock, so a screen Mend starts by itself never lands after the session stopped.
   */
  const screenWanted = (sessionId: SessionId) =>
    Effect.gen(function* () {
      const session = yield* sessions
        .byId(sessionId)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      if (session === null || session.settledAt !== null) return false;
      return (yield* processes.listForSession(sessionId)).some(isLiveAgentProcess);
    });

  // A cold launch crosses several SDK boundaries. Keep their elapsed time visible in the
  // ordinary logs, without argv, paths, credentials, output or error contents.
  const timeLaunchStep =
    (sessionId: SessionId, phase: string) =>
    <A, E, R>(operation: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.suspend(() => {
        const started = clock.currentTimeNanosUnsafe();
        return operation.pipe(
          Effect.onExit((exit) =>
            Effect.logInfo("session engine: launch timing").pipe(
              Effect.annotateLogs({
                sessionId,
                phase,
                outcome: exit._tag,
                elapsedMs: Number(clock.currentTimeNanosUnsafe() - started) / 1_000_000,
              }),
            ),
          ),
        );
      });

  const workspaceForSupportingProcess = Effect.fnUntraced(function* (session: Session) {
    const workspaceId = session.sealantWorkspaceId;
    if (workspaceId === null) return yield* new SessionNotLiveError({ sessionId: session.id });
    // A final flush ended it: it admits nothing more.
    if (yield* workspaceFinalFlushed(session.worktreeId, workspaceId)) {
      return yield* new SessionNotLiveError({ sessionId: session.id });
    }
    const status = yield* sealant.workspaceStatus(workspaceId);
    if (!workspaceIsLive(status)) {
      return yield* new SessionNotLiveError({ sessionId: session.id });
    }
    const workspace: WorkspaceRef = { id: workspaceId };
    return workspace;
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

  /**
   * The people with a live process in an executor (docs/adr/0016, decision 5): the person a
   * process runs as, recorded on it (a shared conversation's process runs as its sender);
   * for a row from before that was recorded, a Service's whoever started it, anything else
   * its session's owner. Read only where Mend holds a home that an idle person's could be.
   */
  const peopleLiveIn = (workspaceId: SealantWorkspaceId): Effect.Effect<ReadonlySet<string>> =>
    Effect.gen(function* () {
      const live = yield* processes.listLiveForWorkspace(workspaceId);
      const owners = new Map<string, string | null>();
      const people = new Set<string>();
      for (const process of live) {
        if (process.runsAs !== null) {
          people.add(process.runsAs);
          continue;
        }
        if (process.kind === "service" && process.serviceId !== null) {
          const startedBy = yield* services.startedByOf(process.serviceId);
          if (startedBy !== null) {
            people.add(startedBy);
            continue;
          }
        }
        if (!owners.has(process.sessionId)) {
          const owner = yield* sessions.byId(process.sessionId).pipe(
            Effect.map((session) => session.ownerUserId),
            Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)),
          );
          owners.set(process.sessionId, owner);
        }
        const owner = owners.get(process.sessionId) ?? null;
        if (owner !== null) people.add(owner);
      }
      return people;
    });

  /**
   * The idle check of `releaseLoginsAfterExit`, for an executor whose handle is in hand: a
   * person with a home and nothing live has it released, after the grace. Off the caller's
   * path.
   */
  const releaseIdleLogins = (
    workspaceId: SealantWorkspaceId,
    workspace: WorkspaceRef,
  ): Effect.Effect<void> =>
    layoutSteps.holdsReleasable(workspaceId)
      ? layoutSteps
          .releaseIdle({
            workspaceId,
            workspace: Effect.succeed(workspace),
            live: peopleLiveIn(workspaceId),
            launcher: sessions
              .executorSessionOf(workspaceId)
              .pipe(Effect.map((creator) => creator?.ownerUserId ?? null)),
          })
          .pipe(forkSealantBackground(scope), Effect.asVoid)
      : Effect.void;
  return {
    peopleLiveIn,
    takeConversation,
    workspaceForSupportingProcess,
    readWorkspaceMendToml,
    scrubOpencodeAs,
    startAsPerson,
    screenWanted,
    headHoldsPeople,
    dotfilesNotPerPerson,
    refuseWorkspaceRepositories,
    timeLaunchStep,
    provisionWorkspace,
    resolveDotfiles,
    prepareExecutor,
    bindLinkedProjects,
    applyGitAuthor,
    applyDefaultShellProfile,
    placeConvertedFiles,
    deliverToPerson,
    personDeliveryLock,
    evictReservedSecretFiles,
    relocateHarnessHome,
    deliverSkillsToWorkspace,
    handOverAgentMemory,
    deliverAgentMemory,
    carryCodexConversations,
    withholdCodexThreads,
    deliverPiProfile,
    deliverSecretFiles,
    relinkRepositories,
    withClaudeSettings,
    personalMcpFor,
    awaitBootstrap,
    conversationOf,
    undeliveredImportOf,
    startInConversation,
    prepareNativeFork,
    prepareImportedConversation,
    appendWorkspaceNote,
    displayOfLaunch,
    claudePlanFileFor,
    watchBootstrap,
    keepMcpSignIn,
    listRepositories,
    addableProjects,
    addRepository,
    sessionRepositoryOrigins,
    declaredMountsOf,
    resolveLinkedProjects,
    writeWorkspaceFiles,
    unusedHistoryReplacement,
    boundNativePaths,
    deliverNativeBootstrap,
    personBootstraps,
  };
});

/**
 * What goes into a workspace before its agent starts: dotfiles, mounts, linked projects, skills,
 * profiles, memory, secret files and MCP servers, each as its person.
 */
export class WorkspaceProvisioning extends Context.Service<
  WorkspaceProvisioning,
  Effect.Success<typeof build>
>()("@mend/sessions/engine/WorkspaceProvisioning") {
  static readonly make: Effect.Effect<
    Effect.Success<typeof build>,
    never,
    WorkspaceProvisioningRequirementsNoDeps | Scope.Scope
  > = build;
  static readonly layerNoDeps: Layer.Layer<
    WorkspaceProvisioning,
    never,
    WorkspaceProvisioningRequirementsNoDeps
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    WorkspaceProvisioning,
    never,
    WorkspaceProvisioningRequirements
  > = this.layerNoDeps.pipe(
    Layer.provide(
      Layer.mergeAll(
        SessionPrincipals.layer,
        SessionWords.layer,
        CaptureEvidence.layer,
        Executors.layer,
      ),
    ),
  );
}
