import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";

import type { SetupRunsRepo, OrganizationSettingsRepo, HotWorkspacesRepo } from "@mend/db";
import {
  type SessionOutcome,
  WRITE_TOKEN_TTL_MS,
  type NewSessionRun,
  whileAdmittedOrRefused,
  dieOnAdmissionRefusal,
  type AdmissionRefusal,
  type SessionNotFoundError,
  agentMemoryDigest,
  type PreReleaseMigrationRecord,
  SessionsRepo,
  SessionRunsRepo,
  SessionChannelTokensRepo,
  UserGitAuthorRepo,
  SessionProcessesRepo,
  AgentConversationRepo,
  DopplerRepo,
  McpServersRepo,
  HarnessLayoutsRepo,
  OrganizationsRepo,
  UserAgentLoginsRepo,
  ServicesRepo,
  PreviewsRepo,
  ServiceForwardsRepo,
  ServiceObservationsRepo,
  CheckpointsRepo,
  RemovalFencesRepo,
  WorktreesRepo,
  WorktreeChangesRepo,
  InstanceRolesRepo,
  ProjectsRepo,
  SessionHistoryRepo,
  AgentMemoryRepo,
  SessionPagesRepo,
} from "@mend/db";
import {
  SessionId,
  SealantWorkspaceId,
  type ProjectId,
  type ServiceId,
  WorktreeId,
  type SealantRunId,
  type AgentTurnId,
} from "@mend/domain";
import { makeKeyedLocks } from "@mend/domain/keyed-locks";
import {
  restatedSummary,
  type Session,
  type LinuxIdentity,
  linuxHomeOf,
  isLiveProcess,
  WAITING_TURN_NOT_STARTED,
  WAITING_TURN_STOPPED,
  currentAgentProcess,
  agentProcessOutcome,
  type ServiceStopCause,
  previewControlDecider,
  ServiceView,
  resolveServiceEndpoints,
  type Worktree,
  type CheckpointTrigger,
  type Checkpoint,
  type CheckpointUnconfirmed,
  isAgentProcessKind,
  type Project,
  type SessionProcess,
  type HarnessLayout,
  captureBehindReason,
  CAPTURE_HEALTH_UNREPORTED,
  agentProcessesOf,
  captureHarvestReady,
  executorEndOf,
  executorEndWords,
  executorHostStoppedWords,
  captureSaved,
  executorUnansweredWords,
  type MemoryLimitHit,
  AGENT_MEMORY_ROOTS,
  agentMemoryMaxFileBytes,
  AGENT_MEMORY_FILES,
  RollbackRefusedError,
  type SessionStatus,
  type SessionRun,
  sharesControl,
  type ServiceStartCause,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  forkSealantBackground,
  SealantPlatformError,
  SealantClient,
  asSealantUser,
  type ProcessUser,
  PersonLayoutPlatform,
  type WorkspaceRef,
  type WorkspaceExecReading,
} from "@mend/sealant";
import type { DeploymentConfig } from "@mend/store";
import {
  preparedRemoteEnvironment,
  MendKeys,
  AgentBridge,
  processStatePathOf,
  harnessHomePathOf,
  withCaptureReadPass,
  BlobStore,
  decodeManifest,
  listCaptureFiles,
  readCaptureFileBytes,
  readCaptureFile,
  sessionStatePathOf,
  SourcePolicy,
} from "@mend/store";
import { logFailureByName } from "@mend/telemetry";
import {
  Effect,
  Duration,
  Deferred,
  Exit,
  Cause,
  Result,
  Config,
  Clock,
  Option,
  Context,
  Layer,
  Scope,
} from "effect";
import * as Semaphore from "effect/Semaphore";

import {
  allProviderHosts,
  providerHostsFor,
  DOPPLER_HOST,
  mcpServerHost,
} from "../access-policy.ts";
import {
  asMemoryFile,
  parseAgentMemoryDelivered,
  AGENT_MEMORY_DELIVERED,
  type AgentMemoryRead,
  withoutSkipped,
  mergeTextUnion,
  readAgentMemoryFromHome,
} from "../agent-memory.ts";
import type { CaptureRuntime } from "../capture-runtime.ts";
import { CaptureDrainPolicy } from "../capture-runtime.ts";
import { codexDatabaseAsRead, codexDatabaseHolds } from "../codex-memory.ts";
import { makeConversationSteps } from "../conversation-steps.ts";
import { makeEndOwnership } from "../end-ownership.ts";
import { LaunchExecutorSockets } from "../executor-sockets.ts";
import { makeHarnessLayoutSteps, HarnessLayoutConfig } from "../harness-layout-steps.ts";
import {
  identityFilesOf,
  gitAuthorConfigText,
  PEOPLE_DIR,
  savedDirOf,
  processUserOf,
} from "../harness-layout.ts";
import {
  HARNESS_HOME_MOUNT_PATH,
  HARNESS_STATE,
  HarnessStateIOError,
  HarnessStateCommandError,
  readLiveTranscript,
  harvestHarnessStateScript,
  readHarnessFileScript,
  type HarnessStateManifest,
  type LocatedHarnessState,
  parseCarriedTranscripts,
  chooseTranscript,
  locateLiveTranscript,
  hasLiveConversation,
  locateHarnessState,
  readLiveTranscriptScript,
} from "../harness-state.ts";
import { isStandbyPlaceholderAnswer } from "../hot-pool.ts";
import { cursorAtEndOf } from "../native-backfill.ts";
import { ingestNativeSession } from "../native-convert.ts";
import {
  readOpencodeHome,
  type OpencodeConversation,
  readOpencodeLaunchSnapshot,
  opencodeSpanOf,
  opencodeConversationOf,
  snapshotOpencodeHome,
  OPENCODE_DATABASE,
  readOpencodeConversations,
} from "../opencode-state.ts";
import { type PersonPlaces } from "../person-deliveries.ts";
import {
  SHARED_PLACE,
  conversationPlaceOf,
  type ConversationPlace,
  personalPlaceOf,
  relativeTo,
  underPlace,
  CAPTURED_HARNESS,
} from "../person-readers.ts";
import {
  makePickupTickets,
  pickupAnswerOf,
  type PickupBinding,
  type PickupFile,
  type PickupChannel,
  pickupChannelMatch,
  pickupSiblingMatch,
} from "../pickup-tickets.ts";
import {
  memoryCreditorOf,
  memoryToCredit,
  migrationSessionIdOf,
  RETIRING_REFUSAL,
  retirementRefusalOf,
  opencodeFromSharedHomeOf,
} from "../pre-release.ts";
import type { ResourceRuntime } from "../resources/runtime.ts";
import { ServiceHost } from "../service-host.ts";
import {
  HandoffReplayedError,
  type SessionRepositoryError,
  type WorktreeStart,
  SessionRepository,
  WorktreeNameTakenError,
} from "../session-repository.ts";
import { makeSetupRunner } from "../setup-run.ts";
import { withPages } from "../transcript-pages.ts";
import { WORKSPACE_MEMORY_SCRIPT, parseWorkspaceMemory, agentNameOf } from "../workspace-memory.ts";
import { WorktreeReads } from "../worktree-reads.ts";
import { makeWriteTokens } from "../write-tokens.ts";
import { CHECKPOINT_FLUSH_TIMEOUT, type SourcedObservation, CaptureEvidence } from "./capture.ts";
import { CapturesBehindError, PreReleaseMigrationError } from "./errors.ts";
import { SessionPrincipals } from "./principals.ts";
import { SessionBusyError } from "./refusals.ts";
import { type CaptureFlushObservation } from "./service.ts";
import { SessionScopeRegistry } from "./session-scope-registry.ts";
import { SessionWords } from "./session-words.ts";

/**
 * opencode's database in a capture: absent, torn (sealantd read it changing every time), or
 * the conversations it lists (null: it does not open as opencode's).
 */
const capturedOpencode = (
  manifest: Parameters<typeof listCaptureFiles>[0],
  files: ReadonlyArray<{
    readonly path: string;
    readonly entry: { readonly kind: string; readonly torn?: boolean };
  }>,
  /** Whose database: the shared home's, or a person's own (docs/adr/0016, decision 12). */
  place: ConversationPlace = SHARED_PLACE,
) =>
  Effect.gen(function* () {
    const stateFile = underPlace(place, OPENCODE_DATABASE);
    const database = files.find((file) => file.path === stateFile);
    if (database === undefined || database.entry.kind !== "file") {
      return { state: "absent" } as const;
    }
    const wal = files.find((file) => file.path === `${stateFile}-wal`);
    if (database.entry.torn === true || wal?.entry.torn === true) {
      return { state: "torn" } as const;
    }
    const bytes = yield* readCaptureFileBytes(manifest, "workspace", stateFile);
    // A log that is there but cannot be read fails the read: the database without it can be
    // missing conversations, and a snapshot short of them would hand them to the next process.
    if (wal !== undefined && wal.entry.kind !== "file") {
      return yield* Effect.fail(new Error(`${wal.path} is not a file`));
    }
    const walBytes =
      wal === undefined ? null : yield* readCaptureFileBytes(manifest, "workspace", wal.path);
    return {
      state: "read",
      conversations: yield* readOpencodeConversations(bytes, walBytes),
    } as const;
  });

/**
 * What a run left open under a session that moved on reads once the next run of the session
 * starts: its end was never recorded, and nothing of it is live (`createSessionRun`).
 */
const RUN_SUPERSEDED_SUMMARY = "end not recorded · superseded by the next run";

/** A settled session's status is one of the three outcomes; anything else is not settled. */
const settledOutcomeOfStatus = (status: SessionStatus): SessionOutcome | null =>
  status === "completed" || status === "failed" || status === "stopped" ? status : null;

/** A run insert refused over a run of the session that is still live (`createSessionRun`). */
const runActiveRefusal = (activeRun: SessionRun) =>
  new SessionBusyError({
    reason: "run-open",
    message: `a run of this session is still open · ${activeRun.sealantRunId} · nothing started`,
  });

/** How many looks an agent's end gets at an executor that stops answering before it is judged. */
const EXECUTOR_END_LOOKS = 6;

/**
 * One person's exec in a person-layout executor (docs/adr/0016, Delivery 15): as their user, into
 * their own home `R` and saved directory `P`, speaking for `sessionId` over the session channel
 * with their own Mend token (`script-transport.ts` finds it in their passwd home).
 */
export interface PersonExec {
  readonly person: LinuxIdentity;
  readonly user: ProcessUser;
  readonly sessionId: SessionId;
  readonly places: PersonPlaces;
  /**
   * A one-off write's own Mend token file (`HarnessLayoutSteps.homeForWrite`), which the exec
   * presents instead of the one in their home. Absent: their home's.
   */
  readonly tokenFile?: string;
}

/**
 * What a person's exec runs ahead of its own argv (`execAsPerson`): umask 077, so what a delivery
 * makes in their home and saved directory is theirs alone unless it says otherwise, the session it
 * speaks for over the session channel and, for a one-off write, the file of its own Mend token
 * (a path, never the token).
 */
export const personExecPrefix = (sessionId: string, tokenFile?: string): ReadonlyArray<string> => [
  "sh",
  "-c",
  'umask 077 && exec "$@"',
  "mend-as-person",
  "env",
  `MEND_SESSION_ID=${sessionId}`,
  ...(tokenFile === undefined ? [] : [`MEND_SESSION_TOKEN_FILE=${tokenFile}`]),
];

/**
 * A session whose agent uses its owner's own memory: shared control has never been turned on for
 * it, now or before (`sharedControlEverAt` is never cleared; docs/adr/0009 as amended by 0016).
 */
export const neverShared = (session: Session) =>
  !sharesControl(session) && session.sharedControlEverAt === null;

export const sourcedOf = (look: CaptureFlushObservation | SourcedObservation): SourcedObservation =>
  typeof look === "string" ? { observed: look, source: null } : look;

/**
 * A conversation turn's end, as its checkpoint is taken (SLNT-1263): the checkpoint names the turn
 * and says what Mend can't confirm (`CheckpointUnconfirmed`).
 */
export interface TurnEnd {
  readonly turnId: AgentTurnId;
  /** Flush as a landing does: a Stop's final save is not taken as caught up. */
  readonly barrier: boolean;
  /** Whether the session's next turn has been sent; read once the snapshot is taken. */
  readonly nextSent: Effect.Effect<boolean>;
}

export const worktreeIdentityFor = (worktreeId: WorktreeId, name: string | null) =>
  name === null
    ? { id: worktreeId, directory: `wt-${worktreeId}`, branch: `mend/wt/${worktreeId}` }
    : { id: worktreeId, directory: name, branch: `mend/${name}` };

export type AcceptedStart =
  | Exclude<ServiceStartCause, { readonly kind: "person" }>
  | { readonly kind: "person"; readonly userId: string; readonly seq: number };

export const rollbackRefused = (code: RollbackRefusedError["code"], message: string) =>
  new RollbackRefusedError({ code, message });

/** How long an identity pickup's answer is kept for its own channel's retry (review 4 of mend#553). */
const IDENTITY_ANSWER_MS = 60_000;

const ticketKeyOf = (ticket: string) => createHash("sha256").update(ticket).digest("hex");

const channelKeyOf = (channel: PickupChannel) =>
  `${channel.sessionId}\u0000${channel.launchId ?? ""}\u0000${channel.accountId ?? ""}`;

/** What the service yields itself, its sibling services included. */
type ExecutorsRequirementsNoDeps =
  | SessionScopeRegistry
  | SealantClient
  | AgentConversationRepo
  | SessionChannelTokensRepo
  | CaptureDrainPolicy
  | SessionsRepo
  | UserGitAuthorRepo
  | UserAgentLoginsRepo
  | AgentMemoryRepo
  | McpServersRepo
  | DopplerRepo
  | SessionRunsRepo
  | SessionProcessesRepo
  | SessionPagesRepo
  | ServicesRepo
  | ServiceForwardsRepo
  | ServiceObservationsRepo
  | PreviewsRepo
  | ServiceHost
  | ProjectsRepo
  | WorktreeChangesRepo
  | WorktreeReads
  | WorktreesRepo
  | RemovalFencesRepo
  | CheckpointsRepo
  | SessionHistoryRepo
  | OrganizationsRepo
  | SourcePolicy
  | InstanceRolesRepo
  | SessionRepository
  | MendKeys
  | AgentBridge
  | HarnessLayoutsRepo
  | HarnessLayoutConfig
  | PersonLayoutPlatform
  | SetupRunsRepo
  | SessionPrincipals
  | SessionWords
  | CaptureEvidence;
/** The infrastructure the composition root provides. */
type ExecutorsRequirements =
  | SessionScopeRegistry
  | SealantClient
  | AgentConversationRepo
  | SessionChannelTokensRepo
  | CaptureDrainPolicy
  | SessionsRepo
  | UserGitAuthorRepo
  | UserAgentLoginsRepo
  | AgentMemoryRepo
  | McpServersRepo
  | DopplerRepo
  | SessionRunsRepo
  | SessionProcessesRepo
  | SessionPagesRepo
  | ServicesRepo
  | ServiceForwardsRepo
  | ServiceObservationsRepo
  | PreviewsRepo
  | ServiceHost
  | ProjectsRepo
  | WorktreeChangesRepo
  | WorktreeReads
  | WorktreesRepo
  | RemovalFencesRepo
  | CheckpointsRepo
  | SessionHistoryRepo
  | OrganizationsRepo
  | SourcePolicy
  | InstanceRolesRepo
  | SessionRepository
  | MendKeys
  | AgentBridge
  | HarnessLayoutsRepo
  | HarnessLayoutConfig
  | PersonLayoutPlatform
  | DeploymentConfig
  | OrganizationSettingsRepo
  | CaptureRuntime
  | NetworkConfig
  | ResourceRuntime
  | HotWorkspacesRepo
  | SetupRunsRepo;

/** A checkpoint a removal's mark or a rollback's fence refused: a gap, said in the log. */
const checkpointRefused = (
  session: Session,
  trigger: CheckpointTrigger,
  refusal: AdmissionRefusal,
) =>
  Effect.logWarning(
    "session engine: checkpoint not taken · a removal or a rollback holds the worktree",
  ).pipe(
    Effect.annotateLogs({
      sessionId: session.id,
      trigger,
      error: String(refusal._tag === "RemovalFencedError" ? refusal.cause : refusal),
    }),
    Effect.as(null),
  );

