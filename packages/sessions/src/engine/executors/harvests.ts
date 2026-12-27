import * as fs from "node:fs/promises";
import * as path from "node:path";

import type {
  OrganizationSettingsRepo,
  HotWorkspacesRepo,
  OrganizationMembersRepo,
  ExecutorRetirementsRepo,
  SharedConversationsRepo,
  LinuxIdentitiesRepo,
  AgentMemoryHomesRepo,
  CaptureRetentionRepo,
  SessionLifecycleRepo,
  SessionCaptureDrainsRepo,
  SessionExecutorEvidenceRepo,
  SessionExecutorsRepo,
  SessionListsRepo,
  ProjectsRepo,
  WorktreesRepo,
} from "@mend/db";
import {
  type SessionNotFoundError,
  SessionsRepo,
  SessionLaunchRecordsRepo,
  SessionChannelTokensRepo,
  UserGitAuthorRepo,
  SessionProcessObservationsRepo,
  SessionProcessesRepo,
  type HarnessLayoutsRepo,
  UserAgentLoginsRepo,
  type SessionHistoryRepo,
  type AgentMemoryRepo,
  ProjectRepositories,
} from "@mend/db";
import type { ProjectNotFoundError } from "@mend/db";
import { SessionId, SealantWorkspaceId } from "@mend/domain";
import {
  type Session,
  currentAgentProcess,
  type SessionProcess,
  captureHarvestReady,
  sessionRootOf,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  SealantPlatformError,
  asSealantUser,
  PersonLayoutPlatform,
  type WorkspaceRef,
  type SealantPlatformServices,
  SealantProcesses,
  SealantWorkspaces,
} from "@mend/sealant";
import type { DeploymentConfig } from "@mend/store";
import { processStatePathOf, harnessHomePathOf } from "@mend/store";
import { Effect, Clock, Option, Context, Layer } from "effect";

import type { CaptureRuntime } from "../../capture-runtime.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import {
  HARNESS_STATE,
  HarnessStateIOError,
  HarnessStateCommandError,
  readLiveTranscript,
  harvestHarnessStateScript,
  readHarnessFileScript,
  type HarnessStateManifest,
} from "../../harness-state.ts";
import { cursorAtEndOf } from "../../native-backfill.ts";
import { ingestNativeSession } from "../../native-convert.ts";
import { readOpencodeHome } from "../../opencode-state.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import { SessionRepository } from "../../session-repository.ts";
import { CHECKPOINT_FLUSH_TIMEOUT } from "../capture.ts";
import { CaptureObservations } from "../capture/capture-observations.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";
import { AgentMemoryReads } from "./agent-memory-reads.ts";
import { CaptureHarvests } from "./capture-harvests.ts";
import { CapturedHomes } from "./captured-homes.ts";

/** What Harvests offers the rest of the engine. */
export interface HarvestsShape {
  readonly flushBeforeHarvest: (
    session: Session,
    workspaceId: SealantWorkspaceId | null,
    why: string,
  ) => Effect.Effect<boolean>;
  readonly tryHarvest: (agentProcess: SessionProcess) => Effect.Effect<void>;
  readonly harvestOrFail: (
    agentProcess: SessionProcess,
    conversation: string,
  ) => Effect.Effect<
    undefined,
    | SessionNotFoundError
    | ProjectNotFoundError
    | SealantPlatformError
    | HarnessStateIOError
    | HarnessStateCommandError
  >;
  readonly harvestLatestIfMissing: (sessionId: SessionId) => Effect.Effect<void>;
}

/**
 * Pulling an agent's harness state out when it ends: the final ship first, then the harvest, what
 * the session left behind, and a late harvest for one that never landed.
 */
