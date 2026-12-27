import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import type {
  OrganizationSettingsRepo,
  SessionChannelTokensRepo,
  HotWorkspacesRepo,
  UserAgentLoginsRepo,
  AgentMemoryRepo,
  SetupRunsRepo,
  UserGitAuthorRepo,
  McpServersRepo,
  DopplerRepo,
  SessionPagesRepo,
  ServiceObservationsRepo,
  PreviewsRepo,
  WorktreeChangesRepo,
  RemovalFencesRepo,
  CheckpointsRepo,
  SessionHistoryRepo,
  InstanceRolesRepo,
  BoatKeysRepo,
  UserDotfilesRepo,
  SkillsRepo,
  PiProfilesRepo,
  SecretFilesRepo,
  ImportedConversationsRepo,
  ReferencesRepo,
  ProjectMountsRepo,
  ProjectLinksRepo,
  SessionRepositoriesRepo,
  FoldersRepo,
  ProjectEnvironmentRepo,
  ProjectSecretsRepo,
  ProjectClusterBindingsRepo,
  ProjectServiceRecipesRepo,
  OrganizationMembersRepo,
  PreviewControlsRepo,
  ExecutorRetirementsRepo,
  SharedConversationsRepo,
  LinuxIdentitiesRepo,
  AgentMemoryHomesRepo,
  CaptureRetentionRepo,
  SessionExecutorsRepo,
  SessionLifecycleRepo,
  SessionLaunchRecordsRepo,
  SessionCaptureDrainsRepo,
  SessionCaptureObservationsRepo,
  SessionExecutorEvidenceRepo,
  SessionRecoveryReadsRepo,
  ProjectsRepo,
} from "@mend/db";
import {
  SessionListsRepo,
  SessionsRepo,
  SessionProcessesRepo,
  SessionProcessObservationsRepo,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationTurnsRepo,
  type ConversationRequestsRepo,
  type ConversationTerminalTurnsRepo,
  type HarnessLayoutsRepo,
  SessionRunsRepo,
  ServicesRepo,
  ServiceForwardsRepo,
  WorktreesRepo,
  ScreensRepo,
  type EventPublisher,
  ProjectRepositories,
} from "@mend/db";
import { SessionId, SealantWorkspaceId, type WorktreeId } from "@mend/domain";
import {
  type Session,
  isLiveAgentProcess,
  type SessionProcess,
  sessionRootOf,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import type { PersonLayoutPlatform, SealantPlatformServices } from "@mend/sealant";
import type {
  DeploymentConfig,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
} from "@mend/store";
import {
  decodeManifest,
  listCaptureFiles,
  readCaptureFileBytes,
  BlobStore,
  harnessHomePathOf,
} from "@mend/store";
import { Effect, Result, Clock, Context, Layer } from "effect";

import type { AccessPolicyStore } from "../../access-policy.ts";
import type { CaptureRuntime } from "../../capture-runtime.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import { ForwardAdapter } from "../../forward.ts";
import { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import {
  HARNESS_STATE,
  parseCarriedTranscripts,
  locateLiveTranscript,
} from "../../harness-state.ts";
import {
  type CapturedTranscript,
  type ConversationPlace,
  underPlace,
  capturedTranscriptsOf,
  SHARED_PLACE,
  personalPlaceOf,
} from "../../person-readers.ts";
import { ProtocolHost } from "../../protocol-host.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import { SessionSocketHost } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { AgentEnds } from "../drains/agent-ends.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import { CapturedHomes } from "../executors/captured-homes.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { isEngineAgentProcess } from "../launches/launch-plan.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { HOME_UNREAD, type ObservationSight } from "../recovery.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";

/** What ExternalAgentObserver offers the rest of the engine. */
export interface ExternalAgentObserverShape {
  readonly observeExternalAgents: () => Effect.Effect<void>;
}

/**
 * Observed external agents: a coding agent the user runs by hand in a session's executor, seen
 * through its harness home.
 */
export class ExternalAgentObserver extends Context.Service<
  ExternalAgentObserver,
  ExternalAgentObserverShape
>()("@mend/sessions/engine/recovery/ExternalAgentObserver") {
  static readonly make: Effect.Effect<
    ExternalAgentObserverShape,
    never,
    | SessionPrincipals
    | CapturedHomes
    | ExecutorLayouts
    | AgentEnds
    | SessionReconciles
    | SessionListsRepo
    | SessionsRepo
    | ProjectRepositories
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const sessionLists = yield* SessionListsRepo;
    const sessions = yield* SessionsRepo;
    const processes = yield* SessionProcessesRepo;
    const sessionProcessObservations = yield* SessionProcessObservationsRepo;
    const projectRepositories = yield* ProjectRepositories;
    const { capture } = yield* SessionPrincipals;
    const { inOneReadPass } = yield* CapturedHomes;
    const { layoutSteps, executorLayoutOf } = yield* ExecutorLayouts;
    const { observeAgentEnd, finishIfRecorded } = yield* AgentEnds;
    const { reconcileSession } = yield* SessionReconciles;

    // ─── observed external agents (the harness home as a sensor) ──────────
    //
    // A coding agent the user runs by hand — in a mend shell, an SSH session, an editor
    // terminal — writes its state into the harness home like any engine-launched one. That makes
    // it observable server-side: transcript writes are the "an agent is working" signal, read
    // from the mounted home on disk (co-located) or from the worktree's head capture, which the
    // executor takes 2-10 s after a write (the capture store), per person in a per-person
    // executor (`observationSightOf`). opencode keeps no transcript file and is never observed.
    // Observed agents become `agent-external` process rows, so the session
    // fold reads `running`, the workspace lease holds, and the settle-time harvest captures
    // the conversation. Mend observes; it does not own the process — it cannot steer or
    // stop it, and the row records only what was seen.

    /**
     * A transcript this quiet no longer reads as a live agent. Generous on purpose: a user
     * reading output or composing the next message writes nothing, and an end here is an
     * inference — if the writes come back, the next pass simply observes a new row and the
     * session reopens.
     */
    const EXTERNAL_AGENT_QUIET_MS = 300_000;

    /** Writes older than the engine's own agent exit are its tail, not external work. */
    const EXTERNAL_AGENT_EXIT_SKEW_MS = 2_000;

    /**
     * Blindness is worth a warning, once per session+harness: a harness home the engine
     * cannot read (a root-owned 0700 dir written by the workspace — codex does this) makes
     * every external agent in it invisible, and the observer would otherwise stay silent
     * about it. The mode keeper in the relocate script is the countermeasure; this is the
     * alarm for when it is not enough.
     */
    const observerBlindnessWarned = new Set<string>();

    const warnIfHarnessHomeUnreadable = (
      harnessHome: string,
      harness: string,
      sessionId: SessionId,
    ) =>
      Effect.gen(function* () {
        const key = `${sessionId}:${harness}`;
        if (observerBlindnessWarned.has(key)) return;
        const blocked = yield* Effect.promise(async () => {
          for (const dir of HARNESS_STATE[harness]?.homeDirs ?? []) {
            const target = path.join(harnessHome, dir);
            try {
              await fs.access(target, fsConstants.R_OK | fsConstants.X_OK);
            } catch (cause) {
              const code =
                typeof cause === "object" && cause !== null && "code" in cause ? cause.code : null;
              if (code === "EACCES" || code === "EPERM") return target;
            }
          }
          return null;
        });
        if (blocked === null) return;
        observerBlindnessWarned.add(key);
        yield* Effect.logWarning(
          "session engine: harness home unreadable — external agents in it are invisible",
        ).pipe(Effect.annotateLogs({ sessionId, harness, path: blocked }));
      });

    /**
     * Head captures already read for transcripts, per worktree: the newest transcript under each
     * place and harness, kept while the head stands. An executor captures 2-10 s after a write,
     * so a head that has not moved has nothing new to say, and the pass reads nothing.
     */
    const observedHeads = new Map<
      WorktreeId,
      {
        readonly manifestKey: string;
        readonly found: Map<string, ReadonlyArray<CapturedTranscript>>;
        pass: number;
      }
    >();

    let observationPass = 0;

    /**
     * `harness`'s transcripts under `place` in the worktree's head capture, newest first. None
     * when the harness keeps no transcript file; `HOME_UNREAD` when the head cannot be read
     * (said once per worktree: blindness, never an error).
     */
    const capturedTranscriptsAt = (
      worktreeId: WorktreeId,
      head: { readonly manifestKey: string },
      place: ConversationPlace,
      harness: string,
    ): Effect.Effect<ReadonlyArray<CapturedTranscript> | typeof HOME_UNREAD> =>
      Effect.gen(function* () {
        const dir = HARNESS_STATE[harness]?.liveTranscriptDir ?? null;
        if (capture === null || dir === null) return [];
        let seen = observedHeads.get(worktreeId);
        if (seen === undefined || seen.manifestKey !== head.manifestKey) {
          seen = { manifestKey: head.manifestKey, found: new Map(), pass: observationPass };
          observedHeads.set(worktreeId, seen);
        }
        seen.pass = observationPass;
        const key = underPlace(place, dir);
        const known = seen.found.get(key);
        if (known !== undefined) return known;
        const blobs = capture.blobs;
        const read = yield* inOneReadPass(
          Effect.gen(function* () {
            const manifest = yield* decodeManifest(
              head.manifestKey,
              yield* blobs.get(head.manifestKey),
            );
            const files = yield* listCaptureFiles(manifest, "workspace", key);
            const carried =
              place.carried === null
                ? null
                : yield* readCaptureFileBytes(manifest, "workspace", place.carried).pipe(
                    Effect.map((bytes) => new TextDecoder().decode(bytes)),
                    Effect.orElseSucceed(() => null),
                  );
            return capturedTranscriptsOf(place, harness, files, parseCarriedTranscripts(carried));
          }).pipe(Effect.provideService(BlobStore, blobs)),
        ).pipe(Effect.result);
        if (Result.isFailure(read)) {
          const warned = `${worktreeId}:capture`;
          if (!observerBlindnessWarned.has(warned)) {
            observerBlindnessWarned.add(warned);
            yield* Effect.logWarning(
              "session engine: head capture unreadable — external agents in it are invisible",
            ).pipe(Effect.annotateLogs({ worktreeId, error: String(read.failure) }));
          }
          return HOME_UNREAD;
        }
        seen.found.set(key, read.success);
        return read.success;
      });

    /**
     * Where an agent run by hand in this session's executor writes, as the observer reads it
     * (`ObservationSight`). Co-located: the session's own mounted harness home, on disk, which
     * only this session's processes write. The capture store (the default): the executor
     * mounts nothing of the store, so its home is read from the worktree's head capture, and
     * that home is the worktree's, written by every session in it — the shared home in a
     * `shared` executor, in a `person` one the session owner's saved directory
     * (docs/adr/0016). Only the owner's: a shell is the owner's and a Remote-SSH login is the
     * launcher's, so an agent run by hand runs as the owner of a session there, and one
     * person's agents are never read into another's session. Null: no one's to read.
     */
    const observationSightOf = Effect.fnUntraced(function* (
      session: Session,
      workspaceId: SealantWorkspaceId,
      rows: ReadonlyArray<SessionProcess>,
    ) {
      if (capture === null) {
        const repository = yield* projectRepositories.firstOf(session.projectId);
        const home = harnessHomePathOf(repository.storePath, session.id);
        return {
          person: null,
          home,
          locate: (harness) => locateLiveTranscript(home, harness),
          writers: rows,
          sinceMs: 0,
        } satisfies ObservationSight;
      }
      const layout = layoutSteps.personPossible()
        ? yield* executorLayoutOf(session, workspaceId)
        : "shared";
      const person = layout === "person" ? session.ownerUserId : null;
      if (layout === "person" && person === null) return null;
      const place = person === null ? SHARED_PLACE : personalPlaceOf(person);
      // The head as this pass finds it; one still saving its workspace says nothing yet.
      const found = (yield* capture.chains.headOf(sessionRootOf(session)))?.head ?? null;
      const head =
        found === null ||
        (typeof found.sections === "object" &&
          found.sections !== null &&
          "workspace" in found.sections &&
          found.sections.workspace === "pending")
          ? null
          : found;
      const members = yield* sessionLists.listForWorktree(session.worktreeId);
      const known = yield* processes.listForSessions(members.map((member) => member.id));
      const ownerOf = new Map(members.map((member) => [member.id, member.ownerUserId]));
      // The home is the worktree's, so siblings read the same transcripts: a conversation
      // another session of the worktree carries is that session's.
      const elsewhere = new Set(
        known.flatMap((row) =>
          row.sessionId !== session.id && row.providerSessionId !== null
            ? [row.providerSessionId]
            : [],
        ),
      );
      return {
        person,
        home: null,
        locate: (harness, following) =>
          head === null
            ? Effect.succeed(HOME_UNREAD)
            : capturedTranscriptsAt(session.worktreeId, head, place, harness).pipe(
                Effect.map((transcripts) =>
                  transcripts === HOME_UNREAD
                    ? HOME_UNREAD
                    : (transcripts.find((transcript) =>
                        following === null
                          ? transcript.providerSessionId === null ||
                            !elsewhere.has(transcript.providerSessionId)
                          : transcript.providerSessionId === following,
                      ) ?? null),
                ),
              ),
        // A person's saved directory is written by the processes that run as them; a shared
        // home by every process of the worktree.
        writers:
          person === null
            ? known
            : known.filter((row) => (row.runsAs ?? ownerOf.get(row.sessionId)) === person),
        // The home outlives the session: what it held before the session began is history.
        sinceMs: session.createdAt.getTime(),
      } satisfies ObservationSight;
    });

    const observeSessionExternalAgents = Effect.fnUntraced(function* (sessionId: SessionId) {
      const session = yield* sessions.byId(sessionId);
      if (session.sealantWorkspaceId === null) return;
      const workspaceId = session.sealantWorkspaceId;
      const rows = yield* processes.listForSession(sessionId);
      const sight = yield* observationSightOf(session, workspaceId, rows);
      if (sight === null) return;
      // While the engine runs its own agent in this home, transcript writes are presumed to
      // be its — observation only fills the gap where mend is otherwise blind.
      const engineAgentLive = sight.writers.some(
        (row) => isLiveAgentProcess(row) && isEngineAgentProcess(row),
      );
      // An engine agent's final writes stay fresh for a while after it exits; only
      // activity that postdates the newest engine-agent exit reads as external.
      const lastEngineExitMs = sight.writers.reduce(
        (latest, row) =>
          isEngineAgentProcess(row) && row.exitedAt !== null && row.exitedAt.getTime() > latest
            ? row.exitedAt.getTime()
            : latest,
        0,
      );
      const now = clock.currentTimeMillisUnsafe();
      for (const harness of Object.keys(HARNESS_STATE)) {
        const observed = rows.find(
          (row) =>
            row.kind === "agent-external" &&
            row.harness === harness &&
            row.exitedAt === null &&
            row.sealantWorkspaceId === workspaceId,
        );
        // While an agent of Mend's writes into the same home, an observed row follows its own
        // conversation: the newest transcript there may be the engine's.
        const transcript = yield* sight.locate(
          harness,
          engineAgentLive ? (observed?.providerSessionId ?? null) : null,
        );
        // No answer this pass (a read that failed, a head still saving): an observed row stays
        // as it is, and nothing new is observed, until a pass can read the home again.
        if (transcript === HOME_UNREAD) continue;
        const fresh = transcript !== null && now - transcript.mtimeMs < EXTERNAL_AGENT_QUIET_MS;
        if (observed !== undefined) {
          if (!fresh) {
            // The writes went quiet: record the observed end, harvest the conversation,
            // checkpoint the turn boundary — but never sweep the workspace. Quiet is an
            // inference, not an exit: the agent may sit between turns, and its next write
            // revives it as a fresh observed row. The workspace outlives the inference;
            // the platform TTL remains its backstop.
            yield* observeAgentEnd(
              observed,
              { how: "exited", exitCode: null, outcome: "completed", summary: null },
              finishIfRecorded(observed, "turn-boundary", false),
              { whenContinued: "skip" },
            );
          } else if (
            transcript.providerSessionId !== null &&
            observed.providerSessionId !== transcript.providerSessionId
          ) {
            yield* sessionProcessObservations.setProviderSessionId(
              observed.id,
              transcript.providerSessionId,
            );
          }
          continue;
        }
        if (engineAgentLive) continue;
        if (transcript === null) {
          if (sight.home !== null) {
            yield* warnIfHarnessHomeUnreadable(sight.home, harness, sessionId);
          }
          continue;
        }
        if (transcript.mtimeMs <= lastEngineExitMs + EXTERNAL_AGENT_EXIT_SKEW_MS) continue;
        // Within the skew, a write as the session began is not taken for history: the mtime is
        // the executor's coarse clock, the session's start Mend's.
        if (transcript.mtimeMs < sight.sinceMs - EXTERNAL_AGENT_EXIT_SKEW_MS) continue;
        // A settled session revives only on writes that POSTDATE the settle: its last
        // agent's tail writes stay fresh for a while, and a workspace stopped at settle
        // can never write again — only a genuinely live agent produces newer ones.
        if (
          session.settledAt !== null &&
          transcript.mtimeMs <= session.settledAt.getTime() + EXTERNAL_AGENT_EXIT_SKEW_MS
        ) {
          continue;
        }
        const { providerSessionId } = transcript;
        // A conversation some past row already carries needs no new row while quiet —
        // late observation is for work mend never saw, not a re-run of history.
        const alreadyObserved =
          providerSessionId !== null &&
          rows.some((row) => row.providerSessionId === providerSessionId);
        if (!fresh && alreadyObserved) continue;
        const created = yield* processes.create({
          sessionId,
          sealantWorkspaceId: workspaceId,
          sealantSessionId: null,
          sealantRunId: null,
          kind: "agent-external",
          harness,
          providerSessionId,
          label: `${harness} (observed)`,
          argv: [],
          status: "running",
          runsAs: sight.person,
        });
        yield* reconcileSession(sessionId, { sweep: false });
        if (!fresh) {
          // LATE observation: the conversation happened and went quiet before mend could
          // see it (an unreadable window, a mend restart). It still becomes part of the
          // record — the row is observed and immediately ends, and the end-path harvest
          // captures the conversation.
          yield* observeAgentEnd(
            created,
            { how: "exited", exitCode: null, outcome: "completed", summary: null },
            finishIfRecorded(created, "turn-boundary", false),
            { whenContinued: "skip" },
          );
        }
      }
    });

    /**
     * One observation pass over every session that could host an external agent: any session
     * holding a live process row (a shell keeping the workspace, a Service, an already
     * observed agent), plus recently settled sessions whose workspace pointer survives —
     * a quiet-settled session must revive when its agent writes again. Quiet per session —
     * one broken session never blinds the rest.
     */
    const observeExternalAgents = Effect.fn("SessionEngine.observeExternalAgents")(function* () {
      observationPass += 1;
      const live = yield* processes.listLive();
      const sessionIds = new Set(live.map((row) => row.sessionId));
      for (const settled of yield* sessionLists.listRecentlySettled()) {
        sessionIds.add(settled.id);
      }
      for (const sessionId of sessionIds) {
        yield* observeSessionExternalAgents(sessionId).pipe(
          Effect.catch((error) =>
            Effect.logWarning("session engine: external-agent observation failed").pipe(
              Effect.annotateLogs({ sessionId, error: String(error) }),
            ),
          ),
        );
      }
      // A worktree no pass read is no longer watched: its head is not kept.
      for (const [worktreeId, seen] of observedHeads) {
        if (seen.pass < observationPass) observedHeads.delete(worktreeId);
      }
    });

    return ExternalAgentObserver.of({ observeExternalAgents });
  });
  static readonly layerNoDeps: Layer.Layer<
    ExternalAgentObserver,
    never,
    | SessionPrincipals
    | CapturedHomes
    | ExecutorLayouts
    | AgentEnds
    | SessionReconciles
    | SessionListsRepo
    | SessionsRepo
    | ProjectRepositories
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ExternalAgentObserver,
    never,
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | HotWorkspacesRepo
    | SessionRepository
    | SealantPlatformServices
    | CaptureDrainPolicy
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | UserGitAuthorRepo
    | PersonLayoutPlatform
    | HarnessLayoutConfig
    | ServiceForwardsRepo
    | SetupRunsRepo
    | ResourceRuntime
    | WorkspaceGitHooks
    | SessionRunsRepo
    | EventPublisher
    | WorkspaceCaller
    | PreviewUrls
    | DopplerRepo
    | ServicesRepo
    | ServiceObservationsRepo
    | ServiceHost
    | ForwardAdapter
    | CheckpointsRepo
    | SecretCipher
    | ProjectServiceRecipesRepo
    | WorktreesRepo
    | McpServersRepo
    | SessionPagesRepo
    | WorktreeChangesRepo
    | WorktreeReads
    | RemovalFencesRepo
    | SourcePolicy
    | InstanceRolesRepo
    | MendKeys
    | AgentBridge
    | ResourceStatusReads
    | BoatKeysRepo
    | UserDotfilesRepo
    | DotfilesStore
    | DotfilesCloner
    | SkillsRepo
    | PiProfilesRepo
    | SecretFilesRepo
    | ScreensRepo
    | ImportedConversationsRepo
    | ReferencesRepo
    | ProjectMountsRepo
    | ProjectLinksRepo
    | SessionRepositoriesRepo
    | FoldersRepo
    | AccessPolicyStore
    | ProjectEnvironmentRepo
    | ProjectSecretsRepo
    | ProjectClusterBindingsRepo
    | ProtocolHost
    | SessionSocketHost
    | OrganizationMembersRepo
    | PreviewControlsRepo
    | PreviewsRepo
    | ExecutorRetirementsRepo
    | HarnessLayoutsRepo
    | SharedConversationsRepo
    | LinuxIdentitiesRepo
    | AgentMemoryHomesRepo
    | AgentMemoryRepo
    | SessionHistoryRepo
    | CaptureRetentionRepo
    | SessionExecutorsRepo
    | SessionLifecycleRepo
    | SessionListsRepo
    | SessionLaunchRecordsRepo
    | SessionCaptureDrainsRepo
    | SessionCaptureObservationsRepo
    | SessionExecutorEvidenceRepo
    | SessionsRepo
    | ConversationRequestsRepo
    | ConversationDispatchRepo
    | ConversationTerminalTurnsRepo
    | ConversationTurnsRepo
    | ConversationAdmissionsRepo
    | ProjectRepositories
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
    | SessionRecoveryReadsRepo
    | ProjectsRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          CapturedHomes.layer,
          ExecutorLayouts.layer,
          AgentEnds.layer,
          SessionReconciles.layer,
        ),
      ),
    ),
  );
}