const build = Effect.gen(function* () {
  // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
  // Epoch milliseconds remain comparable with persisted records and platform timestamps.
  const clock = yield* Clock.Clock;

  const scope = yield* Effect.scope;

  // Each session's live state, locks and background fibers in this process.
  const sessionScopes = yield* SessionScopeRegistry;

  const sealant = yield* SealantClient;

  const conversations = yield* AgentConversationRepo;

  const channelTokens = yield* SessionChannelTokensRepo;

  const drainPolicy = yield* CaptureDrainPolicy;

  const sessions = yield* SessionsRepo;

  const gitAuthors = yield* UserGitAuthorRepo;

  const agentLogins = yield* UserAgentLoginsRepo;

  const agentMemory = yield* AgentMemoryRepo;

  const mcpServers = yield* McpServersRepo;

  const doppler = yield* DopplerRepo;

  const sessionRuns = yield* SessionRunsRepo;

  const processes = yield* SessionProcessesRepo;

  const sessionPages = yield* SessionPagesRepo;

  const services = yield* ServicesRepo;

  const serviceForwards = yield* ServiceForwardsRepo;

  const serviceObservations = yield* ServiceObservationsRepo;

  const previews = yield* PreviewsRepo;

  const serviceHost = yield* ServiceHost;

  const projects = yield* ProjectsRepo;

  const changes = yield* WorktreeChangesRepo;

  const worktreeReads = yield* WorktreeReads;

  const worktreesRepo = yield* WorktreesRepo;

  const removalFences = yield* RemovalFencesRepo;

  const checkpoints = yield* CheckpointsRepo;

  const history = yield* SessionHistoryRepo;

  const organizations = yield* OrganizationsRepo;

  const sourcePolicy = yield* SourcePolicy;

  const instanceRoles = yield* InstanceRolesRepo;

  const launchSockets = yield* LaunchExecutorSockets;

  const sessionRepo = yield* SessionRepository;

  const mendKeys = yield* MendKeys;

  const agentBridge = yield* AgentBridge;

  // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
  // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
  // reads one row here and runs as before.
  const harnessLayouts = yield* HarnessLayoutsRepo;

  const harnessLayoutConfig = yield* HarnessLayoutConfig;

  const personPlatform = yield* PersonLayoutPlatform;
  const { mendOrigin, capture, newWorktreeRuntime } = yield* SessionPrincipals;
  const { clearAgentStartingWords, launchLoginOfWorkspace } = yield* SessionWords;
  const {
    executorLaunchIdOf,
    launchGate,
    flushLeaseHolder,
    observeCaptureFlush,
    workspaceFinalFlushed,
    adjustHold,
    executorAnswersOf,
    evidenceSettled,
    leasedExecutorOf,
    executorSealRecordOf,
    standbyPlaceholderOf,
    withEvidenceLock,
    evidenceStillCurrent,
    lookupWorkspace,
    observeCaptureStatus,
    lastCredited,
  } = yield* CaptureEvidence;

  /**
   * A settled session reads the latest observation of its executor (e2e run 6): one that was
   * saved and ended after all, or ended later, replaces Mend's older word on it — `executor
   * not answering · … · completion unknown`, a failed launch's `retained` — and a failed
   * launch keeps its own words beside it (`restatedSummary`). A harness's own end stands, and
   * a session that is not settled is left to its fold.
   */
  const restateSettled = Effect.fnUntraced(function* (
    sessionId: SessionId,
    latest: { readonly outcome: SessionOutcome; readonly words: string },
  ) {
    const session = yield* sessions
      .byId(sessionId)
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    if (session === null || session.settledAt === null || session.status !== "failed") return;
    const summary = restatedSummary(session.summary, latest.words);
    if (summary === null || summary === session.summary) return;
    const launchFailed = session.summary?.startsWith("launch failed") === true;
    const outcome = launchFailed ? "failed" : latest.outcome;
    yield* sessions.restate(sessionId, outcome, summary);
    // The run that settled with the session's earlier words (same outcome, same summary)
    // reads the restated ones with it; one with words of its own (its harness's end) keeps
    // them. A run of it still open reads the restated words too.
    const latestRun = yield* sessionRuns.latestForSession(sessionId);
    if (
      latestRun !== null &&
      latestRun.settledAt !== null &&
      latestRun.status === session.status &&
      latestRun.summary === session.summary
    ) {
      yield* sessionRuns.restate(latestRun.sealantRunId, outcome, summary);
    }
    yield* settleRunsOfSettled(sessionId);
    yield* Effect.logInfo("session engine: capture mode · settled session restated").pipe(
      Effect.annotateLogs({ sessionId, before: session.summary, after: summary }),
    );
  });

  // ── Pickups: secrets reach a workspace over the channel, never through argv ──────────
  // The platform keeps every exec's argv in plaintext for good (review of mend#552/#553,
  // P1-1), so an exec that writes a secret carries a single-use ticket instead and redeems it
  // over the session channel (`pickup-tickets.ts`). Held in memory, by this process, which
  // also serves the channel of every session it launches.
  // A ticket's expiry is forked with this service's context: its logger, tracer and clock.
  const runSync = Effect.runSyncWith(yield* Effect.context());
  const pickups = makePickupTickets({
    now: () => clock.currentTimeMillisUnsafe(),
    schedule: (run, ms) => {
      const fiber = runSync(
        clock
          .sleep(Duration.millis(ms))
          .pipe(Effect.andThen(Effect.sync(run)), forkSealantBackground(scope)),
      );
      return () => fiber.interruptUnsafe();
    },
  });

  /**
   * What each identity ticket answered (docs/adr/0016, decision 4), by the ticket's hash, for
   * a minute: a retry from the same channel whose first answer was lost gets the same answer
   * again, never a second token and never a theft warning (review 4 of mend#553, P3-1).
   */
  const identityAnswers = new Map<
    string,
    {
      readonly channel: string;
      readonly answer: ReturnType<typeof pickupAnswerOf>;
      /** Monotonic nanoseconds: a system-clock step cannot stretch the retry window. */
      readonly expiresAt: bigint;
    }
  >();

  /**
   * An identity answer still being made, by the ticket's hash: a retry from the same channel
   * that arrives meanwhile (its first request timed out) waits for it and gets it, never a
   * refusal (review 5 of mend#553, P3-1).
   */
  const identityInFlight = new Map<
    string,
    {
      readonly channel: string;
      readonly done: Deferred.Deferred<ReturnType<typeof pickupAnswerOf>, Error>;
    }
  >();

  /** A ticket whose exec has ended: forgotten, and so is any identity it answered. */
  const discardPickup = (ticket: string) => {
    pickups.discard(ticket);
    identityAnswers.delete(ticketKeyOf(ticket));
  };

  /**
   * An exec as a person (`PersonExec`): their user, and the session it speaks for named in its
   * environment, which an exec cannot otherwise set (the platform's exec takes argv only). The
   * session id is no secret; the person's token stays in their home.
   */
  const execAsPerson = (
    workspace: WorkspaceRef,
    as: PersonExec,
    argv: ReadonlyArray<string>,
  ): Effect.Effect<WorkspaceExecReading, SealantPlatformError> =>
    sealant.exec(workspace.id, [...personExecPrefix(as.sessionId, as.tokenFile), ...argv], {
      user: as.user,
    });

  /**
   * A ticket for `files`, bound to the purpose, the session and its worktree, its owner, and
   * the launch of the executor in `workspace` when Mend knows it: one to three reads of the
   * store (the launch row, then the lease and its holder's launch). Nothing reaches the
   * platform.
   */
  const mintPickup = Effect.fnUntraced(function* (
    purpose: PickupBinding["purpose"],
    session: Session,
    personId: string | null,
    workspace: WorkspaceRef,
    files: ReadonlyArray<PickupFile>,
  ) {
    const launchId = yield* executorLaunchIdOf(session, SealantWorkspaceId.make(workspace.id));
    return pickups.mint(
      { purpose, sessionId: session.id, worktreeId: session.worktreeId, personId, launchId },
      files,
    );
  });

  /**
   * An identity ticket (docs/adr/0016, decision 4): purpose `session-token`, bound to the
   * person, the session and the launch. It carries no secret: its files are the two paths in
   * the person's home, and their bytes, the person's Mend token and git author, are made only
   * when the exec redeems it (`identityFilesAt`), so a person prepare does not make gets no
   * token. No read: the caller names the worktree.
   */
  const mintIdentityTicket = (input: {
    readonly sessionId: string;
    readonly worktreeId: string;
    readonly launchId: string;
    readonly person: LinuxIdentity;
  }): Effect.Effect<string> =>
    Effect.sync(() => {
      const files = identityFilesOf(linuxHomeOf(input.person));
      return pickups.mint(
        {
          purpose: "session-token",
          sessionId: input.sessionId,
          worktreeId: input.worktreeId,
          personId: input.person.accountId,
          launchId: input.launchId,
        },
        [
          { path: files.token, bytes: new Uint8Array() },
          { path: files.gitAuthor, bytes: new Uint8Array() },
        ],
      );
    });

  /**
   * The Mend tokens of one-off writes (`write-tokens.ts`): each its write's own, revoked,
   * exactly that one, when the write ends (mend#615 review 2).
   */
  const writeTokens = makeWriteTokens({
    now: () => clock.currentTimeMillisUnsafe(),
    revoke: (token) => channelTokens.revokeToken(token),
    fork: (effect) =>
      Effect.suspend(() => effect.pipe(forkSealantBackground(scope), Effect.asVoid)),
    ttl: Duration.millis(WRITE_TOKEN_TTL_MS),
  });

  /**
   * A one-off write's token ticket (`HarnessLayoutSteps.homeForWrite`): purpose `write-token`,
   * bound to the person, the session and the launch, with one file, the write's own token file,
   * whose bytes are minted when it is redeemed and only while the write is open
   * (`write-tokens.ts`).
   */
  const mintWriteTokenTicket = (input: {
    readonly sessionId: string;
    readonly worktreeId: string;
    readonly launchId: string;
    readonly person: LinuxIdentity;
    readonly file: string;
  }): Effect.Effect<string> =>
    Effect.sync(() => {
      const ticket = pickups.mint(
        {
          purpose: "write-token",
          sessionId: input.sessionId,
          worktreeId: input.worktreeId,
          personId: input.person.accountId,
          launchId: input.launchId,
        },
        [{ path: input.file, bytes: new Uint8Array() }],
      );
      writeTokens.track(ticketKeyOf(ticket));
      return ticket;
    });

  /** A one-off write ended: its ticket goes, and the token it minted is revoked. */
  const endWriteToken = (ticket: string): Effect.Effect<void> =>
    Effect.suspend(() => {
      discardPickup(ticket);
      return writeTokens.end(ticketKeyOf(ticket));
    });

  /**
   * What an identity ticket answers, made now: the person's Mend token of the launch, and
   * their git author when they have one. Nothing is minted for a ticket nobody redeems.
   */
  const identityFilesAt = Effect.fnUntraced(function* (
    binding: PickupBinding,
    files: ReadonlyArray<PickupFile>,
  ) {
    if (binding.personId === null || binding.launchId === null) {
      return yield* Effect.fail(new Error("this identity ticket names no person or launch"));
    }
    const [tokenFile, configFile] = files;
    if (tokenFile === undefined || configFile === undefined) {
      return yield* Effect.fail(new Error("this identity ticket names no files"));
    }
    // The author first: the token is minted last, so nothing after it can fail and leave a
    // token nobody received.
    const author = yield* gitAuthors.resolve(binding.personId);
    const token = yield* channelTokens.issuePerson(binding.launchId, binding.personId);
    return [
      { path: tokenFile.path, bytes: new TextEncoder().encode(token) },
      // Always written: a person who cleared their author gets an empty file, not a stale one.
      {
        path: configFile.path,
        bytes: new TextEncoder().encode(
          gitAuthorConfigText(author === null ? null : { name: author.name, email: author.email }),
        ),
      },
    ];
  });

  /**
   * Redeem a ticket presented through `channel` (`pickupChannelMatch`, `pickupSiblingMatch`).
   * The ticket is spent whatever this answers. A ticket presented a second time, or through a
   * channel it does not belong to, is logged as a possible theft: which channel presented which
   * session's ticket, never the ticket. One Mend does not hold (discarded when its exec ended,
   * past the backstop, from before a restart) is logged plainly: usually an exec that ran late.
   */
  const redeemPickup = (
    channel: PickupChannel,
    ticket: string,
  ): Effect.Effect<ReturnType<typeof pickupAnswerOf>, Error> =>
    Effect.gen(function* () {
      const taken = pickups.take(ticket);
      const refuse = (binding: PickupBinding | null, reason: string) =>
        (binding === null
          ? Effect.logInfo(
              "session engine: pickup refused · the ticket is not one Mend holds now (discarded, expired or from before a restart)",
            )
          : Effect.logWarning(
              "session engine: pickup refused · a ticket presented where it does not belong may have been taken",
            )
        ).pipe(
          Effect.annotateLogs({
            reason,
            presentedBySession: channel.sessionId,
            presentedByLaunch: channel.launchId ?? "none",
            presentedByAccount: channel.accountId ?? "none",
            ...(binding === null
              ? {}
              : {
                  ticketSession: binding.sessionId,
                  ticketLaunch: binding.launchId ?? "none",
                  purpose: binding.purpose,
                }),
          }),
          Effect.andThen(Effect.fail(new Error(reason))),
        );
      if (taken.kind === "unknown") {
        return yield* refuse(null, "this pickup ticket is spent, expired or unknown");
      }
      if (taken.kind === "spent") {
        const key = ticketKeyOf(ticket);
        // The same channel asking again while its first answer is still being made: it waits
        // for that answer. If that one failed, the ticket went back, and this takes it.
        const making = identityInFlight.get(key);
        if (making !== undefined && making.channel === channelKeyOf(channel)) {
          yield* Effect.logInfo(
            "session engine: pickup asked again while its answer is made · a retry",
          ).pipe(
            Effect.annotateLogs({
              sessionId: taken.binding.sessionId,
              purpose: taken.binding.purpose,
            }),
          );
          return yield* Deferred.await(making.done).pipe(
            Effect.catch(() => redeemPickup(channel, ticket)),
          );
        }
        // The same channel asking again for an identity it was answered moments ago: its
        // answer was lost on the way. The same answer, so no second token.
        const answered = identityAnswers.get(key);
        if (
          answered !== undefined &&
          answered.expiresAt > clock.currentTimeNanosUnsafe() &&
          answered.channel === channelKeyOf(channel)
        ) {
          yield* Effect.logInfo("session engine: pickup answered again · a retry").pipe(
            Effect.annotateLogs({
              sessionId: taken.binding.sessionId,
              purpose: taken.binding.purpose,
            }),
          );
          return answered.answer;
        }
        return yield* refuse(
          taken.binding,
          "this pickup ticket was already redeemed, perhaps through another channel",
        );
      }
      const { entry } = taken;
      const match = pickupChannelMatch(entry.binding, channel);
      if (match.kind === "no") return yield* refuse(entry.binding, match.reason);
      if (match.kind === "ask") {
        const other = yield* sessions
          .byId(SessionId.make(channel.sessionId))
          .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
        if (!pickupSiblingMatch(entry.binding, other)) {
          return yield* refuse(entry.binding, "this pickup ticket is another session's");
        }
      }
      if (entry.binding.purpose === "write-token") {
        // A one-off write's own token (`write-tokens.ts`): minted only while its write is
        // open, and that write's alone; one that ended meanwhile has it revoked at once.
        const key = ticketKeyOf(ticket);
        const [file] = entry.files;
        const { personId, launchId } = entry.binding;
        if (file === undefined || personId === null || launchId === null) {
          return yield* refuse(entry.binding, "this write's ticket names no person or file");
        }
        if (!writeTokens.beginMint(key)) {
          return yield* refuse(entry.binding, "this write has ended; nothing was minted");
        }
        const token = yield* channelTokens
          .issueWrite(launchId, personId)
          .pipe(
            Effect.onExit((exit) =>
              Exit.isSuccess(exit) ? Effect.void : Effect.sync(() => writeTokens.mintFailed(key)),
            ),
          );
        yield* writeTokens.minted(key, token);
        yield* Effect.logInfo("session engine: pickup redeemed").pipe(
          Effect.annotateLogs({
            sessionId: entry.binding.sessionId,
            purpose: entry.binding.purpose,
            files: 1,
          }),
        );
        return pickupAnswerOf([{ path: file.path, bytes: new TextEncoder().encode(token) }]);
      }
      if (entry.binding.purpose === "session-token") {
        const key = ticketKeyOf(ticket);
        const done = yield* Deferred.make<ReturnType<typeof pickupAnswerOf>, Error>();
        identityInFlight.set(key, { channel: channelKeyOf(channel), done });
        const made = yield* identityFilesAt(entry.binding, entry.files).pipe(
          // The store failed mid-answer (a typed failure, or a dropped connection's
          // defect): the ticket goes back, so the exec's retry redeems it rather than
          // reading as a theft.
          Effect.catchCause((cause) =>
            Effect.sync(() => pickups.restore(ticket, entry)).pipe(
              Effect.andThen(
                Effect.fail(
                  new Error(
                    `Mend could not make this identity now: ${
                      Cause.pretty(cause).split("\n")[0] ?? "the store failed"
                    }`,
                  ),
                ),
              ),
            ),
          ),
          Effect.result,
        );
        if (Result.isFailure(made)) {
          yield* Deferred.fail(done, made.failure);
          identityInFlight.delete(key);
          return yield* Effect.fail(made.failure);
        }
        const answer = pickupAnswerOf(made.success);
        const kept = {
          channel: channelKeyOf(channel),
          answer,
          expiresAt: clock.currentTimeNanosUnsafe() + BigInt(IDENTITY_ANSWER_MS) * 1_000_000n,
        };
        identityAnswers.set(key, kept);
        // Swept on its own: nothing keeps the token's bytes past the window.
        yield* clock.sleep(Duration.millis(IDENTITY_ANSWER_MS)).pipe(
          Effect.andThen(
            Effect.sync(() => {
              if (identityAnswers.get(key) === kept) identityAnswers.delete(key);
            }),
          ),
          forkSealantBackground(scope),
        );
        yield* Deferred.succeed(done, answer);
        identityInFlight.delete(key);
        yield* Effect.logInfo("session engine: pickup redeemed").pipe(
          Effect.annotateLogs({
            sessionId: entry.binding.sessionId,
            purpose: entry.binding.purpose,
            files: made.success.length,
          }),
        );
        return answer;
      }
      const files = entry.files;
      yield* Effect.logInfo("session engine: pickup redeemed").pipe(
        Effect.annotateLogs({
          sessionId: entry.binding.sessionId,
          purpose: entry.binding.purpose,
          files: files.length,
        }),
      );
      return pickupAnswerOf(files);
    }).pipe(
      Effect.mapError((error) =>
        error instanceof Error ? error : new Error("the pickup could not be answered"),
      ),
    );

  // ── A session and its run never disagree ─────────────────────────────────
  // `session_runs` is Mend's index over the records a session ran as: one open run per
  // session (`session_runs_one_active_idx`). A session settled while its run stayed `running`
  // (2026-10-03: a replacement launch that never reached its control socket, settled by the
  // leftover sweep) met that index at every later resume, as an unhandled 500. So every
  // settle of a session goes through `settleSession`, which settles the run with it; what was
  // left inconsistent before is reconciled by `reconcileStaleRuns` at startup and on every
  // reaper tick; and a run insert the index refuses is answered in words (`createSessionRun`).

  /**
   * A settled session's open run, if any, settles with the session's own outcome and
   * summary. Only over a session that reads settled: one a stop drain holds reads `stopping`,
   * unsettled, and keeps its run until the drain ends and the session settles for real. Never
   * a run a live process row of the session still names: that is live work, and a session
   * settled over it is the fold's to reopen, not this path's to end. Never a run recorded
   * after the session settled: that is the next launch's, inserted before its process row
   * and its reopen are written (a protocol resume records the run first), and this look, a
   * reaper tick that read the session before the launch, has no say over it. Answers the run
   * it settled, or null.
   */
  const settleRunsOfSettled = Effect.fnUntraced(function* (sessionId: SessionId) {
    const session = yield* sessions
      .byId(sessionId)
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    if (session === null || session.settledAt === null) return null;
    const outcome = settledOutcomeOfStatus(session.status);
    if (outcome === null) return null;
    const activeRun = yield* sessionRuns.activeForSession(sessionId);
    if (activeRun === null) return null;
    if (activeRun.createdAt.getTime() > session.settledAt.getTime()) return null;
    const rows = yield* processes.listForSession(sessionId);
    if (
      rows.some(
        (process) => isLiveProcess(process) && process.sealantRunId === activeRun.sealantRunId,
      )
    ) {
      yield* Effect.logWarning(
        "session engine: a settled session's run is carried by a live process · left open",
      ).pipe(Effect.annotateLogs({ sessionId, sealantRunId: activeRun.sealantRunId }));
      return null;
    }
    yield* sessionRuns.settle(activeRun.sealantRunId, outcome, session.summary);
    return activeRun;
  });

  /**
   * The one place a session settles (`SessionsRepo.settle`, first settle wins): its open run
   * settles with it, with the words that stood. A path that settled the run first with words
   * of its own (a stop, a lost executor, a run's own end) finds no open run here and keeps
   * them.
   */
  /**
   * A session that settled ends what still waited for its agent (SLNT-1237): its start failed,
   * or it was stopped, before any process took it. One the settle left holding its workspace
   * (`stopping`) keeps them until that drain settles it.
   */
  const endWaitingOfSettled = (sessionId: SessionId, outcome: SessionOutcome) =>
    Effect.gen(function* () {
      const settled = yield* sessions
        .byId(sessionId)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      if (settled === null || settled.settledAt === null) return;
      yield* conversations.endWaitingTurns(
        sessionId,
        outcome === "failed"
          ? { status: "failed", error: WAITING_TURN_NOT_STARTED }
          : { status: "cancelled", error: WAITING_TURN_STOPPED },
      );
    });

  /**
   * Runs `effect` between the session's launches (`launch-gate.ts`): now when nothing holds
   * the gate, or else forked to run once its holder is done. It never waits in place: the
   * caller may be the very launch that holds the gate (one that fails settles its session).
   */
  const betweenLaunches = (sessionId: SessionId, effect: Effect.Effect<void>) =>
    launchGate.runBetweenOr(
      sessionId,
      Effect.asVoid(forkSealantBackground(launchGate.runBetween(sessionId)(effect), scope)),
    )(effect);

  /**
   * Record a new run of a session (`SessionRunsRepo.create`). A run of the session still
   * open refuses the insert. One that is stale settles first and the insert is asked once
   * more: a run of a session that reads settled takes the session's words
   * (`settleRunsOfSettled`); one whose process rows all ended, under a session that did not
   * settle, takes its process's end (`exited with code 1`, else `end not recorded`). A run
   * that is live is refused in words, `run_active`, and nothing is settled: one a live process
   * row carries, and one no process row names at all under a session that is not settled (a
   * run attached from outside is supervised without a row, as `agentIsLive` and the fold
   * read it, and so is a run another launch recorded a moment ago).
   */
  const createSessionRun = Effect.fnUntraced(function* (input: NewSessionRun) {
    return yield* sessionRuns.create(input).pipe(
      Effect.catchTag("SessionRunActiveError", (error) =>
        Effect.gen(function* () {
          const stale = error.activeRun;
          const rows = yield* processes.listForSession(input.sessionId);
          const carriers = rows.filter((process) => process.sealantRunId === stale.sealantRunId);
          if (carriers.some(isLiveProcess)) return yield* runActiveRefusal(stale);
          const settledWithSession = yield* settleRunsOfSettled(input.sessionId);
          if (settledWithSession === null) {
            const carrier = currentAgentProcess(carriers);
            if (carrier === null) return yield* runActiveRefusal(stale);
            yield* sessionRuns.settle(
              stale.sealantRunId,
              agentProcessOutcome(carrier) ?? "failed",
              carrier.exitCode === null
                ? RUN_SUPERSEDED_SUMMARY
                : `exited with code ${carrier.exitCode}`,
            );
          }
          yield* Effect.logWarning(
            "session engine: a run left open settled before the next run of its session",
          ).pipe(
            Effect.annotateLogs({
              sessionId: input.sessionId,
              staleRunId: stale.sealantRunId,
              sealantRunId: input.sealantRunId,
            }),
          );
          return yield* sessionRuns
            .create(input)
            .pipe(
              Effect.catchTag("SessionRunActiveError", (again) =>
                runActiveRefusal(again.activeRun),
              ),
            );
        }),
      ),
    );
  });

  const setupRunner = yield* makeSetupRunner;

  // A workspace's git transport signs with its owner's key, so by default it only reaches the
  // project's own remote (docs/adr/0003, "Multi mode gate"). An operator may turn that off on
  // a machine they alone use, for mirrors and forks.
  const bindTransportToOrigin = yield* Config.Boolean("MEND_GIT_TRANSPORT_BIND_ORIGIN").pipe(
    Config.withDefault(true),
    Effect.orElseSucceed(() => true),
  );

  /**
   * Serve the sockets of the scope a running executor mounts, as sealant reports it: `normal`
   * binds `capture.sock` and `session.sock`, `recover` `capture.sock` alone (a recovery boot
   * dials nothing else). Only a scope Mend named (`mend-…`); one it cannot read is left as it
   * is, and the executor keeps whatever it had.
   */
  const bindExecutorScope = (
    workspace: WorkspaceRef,
    /** `reported`: `recover` for an executor sealant keeps for recovery, else `normal`. */
    mode: "normal" | "recover" | "reported",
  ) =>
    launchSockets === null
      ? Effect.void
      : sealant.executorScope(workspace.id).pipe(
          Effect.flatMap((reported) =>
            reported === null || !reported.controlScope.startsWith("mend-")
              ? Effect.void
              : launchSockets
                  .bind({
                    scope: reported.controlScope,
                    launchId: reported.launchId,
                    mode: mode === "reported" ? (reported.retained ? "recover" : "normal") : mode,
                  })
                  .pipe(Effect.asVoid),
          ),
          Effect.catch((error) =>
            Effect.logWarning(
              `session engine: the executor's sockets could not be served · ${error.message}`,
            ).pipe(Effect.annotateLogs({ workspaceId: workspace.id, mode })),
          ),
        );

  /** Close a Mend-named scope's sockets once its executor is gone. */
  const unbindExecutorScope = (workspace: WorkspaceRef) =>
    launchSockets === null
      ? Effect.void
      : sealant.executorScope(workspace.id).pipe(
          Effect.flatMap((reported) =>
            reported === null || !reported.controlScope.startsWith("mend-")
              ? Effect.void
              : launchSockets.unbind(reported.controlScope),
          ),
          Effect.ignore({
            log: "Debug",
            message: "session engine: the executor's launch socket was not unbound",
          }),
        );

  /**
   * The hosts a Restricted workspace reaches without its policy listing them, shown beside
   * the policy (§7.1): the session's model provider (every provider for a standby, which any
   * harness may claim), Doppler when its person uses it for the project, and the hosts of the
   * person's MCP servers.
   */
  const restrictedAutoHosts = (input: {
    readonly projectId: ProjectId;
    readonly ownerUserId: string | null;
    readonly harness: string | null;
  }) =>
    Effect.gen(function* () {
      const hosts = new Set<string>(
        input.harness === null ? allProviderHosts() : providerHostsFor(input.harness),
      );
      if (input.ownerUserId !== null) {
        const mappings = yield* doppler
          .mappings(input.ownerUserId)
          .pipe(Effect.orElseSucceed(() => []));
        if (mappings.some((mapping) => mapping.projectId === input.projectId)) {
          hosts.add(DOPPLER_HOST);
        }
        const servers = yield* mcpServers
          .list(input.ownerUserId)
          .pipe(Effect.orElseSucceed(() => []));
        for (const server of servers) {
          if (!server.enabled || server.transport._tag === "stdio") continue;
          const host = mcpServerHost(server.transport.url);
          if (host !== null) hosts.add(host);
        }
      }
      return [...hosts].toSorted();
    });

  /** Open bridge-op attributions, ended when the transport closes. */
  const bridgeContexts = new Map<string, () => void>();

  const layoutSteps = makeHarnessLayoutSteps({
    flag: harnessLayoutConfig.flag,
    ...(harnessLayoutConfig.loginReleaseGrace === undefined
      ? {}
      : { loginReleaseGrace: harnessLayoutConfig.loginReleaseGrace }),
    repo: harnessLayouts,
    platform: personPlatform,
    organizations,
    sealant: yield* SealantClient,
    harnessHome: HARNESS_HOME_MOUNT_PATH,
    origin: mendOrigin,
    fork: (effect) => effect.pipe(forkSealantBackground(scope), Effect.asVoid),
    anyRecorded: yield* harnessLayouts.anyRecorded(),
    identityTicket: (input) => mintIdentityTicket(input),
    discardTicket: (ticket) => discardPickup(ticket),
    revokePersonToken: (launchId, accountId, issuedBefore) =>
      channelTokens.revokePerson(launchId, accountId, issuedBefore),
    writeTokenTicket: (input) => mintWriteTokenTicket(input),
    endWriteToken: (ticket) => endWriteToken(ticket),
    selectedOnly: (accountId) =>
      agentLogins.forUser(accountId).pipe(Effect.map((setting) => setting.selectedOnly)),
  });

  // A shared conversation's home and its restart path (docs/adr/0016, decision 6): reached
  // only for a protocol Claude or Codex session in a person-layout executor.
  const conversationSteps = makeConversationSteps({
    platform: personPlatform,
    sealant: yield* SealantClient,
    places: { harnessHome: HARNESS_HOME_MOUNT_PATH },
  });

  // Service lifecycle calls are rare and may span platform I/O. One engine-local permit keeps
  // Stop, Restart, Run, and watcher cleanup ordered without holding a database transaction
  // across that I/O; compare-and-set persistence below protects stale cleanup after crashes.
  const serviceLifecycle = Semaphore.makeUnsafe(1);

  const withServiceLifecycle = Semaphore.withPermit(serviceLifecycle);

  const previewOfServiceAllocatingFirst = Effect.fnUntraced(function* (serviceId: ServiceId) {
    const service = yield* services.byId(serviceId);
    const session =
      service === null
        ? null
        : yield* sessions
            .byId(service.sessionId)
            .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    if (session !== null) {
      yield* previews
        .ensureForWorktree(session.worktreeId)
        .pipe(Effect.catchTag("WorktreeNotFoundError", () => Effect.void));
    }
    return yield* previews.previewsOfService(serviceId);
  });

  const recordStop = Effect.fn("SessionEngine.recordStop")(function* (
    serviceId: ServiceId,
    cause: ServiceStopCause,
  ) {
    const person = previewControlDecider(cause);
    if (person === null) return;
    const ids = yield* previewOfServiceAllocatingFirst(serviceId);
    yield* Effect.forEach(
      ids,
      (previewId) =>
        previews.changeControl(previewId, {
          _tag: "Stop",
          by: person,
          at: new Date(clock.currentTimeMillisUnsafe()),
        }),
      { discard: true },
    );
  });

  const clearStop = Effect.fnUntraced(function* (serviceId: ServiceId, cause: AcceptedStart) {
    if (cause.kind !== "person") return;
    const ids = yield* previews.previewsOfService(serviceId);
    yield* Effect.forEach(
      ids,
      (previewId) => previews.changeControl(previewId, { _tag: "Start", seq: cause.seq }),
      { discard: true },
    );
  });

  const readServiceView = Effect.fnUntraced(function* (serviceId: ServiceId) {
    const service = yield* services.byId(serviceId);
    if (service === null) return yield* Effect.die(new Error(`Service ${serviceId} disappeared`));
    const attempts = yield* processes.listForService(service.id);
    const currentForward =
      service.currentForwardId === null
        ? null
        : yield* serviceForwards.byId(service.currentForwardId);
    const previousForward =
      currentForward === null || currentForward.supersedesForwardId === null
        ? null
        : yield* serviceForwards.byId(currentForward.supersedesForwardId);
    const latestObservation = yield* serviceObservations.latestForService(service.id);
    const session = yield* sessions.byId(service.sessionId).pipe(Effect.orDie);
    return new ServiceView({
      service,
      attempts,
      currentForward,
      previousForward,
      latestObservation,
      workspaceExpiresAt: session.workspaceExpiresAt,
      workspaceTtlRenewedAt: session.workspaceTtlRenewedAt,
      workspaceTtlRenewalFailedAt: session.workspaceTtlRenewalFailedAt,
      workspaceTtlRenewalError: session.workspaceTtlRenewalError,
      endpoints: resolveServiceEndpoints(service, currentForward),
      previousEndpoints: resolveServiceEndpoints(service, previousForward),
    });
  });

  /**
   * Capture mode's one writer of a worktree's checkpoint rows: a per-worktree permit in this
   * process (the engine is the only process that allocates ordinals). The advisory lock the
   * co-located store takes is bypassed here — transaction-mode pooling drops it (ADR-0002) —
   * and without a permit a run-end `turn-boundary` checkpoint and a user mark both read
   * `count = N`, both derive on the runner, and the second insert hits the unique
   * `(worktree_id, ordinal)` index (observed: the packaged acceptance's user mark answered
   * 500). A worktree's permit is dropped once nothing holds or waits for it (`keyed-locks.ts`).
   */
  const checkpointWriters = yield* makeKeyedLocks<WorktreeId>();

  const withCheckpointWriter = <A, E, R>(
    worktreeId: WorktreeId,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> => checkpointWriters.withLock(worktreeId)(effect);

  /**
   * Snapshot the WORKTREE's chain: the per-worktree advisory lock serializes
   * concurrent writers (two live sessions settling at once) around the
   * read-count/snapshot/insert critical section — it also keeps the two
   * `git add -A` passes over the shared directory from interleaving. In
   * capture mode the writer permit above takes the lock's place. Either way
   * the unique `(worktree_id, ordinal)` index is the backstop, and a taken
   * ordinal is answered, never a defect: the same snapshot already recorded
   * is returned as it stands; a different one re-reads the chain and takes
   * the next ordinal, once.
   */
  const takeWorktreeSnapshotBody = Effect.fn("SessionEngine.takeWorktreeSnapshot")(function* (
    worktree: Worktree,
    trigger: CheckpointTrigger,
    sessionId: SessionId | null,
    cursor: { readonly sealantRunId: SealantRunId | null; readonly sequence: bigint },
    /**
     * A landing's checkpoint: refused (`CapturesBehindError`) unless the flush caught the
     * registered head up with the executor, or it is known nothing more is held.
     */
    requireCaughtUp: boolean,
    /**
     * What the drain's own final flush observed of the executor, when the checkpoint was put
     * off until it (`deferToFinal`): no flush is asked for, that one stands for it.
     */
    observedByDrain?: CaptureFlushObservation,
    /** A conversation turn's end: the checkpoint names the turn, and says what it can't confirm. */
    turnEnd?: TurnEnd,
  ) {
    const attempt = (
      retry: boolean,
    ): Effect.Effect<
      {
        readonly checkpoint: Checkpoint;
        readonly captureId: string | null;
        readonly gitHead: import("@mend/domain").Sha | null;
      },
      SessionRepositoryError | CapturesBehindError
    > =>
      Effect.gen(function* () {
        const previous = yield* checkpoints.latestForWorktree(worktree.id);
        const ordinal = yield* checkpoints.countForWorktree(worktree.id);
        // Capture mode: the lease holder flushes first, so the head this checkpoint is
        // observed from is the disk as of now. A flush that does not complete costs nothing
        // but the wait for a capture to land — except for a landing, which needs the disk.
        const { observed, source } =
          observedByDrain === undefined
            ? sourcedOf(
                yield* flushLeaseHolder(
                  worktree.id,
                  `checkpoint · ${trigger}`,
                  requireCaughtUp || turnEnd?.barrier === true ? "barrier" : "checkpoint",
                ),
              )
            : { observed: observedByDrain, source: null };
        if (requireCaughtUp && observed === "incomplete") {
          return yield* new CapturesBehindError({
            worktreeId: worktree.id,
            attempts: 1,
            stopping: false,
          });
        }
        const flushed = observed === "flushed";
        const snapshot = yield* sessionRepo.checkpoint({
          projectId: worktree.projectId,
          scope: worktree.id,
          worktreeName: worktree.directory,
          index: ordinal,
          parent: previous?.sha ?? null,
          flushed,
        });
        const captureId = snapshot.captureId ?? null;
        // A turn's checkpoint says what Mend can't confirm (SLNT-1263): the capture did not
        // catch up with the disk, or the next turn was sent before the snapshot (read after
        // it, so a turn sent while it was taken counts too).
        const unconfirmed: CheckpointUnconfirmed | null =
          turnEnd === undefined
            ? null
            : observed === "incomplete"
              ? "capture-behind"
              : (yield* turnEnd.nextSent)
                ? "next-turn-started"
                : null;
        const checkpoint = yield* checkpoints
          .create({
            worktreeId: worktree.id,
            sessionId,
            ordinal,
            ref: snapshot.ref,
            sha: snapshot.sha,
            sealantRunId: cursor.sealantRunId,
            seq: cursor.sequence,
            trigger,
            captureId,
            source,
            turnId: turnEnd?.turnId ?? null,
            unconfirmed,
          })
          .pipe(
            Effect.catchTag("CheckpointOrdinalTakenError", (taken) =>
              Effect.gen(function* () {
                const annotations = {
                  worktreeId: worktree.id,
                  ordinal,
                  trigger,
                  existingTrigger: taken.existing.trigger,
                  existingSha: taken.existing.sha,
                  sha: snapshot.sha,
                };
                if (taken.existing.sha === snapshot.sha) {
                  yield* Effect.logInfo(
                    "session engine: checkpoint ordinal taken · same snapshot · observed",
                  ).pipe(Effect.annotateLogs(annotations));
                  return taken.existing;
                }
                if (!retry) {
                  return yield* Effect.die(
                    new Error(
                      `checkpoint ordinal ${ordinal} of worktree ${worktree.id} was taken twice underneath the writer`,
                    ),
                  );
                }
                yield* Effect.logWarning(
                  "session engine: checkpoint ordinal taken · re-reading the chain",
                ).pipe(Effect.annotateLogs(annotations));
                return (yield* attempt(false)).checkpoint;
              }),
            ),
          );
        return { checkpoint, captureId, gitHead: snapshot.gitHead ?? null };
      });
    return yield* capture === null
      ? checkpoints.withWorktreeLock(worktree.id, attempt(true))
      : withCheckpointWriter(worktree.id, attempt(true));
  });

  /** A snapshot for a session runs admitted; a refused admission stays typed here. */
  const takeWorktreeSnapshotOrRefused = (
    ...args: Parameters<typeof takeWorktreeSnapshotBody>
  ): Effect.Effect<
    Effect.Success<ReturnType<typeof takeWorktreeSnapshotBody>>,
    Effect.Error<ReturnType<typeof takeWorktreeSnapshotBody>> | AdmissionRefusal
  > => {
    const sessionId = args[2];
    const snapshot = takeWorktreeSnapshotBody(...args);
    return sessionId === null
      ? snapshot
      : whileAdmittedOrRefused(removalFences, sessionId, snapshot);
  };

  const takeWorktreeSnapshot: typeof takeWorktreeSnapshotBody = (...args) =>
    dieOnAdmissionRefusal(takeWorktreeSnapshotOrRefused(...args));

  const takeWorktreeCheckpointOrRefused = (
    worktree: Worktree,
    trigger: CheckpointTrigger,
    sessionId: SessionId | null,
    cursor: { readonly sealantRunId: SealantRunId | null; readonly sequence: bigint },
    observed?: CaptureFlushObservation,
    turnEnd?: TurnEnd,
  ): Effect.Effect<Checkpoint, SessionRepositoryError | AdmissionRefusal> =>
    takeWorktreeSnapshotOrRefused(
      worktree,
      trigger,
      sessionId,
      cursor,
      false,
      observed,
      turnEnd,
    ).pipe(
      Effect.map((taken) => taken.checkpoint),
      // Only a landing's snapshot requires the captures caught up.
      Effect.catchTag("CapturesBehindError", (error) => Effect.die(error)),
    );

  const takeWorktreeCheckpoint = (
    ...args: Parameters<typeof takeWorktreeCheckpointOrRefused>
  ): Effect.Effect<Checkpoint, SessionRepositoryError> =>
    dieOnAdmissionRefusal(takeWorktreeCheckpointOrRefused(...args));

  const takeCheckpointOrRefused = Effect.fn("SessionEngine.takeCheckpoint")(function* (
    session: Session,
    trigger: CheckpointTrigger,
    cursor: { readonly sealantRunId: SealantRunId | null; readonly sequence: bigint },
    observed?: CaptureFlushObservation,
    turnEnd?: TurnEnd,
  ) {
    // The FK guarantees the row; a miss here is corruption, not a condition.
    const worktree = yield* worktreesRepo.byId(session.worktreeId).pipe(Effect.orDie);
    return yield* takeWorktreeCheckpointOrRefused(
      worktree,
      trigger,
      session.id,
      cursor,
      observed,
      turnEnd,
    );
  });

  const takeCheckpoint = (...args: Parameters<typeof takeCheckpointOrRefused>) =>
    dieOnAdmissionRefusal(takeCheckpointOrRefused(...args));

  /**
   * A checkpoint that cannot be taken is a gap, carried as content — never a crash. That
   * includes one whose admission a removal's mark or a rollback's fence refuses: the session is no longer live at an agent's end, so a removal
   * that marks its worktree or project right then refuses the end's checkpoint. Whatever asked
   * for it goes on; at an agent's end, that is the harvest and the sweep that ends the
   * workspace, which nothing would come back to do (SLNT-1243).
   */
  const tryCheckpoint = (
    session: Session,
    trigger: CheckpointTrigger,
    cursor: { readonly sealantRunId: SealantRunId | null; readonly sequence: bigint },
    observed?: CaptureFlushObservation,
    turnEnd?: TurnEnd,
  ) =>
    takeCheckpointOrRefused(session, trigger, cursor, observed, turnEnd).pipe(
      Effect.catchTags({
        RemovalFencedError: (refusal) => checkpointRefused(session, trigger, refusal),
        HistoryAdmissionRefusedError: (refusal) => checkpointRefused(session, trigger, refusal),
      }),
      Effect.catch((error) =>
        Effect.logWarning("session engine: checkpoint failed").pipe(
          Effect.annotateLogs({ sessionId: session.id, trigger, error: String(error) }),
          Effect.as(null),
        ),
      ),
    );

  const refreshChangeHead = Effect.fnUntraced(function* (session: Session) {
    const change = yield* changes.byWorktree(session.worktreeId);
    if (change === null) return;
    const latest = yield* checkpoints.latestForWorktree(session.worktreeId);
    if (latest === null) return;
    // The refresh stamps this session as the change's last contributor.
    yield* changes.refreshHead(change.id, latest.sha, session.id);
    // How many files the change has, kept beside the head so the inbox can tell a session
    // that changed nothing from one with work to review without reading the worktree
    // (SLNT-1113). Counted off the caller's path: a Stop or a turn never waits on it, and a
    // count that lands after a newer refresh is refused by the head it was counted at.
    yield* worktreeReads.changedFiles(change.projectId, change.worktreeId, change.baseSha).pipe(
      Effect.flatMap((files) => changes.recordFileCount(change.id, latest.sha, files.value.length)),
      Effect.catch((error) =>
        Effect.logWarning("session engine: change files not counted").pipe(
          Effect.annotateLogs({ changeId: change.id, error: String(error) }),
        ),
      ),
      logFailureByName("session engine: change files not counted", { changeId: change.id }),
      Effect.forkIn(scope),
    );
  });

  /**
   * The agent process of this run drew its first output at `occurredAt`: stamp its row once,
   * and take the starting words off the session line (`agentStartingWords`). Best-effort: a
   * failed write leaves the words for the next start or the process's end to clear.
   */
  const noteFirstOutput = (
    sessionId: SessionId,
    sealantRunId: SealantRunId,
    occurredAt: string,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const agentProcess = yield* agentProcessForRun(sessionId, sealantRunId);
      if (agentProcess === null || agentProcess.firstOutputAt !== null) return;
      const observed = new Date(occurredAt);
      const at = Number.isNaN(observed.getTime())
        ? new Date(clock.currentTimeMillisUnsafe())
        : observed;
      const stamped = yield* processes.markFirstOutput(agentProcess.id, at);
      if (stamped) yield* clearAgentStartingWords(sessionId);
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("session engine: first output not recorded").pipe(
          Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) }),
        ),
      ),
    );

  /** The agent process whose record is this run, if the launch recorded one. */
  const agentProcessForRun = Effect.fnUntraced(function* (
    sessionId: SessionId,
    sealantRunId: SealantRunId,
  ) {
    const rows = yield* processes.listForSession(sessionId);
    return (
      rows.find(
        (process) => isAgentProcessKind(process.kind) && process.sealantRunId === sealantRunId,
      ) ?? null
    );
  });

  /**
   * The credential env for freshening a session's base at provision — BEST-EFFORT by
   * design: provisioning must survive a disconnected bridge or a broken key the way it
   * survives an unreachable remote (the fetch itself is already best-effort). The deferred
   * provider checks the actual named origin; a refusal skips network work while the Store
   * keeps local base resolution available. A legacy unidentified owner has no operator role.
   */
  const provisionRemoteEnv = Effect.fnUntraced(function* (
    project: Project,
    ownerUserId: string | null,
  ) {
    return yield* preparedRemoteEnvironment({
      policy: sourcePolicy,
      source: project.originUrl,
      actor: {
        isOperator: ownerUserId !== null && (yield* instanceRoles.isOperator(ownerUserId)),
      },
      mode: project.gitAuthMode,
      userId: ownerUserId,
    }).pipe(
      Effect.provideService(MendKeys, mendKeys),
      Effect.provideService(AgentBridge, agentBridge),
    );
  });

  /**
   * The create half of `ensureWorktreeIn`, never a join: a name already taken fails at the
   * worktrees table's unique name (or at the branch ref before it), so a caller that must not
   * join an existing worktree (a repository in a session, docs/adr/0011) cannot be handed one
   * made between its check and its create.
   */
  const createWorktreeIn = Effect.fn("SessionEngine.createWorktreeIn")(function* (
    project: Project,
    input: { readonly name: string | null; readonly start: WorktreeStart },
    ownerUserId: string | null,
  ) {
    const remoteEnv =
      input.start.kind === "local" ? null : yield* provisionRemoteEnv(project, ownerUserId);
    const worktreeId =
      input.start.kind === "local" ? input.start.worktreeId : WorktreeId.make(crypto.randomUUID());
    const identity =
      input.start.kind === "local"
        ? { id: worktreeId, directory: `local-${worktreeId}`, branch: project.defaultBranch }
        : worktreeIdentityFor(worktreeId, input.name);
    const created = yield* sessionRepo.createWorktree(project.id, identity, input.start, remoteEnv);
    const row = yield* worktreesRepo
      .create({
        id: worktreeId,
        projectId: project.id,
        name: input.name ?? identity.directory,
        directory: identity.directory,
        branch: created.branch,
        baseSha: created.baseSha,
        baseRef: created.baseRef,
        handoff: created.handoff,
        sessionRuntime: yield* newWorktreeRuntime(project.organizationId),
      })
      .pipe(
        Effect.catchTag(
          "WorktreeKeyTakenError",
          (error): Effect.Effect<never, WorktreeNameTakenError | HandoffReplayedError> =>
            error.key === "name"
              ? Effect.fail(
                  new WorktreeNameTakenError({
                    branch: created.branch,
                    message: `A worktree named "${input.name ?? identity.directory}" was made in this project meanwhile. Choose another name.`,
                  }),
                )
              : Effect.fail(
                  new HandoffReplayedError({
                    message: "This handoff already has its worktree in this project.",
                  }),
                ),
        ),
      );
    yield* completeWorktreeCreation(project, row);
    return row;
  });

  /**
   * The rest of a worktree's creation once its row exists: capture 0 and the ordinal-0
   * checkpoint, then the change row. Each step does only what is missing, so every path that
   * hands a worktree to a session runs it, and a creation that died after its row is finished
   * by whichever session comes next. A worktree with a checkpoint finished its creation: one
   * made before captures has no chain, and its next launch attaches it (`ensureCaptureZero`),
   * as it always has. One caller at a time per worktree, as checkpoints are written: a creator
   * and a session joining its worktree meanwhile both run it, and the second finds it done.
   */
  const creationWriters = yield* makeKeyedLocks<WorktreeId>();

  const completeWorktreeCreation = (project: Project, row: Worktree) =>
    creationWriters.withLock(row.id)(finishWorktreeCreation(project, row));

  const finishWorktreeCreation = Effect.fnUntraced(function* (project: Project, row: Worktree) {
    if ((yield* checkpoints.countForWorktree(row.id)) === 0) {
      if (sessionRepo.attachWorktree !== undefined) {
        yield* sessionRepo.attachWorktree(project.id, row.id);
      }
      yield* takeWorktreeCheckpoint(row, "session-start", null, {
        sealantRunId: null,
        sequence: 0n,
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("session engine: worktree-start checkpoint failed").pipe(
            Effect.annotateLogs({ worktreeId: row.id, error: String(error) }),
            Effect.as(null),
          ),
        ),
      );
    }
    if ((yield* changes.byWorktree(row.id)) === null) {
      yield* changes.ensureForWorktree(project.id, row.id, row.branch, row.baseSha);
    }
  });

  // ─── the harness session store (automatic; see harness-state.ts) ──────

  /**
   * Pull ONE agent process's raw native harness state out of the still-warm workspace into
   * the central store, plus the primary transcript and the provider session id a native
   * resume needs. Harness state is per agent process: each capture lands in that process's
   * own directory, and the session-level "latest" view (`harnessStateFor`) reads the newest.
   * Runs when the process ends; must never break that path (callers go through
   * `tryHarvest`).
   */
  const harvestHarnessState = Effect.fn("SessionEngine.harvestHarnessState")(function* (
    agentProcess: SessionProcess,
    /** The one provider session to save, and no other: read from the home, not by recency. */
    conversation: string | null = null,
  ) {
    const harness = agentProcess.harness;
    const shape = harness === null ? undefined : HARNESS_STATE[harness];
    if (harness === null || shape === undefined) return;
    const sessionId = agentProcess.sessionId;
    const session = yield* sessions.byId(sessionId);
    const project = yield* projects.byId(session.projectId);
    const stateDir = processStatePathOf(project.storePath, session.id, agentProcess.id);
    if (capture !== null) {
      // A missing head is an unavailable observation, not evidence that the head has no
      // transcript. Keep it distinct from a successful listing with no matching file.
      const chain = yield* capture.repo.headOf(session.worktreeId);
      if (chain === null || chain.head === null) {
        return yield* new HarnessStateIOError({
          sessionId,
          operation: "read-transcript",
          path: session.worktreeId,
          message: `Could not read a capture head for session ${sessionId}.`,
          cause: null,
        });
      }
      // The `exec tar | base64` archive path is retired in capture mode: the harness home is
      // the workspace class of the head capture, and it is read there, streamed.
      const located = yield* inOneReadPass(harvestFromCapture(session, agentProcess, conversation));
      if (located === null) {
        return yield* new HarnessStateCommandError({
          sessionId,
          harness,
          operation: "capture-archive",
          exitCode: 3,
          stderr: "",
          message: `No ${harness} transcript in the head capture for session ${sessionId}.`,
        });
      }
      return;
    }
    const own =
      conversation === null
        ? null
        : yield* readLiveTranscript(
            harnessHomePathOf(project.storePath, session.id),
            harness,
            sessionId,
            conversation,
          );
    if (conversation !== null && own?.byKnownId !== true) {
      return yield* new HarnessStateCommandError({
        sessionId,
        harness,
        operation: "identify-session",
        exitCode: 0,
        stderr: "",
        message: `The ${harness} home holds no conversation ${conversation} for session ${sessionId}.`,
      });
    }
    const workspace = yield* sealant
      .workspaceStatus(agentProcess.sealantWorkspaceId)
      .pipe(Effect.as<WorkspaceRef>({ id: agentProcess.sealantWorkspaceId }));

    yield* Effect.tryPromise({
      try: () => fs.mkdir(stateDir, { recursive: true }),
      catch: (cause) =>
        new HarnessStateIOError({
          sessionId,
          operation: "write-archive",
          path: stateDir,
          message: `Could not create the harness-state directory for session ${sessionId}.`,
          cause,
        }),
    });
    // The manifest is the commit marker. Clear it before capture begins so
    // a failed new harvest can never masquerade as the current state by
    // leaving the previous run's provider session id in place.
    const manifestPath = path.join(stateDir, "manifest.json");
    yield* Effect.tryPromise({
      try: () => fs.rm(manifestPath, { force: true }),
      catch: (cause) =>
        new HarnessStateIOError({
          sessionId,
          operation: "clear-manifest",
          path: manifestPath,
          message: `Could not prepare saved harness state for session ${sessionId}.`,
          cause,
        }),
    });

    // From where the state physically is, through the relocation's own links only and never
    // another (`harvestHarnessStateScript`): a link an agent left under the harness home at
    // `~/.aws/credentials` is archived as a link, not as the secret file it points at
    // (docs/adr/0010; Astra review 2026-10-03).
    const pack = yield* sealant.exec(workspace.id, [
      "sh",
      "-c",
      harvestHarnessStateScript(shape.paths),
    ]);
    if (pack.exitCode !== 0 || pack.stdout.trim() === "") {
      return yield* new HarnessStateCommandError({
        sessionId,
        harness: harness,
        operation: "capture-archive",
        exitCode: pack.exitCode,
        stderr: pack.stderr,
        message: `Could not capture ${harness} state for session ${sessionId}.`,
      });
    }
    const archivePath = path.join(stateDir, "harness-state.tar.gz");
    yield* Effect.tryPromise({
      try: () => fs.writeFile(archivePath, Buffer.from(pack.stdout.trim(), "base64")),
      catch: (cause) =>
        new HarnessStateIOError({
          sessionId,
          operation: "write-archive",
          path: archivePath,
          message: `Could not save ${harness} state for session ${sessionId}.`,
          cause,
        }),
    });

    if (shape.liveTranscript === null && shape.stateFile !== undefined) {
      // No transcript file (opencode): the conversation this process held is read out of the
      // database in the durable home the workspace mounts, and the manifest names it. None
      // that can be told is no saved state: a resume is refused rather than open a guess.
      const listed = yield* readOpencodeHome(harnessHomePathOf(project.storePath, session.id));
      const held =
        listed === null ? null : yield* opencodeConversationFor(session, agentProcess, listed);
      if (held === null) {
        return yield* new HarnessStateCommandError({
          sessionId,
          harness,
          operation: "identify-session",
          exitCode: 0,
          stderr: "",
          message: `No ${harness} conversation in the harness home is session ${sessionId}'s.`,
        });
      }
      yield* commitConversationState(session, project, agentProcess, held);
      return;
    }

    const transcript =
      own !== null
        ? { providerSessionId: own.providerSessionId, native: own.text }
        : yield* Effect.gen(function* () {
            const located = yield* sealant.exec(workspace.id, ["sh", "-c", shape.latestTranscript]);
            const transcriptFile = located.stdout.trim().split("\n")[0] ?? "";
            if (
              (harness === "claude" || harness === "codex") &&
              (located.exitCode !== 0 || transcriptFile === "")
            ) {
              return yield* new HarnessStateCommandError({
                sessionId,
                harness: harness,
                operation: "locate-transcript",
                exitCode: located.exitCode,
                stderr: located.stderr,
                message: `Captured ${harness} state but could not locate its transcript for session ${sessionId}.`,
              });
            }
            if (located.exitCode !== 0 || transcriptFile === "") return null;
            const providerSessionId = shape.providerSessionId(transcriptFile);
            if ((harness === "claude" || harness === "codex") && providerSessionId === null) {
              return yield* new HarnessStateCommandError({
                sessionId,
                harness: harness,
                operation: "identify-session",
                exitCode: 0,
                stderr: "",
                message: `Could not identify the native ${harness} session in ${transcriptFile}.`,
              });
            }
            // Never through a symlink, the file or a directory on the way: a link named like a
            // transcript, or a linked directory holding one, could lead to anything in the home,
            // a secret file included (docs/adr/0010).
            const read = yield* sealant.exec(workspace.id, [
              "sh",
              "-c",
              readHarnessFileScript(),
              "mend-read",
              transcriptFile,
            ]);
            if (read.exitCode !== 0 || read.stdout === "") {
              return yield* new HarnessStateCommandError({
                sessionId,
                harness: harness,
                operation: "read-transcript",
                exitCode: read.exitCode,
                stderr: read.stderr,
                message: `Could not read the ${harness} transcript for session ${sessionId}.`,
              });
            }
            return { providerSessionId, native: read.stdout };
          });
    const providerSessionId = transcript?.providerSessionId ?? null;
    if (transcript !== null) {
      const native = transcript.native;
      const transcriptPath = path.join(stateDir, "transcript.native");
      yield* Effect.tryPromise({
        try: () => fs.writeFile(transcriptPath, native),
        catch: (cause) =>
          new HarnessStateIOError({
            sessionId,
            operation: "write-transcript",
            path: transcriptPath,
            message: `Could not save the ${harness} transcript for session ${sessionId}.`,
            cause,
          }),
      });
      // A protocol process's whole transcript is already durably projected
      // (the live adapter saw every entry) — advance the ingest cursor so
      // a later cross-mode pickup backfills only genuinely PTY-era turns.
      if (agentProcess.kind === "agent-protocol" && providerSessionId !== null) {
        const endCursor = cursorAtEndOf(harness, providerSessionId, native);
        if (endCursor !== null) {
          yield* sessions.setNativeIngestCursor(sessionId, endCursor);
        }
      }
      // The harness-agnostic record IS the durable artifact; native
      // files are views. Adapters re-emit any supported harness from it.
      const canonical = ingestNativeSession(harness, native, "/workspace/repo");
      if (canonical !== null) {
        const canonicalPath = path.join(stateDir, "session.canonical.json");
        yield* Effect.tryPromise({
          try: () => fs.writeFile(canonicalPath, JSON.stringify(canonical, null, 2)),
          catch: (cause) =>
            new HarnessStateIOError({
              sessionId,
              operation: "write-canonical",
              path: canonicalPath,
              message: `Could not save the canonical transcript for session ${sessionId}.`,
              cause,
            }),
        });
      }
    }

    const manifest: HarnessStateManifest = {
      harness: harness,
      providerSessionId,
      capturedAt: new Date(clock.currentTimeMillisUnsafe()).toISOString(),
    };
    yield* Effect.tryPromise({
      try: () => fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2)),
      catch: (cause) =>
        new HarnessStateIOError({
          sessionId,
          operation: "write-manifest",
          path: manifestPath,
          message: `Could not commit saved harness state for session ${sessionId}.`,
          cause,
        }),
    });
    if (providerSessionId !== null) {
      yield* processes.setProviderSessionId(agentProcess.id, providerSessionId);
      // The session-level mirror: what "the session's provider id" means is the latest
      // agent process's.
      yield* sessions.setProviderSessionId(session.id, providerSessionId);
    }
  });

  /**
   * Commit a capture from the session's durable harness home — the crash path. The
   * workspace died before the exec harvest could reach it, but the mounted harness home
   * kept everything the harness wrote. Reads the store directly and writes the same
   * capture the exec harvest would (transcript, canonical, manifest) into the newest
   * matching agent process's directory. No `harness-state.tar.gz`: a session whose harness
   * home holds live state never restores from an archive. Null when nothing is
   * recoverable — an absent home, no transcript yet, a transcript-less harness.
   */
  /**
   * Capture mode's harvest (ADR-0002 "harvestFromHarnessHome"): the harness home rides the
   * workspace class of every capture under `harness/`; the newest transcript there is
   * streamed into the process's state dir — a 76 MB codex rollout is never buffered — and
   * the manifest commits it exactly as the co-located harvest does.
   */
  /**
   * The layout of the executor a session's process ran in: its launch's, else the worktree's
   * own, which a `person` worktree never leaves.
   */
  const executorLayoutOf = Effect.fnUntraced(function* (
    session: Session,
    workspaceId: SealantWorkspaceId | null,
  ) {
    const launchId = workspaceId === null ? null : yield* executorLaunchIdOf(session, workspaceId);
    const layout: HarnessLayout =
      launchId !== null
        ? yield* layoutSteps.layoutOfLaunch(launchId)
        : (yield* harnessLayouts.worktreeLayout(session.worktreeId)).layout === "person"
          ? "person"
          : "shared";
    return layout;
  });

  /**
   * Where a session's process read and wrote its conversation and memory in the worktree's
   * captures (docs/adr/0016, decision 12): by the layout of the executor it ran in, else the
   * worktree's own layout, which a `person` worktree never leaves. With the flag off and
   * nothing recorded, the shared home with no read at all. Null: its person is not known.
   */
  const conversationPlaceFor = Effect.fnUntraced(function* (
    session: Session,
    workspaceId: SealantWorkspaceId | null,
    harness: string,
  ) {
    const binding = yield* history.nativeBinding?.(session.id) ?? Effect.succeed(null);
    if (binding?.location === "holderHome") return SHARED_PLACE;
    if (binding !== null)
      return conversationPlaceOf({
        layout: "person",
        person: binding.ownerId,
        sharedConversation: {
          owner: binding.ownerId,
          sessionId: session.id,
          revisionKey: binding.key,
        },
        harness,
      });
    if (capture === null || !layoutSteps.personPossible()) return SHARED_PLACE;
    const layout = yield* executorLayoutOf(session, workspaceId);
    // A conversation moved into `C` (shared control, Delivery 17) is read there, whoever's
    // process ran it; else the owner's own saved directory.
    const shared =
      layout === "person" ? yield* harnessLayouts.sharedConversationOf(session.id) : null;
    return conversationPlaceOf({
      layout,
      person: session.ownerUserId,
      harness,
      sharedConversation: shared === null ? null : { owner: shared.owner, sessionId: session.id },
    });
  });

  /**
   * The provider session ids other sessions of the same person in the worktree are known to
   * hold: never this session's conversation, though they share the person's saved directory.
   */
  const conversationsOfOtherSessions = Effect.fnUntraced(function* (session: Session) {
    const others = (yield* sessions.listForWorktree(session.worktreeId)).filter(
      (member) => member.id !== session.id && member.ownerUserId === session.ownerUserId,
    );
    if (others.length === 0) return new Set<string>();
    const rows = yield* processes.listForSessions(others.map((member) => member.id));
    return new Set(
      rows.flatMap((row) => (row.providerSessionId === null ? [] : [row.providerSessionId])),
    );
  });

  /**
   * Every read of the head capture `self` makes shares one pass (`withCaptureReadPass`): the
   * section's dir packs, pack indexes and packs are fetched once, not once per file. A Codex
   * memory read-back of 33 small files fetched the same 64 MiB pack 33 times without it: 28 s
   * of a Stop on the box (2026-10-03).
   */
  const inOneReadPass = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    capture === null
      ? self
      : withCaptureReadPass(self).pipe(Effect.provideService(BlobStore, capture.blobs));

  /**
   * The opencode conversation `agent` held, out of the conversations its database lists
   * (`opencodeConversationOf`): the other opencode processes that open the same database are
   * what could have started one of them instead. Null when it cannot be told.
   */
  const opencodeConversationFor = Effect.fnUntraced(function* (
    session: Session,
    agent: SessionProcess,
    listed: ReadonlyArray<OpencodeConversation>,
    place: ConversationPlace = SHARED_PLACE,
  ) {
    const project = yield* projects.byId(session.projectId);
    // The processes that open the same database: in capture mode the harness home rides the
    // worktree's captures, so every session of the worktree, and in a person's saved
    // directory only that person's sessions there (docs/adr/0016); co-located, each session
    // has a home of its own (`harnessHomePathOf`), so only this session's.
    const sharing =
      capture === null
        ? [session]
        : (yield* sessions.listForWorktree(session.worktreeId)).filter(
            (member) => place.kind !== "person" || member.ownerUserId === place.person,
          );
    const rows = yield* processes.listForSessions(sharing.map((row) => row.id));
    const spanOf = (row: SessionProcess) =>
      readOpencodeLaunchSnapshot(processStatePathOf(project.storePath, row.sessionId, row.id)).pipe(
        Effect.map((atLaunch) => opencodeSpanOf(row, atLaunch)),
      );
    const others = yield* Effect.forEach(
      rows.filter(
        (row) => row.id !== agent.id && row.harness === "opencode" && isAgentProcessKind(row.kind),
      ),
      spanOf,
    );
    return opencodeConversationOf(
      listed,
      yield* spanOf(agent),
      others,
      clock.currentTimeMillisUnsafe(),
    );
  });

  /**
   * The conversations an opencode launch starts beside (`OpencodeAgentSpan.atLaunch`), read
   * before the harness starts from the database it is about to open. Co-located, that is the
   * session's durable home. In capture mode, a fresh executor opens what it materialised from
   * the head capture; a live one (a retained executor, or another session's it joins) holds
   * whatever it wrote since its last capture, so it is flushed first and the head read once it
   * has caught up with it. Null when that cannot be read, which leaves the launch's own
   * conversations unknown; none on a first launch, with no database yet.
   */
  const opencodeLaunchSnapshot = Effect.fn("SessionEngine.opencodeLaunchSnapshot")(function* (
    session: Session,
    storePath: string,
    liveExecutor: WorkspaceRef | null,
    /** Whose database the launch opens: a person's own in a person executor (docs/adr/0016). */
    place: ConversationPlace = SHARED_PLACE,
  ) {
    if (capture === null)
      return yield* snapshotOpencodeHome(harnessHomePathOf(storePath, session.id));
    if (liveExecutor !== null) {
      // Caught up means the snapshot the flush followed was taken and holds everything: not
      // only nothing pending, but no small snap failing, no quota refusal, no unreadable path.
      // An answer that does not report snapshot health (SDK 0.37.2) is taken on its queue.
      // One wait (`CHECKPOINT_FLUSH_TIMEOUT`), then no snapshot: the launch says so on its
      // session line (`OPENCODE_SNAPSHOT_MISSING`) rather than wait twice as long.
      const caughtUp = observeCaptureFlush(
        session,
        liveExecutor,
        "opencode launch snapshot",
        CHECKPOINT_FLUSH_TIMEOUT,
        "suspend",
      ).pipe(
        Effect.map((reading) => {
          if (reading === null) return false;
          const behind = captureBehindReason(reading);
          return behind === null || behind === CAPTURE_HEALTH_UNREPORTED;
        }),
      );
      if (!(yield* caughtUp)) return null;
    }
    const head = (yield* capture.repo.headOf(session.worktreeId))?.head ?? null;
    if (head === null) return [];
    const manifest = yield* capture.blobs
      .get(head.manifestKey)
      .pipe(Effect.flatMap((bytes) => decodeManifest(head.manifestKey, bytes)));
    const blobs = capture.blobs;
    const found = yield* withCaptureReadPass(
      Effect.gen(function* () {
        const files = yield* listCaptureFiles(manifest, "workspace", place.root);
        return yield* capturedOpencode(manifest, files, place);
      }),
    ).pipe(Effect.provideService(BlobStore, blobs));
    if (found.state === "absent") return [];
    if (found.state === "torn" || found.conversations === null) return null;
    return found.conversations.map((conversation) => conversation.id);
  });

  /**
   * Commit a transcript-less harness's state (opencode) for `agent`: the manifest naming the
   * conversation it held, which a resume opens by id, and the id on the process and session.
   */
  const commitConversationState = Effect.fn("SessionEngine.commitConversationState")(function* (
    session: Session,
    project: { readonly storePath: string },
    agent: SessionProcess,
    providerSessionId: string,
  ) {
    const harness = agent.harness ?? session.harness;
    const stateDir = processStatePathOf(project.storePath, session.id, agent.id);
    const manifestPath = path.join(stateDir, "manifest.json");
    const manifest: HarnessStateManifest = {
      harness,
      providerSessionId,
      capturedAt: new Date(clock.currentTimeMillisUnsafe()).toISOString(),
    };
    yield* Effect.tryPromise({
      try: async () => {
        await fs.mkdir(stateDir, { recursive: true });
        await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2));
      },
      catch: (cause) =>
        new HarnessStateIOError({
          sessionId: session.id,
          operation: "write-manifest",
          path: manifestPath,
          message: `Could not commit saved harness state for session ${session.id}.`,
          cause,
        }),
    });
    yield* processes.setProviderSessionId(agent.id, providerSessionId);
    yield* sessions.setProviderSessionId(session.id, providerSessionId);
    return { stateDir, manifest } satisfies LocatedHarnessState;
  });

  /**
   * One harvest of an agent at a time: a deferred harvest left running past its limit and a
   * recovery sweep's harvest of the same agent would each clear and rewrite the other's
   * manifest (Astra review, 2026-10-03).
   */
  const harvestFromCapture = (
    session: Session,
    agent: SessionProcess,
    onlyConversation: string | null = null,
  ) =>
    sessionScopes.withPermit(
      agent.sessionId,
      `harvest:${agent.id}`,
    )(harvestFromCaptureAlone(session, agent, onlyConversation));

  const capturedHomeOf = Effect.fnUntraced(function* (
    session: Session,
    agent: SessionProcess,
    captureId: string | null = null,
  ) {
    if (capture === null) return null;
    const harness = agent.harness ?? session.harness;
    const shape = HARNESS_STATE[harness];
    if (shape === undefined) return null;
    if (shape.liveTranscript === null && shape.stateFile === undefined) return null;
    const head =
      captureId === null
        ? ((yield* capture.repo.headOf(session.worktreeId))?.head ?? null)
        : yield* capture.repo.captureById(captureId);
    if (head === null) {
      return yield* new HarnessStateIOError({
        sessionId: session.id,
        operation: "read-transcript",
        path: session.worktreeId,
        message: `Could not read a capture head for session ${session.id}.`,
        cause: null,
      });
    }
    if (
      typeof head.sections === "object" &&
      head.sections !== null &&
      "workspace" in head.sections &&
      head.sections.workspace === "pending"
    ) {
      return yield* new HarnessStateIOError({
        sessionId: session.id,
        operation: "read-transcript",
        path: head.manifestKey,
        message: `The head capture workspace is pending for session ${session.id}.`,
        cause: null,
      });
    }
    const blobs = capture.blobs;
    const manifest = yield* blobs.get(head.manifestKey).pipe(
      Effect.flatMap((bytes) => decodeManifest(head.manifestKey, bytes)),
      Effect.mapError(
        (cause) =>
          new HarnessStateIOError({
            sessionId: session.id,
            operation: "read-transcript",
            path: head.manifestKey,
            message: `Could not read the head capture for session ${session.id}.`,
            cause,
          }),
      ),
    );
    // Whose conversations to read (docs/adr/0016, decision 12): the shared home's, or the
    // saved directory of the person the process ran as, and never past it. An observed agent's
    // is where the observer found it: its person's own saved directory, never a shared
    // conversation's `C`, which holds the session's engine conversation, not theirs.
    const place =
      agent.kind === "agent-external" && agent.runsAs !== null
        ? personalPlaceOf(agent.runsAs)
        : yield* conversationPlaceFor(session, agent.sealantWorkspaceId, harness);
    if (place === null) return null;
    const files = yield* listCaptureFiles(manifest, "workspace", place.root).pipe(
      Effect.provideService(BlobStore, blobs),
      Effect.mapError(
        (cause) =>
          new HarnessStateIOError({
            sessionId: session.id,
            operation: "read-transcript",
            path: head.manifestKey,
            message: `Could not list the captured harness home for session ${session.id}.`,
            cause,
          }),
      ),
    );
    return { harness, shape, head, manifest, place, files };
  });

  type CapturedHome = NonNullable<Effect.Success<ReturnType<typeof capturedHomeOf>>>;

  const capturedTranscriptIn = Effect.fnUntraced(function* (
    session: Session,
    knownId: string | null,
    home: CapturedHome,
    pattern: RegExp,
    blobs: BlobStore["Service"],
  ) {
    const { shape, manifest, place, files } = home;
    const carriedAt = place.carried;
    const carried = parseCarriedTranscripts(
      carriedAt === null
        ? null
        : yield* readCaptureFileBytes(manifest, "workspace", carriedAt).pipe(
            Effect.provideService(BlobStore, blobs),
            Effect.map((bytes) => new TextDecoder().decode(bytes)),
            Effect.orElseSucceed(() => null),
          ),
    );
    const othersHold =
      place.kind === "person" ? yield* conversationsOfOtherSessions(session) : new Set<string>();
    const idOf = (file: (typeof files)[number]) =>
      shape.providerSessionId(relativeTo(place, file.path) ?? "");
    const own = files.filter((file) => {
      const relative = relativeTo(place, file.path);
      if (relative === null || file.entry.kind !== "file" || !pattern.test(relative)) {
        return false;
      }
      const id = shape.providerSessionId(relative);
      return id === null || (!carried.has(id) && (id === knownId || !othersHold.has(id)));
    });
    return chooseTranscript(
      own,
      idOf,
      (file, than) => BigInt(String(file.entry.mtime)) > BigInt(String(than.entry.mtime)),
      knownId,
    );
  });

  /** `onlyConversation`: the one provider session to save, and no other. */
  const harvestFromCaptureAlone = Effect.fnUntraced(function* (
    session: Session,
    agent: SessionProcess,
    onlyConversation: string | null,
  ) {
    if (capture === null) return null;
    const home = yield* capturedHomeOf(session, agent);
    if (home === null) return null;
    const { harness, shape, head, manifest, place, files } = home;
    const project = yield* projects.byId(session.projectId);
    const blobs = capture.blobs;
    const io = <A>(
      operation: HarnessStateIOError["operation"],
      at: string,
      thunk: () => Promise<A>,
    ) =>
      Effect.tryPromise({
        try: thunk,
        catch: (cause) =>
          new HarnessStateIOError({
            sessionId: session.id,
            operation,
            path: at,
            message: `Could not read the captured ${harness} state for session ${session.id}.`,
            cause,
          }),
      });
    const pattern = shape.liveTranscript;
    if (pattern === null) {
      // A harness with no transcript file (opencode): its database in the capture holds the
      // conversations, and the one this process held is read out of it by id. The capture
      // itself is what a resume materialises; the manifest names the conversation to open.
      const stateFile = underPlace(place, shape.stateFile ?? OPENCODE_DATABASE);
      const found = yield* capturedOpencode(manifest, files, place).pipe(
        Effect.provideService(BlobStore, blobs),
        Effect.mapError(
          (cause) =>
            new HarnessStateIOError({
              sessionId: session.id,
              operation: "read-transcript",
              path: stateFile,
              message: `Could not read the captured ${harness} database for session ${session.id}.`,
              cause,
            }),
        ),
      );
      if (found.state === "absent") return null;
      // sealantd marks a database (or its log) that changed under every read as torn: what
      // it holds is no answer either way, so the session is left unclassified, not a dead end.
      if (found.state === "torn") {
        return yield* new HarnessStateIOError({
          sessionId: session.id,
          operation: "read-transcript",
          path: stateFile,
          message: `The captured ${harness} database for session ${session.id} was torn.`,
          cause: null,
        });
      }
      // Only a database with no conversation at all is a clean absence. One that does not
      // open, or whose conversations Mend cannot tell are this process's, is no answer: the
      // session is left unclassified (shown, resumable never by guess), as a torn one is.
      const unknown = (message: string) =>
        new HarnessStateIOError({
          sessionId: session.id,
          operation: "read-transcript",
          path: stateFile,
          message,
          cause: null,
        });
      const listed = found.conversations;
      if (listed === null) {
        return yield* unknown(
          `The captured ${harness} database for session ${session.id} does not open.`,
        );
      }
      if (listed.length === 0) return null;
      const providerSessionId = yield* opencodeConversationFor(session, agent, listed, place);
      if (providerSessionId === null) {
        // A process that named no conversation, and whose launch snapshot holds every one
        // the database lists, started none: a provable absence, not an unknown.
        const atLaunch = yield* readOpencodeLaunchSnapshot(
          processStatePathOf(project.storePath, session.id, agent.id),
        );
        if (
          agent.providerSessionId === null &&
          atLaunch !== null &&
          listed.every((conversation) => atLaunch.includes(conversation.id))
        ) {
          return null;
        }
        return yield* unknown(
          `opencode left no conversation Mend can tell is session ${session.id}'s; refusing to open another one.`,
        );
      }
      const located = yield* commitConversationState(session, project, agent, providerSessionId);
      yield* Effect.logInfo("session engine: harness state observed at capture").pipe(
        Effect.annotateLogs({ sessionId: session.id, captureN: head.n, seq: String(head.seq) }),
      );
      return located;
    }
    const selected = yield* capturedTranscriptIn(
      session,
      onlyConversation ?? agent.providerSessionId,
      home,
      pattern,
      blobs,
    );
    if (onlyConversation !== null && selected?.byKnownId !== true) {
      return yield* new HarnessStateCommandError({
        sessionId: session.id,
        harness,
        operation: "identify-session",
        exitCode: 0,
        stderr: "",
        message: `The head capture holds no ${harness} conversation ${onlyConversation} for session ${session.id}.`,
      });
    }
    if (selected === null) return null;
    const transcript = selected.file;
    const stateDir = processStatePathOf(project.storePath, session.id, agent.id);
    const manifestPath = path.join(stateDir, "manifest.json");
    const transcriptPath = path.join(stateDir, "transcript.native");
    yield* io("write-transcript", stateDir, async () => {
      await fs.mkdir(stateDir, { recursive: true });
      await fs.rm(manifestPath, { force: true });
    });
    const stream = yield* readCaptureFile(manifest, "workspace", transcript.path).pipe(
      Effect.provideService(BlobStore, blobs),
      Effect.mapError(
        (cause) =>
          new HarnessStateIOError({
            sessionId: session.id,
            operation: "read-transcript",
            path: transcript.path,
            message: `Could not open the captured ${harness} transcript for session ${session.id}.`,
            cause,
          }),
      ),
    );
    yield* io("write-transcript", transcriptPath, () =>
      pipeline(stream, createWriteStream(transcriptPath)),
    );
    const providerSessionId = shape.providerSessionId(transcript.path);
    const native = yield* io("read-transcript", transcriptPath, () =>
      fs.readFile(transcriptPath, "utf8"),
    );
    // As the exec harvest does: a protocol process's transcript is all durable turns already,
    // so a later switch from a terminal lands only the terminal's own (SLNT-1235: without it,
    // a capture-mode switch landed the conversation's turns a second time).
    if (agent.kind === "agent-protocol" && providerSessionId !== null && native !== "") {
      const endCursor = cursorAtEndOf(harness, providerSessionId, native);
      if (endCursor !== null) yield* sessions.setNativeIngestCursor(session.id, endCursor);
    }
    const canonical =
      native === "" ? null : ingestNativeSession(harness, native, "/workspace/repo");
    if (canonical !== null) {
      yield* io("write-canonical", stateDir, () =>
        fs.writeFile(
          path.join(stateDir, "session.canonical.json"),
          JSON.stringify(canonical, null, 2),
        ),
      );
    }
    const stateManifest: HarnessStateManifest = {
      harness,
      providerSessionId,
      capturedAt: new Date(clock.currentTimeMillisUnsafe()).toISOString(),
    };
    yield* io("write-manifest", manifestPath, () =>
      fs.writeFile(manifestPath, JSON.stringify(stateManifest, null, 2)),
    );
    if (providerSessionId !== null) {
      yield* processes.setProviderSessionId(agent.id, providerSessionId);
      yield* sessions.setProviderSessionId(session.id, providerSessionId);
    }
    yield* Effect.logInfo("session engine: harness state observed at capture").pipe(
      Effect.annotateLogs({ sessionId: session.id, captureN: head.n, seq: String(head.seq) }),
    );
    return { stateDir, manifest: stateManifest } satisfies LocatedHarnessState;
  });

  const harvestFromHarnessHome = Effect.fnUntraced(function* (session: Session) {
    const harness = session.harness;
    if (HARNESS_STATE[harness] === undefined) return null;
    const project = yield* projects.byId(session.projectId);
    const agents = agentProcessesOf(yield* processes.listForSession(session.id));
    const agent = agents.findLast((candidate) => candidate.harness === harness) ?? null;
    if (agent === null) return null;
    if (capture !== null) return yield* inOneReadPass(harvestFromCapture(session, agent));
    const harnessHome = harnessHomePathOf(project.storePath, session.id);
    if (HARNESS_STATE[harness]?.liveTranscript === null) {
      // No transcript file (opencode): the database in the durable home holds the
      // conversations; the one this process held is read out of it by id.
      const listed = yield* readOpencodeHome(harnessHome);
      if (listed === null) return null;
      const providerSessionId = yield* opencodeConversationFor(session, agent, listed);
      if (providerSessionId === null) return null;
      return yield* commitConversationState(session, project, agent, providerSessionId);
    }
    const live = yield* locateLiveTranscript(harnessHome, harness);
    if (live === null) return null;
    const native = yield* Effect.tryPromise({
      try: () => fs.readFile(live.path, "utf8"),
      catch: (cause) =>
        new HarnessStateIOError({
          sessionId: session.id,
          operation: "read-transcript",
          path: live.path,
          message: `Could not read the live ${harness} transcript for session ${session.id}.`,
          cause,
        }),
    });
    if (native === "") return null;
    const stateDir = processStatePathOf(project.storePath, session.id, agent.id);
    const manifestPath = path.join(stateDir, "manifest.json");
    yield* Effect.tryPromise({
      try: async () => {
        await fs.mkdir(stateDir, { recursive: true });
        // Commit-marker discipline: never let a half-written capture read as current.
        await fs.rm(manifestPath, { force: true });
        await fs.writeFile(path.join(stateDir, "transcript.native"), native);
        const canonical = ingestNativeSession(harness, native, "/workspace/repo");
        if (canonical !== null) {
          await fs.writeFile(
            path.join(stateDir, "session.canonical.json"),
            JSON.stringify(canonical, null, 2),
          );
        }
      },
      catch: (cause) =>
        new HarnessStateIOError({
          sessionId: session.id,
          operation: "write-transcript",
          path: stateDir,
          message: `Could not save the live ${harness} capture for session ${session.id}.`,
          cause,
        }),
    });
    const manifest: HarnessStateManifest = {
      harness,
      providerSessionId: live.providerSessionId,
      capturedAt: new Date(clock.currentTimeMillisUnsafe()).toISOString(),
    };
    yield* Effect.tryPromise({
      try: () => fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2)),
      catch: (cause) =>
        new HarnessStateIOError({
          sessionId: session.id,
          operation: "write-manifest",
          path: manifestPath,
          message: `Could not commit saved harness state for session ${session.id}.`,
          cause,
        }),
    });
    if (live.providerSessionId !== null) {
      yield* processes.setProviderSessionId(agent.id, live.providerSessionId);
      yield* sessions.setProviderSessionId(session.id, live.providerSessionId);
    }
    return { stateDir, manifest } satisfies LocatedHarnessState;
  });

  const closeWorkspaceServiceForwards = Effect.fnUntraced(function* (
    workspaceId: SealantWorkspaceId,
  ) {
    yield* withServiceLifecycle(
      Effect.gen(function* () {
        const openForwards = (yield* serviceForwards.listOpen()).filter(
          (forward) => forward.sealantWorkspaceId === workspaceId,
        );
        for (const forward of openForwards) {
          yield* serviceHost.stop(forward.serviceId);
          yield* serviceForwards.markClosed(forward.id);
          yield* services.compareAndSetCurrentForward(forward.serviceId, forward.id, null);
        }
      }),
    );
  });

  const WORKSPACE_TTL_SECONDS = 12 * 60 * 60;

  /**
   * Renew one ordinary session workspace without confusing it with the hot pool. The
   * workspace-id guard in SessionsRepo prevents a late result from contaminating a fresh
   * resume. A platform failure is a durable fact, not a reason to end the lease.
   */
  const renewWorkspaceLease = Effect.fnUntraced(function* (
    sessionId: SessionId,
    workspaceId: SealantWorkspaceId,
  ) {
    const session = yield* sessions
      .byId(sessionId)
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    if (session === null || session.sealantWorkspaceId !== workspaceId) return;

    yield* sealant.expireWorkspace(workspaceId, WORKSPACE_TTL_SECONDS).pipe(
      Effect.matchEffect({
        onFailure: (error) =>
          Effect.gen(function* () {
            const failedAt = new Date(yield* Clock.currentTimeMillis);
            yield* sessions.recordWorkspaceTtlRenewalFailure(
              sessionId,
              workspaceId,
              error.message,
              failedAt,
            );
            yield* Effect.logWarning("session engine: workspace TTL renewal failed").pipe(
              Effect.annotateLogs({ sessionId, workspaceId, error: error.message }),
            );
          }),
        onSuccess: (expiresAt) =>
          Effect.gen(function* () {
            const renewedAt = new Date(yield* Clock.currentTimeMillis);
            yield* sessions.recordWorkspaceTtlRenewal(sessionId, workspaceId, expiresAt, renewedAt);
          }),
      }),
    );
  });

  /** Await one executor's final ship before any capture-backed harvest reads the chain head. */
  const flushBeforeHarvest = Effect.fn("SessionEngine.flushBeforeHarvest")(function* (
    session: Session,
    workspaceId: SealantWorkspaceId | null,
    why: string,
  ) {
    if (capture === null) return true;
    if (workspaceId === null) {
      yield* Effect.logWarning("session engine: pre-harvest capture flush had no workspace").pipe(
        Effect.annotateLogs({ sessionId: session.id, why }),
      );
      return false;
    }
    const workspace = yield* sealant
      .workspaceStatus(workspaceId)
      .pipe(Effect.as<WorkspaceRef>({ id: workspaceId }))
      .pipe(Effect.option, asSealantUser(session.ownerUserId));
    if (Option.isNone(workspace)) {
      yield* Effect.logWarning("session engine: pre-harvest workspace was unreachable").pipe(
        Effect.annotateLogs({ sessionId: session.id, workspaceId, why }),
      );
      return false;
    }
    // An executor already sent a final flush takes that kind only.
    const reading = yield* observeCaptureFlush(
      session,
      workspace.value,
      why,
      CHECKPOINT_FLUSH_TIMEOUT,
      (yield* workspaceFinalFlushed(session.worktreeId, workspaceId)) ? "final" : "suspend",
    );
    return reading !== null && captureHarvestReady(reading);
  });

  /**
   * Whether a session left a conversation behind, decided once at settle: a harvest that
   * captured a transcript says yes; "nothing to capture" or "no transcript" says no; any
   * other failure (the workspace already gone) asks the durable harness home instead. A
   * false answer is a dead end — nothing to resume — and the dashboard hides such sessions.
   */
  const classifyTranscript = (
    agentProcess: SessionProcess,
    harvest: "captured" | "absent" | "unknown",
  ) =>
    Effect.gen(function* () {
      const harness = agentProcess.harness;
      if (harness === null || HARNESS_STATE[harness] === undefined) return;
      const session = yield* sessions.byId(agentProcess.sessionId);
      if (session.hasTranscript === true) return;
      if (harvest === "captured") {
        yield* sessions.setHasTranscript(session.id, true);
        return;
      }
      if (capture !== null) {
        // A clean head read can prove absence. A failed head read is unknown and must remain
        // nullable so the dashboard does not hide a session whose transcript may still exist.
        if (harvest === "absent") yield* sessions.setHasTranscript(session.id, false);
        return;
      }
      const project = yield* projects.byId(session.projectId);
      const live = yield* hasLiveConversation(
        harnessHomePathOf(project.storePath, session.id),
        harness,
      );
      yield* sessions.setHasTranscript(session.id, live);
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("session engine: transcript classification failed").pipe(
          Effect.annotateLogs({ sessionId: agentProcess.sessionId, error: String(error) }),
        ),
      ),
    );

  const tryHarvest = (agentProcess: SessionProcess) =>
    harvestHarnessState(agentProcess).pipe(
      Effect.map((): "captured" => "captured"),
      Effect.catch((error) => {
        const harvest: "absent" | "unknown" =
          capture !== null &&
          error._tag === "HarnessStateCommandError" &&
          error.operation === "capture-archive" &&
          error.exitCode === 3
            ? "absent"
            : "unknown";
        return Effect.logWarning("session engine: harness-state harvest failed").pipe(
          Effect.annotateLogs({
            sessionId: agentProcess.sessionId,
            processId: agentProcess.id,
            error: String(error),
          }),
          Effect.as(harvest),
        );
      }),
      Effect.flatMap((harvest) => afterHarvest(agentProcess, harvest)),
    );

  const harvestOrFail = (agentProcess: SessionProcess, conversation: string) =>
    harvestHarnessState(agentProcess, conversation).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("session engine: harness-state harvest failed").pipe(
          Effect.annotateLogs({
            sessionId: agentProcess.sessionId,
            processId: agentProcess.id,
            error: String(error),
          }),
        ),
      ),
      Effect.tap(() => afterHarvest(agentProcess, "captured")),
    );

  const afterHarvest = (agentProcess: SessionProcess, harvest: "captured" | "absent" | "unknown") =>
    classifyTranscript(agentProcess, harvest).pipe(
      // Every harvest also reads back what the agent learned (docs/adr/0009), and never in
      // the way of the settle: a memory that could not be read back is said.
      Effect.tap(() =>
        sessions.byId(agentProcess.sessionId).pipe(
          Effect.flatMap((session) => readBackAgentMemory(session, agentProcess)),
          Effect.catchCause((cause) =>
            Effect.logWarning("session engine: agent memory was not read back").pipe(
              Effect.annotateLogs({
                sessionId: agentProcess.sessionId,
                cause: Cause.pretty(cause),
              }),
            ),
          ),
        ),
      ),
    );

  /**
   * A late harvest for the session's newest agent process when its capture never landed
   * (the fiber that should have harvested died with the last process) — only while the
   * workspace it ran in is still the session's current one.
   */
  const harvestLatestIfMissing = (sessionId: SessionId) =>
    Effect.gen(function* () {
      const session = yield* sessions.byId(sessionId);
      const agent = currentAgentProcess(yield* processes.listForSession(sessionId));
      if (agent === null || agent.sealantWorkspaceId !== session.sealantWorkspaceId) return;
      const project = yield* projects.byId(session.projectId);
      const manifestPath = path.join(
        processStatePathOf(project.storePath, sessionId, agent.id),
        "manifest.json",
      );
      const captured = yield* Effect.promise(() =>
        fs.access(manifestPath).then(
          () => true,
          () => false,
        ),
      );
      if (!captured) {
        yield* tryHarvest(agent);
        // The exec harvest needs a live workspace; after a crash there is none. The
        // durable harness home still holds the state — commit the capture from it.
        const landed = yield* Effect.promise(() =>
          fs.access(manifestPath).then(
            () => true,
            () => false,
          ),
        );
        if (!landed) {
          yield* harvestFromHarnessHome(session).pipe(
            Effect.catch((error) =>
              Effect.logWarning("session engine: live-state harvest failed").pipe(
                Effect.annotateLogs({ sessionId, error: String(error) }),
                Effect.as(null),
              ),
            ),
          );
        }
      }
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("session engine: late harvest skipped").pipe(
          Effect.annotateLogs({ sessionId, error: String(error) }),
        ),
      ),
    );

  /**
   * The session's harness state as one "latest" view over per-process captures: the newest
   * agent process with a committed manifest, else the pre-2026-08-21 session-root capture.
   */
  const harnessStateFor = Effect.fnUntraced(function* (session: Session) {
    const project = yield* projects.byId(session.projectId);
    const agents = agentProcessesOf(yield* processes.listForSession(session.id));
    const processDirs = agents
      .toReversed()
      .map((agent) => processStatePathOf(project.storePath, session.id, agent.id));
    return yield* locateHarnessState(
      sessionStatePathOf(project.storePath, session.id),
      processDirs,
      session.id,
    ).pipe(
      // No committed capture — the settle never harvested (a crashed workspace). The
      // durable harness home may still hold the state; committing a capture from it
      // here is what turns "Saved harness state is missing" into a working resume.
      Effect.catchTag("HarnessStateNotFoundError", (error) => {
        const liveHarvest = harvestFromHarnessHome(session);
        return (
          capture === null ? liveHarvest.pipe(Effect.orElseSucceed(() => null)) : liveHarvest
        ).pipe(
          Effect.flatMap((located) =>
            located === null ? Effect.fail(error) : Effect.succeed(located),
          ),
        );
      }),
    );
  });

  /**
   * The settled status of a session whose processes have all ended: what the last agent
   * run reported, else what the last agent process's exit says, else `completed` (nothing
   * ever ran — the caller names the outcome it wants in that case).
   */
  const settledOutcomeOf = Effect.fnUntraced(function* (
    sessionId: SessionId,
    rows: ReadonlyArray<SessionProcess>,
  ): Effect.fn.Return<{ readonly outcome: SessionOutcome; readonly summary: string | null }> {
    const latestRun = yield* sessionRuns.latestForSession(sessionId);
    if (
      latestRun !== null &&
      (latestRun.status === "completed" ||
        latestRun.status === "failed" ||
        latestRun.status === "stopped")
    ) {
      return { outcome: latestRun.status, summary: latestRun.summary };
    }
    const agent = currentAgentProcess(rows);
    const outcome = agent === null ? null : agentProcessOutcome(agent);
    if (agent !== null && outcome !== null) {
      return {
        outcome,
        summary: agent.exitCode === null ? null : `exited with code ${agent.exitCode}`,
      };
    }
    return { outcome: "completed", summary: null };
  });

  const endOwnership = makeEndOwnership<SealantWorkspaceId>({
    enter: (workspaceId) => adjustHold(workspaceId, 1),
    leave: (workspaceId) => adjustHold(workspaceId, -1),
  });

  /**
   * Capture mode: the session's executor was created (its workspace is on the row) and
   * nothing of the launch reached a harness in it — no process ran there and no run belongs
   * to it. Unless the owner stopped this launch, a drain that ends such an executor settles
   * `failed` with the launch's own words, never an older run's `completed`.
   */
  const launchNeverRan = Effect.fnUntraced(function* (
    session: Session,
    rows: ReadonlyArray<SessionProcess>,
  ) {
    const workspaceId = session.sealantWorkspaceId;
    if (capture === null || workspaceId === null) return false;
    if (rows.some((process) => process.sealantWorkspaceId === workspaceId)) return false;
    const latestRun = yield* sessionRuns.latestForSession(session.id);
    return latestRun?.sealantWorkspaceId !== workspaceId;
  });

  /**
   * An executor the platform confirmed gone without Mend asking, as observed
   * (`executorEndOf`): its own final flush registered last → `stopped` and `stopped outside
   * Mend · saved at …`; anything else → `failed` and `executor lost · last saved … · changes
   * after that were not saved`, with Mend's last reading of its queue when that came after.
   */
  const executorEndOfSession = Effect.fnUntraced(function* (
    session: Session,
    workspaceId: SealantWorkspaceId | null,
  ) {
    // What the executor answered, whichever session asked (review 2026-09-28 (5) #3): a
    // joined session's later unsaved answer revokes the holder's save as much as its own.
    const answers =
      workspaceId === null
        ? { saved: null, unsaved: [], version: 0, placeholder: null }
        : yield* executorAnswersOf(session, workspaceId);
    // An answer asked and not yet published may revoke any save: until it is, none stands
    // and none is refuted — completion unknown (cross-repo decision 18, review 2026-09-28
    // (7) #3).
    const settled = workspaceId === null || (yield* evidenceSettled(workspaceId));
    const saved = answers.saved;
    const chain = capture === null ? null : yield* capture.repo.headOf(session.worktreeId);
    const head = chain?.head ?? null;
    const sections = head?.sections;
    const epoch =
      workspaceId === null
        ? null
        : ((yield* leasedExecutorOf(session, workspaceId))?.epoch ?? null);
    // The seal as recorded: `executorEndOf` weighs it against the answers after it itself,
    // and names it as the last confirmed save when one revoked it.
    const sealRecord =
      workspaceId === null ? null : yield* executorSealRecordOf(session, workspaceId);
    const unsaved = answers.unsaved;
    const observedPosition = yield* sessions.captureObservedPositionOf(session.id);
    // The row's queue reading, when a claimed standby made it under its placeholder, is no
    // more this executor's unsaved work than the answers left out above (SLNT-1044).
    const placeholder =
      workspaceId === null || observedPosition === null
        ? null
        : (answers.placeholder ?? (yield* standbyPlaceholderOf(session, workspaceId)));
    const placeholderReading =
      placeholder !== null && isStandbyPlaceholderAnswer(observedPosition, placeholder);
    const end = executorEndOf({
      head:
        head === null
          ? null
          : {
              kind: head.kind,
              n: head.n,
              registeredAt: head.createdAt,
              bulkPending:
                typeof sections === "object" &&
                sections !== null &&
                "bulk" in sections &&
                sections.bulk === "pending",
            },
      executorStartedAt: session.executorStartedAt,
      // The queue reading with where the executor made it (review 2026-09-28 (7) #4): the
      // same answer the executor's evidence keeps, ordered against a seal the same way.
      reading: placeholderReading
        ? { pending: null, pendingBytes: null, observedAt: null, position: null }
        : {
            pending: session.capturePending,
            pendingBytes: session.capturePendingBytes,
            observedAt: session.captureObservedAt,
            position: observedPosition,
          },
      // This executor's own `complete: true`, under this executor's epoch when both are known.
      finalSaved:
        saved === null ||
        workspaceId === null ||
        saved.workspaceId !== workspaceId ||
        (epoch !== null && saved.epoch !== null && saved.epoch !== epoch)
          ? null
          : { at: saved.at, n: saved.n, position: saved.position ?? null },
      sealed:
        sealRecord === null
          ? null
          : {
              at: sealRecord.seal.sealedAt,
              n: sealRecord.seal.n,
              position: sealRecord.position,
            },
      // Every answer of this executor that said it held unsaved work and no other was made
      // after: a save stands only over all of them (review 2026-09-28 (4) #9, (6) #6, (9) #4).
      unsaved: unsaved
        .filter((answer) => workspaceId !== null && answer.workspaceId === workspaceId)
        .map((answer) => ({
          at: answer.at,
          words: answer.words,
          position: answer.position ?? null,
        })),
      settled,
    });
    const outcome: SessionOutcome = end.kind === "saved" ? "stopped" : "failed";
    return {
      outcome,
      summary: executorEndWords(end),
      // What a "saved" commit is checked against (`confirmedExecutorEnd`).
      evidence: workspaceId === null ? null : { workspaceId, version: answers.version, settled },
    };
  });

  /**
   * An end that reads saved, confirmed right before it is committed (cross-repo decision 18):
   * under the executor's permit, the evidence it was read from is still the current version
   * and settled — else it is read again, under the permit, and that is what is committed.
   */
  const confirmedExecutorEnd = Effect.fnUntraced(function* (
    session: Session,
    end: {
      readonly outcome: SessionOutcome;
      readonly summary: string;
      readonly evidence?: {
        readonly workspaceId: string;
        readonly version: number;
        readonly settled: boolean;
      } | null;
    },
  ) {
    if (end.outcome !== "stopped" || end.evidence === null || end.evidence === undefined) {
      return end;
    }
    const evidence = end.evidence;
    const workspaceId = SealantWorkspaceId.make(evidence.workspaceId);
    return yield* withEvidenceLock(
      workspaceId,
      Effect.gen(function* () {
        if (yield* evidenceStillCurrent(evidence)) return end;
        const again = yield* executorEndOfSession(session, workspaceId);
        yield* Effect.logInfo(
          "session engine: capture mode · the executor's evidence moved while its end was read · read again",
        ).pipe(
          Effect.annotateLogs({
            sessionId: session.id,
            workspaceId,
            before: end.summary,
            after: again.summary,
          }),
        );
        return again;
      }),
    );
  });

  /**
   * Capture mode: how an agent's observed end reads when its executor may be ending too. Every
   * look reads the session again, so a stop that starts its drain while Mend is still looking
   * wins:
   * - `ending`: Mend is ending that executor itself (a drain under way, a final flush it
   *   sent): the harness ended because Mend asked, and nothing is lost by it;
   * - `ended`: the executor ended without Mend asking, as observed (`executorEndOfSession`):
   *   it answered `complete: true` for a final flush of its own (it closed admission, so an
   *   exec there is refused while it waits for its stop), or the platform says it is gone;
   *   An executor that never answered any of the looks is `ended` too, as unknown: `executor
   *   not answering · last saved … · completion unknown` — never the harness's own outcome;
   * - null: not lost — the executor answers (the harness ended on its own).
   * `onUnanswered` runs once, the first time the executor does not answer: the harness is
   * gone, whatever the executor's end turns out to be.
   */
  const executorLostOnEnd = Effect.fn("SessionEngine.executorLostOnEnd")(function* (
    agentProcess: SessionProcess,
    onUnanswered: Effect.Effect<void, SessionNotFoundError>,
  ) {
    if (capture === null) return null;
    const workspaceId = agentProcess.sealantWorkspaceId;
    let unanswered = false;
    for (let look = 1; look <= EXECUTOR_END_LOOKS; look += 1) {
      const session = yield* sessions.byId(agentProcess.sessionId);
      if (
        session.captureDrain !== null ||
        (yield* workspaceFinalFlushed(session.worktreeId, workspaceId))
      ) {
        return { kind: "ending" as const };
      }
      const lookup = yield* lookupWorkspace(workspaceId).pipe(asSealantUser(session.ownerUserId));
      if (lookup.kind === "gone") {
        return {
          kind: "ended" as const,
          ...(yield* executorEndOfSession(session, workspaceId)),
        };
      }
      if (lookup.kind === "found") {
        const answers = yield* sealant.exec(lookup.workspace.id, ["true"]).pipe(
          Effect.map((result) => result.exitCode === 0),
          Effect.timeoutOption(Duration.seconds(10)),
          Effect.map(Option.getOrElse(() => false)),
          Effect.catch(() => Effect.succeed(false)),
          asSealantUser(session.ownerUserId),
        );
        if (answers) {
          // An executor that answers may be one sealant restarted on its own disk to save it,
          // after the host's Docker stopped or killed it under the harness: then the harness
          // did not finish, the host ended it (RC 0.36.0-next.768).
          if (!(yield* executorRetained(session, lookup.workspace))) return null;
          const head =
            capture === null
              ? null
              : ((yield* capture.repo.headOf(session.worktreeId))?.head ?? null);
          return {
            kind: "ended" as const,
            outcome: "failed" as const,
            summary: executorHostStoppedWords(
              head === null ? null : { n: head.n, at: head.createdAt },
            ),
          };
        }
      }
      if (!unanswered) {
        unanswered = true;
        yield* onUnanswered;
      }
      if (lookup.kind === "found") {
        // An executor that refuses an exec may have closed admission for a final flush of
        // its own: its status says whether that completed.
        const reading = yield* observeCaptureStatus(session, lookup.workspace);
        if (reading !== null && captureSaved(reading)) {
          const current = yield* sessions.byId(agentProcess.sessionId);
          return {
            kind: "ended" as const,
            ...(yield* executorEndOfSession(current, workspaceId)),
          };
        }
      }
      if (look < EXECUTOR_END_LOOKS) yield* Effect.sleep(drainPolicy.pollInterval);
    }
    if (!unanswered) return null;
    // Every look went unanswered and nothing said how the executor ended: its fate is
    // unknown, and the harness's own outcome (a `completed`) is not what happened to the work.
    const session = yield* sessions.byId(agentProcess.sessionId);
    const head =
      capture === null ? null : ((yield* capture.repo.headOf(session.worktreeId))?.head ?? null);
    return {
      kind: "ended" as const,
      outcome: "failed" as const,
      summary: executorUnansweredWords(head === null ? null : { n: head.n, at: head.createdAt }),
    };
  });

  /**
   * Whether sealant retains this executor: it ended on its runtime without a complete final flush
   * (a `docker stop` past its timeout, a Docker restart), and sealant keeps it, or has restarted
   * it on its own disk, to save what it holds. One that answers an exec while retained is that
   * restart: not the boot the harness ran in. False when sealant cannot be asked or does not say.
   */
  const executorRetained = Effect.fnUntraced(function* (session: Session, workspace: WorkspaceRef) {
    const drain = yield* sealant.captureDrain(workspace.id).pipe(
      Effect.timeoutOption(Duration.seconds(5)),
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
      asSealantUser(session.ownerUserId),
    );
    return drain?.kind === "drain" && drain.retained;
  });

  /** Sessions whose agent's end is being looked into (`executorLostOnEnd`). */
  const investigatingEnds = new Set<SessionId>();

  /**
   * What the kernel stopped in an agent's workspace for reaching its memory limit since Mend
   * last looked there (SLNT-1233), or null. Read when a turn ends and when the agent ends;
   * each kill is said once (`SessionsRepo.noteMemoryKills`). Bounded and best effort: a
   * workspace that does not answer, or is not a cgroup of its own, says nothing.
   */
  const memoryLimitHitOf = (agentProcess: SessionProcess, stopped: MemoryLimitHit["stopped"]) =>
    Effect.gen(function* () {
      const workspaceId = agentProcess.sealantWorkspaceId;
      if (workspaceId === null) return null;
      const lookup = yield* lookupWorkspace(workspaceId);
      if (lookup.kind !== "found") return null;
      const result = yield* sealant.exec(lookup.workspace.id, [
        "sh",
        "-c",
        WORKSPACE_MEMORY_SCRIPT,
      ]);
      const reading = parseWorkspaceMemory(result.stdout);
      if (reading === null) return null;
      const fresh = yield* sessions.noteMemoryKills(
        agentProcess.sessionId,
        workspaceId,
        reading.kills,
      );
      if (!fresh) return null;
      const hit: MemoryLimitHit = {
        limitBytes: reading.limitBytes,
        stopped,
        agent: agentNameOf(agentProcess.harness),
      };
      yield* Effect.logWarning("session engine: workspace reached its memory limit").pipe(
        Effect.annotateLogs({
          sessionId: agentProcess.sessionId,
          workspaceId,
          kills: reading.kills,
          limitBytes: reading.limitBytes,
          stopped,
        }),
      );
      return hit;
    }).pipe(
      Effect.timeoutOption(Duration.seconds(15)),
      Effect.map(Option.getOrElse(() => null)),
      Effect.catch(() => Effect.succeed(null)),
    );

  /** Say a memory-limit stop under the agent's latest turn, the one it was on when stopped. */
  const sayMemoryOnLastTurn = (agentProcess: SessionProcess, hit: MemoryLimitHit) =>
    Effect.gen(function* () {
      const last = (yield* conversations.listTurns(agentProcess.sessionId))
        .filter((turn) => turn.processId === agentProcess.id && turn.startedAt !== null)
        .at(-1);
      if (last !== undefined) yield* conversations.setTurnMemoryLimit(last.id, hit);
    }).pipe(
      Effect.ignore({
        log: "Warn",
        message: "session engine: the memory-limit stop was not said on the agent's last turn",
      }),
    );

  /**
   * A Service attempt's end and its forward's close, in one lifecycle transition: a start
   * finishing meanwhile reads the attempt ended and binds nothing for it.
   */
  const endServiceAttempt = (
    process: SessionProcess,
    how: "exited" | "stopped",
    exitCode: number | null,
  ) =>
    withServiceLifecycle(
      Effect.gen(function* () {
        yield* processes.markExited(process.id, how, exitCode);
        if (process.serviceId === null) return;
        const service = yield* services.byId(process.serviceId);
        if (service === null || service.currentAttemptId !== process.id) return;
        yield* serviceHost.stop(service.id);
        if (service.currentForwardId !== null) {
          yield* serviceForwards.markClosed(service.currentForwardId);
          yield* services.compareAndSetCurrentForward(service.id, service.currentForwardId, null);
        }
      }),
    );

  /**
   * A conversation's process started on a take: bound to its fence, or, fenced out by a newer
   * take, refused (the caller closes what it opened).
   */
  const bindConversationProcess = Effect.fnUntraced(function* (
    agentProcess: SessionProcess,
    fence: number,
  ) {
    const bound = yield* harnessLayouts.bindConversation(
      agentProcess.sessionId,
      fence,
      agentProcess.id,
    );
    if (!bound) {
      return yield* new SessionBusyError({
        reason: "conversation-taken",
        message:
          "Another start took this conversation while this one was starting, so this one was stopped.",
      });
    }
    conversationSteps.started(
      agentProcess.sealantWorkspaceId,
      agentProcess.sessionId,
      agentProcess.id,
    );
  });

  /** The memory in a session's head capture, and what was delivered there; null without one. */
  const agentMemoryFromCapture = Effect.fnUntraced(function* (
    session: Session,
    /**
     * Whose memory: the shared home's, or a person's own saved directory, where Codex's summary
     * database and Mend's record have places of their own (docs/adr/0016, decision 9). Every
     * path read back is the home-relative one the store keeps.
     */
    place: ConversationPlace = SHARED_PLACE,
  ) {
    if (capture === null) return null;
    const head = (yield* capture.repo.headOf(session.worktreeId))?.head ?? null;
    if (head === null) return null;
    const manifest = yield* capture.blobs
      .get(head.manifestKey)
      .pipe(Effect.flatMap((bytes) => decodeManifest(head.manifestKey, bytes)));
    return yield* agentMemoryFromManifest(manifest, place);
  });

  /**
   * The memory in one capture, under `place`, and what was delivered there: what a read-back
   * reads from the head, and what the migration of an old shared home reads from the
   * worktree's last `shared`-layout capture (docs/adr/0016, decision 14).
   */
  const agentMemoryFromManifest = Effect.fnUntraced(function* (
    manifest: Parameters<typeof listCaptureFiles>[0],
    place: ConversationPlace,
  ) {
    if (capture === null) return null;
    const read = (relative: string) =>
      readCaptureFileBytes(manifest, "workspace", relative).pipe(
        Effect.provideService(BlobStore, capture.blobs),
      );
    /** A home-relative path, as it lies in the capture. */
    const at = (homeRelative: string) => underPlace(place, place.savedPathOf(homeRelative));
    const files: Array<{
      readonly path: string;
      readonly encoding: "utf8" | "base64";
      readonly contents: string;
    }> = [];
    const skipped: Array<string> = [];
    for (const { root } of AGENT_MEMORY_ROOTS) {
      const listed = yield* listCaptureFiles(manifest, "workspace", at(root)).pipe(
        Effect.provideService(BlobStore, capture.blobs),
      );
      for (const file of listed) {
        const under = relativeTo(place, file.path);
        if (under === null || file.entry.kind !== "file") continue;
        const relative = place.homePathOf(under);
        if (file.entry.size > agentMemoryMaxFileBytes(relative)) {
          skipped.push(relative);
          continue;
        }
        files.push(asMemoryFile(relative, yield* read(file.path)));
      }
    }
    const text = (relative: string) =>
      read(relative).pipe(
        Effect.map((bytes) => new TextDecoder().decode(bytes)),
        Effect.orElseSucceed(() => null),
      );
    // The record's keys are where each file lay when delivered: home-relative again.
    const delivered = Object.fromEntries(
      Object.entries(parseAgentMemoryDelivered(yield* text(at(AGENT_MEMORY_DELIVERED)))).map(
        ([key, digest]) => [place.homePathOf(key), digest] as const,
      ),
    );
    // Single memory files (Codex's summary database): read with the write-ahead log the
    // capture holds beside it, and stored as one consolidated file unless untouched.
    for (const { path: relative } of AGENT_MEMORY_FILES) {
      const bytes = yield* read(at(relative)).pipe(Effect.option);
      if (Option.isNone(bytes)) continue;
      const wal = yield* read(at(`${relative}-wal`)).pipe(Effect.option);
      const consolidated = yield* codexDatabaseAsRead(
        bytes.value,
        Option.isNone(wal) ? null : wal.value,
        delivered[relative] ?? null,
      );
      if (consolidated === null || consolidated.byteLength > agentMemoryMaxFileBytes(relative)) {
        skipped.push(relative);
        continue;
      }
      files.push(asMemoryFile(relative, consolidated));
    }
    return { delivered, files, skipped };
  });

  /**
   * Whose memory an executor holds, as the server knows it: the owner of the session whose
   * launch made it, which is the only launch that delivers into it. The lease names that
   * session while the executor runs (as for its login, docs/adr/0013); once released, the
   * session whose row still names the workspace under a launch of its own. Null when neither
   * does: then nobody's read-back takes what it holds.
   */
  const memoryOwnerOfExecutor = Effect.fnUntraced(function* (
    session: Session,
    workspaceId: SealantWorkspaceId,
  ) {
    const leased = yield* launchLoginOfWorkspace(session, workspaceId);
    if (leased !== null) return leased;
    let launcher: Session | null = null;
    for (const member of yield* sessions.listForWorktree(session.worktreeId)) {
      const launch = yield* sessions.executorLaunchOf(member.id);
      if (launch?.workspaceId !== workspaceId) continue;
      if (
        launcher === null ||
        (member.executorStartedAt?.getTime() ?? 0) > (launcher.executorStartedAt?.getTime() ?? 0)
      ) {
        launcher = member;
      }
    }
    return launcher?.ownerUserId ?? null;
  });

  /**
   * The worktree's latest executor that started a process, and whose launch made it, before a
   * new launch records its own: whose memory its capture-mode home holds now. A launch that
   * stopped before its first process (a hand-over that could not finish) changed nobody's
   * memory and does not count. Null when no session names one (a new worktree, or executors
   * that are no longer on any row).
   */
  const latestExecutorOf = Effect.fnUntraced(function* (
    worktreeId: WorktreeId,
    /** A hand-over's executor not saved yet: whatever it did is not in the head. */
    excludedWorkspace: string | null,
  ) {
    let latest: Session | null = null;
    for (const member of yield* sessions.listForWorktree(worktreeId)) {
      const launch = yield* sessions.executorLaunchOf(member.id);
      if (launch === null || launch.workspaceId === excludedWorkspace) continue;
      const ran = (yield* processes.listForSession(member.id)).some(
        (process) => process.sealantWorkspaceId === launch.workspaceId,
      );
      if (!ran) continue;
      if (
        latest === null ||
        (member.executorStartedAt?.getTime() ?? 0) > (latest.executorStartedAt?.getTime() ?? 0)
      ) {
        latest = member;
      }
    }
    return latest === null ? null : { userId: latest.ownerUserId, sessionId: latest.id };
  });

  /**
   * One read of a home's memory, applied to `userId`'s memory for the project. A read exactly
   * like the last one credited for the same person and session is not applied again: a retried
   * hand-over, or a late read-back of the same home, would save the home's copy over a merge
   * the first one made (a session's later read replaces its own earlier save).
   */
  const creditAgentMemory = Effect.fnUntraced(function* (
    userId: string,
    sessionId: string,
    projectId: ProjectId,
    read: AgentMemoryRead,
  ) {
    if (read.files.length === 0 && Object.keys(read.delivered).length === 0) return null;
    const key = `${userId}\u0000${projectId}\u0000${sessionId}`;
    const fingerprint = JSON.stringify([
      read.files.map((file) => [file.path, agentMemoryDigest(file)]),
      read.delivered,
      read.skipped,
    ]);
    if (lastCredited.get(key) === fingerprint) {
      return { saved: [], merged: [], deleted: [], skipped: [] };
    }
    const report = yield* agentMemory.readBack({
      userId,
      projectId,
      sessionId,
      // A file there that could not be read is not a deleted one: the stored copy stays.
      delivered: withoutSkipped(read),
      session: read.files,
      merge: mergeTextUnion,
      holdsDatabase: codexDatabaseHolds,
    });
    if (
      report.saved.length + report.merged.length + report.deleted.length + report.skipped.length >
      0
    ) {
      yield* Effect.logInfo("session engine: agent memory · read back").pipe(
        Effect.annotateLogs({
          sessionId,
          saved: report.saved.length,
          merged: report.merged.join(", "),
          deleted: report.deleted.join(", "),
          skipped: report.skipped.join(", "),
        }),
      );
    }
    lastCredited.set(key, fingerprint);
    return report;
  });

  /**
   * Whose memory a worktree's capture-mode home holds, as the server recorded it
   * (`agent_memory_homes`): the settled home, and the workspace of a hand-over still pending.
   * A pending hand-over counts once its executor's first caught-up flush after the move placed
   * it (`observeCaptureFlushFenced`) and a capture of its epoch at that position or later is
   * on the worktree's chain, and is settled then. Null: no launch recorded one (executors
   * launched before the record).
   */
  const recordedHomeOf = Effect.fnUntraced(function* (worktreeId: WorktreeId) {
    const homes = yield* agentMemory.homeOf(worktreeId);
    if (homes === null) return null;
    const pending = homes.pending;
    if (pending !== null && capture !== null) {
      // Saved: a capture of that executor's epoch, taken after its hand-over's move, is on the
      // worktree's chain, which every later executor restores. Mend's own checkpoints
      // register under epochs of their own.
      const chain = yield* capture.repo.listChain(worktreeId);
      if (
        pending.n !== null &&
        chain.some((row) => row.epoch === pending.epoch && row.n >= (pending.n ?? 0))
      ) {
        yield* agentMemory.settleHome(worktreeId, pending.epoch);
        return { settled: pending, pendingWorkspaceId: null };
      }
    }
    return { settled: homes.settled, pendingWorkspaceId: pending?.workspaceId ?? null };
  });

  /**
   * Whose memory a worktree's capture-mode home holds, held by `workspaceId`, as the server
   * knows it (`recordedHomeOf`); null when the recorded home is another executor's. A worktree
   * with no record: the owner of the session whose launch made `workspaceId`, if one still
   * names it.
   */
  const homeOwnerOf = Effect.fnUntraced(function* (
    session: Session,
    workspaceId: SealantWorkspaceId,
  ) {
    const recorded = yield* recordedHomeOf(session.worktreeId);
    if (recorded?.settled != null) {
      return recorded.settled.workspaceId === workspaceId ? recorded.settled.userId : null;
    }
    if (recorded !== null) return null;
    const latest = yield* latestExecutorOf(session.worktreeId, null);
    const owner = yield* memoryOwnerOfExecutor(session, workspaceId);
    return latest !== null && latest.userId !== owner ? null : owner;
  });

  /**
   * Whose memory the live executor `workspaceId` holds, for a launch into it: a hand-over still
   * pending names its own executor, whose home it already moved (the record is written only
   * after the move, or after finding the home already the launcher's). Read-backs keep the
   * saved view (`homeOwnerOf`): they read the head, which a lost executor never wrote.
   */
  const liveHomeOwnerOf = Effect.fnUntraced(function* (
    session: Session,
    workspaceId: SealantWorkspaceId,
  ) {
    const homes = yield* agentMemory.homeOf(session.worktreeId);
    if (homes?.pending?.workspaceId === workspaceId) return homes.pending.userId;
    return yield* homeOwnerOf(session, workspaceId);
  });

  /**
   * What the session's agent learned, read back into the owner's memory for the project when
   * the agent ends (docs/adr/0009, decision 3): from the harness home in the co-located store,
   * from the flushed head capture in capture mode.
   *
   * In capture mode the head is the worktree's one home, and a session that joined another
   * person's executor ran its agent there, beside theirs, in the same memory files: who wrote
   * which line cannot be told apart. The server decides whose memory the home holds
   * (`homeOwnerOf`), and only that person's sessions read it back. The home's own owner
   * record is never consulted.
   */
  const readBackAgentMemory = Effect.fn("SessionEngine.readBackAgentMemory")(function* (
    session: Session,
    /** The process that ended: whose executor, and so whose memory (docs/adr/0016). */
    agent?: SessionProcess,
  ) {
    if (session.ownerUserId === null) return;
    const project = yield* projects.byId(session.projectId);
    if (capture === null) {
      const read = yield* readAgentMemoryFromHome(harnessHomePathOf(project.storePath, session.id));
      return yield* creditAgentMemory(session.ownerUserId, session.id, project.id, read);
    }
    // In a person executor each process's memory is its person's own, in their saved
    // directory: read back for them, for a session never shared, with no hand-over record to
    // ask (docs/adr/0016, decision 9). Elsewhere, as before.
    const place = yield* conversationPlaceFor(
      session,
      agent?.sealantWorkspaceId ?? session.sealantWorkspaceId,
      agent?.harness ?? session.harness,
    );
    if (place !== null && place.kind !== "shared") {
      if (place.kind !== "person" || place.person === null || !neverShared(session)) {
        yield* Effect.logInfo(
          "session engine: agent memory not read back · a shared session's agent uses no one's memory",
        ).pipe(Effect.annotateLogs({ sessionId: session.id }));
        return;
      }
      const person = place.person;
      const read = yield* inOneReadPass(agentMemoryFromCapture(session, place));
      if (read === null) return;
      return yield* creditAgentMemory(person, session.id, project.id, read);
    }
    if (place === null) {
      yield* Effect.logInfo(
        "session engine: agent memory not read back · Mend cannot say whose process it was",
      ).pipe(Effect.annotateLogs({ sessionId: session.id }));
      return;
    }
    // Decided from the server first; the capture is read only for someone to credit.
    const owner =
      session.sealantWorkspaceId === null
        ? null
        : yield* homeOwnerOf(session, session.sealantWorkspaceId);
    if (owner !== session.ownerUserId) {
      yield* Effect.logInfo(
        `session engine: agent memory not read back · ${owner === null ? "Mend cannot say whose memory the worktree's home holds" : "the worktree's home holds another person's memory"}`,
      ).pipe(Effect.annotateLogs({ sessionId: session.id }));
      return;
    }
    const read = yield* inOneReadPass(agentMemoryFromCapture(session));
    if (read === null) return;
    yield* creditAgentMemory(session.ownerUserId, session.id, project.id, read);
  });

  // ─── Pre-release executors and the migration (docs/adr/0016, decision 14) ──────────────

  /** Worktrees whose migration runs in this process now: one run at a time per worktree. */
  const migrating = new Set<WorktreeId>();

  /**
   * The capture a migration of the worktree's old shared home reads (decision 14): once the
   * worktree runs per person, its last `shared`-layout capture (the final flush of its last
   * shared executor: the last one with no person's saved directory, found by one binary
   * search, since a worktree is shared up to its first person executor and person ever
   * after); before, its head. From there back, the first that holds any file of a shared
   * home, so a capture that left the section out is skipped. Null with nothing past
   * capture 0.
   */
  const sharedHomeCaptureOf = Effect.fnUntraced(function* (worktreeId: WorktreeId, final: boolean) {
    if (capture === null) return null;
    const blobs = capture.blobs;
    const chain = [...(yield* capture.repo.listChain(worktreeId))]
      .filter((row) => row.n > 0)
      .toSorted((left, right) => left.n - right.n);
    if (chain.length === 0) return null;
    const manifestOf = (row: (typeof chain)[number]) =>
      blobs
        .get(row.manifestKey)
        .pipe(Effect.flatMap((bytes) => decodeManifest(row.manifestKey, bytes)));
    const listed = (row: (typeof chain)[number], under: string) =>
      manifestOf(row).pipe(
        Effect.flatMap((manifest) =>
          listCaptureFiles(manifest, "workspace", under).pipe(
            Effect.provideService(BlobStore, blobs),
          ),
        ),
      );
    const holdsPeople = (row: (typeof chain)[number]) =>
      listed(row, `${CAPTURED_HARNESS}/${PEOPLE_DIR}`).pipe(
        Effect.map((files) => files.length > 0),
        // Unreadable reads as person: the search only moves earlier past it.
        Effect.orElseSucceed(() => true),
      );
    const holdsHome = (row: (typeof chain)[number]) =>
      listed(row, CAPTURED_HARNESS).pipe(
        Effect.map((files) =>
          files.some(
            (file) =>
              file.entry.kind === "file" &&
              !file.path.startsWith(`${CAPTURED_HARNESS}/${PEOPLE_DIR}/`),
          ),
        ),
        Effect.orElseSucceed(() => false),
      );
    let edge = chain.length - 1;
    if (final) {
      let low = 0;
      let high = chain.length - 1;
      edge = -1;
      while (low <= high) {
        const middle = Math.floor((low + high) / 2);
        const row = chain[middle];
        if (row === undefined) break;
        if (yield* holdsPeople(row)) {
          high = middle - 1;
        } else {
          edge = middle;
          low = middle + 1;
        }
      }
    }
    for (let index = edge; index >= 0; index--) {
      const row = chain[index];
      if (row === undefined) break;
      if (final && (yield* holdsPeople(row))) continue;
      if (!(yield* holdsHome(row))) continue;
      const manifest = yield* manifestOf(row).pipe(Effect.option);
      if (Option.isNone(manifest)) continue;
      return { row, manifest: manifest.value };
    }
    // Nothing of a shared home anywhere: the edge (or head) is what was read.
    const row = chain[Math.max(edge, 0)];
    return row === undefined ? null : { row, manifest: null };
  });

  const migratePreReleaseMemory = Effect.fn("SessionEngine.migratePreReleaseMemory")(function* (
    worktreeId: WorktreeId,
  ) {
    if (capture === null || migrating.has(worktreeId)) return null;
    migrating.add(worktreeId);
    return yield* Effect.gen(function* () {
      const earlier = yield* harnessLayouts.preReleaseMigrationOf(worktreeId);
      if (earlier?.final === true) return earlier;
      const final = (yield* harnessLayouts.worktreeLayout(worktreeId)).layout === "person";
      const source = yield* sharedHomeCaptureOf(worktreeId, final);
      if (source === null) return earlier;
      // The same capture as last time, still provisional: nothing new to read.
      if (!final && earlier !== null && earlier.captureId === source.row.id) return earlier;
      const read =
        source.manifest === null
          ? null
          : yield* inOneReadPass(agentMemoryFromManifest(source.manifest, SHARED_PLACE));
      const files = (read?.files ?? []).map((file) => ({
        ...file,
        digest: agentMemoryDigest(file),
      }));
      const worktree = yield* worktreesRepo.byId(worktreeId);
      const project = yield* projects.byId(worktree.projectId);
      // Whose memory the home holds: the saved record, else the only person who ever had
      // sessions there, else nobody (decision 14). Members only. The record counts only as
      // the server's own read-backs take it (`homeOwnerOf`): settled, nothing pending, and for
      // the executor that wrote the worktree's last shared capture; any other record means
      // the server cannot say, and nobody is credited.
      const recorded = yield* recordedHomeOf(worktreeId);
      const writer = yield* lastSharedExecutorOf(worktreeId);
      const recordHolds =
        recorded !== null &&
        recorded.pendingWorkspaceId === null &&
        recorded.settled !== null &&
        writer !== null &&
        recorded.settled.workspaceId === writer;
      const homeRecord =
        recorded === null
          ? undefined
          : recordHolds && recorded.settled !== null
            ? recorded.settled.userId
            : null;
      // Who ever had a session there, deleted sessions included (`worktree_session_owners`).
      const ever = yield* harnessLayouts.sessionOwnersOf(worktreeId);
      const owners = ever.owners;
      const candidates = new Set(
        [homeRecord, ...owners].filter((id): id is string => typeof id === "string"),
      );
      const members = new Set<string>();
      for (const candidate of candidates) {
        if ((yield* organizations.roleOf(project.organizationId, candidate)) !== null) {
          members.add(candidate);
        }
      }
      // A worktree older than the owner record counts as complete when its organization has
      // exactly one member and every session it kept is theirs: nobody else could have had
      // one (owner decision 2026-10-08; there is no membership history to read).
      const organizationMembers = ever.complete
        ? []
        : yield* organizations.members(project.organizationId);
      const onlyMember =
        organizationMembers.length === 1 ? (organizationMembers[0]?.userId ?? null) : null;
      const ownersComplete =
        ever.complete ||
        (onlyMember !== null && owners.length > 0 && owners.every((owner) => owner === onlyMember));
      const creditor = memoryCreditorOf({
        homeRecord,
        unsettledRecord: recorded !== null && !recordHolds,
        owners,
        ownersComplete,
        isMember: (userId) => members.has(userId),
      });
      const planned = memoryToCredit({
        files,
        credited: earlier?.credited ?? {},
        homeDelivered: read?.delivered ?? {},
      });
      if (creditor.creditedTo !== null && planned.fresh.length > 0) {
        const report = yield* agentMemory.readBack({
          userId: creditor.creditedTo,
          projectId: project.id,
          sessionId: migrationSessionIdOf(worktreeId),
          delivered: planned.base,
          session: planned.fresh,
          merge: mergeTextUnion,
          holdsDatabase: codexDatabaseHolds,
        });
        yield* Effect.logInfo(
          "session engine: memory from before per-person homes · credited",
        ).pipe(
          Effect.annotateLogs({
            worktreeId,
            captureN: source.row.n,
            final,
            decidedBy: creditor.decidedBy,
            saved: report.saved.length,
            merged: report.merged.length,
          }),
        );
      }
      const freshPaths = new Set(planned.fresh.map((file) => file.path));
      const record: PreReleaseMigrationRecord = {
        worktreeId,
        captureId: source.row.id,
        captureN: source.row.n,
        final,
        // This run's decision; what earlier runs credited stays in `credited`.
        creditedTo: files.length === 0 ? null : creditor.creditedTo,
        decidedBy: files.length === 0 ? "nothing" : creditor.decidedBy,
        credited: creditor.creditedTo === null ? (earlier?.credited ?? {}) : planned.credited,
        notCredited:
          creditor.creditedTo === null
            ? [...new Set([...(earlier?.notCredited ?? []), ...freshPaths])].toSorted()
            : (earlier?.notCredited ?? []).filter((entry) => !freshPaths.has(entry)),
      };
      yield* harnessLayouts.recordPreReleaseMigration(record);
      if (creditor.creditedTo === null && freshPaths.size > 0) {
        const why =
          recorded !== null && !recordHolds
            ? "the home's record is not settled for the workspace that wrote it"
            : new Set(owners).size > 1
              ? "two or more people had sessions there"
              : !ownersComplete
                ? "sessions deleted before Mend kept who had them cannot be known"
                : "the person is not a member of the organization any more";
        yield* Effect.logInfo(
          `session engine: memory from before per-person homes · not credited · ${why}`,
        ).pipe(Effect.annotateLogs({ worktreeId, paths: [...freshPaths].join(", ") }));
      }
      return record;
    }).pipe(
      Effect.mapError(
        (error) => new PreReleaseMigrationError({ worktreeId, message: error.message }),
      ),
      Effect.ensuring(Effect.sync(() => migrating.delete(worktreeId))),
    );
  });

  /**
   * The executor that wrote the worktree's last shared capture: the latest of its executors
   * whose launch was not person and that started a process. Null when no session names one any
   * more (its sessions were deleted, or relaunched since): then no home record is trusted.
   */
  const lastSharedExecutorOf = Effect.fnUntraced(function* (worktreeId: WorktreeId) {
    let latest: { readonly workspaceId: string; readonly at: number } | null = null;
    for (const member of yield* sessions.listForWorktree(worktreeId)) {
      const launch = yield* sessions.executorLaunchOf(member.id);
      if (launch === null) continue;
      if ((yield* harnessLayouts.launchLayout(launch.launchId))?.layout === "person") continue;
      const ran = (yield* processes.listForSession(member.id)).some(
        (process) => process.sealantWorkspaceId === launch.workspaceId,
      );
      if (!ran) continue;
      const at = member.executorStartedAt?.getTime() ?? 0;
      if (latest === null || at > latest.at) latest = { workspaceId: launch.workspaceId, at };
    }
    return latest?.workspaceId ?? null;
  });

  /** The migration, off every launch path: forked, and a failure only said. */
  const forkMigration = (worktreeId: WorktreeId): Effect.Effect<void> =>
    migratePreReleaseMemory(worktreeId).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("session engine: the migration of a shared home did not run").pipe(
          Effect.annotateLogs({ worktreeId, cause: Cause.pretty(cause) }),
        ),
      ),
      forkSealantBackground(scope),
      Effect.asVoid,
    );

  /**
   * A join, a turn or any other start in an executor marked to retire (decision 14): while
   * `retiring`, refused for everyone; while `marked`, for anyone but its launcher. With the
   * flag off, nothing is read.
   */
  const retirementRefusalFor = (
    workspaceId: SealantWorkspaceId | null,
    actor: string | null,
  ): Effect.Effect<string | null> =>
    capture === null || harnessLayoutConfig.flag !== "person" || workspaceId === null
      ? Effect.succeed(null)
      : harnessLayouts.retirementOf(workspaceId).pipe(
          Effect.map((retirement) => {
            if (retirement === null) return null;
            if (retirement.state === "retiring") return RETIRING_REFUSAL;
            return actor !== null && actor !== retirement.launcher
              ? retirementRefusalOf(retirement.preRelease)
              : null;
          }),
        );

  /** Turns being queued, by session: a check sees one between the refusal read and the queue. */
  const turnsBeingQueued = new Map<string, number>();

  /**
   * An opencode conversation from a 0.36 prerelease, resumed in a person executor (decision
   * 14): the process that last held it ran as nobody's user, in an executor that shared one
   * home, whose database the person layout never opens. Refused; its owner could resume it
   * only in that executor, before it was replaced.
   */
  const opencodeFromSharedHome = Effect.fnUntraced(function* (
    session: Session,
    workspaceId: string,
    resumeId: string,
  ) {
    return opencodeFromSharedHomeOf(
      yield* processes.listForSession(session.id),
      workspaceId,
      resumeId,
    );
  });

  const transcript = Effect.fnUntraced(function* (sessionId: SessionId) {
    const session = yield* sessions.byId(sessionId);
    const rows = yield* processes.listForSession(sessionId);
    const agents = agentProcessesOf(rows);
    const agent = currentAgentProcess(rows);
    // The conversation belongs to the agent that drove it; an open-workbench shell launched
    // into an agent session has none of its own, so the session's harness names the record.
    const harness =
      agent !== null && agent.harness !== null && agent.harness !== "shell"
        ? agent.harness
        : session.harness;
    const shape = HARNESS_STATE[harness];
    let native: string | null = null;
    if (shape !== undefined && agent !== null && isLiveProcess(agent)) {
      // The agent's own transcript, as its person (SLNT-1235): the newest file under root's
      // home was nothing of an agent running as its person.
      native = yield* liveTranscriptOf(agent).pipe(Effect.catch(() => Effect.succeed(null)));
    }
    if (native === null) {
      const project = yield* projects
        .byId(session.projectId)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (project !== null) {
        // Newest agent capture first, then the pre-2026-08-21 session-root capture.
        const candidates = [
          ...agents
            .toReversed()
            .map((candidate) => processStatePathOf(project.storePath, session.id, candidate.id)),
          sessionStatePathOf(project.storePath, session.id),
        ];
        native = yield* Effect.promise(async () => {
          for (const stateDir of candidates) {
            try {
              return await fs.readFile(path.join(stateDir, "transcript.native"), "utf8");
            } catch {
              // keep looking
            }
          }
          return null;
        });
      }
    }
    const canonical =
      native === null ? null : ingestNativeSession(harness, native, "/workspace/repo");
    const pages = yield* sessionPages.listForSession(sessionId).pipe(Effect.orDie);
    return { sourceHarness: harness, events: withPages(canonical?.events ?? [], pages) };
  });

  /** Shared executors spend their launcher's login, including sessions that joined them. */
  const requireSharedLoginHolder = (
    session: Session,
    actor: string,
  ): Effect.Effect<void, RollbackRefusedError> =>
    Effect.gen(function* () {
      if (
        capture !== null &&
        (yield* executorLayoutOf(session, session.sealantWorkspaceId)) === "person"
      )
        return;
      const executor =
        session.sealantWorkspaceId === null
          ? null
          : yield* sessions.executorSessionOf(session.sealantWorkspaceId);
      const holder =
        session.sealantWorkspaceId === null ? session.ownerUserId : executor?.ownerUserId;
      const held = yield* Effect.gen(function* () {
        if (capture === null || session.sealantWorkspaceId === null) return true;
        if (executor === null || executor.sealantWorkspaceId !== session.sealantWorkspaceId)
          return false;
        const lease = yield* capture.repo.leaseOf(session.worktreeId);
        const launch = yield* sessions.executorLaunchOf(executor.id);
        return (
          lease !== null &&
          lease.live &&
          lease.executorId === executor.id &&
          launch !== null &&
          launch.workspaceId === session.sealantWorkspaceId &&
          lease.launchId === launch.launchId
        );
      });
      if (holder !== actor || !held)
        return yield* rollbackRefused(
          "login_required",
          "Only this shared workspace's verified login holder can prepare or use its retained replacement. Nothing was sent.",
        );
    });

  const requireReplacementSender = (
    session: Session,
    actor: string | null,
  ): Effect.Effect<void, RollbackRefusedError> =>
    Effect.gen(function* () {
      const binding = yield* history.nativeBinding?.(session.id) ?? Effect.succeed(null);
      if (binding === null) return;
      if (actor === null)
        return yield* rollbackRefused(
          "login_required",
          "A retained replacement requires an identified sender's own login.",
        );
      if (
        binding.location === "holderHome" &&
        capture !== null &&
        (yield* executorLayoutOf(session, session.sealantWorkspaceId)) === "person"
      )
        return yield* rollbackRefused(
          "authority_uncertain",
          "This retained replacement belongs to its shared login home. Its executor placement has changed; recovery is required.",
        );
      yield* requireSharedLoginHolder(session, actor);
    });

  /**
   * A live terminal agent's own transcript, read in its workspace (SLNT-1235). An agent runs
   * as its person's own user (docs/adr/0016), so the file is read as them, under their home:
   * a read as root looked in `/root` and found nothing of a running agent. An executor from
   * before per-person homes keeps it under root's home, which is read when the person's holds
   * none. Null when there is no transcript, or it could not be read.
   */
  const liveTranscriptOf = Effect.fnUntraced(function* (agent: SessionProcess) {
    const harness = agent.harness;
    const shape = harness === null ? undefined : HARNESS_STATE[harness];
    if (harness === null || shape === undefined) return null;
    const person =
      agent.runsAs === null
        ? null
        : ((yield* harnessLayouts.identitiesOf([agent.runsAs]))[0] ?? null);
    const workspace = yield* sealant
      .workspaceStatus(agent.sealantWorkspaceId)
      .pipe(Effect.as<WorkspaceRef>({ id: agent.sealantWorkspaceId }));
    const scriptFor = (home: string | null, mountPath: string) =>
      readLiveTranscriptScript({
        harness,
        providerSessionId: agent.providerSessionId,
        latest: shape.latestTranscript,
        home,
        mountPath,
      });
    const attempts = [
      ...(person === null
        ? []
        : [
            {
              script: scriptFor(
                linuxHomeOf(person),
                savedDirOf(HARNESS_HOME_MOUNT_PATH, person.accountId),
              ),
              options: { user: processUserOf(person) },
            },
          ]),
      { script: scriptFor(null, HARNESS_HOME_MOUNT_PATH), options: undefined },
    ];
    for (const attempt of attempts) {
      if (attempt.script === null) return null;
      const read = yield* sealant.exec(workspace.id, ["sh", "-c", attempt.script], attempt.options);
      if (read.exitCode === 0 && read.stdout !== "") return read.stdout;
    }
    return null;
  });
  return {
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
    bindExecutorScope,
    tryCheckpoint,
    takeWorktreeSnapshot,
    capturedHomeOf,
    turnsBeingQueued,
    flushBeforeHarvest,
    capturedTranscriptIn,
    renewWorkspaceLease,
    withServiceLifecycle,
    readServiceView,
    retirementRefusalFor,
    setupRunner,
    liveTranscriptOf,
    executorEndOfSession,
    confirmedExecutorEnd,
    unbindExecutorScope,
    restateSettled,
    endWaitingOfSettled,
    settleRunsOfSettled,
    betweenLaunches,
    closeWorkspaceServiceForwards,
    harvestLatestIfMissing,
    endOwnership,
    launchNeverRan,
    settledOutcomeOf,
    memoryLimitHitOf,
    sayMemoryOnLastTurn,
    investigatingEnds,
    executorLostOnEnd,
    refreshChangeHead,
    tryHarvest,
    endServiceAttempt,
    clearStop,
    recordStop,
    noteFirstOutput,
    agentProcessForRun,
    requireReplacementSender,
    harnessStateFor,
    opencodeLaunchSnapshot,
    createSessionRun,
    bindConversationProcess,
    liveHomeOwnerOf,
    harvestOrFail,
    redeemPickup,
    bindTransportToOrigin,
    bridgeContexts,
    WORKSPACE_TTL_SECONDS,
    completeWorktreeCreation,
    withCheckpointWriter,
    takeCheckpoint,
    takeWorktreeCheckpoint,
    identityAnswers,
    migratePreReleaseMemory,
    transcript,
  };
});

/**
 * Executors and what they hold: leases, pickups over the channel, session runs, workspace scopes,
 * harvests of harness state and the end of an agent.
 */
export class Executors extends Context.Service<Executors, Effect.Success<typeof build>>()(
  "@mend/sessions/engine/Executors",
) {
  static readonly make: Effect.Effect<
    Effect.Success<typeof build>,
    never,
    ExecutorsRequirementsNoDeps | Scope.Scope
  > = build;
  static readonly layerNoDeps: Layer.Layer<Executors, never, ExecutorsRequirementsNoDeps> =
    Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<Executors, never, ExecutorsRequirements> =
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(SessionPrincipals.layer, SessionWords.layer, CaptureEvidence.layer),
      ),
    );
}