export class Harvests extends Context.Service<Harvests, HarvestsShape>()(
  "@mend/sessions/engine/executors/Harvests",
) {
  static readonly make: Effect.Effect<
    HarvestsShape,
    never,
    | SessionPrincipals
    | SealantPlatformServices
    | ExecutorIdentity
    | CaptureObservations
    | CapturedHomes
    | AgentMemoryReads
    | CaptureHarvests
    | SessionLaunchRecordsRepo
    | SessionsRepo
    | ProjectRepositories
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const sealantWorkspaces = yield* SealantWorkspaces;
    const sealantProcesses = yield* SealantProcesses;
    const sessions = yield* SessionsRepo;
    const sessionLaunchRecords = yield* SessionLaunchRecordsRepo;
    const sessionProcessObservations = yield* SessionProcessObservationsRepo;
    const processes = yield* SessionProcessesRepo;
    const projectRepositories = yield* ProjectRepositories;
    const { capture } = yield* SessionPrincipals;
    const { inOneReadPass, opencodeConversationFor, commitConversationState } =
      yield* CapturedHomes;
    const { harvestFromCapture, classifyTranscript, harvestFromHarnessHome } =
      yield* CaptureHarvests;
    const { observeCaptureFlush } = yield* CaptureObservations;
    const { workspaceFinalFlushed } = yield* ExecutorIdentity;
    const { readBackAgentMemory } = yield* AgentMemoryReads;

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
      const repository = yield* projectRepositories.firstOf(session.projectId);
      const stateDir = processStatePathOf(repository.storePath, session.id, agentProcess.id);
      if (capture !== null) {
        // A missing head is an unavailable observation, not evidence that the head has no
        // transcript. Keep it distinct from a successful listing with no matching file.
        const chain = yield* capture.chains.headOf(sessionRootOf(session));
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
        const located = yield* inOneReadPass(
          harvestFromCapture(session, agentProcess, conversation),
        );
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
              harnessHomePathOf(repository.storePath, session.id),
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
      const workspace = yield* sealantWorkspaces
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
      const pack = yield* sealantProcesses.exec(workspace.id, [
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
        const listed = yield* readOpencodeHome(harnessHomePathOf(repository.storePath, session.id));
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
        yield* commitConversationState(session, repository, agentProcess, held);
        return;
      }

      const transcript =
        own !== null
          ? { providerSessionId: own.providerSessionId, native: own.text }
          : yield* Effect.gen(function* () {
              const located = yield* sealantProcesses.exec(workspace.id, [
                "sh",
                "-c",
                shape.latestTranscript,
              ]);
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
              const read = yield* sealantProcesses.exec(workspace.id, [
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
            yield* sessionLaunchRecords.setNativeIngestCursor(sessionId, endCursor);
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
        yield* sessionProcessObservations.setProviderSessionId(agentProcess.id, providerSessionId);
        // The session-level mirror: what "the session's provider id" means is the latest
        // agent process's.
        yield* sessionLaunchRecords.setProviderSessionId(session.id, providerSessionId);
      }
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
      const workspace = yield* sealantWorkspaces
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

    const afterHarvest = (
      agentProcess: SessionProcess,
      harvest: "captured" | "absent" | "unknown",
    ) =>
      classifyTranscript(agentProcess, harvest).pipe(
        // Every harvest also reads back what the agent learned (docs/adr/0009), and never in
        // the way of the settle: a memory that could not be read back is said.
        Effect.tap(() =>
          sessions.byId(agentProcess.sessionId).pipe(
            Effect.flatMap((session) => readBackAgentMemory(session, agentProcess)),
            // The read-back's typed failures (no session or project, a capture not readable or
            // still pending) are said and the settle goes on; a defect is a bug, not survived.
            Effect.catch((error) =>
              Effect.logWarning("session engine: agent memory was not read back").pipe(
                Effect.annotateLogs({
                  sessionId: agentProcess.sessionId,
                  failure: error._tag,
                  cause: String(error),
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
        const repository = yield* projectRepositories.firstOf(session.projectId);
        const manifestPath = path.join(
          processStatePathOf(repository.storePath, sessionId, agent.id),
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

    return Harvests.of({ flushBeforeHarvest, tryHarvest, harvestOrFail, harvestLatestIfMissing });
  });
  static readonly layerNoDeps: Layer.Layer<
    Harvests,
    never,
    | SessionPrincipals
    | SealantPlatformServices
    | ExecutorIdentity
    | CaptureObservations
    | CapturedHomes
    | AgentMemoryReads
    | CaptureHarvests
    | SessionLaunchRecordsRepo
    | SessionsRepo
    | ProjectRepositories
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    Harvests,
    never,
    | WorktreesRepo
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SealantPlatformServices
    | HotWorkspacesRepo
    | SessionRepository
    | CaptureDrainPolicy
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | UserGitAuthorRepo
    | PersonLayoutPlatform
    | HarnessLayoutConfig
    | ResourceRuntime
    | OrganizationMembersRepo
    | ExecutorRetirementsRepo
    | HarnessLayoutsRepo
    | SharedConversationsRepo
    | LinuxIdentitiesRepo
    | AgentMemoryHomesRepo
    | AgentMemoryRepo
    | SessionHistoryRepo
    | CaptureRetentionRepo
    | SessionLifecycleRepo
    | SessionLaunchRecordsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | SessionsRepo
    | ProjectRepositories
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
    | ProjectsRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          ExecutorIdentity.layer,
          CaptureObservations.layer,
          CapturedHomes.layer,
          AgentMemoryReads.layer,
          CaptureHarvests.layer,
        ),
      ),
    ),
  );
}
